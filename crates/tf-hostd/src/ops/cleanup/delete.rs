//! Deleting one rebuildable folder of a worktree (architecture §3.17 "Prune"), robust to what
//! changes under it.
//!
//! **Reached safely.** The folder is opened component by component from the worktree's folder,
//! never through a link: Unix `openat` with `O_NOFOLLOW`, every step's identity read from the open
//! folder itself; Windows each step opened relative to its parent's handle as it is (`NtOpenFile`
//! with `FILE_OPEN_REPARSE_POINT` and `OBJ_DONT_REPARSE`: a junction or symlink opens as the link
//! itself), what it is read from that handle. Every step is on the worktree's file system and
//! mount (Linux also tells a bind mount of the same file system by its mount id, `statx`
//! `STATX_MNT_ID`), none is a nested checkout (a `.git`, a `.hg`, …, `rebuild::CHECKOUTS`, in it),
//! and the last one must be the folder the plan named ([`id_of`]). Else nothing is deleted: it is
//! a link now, a disk is mounted on it, it is a checkout or holds its build system's configuration
//! (`rebuild::CONFIGURED`), or it was replaced since.
//!
//! **Set aside first** (`aside.rs`). The folder is then renamed in its own folder to a name of its
//! own, recorded in the ledger before the rename ([`Aside`]), and must still be the folder opened
//! once renamed (Unix: another entry swapped in at its name goes back and nothing is deleted;
//! Windows renames the folder through its own handle). Emptied, it goes. Stopped midway (Stop,
//! looked at every [`STOP_EVERY`] entries, or tf-hostd stopping) what is left waits under that
//! name, its old name free, until removed ([`finish`]). Something in it that stays (a disk, a
//! checkout, a file that can't go) goes back to its own name with the folders holding it. A
//! folder that can't be recorded or renamed (Windows: a file in it open elsewhere) is emptied
//! where it is.
//!
//! **Emptied safely.** Everything below is deleted through open folders (Unix `unlinkat` relative
//! to the folder's own descriptor; Windows through each entry's own handle, opened relative to its
//! folder's and deleted with POSIX semantics where the file system has them), so a folder swapped
//! for a link halfway can't lead outside: a link (a symlink, a junction) is deleted as a link,
//! never followed. A folder on another file system or mount (a disk mounted inside, a bind mount,
//! a volume mounted on a Windows folder) is never entered or deleted, nor is a checkout (a folder
//! with a `.git` folder or file in it: a clone, a linked worktree, a submodule; another system's
//! `.hg`, `.svn`, …: whose work may be nowhere else), nor a build tree configured near the folder's
//! top (`build/<preset>/CMakeCache.txt`, `rebuild::CONFIGURED_DEPTH`: its configure options); each
//! stays with the folders holding it (`left`). An entry that can't go (permissions, in use on
//! Windows, a folder that changed under the walk) is counted, the rest goes on. Folders nested
//! deeper than [`MAX_DEPTH`] stay (open descriptors).
//!
//! **Counted** as it goes: what deleting freed (a file's blocks once its last link inside the
//! folder went; Windows: file lengths), and how many entries stayed with the first reason.

use std::path::{Component, Path};
use std::sync::OnceLock;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use super::aside;
use super::rebuild::{self, CHECKOUTS, CONFIGURED, CONFIGURED_DEPTH};

/// Folders deeper than this below the deleted one stay (each level holds an open descriptor).
const MAX_DEPTH: u32 = 256;
/// Entries deleted between two looks at Stop (and a lab's pause).
const STOP_EVERY: u32 = 64;

/// Labs: a pause every [`STOP_EVERY`] entries deleted ([`set_pause`]).
static PAUSE: OnceLock<Duration> = OnceLock::new();

/// Labs (`prune::open`, never the real home): a pause every [`STOP_EVERY`] entries deleted, so a
/// lab can stop or restart tf-hostd midway through a folder. Whether it was set now.
pub(crate) fn set_pause(d: Duration) -> bool {
    PAUSE.set(d).is_ok()
}

/// Keeps the ledger of the folders set aside (`aside.rs`) as a deletion goes.
pub(crate) trait Aside {
    /// The folder with identity `id` is about to be set aside as `name`: recorded before the
    /// rename, on disk. `Err`: it can't be recorded, and the folder is emptied where it is.
    fn record(&mut self, name: &str, id: &str) -> std::io::Result<()>;
    /// The folder set aside as `name` is gone, back at its own name, or not that folder any more.
    fn forget(&mut self, name: &str);
}

/// What deleting a folder did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Deleted {
    pub freed: u64,
    /// Entries that stayed (the folders holding them stay too).
    pub left: u32,
    /// Why the first of them stayed.
    pub note: Option<String>,
    /// Stopped midway (Stop): what is left waits set aside (`aside`), or where it was when it
    /// could not be set aside.
    pub stopped: bool,
    /// The name what is left of it waits under, set aside, until removed ([`finish`]): stopped, or
    /// something in it stayed and its own name was taken meanwhile.
    pub aside: Option<String>,
}

impl Deleted {
    fn left(&mut self, why: impl FnOnce() -> String) {
        self.left = self.left.saturating_add(1);
        if self.note.is_none() {
            self.note = Some(why());
        }
    }
}

/// Why a folder was left as it was, before anything in it was deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Refused {
    /// It is not there (any more).
    Gone,
    /// It is a link, no folder, on another file system, a checkout, or another folder now.
    Changed(String),
}

/// A checkout's own folder or file by name (`rebuild::CHECKOUTS`: a repository's `.git` folder, a
/// linked checkout's `.git` file, `.hg`, `.svn`, …, in any case: macOS and Windows file systems
/// don't tell `.GIT` from `.git`), and Windows' short name for one starting with a dot (`GIT~1`,
/// `HG~1`).
fn is_checkout(name: &str) -> bool {
    let short = |base: &str| {
        let base = &base.as_bytes()[..base.len().min(6)];
        name.len() == base.len() + 2 && name.as_bytes()[..base.len()].eq_ignore_ascii_case(base) && &name.as_bytes()[base.len()..] == b"~1"
    };
    rebuild::checkout_of(name.as_bytes()).is_some() || CHECKOUTS.iter().filter_map(|(mark, _)| mark.strip_prefix('.')).any(short)
}

/// The plain components of a folder's path below a worktree (`target`, `web/node_modules`):
/// `None` for anything else (absolute, `..`, `.`, empty, a checkout's own folder on the way:
/// `.git`, `.hg`, …; on Windows a `:`, which names a file's stream there).
pub(crate) fn plain(rel: &str) -> Option<Vec<&str>> {
    let parts: Vec<&str> = rel.split('/').collect();
    let ok = !rel.is_empty()
        && parts.iter().all(|p| {
            !p.is_empty() && *p != "." && *p != ".." && !p.contains('\\') && !(cfg!(windows) && p.contains(':')) && !is_checkout(p) && Path::new(p).components().all(|c| matches!(c, Component::Normal(_)))
        });
    ok.then_some(parts)
}

/// `name` is one a prune sets the folder `rel` ends in aside as (`aside::name_for`): one path part,
/// nothing else (a ledger entry names it, and the folder is reached and deleted by it).
fn set_aside_as(rel: &[&str], name: &str) -> bool {
    rel.last().is_some_and(|last| aside::is_name_for(name, last))
}

/// Which folder `path` is (`meta`: its metadata, not followed), as a plan names it and a prune
/// checks it right before deleting: `dev:ino`; Windows the volume's serial number and the file id,
/// read from the folder opened as it is (creation times can be set, and NTFS hands a folder made
/// again under the same name the old one's). `None` when it can't be read, or (Windows) it is a
/// link.
#[cfg(unix)]
pub(crate) fn id_of(_path: &Path, meta: &std::fs::Metadata) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    Some(format!("{}:{}", meta.dev(), meta.ino()))
}

#[cfg(windows)]
pub(crate) fn id_of(path: &Path, _meta: &std::fs::Metadata) -> Option<String> {
    platform::id_of(path)
}

/// Deletes the folder `rel` (its plain components, [`plain`]) of the worktree at `root` if it is
/// still the one with identity `id` ([`id_of`]): set aside first (recorded through `aside`), then
/// emptied until done or `stop` is set, reporting the bytes freed so far to `progress` (blocking).
pub(crate) fn delete(root: &Path, rel: &[&str], id: &str, aside: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
    platform::delete(root, rel, id, aside, stop, progress)
}

/// Deletes what is left of the folder `rel` of the worktree at `root`, set aside as `name` in its
/// folder, if it is still the folder with identity `id` that was set aside (blocking). What stays
/// in it goes back to its own name when that is free. A `name` no prune sets that folder aside as
/// is refused before anything is opened.
pub(crate) fn finish(root: &Path, rel: &[&str], name: &str, id: &str, aside: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
    if !set_aside_as(rel, name) {
        return Err(Refused::Changed(format!("{name} is no name a prune sets a folder aside as")));
    }
    platform::finish(root, rel, name, id, aside, stop, progress)
}

/// The folder `rel` of the worktree at `root` set aside as `name` is still there and the folder
/// with identity `id` (blocking): `Some(false)` when it is gone or another folder (or `name` is no
/// name a prune sets it aside as), `None` when it can't be told now (a folder on the way that
/// can't be read).
pub(crate) fn still_aside(root: &Path, rel: &[&str], name: &str, id: &str) -> Option<bool> {
    if !set_aside_as(rel, name) {
        return Some(false);
    }
    platform::still_aside(root, rel, name, id)
}

/// After every [`STOP_EVERY`] entries: a lab's pause, then whether to stop.
fn should_stop(stop: &AtomicBool) -> bool {
    if let Some(p) = PAUSE.get() {
        std::thread::sleep(*p);
    }
    stop.load(std::sync::atomic::Ordering::Relaxed)
}

#[cfg(unix)]
mod platform {
    use std::collections::HashMap;
    use std::ffi::{CStr, CString, OsStr};
    use std::os::fd::OwnedFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::AtomicBool;

    use rustix::fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags, RenameFlags, Stat, fstat, openat, renameat, renameat_with, statat, unlinkat};
    use rustix::io::Errno;

    use super::{Aside, CHECKOUTS, CONFIGURED, CONFIGURED_DEPTH, Deleted, MAX_DEPTH, Refused, STOP_EVERY, aside, rebuild, should_stop};

    const DIR: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);

    /// What the walk needs of an entry (not followed) or an open folder.
    #[derive(Debug, Clone, Copy)]
    struct Info {
        dev: u64,
        ino: u64,
        dir: bool,
        nlink: u64,
        /// Its allocated blocks, in bytes.
        bytes: u64,
        /// The mount it is on, where Linux says (`statx` `STATX_MNT_ID`, 5.8 and later): a bind
        /// mount of the worktree's own file system has its device but a mount of its own.
        mnt: Option<u64>,
    }

    impl Info {
        fn of(st: &Stat) -> Info {
            Info {
                dev: st.st_dev as u64,
                ino: st.st_ino as u64,
                dir: FileType::from_raw_mode(st.st_mode as _) == FileType::Directory,
                nlink: st.st_nlink as u64,
                bytes: (st.st_blocks as u64).saturating_mul(512),
                mnt: None,
            }
        }

        /// On the mount `fs` is on (where both are known) and, a folder, on its file system. A
        /// file's device is not compared: overlayfs gives a file the device of the layer holding it.
        fn on(&self, fs: &Info) -> bool {
            (self.mnt.is_none() || fs.mnt.is_none() || self.mnt == fs.mnt) && (!self.dir || self.dev == fs.dev)
        }

        fn same(&self, other: &Info) -> bool {
            (self.dev, self.ino, self.mnt) == (other.dev, other.ino, other.mnt)
        }
    }

    /// `name` in the open folder `dir`, not followed (nor an automount triggered), or `dir`
    /// itself (`None`).
    fn info(dir: &OwnedFd, name: Option<&CStr>) -> Result<Info, Errno> {
        #[cfg(target_os = "linux")]
        {
            use rustix::fs::{StatxFlags, makedev, statx};
            let (path, flags) = match name {
                Some(n) => (n, AtFlags::SYMLINK_NOFOLLOW | AtFlags::NO_AUTOMOUNT),
                None => (c"", AtFlags::EMPTY_PATH),
            };
            match statx(dir, path, flags, StatxFlags::BASIC_STATS | StatxFlags::MNT_ID) {
                Ok(x) => {
                    return Ok(Info {
                        dev: makedev(x.stx_dev_major, x.stx_dev_minor),
                        ino: x.stx_ino,
                        dir: FileType::from_raw_mode(x.stx_mode.into()) == FileType::Directory,
                        nlink: x.stx_nlink.into(),
                        bytes: x.stx_blocks.saturating_mul(512),
                        mnt: (x.stx_mask & StatxFlags::MNT_ID.bits() != 0).then_some(x.stx_mnt_id),
                    });
                }
                // No statx (Linux before 4.11): the device alone.
                Err(Errno::NOSYS) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(Info::of(&match name {
            Some(n) => statat(dir, n, AtFlags::SYMLINK_NOFOLLOW)?,
            None => fstat(dir)?,
        }))
    }

    /// The checkout the open folder `dir` is (`rebuild::CHECKOUTS` in it: a repository's `.git`
    /// folder, a linked checkout's `.git` file, a `.hg`, …): its mark and its system. One that
    /// can't be looked at counts.
    fn checkout_in(dir: &OwnedFd) -> Option<(&'static str, &'static str)> {
        CHECKOUTS.iter().find(|(mark, _)| !matches!(statat(dir, *mark, AtFlags::SYMLINK_NOFOLLOW), Err(Errno::NOENT))).copied()
    }

    /// The build system's configuration the open folder `dir` holds at its top
    /// (`rebuild::CONFIGURED`), as it is said; one that can't be looked at counts.
    fn configured(dir: &OwnedFd) -> Option<String> {
        CONFIGURED.iter().find(|(file, _)| !matches!(statat(dir, *file, AtFlags::SYMLINK_NOFOLLOW), Err(Errno::NOENT))).map(|(file, system)| rebuild::configuration(system, "", file))
    }

    /// The running count: what went, and the links seen of files with several.
    struct Count<'a> {
        out: Deleted,
        links: HashMap<(u64, u64), u64>,
        progress: &'a mut dyn FnMut(u64),
        stop: &'a AtomicBool,
        since: u32,
    }

    impl<'a> Count<'a> {
        fn new(progress: &'a mut dyn FnMut(u64), stop: &'a AtomicBool) -> Count<'a> {
            Count { out: Deleted::default(), links: HashMap::new(), progress, stop, since: 0 }
        }

        /// The count as it ended, its progress said.
        fn end(self) -> Deleted {
            (self.progress)(self.out.freed);
            self.out
        }
        fn file(&mut self, i: &Info) {
            if i.nlink <= 1 {
                self.out.freed += i.bytes;
            } else {
                let seen = self.links.entry((i.dev, i.ino)).or_insert(0);
                *seen += 1;
                // The blocks go with the last link (`i` was read before this unlink).
                if *seen >= i.nlink {
                    self.out.freed += i.bytes;
                }
            }
            self.tick();
        }

        fn dir(&mut self, i: &Info) {
            self.out.freed += i.bytes;
            self.tick();
        }

        fn tick(&mut self) {
            self.since += 1;
            if self.since.is_multiple_of(STOP_EVERY) && should_stop(self.stop) {
                self.out.stopped = true;
            }
            if self.since >= 512 {
                self.since = 0;
                (self.progress)(self.out.freed);
            }
        }
    }

    fn id_text(st: &Info) -> String {
        format!("{}:{}", st.dev, st.ino)
    }

    /// The entry `name` in the open folder `dir`, not followed.
    fn entry(dir: &OwnedFd, name: &str) -> Option<Info> {
        info(dir, Some(CString::new(name).ok()?.as_c_str())).ok()
    }

    /// The worktree's folder's file system and mount, and the folder holding `rel`'s last
    /// component (that component too), reached step by step without a link, on that file system
    /// and mount, through no nested checkout.
    fn open_parent<'r>(root: &Path, rel: &[&'r str]) -> Result<(OwnedFd, Info, &'r str), Refused> {
        let root_fd = openat(CWD, root, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty()).map_err(|e| match e {
            Errno::NOENT | Errno::NOTDIR => Refused::Gone,
            e => Refused::Changed(format!("its worktree can't be opened ({e})")),
        })?;
        let fs = info(&root_fd, None).map_err(|e| Refused::Changed(format!("its worktree can't be read ({e})")))?;
        let mut parent = root_fd;
        let (last, way) = rel.split_last().ok_or_else(|| Refused::Changed("it is no folder below the worktree".to_string()))?;
        for part in way {
            let fd = open_step(&parent, part, &fs)?;
            // Never inside a nested checkout: its work and its ignore rules are its own.
            if let Some((mark, system)) = checkout_in(&fd) {
                return Err(Refused::Changed(format!("{part} is a {system} checkout (a {mark} in it)")));
            }
            parent = fd;
        }
        Ok((parent, fs, last))
    }

    pub(super) fn delete(root: &Path, rel: &[&str], id: &str, aside: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
        let changed = |why: &str| Refused::Changed(why.to_string());
        let (parent, fs, last) = open_parent(root, rel)?;
        let fd = open_step(&parent, last, &fs)?;
        let st = info(&fd, None).map_err(|e| Refused::Changed(format!("it can't be read ({e})")))?;
        if id_text(&st) != id {
            return Err(changed("it was replaced since the preview (another folder is there now)"));
        }
        if let Some((mark, system)) = checkout_in(&fd) {
            return Err(Refused::Changed(format!("it is a {system} checkout now (a {mark} in it)")));
        }
        if let Some(what) = configured(&fd) {
            return Err(Refused::Changed(format!("it holds {what} now")));
        }
        let set = set_aside(&parent, last, &st, id, aside)?;
        let mut count = Count::new(progress, stop);
        empty(&fd, &fs, &mut count, 0, true, last);
        drop(fd);
        Ok(settle(&parent, &st, set.as_deref(), last, count, aside))
    }

    pub(super) fn finish(root: &Path, rel: &[&str], name: &str, id: &str, aside: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
        let reached = open_parent(root, rel).and_then(|(parent, fs, last)| Ok((open_step(&parent, name, &fs)?, parent, fs, last)));
        let (fd, parent, fs, last) = match reached {
            Ok(r) => r,
            Err(Refused::Gone) => {
                aside.forget(name);
                return Err(Refused::Gone);
            }
            Err(e) => return Err(e),
        };
        let st = info(&fd, None).map_err(|e| Refused::Changed(format!("it can't be read ({e})")))?;
        if id_text(&st) != id {
            aside.forget(name);
            return Err(Refused::Changed("it is not the folder the prune set aside (another one is there now)".to_string()));
        }
        if let Some((mark, system)) = checkout_in(&fd) {
            return Err(Refused::Changed(format!("it is a {system} checkout now (a {mark} in it)")));
        }
        let mut count = Count::new(progress, stop);
        empty(&fd, &fs, &mut count, 0, true, last);
        drop(fd);
        Ok(settle(&parent, &st, Some(name), last, count, aside))
    }

    pub(super) fn still_aside(root: &Path, rel: &[&str], name: &str, id: &str) -> Option<bool> {
        let (parent, fs, _) = match open_parent(root, rel) {
            Ok(p) => p,
            Err(Refused::Gone) => return Some(false),
            Err(Refused::Changed(_)) => return None,
        };
        match open_step(&parent, name, &fs) {
            Ok(fd) => info(&fd, None).ok().map(|st| id_text(&st) == id),
            Err(Refused::Gone) => Some(false),
            Err(Refused::Changed(_)) => None,
        }
    }

    /// Renames `from` in `parent` to `to`, never over another entry (`RENAME_NOREPLACE`; a file
    /// system without it: `to` checked free first).
    fn rename_new(parent: &OwnedFd, from: &str, to: &str) -> Result<(), Errno> {
        match renameat_with(parent, from, parent, to, RenameFlags::NOREPLACE) {
            Err(Errno::INVAL) => match statat(parent, to, AtFlags::SYMLINK_NOFOLLOW) {
                Err(Errno::NOENT) => renameat(parent, from, parent, to),
                _ => Err(Errno::EXIST),
            },
            r => r,
        }
    }

    /// Sets the folder `st`, named `last` in `parent`, aside under a name of its own, recorded
    /// first: that name, or `None` when it is emptied where it is (it can't be recorded or
    /// renamed). The entry renamed must be the folder opened: another one swapped in at `last`
    /// meanwhile goes back, and nothing is deleted.
    fn set_aside(parent: &OwnedFd, last: &str, st: &Info, id: &str, book: &mut dyn Aside) -> Result<Option<String>, Refused> {
        let name = aside::name_for(last);
        if let Err(e) = book.record(&name, id) {
            tracing::warn!("cleanup prune: {last} is deleted where it is, its new name can't be recorded: {e}");
            return Ok(None);
        }
        if let Err(e) = rename_new(parent, last, &name) {
            tracing::info!("cleanup prune: {last} is deleted where it is, it can't be renamed: {e}");
            book.forget(&name);
            return Ok(None);
        }
        if entry(parent, &name).is_some_and(|now| now.same(st)) {
            return Ok(Some(name));
        }
        // Not the folder checked: whatever it is goes back to its name, untouched.
        let _ = rename_new(parent, &name, last);
        book.forget(&name);
        Err(Refused::Changed("it was replaced since the preview (another folder is there now)".to_string()))
    }

    /// The folder `st`, emptied as far as it went, named `set` in `parent` when set aside, else
    /// still `home` (its own name): deleted when nothing in it stayed. Set aside, it goes back to
    /// its own name when something in it stayed (a disk, a checkout, a file that couldn't go,
    /// something made in it meanwhile), unless the deletion was stopped: what is left of it then
    /// waits set aside until removed, as it does when its own name was taken meanwhile.
    fn settle(parent: &OwnedFd, st: &Info, set: Option<&str>, home: &str, mut count: Count<'_>, book: &mut dyn Aside) -> Deleted {
        let now = set.unwrap_or(home);
        if !count.out.stopped && count.out.left == 0 {
            match unlinkat(parent, now, AtFlags::REMOVEDIR) {
                // Gone, or (`NOENT`) deleted by someone else meanwhile.
                done @ (Ok(()) | Err(Errno::NOENT)) => {
                    if let Some(name) = set {
                        book.forget(name);
                    }
                    if done.is_ok() {
                        count.dir(st);
                    }
                    return count.end();
                }
                // Something came into it meanwhile.
                Err(Errno::NOTEMPTY | Errno::EXIST) => {}
                Err(e) => count.out.left(|| format!("{home}: {e}")),
            }
        }
        if let Some(name) = set {
            let ours = entry(parent, name).is_some_and(|now| now.same(st));
            if !ours {
                book.forget(name);
            } else if !count.out.stopped && rename_new(parent, name, home).is_ok() {
                book.forget(name);
            } else {
                count.out.aside = Some(name.to_string());
            }
        }
        count.end()
    }

    /// One step down: `name` in `parent`, a real folder (no symlink) on the file system and mount
    /// `fs` is on.
    fn open_step(parent: &OwnedFd, name: &str, fs: &Info) -> Result<OwnedFd, Refused> {
        let fd = openat(parent, name, DIR, Mode::empty()).map_err(|e| match e {
            Errno::NOENT => Refused::Gone,
            Errno::LOOP | Errno::NOTDIR => Refused::Changed(format!("{name} is a link or no folder now")),
            e => Refused::Changed(format!("{name} can't be opened ({e})")),
        })?;
        let st = info(&fd, None).map_err(|e| Refused::Changed(format!("{name} can't be read ({e})")))?;
        if !st.on(fs) {
            return Err(Refused::Changed(format!("a disk is mounted on {name}")));
        }
        Ok(fd)
    }

    /// Deletes everything in the open folder `dir` (at `at`, for the notes; `depth` folders below
    /// the folder deleted, `plain`: no folder with a rebuildable name on the way to it, itself
    /// included) that is on the file system and mount `fs` is on, but a checkout and a build tree
    /// configured near the top, until the count says stop.
    fn empty(dir: &OwnedFd, fs: &Info, count: &mut Count<'_>, depth: u32, plain: bool, at: &str) {
        let names: Vec<CString> = match Dir::read_from(dir) {
            Ok(entries) => entries.filter_map(Result::ok).map(|e| e.file_name().to_owned()).filter(|n| n.as_bytes() != b"." && n.as_bytes() != b"..").collect(),
            Err(e) => {
                count.out.left(|| format!("{at}: {e}"));
                return;
            }
        };
        // A checkout (git's `.git` folder or file: a clone, a linked worktree, a submodule; another
        // system's `.hg`, `.svn`, …): its work may be nowhere else, so all of it stays.
        if let Some((_, system)) = names.iter().find_map(|n| rebuild::checkout_of(n.as_bytes())) {
            count.out.left(|| format!("{at} is a {system} checkout"));
            return;
        }
        // A build tree configured here (`build/<preset>/`): the options it was configured with
        // stay with it.
        if plain
            && (1..=CONFIGURED_DEPTH).contains(&depth)
            && let Some((file, system)) = names.iter().find_map(|n| rebuild::configured_of(n.as_bytes()))
        {
            count.out.left(|| format!("{at} holds {}", rebuild::configuration(system, "", file)));
            return;
        }
        for name in names {
            if count.out.stopped {
                return;
            }
            let here = || format!("{at}/{}", name.to_string_lossy());
            let st = match info(dir, Some(name.as_c_str())) {
                Ok(st) => st,
                Err(Errno::NOENT) => continue,
                Err(e) => {
                    count.out.left(|| format!("{}: {e}", here()));
                    continue;
                }
            };
            // A disk or a bind mount (a folder's or a file's) on it.
            if !st.on(fs) {
                count.out.left(|| format!("a disk is mounted on {}", here()));
                continue;
            }
            if !st.dir {
                // A file, a symlink (the link itself), a socket: the entry goes.
                match unlinkat(dir, name.as_c_str(), AtFlags::empty()) {
                    Ok(()) => count.file(&st),
                    Err(Errno::NOENT) => {}
                    Err(e) => count.out.left(|| format!("{}: {e}", here())),
                }
                continue;
            }
            if depth >= MAX_DEPTH {
                count.out.left(|| format!("{}: nested too deep", here()));
                continue;
            }
            let sub = match openat(dir, name.as_c_str(), DIR, Mode::empty()) {
                Ok(fd) => fd,
                Err(Errno::NOENT) => continue,
                Err(e) => {
                    count.out.left(|| format!("{}: {e}", here()));
                    continue;
                }
            };
            // The folder opened is the one looked at (not swapped in between).
            if !info(&sub, None).is_ok_and(|s| s.same(&st)) {
                count.out.left(|| format!("{}: changed while it was deleted", here()));
                continue;
            }
            empty(&sub, fs, count, depth + 1, plain && !rebuild::is_name(OsStr::from_bytes(name.as_bytes())), &here());
            drop(sub);
            if count.out.stopped {
                return;
            }
            match unlinkat(dir, name.as_c_str(), AtFlags::REMOVEDIR) {
                Ok(()) => count.dir(&st),
                Err(Errno::NOENT | Errno::NOTEMPTY | Errno::EXIST) => {}
                Err(e) => count.out.left(|| format!("{}: {e}", here())),
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::io;
    use std::mem::{MaybeUninit, offset_of, size_of, size_of_val};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
    use windows_sys::Wdk::Storage::FileSystem::{
        FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT, FileRenameInformation, NtOpenFile,
        NtSetInformationFile,
    };
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_DIR_NOT_EMPTY, ERROR_INVALID_FUNCTION, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, ERROR_NOT_SUPPORTED, NTSTATUS, OBJ_DONT_REPARSE,
        RtlNtStatusToDosError, STATUS_DELETE_PENDING, STATUS_FILE_IS_A_DIRECTORY, STATUS_INVALID_PARAMETER, STATUS_NOT_A_DIRECTORY, STATUS_OBJECT_NAME_INVALID,
        STATUS_OBJECT_NAME_NOT_FOUND, STATUS_OBJECT_PATH_NOT_FOUND, UNICODE_STRING,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_BASIC_INFO,
        FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO, FILE_ID_INFO, FILE_INFO_BY_HANDLE_CLASS, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FileAttributeTagInfo, FileBasicInfo, FileDispositionInfo, FileDispositionInfoEx,
        FileIdBothDirectoryInfo, FileIdBothDirectoryRestartInfo, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, MAXIMUM_REPARSE_DATA_BUFFER_SIZE, SYNCHRONIZE,
        SetFileInformationByHandle,
    };
    use windows_sys::Win32::System::IO::{DeviceIoControl, IO_STATUS_BLOCK};
    use windows_sys::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;

    use super::{Aside, CHECKOUTS, CONFIGURED, CONFIGURED_DEPTH, Deleted, MAX_DEPTH, Refused, STOP_EVERY, aside, rebuild, should_stop};

    /// `IO_REPARSE_TAG_MOUNT_POINT`: a junction, or a volume mounted on a folder.
    const MOUNT_POINT: u32 = 0xA000_0003;
    /// A reparse tag's name-surrogate bit (`IsReparseTagNameSurrogate`): the reparse point stands
    /// for another file or folder (a symlink, a junction, a mounted volume).
    const NAME_SURROGATE: u32 = 0x2000_0000;
    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    fn nt_error(status: NTSTATUS) -> io::Error {
        // SAFETY: a plain conversion of a status code.
        io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
    }

    fn os_error(e: &io::Error, code: u32) -> bool {
        e.raw_os_error() == Some(code as i32)
    }

    /// It is not there (any more), or it is being deleted.
    fn gone(status: NTSTATUS) -> bool {
        matches!(status, STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND | STATUS_DELETE_PENDING)
    }

    /// What `name` (UTF-16, one component) names in the open folder `parent`, opened as it is: a
    /// link (a symlink, a junction, a volume mounted on a folder) opens as the link itself, never
    /// what it points to (`FILE_OPEN_REPARSE_POINT`; `OBJ_DONT_REPARSE` where Windows has it). An
    /// empty `name` opens what `parent` is open on again, with other rights.
    fn open_in(parent: &OwnedHandle, name: &[u16], access: u32, options: u32) -> Result<OwnedHandle, NTSTATUS> {
        // Windows versions without `OBJ_DONT_REPARSE` refuse it: tried once.
        static ATTRIBUTES: AtomicU32 = AtomicU32::new(OBJ_DONT_REPARSE);
        let len = u16::try_from(size_of_val(name)).map_err(|_| STATUS_OBJECT_NAME_INVALID)?;
        let object_name = UNICODE_STRING { Length: len, MaximumLength: len, Buffer: name.as_ptr().cast_mut() };
        let open = |attributes: u32| {
            let object = OBJECT_ATTRIBUTES { Length: size_of::<OBJECT_ATTRIBUTES>() as u32, RootDirectory: parent.as_raw_handle(), ObjectName: &object_name, Attributes: attributes, ..Default::default() };
            let mut handle = null_mut();
            let mut status_block = IO_STATUS_BLOCK::default();
            // SAFETY: `object` and the name it points to outlive the call, which writes `handle`
            // and `status_block` only.
            let status = unsafe { NtOpenFile(&mut handle, access | SYNCHRONIZE, &object, &mut status_block, SHARE_ALL, options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT) };
            // SAFETY: a handle NtOpenFile opened for us.
            if status >= 0 { Ok(unsafe { OwnedHandle::from_raw_handle(handle) }) } else { Err(status) }
        };
        let attributes = ATTRIBUTES.load(Ordering::Relaxed);
        match open(attributes) {
            Err(STATUS_INVALID_PARAMETER) if attributes != 0 => {
                ATTRIBUTES.store(0, Ordering::Relaxed);
                open(0)
            }
            r => r,
        }
    }

    /// The folder at `path` (a link at its end followed unless `as_link`, as the worktree's own
    /// folder may be reached through one), open with `access`.
    fn open_path(path: &Path, access: u32, as_link: bool) -> io::Result<OwnedHandle> {
        let flags = FILE_FLAG_BACKUP_SEMANTICS | if as_link { FILE_FLAG_OPEN_REPARSE_POINT } else { 0 };
        std::fs::OpenOptions::new().access_mode(access | SYNCHRONIZE).share_mode(SHARE_ALL).custom_flags(flags).open(path).map(OwnedHandle::from)
    }

    /// `class` of what `h` is open on; `T` is that class's structure (plain data).
    fn get<T>(h: &OwnedHandle, class: FILE_INFO_BY_HANDLE_CLASS) -> io::Result<T> {
        let mut info = MaybeUninit::<T>::zeroed();
        // SAFETY: `info` holds `size_of::<T>()` bytes.
        if unsafe { GetFileInformationByHandleEx(h.as_raw_handle(), class, info.as_mut_ptr().cast(), size_of::<T>() as u32) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: zeroed, then written by Windows: plain data either way.
        Ok(unsafe { info.assume_init() })
    }

    fn set<T>(h: &OwnedHandle, class: FILE_INFO_BY_HANDLE_CLASS, info: &T) -> io::Result<()> {
        // SAFETY: `info` is the `T` `class` takes.
        if unsafe { SetFileInformationByHandle(h.as_raw_handle(), class, (info as *const T).cast(), size_of::<T>() as u32) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Which file `h` is open on: its volume's serial number and its file id (`FileIdInfo`; ReFS
    /// ids take 128 bits), else the 64-bit file index.
    fn identity(h: &OwnedHandle) -> Option<(u64, u128)> {
        if let Ok(id) = get::<FILE_ID_INFO>(h, FileIdInfo) {
            return Some((id.VolumeSerialNumber, u128::from_le_bytes(id.FileId.Identifier)));
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `info` is the structure the call fills.
        (unsafe { GetFileInformationByHandle(h.as_raw_handle(), &mut info) } != 0)
            .then(|| (u64::from(info.dwVolumeSerialNumber), (u128::from(info.nFileIndexHigh) << 32) | u128::from(info.nFileIndexLow)))
    }

    fn id_text((volume, file): (u64, u128)) -> String {
        format!("{volume:x}:{file:x}")
    }

    /// It stands for another file or folder by its reparse tag (a symlink, a junction, a volume
    /// mounted on a folder): never entered. A reparse point without a tag counts too; a cloud
    /// file's or a virtual folder's own reparse point (OneDrive, ProjFS) does not.
    fn is_link(t: &FILE_ATTRIBUTE_TAG_INFO) -> bool {
        t.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 && (t.ReparseTag & NAME_SURROGATE != 0 || t.ReparseTag == 0)
    }

    /// The link `h` is open on is a volume mounted on a folder (its reparse point names a volume,
    /// `\??\Volume{…}\`), not a junction to a folder; one whose reparse point can't be read counts.
    fn mounted_volume(h: &OwnedHandle) -> bool {
        let mut buf = vec![0u8; MAXIMUM_REPARSE_DATA_BUFFER_SIZE as usize];
        let mut got = 0u32;
        // SAFETY: `buf` holds `buf.len()` bytes; `h` is synchronous (no OVERLAPPED).
        let ok = unsafe { DeviceIoControl(h.as_raw_handle(), FSCTL_GET_REPARSE_POINT, null(), 0, buf.as_mut_ptr().cast(), buf.len() as u32, &mut got, null_mut()) } != 0;
        if !ok {
            return true;
        }
        let data = &buf[..(got as usize).min(buf.len())];
        let word = |at: usize| data.get(at..at + 2).map(|b| usize::from(u16::from_le_bytes([b[0], b[1]])));
        if data.get(..4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])) != Some(MOUNT_POINT) {
            return false;
        }
        // REPARSE_DATA_BUFFER's MountPointReparseBuffer: the substitute name's offset and length
        // (bytes) at 8 and 10, the names from 16.
        let (Some(offset), Some(len)) = (word(8), word(10)) else { return true };
        let Some(name) = data.get(16 + offset..16 + offset + len) else { return true };
        let name = String::from_utf16_lossy(&name.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<u16>>());
        name.get(..11).is_some_and(|p| p.eq_ignore_ascii_case(r"\??\Volume{"))
    }

    /// Something named `name` (ASCII) in the open folder `dir`; one that can't be looked at counts.
    fn holds(dir: &OwnedHandle, name: &str) -> bool {
        let name: Vec<u16> = name.encode_utf16().collect();
        !matches!(open_in(dir, &name, FILE_READ_ATTRIBUTES, 0), Err(s) if gone(s))
    }

    /// The checkout the open folder `dir` is (`rebuild::CHECKOUTS` in it: a repository's `.git`
    /// folder, a linked checkout's `.git` file, a `.hg`, …): its mark and its system. One that
    /// can't be looked at counts.
    fn checkout_in(dir: &OwnedHandle) -> Option<(&'static str, &'static str)> {
        CHECKOUTS.iter().find(|(mark, _)| holds(dir, mark)).copied()
    }

    /// The one of `marks` (ASCII names, with what they say) an entry named `name` is, in any case.
    fn named(marks: &'static [(&'static str, &'static str)], name: &[u16]) -> Option<(&'static str, &'static str)> {
        marks.iter().find(|(mark, _)| mark.len() == name.len() && mark.bytes().zip(name).all(|(m, &c)| u8::try_from(c).is_ok_and(|c| c.eq_ignore_ascii_case(&m)))).copied()
    }

    /// A folder named `name` has a rebuildable name (`rebuild::NAMES`).
    fn rebuildable(name: &[u16]) -> bool {
        rebuild::NAMES.iter().any(|n| n.len() == name.len() && n.bytes().zip(name).all(|(m, &c)| u16::from(m) == c))
    }

    /// The build system's configuration the open folder `dir` holds at its top
    /// (`rebuild::CONFIGURED`), as it is said; one that can't be looked at counts.
    fn configured(dir: &OwnedHandle) -> Option<String> {
        CONFIGURED.iter().find(|(file, _)| holds(dir, file)).map(|(file, system)| rebuild::configuration(system, "", file))
    }

    /// Renames what `h` is open on (with `DELETE`) to `name` in the folder `parent` is open on (its
    /// own), never over another entry: through the handle, so it is that very folder that moves,
    /// and relative to its folder's handle, as `renameat` does (a bare name with no folder is taken
    /// relative to the current folder by some implementations: Wine).
    fn rename(h: &OwnedHandle, parent: &OwnedHandle, name: &str) -> io::Result<()> {
        let wide: Vec<u16> = name.encode_utf16().collect();
        let head = offset_of!(FILE_RENAME_INFORMATION, FileName);
        let size = head + size_of_val(&wide[..]);
        // Zeroed: not replacing what is there.
        let mut buf = vec![0u64; size.div_ceil(size_of::<u64>())];
        let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
        // SAFETY: `buf` holds `size` bytes, aligned for FILE_RENAME_INFORMATION, and the name fits
        // behind its head.
        unsafe {
            (*info).RootDirectory = parent.as_raw_handle();
            (*info).FileNameLength = size_of_val(&wide[..]) as u32;
            std::ptr::copy_nonoverlapping(wide.as_ptr(), buf.as_mut_ptr().cast::<u8>().add(head).cast::<u16>(), wide.len());
        }
        let mut status_block = IO_STATUS_BLOCK::default();
        // SAFETY: `buf` is a FILE_RENAME_INFORMATION of `size` bytes; `status_block` is written only.
        let status = unsafe { NtSetInformationFile(h.as_raw_handle(), &mut status_block, buf.as_ptr().cast(), size as u32, FileRenameInformation) };
        if status < 0 {
            return Err(nt_error(status));
        }
        Ok(())
    }

    /// One entry of a folder's listing, as the listing says it is.
    struct Entry {
        name: Vec<u16>,
        folder: bool,
        len: u64,
    }

    /// The entries of the open folder `dir` but `.` and `..` (`FileIdBothDirectoryInfo`).
    fn list(dir: &OwnedHandle) -> io::Result<Vec<Entry>> {
        // 64 KiB, aligned as the entries need.
        let mut buf = vec![0u64; 8 * 1024];
        let size = size_of_val(&buf[..]);
        let mut out = Vec::new();
        let mut class = FileIdBothDirectoryRestartInfo;
        loop {
            // SAFETY: `buf` holds `size` bytes.
            if unsafe { GetFileInformationByHandleEx(dir.as_raw_handle(), class, buf.as_mut_ptr().cast(), size as u32) } == 0 {
                let e = io::Error::last_os_error();
                return if os_error(&e, ERROR_NO_MORE_FILES) { Ok(out) } else { Err(e) };
            }
            class = FileIdBothDirectoryInfo;
            // SAFETY: `buf`'s own initialized bytes.
            let bytes: &[u8] = unsafe { std::slice::from_raw_parts(buf.as_ptr().cast(), size) };
            let bad = || io::Error::new(io::ErrorKind::InvalidData, "Windows listed this folder in a way TeleFlock can't read");
            let take = |at: usize, n: usize| bytes.get(at..at + n).ok_or_else(bad);
            let u32_at = |at: usize| take(at, 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
            let mut at = 0;
            loop {
                let next = u32_at(at + offset_of!(FILE_ID_BOTH_DIR_INFO, NextEntryOffset))? as usize;
                let attributes = u32_at(at + offset_of!(FILE_ID_BOTH_DIR_INFO, FileAttributes))?;
                let len = take(at + offset_of!(FILE_ID_BOTH_DIR_INFO, EndOfFile), 8).map(|b| u64::from_le_bytes(b.try_into().unwrap_or_default()))?;
                let name_len = u32_at(at + offset_of!(FILE_ID_BOTH_DIR_INFO, FileNameLength))? as usize;
                let name: Vec<u16> = take(at + offset_of!(FILE_ID_BOTH_DIR_INFO, FileName), name_len)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                if name != [0x2e] && name != [0x2e, 0x2e] {
                    out.push(Entry { name, folder: attributes & FILE_ATTRIBUTE_DIRECTORY != 0, len });
                }
                if next == 0 {
                    break;
                }
                at += next;
            }
        }
    }

    /// Deletes what `h` is open on (a file, an empty folder, a link itself; never what a link
    /// points to) once `h` is closed: POSIX semantics where the file system has them (the name
    /// goes at once, read-only or not), else Windows' own, the read-only attribute taken off.
    fn delete_handle(h: &OwnedHandle) -> io::Result<()> {
        let posix = FILE_DISPOSITION_INFO_EX { Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE };
        match set(h, FileDispositionInfoEx, &posix) {
            Err(e) if [ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, ERROR_INVALID_FUNCTION].iter().any(|&c| os_error(&e, c)) => {}
            r => return r,
        }
        let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
        match set(h, FileDispositionInfo, &delete) {
            Err(e) if os_error(&e, ERROR_ACCESS_DENIED) && clear_readonly(h) => set(h, FileDispositionInfo, &delete),
            r => r,
        }
    }

    /// Takes the read-only attribute off what `h` is open on; whether it had one and lost it.
    fn clear_readonly(h: &OwnedHandle) -> bool {
        let Ok(basic) = get::<FILE_BASIC_INFO>(h, FileBasicInfo) else { return false };
        if basic.FileAttributes & FILE_ATTRIBUTE_READONLY == 0 {
            return false;
        }
        let Ok(w) = open_in(h, &[], FILE_WRITE_ATTRIBUTES, 0) else { return false };
        let attributes = basic.FileAttributes & !FILE_ATTRIBUTE_READONLY;
        // Times 0 stay as they are; so would attributes 0, hence NORMAL for a file with none left.
        let basic = FILE_BASIC_INFO { FileAttributes: if attributes == 0 { FILE_ATTRIBUTE_NORMAL } else { attributes }, ..Default::default() };
        set(&w, FileBasicInfo, &basic).is_ok()
    }

    /// Deletes the emptied folder `h` is open on; a file system that still lists what was just
    /// deleted (Windows' own delete while a scanner holds a file) gets a moment.
    fn delete_folder(h: &OwnedHandle) -> io::Result<()> {
        let mut tries = 0;
        loop {
            match delete_handle(h) {
                Err(e) if os_error(&e, ERROR_DIR_NOT_EMPTY) && tries < 50 => {
                    tries += 1;
                    std::thread::yield_now();
                }
                r => return r,
            }
        }
    }

    pub(super) fn id_of(path: &Path) -> Option<String> {
        let h = open_path(path, FILE_READ_ATTRIBUTES, true).ok()?;
        let tag = get::<FILE_ATTRIBUTE_TAG_INFO>(&h, FileAttributeTagInfo).ok()?;
        if tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 || is_link(&tag) {
            return None;
        }
        identity(&h).map(id_text)
    }

    /// The running count.
    struct Walk<'a> {
        out: Deleted,
        progress: &'a mut dyn FnMut(u64),
        stop: &'a AtomicBool,
        since: u32,
    }

    impl<'a> Walk<'a> {
        fn new(progress: &'a mut dyn FnMut(u64), stop: &'a AtomicBool) -> Walk<'a> {
            Walk { out: Deleted::default(), progress, stop, since: 0 }
        }

        fn went(&mut self, bytes: u64) {
            self.out.freed += bytes;
            self.since += 1;
            if self.since.is_multiple_of(STOP_EVERY) && should_stop(self.stop) {
                self.out.stopped = true;
            }
            if self.since >= 512 {
                self.since = 0;
                (self.progress)(self.out.freed);
            }
        }

        /// The count as it ended, its progress said.
        fn end(self) -> Deleted {
            (self.progress)(self.out.freed);
            self.out
        }
    }

    /// The worktree's folder's volume, and the folder holding `rel`'s last component (that
    /// component too), each step opened relative to its parent as it is, never through a link, on
    /// that volume, through no nested checkout.
    fn open_parent<'r>(root: &Path, rel: &[&'r str]) -> Result<(OwnedHandle, u64, &'r str), Refused> {
        let changed = |why: &str| Refused::Changed(why.to_string());
        let root_h = open_path(root, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, false).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => Refused::Gone,
            _ => Refused::Changed(format!("its worktree can't be opened ({e})")),
        })?;
        let volume = identity(&root_h).map(|(v, _)| v).ok_or_else(|| changed("its worktree can't be read"))?;
        let mut parent = root_h;
        let (last, way) = rel.split_last().ok_or_else(|| changed("it is no folder below the worktree"))?;
        for part in way {
            let h = open_step(&parent, part, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, volume)?;
            // Never inside a nested checkout: its work and its ignore rules are its own.
            if let Some((mark, system)) = checkout_in(&h) {
                return Err(Refused::Changed(format!("{part} is a {system} checkout (a {mark} in it)")));
            }
            parent = h;
        }
        Ok((parent, volume, last))
    }

    pub(super) fn delete(root: &Path, rel: &[&str], id: &str, book: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
        let changed = |why: &str| Refused::Changed(why.to_string());
        let (parent, volume, last) = open_parent(root, rel)?;
        let h = open_step(&parent, last, DELETE | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, volume)?;
        if identity(&h).map(id_text).as_deref() != Some(id) {
            return Err(changed("it was replaced since the preview (another folder is there now)"));
        }
        if let Some((mark, system)) = checkout_in(&h) {
            return Err(Refused::Changed(format!("it is a {system} checkout now (a {mark} in it)")));
        }
        if let Some(what) = configured(&h) {
            return Err(Refused::Changed(format!("it holds {what} now")));
        }
        // Set aside under a name of its own, recorded first; through its handle, so the folder that
        // moves is the one checked. One that can't be (a file in it open elsewhere) is emptied where
        // it is.
        let name = aside::name_for(last);
        let set = match book.record(&name, id) {
            Ok(()) => match rename(&h, &parent, &name) {
                Ok(()) => Some(name),
                Err(e) => {
                    tracing::info!("cleanup prune: {last} is deleted where it is, it can't be renamed: {e}");
                    book.forget(&name);
                    None
                }
            },
            Err(e) => {
                tracing::warn!("cleanup prune: {last} is deleted where it is, its new name can't be recorded: {e}");
                None
            }
        };
        let mut walk = Walk::new(progress, stop);
        empty(&h, volume, &mut walk, 0, true, last);
        Ok(settle(h, &parent, set.as_deref(), last, walk, book))
    }

    pub(super) fn finish(root: &Path, rel: &[&str], name: &str, id: &str, book: &mut dyn Aside, stop: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
        let reached = open_parent(root, rel).and_then(|(parent, volume, last)| Ok((open_step(&parent, name, DELETE | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, volume)?, parent, volume, last)));
        let (h, parent, volume, last) = match reached {
            Ok(r) => r,
            Err(Refused::Gone) => {
                book.forget(name);
                return Err(Refused::Gone);
            }
            Err(e) => return Err(e),
        };
        if identity(&h).map(id_text).as_deref() != Some(id) {
            book.forget(name);
            return Err(Refused::Changed("it is not the folder the prune set aside (another one is there now)".to_string()));
        }
        if let Some((mark, system)) = checkout_in(&h) {
            return Err(Refused::Changed(format!("it is a {system} checkout now (a {mark} in it)")));
        }
        let mut walk = Walk::new(progress, stop);
        empty(&h, volume, &mut walk, 0, true, last);
        Ok(settle(h, &parent, Some(name), last, walk, book))
    }

    pub(super) fn still_aside(root: &Path, rel: &[&str], name: &str, id: &str) -> Option<bool> {
        let (parent, volume, _) = match open_parent(root, rel) {
            Ok(p) => p,
            Err(Refused::Gone) => return Some(false),
            Err(Refused::Changed(_)) => return None,
        };
        match open_step(&parent, name, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, volume) {
            Ok(h) => Some(identity(&h).map(id_text).as_deref() == Some(id)),
            Err(Refused::Gone) => Some(false),
            Err(Refused::Changed(_)) => None,
        }
    }

    /// The folder `h` is open on (in the folder `parent` is open on), emptied as far as it went,
    /// named `set` when set aside (else still `home`, its own name): deleted when nothing in it
    /// stayed. Set aside, it goes back to its own name when something in it stayed, unless the
    /// deletion was stopped: what is left of it then waits set aside until removed, as it does when
    /// its own name was taken meanwhile.
    fn settle(h: OwnedHandle, parent: &OwnedHandle, set: Option<&str>, home: &str, mut walk: Walk<'_>, book: &mut dyn Aside) -> Deleted {
        if !walk.out.stopped && walk.out.left == 0 {
            match delete_folder(&h) {
                // Something came in meanwhile.
                Err(e) if os_error(&e, ERROR_DIR_NOT_EMPTY) => {}
                Err(e) => walk.out.left(|| format!("{home}: {e}")),
                Ok(()) => {
                    // The delete happens as the handle closes.
                    drop(h);
                    if let Some(name) = set {
                        book.forget(name);
                    }
                    return walk.end();
                }
            }
        }
        if let Some(name) = set {
            if !walk.out.stopped && rename(&h, parent, home).is_ok() {
                book.forget(name);
            } else {
                walk.out.aside = Some(name.to_string());
            }
        }
        drop(h);
        walk.end()
    }

    /// One step down: `name` in `parent`, a real folder (no link, no mounted volume) on the
    /// worktree's volume, open with `access`.
    fn open_step(parent: &OwnedHandle, name: &str, access: u32, volume: u64) -> Result<OwnedHandle, Refused> {
        let wide: Vec<u16> = name.encode_utf16().collect();
        let h = open_in(parent, &wide, access, FILE_DIRECTORY_FILE).map_err(|s| match s {
            s if gone(s) => Refused::Gone,
            STATUS_NOT_A_DIRECTORY => Refused::Changed(format!("{name} is a link or no folder now")),
            s => Refused::Changed(format!("{name} can't be opened ({})", nt_error(s))),
        })?;
        let tag = get::<FILE_ATTRIBUTE_TAG_INFO>(&h, FileAttributeTagInfo).map_err(|e| Refused::Changed(format!("{name} can't be read ({e})")))?;
        if is_link(&tag) {
            return Err(Refused::Changed(if mounted_volume(&h) { format!("a disk is mounted on {name}") } else { format!("{name} is a link or no folder now") }));
        }
        if identity(&h).map(|(v, _)| v) != Some(volume) {
            return Err(Refused::Changed(format!("a disk is mounted on {name}")));
        }
        Ok(h)
    }

    /// Deletes everything in the open folder `dir` (at `at`, for the notes; `depth` folders below
    /// the folder deleted, `plain`: no folder with a rebuildable name on the way to it, itself
    /// included) on the worktree's volume, each entry through its own handle opened relative to
    /// `dir`'s, but a checkout and a build tree configured near the top.
    fn empty(dir: &OwnedHandle, volume: u64, walk: &mut Walk<'_>, depth: u32, plain: bool, at: &str) {
        let entries = match list(dir) {
            Ok(entries) => entries,
            Err(e) => {
                walk.out.left(|| format!("{at}: {e}"));
                return;
            }
        };
        // A checkout (git's `.git` folder or file: a clone, a linked worktree, a submodule; another
        // system's `.hg`, `.svn`, …): its work may be nowhere else, so all of it stays.
        if let Some((_, system)) = entries.iter().find_map(|e| named(CHECKOUTS, &e.name)) {
            walk.out.left(|| format!("{at} is a {system} checkout"));
            return;
        }
        // A build tree configured here (`build/<preset>/`): the options it was configured with
        // stay with it.
        if plain
            && (1..=CONFIGURED_DEPTH).contains(&depth)
            && let Some((file, system)) = entries.iter().find_map(|e| named(CONFIGURED, &e.name))
        {
            walk.out.left(|| format!("{at} holds {}", rebuild::configuration(system, "", file)));
            return;
        }
        for e in entries {
            if walk.out.stopped {
                return;
            }
            let here = || format!("{at}/{}", String::from_utf16_lossy(&e.name));
            // Opened as the listing says it is; what it is now is read from the handle.
            let (access, options) = if e.folder { (DELETE | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_DIRECTORY_FILE) } else { (DELETE | FILE_READ_ATTRIBUTES, FILE_NON_DIRECTORY_FILE) };
            let h = match open_in(dir, &e.name, access, options) {
                Ok(h) => h,
                Err(s) if gone(s) => continue,
                Err(STATUS_NOT_A_DIRECTORY | STATUS_FILE_IS_A_DIRECTORY) => {
                    walk.out.left(|| format!("{}: changed while it was deleted", here()));
                    continue;
                }
                Err(s) => {
                    walk.out.left(|| format!("{}: {}", here(), nt_error(s)));
                    continue;
                }
            };
            let result = if !e.folder {
                // A file, or a file's symlink (the link itself).
                delete_handle(&h).map(|()| e.len)
            } else {
                let tag = match get::<FILE_ATTRIBUTE_TAG_INFO>(&h, FileAttributeTagInfo) {
                    Ok(tag) => tag,
                    Err(err) => {
                        walk.out.left(|| format!("{}: {err}", here()));
                        continue;
                    }
                };
                if is_link(&tag) {
                    if mounted_volume(&h) {
                        walk.out.left(|| format!("a disk is mounted on {}", here()));
                        continue;
                    }
                    // A junction or a folder's symlink: the link itself goes, never what it points to.
                    delete_handle(&h).map(|()| 0)
                } else if identity(&h).map(|(v, _)| v) != Some(volume) {
                    walk.out.left(|| format!("a disk is mounted on {}", here()));
                    continue;
                } else if depth >= MAX_DEPTH {
                    walk.out.left(|| format!("{}: nested too deep", here()));
                    continue;
                } else {
                    let left = walk.out.left;
                    empty(&h, volume, walk, depth + 1, plain && !rebuildable(&e.name), &here());
                    if walk.out.stopped {
                        return;
                    }
                    if walk.out.left != left {
                        // Something in it stayed: counted where it stayed.
                        continue;
                    }
                    delete_folder(&h).map(|()| 0)
                }
            };
            // The delete happens as the handle closes.
            drop(h);
            match result {
                Ok(bytes) => walk.went(bytes),
                Err(err) if os_error(&err, ERROR_DIR_NOT_EMPTY) => {}
                Err(err) => walk.out.left(|| format!("{}: {err}", here())),
            }
        }
    }

    /// Test seam: a junction at `link` to the folder `target`, as `mklink /J` makes one (the
    /// reparse point set on an empty folder).
    #[cfg(test)]
    pub(super) fn junction(link: &Path, target: &Path) -> io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;
        std::fs::create_dir(link)?;
        let h = std::fs::OpenOptions::new().write(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(link)?;
        let substitute: Vec<u16> = r"\??\".encode_utf16().chain(target.as_os_str().encode_wide()).collect();
        let print: Vec<u16> = target.as_os_str().encode_wide().collect();
        let mut names: Vec<u16> = substitute.clone();
        names.push(0);
        names.extend(&print);
        names.push(0);
        let mut buf: Vec<u8> = Vec::new();
        buf.extend(MOUNT_POINT.to_le_bytes());
        buf.extend(((8 + names.len() * 2) as u16).to_le_bytes());
        buf.extend(0u16.to_le_bytes());
        for v in [0, substitute.len() * 2, (substitute.len() + 1) * 2, print.len() * 2] {
            buf.extend((v as u16).to_le_bytes());
        }
        buf.extend(names.iter().flat_map(|c| c.to_le_bytes()));
        let mut got = 0u32;
        // SAFETY: `buf` is a REPARSE_DATA_BUFFER of `buf.len()` bytes.
        if unsafe { DeviceIoControl(h.as_raw_handle(), FSCTL_SET_REPARSE_POINT, buf.as_ptr().cast(), buf.len() as u32, null_mut(), 0, &mut got, null_mut()) } == 0 {
            let e = io::Error::last_os_error();
            drop(h);
            let _ = std::fs::remove_dir(link);
            return Err(e);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering::Relaxed;

    use super::*;

    /// The ledger as a test keeps it: the names recorded and not forgotten.
    #[derive(Debug, Default)]
    struct Book(Vec<String>);

    impl Aside for Book {
        fn record(&mut self, name: &str, _id: &str) -> std::io::Result<()> {
            self.0.push(name.to_string());
            Ok(())
        }

        fn forget(&mut self, name: &str) {
            self.0.retain(|n| n != name);
        }
    }

    /// [`super::delete`] as a run calls it, never stopped, with a ledger of its own that must end
    /// as the outcome says: empty (gone, back at its name, or never set aside), or holding just the
    /// name what is left waits under.
    fn delete(root: &Path, rel: &[&str], id: &str, progress: &mut dyn FnMut(u64)) -> Result<Deleted, Refused> {
        let mut book = Book::default();
        let out = super::delete(root, rel, id, &mut book, &AtomicBool::new(false), progress);
        let waiting: Vec<String> = out.as_ref().ok().and_then(|d| d.aside.clone()).into_iter().collect();
        assert_eq!(book.0, waiting, "the ledger holds just what waits set aside");
        out
    }

    /// The names set aside in `dir`, by their shape (a test makes no others).
    fn set_aside_in(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with(".teleflock-pruning.")).collect()
    }

    #[test]
    fn only_plain_paths_below_the_worktree() {
        assert_eq!(plain("target"), Some(vec!["target"]));
        assert_eq!(plain("web/node_modules"), Some(vec!["web", "node_modules"]));
        for bad in [
            "",
            "/target",
            "../x",
            "a/../b",
            "./target",
            "a//b",
            "a/",
            "a\\b",
            ".git/target",
            "lib/.GIT/modules/x/target",
            "git~1/target",
            ".hg/target",
            "vendor/.SVN/build",
            "x/_darcs/node_modules",
            "lib/.jj/target",
            "hg~1/target",
        ] {
            assert_eq!(plain(bad), None, "{bad}");
        }
        assert_eq!(plain(".hgx/target"), Some(vec![".hgx", "target"]), "only a checkout's own name");
    }

    fn id(p: &Path) -> String {
        id_of(p, &std::fs::symlink_metadata(p).unwrap()).unwrap()
    }

    fn write(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![b'x'; bytes]).unwrap();
    }

    /// A git checkout in the folder (a `.git` folder: a clone; a `.git` file: a linked worktree or
    /// a submodule) is never deleted: it stays whole with its uncommitted work, noted, and the rest
    /// goes. The folder itself a checkout now, or a nested repository on the way to it, is refused
    /// before anything goes.
    #[test]
    fn a_git_checkout_inside_stays_whole() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        write(&wt.join(".venv/lib/site.py"), 4000);
        write(&wt.join(".venv/src/pkg/.git/HEAD"), 20);
        std::fs::write(wt.join(".venv/src/pkg/work.py"), "uncommitted").unwrap();
        write(&wt.join(".venv/src/linked/x.py"), 10);
        std::fs::write(wt.join(".venv/src/linked/.git"), "gitdir: /elsewhere/.git/worktrees/linked").unwrap();
        let out = delete(&wt, &[".venv"], &id(&wt.join(".venv")), &mut |_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(wt.join(".venv/src/pkg/work.py")).unwrap(), "uncommitted");
        assert!(wt.join(".venv/src/pkg/.git/HEAD").exists() && wt.join(".venv/src/linked/x.py").exists() && wt.join(".venv/src/linked/.git").exists());
        assert!(!wt.join(".venv/lib").exists(), "the rest went");
        assert!(set_aside_in(&wt).is_empty(), "what stayed is back at its own name");
        assert_eq!(out.left, 2, "{out:?}");
        assert!(matches!(out.note.as_deref(), Some(".venv/src/pkg is a git checkout" | ".venv/src/linked is a git checkout")), "{out:?}");

        write(&wt.join("target/.git/HEAD"), 20);
        write(&wt.join("target/debug/x"), 10);
        assert_eq!(delete(&wt, &["target"], &id(&wt.join("target")), &mut |_| {}), Err(Refused::Changed("it is a git checkout now (a .git in it)".into())));
        assert!(wt.join("target/debug/x").exists());

        write(&wt.join("third_party/lib/.git/HEAD"), 20);
        write(&wt.join("third_party/lib/node_modules/x.js"), 10);
        let nested = id(&wt.join("third_party/lib/node_modules"));
        assert_eq!(delete(&wt, &["third_party", "lib", "node_modules"], &nested, &mut |_| {}), Err(Refused::Changed("lib is a git checkout (a .git in it)".into())));
        assert!(wt.join("third_party/lib/node_modules/x.js").exists());
    }

    /// Another system's checkout is one too (what `pip install -e hg+…` or `svn+…` clones into
    /// `.venv/src`, a Jujutsu or Fossil one): it stays whole with its uncommitted work, whatever the
    /// case of its mark, and the rest goes; the folder one itself, or one on the way to it, is
    /// refused before anything goes.
    #[test]
    fn another_systems_checkout_inside_stays_whole() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        write(&wt.join(".venv/lib/site.py"), 4000);
        write(&wt.join(".venv/src/hgpkg/.hg/store/data"), 20);
        std::fs::write(wt.join(".venv/src/hgpkg/work.py"), "uncommitted").unwrap();
        write(&wt.join(".venv/src/svnpkg/.SVN/wc.db"), 20);
        write(&wt.join(".venv/src/jjpkg/.jj/repo/store"), 5);
        write(&wt.join(".venv/src/fossil/x.c"), 10);
        std::fs::write(wt.join(".venv/src/fossil/.fslckout"), "db").unwrap();
        let out = delete(&wt, &[".venv"], &id(&wt.join(".venv")), &mut |_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(wt.join(".venv/src/hgpkg/work.py")).unwrap(), "uncommitted");
        assert!(wt.join(".venv/src/svnpkg/.SVN/wc.db").exists() && wt.join(".venv/src/jjpkg/.jj/repo/store").exists() && wt.join(".venv/src/fossil/x.c").exists());
        assert!(!wt.join(".venv/lib").exists(), "the rest went");
        assert!(set_aside_in(&wt).is_empty(), "what stayed is back at its own name");
        assert_eq!(out.left, 4, "{out:?}");
        let notes = [".venv/src/hgpkg is a Mercurial checkout", ".venv/src/svnpkg is a Subversion checkout", ".venv/src/jjpkg is a Jujutsu checkout", ".venv/src/fossil is a Fossil checkout"];
        assert!(out.note.as_deref().is_some_and(|n| notes.contains(&n)), "{out:?}");

        write(&wt.join("target/.hg/requires"), 5);
        write(&wt.join("target/debug/x"), 10);
        assert_eq!(delete(&wt, &["target"], &id(&wt.join("target")), &mut |_| {}), Err(Refused::Changed("it is a Mercurial checkout now (a .hg in it)".into())));
        assert!(wt.join("target/debug/x").exists());
        write(&wt.join("third_party/lib/_darcs/format"), 5);
        write(&wt.join("third_party/lib/node_modules/x.js"), 10);
        let nested = id(&wt.join("third_party/lib/node_modules"));
        assert_eq!(delete(&wt, &["third_party", "lib", "node_modules"], &nested, &mut |_| {}), Err(Refused::Changed("lib is a Darcs checkout (a _darcs in it)".into())));
        assert!(wt.join("third_party/lib/node_modules/x.js").exists());
    }

    /// What is left of a folder is reached only by a name a prune sets that folder aside as: a
    /// name with a path in it, a plain one, or another folder's is refused before anything is
    /// opened, and what it names stays.
    #[test]
    fn what_is_left_is_reached_only_by_a_name_a_prune_gives() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        write(&wt.join("keep/x"), 10);
        let other = aside::name_for("dist");
        write(&wt.join(&other).join("y"), 10);
        let mut book = Book::default();
        for (name, of) in [(format!("{}/../keep", aside::name_for("node_modules")), "keep"), ("keep".to_string(), "keep"), (other.clone(), other.as_str())] {
            let out = super::finish(&wt, &["node_modules"], &name, &id(&wt.join(of)), &mut book, &AtomicBool::new(false), &mut |_| {});
            assert_eq!(out, Err(Refused::Changed(format!("{name} is no name a prune sets a folder aside as"))));
            assert_eq!(still_aside(&wt, &["node_modules"], &name, &id(&wt.join(of))), Some(false));
        }
        assert!(wt.join("keep/x").exists() && wt.join(&other).join("y").exists());
    }

    /// While it is emptied the folder waits under a name of its own, its old name free, and goes
    /// at the end. Stopped midway, what is left waits there, recorded, until `finish` deletes it;
    /// `finish` never touches another folder at that name.
    #[test]
    fn a_folder_is_set_aside_while_it_goes_and_what_is_left_waits_when_stopped() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let nm = wt.join("node_modules");
        for i in 0..1500 {
            write(&nm.join(format!("p{}/f{i}.js", i % 30)), 10);
        }
        let planned = id(&nm);
        let stop = AtomicBool::new(false);
        let mut book = Book::default();
        let mut aside_while = Vec::new();
        let out = super::delete(&wt, &["node_modules"], &planned, &mut book, &stop, &mut |_| {
            if !stop.load(Relaxed) {
                aside_while = set_aside_in(&wt);
                assert!(!nm.exists(), "its old name is free while it goes");
                stop.store(true, Relaxed);
            }
        })
        .unwrap();
        assert_eq!(aside_while.len(), 1, "set aside while it went: {aside_while:?}");
        let name = aside_while[0].clone();
        assert!(name.starts_with(".teleflock-pruning.node_modules."), "{name}");
        assert!(out.stopped && out.freed > 0 && out.aside.as_deref() == Some(name.as_str()), "{out:?}");
        assert_eq!(book.0, [name.clone()], "still recorded");
        let left = walkdir_count(&wt.join(&name));
        assert!(left > 0 && left < 1500 + 30, "stopped midway: {left} entries left");
        assert!(!nm.exists());

        // Another folder at that name now: never touched.
        std::fs::rename(wt.join(&name), td.path().join("moved")).unwrap();
        write(&wt.join(&name).join("mine.txt"), 3);
        let other = super::finish(&wt, &["node_modules"], &name, &planned, &mut book, &AtomicBool::new(false), &mut |_| {});
        assert_eq!(other, Err(Refused::Changed("it is not the folder the prune set aside (another one is there now)".into())));
        assert!(wt.join(&name).join("mine.txt").exists());
        assert!(book.0.is_empty(), "not the folder set aside: no longer recorded");
        std::fs::remove_dir_all(wt.join(&name)).unwrap();
        std::fs::rename(td.path().join("moved"), wt.join(&name)).unwrap();
        book.0.push(name.clone());

        let done = super::finish(&wt, &["node_modules"], &name, &planned, &mut book, &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert!(!done.stopped && done.aside.is_none() && done.left == 0 && done.freed > 0, "{done:?}");
        assert!(book.0.is_empty(), "forgotten once gone");
        assert!(set_aside_in(&wt).is_empty() && !nm.exists());
        assert_eq!(super::finish(&wt, &["node_modules"], &name, &planned, &mut book, &AtomicBool::new(false), &mut |_| {}), Err(Refused::Gone));
    }

    fn walkdir_count(dir: &Path) -> usize {
        std::fs::read_dir(dir).map_or(0, |rd| rd.flatten().map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { 1 + walkdir_count(&e.path()) } else { 1 }).sum())
    }

    /// A build folder that holds its build system's configuration since the plan stays whole: its
    /// configure options go with it, and nothing says them again.
    #[test]
    fn a_folder_configured_since_the_plan_stays() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        write(&wt.join("build/obj/a.o"), 100);
        let planned = id(&wt.join("build"));
        write(&wt.join("build/CMakeCache.txt"), 10);
        assert_eq!(delete(&wt, &["build"], &planned, &mut |_| {}), Err(Refused::Changed("it holds CMake's configuration (CMakeCache.txt) now".into())));
        assert!(wt.join("build/obj/a.o").exists() && set_aside_in(&wt).is_empty());

        // A build tree configured in it since, near its top (a CMake preset's `build/<preset>/`,
        // Meson's two folders down), stays whole with its options while the rest goes; one deeper,
        // or inside a folder with a rebuildable name (an install's own), is a tool's and goes.
        std::fs::remove_file(wt.join("build/CMakeCache.txt")).unwrap();
        write(&wt.join("build/debug/CMakeCache.txt"), 10);
        write(&wt.join("build/debug/obj.o"), 100);
        write(&wt.join("build/linux/release/meson-private/coredata.dat"), 10);
        write(&wt.join("build/a/b/c/CMakeCache.txt"), 10);
        write(&wt.join("build/x/node_modules/pkg/CMakeCache.txt"), 10);
        write(&wt.join("build/y/build/config.status"), 10);
        let out = delete(&wt, &["build"], &planned, &mut |_| {}).unwrap();
        assert!(wt.join("build/debug/obj.o").exists() && wt.join("build/linux/release/meson-private/coredata.dat").exists());
        for gone in ["build/obj", "build/a", "build/x", "build/y"] {
            assert!(!wt.join(gone).exists(), "{gone} went");
        }
        assert_eq!(out.left, 2, "{out:?}");
        let notes = ["build/debug holds CMake's configuration (CMakeCache.txt)", "build/linux/release holds Meson's configuration (meson-private)"];
        assert!(out.note.as_deref().is_some_and(|n| notes.contains(&n)), "{out:?}");
        assert!(set_aside_in(&wt).is_empty(), "what stayed is back at its own name");
    }

    /// Everything in it goes, links as links (what they point to outside stays), and what it
    /// freed is counted: a file linked from outside frees nothing.
    #[cfg(unix)]
    #[test]
    fn deletes_the_folder_never_what_its_links_point_to() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let nm = wt.join("node_modules");
        std::fs::create_dir_all(nm.join("pkg/lib")).unwrap();
        std::fs::write(nm.join("pkg/lib/own.js"), vec![1u8; 40_000]).unwrap();
        let outside = td.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "precious").unwrap();
        std::os::unix::fs::symlink(&outside, nm.join("pkg/linked")).unwrap();
        std::os::unix::fs::symlink(outside.join("keep.txt"), nm.join("file-link")).unwrap();
        std::fs::write(outside.join("store.js"), vec![2u8; 80_000]).unwrap();
        std::fs::hard_link(outside.join("store.js"), nm.join("pkg/store.js")).unwrap();
        let want = id(&nm);
        let mut seen = 0;
        let out = delete(&wt, &["node_modules"], &want, &mut |b| seen = b).unwrap();
        assert!(!nm.exists(), "gone");
        assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "precious");
        assert!(outside.join("store.js").exists());
        assert_eq!((out.left, out.note.as_deref()), (0, None));
        assert!(out.freed >= 40_000 && out.freed < 80_000, "the store's file freed nothing: {out:?}");
        assert_eq!(seen, out.freed, "progress ends at what it freed");
    }

    /// Checked right before: a folder replaced since the plan, one that became a symlink, one on
    /// the way that became a symlink, and one already gone are left (nothing deleted).
    #[cfg(unix)]
    #[test]
    fn refuses_what_changed_since_the_plan() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        std::fs::create_dir_all(wt.join("target/debug")).unwrap();
        std::fs::write(wt.join("target/debug/x"), "x").unwrap();
        let planned = id(&wt.join("target"));
        // Replaced: removed and made again (another inode).
        std::fs::rename(wt.join("target"), wt.join("old-target")).unwrap();
        std::fs::create_dir_all(wt.join("target/debug")).unwrap();
        assert!(matches!(delete(&wt, &["target"], &planned, &mut |_| {}), Err(Refused::Changed(w)) if w.contains("replaced")));
        assert!(wt.join("target/debug").exists() && wt.join("old-target/debug/x").exists());
        // A symlink to a folder outside now: nothing behind it is touched.
        let outside = td.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep"), "k").unwrap();
        std::fs::remove_dir_all(wt.join("target")).unwrap();
        std::os::unix::fs::symlink(&outside, wt.join("target")).unwrap();
        assert!(matches!(delete(&wt, &["target"], &planned, &mut |_| {}), Err(Refused::Changed(w)) if w.contains("link")));
        assert!(outside.join("keep").exists());
        // On the way: `web` swapped for a symlink to a folder that has a `node_modules`.
        std::fs::create_dir_all(outside.join("node_modules")).unwrap();
        let planned_nm = id(&outside.join("node_modules"));
        std::os::unix::fs::symlink(&outside, wt.join("web")).unwrap();
        assert!(matches!(delete(&wt, &["web", "node_modules"], &planned_nm, &mut |_| {}), Err(Refused::Changed(w)) if w.contains("web is a link")));
        assert!(outside.join("node_modules").exists());
        assert_eq!(delete(&wt, &["gone"], "1:1", &mut |_| {}), Err(Refused::Gone));
    }

    /// `mount` with `args` (and `what`) on `at` for a test, unmounted when dropped; `None` where
    /// that needs root.
    #[cfg(target_os = "linux")]
    struct Mounted(std::path::PathBuf);

    #[cfg(target_os = "linux")]
    impl Mounted {
        fn new(args: &[&str], what: Option<&Path>, at: &Path) -> Option<Mounted> {
            let mut cmd = std::process::Command::new("mount");
            cmd.args(args);
            if let Some(w) = what {
                cmd.arg(w);
            }
            cmd.arg(at).output().is_ok_and(|o| o.status.success()).then(|| Mounted(at.to_path_buf()))
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for Mounted {
        fn drop(&mut self) {
            let _ = std::process::Command::new("umount").arg("-l").arg(&self.0).status();
        }
    }

    /// A disk mounted inside the folder is never entered: what is on it stays, with the folders
    /// holding it; everything else goes. Needs root (a tmpfs mounted for the test, unmounted
    /// after); skipped elsewhere.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_disk_mounted_inside_stays() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let mnt = wt.join("target/debug/mnt");
        std::fs::create_dir_all(&mnt).unwrap();
        std::fs::write(wt.join("target/debug/big.o"), vec![9u8; 30_000]).unwrap();
        let Some(_mounted) = Mounted::new(&["-t", "tmpfs", "-o", "size=1m", "tftest"], None, &mnt) else {
            eprintln!("skipped: mounting a tmpfs needs root");
            return;
        };
        std::fs::write(mnt.join("on-the-disk"), "stays").unwrap();
        let out = delete(&wt, &["target"], &id(&wt.join("target")), &mut |_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(mnt.join("on-the-disk")).unwrap(), "stays");
        assert!(!wt.join("target/debug/big.o").exists(), "the rest went");
        assert_eq!(out.left, 1);
        assert_eq!(out.note.as_deref(), Some("a disk is mounted on target/debug/mnt"));
        // The folder itself mounted: refused before anything.
        let planned = id(&mnt);
        assert!(matches!(delete(&wt, &["target", "debug", "mnt"], &planned, &mut |_| {}), Err(Refused::Changed(w)) if w.contains("mounted")));
    }

    /// A bind mount of a folder on the worktree's own file system (same device, its own mount) is
    /// told by its mount id: never entered inside the folder, a folder that is one refused, and a
    /// file bind-mounted inside stays too. What they show stays. Needs root; skipped elsewhere.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_bind_mount_of_the_same_file_system_stays() {
        use std::os::unix::fs::MetadataExt;
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let data = td.path().join("data");
        write(&data.join("precious"), 100);
        write(&td.path().join("secret.txt"), 7);
        let at = wt.join("target/debug/data");
        std::fs::create_dir_all(&at).unwrap();
        write(&wt.join("target/debug/big.o"), 30_000);
        write(&wt.join("target/debug/key"), 1);
        let Some(_inside) = Mounted::new(&["--bind"], Some(&data), &at) else {
            eprintln!("skipped: a bind mount needs root");
            return;
        };
        let _file = Mounted::new(&["--bind"], Some(&td.path().join("secret.txt")), &wt.join("target/debug/key")).expect("a file bind-mounted");
        assert_eq!(std::fs::metadata(&at).unwrap().dev(), std::fs::metadata(&wt).unwrap().dev(), "the same device: only the mount tells");
        let out = delete(&wt, &["target"], &id(&wt.join("target")), &mut |_| {}).unwrap();
        assert!(data.join("precious").exists() && at.join("precious").exists(), "nothing on the bind mount went");
        assert_eq!(std::fs::read_to_string(td.path().join("secret.txt")).unwrap(), "xxxxxxx");
        assert!(!wt.join("target/debug/big.o").exists(), "the rest went");
        assert_eq!(out.left, 2, "{out:?}");
        assert!(matches!(out.note.as_deref(), Some("a disk is mounted on target/debug/data" | "a disk is mounted on target/debug/key")), "{out:?}");
        // The folder itself bind-mounted: refused before anything.
        let nm = wt.join("node_modules");
        std::fs::create_dir_all(&nm).unwrap();
        let _whole = Mounted::new(&["--bind"], Some(&data), &nm).expect("bind-mounted");
        assert_eq!(delete(&wt, &["node_modules"], &id(&nm), &mut |_| {}), Err(Refused::Changed("a disk is mounted on node_modules".into())));
        assert!(data.join("precious").exists());
    }

    /// An entry that can't be deleted stays and is counted; the rest goes. (As root permissions
    /// don't stop deletes: skipped there.)
    #[cfg(unix)]
    #[test]
    fn what_cant_go_is_counted_and_the_rest_goes() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("skipped: root deletes past permissions");
            return;
        }
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        std::fs::create_dir_all(wt.join("build/locked")).unwrap();
        std::fs::write(wt.join("build/locked/x"), "x").unwrap();
        std::fs::write(wt.join("build/free"), "y").unwrap();
        std::fs::set_permissions(wt.join("build/locked"), std::fs::Permissions::from_mode(0o500)).unwrap();
        let out = delete(&wt, &["build"], &id(&wt.join("build")), &mut |_| {}).unwrap();
        std::fs::set_permissions(wt.join("build/locked"), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!wt.join("build/free").exists());
        assert!(wt.join("build/locked/x").exists());
        assert_eq!(out.left, 1);
        assert!(out.note.as_deref().is_some_and(|n| n.starts_with("build/locked/x")), "{out:?}");
    }

    /// Windows: the folder goes through handles, read-only files and nested folders too, freeing
    /// the files' lengths; a folder made again under its name is another one (its file id); a
    /// junction in it goes as a link while what it points to stays, and one on the way, or as the
    /// folder, is refused. (Where junctions can't be made, Wine, that part is skipped.)
    #[cfg(windows)]
    #[test]
    fn windows_deletes_through_handles_never_through_a_junction() {
        let td = tempfile::tempdir().unwrap();
        let wt = td.path().join("wt");
        let nm = wt.join("node_modules");
        write(&nm.join("a/b/c.js"), 3000);
        write(&nm.join("ro.txt"), 500);
        let mut perms = std::fs::metadata(nm.join("ro.txt")).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(nm.join("ro.txt"), perms).unwrap();
        let outside = td.path().join("outside");
        write(&outside.join("keep.txt"), 8);
        let junctions = platform::junction(&nm.join("zzz"), &outside);
        if let Err(e) = &junctions {
            eprintln!("skipped the junction inside: none can be made here ({e})");
        }
        let planned = id(&nm);
        let mut seen = 0;
        let out = delete(&wt, &["node_modules"], &planned, &mut |b| seen = b).unwrap();
        assert_eq!((out.left, out.note.as_deref()), (0, None), "{out:?}");
        assert!(!nm.exists(), "gone");
        assert_eq!((out.freed, seen), (3500, 3500));
        assert!(outside.join("keep.txt").exists(), "nothing behind the junction");

        write(&wt.join("target/x.o"), 10);
        let planned = id(&wt.join("target"));
        std::fs::rename(wt.join("target"), wt.join("old-target")).unwrap();
        write(&wt.join("target/y.o"), 10);
        assert_ne!(id(&wt.join("target")), planned);
        assert!(matches!(delete(&wt, &["target"], &planned, &mut |_| {}), Err(Refused::Changed(w)) if w.contains("replaced")));
        assert!(wt.join("target/y.o").exists());
        if junctions.is_ok() {
            write(&outside.join("node_modules/dep.js"), 8);
            let behind = id(&outside.join("node_modules"));
            platform::junction(&wt.join("web"), &outside).unwrap();
            assert_eq!(delete(&wt, &["web", "node_modules"], &behind, &mut |_| {}), Err(Refused::Changed("web is a link or no folder now".into())));
            platform::junction(&wt.join("dist"), &outside).unwrap();
            assert_eq!(delete(&wt, &["dist"], &id(&outside), &mut |_| {}), Err(Refused::Changed("dist is a link or no folder now".into())));
            assert!(outside.join("node_modules/dep.js").exists() && outside.join("keep.txt").exists());
            assert_eq!(id_of(&wt.join("dist"), &std::fs::symlink_metadata(wt.join("dist")).unwrap()), None, "a junction is never planned");
        }
    }
}
