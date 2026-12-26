//! The main window's place: its size, its position and whether it is maximized, as the user last had
//! them, kept in `<data dir>/window.json` across starts and updates. (Quick capture places itself,
//! `capture.rs`.)
//!
//! The shell builds the main window itself ([`open`], from its entry in `tauri.conf.json`): at its
//! place from the first frame on, and after an update's restart shown as it was left
//! (`crate::comeback`). tauri-plugin-window-state would move it once it shows, and saves only when
//! the app quits, which a computer that is shut down never lets it do.
//!
//! What the window reports is written down once it stands still ([`changed`]), at the latest when it
//! goes to the tray or the app ends ([`save`]).
//!
//! A screen can drop off, often just by going to sleep, and updates restart the app while nobody is
//! there to wake it. The window then stands somewhere else: [`open`] put it there, or the system did.
//! The file keeps its own place, and it goes back there once the screen is back ([`Known::see`]),
//! unless the user moved it meanwhile.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::utils::config::WindowConfig;
use tauri::{AppHandle, LogicalSize, Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tokio::sync::{Notify, oneshot};

use crate::comeback::{Comeback, Shown};
use crate::core::CoreState;

pub const LABEL: &str = "main";
const FILE: &str = "window.json";
/// The window stands still when it was neither moved nor resized for this long.
const STILL: Duration = Duration::from_millis(500);
/// A move without any input for this long is not the user's.
const HANDS_OFF: Duration = Duration::from_secs(10);
/// Nor is one this soon after screens came, went or changed: the system arranges the windows anew,
/// in steps, as the screens wake up one after the other.
const CALM: Duration = Duration::from_secs(5);
/// How often a window that stands elsewhere looks whether its screen is back: no event says so.
const BACK_EVERY: Duration = Duration::from_secs(2);
/// How much of the title bar (`TitleBar.tsx`: 40 px high) has to be on a screen for the window to be
/// within reach, logical pixels.
const GRIP: (f64, f64) = (120.0, 24.0);

/// Where the window is while it is not maximized, and whether it is.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Place {
    /// The top left corner in the units the system places windows in: on Windows physical pixels,
    /// which its screens share whatever their scales; elsewhere logical ones.
    x: f64,
    y: f64,
    /// Logical pixels.
    width: f64,
    height: f64,
    maximized: bool,
    /// The screen it is on, all of it.
    screen: Rect,
}

/// In the units of [`Place::x`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn middle(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    fn holds(&self, (x, y): (f64, f64)) -> bool {
        x >= self.x && x <= self.x + self.width && y >= self.y && y <= self.y + self.height
    }

    /// The smallest one around both.
    fn around(self, other: Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let right = (self.x + self.width).max(other.x + other.width);
        let bottom = (self.y + self.height).max(other.y + other.height);
        Self { x, y, width: right - x, height: bottom - y }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Screen {
    primary: bool,
    whole: Rect,
    /// Without the taskbar and the like.
    work: Rect,
    /// Units per logical pixel.
    scale: f64,
}

impl Screen {
    fn of(m: &Monitor, primary: bool) -> Self {
        let unit = if cfg!(windows) { 1.0 } else { m.scale_factor() };
        let rect = |at: PhysicalPosition<i32>, size: PhysicalSize<u32>| Rect {
            x: f64::from(at.x) / unit,
            y: f64::from(at.y) / unit,
            width: f64::from(size.width) / unit,
            height: f64::from(size.height) / unit,
        };
        let work = m.work_area();
        Self { primary, whole: rect(*m.position(), *m.size()), work: rect(work.position, work.size), scale: m.scale_factor() / unit }
    }

    fn logical(&self, (x, y): (f64, f64)) -> (f64, f64) {
        (x / self.scale, y / self.scale)
    }

    fn rect(&self, p: &Place) -> Rect {
        Rect { x: p.x, y: p.y, width: p.width * self.scale, height: p.height * self.scale }
    }

    /// How wide a piece of the window's title bar shows here, if it is enough to grab.
    fn grip(&self, p: &Place) -> Option<f64> {
        let (w, s) = (self.rect(p), &self.work);
        let width = (w.x + w.width).min(s.x + s.width) - w.x.max(s.x);
        let height = (w.y + GRIP.1 * self.scale).min(s.y + s.height) - w.y.max(s.y);
        (width >= GRIP.0 * self.scale && height >= GRIP.1 * self.scale / 2.0).then_some(width)
    }

    /// `p` in the middle, no larger than there is room.
    fn middle(&self, p: Place) -> Place {
        let (width, height) = (p.width.min(self.work.width / self.scale), p.height.min(self.work.height / self.scale));
        let (x, y) = self.work.middle();
        Place { x: (x - width * self.scale / 2.0).round(), y: (y - height * self.scale / 2.0).round(), width, height, screen: self.whole, ..p }
    }
}

fn primary(screens: &[Screen]) -> usize {
    screens.iter().position(|s| s.primary).unwrap_or(0)
}

/// `place` on a screen that begins elsewhere now: the primary one is where all others are counted
/// from, so when it goes, the next one takes over and moves, and the system takes the windows along.
/// Told by its size, so a screen just like the one that went will do too.
fn along(place: Place, screens: &[Screen]) -> Place {
    let was = place.screen;
    if screens.iter().any(|s| s.whole == was) {
        return place;
    }
    let same = screens.iter().find(|s| (s.whole.width, s.whole.height) == (was.width, was.height));
    same.map_or(place, |s| Place { x: place.x - was.x + s.whole.x, y: place.y - was.y + s.whole.y, screen: s.whole, ..place })
}

/// Where to open a window that belongs at `place`, and on which of `screens`: there, if its title bar
/// can be grabbed, else in the middle of the primary one. Never smaller than `min`, nor larger than
/// all screens together: a resolution may have dropped, or one of the screens it was stretched over
/// may be gone.
fn fit(place: Place, screens: &[Screen], min: (f64, f64)) -> (Place, Option<usize>) {
    let place = along(place, screens);
    let enough = |p: Place| Place { width: p.width.max(min.0), height: p.height.max(min.1), ..p };
    let Some(all) = screens.iter().map(|s| s.work).reduce(Rect::around) else { return (enough(place), None) };
    let there = |s: &Screen| enough(Place { width: place.width.min(all.width / s.scale), height: place.height.min(all.height / s.scale), screen: s.whole, ..place });
    let grips = screens.iter().enumerate().filter_map(|(i, s)| Some((i, s.grip(&there(s))?)));
    match grips.max_by(|a, b| a.1.total_cmp(&b.1)) {
        Some((on, _)) => (there(&screens[on]), Some(on)),
        None => (enough(screens[primary(screens)].middle(place)), Some(primary(screens))),
    }
}

/// Where a window that belongs at `place` has to stand instead: its screen is gone or begins
/// elsewhere, and that spot won't do. `None`: it can be at its place.
fn elsewhere(place: Place, screens: &[Screen], min: (f64, f64)) -> Option<Place> {
    let (fitted, _) = fit(place, screens, min);
    let gone = !screens.iter().any(|s| s.whole == place.screen);
    (gone && fitted != Place { screen: fitted.screen, ..place }).then_some(fitted)
}

/// What to remember when the user has the window at `seen`. Maximized it fills its screen, and goes
/// back to where it was before; if that was on another screen, to the middle of this one, or the next
/// start would maximize it over there.
fn remembered(known: Place, seen: Place, screens: &[Screen]) -> Place {
    if !seen.maximized {
        return seen;
    }
    let known = Place { maximized: true, ..known };
    match screens.iter().find(|s| s.whole == seen.screen) {
        Some(on) if !on.whole.holds(on.rect(&known).middle()) => on.middle(known),
        _ => Place { screen: seen.screen, ..known },
    }
}

/// What is known of the window's place.
struct Known {
    /// Where it belongs: as the user last had it, and as the file says.
    place: Place,
    /// It stands somewhere else ([`elsewhere`]).
    away: Option<Away>,
}

struct Away {
    /// Where it was put, once it was seen there.
    at: Option<Place>,
    /// The screens there are, and since when.
    screens: Vec<Screen>,
    since: Instant,
}

/// What a look at the window comes to.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Look {
    Nothing,
    /// The user has it in a new place: [`Known::place`] now.
    Moved,
    /// It can be where it belongs again.
    GoBack,
}

impl Known {
    /// Takes in that the window stands at `seen`. `hands_on`: it moved, and somebody is at the computer.
    fn see(&mut self, seen: Place, screens: &[Screen], min: (f64, f64), hands_on: bool, now: Instant) -> Look {
        let gone = elsewhere(self.place, screens, min).is_some();
        if let Some(away) = &mut self.away {
            if away.screens != screens {
                (away.screens, away.since) = (screens.to_vec(), now);
            }
            let calm = now.duration_since(away.since) >= CALM;
            // Its own screen is back, or another one shows it in the same spot for good.
            if screens.iter().any(|s| s.whole == self.place.screen) || (!gone && calm) {
                return Look::GoBack;
            }
            if !calm || away.at.is_none() {
                away.at = Some(seen);
                return Look::Nothing;
            }
            if !hands_on || away.at == Some(seen) {
                return Look::Nothing;
            }
            self.away = None;
        } else if gone {
            // The screen went, and the system put the window on another.
            self.away = Some(Away { at: Some(seen), screens: screens.to_vec(), since: now });
            return Look::Nothing;
        } else if !hands_on {
            return Look::Nothing;
        }
        self.place = remembered(self.place, seen, screens);
        Look::Moved
    }
}

/// Where (logical pixels) to have tao create a window that belongs at `at` on the screen `on`, for
/// it to come up with that screen's scale: there, or else anywhere on that screen. tao multiplies the
/// position with each screen's own scale and takes the first screen that holds the product, which
/// beside a screen of another scale is often the wrong one; moved from that one, a window is resized
/// for the new scale and loses its frame's width.
#[cfg_attr(not(windows), allow(dead_code))]
fn spot(at: (f64, f64), on: &Screen, screens: &[Screen]) -> Option<(f64, f64)> {
    // The frame of a window at a screen's left edge, 7 pixels that don't show, sticks out.
    let reach = |s: &Screen| Rect { x: s.whole.x - 7.0 * s.scale, width: s.whole.width + 7.0 * s.scale, ..s.whole };
    let given_to = |(x, y): (f64, f64)| screens.iter().find(|s| reach(s).holds((x * s.scale, y * s.scale)));
    let Rect { x, y, width, height } = on.whole;
    let (right, bottom) = (x + width - 1.0, y + height - 1.0);
    let spots = [at, on.whole.middle(), (right, bottom), (right, y), (x, bottom)];
    spots.into_iter().map(|p| on.logical(p)).find(|p| given_to(*p).is_some_and(|s| s.scale == on.scale))
}

/// The main window's place, as managed state.
struct Places {
    file: PathBuf,
    /// The least size the window may have, logical pixels.
    min: (f64, f64),
    known: Mutex<Known>,
    /// Moved or resized since the last look.
    moved: AtomicBool,
    wake: Notify,
    /// [`opens_quietly`].
    quiet: bool,
}

impl Places {
    fn known(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self, place: Place) {
        if let Err(e) = serde_json::to_vec(&place).map_err(std::io::Error::from).and_then(|v| std::fs::write(&self.file, v)) {
            log::warn!("the window's place was not saved: {e}");
        }
    }
}

fn screens<R: Runtime>(app: &AppHandle<R>) -> Vec<Screen> {
    let first = app.primary_monitor().ok().flatten().map(|m| *m.position());
    app.available_monitors().unwrap_or_default().iter().map(|m| Screen::of(m, first == Some(*m.position()))).collect()
}

/// Builds the main window at its place and shows it: in front, or as `back` says after an update's
/// restart. In `setup` (main thread).
pub fn open(app: &AppHandle<Wry>, data_dir: &Path, back: Option<&Comeback>) -> tauri::Result<()> {
    let mut config = app.config().app.windows.iter().find(|w| w.label == LABEL).cloned().ok_or(tauri::Error::WindowNotFound)?;
    let min = (config.min_width.unwrap_or(0.0), config.min_height.unwrap_or(0.0));
    let file = data_dir.join(FILE);
    let screens = screens(app);
    let saved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Place>(&b).ok());
    let saved = saved.unwrap_or_else(|| {
        let usual = Place { x: 0.0, y: 0.0, width: config.width, height: config.height, maximized: false, screen: Rect::default() };
        screens.get(primary(&screens)).map_or(usual, |s| s.middle(usual))
    });
    let (place, on) = fit(saved, &screens, min);
    let shown = back.map_or(Shown::Front, |b| b.shown);

    (config.width, config.height) = (place.width, place.height);
    // Created at its place, not elsewhere to be moved there.
    let mut there = true;
    if let Some(on) = on.map(|i| &screens[i]) {
        let at = (place.x, place.y);
        let created = if cfg!(windows) { spot(at, on, &screens) } else { Some(at) };
        there = created == Some(on.logical(at));
        let (x, y) = created.unwrap_or(on.logical(at));
        (config.x, config.y, config.center) = (Some(x), Some(y), false);
    }
    if let Some(route) = back.and_then(|b| b.route.as_ref()) {
        config.url = WebviewUrl::App(route.into());
    }
    prepare(&mut config, &place, shown, there);
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    settle(&window, &place, shown, there);

    let known = match elsewhere(saved, &screens, min) {
        Some(_) => Known { place: saved, away: Some(Away { at: None, screens, since: Instant::now() }) },
        None => Known { place, away: None },
    };
    app.manage(Places { file, min, known: Mutex::new(known), moved: AtomicBool::new(false), wake: Notify::new(), quiet: quiet(&window) });
    tauri::async_runtime::spawn(watch(app.clone()));
    Ok(())
}

/// Windows: a window comes up without the focus only as tao creates it. Any but one in front at its
/// place is finished by [`settle`]: tao maximizes a window by giving it the focus, and makes a hidden
/// one as large as its screen without moving it.
#[cfg(windows)]
fn prepare(config: &mut WindowConfig, place: &Place, shown: Shown, there: bool) {
    config.focus = shown == Shown::Front;
    config.visible = if config.focus { there } else { shown != Shown::Hidden };
    config.maximized = place.maximized && config.focus && there;
}

#[cfg(windows)]
fn settle(w: &WebviewWindow<Wry>, place: &Place, shown: Shown, there: bool) {
    if shown == Shown::Front && there {
        return;
    }
    if !there || place.maximized {
        go(w, place);
    }
    if shown == Shown::Front {
        let _ = w.show();
    }
    if matches!(shown, Shown::Behind | Shown::Minimized)
        && let Ok(hwnd) = w.hwnd()
    {
        stay_behind(hwnd, shown == Shown::Minimized);
    }
}

/// Moves the window to `place`, hidden or on the screen, and leaves the focus where it is.
#[cfg(windows)]
fn go<R: Runtime>(w: &WebviewWindow<R>, place: &Place) {
    use windows::Win32::UI::WindowsAndMessaging::*;
    let Ok(hwnd) = w.hwnd() else { return };
    let (x, y) = (place.x as i32, place.y as i32);
    // SAFETY: Win32 calls about this thread's own window.
    unsafe {
        // Not maximized for now, which `ShowWindow` would show in front; the new size tells tao. One
        // never shown gets the frame it will have, which tao sizes it by.
        SetWindowLongW(hwnd, GWL_STYLE, GetWindowLongW(hwnd, GWL_STYLE) & !(WS_MAXIMIZE.0 as i32));
        let _ = SetWindowPos(hwnd, None, x, y, place.width as i32, place.height as i32, SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED);
    }
    // The size last: a screen of another scale has given the window one of its own.
    let _ = w.set_position(PhysicalPosition::new(x, y));
    let _ = w.set_size(LogicalSize::new(place.width, place.height));
    if place.maximized {
        maximize(hwnd);
    }
}

/// Maximizes a window as it is, hidden or without the focus: `ShowWindow` would show it in front.
/// tao learns of it from the `WM_SIZE` that follows.
#[cfg(windows)]
fn maximize(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow};
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows::Win32::UI::WindowsAndMessaging::*;
    let mut monitor = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
    // SAFETY: Win32 calls about this thread's own window; the structs carry their sizes.
    unsafe {
        if !GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut monitor).as_bool() {
            return;
        }
        // Asked for the placement, Windows notes where the window goes back to.
        let _ = GetWindowPlacement(hwnd, &mut WINDOWPLACEMENT { length: size_of::<WINDOWPLACEMENT>() as u32, ..Default::default() });
        SetWindowLongW(hwnd, GWL_STYLE, GetWindowLongW(hwnd, GWL_STYLE) | WS_MAXIMIZE.0 as i32);
        // The frame of a maximized window lies outside its screen.
        let (dpi, r) = (GetDpiForWindow(hwnd), monitor.rcWork);
        let frame = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
        let (width, height) = (r.right - r.left + 2 * frame, r.bottom - r.top + 2 * frame);
        let _ = SetWindowPos(hwnd, None, r.left - frame, r.top - frame, width, height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED);
    }
}

/// Puts a window that came up without the focus behind the top one of the others, or in the taskbar.
#[cfg(windows)]
fn stay_behind(hwnd: windows::Win32::Foundation::HWND, minimized: bool) {
    use windows::Win32::UI::WindowsAndMessaging::*;
    // SAFETY: Win32 calls about this thread's own window; the other one is only named.
    unsafe {
        if let Some(top) = top_window(hwnd) {
            let _ = SetWindowPos(hwnd, Some(top), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
        }
        if minimized {
            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
        }
    }
}

/// The apps' window on top, not counting `but`: the first one down that has a title bar's style and
/// is neither minimized nor hidden by the system (`CLOAKED`: another virtual desktop, a suspended
/// app). Windows that always stay on top are above it, and one put behind them would stay there too.
/// (`GetForegroundWindow` names no app's window while the computer is locked.)
#[cfg(windows)]
fn top_window(but: windows::Win32::Foundation::HWND) -> Option<windows::Win32::Foundation::HWND> {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
    use windows::Win32::UI::WindowsAndMessaging::*;
    unsafe extern "system" fn look(h: HWND, found: LPARAM) -> windows::core::BOOL {
        // SAFETY: the tuple below, for as long as `EnumWindows` runs; the calls only read about `h`.
        unsafe {
            let (but, top) = &mut *(found.0 as *mut (HWND, Option<HWND>));
            let (style, ex_style) = (GetWindowLongW(h, GWL_STYLE) as u32, GetWindowLongW(h, GWL_EXSTYLE) as u32);
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, (&raw mut cloaked).cast(), size_of::<u32>() as u32);
            let shows = style & (WS_VISIBLE | WS_CAPTION | WS_MINIMIZE).0 == (WS_VISIBLE | WS_CAPTION).0;
            if h != *but && shows && ex_style & (WS_EX_TOPMOST | WS_EX_TOOLWINDOW).0 == 0 && cloaked == 0 {
                *top = Some(h);
            }
            top.is_none().into()
        }
    }
    let mut found = (but, None);
    // From the top down, until `look` says no more. SAFETY: `found` outlives the call.
    let _ = unsafe { EnumWindows(Some(look), LPARAM(&raw mut found as isize)) };
    found.1
}

/// The main window was in use when the computer was locked: no app has the focus since, and it lies
/// above the others.
#[cfg(windows)]
pub fn in_use_until_locked(w: &WebviewWindow<Wry>) -> bool {
    crate::idle::system_presence().locked == Some(true) && w.hwnd().is_ok_and(|own| top_window(Default::default()) == Some(own))
}

#[cfg(not(windows))]
pub fn in_use_until_locked(_: &WebviewWindow<Wry>) -> bool {
    false
}

/// Linux: a window that must not take the focus is shown by [`settle`], once it is told so.
#[cfg(not(windows))]
fn prepare(config: &mut WindowConfig, place: &Place, shown: Shown, _: bool) {
    config.maximized = place.maximized;
    config.visible = shown == Shown::Front;
}

/// (X11. On Wayland an update waits instead of leaving a note that asks for this:
/// `comeback::intrudes`.)
#[cfg(target_os = "linux")]
fn settle(w: &WebviewWindow<Wry>, _: &Place, shown: Shown, _: bool) {
    use gtk::gdk;
    use gtk::glib::translate::{ToGlibPtr, from_glib_full};
    use gtk::prelude::*;
    if !matches!(shown, Shown::Behind | Shown::Minimized) {
        return;
    }
    let Ok(window) = w.gtk_window() else { return };
    window.set_focus_on_map(false);
    if shown == Shown::Minimized {
        window.iconify();
    }
    window.show_all();
    window.set_focus_on_map(true);
    // SAFETY: a GDK call on GTK's thread with a live screen; NULL where the system doesn't tell.
    let front = |s: gdk::Screen| -> Option<gdk::Window> { unsafe { from_glib_full(gdk::ffi::gdk_screen_get_active_window(s.to_glib_none().0)) } };
    // GNOME and KDE show such a window behind the one in use, plain window managers before it.
    if shown == Shown::Behind
        && let (Some(own), Some(front)) = (window.window(), WidgetExt::screen(&window).and_then(front))
    {
        own.restack(Some(&front), false);
    }
}

/// Moves the window to `place`, hidden or on the screen, and leaves the focus where it is.
#[cfg(not(windows))]
fn go<R: Runtime>(w: &WebviewWindow<R>, place: &Place) {
    let _ = w.unmaximize();
    let _ = w.set_position(tauri::LogicalPosition::new(place.x, place.y));
    // GTK moves a hidden window only as it shows it, and then not to the spot it last had it come up at.
    #[cfg(target_os = "linux")]
    if let Some(window) = w.gtk_window().ok().and_then(|w| gtk::prelude::WidgetExt::window(&w)) {
        window.move_(place.x as i32, place.y as i32);
    }
    let _ = w.set_size(LogicalSize::new(place.width, place.height));
    if place.maximized {
        let _ = w.maximize();
    }
}

#[cfg(target_os = "linux")]
fn quiet(w: &WebviewWindow<Wry>) -> bool {
    use gtk::prelude::*;
    w.gtk_window().is_ok_and(|w| !WidgetExt::display(&w).backend().is_wayland())
}

#[cfg(not(target_os = "linux"))]
fn quiet(_: &WebviewWindow<Wry>) -> bool {
    true
}

/// A window can open here without taking the focus. Wayland knows no way to ask for that.
pub fn opens_quietly(app: &AppHandle<Wry>) -> bool {
    app.try_state::<Places>().is_some_and(|p| p.quiet)
}

/// macOS: no update restarts the app, so its window comes up in front.
#[cfg(target_os = "macos")]
fn settle(_: &WebviewWindow<Wry>, _: &Place, _: Shown, _: bool) {}

/// The main window was moved or resized (main thread).
pub fn changed(app: &AppHandle<Wry>) {
    if let Some(places) = app.try_state::<Places>() {
        places.moved.store(true, Ordering::Release);
        places.wake.notify_one();
    }
}

/// Remembers the window's place at once: it goes to the tray, or the app ends.
pub fn save(app: &AppHandle<Wry>) {
    if let Some(places) = app.try_state::<Places>()
        && places.moved.load(Ordering::Acquire)
        && let Some(place) = look(app, true)
    {
        places.write(place);
    }
}

/// The main window is about to show again. A hidden one hears nothing of a screen that went or came
/// back, and the system leaves it where it was, out of reach at worst.
pub fn arrange<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let (Some(places), Some(w)) = (handle.try_state::<Places>(), handle.get_webview_window(LABEL)) else { return };
        if w.is_visible().unwrap_or(true) {
            return;
        }
        let screens = screens(&handle);
        let mut known = places.known();
        let put = match (elsewhere(known.place, &screens, places.min), &known.away) {
            (None, None) => return,
            (Some(_), Some(away)) if away.screens == screens => return,
            (None, Some(_)) => {
                known.away = None;
                known.place
            }
            (Some(place), _) => {
                known.away = Some(Away { at: None, screens, since: Instant::now() });
                place
            }
        };
        drop(known);
        go(&w, &put);
    });
}

/// Looks at the window whenever it stands still again after a move or a resize, and while it stands
/// elsewhere than it belongs.
async fn watch(app: AppHandle<Wry>) {
    let places = app.state::<Places>();
    loop {
        let away = places.known().away.is_some();
        if away {
            let _ = tokio::time::timeout(BACK_EVERY, places.wake.notified()).await;
        } else {
            places.wake.notified().await;
        }
        while tokio::time::timeout(STILL, places.wake.notified()).await.is_ok() {}
        let hands_on = places.moved.load(Ordering::Acquire)
            && match app.try_state::<CoreState>() {
                Some(core) => core.engine.system_presence().await.idle.is_none_or(|t| t <= HANDS_OFF),
                None => true,
            };
        let (tx, place) = oneshot::channel();
        let handle = app.clone();
        let asked = app.run_on_main_thread(move || {
            let _ = tx.send(look(&handle, hands_on));
        });
        if asked.is_ok()
            && let Ok(Some(place)) = place.await
        {
            places.write(place);
        }
    }
}

/// Looks where the window stands, and has it go back to its place once that is there again. Returns
/// the place to write down when the user has it in a new one.
fn look(app: &AppHandle<Wry>, hands_on: bool) -> Option<Place> {
    let places = app.try_state::<Places>()?;
    places.moved.store(false, Ordering::Release);
    let w = app.get_webview_window(LABEL)?;
    // Before `known` is held: off the main thread (`save`) the main thread answers, which may be
    // waiting for `known` itself.
    let (seen, screens) = (stands(&w)?, screens(app));
    let mut known = places.known();
    let was = known.place;
    match known.see(seen, &screens, places.min, hands_on, Instant::now()) {
        Look::Nothing => None,
        Look::Moved => (known.place != was).then_some(known.place),
        Look::GoBack => {
            known.away = None;
            drop(known);
            // Windows may have put it back itself.
            if seen != was {
                log::info!("the window goes back to its place, whose screen is there again");
                go(&w, &was);
            }
            None
        }
    }
}

/// Where the window is. `None` while that says nothing about its place: hidden (one never shown has
/// no final frame on Windows), minimized or full screen.
fn stands(w: &WebviewWindow<Wry>) -> Option<Place> {
    if !w.is_visible().ok()? || w.is_minimized().ok()? || w.is_fullscreen().ok()? {
        return None;
    }
    let scale = w.scale_factor().ok()?;
    let unit = if cfg!(windows) { 1.0 } else { scale };
    let at = w.outer_position().ok()?.cast::<f64>();
    let size = w.inner_size().ok()?.to_logical::<f64>(scale);
    let screen = Screen::of(&w.current_monitor().ok()??, false).whole;
    Some(Place { x: at.x / unit, y: at.y / unit, width: size.width, height: size.height, maximized: w.is_maximized().ok()?, screen })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: (f64, f64) = (420.0, 560.0);
    const LEFT: Rect = Rect { x: 0.0, y: 0.0, width: 1920.0, height: 1080.0 };
    const RIGHT: Rect = Rect { x: 1920.0, y: 0.0, width: 2560.0, height: 1440.0 };

    fn screen(whole: Rect, scale: f64) -> Screen {
        Screen { primary: whole.x == 0.0, whole, work: Rect { height: whole.height - 40.0 * scale, ..whole }, scale }
    }

    fn laptop() -> [Screen; 1] {
        [screen(LEFT, 1.0)]
    }

    /// The primary screen with a larger one to its right, which the system lists first.
    fn desk() -> [Screen; 2] {
        [screen(RIGHT, 1.0), screen(LEFT, 1.0)]
    }

    /// On [`LEFT`].
    fn place(x: f64, y: f64, width: f64, height: f64) -> Place {
        Place { x, y, width, height, maximized: false, screen: LEFT }
    }

    fn right(x: f64, y: f64, width: f64, height: f64) -> Place {
        Place { screen: RIGHT, ..place(x, y, width, height) }
    }

    #[test]
    fn a_place_within_reach_stays_as_it_was() {
        let both = desk();
        for p in [
            place(700.0, 300.0, 1100.0, 700.0),
            right(2000.0, 100.0, 1800.0, 1200.0),
            // Half over the edge, across both screens, and a snapped window whose frame starts above.
            place(-600.0, 200.0, 1100.0, 700.0),
            right(1500.0, 200.0, 1100.0, 700.0),
            place(960.0, -7.0, 960.0, 1040.0),
        ] {
            assert_eq!(fit(p, &both, MIN).0, p, "{p:?}");
            assert_eq!(elsewhere(p, &both, MIN), None, "{p:?}");
        }
        let maximized = Place { maximized: true, ..right(2000.0, 100.0, 1800.0, 1200.0) };
        assert_eq!(fit(maximized, &both, MIN), (maximized, Some(0)));
    }

    #[test]
    fn on_a_screen_that_is_gone_it_comes_to_the_middle_of_the_primary_one() {
        assert_eq!(fit(right(2000.0, 100.0, 1000.0, 800.0), &laptop(), MIN), (place(460.0, 120.0, 1000.0, 800.0), Some(0)));
        assert_eq!(fit(right(9000.0, 100.0, 1000.0, 800.0), &desk(), MIN), (place(460.0, 120.0, 1000.0, 800.0), Some(1)));
        // Larger than that screen: as large as there is room, and still maximized.
        let large = Place { maximized: true, ..right(2000.0, 100.0, 2400.0, 1300.0) };
        assert_eq!(fit(large, &laptop(), MIN).0, Place { maximized: true, ..place(0.0, 0.0, 1920.0, 1040.0) });
    }

    /// Its title bar reaches onto the screen that is left only as long as it is that wide.
    #[test]
    fn stretched_over_two_screens_it_comes_onto_the_one_that_is_left() {
        let left_one_gone = |x: f64, width: f64| fit(place(x, 100.0, width, 900.0), &laptop(), MIN).0;
        assert_eq!(left_one_gone(-1870.0, 3750.0), place(0.0, 70.0, 1920.0, 900.0));
        assert_eq!(left_one_gone(-2500.0, 4000.0), place(0.0, 70.0, 1920.0, 900.0));
        // The right one gone: it starts on the one that is left.
        assert_eq!(fit(place(100.0, 100.0, 3700.0, 900.0), &laptop(), MIN).0, place(100.0, 100.0, 1920.0, 900.0));
    }

    /// A corner on the screen is not enough: without its title bar nobody can move it back.
    #[test]
    fn with_its_title_bar_out_of_reach_it_comes_to_the_middle() {
        for p in [
            place(300.0, -400.0, 1100.0, 700.0),
            place(300.0, 1050.0, 1100.0, 700.0),
            place(-1050.0, 200.0, 1100.0, 700.0),
            place(1880.0, 200.0, 1100.0, 700.0),
        ] {
            assert_eq!(fit(p, &laptop(), MIN).0, place(410.0, 170.0, 1100.0, 700.0), "{p:?}");
        }
    }

    #[test]
    fn never_smaller_than_the_minimum_nor_larger_than_the_screens() {
        assert_eq!(fit(place(100.0, 100.0, 300.0, 0.0), &laptop(), MIN).0, place(100.0, 100.0, MIN.0, MIN.1));
        // The screen ran at 3840 × 2160 before.
        assert_eq!(fit(place(0.0, 0.0, 2560.0, 1440.0), &laptop(), MIN).0, place(0.0, 0.0, 1920.0, 1040.0));
        // The minimum holds on a screen smaller than it, and where no screen is known.
        let tiny = Rect { width: 400.0, height: 400.0, ..LEFT };
        assert_eq!(fit(place(0.0, 0.0, 800.0, 600.0), &[screen(tiny, 1.0)], MIN).0, Place { screen: tiny, ..place(0.0, 0.0, MIN.0, MIN.1) });
        assert_eq!(fit(place(5.0, 5.0, 100.0, 100.0), &[], MIN), (place(5.0, 5.0, MIN.0, MIN.1), None));
    }

    /// Windows places windows in physical pixels: the size, kept in logical ones, counts times the
    /// scale of the screen the window is on.
    #[test]
    fn on_a_scaled_screen() {
        let whole = Rect { width: 2880.0, height: 1800.0, ..LEFT };
        let laptop = [screen(whole, 2.0)];
        assert_eq!(fit(place(5000.0, 0.0, 1000.0, 700.0), &laptop, MIN).0, Place { screen: whole, ..place(440.0, 160.0, 1000.0, 700.0) });
        // 200 pixels of it show, 100 as the user sees them: too little to grab.
        assert_eq!(fit(place(2680.0, 100.0, 1000.0, 700.0), &laptop, MIN).0.x, 440.0);
        assert_eq!(fit(place(2600.0, 100.0, 1000.0, 700.0), &laptop, MIN).0.x, 2600.0);
    }

    #[test]
    fn maximized_it_keeps_the_place_it_goes_back_to() {
        let both = desk();
        let was = place(700.0, 300.0, 1100.0, 700.0);
        let filling = |r: Rect| Place { maximized: true, screen: r, ..place(r.x - 8.0, -8.0, r.width + 16.0, r.height - 24.0) };
        let kept = remembered(was, filling(LEFT), &both);
        assert_eq!(kept, Place { maximized: true, ..was });
        // Restored and moved.
        let now = place(720.0, 310.0, 1100.0, 700.0);
        assert_eq!(remembered(kept, now, &both), now);
        // Maximized by dragging it to the other screen's upper edge: the next start maximizes it there.
        let other = remembered(was, filling(RIGHT), &both);
        assert_eq!(other, Place { maximized: true, ..right(2650.0, 350.0, 1100.0, 700.0) });
        assert_eq!(fit(other, &both, MIN), (other, Some(0)));
    }

    /// The window as the tests below leave it: on the right screen.
    const HOME: Place = Place { x: 2300.0, y: 200.0, width: 1100.0, height: 700.0, maximized: false, screen: RIGHT };
    const SECOND: Duration = Duration::from_secs(1);

    /// What [`open`] knows of a window that belongs at [`HOME`], opened while only the left screen is
    /// there, and where it put it.
    fn opened_without_its_screen(now: Instant) -> (Known, Place) {
        let put = elsewhere(HOME, &laptop(), MIN).unwrap();
        assert_eq!(put, place(410.0, 170.0, 1100.0, 700.0));
        (Known { place: HOME, away: Some(Away { at: None, screens: laptop().to_vec(), since: now }) }, put)
    }

    #[test]
    fn a_window_opened_while_its_screen_slept_goes_back_once_that_is_there() {
        let start = Instant::now();
        let (mut known, put) = opened_without_its_screen(start);
        // Where it came up is not where somebody moved it, late as the first look may be.
        assert_eq!(known.see(put, &laptop(), MIN, true, start + 60 * SECOND), Look::Nothing);
        // The next morning the first screen wakes up at another resolution, the system shoves the
        // window about, all of it with somebody at the mouse; then the second screen is there.
        let morning = start + 9 * 3600 * SECOND;
        let waking = [screen(Rect { width: 1024.0, height: 768.0, ..LEFT }, 1.0)];
        assert_eq!(known.see(place(0.0, 34.0, 1024.0, 694.0), &waking, MIN, true, morning), Look::Nothing);
        assert_eq!(known.see(place(0.0, 0.0, 1024.0, 694.0), &laptop(), MIN, true, morning + 2 * SECOND), Look::Nothing);
        assert_eq!(known.see(place(30.0, 0.0, 1024.0, 694.0), &laptop(), MIN, true, morning + 4 * SECOND), Look::Nothing);
        assert_eq!(known.place, HOME, "the file is left alone");
        assert_eq!(known.see(place(30.0, 0.0, 1024.0, 694.0), &desk(), MIN, false, morning + 8 * SECOND), Look::GoBack);
        assert_eq!(known.place, HOME);
    }

    /// The left screen, from which the right one is counted, sleeps alone.
    #[test]
    fn a_window_moves_along_with_its_screen_and_back() {
        let start = Instant::now();
        let alone = Rect { x: 0.0, ..RIGHT };
        let shifted = Place { x: 380.0, screen: alone, ..HOME };
        assert_eq!(fit(HOME, &[screen(alone, 1.0)], MIN), (shifted, Some(0)));
        let mut known = Known { place: HOME, away: None };
        assert_eq!(known.see(shifted, &[screen(alone, 1.0)], MIN, true, start), Look::Nothing);
        assert_eq!(known.see(right(4220.0, 200.0, 1100.0, 700.0), &desk(), MIN, true, start + 30 * SECOND), Look::GoBack);
        assert_eq!(known.place, HOME);
    }

    #[test]
    fn a_window_the_user_moved_meanwhile_stays_where_it_is() {
        let start = Instant::now();
        let (mut known, put) = opened_without_its_screen(start);
        assert_eq!(known.see(put, &laptop(), MIN, false, start + SECOND), Look::Nothing);
        let users = place(20.0, 30.0, 1100.0, 700.0);
        assert_eq!(known.see(users, &laptop(), MIN, true, start + 10 * SECOND), Look::Moved);
        assert_eq!(known.place, users);
        assert_eq!(known.see(users, &desk(), MIN, false, start + 60 * SECOND), Look::Nothing);
    }

    /// The same while the app runs: the system moves the window off a screen that goes.
    #[test]
    fn a_window_whose_screen_goes_keeps_its_place() {
        let start = Instant::now();
        let mut known = Known { place: HOME, away: None };
        let moved = right(2400.0, 250.0, 1100.0, 700.0);
        assert_eq!(known.see(moved, &desk(), MIN, false, start), Look::Nothing, "nobody touched the computer");
        assert_eq!(known.see(moved, &desk(), MIN, true, start), Look::Moved);
        // At night, or with somebody there.
        for hands_on in [false, true] {
            let mut known = Known { place: moved, away: None };
            assert_eq!(known.see(place(300.0, 250.0, 1100.0, 700.0), &laptop(), MIN, hands_on, start), Look::Nothing);
            assert_eq!(known.see(place(300.0, 250.0, 1100.0, 700.0), &desk(), MIN, false, start + 30 * SECOND), Look::GoBack);
            assert_eq!(known.place, moved);
        }
    }

    /// The screen was replaced by one that shows the same spot: good for the window too, once it is
    /// clear that this one stays.
    #[test]
    fn another_screen_in_the_place_of_its_own_will_do() {
        let start = Instant::now();
        let (mut known, put) = opened_without_its_screen(start);
        let replaced = [screen(LEFT, 1.0), screen(Rect { width: 3840.0, height: 2160.0, ..RIGHT }, 1.0)];
        assert_eq!(known.see(put, &replaced, MIN, false, start + SECOND), Look::Nothing);
        assert_eq!(known.see(put, &replaced, MIN, false, start + 7 * SECOND), Look::GoBack);
    }

    /// Beside a screen at 100 %, a window's own position on the one at 200 % can name the first.
    #[test]
    fn a_window_is_created_on_a_screen_of_its_own_scale() {
        let desk = [screen(LEFT, 1.0), screen(Rect { width: 2880.0, height: 1800.0, ..RIGHT }, 2.0)];
        assert_eq!(spot((300.0, 200.0), &desk[0], &desk), Some((300.0, 200.0)));
        assert_eq!(spot((-7.0, 0.0), &desk[0], &desk), Some((-7.0, 0.0)), "snapped to the left");
        assert_eq!(spot((4000.0, 200.0), &desk[1], &desk), Some((2000.0, 100.0)));
        // (1100, 100) lies on the first screen, as does the middle of the second, (1680, 450).
        let elsewhere = spot((2200.0, 200.0), &desk[1], &desk).unwrap();
        assert!(elsewhere.0 > 1920.0 && desk[1].whole.holds((elsewhere.0 * 2.0, elsewhere.1 * 2.0)), "{elsewhere:?}");
        // Off its left edge no screen holds it.
        assert_eq!(spot((-600.0, 200.0), &desk[0], &desk), Some((960.0, 540.0)));
        // As large as the first: every position on the second one names the first.
        let desk = [screen(Rect { width: 3840.0, height: 2160.0, ..LEFT }, 1.0), screen(Rect { x: 3840.0, y: 0.0, width: 2880.0, height: 1800.0 }, 2.0)];
        assert_eq!(spot((4000.0, 200.0), &desk[1], &desk), None);
    }
}
