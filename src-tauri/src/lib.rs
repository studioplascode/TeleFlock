//! TeleFlock app shell: embeds the `tf_client` engine and wires it to the webview and the OS
//! (tray, taskbar, OS notifications on Windows/Linux/macOS, deep links, single instance on
//! desktop; Keep me posted, notifications, haptics and Tailscale in TeleFlock on Android).

#[cfg(desktop)]
mod badge;
mod core;
#[cfg(test)]
mod csp;
mod deeplink;
mod docs;
mod drafts;
mod front;
#[cfg(desktop)]
mod frames;
mod platform;
mod power;
mod present;
#[cfg(windows)]
mod toast;
#[cfg(desktop)]
mod idle;
#[cfg(target_os = "macos")]
mod mac_notify;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod mac_model;
#[cfg(desktop)]
mod mic;
#[cfg(target_os = "android")]
mod phone_mic;
#[cfg_attr(not(windows), allow(dead_code))]
mod toastxml;
#[cfg(target_os = "linux")]
mod edit_keys;
#[cfg(target_os = "linux")]
mod xdg_notify;
#[cfg(desktop)]
mod capture;
#[cfg(desktop)]
mod comeback;
#[cfg(desktop)]
mod place;
#[cfg(desktop)]
mod tray;
mod update;

use std::sync::Arc;

use tauri::{App, AppHandle, Manager, RunEvent, Wry, webview::PageLoadEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tf_client::{Engine, EngineConfig, Resume};
use tf_proto::AppEvent;

use crate::core::{Core, CoreState};
use crate::deeplink::Link;
use crate::platform::{Shell, TauriPlatform};

const PLATFORM_NAME: &str = if cfg!(target_os = "android") {
    "android"
} else if cfg!(windows) {
    "windows"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "linux"
};

const CLIENT_APP: &str = if cfg!(mobile) { "teleflock-android" } else { "teleflock-desktop" };

/// Brings the main window forward (desktop); the Android activity is already in front.
fn reveal(app: &AppHandle<Wry>) {
    #[cfg(desktop)]
    tray::show_main(app);
    #[cfg(mobile)]
    let _ = app;
}

fn handle_link(app: &AppHandle<Wry>, url: &tauri::Url) {
    let Some(link) = deeplink::parse(url) else { return };
    let Some(core) = app.try_state::<CoreState>() else { return };
    // Quick capture opens over whatever is in front; the main window stays where it is.
    if link == Link::Capture {
        #[cfg(desktop)]
        capture::show(app);
        return;
    }
    reveal(app);
    match link {
        Link::Agent { host_id, agent_id, notification_id: Some(n) } => core.open_notification(&host_id, &n, Some(&agent_id)),
        Link::Notification { host_id, notification_id } => core.open_notification(&host_id, &notification_id, None),
        Link::Agent { host_id, agent_id, notification_id: None } => core.ui_intent(AppEvent::OpenAgent { host_id, agent_id }),
        Link::AnswerNext => core.ui_intent(AppEvent::AnswerNext),
        Link::Open | Link::Capture => {}
    }
}

/// What the user does with an OS notification, handed to the engine; a click on the body
/// (Linux, macOS) also brings the window forward.
#[cfg(desktop)]
fn notification_sink(app: &AppHandle<Wry>, core: &CoreState) -> present::Sink {
    let (app, core) = (app.clone(), Arc::clone(core));
    Arc::new(move |ev| match ev {
        present::ToastEvent::Activated { host_id, notification_id, action_id, reply } => {
            if action_id.is_none() && reply.is_none() {
                reveal(&app);
                core.open_notification(&host_id, &notification_id, None);
            } else {
                core.toast_action(host_id, notification_id, action_id, reply);
            }
        }
        present::ToastEvent::Dismissed { host_id, notification_id } => core.engine.notification_dismissed(&host_id, &notification_id),
    })
}

fn setup(app: &mut App<Wry>) -> Result<(), Box<dyn std::error::Error>> {
    app.handle().plugin(
        tauri_plugin_log::Builder::default()
            .level(if cfg!(debug_assertions) { log::LevelFilter::Debug } else { log::LevelFilter::Info })
            .max_file_size(2_000_000)
            .build(),
    )?;

    let handle = app.handle().clone();
    let data_dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    #[cfg(desktop)]
    let back = comeback::take(&data_dir);
    #[cfg(desktop)]
    place::open(&handle, &data_dir, back.as_ref())?;
    let shell = Arc::new(Shell::default());
    let platform = Arc::new(TauriPlatform::new(handle.clone(), Arc::clone(&shell))?);
    let cfg = EngineConfig {
        data_dir,
        platform_name: PLATFORM_NAME.to_owned(),
        client_app: CLIENT_APP.to_owned(),
        version: app.package_info().version.to_string(),
        // Dev override: a tf-hostd binary or a dist dir (`<triple>/tf-hostd[.exe]`). Debug builds
        // only: in release an environment variable must never swap the binary deployed to every host.
        hostd_bins_override: if cfg!(debug_assertions) {
            std::env::var_os("TF_HOSTD_BIN").map(std::path::PathBuf::from)
        } else {
            None
        },
    };
    let (engine, initial) = tauri::async_runtime::block_on(Engine::start(cfg, platform.clone()));
    // A dev build's webview loads the UI from the dev server: the TeleFlock Browser's DevTools
    // take its WebSockets too (release builds: the app's own origins only).
    if cfg!(debug_assertions)
        && let Some(url) = app.config().build.dev_url.as_ref()
    {
        engine.allow_browser_origins([url.origin().ascii_serialization()]);
    }
    let core = Core::new(engine, initial);
    app.manage(Arc::clone(&core));
    app.manage(Arc::clone(&platform));
    let updater = update::Updater::new(handle.clone(), Arc::clone(&core));
    #[cfg(desktop)]
    if let Some(failed) = back.as_ref().and_then(|b| b.failed.clone()) {
        updater.came_back(failed);
    }
    updater.start();
    app.manage(updater);

    #[cfg(windows)]
    {
        let icon = app.path().app_local_data_dir().ok().and_then(|dir| {
            let path = dir.join("teleflock-toast.png");
            std::fs::create_dir_all(&dir).ok()?;
            std::fs::write(&path, include_bytes!("../icons/128x128.png")).ok()?;
            Some(path)
        });
        let toasts = toast::Toasts::new(
            &app.config().identifier,
            app.config().product_name.as_deref().unwrap_or("TeleFlock"),
            icon.as_deref(),
            notification_sink(&handle, &core),
        );
        let _ = shell.toasts.set(toasts);
    }

    // Linux: D-Bus notifications. The probe of the notification server may wait for an activatable
    // server to start, so it runs off the setup thread; until it answers the engine sees no
    // notification support and keeps notifications in the inbox.
    #[cfg(target_os = "linux")]
    {
        let icon_dir = app.path().app_local_data_dir().ok();
        let (sink, shell) = (notification_sink(&handle, &core), Arc::clone(&shell));
        std::thread::Builder::new().name("xdg-notify-init".into()).spawn(move || {
            let identity = xdg_notify::Identity::detect(icon_dir.as_deref(), include_bytes!("../icons/128x128.png"));
            if let Some(n) = xdg_notify::Notifier::new(sink, identity) {
                let _ = shell.xdg.set(n);
            }
        })?;
    }

    // macOS: UserNotifications (bundled builds only; asks for the permission on first launch).
    #[cfg(target_os = "macos")]
    if let Some(n) = mac_notify::Notifier::new(notification_sink(&handle, &core)) {
        let _ = shell.mac.set(n);
    }

    #[cfg(desktop)]
    {
        let tray = tray::Tray::install(&handle)?;
        tray.update(platform.badge());
        let _ = shell.tray.set(Arc::clone(&tray));
        watch_motion(Arc::clone(&core), tray);
        capture::install(&handle, Arc::clone(&core));
    }
    // Linux: undo / redo, which WebKitGTK binds to no key, and the paste / delete keys a virtual
    // keyboard sends that GTK 3 can't bind (edit_keys.rs); no WebRTC and no preconnects for
    // presented pages (frames.rs).
    #[cfg(target_os = "linux")]
    if let Some(main) = app.get_webview_window("main") {
        edit_keys::install(&main);
        frames::harden(&main);
    }

    // Deep links: cold start (argv on desktop, launch intent on Android) and warm.
    #[cfg(all(debug_assertions, windows))]
    if let Err(e) = app.deep_link().register_all() {
        log::warn!("registering teleflock:// for this dev build failed: {e}");
    }
    // Linux: the .deb / Arch package's desktop file declares the scheme; an AppImage has none
    // installed, so it registers itself (a `~/.local/share/applications` handler pointing at
    // the AppImage path, refreshed on every launch in case the file moved).
    #[cfg(target_os = "linux")]
    if app.env().appimage.is_some()
        && let Err(e) = app.deep_link().register_all()
    {
        log::warn!("registering teleflock:// for this AppImage failed: {e}");
    }
    let link_app = handle.clone();
    app.deep_link().on_open_url(move |e| {
        for url in e.urls() {
            handle_link(&link_app, &url);
        }
    });
    // After an update's restart the link among the arguments is the old process's, followed then.
    #[cfg(desktop)]
    let followed = back.is_some();
    #[cfg(mobile)]
    let followed = false;
    if !followed && let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in urls {
            handle_link(&handle, &url);
        }
    }
    Ok(())
}

/// Keeps the tray and taskbar animation in line with the animation level in force (the one the
/// power source picks when the user set a level for battery, `tf_client::power::motion`): only
/// Lively (`full`) animates them; Calm (`system`, the default) and Reduced keep them still.
#[cfg(desktop)]
fn watch_motion(core: CoreState, tray: Arc<tray::Tray<Wry>>) {
    use tf_proto::{MotionPref, PowerState, Settings};
    let lively = |s: &Option<Settings>, p: &Option<PowerState>| s.as_ref().is_some_and(|s| tf_client::power::motion(s, p.as_ref()) == MotionPref::Full);
    tauri::async_runtime::spawn(async move {
        let mut rx = core.engine.subscribe();
        // `settings.get` and `app.power` take `{}`; `null` fails to parse as their empty params.
        let mut settings: Option<Settings> = core.engine.call(None, "settings.get", serde_json::json!({})).await.ok().and_then(|v| serde_json::from_value(v).ok());
        // Unsupported on a platform without a power source: the plugged-in level then.
        let mut power: Option<PowerState> = core.engine.call(None, "app.power", serde_json::json!({})).await.ok().and_then(|v| serde_json::from_value(v).ok());
        tray.set_lively(lively(&settings, &power));
        loop {
            match rx.recv().await {
                Ok(AppEvent::Settings { settings: s }) => settings = Some(s),
                Ok(AppEvent::Power { power: p }) => power = Some(p),
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
            tray.set_lively(lively(&settings, &power));
        }
    });
}

/// Process teardown: `RunEvent::Exit`, and the Windows updater right before it runs the
/// installer and exits the process (no `RunEvent::Exit` then).
fn before_exit(app: &AppHandle<Wry>) {
    #[cfg(desktop)]
    place::save(app);
    #[cfg(desktop)]
    if let Some(p) = app.try_state::<Arc<TauriPlatform>>() {
        p.end_notifications();
    }
    if let Some(core) = app.try_state::<CoreState>() {
        tauri::async_runtime::block_on(core.engine.shutdown());
    }
}

/// Android: Keep me posted asked for before the core existed (a cold launch from the Quick
/// Settings tile); the core applies it once it runs (`apply_early_keep_posted`).
#[cfg(target_os = "android")]
static EARLY_KEEP_POSTED: std::sync::Mutex<Option<bool>> = std::sync::Mutex::new(None);

/// Android: notification buttons / replies, network changes, the app's and the activity's
/// lifecycle and Keep me posted toggles arrive over JNI, independent of the WebView. Installed
/// before the builder so a tap right after launch is not lost.
#[cfg(target_os = "android")]
fn install_android_sink() -> Arc<std::sync::OnceLock<AppHandle<Wry>>> {
    use tauri_plugin_teleflock_android::{ActionOutcome, NativeEvent};
    let cell: Arc<std::sync::OnceLock<AppHandle<Wry>>> = Arc::default();
    let sink_cell = Arc::clone(&cell);
    tauri_plugin_teleflock_android::set_sink(move |ev| {
        let core = sink_cell.get().and_then(|app| app.try_state::<CoreState>().map(|c| Arc::clone(&c)));
        match (ev, core) {
            // The core starts with the app on screen and its lifecycle assumes so.
            (NativeEvent::AppForeground(_) | NativeEvent::ActivityResumed { .. }, None) => {}
            (NativeEvent::KeepPosted(on), None) => {
                *EARLY_KEEP_POSTED.lock().unwrap_or_else(|p| p.into_inner()) = Some(on);
            }
            (NativeEvent::ActivityResumed { needs_window }, Some(_)) => {
                // We are on the Android main thread, which must not block: windows are built,
                // and Kotlin commands wait for this thread, on the event loop (whose "main
                // thread" this is not).
                let Some(app) = sink_cell.get() else { return };
                let handle = app.clone();
                if let Err(e) = app.run_on_main_thread(move || activity_resumed(&handle, needs_window)) {
                    log::warn!("activity resume not handled: {e}");
                }
            }
            (NativeEvent::AppForeground(on), Some(core)) => {
                core.engine.app_foreground(on);
                if on && let Some(p) = sink_cell.get().and_then(|a| a.try_state::<Arc<TauriPlatform>>()) {
                    p.sync_keep_posted();
                }
            }
            (NativeEvent::AppClosed, Some(core)) => core.engine.app_closed(),
            (NativeEvent::KeepPosted(on), Some(core)) => {
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = core.engine.set_keep_posted(on).await {
                        log::warn!("Keep me posted {on}: {}", e.message);
                    }
                });
            }
            (NativeEvent::Action { action: a, reply }, Some(core)) => {
                // The receiver waits (bounded) for how it ended, to tell the user in the shade.
                tauri::async_runtime::spawn(async move {
                    let done = core.engine.notification_action(&a.host_id, &a.notification_id, a.action_id.as_deref(), a.reply).await;
                    if let Err(e) = &done {
                        log::warn!("notification action {}/{:?} on {} failed: {e}", a.notification_id, a.action_id, a.host_id);
                    }
                    reply.send(if done.is_ok() { ActionOutcome::Delivered } else { ActionOutcome::Failed });
                });
            }
            (NativeEvent::Dismissed(r), Some(core)) => core.engine.notification_dismissed(&r.host_id, &r.notification_id),
            (NativeEvent::NetworkChanged, Some(core)) => core.engine.resume(Resume::Network),
            (ev, None) => log::warn!("native event before the core started: {ev:?}"),
        }
    });
    cell
}

/// Android: Keep me posted toggled from the tile before the core ran.
#[cfg(target_os = "android")]
fn apply_early_keep_posted(app: &AppHandle<Wry>) {
    let Some(on) = EARLY_KEEP_POSTED.lock().unwrap_or_else(|p| p.into_inner()).take() else { return };
    let Some(core) = app.try_state::<CoreState>().map(|c| Arc::clone(&c)) else { return };
    tauri::async_runtime::spawn(async move {
        if let Err(e) = core.engine.set_keep_posted(on).await {
            log::warn!("Keep me posted {on}: {}", e.message);
        }
    });
}

/// Android: the main activity came to the front (`MainActivity.onResume`; Tauri's
/// `RunEvent::Resumed` never fires there). Verifies the links, resumes a pending update install
/// (or checks for one), and gives a new activity its window back. The app as a whole coming back
/// (parked connections, the Keep me posted service) is `NativeEvent::AppForeground`.
/// Event loop thread.
#[cfg(target_os = "android")]
fn activity_resumed(app: &AppHandle<Wry>, needs_window: bool) {
    if needs_window {
        restore_main_window(app);
    }
    if let Some(core) = app.try_state::<CoreState>() {
        core.engine.resume(Resume::Foreground);
    }
    if let Some(u) = app.try_state::<update::UpdaterState>() {
        u.resumed();
    }
}

/// Android: gives an activity without a window the main window back. Tauri creates the
/// configured windows once per process, in `setup`, but Keep me posted keeps the process running
/// after its activity is destroyed (swiped away from recents): the next activity the launcher
/// creates had no WebView and stayed blank until a force stop (tauri-apps/tauri#15671). The new
/// window binds to that activity. Event loop thread only.
#[cfg(target_os = "android")]
fn restore_main_window(app: &AppHandle<Wry>) {
    // No state yet: `setup` has not run, and creates the window itself.
    if app.try_state::<CoreState>().is_none()
        || !app.webview_windows().is_empty()
        || !tauri_plugin_teleflock_android::has_activity()
    {
        return;
    }
    let Some(config) = app.config().app.windows.iter().find(|w| w.create).cloned() else { return };
    match tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build()) {
        Ok(_) => log::info!("window '{}' restored for a new activity", config.label),
        Err(e) => log::error!("restoring window '{}' failed: {e}", config.label),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "android")]
    let android_app = install_android_sink();
    #[cfg(target_os = "android")]
    phone_mic::install();

    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // Must be the first plugin. With the deep-link feature, a second instance's
        // `teleflock://` argv is forwarded to the deep-link plugin (→ on_open_url) here.
        // The Quick capture link opens its own window, not the main one.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !argv.iter().any(|a| deeplink::is_capture(a)) {
                tray::show_main(app);
            }
        }));
    }
    builder = builder.plugin(tauri_plugin_deep_link::init());
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_snap_layout::init().button_id("tf-max").build())
            // Endpoints are set per check (src/update); pubkey + install mode come from tauri.conf.json.
            .plugin(tauri_plugin_updater::Builder::new().build())
            // WebRTC out of every sandboxed frame, those a presented page makes included (frames.rs).
            .plugin(frames::plugin());
    }
    #[cfg(target_os = "android")]
    {
        builder = builder.plugin(tauri_plugin_teleflock_android::init());
    }

    #[cfg(desktop)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        core::core_call,
        core::core_term_input,
        core::core_events,
        core::core_events_taken,
        drafts::drafts_listen,
        drafts::drafts_flushed,
        drafts::drafts_busy,
        docs::doc_stage,
        docs::doc_release,
        docs::doc_open,
        capture::capture_status,
        capture::capture_open,
        capture::capture_hide,
        capture::capture_draft,
        capture::capture_resize,
        capture::capture_show_main,
    ]);
    #[cfg(mobile)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        core::core_call,
        core::core_term_input,
        core::core_events,
        core::core_events_taken,
        drafts::drafts_listen,
        drafts::drafts_flushed,
        drafts::drafts_busy,
        docs::doc_stage,
        docs::doc_release,
        docs::doc_open,
    ]);
    #[cfg_attr(mobile, allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // Desktop: `setup` builds the main window at its place (`place.rs`).
    #[cfg(desktop)]
    for w in &mut context.config_mut().app.windows {
        w.create = false;
    }
    let app = builder
        // Which pages save their drafts when asked (before an update ends the process, Quit) and
        // which hold work a restart would lose.
        .manage(drafts::Drafts::default())
        // Agent-presented HTML documents, framed from `tfdoc` URLs (docs.rs).
        .manage(docs::Docs::default())
        .register_asynchronous_uri_scheme_protocol(docs::SCHEME, docs::serve)
        .on_page_load(|webview, payload| {
            if payload.event() != PageLoadEvent::Started {
                return;
            }
            if let Some(drafts) = webview.try_state::<drafts::Drafts>() {
                drafts.page_loading(webview.label());
            }
            // Only the main page owns the engine's page state (terminals, sessions); the Quick
            // capture page never opens any.
            if webview.label() == "main"
                && let Some(core) = webview.try_state::<CoreState>()
            {
                core.page_reset();
            }
        })
        .on_window_event(|window, event| match event {
            // Desktop: closing hides to the tray; agents keep running and notifying.
            #[cfg(desktop)]
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if window.label() == place::LABEL {
                    place::save(window.app_handle());
                }
                let _ = window.hide();
                if let Some(u) = window.try_state::<update::UpdaterState>() {
                    u.left_front();
                }
            }
            #[cfg(desktop)]
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) if window.label() == place::LABEL => place::changed(window.app_handle()),
            // Hidden behind another window or minimized, or Quick capture lost the focus: on a
            // system that doesn't say whether anyone is at the computer, a waiting update may
            // install once the user has been away for a whole grace (`update::apply`); either window
            // getting the focus again starts that over.
            #[cfg(desktop)]
            tauri::WindowEvent::Focused(false) if matches!(window.label(), "main" | capture::LABEL) => {
                if let Some(u) = window.try_state::<update::UpdaterState>() {
                    u.left_front();
                }
            }
            tauri::WindowEvent::Focused(true) => {
                // Android: `activity_resumed` tells the updater instead.
                #[cfg(desktop)]
                if let Some(u) = window.try_state::<update::UpdaterState>() {
                    u.foreground();
                }
                if let Some(core) = window.try_state::<CoreState>() {
                    // Focus comes with every alt-tab (Android: every dialog closed): only quiet
                    // links are checked (`Resume`).
                    core.engine.resume(if cfg!(desktop) { Resume::Focus } else { Resume::Foreground });
                }
            }
            _ => {}
        })
        .setup(setup)
        .build(context)
        .expect("error while building TeleFlock");

    #[cfg(target_os = "android")]
    {
        let _ = android_app.set(app.handle().clone());
        apply_early_keep_posted(app.handle());
    }

    app.run(|app, event| match event {
        RunEvent::ExitRequested { code: None, api, .. } => {
            // Desktop: the tray keeps the app alive. Android: the core outlives the activity
            // (closed from recents) only for Keep me posted; otherwise nothing runs on.
            let keep = cfg!(desktop) || app.try_state::<Arc<TauriPlatform>>().is_some_and(|p| p.keep_posted());
            if keep {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            // Before the engine goes down: it reads `settings.autoUpdate`.
            #[cfg(desktop)]
            if let Some(u) = app.try_state::<update::UpdaterState>() {
                u.apply_on_quit();
            }
            before_exit(app)
        }
        // macOS: closing hid the window to the tray; a Dock icon click brings it back.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows: false, .. } => tray::show_main(app),
        // Android: the activity is gone, and its page with it (`on_page_load` only sees new pages).
        #[cfg(target_os = "android")]
        RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } => {
            if let Some(core) = app.try_state::<CoreState>() {
                core.page_reset();
            }
            log::info!("window '{label}' destroyed with its activity");
            // The launcher's next activity may already be up, waiting for a window.
            restore_main_window(app);
        }
        _ => {}
    });
}
