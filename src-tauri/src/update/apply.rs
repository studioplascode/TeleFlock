//! When a downloaded desktop update (Windows, AppImage, `.deb`) is applied. Applying restarts the
//! app (Windows: the passive installer relaunches it) and the `.deb` also asks for the
//! administrator password, so an update the user didn't ask for waits until nobody is at the
//! computer and nothing uses the app.
//!
//! The decision ([`held_up_by`]) is pure; `Updater` asks it every [`LOOK_EVERY`] while an update
//! waits, and [`AWAY_GRACE`] after the download and after a window left the front.
//! [`install_and_restart`] is the order applying runs in, with what has to be done at the last
//! moment the process surely still runs.

// The desktop updater (Windows, Linux) is the only caller; Android and macOS compile it unused.
#![cfg_attr(not(desktop), allow(dead_code))]

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tf_client::SystemPresence;

use super::release::Target;

/// Who started the check that found the update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The user: **Check for updates**, **Update to vX**, **Restart now**, **Install**.
    Manual,
    /// The scheduler (`settings.autoUpdate`): launch, hourly and window-focus checks.
    Automatic,
}

/// How long nobody may have touched keyboard or pointer, anywhere on the computer, before an
/// automatic update restarts the app.
pub const IDLE: Duration = Duration::from_secs(5 * 60);

/// How long a locked computer must have gone untouched for that, or the app's windows been left
/// alone on a system that tells nothing about its user: a quick alt-tab or a click on a
/// notification is not "away".
pub const AWAY_GRACE: Duration = Duration::from_secs(20);

/// How often a waiting update is looked at: nothing says when a computer has been idle for long
/// enough, or when an agent is done with the browser.
pub const LOOK_EVERY: Duration = Duration::from_secs(60);

/// How late a timer rings on a busy computer, at most.
const LATE: Duration = Duration::from_secs(10);

/// A timer set at `from` for `wait` that rings only at `now` (wall clock, ms): the computer slept in
/// between. Whoever woke it may be about to sign in while the system still counts it as locked and
/// idle for hours, so the next look decides.
pub fn slept(from: i64, now: i64, wait: Duration) -> bool {
    now - from > (wait + LATE).as_millis() as i64
}

/// The main window is what the user is looking at: shown, not minimized, focused.
pub fn in_front(visible: bool, minimized: bool, focused: bool) -> bool {
    visible && !minimized && focused
}

/// Quick capture is what the user is working in: it has the focus, it shows with a task in it
/// (`typing`: text or images, both kept across restarts), or it holds what a restart would lose
/// (`unsaved`: a request waiting for the main window's answer), even if it was put away.
pub fn capture_in_use(visible: bool, focused: bool, typing: bool, unsaved: bool) -> bool {
    unsaved || (visible && (focused || typing))
}

/// Since when the app's windows have been left alone: the main window or Quick capture getting or
/// losing the focus, a capture opening or being typed in, all start it over. Alt-tab away at 0 s,
/// back at 5 s and away again at 19 s has been away since 19 s.
#[derive(Debug)]
pub struct Away(Mutex<Instant>);

impl Default for Away {
    fn default() -> Self {
        Self(Mutex::new(Instant::now()))
    }
}

impl Away {
    pub fn start_over(&self, now: Instant) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = now;
    }

    pub fn lasts(&self, now: Instant) -> Duration {
        now.saturating_duration_since(*self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

/// What an automatic install is decided by.
#[derive(Debug, Clone, Copy, Default)]
pub struct Scene {
    /// What the system says about its user, as presence reads it (`idle.rs`).
    pub system: SystemPresence,
    /// This system has told its idle time before: none now is a service that doesn't answer.
    pub tells_idle: bool,
    /// The main window is in front ([`in_front`]).
    pub in_front: bool,
    /// How long the app's windows have been left alone ([`Away`]).
    pub away: Duration,
    /// What a restart would cut off or lose, as the log names it.
    pub in_use: Option<&'static str>,
    /// The main window would come back in front of those it is behind (`comeback::intrudes`).
    pub intrudes: bool,
    /// The installer of this version did not start last time (`comeback::Failed`).
    pub refused: bool,
}

/// Nobody is at the computer: it is locked, or untouched for [`IDLE`]. A system that tells neither
/// has only the app's own window to go by.
fn nobody_there(now: &Scene) -> bool {
    match now.system {
        // Whoever unlocks a computer types, and Windows reads as locked while a UAC prompt is up.
        SystemPresence { locked: Some(true), idle } => idle.unwrap_or(now.away) >= AWAY_GRACE,
        SystemPresence { idle: Some(idle), .. } => idle >= IDLE,
        _ => !now.tells_idle && !now.in_front && now.away >= AWAY_GRACE,
    }
}

/// What holds up an update the user didn't ask for, as the log names it; `None`: it installs now.
/// The `.deb`'s `pkexec` password prompt never comes up unattended (the user clicks **Install**).
/// Android and macOS never ask (the system installer / the browser take over).
pub fn held_up_by(target: Target, now: &Scene) -> Option<&'static str> {
    if !unattended(target) {
        return Some("the password it needs");
    }
    // It would end the app for nothing again, whenever nobody is there.
    if now.refused {
        return Some("its installer, which did not start last time");
    }
    now.in_use
        .or((!nobody_there(now)).then_some("someone at the computer"))
        .or(now.intrudes.then_some("its window, which would come back in front of the others"))
}

/// An update of this package may install without the user.
pub fn unattended(target: Target) -> bool {
    matches!(target, Target::Windows | Target::AppImage)
}

/// Installing asks the user for a password (`pkexec dpkg -i`): the UI offers **Install**, not
/// **Restart now**.
pub fn needs_password(target: Target) -> bool {
    target == Target::Deb
}

/// A downloaded update still waiting at quit is installed then. Only the AppImage does: replacing
/// its file doesn't restart anything. The Windows installer relaunches the app, which a quit must
/// not do, and the `.deb` needs the password prompt; both are downloaded again next time.
pub fn applies_on_quit(target: Target) -> bool {
    target == Target::AppImage
}

/// Installs a downloaded update and restarts into it. `leave` runs at the last moment the process
/// surely still does: the pages write out their unsent drafts (`crate::drafts`) and the next start
/// is told how the window was (`crate::comeback`). Where the installer ends the process itself
/// (Windows: it exits, and relaunches the app once done) that is right before it starts; elsewhere
/// after the install (the `.deb`'s password prompt can take minutes, and the user may type
/// meanwhile), right before the restart. A failed install restarts nothing.
pub async fn install_and_restart(
    installer_exits: bool,
    leave: impl AsyncFnOnce(),
    install: impl AsyncFnOnce() -> Result<(), String>,
    restart: impl FnOnce(),
) -> Result<(), String> {
    if installer_exits {
        leave().await;
        return install().await;
    }
    install().await?;
    leave().await;
    restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Target; 5] = [Target::Windows, Target::AppImage, Target::Deb, Target::Android, Target::MacOs];
    const UNATTENDED: [Target; 2] = [Target::Windows, Target::AppImage];

    const SECOND: Duration = Duration::from_secs(1);
    const HOUR: Duration = Duration::from_secs(3600);

    /// A computer whose system says `idle` and `locked`, nothing using the app.
    fn system(idle: Option<Duration>, locked: Option<bool>) -> Scene {
        Scene { system: SystemPresence { idle, locked }, tells_idle: idle.is_some(), away: HOUR, ..Scene::default() }
    }

    fn installs(now: &Scene) -> bool {
        let out = UNATTENDED.map(|t| held_up_by(t, now).is_none());
        assert_eq!(out[0], out[1], "Windows and the AppImage alike: {now:?}");
        out[0]
    }

    /// Whichever window is in front: someone reading in another app is at the computer, and
    /// TeleFlock left open in front overnight is not in use.
    #[test]
    fn installs_once_the_computer_is_idle_for_five_minutes() {
        for in_front in [false, true] {
            for (idle, expected) in [(Duration::ZERO, false), (IDLE - SECOND, false), (IDLE, true), (HOUR, true)] {
                for locked in [None, Some(false)] {
                    let now = Scene { in_front, ..system(Some(idle), locked) };
                    assert_eq!(installs(&now), expected, "{now:?}");
                }
            }
        }
    }

    /// Not at the moment it locks, nor while someone types the password to unlock it.
    #[test]
    fn installs_on_a_locked_computer_left_alone_for_a_moment() {
        for (idle, expected) in [(SECOND, false), (AWAY_GRACE - SECOND, false), (AWAY_GRACE, true)] {
            assert_eq!(installs(&system(Some(idle), Some(true))), expected, "{idle:?}");
            // A system that knows the lock only: the app's windows have been left alone that long.
            assert_eq!(installs(&Scene { away: idle, ..system(None, Some(true)) }), expected, "{idle:?}");
        }
    }

    #[test]
    fn a_system_that_tells_nothing_leaves_the_apps_own_window_to_go_by() {
        for locked in [None, Some(false)] {
            let away = |in_front: bool, away: Duration| installs(&Scene { in_front, away, ..system(None, locked) });
            assert!(away(false, AWAY_GRACE));
            assert!(!away(false, AWAY_GRACE - SECOND), "a quick alt-tab");
            assert!(!away(true, HOUR));
            // It told its idle time before: the service hangs, which says nothing about the user.
            assert!(!installs(&Scene { tells_idle: true, ..system(None, locked) }));
        }
    }

    #[test]
    fn never_while_the_app_is_in_use() {
        for nobody in [system(Some(HOUR), Some(true)), system(Some(HOUR), None), system(None, None)] {
            assert!(installs(&nobody));
            let now = Scene { in_use: Some("a recording"), ..nobody };
            assert_eq!(UNATTENDED.map(|t| held_up_by(t, &now)), [Some("a recording"); 2]);
        }
    }

    /// Wayland, the window left open behind another: it waits for the tray, the quit or a click,
    /// also where only the window tells whether anyone is there.
    #[test]
    fn a_window_that_would_come_back_in_front_waits() {
        for nobody in [system(Some(HOUR), None), system(None, None)] {
            assert!(!installs(&Scene { intrudes: true, ..nobody }));
        }
    }

    #[test]
    fn the_deb_password_prompt_never_appears_unattended() {
        assert!(held_up_by(Target::Deb, &system(Some(HOUR), Some(true))).is_some());
        for t in ALL {
            assert_eq!(needs_password(t), t == Target::Deb, "{t:?}");
        }
    }

    /// Alt-tab away, back, away again: the look that follows the first departure finds an absence
    /// of a second; only a whole grace after the last one counts.
    #[test]
    fn alt_tab_away_back_away_only_counts_the_last_absence() {
        let away = Away::default();
        let start = Instant::now();
        for at in [0, 5, 19] {
            away.start_over(start + at * SECOND);
        }
        assert_eq!(away.lasts(start + 20 * SECOND), SECOND);
        assert_eq!(away.lasts(start + 39 * SECOND), AWAY_GRACE);
    }

    /// Neither the look of every minute nor the one that follows a lid closed on the app: that one
    /// rings as the computer wakes up, locked and idle all night.
    #[test]
    fn a_timer_the_computer_slept_through_decides_nothing() {
        for wait in [LOOK_EVERY, AWAY_GRACE] {
            let ms = wait.as_millis() as i64;
            assert!(!slept(0, ms, wait));
            assert!(!slept(0, ms + 5_000, wait), "a busy computer is late");
            assert!(slept(0, ms + 60_000, wait) && slept(0, 8 * 3_600_000, wait));
            assert!(!slept(ms, 0, wait), "the clock was set back");
        }
    }

    #[test]
    fn a_version_whose_installer_did_not_start_waits_for_the_user() {
        assert!(!installs(&Scene { refused: true, ..system(Some(HOUR), Some(true)) }));
    }

    #[test]
    fn only_a_shown_focused_window_counts_as_in_front() {
        assert!(in_front(true, false, true));
        assert!(!in_front(false, false, true), "hidden to the tray");
        assert!(!in_front(true, true, true), "minimized");
        assert!(!in_front(true, false, false), "another window has the focus");
    }

    #[test]
    fn only_the_appimage_installs_at_quit() {
        for t in ALL {
            assert_eq!(applies_on_quit(t), t == Target::AppImage, "{t:?}");
        }
    }

    #[test]
    fn quick_capture_counts_while_it_is_being_used() {
        // (visible, focused, typing, unsaved)
        assert!(capture_in_use(true, true, false, false), "focused, empty");
        assert!(capture_in_use(true, false, true, false), "shown with a task in it, focus elsewhere");
        assert!(!capture_in_use(true, false, false, false), "shown but empty and unfocused");
        assert!(!capture_in_use(false, false, true, false), "put away with a task: its text and images are kept across restarts");
        assert!(capture_in_use(false, false, false, true), "put away with a send waiting for the main window: a restart would lose it");
        assert!(capture_in_use(true, false, false, true), "a send waiting for the main window");
    }

    /// How long the page that never answers may hold a restart up in these tests.
    const GRACE: Duration = Duration::from_millis(90);

    fn run<F: Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    type Log = std::sync::Arc<std::sync::Mutex<Vec<&'static str>>>;

    fn push(log: &Log, step: &'static str) {
        log.lock().unwrap().push(step);
    }

    /// The steps an install took, in order, with a page that saves its drafts at once.
    fn steps(installer_exits: bool, install: Result<(), String>) -> (Result<(), String>, Vec<&'static str>) {
        let log = Log::default();
        let out = run(install_and_restart(
            installer_exits,
            async || push(&log, "drafts saved"),
            async || {
                push(&log, "install");
                install
            },
            || push(&log, "restart"),
        ));
        let steps = log.lock().unwrap().clone();
        (out, steps)
    }

    /// Windows' installer exits the process (it returns only on failure; here it returns), so the
    /// drafts go first; elsewhere the install leaves the process running and the restart ends it.
    #[test]
    fn the_drafts_are_saved_before_whatever_ends_the_process() {
        assert_eq!(steps(true, Ok(())), (Ok(()), vec!["drafts saved", "install"]));
        assert_eq!(steps(false, Ok(())), (Ok(()), vec!["install", "drafts saved", "restart"]));
    }

    #[test]
    fn a_failed_install_restarts_nothing() {
        let refused = Err("pkexec: the password prompt was dismissed".to_owned());
        assert_eq!(steps(false, refused.clone()), (refused, vec!["install"]));
    }

    /// With the shell's real request (`crate::drafts`): the restart waits until the page answered
    /// that its drafts are stored, and for a page that never answers only until the timeout.
    #[test]
    fn the_restart_waits_for_the_page_to_save_its_drafts_but_not_forever() {
        use crate::drafts::{Drafts, Flushed};
        let page_answers_after = Duration::from_millis(40);
        for answers in [true, false] {
            // A page that answers is waited for well within a long timeout; a silent one for GRACE.
            let timeout = if answers { Duration::from_secs(5) } else { GRACE };
            let drafts = std::sync::Arc::new(Drafts::default());
            drafts.listen("main");
            let log = Log::default();
            let started = std::time::Instant::now();
            let out = run(install_and_restart(
                false,
                async || {
                    let flushed = drafts
                        .flush(
                            ["main".to_owned()],
                            |id| {
                                let (drafts, log) = (std::sync::Arc::clone(&drafts), log.clone());
                                tauri::async_runtime::spawn(async move {
                                    tokio::time::sleep(page_answers_after).await;
                                    if answers {
                                        push(&log, "page saved its drafts");
                                        drafts.answered(id, "main");
                                    }
                                });
                                Ok(())
                            },
                            timeout,
                        )
                        .await;
                    let expected = if answers { Flushed::Saved { pages: 1 } } else { Flushed::TimedOut { missing: vec!["main".to_owned()] } };
                    assert_eq!(flushed, expected);
                },
                async || {
                    push(&log, "install");
                    Ok(())
                },
                || push(&log, "restart"),
            ));
            assert_eq!(out, Ok(()));
            let steps = log.lock().unwrap().clone();
            if answers {
                assert_eq!(steps, vec!["install", "page saved its drafts", "restart"]);
                assert!(started.elapsed() < Duration::from_secs(1), "no waiting for the timeout once the page answered");
            } else {
                assert_eq!(steps, vec!["install", "restart"]);
                assert!(started.elapsed() >= GRACE, "a silent page holds the restart up for the timeout");
                assert!(started.elapsed() < GRACE * 4, "and no longer");
            }
        }
    }
}
