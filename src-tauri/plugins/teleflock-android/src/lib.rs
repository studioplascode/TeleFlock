//! TeleFlock Android glue (Kotlin package `dev.teleflock.android`).
//!
//! * Keep me posted (`KeepPostedService`): a `remoteMessaging` foreground service that keeps the
//!   process, and with it the in-process Rust core (SSH links, the embedded Tailscale node),
//!   running while TeleFlock is in the background or closed from recents ([`start_keep_posted`],
//!   [`stop_keep_posted`]). Its notification is one quiet line with Stop. The Quick Settings tile
//!   (`KeepPostedTile`) and Stop ask the core through [`NativeEvent::KeepPosted`].
//! * Agent notifications with up to 3 action buttons and an optional inline reply, posted and
//!   retracted over JNI with the application context ([`post_notification`],
//!   [`retract_notification`]): no activity or WebView needed. Taps on buttons / replies and
//!   swipe-dismissals reach Rust over JNI ([`set_sink`]); a tap waits for the core's
//!   [`ActionReply`] and the notification says how it went. Taps on the body open the app
//!   through a `teleflock://` deep link. Notifications handled elsewhere are retracted by tag +
//!   id (the group summary follows).
//! * The app as a whole entering and leaving the front ([`NativeEvent::AppForeground`], androidx
//!   `ProcessLifecycleOwner`), and closed for good ([`NativeEvent::AppClosed`]).
//! * `POST_NOTIFICATIONS` permission flow, haptics, battery-optimisation status.
//! * Dictation (`Dictation.kt`): the `RECORD_AUDIO` permission flow and the system
//!   `SpeechRecognizer`, whose partial and final phrases stream to the webview over a channel
//!   (Android's WebView has no working Web Speech API). Webview-only: no Rust API.
//! * The microphone for the on-device speech engine (`Microphone.kt`, `AudioRecord` with the
//!   voice recognition source): started and stopped from Rust ([`start_mic`], [`stop_mic`]), its
//!   16-bit PCM handed to the app over JNI ([`set_mic_sink`], [`MicFeed`]).
//! * Save (`Saving.kt`): files the page saves (presented documents, diagrams) are staged in the
//!   cache dir and written where the user picks in the system's save dialog
//!   (`ACTION_CREATE_DOCUMENT`): the WebView has no downloads. Webview-only: no Rust API.
//! * Self-update install: a verified APK from the cache dir goes to the system installer through
//!   the app's FileProvider (`REQUEST_INSTALL_PACKAGES`, "install unknown apps" grant flow).
//! * Default-network changes (Wi-Fi ↔ cellular, VPN up) are reported through the same sink so
//!   the core can reconnect immediately.
//! * Activity lifecycle ([`has_activity`], [`in_foreground`], [`NativeEvent::ActivityResumed`]):
//!   Keep me posted can keep the process running after its activity is destroyed (swiped away
//!   from recents). Kotlin commands are skipped while no activity is alive, and an activity
//!   created in such a process asks for a window, which Tauri only creates once per process.
//!   Resumes are reported too: Tauri's `RunEvent::Resumed` never fires on Android.
//!
//! On non-Android targets the plugin registers nothing; the types still compile so the app can
//! share code paths.

use std::sync::mpsc;

use serde::{Deserialize, Serialize};
use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
pub use android::{
    ApkInstall, Permission, TeleFlockAndroid, TeleFlockAndroidExt, has_activity, in_foreground, post_notification,
    retract_notification, set_mic_sink, set_sink, start_keep_posted, start_mic, stop_keep_posted, stop_mic,
};

/// What the Kotlin microphone capture hands to the app ([`set_mic_sink`]), on its own thread.
#[derive(Debug)]
pub enum MicFeed<'a> {
    /// Mono 16-bit PCM at `rate` Hz from capture `id`.
    Audio { id: u64, rate: u32, samples: &'a [i16] },
    /// Capture `id` ended by itself: `error` says why (the recorder failed); none when it was
    /// stopped (the app left the front, or the app asked).
    Ended { id: u64, error: Option<String> },
}

/// Why the Kotlin microphone capture didn't start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicRefusal {
    /// RECORD_AUDIO isn't granted.
    Permission(String),
    /// TeleFlock isn't in front, or left it while the recorder opened: it never records in the
    /// background.
    Background(String),
    /// No recorder could be opened (another app holds the microphone, no input), or Kotlin
    /// couldn't be reached.
    Device(String),
}

/// The longest message taken from Kotlin's capture (a recorder's error text).
pub const MIC_MESSAGE_MAX: usize = 300;

/// `MicFeed` text from Kotlin: one line, at most [`MIC_MESSAGE_MAX`] characters.
pub fn mic_message(text: &str) -> String {
    text.chars().map(|c| if c.is_control() { ' ' } else { c }).take(MIC_MESSAGE_MAX).collect::<String>().trim().to_owned()
}

/// `RustCalls.startMic`'s answer: empty when the capture runs, else `permission:<why>`,
/// `background:<why>` or `device:<why>`.
pub fn parse_mic_start(answer: &str) -> Result<(), MicRefusal> {
    if answer.is_empty() {
        return Ok(());
    }
    match answer.split_once(':') {
        Some(("permission", why)) => Err(MicRefusal::Permission(mic_message(why))),
        Some(("background", why)) => Err(MicRefusal::Background(mic_message(why))),
        Some((_, why)) => Err(MicRefusal::Device(mic_message(why))),
        None => Err(MicRefusal::Device(mic_message(answer))),
    }
}

/// A user action on one of our notifications, delivered from the Kotlin `ActionReceiver`.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationAction {
    pub host_id: String,
    /// `Notification.id` from tf-proto.
    pub notification_id: String,
    /// `NotifyAction.id`, or `None` for a submitted inline reply.
    pub action_id: Option<String>,
    pub reply: Option<String>,
}

/// One of our notifications, by its tf-proto identity.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRef {
    pub host_id: String,
    pub notification_id: String,
}

/// Events Kotlin pushes into Rust without going through the WebView.
#[derive(Debug)]
pub enum NativeEvent {
    /// A button or inline reply on one of our notifications. The notification waits for `reply`:
    /// answer it once the action reached its agent, or did not.
    Action { action: NotificationAction, reply: ActionReply },
    /// The user swiped a notification away.
    Dismissed(NotificationRef),
    /// The default network changed (became available or its capabilities changed).
    NetworkChanged,
    /// `MainActivity.onResume`. `needs_window`: it has no WebView, e.g. the launcher created it
    /// in a process that outlived the previous activity.
    ActivityResumed { needs_window: bool },
    /// The app as a whole came to the front (`true`: androidx `ProcessLifecycleOwner` ON_START,
    /// one of its activities started, `PreviewActivity` included) or left it (`false`: ON_STOP,
    /// 0.7 s after the last one stopped, so rotations don't count). On a cold start the first
    /// `true` comes before the app's `setup` runs.
    AppForeground(bool),
    /// `MainActivity` finished for good (swiped away from recents, Back at the root), reported
    /// before Tauri destroys its window. Never for a configuration change.
    AppClosed,
    /// Turn Keep me posted on or off: a click on the Quick Settings tile, the notification's
    /// Stop, or an app launch from the tile when it could not start the service itself (Android
    /// refused, or no core ran). That launch reports from `TeleFlockPlugin.load` on a cold
    /// start, which can come before the app's `setup` has finished.
    KeepPosted(bool),
}

/// How a [`NativeEvent::Action`] ended, for the notification waiting for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionOutcome {
    /// The agent has it: a button's notification goes away, a reply's says "Sent".
    Delivered,
    /// It did not reach the agent: the notification asks to answer in the app.
    Failed,
}

/// The answer to a [`NativeEvent::Action`]. The Kotlin `ActionReceiver` waits up to 9 s for it
/// (keeping its broadcast, and so the process, alive), then says the action is still being sent.
/// Dropping it unanswered counts as [`ActionOutcome::Failed`].
#[derive(Debug)]
pub struct ActionReply(mpsc::SyncSender<ActionOutcome>);

impl ActionReply {
    /// A reply and the receiving end the JNI thread waits on.
    #[cfg(any(target_os = "android", test))]
    pub(crate) fn pair() -> (Self, ActionWait) {
        let (tx, rx) = mpsc::sync_channel(1);
        (Self(tx), ActionWait(rx))
    }

    /// Any thread; never blocks. An answer that comes after the wait ended goes nowhere.
    pub fn send(self, outcome: ActionOutcome) {
        let _ = self.0.send(outcome);
    }
}

/// The receiving end of an [`ActionReply`].
#[cfg(any(target_os = "android", test))]
pub(crate) struct ActionWait(mpsc::Receiver<ActionOutcome>);

#[cfg(any(target_os = "android", test))]
impl ActionWait {
    /// The outcome, or `None` when none came within `timeout`: still being sent.
    pub(crate) fn wait(self, timeout: std::time::Duration) -> Option<ActionOutcome> {
        match self.0.recv_timeout(timeout) {
            Ok(outcome) => Some(outcome),
            Err(mpsc::RecvTimeoutError::Disconnected) => Some(ActionOutcome::Failed),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
        }
    }
}

/// One action button.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyButton {
    pub id: String,
    pub title: String,
    /// Destructive styling hint (deny / reject); Android shows it like any other action.
    pub destructive: bool,
}

/// Visual category; picks the accent colour and channel.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NotifyCategory {
    Needs,
    Finished,
    Error,
    Info,
}

/// A notification to post. `(tag, id)` is the Android identity: re-posting with the same pair
/// replaces the previous notification (one live notification per agent). Kotlin reads it as
/// `NotifyArgs`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notify {
    pub id: i32,
    pub tag: String,
    pub host_id: String,
    pub notification_id: String,
    pub category: NotifyCategory,
    pub title: String,
    pub body: String,
    /// Sub-text (host name).
    pub sub_text: Option<String>,
    /// Deep link opened when the body is tapped.
    pub open_url: String,
    /// At most 3 buttons; when `reply` is set at most 2 (Android shows 3 actions total).
    pub buttons: Vec<NotifyButton>,
    pub reply: bool,
    pub reply_label: Option<String>,
    /// Post without sound / heads-up (quiet hours).
    pub silent: bool,
    pub sound: bool,
    pub when: i64,
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("teleflock-android")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let handle =
                    _api.register_android_plugin("dev.teleflock.android", "TeleFlockPlugin")?;
                _app.manage(TeleFlockAndroid(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn the_microphones_start_answer_tells_a_refusal_from_a_missing_device() {
        assert_eq!(parse_mic_start(""), Ok(()));
        assert_eq!(parse_mic_start("permission:RECORD_AUDIO isn't granted"), Err(MicRefusal::Permission("RECORD_AUDIO isn't granted".into())));
        // The app left the screen while the capture started: not a missing microphone.
        assert_eq!(
            parse_mic_start("background:TeleFlock left the front while the microphone opened"),
            Err(MicRefusal::Background("TeleFlock left the front while the microphone opened".into()))
        );
        assert_eq!(
            parse_mic_start("device:the recorder didn't start (state 0): another app may be using the microphone"),
            Err(MicRefusal::Device("the recorder didn't start (state 0): another app may be using the microphone".into()))
        );
        // Anything else is a device's trouble, its text kept to one bounded line.
        assert_eq!(parse_mic_start("busy"), Err(MicRefusal::Device("busy".into())));
        let long = format!("device:{}\nmore", "x".repeat(1_000));
        match parse_mic_start(&long) {
            Err(MicRefusal::Device(m)) => assert!(m.chars().count() <= MIC_MESSAGE_MAX && !m.contains('\n')),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_action_reply_reports_its_outcome_and_an_unanswered_one_fails() {
        let (reply, wait) = ActionReply::pair();
        reply.send(ActionOutcome::Delivered);
        assert_eq!(wait.wait(Duration::from_secs(5)), Some(ActionOutcome::Delivered));

        // The core dropped the event (not set up yet, the host gone): the tap must not pass for sent.
        let (reply, wait) = ActionReply::pair();
        drop(reply);
        assert_eq!(wait.wait(Duration::from_secs(5)), Some(ActionOutcome::Failed));

        // No answer in time: still being sent. An answer after that neither blocks nor panics.
        let (reply, wait) = ActionReply::pair();
        assert_eq!(wait.wait(Duration::from_millis(20)), None);
        reply.send(ActionOutcome::Delivered);
    }
}
