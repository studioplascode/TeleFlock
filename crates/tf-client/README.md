# tf-client (owner: AppCore)

App core shared by `src-tauri` and `tf-devserver` (architecture §5.2).

```rust
use tf_client::{Engine, EngineConfig, Platform, NotifyStyle, BadgeState, Resume};

pub struct EngineConfig {
    pub data_dir: PathBuf,                    // hosts.json, settings.json, known_hosts, cache/<hostId>.json
    pub platform_name: String,                // "windows" | "android" | "linux" | "macos" | "web"
    pub client_app: String,                   // "teleflock-desktop" | "teleflock-android" | "teleflock-devserver"
    pub version: String,                      // app version (ClientInfo.version)
    pub hostd_bins_override: Option<PathBuf>, // dev: a tf-hostd binary (all arches) or a dist dir <triple>/tf-hostd[.exe]
}

// Requires a tokio runtime (Tauri: tauri::async_runtime::block_on(Engine::start(..))).
impl Engine {                                 // Clone (Arc inside)
    pub async fn start(cfg: EngineConfig, platform: Arc<dyn Platform>) -> (Engine, broadcast::Receiver<AppEvent>);
    pub fn subscribe_with_replay(&self) -> (Vec<AppEvent>, broadcast::Receiver<AppEvent>); // per UI subscriber
    pub fn subscribe(&self) -> broadcast::Receiver<AppEvent>;
    pub async fn call(&self, host_id: Option<&str>, method: &str, params: Value) -> Result<Value, ApiError>;
    pub fn term_input(&self, host_id: &str, term_id: &str, data: String);   // non-blocking fast path
    pub fn emit(&self, ev: AppEvent);                                         // inject (OpenAgent, AnswerNext)
    pub async fn notification_action(&self, host_id: &str, notification_id: &str,
                                     action_id: Option<&str>, reply: Option<String>) -> Result<(), ApiError>;
    pub async fn toast_action(&self, /* the same */) -> Result<(), ApiError>; // desktops: a failure posts "Not sent to …"
    pub fn open_notification(&self, host_id: &str, notification_id: &str, agent_id: Option<&str>) -> Result<(), ApiError>;
    pub fn resume(&self, why: Resume);        // Focus (desktop) | Foreground | Network (Android); nothing while parked
    pub fn app_foreground(&self, on: bool);   // Android: the whole app on/off screen (background grace, lifecycle.rs)
    pub fn app_closed(&self);                 // Android: the last activity finished: park now unless Keep me posted
    pub async fn set_keep_posted(&self, on: bool) -> Result<(), ApiError>; // the shell's tile / notification Stop
    pub fn page_closed(&self);                // Tauri: webview reload/navigation → close the page's terminals + sessions
    pub fn allow_browser_origins(&self, origins: impl IntoIterator<Item = String>); // devserver / dev webview pages
    pub async fn system_presence(&self) -> SystemPresence; // idle time + lock as the OS tells them now, 3 s at most
    pub fn in_use(&self) -> Option<&'static str>; // what a restart would cut off (browser, forward, recording, dictation, downloads)
    pub async fn shutdown(&self);             // hosts, then the TeleFlock Browser
}

pub trait Platform: Send + Sync + 'static {
    fn notify(&self, host: Option<&HostProfile>, n: &Notification, style: NotifyStyle); // None = app.notifyTest
    fn open_external(&self, url: &str) -> Result<(), ApiError>;
    fn set_keep_posted(&self, _on: bool) {}          // Android: settings.keepPosted → foreground service
    fn tailnet_library(&self) -> Option<String> { None } // Android: "libtf_tailnet.so" (Tailscale in TeleFlock)
    fn set_badge(&self, badge: BadgeState);          // { needs, running } over live hosts
    fn device_name(&self) -> String;
    fn supports_notifications(&self) -> bool { true }
    fn power(&self) -> Option<PowerState> { None }                   // this device's power source; None: can't tell
    fn watch_power(&self, changed: PowerChanged) -> bool { false }   // OS change events; false: polled while in view
}
pub struct NotifyStyle { pub sound: bool, pub silent: bool /* quiet hours */, pub reply: bool /* offer inline reply */ }
```

## Behaviour
* Background (Android, `lifecycle.rs`, architecture §5.2): connections run while the app is on screen,
  for 30 s after it left, while Keep me posted is on and while a hold lasts (Tailscale sign-in in the
  browser, an answer from a notification); otherwise every host gets `ConnCmd::Pause` (link closed,
  still wanted, `offline` "Paused while TeleFlock is in the background") and Tailscale in TeleFlock
  stops, until the app is back. Settings files of apps before 0.10.0 load `keepAlive` as `keepPosted`
  (`settings::migrate`).
* Tailscale in TeleFlock (`tailnet.rs`, `tailnet.*`, `AppEvent::Tailnet`, feature `tailnet`): the
  node from `Platform::tailnet_library` (tf-transport `EmbeddedNode`), its sign-in, status and
  sign-out; hosts it carries (`Tailnet::routes`) wait for it in `connect_and_serve` and dial through
  it (`ConnectOptions::tailnet`). Tests drive it with a fake `TailnetNode`.
* `call(None, "app.*" | "hosts.*" | "wsl.*" | "settings.*" | "tunnel.*", …)` is handled locally;
  any other method needs `Some(host_id)` and is forwarded to that host's `tf-hostd`
  (30 s timeout, `term.open` 15 s). Errors are `tf_proto::ApiError` (`not_connected` is retryable).
* `settings.set` tidies and checks what it saves (`settings::validate`). Model presets
  (`Settings.modelPresets`, apps ≥ 0.9.5): names on one line with single spaces, at most 48
  characters; models, roles and chains trimmed, empty ones dropped (an empty chain stays: no
  fallbacks). Refused (`invalid_params`): more than 32 presets, an id that is not
  `[A-Za-z0-9][A-Za-z0-9._-]` (≤ 64) or is used twice, a preset without a name, and roles or chains
  beyond what tf-hostd takes for one agent (64 roles, 64 chains of ≤ 16 fallbacks, 256-byte selectors).
* Power (`power.rs`, architecture §5.2 "Power"): `Platform::power()` is read at start, after each
  change `watch_power` reports, when the UI comes into view (`app.presence`) and every 30 s while it
  is in view where there are no change events (3 s per read); changes go out as `AppEvent::Power`
  and `app.power` answers the latest (`unsupported` where the platform has no source: the page asks
  its browser). `power::motion(&settings, power)` is the animation level in force;
  `power::{windows, macos, linux}` read each system's answers for the shell.
* `subscribe_with_replay` returns, atomically with the event stream: `Profiles`, `Settings`,
  `Tunnels`, `Power` (where the platform reads one), then per host `HostStatus` + `HostSnapshot` (cached state with a non-online status
  = stale). On `RecvError::Lagged`, call it again, resend the replay, and call `resend_sessions`
  (each session the UI has open on a `sessionSync` mirror comes again as a `reset`).
* Connection phases: `connecting → authenticating → (authRequired) → deploying → starting → online`;
  failures go to `reconnecting` (backoff 1, 2, 4 … 30 s + jitter, `attempt`, `nextRetryAt`; reset after
  60 s online) or `error` for permanent failures (unsupported arch, version mismatch, host key mismatch).
  `hosts.connect` / `resume()` retry immediately; `hosts.disconnect` → `offline` and closes the host's tunnels.
* A host that stopped answering shows in `ConnStatus.silentSince` within seconds: a request waits, no
  byte came for 1.5 s, and the ping sent then (or any other) got none for 2 s. The next byte clears it.
* Liveness: a ping every 15 s; the link closes once nothing at all arrived since a ping sent 30 s ago.
  A ping tick that comes a whole period late (system sleep, a stopped app) pings first and judges
  nothing sent before it, so waking from sleep keeps a healthy link. `resume(Resume::Focus)` checks
  only links the host has been quiet on for 20 s (15 s to answer); `Foreground` / `Network` check
  every live link (5 s).
* WSL hosts: from the first connect attempt until the host is no longer wanted (disconnect, permanent
  error, removal, quit), `wsl.exe -d <distro> --exec sleep 2147483647` keeps the distro running, so
  reconnects and backoff never let WSL stop it (and tf-hostd, herdr and the agents with it).
* Cache: `cache/<hostId>.json` (compact JSON) is written at most every 60 s and on every disconnect
  and shutdown, only when the state changed; health samples alone don't count.
* Host keys: a new SSH host key from a tailnet address (100.64.0.0/10, fd7a:115c:a1e0::/48, checked on
  the resolved peer) is pinned silently. Any other address stops in `hostKey` with
  `status.hostKey {address, algorithm, fingerprint}` and pins nothing; `hosts.trustKey {hostId,
  fingerprint}` (must equal the shown fingerprint) reconnects and pins it, `hosts.disconnect` cancels
  (→ `offline`). A key that differs from the pinned one is always `error` (`transport.hostKeyMismatch`).
* Tunnels (`tunnel.open`) only target the host's loopback: `remoteHost` ∈ `127.0.0.1` (default), `::1`,
  `localhost`; anything else is `invalid_params`. A sign-in tunnel (`localPort`) closes once the host
  lists no running sign-in on that callback port (`auth.list`, every 5 s), else 10 min after it was
  last opened (architecture §3.14).
* `timeout_for`: 30 s by default, longer for every method whose own limits on the host are longer, so
  the app is never the first to give up on what the host still does (architecture §5.2 lists them;
  the constants in `link.rs` say why). A new host method that may take longer than 30 s belongs in
  there and in `src/core/transport/ws.ts` `CORE_LIMITS`.
* On reconnect, sessions that were open get a `Session{ev: reset}` (or `ended` if gone; one hostd
  has no answer or no session for yet is tried again after 1 s, doubling up to 30 s, while it stays
  open); open terminals get `Term{ev: closed}` when the link drops.
* Mirror self-heal (`sessions::heal_due`, every 15 s): an open session whose copy here still shows a
  running tool or a streaming reply (after the last row that ended a run) 30 s after host state says the turn ended (card in review or
  done, hostd's own copy with no tool open and nothing streaming), and that heard nothing from hostd
  for 30 s, is re-opened with what it holds (`reset` to the UI, a warning in the log); the next one
  waits 60 s, doubling up to 15 min while it keeps finding the same.
* `notification_action`: `action_id` with an `answer` → `agent.answer`; `reply` text → free-text
  answer if the pending request accepts it, else `agent.prompt`; otherwise emits `OpenPage` (an
  `open:<page>` action), `OpenPresented` (an `open:presented/…` action: the agent's session with
  that document) or `OpenAgent`. Reconnects (≤ 30 s) when the host is offline. `toast_action` adds
  what a desktop needs when it fails: a notification "Not sent to ana: …" and `KeepReply` with the
  typed text. What takes a secret (`request_secret`, a form's password) has no reply field, and
  nothing typed for it is sent, kept or shown. `open_notification` (a tap, a link) opens the
  link's agent for an id this process doesn't know.
* Notifications: every hostd `notify` is emitted as `AppEvent::Notify` (the `quiet` kind of hosts before
  0.10.2 is dropped); the OS gets it when this device alerts for it (`settings::alert_kinds`:
  `needs`→notifyNeeds, `finished`→notifyFinished, `error`→notifyErrors, `presented`→notifyPresented,
  absent = on, `info` on computers only; a phone alerts for nothing that doesn't wait for the user unless
  its kind is switched on, `Notification::wanted`). A phone's finished turns and documents are switched
  off once, at the first start of 0.10.2 (`settings::quiet_phone`). During quiet hours
  `style.silent = true`, `style.sound = false`. A `notify` with an id already held (hostd merged a newer version of a
  presented document into it) changes it in place: emitted with `alert: false`, not posted again; without a change
  (sent again after a reconnect) nothing is emitted. One with `missed` is only listed, and this device alerts for a
  notification once. Of several questions that come together one rings (`style.sound`, `alert: true`): the first within
  10 s (`Inner::rings`; live ones keep to it on phones only). The hello asks for `notifyKinds` (a kind this core does not know reads as `info`) and
  `notifyMissed`. Every new link first hears what was read here in the last 24 h (`notifyRead`).
* Deploy: `uname -sm` → triple; upload `<home>/bin/tf-hostd`, `<home>/ext/teleflock-bridge.ts`,
  `<home>/omp-overlay.yml` (+ `.sha256` stamps) when the version line or content differ (release packages, `TF_RELEASE`:
  a tf-hostd by its version alone). Uploads travel packed as the host can unpack them (zstd, gzip) and
  land in a file of their own whose sha256 (`sha256sum`/`shasum -a 256`) must match before the `mv`, and an
  uploaded tf-hostd must report the expected `--version` line first (else `version_mismatch`, the
  installed one stays); the extension and the overlay share one exec;
  `TF_HOSTD_BIN` (the embedder's `hostd_bins_override`) is honoured by debug app builds only;
  `<home>` = `$TF_HOSTD_HOME` or `~/.teleflock`. Attach: `tf-hostd attach --session S
  [--relay-port P] [--replace]` (`--replace` unless the host's is newer or serves meanwhile, below).
* Uploading tf-hostd over a slow link (`deploy.rs` `HOSTD_SCRIPT`, `feed`, `Pace`; `conn.rs` `Update`, `serve`): what
  arrived stays on the host for the next attempt, no more is under way than the link carries in about 0.4 s, and a
  tf-hostd ≥ 0.10.0 on the same protocol serves the app until its own is there, which takes over on the same
  connection. `ConnStatus.hostd_update` says how far it is, or why the last attempt failed. Rules and numbers:
  architecture §5.2 "Deploy". `cargo test -p tf-client --lib deploy::`, `--test hostd_update`; lab
  `scripts/lab/hostupdate/`.
* Shared hosts never downgrade: when the installed tf-hostd is newer than this build
  (`deploy::host_is_newer`; another device runs a newer app), nothing is uploaded and the app attaches
  to it as is (`Deployed.newer`). A protocol it doesn't speak fails with `version_mismatch` and an
  "update TeleFlock on this device" hint instead of a redeploy.

## Forwarding (`src/forward.rs`)
App methods `forward.list` / `forward.save` / `forward.remove` / `forward.stop` and `AppEvent::Forwards`
(`tf_proto::forward`). Rules are saved in `data_dir/forwards.json`; `hosts.remove` drops the rules that name the
host. Every from-host link that speaks `forward` gets the offers of its enabled rules when they change; each
`fwd` stream a from-host opens is checked against the saved rule and the to-host's link, then relayed event by
event (acks included, no payload buffered; a side past the 256 KiB window is cut off). Link drops, rule changes
and `forward.stop` end the affected streams. Status: `disabled`, `waiting`, `unsupported`, `error`, `ready`.
End to end against two real daemons: `cargo test -p tf-client --test forward` (builds `tf-hostd`, or set
`TF_TEST_HOSTD`).

## Recordings (`src/recording/`)
App methods `recording.*` and `AppEvent::Recordings` (`tf_proto::recording`), one folder per recording in
`data_dir/recordings/<id>/`. Appends write straight to `frames.bin` / `frames.idx` / `events.jsonl` / `shots/`;
the microphone records `voice.wav` (feature `voice`: tf-dictation; without it voice and transcript are
`unavailable`). `recording.stop` returns `processing`; in the background `mov.rs` writes `recording.mov`
(QuickTime, Photo-JPEG at a constant 10 fps where unchanged slots share the previous frame's bytes, 16 kHz
mono PCM), `frames.idx` is switched to point into it and `frames.bin` removed, the voice is transcribed (one
at a time, reading `voice.wav` a piece at a time), then `ready`. Limits: one recording at a time (`busy`), 1 GiB
or 60 min each, 2 GiB in all (`start` answers `budget_exceeded`); checked every second while it records, appends
or not, and the core stops the recording at one itself (`append` answers `stop` with the reason). Each
`recording.render` writes `bundle/<render>/` for its upload; `recording.release` removes it. A recording left
recording or processing by a quit or crash is finished at the next start (renders left behind go); a
transcription the app ended in twice is marked failed instead of run again. `src-tauri` turns `voice` on for
desktops, `tf-devserver` has its own `voice` feature (labs).

## TeleFlock Browser (`src/browser/`)
App methods `browser.*` and `AppEvent::Browser` (`tf_proto::browser`; architecture §5.2). One Chromium per app
core (desktops and tf-devserver; Android answers `unavailable`): the configured `enginePath`, else Chrome,
Chromium, Edge or Brave found here, else the pinned Chrome for Testing (TeleFlock's own browser)
`browser.installEngine` downloads into `data_dir/browser/engine` (size and SHA-256 checked; `browser.cancelInstall`
stops it; `{start: true}` then chooses it and starts it). An engine whose organization disallows remote debugging
(`RemoteDebuggingAllowed`; its stderr line, or Chrome for Testing's policy exit) is stopped at once, marked blocked
(`config.json` `blocked`, passed over by Automatic) and replaced by TeleFlock's own browser when that is downloaded,
else it is offered (`BrowserStatus.blocked`, `browser_blocked`). Profile `data_dir/browser/profile` (one app core per
profile: `profile.lock`), headless or in its own window, DevTools on `127.0.0.1` open to the app's origins and
those of `allow_browser_origins`; restarted after crashes (1, 2, 4, 8, 16 s), stopped by `browser.stop` and
`shutdown`. Agents attach (`browser.attach`, an allowed `use_user_browser` request; at most `cap`, default 4,
others wait) through their host's `agent.browserAttach`; their connections arrive as `fwd` streams of kind
`browser` and are served by the DevTools proxy (`src/browser/proxy/`), which answers only what carries the
attachment's secret and keeps the whole browser off the embedder's own pages and the DevTools port once an agent was
attached (`off_limits.rs`). Config in `data_dir/browser/config.json`.
`cargo test -p tf-client browser` (with a real Chromium when one is found, `TF_TEST_CHROME` to pick one); lab
`scripts/lab/browser/`.

## Dictation (`src/dictation/`)
App methods `dictation.*`, `AppEvent::Dictation` and `AppEvent::DictationSession` (`tf_proto::dictation`;
architecture §5.2, §6.16) on tf-dictation, feature `voice` (`src-tauri` turns it on for the desktop and Android
apps, `tf-devserver` has its own `voice` feature); without it every method answers `unsupported`. Where the
Android app's engine can't load, `DictationState.supported` is false with `unavailable` (why) and
`dictation.install` / `dictation.start` answer `engine_unavailable`. Models in `data_dir/dictation/` (`models/<id>/`; `dictation.json`: the chosen model, language
and microphone). `dictation.install` downloads on a thread of its own (resumable, every file's SHA-256 checked,
`AppEvent::Dictation` at most every 250 ms); the first model installed becomes the chosen one; removing the chosen
one ends its sessions and hands over to another installed model, the one recommended for the device first.
Sessions: `dictation.start {session, locale?}` (an id of 1–64 characters the page picks) → `listening`, `partial`,
`final`, `error` and always `end` last, under that id; one at a time (a start stops the running one). A session is
registered before the microphone opens, so a stop, a cancel, a page close (`Engine::page_closed`) or another start
while it opens reaches it once it started. Start errors carry hints: no model (Settings → Dictation), a microphone
the system refused (where to allow it on macOS and Windows). `cargo test -p tf-client --features voice --lib
dictation::` (a fake engine and sparse model files); lab `scripts/lab/dictation/`.

## Embedded artifacts
`build.rs` embeds `$TF_HOSTD_DIST/<triple>/tf-hostd[.exe]` (default `<workspace>/target/hostd-dist`)
for each triple present (`x86_64|aarch64-unknown-linux-musl`, `…-linux-gnu`, `x86_64|aarch64-pc-windows-msvc`,
`…-apple-darwin`), **zstd -19 compressed** (0.8.1 x86_64 musl: 20.5 → 7.3 MB) with the SHA-256 and size of
the raw binary computed at build time; deploy decompresses only when it actually uploads. The compressed
copy `scripts/build-hostd.sh` writes next to each binary (`tf-hostd[.exe].zst`) is embedded once it
decompresses to exactly that binary; otherwise `build.rs` compresses it. Either way the bytes are embedded
from `build.rs`'s own copy in `OUT_DIR` (kept while the binary is the same), never from the shared dist dir,
which another `build-hostd.sh` run may rewrite before rustc reads it. It watches
only the dist dir, not each triple's file: cargo reruns a build script on every build while one of its
watched paths is missing. Android builds skip the Windows triples. It also embeds
`host/teleflock-bridge/teleflock-bridge.ts`. Missing ones fail at deploy time with an error naming the
triple / file.

# tf-devserver
`tf-devserver --bind 127.0.0.1:7420 --data-dir <dir> [--static dist] [--hostd-bin <path>] [--token-file <file>]
[--allow-host <name[:port]>]… [--allow-origin <origin>]… [--allow-remote]`
* `GET /ws?token=<t>` (or subprotocol `teleflock.<t>`, echoed): client → `{id, hostId?, method, params}`
  and `{termIn: {hostId, termId, data}}`; server → `{id, result}` | `{id, error}` | `{event: AppEvent}`.
  Each connection starts with the replay. Missing/wrong token → 401, foreign `Origin` → 403.
* A tab that goes away (close frame, dropped TCP, or silent for 45 s: the server pings every 15 s)
  gets `term.close` for every terminal it opened and `session.close` for sessions no other tab has open.
* Every route: `Host` must be allow-listed (bind IP, `localhost`/loopback on the bound port, `--allow-host`) → else 421.
* Everything else: static files from `--static` with `index.html` fallback; none of them tells the token.
* The token: `--token-file` (only this user may read it), else the variable `TF_DEVSERVER_TOKEN`, else a random one
  per launch. Startup prints the address to open, `http://<bind>/?token=<t>`: the page needs it once per tab.
* Non-loopback `--bind` needs `--allow-remote`. Details: architecture §5.3.
