//! Folders a prune set aside (architecture §3.17 "Prune"). Before a rebuildable folder is emptied
//! it is renamed in its own folder to a name of its own ([`name_for`]:
//! `.teleflock-pruning.target.18c2f0a91b3e`), recorded first in the ledger in tf-hostd's home
//! (`pruning.json`, written durably before the rename). A prune that stops midway (Stop, or
//! tf-hostd stopping, crashing or restarting) so never leaves a half-emptied folder under its own
//! name, where an install would take what is left for installed and a scan would offer it again:
//! the old name is free, and what is left waits under the new one, listed
//! (`CleanupPruneStatus.leftovers`) until removed (`cleanup.pruneLeftovers`). When tf-hostd starts,
//! the ledger is read and each entry checked; the ones still there are listed, the others dropped.
//!
//! **Never mistaken for the user's files.** Only the ledger's entries are leftovers, never a name:
//! each names the worktree (absolute, as `resolve_path` gives it), the folder's path and its
//! identity (`delete::id_of`), and is checked (reached from the worktree's folder without a link,
//! still that very folder) when tf-hostd starts and again right before anything in it is deleted
//! (`delete::finish`). A folder at such a name that is another one now is left alone and dropped
//! from the ledger. A new name is unique (the time and a counter), the rename never replaces
//! anything (`RENAME_NOREPLACE`), and the folder renamed must be the one checked, else it goes
//! back. The scans never look inside one, and a worktree's `git status` leaves out just that
//! untracked folder ([`Tomb::is_at`]): a folder only named like one is the user's, as is anything
//! git tracks under such a name.
//!
//! **Only what a prune writes.** An entry is read and kept only as a prune makes one ([`Tomb::valid`]):
//! its worktree an absolute, resolved path, its folder a plain path below it named as a rebuildable
//! folder (`rebuild::NAMES`), its name one [`name_for`] makes for that folder (one path part), an
//! identity. An entry whose worktree is not there when tf-hostd starts (deleted, or on a disk not
//! mounted yet) is kept, and listed once it is back.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tf_proto::{CleanupPruneLeftover, Millis};

use super::{delete, rebuild};
use crate::ops::fs::resolve_path;
use crate::util::now_ms;

/// What every name of a folder set aside starts with.
const PREFIX: &str = ".teleflock-pruning.";
/// The ledger, in tf-hostd's home.
const FILE: &str = "pruning.json";
const VERSION: u32 = 1;
/// How many hex digits end a name [`name_for`] makes: the time in nanoseconds (1 to 16) and a
/// counter (2).
const HEX_DIGITS: std::ops::RangeInclusive<usize> = 3..=18;

/// A name of its own for the folder `name`, set aside in its folder.
pub(crate) fn name_for(name: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64);
    format!("{PREFIX}{name}.{nanos:x}{:02x}", SEQ.fetch_add(1, Ordering::Relaxed) & 0xff)
}

/// `name` is one [`name_for`] makes for the folder `last`, exactly: the prefix, `last`, a dot and
/// lowercase hex digits; one path part, nothing else.
pub(crate) fn is_name_for(name: &str, last: &str) -> bool {
    name.strip_prefix(PREFIX)
        .and_then(|rest| rest.strip_prefix(last))
        .and_then(|rest| rest.strip_prefix('.'))
        .is_some_and(|hex| HEX_DIGITS.contains(&hex.len()) && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// One folder set aside and not deleted yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tomb {
    /// The worktree: absolute and resolved (`resolve_path`), as the plan named it when it was one
    /// already (git's own path, as the rows say it), else as resolved.
    pub worktree: String,
    /// The folder it was, below the worktree, `/`-separated.
    pub path: String,
    /// Its name now, in the same folder.
    pub name: String,
    /// Which folder it is (`delete::id_of`).
    pub id: String,
    /// When it was set aside.
    pub at: Millis,
    /// About what is left of it: what the plan said it took, less what went (written as it goes,
    /// every few seconds, and when its deletion ends).
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub rebuild: Option<String>,
}

impl Tomb {
    pub(crate) fn wire(&self) -> CleanupPruneLeftover {
        CleanupPruneLeftover { worktree: self.worktree.clone(), path: self.path.clone(), name: self.name.clone(), at: self.at, bytes: self.bytes, rebuild: self.rebuild.clone() }
    }

    /// The folder's path below the worktree, its components (`delete::plain`).
    pub(crate) fn parts(&self) -> Option<Vec<&str>> {
        delete::plain(&self.path)
    }

    /// An entry as only a prune writes one: its worktree an absolute path as `resolve_path` gives
    /// it, its folder a plain path below it whose last part is a rebuildable folder's name
    /// (`rebuild::NAMES`), the name it is set aside as one [`name_for`] makes for that folder, an
    /// identity.
    pub(crate) fn valid(&self) -> bool {
        let worktree = Path::new(&self.worktree);
        let resolved = worktree.is_absolute() && resolve_path(&self.worktree).is_ok_and(|r| r == worktree);
        let last = self.parts().and_then(|p| p.last().copied());
        resolved && last.is_some_and(|l| rebuild::NAMES.contains(&l) && is_name_for(&self.name, l)) && !self.id.is_empty() && self.id.len() <= 64
    }

    /// Where it waits now below its worktree, `/`-separated: its folder's folder, then its name.
    pub(crate) fn rel(&self) -> String {
        match self.path.rsplit_once('/') {
            Some((up, _)) => format!("{up}/{}", self.name),
            None => self.name.clone(),
        }
    }

    /// Where it waits now (for a quick look, never to delete anything: `delete::finish` reaches it).
    fn place(&self) -> PathBuf {
        Path::new(&self.worktree).join(self.rel())
    }

    /// Still there, as far as a quick look tells (the ledger is checked for real at the start).
    pub(crate) fn there(&self) -> bool {
        std::fs::symlink_metadata(self.place()).is_ok()
    }

    /// Its worktree is there: a checkout's `.git` at its top (a worktree deleted, or on a disk not
    /// mounted now, has none: whether the folder is still set aside can't be told then).
    fn worktree_there(&self) -> bool {
        std::fs::symlink_metadata(Path::new(&self.worktree).join(".git")).is_ok()
    }

    /// Still the folder it set aside, reached from its worktree's folder without a link
    /// (`delete::still_aside`, blocking): `None` when that can't be told now.
    fn still(&self) -> Option<bool> {
        delete::still_aside(Path::new(&self.worktree), &self.parts()?, &self.name, &self.id)
    }

    /// It waits at `rel` below its worktree (`/`-separated, as `git status` says it), still the
    /// folder it set aside there (blocking).
    pub(crate) fn is_at(&self, rel: &str) -> bool {
        self.rel() == rel && self.still() == Some(true)
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Disk {
    v: u32,
    #[serde(default)]
    aside: Vec<Tomb>,
}

#[derive(Debug, Default)]
struct Inner {
    /// `None`: kept in memory only (tests).
    file: Option<PathBuf>,
    tombs: Vec<Tomb>,
}

/// The folders set aside and not deleted yet: one ledger per daemon (`pruning.json` in its home).
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    inner: Mutex<Inner>,
}

impl Ledger {
    /// The ledger kept in `home` (blocking), as an earlier tf-hostd left it: an entry no prune
    /// writes ([`Tomb::valid`]) is dropped, never followed; each other one checked to still be the
    /// folder it set aside, reached from its worktree's folder without a link: one gone or another
    /// folder now is dropped, one that can't be told now (its worktree not there, deleted or on a
    /// disk not mounted yet; a folder that can't be read) kept. A file that can't be read is kept
    /// beside it (`pruning.json.bad-<ms>`), never silently lost.
    pub(crate) fn open(home: &Path) -> Ledger {
        let file = home.join(FILE);
        let disk = match std::fs::read(&file) {
            Ok(bytes) => match serde_json::from_slice::<Disk>(&bytes) {
                Ok(d) if d.v == VERSION => d,
                _ => {
                    let bad = file.with_file_name(format!("{FILE}.bad-{}", now_ms()));
                    tracing::warn!(file = %file.display(), kept = %bad.display(), "cleanup prune: the record of folders set aside can't be read");
                    let _ = std::fs::rename(&file, &bad);
                    Disk::default()
                }
            },
            Err(_) => Disk::default(),
        };
        let before = disk.aside.len();
        let mut waiting = Vec::new();
        let tombs: Vec<Tomb> = disk
            .aside
            .into_iter()
            .filter(|t| {
                if !t.valid() {
                    tracing::warn!(worktree = %t.worktree, path = %t.path, name = %t.name, "cleanup prune: dropped a record of a folder set aside that no prune writes");
                    return false;
                }
                if !t.worktree_there() {
                    waiting.push(format!("{}/{} ({})", t.worktree, t.path, t.name));
                    return true;
                }
                t.still() != Some(false)
            })
            .collect();
        let left: Vec<String> = tombs.iter().map(|t| format!("{}/{} ({})", t.worktree, t.path, t.name)).filter(|t| !waiting.contains(t)).collect();
        if !left.is_empty() {
            tracing::info!(left = left.len(), "cleanup prune: an earlier prune stopped midway and left {}", left.join(", "));
        }
        if !waiting.is_empty() {
            tracing::info!(waiting = waiting.len(), "cleanup prune: kept, until their worktree is back (deleted, or on a disk not mounted now), the records of {}", waiting.join(", "));
        }
        let ledger = Ledger { inner: Mutex::new(Inner { file: Some(file), tombs }) };
        if ledger.list().len() != before {
            ledger.save(&ledger.lock());
        }
        ledger
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records a folder about to be set aside, on disk before it returns (blocking); `Err` when it
    /// can't be written, or is no entry a prune writes ([`Tomb::valid`]), and nothing is recorded.
    pub(crate) fn add(&self, t: Tomb) -> std::io::Result<()> {
        if !t.valid() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("{}/{} ({}) is no folder a prune sets aside", t.worktree, t.path, t.name)));
        }
        let mut g = self.lock();
        g.tombs.push(t);
        if let Err(e) = write(&g) {
            g.tombs.pop();
            return Err(e);
        }
        Ok(())
    }

    /// Drops the entry of the folder set aside as `name` in `worktree` (blocking).
    pub(crate) fn remove(&self, worktree: &str, name: &str) {
        let mut g = self.lock();
        let before = g.tombs.len();
        g.tombs.retain(|t| !(t.name == name && t.worktree == worktree));
        if g.tombs.len() != before {
            self.save(&g);
        }
    }

    /// Keeps the entry of the folder set aside as `name` in `worktree` at `bytes`, what is left of
    /// it (blocking).
    pub(crate) fn left(&self, worktree: &str, name: &str, bytes: u64) {
        let mut g = self.lock();
        let Some(t) = g.tombs.iter_mut().find(|t| t.name == name && t.worktree == worktree) else { return };
        if t.bytes != bytes {
            t.bytes = bytes;
            self.save(&g);
        }
    }

    pub(crate) fn list(&self) -> Vec<Tomb> {
        self.lock().tombs.clone()
    }

    /// The entries of the worktree at `worktree` (as `resolve_path` gives it).
    pub(crate) fn of(&self, worktree: &Path) -> Vec<Tomb> {
        self.lock().tombs.iter().filter(|t| Path::new(&t.worktree) == worktree).cloned().collect()
    }

    fn save(&self, g: &Inner) {
        if let Err(e) = write(g) {
            tracing::warn!("cleanup prune: saving the record of folders set aside: {e}");
        }
    }
}

fn write(g: &Inner) -> std::io::Result<()> {
    let Some(file) = &g.file else { return Ok(()) };
    let bytes = serde_json::to_vec_pretty(&Disk { v: VERSION, aside: g.tombs.clone() })?;
    crate::paths::write_atomic(file, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tomb(worktree: &Path, path: &str, name: &str, id: &str) -> Tomb {
        Tomb { worktree: worktree.display().to_string(), path: path.into(), name: name.into(), id: id.into(), at: 1, bytes: 9, rebuild: Some("bun install".into()) }
    }

    fn id(p: &Path) -> String {
        delete::id_of(p, &std::fs::symlink_metadata(p).unwrap()).unwrap()
    }

    /// When tf-hostd starts, the ledger lists only folders that are still the ones set aside: one
    /// deleted since, or replaced by another folder under its name, is dropped (and that folder
    /// never touched); a folder with such a name that no entry names is no leftover. A damaged
    /// ledger is kept beside it.
    #[test]
    fn only_what_the_ledger_names_and_is_still_there_is_left() {
        let td = tempfile::tempdir().unwrap();
        let (home, wt) = (td.path().join("home"), td.path().join("wt"));
        std::fs::create_dir_all(&home).unwrap();
        let kept = wt.join("web").join(name_for("node_modules"));
        let replaced = wt.join(name_for("target"));
        let gone = wt.join(name_for(".venv"));
        let stranger = wt.join(name_for("dist"));
        for d in [&kept, &replaced, &gone, &stranger] {
            std::fs::create_dir_all(d.join("x")).unwrap();
        }
        // A linked worktree's `.git` file: the worktree is there.
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere/.git/worktrees/wt\n").unwrap();
        let ledger = Ledger::open(&home);
        assert!(ledger.list().is_empty(), "no ledger yet");
        let name = |p: &Path| p.file_name().unwrap().to_string_lossy().into_owned();
        ledger.add(tomb(&wt, "web/node_modules", &name(&kept), &id(&kept))).unwrap();
        ledger.add(tomb(&wt, "target", &name(&replaced), &id(&replaced))).unwrap();
        ledger.add(tomb(&wt, ".venv", &name(&gone), &id(&gone))).unwrap();
        std::fs::rename(&replaced, td.path().join("moved")).unwrap();
        std::fs::create_dir_all(replaced.join("mine")).unwrap();
        std::fs::remove_dir_all(&gone).unwrap();

        let again = Ledger::open(&home);
        let left: Vec<String> = again.list().iter().map(|t| t.path.clone()).collect();
        assert_eq!(left, ["web/node_modules"]);
        assert!(again.list()[0].there());
        assert!(replaced.join("mine").exists() && stranger.join("x").exists(), "never touched");
        assert_eq!(Ledger::open(&home).list().len(), 1, "the dropped entries are gone from the file too");
        again.remove(&wt.display().to_string(), &name(&kept));
        assert!(Ledger::open(&home).list().is_empty());

        std::fs::write(home.join(FILE), "{ not json").unwrap();
        assert!(Ledger::open(&home).list().is_empty());
        let bad = std::fs::read_dir(&home).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("pruning.json.bad-"));
        assert!(bad, "the damaged ledger is kept beside it");
    }

    /// The ledger holds only entries a prune writes: one whose name has more than one path part,
    /// is another folder's or no name a prune makes, whose folder is no plain path below the
    /// worktree or no rebuildable folder, or whose worktree is relative or unresolved, is dropped
    /// when tf-hostd starts and never recorded. An entry whose worktree is not there (its disk not
    /// mounted yet) is kept, unlisted, and listed once its worktree is back.
    #[test]
    fn only_entries_a_prune_writes_are_kept_and_one_whose_worktree_is_away_waits() {
        let td = tempfile::tempdir().unwrap();
        let (home, wt, away) = (td.path().join("home"), td.path().join("disk/wt"), td.path().join("unmounted"));
        std::fs::create_dir_all(&home).unwrap();
        let aside = wt.join(name_for("target"));
        std::fs::create_dir_all(aside.join("debug")).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere/.git/worktrees/wt\n").unwrap();
        let name = aside.file_name().unwrap().to_string_lossy().into_owned();
        let good = tomb(&wt, "target", &name, &id(&aside));
        let with = |f: &dyn Fn(&mut Tomb)| {
            let mut t = good.clone();
            f(&mut t);
            t
        };
        let bad = [
            with(&|t| t.name = format!("{name}/../../outside")),
            with(&|t| t.name = "../outside".into()),
            with(&|t| t.name = name_for("dist")),
            with(&|t| t.name = name.to_uppercase()),
            with(&|t| t.name = ".teleflock-pruning.target.ab".into()),
            with(&|t| (t.path, t.name) = ("data".into(), name_for("data"))),
            with(&|t| t.path = "../target".into()),
            with(&|t| t.path = ".hg/target".into()),
            with(&|t| t.worktree = "wt".into()),
            with(&|t| t.worktree = "~/wt".into()),
            with(&|t| t.worktree = format!("{}/../wt", wt.display())),
            with(&|t| t.id = String::new()),
        ];
        let ledger = Ledger::open(&home);
        for t in &bad {
            assert!(!t.valid() && ledger.add(t.clone()).is_err(), "never recorded: {t:?}");
        }
        assert!(good.valid());
        let disk = Disk { v: VERSION, aside: bad.iter().cloned().chain([good.clone()]).collect() };
        std::fs::write(home.join(FILE), serde_json::to_vec(&disk).unwrap()).unwrap();
        assert_eq!(Ledger::open(&home).list(), std::slice::from_ref(&good), "only the entry a prune writes");

        // Its disk not mounted: the worktree is not there, and its entry waits.
        std::fs::rename(td.path().join("disk"), &away).unwrap();
        let waiting = Ledger::open(&home);
        assert_eq!(waiting.list(), std::slice::from_ref(&good), "kept while its worktree is away");
        assert!(!waiting.list()[0].there(), "not listed meanwhile");
        std::fs::rename(&away, td.path().join("disk")).unwrap();
        let back = Ledger::open(&home);
        assert!(back.list() == std::slice::from_ref(&good) && back.list()[0].there(), "listed once its worktree is back");
        assert_eq!(back.of(&wt), std::slice::from_ref(&good));
        assert!(back.of(&td.path().join("other")).is_empty());
        assert_eq!(good.rel(), name);
        assert!(good.is_at(&name) && !good.is_at("target"));
    }

    /// Names are unique, say what they were, and only a name [`name_for`] makes for a folder is one
    /// for it: one path part, its own folder's, lowercase hex.
    #[test]
    fn names_of_their_own() {
        let a = name_for("node_modules");
        assert!(a.starts_with(".teleflock-pruning.node_modules.") && is_name_for(&a, "node_modules"));
        assert_ne!(a, name_for("node_modules"));
        assert!(is_name_for(&name_for(".venv"), ".venv"));
        assert!(!is_name_for(&a, "node") && !is_name_for(&a, "dist"), "another folder's");
        let long = format!(".teleflock-pruning.node_modules.{}", "a".repeat(19));
        for bad in [
            "node_modules",
            ".teleflock-pruning.node_modules",
            ".teleflock-pruning.node_modules.",
            ".teleflock-pruning.node_modules.ab",
            ".teleflock-pruning.node_modules.ABC",
            ".teleflock-pruning.node_modules.abc/../x",
            ".teleflock-pruning.node_modules.abc.def",
            long.as_str(),
        ] {
            assert!(!is_name_for(bad, "node_modules"), "{bad}");
        }
    }
}
