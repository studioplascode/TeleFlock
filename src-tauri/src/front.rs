//! Which window the user works in.
//!
//! On Windows the web view inside a window holds the keyboard focus, and Tauri's `is_focused` then
//! says no for the window around it. The system's foreground window is the one in use whichever
//! child has the focus, so that is what is asked there.

/// Whether `w` is the window the user works in; `None` when the system doesn't say.
#[cfg(desktop)]
pub fn focused<R: tauri::Runtime>(w: &tauri::WebviewWindow<R>) -> Option<bool> {
    #[cfg(windows)]
    {
        // SAFETY: no arguments, no preconditions.
        let front = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
        w.hwnd().ok().map(|own| own == front)
    }
    #[cfg(not(windows))]
    w.is_focused().ok()
}

/// Whether the app is what the user works in, answered from any thread at once
/// (`Platform::in_front`). `None` on macOS and Linux, where only the UI thread knows: the page
/// hears of every focus change there, and what it reported counts.
pub fn app_in_front() -> Option<bool> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
        let mut pid = 0;
        // No foreground window (one is just losing activation, the screen is locked): `pid` stays 0.
        // SAFETY: `pid` outlives the call; a null window is allowed and answers 0.
        unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid)) };
        Some(pid == std::process::id())
    }
    #[cfg(target_os = "android")]
    return Some(tauri_plugin_teleflock_android::in_foreground());
    #[cfg(not(any(windows, target_os = "android")))]
    None
}
