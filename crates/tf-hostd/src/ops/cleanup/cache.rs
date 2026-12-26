//! What the Cleanup page's scans learned that is costly to learn again, kept across daemon
//! restarts (every TeleFlock update restarts the daemon) in `<home>/cache/cleanup.json`:
//!
//! * omp's session index (`sessions.rs`): which folders each session file worked in, and how far
//!   each file was read. Reading a big sessions folder from the start takes several scans.
//! * worktree sizes, with when they were measured, the fingerprint of their folders and (0.9.6)
//!   the folders themselves with their stamps (`tree.rs`), which tell whether they still hold
//!   (`scan.rs` `size_due`): one walk of the whole tree per worktree.
//! * pull requests as gh gave them, with when (`prs::ttl` holds them by state): one `gh pr view`
//!   per worktree.
//! * (0.9.6) each worktree's last `git status` with what it was taken on, and each repository's
//!   linked worktrees with what they were listed on (`signals.rs`): the first scan after a start
//!   runs git only where something moved meanwhile.
//! * (0.9.6) the last report: the page is answered from it at once after a start, until the first
//!   scan. Removals never act on it: they check the worktree itself right before (`remove.rs`).
//! * (0.10.0) each idle worktree's rebuildable folders with the tree they were found in and what
//!   deleting each frees (`rebuild.rs`), and what its last prune deleted that is still gone: the
//!   rows say it after a restart without a walk.
//!
//! Not kept: "gh is signed out" and "no GitHub remote": one lookup finds them again, and the user
//! may have just fixed them.
//!
//! **Loaded** once, by the first scan or request after the daemon starts. A file of another
//! version, or one that can't be read or parsed, is ignored: it is a cache, the scans learn it
//! again (fields a version adds are optional, so an older file still loads). **Saved** in one
//! atomic step (owner-only, `paths::write_atomic`) when a scan ended that learned something
//! ([`print`]; when things were last confirmed and the report alone are not worth megabytes) or
//! once [`READ_WORTH`] of session files were read since the last save, at most every
//! [`SAVE_EVERY`]: the first time at once, later by a timer. Sizes, pull requests, statuses and
//! listings nothing confirmed or looked up for [`KEEP_FOR_MS`] are left out; a removed worktree's
//! went before, with the scan that missed it (`scan.rs` `drop_removed`).

use std::collections::{BTreeMap, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tf_proto::{CleanupPr, CleanupReport, Millis};
use tokio::sync::OnceCell;

use super::rebuild::{PrunedMemo, RebuildMemo};
use super::sessions;
use super::signals::{RepoMemo, StatusMemo};
use super::size::Fingerprint;
use super::tree::Blob;
use crate::priority::low;
use crate::util::now_ms;

/// The file's format; a file of another one is ignored.
const VERSION: u32 = 1;
/// Saves are at least this far apart (the session index takes megabytes).
const SAVE_EVERY: Duration = Duration::from_secs(5 * 60);
/// This much of omp's session files, read since the last save, is worth one by itself: a restart
/// reads less than that again, in about a second.
const READ_WORTH: u64 = 64 << 20;
/// Two weeks.
const KEEP_FOR_MS: Millis = 14 * 24 * 3_600_000;

/// `<home>/cache/cleanup.json`.
pub(crate) fn file(home: &Path) -> PathBuf {
    home.join("cache").join("cleanup.json")
}

/// A worktree's size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SizeMemo {
    pub bytes: u64,
    pub files: u64,
    /// The walk stopped at its budget: at least `bytes`.
    #[serde(default)]
    pub partial: bool,
    pub fingerprint: Fingerprint,
    /// When the tree was last walked whole. Wall clock, as every time here: the memo outlives the
    /// daemon.
    pub measured_at: Millis,
    /// When it was measured or last checked.
    pub at: Millis,
    /// Its folders with their stamps (`tree.rs`, 0.9.6); absent for a partial walk, a tree too big
    /// to keep, or one measured by an older daemon (walked again once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<Blob>,
}

/// A worktree branch's pull request, as gh gave it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrMemo {
    /// When gh answered.
    pub checked_at: Millis,
    pub found: Result<Option<CleanupPr>, String>,
}

/// What a herdr session's scans keep beside their report.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Facts {
    /// Worktree path → its size.
    pub sizes: HashMap<String, SizeMemo>,
    /// `path \0 branch \0 head` → its pull request.
    pub prs: HashMap<String, PrMemo>,
    /// Worktree path → its last status (0.9.6).
    pub statuses: HashMap<String, StatusMemo>,
    /// Repository root → its linked worktrees (0.9.6).
    pub repos: HashMap<String, RepoMemo>,
    /// The last report (0.9.6).
    pub report: Option<CleanupReport>,
    /// Worktree path → its rebuildable folders (0.10.0).
    pub rebuild: HashMap<String, RebuildMemo>,
    /// Worktree path → what its last prune deleted that is still gone (0.10.0).
    pub pruned: HashMap<String, PrunedMemo>,
}

/// What a herdr session's scans know that is worth a save, as one number (0: nothing): everything
/// but when it was last confirmed. A whole walk of a tree and a folder's measurement do count when
/// they found the same: they hold for hours.
pub(crate) fn print(
    sizes: &HashMap<String, SizeMemo>,
    prs: &HashMap<String, PrMemo>,
    statuses: &HashMap<String, StatusMemo>,
    repos: &HashMap<String, RepoMemo>,
    rebuild: &HashMap<String, RebuildMemo>,
    pruned: &HashMap<String, PrunedMemo>,
) -> u64 {
    fn one(map: u8, key: &str, memo: &impl Serialize) -> u64 {
        let mut h = DefaultHasher::new();
        (map, key, serde_json::to_vec(memo).unwrap_or_default()).hash(&mut h);
        h.finish()
    }
    // A tree's fingerprint stands for the tree. Summed: the maps have no order.
    let sizes = sizes.iter().map(|(k, m)| one(0, k, &SizeMemo { at: 0, tree: None, ..*m }));
    let prs = prs.iter().map(|(k, m)| one(1, k, &m.found));
    let statuses = statuses.iter().map(|(k, m)| one(2, k, &StatusMemo { at: 0, ..m.clone() }));
    let repos = repos.iter().map(|(k, m)| one(3, k, &RepoMemo { at: 0, ..m.clone() }));
    let rebuild = rebuild.iter().map(|(k, m)| one(4, k, &RebuildMemo { ignored_at: 0, ..m.clone() }));
    let pruned = pruned.iter().map(|(k, m)| one(5, k, &PrunedMemo { seen_at: 0, ..m.clone() }));
    sizes.chain(prs).chain(statuses).chain(repos).chain(rebuild).chain(pruned).fold(0, u64::wrapping_add)
}

impl Facts {
    fn print(&self) -> u64 {
        print(&self.sizes, &self.prs, &self.statuses, &self.repos, &self.rebuild, &self.pruned)
    }

    /// Without what nothing confirmed or looked up since `now - KEEP_FOR_MS`.
    fn pruned(mut self, now: Millis) -> Facts {
        self.sizes.retain(|_, m| now - m.at < KEEP_FOR_MS);
        self.prs.retain(|_, m| now - m.checked_at < KEEP_FOR_MS);
        self.statuses.retain(|_, m| now - m.at < KEEP_FOR_MS);
        self.repos.retain(|_, m| now - m.at < KEEP_FOR_MS);
        self.rebuild.retain(|_, m| now - m.ignored_at < KEEP_FOR_MS);
        self.pruned.retain(|_, m| now - m.at.max(m.seen_at) < KEEP_FOR_MS);
        self
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Disk {
    v: u32,
    sessions: Option<sessions::Saved>,
    /// herdr session → what its scans keep.
    scans: BTreeMap<String, Facts>,
}

/// Reads the cache file: `None` when there is none, or it is of another version or unreadable.
fn load(path: &Path) -> Option<Disk> {
    #[derive(Deserialize)]
    struct Version {
        #[serde(default)]
        v: u32,
    }
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            tracing::warn!(file = %path.display(), "the cleanup cache can't be read ({e}); the scans start over");
            return None;
        }
    };
    let parsed = serde_json::from_slice::<Version>(&bytes).and_then(|found| {
        if found.v == VERSION {
            serde_json::from_slice::<Disk>(&bytes).map(Some)
        } else {
            tracing::info!(file = %path.display(), "the cleanup cache is of version {}, not {VERSION}; the scans start over", found.v);
            Ok(None)
        }
    });
    parsed.unwrap_or_else(|e| {
        tracing::warn!(file = %path.display(), "the cleanup cache is damaged ({e}); the scans start over");
        None
    })
}

/// Writes `disk` to `path`; returns its size.
fn write(path: &Path, disk: &Disk) -> std::io::Result<usize> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let bytes = serde_json::to_vec(disk).map_err(std::io::Error::other)?;
    crate::paths::write_atomic(path, &bytes)?;
    Ok(bytes.len())
}

/// The daemon's cache file, once the first scan opened it.
struct Keeper {
    file: PathBuf,
    /// herdr sessions' facts from the file that no scanner took yet: saved again as they were.
    unclaimed: BTreeMap<String, Facts>,
    /// herdr session → the [`print`] of its facts in the file.
    prints: BTreeMap<String, u64>,
    /// Bytes of session files read since the last save.
    read: u64,
    saved_at: Option<Instant>,
    /// A save is on its way.
    due: bool,
}

static KEEPER: Mutex<Option<Keeper>> = Mutex::new(None);
static OPENED: LazyLock<OnceCell<()>> = LazyLock::new(OnceCell::new);

fn keeper() -> std::sync::MutexGuard<'static, Option<Keeper>> {
    KEEPER.lock().unwrap_or_else(|e| e.into_inner())
}

/// Loads the cache file of the daemon at `home`, once (later calls wait for the first): the
/// session index goes to `sessions`, each herdr session's facts wait for its [`claim`].
pub(crate) async fn open(home: &Path) {
    let file = file(home);
    OPENED
        .get_or_init(|| async move {
            let read = file.clone();
            let (scans, prints) = tokio::task::spawn_blocking(move || {
                let t = Instant::now();
                let disk = load(&read).unwrap_or_default();
                let files = disk.sessions.as_ref().map_or(0, sessions::Saved::files);
                if let Some(s) = disk.sessions {
                    sessions::restore(s);
                }
                tracing::info!(session_files = files, scans = disk.scans.len(), ms = t.elapsed().as_millis() as u64, "cleanup cache loaded");
                let prints = prints_of(&disk.scans);
                (disk.scans, prints)
            })
            .await
            .unwrap_or_default();
            *keeper() = Some(Keeper { file, unclaimed: scans, prints, read: 0, saved_at: None, due: false });
        })
        .await;
}

/// What the cache file kept of herdr session `session`'s scans (taken once).
pub(crate) fn claim(session: &str) -> Option<Facts> {
    keeper().as_mut()?.unclaimed.remove(session)
}

fn prints_of(scans: &BTreeMap<String, Facts>) -> BTreeMap<String, u64> {
    scans.iter().map(|(s, f)| (s.clone(), f.print())).collect()
}

/// A scan of herdr session `session` ended, having read `read` bytes of omp's session files. What
/// the scans know is saved when that is worth it (see the module's doc): now, or, when the last save
/// was less than [`SAVE_EVERY`] ago, once that long has passed.
pub(crate) fn scanned(session: &str, read: u64) {
    let print = super::scan::print(session);
    let wait = {
        let mut g = keeper();
        let Some(k) = g.as_mut() else { return };
        k.read += read;
        let saved = k.prints.get(session).copied().unwrap_or_default();
        if k.due || (print == saved && k.read < READ_WORTH) {
            return;
        }
        k.due = true;
        k.saved_at.map_or(Duration::ZERO, |t| SAVE_EVERY.saturating_sub(t.elapsed()))
    };
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        save().await;
    });
}

/// Writes the cache file: the host's session index and every herdr session's facts. Gathered at the
/// daemon's own priority (a page's request may wait for the same locks), then encoded and written
/// below the agents' work, which can take a while: one save at a time, so an older one never lands
/// after a newer one.
async fn save() {
    static SAVING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = SAVING.lock().await;
    let gathered = tokio::task::spawn_blocking(|| {
        let (file, mut scans, read) = {
            let mut g = keeper();
            let k = g.as_mut()?;
            k.due = false;
            k.saved_at = Some(Instant::now());
            (k.file.clone(), k.unclaimed.clone(), std::mem::take(&mut k.read))
        };
        scans.extend(super::scan::facts());
        let prints = prints_of(&scans);
        let now = now_ms();
        let disk = Disk {
            v: VERSION,
            sessions: sessions::saved(),
            scans: scans.into_iter().map(|(s, f)| (s, f.pruned(now))).collect(),
        };
        Some((file, disk, prints, read))
    });
    let Ok(Some((file, disk, prints, read))) = gathered.await else { return };
    let written = low::blocking(move || {
        let t = Instant::now();
        write(&file, &disk)
            .inspect(|bytes| tracing::debug!(file = %file.display(), bytes, ms = t.elapsed().as_millis() as u64, "cleanup cache saved"))
            .inspect_err(|e| tracing::warn!(file = %file.display(), "saving the cleanup cache: {e}"))
            .is_ok()
    });
    let written = written.await == Some(true);
    if let Some(k) = keeper().as_mut() {
        if written {
            k.prints = prints;
        } else {
            k.read += read;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::cleanup::rebuild::{FolderMemo, Measured, PrunedFolder};
    use std::collections::HashSet;

    fn pr(state: &str) -> CleanupPr {
        CleanupPr {
            number: 7,
            url: "https://github.com/o/r/pull/7".into(),
            title: "Fix".into(),
            state: state.into(),
            draft: false,
            closed_at: Some(5),
            forge: None,
        }
    }

    fn session_file(path: &Path, cwd: &str, worked_in: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let lines = [
            format!(r#"{{"type":"session","version":3,"id":"s1","timestamp":"2026-11-01T10:00:00.000Z","cwd":"{cwd}"}}"#),
            format!(
                r#"{{"type":"message","id":"e1","parentId":null,"timestamp":"2026-11-01T10:05:00.000Z","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"t1","name":"bash","arguments":{{"command":"ls","cwd":"{worked_in}"}}}}]}}}}"#
            ),
        ];
        std::fs::write(path, lines.join("\n") + "\n").unwrap();
    }

    /// A daemon restart keeps the session index, the sizes, the pull requests, the rebuildable
    /// folders and what a prune deleted: what was saved is what comes back, and the index needs no
    /// file read again.
    #[test]
    fn the_cache_file_round_trips() {
        let td = tempfile::tempdir().unwrap();
        let dir = td.path().join("sessions");
        session_file(&dir.join("-wt-a/2026-11-01T10-00-00-000Z_s1.jsonl"), "/wt/a", "/wt/b/src");
        let mut index = sessions::Index::default();
        index.refresh(&dir, None, &HashSet::new(), Duration::from_secs(10));
        let roots = [PathBuf::from("/wt/a"), PathBuf::from("/wt/b")];
        let worked = index.worked_in(&roots);
        assert!(worked.iter().all(|w| w.len() == 1), "{worked:?}");

        let fp = Fingerprint { dirs: 3, hash: u64::MAX - 1 };
        let wt = td.path().join("wt");
        std::fs::create_dir_all(wt.join("node_modules/a")).unwrap();
        let (_, tree) = super::super::tree::walk(&wt, super::super::size::Budget::new(u64::MAX, Duration::from_secs(10)), &mut Default::default());
        let tree = Blob(tree.unwrap().encode());
        let size = SizeMemo { bytes: 1 << 40, files: 9, partial: false, fingerprint: fp, measured_at: 1_000, at: 2_000, tree: Some(tree) };
        let record = crate::ops::git::WorktreeRecord { path: "/wt/b".into(), head: Some("f".repeat(40)), branch: Some("feat".into()), ..Default::default() };
        let signals = super::super::signals::Signals { head: record.head.clone(), branch: record.branch.clone(), ..Default::default() };
        let report = CleanupReport { scanned_at: Some(4_000), scanning: false, repos: Vec::new(), gh_error: None, owners: Some(Vec::new()), sessions_pending: None, background: None, stats: None, delete_all: false, prune: false };
        let facts = Facts {
            sizes: [("/wt/b".to_string(), size)].into(),
            prs: [
                ("/wt/b\0feat\0abc1234".to_string(), PrMemo { checked_at: 3_000, found: Ok(Some(pr("MERGED"))) }),
                ("/wt/a\0main\0def5678".to_string(), PrMemo { checked_at: 3_000, found: Ok(None) }),
                ("/wt/c\0x\0".to_string(), PrMemo { checked_at: 3_000, found: Err("gh timed out".into()) }),
            ]
            .into(),
            statuses: [("/wt/b".to_string(), StatusMemo { signals, at: 3_000, dirty: Some(2), unpushed: Some(1), files_at: Some(2_500), orphan: false, moved_at: Some(2_000) })].into(),
            repos: [("/r".to_string(), RepoMemo { stamp: Default::default(), records: vec![record], at: 3_000, common: Some("/r/.git".into()) })].into(),
            report: Some(report),
            rebuild: [(
                "/wt/b".to_string(),
                RebuildMemo {
                    tree: fp,
                    ignored_at: 3_000,
                    folders: vec![FolderMemo {
                        path: "web/node_modules".into(),
                        ino: 77,
                        fingerprint: fp,
                        ignored: true,
                        checkout: false,
                        rebuild: Some("bun install".into()),
                        measured: Some(Measured { bytes: 5 << 30, shared: 1 << 20, files: 900, partial: false }),
                        measured_at: 3_000,
                    }],
                },
            )]
            .into(),
            pruned: [("/wt/c".to_string(), PrunedMemo { at: 3_500, bytes: 7 << 30, folders: vec![PrunedFolder { path: "target".into(), rebuild: Some("cargo build".into()), bytes: 7 << 30 }], seen_at: 3_900 })].into(),
        };
        let file = file(&td.path().join("home"));
        let disk = Disk { v: VERSION, sessions: Some(index.to_saved()), scans: [("default".to_string(), facts.clone())].into() };
        write(&file, &disk).unwrap();

        let back = load(&file).expect("loads");
        assert_eq!(back.scans["default"], facts);
        let mut restored = sessions::Index::from_saved(back.sessions.unwrap());
        assert_eq!(restored.worked_in(&roots), worked);
        assert_eq!(restored.main_facts(), index.main_facts());
        restored.refresh(&dir, None, &HashSet::new(), Duration::ZERO);
        assert_eq!(restored.pending, 0, "every file is known as it was read: nothing to read again");
        assert_eq!(restored.worked_in(&roots), worked);
    }

    /// What counts as learned: another size, result or listing, and what holds for hours (a whole
    /// walk, a measurement). Not that a scan found everything as it was.
    #[test]
    fn a_confirmation_is_nothing_new() {
        let now = 1_800_000_000_000;
        let fp = |hash: u64| Fingerprint { dirs: 3, hash };
        let facts = |at: Millis| Facts {
            sizes: [("/wt/a".to_string(), SizeMemo { bytes: 9, files: 1, partial: false, fingerprint: fp(1), measured_at: now, at, tree: Some(Blob(vec![1])) })].into(),
            prs: [("/wt/a\0b\0h".to_string(), PrMemo { checked_at: at, found: Ok(Some(pr("OPEN"))) })].into(),
            statuses: [("/wt/a".to_string(), StatusMemo { signals: Default::default(), at, dirty: Some(0), unpushed: None, files_at: None, orphan: false, moved_at: None })].into(),
            repos: [("/r".to_string(), RepoMemo { stamp: Default::default(), records: Vec::new(), at, common: None })].into(),
            report: Some(CleanupReport { scanned_at: Some(at), scanning: false, repos: Vec::new(), gh_error: None, owners: None, sessions_pending: None, background: None, stats: None, delete_all: false, prune: false }),
            rebuild: [("/wt/a".to_string(), RebuildMemo { tree: fp(1), ignored_at: at, folders: vec![FolderMemo { path: "target".into(), measured_at: now, ..Default::default() }] })].into(),
            pruned: [("/wt/a".to_string(), PrunedMemo { at: now, bytes: 5, folders: Vec::new(), seen_at: at })].into(),
        };
        let known = facts(now).print();
        assert_eq!(facts(now + 1_800_000).print(), known, "the next scan confirmed all of it");
        assert_eq!(Facts::default().print(), 0, "a session with no worktree has nothing to save");
        let changes: [(&str, fn(&mut Facts)); 8] = [
            ("another size", |f| f.sizes.get_mut("/wt/a").unwrap().fingerprint.hash = 2),
            ("walked again", |f| f.sizes.get_mut("/wt/a").unwrap().measured_at += 1),
            ("merged", |f| f.prs.get_mut("/wt/a\0b\0h").unwrap().found = Ok(Some(pr("MERGED")))),
            ("changed files", |f| f.statuses.get_mut("/wt/a").unwrap().dirty = Some(1)),
            ("a new worktree", |f| f.repos.get_mut("/r").unwrap().records.push(Default::default())),
            ("measured again", |f| f.rebuild.get_mut("/wt/a").unwrap().folders[0].measured_at += 1),
            ("pruned", |f| f.pruned.get_mut("/wt/a").unwrap().at += 1),
            ("removed", |f| f.sizes.clear()),
        ];
        for (what, change) in changes {
            let mut f = facts(now);
            change(&mut f);
            assert_ne!(f.print(), known, "{what}");
        }
    }

    /// The daemon's way through it: the first scan opens the file (the session index becomes the
    /// host's), each scanner takes its herdr session's facts once. A scan that learned nothing
    /// writes nothing; the first that did saves at once (later ones wait for SAVE_EVERY): a
    /// scanner's facts as they are now, and those of a session that did not scan as the file had
    /// them. The only test that opens it (once per process).
    #[tokio::test]
    async fn a_daemon_opens_takes_and_saves_its_cache_file() {
        let td = tempfile::tempdir().unwrap();
        let home = td.path().join("home");
        let path = file(&home);
        let dir = td.path().join("sessions");
        session_file(&dir.join("-wt-a/2026-11-01T10-00-00-000Z_s1.jsonl"), "/wt/a", "/wt/b/src");
        let mut index = sessions::Index::default();
        index.refresh(&dir, None, &HashSet::new(), Duration::from_secs(10));
        let now = now_ms();
        let facts = |p: &str, bytes: u64| Facts {
            sizes: [(p.to_string(), SizeMemo { bytes, files: 1, partial: false, fingerprint: Fingerprint::default(), measured_at: now, at: now, tree: None })].into(),
            ..Default::default()
        };
        let scans = [("default".to_string(), facts("/wt/a", 1)), ("other".to_string(), facts("/wt/o", 2))].into();
        write(&path, &Disk { v: VERSION, sessions: Some(index.to_saved()), scans }).unwrap();

        open(&home).await;
        assert_eq!(sessions::saved().map(|s| s.files()), Some(1), "the session index is the host's");
        assert_eq!(claim("default"), Some(facts("/wt/a", 1)));
        assert_eq!(claim("default"), None, "taken once");
        let keeps = |f: fn(&Keeper) -> bool| keeper().as_ref().is_some_and(f);

        super::super::scan::hold("default", facts("/wt/a", 1));
        scanned("default", 1_000);
        assert!(keeps(|k| !k.due && k.saved_at.is_none()), "nothing learned: nothing to write");
        super::super::scan::hold("default", facts("/wt/a", 5));
        scanned("default", 0);
        let (known, deadline) = (facts("/wt/a", 5).print(), Instant::now() + Duration::from_secs(60));
        while keeper().as_ref().unwrap().prints["default"] != known {
            assert!(Instant::now() < deadline, "not saved");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let back = load(&path).unwrap();
        assert_eq!(back.scans["default"], facts("/wt/a", 5), "the scanner's facts, saved at once");
        assert_eq!(back.scans["other"], facts("/wt/o", 2), "a session that did not scan keeps the file's");
        assert_eq!(back.sessions.map(|s| s.files()), Some(1));
        scanned("default", READ_WORTH / 2);
        assert!(keeps(|k| !k.due), "all of it is in the file, and a restart reads that much again in no time");
        scanned("default", READ_WORTH / 2);
        assert!(keeps(|k| k.due && k.saved_at.is_some_and(|t| t.elapsed() < SAVE_EVERY)), "the next save waits for SAVE_EVERY");
    }

    #[test]
    fn other_versions_and_damaged_files_are_ignored() {
        let td = tempfile::tempdir().unwrap();
        let file = file(td.path());
        assert!(load(&file).is_none(), "no file yet");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        for bad in [r#"{"v":2,"sessions":{"dir":"/s","folders":[],"files":[]},"scans":{}}"#, r#"{"scans":{}}"#, r#"{"v":1,"scans":{"default":{"sizes":{"/wt":{"bytes":"#, "\0\0"] {
            std::fs::write(&file, bad).unwrap();
            assert!(load(&file).is_none(), "{bad}");
        }
        write(&file, &Disk { v: VERSION, ..Default::default() }).unwrap();
        assert!(load(&file).is_some());
    }

    /// A file 0.9.5 wrote (no trees, statuses, listings or report) still loads: its session index
    /// and sizes are kept, and those sizes are walked once to learn their folders.
    #[test]
    fn an_older_file_still_loads() {
        let td = tempfile::tempdir().unwrap();
        let file = file(td.path());
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let old = r#"{"v":1,"sessions":null,"scans":{"default":{"sizes":{"/wt/a":{"bytes":7,"files":1,"partial":false,"fingerprint":{"dirs":1,"hash":5},"measuredAt":1,"at":2}},"prs":{}}}}"#;
        std::fs::write(&file, old).unwrap();
        let back = load(&file).expect("loads");
        let f = &back.scans["default"];
        assert_eq!((f.sizes["/wt/a"].bytes, f.sizes["/wt/a"].tree.as_ref()), (7, None));
        assert!(f.statuses.is_empty() && f.repos.is_empty() && f.report.is_none());
    }

    #[test]
    fn what_nothing_used_for_two_weeks_is_dropped() {
        let fp = Fingerprint::default();
        let memo = |at: Millis| SizeMemo { bytes: 1, files: 1, partial: false, fingerprint: fp, measured_at: at, at, tree: None };
        let now = 100 * 86_400_000;
        let facts = Facts {
            sizes: [("/wt/gone".to_string(), memo(now - 15 * 86_400_000)), ("/wt/here".to_string(), memo(now - 86_400_000))].into(),
            prs: [("/wt/gone\0b\0h".to_string(), PrMemo { checked_at: now - 20 * 86_400_000, found: Ok(None) })].into(),
            statuses: [("/wt/gone".to_string(), StatusMemo { signals: Default::default(), at: now - 15 * 86_400_000, dirty: Some(0), unpushed: None, files_at: None, orphan: false, moved_at: None })].into(),
            ..Default::default()
        }
        .pruned(now);
        assert_eq!(facts.sizes.keys().collect::<Vec<_>>(), ["/wt/here"]);
        assert!(facts.prs.is_empty() && facts.statuses.is_empty());
    }

    /// Bench: what keeping a real session index across a restart costs (its saved form, the JSON
    /// file, loading it, the first refresh after), reading `TF_BENCH_SESSIONS` only; the file goes
    /// to a temp dir. Release build:
    /// `TF_BENCH_SESSIONS=$HOME/.omp/agent/sessions cargo test --release -p tf-hostd --lib cache_cost -- --ignored --nocapture`
    #[test]
    #[ignore = "bench"]
    fn cache_cost() {
        let Some(dir) = std::env::var_os("TF_BENCH_SESSIONS").map(PathBuf::from) else {
            eprintln!("TF_BENCH_SESSIONS is not set");
            return;
        };
        let home = crate::paths::home_dir();
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
        let mut index = sessions::Index::default();
        let t = Instant::now();
        index.refresh(&dir, Some(&home), &HashSet::new(), Duration::from_secs(3600));
        println!("cold refresh (no budget): {:.0} ms", ms(t));
        let td = tempfile::tempdir().unwrap();
        let path = file(td.path());
        let t = Instant::now();
        let disk = Disk { v: VERSION, sessions: Some(index.to_saved()), scans: BTreeMap::new() };
        let saved = ms(t);
        let t = Instant::now();
        let bytes = write(&path, &disk).unwrap();
        let wrote = ms(t);
        let t = Instant::now();
        let back = load(&path).unwrap();
        let loaded = ms(t);
        let t = Instant::now();
        let mut restored = sessions::Index::from_saved(back.sessions.unwrap());
        let rebuilt = ms(t);
        let t = Instant::now();
        restored.refresh(&dir, Some(&home), &HashSet::new(), Duration::from_secs(3600));
        println!(
            "saved form {saved:.0} ms, file {:.1} MB written in {wrote:.0} ms, loaded in {loaded:.0} ms, index rebuilt in {rebuilt:.0} ms; first refresh after: {:.0} ms ({} files left to read)",
            bytes as f64 / 1e6,
            ms(t),
            restored.pending
        );
    }
}
