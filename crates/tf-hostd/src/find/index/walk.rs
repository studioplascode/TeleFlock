//! Which files the session index reads (architecture §3.27 "Session index"): every omp transcript
//! on the host, found the way omp finds them.
//!
//! * **Sessions**: `<agent dir>/sessions/<folder>/<stamp>_<id>.jsonl`, each top-level session.
//! * **Archive**: `<agent dir>/archive/sessions/<folder>/<stamp>_<id>.jsonl.gz`, where `omp gc
//!   --archive` moves cold sessions (gzip-compressed; their artifacts dirs move along as they are).
//! * **Elsewhere**: session files omp recorded outside its folders (`--session-dir`, a session
//!   path), one absolute path per file of `<agent dir>/custom-session-files/`.
//!
//! A transcript's subagents keep theirs in its artifacts dir (its path without `.jsonl` /
//! `.jsonl.gz`): `<Name>.jsonl`, nested ones in `<Name>/<Name>.<Sub>.jsonl`, advisors'
//! `__advisor*.jsonl`, followed [`DEPTH_MAX`] deep like omp does. Symbolic links are never
//! followed (neither a transcript nor a folder), so nothing outside these folders is read.
//!
//! A pass lists again only the folders whose modification time moved (an entry added, removed or
//! renamed), and checks every transcript's size and identity.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::docs::ADVISOR;

/// Subagent transcripts followed below a session (omp's own limit).
pub const DEPTH_MAX: usize = 6;
/// A folder listed this soon after it last changed is listed again (coarse file times).
const RACY: Duration = Duration::from_secs(2);
/// Largest `custom-session-files` marker read (each holds one path).
const MARKER_MAX: u64 = 4096;

/// Which folder a transcript was found in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Root {
    Sessions = 0,
    Archive = 1,
    Elsewhere = 2,
}

impl Root {
    pub fn from_code(c: i64) -> Root {
        match c {
            1 => Root::Archive,
            2 => Root::Elsewhere,
            _ => Root::Sessions,
        }
    }
}

/// omp's folders the index reads.
#[derive(Debug, Clone)]
pub struct Roots {
    pub sessions: PathBuf,
    pub archive: PathBuf,
    pub markers: PathBuf,
}

impl Roots {
    pub fn of(agent_dir: &Path) -> Roots {
        Roots {
            sessions: agent_dir.join("sessions"),
            archive: agent_dir.join("archive").join("sessions"),
            markers: agent_dir.join("custom-session-files"),
        }
    }
}

/// One transcript file.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub path: PathBuf,
    /// Its top-level session's file (itself for a session's own transcript).
    pub main: PathBuf,
    /// A subagent transcript's name ([`ADVISOR`] for an advisor's); none for the session's own.
    pub label: Option<String>,
    pub root: Root,
    pub len: u64,
    pub ino: u64,
    /// Modification time, ms.
    pub mtime: i64,
}

impl Found {
    pub fn is_main(&self) -> bool {
        self.path == self.main
    }

    pub fn gz(&self) -> bool {
        is_gz(&self.path)
    }
}

pub fn is_gz(p: &Path) -> bool {
    p.extension().is_some_and(|e| e == "gz")
}

/// An omp transcript's file name.
pub fn is_transcript(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|n| n.ends_with(".jsonl") || n.ends_with(".jsonl.gz"))
}

/// A transcript's name without its extension.
fn stem(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    name.strip_suffix(".jsonl.gz")
        .or_else(|| name.strip_suffix(".jsonl"))
}

/// Where a transcript's subagents keep theirs: its path without the extension.
pub fn artifacts_dir(path: &Path) -> Option<PathBuf> {
    Some(path.with_file_name(stem(path)?))
}

/// A subagent transcript's name, from its file (`Review.Proto.jsonl` → `Review.Proto`).
pub fn label_of(path: &Path) -> String {
    match stem(path) {
        Some(s) if s.starts_with("__advisor") => ADVISOR.to_owned(),
        Some(s) => s.to_owned(),
        None => path.display().to_string(),
    }
}

#[cfg(unix)]
pub fn ino(m: &Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(m)
}

#[cfg(not(unix))]
pub fn ino(_: &Metadata) -> u64 {
    0
}

pub fn mtime_ms(m: &Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

struct Listing {
    stamp: SystemTime,
    at: SystemTime,
    transcripts: Vec<OsString>,
    dirs: Vec<OsString>,
}

/// Lists the transcripts, keeping each folder's listing while the folder is unchanged.
#[derive(Default)]
pub struct Walker {
    listings: HashMap<PathBuf, Listing>,
}

impl Walker {
    /// Every transcript in `roots`, sessions before their subagents.
    pub fn list(&mut self, roots: &Roots) -> Vec<Found> {
        let mut out = Vec::new();
        let mut visited = HashSet::new();
        for (dir, root) in [
            (&roots.sessions, Root::Sessions),
            (&roots.archive, Root::Archive),
        ] {
            let Some((_, buckets)) = self.listing(dir, &mut visited) else {
                continue;
            };
            for b in buckets {
                let bucket = dir.join(b);
                let Some((files, _)) = self.listing(&bucket, &mut visited) else {
                    continue;
                };
                for f in files {
                    self.session(&bucket.join(f), root, &mut out, &mut visited);
                }
            }
        }
        let mut seen: HashSet<PathBuf> = HashSet::new();
        for path in markers(&roots.markers) {
            if path.starts_with(&roots.sessions)
                || path.starts_with(&roots.archive)
                || !seen.insert(path.clone())
            {
                continue;
            }
            self.session(&path, Root::Elsewhere, &mut out, &mut visited);
        }
        self.listings.retain(|d, _| visited.contains(d));
        out
    }

    fn session(
        &mut self,
        main: &Path,
        root: Root,
        out: &mut Vec<Found>,
        visited: &mut HashSet<PathBuf>,
    ) {
        let Some(found) = stat(main, main, None, root) else {
            return;
        };
        out.push(found);
        self.subagents(main, main, root, 1, out, visited);
    }

    fn subagents(
        &mut self,
        of: &Path,
        main: &Path,
        root: Root,
        depth: usize,
        out: &mut Vec<Found>,
        visited: &mut HashSet<PathBuf>,
    ) {
        if depth > DEPTH_MAX {
            return;
        }
        let Some(dir) = artifacts_dir(of) else { return };
        let Some((files, _)) = self.listing(&dir, visited) else {
            return;
        };
        for f in files {
            let path = dir.join(f);
            if let Some(found) = stat(&path, main, Some(label_of(&path)), root) {
                out.push(found);
                self.subagents(&path, main, root, depth + 1, out, visited);
            }
        }
    }

    /// The transcripts and folders in `dir` (a real folder, not a link to one).
    fn listing(
        &mut self,
        dir: &Path,
        visited: &mut HashSet<PathBuf>,
    ) -> Option<(Vec<OsString>, Vec<OsString>)> {
        let meta = std::fs::symlink_metadata(dir)
            .ok()
            .filter(Metadata::is_dir)?;
        let stamp = meta.modified().ok()?;
        visited.insert(dir.to_path_buf());
        if let Some(l) = self.listings.get(dir)
            && l.stamp == stamp
            && l.at.duration_since(stamp).is_ok_and(|d| d >= RACY)
        {
            return Some((l.transcripts.clone(), l.dirs.clone()));
        }
        let mut transcripts = Vec::new();
        let mut dirs = Vec::new();
        for e in std::fs::read_dir(dir).ok()?.flatten() {
            let Ok(t) = e.file_type() else { continue };
            let name = e.file_name();
            if t.is_file() && is_transcript(&name) {
                transcripts.push(name);
            } else if t.is_dir() {
                dirs.push(name);
            }
        }
        transcripts.sort();
        self.listings.insert(
            dir.to_path_buf(),
            Listing {
                stamp,
                at: SystemTime::now(),
                transcripts: transcripts.clone(),
                dirs: dirs.clone(),
            },
        );
        Some((transcripts, dirs))
    }
}

/// A transcript, when it is a regular file (not a link).
fn stat(path: &Path, main: &Path, label: Option<String>, root: Root) -> Option<Found> {
    let m = std::fs::symlink_metadata(path)
        .ok()
        .filter(Metadata::is_file)?;
    Some(Found {
        path: path.to_path_buf(),
        main: main.to_path_buf(),
        label,
        root,
        len: m.len(),
        ino: ino(&m),
        mtime: mtime_ms(&m),
    })
}

/// The session files omp recorded outside its folders: one absolute path per marker file.
fn markers(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in rd.flatten() {
        if !e.file_type().is_ok_and(|t| t.is_file())
            || e.metadata().map_or(true, |m| m.len() > MARKER_MAX)
        {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(e.path()) else {
            continue;
        };
        let p = PathBuf::from(text.trim());
        if p.is_absolute() && !text.contains('\0') && p.file_name().is_some_and(is_transcript) {
            out.push(p);
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(p: &Path) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "{}\n").unwrap();
    }

    #[test]
    fn finds_sessions_subagents_archives_and_recorded_files_without_links() {
        let tmp = tempfile::tempdir().unwrap();
        let agent = tmp.path().join("agent");
        let roots = Roots::of(&agent);
        let main = roots.sessions.join("-w/1_a.jsonl");
        touch(&main);
        touch(&roots.sessions.join("-w/1_a/Explore.jsonl"));
        touch(&roots.sessions.join("-w/1_a/Explore/Explore.Deep.jsonl"));
        touch(&roots.sessions.join("-w/1_a/__advisor.default.jsonl"));
        touch(&roots.sessions.join("-w/1_a/notes.md"));
        let archived = roots.archive.join("-w/0_old.jsonl.gz");
        touch(&archived);
        touch(&roots.archive.join("-w/0_old/Sub.jsonl"));
        let elsewhere = tmp.path().join("custom/x.jsonl");
        touch(&elsewhere);
        std::fs::create_dir_all(&roots.markers).unwrap();
        std::fs::write(
            roots.markers.join("m1"),
            format!("{}\n", elsewhere.display()),
        )
        .unwrap();
        std::fs::write(roots.markers.join("m2"), "relative.jsonl").unwrap();
        std::fs::write(roots.markers.join("m3"), format!("{}", main.display())).unwrap();
        #[cfg(unix)]
        {
            // A link to a transcript outside, and a linked artifacts dir: neither is followed.
            let outside = tmp.path().join("secret.jsonl");
            touch(&outside);
            std::os::unix::fs::symlink(&outside, roots.sessions.join("-w/2_link.jsonl")).unwrap();
            touch(&tmp.path().join("elsewhere/Leak.jsonl"));
            touch(&roots.sessions.join("-w/3_b.jsonl"));
            std::os::unix::fs::symlink(tmp.path().join("elsewhere"), roots.sessions.join("-w/3_b"))
                .unwrap();
        }
        let mut w = Walker::default();
        let found = w.list(&roots);
        let rel = |f: &Found| {
            f.path
                .strip_prefix(tmp.path())
                .unwrap()
                .display()
                .to_string()
        };
        let mut names: Vec<(String, Option<String>, Root)> = found
            .iter()
            .map(|f| (rel(f), f.label.clone(), f.root))
            .collect();
        names.sort();
        let mut want = vec![
            (
                "agent/archive/sessions/-w/0_old.jsonl.gz".to_owned(),
                None,
                Root::Archive,
            ),
            (
                "agent/archive/sessions/-w/0_old/Sub.jsonl".to_owned(),
                Some("Sub".to_owned()),
                Root::Archive,
            ),
            (
                "agent/sessions/-w/1_a.jsonl".to_owned(),
                None,
                Root::Sessions,
            ),
            (
                "agent/sessions/-w/1_a/Explore.jsonl".to_owned(),
                Some("Explore".to_owned()),
                Root::Sessions,
            ),
            (
                "agent/sessions/-w/1_a/Explore/Explore.Deep.jsonl".to_owned(),
                Some("Explore.Deep".to_owned()),
                Root::Sessions,
            ),
            (
                "agent/sessions/-w/1_a/__advisor.default.jsonl".to_owned(),
                Some(ADVISOR.to_owned()),
                Root::Sessions,
            ),
            ("custom/x.jsonl".to_owned(), None, Root::Elsewhere),
        ];
        #[cfg(unix)]
        want.push((
            "agent/sessions/-w/3_b.jsonl".to_owned(),
            None,
            Root::Sessions,
        ));
        want.sort();
        assert_eq!(names, want);
        let deep = found
            .iter()
            .find(|f| f.label.as_deref() == Some("Explore.Deep"))
            .unwrap();
        assert_eq!(
            deep.main, main,
            "a nested transcript belongs to the top-level session"
        );
        assert!(
            found
                .iter()
                .find(|f| f.root == Root::Archive && f.is_main())
                .unwrap()
                .gz()
        );
        // Unchanged folders are not listed again, a new transcript in one is found.
        let again = w.list(&roots);
        assert_eq!(again.len(), found.len());
        std::thread::sleep(Duration::from_millis(20));
        touch(&roots.sessions.join("-w/1_a/Plan.jsonl"));
        assert!(
            w.list(&roots)
                .iter()
                .any(|f| f.label.as_deref() == Some("Plan"))
        );
    }
}
