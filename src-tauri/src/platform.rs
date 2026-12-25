//! `tf_client::Platform` for the Tauri shell: OS notifications on Windows (toasts), Linux
//! (D-Bus), macOS (UserNotifications, bundled builds) and Android; tray badge, system presence
//! (idle time, screen lock) and the power source (`power.rs`) on the desktop; Keep me posted and
//! Tailscale in TeleFlock on Android.
//!
//! The engine posts, retracts and counts from the tasks that read the hosts' links: whatever these
//! wait for, no event and no answer of that host gets past. So they wait for nobody: the calls to
//! the system's notifications go to a thread of their own ([`Worker`]), the counts to the main
//! thread (`tray.rs`).

use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;

use tauri::{AppHandle, Wry};
use tf_client::{BadgeState, NotifyStyle, Platform, PowerChanged, SystemPresence};
use tf_proto::{ApiError, HostProfile, Notification, PowerState};

use crate::present::{self, Presentation};

/// Late-bound OS integrations (created during `setup`, after the engine exists).
#[derive(Default)]
pub struct Shell {
    #[cfg(desktop)]
    pub tray: OnceLock<Arc<crate::tray::Tray<Wry>>>,
    #[cfg(windows)]
    pub toasts: OnceLock<crate::toast::Toasts>,
    /// Linux: the D-Bus notifier, set once a notification server answered (off the setup thread).
    #[cfg(target_os = "linux")]
    pub xdg: OnceLock<crate::xdg_notify::Notifier>,
    /// macOS: `UNUserNotificationCenter`, set for bundled builds only.
    #[cfg(target_os = "macos")]
    pub mac: OnceLock<crate::mac_notify::Notifier>,
}

/// The system's notifications: one per tag, a newer one replaces it. A call takes as long as the
/// system likes.
trait Notifier: Send + Sync + 'static {
    fn show(&self, p: Presentation);
    /// Removes `notification_id`, posted under `tag`; nothing when a newer one is there.
    fn retract(&self, tag: &str, notification_id: &str);
    fn clear_all(&self);
}

impl Notifier for Shell {
    fn show(&self, p: Presentation) {
        #[cfg(windows)]
        if let Some(t) = self.toasts.get() {
            t.show(&p);
        }
        #[cfg(target_os = "android")]
        {
            use tauri_plugin_teleflock_android::{NotifyButton, NotifyCategory};
            let reply = p.reply;
            let notify = tauri_plugin_teleflock_android::Notify {
                id: ANDROID_NOTIFY_ID,
                tag: p.tag,
                host_id: p.host_id,
                notification_id: p.notification_id,
                category: match p.category {
                    present::Category::Needs => NotifyCategory::Needs,
                    present::Category::Finished => NotifyCategory::Finished,
                    present::Category::Error => NotifyCategory::Error,
                    present::Category::Info => NotifyCategory::Info,
                },
                title: p.title,
                body: p.body,
                sub_text: p.host_name,
                open_url: p.open_url,
                // Android shows 3 actions in total; the reply field takes one slot.
                buttons: p
                    .buttons
                    .into_iter()
                    .take(if reply { 2 } else { 3 })
                    .map(|b| NotifyButton { id: b.id, title: b.label, destructive: b.destructive })
                    .collect(),
                reply,
                reply_label: Some("Reply".to_owned()),
                silent: p.silent,
                sound: p.sound,
                when: p.at,
            };
            // Straight to Android with the application's context: no activity or page needed,
            // so Keep me posted delivers with TeleFlock closed from recents.
            if let Err(e) = tauri_plugin_teleflock_android::post_notification(&notify) {
                log::warn!("notification failed: {e}");
            }
        }
        #[cfg(target_os = "linux")]
        if let Some(n) = self.xdg.get() {
            n.show(&p);
        }
        #[cfg(target_os = "macos")]
        if let Some(n) = self.mac.get() {
            n.show(&p);
        }
        #[cfg(not(any(windows, target_os = "android", target_os = "linux", target_os = "macos")))]
        log::debug!("notification (no OS notifications on this platform): {}", p.tag);
    }

    fn retract(&self, tag: &str, notification_id: &str) {
        #[cfg(windows)]
        if let Some(t) = self.toasts.get() {
            t.retract(tag, notification_id);
        }
        #[cfg(target_os = "android")]
        if let Err(e) = tauri_plugin_teleflock_android::retract_notification(ANDROID_NOTIFY_ID, tag, notification_id) {
            log::warn!("retracting notification failed: {e}");
        }
        #[cfg(target_os = "linux")]
        if let Some(x) = self.xdg.get() {
            x.retract(tag, notification_id);
        }
        #[cfg(target_os = "macos")]
        if let Some(x) = self.mac.get() {
            x.retract(tag, notification_id);
        }
        #[cfg(not(any(windows, target_os = "android", target_os = "linux", target_os = "macos")))]
        log::debug!("retract notification {notification_id} ({tag})");
    }

    fn clear_all(&self) {
        #[cfg(windows)]
        if let Some(t) = self.toasts.get() {
            t.clear_all();
        }
        #[cfg(target_os = "linux")]
        if let Some(n) = self.xdg.get() {
            n.clear_all();
        }
        #[cfg(target_os = "macos")]
        if let Some(n) = self.mac.get() {
            n.clear_all();
        }
    }
}

enum Job {
    Show(Box<Presentation>),
    Retract { tag: String, notification_id: String },
    /// Clear all and make no more calls.
    End(mpsc::Sender<()>),
}

/// Makes the calls to the system's notifications one after the other on a thread of its own: nobody
/// waits for the system, and a retract never overtakes the notification it is about.
struct Worker(mpsc::Sender<Job>);

impl Worker {
    fn start(system: Arc<impl Notifier>) -> std::io::Result<Self> {
        let (tx, jobs) = mpsc::channel();
        std::thread::Builder::new().name("notifications".into()).spawn(move || {
            for job in jobs {
                match job {
                    Job::Show(p) => system.show(*p),
                    Job::Retract { tag, notification_id } => system.retract(&tag, &notification_id),
                    Job::End(done) => {
                        system.clear_all();
                        let _ = done.send(());
                        break;
                    }
                }
            }
        })?;
        Ok(Self(tx))
    }

    fn show(&self, p: Presentation) {
        let _ = self.0.send(Job::Show(Box::new(p)));
    }

    fn retract(&self, tag: String, notification_id: String) {
        let _ = self.0.send(Job::Retract { tag, notification_id });
    }

    /// Removes every notification, and none comes after. Waits `patience` for the system at the most.
    fn end(&self, patience: Duration) {
        let (tx, done) = mpsc::channel();
        if self.0.send(Job::End(tx)).is_ok() {
            let _ = done.recv_timeout(patience);
        }
    }
}

/// How long quitting waits for the notifications to be gone.
const CLEAR_WAIT: Duration = Duration::from_secs(2);

pub struct TauriPlatform {
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub app: AppHandle<Wry>,
    pub shell: Arc<Shell>,
    notifications: Worker,
    badge: Mutex<BadgeState>,
    /// Keep me posted is on (what the engine asked for).
    keep_posted: AtomicBool,
}

fn is_web_url(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

/// Opens `target`, a URL or a file path, with the OS default app (`open_external` checks first
/// that it is a web URL; `doc_open` passes a file it wrote). Android has its plugin instead.
#[cfg(not(target_os = "android"))]
pub fn open_default(target: &std::ffi::OsStr) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::{Win32::UI::Shell::ShellExecuteW, Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL, core::HSTRING, core::w};
        let r = unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(target), None, None, SW_SHOWNORMAL) };
        // ShellExecute reports success with a value > 32.
        if r.0 as isize <= 32 {
            return Err(format!("ShellExecute failed ({})", r.0 as isize));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(opener).arg(target).spawn().map(drop).map_err(|e| format!("{opener}: {e}"))
    }
}

/// Android notification id of agent notifications; the tag tells them apart.
#[cfg(target_os = "android")]
const ANDROID_NOTIFY_ID: i32 = 1;

impl TauriPlatform {
    pub fn new(app: AppHandle<Wry>, shell: Arc<Shell>) -> std::io::Result<Self> {
        Ok(Self {
            app,
            notifications: Worker::start(Arc::clone(&shell))?,
            shell,
            badge: Mutex::new(BadgeState::default()),
            keep_posted: AtomicBool::new(false),
        })
    }

    /// On quit: takes every notification off the screen (their buttons need the process), and none
    /// comes after.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub fn end_notifications(&self) {
        self.notifications.end(CLEAR_WAIT);
    }

    pub fn badge(&self) -> BadgeState {
        *self.badge.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Android: has the Keep me posted service run exactly while it is wanted. Both calls are
    /// no-ops when the service already is where it should be, so this runs again whenever the app
    /// comes to the front (Android refuses a start from the background; the service may also have
    /// stopped on its own).
    #[cfg(target_os = "android")]
    pub fn sync_keep_posted(&self) {
        use tauri_plugin_teleflock_android::{start_keep_posted, stop_keep_posted};
        if self.keep_posted.load(Ordering::Acquire) {
            match start_keep_posted() {
                Ok(true) => {}
                Ok(false) => log::info!("Keep me posted: Android refused the service in the background; starting it when TeleFlock is in front"),
                Err(e) => log::warn!("Keep me posted: service not started: {e}"),
            }
        } else if let Err(e) = stop_keep_posted() {
            log::warn!("Keep me posted: service not stopped: {e}");
        }
    }

    /// Android: what Keep me posted keeps the app connected for is agents' notifications, so
    /// turning it on asks for that permission (once per turn-on; Android itself stops asking after
    /// two refusals).
    #[cfg(target_os = "android")]
    fn ask_notification_permission(&self) {
        use tauri_plugin_teleflock_android::TeleFlockAndroidExt;
        if !tauri_plugin_teleflock_android::has_activity() {
            return;
        }
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let p = app.teleflock_android();
            if let Ok(state) = p.notification_permission()
                && matches!(
                    state.post_notification,
                    tauri::plugin::PermissionState::Prompt | tauri::plugin::PermissionState::PromptWithRationale
                )
                && let Err(e) = p.request_notification_permission().await
            {
                log::warn!("notification permission request failed: {e}");
            }
        });
    }

    pub fn keep_posted(&self) -> bool {
        self.keep_posted.load(Ordering::Acquire)
    }
}

impl Platform for TauriPlatform {
    fn notify(&self, host: Option<&HostProfile>, n: &Notification, style: NotifyStyle) {
        self.notifications.show(present::present(host, n, style));
    }

    fn retract(&self, host_id: &str, n: &Notification) {
        self.notifications.retract(present::tag(host_id, n), n.id.clone());
    }

    fn open_external(&self, url: &str) -> Result<(), ApiError> {
        if !is_web_url(url) {
            return Err(ApiError::new("invalid_params", format!("refusing to open non-web URL {url}")));
        }
        #[cfg(target_os = "android")]
        {
            use tauri_plugin_teleflock_android::TeleFlockAndroidExt;
            self.app
                .teleflock_android()
                .open_url(url)
                .map_err(|e| ApiError::new("io_error", e.to_string()))
        }
        #[cfg(not(target_os = "android"))]
        {
            open_default(url.as_ref()).map_err(|e| ApiError::new("io_error", e))
        }
    }

    fn set_keep_posted(&self, on: bool) {
        let was = self.keep_posted.swap(on, Ordering::AcqRel);
        // Desktop: the process lives in the tray anyway; only Android needs a foreground service.
        #[cfg(target_os = "android")]
        {
            self.sync_keep_posted();
            if on && !was {
                self.ask_notification_permission();
            }
            // Turned off (the notification's Stop, the tile) after TeleFlock was closed from
            // recents: nothing is left to run, so the process ends instead of idling cached.
            if was && !on && !tauri_plugin_teleflock_android::has_activity() {
                log::info!("Keep me posted off with TeleFlock closed: exiting");
                self.app.exit(0);
            }
        }
        #[cfg(not(target_os = "android"))]
        let _ = was;
    }

    fn tailnet_library(&self) -> Option<String> {
        cfg!(target_os = "android").then(|| "libtf_tailnet.so".to_owned())
    }

    fn set_badge(&self, badge: BadgeState) {
        *self.badge.lock().unwrap_or_else(|e| e.into_inner()) = badge;
        #[cfg(desktop)]
        if let Some(tray) = self.shell.tray.get() {
            tray.update(badge);
        }
    }

    fn device_name(&self) -> String {
        #[cfg(target_os = "android")]
        {
            use tauri_plugin_teleflock_android::TeleFlockAndroidExt;
            if let Ok(name) = self.app.teleflock_android().device_name() {
                return name;
            }
            "Android".to_owned()
        }
        #[cfg(not(target_os = "android"))]
        {
            let env = if cfg!(windows) { "COMPUTERNAME" } else { "HOSTNAME" };
            std::env::var(env)
                .ok()
                .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Desktop".to_owned())
        }
    }

    fn supports_notifications(&self) -> bool {
        #[cfg(target_os = "linux")]
        return self.shell.xdg.get().is_some();
        #[cfg(target_os = "macos")]
        return self.shell.mac.get().is_some_and(|n| n.available());
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        cfg!(any(windows, target_os = "android"))
    }

    fn system_presence(&self) -> SystemPresence {
        #[cfg(desktop)]
        return crate::idle::system_presence();
        #[cfg(not(desktop))]
        SystemPresence::default()
    }

    fn in_front(&self) -> Option<bool> {
        crate::front::app_in_front()
    }

    fn power(&self) -> Option<PowerState> {
        crate::power::read()
    }

    fn watch_power(&self, changed: PowerChanged) -> bool {
        crate::power::watch(changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A system that answers a call only once the test hangs up.
    struct Hanging {
        until: Mutex<mpsc::Receiver<()>>,
        calls: mpsc::Sender<String>,
    }

    impl Hanging {
        fn call(&self, call: String) {
            let _ = self.until.lock().unwrap().recv();
            self.calls.send(call).unwrap();
        }
    }

    impl Notifier for Hanging {
        fn show(&self, p: Presentation) {
            self.call(format!("show {}", p.notification_id));
        }
        fn retract(&self, tag: &str, notification_id: &str) {
            self.call(format!("retract {tag} {notification_id}"));
        }
        fn clear_all(&self) {
            self.call("clear".into());
        }
    }

    /// While the system hangs, nobody who posts or retracts waits for it, and neither does quitting.
    /// Once it answers, it has got everything, in order, and nothing after the end.
    #[test]
    fn nobody_waits_for_a_system_that_hangs() {
        let n = |id: &str| Notification {
            id: id.into(),
            at: 1,
            kind: tf_proto::NotifyKind::Finished,
            agent_id: "a".into(),
            title: "t".into(),
            body: "b".into(),
            request_id: None,
            actions: vec![],
            waits: None,
        };
        let show = |id: &str| present::present(None, &n(id), NotifyStyle::default());
        let (hang_up, until) = mpsc::channel();
        let (calls, made) = mpsc::channel();
        let worker = Worker::start(Arc::new(Hanging { until: Mutex::new(until), calls })).unwrap();
        worker.show(show("n1"));
        worker.retract(present::tag("", &n("n1")), "n1".into());
        worker.show(show("n2"));
        worker.end(Duration::from_millis(10));
        worker.show(show("n3"));
        assert!(made.try_recv().is_err());
        drop(hang_up);
        // Ends with the worker, which holds the other end.
        assert_eq!(made.iter().collect::<Vec<_>>(), ["show n1", "retract /a n1", "show n2", "clear"]);
    }

    #[test]
    fn only_web_urls_open() {
        assert!(is_web_url("https://login.tailscale.com/a/xyz"));
        assert!(is_web_url("http://127.0.0.1:5173/"));
        assert!(!is_web_url("file:///C:/Windows/System32/calc.exe"));
        assert!(!is_web_url("C:\\evil.exe"));
        assert!(!is_web_url("teleflock://agent/a/b"));
    }
}
