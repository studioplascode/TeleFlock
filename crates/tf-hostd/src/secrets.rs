//! Secrets for agents, stored (architecture §3.38; wire types `tf_proto::secrets`, methods in
//! `ops/secrets.rs`). A value the user gives an omp agent lives in a file only the user can read,
//! never in the agent's transcript; the agent gets the file's path.
//!
//! One layout, which the bridge writes too (a secret the agent asked for with `request_secret`;
//! docs/bridge-protocol.md "Secrets"):
//!
//! ```text
//! <home>/secrets/                              0700
//! <home>/secrets/<omp session id>/             0700  one session's secrets
//! <home>/secrets/<omp session id>/<NAME>       0600  the value, byte for byte
//! <home>/secrets/<omp session id>/.meta/<NAME>.json  0600  {"source","created","note"}, no value
//! ```
//!
//! A value is written to `.tmp-<NAME>-<random>` beside it and renamed into place, so a reader sees
//! the old or the new value, never part of one. Names never start with a dot
//! (`tf_proto::valid_secret_name`): `.meta` and the temporaries never collide with a secret, and a
//! listing skips them. Names are unique per session regardless of case (a send of `token` replaces
//! `TOKEN`): omp's secret ids are lowercase. Listing reads the metadata and the file's size, never
//! the value.

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tf_proto::{valid_secret_name, Millis, SecretInfo, SecretSource, SECRET_NOTE_MAX, SECRET_VALUE_MAX};

use crate::secure;

/// `<home>/secrets`.
pub const DIR: &str = "secrets";
const META: &str = ".meta";

/// What a secret's metadata file holds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub source: SecretSource,
    pub created: Millis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// An omp session id fit to name a folder: `[A-Za-z0-9._-]`, not starting with a dot (omp's are
/// UUIDs), at most 128 bytes.
pub fn valid_session_id(sid: &str) -> bool {
    let b = sid.as_bytes();
    !b.is_empty() && b.len() <= 128 && b[0] != b'.' && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, what.to_owned())
}

/// `<home>/secrets/<sid>` (it may not exist).
pub fn session_dir(home: &Path, sid: &str) -> io::Result<PathBuf> {
    if !valid_session_id(sid) {
        return Err(invalid("not an omp session id"));
    }
    Ok(home.join(DIR).join(sid))
}

/// A note as it is kept: one line, trimmed, at most [`SECRET_NOTE_MAX`] characters; empty is none.
pub fn clean_note(note: Option<&str>) -> Option<String> {
    let one_line: String = note?.split_whitespace().collect::<Vec<_>>().join(" ");
    let kept: String = one_line.chars().take(SECRET_NOTE_MAX).collect();
    (!kept.is_empty()).then_some(kept)
}

/// The names in `dir` that equal `name` regardless of case.
fn same_names(dir: &Path, name: &str) -> io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry?;
        if let Some(n) = entry.file_name().to_str()
            && valid_secret_name(n)
            && n.eq_ignore_ascii_case(name)
        {
            out.push(n.to_owned());
        }
    }
    Ok(out)
}

/// The stored secret `name` regardless of case (a send of `token` finds `TOKEN`), when there is one.
pub fn find(home: &Path, sid: &str, name: &str) -> io::Result<Option<SecretInfo>> {
    let dir = session_dir(home, sid)?;
    Ok(match same_names(&dir, name)?.into_iter().next() {
        Some(n) => info(&dir, &n)?,
        None => None,
    })
}

/// Stores `value` as secret `name` of session `sid`: folders created owner-only, the value and then
/// its metadata written atomically. A secret of that name in any case is replaced (`true`).
pub fn store(home: &Path, sid: &str, name: &str, value: &[u8], source: SecretSource, note: Option<&str>, now: Millis) -> io::Result<(SecretInfo, bool)> {
    if !valid_secret_name(name) {
        return Err(invalid("not a secret name"));
    }
    if value.is_empty() || value.len() > SECRET_VALUE_MAX {
        return Err(invalid("a secret's value is empty or too large"));
    }
    let dir = session_dir(home, sid)?;
    let root = home.join(DIR);
    std::fs::create_dir_all(home)?;
    secure::ensure_private_dir(&root)?;
    secure::ensure_private_dir(&dir)?;
    let meta_dir = dir.join(META);
    secure::ensure_private_dir(&meta_dir)?;
    let others = same_names(&dir, name)?;
    let replaced = !others.is_empty();
    let suffix = &secure::new_secret()?[..12];
    secure::write_private_atomic(&dir.join(name), &dir.join(format!(".tmp-{name}-{suffix}")), value)?;
    let meta = Meta { source, created: now, note: clean_note(note) };
    let json = serde_json::to_vec(&meta).map_err(io::Error::other)?;
    secure::write_private_atomic(&meta_dir.join(format!("{name}.json")), &meta_dir.join(format!(".tmp-{name}-{suffix}")), &json)?;
    // The name in another case (`TOKEN` for `token`) goes; on a filesystem that ignores case the
    // write above replaced it already.
    for other in others.iter().filter(|o| o.as_str() != name) {
        if !dir.join(other).exists() || same_file(&dir.join(other), &dir.join(name)) {
            continue;
        }
        remove_one(&dir, other)?;
    }
    let info = info(&dir, name)?.ok_or_else(|| io::Error::other("the stored secret is gone"))?;
    Ok((info, replaced))
}

/// Whether `a` and `b` name one file (a filesystem that ignores case).
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// One secret's listing: its metadata and size; `None` when its file is gone. Never reads the value.
fn info(dir: &Path, name: &str) -> io::Result<Option<SecretInfo>> {
    let path = dir.join(name);
    let md = match std::fs::symlink_metadata(&path) {
        Ok(md) if md.is_file() => md,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta: Option<Meta> = std::fs::read(dir.join(META).join(format!("{name}.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let modified = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as Millis);
    Ok(Some(SecretInfo {
        name: name.to_owned(),
        path: path.display().to_string(),
        size: md.len(),
        created: meta.as_ref().map_or(modified, |m| m.created),
        // Without its metadata (written right after the value), it is one the user sent.
        source: meta.as_ref().map_or(SecretSource::Sent, |m| m.source),
        note: meta.and_then(|m| m.note),
    }))
}

/// Session `sid`'s secrets, oldest first; none when its folder does not exist.
pub fn list(home: &Path, sid: &str) -> io::Result<Vec<SecretInfo>> {
    let dir = session_dir(home, sid)?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
        if !valid_secret_name(&name) {
            continue;
        }
        if let Some(i) = info(&dir, &name)? {
            out.push(i);
        }
    }
    out.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

/// How many secrets session `sid` has (0 when its folder cannot be read).
pub fn count(home: &Path, sid: &str) -> u32 {
    list(home, sid).map_or(0, |l| l.len() as u32)
}

fn remove_one(dir: &Path, name: &str) -> io::Result<()> {
    match std::fs::remove_file(dir.join(META).join(format!("{name}.json"))) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    std::fs::remove_file(dir.join(name))
}

/// Deletes secret `name` of session `sid` (its exact name): false when there is none.
pub fn delete(home: &Path, sid: &str, name: &str) -> io::Result<bool> {
    if !valid_secret_name(name) {
        return Err(invalid("not a secret name"));
    }
    let dir = session_dir(home, sid)?;
    match std::fs::symlink_metadata(dir.join(name)) {
        Ok(md) if md.is_file() => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    remove_one(&dir, name)?;
    Ok(true)
}

/// Removes every secret of session `sid` and its folder (`chat.delete`): true when there was one.
pub fn forget_session(home: &Path, sid: &str) -> io::Result<bool> {
    let dir = session_dir(home, sid)?;
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Removes the secrets of every session but the `named` ones, once its folder is `age` old (a
/// younger one may be a session's that nothing shows yet): how many secrets went.
pub fn forget_unnamed(home: &Path, age: Duration, named: impl Fn(&str) -> bool) -> io::Result<u32> {
    let entries = match std::fs::read_dir(home.join(DIR)) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut gone = 0;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(sid) = name.to_str().filter(|s| valid_session_id(s) && !named(s)) else { continue };
        let old = entry.metadata()?.modified()?.elapsed().is_ok_and(|a| a >= age);
        if old {
            let n = count(home, sid);
            if forget_session(home, sid)? {
                gone += n;
            }
        }
    }
    Ok(gone)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "019b0c2e-7a1f-7e55-9d3e-aa01bb02cc03";

    fn home() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[cfg(unix)]
    fn mode(p: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    /// The folders are the user's alone, the file too, and it holds the value byte for byte.
    #[test]
    fn stores_owner_only_and_exactly() {
        let h = home();
        let value = b"  s3cr3t with spaces\n";
        let (info, replaced) = store(h.path(), SID, "DB_PASSWORD", value, SecretSource::Sent, Some("  staging\n db  "), 1_000).unwrap();
        assert!(!replaced);
        let dir = h.path().join(DIR).join(SID);
        assert_eq!(info.path, dir.join("DB_PASSWORD").display().to_string());
        assert_eq!((info.size, info.created, info.source, info.note.as_deref()), (value.len() as u64, 1_000, SecretSource::Sent, Some("staging db")));
        assert_eq!(std::fs::read(dir.join("DB_PASSWORD")).unwrap(), value);
        #[cfg(unix)]
        {
            assert_eq!(mode(&h.path().join(DIR)), 0o700);
            assert_eq!(mode(&dir), 0o700);
            assert_eq!(mode(&dir.join(META)), 0o700);
            assert_eq!(mode(&dir.join("DB_PASSWORD")), 0o600);
            assert_eq!(mode(&dir.join(META).join("DB_PASSWORD.json")), 0o600);
        }
        // Nothing but the value and its metadata: no temporary left, no value in the metadata.
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names.len(), 2, "{names:?}");
        let meta = std::fs::read_to_string(dir.join(META).join("DB_PASSWORD.json")).unwrap();
        assert!(!meta.contains("s3cr3t"), "{meta}");
    }

    /// A loose folder made before (another program, an older copy) is made the user's alone.
    #[cfg(unix)]
    #[test]
    fn tightens_loose_folders() {
        use std::os::unix::fs::PermissionsExt;
        let h = home();
        let dir = h.path().join(DIR).join(SID);
        std::fs::create_dir_all(&dir).unwrap();
        for d in [h.path().join(DIR), dir.clone()] {
            std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        store(h.path(), SID, "K", b"v", SecretSource::Requested, None, 1).unwrap();
        assert_eq!((mode(&h.path().join(DIR)), mode(&dir)), (0o700, 0o700));
    }

    #[test]
    fn refuses_bad_names_ids_and_values() {
        let h = home();
        for name in ["", ".meta", "..", "../x", "a/b", "-x", &"x".repeat(tf_proto::SECRET_NAME_MAX + 1)] {
            assert!(store(h.path(), SID, name, b"v", SecretSource::Sent, None, 1).is_err(), "{name:?}");
            assert!(delete(h.path(), SID, name).is_err(), "{name:?}");
        }
        for sid in ["", ".", "..", "../etc", "a/b", ".hidden", &"s".repeat(129)] {
            assert!(store(h.path(), sid, "K", b"v", SecretSource::Sent, None, 1).is_err(), "{sid:?}");
            assert!(list(h.path(), sid).is_err(), "{sid:?}");
        }
        assert!(store(h.path(), SID, "K", b"", SecretSource::Sent, None, 1).is_err());
        assert!(store(h.path(), SID, "K", &vec![b'x'; SECRET_VALUE_MAX + 1], SecretSource::Sent, None, 1).is_err());
        assert!(!h.path().join(DIR).join("..").join("etc").exists());
    }

    /// A second store replaces the value atomically; a name in another case is the same secret.
    #[test]
    fn replaces_by_name_regardless_of_case() {
        let h = home();
        store(h.path(), SID, "TOKEN", b"old", SecretSource::Sent, Some("first"), 1).unwrap();
        let (info, replaced) = store(h.path(), SID, "TOKEN", b"newer", SecretSource::Requested, None, 2).unwrap();
        assert!(replaced);
        assert_eq!((info.size, info.source, info.note), (5, SecretSource::Requested, None));
        let (info, replaced) = store(h.path(), SID, "token", b"lower", SecretSource::Sent, None, 3).unwrap();
        assert!(replaced);
        assert_eq!(info.name, "token");
        let all = list(h.path(), SID).unwrap();
        assert_eq!(all.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["token"]);
        assert_eq!(std::fs::read(&all[0].path).unwrap(), b"lower");
        assert_eq!(find(h.path(), SID, "Token").unwrap().map(|s| s.name), Some("token".into()));
    }

    /// The listing names, sizes, sources and notes, oldest first, and never holds a value; it skips
    /// what is no secret (temporaries, metadata, folders, links).
    #[test]
    fn lists_without_values() {
        let h = home();
        store(h.path(), SID, "B", b"bbbb-value", SecretSource::Requested, Some("asked"), 20).unwrap();
        store(h.path(), SID, "A", b"aaaa-value", SecretSource::Sent, None, 10).unwrap();
        let dir = h.path().join(DIR).join(SID);
        std::fs::write(dir.join(".tmp-C-123"), "half").unwrap();
        std::fs::create_dir(dir.join("SUBDIR")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("A"), dir.join("LINK")).unwrap();
        let all = list(h.path(), SID).unwrap();
        assert_eq!(all.iter().map(|s| (s.name.as_str(), s.size, s.source)).collect::<Vec<_>>(), [("A", 10, SecretSource::Sent), ("B", 10, SecretSource::Requested)]);
        assert_eq!(count(h.path(), SID), 2);
        let json = serde_json::to_string(&all).unwrap();
        assert!(!json.contains("aaaa-value") && !json.contains("bbbb-value"), "{json}");
        // Another session has none, and no folder.
        assert_eq!(list(h.path(), "other-session").unwrap(), vec![]);
        assert_eq!(count(h.path(), "other-session"), 0);
    }

    #[test]
    fn deletes_one_or_a_whole_session() {
        let h = home();
        store(h.path(), SID, "A", b"1", SecretSource::Sent, None, 1).unwrap();
        store(h.path(), SID, "B", b"2", SecretSource::Sent, None, 2).unwrap();
        assert!(delete(h.path(), SID, "A").unwrap());
        assert!(!delete(h.path(), SID, "A").unwrap());
        assert!(!delete(h.path(), SID, "b").unwrap(), "delete takes the exact name");
        let dir = h.path().join(DIR).join(SID);
        assert!(!dir.join(META).join("A.json").exists());
        assert_eq!(count(h.path(), SID), 1);
        assert!(forget_session(h.path(), SID).unwrap());
        assert!(!dir.exists());
        assert!(!forget_session(h.path(), SID).unwrap());
        assert!(h.path().join(DIR).exists(), "the secrets folder itself stays");
    }

    #[test]
    fn notes_are_one_bounded_line() {
        assert_eq!(clean_note(Some("  a\n\tb  ")), Some("a b".into()));
        assert_eq!(clean_note(Some(" \n ")), None);
        assert_eq!(clean_note(None), None);
        assert_eq!(clean_note(Some(&"é".repeat(SECRET_NOTE_MAX + 5))).unwrap().chars().count(), SECRET_NOTE_MAX);
    }
}
