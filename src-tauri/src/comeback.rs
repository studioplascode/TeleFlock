//! Coming back from an update's restart as the app was left. An update that installs by itself does
//! so while nobody is at the computer (`update::apply`); whoever returns finds the window where it
//! was, in the tray, minimized, behind the window they worked in or in front, on the page it
//! showed.
//!
//! The process that goes down leaves a note in `<data dir>/restart.json` at the last moment it
//! surely runs ([`leave`]). The next start takes the note away and goes by it if it is at most
//! [`FRESH_MS`] old ([`take`]). A file, because that is all the two processes share everywhere:
//! * Windows: the NSIS installer starts the new version (`/R`) through the user's Explorer, with
//!   this process's arguments (`/ARGS`) and none of its environment.
//! * Linux: Tauri starts the AppImage, or what the `.deb` installed, with this process's arguments.
//! * macOS: no update installs by itself, so nothing restarts and no note is left.
//!
//! The arguments come again, and with them a `teleflock://` link that once started this process: it
//! was followed then, and following it again would open its agent in front of everything.
//!
//! Windows takes the app down before it starts the installer. If that fails (an antivirus or a
//! policy blocks it), the same version starts again and finds in the note what happened
//! ([`failed`]).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url, Wry};

use crate::deeplink;

const FILE: &str = "restart.json";
/// A note older than this is not about the start that finds it: the installer failed, or the
/// computer was shut down.
const FRESH_MS: i64 = 5 * 60_000;

/// How the main window was on the screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Shown {
    /// Closed to the tray.
    Hidden,
    Minimized,
    /// On the screen, while another app had the focus.
    Behind,
    /// The window in use, and how every other start shows it.
    Front,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comeback {
    /// When the note was left (wall clock, ms).
    at: i64,
    pub shown: Shown,
    /// The page it showed (`#/…`).
    pub route: Option<String>,
    /// The links among the old process's arguments.
    links: Vec<String>,
    /// The update was not installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<Failed>,
}

/// An update whose installer did not start, after the app had made way for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failed {
    pub version: String,
    pub error: String,
}

fn file(app: &AppHandle<Wry>) -> tauri::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join(FILE))
}

fn shown(w: &tauri::WebviewWindow<Wry>) -> Shown {
    if !w.is_visible().unwrap_or(true) {
        Shown::Hidden
    } else if w.is_minimized().unwrap_or(false) {
        Shown::Minimized
    } else if crate::front::focused(w).unwrap_or(false) || crate::place::in_use_until_locked(w) {
        Shown::Front
    } else {
        Shown::Behind
    }
}

/// The window is open behind others and would come back in front of them.
pub fn intrudes(app: &AppHandle<Wry>) -> bool {
    !crate::place::opens_quietly(app)
        && app.get_webview_window("main").is_some_and(|w| matches!(shown(&w), Shown::Behind | Shown::Minimized))
}

/// The page a window's address names.
fn route(url: &Url) -> Option<String> {
    url.fragment().filter(|f| f.starts_with('/')).map(|f| format!("#{f}"))
}

/// The `teleflock://` links this process was started with.
fn links() -> Vec<String> {
    let link = |arg: String| Url::parse(&arg).ok().filter(|u| deeplink::parse(u).is_some()).map(String::from);
    std::env::args().skip(1).filter_map(link).collect()
}

/// Leaves the note for the start that follows. `asked`: the user restarts it, and gets the window in
/// front.
pub fn leave(app: &AppHandle<Wry>, asked: bool) {
    let Some(w) = app.get_webview_window("main") else { return };
    let note = Comeback {
        at: crate::update::now_ms(),
        shown: if asked { Shown::Front } else { shown(&w) },
        route: w.url().ok().as_ref().and_then(route),
        links: links(),
        failed: None,
    };
    let left = file(app).map_err(|e| e.to_string()).and_then(|f| write(&f, &note).map_err(|e| e.to_string()));
    match left {
        Ok(()) => log::info!("restart: coming back {:?} at {}", note.shown, note.route.as_deref().unwrap_or("the board")),
        Err(e) => log::warn!("restart: the next start won't know how the window was: {e}"),
    }
}

/// The installer did not start and the app is down: the note [`leave`] left is for this version's own
/// return, and says so.
pub fn failed(app: &AppHandle<Wry>, failed: Failed) {
    let Ok(file) = file(app) else { return };
    let left = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Comeback>(&b).ok());
    if let Some(note) = left
        && let Err(e) = write(&file, &Comeback { at: crate::update::now_ms(), failed: Some(failed), ..note })
    {
        log::warn!("restart: the next start won't know that the update failed: {e}");
    }
}

/// The restart is off: the update was not installed, and the app runs on.
pub fn forget(app: &AppHandle<Wry>) {
    if let Ok(f) = file(app) {
        let _ = std::fs::remove_file(f);
    }
}

fn write(file: &Path, note: &Comeback) -> std::io::Result<()> {
    std::fs::write(file, serde_json::to_vec(note)?)
}

/// The note this start goes by: `None` for every start that is not a restart after an update.
pub fn take(data_dir: &Path) -> Option<Comeback> {
    let note = taken(&data_dir.join(FILE), crate::update::now_ms(), &links())?;
    log::info!("restarted by an update: the window comes back {:?} at {}", note.shown, note.route.as_deref().unwrap_or("the board"));
    Some(note)
}

/// Reads and removes the note. It counts while it is fresh, for a start with the same `links`: with
/// another one the user clicked it while the app was gone.
fn taken(file: &Path, now: i64, links: &[String]) -> Option<Comeback> {
    let read = std::fs::read(file).ok()?;
    let _ = std::fs::remove_file(file);
    let note: Comeback = serde_json::from_slice(&read).ok()?;
    ((0..=FRESH_MS).contains(&(now - note.at)) && note.links == links).then_some(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: i64 = 1_800_000_000_000;

    fn note(links: &[&str]) -> Comeback {
        let links = links.iter().map(|l| (*l).to_owned()).collect();
        Comeback { at: AT, shown: Shown::Hidden, route: Some("#/agent/forge/w1%3Ap2".into()), links, failed: None }
    }

    /// What a start `after` ms later with `links` among its arguments goes by, and that no note is
    /// left for the start after it.
    fn start(left: &Comeback, after: i64, links: &[&str]) -> Option<Comeback> {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        write(&file, left).unwrap();
        let links: Vec<String> = links.iter().map(|l| (*l).to_owned()).collect();
        let got = taken(&file, AT + after, &links);
        assert!(!file.exists(), "a note counts once");
        assert_eq!(taken(&file, AT + after, &links), None);
        got
    }

    #[test]
    fn a_fresh_note_is_followed_once() {
        let left = note(&[]);
        assert_eq!(start(&left, 0, &[]), Some(left.clone()));
        assert_eq!(start(&left, FRESH_MS, &[]), Some(left.clone()));
        let failed = Failed { version: "0.10.4".into(), error: "blocked by your administrator".into() };
        let back = Comeback { failed: Some(failed), ..left };
        assert_eq!(start(&back, 0, &[]), Some(back));
    }

    #[test]
    fn an_old_note_is_ignored_and_removed() {
        assert_eq!(start(&note(&[]), FRESH_MS + 1, &[]), None);
        assert_eq!(start(&note(&[]), -1, &[]), None, "the clock was set back: its age means nothing");
    }

    #[test]
    fn no_note_or_a_broken_one_is_an_ordinary_start() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(taken(&dir.path().join(FILE), AT, &[]), None);
        let file = dir.path().join(FILE);
        std::fs::write(&file, b"{\"at\":").unwrap();
        assert_eq!(taken(&file, AT, &[]), None);
        assert!(!file.exists());
    }

    /// The restart repeats the old process's arguments; a start with another link, or with none
    /// where there was one, is the user's own and shows the window.
    #[test]
    fn a_start_with_other_links_is_the_users_own() {
        const OLD: &str = "teleflock://agent/forge/w1%3Ap2?n=n1";
        let left = note(&[OLD]);
        assert_eq!(start(&left, 9_000, &[OLD]), Some(left.clone()));
        assert_eq!(start(&left, 9_000, &["teleflock://agent/forge/w1%3Ap3"]), None);
        assert_eq!(start(&left, 9_000, &[]), None);
        assert_eq!(start(&note(&[]), 9_000, &["teleflock://open"]), None);
    }

    #[test]
    fn the_page_is_the_part_after_the_hash() {
        let of = |url: &str| route(&Url::parse(url).unwrap());
        assert_eq!(of("tauri://localhost/#/agent/forge/w1%3Ap2").as_deref(), Some("#/agent/forge/w1%3Ap2"));
        assert_eq!(of("http://tauri.localhost/index.html#/review/h/w?file=src%2Fa.rs").as_deref(), Some("#/review/h/w?file=src%2Fa.rs"));
        assert_eq!(of("tauri://localhost"), None);
        assert_eq!(of("tauri://localhost/#"), None);
    }
}
