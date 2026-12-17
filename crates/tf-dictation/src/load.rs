//! Opening the speech engine where the app doesn't link it in: the Android app carries
//! sherpa-onnx and onnxruntime as shared libraries next to its own and opens them at the first use
//! (`sys::open`), never at start, so a phone where they can't load still starts the app.
//!
//! A library that fails to open says so (`dlopen`'s reason). One that ends the app while it
//! loads (a crash in a static initializer on an unusual phone) can't say anything, so every first
//! load is fenced by `<data_dir>/dictation/engine.json`: counted before, cleared after. Two loads
//! that never came back mean the engine is not loaded again by this installation of the app;
//! a failed load is remembered the same way. Both clear once the app is updated or installed
//! again (the guard is keyed by the app's version and where its library was installed, which
//! changes with every install).

use std::{fmt, fs, path::Path};

use serde::{Deserialize, Serialize};

/// The guard file, in the store's root.
pub(crate) const GUARD: &str = "engine.json";

/// First loads that never came back after which the engine counts as crashing.
const CRASHES: u32 = 2;

/// Why the speech engine can't run on this device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoadError {
    /// Its libraries didn't open (missing from the app, or not loadable on this system):
    /// `dlopen`'s reason.
    Library(String),
    /// Its library lacks a function the app calls: a build that doesn't match the app.
    Symbol(String),
    /// Loading it ended the app, twice.
    Crashed,
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Library(reason) => write!(f, "its libraries didn't load ({reason})"),
            Self::Symbol(name) => write!(f, "its library lacks {name}, so it doesn't match this app"),
            Self::Crashed => f.write_str("it stopped TeleFlock twice while loading, so it stays off until TeleFlock is updated or reinstalled"),
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Guard {
    /// The build and installation this is about ([`build_id`]); another one starts over.
    build: String,
    /// First loads started and not finished (the app ended during them).
    loading: u32,
    /// The last load failed, and why.
    #[serde(skip_serializing_if = "Option::is_none")]
    failed: Option<LoadError>,
}

fn read(path: &Path, build: &str) -> Guard {
    let guard: Guard = fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    if guard.build == build { guard } else { Guard { build: build.to_owned(), ..Guard::default() } }
}

fn write(path: &Path, guard: &Guard) {
    let written = path.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(path, serde_json::to_vec(guard).unwrap_or_default()));
    if let Err(e) = written {
        log::warn!("tf-dictation: can't write {}: {e}", path.display());
    }
}

/// What the guard knows against loading: a failure or crashes remembered for `build`.
pub(crate) fn known_failure(path: &Path, build: &str) -> Option<LoadError> {
    let guard = read(path, build);
    guard.failed.or((guard.loading >= CRASHES).then_some(LoadError::Crashed))
}

/// Runs `open` (the first load in this process) behind the guard at `path`: refused without
/// running it when the guard remembers a failure or crashes for `build`; counted while it runs.
pub(crate) fn guarded(path: &Path, build: &str, open: impl FnOnce() -> Result<(), LoadError>) -> Result<(), LoadError> {
    let mut guard = read(path, build);
    if let Some(e) = guard.failed.clone().or((guard.loading >= CRASHES).then_some(LoadError::Crashed)) {
        if e == LoadError::Crashed && guard.failed.is_none() {
            guard.failed = Some(LoadError::Crashed);
            write(path, &guard);
        }
        return Err(e);
    }
    guard.loading += 1;
    write(path, &guard);
    let opened = open();
    match &opened {
        Ok(()) => {
            let _ = fs::remove_file(path);
        }
        Err(e) => write(path, &Guard { build: build.to_owned(), loading: 0, failed: Some(e.clone()) }),
    }
    opened
}

/// Opens the engine's libraries the first time behind the guard in `root` (the store's root);
/// afterwards the outcome this process got.
#[cfg(all(feature = "engine", target_os = "android"))]
pub(crate) fn ready(root: &Path) -> Result<(), LoadError> {
    use std::sync::atomic::Ordering;
    static FIRST: std::sync::Mutex<()> = std::sync::Mutex::new(());
    if let Some(done) = crate::sys::opened() {
        return done;
    }
    let _first = FIRST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(done) = crate::sys::opened() {
        return done;
    }
    let t0 = std::time::Instant::now();
    LOADING.store(true, Ordering::Release);
    let opened = guarded(&root.join(GUARD), &build_id(), crate::sys::open);
    LOADING.store(false, Ordering::Release);
    match &opened {
        Ok(()) => log::info!("tf-dictation: opened the speech engine ({}) in {} ms", crate::sys::LIBRARY, t0.elapsed().as_millis()),
        Err(e) => log::warn!("tf-dictation: the speech engine can't run on this device: {e}"),
    }
    opened
}

/// This process is loading the engine: the guard counts this load, which is no crash (yet).
#[cfg(all(feature = "engine", target_os = "android"))]
static LOADING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Why the engine can't run: this process's load failed, or the guard in `root` remembers a
/// failure or crashes. Loads nothing.
#[cfg(all(feature = "engine", target_os = "android"))]
pub(crate) fn unavailable(root: &Path) -> Option<LoadError> {
    match crate::sys::opened() {
        Some(opened) => opened.err(),
        None if LOADING.load(std::sync::atomic::Ordering::Acquire) => None,
        None => known_failure(&root.join(GUARD), &build_id()),
    }
}

/// This build of the app as installed: its version and, on Android, the path its own library was
/// loaded from, which changes with every install and update (`/data/app/~~<random>/…`).
pub(crate) fn build_id() -> String {
    let version = env!("CARGO_PKG_VERSION");
    #[cfg(target_os = "android")]
    {
        // SAFETY: dladdr fills `info` for an address inside a loaded object; `dli_fname` is a
        // NUL-terminated string owned by the dynamic linker, copied right away.
        let mut info: libc::Dl_info = unsafe { std::mem::zeroed() };
        let here = build_id as *const () as *const libc::c_void;
        if unsafe { libc::dladdr(here, &mut info) } != 0 && !info.dli_fname.is_null() {
            let path = unsafe { std::ffi::CStr::from_ptr(info.dli_fname) }.to_string_lossy();
            return format!("{version} {path}");
        }
    }
    version.to_owned()
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    const BUILD: &str = "0.10.0 /data/app/~~a1/dev.teleflock.app-b2/base.apk!/lib/arm64-v8a/libteleflock_lib.so";

    fn guard_file() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dictation").join(GUARD);
        (dir, path)
    }

    /// The app ending inside `open` (a crash while loading): the guard keeps its count.
    fn crash(path: &Path) {
        let mut guard = read(path, BUILD);
        guard.loading += 1;
        write(path, &guard);
    }

    #[test]
    fn a_load_that_works_leaves_nothing_behind() {
        let (_dir, path) = guard_file();
        assert_eq!(guarded(&path, BUILD, || Ok(())), Ok(()));
        assert!(!path.exists());
        assert_eq!(known_failure(&path, BUILD), None);
    }

    #[test]
    fn a_failed_load_is_remembered_and_not_tried_again_until_another_install() {
        let (_dir, path) = guard_file();
        let missing = LoadError::Library("dlopen failed: library \"libonnxruntime.so\" not found".into());
        assert_eq!(guarded(&path, BUILD, || Err(missing.clone())), Err(missing.clone()));
        assert_eq!(known_failure(&path, BUILD), Some(missing.clone()));
        let tried = Cell::new(false);
        assert_eq!(
            guarded(&path, BUILD, || {
                tried.set(true);
                Ok(())
            }),
            Err(missing)
        );
        assert!(!tried.get(), "a remembered failure must not load again");
        // An update or reinstall loads from another path: it tries again.
        let updated = BUILD.replace("~~a1", "~~c3");
        assert_eq!(known_failure(&path, &updated), None);
        assert_eq!(guarded(&path, &updated, || Ok(())), Ok(()));
    }

    #[test]
    fn two_loads_that_ended_the_app_keep_it_off() {
        let (_dir, path) = guard_file();
        // One crash may have been the app being closed while loading: the next start tries again.
        crash(&path);
        assert_eq!(known_failure(&path, BUILD), None);
        crash(&path);
        assert_eq!(known_failure(&path, BUILD), Some(LoadError::Crashed));
        let tried = Cell::new(false);
        assert_eq!(
            guarded(&path, BUILD, || {
                tried.set(true);
                Ok(())
            }),
            Err(LoadError::Crashed)
        );
        assert!(!tried.get(), "an engine that crashed the app twice must not load a third time");
        // Also once a later start reads it (the failure is written down).
        assert_eq!(read(&path, BUILD).failed, Some(LoadError::Crashed));
    }

    #[test]
    fn a_crash_then_a_good_load_starts_the_count_over() {
        let (_dir, path) = guard_file();
        crash(&path);
        assert_eq!(guarded(&path, BUILD, || Ok(())), Ok(()));
        crash(&path);
        assert_eq!(known_failure(&path, BUILD), None, "one crash since the last good load");
    }

    #[test]
    fn an_unreadable_guard_counts_as_none() {
        let (_dir, path) = guard_file();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{not json").unwrap();
        assert_eq!(known_failure(&path, BUILD), None);
        assert_eq!(guarded(&path, BUILD, || Ok(())), Ok(()));
    }

    #[test]
    fn reasons_read_as_settings_shows_them() {
        let said = |e: LoadError| format!("Speech models can't run on this phone: {e}.");
        assert_eq!(
            said(LoadError::Library("dlopen failed: library \"libonnxruntime.so\" not found".into())),
            "Speech models can't run on this phone: its libraries didn't load (dlopen failed: library \"libonnxruntime.so\" not found)."
        );
        assert_eq!(
            said(LoadError::Symbol("SherpaOnnxCreateOfflineRecognizer".into())),
            "Speech models can't run on this phone: its library lacks SherpaOnnxCreateOfflineRecognizer, so it doesn't match this app."
        );
        assert!(said(LoadError::Crashed).ends_with("stays off until TeleFlock is updated or reinstalled."));
    }
}
