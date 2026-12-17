//! [`EmbeddedNode`]: libtf_tailnet, a Go tsnet build (`crates/tf-transport/tailnet/`, built by
//! `scripts/build-tailnet.sh`), loaded with `dlopen` and driven through its C API.
//!
//! * The library is opened once per process and never closed: a Go runtime cannot be unloaded.
//! * Every C call that can wait (start, stop, status, sign-in, sign-out, resolve, dial) runs on a
//!   tokio blocking thread.
//! * A dial returns one end of an AF_UNIX socket pair whose other end the library pumps to and
//!   from the tailnet connection, so the stream is an ordinary tokio `UnixStream`.
//! * The auth key is copied into a buffer that is zeroed right after the start call, and the
//!   caller's `String` is zeroed when copied. Go logs reach the `log` crate (target
//!   `tf_transport::tailnet`) with auth keys and the paths of URLs removed.

use std::ffi::{CStr, CString, c_char, c_void};
use std::net::IpAddr;
use std::os::fd::{FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use zeroize::Zeroize;

use super::{NodeOptions, NodeState, NodeStatus, TailnetDialer, TailnetNode, TailnetStream};
use crate::{TAILNET_REFUSED, TAILNET_TIMED_OUT, TransportError};

/// Result codes of the C API (`capi.go`).
const OK: i32 = 0;
const NOT_READY: i32 = 1;
const UNKNOWN_HOST: i32 = 2;
const REFUSED: i32 = 3;
const TIMEOUT: i32 = 4;
const DIAL: i32 = 5;
const UNAVAILABLE: i32 = 6;
const INVALID: i32 = 8;

type LogFn = unsafe extern "C" fn(level: i32, msg: *const c_char, len: usize);

/// The library's C API (see the generated `libtf_tailnet.h`).
struct Api {
    set_logger: unsafe extern "C" fn(Option<LogFn>, i32),
    new: unsafe extern "C" fn() -> i64,
    free: unsafe extern "C" fn(i64),
    start: unsafe extern "C" fn(i64, *const c_char, *const c_char, *const c_char, *const c_char, *mut *mut c_char) -> i32,
    next_status: unsafe extern "C" fn(i64, u64, i64, *mut *mut c_char) -> i32,
    login: unsafe extern "C" fn(i64, *mut *mut c_char) -> i32,
    logout: unsafe extern "C" fn(i64, *mut *mut c_char) -> i32,
    stop: unsafe extern "C" fn(i64),
    resolve: unsafe extern "C" fn(i64, *const c_char, *mut *mut c_char) -> i32,
    dial: unsafe extern "C" fn(i64, *const c_char, u16, i64, *mut i32, *mut *mut c_char) -> i32,
    network_changed: unsafe extern "C" fn(i64),
    #[cfg_attr(not(test), allow(dead_code))]
    goroutines: unsafe extern "C" fn() -> i64,
    #[cfg_attr(not(test), allow(dead_code))]
    stacks: unsafe extern "C" fn() -> *mut c_char,
    free_string: unsafe extern "C" fn(*mut c_char),
}

/// The opened library. A failed open is not remembered, so a later call can still succeed.
static API: OnceLock<Api> = OnceLock::new();
static OPENING: Mutex<()> = Mutex::new(());

fn api(library: &str) -> Result<&'static Api, TransportError> {
    if let Some(api) = API.get() {
        return Ok(api);
    }
    let _opening = OPENING.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(api) = API.get() {
        return Ok(api);
    }
    // SAFETY: the library is ours (C API in capi.go); its symbols have the declared types.
    let opened = unsafe { open(library) }.map_err(TransportError::TailnetUnavailable)?;
    let api = API.get_or_init(|| opened);
    // SAFETY: `log_line` stays valid forever and handles any thread.
    unsafe { (api.set_logger)(Some(log_line), log_level()) };
    Ok(api)
}

unsafe fn open(library: &str) -> Result<Api, String> {
    let name = CString::new(library).map_err(|_| format!("bad library path {library:?}"))?;
    // SAFETY: plain dlopen/dlsym; the handle is never closed.
    unsafe {
        let lib = libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
        if lib.is_null() {
            return Err(dl_error(&format!("could not load {library}")));
        }
        let sym = |symbol: &CStr| -> Result<*mut c_void, String> {
            let p = libc::dlsym(lib, symbol.as_ptr());
            if p.is_null() { Err(format!("{library} lacks {}: an incompatible build", symbol.to_string_lossy())) } else { Ok(p) }
        };
        macro_rules! f {
            ($name:literal) => {
                std::mem::transmute::<*mut c_void, _>(sym($name)?)
            };
        }
        Ok(Api {
            set_logger: f!(c"tf_tailnet_set_logger"),
            new: f!(c"tf_tailnet_new"),
            free: f!(c"tf_tailnet_free"),
            start: f!(c"tf_tailnet_start"),
            next_status: f!(c"tf_tailnet_next_status"),
            login: f!(c"tf_tailnet_login"),
            logout: f!(c"tf_tailnet_logout"),
            stop: f!(c"tf_tailnet_stop"),
            resolve: f!(c"tf_tailnet_resolve"),
            dial: f!(c"tf_tailnet_dial"),
            network_changed: f!(c"tf_tailnet_network_changed"),
            goroutines: f!(c"tf_tailnet_goroutines"),
            stacks: f!(c"tf_tailnet_stacks"),
            free_string: f!(c"tf_tailnet_free_string"),
        })
    }
}

fn dl_error(context: &str) -> String {
    // SAFETY: dlerror returns NULL or a NUL-terminated string valid until the next dl* call.
    let e = unsafe { libc::dlerror() };
    if e.is_null() { context.to_owned() } else { format!("{context}: {}", unsafe { CStr::from_ptr(e) }.to_string_lossy()) }
}

/// The most verbose level the app logs, numbered like `log::Level` (0 = off).
fn log_level() -> i32 {
    log::max_level() as usize as i32
}

unsafe extern "C" fn log_line(level: i32, msg: *const c_char, len: usize) {
    let _ = std::panic::catch_unwind(|| {
        // SAFETY: the library passes `len` readable bytes, valid for this call.
        let text = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(msg.cast::<u8>(), len) });
        let level = match level {
            1 => log::Level::Error,
            2 => log::Level::Warn,
            3 => log::Level::Info,
            4 => log::Level::Debug,
            _ => log::Level::Trace,
        };
        log::log!(target: "tf_transport::tailnet", level, "{text}");
    });
}

/// Takes a string the library returned (NULL → empty).
fn take_string(api: &Api, s: *mut c_char) -> String {
    if s.is_null() {
        return String::new();
    }
    // SAFETY: a NUL-terminated string from C.CString, freed exactly once here.
    let text = unsafe { CStr::from_ptr(s) }.to_string_lossy().into_owned();
    unsafe { (api.free_string)(s) };
    text
}

fn c_string(what: &str, s: &str) -> Result<CString, TransportError> {
    CString::new(s).map_err(|_| TransportError::Config(format!("{what} contains a NUL byte")))
}

fn c_path(p: &Path) -> Result<CString, TransportError> {
    CString::new(p.as_os_str().as_bytes()).map_err(|_| TransportError::Config("the tailnet state directory contains a NUL byte".into()))
}

/// A NUL-terminated copy of a secret that is zeroed on drop.
struct SecretCString(Vec<u8>);

impl SecretCString {
    /// Moves `s` in, zeroing the original.
    fn new(mut s: String) -> Result<Self, TransportError> {
        let mut buf = Vec::with_capacity(s.len() + 1);
        buf.extend_from_slice(s.as_bytes());
        s.zeroize();
        if buf.contains(&0) {
            buf.zeroize();
            return Err(TransportError::Config("the auth key contains a NUL byte".into()));
        }
        buf.push(0); // within capacity: no reallocation leaves a copy behind
        Ok(Self(buf))
    }

    fn as_ptr(&self) -> *const c_char {
        self.0.as_ptr().cast()
    }
}

impl Drop for SecretCString {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

fn parse_state(s: &str) -> NodeState {
    match s {
        "Starting" => NodeState::Starting,
        "NeedsLogin" => NodeState::NeedsLogin,
        "NeedsMachineAuth" => NodeState::NeedsMachineAuth,
        "Running" => NodeState::Running,
        _ => NodeState::Stopped,
    }
}

/// The status JSON of `tf_tailnet_next_status` (`nodeStatus` in node.go).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusJson {
    seq: u64,
    state: String,
    #[serde(default)]
    auth_url: Option<String>,
    #[serde(default)]
    tailnet: Option<String>,
    #[serde(default)]
    magic_dns_suffix: Option<String>,
    #[serde(default)]
    dns_name: Option<String>,
    #[serde(default)]
    ips: Vec<String>,
    #[serde(default)]
    user: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    key_expiry_ms: Option<i64>,
    #[serde(default)]
    expired: bool,
    #[serde(default)]
    error: Option<String>,
}

fn parse_status(json: &str) -> Result<NodeStatus, TransportError> {
    let s: StatusJson =
        serde_json::from_str(json).map_err(|e| TransportError::TailnetUnavailable(format!("unreadable node status: {e}")))?;
    Ok(NodeStatus {
        seq: s.seq,
        state: parse_state(&s.state),
        auth_url: s.auth_url,
        tailnet: s.tailnet,
        magic_dns_suffix: s.magic_dns_suffix,
        dns_name: s.dns_name,
        ips: s.ips.iter().filter_map(|ip| ip.parse().ok()).collect(),
        user: s.user,
        tags: s.tags,
        key_expiry_ms: s.key_expiry_ms,
        expired: s.expired,
        error: s.error,
    })
}

/// An error code of a call that is not a dial or resolve.
fn call_error(code: i32, msg: String) -> TransportError {
    match code {
        NOT_READY => TransportError::TailnetNotReady { state: parse_state(&msg) },
        UNAVAILABLE => TransportError::TailnetUnavailable(msg),
        INVALID => TransportError::Config(msg),
        _ => TransportError::Io(msg),
    }
}

/// An error code of a resolve or dial of `host:port`.
fn dial_error(code: i32, msg: String, host: &str, port: u16, timeout: Duration) -> TransportError {
    let addr = format!("{host}:{port}");
    match code {
        UNKNOWN_HOST => TransportError::TailnetUnknownHost { host: host.to_owned(), tailnet: Some(msg).filter(|t| !t.is_empty()) },
        REFUSED => TransportError::TailnetDial { addr, detail: TAILNET_REFUSED.into() },
        TIMEOUT => TransportError::TailnetDial { addr, detail: format!("{TAILNET_TIMED_OUT} after {} s", timeout.as_secs().max(1)) },
        DIAL => TransportError::TailnetDial { addr, detail: msg },
        other => call_error(other, msg),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, TransportError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| TransportError::TailnetUnavailable(format!("tailnet call failed: {e}")))
}

/// The embedded Tailscale node. Several can run in one process (each with its own state
/// directory); they share the library.
pub struct EmbeddedNode {
    api: &'static Api,
    handle: i64,
}

impl std::fmt::Debug for EmbeddedNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmbeddedNode").field("handle", &self.handle).finish()
    }
}

impl EmbeddedNode {
    /// A new, stopped node from `library` (on Android `"libtf_tailnet.so"`, found in the APK's
    /// native library directory). The library is opened by the first successful call; later
    /// calls reuse it whatever `library` they name.
    pub fn load(library: &str) -> Result<Arc<Self>, TransportError> {
        let api = api(library)?;
        // SAFETY: plain call into the library.
        let handle = unsafe { (api.new)() };
        Ok(Arc::new(Self { api, handle }))
    }

    /// Calls `f` with an out-parameter for the library's message and maps a failure code.
    async fn call(&self, f: impl FnOnce(&'static Api, i64, *mut *mut c_char) -> i32 + Send + 'static) -> Result<(), TransportError> {
        let (api, h) = (self.api, self.handle);
        blocking(move || {
            let mut msg = ptr::null_mut();
            let code = f(api, h, &mut msg);
            let msg = take_string(api, msg);
            if code == OK { Ok(()) } else { Err(call_error(code, msg)) }
        })
        .await?
    }

    #[cfg(test)]
    fn goroutines(&self) -> i64 {
        // SAFETY: plain call into the library.
        unsafe { (self.api.goroutines)() }
    }

    #[cfg(test)]
    fn stacks(&self) -> String {
        // SAFETY: plain call into the library; the string is ours to free.
        take_string(self.api, unsafe { (self.api.stacks)() })
    }
}

impl Drop for EmbeddedNode {
    fn drop(&mut self) {
        let (api, h) = (self.api, self.handle);
        // Stopping waits for the node's goroutines: never on the (possibly async) dropping thread.
        let _ = std::thread::Builder::new().name("tailnet-free".into()).spawn(move || unsafe { (api.free)(h) });
    }
}

#[async_trait::async_trait]
impl TailnetDialer for EmbeddedNode {
    async fn resolve(&self, host: &str) -> Result<IpAddr, TransportError> {
        let (api, h, name) = (self.api, self.handle, c_string("the host name", host)?);
        let (code, out) = blocking(move || {
            let mut out = ptr::null_mut();
            // SAFETY: valid NUL-terminated input; `out` receives a library string.
            let code = unsafe { (api.resolve)(h, name.as_ptr(), &mut out) };
            (code, take_string(api, out))
        })
        .await?;
        if code != OK {
            return Err(dial_error(code, out, host, 0, Duration::ZERO));
        }
        out.parse().map_err(|_| TransportError::TailnetUnavailable(format!("the node resolved {host} to {out:?}")))
    }

    async fn dial(&self, host: &str, port: u16, timeout: Duration) -> Result<TailnetStream, TransportError> {
        let (api, h, name) = (self.api, self.handle, c_string("the host name", host)?);
        let ms = i64::try_from(timeout.as_millis()).unwrap_or(i64::MAX);
        let (code, out, fd) = blocking(move || {
            let (mut out, mut fd) = (ptr::null_mut(), -1);
            // SAFETY: valid NUL-terminated input; `fd` and `out` receive the results.
            let code = unsafe { (api.dial)(h, name.as_ptr(), port, ms, &mut fd, &mut out) };
            // Owned at once, so a cancelled dial closes the socket rather than leaking it.
            // SAFETY: on success the library hands the descriptor over to us.
            let fd = (code == OK && fd >= 0).then(|| unsafe { OwnedFd::from_raw_fd(fd) });
            (code, take_string(api, out), fd)
        })
        .await?;
        let Some(fd) = fd.filter(|_| code == OK) else {
            return Err(dial_error(code, out, host, port, timeout));
        };
        let peer: IpAddr = out.parse().map_err(|_| TransportError::TailnetUnavailable(format!("the node dialed {host} at {out:?}")))?;
        let std = std::os::unix::net::UnixStream::from(fd);
        std.set_nonblocking(true).map_err(TransportError::io)?;
        let stream = tokio::net::UnixStream::from_std(std).map_err(TransportError::io)?;
        Ok(TailnetStream { stream: Box::new(stream), peer })
    }
}

#[async_trait::async_trait]
impl TailnetNode for EmbeddedNode {
    async fn start(&self, mut opts: NodeOptions) -> Result<(), TransportError> {
        let key = opts.auth_key.take().map(SecretCString::new).transpose()?;
        let dir = c_path(&opts.dir)?;
        let hostname = c_string("the device name", &opts.hostname)?;
        let control = opts.control_url.as_deref().map(|u| c_string("the control URL", u)).transpose()?;
        self.call(move |api, h, msg| {
            let key_ptr = key.as_ref().map_or(ptr::null(), SecretCString::as_ptr);
            let control_ptr = control.as_ref().map_or(ptr::null(), |c| c.as_ptr());
            // SAFETY: valid NUL-terminated inputs (or NULL) that outlive the call.
            let code = unsafe { (api.start)(h, dir.as_ptr(), hostname.as_ptr(), key_ptr, control_ptr, msg) };
            drop(key); // zeroes the key
            code
        })
        .await
    }

    async fn next_status(&self, after: u64, wait: Duration) -> Result<NodeStatus, TransportError> {
        let (api, h) = (self.api, self.handle);
        let ms = i64::try_from(wait.as_millis()).unwrap_or(i64::MAX);
        let (code, out) = blocking(move || {
            let mut out = ptr::null_mut();
            // SAFETY: `out` receives a library string.
            let code = unsafe { (api.next_status)(h, after, ms, &mut out) };
            (code, take_string(api, out))
        })
        .await?;
        if code != OK {
            return Err(call_error(code, out));
        }
        parse_status(&out)
    }

    async fn login(&self) -> Result<(), TransportError> {
        // SAFETY: plain call; `msg` receives a library string.
        self.call(|api, h, msg| unsafe { (api.login)(h, msg) }).await
    }

    async fn logout(&self) -> Result<(), TransportError> {
        // SAFETY: as above.
        self.call(|api, h, msg| unsafe { (api.logout)(h, msg) }).await
    }

    async fn stop(&self) {
        let (api, h) = (self.api, self.handle);
        // SAFETY: plain call into the library.
        let _ = blocking(move || unsafe { (api.stop)(h) }).await;
    }

    fn network_changed(&self) {
        // SAFETY: plain call; it does not block.
        unsafe { (self.api.network_changed)(self.handle) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_json() {
        let full = r#"{"seq":7,"state":"Running","authUrl":"https://login.example/a/x","tailnet":"example.com",
            "magicDnsSuffix":"tail1234.ts.net","dnsName":"phone.tail1234.ts.net","ips":["100.101.1.2","fd7a:115c:a1e0::2","bogus"],
            "user":"me@example.com","tags":["tag:phone"],"keyExpiryMs":1767225600000,"expired":true,"error":"oops"}"#;
        let s = parse_status(full).unwrap();
        assert_eq!(
            s,
            NodeStatus {
                seq: 7,
                state: NodeState::Running,
                auth_url: Some("https://login.example/a/x".into()),
                tailnet: Some("example.com".into()),
                magic_dns_suffix: Some("tail1234.ts.net".into()),
                dns_name: Some("phone.tail1234.ts.net".into()),
                ips: vec!["100.101.1.2".parse().unwrap(), "fd7a:115c:a1e0::2".parse().unwrap()],
                user: Some("me@example.com".into()),
                tags: vec!["tag:phone".into()],
                key_expiry_ms: Some(1_767_225_600_000),
                expired: true,
                error: Some("oops".into()),
            }
        );
        let bare = parse_status(r#"{"seq":0,"state":"Stopped","ips":[],"tags":[],"expired":false}"#).unwrap();
        assert_eq!(bare, NodeStatus::default());
        for (name, state) in
            [("Starting", NodeState::Starting), ("NeedsLogin", NodeState::NeedsLogin), ("NeedsMachineAuth", NodeState::NeedsMachineAuth)]
        {
            assert_eq!(parse_state(name), state);
        }
    }

    #[test]
    fn errors_map_to_transport_errors() {
        let t = Duration::from_secs(15);
        let e = dial_error(UNKNOWN_HOST, "example.com".into(), "devbox", 22, t);
        assert!(matches!(&e, TransportError::TailnetUnknownHost { host, tailnet: Some(n) } if host == "devbox" && n == "example.com"));
        assert_eq!((e.code(), e.retryable()), ("transport.tailnetUnknownHost", false));
        assert_eq!(e.to_string(), "no device devbox in tailnet example.com");
        let e = dial_error(UNKNOWN_HOST, String::new(), "devbox", 22, t);
        assert!(matches!(e, TransportError::TailnetUnknownHost { tailnet: None, .. }));

        let e = dial_error(REFUSED, "connect: connection was refused".into(), "devbox", 22, t);
        assert!(matches!(&e, TransportError::TailnetDial { addr, detail } if addr == "devbox:22" && detail == TAILNET_REFUSED));
        assert_eq!((e.code(), e.retryable()), ("transport.tailnetDial", true));
        assert!(e.hint().unwrap().contains("`tailscale set --ssh`"), "{e:?}");

        let e = dial_error(TIMEOUT, "context deadline exceeded".into(), "100.101.1.5", 2222, t);
        assert!(matches!(&e, TransportError::TailnetDial { detail, .. } if detail == "timed out after 15 s"));
        let hint = e.hint().unwrap();
        assert!(hint.contains("port 2222") && hint.contains("tagged auth key"), "{hint}");

        let e = dial_error(DIAL, "network is unreachable".into(), "devbox", 22, t);
        assert!(matches!(&e, TransportError::TailnetDial { detail, .. } if detail == "network is unreachable"));
        assert!(e.hint().unwrap().contains("online"));

        let e = dial_error(NOT_READY, "NeedsLogin".into(), "devbox", 22, t);
        assert!(matches!(e, TransportError::TailnetNotReady { state: NodeState::NeedsLogin }));
        assert_eq!((e.code(), e.retryable()), ("transport.tailnetNotReady", true));
        assert_eq!(e.to_string(), "Tailscale in TeleFlock is not signed in");
        assert!(e.hint().unwrap().contains("Sign in"));
        let e = call_error(NOT_READY, "NeedsMachineAuth".into());
        assert!(e.hint().unwrap().contains("admin console"));

        let e = call_error(UNAVAILABLE, "no space left".into());
        assert!(matches!(&e, TransportError::TailnetUnavailable(m) if m == "no space left"));
        assert_eq!((e.code(), e.retryable()), ("transport.tailnetUnavailable", false));
        assert!(matches!(call_error(INVALID, "no state directory".into()), TransportError::Config(_)));
        assert!(matches!(call_error(7, "sign-out not confirmed".into()), TransportError::Io(_)));
    }

    #[test]
    fn secret_buffer() {
        let key = SecretCString::new("tskey-auth-abc".into()).unwrap();
        assert_eq!(key.0, b"tskey-auth-abc\0");
        assert!(matches!(SecretCString::new("a\0b".into()), Err(TransportError::Config(_))));
        let opts = NodeOptions { auth_key: Some("tskey-auth-abc".into()), ..NodeOptions::default() };
        assert!(!format!("{opts:?}").contains("abc"));
    }

    /// Tests against the real library: the linux-amd64 build of `scripts/build-tailnet.sh`
    /// (or `$TF_TAILNET_LIB`). They skip when it is not built.
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    mod library {
        use std::sync::Mutex as StdMutex;
        use std::time::Instant;

        use super::*;

        /// Collects this module's log lines (the library's go to target `tf_transport::tailnet`).
        struct Capture(StdMutex<Vec<String>>);

        impl log::Log for Capture {
            fn enabled(&self, _: &log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, record: &log::Record<'_>) {
                if record.target() == "tf_transport::tailnet" {
                    self.0.lock().unwrap_or_else(|p| p.into_inner()).push(record.args().to_string());
                }
            }
            fn flush(&self) {}
        }

        static CAPTURE: Capture = Capture(StdMutex::new(Vec::new()));
        /// The library's goroutine count is process-wide: one test at a time.
        static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

        fn library() -> Option<String> {
            static LOGGER: std::sync::Once = std::sync::Once::new();
            // Before the library is opened: it reads the log level once.
            LOGGER.call_once(|| {
                let _ = log::set_logger(&CAPTURE);
                log::set_max_level(log::LevelFilter::Debug);
            });
            let path = std::env::var("TF_TAILNET_LIB").unwrap_or_else(|_| {
                concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/android-tailnet/linux-amd64/libtf_tailnet.so").into()
            });
            if Path::new(&path).exists() {
                Some(path)
            } else {
                eprintln!("skipped: {path} is not built (scripts/build-tailnet.sh linux)");
                None
            }
        }

        struct TempDir(std::path::PathBuf);

        impl TempDir {
            fn new(tag: &str) -> Self {
                let p = std::env::temp_dir().join(format!("tf-tailnet-{tag}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&p);
                std::fs::create_dir_all(&p).unwrap();
                Self(p)
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        /// A control URL nothing answers at: the port is bound but not listening.
        fn dead_control() -> (tokio::net::TcpSocket, String) {
            let sock = tokio::net::TcpSocket::new_v4().unwrap();
            sock.bind("127.0.0.1:0".parse().unwrap()).unwrap();
            let port = sock.local_addr().unwrap().port();
            (sock, format!("http://127.0.0.1:{port}"))
        }

        async fn wait_for(node: &EmbeddedNode, within: Duration, f: impl Fn(&NodeStatus) -> bool) -> NodeStatus {
            let deadline = Instant::now() + within;
            let mut st = node.next_status(0, Duration::ZERO).await.unwrap();
            while !f(&st) {
                let left = deadline.saturating_duration_since(Instant::now());
                assert!(!left.is_zero(), "status not reached within {within:?}; last: {st:?}");
                st = node.next_status(st.seq, left).await.unwrap();
            }
            st
        }

        /// Waits until the library has at most `max` goroutines.
        async fn settle(node: &EmbeddedNode, max: i64) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while node.goroutines() > max {
                assert!(Instant::now() < deadline, "{} goroutines left, want <= {max}:\n{}", node.goroutines(), node.stacks());
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn without_control_server() {
            let Some(lib) = library() else { return };
            let _serial = SERIAL.lock().await;
            let dir = TempDir::new("nocontrol");
            let (_closed, control) = dead_control();
            let node = EmbeddedNode::load(&lib).unwrap();
            let st = node.next_status(0, Duration::ZERO).await.unwrap();
            assert_eq!((st.seq, st.state), (0, NodeState::Stopped));
            assert!(matches!(node.resolve("devbox").await, Err(TransportError::TailnetNotReady { state: NodeState::Stopped })));
            let goroutines = node.goroutines();

            const KEY: &str = "secret-marker-5f1d0c";
            let opts = NodeOptions {
                dir: dir.0.join("node"),
                hostname: "tf-test".into(),
                auth_key: Some(KEY.into()),
                control_url: Some(control.clone()),
            };
            node.start(opts.clone()).await.unwrap();
            let st = wait_for(&node, Duration::from_secs(20), |s| s.state == NodeState::NeedsLogin).await;
            assert!(st.seq > 0);
            assert_eq!((&st.auth_url, &st.dns_name, &st.user, &st.ips), (&None, &None, &None, &vec![]), "{st:?}");
            assert!(dir.0.join("node/tailscaled.state").exists());

            // Not signed in: no dial waits for the timeout, nothing is resolved.
            let t0 = Instant::now();
            let err = node.dial("devbox", 22, Duration::from_secs(10)).await.unwrap_err();
            assert!(matches!(err, TransportError::TailnetNotReady { state: NodeState::NeedsLogin }), "{err:?}");
            assert!(t0.elapsed() < Duration::from_secs(5));
            assert!(matches!(node.resolve("100.101.1.5").await, Err(TransportError::TailnetNotReady { state: NodeState::NeedsLogin })));

            // A sign-in without the key restarts the node; the URL cannot come from a dead server.
            node.login().await.unwrap();
            node.network_changed();
            let st = wait_for(&node, Duration::from_secs(20), |s| s.state == NodeState::NeedsLogin).await;
            assert_eq!(st.auth_url, None);

            // Starting a started node restarts it.
            let before = st.seq;
            node.start(NodeOptions { auth_key: None, ..opts }).await.unwrap();
            let st = wait_for(&node, Duration::from_secs(20), |s| s.state == NodeState::NeedsLogin).await;
            assert!(st.seq > before);

            node.stop().await;
            let st = node.next_status(0, Duration::ZERO).await.unwrap();
            assert_eq!(st.state, NodeState::Stopped);
            assert!(matches!(
                node.dial("devbox", 22, Duration::from_secs(1)).await,
                Err(TransportError::TailnetNotReady { state: NodeState::Stopped })
            ));
            assert!(matches!(node.login().await, Err(TransportError::TailnetNotReady { state: NodeState::Stopped })));
            node.network_changed();
            settle(&node, goroutines).await;

            let logs = CAPTURE.0.lock().unwrap().clone();
            assert!(logs.iter().any(|l| l.contains("tf-test")), "the node logged nothing: {logs:?}");
            assert!(!logs.iter().any(|l| l.contains(KEY)), "the auth key was logged");
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn stop_leaves_nothing_running() {
            let Some(lib) = library() else { return };
            let _serial = SERIAL.lock().await;
            let dir = TempDir::new("stop");
            let (_closed, control) = dead_control();
            let node = EmbeddedNode::load(&lib).unwrap();
            let goroutines = node.goroutines();
            for round in 0..2 {
                let opts = NodeOptions {
                    dir: dir.0.clone(),
                    hostname: format!("tf-stop-{round}"),
                    auth_key: None,
                    control_url: Some(control.clone()),
                };
                node.start(opts).await.unwrap();
                wait_for(&node, Duration::from_secs(20), |s| s.state == NodeState::NeedsLogin).await;
                assert!(node.goroutines() > goroutines);
                node.stop().await;
                settle(&node, goroutines).await;
            }
            // Dropping a node frees it in the library.
            drop(node);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn unusable_state_directory() {
            let Some(lib) = library() else { return };
            let _serial = SERIAL.lock().await;
            let dir = TempDir::new("baddir");
            let file = dir.0.join("not-a-dir");
            std::fs::write(&file, b"x").unwrap();
            let node = EmbeddedNode::load(&lib).unwrap();
            let goroutines = node.goroutines();
            let opts = NodeOptions { dir: file, hostname: "tf-test".into(), ..NodeOptions::default() };
            let err = node.start(opts).await.unwrap_err();
            assert!(matches!(&err, TransportError::TailnetUnavailable(m) if m.contains("not-a-dir")), "{err:?}");
            let st = node.next_status(0, Duration::ZERO).await.unwrap();
            assert_eq!(st.state, NodeState::Stopped);
            assert!(st.error.is_some_and(|e| e.contains("not-a-dir")));
            settle(&node, goroutines).await;
            assert!(matches!(EmbeddedNode::load("/nonexistent/libtf_tailnet.so").map(|_| ()), Ok(())), "the open library is reused");
        }
    }
}
