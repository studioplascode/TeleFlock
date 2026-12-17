//! The user's tabs survive every restart of the browser, TeleFlock's own guard behind Chrome's
//! session restore ([`super::launch::restore_last_session`]): while the browser runs, the addresses
//! of the user's tabs (every tab's page but the agents' own, web pages only, in their order) are
//! saved to `<data_dir>/browser/tabs.json` (readable by this user only: addresses can carry
//! tokens), at most every 2 s and right before a clean stop. After each start, once the proxy's
//! connection knows the browser's tabs, the browser's own restore is judged: when it brought back
//! any web page, it restored the session and TeleFlock adds nothing (no tab twice); when it came up
//! with none (only its blank start tab), TeleFlock opens the saved tabs again in their order and
//! closes that blank tab. Then the extensions added from TeleFlock load (an extension's welcome
//! page must not count as restored).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use super::proxy::CdpProxy;
use crate::engine::Inner;

/// The saved tabs, in the browser's data dir.
const FILE: &str = "tabs.json";
/// Saves follow changes at most this often.
const SAVE_EVERY: Duration = Duration::from_secs(2);
/// After a start: the browser's tabs are settled once they did not change for this long…
const SETTLE: Duration = Duration::from_millis(800);
/// …or after this long.
const SETTLE_MAX: Duration = Duration::from_secs(6);
/// More saved tabs than this are not opened again.
const MAX_TABS: usize = 100;

#[derive(Debug, Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct Saved {
    urls: Vec<String>,
}

/// Where the tabs of the current browser run stand: `run` counts starts; `ready` once the start's
/// restore is decided (saving before that would overwrite the tabs of the run before with a
/// browser that is still restoring); `written` is what the file holds.
#[derive(Debug, Default)]
pub(super) struct State {
    run: u64,
    ready: bool,
    written: Option<Vec<String>>,
}

/// An address TeleFlock opens again: a web page.
pub(super) fn restorable(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// The browser's blank start tab: its new tab page, or a blank page.
pub(super) fn blank(url: &str) -> bool {
    url.is_empty()
        || url == "about:blank"
        || url.ends_with("://newtab/")
        || url.starts_with("chrome://new-tab-page")
        || url.starts_with("chrome-search://local-ntp")
}

/// What a start does about the saved tabs.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Plan {
    /// Open these, in this order.
    pub open: Vec<String>,
    /// Then close the browser's blank start tabs (it showed nothing else).
    pub close_blank: bool,
}

/// `saved`: the user's tabs before the stop; `present`: the pages the browser's tabs show now. The
/// browser restored its session when it shows any web page (an address it restored may have
/// redirected since, so the addresses are not compared): nothing to do. Otherwise the saved tabs
/// open again, and the browser's blank start tab closes when it is all there is.
pub(super) fn plan(saved: &[String], present: &[String]) -> Plan {
    if saved.is_empty() || present.iter().any(|u| restorable(u)) {
        return Plan::default();
    }
    Plan {
        open: saved.iter().take(MAX_TABS).cloned().collect(),
        close_blank: present.iter().all(|u| blank(u)),
    }
}

/// The addresses saved from `tabs` (the user's tabs, `(page, address)`): web pages only. `None`
/// while the browser has no tab at all (its last window is closing: Chrome keeps that window for
/// its own restore, so the list saved before stays).
fn to_save(tabs: &[(String, String)]) -> Option<Vec<String>> {
    if tabs.is_empty() {
        return None;
    }
    Some(
        tabs.iter()
            .map(|(_, url)| url)
            .filter(|u| restorable(u))
            .cloned()
            .collect(),
    )
}

fn file(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The saved tabs (none when there is no file, or it is not ours).
fn read(dir: &Path) -> Vec<String> {
    let Ok(bytes) = std::fs::read(file(dir)) else {
        return Vec::new();
    };
    serde_json::from_slice::<Saved>(&bytes)
        .map(|s| s.urls.into_iter().filter(|u| restorable(u)).collect())
        .unwrap_or_default()
}

fn write(dir: &Path, urls: &[String]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let data = serde_json::to_vec(&Saved {
        urls: urls.to_vec(),
    })
    .map_err(std::io::Error::other)?;
    crate::util::write_private(&file(dir), &data)
}

/// The profile is gone (`browser.clearData everything`): so are its saved tabs.
pub(super) fn forget(inner: &Inner) {
    let b = &inner.browser;
    let _ = std::fs::remove_file(file(&b.dir));
    b.tabs.lock().unwrap().written = Some(Vec::new());
}

/// Saves the user's tabs when they changed, once the current run's restore is decided.
fn save(inner: &Inner, px: &CdpProxy, run: u64) {
    let b = &inner.browser;
    let Some(urls) = px.user_tabs().as_deref().and_then(to_save) else {
        return;
    };
    let mut st = b.tabs.lock().unwrap();
    if st.run != run || !st.ready || st.written.as_ref() == Some(&urls) {
        return;
    }
    match write(&b.dir, &urls) {
        Ok(()) => st.written = Some(urls),
        Err(e) => log::warn!(
            "browser: can't save the open tabs to {}: {e}",
            file(&b.dir).display()
        ),
    }
}

/// Right before a clean stop or relaunch: the tabs as they are now.
pub(super) fn save_now(inner: &Inner) {
    let Some(px) = super::proxy_of(inner) else {
        return;
    };
    let run = inner.browser.tabs.lock().unwrap().run;
    save(inner, &px, run);
}

/// A browser started (`px` serves it): its restore is judged and, when it restored nothing, the
/// saved tabs open again; the extensions added from TeleFlock load; then the tabs are saved as
/// they change, until the next start.
pub(super) fn after_start(inner: &Arc<Inner>, px: Arc<CdpProxy>) {
    let run = {
        let mut st = inner.browser.tabs.lock().unwrap();
        st.run += 1;
        st.ready = false;
        st.run
    };
    let weak = Arc::downgrade(inner);
    tokio::spawn(async move {
        px.watch_targets(SETTLE_MAX).await;
        let present = settled(&px).await;
        let Some(inner) = weak.upgrade() else { return };
        if inner.browser.tabs.lock().unwrap().run != run {
            return;
        }
        let saved = read(&inner.browser.dir);
        let urls: Vec<String> = present.iter().map(|(_, u)| u.clone()).collect();
        let p = plan(&saved, &urls);
        if p.open.is_empty() {
            if !saved.is_empty() {
                log::info!(
                    "browser: it restored its session ({} of the user's tabs were saved)",
                    saved.len()
                );
            }
        } else {
            log::warn!(
                "browser: it came back without the user's {} tabs; TeleFlock opens them again",
                p.open.len()
            );
            reopen(&px, &p, &present).await;
        }
        {
            let mut st = inner.browser.tabs.lock().unwrap();
            if st.run != run {
                return;
            }
            st.ready = true;
            st.written = Some(saved);
        }
        super::extensions::load_all(&inner, &px).await;
        drop(inner);
        follow(weak, px, run).await;
    });
}

/// The user's tabs once the browser stopped reporting new ones after its start.
async fn settled(px: &CdpProxy) -> Vec<(String, String)> {
    let until = tokio::time::Instant::now() + SETTLE_MAX;
    let mut last = px.user_tabs();
    let mut since = tokio::time::Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let now = px.user_tabs();
        if now != last {
            last = now;
            since = tokio::time::Instant::now();
        } else if last.is_some() && since.elapsed() >= SETTLE {
            break;
        }
        if tokio::time::Instant::now() >= until {
            break;
        }
    }
    last.unwrap_or_default()
}

/// Opens the saved tabs, then closes the browser's blank start tab when the plan says so.
async fn reopen(px: &CdpProxy, p: &Plan, present: &[(String, String)]) {
    let mut opened = 0;
    for url in &p.open {
        match px.open_user_tab(url).await {
            Ok(_) => opened += 1,
            Err(e) => log::warn!("browser: can't open {url} again: {e}"),
        }
    }
    if p.close_blank && opened > 0 {
        for (page, _) in present {
            if let Err(e) = px
                .command(
                    "Target.closeTarget",
                    serde_json::json!({ "targetId": page }),
                )
                .await
            {
                log::info!("browser: the blank start tab did not close: {e}");
            }
        }
    }
}

/// Saves the tabs as they change (at most every [`SAVE_EVERY`]) until the browser starts again or
/// the app core goes.
async fn follow(weak: Weak<Inner>, px: Arc<CdpProxy>, run: u64) {
    let mut changes = px.target_changes();
    loop {
        {
            let Some(inner) = weak.upgrade() else { return };
            if inner.browser.tabs.lock().unwrap().run != run {
                return;
            }
            save(&inner, &px, run);
        }
        if changes.changed().await.is_err() {
            return;
        }
        tokio::time::sleep(SAVE_EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(urls: &[&str]) -> Vec<String> {
        urls.iter().map(|s| s.to_string()).collect()
    }

    /// Chrome restored its session (any web page, even one that redirected since): nothing is
    /// added. It came back with only its blank start tab: the saved tabs open again, in order, and
    /// the blank tab closes; with another page of its own there too, that page stays.
    #[test]
    fn the_saved_tabs_come_back_only_when_the_browser_restored_none() {
        let saved = v(&[
            "https://mail.example/inbox",
            "https://docs.example/a",
            "http://127.0.0.1:3000/",
        ]);
        assert_eq!(
            plan(
                &saved,
                &v(&[
                    "https://mail.example/inbox",
                    "https://docs.example/a",
                    "http://127.0.0.1:3000/"
                ])
            ),
            Plan::default()
        );
        assert_eq!(
            plan(&saved, &v(&["https://login.example/?continue=inbox"])),
            Plan::default(),
            "a redirected restore is a restore"
        );
        assert_eq!(
            plan(&saved, &v(&["chrome://newtab/"])),
            Plan {
                open: saved.clone(),
                close_blank: true
            }
        );
        assert_eq!(
            plan(&saved, &v(&["edge://newtab/", "about:blank"])),
            Plan {
                open: saved.clone(),
                close_blank: true
            }
        );
        assert_eq!(
            plan(&saved, &v(&[])),
            Plan {
                open: saved.clone(),
                close_blank: true
            }
        );
        assert_eq!(
            plan(&saved, &v(&["chrome://newtab/", "chrome://settings/"])),
            Plan {
                open: saved.clone(),
                close_blank: false
            }
        );
        assert_eq!(
            plan(&[], &v(&["chrome://newtab/"])),
            Plan::default(),
            "nothing saved"
        );
        let many: Vec<String> = (0..150)
            .map(|i| format!("https://site.example/{i}"))
            .collect();
        assert_eq!(plan(&many, &v(&["about:blank"])).open.len(), MAX_TABS);
    }

    /// Web pages are saved, the browser's own pages are not; a browser with no tab at all (its last
    /// window closing) keeps the list saved before.
    #[test]
    fn what_is_saved() {
        let tabs = |urls: &[&str]| -> Vec<(String, String)> {
            urls.iter()
                .enumerate()
                .map(|(i, u)| (format!("P{i}"), u.to_string()))
                .collect()
        };
        assert_eq!(
            to_save(&tabs(&[
                "https://a.example/",
                "chrome://newtab/",
                "chrome-extension://abc/popup.html",
                "http://b.example/x"
            ])),
            Some(v(&["https://a.example/", "http://b.example/x"]))
        );
        assert_eq!(
            to_save(&tabs(&["chrome://newtab/"])),
            Some(Vec::new()),
            "the user closed their web tabs"
        );
        assert_eq!(to_save(&[]), None);
        for url in [
            "chrome://newtab/",
            "edge://newtab/",
            "brave://newtab/",
            "about:blank",
            "chrome://new-tab-page/",
        ] {
            assert!(blank(url) && !restorable(url), "{url}");
        }
        assert!(!blank("chrome://settings/") && !blank("https://newtab.example/"));
    }

    /// The file: written readable by this user only, read back with the web pages only, nothing
    /// when it is missing or not ours.
    #[test]
    fn the_file() {
        let td = tempfile::tempdir().unwrap();
        let dir = td.path().join("browser");
        assert!(read(&dir).is_empty());
        write(&dir, &v(&["https://a.example/", "https://b.example/"])).unwrap();
        assert_eq!(read(&dir), v(&["https://a.example/", "https://b.example/"]));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(file(&dir)).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        std::fs::write(
            file(&dir),
            r#"{"urls":["javascript:alert(1)","https://c.example/"]}"#,
        )
        .unwrap();
        assert_eq!(read(&dir), v(&["https://c.example/"]));
        std::fs::write(file(&dir), "not json").unwrap();
        assert!(read(&dir).is_empty());
    }
}
