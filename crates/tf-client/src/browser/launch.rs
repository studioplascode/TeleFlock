//! Running the browser: its command line ([`args`]), its profile set to restore the last session
//! and to preload nothing ([`prepare_profile`]; the preference files' helpers [`read_prefs`],
//! [`set_pref`], [`write_prefs`]), its DevTools port (`DevToolsActivePort`,
//! [`parse_active_port`]), its process ([`spawn`], [`stop`]), the organization's policy refusing
//! it remote control ([`policy_refusal`]), freeing the profile from a browser an earlier app run
//! left behind ([`free_profile`]), and the restart schedule after crashes ([`Restarts`]).

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};

use super::cdp;

/// A browser that has not opened its DevTools port by then is given up.
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// After `Browser.close`: how long it may take to save its session and exit (a slow computer
/// with many tabs takes seconds; a kill would lose what it had not saved yet).
const CLOSE_GRACE: Duration = Duration::from_secs(12);
/// After SIGTERM, then after a kill: how long it may take to exit.
const TERM_GRACE: Duration = Duration::from_secs(3);
const KILL_GRACE: Duration = Duration::from_secs(5);
/// After it exited: how long its profile may stay held (its lock released, the files closed)
/// before the next launch.
const RELEASE_WAIT: Duration = Duration::from_secs(5);
/// Chrome's exit codes when the profile belongs to another browser process: it handed its
/// command line to that one (`CHROME_RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED`; Windows says
/// nothing on stderr then) or found the profile in use (`CHROME_RESULT_CODE_PROFILE_IN_USE`).
const EXIT_PROCESS_NOTIFIED: i32 = 24;
const EXIT_PROFILE_IN_USE: i32 = 21;
/// Lines of the browser's stderr kept for error messages.
const TAIL_LINES: usize = 30;
/// Chrome's exit code when the organization's policy disallows what it was started for
/// (`CHROME_RESULT_CODE_ACTION_DISALLOWED_BY_POLICY`): Chrome for Testing with
/// `ChromeForTestingAllowed` false ends with it at once.
const EXIT_DISALLOWED_BY_POLICY: i32 = 30;

/// Why [`spawn`] failed.
#[derive(Debug, PartialEq)]
pub(super) enum SpawnError {
    /// The organization's policy refuses this browser remote control ([`policy_refusal`]): it was
    /// stopped at once instead of waited for until [`START_TIMEOUT`].
    Blocked,
    /// Another browser process still had the profile: the launch handed itself over to it and
    /// ended ([`handed_over`]). What it said, for the message.
    ProfileBusy(String),
    /// Anything else: what happened, for the message.
    Failed(String),
}

/// An early exit (its code, what it said) means the profile belonged to another browser
/// process: Chromium hands a launch over to the process that has the profile and ends (Linux and
/// macOS say so on stderr; Windows only with the exit code), or ends when that one does not
/// answer. A switch between headless and its own window must then wait for the old process,
/// never run on a fresh session.
pub(super) fn handed_over(code: Option<i32>, said: &str) -> bool {
    matches!(code, Some(EXIT_PROCESS_NOTIFIED | EXIT_PROFILE_IN_USE)) || said.contains("Opening in existing browser session")
}

/// A line of the browser's stderr saying the organization's policy refuses it remote control.
/// `DevTools remote debugging is disallowed by the system admin.` (`RemoteDebuggingAllowed` false;
/// Chrome, Edge, Brave and Chromium print the same line, without a log prefix, and then run on
/// without a DevTools port), or Chrome for Testing's log line `… Chrome for Testing is disallowed
/// by the system admin.` (`ChromeForTestingAllowed` false; it then ends). Any case, anywhere in
/// the line.
pub(super) fn policy_refusal(line: &str) -> bool {
    let l = line.to_ascii_lowercase();
    l.contains("remote debugging is disallowed") || l.contains("chrome for testing is disallowed")
}

/// The browser's command line.
pub(super) struct Flags<'a> {
    pub profile: &'a Path,
    /// In its own window; else headless (the app's panel shows it).
    pub headed: bool,
    /// Web origins allowed on its DevTools WebSockets: the app's own.
    pub origins: &'a [String],
    /// `linux`, `macos`, `windows`.
    pub os: &'a str,
    /// The app runs as root (Linux): Chromium refuses to start its sandbox then.
    pub root: bool,
}

/// The arguments the browser runs with. The profile's secrets are kept the same way in both
/// modes, so cookies and logins stay readable when it switches between headless and its own
/// window: Linux headless mode defaults to the `basic` password store and macOS headless mode to
/// a mock keychain, so the windowed mode uses them too.
pub(super) fn args(f: &Flags) -> Vec<String> {
    let mut a = vec![
        format!("--user-data-dir={}", f.profile.display()),
        "--remote-debugging-port=0".into(),
        "--remote-debugging-address=127.0.0.1".into(),
        format!("--remote-allow-origins={}", f.origins.join(",")),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-search-engine-choice-screen".into(),
        "--hide-crash-restore-bubble".into(),
        // The last session comes back, its tabs and its session cookies (Chrome's own switch for
        // relaunching itself). The profile's preference says the same ([`prepare_profile`]),
        // but Windows outside a domain and macOS reset that preference when another program set
        // it (a tracked preference); the switch holds everywhere, headless too.
        "--restore-last-session".into(),
        // Back and forward load their page again: one the browser kept whole would come back
        // without a request, past the guard of what is off limits for agents (`proxy/monitor.rs`).
        "--disable-back-forward-cache".into(),
        // Agents' tabs run in windows nobody looks at (and headless, nobody looks at any).
        "--disable-background-timer-throttling".into(),
        "--disable-backgrounding-occluded-windows".into(),
        "--disable-renderer-backgrounding".into(),
    ];
    match f.os {
        "linux" => a.push("--password-store=basic".into()),
        "macos" => a.push("--use-mock-keychain".into()),
        _ => {}
    }
    if f.root {
        a.push("--no-sandbox".into());
    }
    if !f.headed {
        a.push("--headless=new".into());
        a.push("--window-size=1280,800".into());
    }
    a
}

/// `DevToolsActivePort` (written into the profile with `--remote-debugging-port=0`): the port on
/// its first line, the browser target's path (`/devtools/browser/<id>`) on the second.
pub(super) fn parse_active_port(text: &str) -> Option<(u16, String)> {
    let mut lines = text.lines();
    let port = lines.next()?.trim().parse::<u16>().ok().filter(|p| *p != 0)?;
    let path = lines.next()?.trim();
    (path.starts_with("/devtools/browser/") && path.len() > "/devtools/browser/".len()).then(|| (port, path.to_string()))
}

/// Chrome's "Continue where you left off" (`session.restore_on_startup`).
const RESTORE_LAST: i64 = 1;
/// Chrome's "Preload pages" turned off (`net.network_prediction_options`).
const PRELOAD_NOTHING: i64 = 2;

/// Sets the profile up for its next start (merged into `<profile>/Default/Preferences`, written
/// atomically and readable by this user only; there is none before the first start):
/// * It continues where it left off: a restart keeps the tabs and the session cookies (sites that
///   keep a sign-in only while the browser runs, many company sign-ins among them), as Chrome
///   does for its own users: switching between headless and its own window, the user closing its
///   window, the app restarting, another engine taking over.
/// * It preloads no pages: one fetched ahead (any page can ask for that, with speculation rules)
///   opens without a request, past the guard of what is off limits for agents
///   (`proxy/monitor.rs`).
///
/// Called before each start, once the last browser on the profile exited (it writes the file when
/// it quits). A file that is not JSON is replaced (the browser would set it aside and start afresh
/// too).
pub(super) fn prepare_profile(profile: &Path) -> std::io::Result<()> {
    let file = profile.join("Default").join("Preferences");
    let mut prefs = read_prefs(&file)?.unwrap_or_else(|e| {
        log::warn!("browser: {} is not JSON ({e}); writing a new one", file.display());
        Map::new()
    });
    let restore = set_pref(&mut prefs, &["session", "restore_on_startup"], json!(RESTORE_LAST));
    let preload = set_pref(&mut prefs, &["net", "network_prediction_options"], json!(PRELOAD_NOTHING));
    if restore || preload {
        write_prefs(&file, &prefs)?;
    }
    Ok(())
}

/// A preferences file of the profile (`Default/Preferences`, `Local State`): its object, or why
/// it is not one; an empty one before the first start (there is no file yet).
pub(super) fn read_prefs(file: &Path) -> std::io::Result<serde_json::Result<Map<String, Value>>> {
    match std::fs::read(file) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Ok(Map::new())),
        Err(e) => Err(e),
    }
}

/// Sets the preference at `path` (the keys of nested objects) to `value`, keeping the rest and
/// replacing what is in the way and not an object; `false` when it was so already.
pub(super) fn set_pref(prefs: &mut Map<String, Value>, path: &[&str], value: Value) -> bool {
    let Some((last, parents)) = path.split_last() else { return false };
    let mut at = prefs;
    for key in parents {
        let entry = at.entry(*key).or_insert_with(|| json!({}));
        if !entry.is_object() {
            *entry = json!({});
        }
        let Value::Object(next) = entry else { unreachable!("made an object above") };
        at = next;
    }
    if at.get(*last) == Some(&value) {
        return false;
    }
    at.insert((*last).to_string(), value);
    true
}

/// Writes a preferences file atomically, readable by this user only.
pub(super) fn write_prefs(file: &Path, prefs: &Map<String, Value>) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    crate::util::write_private(file, &serde_json::to_vec(prefs).map_err(std::io::Error::other)?)
}

/// A running browser.
pub(super) struct Proc {
    child: tokio::process::Child,
    pub pid: u32,
    pub port: u16,
    /// The browser target's DevTools WebSocket.
    pub ws_url: String,
    pub headed: bool,
    pub started: Instant,
    /// Its user data dir.
    profile: std::path::PathBuf,
    tail: Arc<Mutex<VecDeque<String>>>,
}

impl Proc {
    /// Waits for the process to end.
    pub async fn wait(&mut self) -> std::process::ExitStatus {
        match self.child.wait().await {
            Ok(st) => st,
            Err(e) => {
                log::warn!("browser {}: waiting for it failed: {e}", self.pid);
                std::future::pending().await
            }
        }
    }

    /// The last lines it wrote to stderr.
    pub fn tail(&self) -> String {
        tail_text(&self.tail)
    }
}

fn tail_text(tail: &Mutex<VecDeque<String>>) -> String {
    let t = tail.lock().unwrap();
    // Chromium's own log lines (`[1234:5678:…:ERROR:…]`) say little to a user; keep the rest.
    let plain: Vec<&str> = t.iter().map(String::as_str).filter(|l| !l.starts_with('[')).collect();
    let lines = if plain.is_empty() { t.iter().map(String::as_str).collect() } else { plain };
    lines.iter().rev().take(3).rev().copied().collect::<Vec<_>>().join(" / ")
}

/// Why an exited browser ended, for messages: the exit code or signal.
pub(super) fn describe_exit(st: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = st.signal() {
            return format!("signal {sig}");
        }
    }
    match st.code() {
        Some(c) => format!("exit code {c}"),
        None => "an unknown status".into(),
    }
}

/// Starts the browser and waits until it opened its DevTools port; stops it at once when it says
/// the organization's policy refuses it remote control ([`SpawnError::Blocked`]).
pub(super) async fn spawn(exe: &Path, args: &[String], profile: &Path, headed: bool) -> Result<Proc, SpawnError> {
    let failed = SpawnError::Failed;
    let port_file = profile.join("DevToolsActivePort");
    let _ = std::fs::remove_file(&port_file);
    std::fs::create_dir_all(profile).map_err(|e| failed(format!("can't create the profile {}: {e}", profile.display())))?;
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
    // Its own process group: stopping it reaches every process it started, and a terminal's
    // Ctrl+C meant for the app does not hit it.
    #[cfg(unix)]
    cmd.process_group(0);
    // Linux: it gets SIGTERM if the app core dies without stopping it (the runtime's worker
    // thread that started it lives as long as the app).
    #[cfg(target_os = "linux")]
    // SAFETY: prctl is async-signal-safe; nothing else runs between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| failed(format!("can't run {}: {e}", exe.display())))?;
    let pid = child.id().unwrap_or_default();
    let tail = Arc::new(Mutex::new(VecDeque::with_capacity(TAIL_LINES)));
    let refused = Arc::new(AtomicBool::new(false));
    if let Some(err) = child.stderr.take() {
        let (tail, refused) = (tail.clone(), refused.clone());
        tokio::spawn(async move {
            // Bytes, not UTF-8 lines: a line in the system's code page must not end the reading
            // (an unread pipe stalls the browser once it is full).
            let mut err = BufReader::new(err);
            let mut buf = Vec::new();
            while err.read_until(b'\n', &mut buf).await.is_ok_and(|n| n > 0) {
                let line = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
                buf.clear();
                log::debug!("browser {pid}: {line}");
                if policy_refusal(&line) {
                    refused.store(true, Ordering::Release);
                }
                let mut t = tail.lock().unwrap();
                if t.len() == TAIL_LINES {
                    t.pop_front();
                }
                t.push_back(line);
            }
        });
    }
    let deadline = Instant::now() + START_TIMEOUT;
    let profile = profile.to_path_buf();
    loop {
        if let Ok(Some(st)) = child.try_wait() {
            // Give the stderr reader a moment to take the last lines.
            tokio::time::sleep(Duration::from_millis(100)).await;
            let said = tail_text(&tail);
            if refused.load(Ordering::Acquire) || st.code() == Some(EXIT_DISALLOWED_BY_POLICY) {
                log::warn!("browser {pid}: the organization's policy refuses it ({}){}", describe_exit(&st), if said.is_empty() { String::new() } else { format!(": {said}") });
                return Err(SpawnError::Blocked);
            }
            if handed_over(st.code(), &said) {
                log::warn!("browser {pid}: another browser process still has the profile ({})", describe_exit(&st));
                return Err(SpawnError::ProfileBusy(format!("another browser process uses the TeleFlock profile ({})", describe_exit(&st))));
            }
            return Err(failed(format!("it ended at once ({}){}", describe_exit(&st), if said.is_empty() { String::new() } else { format!(": {said}") })));
        }
        if refused.load(Ordering::Acquire) {
            // It runs on without a DevTools port: nothing to wait for.
            log::warn!("browser {pid}: the organization's policy disallows remote debugging; stopping it");
            let mut p = Proc { child, pid, port: 0, ws_url: String::new(), headed, started: Instant::now(), profile, tail };
            kill(&mut p).await;
            return Err(SpawnError::Blocked);
        }
        if let Some((port, path)) = std::fs::read_to_string(&port_file).ok().as_deref().and_then(parse_active_port) {
            log::info!("browser {pid}: DevTools on 127.0.0.1:{port} ({})", if headed { "own window" } else { "headless" });
            return Ok(Proc { child, pid, port, ws_url: format!("ws://127.0.0.1:{port}{path}"), headed, started: Instant::now(), profile, tail });
        }
        if Instant::now() >= deadline {
            let mut p = Proc { child, pid, port: 0, ws_url: String::new(), headed, started: Instant::now(), profile, tail };
            let said = p.tail();
            kill(&mut p).await;
            return Err(failed(format!("it did not open its DevTools port within {} s{}", START_TIMEOUT.as_secs(), if said.is_empty() { String::new() } else { format!(": {said}") })));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Stops the browser: `Browser.close` (a clean exit: it saves its session, no "restore pages?"
/// next time; the next start restores it), then SIGTERM, then a kill; then whatever is left of its
/// process group. Returns once its profile is free again (its lock released), so the next launch
/// never meets it there: Chromium would hand that launch over to the old process and end.
pub(super) async fn stop(mut p: Proc) {
    let t = Instant::now();
    if cdp::close_browser(&p.ws_url).await.is_ok() && tokio::time::timeout(CLOSE_GRACE, p.child.wait()).await.is_ok() {
        reap_group(p.pid);
        log::info!("browser {}: closed in {} ms", p.pid, t.elapsed().as_millis());
    } else {
        log::warn!("browser {}: did not close within {} s; ending it", p.pid, CLOSE_GRACE.as_secs());
        kill(&mut p).await;
    }
    wait_released(&p.profile, RELEASE_WAIT).await;
}

/// Waits (at most `limit`) until no browser process holds `profile` any more.
pub(super) async fn wait_released(profile: &Path, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while profile_in_use(profile) {
        if Instant::now() >= deadline {
            log::warn!("browser: {} is still held by a browser process after {} s", profile.display(), limit.as_secs());
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

async fn kill(p: &mut Proc) {
    #[cfg(unix)]
    if let Ok(pid) = i32::try_from(p.pid)
        && pid > 0
    {
        // SAFETY: plain syscall on our own child.
        unsafe { libc::kill(pid, libc::SIGTERM) };
        if tokio::time::timeout(TERM_GRACE, p.child.wait()).await.is_ok() {
            reap_group(p.pid);
            return;
        }
    }
    let _ = p.child.start_kill();
    let _ = tokio::time::timeout(KILL_GRACE, p.child.wait()).await;
    reap_group(p.pid);
}

/// Kills what is left of the browser's process group (its helpers end with it, normally).
fn reap_group(pid: u32) {
    #[cfg(unix)]
    if let Ok(pid) = i32::try_from(pid)
        && pid > 0
    {
        // SAFETY: plain syscall; the group is the one the browser led.
        unsafe { libc::killpg(pid, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    let _ = pid;
}

/// A browser of an earlier app run still has the profile (the app ended without stopping it):
/// it is asked to quit over its DevTools port, else (Unix) ended by signal when its command line
/// names this profile. Chromium would hand a new launch over to it and exit otherwise.
pub(super) async fn free_profile(profile: &Path) {
    if let Some((port, path)) = std::fs::read_to_string(profile.join("DevToolsActivePort")).ok().as_deref().and_then(parse_active_port)
        && cdp::close_browser(&format!("ws://127.0.0.1:{port}{path}")).await.is_ok()
    {
        log::info!("browser: an earlier run's browser on port {port} was asked to quit");
        let deadline = Instant::now() + Duration::from_secs(10);
        while profile_in_use(profile) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    #[cfg(unix)]
    if let Some(pid) = singleton_pid(profile)
        && alive(pid)
        && runs_profile(pid, profile)
    {
        log::info!("browser: ending process {pid} of an earlier run, which still has the profile");
        // SAFETY: plain syscalls on a process whose command line names our profile.
        unsafe { libc::kill(pid, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive(pid) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if alive(pid) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
}

/// Unix: a live process holds the profile's `SingletonLock` (`<host>-<pid>`).
fn profile_in_use(profile: &Path) -> bool {
    #[cfg(unix)]
    {
        singleton_pid(profile).is_some_and(alive)
    }
    #[cfg(not(unix))]
    {
        // Windows: the profile's `lockfile` cannot be removed while a browser has it open.
        let lock = profile.join("lockfile");
        lock.exists() && std::fs::remove_file(&lock).is_err()
    }
}

#[cfg(unix)]
fn singleton_pid(profile: &Path) -> Option<i32> {
    let target = std::fs::read_link(profile.join("SingletonLock")).ok()?;
    target.to_str()?.rsplit_once('-')?.1.parse().ok().filter(|p| *p > 0)
}

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// The process's command line names `profile` as its user data dir.
#[cfg(unix)]
fn runs_profile(pid: i32, profile: &Path) -> bool {
    let want = format!("--user-data-dir={}", profile.display());
    #[cfg(target_os = "linux")]
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).map(|b| String::from_utf8_lossy(&b).replace('\0', "\n")).unwrap_or_default();
    #[cfg(not(target_os = "linux"))]
    let cmdline = std::process::Command::new("ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    cmdline.contains(&want)
}

/// Running as root: Chromium needs `--no-sandbox` then.
pub(super) fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid never fails.
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    false
}

/// When the browser crashed (or quit by itself) and how long to wait before starting it again:
/// 1, 2, 4, 8, 16 s for consecutive crashes, then it stays down (`error`). A run of at least
/// [`Restarts::STABLE`] starts the count again.
#[derive(Debug, Default)]
pub(super) struct Restarts {
    streak: u32,
}

impl Restarts {
    pub const STABLE: Duration = Duration::from_secs(60);
    pub const MAX: u32 = 5;

    /// The browser ended by itself after running `ran`: start it again after the returned delay,
    /// or (`None`) give up.
    pub fn on_exit(&mut self, ran: Duration) -> Option<Duration> {
        if ran >= Self::STABLE {
            self.streak = 0;
        }
        self.streak += 1;
        (self.streak <= Self::MAX).then(|| Duration::from_secs(1 << (self.streak - 1)))
    }

    /// The user started it: a fresh count.
    pub fn reset(&mut self) {
        self.streak = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags() {
        let origins = vec!["tauri://localhost".to_string(), "http://tauri.localhost".to_string(), "http://127.0.0.1:7420".to_string()];
        let base = Flags { profile: Path::new("/d/browser/profile"), headed: false, origins: &origins, os: "linux", root: false };
        let a = args(&base);
        for f in [
            "--user-data-dir=/d/browser/profile",
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            "--remote-allow-origins=tauri://localhost,http://tauri.localhost,http://127.0.0.1:7420",
            "--no-first-run",
            "--no-default-browser-check",
            "--headless=new",
            "--password-store=basic",
        ] {
            assert!(a.iter().any(|x| x == f), "{f} missing from {a:?}");
        }
        assert!(!a.iter().any(|x| x == "--no-sandbox" || x == "--enable-automation"), "{a:?}");
        let headed = args(&Flags { headed: true, ..base });
        assert!(!headed.iter().any(|x| x.starts_with("--headless") || x.starts_with("--window-size")), "{headed:?}");
        assert!(headed.iter().any(|x| x == "--password-store=basic"), "the same secrets store in both modes");
        assert_eq!(a.iter().chain(&headed).filter(|x| *x == "--restore-last-session").count(), 2, "both modes restore the last session");
        assert_eq!(a.iter().chain(&headed).filter(|x| *x == "--disable-back-forward-cache").count(), 2, "neither keeps pages for back and forward");
        let mac = args(&Flags { os: "macos", ..base });
        assert!(mac.iter().any(|x| x == "--use-mock-keychain") && !mac.iter().any(|x| x.starts_with("--password-store")));
        let win = args(&Flags { os: "windows", ..base });
        assert!(!win.iter().any(|x| x.starts_with("--password-store") || x == "--use-mock-keychain"));
        assert!(args(&Flags { root: true, ..base }).iter().any(|x| x == "--no-sandbox"));
        // Every system and mode runs the one persistent profile, never a throwaway one: a sign-in
        // in any tab is every tab's, and it is there after the next start.
        for os in ["linux", "macos", "windows"] {
            for headed in [false, true] {
                let a = args(&Flags { os, headed, ..base });
                let dirs: Vec<&String> = a.iter().filter(|x| x.starts_with("--user-data-dir")).collect();
                assert_eq!(dirs, ["--user-data-dir=/d/browser/profile"], "{os}, headed {headed}");
                assert!(!a.iter().any(|x| x == "--incognito" || x == "--guest"), "{os}, headed {headed}: {a:?}");
            }
        }
    }

    /// The profile continues where it left off and preloads nothing: the preferences are merged
    /// into what the browser wrote, created on the first start, and a file that is not JSON is
    /// replaced.
    #[test]
    fn profile_restores_the_last_session_and_preloads_nothing() {
        let td = tempfile::tempdir().unwrap();
        let profile = td.path().join("profile");
        let prefs = profile.join("Default/Preferences");
        let read = || serde_json::from_slice::<Value>(&std::fs::read(&prefs).unwrap()).unwrap();
        prepare_profile(&profile).unwrap();
        assert_eq!(read(), json!({ "session": { "restore_on_startup": 1 }, "net": { "network_prediction_options": 2 } }), "the first start");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&prefs).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // What the browser wrote stays; the user's choice of pages to open is replaced by restore.
        let written = json!({
            "browser": { "window_placement": { "maximized": true } },
            "session": { "restore_on_startup": 5, "startup_urls": ["https://example.com/"] },
            "net": { "network_prediction_options": 3, "quic_allowed": true },
        });
        std::fs::write(&prefs, written.to_string()).unwrap();
        prepare_profile(&profile).unwrap();
        let v = read();
        assert_eq!(v["browser"], written["browser"]);
        assert_eq!(v["session"], json!({ "restore_on_startup": 1, "startup_urls": ["https://example.com/"] }));
        assert_eq!(v["net"], json!({ "network_prediction_options": 2, "quic_allowed": true }));
        // Already so: the file is left alone.
        let before = std::fs::metadata(&prefs).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(20));
        prepare_profile(&profile).unwrap();
        assert_eq!(std::fs::metadata(&prefs).unwrap().modified().unwrap(), before);
        // Preloading turned on again in the browser's settings: off with the next start.
        let mut v = v;
        v["net"]["network_prediction_options"] = json!(0);
        std::fs::write(&prefs, v.to_string()).unwrap();
        prepare_profile(&profile).unwrap();
        assert_eq!(read()["net"]["network_prediction_options"], 2);
        for broken in ["{\"session\": ", "[1, 2]", "{\"session\": 7}"] {
            std::fs::write(&prefs, broken).unwrap();
            prepare_profile(&profile).unwrap();
            assert_eq!(read()["session"], json!({ "restore_on_startup": 1 }), "{broken}");
        }
    }

    #[test]
    fn active_port_file() {
        assert_eq!(parse_active_port("41239\n/devtools/browser/0c1d6c5e-8a7f-4b8e-9d1c-2f3a4b5c6d7e\n"), Some((41239, "/devtools/browser/0c1d6c5e-8a7f-4b8e-9d1c-2f3a4b5c6d7e".into())));
        assert_eq!(parse_active_port("41239\r\n/devtools/browser/abc\r\n"), Some((41239, "/devtools/browser/abc".into())));
        // Being written (one line so far), garbage, a zero port, a page instead of the browser.
        assert_eq!(parse_active_port("41239\n"), None);
        assert_eq!(parse_active_port(""), None);
        assert_eq!(parse_active_port("0\n/devtools/browser/abc\n"), None);
        assert_eq!(parse_active_port("70000\n/devtools/browser/abc\n"), None);
        assert_eq!(parse_active_port("41239\n/devtools/page/abc\n"), None);
        assert_eq!(parse_active_port("41239\n/devtools/browser/\n"), None);
    }

    #[test]
    fn policy_lines() {
        // Chrome and Edge alike (`browser_process_impl.cc` prints it after an empty line).
        assert!(policy_refusal("DevTools remote debugging is disallowed by the system admin."));
        assert!(policy_refusal("DEVTOOLS REMOTE DEBUGGING IS DISALLOWED BY THE SYSTEM ADMIN.\r"));
        // Chrome for Testing with `ChromeForTestingAllowed` false (a log line).
        assert!(policy_refusal("[4242:4243:1103/101500.123456:ERROR:chrome_browser_main.cc(1849)] Chrome for Testing is disallowed by the system admin."));
        for other in [
            "",
            "DevTools listening on ws://127.0.0.1:41239/devtools/browser/0c1d6c5e",
            "DevTools remote debugging requires a non-default data directory. Specify this using --user-data-dir.",
            "Created TensorFlow Lite XNNPACK delegate for CPU.",
        ] {
            assert!(!policy_refusal(other), "{other}");
        }
    }

    /// A program at `dir/name` that runs `body` (sh), writing its pid to `dir/name.pid` first.
    #[cfg(unix)]
    fn fake(dir: &Path, name: &str, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        std::fs::write(&p, format!("#!/bin/sh\necho $$ > '{}.pid'\n{body}\n", p.display())).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    /// The organization's policy line ends the start at once (it used to wait the whole 30 s for a
    /// port the browser never opens) and the browser is stopped; Chrome for Testing that is not
    /// allowed at all ends by itself, with the line or only with Chrome's policy exit code.
    #[cfg(unix)]
    #[tokio::test]
    async fn policy_refusal_fails_fast() {
        let td = tempfile::tempdir().unwrap();
        let profile = td.path().join("profile");
        let chrome = fake(td.path(), "chrome", "printf '\\nDevTools remote debugging is disallowed by the system admin.\\nCreated TensorFlow Lite XNNPACK delegate for CPU.\\n' >&2\nexec sleep 30");
        let t = Instant::now();
        assert_eq!(spawn(&chrome, &[], &profile, false).await.err(), Some(SpawnError::Blocked));
        assert!(t.elapsed() < Duration::from_secs(3), "took {:?}", t.elapsed());
        let pid: i32 = std::fs::read_to_string(td.path().join("chrome.pid")).unwrap().trim().parse().unwrap();
        assert!(!alive(pid), "the refused browser was stopped");

        let cft = fake(td.path(), "cft", "echo '[1:2:1103/101500.1:ERROR:chrome_browser_main.cc(1849)] Chrome for Testing is disallowed by the system admin.' >&2\nexit 30");
        assert_eq!(spawn(&cft, &[], &profile, false).await.err(), Some(SpawnError::Blocked));
        let silent = fake(td.path(), "silent", "exit 30");
        assert_eq!(spawn(&silent, &[], &profile, false).await.err(), Some(SpawnError::Blocked));
        // Any other early end is a plain failure.
        let broken = fake(td.path(), "broken", "echo 'missing libnss3.so' >&2\nexit 127");
        assert!(matches!(spawn(&broken, &[], &profile, false).await.err(), Some(SpawnError::Failed(e)) if e.contains("exit code 127") && e.contains("libnss3")));
    }

    #[test]
    fn restart_schedule() {
        let mut r = Restarts::default();
        let quick = Duration::from_secs(5);
        let delays: Vec<Option<u64>> = (0..6).map(|_| r.on_exit(quick).map(|d| d.as_secs())).collect();
        assert_eq!(delays, vec![Some(1), Some(2), Some(4), Some(8), Some(16), None], "consecutive crashes back off, then it stays down");
        // A run that lasted starts the count again.
        let mut r = Restarts::default();
        for _ in 0..4 {
            r.on_exit(quick);
        }
        assert_eq!(r.on_exit(Restarts::STABLE), Some(Duration::from_secs(1)));
        assert_eq!(r.on_exit(quick), Some(Duration::from_secs(2)));
        // The user starting it again is a fresh count, even after giving up.
        let mut r = Restarts::default();
        while r.on_exit(quick).is_some() {}
        r.reset();
        assert_eq!(r.on_exit(quick), Some(Duration::from_secs(1)));
    }
}
