use std::collections::BTreeSet;
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JClass, JObject, JShortArray, JString, JValue},
    sys::{JNI_FALSE, JNI_TRUE, jboolean, jint, jlong},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tauri::{
    Manager, Runtime,
    plugin::{PermissionState, PluginHandle, mobile::PluginInvokeError},
};

use crate::{ActionOutcome, ActionReply, MicFeed, MicRefusal, NativeEvent, NotificationAction, NotificationRef, Notify};

/// Ids (`WryActivity.id`) of this process's live activities, reported by `MainActivity`.
static ACTIVITIES: Mutex<BTreeSet<i32>> = Mutex::new(BTreeSet::new());

/// `MainActivity` is resumed (between `onResume` and `onPause`).
static FOREGROUND: AtomicBool = AtomicBool::new(false);

/// Whether an activity is alive. Kotlin commands (and windows) need one, but Keep me posted's
/// service keeps the process and its Rust core running after the last activity is destroyed
/// (swiped away from recents).
pub fn has_activity() -> bool {
    !ACTIVITIES.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
}

/// Whether the app is in front (an activity is resumed). Starting another activity, e.g. the
/// system package installer, only works then (background activity starts are blocked).
pub fn in_foreground() -> bool {
    FOREGROUND.load(Ordering::Acquire) && has_activity()
}

pub struct TeleFlockAndroid<R: Runtime>(pub PluginHandle<R>);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permission {
    pub post_notification: PermissionState,
}

impl<R: Runtime> TeleFlockAndroid<R> {
    /// Runs a Kotlin command. Without an activity, Tauri has no way to reach the plugin (wry's
    /// dispatcher panics), so the call fails as `UnreachableWebview` instead.
    fn run<T: DeserializeOwned>(&self, command: &str, payload: impl Serialize) -> Result<T, PluginInvokeError> {
        if !has_activity() {
            return Err(PluginInvokeError::UnreachableWebview);
        }
        // The last activity can still go between the check and the dispatch (it is reported
        // before wry drops it, but on another thread): the same panic, caught.
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.0.run_mobile_plugin(command, payload)))
            .unwrap_or(Err(PluginInvokeError::UnreachableWebview))
    }

    pub fn notification_permission(&self) -> Result<Permission, PluginInvokeError> {
        self.run("notificationPermission", ())
    }
    /// Shows the system prompt (Android 13+) when the state is `prompt*`. Resolves after the
    /// user answered.
    pub async fn request_notification_permission(&self) -> Result<Permission, PluginInvokeError> {
        if !has_activity() {
            return Err(PluginInvokeError::UnreachableWebview);
        }
        self.0
            .run_mobile_plugin_async("requestNotificationPermission", ())
            .await
    }
    pub fn are_notifications_enabled(&self) -> bool {
        matches!(
            self.notification_permission(),
            Ok(Permission { post_notification: PermissionState::Granted })
        )
    }
    pub fn device_name(&self) -> Result<String, PluginInvokeError> {
        #[derive(Deserialize)]
        struct Name {
            name: String,
        }
        self.run::<Name>("deviceName", ()).map(|n| n.name)
    }
    pub fn open_url(&self, url: &str) -> Result<(), PluginInvokeError> {
        self.run("openUrl", serde_json::json!({ "url": url }))
    }
    /// Hands a downloaded APK (a file under the app cache dir) to the system package installer.
    /// Without the "install unknown apps" permission the installer is not started; with
    /// `open_settings` the permission screen for this package opens instead.
    pub fn install_apk(&self, path: &str, open_settings: bool) -> Result<ApkInstall, PluginInvokeError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Args<'a> {
            path: &'a str,
            open_settings: bool,
        }
        #[derive(Deserialize)]
        struct Res {
            status: ApkInstall,
        }
        self.run::<Res>("installApk", Args { path, open_settings }).map(|r| r.status)
    }
}

/// Outcome of [`TeleFlockAndroid::install_apk`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApkInstall {
    /// The system install prompt is showing.
    Started,
    /// `canRequestPackageInstalls()` is false: the user has to allow installs from TeleFlock.
    NeedsPermission,
}

pub trait TeleFlockAndroidExt<R: Runtime> {
    fn teleflock_android(&self) -> &TeleFlockAndroid<R>;
}

impl<R: Runtime, T: Manager<R>> TeleFlockAndroidExt<R> for T {
    fn teleflock_android(&self) -> &TeleFlockAndroid<R> {
        self.state::<TeleFlockAndroid<R>>().inner()
    }
}

// ── Rust → Kotlin ─────────────────────────────────────────────────────────────────────────────

/// What Rust needs to call Kotlin from any thread, handed over by `RustBridge.register`
/// (`MainActivity.onCreate`, before Tauri sets the core up). A thread Rust attached to the JVM
/// can't look up app classes (`FindClass` there sees only the system class loader), so the
/// class comes along.
struct Bridge {
    vm: JavaVM,
    /// `dev.teleflock.android.RustCalls`.
    calls: GlobalRef,
    /// The application context.
    context: GlobalRef,
}

static BRIDGE: OnceLock<Bridge> = OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Retract<'a> {
    id: i32,
    tag: &'a str,
    notification_id: &'a str,
}

/// Posts (or replaces) a notification. No activity needed; any thread.
pub fn post_notification(n: &Notify) -> Result<(), String> {
    let json = serde_json::to_string(n).map_err(|e| e.to_string())?;
    call_kotlin(|env, b| {
        let json = env.new_string(json)?;
        env.call_static_method(
            &b.calls,
            "post",
            "(Landroid/content/Context;Ljava/lang/String;)V",
            &[JValue::Object(b.context.as_obj()), JValue::Object(&json)],
        )?;
        Ok(())
    })
}

/// Removes the notification `(tag, id)` if it still shows `notification_id` (a newer one of the
/// same agent stays), and updates or removes the group summary. No activity needed; any thread.
pub fn retract_notification(id: i32, tag: &str, notification_id: &str) -> Result<(), String> {
    let json = serde_json::to_string(&Retract { id, tag, notification_id }).map_err(|e| e.to_string())?;
    call_kotlin(|env, b| {
        let json = env.new_string(json)?;
        env.call_static_method(
            &b.calls,
            "retract",
            "(Landroid/content/Context;Ljava/lang/String;)V",
            &[JValue::Object(b.context.as_obj()), JValue::Object(&json)],
        )?;
        Ok(())
    })
}

/// Starts Keep me posted's foreground service; a running one stays as it is, so calling it again
/// is cheap. `Ok(false)`: Android refused, as it does while TeleFlock is in the background
/// (Android 12+); try again when it comes to the front. Any thread.
pub fn start_keep_posted() -> Result<bool, String> {
    call_kotlin(|env, b| {
        env.call_static_method(
            &b.calls,
            "startKeepPosted",
            "(Landroid/content/Context;)Z",
            &[JValue::Object(b.context.as_obj())],
        )?
        .z()
    })
}

/// Stops Keep me posted's foreground service (one still starting stops once it started). Any
/// thread.
pub fn stop_keep_posted() -> Result<(), String> {
    call_kotlin(|env, b| {
        env.call_static_method(
            &b.calls,
            "stopKeepPosted",
            "(Landroid/content/Context;)V",
            &[JValue::Object(b.context.as_obj())],
        )?;
        Ok(())
    })
}

/// Starts microphone capture `id` in Kotlin (`Microphone.kt`: `AudioRecord` with the voice
/// recognition source, checking RECORD_AUDIO first); its audio goes to the mic sink until it
/// stops. Any thread.
pub fn start_mic(id: u64) -> Result<(), MicRefusal> {
    let answer = call_kotlin(|env, b| {
        let answer = env
            .call_static_method(
                &b.calls,
                "startMic",
                "(Landroid/content/Context;J)Ljava/lang/String;",
                &[JValue::Object(b.context.as_obj()), JValue::Long(id as jlong)],
            )?
            .l()?;
        Ok(String::from(env.get_string(&JString::from(answer))?))
    })
    .map_err(MicRefusal::Device)?;
    crate::parse_mic_start(&answer)
}

/// Stops microphone capture `id`; only signals it (it may be called from the capture's own
/// thread, through the sink). Any thread.
pub fn stop_mic(id: u64) -> Result<(), String> {
    call_kotlin(|env, b| {
        env.call_static_method(
            &b.calls,
            "stopMic",
            "(Landroid/content/Context;J)V",
            &[JValue::Object(b.context.as_obj()), JValue::Long(id as jlong)],
        )?;
        Ok(())
    })
}

/// Runs `f` with this thread attached to the JVM (for good if it was not: the core's threads
/// call again, and detach when they end) inside a local frame, so the references it creates are
/// freed. A Java exception becomes `Err` with its `toString()`.
fn call_kotlin<T>(f: impl FnOnce(&mut JNIEnv, &Bridge) -> jni::errors::Result<T>) -> Result<T, String> {
    let bridge = BRIDGE.get().ok_or("the Kotlin bridge is not registered: no activity was created in this process")?;
    let mut env = bridge
        .vm
        .attach_current_thread_as_daemon()
        .map_err(|e| format!("attaching to the JVM: {e}"))?;
    env.with_local_frame(8, |env| -> jni::errors::Result<Result<T, String>> {
        Ok(match f(env, bridge) {
            Ok(v) => Ok(v),
            Err(jni::errors::Error::JavaException) => Err(take_exception(env)),
            Err(e) => Err(e.to_string()),
        })
    })
    .map_err(|e| e.to_string())?
}

/// Clears the pending Java exception and describes it.
fn take_exception(env: &mut JNIEnv) -> String {
    let throwable = env.exception_occurred();
    let _ = env.exception_clear();
    let text = throwable.and_then(|t| {
        let s = env.call_method(&t, "toString", "()Ljava/lang/String;", &[])?.l()?;
        env.get_string(&JString::from(s)).map(String::from)
    });
    text.unwrap_or_else(|_| {
        let _ = env.exception_clear();
        "a Java exception".to_owned()
    })
}

// ── Kotlin → Rust ─────────────────────────────────────────────────────────────────────────────

type Sink = Box<dyn Fn(NativeEvent) + Send + Sync>;
static SINK: OnceLock<Sink> = OnceLock::new();

/// Installs the receiver for [`NativeEvent`]s. Call once, before the Tauri builder runs. The
/// callback runs on an Android thread (the main thread; a notification action's worker): it
/// must not block.
pub fn set_sink(f: impl Fn(NativeEvent) + Send + Sync + 'static) {
    let _ = SINK.set(Box::new(f));
}

type MicSink = Box<dyn Fn(MicFeed<'_>) + Send + Sync>;
static MIC_SINK: OnceLock<MicSink> = OnceLock::new();

/// Installs the receiver of the Kotlin microphone's audio; once, before a capture starts. It runs
/// on the capture's thread, 50 times a second: it must not block.
pub fn set_mic_sink(f: impl Fn(MicFeed<'_>) + Send + Sync + 'static) {
    let _ = MIC_SINK.set(Box::new(f));
}

/// The most samples one `onMicAudio` passes on: a second at 48 kHz (Kotlin sends 20 ms).
const MIC_CHUNK_MAX: jint = 48_000;

/// Hands `ev` to the sink; false when there is none yet (the core is not set up).
fn deliver(ev: NativeEvent) -> jboolean {
    match SINK.get() {
        Some(sink) => {
            sink(ev);
            JNI_TRUE
        }
        None => JNI_FALSE,
    }
}

/// `RustBridge.onRegister(RustCalls::class.java, applicationContext)` from `RustBridge.register`.
/// The first registration in a process wins: both are the same for every activity.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onRegister(
    env: JNIEnv,
    _class: JClass,
    calls: JClass,
    context: JObject,
) {
    if BRIDGE.get().is_some() {
        return;
    }
    let bridge = env.get_java_vm().and_then(|vm| {
        Ok(Bridge { vm, calls: env.new_global_ref(&calls)?, context: env.new_global_ref(&context)? })
    });
    match bridge {
        Ok(bridge) => {
            let _ = BRIDGE.set(bridge);
        }
        Err(e) => log::error!("teleflock-android: registering the Kotlin bridge failed: {e}"),
    }
}

/// `RustBridge.onActivityCreated(id)`, after `WryActivity.onCreate` registered the activity.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onActivityCreated(_env: JNIEnv, _class: JClass, id: jint) {
    ACTIVITIES.lock().unwrap_or_else(|p| p.into_inner()).insert(id);
}

/// `RustBridge.onActivityDestroyed(id)`, before `WryActivity.onDestroy` (not for configuration
/// changes: the replacement keeps the id, its window and its WebView).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onActivityDestroyed(_env: JNIEnv, _class: JClass, id: jint) {
    let mut activities = ACTIVITIES.lock().unwrap_or_else(|p| p.into_inner());
    activities.remove(&id);
    if activities.is_empty() {
        FOREGROUND.store(false, Ordering::Release);
    }
}

/// `RustBridge.onActivityResumed(needsWindow)` from `MainActivity.onResume`: the app is in front.
/// Tauri's own `RunEvent::Resumed` never fires on Android (the event loop never polls). Returns
/// false before the core is up (cold start: Tauri creates the window itself).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onActivityResumed(
    _env: JNIEnv,
    _class: JClass,
    needs_window: jboolean,
) -> jboolean {
    FOREGROUND.store(true, Ordering::Release);
    deliver(NativeEvent::ActivityResumed { needs_window: needs_window != JNI_FALSE })
}

/// `RustBridge.onActivityPaused()` from `MainActivity.onPause`: the activity left the front.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onActivityPaused(_env: JNIEnv, _class: JClass) {
    FOREGROUND.store(false, Ordering::Release);
}

/// `RustBridge.onAppForeground(foreground)`: `ProcessLifecycleOwner` ON_START / ON_STOP.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onAppForeground(
    _env: JNIEnv,
    _class: JClass,
    foreground: jboolean,
) -> jboolean {
    deliver(NativeEvent::AppForeground(foreground != JNI_FALSE))
}

/// `RustBridge.onAppClosed()` from `MainActivity.onDestroy` when it is finishing.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onAppClosed(_env: JNIEnv, _class: JClass) -> jboolean {
    deliver(NativeEvent::AppClosed)
}

/// `RustBridge.onKeepPosted(on)`: the tile, the notification's Stop, or a launch from the tile.
/// Returns false when no core runs, so Kotlin can act without it.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onKeepPosted(
    _env: JNIEnv,
    _class: JClass,
    on: jboolean,
) -> jboolean {
    deliver(NativeEvent::KeepPosted(on != JNI_FALSE))
}

/// `RustBridge.onNotificationAction(json, waitMs)`: a button or inline reply on one of our
/// notifications, on `ActionReceiver`'s worker thread. Waits until the core answers the
/// [`ActionReply`] or `waitMs` passed. The result codes are Kotlin's `ActionOutcome`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onNotificationAction(
    mut env: JNIEnv,
    _class: JClass,
    json: JString,
    wait_ms: jlong,
) -> jint {
    const NOT_READY: jint = 0;
    const DELIVERED: jint = 1;
    const FAILED: jint = 2;
    const PENDING: jint = 3;
    let Some(sink) = SINK.get() else { return NOT_READY };
    let action = env
        .get_string(&json)
        .map_err(|e| e.to_string())
        .and_then(|json| serde_json::from_str::<NotificationAction>(&String::from(json)).map_err(|e| e.to_string()));
    let action = match action {
        Ok(action) => action,
        Err(e) => {
            log::warn!("teleflock-android: bad notification action payload: {e}");
            return FAILED;
        }
    };
    let (reply, wait) = ActionReply::pair();
    sink(NativeEvent::Action { action, reply });
    match wait.wait(Duration::from_millis(u64::try_from(wait_ms).unwrap_or(0))) {
        Some(ActionOutcome::Delivered) => DELIVERED,
        Some(ActionOutcome::Failed) => FAILED,
        None => PENDING,
    }
}

/// `RustBridge.onNotificationDismissed(json)`: the user swiped one of our notifications away.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onNotificationDismissed(
    mut env: JNIEnv,
    _class: JClass,
    json: JString,
) -> jboolean {
    let Ok(json) = env.get_string(&json) else { return JNI_FALSE };
    let json: String = json.into();
    if SINK.get().is_none() {
        return JNI_FALSE;
    }
    match serde_json::from_str::<NotificationRef>(&json) {
        Ok(r) => deliver(NativeEvent::Dismissed(r)),
        Err(e) => {
            log::warn!("teleflock-android: bad notification dismissal payload: {e}");
            JNI_FALSE
        }
    }
}

/// `RustBridge.onMicAudio(id, data, len, rate)`: the first `len` samples of `data`, mono 16-bit
/// PCM at `rate` Hz, from Kotlin's capture `id` (`Microphone.kt`, on its reader thread).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onMicAudio(
    env: JNIEnv,
    _class: JClass,
    id: jlong,
    data: JShortArray,
    len: jint,
    rate: jint,
) {
    thread_local! {
        static BUF: std::cell::RefCell<Vec<i16>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    let Some(sink) = MIC_SINK.get() else { return };
    let (Ok(id), Ok(rate)) = (u64::try_from(id), u32::try_from(rate)) else { return };
    if !(8_000..=192_000).contains(&rate) {
        return;
    }
    let n = len.min(env.get_array_length(&data).unwrap_or(0)).clamp(0, MIC_CHUNK_MAX) as usize;
    if n == 0 {
        return;
    }
    BUF.with_borrow_mut(|buf| {
        buf.resize(n, 0);
        if env.get_short_array_region(&data, 0, buf).is_ok() {
            // A panic must not unwind into the JVM (that would end the app).
            let fed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(MicFeed::Audio { id, rate, samples: buf })));
            if fed.is_err() {
                log::error!("teleflock-android: the microphone's audio couldn't be handed over");
            }
        }
    });
}

/// `RustBridge.onMicEnded(id, error)`: Kotlin's capture `id` ended (`error` null: stopped, by
/// the app or because it left the front).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onMicEnded(
    mut env: JNIEnv,
    _class: JClass,
    id: jlong,
    error: JString,
) {
    let Some(sink) = MIC_SINK.get() else { return };
    let Ok(id) = u64::try_from(id) else { return };
    let error = if error.is_null() { None } else { env.get_string(&error).ok().map(|s| crate::mic_message(&String::from(s))) };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(MicFeed::Ended { id, error })));
}

/// `RustBridge.onNetworkChanged()`: the default network became available / changed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_teleflock_android_RustBridge_onNetworkChanged(
    _env: JNIEnv,
    _class: JClass,
) -> jboolean {
    deliver(NativeEvent::NetworkChanged)
}
