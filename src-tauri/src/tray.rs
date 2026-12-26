//! Desktop tray icon + taskbar indicators.
//!
//! * Tray icon: app icon with a comet while agents run (orbiting in Lively motion; still in Calm
//!   and Reduced, and always on Linux) and a pink count badge when agents need you. Tooltip
//!   "3 running · 2 need you". Menu: Answer next (n), Quick capture (its shortcut), Before you go…,
//!   Open, Quit.
//! * Windows taskbar: overlay badge (count / running dot), progress bar (while running: the
//!   indeterminate marquee in Lively, a still full bar otherwise; paused-yellow while something
//!   needs you) and a flash when a new agent needs you while the window is in the background.
//! * Closing the window hides it to the tray; Quit exits.
//!
//! Only the main thread can touch any of this, and Tauri's setters make other threads wait until it
//! got to them: as long as the window is busy, and for good at Quit, where it waits for the engine
//! that has a badge to set. So what is to show is kept here ([`Wanted`]) and the main thread is told
//! to come for it; nobody waits.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tauri::{
    AppHandle, Manager, Runtime,
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tf_client::BadgeState;
use tf_proto::AppEvent;

use crate::{badge, core::CoreState, present};

const TRAY_ID: &str = "main";
const MENU_ANSWER: &str = "answer-next";
const MENU_CAPTURE: &str = "quick-capture";
const MENU_BEFORE: &str = "before-you-go";
const MENU_OPEN: &str = "open";
const MENU_QUIT: &str = "quit";
const FRAME_MS: u64 = 110;

static BASE_ICON: &[u8] = include_bytes!("../icons/32x32.png");

pub struct Tray<R: Runtime> {
    app: AppHandle<R>,
    base: Vec<u8>,
    wanted: Mutex<Wanted>,
    /// What shows.
    shown: Mutex<Look>,
    answer_item: MenuItem<R>,
    capture_item: MenuItem<R>,
}

/// What the tray and the taskbar show.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Look {
    counts: BadgeState,
    /// Settings → Appearance → Animation → Lively: only then do the comet orbit and the taskbar show a marquee.
    lively: bool,
    /// Where the comet is on its orbit.
    frame: usize,
}

/// The look the main thread is to show next: always the latest, however many it had no time for.
#[derive(Debug, Default)]
struct Wanted {
    look: Look,
    /// The main thread was told and has yet to come for it.
    told: bool,
    /// The comet's loop runs.
    orbiting: bool,
}

/// What a change asks for.
#[derive(Debug, Default, PartialEq, Eq)]
struct Todo {
    tell: bool,
    orbit: bool,
}

impl Wanted {
    fn change(&mut self, f: impl FnOnce(&mut Look)) -> Todo {
        let before = self.look;
        f(&mut self.look);
        Todo {
            tell: self.look != before && !std::mem::replace(&mut self.told, true),
            orbit: animates(self.look) && !std::mem::replace(&mut self.orbiting, true),
        }
    }

    fn take(&mut self) -> Look {
        self.told = false;
        self.look
    }
}

/// The comet orbits (one icon swap every [`FRAME_MS`]) while agents run, in Lively only, and
/// never on Linux, where every tray frame is a PNG written to disk and re-read by the panel over
/// D-Bus (StatusNotifierItem).
fn animates(look: Look) -> bool {
    look.lively && look.counts.running > 0 && !cfg!(target_os = "linux")
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Windows taskbar progress: full and paused (yellow) while something needs you; while agents
/// run, the indeterminate marquee in Lively and a still full bar otherwise (the shell animates the
/// marquee for as long as it shows); none when idle.
#[cfg(any(windows, test))]
fn taskbar_progress(look: Look) -> (tauri::window::ProgressBarStatus, Option<u64>) {
    use tauri::window::ProgressBarStatus;
    if look.counts.needs > 0 {
        (ProgressBarStatus::Paused, Some(100))
    } else if look.counts.running > 0 && look.lively {
        (ProgressBarStatus::Indeterminate, None)
    } else if look.counts.running > 0 {
        (ProgressBarStatus::Normal, Some(100))
    } else {
        (ProgressBarStatus::None, None)
    }
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        crate::place::arrange(app);
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

impl<R: Runtime> Tray<R> {
    pub fn install(app: &AppHandle<R>) -> tauri::Result<Arc<Self>> {
        let base_img = Image::from_bytes(BASE_ICON)?;
        assert_eq!((base_img.width(), base_img.height()), (badge::SIZE, badge::SIZE));
        let base = base_img.rgba().to_vec();

        let answer_item = MenuItem::with_id(app, MENU_ANSWER, "Answer next", false, None::<&str>)?;
        let capture_item = MenuItem::with_id(app, MENU_CAPTURE, "Quick capture…", true, None::<&str>)?;
        let before = MenuItem::with_id(app, MENU_BEFORE, "Before you go…", true, None::<&str>)?;
        let open = MenuItem::with_id(app, MENU_OPEN, "Open TeleFlock", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, MENU_QUIT, "Quit TeleFlock", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let menu = Menu::with_items(app, &[&answer_item, &capture_item, &before, &open, &sep, &quit])?;

        TrayIconBuilder::with_id(TRAY_ID)
            .icon(Image::new_owned(base.clone(), badge::SIZE, badge::SIZE))
            .tooltip("TeleFlock")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, e| match e.id.as_ref() {
                MENU_ANSWER => {
                    show_main(app);
                    if let Some(core) = app.try_state::<CoreState>() {
                        core.ui_intent(AppEvent::AnswerNext);
                    }
                }
                MENU_CAPTURE => crate::capture::show(app),
                MENU_BEFORE => {
                    show_main(app);
                    if let Some(core) = app.try_state::<CoreState>() {
                        core.ui_intent(AppEvent::BeforeYouGo);
                    }
                }
                MENU_OPEN => show_main(app),
                // The pages save their unsent drafts first (the AppImage installs a waiting update then).
                MENU_QUIT => crate::drafts::quit(app),
                _ => {}
            })
            .on_tray_icon_event(|tray, e| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                    show_main(tray.app_handle());
                }
            })
            .build(app)?;

        Ok(Arc::new(Self {
            app: app.clone(),
            base,
            wanted: Mutex::default(),
            shown: Mutex::default(),
            answer_item,
            capture_item,
        }))
    }

    /// Shows the Quick capture shortcut beside its item (`None`: off, or not registered).
    pub fn set_capture_shortcut(&self, accelerator: Option<&str>) {
        if let Err(e) = self.capture_item.set_accelerator(accelerator) {
            log::debug!("tray: shortcut {accelerator:?} not shown: {e}");
        }
    }

    /// Follows Settings → Appearance → Animation: Lively animates the tray and the taskbar, Calm and
    /// Reduced keep them still.
    pub fn set_lively(self: &Arc<Self>, lively: bool) {
        self.change(|look| look.lively = lively);
    }

    /// Applies new aggregate counts. Any thread, never waits.
    pub fn update(self: &Arc<Self>, s: BadgeState) {
        self.change(|look| look.counts = s);
    }

    fn change(self: &Arc<Self>, f: impl FnOnce(&mut Look)) {
        let todo = lock(&self.wanted).change(f);
        if todo.tell {
            let me = Arc::clone(self);
            if self.app.run_on_main_thread(move || me.show()).is_err() {
                // Its queue is full (or the app ends): the next change tells it again.
                lock(&self.wanted).told = false;
            }
        }
        if todo.orbit {
            self.orbit();
        }
    }

    /// Moves the comet along until nothing animates any more.
    fn orbit(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(FRAME_MS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                {
                    let mut wanted = lock(&me.wanted);
                    wanted.orbiting = animates(wanted.look);
                    if !wanted.orbiting {
                        break;
                    }
                }
                me.change(|look| look.frame = (look.frame + 1) % badge::FRAMES);
            }
        });
    }

    /// Shows the look wanted now. Main thread.
    fn show(&self) {
        let look = lock(&self.wanted).take();
        let was = std::mem::replace(&mut *lock(&self.shown), look);
        let s = look.counts;
        let tray = self.app.tray_by_id(TRAY_ID);
        if s != was.counts {
            if let Some(tray) = &tray {
                let _ = tray.set_tooltip(Some(format!("TeleFlock · {}", present::summary(s.running, s.needs))));
            }
            let _ = self.answer_item.set_enabled(s.needs > 0);
            let _ = self.answer_item.set_text(if s.needs > 0 { format!("Answer next ({})", s.needs) } else { "Answer next".to_owned() });
        }
        if (s, look.lively) != (was.counts, was.lively) {
            self.taskbar(was, look);
        }
        if let Some(tray) = &tray {
            let rgba = badge::tray(&self.base, s.running > 0, s.needs, if animates(look) { look.frame } else { 0 });
            let _ = tray.set_icon(Some(Image::new_owned(rgba, badge::SIZE, badge::SIZE)));
        }
    }

    #[cfg(windows)]
    fn taskbar(&self, was: Look, look: Look) {
        use tauri::{UserAttentionType, window::ProgressBarState};
        let Some(w) = self.app.get_webview_window("main") else { return };
        let s = look.counts;
        let overlay = badge::overlay(s.running, s.needs).map(|rgba| Image::new_owned(rgba, badge::SIZE, badge::SIZE));
        let _ = w.set_overlay_icon(overlay);
        let (status, progress) = taskbar_progress(look);
        let _ = w.set_progress_bar(ProgressBarState { status: Some(status), progress });
        if s.needs > was.counts.needs && !crate::front::focused(&w).unwrap_or(false) {
            let _ = w.request_user_attention(Some(UserAttentionType::Informational));
        }
    }

    #[cfg(not(windows))]
    fn taskbar(&self, _was: Look, _look: Look) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::window::ProgressBarStatus as P;

    /// Calm (the default) and Reduced keep the tray icon and the taskbar still while agents run;
    /// Lively animates both. What needs you shows the same either way.
    #[test]
    fn only_lively_animates() {
        let look = |needs, running, lively| Look { counts: BadgeState { needs, running }, lively, frame: 0 };
        assert!(!animates(look(0, 2, false)));
        assert_eq!(animates(look(0, 2, true)), !cfg!(target_os = "linux"));
        assert!(!animates(look(0, 0, true)));
        assert!(matches!(taskbar_progress(look(0, 2, true)), (P::Indeterminate, None)));
        assert!(matches!(taskbar_progress(look(0, 2, false)), (P::Normal, Some(100))));
        for lively in [false, true] {
            assert!(matches!(taskbar_progress(look(1, 2, lively)), (P::Paused, Some(100))));
            assert!(matches!(taskbar_progress(look(0, 0, lively)), (P::None, None)));
        }
    }

    /// While the main thread is busy, however many counts come, it is told once and then shows the
    /// latest; what comes after that is told again, and what changes nothing never.
    #[test]
    fn a_busy_main_thread_is_told_once_and_shows_the_latest() {
        let mut wanted = Wanted::default();
        let counts = |running| move |look: &mut Look| look.counts = BadgeState { needs: 0, running };
        assert!(!wanted.change(counts(0)).tell);
        let told: Vec<bool> = (1..=5).map(|n| wanted.change(counts(n)).tell).collect();
        assert_eq!(told, [true, false, false, false, false]);
        assert_eq!(wanted.take().counts.running, 5);
        assert!(!wanted.change(counts(5)).tell);
        assert!(wanted.change(counts(6)).tell);
        assert_eq!(wanted.take().counts.running, 6);
    }
}
