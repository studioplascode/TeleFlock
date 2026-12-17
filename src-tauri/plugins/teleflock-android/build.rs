// Commands the webview may invoke directly (`plugin:teleflock-android|<name>`). Everything else is
// driven from Rust, outside the ACL: the permission flow, device name, URLs and the APK install
// through `run_mobile_plugin`, notifications and Keep me posted through JNI static calls.
const COMMANDS: &[&str] = &[
    "haptic",
    "notification_permission",
    "request_notification_permission",
    "battery_status",
    "request_ignore_battery_optimizations",
    "microphone_permission",
    "request_microphone_permission",
    "open_app_settings",
    "dictation_available",
    "start_dictation",
    "stop_dictation",
    "cancel_dictation",
    "take_shares",
    "share_image",
    "stage_file",
    "save_file",
    "open_preview",
    "take_preview_captures",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").build();
}
