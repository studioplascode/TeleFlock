//! The browser manager with a real Chromium: `TF_TEST_CHROME`, else a browser installed here,
//! else a Chrome for Testing in Playwright's or Puppeteer's cache. Without one the tests say so
//! and pass. With fake browsers (scripts): an engine the organization's policy blocks, and
//! TeleFlock's own browser taking over.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tf_proto::{
    ApiError, AppEvent, BrowserAttachment, BrowserConfig, BrowserFallback, BrowserInstall, BrowserScope, BrowserState, BrowserStatus, HostProfile,
    Notification,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use super::{Fallback, automatic, fallback};
use crate::engine::{Engine, EngineConfig};

struct NullPlatform;
impl crate::platform::Platform for NullPlatform {
    fn notify(&self, _: Option<&HostProfile>, _: &Notification, _: crate::platform::NotifyStyle) {}
    fn open_external(&self, _: &str) -> Result<(), ApiError> {
        Ok(())
    }
    fn set_badge(&self, _: crate::platform::BadgeState) {}
    fn device_name(&self) -> String {
        "test-device".into()
    }
}

/// A Chromium to test with, or `None` (the test is skipped).
pub(super) fn test_chrome() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TF_TEST_CHROME").map(PathBuf::from).filter(|p| super::discover::runnable(p)) {
        return Some(p);
    }
    if let Some((_, p)) = super::discover::found(std::env::consts::OS, &|k| std::env::var_os(k), None).into_iter().next() {
        return Some(p);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    for cache in [home.join(".cache/ms-playwright"), home.join(".cache/puppeteer/chrome")] {
        let Ok(entries) = std::fs::read_dir(&cache) else { continue };
        let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        dirs.sort();
        for d in dirs.iter().rev() {
            for rel in ["chrome-linux64/chrome", "chrome-linux/chrome"] {
                let p = d.join(rel);
                if super::discover::runnable(&p) {
                    return Some(p);
                }
            }
            // Puppeteer: `<platform>-<version>/chrome-linux64/chrome`.
            if let Ok(inner) = std::fs::read_dir(d) {
                for e in inner.flatten() {
                    let p = e.path().join("chrome");
                    if super::discover::runnable(&p) {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

async fn engine(dir: &Path) -> (Engine, tokio::sync::broadcast::Receiver<AppEvent>) {
    let cfg = EngineConfig {
        data_dir: dir.to_path_buf(),
        platform_name: std::env::consts::OS.into(),
        client_app: "teleflock-test".into(),
        version: "0.0.0".into(),
        hostd_bins_override: None,
    };
    Engine::start(cfg, Arc::new(NullPlatform)).await
}

async fn call(e: &Engine, method: &str, params: Value) -> Result<Value, ApiError> {
    e.call(None, method, params).await
}

async fn status(e: &Engine) -> BrowserStatus {
    serde_json::from_value(call(e, "browser.status", json!({})).await.unwrap()).unwrap()
}

/// Waits (up to 30 s) for a status that `ok` accepts.
async fn until(e: &Engine, what: &str, ok: impl Fn(&BrowserStatus) -> bool) -> BrowserStatus {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let s = status(e).await;
        if ok(&s) {
            return s;
        }
        assert!(tokio::time::Instant::now() < deadline, "{what}: still {s:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// An unattended update waits for the browser while it is open in its own window or an attached
/// agent used it in the last minutes (or was only just let in); not for an agent that is attached
/// but long done with it, nor for a mode the stopped browser would start in.
#[tokio::test]
async fn in_use_while_shown_in_its_own_window_or_driven_by_an_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (e, _rx) = engine(dir.path()).await;
    let off = status(&e).await;
    const NOW: i64 = 100 * 60_000;
    let used = |s: &BrowserStatus| super::in_use(s, NOW).is_some();
    assert!(!used(&off));
    assert_eq!(e.in_use(), None);

    for state in [BrowserState::Starting, BrowserState::Running] {
        assert!(used(&BrowserStatus { state, headed: true, ..off.clone() }), "{state:?}");
        assert!(!used(&BrowserStatus { state, headed: false, ..off.clone() }), "{state:?}, for the panel");
    }
    assert!(!used(&BrowserStatus { state: BrowserState::Off, headed: true, ..off.clone() }));

    let downloading = |error: Option<&str>| BrowserInstall { version: "1".into(), progress: Some(40), error: error.map(str::to_owned) };
    assert!(used(&BrowserStatus { install: Some(downloading(None)), ..off.clone() }));
    assert!(!used(&BrowserStatus { install: Some(downloading(Some("the download stalled"))), ..off.clone() }));

    let agent = |since_min: i64, active_min: Option<i64>| BrowserStatus {
        state: BrowserState::Running,
        attachments: vec![BrowserAttachment {
            host_id: "h".into(),
            agent_id: "a".into(),
            agent_name: "ada".into(),
            since: NOW - since_min * 60_000,
            host_port: 9300,
            scope: BrowserScope::Session,
            connections: 1,
            active_at: active_min.map(|m| NOW - m * 60_000),
        }],
        ..off.clone()
    };
    assert!(used(&agent(60, Some(4))));
    assert!(!used(&agent(60, Some(5))), "still attached, but done with it for a while");
    assert!(used(&agent(1, None)), "just let in, no command yet");
    assert!(!used(&agent(60, None)));
    e.shutdown().await;
}

/// A DevTools connection to the browser target, as a page of `origin` opens it.
struct Cdp {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    next: u64,
}

impl Cdp {
    async fn open(ws_url: &str, origin: Option<&str>) -> Result<Cdp, String> {
        let mut req = ws_url.into_client_request().unwrap();
        if let Some(o) = origin {
            req.headers_mut().insert("Origin", o.parse().unwrap());
        }
        let (ws, _) = tokio_tungstenite::connect_async(req).await.map_err(|e| e.to_string())?;
        Ok(Cdp { ws, next: 0 })
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        self.ws.send(Message::text(json!({ "id": id, "method": method, "params": params }).to_string())).await.unwrap();
        loop {
            let m = tokio::time::timeout(Duration::from_secs(20), self.ws.next()).await.expect(method).expect(method).unwrap();
            let Message::Text(t) = m else { continue };
            let v: Value = serde_json::from_str(t.as_str()).unwrap();
            if v["id"] == id {
                assert!(v.get("error").is_none(), "{method}: {v}");
                return v["result"].clone();
            }
        }
    }
}

/// An HTTP server that sets a persistent cookie (`tf`) and a session cookie (`tfs`, no
/// `Expires`/`Max-Age`: how many company sign-ins keep theirs) on the first `/set` only, and
/// records the `Cookie` header of every request (`<path> <cookies>`).
pub(super) async fn cookie_server() -> (u16, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = c.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let cookie = req.lines().find_map(|l| l.strip_prefix("Cookie: ").or_else(|| l.strip_prefix("cookie: "))).unwrap_or("").to_string();
                let first_set = {
                    let mut log = log.lock().unwrap();
                    let first = req.starts_with("GET /set ") && !log.iter().any(|r| r.starts_with("/set "));
                    log.push(format!("{} {cookie}", req.split_whitespace().nth(1).unwrap_or("")));
                    first
                };
                // A restored `/set` tab must not set them again: the restart has to keep them.
                let set = if first_set { "Set-Cookie: tf=persisted; Max-Age=86400; Path=/\r\nSet-Cookie: tfs=session; Path=/\r\n" } else { "" };
                let body = "ok";
                let _ = c
                    .write_all(format!("HTTP/1.1 200 OK\r\n{set}Content-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                    .await;
            });
        }
    });
    (port, seen)
}

/// The pid that holds the profile (`SingletonLock` → `<host>-<pid>`).
#[cfg(unix)]
fn browser_pid(profile: &Path) -> Option<i32> {
    let t = std::fs::read_link(profile.join("SingletonLock")).ok()?;
    t.to_str()?.rsplit_once('-')?.1.parse().ok()
}

/// Processes whose command line names `profile` (Linux).
fn processes_of(profile: &Path) -> Vec<String> {
    let want = format!("--user-data-dir={}", profile.display());
    let Ok(entries) = std::fs::read_dir("/proc") else { return vec![] };
    entries
        .flatten()
        .filter_map(|e| std::fs::read(e.path().join("cmdline")).ok().map(|c| (e.file_name(), String::from_utf8_lossy(&c).replace('\0', " "))))
        .filter(|(_, c)| c.contains(&want))
        .map(|(pid, c)| format!("{} {c}", pid.to_string_lossy()))
        .collect()
}

/// Start, DevTools for the app's origins only, a page through CDP, cookies that survive a restart
/// (the persistent profile; a session cookie too: it continues where it left off), a crash
/// restarted with backoff, and nothing left running after the app core shut down.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_browser_lifecycle() {
    let Some(chrome) = test_chrome() else {
        eprintln!("browser::tests: no Chromium here (set TF_TEST_CHROME); skipped");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let (e, _rx) = engine(dir.path()).await;
    e.allow_browser_origins(["http://127.0.0.1:7420".to_string()]);
    let set = call(&e, "browser.configSet", json!({ "enginePath": chrome.to_string_lossy() })).await.unwrap();
    assert_eq!(set["enginePath"], json!(chrome.to_string_lossy()));
    assert_eq!(status(&e).await.state, BrowserState::Off);
    let off = call(&e, "browser.lockTab", json!({ "targetId": "PAGE", "locked": true })).await.unwrap_err();
    assert_eq!(off.code, "not_running", "{off:?}");

    let s: BrowserStatus = serde_json::from_value(call(&e, "browser.start", json!({})).await.unwrap()).unwrap();
    assert_eq!(s.state, BrowserState::Running, "{s:?}");
    assert!(!s.headed);
    let profile = dir.path().join("browser/profile");
    assert_eq!(Path::new(&s.profile_dir), profile);
    let (port, ws_url) = (s.cdp_port.unwrap(), s.ws_url.clone().unwrap());
    assert!(ws_url.starts_with(&format!("ws://127.0.0.1:{port}/devtools/browser/")), "{ws_url}");
    let engine = s.engine.clone().unwrap();
    assert!(engine.version.is_some(), "the engine's version was probed: {s:?}");
    eprintln!("browser::tests: {} {} at {} (DevTools on {port})", engine.name, engine.version.unwrap_or_default(), engine.path);

    // The app's own origins (and the embedder's) may open DevTools; other pages may not.
    for origin in ["tauri://localhost", "http://tauri.localhost", "http://127.0.0.1:7420"] {
        assert!(Cdp::open(&ws_url, Some(origin)).await.is_ok(), "{origin} refused");
    }
    let refused = Cdp::open(&ws_url, Some("http://evil.example")).await.err().expect("another origin is refused");
    assert!(refused.contains("403"), "{refused}");

    // A page opened through CDP sets a persistent cookie and a session cookie.
    let (http, seen) = cookie_server().await;
    let mut cdp = Cdp::open(&ws_url, Some("tauri://localhost")).await.unwrap();
    let t = cdp.call("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{http}/set") })).await;
    assert!(t["targetId"].is_string());
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let cookies = cdp.call("Storage.getCookies", json!({})).await;
        let all = cookies["cookies"].as_array().unwrap();
        if all.iter().any(|c| c["name"] == "tf") && all.iter().any(|c| c["name"] == "tfs" && c["session"] == true) {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "no cookies: {cookies}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop(cdp);
    let prefs: Value = serde_json::from_slice(&std::fs::read(profile.join("Default/Preferences")).unwrap()).unwrap();
    assert_eq!(prefs["session"]["restore_on_startup"], json!(1), "the profile continues where it left off");
    assert_eq!(prefs["net"]["network_prediction_options"], json!(2), "and preloads nothing");

    // Stop and start: both cookies are still there, and the page sends them.
    let stopped: BrowserStatus = serde_json::from_value(call(&e, "browser.stop", json!({})).await.unwrap()).unwrap();
    assert_eq!(stopped.state, BrowserState::Off);
    assert!(processes_of(&profile).is_empty(), "{:?}", processes_of(&profile));
    let s: BrowserStatus = serde_json::from_value(call(&e, "browser.start", json!({})).await.unwrap()).unwrap();
    assert_eq!(s.state, BrowserState::Running);
    let mut cdp = Cdp::open(s.ws_url.as_ref().unwrap(), None).await.unwrap();
    let echo = cdp.call("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{http}/echo") })).await["targetId"].as_str().unwrap().to_string();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !seen.lock().unwrap().iter().any(|r| r.starts_with("/echo") && r.contains("tf=persisted") && r.contains("tfs=session")) {
        assert!(tokio::time::Instant::now() < deadline, "the cookies did not survive the restart: {:?}", seen.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop(cdp);

    // The user locks their tab for agents, and unlocks it.
    let lock = |on: bool| call(&e, "browser.lockTab", json!({ "targetId": echo, "locked": on }));
    let locked: BrowserStatus = serde_json::from_value(lock(true).await.unwrap()).unwrap();
    assert_eq!(locked.locked_tabs, [echo.as_str()]);
    let unlocked: BrowserStatus = serde_json::from_value(lock(false).await.unwrap()).unwrap();
    assert!(unlocked.locked_tabs.is_empty());
    lock(true).await.unwrap();

    // A crash: started again on its own.
    #[cfg(unix)]
    {
        let pid = browser_pid(&profile).expect("the profile's lock names the browser");
        // SAFETY: the browser this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        let before = s.cdp_port;
        let back = until(&e, "restarted after the crash", |s| s.state == BrowserState::Running && s.cdp_port != before).await;
        assert!(back.ws_url.is_some());
        assert!(back.locked_tabs.is_empty(), "a new browser process forgets the locks: {back:?}");
    }

    // Shutting the app core down stops it: nothing of it is left.
    e.shutdown().await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !processes_of(&profile).is_empty() {
        assert!(tokio::time::Instant::now() < deadline, "left running: {:?}", processes_of(&profile));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// In its own window, the user closes its last window: the browser comes back headless with the
/// session cookie it had (Linux with a display; elsewhere closing the last window does not quit).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_cookie_survives_closing_its_window() {
    let Some(chrome) = test_chrome() else {
        eprintln!("browser::tests: no Chromium here (set TF_TEST_CHROME); skipped");
        return;
    };
    if !cfg!(target_os = "linux") || std::env::var_os("DISPLAY").is_none() {
        eprintln!("browser::tests: no display (set DISPLAY); a_session_cookie_survives_closing_its_window skipped");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let (e, _rx) = engine(dir.path()).await;
    call(&e, "browser.configSet", json!({ "enginePath": chrome.to_string_lossy() })).await.unwrap();
    let s: BrowserStatus = serde_json::from_value(call(&e, "browser.start", json!({ "headed": true })).await.unwrap()).unwrap();
    assert!(s.state == BrowserState::Running && s.headed, "{s:?}");
    let (http, seen) = cookie_server().await;
    let mut cdp = Cdp::open(s.ws_url.as_ref().unwrap(), None).await.unwrap();
    cdp.call("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{http}/set") })).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !cdp.call("Storage.getCookies", json!({})).await["cookies"].as_array().unwrap().iter().any(|c| c["name"] == "tfs") {
        assert!(tokio::time::Instant::now() < deadline, "no session cookie");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // The user closes every tab: the window goes, the browser quits and comes back headless.
    let targets = cdp.call("Target.getTargets", json!({})).await;
    for t in targets["targetInfos"].as_array().unwrap().iter().filter(|t| t["type"] == "page") {
        cdp.ws.send(Message::text(json!({ "id": 900, "method": "Target.closeTarget", "params": { "targetId": t["targetId"] } }).to_string())).await.unwrap();
    }
    drop(cdp);
    let back = until(&e, "running headless again", |x| x.state == BrowserState::Running && !x.headed && x.cdp_port != s.cdp_port).await;
    let mut cdp = Cdp::open(back.ws_url.as_ref().unwrap(), None).await.unwrap();
    cdp.call("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{http}/echo") })).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !seen.lock().unwrap().iter().any(|r| r.starts_with("/echo") && r.contains("tfs=session")) {
        assert!(tokio::time::Instant::now() < deadline, "the session cookie did not survive: {:?}", seen.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop(cdp);
    e.shutdown().await;
}

/// One app core per profile: a second core on the same data dir cannot start the browser while
/// the first runs it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_core_per_profile() {
    let Some(chrome) = test_chrome() else {
        eprintln!("browser::tests: no Chromium here (set TF_TEST_CHROME); skipped");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let (a, _ra) = engine(dir.path()).await;
    call(&a, "browser.configSet", json!({ "enginePath": chrome.to_string_lossy() })).await.unwrap();
    call(&a, "browser.start", json!({})).await.unwrap();
    let (b, _rb) = engine(dir.path()).await;
    let err = call(&b, "browser.start", json!({})).await.unwrap_err();
    assert!(err.message.contains("another TeleFlock"), "{err:?}");
    assert_eq!(status(&b).await.state, BrowserState::Error);
    a.shutdown().await;
    b.shutdown().await;
    assert!(processes_of(&dir.path().join("browser/profile")).is_empty());
}

/// TeleFlock's own browser takes over a blocked engine when it is downloaded, is offered when it
/// is not, and nothing is left when it is blocked too; Automatic passes over blocked engines.
#[test]
fn fallback_decision() {
    let own = Path::new("/d/browser/engine/156.0.8078.80/chrome-linux64/chrome");
    let own_path = own.to_string_lossy().into_owned();
    let chrome = "/opt/google/chrome/chrome";
    let marked = vec![chrome.to_string()];
    assert_eq!(fallback(chrome, Some((own, true)), &marked), Fallback::Switch(own.to_path_buf()));
    assert_eq!(fallback(chrome, Some((own, false)), &marked), Fallback::Offer);
    let both = vec![chrome.to_string(), own_path.clone()];
    assert_eq!(fallback(chrome, Some((own, true)), &both), Fallback::Nothing, "its own browser is blocked too");
    assert_eq!(fallback(chrome, Some((own, false)), &both), Fallback::Nothing, "no download of a browser blocked here");
    assert_eq!(fallback(&own_path, Some((own, true)), &[own_path.clone()]), Fallback::Nothing, "its own browser is the one that refused");
    assert_eq!(fallback(chrome, None, &marked), Fallback::Nothing, "no build for this computer");
    let found = ["/opt/google/chrome/chrome", "/opt/microsoft/msedge/msedge"];
    let path = |p: &&str| p.to_string();
    assert_eq!(automatic(&found, path, &[]), Some(&found[0]));
    assert_eq!(automatic(&found, path, &marked), Some(&found[1]), "Automatic passes over a blocked engine");
    assert_eq!(automatic(&found, path, &[found[0].into(), found[1].into()]), Some(&found[0]), "every one blocked: policies change");
}

/// A program at `path` running `body` (sh). It answers `--version` as `product`, and counts its
/// runs in `<path>.runs` and keeps its last pid in `<path>.pid`.
#[cfg(unix)]
fn fake_browser(path: &Path, product: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let script = format!("#!/bin/sh\n[ \"$1\" = --version ] && {{ echo '{product}'; exit 0; }}\necho run >> \"$0.runs\"\necho $$ > \"$0.pid\"\n{body}\n");
    std::fs::write(path, script).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// What Chrome and Edge do when the organization's policy disallows remote debugging: say so, and
/// run on without a DevTools port.
#[cfg(unix)]
const REFUSES: &str = "printf '\\nDevTools remote debugging is disallowed by the system admin.\\n' >&2\nexec sleep 30";

/// A browser that starts: its `DevToolsActivePort` names a port nothing listens on.
#[cfg(unix)]
fn opens_port() -> String {
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    format!("for a in \"$@\"; do case \"$a\" in --user-data-dir=*) dir=\"${{a#--user-data-dir=}}\";; esac; done\nprintf '{port}\\n/devtools/browser/fake\\n' > \"$dir/DevToolsActivePort\"\nexec sleep 60")
}

#[cfg(unix)]
fn runs(path: &Path) -> usize {
    std::fs::read_to_string(format!("{}.runs", path.display())).map(|s| s.lines().count()).unwrap_or(0)
}

#[cfg(unix)]
fn still_running(path: &Path) -> bool {
    let pid: i32 = std::fs::read_to_string(format!("{}.pid", path.display())).unwrap().trim().parse().unwrap();
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// The user's engine is blocked by the organization's policy. Before TeleFlock's own browser is
/// downloaded, a start fails at once and offers it; "Use TeleFlock's browser" with it downloaded
/// chooses it and starts it. A start of the blocked engine (chosen again: policies change) runs
/// TeleFlock's own browser instead, chooses it and says why once; later starts go straight to it.
/// Its own browser blocked too: nothing is left. The marks are kept on disk.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn policy_blocked_engine_falls_back_to_own_browser() {
    let dir = tempfile::tempdir().unwrap();
    let Some(own) = super::install::program(&dir.path().join("browser/engine")) else {
        eprintln!("browser::tests: no Chrome for Testing build for this computer; skipped");
        return;
    };
    let own_path = own.to_string_lossy().into_owned();
    let chrome = dir.path().join("bin/google-chrome");
    let chrome_path = chrome.to_string_lossy().into_owned();
    fake_browser(&chrome, "Google Chrome 156.0.7531.42", REFUSES);
    let (e, _rx) = engine(dir.path()).await;
    let choose = |path: &str| call(&e, "browser.configSet", json!({ "enginePath": path }));
    choose(&chrome_path).await.unwrap();
    let saved_blocks = || -> Value { serde_json::from_slice::<Value>(&std::fs::read(dir.path().join("browser/config.json")).unwrap()).unwrap()["blocked"].clone() };

    // Not downloaded: the start fails at once (no 30 s wait), offering TeleFlock's own browser.
    let t = tokio::time::Instant::now();
    let err = call(&e, "browser.start", json!({})).await.unwrap_err();
    assert!(t.elapsed() < Duration::from_secs(10), "took {:?}", t.elapsed());
    assert_eq!(err.code, "browser_blocked", "{err:?}");
    assert!(!still_running(&chrome), "the blocked browser was stopped");
    let s = status(&e).await;
    assert_eq!(s.state, BrowserState::Error);
    let b = s.blocked.expect("the block is in the status");
    assert_eq!((b.fallback, b.engine.path.as_str(), b.engine.blocked), (BrowserFallback::Offer, chrome_path.as_str(), true));
    assert!(b.download.is_some_and(|d| !d.installed && d.size.is_some()), "the offer says what it downloads");
    assert_eq!(saved_blocks(), json!([chrome_path]));

    // "Use TeleFlock's browser" (here already downloaded): chosen, started.
    fake_browser(&own, "Google Chrome for Testing 156.0.8078.80", &opens_port());
    call(&e, "browser.installEngine", json!({ "start": true })).await.unwrap();
    let s = until(&e, "TeleFlock's own browser runs", |s| s.state == BrowserState::Running).await;
    assert!(s.engine.as_ref().is_some_and(|x| x.path == own_path && x.builtin), "{s:?}");
    let config: BrowserConfig = serde_json::from_value(call(&e, "browser.config", json!({})).await.unwrap()).unwrap();
    assert_eq!(config.engine_path.as_deref(), Some(own_path.as_str()));
    assert!(config.engines.iter().any(|x| x.path == own_path && x.builtin && !x.blocked), "{config:?}");
    call(&e, "browser.stop", json!({})).await.unwrap();

    // The user chooses the blocked engine again; the mark stays until it starts fine. A start runs
    // TeleFlock's own browser instead, chosen from now on, and says why.
    choose(&chrome_path).await.unwrap();
    assert_eq!(saved_blocks(), json!([chrome_path]), "choosing an engine keeps the marks");
    let s: BrowserStatus = serde_json::from_value(call(&e, "browser.start", json!({})).await.unwrap()).unwrap();
    assert_eq!(s.state, BrowserState::Running);
    assert_eq!(s.engine.as_ref().map(|x| x.path.as_str()), Some(own_path.as_str()));
    assert_eq!(s.blocked.as_ref().map(|b| (b.fallback, b.engine.path.as_str())), Some((BrowserFallback::Switched, chrome_path.as_str())));
    assert!(s.message.is_some(), "it says why");
    let config: BrowserConfig = serde_json::from_value(call(&e, "browser.config", json!({})).await.unwrap()).unwrap();
    assert_eq!(config.engine_path.as_deref(), Some(own_path.as_str()));
    assert_eq!(runs(&chrome), 2);

    // Later starts go straight to it, without a word.
    call(&e, "browser.stop", json!({})).await.unwrap();
    let s: BrowserStatus = serde_json::from_value(call(&e, "browser.start", json!({})).await.unwrap()).unwrap();
    assert_eq!((s.state, s.blocked.is_none(), s.message.is_none()), (BrowserState::Running, true, true), "{s:?}");
    assert_eq!(runs(&chrome), 2, "the blocked engine is not tried again");
    call(&e, "browser.stop", json!({})).await.unwrap();
    assert!(!still_running(&own), "stopped");

    // TeleFlock's own browser is blocked too: nothing is left, and a start says so.
    fake_browser(&own, "Google Chrome for Testing 156.0.8078.80", REFUSES);
    choose(&chrome_path).await.unwrap();
    let err = call(&e, "browser.start", json!({})).await.unwrap_err();
    assert_eq!(err.code, "browser_failed", "{err:?}");
    let s = status(&e).await;
    assert_eq!((s.state, s.blocked.map(|b| b.fallback)), (BrowserState::Error, Some(BrowserFallback::Unavailable)));
    assert_eq!(saved_blocks(), json!([chrome_path, own_path]));
    assert!(!still_running(&own) && !still_running(&chrome));
    e.shutdown().await;
}
