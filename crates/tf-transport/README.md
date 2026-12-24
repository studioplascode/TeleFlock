# tf-transport

The app-side transports (architecture §5.1). There is one `Transport` per host connection:

- **SSH**: a single russh connection that multiplexes exec, spawn and `direct-tcpip` channels. Signs in with Tailscale SSH (`none`, the default) or, as the advanced setup, a private key or password (`HostProfile::auth`).
- **Local**: `tokio::process` with no shell.
- **WSL**: `wsl.exe` through the local process layer.

SSH reaches the host through the OS network, or through an embedded Tailscale node when `ConnectOptions::tailnet` is set ("Tailscale in TeleFlock", see below).

The owner is AppTransport. tf-client (AppCore) consumes it.

## API

```rust
use tf_transport::*;

#[async_trait] pub trait Transport: Send + Sync {
    async fn exec(&self, cmd: &Cmd) -> Result<Output, TransportError>;      // run to completion
    async fn spawn(&self, cmd: &Cmd) -> Result<Child, TransportError>;      // long-lived stdio
    async fn forward_tcp(&self, host: &str, port: u16) -> Result<BoxedStream, TransportError>;
    fn kind(&self) -> HostKind;
    async fn close(&self);
}

pub async fn connect(profile: &HostProfile, opts: &ConnectOptions, events: mpsc::Sender<TransportEvent>)
    -> Result<Arc<dyn Transport>, TransportError>;
pub async fn list_distros() -> Result<Vec<WslDistro>, TransportError>;   // `wsl.exe -l -v` + `-l --running -q`, concurrently
pub struct WslKeepalive;   // WslKeepalive::start(distro) -> Result<_, TransportError>; is_running(&mut self); drop = kill

pub struct Cmd { pub argv: Vec<String>, pub env: Vec<(String, String)>, pub cwd: Option<String>,
                 pub stdin: Option<Vec<u8>>, pub timeout: Option<Duration> }
// Cmd::new(argv).env(k, v).cwd(dir).stdin(bytes).timeout(d)
pub struct Output { pub status: ExitStatus, pub stdout: Vec<u8>, pub stderr: Vec<u8> }  // + stdout_str()/stderr_str()
pub struct ExitStatus { pub code: Option<i32>, pub signal: Option<String> }           // + success()
pub struct Child { pub stdin: Option<BoxedWrite>, pub stdout: Option<BoxedRead>, pub stderr: Option<BoxedRead>, .. }
// child.wait().await -> Result<ExitStatus, TransportError> (repeatable, cancel-safe in select!); child.kill().await (cancel-safe)
pub type BoxedRead = Box<dyn AsyncRead + Send + Unpin>;
pub type BoxedWrite = Box<dyn AsyncWrite + Send + Unpin>;
pub type BoxedStream = Box<dyn AsyncStream>;   // AsyncRead + AsyncWrite + Send + Unpin

pub enum TransportEvent { Phase(ConnPhase, Option<String>), AuthUrl(String), Latency(u32), Closed(Option<String>) }
pub struct ConnectOptions { pub known_hosts: PathBuf, pub host_key_policy: HostKeyPolicy /* tailnet_only() */,
                            pub auth_timeout: Duration /* 31 min */,
                            pub ping_interval: Duration /* 15 s */, pub ping_timeout, pub ping_max_misses /* 3 */,
                            pub resolve_timeout, pub connect_timeout, pub handshake_timeout, pub wsl_start_timeout,
                            pub secrets: HostSecrets /* password / imported key / passphrase; Debug redacts */ }
// ConnectOptions::new(known_hosts_path) fills in the defaults (no secrets).
pub fn check_private_key(text: &str, passphrase: Option<&str>) -> Result<String /* SHA256 fingerprint */, TransportError>;

pub struct HostKeyCheck { pub host: String, pub address: IpAddr, pub algorithm: String, pub fingerprint: String }
pub enum HostKeyDecision { Trust, Confirm }
impl HostKeyPolicy { fn new(impl Fn(&HostKeyCheck) -> HostKeyDecision); fn tailnet_only() -> Self; fn decide(&self, &HostKeyCheck) }
pub fn is_tailnet_ip(ip: IpAddr) -> bool;      // 100.64.0.0/10, fd7a:115c:a1e0::/48 (incl. v4-mapped)

// Tailscale in TeleFlock (also at tf_transport::tailnet::*)
// ConnectOptions gains: pub tailnet: Option<Arc<dyn TailnetDialer>>   (None: OS network)
#[async_trait] pub trait TailnetDialer: Send + Sync {
    async fn resolve(&self, host: &str) -> Result<IpAddr, TransportError>;                  // netmap only
    async fn dial(&self, host: &str, port: u16, timeout: Duration) -> Result<TailnetStream, TransportError>;
}
#[async_trait] pub trait TailnetNode: TailnetDialer {
    async fn start(&self, opts: NodeOptions) -> Result<(), TransportError>;   // restarts a started node
    async fn next_status(&self, after: u64, wait: Duration) -> Result<NodeStatus, TransportError>;
    async fn login(&self) -> Result<(), TransportError>;    // interactive: a fresh auth_url arrives in the status
    async fn logout(&self) -> Result<(), TransportError>;   // at the control server, then stopped
    async fn stop(&self);                                   // state kept; none of its goroutines keeps running
    fn network_changed(&self) {}                            // returns at once
}
pub struct TailnetStream { pub stream: BoxedStream, pub peer: IpAddr }
pub struct NodeOptions { pub dir: PathBuf, pub hostname: String, pub auth_key: Option<String> /* Debug redacts */, pub control_url: Option<String> }
pub struct NodeStatus { pub seq: u64, pub state: NodeState, pub auth_url, pub tailnet, pub magic_dns_suffix, pub dns_name: Option<String>,
                        pub ips: Vec<IpAddr>, pub user: Option<String>, pub tags: Vec<String>, pub key_expiry_ms: Option<i64>,
                        pub expired: bool, pub error: Option<String> }
pub enum NodeState { Stopped /* default */, Starting, NeedsLogin, NeedsMachineAuth, Running }
#[cfg(all(feature = "tailnet", unix))]
impl tailnet::EmbeddedNode { pub fn load(library: &str) -> Result<Arc<Self>, TransportError> }  // implements TailnetNode
```

Differences from the architecture sketch:

- `connect` takes `&ConnectOptions`. That is where the app-provided known_hosts path and the timeouts live.
- WSL uses `--exec` rather than `--`. See the WSL section for why.

## Semantics

**Commands**

- *SSH and WSL* run commands in the user's login shell, so `PATH` includes `~/.local/bin`, without that shell ever parsing them (`quote.rs`). Every command becomes the same five words, `sh -c <bootstrap> sh <base64>` (`quote::bootstrap_argv`; SSH sends `exec` and the words as the exec request, WSL hands them to wsl.exe as argv):
  ```
  bootstrap:  IFS=;set -f;P=$PATH;PATH=${PATH:+$PATH:}/usr/local/bin:/opt/homebrew/bin:/run/current-system/sw/bin:/usr/bin:/bin;
              X=$(echo $1|base64 -d 2>/dev/null||echo $1|base64 -D 2>/dev/null||echo $1|openssl base64 -d -A 2>/dev/null
                  ||echo $1|python3 -m base64 -d 2>/dev/null||perl -MMIME::Base64 -e print+decode_base64+shift $1 2>/dev/null)
                  &&PATH=$P||{ echo teleflock bootstrap: no base64 decoder found …>&2;exit 127;};eval $X
  script:     unset IFS;set +f
              TF_EXEC='unset TF_EXEC;<cd DIR && >exec <env K=V…> argv…'   (POSIX-quoted)
              export TF_EXEC
              L=${SHELL:-sh}; case ${L##*/} in sh|ash|dash|bash*|zsh*|ksh*|mksh|lksh|oksh|yash|fish|nu) ;; *) L=sh ;; esac
              exec "$L" -lc 'exec sh -c '\''eval "$TF_EXEC"'\'''
  ```
  - Every word is plain (`quote::is_plain`: printable ASCII and spaces, no quotes or backslashes), so a Windows command line and every shell split it the same way.
  - The login shell only runs `quote::LOGIN_COMMAND`, `exec sh -c 'eval "$TF_EXEC"'`, which sh, bash, zsh, ksh, fish and nushell all read the same way. Any other `$SHELL` (csh, tcsh, elvish, xonsh, pwsh, nologin …) is replaced by `sh -l`, which reads /etc/profile and ~/.profile. Only POSIX `sh` parses the command.
  - The base64 makes the command line a third longer, plus ~250 bytes. The bootstrap `sh` runs before any profile, so it appends the usual directories to `PATH` while it decodes (restored before the script runs) and tries `base64 -d`, `base64 -D` (macOS 12 and older), `openssl`, `python3`, `perl`; with none, exit 127 and a message saying so.
  - `shell_quote` quotes for `sh` and also for fish; nushell reads `\'` differently, which is why no other shell is handed quoted text.
  - Every level `exec`s the next, so the command is the only process on the channel.
  - `cwd` may be `~` or `~/…`.
- *Local* runs argv directly, with no shell. On Windows it uses `CREATE_NO_WINDOW`.

**Running commands**

- `exec` writes `cmd.stdin` and then sends EOF. Without `cmd.stdin`, it sends EOF immediately.
- On `cmd.timeout`, `exec` kills the command and returns `TransportError::Timeout`. The connection stays usable.
- `spawn` ignores `cmd.stdin` and `cmd.timeout`:
  - Shutting down or dropping `Child::stdin` sends EOF.
  - Dropping the `Child` kills the command. `kill()` sends SIGKILL; if the host ignores it, the channel is closed after 2 s.
  - stdout and stderr are buffered without bound, so that a slow reader can't stall the shared SSH session. **Drain both, or drop the one you don't need.**

**Connection lifecycle**

- `Closed` is emitted once per established connection:
  - `Closed(None)` means the app called `close()` or dropped the transport.
  - `Closed(Some(reason))` means the connection was lost: the remote disconnected, the network failed, or the keepalive timed out. Reconnect in this case.
- Operations after the close fail with `TransportError::Closed(..)`, carrying the same `None`/`Some` meaning.
- A connection that never got established emits no `Closed`; `connect` returns the error instead.
- Cancel a pending `connect` by dropping the future. Use this, for example, when the user gives up on a check-mode approval.

**Errors**

`TransportError` provides `code()` (`transport.*`), `hint()` and `retryable()`, and implements `From<TransportError> for tf_proto::ApiError`.

## SSH specifics (russh 0.65.2, `ring` backend)

**Connecting**

- The dial target is the MagicDNS name or the 100.x IP. IPv4 is preferred.
- Error mapping:

  | Failure | Error | Hint |
  |---|---|---|
  | Name doesn't resolve | `Resolve` | Use the 100.x IP; MagicDNS may be off. |
  | Connection refused | `Connect` | `tailscale set --ssh` |
  | Host unreachable | `Connect` | Is Tailscale connected? |

**Host keys**

- Stored in OpenSSH format (`[host]:port` when the port isn't 22).
- A key seen for the first time goes to `ConnectOptions::host_key_policy` with the resolved peer address. The default `tailnet_only()` trusts tailnet addresses silently (Tailscale authenticates the node) and asks for confirmation everywhere else.
- `Trust`: the key is pinned and the transport emits `Phase(Connecting, "Trusted new host key SHA256:…")`.
- `Confirm`: nothing is pinned and the connect fails with `HostKeyUnconfirmed { host, address, algorithm, fingerprint }` (`transport.hostKeyUnconfirmed`, not retryable). Connect again with a policy that trusts that fingerprint once the user has confirmed it.
- A different key fails with `HostKeyMismatch { host, expected, actual, known_hosts }`, whatever the policy says. The pin is never overwritten.

**Authentication** (`ssh/auth.rs`, by `HostProfile::auth`; absent = `tailscale`)

- Host key checks run in the handshake, before any auth request, for every method.
- `tailscale`: `none` only.
  - A banner containing an `https://` URL (Tailscale check mode) produces `Phase(AuthRequired, banner)` and then `AuthUrl(url)`. The connect keeps waiting, up to `auth_timeout`.
  - If the server ends auth, the error is `AuthDenied { banner }`.
  - If the server offers other methods instead, the error is `NotTailscaleSsh { methods }`: you reached a regular sshd.
- `password` / `key` need `profile.user`. The credential is loaded first (`CredentialMissing` when nothing is saved): the password from `opts.secrets`, or the key from `profile.key_path` (`~/` expanded, read on a blocking thread) else `opts.secrets.private_key`, decrypted with `opts.secrets.passphrase` only when it is encrypted. OpenSSH, PEM (PKCS#1, PKCS#8, SEC1) and PuTTY keys; pasted text may carry indentation, CRLF and blank lines. Errors: `KeyPassphraseNeeded`, `KeyPassphraseWrong`, `KeyUnreadable { detail }` (missing file, a `.pub` file, unsupported format or legacy cipher).
- Then `none` (a host that needs no credentials, e.g. Tailscale SSH, signs in right there) and the configured credential, once. Nothing else is ever tried: no agent, no default key files, no other saved secret.
  - Password: `password` if offered, else answered at a `keyboard-interactive` password prompt (a second password prompt = rejected; other prompts = `AuthIncomplete`).
  - Key: RSA signs with the best `rsa-sha2-*` the host lists.
  - Errors (none retryable, so a wrong password is never retried on its own): `PasswordRejected { user }`, `KeyRejected { user, fingerprint }`, `AuthMethodNotAllowed { method, offered }`, `AuthIncomplete { method, user, needs }` (partial success), `SignInClosed { method, user, banner }`.

**Liveness**

- russh's `keepalive_interval` and `inactivity_timeout` are off: before 0.65, setting `keepalive_interval` busy-looped while auth was pending, and an inactivity timeout would end a check-mode hold.
- After auth, our own `send_ping` task emits `Latency(ms)`.
- The link is declared lost after `ping_max_misses` unanswered pings in a row. A ping during which any bytes arrived is no miss: on a slow link its reply waits behind the data.

**Port forwarding**

`forward_tcp` opens `direct-tcpip`:

| Host response | Error |
|---|---|
| Policy refusal | `ForwardDenied` |
| Target unreachable | `ForwardFailed` |

## Tailscale in TeleFlock (`tailnet`)

An embedded userspace Tailscale node (tsnet, no VPN) that the app dials tailnet hosts through. On Android it replaces the system Tailscale app for TeleFlock's own connections.

**Dialing**

- With `ConnectOptions::tailnet` set, `SshTransport` neither resolves through the OS nor opens an OS socket: `TailnetDialer::dial(address, port, connect_timeout)` returns the stream and the tailnet address it reached. The host-key policy judges that address (`tailnet_only()` trusts it silently), and known_hosts pins the key under the profile's address as usual.
- Names resolve from the node's netmap only: a full MagicDNS name with or without the trailing dot, a short name (this tailnet's devices first, then devices shared into it), or a tailnet address of a peer. Anything else is `TailnetUnknownHost`, never a system DNS lookup.
- A dial while the node is still starting waits for it, up to the timeout. Errors:

  | Error | Code | Retryable | Hint |
  |---|---|---|---|
  | `TailnetNotReady { state }` | `transport.tailnetNotReady` | yes | sign in / approve the device in the admin console / still connecting |
  | `TailnetUnknownHost { host, tailnet }` | `transport.tailnetUnknownHost` | no | use the MagicDNS name or Tailscale IP from `tailscale status` |
  | `TailnetDial { addr, detail }`, `detail` = `TAILNET_REFUSED` … | `transport.tailnetDial` | yes | `tailscale set --ssh` on the host |
  | `TailnetDial`, `detail` starting with `TAILNET_TIMED_OUT` | `transport.tailnetDial` | yes | the host may be offline, or the tailnet policy may not let this device reach the port; a tagged auth key acts as its tags |
  | `TailnetUnavailable(detail)` | `transport.tailnetUnavailable` | no | sign out to use the Tailscale app |

**The node** (`TailnetNode`)

- `start(opts)` returns once the node is started; the sign-in proceeds in the background and shows in `next_status`. `auth_key` signs in a node that is not signed in yet and is used for that start only: `EmbeddedNode` zeroes the caller's `String` and its own copy right after the call, and a later `login()` restarts the node without it (the control client would retry the key otherwise).
- `next_status(after, wait)` returns as soon as the status' `seq` is above `after`, else the unchanged status after `wait`. `seq` grows across restarts. A status carries the backend state, the interactive sign-in URL, the tailnet's name and MagicDNS suffix, the node's MagicDNS name and addresses, its owner's login name (or its tags), its key expiry and whether it expired, and the latest error (e.g. a rejected auth key), cleared once the node runs.
- `logout()` signs the node out at the coordination server (skipped for a node that never signed in) and stops it; the caller deletes `dir`. `stop()` returns once none of the node's goroutines runs, open dials included.

**`EmbeddedNode`** (feature `tailnet`, unix)

- `EmbeddedNode::load(library)` opens libtf_tailnet once per process (`"libtf_tailnet.so"` on Android, from the APK's native library dir) and never closes it: a Go runtime cannot be unloaded. Several nodes may run in one process, each with its own `dir`.
- The library is `crates/tf-transport/tailnet/`, a Go module (tailscale.com v1.106.7) with a small C API (`capi.go`) over `tsnet.Server` and its in-process LocalAPI client (no loopback listener). Its calls block, so `EmbeddedNode` makes them on tokio's blocking threads. The status comes from the IPN bus (`NotifyInitialState | NotifyInitialStatus`, then `SelfChange`, `BrowseToURL`, `ErrMessage`) and the LocalAPI status.
- A dial hands over one end of a CLOEXEC `AF_UNIX` socket pair; the library pumps the other end to the gVisor TCP connection, passing EOFs on as half-closes.
- Logs: tsnet's lines go to the `log` crate at debug, target `tf_transport::tailnet`, with auth keys (the start's key, `tskey-…`, `hskey-…`) and the paths of URLs (sign-in URLs) removed. The library is built without logtail, so nothing is uploaded to log.tailscale.com.
- Android: an app may not use `RTM_GETLINK`, so Go's `net.Interfaces` fails there and netmon could not start. The library registers a `netmon` interface getter built on bionic's `getifaddrs` (names and flags come through ioctls on Android 11+) and finds the default route's interface by connecting a UDP socket (which sends nothing). netmon polls only every 10 minutes on Android, so the app calls `network_changed()` on connectivity changes. Names resolve through bionic's resolver (cgo, as Go always does on Android) and TLS roots come from `/system/etc/security/cacerts`, with Tailscale's baked-in LetsEncrypt roots as a fallback.
- Build: `scripts/build-tailnet.sh` (Go 1.27.5, `-buildmode=c-shared`, the `ts_omit_*` tags of the features TeleFlock does not use) writes `target/android-tailnet/jniLibs/arm64-v8a/libtf_tailnet.so` (NDK clang for API 24, 16 KB pages, stripped; the APK packages it) and `target/android-tailnet/linux-amd64/libtf_tailnet.so` for the tests.

## WSL specifics

- Commands run as `wsl.exe -d <distro> --exec sh -c <bootstrap> sh <base64>` (see Commands), with `WSL_UTF8=1` set.
  - `--exec` avoids a Linux-side `$SHELL -c` layer.
  - wsl.exe gets one Windows command line, which WSL from the Store splits with `CommandLineToArgvW` (the reverse of Rust's quoting) and other builds may split differently once quotes or backslashes are involved. Every argument is therefore plain, which every rule set splits the same; `connect` and `WslKeepalive::start` refuse a distro name wsl.exe would read back differently (`Config`).
- When wsl.exe's own stderr is UTF-16, it is re-encoded to UTF-8.
- `connect` warms the distro up by running `wsl.exe -d <distro> --exec true` directly (no login shell: its profile files can take seconds), and fails with `Wsl(msg)` if the distro is missing.
- `forward_tcp` maps localhost-like hosts to `127.0.0.1`, since WSL2 forwards localhost.
- `WslKeepalive::start(distro)` runs `wsl.exe -d <distro> --exec sleep 2147483647` (no shell; 68 years instead of `sleep infinity`, which old busybox lacks) and kills it on drop. WSL stops a distro `instanceIdleTimeout` (default 15 s) after its last `wsl.exe` client exits, taking everything running in it along; tf-client holds one per wanted WSL host across reconnects. Agents that must outlive the app need `[general] instanceIdleTimeout=-1` in `%UserProfile%\.wslconfig`.
- `list_distros` and `parse_distros`:
  - Decode the UTF-16LE output of `wsl.exe -l -v`.
  - Read the columns from the right, because the headers may be localized.
  - Take `running` from `wsl.exe -l --running -q` (both run at once).

## Verification

- Tests: `cargo test -p tf-transport`.
  - The SSH tests use an in-process russh server that simulates Tailscale and a regular sshd:
    - `none` auth
    - check-mode banner, then a delayed accept
    - deny
    - an OpenSSH-like refusal
    - password (also over `keyboard-interactive`) and public keys (`AuthMode::Sshd`), logging every auth request so tests prove which credentials were sent
    - `sh -c` exec, and a direct-tcpip proxy
  - Key fixtures in `tests/fixtures/user_*`: ed25519 (plain and passphrase `correct horse`), encrypted PKCS#8 ECDSA, RSA PEM.
  - A TCP proxy cuts or freezes links to test disconnects and keepalive.
  - The command line (`src/test_support.rs`, used by the `quote` and `wsl` unit tests): a model of Rust's Windows quoting, of wsl.exe's own option parsing up to `--exec`, and of five rule sets for the rest (`CommandLineToArgvW` as Wine implements it, `"` without escapes, `\` escaping anything, only `\"`, and `'` grouping too). Random commands (quotes, backslashes, newlines, tabs, CR, control characters, unicode, long words) and the upload from the nushell report must reach Linux as exactly the words after `--exec` under every rule set, and run there with exactly their argv, env and cwd, through `sh`, bash, zsh, fish and nushell when installed, and a strict login shell (named `nu`) that refuses any line but `LOGIN_COMMAND`. `TF_TEST_LOGIN_SHELLS=/path/nu:/path/fish:…` adds shells (also for tf-client's `tests/wsl_deploy.rs`).
- Probe a real host:
  ```
  cargo run -p tf-transport --example probe -- ssh <100.x IP> --user <u> -- herdr --version
  ```
  Add `--forward 127.0.0.1:<port>` to exercise a tunnel. For a regular sshd: `--key <file>` (passphrase in `$TF_PROBE_PASSPHRASE`) or `--password` (`$TF_PROBE_PASSWORD`), and `--trust SHA256:…` to pin a non-tailnet host key.
- Tailscale in TeleFlock:
  - `tests/tailnet.rs`: SSH through a fake `TailnetDialer` to the test server, under a name the OS cannot resolve; host-key trust follows the dialer's address; its errors reach the caller unchanged.
  - With `--features tailnet`, the `tailnet::embedded` unit tests run against the linux-amd64 library (`scripts/build-tailnet.sh linux` first; `TF_TAILNET_LIB` overrides the path; skipped without it): states and errors without a reachable control server, restarts, an unusable state directory, the auth key never logged, and no goroutine left after `stop`.
  - In the Go module: `go test -tags <the script's ts_omit_ tags> .` (netmap name matching, log redaction, the getifaddrs interface list against `net.Interfaces`).
  - `scripts/lab/tailnet/lab.sh`: Headscale 0.29.8 (checksum verified) with its embedded DERP and STUN, a second tsnet node forwarding tailnet port 22 to the test SSH server, and `tests/tailnet_lab.rs`: pre-auth key, a rejected key, the interactive URL approved with `headscale auth register`, resolution, SSH, a raw dial with half-close, a refused port, sign-out, and no goroutine left.
- Cross checks:
  - `cargo xwin check --target x86_64-pc-windows-msvc -p tf-transport`
  - `cargo check --target aarch64-linux-android -p tf-transport [--features tailnet]`, with NDK `CC_`/`AR_` set as in `docs/build.md`.
