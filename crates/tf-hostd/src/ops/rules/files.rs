//! The rule files tf-hostd writes (architecture §3.43 "Changes"): omp's user rules folder
//! (`<agent dir>/rules`) and a project's (`<project>/.omp/rules`), the folders omp loads rules
//! from and its `/omfg` saves them to. Nothing else is written: a name is a plain file name
//! (checked, never a path), the folder is created as omp's would be, a file that is a symbolic link
//! is never written through (it is the user's link: it shows read-only), and a change names the
//! content hash of the file it replaces, compared under [`FILES`] right before the write.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use sha2::Digest as _;
use tf_proto::{ApiError, InstallScope, RuleFile};

/// One change at a time: a hash comparison and the write it guards happen together.
pub(super) static FILES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The largest rule file read for editing or written.
pub(super) const MAX_TEXT: usize = 256 * 1024;

/// Windows device names: no file of such a name, with any extension, can exist there.
const DEVICES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

fn invalid_name(why: String) -> ApiError {
    ApiError::new("invalid_params", format!("name: {why}"))
        .with_hint("Use letters, digits, `-`, `_` and `.`, like omp's own rule names (`use-pnpm`).")
}

/// A name for a new rule file (`<name>.md`): what omp's own rule names look like, so the file is
/// portable (no Windows device names) and loads as that name (omp drops `.md` / `.mdc`; `RULES`
/// would hide omp's `RULES.md`).
pub(super) fn check_new_name(name: &str) -> Result<(), ApiError> {
    if name.is_empty() {
        return Err(invalid_name("empty".into()));
    }
    if name.chars().count() > 80 {
        return Err(invalid_name("longer than 80 characters".into()));
    }
    if !name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
        return Err(invalid_name(format!(
            "“{name}” must start with a letter, a digit or `_`"
        )));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || name.ends_with('.')
    {
        return Err(invalid_name(format!(
            "“{name}” has characters omp's rule names don't use"
        )));
    }
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".mdc") {
        return Err(invalid_name(
            "without `.md`: omp names a rule after its file".into(),
        ));
    }
    if name == "RULES" {
        return Err(invalid_name("`RULES` is omp's RULES.md".into()));
    }
    if DEVICES.contains(&lower.split('.').next().unwrap_or_default()) {
        return Err(invalid_name(format!("Windows reserves “{name}”")));
    }
    Ok(())
}

/// The name of a rule file that is there already (edited, renamed or deleted): one file name in the
/// folder, nothing more.
pub(super) fn check_file_name(name: &str) -> Result<(), ApiError> {
    let plain = !name.is_empty()
        && name.len() <= 250
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':') || c.is_control());
    if plain {
        Ok(())
    } else {
        Err(ApiError::new(
            "invalid_params",
            format!(
                "name: “{}” is not a rule file's name",
                crate::util::clip(name, 80)
            ),
        ))
    }
}

/// The folder `at`'s rules live in. A project is `folder` (canonical, from `ops::mcp::folder`);
/// the home folder is no project for omp (its `.omp` is omp's own).
pub(super) fn dir_of(
    agent_dir: &Path,
    at: InstallScope,
    folder: Option<&Path>,
) -> Result<PathBuf, ApiError> {
    match at {
        InstallScope::User => Ok(agent_dir.join("rules")),
        InstallScope::Project => {
            let f = folder.ok_or_else(|| {
                ApiError::new(
                    "invalid_params",
                    "cwd: a project rule needs the project's folder",
                )
                .with_hint("Pick the project first.")
            })?;
            let home = crate::paths::home_dir();
            if std::fs::canonicalize(&home).unwrap_or(home) == f {
                return Err(ApiError::new(
                    "invalid_params",
                    "Your home folder is no project for omp",
                )
                .with_hint("Keep the rule Global instead."));
            }
            Ok(f.join(".omp").join("rules"))
        }
    }
}

pub(super) fn hash_of(bytes: &[u8]) -> String {
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Why a rule file can't be edited here, as the list says it.
#[derive(Debug, PartialEq)]
pub(super) enum NotEditable {
    Link,
    TooLarge,
    NotText,
    /// Not a file (a folder named like a rule), or gone.
    Other,
}

impl NotEditable {
    pub(super) fn reason(&self) -> Option<&'static str> {
        match self {
            NotEditable::Link => Some("A link to another file: edit the file it points to."),
            NotEditable::TooLarge => Some("Larger than 256 KiB: edit it on the host."),
            NotEditable::NotText => Some("Not UTF-8 text: edit it on the host."),
            NotEditable::Other => None,
        }
    }
}

/// A rule file's text, when tf-hostd may change it: a regular file (never followed through a
/// link) of at most [`MAX_TEXT`] bytes of UTF-8.
pub(super) fn read_text(path: &Path) -> Result<String, NotEditable> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| NotEditable::Other)?;
    if meta.file_type().is_symlink() {
        return Err(NotEditable::Link);
    }
    if !meta.is_file() {
        return Err(NotEditable::Other);
    }
    if meta.len() > MAX_TEXT as u64 {
        return Err(NotEditable::TooLarge);
    }
    let bytes = std::fs::read(path).map_err(|_| NotEditable::Other)?;
    String::from_utf8(bytes).map_err(|_| NotEditable::NotText)
}

/// Whether `a` and `b` are the same folder, however they are spelled.
fn same_dir(a: &Path, b: &Path) -> bool {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    canon(a) == canon(b)
}

/// The listed rule at `path` named `name`, when it is a file directly in `dir` (`at`'s folder):
/// `Ok` with its text and hash when tf-hostd may change it, `Err` saying why not; `None` when it
/// lives elsewhere (another provider, a `RULES.md`, a built-in rule).
pub(super) fn editable(
    dir: &Path,
    at: InstallScope,
    name: &str,
    path: &Path,
) -> Option<Result<RuleFile, NotEditable>> {
    let file_name = path.file_name()?.to_str()?;
    if file_name != format!("{name}.md") && file_name != format!("{name}.mdc") {
        return None;
    }
    if !same_dir(path.parent()?, dir) {
        return None;
    }
    Some(read_text(path).map(|text| RuleFile {
        at,
        hash: hash_of(text.as_bytes()),
        text,
    }))
}

/// The file of the rule `name` in `dir`, `<name>.md` else `<name>.mdc`; with both there, the one
/// whose content hash is `hash`.
pub(super) fn existing(dir: &Path, name: &str, hash: Option<&str>) -> Option<PathBuf> {
    let found: Vec<PathBuf> = ["md", "mdc"]
        .iter()
        .map(|ext| dir.join(format!("{name}.{ext}")))
        .filter(|p| std::fs::symlink_metadata(p).is_ok())
        .collect();
    if let (Some(h), true) = (hash, found.len() > 1) {
        if let Some(p) = found
            .iter()
            .find(|p| read_text(p).is_ok_and(|t| hash_of(t.as_bytes()) == h))
        {
            return Some(p.clone());
        }
    }
    found.into_iter().next()
}

/// The file at `path` as it is now, checked against the hash the change was made from: its
/// permissions (to keep them), or why it can't be replaced.
pub(super) fn current(
    path: &Path,
    expected: &str,
    name: &str,
) -> Result<std::fs::Permissions, ApiError> {
    let text = read_text(path).map_err(|why| match why.reason() {
        Some(r) => ApiError::new("invalid_params", format!("{name}: {r}")),
        None => ApiError::new(
            "not_found",
            format!("No rule file named {name} here any more"),
        )
        .with_hint("Reload the rules."),
    })?;
    if hash_of(text.as_bytes()) != expected {
        return Err(ApiError::new(
            "conflict",
            format!("{name} changed on the host since it was read"),
        )
        .with_hint("Load the new version, or overwrite it with yours."));
    }
    std::fs::metadata(path)
        .map(|m| m.permissions())
        .map_err(|e| io_error(path, &e))
}

pub(super) fn io_error(path: &Path, e: &std::io::Error) -> ApiError {
    ApiError::new("io_error", format!("{}: {e}", path.display()))
}

/// Creates `at`'s rules folder the way omp's own would be: the user's owner-only (it is inside
/// omp's agent folder), a project's with the default permissions (it is meant to be committed).
pub(super) fn ensure_dir(dir: &Path, at: InstallScope) -> Result<(), ApiError> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    if at == InstallScope::User {
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    }
    #[cfg(not(unix))]
    let _ = at;
    b.create(dir).map_err(|e| io_error(dir, &e))
}

/// What a save does to the folder.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Change<'a> {
    Create,
    /// Replace the file whose hash this is.
    Edit(&'a str),
    /// Give the file `from` (whose hash is `hash`) the new name and text.
    Rename {
        from: &'a str,
        hash: &'a str,
    },
}

impl<'a> Change<'a> {
    /// The change a save asks for, its names checked: a new name must look like omp's own, an
    /// existing one only has to be a plain file name.
    pub(super) fn of(
        name: &str,
        hash: Option<&'a str>,
        from: Option<&'a str>,
    ) -> Result<Change<'a>, ApiError> {
        match (hash, from) {
            (None, None) => check_new_name(name).map(|()| Change::Create),
            (Some(hash), None) => check_file_name(name).map(|()| Change::Edit(hash)),
            (Some(hash), Some(from)) if from == name => {
                check_file_name(name).map(|()| Change::Edit(hash))
            }
            (Some(hash), Some(from)) => {
                check_file_name(from)?;
                check_new_name(name)?;
                Ok(Change::Rename { from, hash })
            }
            (None, Some(_)) => Err(ApiError::new(
                "invalid_params",
                "expectedHash: a rename names the hash of the file it renames",
            )),
        }
    }
}

fn gone(name: &str) -> ApiError {
    ApiError::new(
        "not_found",
        format!("No rule file named {name} here any more"),
    )
    .with_hint("Reload the rules.")
}

fn taken(name: &str) -> ApiError {
    ApiError::new(
        "already_exists",
        format!("A rule named {name} is there already"),
    )
    .with_hint("Pick another name, or edit that rule.")
}

/// Makes `change` in `dir` (`at`'s folder; the caller holds [`FILES`]); what changed, as a line.
pub(super) fn apply(
    dir: &Path,
    at: InstallScope,
    name: &str,
    text: &str,
    change: Change<'_>,
) -> Result<String, ApiError> {
    match change {
        Change::Create => {
            if existing(dir, name, None).is_some() {
                return Err(taken(name));
            }
            ensure_dir(dir, at)?;
            write(&dir.join(format!("{name}.md")), text, at, None, Mode::New)?;
            Ok(format!("Created {name}"))
        }
        Change::Edit(hash) => {
            let file = existing(dir, name, Some(hash)).ok_or_else(|| gone(name))?;
            let perms = current(&file, hash, name)?;
            write(&file, text, at, Some(perms), Mode::Replace)?;
            Ok(format!("Saved {name}"))
        }
        Change::Rename { from, hash } => {
            let old = existing(dir, from, Some(hash)).ok_or_else(|| gone(from))?;
            let perms = current(&old, hash, from)?;
            if existing(dir, name, None).is_some() {
                return Err(taken(name));
            }
            // Its kind stays: a Cursor-style `.mdc` stays one.
            let ext = if old.extension().is_some_and(|e| e == "mdc") {
                "mdc"
            } else {
                "md"
            };
            let new = dir.join(format!("{name}.{ext}"));
            write(&new, text, at, Some(perms), Mode::New)?;
            if let Err(e) = std::fs::remove_file(&old) {
                let _ = std::fs::remove_file(&new);
                return Err(io_error(&old, &e));
            }
            Ok(format!("Renamed {from} to {name}"))
        }
    }
}

/// Deletes the rule file `name` in `dir` when its hash is still `hash` (the caller holds [`FILES`]).
pub(super) fn delete(dir: &Path, name: &str, hash: &str) -> Result<(), ApiError> {
    let file = existing(dir, name, Some(hash)).ok_or_else(|| gone(name))?;
    current(&file, hash, name)?;
    std::fs::remove_file(&file).map_err(|e| io_error(&file, &e))
}

/// How a write treats a file already at the target.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Mode {
    /// Replace it (an edit: its hash was just compared).
    Replace,
    /// Fail with `already_exists` (a new rule, a rename): also when one appears while writing.
    New,
}

/// Writes `text` as `file`: a temporary file next to it (a dotfile, which omp never loads), flushed
/// and given `perms` (else owner-only for `at: user`, the default for a project), then renamed over
/// the file, or linked in place when it must be new.
pub(super) fn write(
    file: &Path,
    text: &str,
    at: InstallScope,
    perms: Option<std::fs::Permissions>,
    mode: Mode,
) -> Result<(), ApiError> {
    let dir = file
        .parent()
        .ok_or_else(|| ApiError::new("invalid_params", "no folder"))?;
    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("rule");
    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{name}.{}.{nanos}.tmp", std::process::id()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(
        &mut opts,
        if at == InstallScope::User {
            0o600
        } else {
            0o644
        },
    );
    #[cfg(not(unix))]
    let _ = at;
    let written = opts.open(&tmp).and_then(|mut f| {
        f.write_all(text.as_bytes())?;
        if let Some(p) = &perms {
            f.set_permissions(p.clone())?;
        }
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(io_error(file, &e));
    }
    let placed = match mode {
        Mode::Replace => std::fs::rename(&tmp, file),
        // A hard link never replaces what is there; a file system without links gets a rename after
        // one more look (only another program could have created it: tf-hostd holds `FILES`).
        Mode::New => match std::fs::hard_link(&tmp, file) {
            Ok(()) => {
                let _ = std::fs::remove_file(&tmp);
                Ok(())
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e),
            Err(_) if std::fs::symlink_metadata(file).is_ok() => {
                Err(std::io::ErrorKind::AlreadyExists.into())
            }
            Err(_) => std::fs::rename(&tmp, file),
        },
    };
    if let Err(e) = placed {
        let _ = std::fs::remove_file(&tmp);
        return Err(if e.kind() == std::io::ErrorKind::AlreadyExists {
            ApiError::new(
                "already_exists",
                format!("A rule file {name} is there already"),
            )
            .with_hint("Pick another name.")
        } else {
            io_error(file, &e)
        });
    }
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}
