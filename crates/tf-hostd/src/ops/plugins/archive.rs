//! Skills from an uploaded archive (`skills.inspectArchive`, `skills.installArchive`,
//! `skills.removeUploaded`; architecture §3.26 "Skills from an archive").
//!
//! Many skills ship as a zip with reference files and scripts; Claude's `.skill` is a zip whose top
//! folder is the skill. The app uploads it with `upload.*` (it lands owner-only under
//! `<home>/uploads/<day>/`) and these methods take the upload's id.
//!
//! - **Inspect** reads the archive's directory and each SKILL.md, unpacking nothing. A skill is a
//!   SKILL.md at the archive's top (then the whole archive is one skill), else one in each top-level
//!   folder, else (one folder wrapping everything) one in each folder inside that. Each skill comes
//!   with omp's reading of its frontmatter (`frontmatter.rs`), its files and size, the files omp's
//!   registry installer would ask about (executables, anything under `scripts/`), the folders of
//!   the same name in the user's and the project's skills folder, and what keeps it from being
//!   installed.
//! - **Install** unpacks the chosen skills as plain folders where omp loads hand-made ones
//!   (`<agent dir>/skills/<name>/`, `<project>/.omp/skills/<name>/`); omp's registry files
//!   (`skills.json`, `skills.lock.json`, its store) are never touched. Each skill is unpacked into a
//!   dot folder next to its place (omp's scan skips those) and renamed into place; a folder it
//!   replaces is swapped out in one step (Linux `renameat2(RENAME_EXCHANGE)`, elsewhere two renames)
//!   and deleted only then. The folder gets [`MARKER`]: lists show such skills as uploaded, and
//!   `removeUploaded` deletes only folders that have it.
//! - **Safety.** Refused before anything is written: entries other than stored or deflated regular
//!   files and folders (links, devices, encrypted entries), absolute paths, drive letters, `..`,
//!   control characters, a path listed twice or twice up to case and Unicode normalization (on macOS
//!   and Windows one would overwrite the other), more entries than [`Limits::entries`] (counted from
//!   the end record before the zip reader loads the directory), more than [`Limits::unpacked`]
//!   unpacked, a file over [`Limits::ratio_from`] unpacking to more than [`Limits::ratio`] times its
//!   packed size. Declared sizes are not trusted: unpacking stops at them and checks each file's
//!   CRC. Files are created new, never through an existing path, executable only where the archive
//!   marks them so (the umask applies).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tf_proto::{
    ApiError, ArchiveConflict, ArchiveScript, ArchiveSkill, InstallScope, Millis, SkillArchive, SkillArchiveInstallParams, SkillArchiveParams, SkillList,
    SkillRemoveUploadedParams, SkillsChanged, UploadedSkill,
};
use zip::{CompressionMethod, ZipArchive};

use super::frontmatter::{self, Value};
use super::{scope_folder, skills, Plugins, CHANGES};
use crate::ops::fs::io_error;
use crate::ops::mcp::folder;
use crate::ops::{upload, Ctx};
use crate::paths::Paths;
use crate::util::{clip, new_id, now_ms};

/// What an archive may hold.
#[derive(Debug, Clone, Copy)]
pub(super) struct Limits {
    /// The archive file's size.
    pub archive: u64,
    /// Entries (files and folders) it lists.
    pub entries: u64,
    /// What its files unpack to, together.
    pub unpacked: u64,
    /// A file unpacking to more than this …
    pub ratio_from: u64,
    /// … may unpack to at most this many times its packed size (a zip bomb's ratio is in the
    /// thousands; text compresses about tenfold).
    pub ratio: u64,
}

/// The app checks the size before uploading (`MAX_SKILL_ARCHIVE` in `src/features/plugins/model.ts`).
pub(super) const LIMITS: Limits = Limits { archive: 64 << 20, entries: 5000, unpacked: 256 << 20, ratio_from: 1 << 20, ratio: 200 };

/// A path inside the archive: bytes, one name's bytes, folder depth.
const MAX_PATH: usize = 1024;
const MAX_PART: usize = 255;
const MAX_DEPTH: usize = 32;
/// A SKILL.md larger than this isn't read.
const MAX_SKILL_MD: u64 = 1 << 20;
/// Skill names (the Agent Skills spec's limit; omp has none).
const MAX_NAME: usize = 64;
/// Files outside every skill that `leftOut` names.
const MAX_LEFT_OUT: usize = 50;
/// What hostd writes into the folder of a skill it unpacked.
pub(super) const MARKER: &str = ".teleflock-upload.json";
/// Unpacking happens in `<skills folder>/.tf-skill-<id>`, a replaced folder waits there to be
/// deleted; omp's scan skips dot folders.
const STAGING: &str = ".tf-skill-";
/// A staging folder this old is a crashed install's: the next install in that folder deletes it.
const STALE_STAGING: Duration = Duration::from_secs(60 * 60);

// ───────────────────────────── where skills go ─────────────────────────────

/// omp's skills folder for every session: `<agent dir>/skills`.
pub(super) fn user_dir(pl: &Plugins) -> PathBuf {
    pl.agent_dir.join("skills")
}

/// A project's skills folder: `<project>/.omp/skills`.
pub(super) fn project_dir(project: &Path) -> PathBuf {
    project.join(".omp").join("skills")
}

// ───────────────────────────── errors ─────────────────────────────

fn not_a_zip(name: &str, why: impl std::fmt::Display) -> ApiError {
    ApiError::new("not_a_zip", format!("{name} isn't a zip archive TeleFlock can read ({why})")).with_hint("Upload the skill as a .zip or .skill file.")
}

fn unsafe_entry(path: &str, why: &str) -> ApiError {
    ApiError::new("archive_unsafe", format!("“{}” {why}", clip(path, 160))).with_hint("Nothing was installed: a skill from an archive is plain files and folders.")
}

fn too_big(message: String) -> ApiError {
    ApiError::new("archive_too_big", message).with_hint("Nothing was installed.")
}

fn damaged(path: &str, why: impl std::fmt::Display) -> ApiError {
    ApiError::new("archive_damaged", format!("“{}” can't be unpacked: {why}", clip(path, 160))).with_hint("Upload the archive again; if that doesn't help, zip the skill folder anew.")
}

fn no_skill(name: &str) -> ApiError {
    ApiError::new("no_skill", format!("{name} has no SKILL.md at its top or in its top-level folders"))
        .with_hint("A skill is a folder with a SKILL.md in it: zip that folder, or several of them.")
}

fn mb(bytes: u64) -> String {
    if bytes < 1 << 20 {
        format!("{} KB", bytes.div_ceil(1 << 10))
    } else {
        format!("{:.1} MB", bytes as f64 / f64::from(1u32 << 20))
    }
}

// ───────────────────────────── reading the archive ─────────────────────────────

/// An archive entry that passed the checks.
#[derive(Debug, Clone)]
struct Entry {
    /// In the zip's directory.
    index: usize,
    /// `/`-separated and relative, without `.`, `..` or empty parts.
    path: String,
    dir: bool,
    size: u64,
    executable: bool,
}

struct Archive {
    name: String,
    size: u64,
    zip: ZipArchive<File>,
    entries: Vec<Entry>,
}

/// Case and Unicode normalization folded away: two paths with one key are one file on macOS and
/// Windows.
fn fold(s: &str) -> String {
    let nfkc = icu_normalizer::ComposingNormalizerBorrowed::new_nfkc();
    nfkc.normalize(&nfkc.normalize(s).to_lowercase()).into_owned()
}

/// What makes a file or folder name unusable on Windows, if anything.
fn windows_name_problem(name: &str) -> Option<&'static str> {
    if name.contains(['<', '>', ':', '"', '|', '?', '*']) {
        return Some("has a character Windows file names can't have");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("ends with a dot or a space, which Windows drops");
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit());
    device.then_some("is a name Windows reserves for a device")
}

/// The entry's path made plain, or why it is refused.
fn clean_path(raw: &str) -> Result<String, ApiError> {
    if raw.chars().any(char::is_control) {
        return Err(unsafe_entry(raw, "has a control character in its name"));
    }
    // Zip paths use `/`; some Windows tools write `\`.
    let unified = raw.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(unsafe_entry(raw, "is an absolute path"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in unified.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(unsafe_entry(raw, "climbs out of its folder (..)")),
            p => {
                let b = p.as_bytes();
                if parts.is_empty() && b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
                    return Err(unsafe_entry(raw, "names a drive"));
                }
                if p.len() > MAX_PART {
                    return Err(unsafe_entry(raw, "has a name longer than 255 bytes"));
                }
                if cfg!(windows) {
                    if let Some(why) = windows_name_problem(p) {
                        return Err(unsafe_entry(raw, why));
                    }
                }
                parts.push(p);
            }
        }
    }
    if parts.len() > MAX_DEPTH {
        return Err(unsafe_entry(raw, "is nested more than 32 folders deep"));
    }
    let path = parts.join("/");
    if path.len() > MAX_PATH {
        return Err(unsafe_entry(raw, "has a path longer than 1024 bytes"));
    }
    Ok(path)
}

/// What macOS's Finder adds to the archives it makes: never part of a skill.
fn is_junk(path: &str, dir: bool) -> bool {
    path == "__MACOSX" || path.starts_with("__MACOSX/") || (!dir && (path == ".DS_Store" || path.ends_with("/.DS_Store")))
}

/// Paths seen so far by their [`fold`] key (folders implied by a file's path too): the same file or
/// folder twice, a file that is also a folder, or two names only case or accents tell apart.
#[derive(Default)]
struct Seen(HashMap<String, (String, bool)>);

impl Seen {
    fn add(&mut self, path: &str, dir: bool) -> Result<(), ApiError> {
        let ancestors = path.match_indices('/').map(|(i, _)| (&path[..i], true));
        for (p, is_dir) in ancestors.chain(std::iter::once((path, dir))) {
            match self.0.get(&fold(p)) {
                None => {
                    self.0.insert(fold(p), (p.to_string(), is_dir));
                }
                Some((exact, was_dir)) if *was_dir && is_dir && exact == p => {}
                Some((exact, _)) if exact == p => return Err(unsafe_entry(p, "is listed twice, or as a file and as a folder")),
                Some((exact, _)) => {
                    return Err(unsafe_entry(p, &format!("and “{}” differ only in upper and lower case or accents: on macOS and Windows one would overwrite the other", clip(exact, 160))));
                }
            }
        }
        Ok(())
    }
}

/// The entry count of the archive's end record (its Zip64 end record's when it has one), read
/// before the zip reader loads the whole directory; `None`: there is no end record.
fn declared_entries(f: &mut File) -> io::Result<Option<u64>> {
    const END: [u8; 4] = *b"PK\x05\x06";
    const LOCATOR: [u8; 4] = *b"PK\x06\x07";
    const END64: [u8; 4] = *b"PK\x06\x06";
    let le16 = |b: &[u8], i: usize| u64::from(u16::from_le_bytes([b[i], b[i + 1]]));
    let le32 = |b: &[u8], i: usize| u64::from(u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]));
    let le64 = |b: &[u8], i: usize| u64::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], b[i + 6], b[i + 7]]);
    let len = f.seek(SeekFrom::End(0))?;
    let tail = len.min(22 + 65_535);
    let base = len - tail;
    f.seek(SeekFrom::Start(base))?;
    let mut buf = vec![0u8; tail as usize];
    f.read_exact(&mut buf)?;
    // The last end record whose comment fits the file.
    let Some(at) = (0..buf.len().saturating_sub(21)).rev().find(|&i| buf[i..i + 4] == END && i + 22 + le16(&buf, i + 20) as usize <= buf.len()) else {
        return Ok(None);
    };
    let entries = le16(&buf, at + 10);
    if entries != 0xffff && le32(&buf, at + 12) != 0xffff_ffff && le32(&buf, at + 16) != 0xffff_ffff {
        return Ok(Some(entries));
    }
    // Zip64: a locator right before the end record points at the Zip64 end record.
    let end_at = base + at as u64;
    if end_at < 20 {
        return Ok(Some(entries));
    }
    let mut locator = [0u8; 20];
    f.seek(SeekFrom::Start(end_at - 20))?;
    f.read_exact(&mut locator)?;
    if locator[..4] != LOCATOR {
        return Ok(Some(entries));
    }
    let record_at = le64(&locator, 8);
    if record_at.saturating_add(56) > end_at {
        return Ok(None);
    }
    let mut record = [0u8; 56];
    f.seek(SeekFrom::Start(record_at))?;
    f.read_exact(&mut record)?;
    Ok((record[..4] == END64).then(|| le64(&record, 32)))
}

impl Archive {
    /// Opens the archive and checks every entry (nothing is unpacked).
    fn open(path: &Path, name: &str, limits: &Limits) -> Result<Archive, ApiError> {
        let mut f = File::open(path).map_err(|e| io_error(e, path))?;
        let size = f.metadata().map_err(|e| io_error(e, path))?.len();
        if size > limits.archive {
            return Err(too_big(format!("{name} is {}; a skill archive can be up to {}", mb(size), mb(limits.archive))));
        }
        match declared_entries(&mut f) {
            Ok(Some(n)) if n > limits.entries => {
                return Err(too_big(format!("{name} lists {n} files and folders; a skill archive can list up to {}", limits.entries)));
            }
            Ok(Some(_)) => {}
            Ok(None) => return Err(not_a_zip(name, "it has no zip directory")),
            Err(e) => return Err(not_a_zip(name, e)),
        }
        f.seek(SeekFrom::Start(0)).map_err(|e| io_error(e, path))?;
        let mut zip = ZipArchive::new(f).map_err(|e| not_a_zip(name, e))?;
        if zip.len() as u64 > limits.entries {
            return Err(too_big(format!("{name} lists {} files and folders; a skill archive can list up to {}", zip.len(), limits.entries)));
        }
        if zip.has_duplicate_names() {
            return Err(unsafe_entry(name, "lists the same file twice"));
        }
        let mut entries = Vec::with_capacity(zip.len());
        let mut seen = Seen::default();
        let mut unpacked = 0u64;
        for index in 0..zip.len() {
            let file = zip.by_index_raw(index).map_err(|e| not_a_zip(name, e))?;
            let raw = file.name().map_err(|e| not_a_zip(name, e))?.into_owned();
            if file.encrypted() {
                return Err(ApiError::new("archive_unsupported", format!("“{}” is password-protected", clip(&raw, 160)))
                    .with_hint("Unpack the archive and zip the skill folder again without a password."));
            }
            let mode = file.unix_mode();
            let kind = mode.map_or(0, |m| m & 0o170_000);
            match kind {
                0 | 0o100_000 | 0o040_000 => {}
                0o120_000 => return Err(unsafe_entry(&raw, "is a symbolic link: a skill from an archive can only hold files and folders")),
                _ => return Err(unsafe_entry(&raw, "is a device or another special file")),
            }
            let dir = raw.ends_with('/') || raw.ends_with('\\') || kind == 0o040_000;
            let path = clean_path(&raw)?;
            if path.is_empty() {
                if dir {
                    continue;
                }
                return Err(unsafe_entry(&raw, "has no file name"));
            }
            if is_junk(&path, dir) {
                continue;
            }
            let size = if dir { 0 } else { file.size() };
            if !dir {
                if !matches!(file.compression(), CompressionMethod::Stored | CompressionMethod::Deflated) {
                    return Err(ApiError::new("archive_unsupported", format!("“{}” is compressed with {:?}, which TeleFlock can't unpack", clip(&path, 160), file.compression()))
                        .with_hint("Zip the skill folder again with the usual compression (Deflate)."));
                }
                let packed = file.compressed_size().max(1);
                if size > limits.ratio_from && size / packed > limits.ratio {
                    return Err(too_big(format!("“{}” would unpack from {} to {}: that looks like a zip bomb", clip(&path, 160), mb(packed), mb(size))));
                }
                unpacked = unpacked.saturating_add(size);
                if unpacked > limits.unpacked {
                    return Err(too_big(format!("{name} unpacks to more than {}; a skill archive can unpack to up to {}", mb(unpacked), mb(limits.unpacked))));
                }
            }
            seen.add(&path, dir)?;
            entries.push(Entry { index, path, dir, size, executable: !dir && mode.is_some_and(|m| m & 0o111 != 0) });
        }
        Ok(Archive { name: name.to_string(), size, zip, entries })
    }

    /// An entry's text: `None` when it is larger than `max`.
    fn read_text(&mut self, at: usize, max: u64) -> Result<Option<String>, ApiError> {
        let Entry { index, path, size, .. } = self.entries[at].clone();
        if size > max {
            return Ok(None);
        }
        let mut file = self.zip.by_index(index).map_err(|e| damaged(&path, e))?;
        let mut bytes = Vec::with_capacity(size as usize);
        (&mut file).take(max + 1).read_to_end(&mut bytes).map_err(|e| damaged(&path, e))?;
        Ok((bytes.len() as u64 <= max).then(|| String::from_utf8_lossy(&bytes).into_owned()))
    }
}

// ───────────────────────────── finding skills ─────────────────────────────

/// A skill the archive holds.
#[derive(Debug)]
struct Found {
    /// Its folder in the archive; `""`: the archive itself.
    root: String,
    /// Its SKILL.md (an index into the entries), named so up to case.
    skill_md: usize,
    /// What it installs: entry index and path in the skill's folder.
    files: Vec<(usize, String)>,
    /// Folders the archive lists inside it (kept when empty).
    dirs: Vec<String>,
}

fn is_skill_md(name: &str) -> bool {
    name.eq_ignore_ascii_case("SKILL.md")
}

/// The skills among `entries` (see the module doc for where they are looked for), and the files
/// outside all of them.
fn find(entries: &[Entry]) -> (Vec<Found>, Vec<String>) {
    let skill_md_in = |root: &str| {
        entries.iter().position(|e| {
            !e.dir
                && if root.is_empty() {
                    is_skill_md(&e.path)
                } else {
                    e.path.strip_prefix(root).and_then(|r| r.strip_prefix('/')).is_some_and(is_skill_md)
                }
        })
    };
    let folders_in = |prefix: &str| -> BTreeSet<String> {
        entries
            .iter()
            .filter_map(|e| {
                let rest = e.path.strip_prefix(prefix)?;
                match rest.split_once('/') {
                    Some((top, _)) => Some(top.to_string()),
                    None if e.dir => Some(rest.to_string()),
                    None => None,
                }
            })
            .collect()
    };
    let roots: Vec<String> = if skill_md_in("").is_some() {
        vec![String::new()]
    } else {
        let tops = folders_in("");
        let direct: Vec<String> = tops.iter().filter(|t| skill_md_in(t).is_some()).cloned().collect();
        let loose = entries.iter().any(|e| !e.dir && !e.path.contains('/'));
        match tops.first() {
            _ if !direct.is_empty() => direct,
            Some(wrapper) if tops.len() == 1 && !loose => {
                folders_in(&format!("{wrapper}/")).into_iter().map(|f| format!("{wrapper}/{f}")).filter(|r| skill_md_in(r).is_some()).collect()
            }
            _ => Vec::new(),
        }
    };
    let mut claimed = vec![false; entries.len()];
    let mut found = Vec::new();
    for root in roots {
        let Some(skill_md) = skill_md_in(&root) else { continue };
        let prefix = if root.is_empty() { String::new() } else { format!("{root}/") };
        let mut f = Found { root, skill_md, files: Vec::new(), dirs: Vec::new() };
        for (i, e) in entries.iter().enumerate() {
            let Some(rel) = e.path.strip_prefix(&prefix) else { continue };
            claimed[i] = true;
            if e.dir {
                f.dirs.push(rel.to_string());
            } else if rel != MARKER {
                f.files.push((i, rel.to_string()));
            }
        }
        found.push(f);
    }
    let left_out = entries.iter().zip(&claimed).filter(|(e, c)| !e.dir && !**c).map(|(e, _)| e.path.clone()).collect();
    (found, left_out)
}

/// Why `name` can't name a skill folder, if it can't: omp skips names with a slash and folders
/// starting with a dot; spaces and the like would make `/skill:<name>` untypable.
fn check_name(name: &str) -> Result<(), String> {
    let shown = clip(name, 80);
    if name.is_empty() {
        return Err("it has no name: its SKILL.md gives none, and neither does its folder".into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!("its name “{shown}” is longer than {MAX_NAME} characters"));
    }
    if name.contains(['/', '\\']) {
        return Err(format!("its name “{shown}” has a slash, so omp would skip it"));
    }
    if name.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("its name “{shown}” has spaces: a skill's name is words joined by hyphens, like pdf-forms"));
    }
    if name.starts_with('.') {
        return Err(format!("its name “{shown}” starts with a dot, so omp would skip its folder"));
    }
    if let Some(why) = windows_name_problem(name) {
        return Err(format!("its name “{shown}” {why}"));
    }
    Ok(())
}

/// The name a skill's SKILL.md gives (`None`: none, or not text).
fn given_name(fm: &frontmatter::Frontmatter) -> Option<String> {
    match fm.get("name") {
        Some(Value::Text(n)) if !n.trim().is_empty() => Some(n.trim().to_string()),
        _ => None,
    }
}

/// The skill's name in a SKILL.md on disk (its first 64 KiB).
fn declared_name(skill_md: &Path) -> Option<String> {
    let mut bytes = Vec::new();
    File::open(skill_md).ok()?.take(64 << 10).read_to_end(&mut bytes).ok()?;
    given_name(&frontmatter::parse(&String::from_utf8_lossy(&bytes))?)
}

impl Archive {
    /// What omp would make of each found skill, in order. A skill named like an earlier one gets a
    /// problem.
    fn describe(&mut self, found: &[Found]) -> Result<Vec<ArchiveSkill>, ApiError> {
        let stem = self.name.rsplit_once('.').map_or(self.name.as_str(), |(s, _)| s).to_string();
        let mut out: Vec<ArchiveSkill> = Vec::with_capacity(found.len());
        for f in found {
            let mut skill = self.describe_one(f, &stem)?;
            if skill.problem.is_none() && out.iter().any(|o| o.problem.is_none() && fold(&o.name) == fold(&skill.name)) {
                skill.problem = Some(format!("another skill in the archive is named “{}” too", skill.name));
            }
            out.push(skill);
        }
        Ok(out)
    }

    fn describe_one(&mut self, f: &Found, stem: &str) -> Result<ArchiveSkill, ApiError> {
        let md_path = self.entries[f.skill_md].path.clone();
        let md_name = md_path.rsplit('/').next().unwrap_or(&md_path).to_string();
        let folder = if f.root.is_empty() { stem } else { f.root.rsplit('/').next().unwrap_or(&f.root) };
        let mut name = folder.trim().to_string();
        let mut description = String::new();
        let mut problems: Vec<String> = Vec::new();
        if md_name != "SKILL.md" {
            problems.push(format!("its skill file is named “{md_name}”: omp only reads SKILL.md"));
        }
        match self.read_text(f.skill_md, MAX_SKILL_MD)? {
            None => problems.push("its SKILL.md is larger than 1 MB".into()),
            Some(text) => match frontmatter::parse(&text) {
                None => problems.push("its SKILL.md has no frontmatter: omp needs a --- block at its top with a name and a description".into()),
                Some(fm) => {
                    if let Some(n) = given_name(&fm) {
                        name = n;
                    }
                    match fm.get("description") {
                        Some(Value::Text(d)) if !d.trim().is_empty() => description = d.trim().to_string(),
                        Some(Value::Number(n)) => description.clone_from(n),
                        Some(Value::Bool(true)) => description = "true".into(),
                        Some(Value::Other) => problems.push("its SKILL.md's description isn't text".into()),
                        _ => problems.push("its SKILL.md has no description: omp skips skills without one".into()),
                    }
                    if fm.get("enabled") == Some(&Value::Bool(false)) {
                        problems.push("its SKILL.md switches it off (enabled: false), so omp wouldn't load it".into());
                    }
                }
            },
        }
        if let Err(why) = check_name(&name) {
            problems.push(why);
        }
        let bytes = f.files.iter().map(|(i, _)| self.entries[*i].size).sum();
        let scripts = f
            .files
            .iter()
            .filter(|(i, rel)| self.entries[*i].executable || rel.starts_with("scripts/"))
            .map(|(i, rel)| ArchiveScript { path: rel.clone(), executable: self.entries[*i].executable })
            .collect();
        Ok(ArchiveSkill {
            root: f.root.clone(),
            name,
            description,
            files: u32::try_from(f.files.len()).unwrap_or(u32::MAX),
            bytes,
            scripts,
            conflicts: Vec::new(),
            problem: problems.into_iter().next(),
        })
    }
}

/// Folders in a skills folder that hold a skill called `name`: named so (up to case and Unicode
/// normalization), or with a SKILL.md that gives that name.
fn conflicts_in(dir: &Path, scope: InstallScope, name: &str) -> Vec<ArchiveConflict> {
    let key = fold(name);
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<ArchiveConflict> = read
        .flatten()
        .filter_map(|entry| {
            let folder = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            // omp skips dot entries and loads folders (linked ones too).
            if folder.starts_with('.') || !path.is_dir() {
                return None;
            }
            let given = declared_name(&path.join("SKILL.md"));
            (fold(&folder) == key || given.as_deref().is_some_and(|g| fold(g) == key)).then(|| ArchiveConflict {
                scope,
                path: path.to_string_lossy().into_owned(),
                name: given,
                uploaded: path.join(MARKER).is_file(),
            })
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// `skills.inspectArchive` on a file: the skills in it, and for each the folders of the same name
/// in `scopes` (scope, skills folder).
pub(super) fn inspect_file(path: &Path, name: &str, scopes: &[(InstallScope, PathBuf)], limits: &Limits) -> Result<SkillArchive, ApiError> {
    let mut archive = Archive::open(path, name, limits)?;
    let (found, mut left_out) = find(&archive.entries);
    if found.is_empty() {
        return Err(no_skill(name));
    }
    let mut skills = archive.describe(&found)?;
    for s in skills.iter_mut().filter(|s| check_name(&s.name).is_ok()) {
        for (scope, dir) in scopes {
            s.conflicts.extend(conflicts_in(dir, *scope, &s.name));
        }
    }
    left_out.truncate(MAX_LEFT_OUT);
    Ok(SkillArchive { archive: name.to_string(), size: archive.size, unpacked: skills.iter().map(|s| s.bytes).sum(), skills, left_out })
}

// ───────────────────────────── installing ─────────────────────────────

/// One `skills.installArchive`: what goes where.
#[derive(Debug, Clone)]
pub(super) struct Job {
    pub archive: PathBuf,
    /// The archive's file name.
    pub name: String,
    pub sha256: String,
    pub scope: InstallScope,
    /// The scope's skills folder.
    pub dir: PathBuf,
    pub names: Option<Vec<String>>,
    pub replace: bool,
    /// Per skill name, the folders the review showed it replacing (`replace` only).
    pub replacing: BTreeMap<String, Vec<String>>,
    pub allow_scripts: bool,
    pub limits: Limits,
}

/// A skill put in place.
#[derive(Debug)]
pub(super) struct Placed {
    pub name: String,
    pub folder: PathBuf,
    pub replaced: bool,
    pub files: usize,
}

/// What [`MARKER`] holds.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    archive: String,
    installed_at: Millis,
    #[serde(default)]
    sha256: String,
    /// The skill's folder in the archive.
    #[serde(default)]
    root: String,
}

/// The skills a job installs: the named ones (each must be in the archive), else every one
/// without a problem; refused when one of them has a problem.
fn chosen(job: &Job, skills: &[ArchiveSkill]) -> Result<Vec<usize>, ApiError> {
    let picked: Vec<usize> = match &job.names {
        Some(names) => {
            let mut out = Vec::new();
            for n in names {
                let i = skills
                    .iter()
                    .position(|s| fold(&s.name) == fold(n.trim()))
                    .ok_or_else(|| ApiError::new("invalid_params", format!("names: {} has no skill named “{}”", job.name, clip(n, 80))))?;
                if !out.contains(&i) {
                    out.push(i);
                }
            }
            out
        }
        None => (0..skills.len()).filter(|&i| skills[i].problem.is_none()).collect(),
    };
    let invalid = |s: &ArchiveSkill| ApiError::new("skill_invalid", format!("“{}” can't be installed: {}", s.name, s.problem.as_deref().unwrap_or_default()));
    if picked.is_empty() {
        return Err(match skills.first() {
            Some(s) if job.names.is_none() => invalid(s),
            _ => ApiError::new("invalid_params", "names: pick a skill to install"),
        });
    }
    if let Some(&i) = picked.iter().find(|&&i| skills[i].problem.is_some()) {
        return Err(invalid(&skills[i]));
    }
    Ok(picked)
}

/// How the folders an install finds holding a skill's name differ from the ones the review showed
/// it replacing; `None` when they are the same.
fn unreviewed(found: &[ArchiveConflict], shown: &[String]) -> Option<String> {
    if let Some(c) = found.iter().find(|c| !shown.contains(&c.path)) {
        return Some(format!("{} holds a skill of that name, and the review didn't show it", c.path));
    }
    shown.iter().find(|p| !found.iter().any(|c| &c.path == *p)).map(|p| format!("{p} is no longer there"))
}

/// omp's script listing (`formatScriptApproval`) for the chosen skills that ship scripts.
fn scripts_listing(skills: &[&ArchiveSkill]) -> Option<String> {
    let lines: Vec<String> = skills
        .iter()
        .filter(|s| !s.scripts.is_empty())
        .flat_map(|s| {
            std::iter::once(format!("{} ships scripts:", s.name)).chain(s.scripts.iter().map(|f| format!("  {}{}", f.path, if f.executable { " (executable)" } else { "" })))
        })
        .collect();
    (!lines.is_empty()).then(|| clip(&lines.join("\n"), 4000))
}

/// `skills.installArchive` on a file (blocking).
pub(super) fn install_file(job: &Job) -> Result<Vec<Placed>, ApiError> {
    let mut archive = Archive::open(&job.archive, &job.name, &job.limits)?;
    let (found, _) = find(&archive.entries);
    if found.is_empty() {
        return Err(no_skill(&job.name));
    }
    let skills = archive.describe(&found)?;
    let picked = chosen(job, &skills)?;
    if !job.allow_scripts {
        if let Some(listing) = scripts_listing(&picked.iter().map(|&i| &skills[i]).collect::<Vec<_>>()) {
            return Err(ApiError::new("scripts_need_consent", listing).with_hint(
                "Its scripts run on the host with your user's rights whenever a session uses the skill. Install it only if you trust where it comes from.",
            ));
        }
    }
    // Everything checked before the first file is written.
    let mut taken: Vec<Vec<PathBuf>> = Vec::with_capacity(picked.len());
    for &i in &picked {
        let s = &skills[i];
        let found_there = conflicts_in(&job.dir, job.scope, &s.name);
        if let Some(c) = found_there.first().filter(|_| !job.replace) {
            return Err(ApiError::new("skill_exists", format!("A skill named “{}” is already in {}", s.name, c.path)).with_hint("Replace it, or remove it first."));
        }
        if job.replace {
            let shown = job.replacing.iter().find(|(k, _)| fold(k) == fold(&s.name)).map_or(&[][..], |(_, v)| v.as_slice());
            if let Some(why) = unreviewed(&found_there, shown) {
                return Err(ApiError::new("skill_exists", format!("“{}”: {why}", s.name)).with_hint("Look at the archive again: what it replaces changed since."));
            }
        }
        let target = job.dir.join(&s.name);
        if fs::symlink_metadata(&target).is_ok() && !found_there.iter().any(|c| same_entry(Path::new(&c.path), &target)) {
            return Err(ApiError::new("skill_exists", format!("{} is in the way: it isn't a skill folder", target.display())).with_hint("Move it away, then install again."));
        }
        taken.push(found_there.into_iter().map(|c| PathBuf::from(c.path)).collect());
    }
    fs::create_dir_all(&job.dir).map_err(|e| io_error(e, &job.dir))?;
    sweep_staging(&job.dir);
    let mut placed: Vec<Placed> = Vec::with_capacity(picked.len());
    for (k, &i) in picked.iter().enumerate() {
        match archive.unpack(&found[i], &skills[i], job, &taken[k]) {
            Ok(p) => placed.push(p),
            Err(e) if placed.is_empty() => return Err(e),
            Err(e) => {
                let done: Vec<&str> = placed.iter().map(|p| p.name.as_str()).collect();
                return Err(ApiError { message: format!("{} (installed before it: {})", e.message, done.join(", ")), ..e });
            }
        }
    }
    Ok(placed)
}

impl Archive {
    /// Unpacks one skill into a staging folder next to its place, then puts it there.
    fn unpack(&mut self, f: &Found, skill: &ArchiveSkill, job: &Job, taken: &[PathBuf]) -> Result<Placed, ApiError> {
        let staging = make_staging(&job.dir)?;
        let target = job.dir.join(&skill.name);
        let done = self.fill(f, &staging, job).and_then(|()| place(&staging, &target, taken).map_err(|e| io_error(e, &target)));
        match done {
            Ok(replaced) => Ok(Placed { name: skill.name.clone(), folder: target, replaced, files: f.files.len() }),
            Err(e) => {
                remove_quietly(&staging);
                Err(e)
            }
        }
    }

    /// The skill's folders and files in `staging`, and the marker.
    fn fill(&mut self, f: &Found, staging: &Path, job: &Job) -> Result<(), ApiError> {
        for d in &f.dirs {
            let p = under(staging, d);
            fs::create_dir_all(&p).map_err(|e| io_error(e, &p))?;
        }
        for (at, rel) in &f.files {
            let Entry { index, path, size, executable, .. } = self.entries[*at].clone();
            let dest = under(staging, rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| io_error(e, parent))?;
            }
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                options.mode(if executable { 0o777 } else { 0o666 });
            }
            #[cfg(not(unix))]
            let _ = executable;
            let mut out = options.open(&dest).map_err(|e| io_error(e, &dest))?;
            let mut file = self.zip.by_index(index).map_err(|e| damaged(&path, e))?;
            // The reader stops at the declared size and checks the CRC at the end.
            let n = io::copy(&mut (&mut file).take(size + 1), &mut out).map_err(|e| damaged(&path, e))?;
            if n != size {
                return Err(damaged(&path, format!("it unpacks to {n} bytes, not the {size} its entry gives")));
            }
        }
        let marker = Marker { archive: job.name.clone(), installed_at: now_ms(), sha256: job.sha256.clone(), root: f.root.clone() };
        let path = staging.join(MARKER);
        let json = serde_json::to_vec_pretty(&marker).map_err(|e| ApiError::new("internal", e.to_string()))?;
        fs::write(&path, json).map_err(|e| io_error(e, &path))
    }
}

/// `rel` (`/`-separated) under `base`.
fn under(base: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(base.to_path_buf(), |p, part| p.join(part))
}

/// A new, empty staging folder in `dir`.
fn make_staging(dir: &Path) -> Result<PathBuf, ApiError> {
    loop {
        let path = dir.join(format!("{STAGING}{}", new_id("")));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(io_error(e, dir)),
        }
    }
}

/// Deletes staging folders a crashed install left in `dir`.
fn sweep_staging(dir: &Path) {
    let Ok(read) = fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        let stale = entry.file_name().to_string_lossy().starts_with(STAGING)
            && entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > STALE_STAGING);
        if stale {
            remove_quietly(&entry.path());
        }
    }
}

/// Deletes a folder (a link: only the link) or a file, quietly.
fn remove_quietly(path: &Path) {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => {
            let _ = fs::remove_dir_all(path);
        }
        Ok(_) => {
            let _ = fs::remove_file(path);
        }
        Err(_) => {}
    }
}

/// The same directory entry: equal paths, or (case-insensitive file systems) one file.
fn same_entry(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        matches!((fs::symlink_metadata(a), fs::symlink_metadata(b)), (Ok(x), Ok(y)) if x.dev() == y.dev() && x.ino() == y.ino())
    }
    #[cfg(not(unix))]
    {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    }
}

/// Puts the unpacked `staging` folder at `target`. A folder already there (one of `taken`) is
/// swapped out in one step and deleted after; the other `taken` folders (the same skill name under
/// another folder name) are deleted once the new one is in place. True when something was replaced.
fn place(staging: &Path, target: &Path, taken: &[PathBuf]) -> io::Result<bool> {
    let occupied = fs::symlink_metadata(target).is_ok();
    if occupied {
        let old = swap_in(staging, target)?;
        remove_quietly(&old);
    } else {
        rename_new(staging, target)?;
    }
    for other in taken.iter().filter(|t| !same_entry(t, target)) {
        if fs::symlink_metadata(other).is_err() {
            continue;
        }
        // Out of omp's sight in one step, then deleted.
        let aside = aside_path(other);
        match fs::rename(other, &aside) {
            Ok(()) => remove_quietly(&aside),
            Err(e) => tracing::warn!(folder = %other.display(), "couldn't remove the replaced skill folder: {e}"),
        }
    }
    Ok(occupied || !taken.is_empty())
}

/// A free staging name next to `path`.
fn aside_path(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or(path);
    loop {
        let p = parent.join(format!("{STAGING}{}", new_id("old-")));
        if fs::symlink_metadata(&p).is_err() {
            return p;
        }
    }
}

#[cfg(target_os = "linux")]
fn renameat2(from: &Path, to: &Path, flags: libc::c_uint) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: two NUL-terminated paths that outlive the call; AT_FDCWD resolves them as rename(2) does.
    let rc = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), flags) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// `renameat2` isn't there (an old kernel, a file system without it).
#[cfg(target_os = "linux")]
fn unsupported(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP))
}

/// Renames `from` to `to`, which must not exist.
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    match renameat2(from, to, libc::RENAME_NOREPLACE) {
        Err(e) if unsupported(&e) => {}
        other => return other,
    }
    fs::rename(from, to)
}

/// Puts `new` at `target` in place of the folder there; answers where the old folder is now.
fn swap_in(new: &Path, target: &Path) -> io::Result<PathBuf> {
    #[cfg(target_os = "linux")]
    match renameat2(new, target, libc::RENAME_EXCHANGE) {
        Ok(()) => return Ok(new.to_path_buf()),
        Err(e) if unsupported(&e) => {}
        Err(e) => return Err(e),
    }
    // Two renames: the old folder aside (put back if the new one can't follow), the new one in.
    let aside = aside_path(target);
    fs::rename(target, &aside)?;
    if let Err(e) = fs::rename(new, target) {
        let _ = fs::rename(&aside, target);
        return Err(e);
    }
    Ok(aside)
}

// ───────────────────────────── removing ─────────────────────────────

/// What `skills.removeUploaded` deleted.
#[derive(Debug)]
pub(super) struct Removed {
    pub name: String,
    /// The project whose sessions it concerns (`None`: every session).
    pub reach: Option<PathBuf>,
}

/// Deletes the folder of a skill hostd unpacked (`skill_md` is its SKILL.md or the folder): it must
/// sit right in `user` (omp's user skills folder) or in one of `projects` (skills folder, project),
/// be a real folder, and hold [`MARKER`].
pub(super) fn remove_folder(skill_md: &Path, user: &Path, projects: &[(PathBuf, PathBuf)]) -> Result<Removed, ApiError> {
    let folder = if skill_md.file_name().is_some_and(|n| n == "SKILL.md") { skill_md.parent().unwrap_or(skill_md) } else { skill_md };
    let name = folder.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let meta = fs::symlink_metadata(folder).map_err(|e| io_error(e, folder))?;
    let refuse = |why: &str| ApiError::new("invalid_params", format!("{}: {why}", folder.display())).with_hint("TeleFlock removes only the skill folders it unpacked from an archive.");
    if !meta.is_dir() {
        return Err(refuse("not a folder"));
    }
    let real = |p: &Path| fs::canonicalize(p).ok();
    let parent = folder.parent().and_then(real);
    let reach = if parent.is_some() && parent == real(user) {
        None
    } else {
        match projects.iter().find(|(dir, _)| parent.is_some() && parent == real(dir)) {
            Some((_, project)) => Some(project.clone()),
            None => return Err(refuse("not in omp's skills folder or this project's")),
        }
    };
    if !folder.join(MARKER).is_file() {
        return Err(refuse("this skill wasn't installed from an archive"));
    }
    let aside = aside_path(folder);
    fs::rename(folder, &aside).map_err(|e| io_error(e, folder))?;
    remove_quietly(&aside);
    Ok(Removed { name, reach })
}

// ───────────────────────────── lists ─────────────────────────────

/// The marker of a skill folder hostd unpacked.
pub(super) fn uploaded(folder: &Path) -> Option<UploadedSkill> {
    let mut bytes = Vec::new();
    File::open(folder.join(MARKER)).ok()?.take(16 << 10).read_to_end(&mut bytes).ok()?;
    let m: Marker = serde_json::from_slice(&bytes).ok()?;
    Some(UploadedSkill { archive: m.archive, installed_at: m.installed_at })
}

/// Marks the skills of omp's own folders that hostd unpacked from an archive, and says this host
/// installs archives. Blocking: a small read per such skill.
pub(super) fn mark_uploaded(list: &mut SkillList) {
    for s in list.skills.iter_mut().filter(|s| s.provider == "native") {
        s.uploaded = Path::new(&s.path).parent().and_then(uploaded);
    }
    list.archives = Some(true);
}

/// What the list read after an install says about the skills put in place: one omp doesn't load,
/// or lists under another name.
fn verify(list: &SkillList, placed: &[Placed]) -> Option<String> {
    let mut notes = Vec::new();
    for p in placed {
        let md = p.folder.join("SKILL.md");
        let listed = list.skills.iter().find(|s| {
            let path = Path::new(&s.path);
            path == md || fs::canonicalize(path).ok().is_some_and(|a| fs::canonicalize(&md).ok() == Some(a))
        });
        match listed {
            Some(s) if s.name != p.name => notes.push(format!("omp lists “{}” as “{}”: another skill has its name.", p.name, s.name)),
            Some(_) => {}
            None => {
                let folder = p.folder.to_string_lossy();
                let why = list.warnings.iter().find(|w| w.contains(&*folder));
                notes.push(match why {
                    Some(w) => format!("omp doesn't load “{}”: {}", p.name, clip(w, 300)),
                    None => format!("omp doesn't list “{}”.", p.name),
                });
            }
        }
    }
    (!notes.is_empty()).then(|| notes.join(" "))
}

// ───────────────────────────── methods ─────────────────────────────

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, ApiError> + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| ApiError::new("internal", format!("skill archive task: {e}")))?
}

/// The archive behind a finished upload: its file, its name on the host, its SHA-256. Blocking.
fn uploaded_archive(paths: &Paths, id: &str) -> Result<(PathBuf, String, String), ApiError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(ApiError::new("invalid_params", "uploadId: empty"));
    }
    let done = upload::finished_file(paths, id).map_err(|e| ApiError { hint: Some("Upload the archive again.".into()), ..e })?;
    let path = PathBuf::from(&done.path);
    let name = path.file_name().map_or_else(|| "The archive".to_string(), |n| n.to_string_lossy().into_owned());
    Ok((path, name, done.sha256))
}

pub(super) async fn inspect(ctx: &Ctx, pl: &Plugins, p: SkillArchiveParams) -> Result<SkillArchive, ApiError> {
    let mut scopes = vec![(InstallScope::User, user_dir(pl))];
    if let Some(project) = folder(p.cwd.as_deref())? {
        scopes.push((InstallScope::Project, project_dir(&project)));
    }
    let paths = ctx.paths.clone();
    blocking(move || {
        let (file, name, _) = uploaded_archive(&paths, &p.upload_id)?;
        inspect_file(&file, &name, &scopes, &LIMITS)
    })
    .await
}

pub(super) async fn install(ctx: &Ctx, pl: &Plugins, p: SkillArchiveInstallParams) -> Result<SkillsChanged, ApiError> {
    let shown = folder(p.cwd.as_deref())?;
    let project = scope_folder(p.scope, p.cwd.as_deref())?;
    let dir = project.as_deref().map_or_else(|| user_dir(pl), project_dir);
    let paths = ctx.paths.clone();
    let placed = {
        let _one = CHANGES.lock().await;
        blocking(move || {
            let (archive, name, sha256) = uploaded_archive(&paths, &p.upload_id)?;
            install_file(&Job {
                archive,
                name,
                sha256,
                scope: p.scope,
                dir,
                names: p.names,
                replace: p.replace == Some(true),
                replacing: p.replacing.unwrap_or_default(),
                allow_scripts: p.allow_scripts == Some(true),
                limits: LIMITS,
            })
        })
        .await?
    };
    let changes = placed
        .iter()
        .map(|x| {
            let files = format!("{} file{}", x.files, if x.files == 1 { "" } else { "s" });
            if x.replaced {
                format!("{}: replaced ({files})", x.name)
            } else {
                format!("+ {} ({files})", x.name)
            }
        })
        .collect();
    let mut changed = skills::answer(ctx, pl, shown, Some(project), changes, None).await?;
    changed.note = verify(&changed.list, &placed);
    Ok(changed)
}

pub(super) async fn remove(ctx: &Ctx, pl: &Plugins, p: SkillRemoveUploadedParams) -> Result<SkillsChanged, ApiError> {
    let shown = folder(p.cwd.as_deref())?;
    let raw = p.path.trim();
    if !Path::new(raw).is_absolute() {
        return Err(ApiError::new("invalid_params", format!("path: `{}` is not an absolute path", clip(raw, 200))));
    }
    let path = PathBuf::from(raw);
    let user = user_dir(pl);
    // The skills folders sessions in the shown project load: its own and its parents'.
    let projects: Vec<(PathBuf, PathBuf)> = shown.iter().flat_map(|f| f.ancestors()).map(|a| (project_dir(a), a.to_path_buf())).collect();
    let removed = {
        let _one = CHANGES.lock().await;
        blocking(move || remove_folder(&path, &user, &projects)).await?
    };
    skills::answer(ctx, pl, shown, Some(removed.reach), vec![format!("- {}", removed.name)], None).await
}

#[cfg(all(test, unix))]
#[path = "archive_tests.rs"]
mod tests;
