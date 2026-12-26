//! Host-OS integration supplied by the embedder (Tauri shell, devserver).

use std::sync::Arc;

use tf_proto::{ApiError, HostProfile, Notification, PowerState};

/// How a notification should be presented (derived from settings + quiet hours).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct NotifyStyle {
    /// Play the platform sound, on a phone with vibration and heads-up (`settings.notifySound`, not in
    /// quiet hours, and of several questions that come together only the first).
    pub sound: bool,
    /// Quiet hours: post silently (no heads-up / toast popup, no sound); keep it in the shade.
    pub silent: bool,
    /// Offer an inline text reply (Android RemoteInput / toast input). Route the text to
    /// [`crate::Engine::notification_action`] with `reply: Some(text)`; the engine answers
    /// the pending request as free text or sends it as a prompt.
    pub reply: bool,
}

/// Aggregate counts across all connected hosts (tray badge, taskbar overlay).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BadgeState {
    /// Agents in the Needs-you column (the badge number).
    pub needs: u32,
    /// Agents in the Running column.
    pub running: u32,
}

/// What the system knows about its user (desktop shells): input anywhere on the machine, not
/// only in TeleFlock's window. The engine combines it with what the UI reports (`app.presence`)
/// into the device presence it sends to hosts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SystemPresence {
    /// Time since the last keyboard or pointer input anywhere in the user's session.
    pub idle: Option<std::time::Duration>,
    /// The session's screen is locked (nobody can see a notification).
    pub locked: Option<bool>,
}

/// Called by the platform (from any thread) whenever this device's power source, battery or
/// battery saver may have changed ([`Platform::watch_power`]); the engine reads
/// [`Platform::power`] again.
pub type PowerChanged = Arc<dyn Fn() + Send + Sync>;

/// Implemented by the embedder. All methods are called from tokio tasks and must not block
/// for long (dispatch to the UI thread internally if needed).
pub trait Platform: Send + Sync + 'static {
    /// Show an OS notification. Called only after the engine applied the notification
    /// settings (`notifyNeeds`/`notifyFinished`/`notifyErrors`), or to say that an answer given on
    /// one wasn't sent. `n.actions` holds at most 3 actions; route them and replies back through
    /// [`crate::Engine::toast_action`] (a platform that tells the user itself how it went:
    /// [`crate::Engine::notification_action`]), a click on the notification through
    /// [`crate::Engine::open_notification`] and user dismissals through
    /// [`crate::Engine::notification_dismissed`]. Keep at most one notification per (host, agent):
    /// a newer one replaces the older.
    /// `host` is `None` only for `app.notifyTest`.
    fn notify(&self, host: Option<&HostProfile>, n: &Notification, style: NotifyStyle);
    /// Remove the OS notification posted for `n` (handled elsewhere: its request was resolved,
    /// or it was read in the app). Must be a no-op when the agent's notification shown now is
    /// a newer one, or it is gone already. Platforms without OS notifications keep the default.
    fn retract(&self, _host_id: &str, _n: &Notification) {}
    /// Open a URL in the system browser (Tailscale auth URLs, previews).
    fn open_external(&self, url: &str) -> Result<(), ApiError>;
    /// Android: Keep me posted (`settings.keepPosted`): hold the process in the background (a
    /// foreground service with a silent, minimized notification) while `on`. Called at start and
    /// whenever it changes. Elsewhere the process outlives its window anyway.
    fn set_keep_posted(&self, _on: bool) {}
    /// Tailscale in TeleFlock: the library of the app's own Tailscale node (Android:
    /// `libtf_tailnet.so`, opened on first use; needs tf-client's `tailnet` feature). `None`: no
    /// node; hosts always use the device's network (desktop, devserver).
    fn tailnet_library(&self) -> Option<String> {
        None
    }
    /// Called whenever the aggregate counts change.
    fn set_badge(&self, badge: BadgeState);
    /// Default device name (used when `settings.deviceName` is empty).
    fn device_name(&self) -> String;
    /// `AppCapabilities.notifications`.
    fn supports_notifications(&self) -> bool {
        true
    }
    /// System-wide input idle time and screen lock (Windows `GetLastInputInfo`, macOS
    /// `CGEventSourceSecondsSinceLastEventType`, Linux desktop D-Bus services). Called about every
    /// 15 s off the async runtime (`spawn_blocking`): a D-Bus round trip is fine, more is not.
    /// Default: unknown, and presence then rests on what the UI reports.
    fn system_presence(&self) -> SystemPresence {
        SystemPresence::default()
    }
    /// Whether the app is what the user works in right now, answered at once, without waiting for
    /// the UI thread (Windows: the foreground window is one of ours; Android: the app is on
    /// screen). `None`: this system can't be asked that way, and what the page reports
    /// (`app.presence`) stands alone (the default). The engine asks before it posts a
    /// notification: in front, the toast in the window tells the user instead.
    fn in_front(&self) -> Option<bool> {
        None
    }
    /// This device's power source for the animation level that follows it (architecture §6.3):
    /// battery present, on battery, battery saver (Windows `GetSystemPowerStatus`, macOS IOKit
    /// power sources and Low Power Mode, Linux UPower or `/sys/class/power_supply`). `None`: this
    /// platform cannot tell, now or ever (the default; the devserver, whose page may run on
    /// another device). A platform that can always answers, `has_battery: false` when it finds
    /// none. Called off the async runtime (`spawn_blocking`) at start, after each change
    /// [`Platform::watch_power`] reports, when the UI comes into view, and every 30 s while it is
    /// in view on a platform without change events; a read must stay cheap (a few D-Bus calls).
    fn power(&self) -> Option<PowerState> {
        None
    }
    /// Starts the system's power notifications: `changed` is called (from any thread) whenever
    /// the power source, the battery or the battery saver may have changed, for as long as the
    /// process runs. Returns false when this platform has none (the default): the engine then
    /// reads [`Platform::power`] every 30 s while the UI is in view. Called once, off the async
    /// runtime.
    fn watch_power(&self, _changed: PowerChanged) -> bool {
        false
    }
}
