//! Self-update from GitHub releases (`release::REPO`).
//!
//! Discovery is shared: the releases API is read anonymously and the highest semver tag
//! (pre-releases included, drafts skipped) carrying this platform's assets wins if it is newer
//! than the running version. Install differs per platform:
//! * Windows and Linux (AppImage, `.deb`): tauri-plugin-updater reads the release's
//!   `latest.json`, downloads this platform's package, verifies its minisign signature
//!   (`plugins.updater.pubkey`) and installs it. Windows runs the NSIS installer passively and
//!   exits (the installer relaunches TeleFlock); the AppImage is replaced in place or the `.deb`
//!   installed with `pkexec dpkg -i`, then the app restarts.
//! * macOS (`manual`): the release's `.dmg` is only offered; `app.updateInstall` opens it in the
//!   browser. It is built in CI, which never gets the updater key, so nothing installs by itself.
//! * Android: the universal APK is downloaded to the app cache, checked against the release's
//!   `.sha256`, then checked by the Kotlin plugin (same package name, same signing certificates,
//!   higher versionCode than the installed app) and handed to the system installer (FileProvider URI).
//!
//! Copies that must not replace themselves (debug builds, the Arch package, a bare binary) report
//! `supported: false` with the reason (`release::Target::current`).
//!
//! Automatic checks run here, not in the webview (which is gone on Android while the keep-alive
//! service keeps the process up without an activity): shortly after launch, about hourly, and
//! when the app comes back to the front (window focus, `MainActivity.onResume`) if the last
//! check is 20 minutes old (`schedule`). They only run while `settings.autoUpdate` is on.
//! Android starts the installer only while the app is in front; otherwise the verified APK
//! waits for the next resume.
//!
//! What an automatic check finds must not surprise the user (`apply`): on Windows and Linux it
//! is downloaded in the background and verified, then waits as `UpdatePhase::Ready` ("Restart
//! now") until nobody is at the computer: it is locked, or nobody touched it for `apply::IDLE`, as
//! presence reads it (`crate::idle`). Where the system doesn't say, the main window must have been
//! out of the front for an uninterrupted `apply::AWAY_GRACE`. Nor does it install while the app is
//! in use: Quick capture (focused, shown with a task in it, or a send in flight, which a restart
//! would lose), work a page does (an upload, a launch, an agent's move, a message on its way:
//! `crate::drafts`), or what `Engine::in_use` names (an agent in the TeleFlock Browser, the browser
//! in its own window, forward streams, a recording, a dictation, a download). It is looked at every
//! minute (`Updater::watch`) and when a window left the front, and the app comes back as it was left
//! (`crate::comeback`). The AppImage also installs when the app quits (the quit is the user's own
//! and nothing restarts). The `.deb` (`pkexec` password prompt) never installs unattended: it stays
//! `ready` until the user clicks **Install**. A manual check or click installs at once.
//!
//! Windows shuts the app down before the installer starts. If that doesn't start, the same version
//! starts again, says why in Settings, and leaves the next attempt at that update to the user.
//!
//! Nothing the user typed or attached and hasn't sent is lost to an update: before the restart,
//! the Windows installer (`apply::install_and_restart`), Quit (`crate::drafts::quit`, the
//! AppImage's install) and the Android installer, the pages write out their drafts and the shell
//! waits for their answer, 3 s at most (`crate::drafts`).
//!
//! The webview drives it through `core_call` app methods answered here instead of the engine
//! (`app.updateStatus`, `app.updateCheck`, `app.updateInstall`); progress is pushed as
//! `AppEvent::Update` on the regular event channel. Failures never surface on their own: they
//! are logged and kept in the status for Settings, and automatic checks back off.

mod apply;
mod net;
pub mod release;
mod schedule;

#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use semver::Version;
use serde_json::Value;
use tauri::{AppHandle, Wry};
use tf_proto::{ApiError, AppEvent, AppMethod, Settings, UpdateCheckParams, UpdatePhase, UpdateStatus};
use tokio::sync::Notify;

use self::apply::Origin;
use self::release::{Candidate, Target};
use self::schedule::{Outcome, Schedule, Trigger};
use crate::core::CoreState;

/// App methods answered by the shell (see the module docs).
pub const METHODS: &[&str] = &["app.updateStatus", "app.updateCheck", "app.updateInstall"];

pub type UpdaterState = Arc<Updater>;

pub struct Updater {
    #[cfg_attr(not(any(desktop, target_os = "android")), allow(dead_code))]
    app: AppHandle<Wry>,
    core: CoreState,
    current: Version,
    /// `None`: this copy can't update itself (`status.unsupported_reason` says why).
    target: Option<Target>,
    user_agent: String,
    state: Mutex<State>,
    /// Wakes the automatic checks: the app came back to the front.
    foreground: Notify,
    /// Desktop: since when the app's windows have been left alone.
    #[cfg(desktop)]
    away: apply::Away,
    /// Desktop: the downloaded, verified package of an update that waits as `UpdatePhase::Ready`.
    #[cfg(desktop)]
    pending: Mutex<Option<Pending>>,
    /// Windows: the app was shut down for the installer (`crate::before_exit`).
    #[cfg(desktop)]
    down: Arc<AtomicBool>,
}

/// A downloaded update the plugin can still install (`apply`).
#[cfg(desktop)]
struct Pending {
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
    version: Version,
}

struct State {
    status: UpdateStatus,
    candidate: Option<Candidate>,
    schedule: Schedule,
    /// Android: the verified APK waiting for the install permission / the system prompt.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    apk: Option<std::path::PathBuf>,
    /// Android: the APK was ready while the app was in the background; the installer starts on
    /// the next resume.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    prompt_pending: bool,
    /// Desktop: this system has told how long nobody touched the computer.
    #[cfg(desktop)]
    tells_idle: bool,
    /// Desktop: what the log last said holds the waiting update up.
    #[cfg(desktop)]
    held_up_by: Option<&'static str>,
    /// Desktop: the version whose installer did not start, which brought this process here.
    #[cfg(desktop)]
    refused: Option<String>,
}

fn busy(p: UpdatePhase) -> bool {
    matches!(p, UpdatePhase::Checking | UpdatePhase::Downloading | UpdatePhase::Installing)
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// `settings.autoUpdate`; settings that can't be read count as off (never install unasked).
async fn auto_update_enabled(engine: &tf_client::Engine) -> bool {
    // `settings.get` takes `Empty`: its params must be `{}` (`null` is rejected as invalid_params).
    let settings = engine
        .call(None, "settings.get", Value::Object(Default::default()))
        .await
        .and_then(|v| serde_json::from_value::<Settings>(v).map_err(|e| ApiError::new("internal", e.to_string())));
    match settings {
        Ok(s) => s.auto_update,
        Err(e) => {
            log::warn!("update: can't read settings ({e}); skipping the automatic update");
            false
        }
    }
}

impl Updater {
    pub fn new(app: AppHandle<Wry>, core: CoreState) -> UpdaterState {
        let version = app.package_info().version.clone();
        // Debug builds (tauri dev, `.debug` Android package) must never replace the installed app.
        let target = if cfg!(debug_assertions) {
            Err("This build doesn't update itself (development build). Install a release from GitHub to get updates.")
        } else {
            Target::current()
        };
        if let Err(reason) = target {
            log::info!("update: self-update off: {reason}");
        }
        let status = UpdateStatus {
            current: version.to_string(),
            supported: target.is_ok(),
            manual: target == Ok(Target::MacOs),
            needs_password: target.is_ok_and(apply::needs_password),
            unsupported_reason: target.err().map(str::to_owned),
            phase: UpdatePhase::Idle,
            latest: None,
            progress: None,
            error: None,
            checked_at: None,
        };
        Arc::new(Self {
            user_agent: format!("TeleFlock/{version} ({})", crate::PLATFORM_NAME),
            current: version,
            target: target.ok(),
            app,
            core,
            state: Mutex::new(State {
                status,
                candidate: None,
                schedule: Schedule::default(),
                apk: None,
                prompt_pending: false,
                #[cfg(desktop)]
                tells_idle: false,
                #[cfg(desktop)]
                held_up_by: None,
                #[cfg(desktop)]
                refused: None,
            }),
            foreground: Notify::new(),
            #[cfg(desktop)]
            away: apply::Away::default(),
            #[cfg(desktop)]
            pending: Mutex::new(None),
            #[cfg(desktop)]
            down: Arc::default(),
        })
    }

    /// Desktop: this start is the old version's return from an update that was not installed.
    /// Before [`start`](Self::start).
    #[cfg(desktop)]
    pub fn came_back(&self, failed: crate::comeback::Failed) {
        let mut s = self.lock();
        s.status.phase = UpdatePhase::Error;
        s.status.error = Some(failed.error);
        s.refused = Some(failed.version);
        s.schedule.checked(now_ms(), Outcome::Failed, schedule::jitter());
    }

    /// Starts the automatic checks (module docs), and the looks at an update that waits; nothing
    /// for copies that can't update.
    pub fn start(self: &Arc<Self>) {
        let Some(target) = self.target else { return };
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            schedule::run(schedule::TIMING, &me.foreground, |t| me.auto_check(t)).await;
        });
        #[cfg(desktop)]
        if apply::unattended(target) {
            tauri::async_runtime::spawn(Arc::clone(self).watch());
        }
        #[cfg(not(desktop))]
        let _ = target;
    }

    /// The app is in front again (window focused, activity resumed): may trigger a check, and ends
    /// the user's absence.
    pub fn foreground(&self) {
        #[cfg(desktop)]
        self.active();
        self.foreground.notify_one();
    }

    /// One automatic check if it is due and `settings.autoUpdate` is on.
    async fn auto_check(self: &Arc<Self>, trigger: Trigger) {
        let due = {
            let s = self.lock();
            s.schedule.due(trigger, now_ms(), s.status.phase)
        };
        if !due || !auto_update_enabled(&self.core.engine).await {
            return;
        }
        log::info!("update: automatic check ({trigger:?})");
        self.check(UpdateCheckParams { install: true }, Origin::Automatic).await;
    }

    /// Desktop: the main window or Quick capture left the front (hidden, minimized, lost the
    /// focus, put away, emptied): the user's absence starts now, and a waiting update is looked at
    /// once it is long enough.
    #[cfg(desktop)]
    pub fn left_front(self: &Arc<Self>) {
        self.active();
        if self.lock().status.phase == UpdatePhase::Ready {
            self.settle();
        }
    }

    /// Desktop: the user is working in a window of the app (Quick capture shown or typed in): an
    /// absence starts over.
    #[cfg(desktop)]
    pub fn active(&self) {
        self.away.start_over(std::time::Instant::now());
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> UpdateStatus {
        self.lock().status.clone()
    }

    /// Mutates the status and pushes it to the webview.
    fn update(&self, f: impl FnOnce(&mut State)) -> UpdateStatus {
        let status = {
            let mut s = self.lock();
            f(&mut s);
            s.status.clone()
        };
        self.core.engine.emit(AppEvent::Update { status: status.clone() });
        status
    }

    fn fail(&self, e: String) -> UpdateStatus {
        log::warn!("update: {e}");
        self.update(|s| {
            s.status.phase = UpdatePhase::Error;
            s.status.progress = None;
            s.status.error = Some(e);
            s.schedule.failed();
        })
    }

    /// `core_call` entry for [`METHODS`].
    pub async fn call(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, ApiError> {
        let status = match AppMethod::parse(method, params)? {
            AppMethod::AppUpdateStatus(_) => self.status(),
            AppMethod::AppUpdateCheck(p) => self.check(p, Origin::Manual).await,
            AppMethod::AppUpdateInstall(_) => self.install(Origin::Manual)?,
            m => return Err(ApiError::new("unknown_method", format!("{} is not an update method", m.name()))),
        };
        serde_json::to_value(status).map_err(|e| ApiError::new("internal", e.to_string()))
    }

    /// Looks for a newer release; resolves once discovery is done (the install, if any, runs on).
    pub async fn check(self: &Arc<Self>, p: UpdateCheckParams, origin: Origin) -> UpdateStatus {
        let Some(target) = self.target else { return self.status() };
        {
            let mut s = self.lock();
            // A downloaded update waits for the user: a new check would replace it.
            if busy(s.status.phase) || s.status.phase == UpdatePhase::Ready {
                return s.status.clone();
            }
            s.status.phase = UpdatePhase::Checking;
            s.status.error = None;
        }
        self.update(|_| {});

        let found = match net::client(&self.user_agent) {
            Ok(client) => net::releases(&client).await,
            Err(e) => Err(e),
        }
        .map(|rels| release::newer(&rels, target, &self.current));
        let found = match found {
            Ok(found) => found,
            Err(e) => {
                log::warn!("update: check failed: {e}");
                return self.update(|s| {
                    s.status.phase = UpdatePhase::Error;
                    s.status.error = Some(format!("update check failed: {e}"));
                    s.status.checked_at = Some(now_ms());
                    s.schedule.checked(now_ms(), Outcome::Failed, schedule::jitter());
                });
            }
        };
        let available = found.is_some();
        match &found {
            Some(c) => log::info!("update: {} available (running {})", c.tag, self.current),
            None => log::info!("update: {} is up to date", self.current),
        }
        // Manual platforms only report the new version; the user downloads it (install()).
        let install = available && p.install && self.target != Some(Target::MacOs);
        let status = self.update(|s| {
            s.status.phase = if available { UpdatePhase::Available } else { UpdatePhase::UpToDate };
            s.status.latest = found.as_ref().map(|c| c.version.to_string());
            s.status.checked_at = Some(now_ms());
            s.candidate = found;
            let outcome = if install { Outcome::Installing } else { Outcome::Done };
            s.schedule.checked(now_ms(), outcome, schedule::jitter());
        });
        if install { self.install(origin).unwrap_or(status) } else { status }
    }

    /// Starts downloading + installing the release found by the last check. Manual platforms
    /// (macOS): opens the release's package in the browser instead and stays `available`. A
    /// downloaded update that waits (`ready`) installs now. An `Automatic` origin only
    /// downloads: the install follows when nothing holds it up any more (`apply::held_up_by`).
    pub fn install(self: &Arc<Self>, origin: Origin) -> Result<UpdateStatus, ApiError> {
        #[cfg(desktop)]
        if self.lock().status.phase == UpdatePhase::Ready
            && let Some(status) = self.apply_pending(origin)
        {
            return Ok(status);
        }
        let candidate = {
            let mut s = self.lock();
            if busy(s.status.phase) {
                return Ok(s.status.clone());
            }
            let Some(c) = s.candidate.clone() else {
                return Err(ApiError::new("not_found", "no update available: check for updates first"));
            };
            if let release::Assets::Download { url } = &c.assets {
                let status = s.status.clone();
                drop(s);
                use tauri::Manager;
                log::info!("update: opening the {} download", c.tag);
                let platform = self.app.state::<Arc<crate::platform::TauriPlatform>>();
                tf_client::Platform::open_external(&**platform, url)?;
                return Ok(status);
            }
            s.status.phase = UpdatePhase::Downloading;
            s.status.progress = None;
            s.status.error = None;
            c
        };
        let status = self.update(|_| {});
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            log::info!("update: installing {}", candidate.tag);
            if let Err(e) = me.run_install(&candidate, origin).await {
                me.fail(format!("updating to {} failed: {e}", candidate.version));
            }
        });
        Ok(status)
    }

    /// Download progress → status, emitted once per whole percent.
    #[cfg_attr(not(any(desktop, target_os = "android")), allow(dead_code))]
    fn progress(&self) -> impl FnMut(u64, Option<u64>) + '_ {
        let mut last = None;
        move |done, total| {
            let pct = total.filter(|t| *t > 0).map(|t| (done.saturating_mul(100) / t).min(100) as u8);
            if pct != last {
                last = pct;
                self.update(|s| s.status.progress = pct);
            }
        }
    }

    #[cfg_attr(not(desktop), allow(unused_variables))]
    async fn run_install(self: &Arc<Self>, c: &Candidate, origin: Origin) -> Result<(), String> {
        match &c.assets {
            #[cfg(desktop)]
            release::Assets::Manifest { manifest_url } => self.install_plugin(manifest_url, &c.version, origin).await,
            #[cfg(target_os = "android")]
            release::Assets::Android { apk_name, apk_url, sha256_url } => {
                self.install_android(apk_name, apk_url, sha256_url).await
            }
            #[allow(unreachable_patterns)]
            _ => Err("this platform can't install updates".into()),
        }
    }

    /// Windows / Linux through tauri-plugin-updater (see the module docs). `version` is
    /// the release tag's: `latest.json` must announce exactly that version, and
    /// `plugins.updater.requireSignedVersion` makes the plugin reject a package whose signature
    /// was made for another version, so an older signed package can't be replayed under a newer tag.
    #[cfg(desktop)]
    async fn install_plugin(self: &Arc<Self>, manifest_url: &str, version: &Version, origin: Origin) -> Result<(), String> {
        use tauri_plugin_updater::UpdaterExt;
        let url: tauri::Url = manifest_url.parse().map_err(|e| format!("bad manifest URL: {e}"))?;
        let (app, down) = (self.app.clone(), Arc::clone(&self.down));
        let updater = self
            .app
            .updater_builder()
            .endpoints(vec![url])
            .map_err(|e| e.to_string())?
            // No overall timeout (the package is large on slow links), but a stalled connection
            // fails the download instead of leaving the phase at `downloading` forever.
            .configure_client(|b| {
                b.connect_timeout(std::time::Duration::from_secs(15))
                    .read_timeout(std::time::Duration::from_secs(60))
            })
            // Windows: runs right before the installer starts and the process exits:
            // RunEvent::Exit won't. Other platforms restart below instead.
            .on_before_exit(move || {
                down.store(true, Ordering::Release);
                crate::before_exit(&app);
                app.cleanup_before_exit();
            })
            .build()
            .map_err(|e| e.to_string())?;
        let update = updater
            .check()
            .await
            .map_err(|e| e.to_string())?
            .ok_or("the release's latest.json offers no newer version")?;
        if Version::parse(update.version.trim_start_matches('v')).ok().as_ref() != Some(version) {
            return Err(format!("the release's latest.json announces {}, not {version}", update.version));
        }
        let mut progress = self.progress();
        let mut done = 0u64;
        // `download` verifies the minisign signature against plugins.updater.pubkey.
        let bytes = update
            .download(
                |chunk, total| {
                    done += chunk as u64;
                    progress(done, total);
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?;
        let pending = Pending { update, bytes, version: version.clone() };
        if origin == Origin::Manual {
            self.update(|s| {
                s.status.phase = UpdatePhase::Installing;
                s.status.progress = None;
            });
            return self.install_pending(pending, origin).await;
        }
        // Not asked for by the user: keep the verified package until nothing holds it up any more
        // (`apply::held_up_by`), the user clicks, or the app quits.
        *self.pending.lock().unwrap_or_else(|e| e.into_inner()) = Some(pending);
        log::info!("update: {version} downloaded; waiting for a time when nobody uses the app, or for the user");
        self.update(|s| {
            s.status.phase = UpdatePhase::Ready;
            s.status.progress = None;
            s.held_up_by = None;
        });
        self.settle();
        Ok(())
    }

    /// Runs the plugin's install and restarts (`apply::install_and_restart`: before that the pages
    /// write out their unsent drafts, and the next start is left a note of how the window was).
    /// Windows: starts the passive installer (it relaunches TeleFlock) and exits the process.
    /// Linux: replaces the AppImage or runs `pkexec dpkg -i` (which waits for the password
    /// prompt), then restarts through the regular exit path (RunEvent::Exit → engine shutdown).
    /// The install runs off the async workers: both block.
    #[cfg(desktop)]
    async fn install_pending(self: &Arc<Self>, p: Pending, origin: Origin) -> Result<(), String> {
        let version = p.version.to_string();
        let installed = apply::install_and_restart(
            cfg!(windows),
            async || {
                crate::drafts::flush(&self.app, "the update").await;
                crate::comeback::leave(&self.app, origin == Origin::Manual);
            },
            async move || {
                tauri::async_runtime::spawn_blocking(move || p.update.install(p.bytes))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())
            },
            || {
                log::info!("update: installed, restarting");
                self.app.request_restart();
            },
        )
        .await;
        match &installed {
            Err(e) if self.down.load(Ordering::Acquire) => {
                log::warn!("update: the installer of {version} did not start ({e}); this version starts again");
                let error = format!("updating to {version} failed: {e}");
                crate::comeback::failed(&self.app, crate::comeback::Failed { version, error });
                self.app.request_restart();
            }
            Err(_) => crate::comeback::forget(&self.app),
            Ok(()) => {}
        }
        installed
    }

    /// Takes the waiting package and installs it in the background (`ready` → `installing`).
    /// `None` when there is none (already taken).
    #[cfg(desktop)]
    fn apply_pending(self: &Arc<Self>, origin: Origin) -> Option<UpdateStatus> {
        let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner()).take()?;
        let status = self.update(|s| {
            s.status.phase = UpdatePhase::Installing;
            s.status.progress = None;
            s.status.error = None;
        });
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let version = pending.version.clone();
            if let Err(e) = me.install_pending(pending, origin).await {
                me.fail(format!("updating to {version} failed: {e}"));
            }
        });
        Some(status)
    }

    /// The main window is shown, not minimized and focused (an unreadable window counts as that).
    #[cfg(desktop)]
    fn in_front(&self) -> bool {
        use tauri::Manager;
        self.app.get_webview_window("main").is_some_and(|w| {
            apply::in_front(
                w.is_visible().unwrap_or(true),
                w.is_minimized().unwrap_or(false),
                crate::front::focused(&w).unwrap_or(true),
            )
        })
    }

    /// What a restart now would cut off or lose, as the log names it.
    #[cfg(desktop)]
    fn in_use(&self) -> Option<&'static str> {
        use tauri::Manager;
        let c = crate::capture::usage(&self.app);
        if apply::capture_in_use(c.visible, c.focused, c.typing, c.unsaved) {
            return Some("Quick capture");
        }
        if self.app.try_state::<crate::drafts::Drafts>().is_some_and(|d| d.busy()) {
            return Some("an upload, a launch, a move or a message on its way");
        }
        self.core.engine.in_use()
    }

    /// Looks at the waiting update every [`apply::LOOK_EVERY`]: that the computer has been idle for
    /// long enough, or that an agent is done with the browser, comes without any event.
    #[cfg(desktop)]
    async fn watch(self: Arc<Self>) {
        loop {
            self.look_in(apply::LOOK_EVERY).await;
        }
    }

    /// Looks at the waiting update once the app's windows can have been left alone for
    /// [`apply::AWAY_GRACE`].
    #[cfg(desktop)]
    fn settle(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move { me.look_in(apply::AWAY_GRACE).await });
    }

    /// Looks at the waiting update after `wait`, unless the computer slept meanwhile.
    #[cfg(desktop)]
    async fn look_in(self: &Arc<Self>, wait: std::time::Duration) {
        let from = now_ms();
        tokio::time::sleep(wait).await;
        if !apply::slept(from, now_ms(), wait) {
            self.look().await;
        }
    }

    /// Installs the waiting update, and restarts into it, unless something holds it up
    /// (`apply::held_up_by`) or `settings.autoUpdate` was turned off meanwhile.
    #[cfg(desktop)]
    async fn look(self: &Arc<Self>) {
        let Some(target) = self.target else { return };
        if self.lock().status.phase != UpdatePhase::Ready || !auto_update_enabled(&self.core.engine).await {
            return;
        }
        let system = self.core.engine.system_presence().await;
        let (tells_idle, refused) = {
            let mut s = self.lock();
            s.tells_idle |= system.idle.is_some();
            (s.tells_idle, s.refused.is_some() && s.refused == s.status.latest)
        };
        // From here to the install nothing waits, so nobody comes back in between.
        let scene = apply::Scene {
            system,
            tells_idle,
            in_front: self.in_front(),
            away: self.away.lasts(std::time::Instant::now()),
            in_use: self.in_use(),
            intrudes: crate::comeback::intrudes(&self.app),
            refused,
        };
        let Some(why) = apply::held_up_by(target, &scene) else {
            log::info!("update: nobody is at the computer, installing");
            self.apply_pending(Origin::Automatic);
            return;
        };
        if self.lock().held_up_by.replace(why) != Some(why) {
            log::info!("update: held up by {why}");
        }
    }

    /// `RunEvent::Exit`: installs a waiting update that doesn't restart anything (the AppImage,
    /// `apply::applies_on_quit`) so the next start runs the new version.
    #[cfg(desktop)]
    pub fn apply_on_quit(&self) {
        if !self.target.is_some_and(apply::applies_on_quit) {
            return;
        }
        let Some(pending) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).take() else { return };
        if !tauri::async_runtime::block_on(auto_update_enabled(&self.core.engine)) {
            return;
        }
        log::info!("update: installing {} before quitting", pending.version);
        if let Err(e) = pending.update.install(pending.bytes) {
            log::warn!("update: installing {} at quit failed: {e}", pending.version);
        }
    }

    #[cfg(target_os = "android")]
    async fn install_android(self: &Arc<Self>, apk_name: &str, apk_url: &str, sha256_url: &str) -> Result<(), String> {
        use tauri::Manager;
        let client = net::client(&self.user_agent)?;
        let sha256 = net::sha256_of(&client, sha256_url).await?;
        // Cache dir = Context.getCacheDir(), exposed by the app's FileProvider (`res/xml/file_paths.xml`).
        let dest = self.app.path().app_cache_dir().map_err(|e| e.to_string())?.join("updates").join(apk_name);
        net::download_verified(&client, apk_url, &dest, &sha256, self.progress()).await?;
        let in_front = tauri_plugin_teleflock_android::in_foreground();
        self.lock().apk = Some(dest);
        if in_front {
            return self.launch_apk(true).await;
        }
        // The installer can't start from the background (no activity, or not in front): keep the
        // verified APK and prompt on the next resume.
        log::info!("update: downloaded in the background; installing when TeleFlock is opened");
        self.update(|s| {
            s.prompt_pending = true;
            s.status.progress = None;
            s.status.phase = UpdatePhase::Available;
        });
        Ok(())
    }

    /// Hands the verified APK to the system installer. The plugin first checks the archive
    /// itself (same package, same signing certificates, higher versionCode) and deletes it when
    /// it doesn't match. Without the "install unknown apps" permission, opens its settings screen
    /// (`open_settings`) and waits for [`Self::resumed`]. The installer kills the app to replace
    /// it, so the page writes out its unsent drafts first (`crate::drafts`).
    #[cfg(target_os = "android")]
    async fn launch_apk(&self, open_settings: bool) -> Result<(), String> {
        use tauri_plugin_teleflock_android::{ApkInstall, TeleFlockAndroidExt};
        let path = {
            let mut s = self.lock();
            s.prompt_pending = false;
            s.apk.clone().ok_or("no downloaded update")?
        };
        crate::drafts::flush(&self.app, "the update's installer").await;
        let r = self.app.teleflock_android().install_apk(&path.to_string_lossy(), open_settings).map_err(|e| {
            // A rejected APK is gone (deleted by the plugin); don't offer it again.
            self.lock().apk = None;
            format!("couldn't install the update: {e}")
        })?;
        self.update(|s| {
            s.status.progress = None;
            s.status.phase = match r {
                ApkInstall::Started => UpdatePhase::Installing,
                ApkInstall::NeedsPermission => UpdatePhase::NeedsPermission,
            };
        });
        Ok(())
    }

    /// Android: the activity is in front again (back from the permission screen or the system
    /// installer, or opened again). A granted permission continues the install, an APK
    /// downloaded in the background gets its installer prompt now; a dismissed installer leaves
    /// the update available (a completed install replaces this process instead) and backs the
    /// automatic checks off. Otherwise an automatic check may be due.
    #[cfg(target_os = "android")]
    pub fn resumed(self: &Arc<Self>) {
        let (phase, prompt_pending) = {
            let s = self.lock();
            (s.status.phase, s.prompt_pending)
        };
        let open_settings = match phase {
            UpdatePhase::NeedsPermission => false,
            // Error: a later check failed; the verified APK still waits.
            UpdatePhase::Available | UpdatePhase::Error if prompt_pending => true,
            UpdatePhase::Installing => {
                self.update(|s| {
                    s.status.phase = UpdatePhase::Available;
                    s.schedule.failed();
                });
                return;
            }
            _ => return self.foreground(),
        };
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            if let Err(e) = me.launch_apk(open_settings).await {
                me.fail(e);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use tf_client::{BadgeState, Engine, EngineConfig, NotifyStyle, Platform};
    use tf_proto::{HostProfile, Notification};

    use super::*;

    struct NullPlatform;
    impl Platform for NullPlatform {
        fn notify(&self, _: Option<&HostProfile>, _: &Notification, _: NotifyStyle) {}
        fn open_external(&self, _: &str) -> Result<(), ApiError> {
            Ok(())
        }
        fn set_badge(&self, _: BadgeState) {}
        fn device_name(&self) -> String {
            "test-box".into()
        }
    }

    /// Every automatic check asks this gate first, against the real engine: on for a fresh
    /// install (the default), then whatever the user saved. It used to send `null` params, which
    /// `settings.get` rejects (`invalid_params`), so it always answered "off" and no automatic
    /// check ever ran.
    #[test]
    fn automatic_checks_read_the_auto_update_setting() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = EngineConfig {
            data_dir: dir.path().to_path_buf(),
            platform_name: "linux".into(),
            client_app: "teleflock-test".into(),
            version: "0.1.0".into(),
            hostd_bins_override: None,
        };
        tauri::async_runtime::block_on(async {
            let (engine, _rx) = Engine::start(cfg, Arc::new(NullPlatform)).await;
            assert!(auto_update_enabled(&engine).await, "on by default");
            let saved = engine.call(None, "settings.get", serde_json::json!({})).await.unwrap();
            let mut settings: Settings = serde_json::from_value(saved).unwrap();
            for on in [false, true] {
                settings.auto_update = on;
                engine.call(None, "settings.set", serde_json::to_value(&settings).unwrap()).await.unwrap();
                assert_eq!(auto_update_enabled(&engine).await, on);
            }
        });
    }
}
