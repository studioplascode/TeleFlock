//! `session.artifacts` / `session.artifact` / `session.writeLocal` (architecture §3.20): the files an
//! omp session and its subagents wrote into the session's artifacts dir (`<session>.jsonl` →
//! `<session>/`), and nothing outside it; `session.writeLocal` adds one: a pasted text saved as
//! `local://paste-<n>.md`.
//!
//! * `local`: every regular file under the session's `local://` root (omp `resolveLocalRoot`:
//!   `<artifacts>/local`; on Windows a root of 180+ UTF-16 units is `%TEMP%/omp-local/<session id>`).
//! * `agent`: subagent outputs, `<id>.md` next to the subagent's `<id>.jsonl` transcript; nested
//!   subagents live in their parent's dir (`<A>/<A>.<B>.md`), at most 6 levels down.
//! * `handoff`: `handoff-<time>.md` at the top of the artifacts dir (omp's saved auto handoffs).
//!
//! Symlinks are never followed while listing (omp's own listing skips them too); a read resolves the
//! requested name inside its kind's root and refuses anything whose real path leaves that root.
//! Parked agents (pane closed) keep their artifacts: both methods work for them. Blocking I/O runs
//! on the blocking pool.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use tf_proto::{ApiError, ArtifactContent, ArtifactFile, ArtifactKind, ArtifactParams, LocalWriteParams, LocalWritten, Millis, SessionArtifacts};

use crate::ops::fs::io_error;
use crate::ops::Ctx;

/// Files listed at most (newest first), logs not counted.
const MAX_FILES: usize = 500;
/// `.log` files listed at most (the newest): omp writes one per truncated tool result, thousands in a
/// long session, and they must never crowd the reports, plans and outputs out of the list.
const MAX_LOGS: usize = 100;
/// Directory entries one listing looks at, at most (a runaway `local://` tree stays cheap).
const MAX_VISITS: usize = 20_000;
/// `.log` entries one listing counts, at most, on a budget of their own: a directory full of them
/// does not use up the visits before the other files are seen. Past it logs are not counted.
const MAX_LOG_VISITS: usize = 50_000;
/// `local://` directory depth.
const LOCAL_DEPTH: usize = 16;
/// Nested subagents (`crate::artifacts` walks transcripts as deep).
const AGENT_DEPTH: usize = 6;
/// Bytes read for a `.md` file's heading or an `.html` file's `<title>`.
const TITLE_BYTES: u64 = 4096;
/// Bytes that decide whether a file is text (omp's `LOCAL_TEXT_SNIFF_BYTES`).
const SNIFF_BYTES: usize = 8 * 1024;
const DEFAULT_READ: u64 = 1 << 20;
const MIN_READ: u64 = 4 << 10;
const MAX_READ: u64 = 4 << 20;
/// `base64` and ranged reads (images, media, the files a presented page references): 8 MiB is
/// 11 MiB on the wire.
const MAX_DATA_READ: u64 = 8 << 20;
const MAX_NAME: usize = 1024;
/// omp `WINDOWS_LOCAL_ROOT_MAX_CHARS`.
const WINDOWS_LOCAL_ROOT_MAX_CHARS: usize = 180;
/// omp's `BINARY_FILE_EXTENSIONS` (local-protocol.ts): never decoded as text.
const BINARY_EXTENSIONS: &[&str] = &[
    "7z", "avi", "bmp", "bz2", "db", "doc", "docx", "gif", "gz", "ico", "jpeg", "jpg", "m4v", "mkv", "mov", "mp4", "pdf", "png", "ppt", "pptx",
    "rar", "sqlite", "tgz", "webm", "webp", "wmv", "xls", "xlsx", "xz", "zip",
];

/// Where a session's artifacts live on the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SessionPaths {
    /// `<session>.jsonl` without `.jsonl`.
    pub dir: PathBuf,
    /// Its `local://` root.
    pub local_root: PathBuf,
}

impl SessionPaths {
    /// omp's layout for the session file `file` (`…/<ts>_<id>.jsonl`); `None` for anything else.
    pub fn of(file: &Path, session_id: Option<&str>, windows: bool) -> Option<Self> {
        let name = file.file_name()?.to_str()?;
        let stem = name.strip_suffix(".jsonl").filter(|s| !s.is_empty())?;
        let dir = file.with_file_name(stem);
        let local = dir.join("local");
        let long = local.to_string_lossy().encode_utf16().count() >= WINDOWS_LOCAL_ROOT_MAX_CHARS;
        let local_root = if windows && long {
            let sid = session_id.map(str::to_owned).or_else(|| stem.rsplit_once('_').map(|(_, id)| id.to_owned()));
            std::env::temp_dir().join("omp-local").join(safe_session_id(sid.as_deref()))
        } else {
            local
        };
        Some(Self { dir, local_root })
    }

    fn root(&self, kind: ArtifactKind) -> &Path {
        match kind {
            ArtifactKind::Local => &self.local_root,
            ArtifactKind::Agent | ArtifactKind::Handoff => &self.dir,
        }
    }
}

/// omp `safeSessionId`.
fn safe_session_id(sid: Option<&str>) -> String {
    let safe: String = sid.unwrap_or("session").chars().map(|c| if c.is_ascii_alphanumeric() || "_.-".contains(c) { c } else { '_' }).collect();
    if safe.is_empty() || safe == "." || safe == ".." { "session".into() } else { safe }
}

// ───────────────────────────── methods ─────────────────────────────

pub async fn list(ctx: &Ctx, agent_id: &str) -> Result<SessionArtifacts, ApiError> {
    let Some(paths) = session_paths(ctx, agent_id)? else {
        return Ok(SessionArtifacts { dir: None, local_root: None, files: Vec::new(), truncated: false, logs_omitted: None });
    };
    tokio::task::spawn_blocking(move || list_paths(&paths)).await.map_err(|e| ApiError::new("internal", format!("listing artifacts: {e}")))
}

pub async fn read(ctx: &Ctx, p: ArtifactParams) -> Result<ArtifactContent, ApiError> {
    let paths = session_paths(ctx, &p.agent_id)?.ok_or_else(|| ApiError::new("not_found", "this session has no artifacts yet"))?;
    let (how, max) = read_plan(&p);
    tokio::task::spawn_blocking(move || read_artifact_as(&paths, p.kind, &p.name, max, how))
        .await
        .map_err(|e| ApiError::new("internal", format!("reading an artifact: {e}")))?
}

/// What a request asks to read, and how many bytes at most: an `offset` is a range (base64,
/// whatever `base64` says), else `base64` or text; `maxBytes` clamped to 4 KiB..its cap.
fn read_plan(p: &ArtifactParams) -> (ReadAs, u64) {
    let how = match (p.offset, p.base64) {
        (Some(at), _) => ReadAs::Range(at),
        (None, Some(true)) => ReadAs::Base64,
        (None, _) => ReadAs::Text,
    };
    let cap = if how == ReadAs::Text { MAX_READ } else { MAX_DATA_READ };
    (how, p.max_bytes.unwrap_or(DEFAULT_READ).clamp(MIN_READ, cap))
}

/// The artifacts of an omp agent's session, live or parked (`None`: omp names no session file yet).
fn session_paths(ctx: &Ctx, agent_id: &str) -> Result<Option<SessionPaths>, ApiError> {
    let a = ctx.state.agent(agent_id).ok_or_else(|| ApiError::new("not_found", format!("no agent `{agent_id}`")))?;
    if a.kind != "omp" {
        return Err(ApiError::new("unsupported", format!("`{}` is a {} agent; only omp sessions have artifacts", a.name, a.kind)));
    }
    let file = a.parked.as_ref().map(|p| p.session_file.clone()).or_else(|| a.omp.as_ref().and_then(|o| o.session_file.clone()));
    let sid = a.omp.as_ref().and_then(|o| o.session_id.clone());
    Ok(file.and_then(|f| SessionPaths::of(Path::new(&f), sid.as_deref(), cfg!(windows))))
}

// ───────────────────────────── writing ─────────────────────────────

/// `session.writeLocal` (omp's `#attachPasteAsFile`, which picks the first free `paste-<n>.md` in
/// the session's `local://` root): the text, 1 B to 4 MiB.
const MAX_LOCAL_WRITE: usize = 4 << 20;
/// `paste-<n>.md` names tried before giving up (a writer racing this one takes the next free one).
const WRITE_TRIES: u32 = 1000;

pub async fn write_local(ctx: &Ctx, p: LocalWriteParams) -> Result<LocalWritten, ApiError> {
    check_paste(&p.text)?;
    let paths = session_paths(ctx, &p.agent_id)?
        .ok_or_else(|| ApiError::new("not_found", "this session has no session file yet").with_hint("Send it a message first, or attach the paste as a block"))?;
    let text = p.text;
    let (name, path, size) = tokio::task::spawn_blocking(move || write_paste(&paths.local_root, &text))
        .await
        .map_err(|e| ApiError::new("internal", format!("saving a paste: {e}")))??;
    tracing::info!(agent = %p.agent_id, name, bytes = size, "pasted text saved");
    Ok(LocalWritten { url: format!("local://{name}"), path: path.display().to_string(), name, size })
}

/// Refuses an empty or oversized text before anything touches the disk.
fn check_paste(text: &str) -> Result<(), ApiError> {
    if text.is_empty() {
        return Err(ApiError::new("invalid_params", "nothing to save"));
    }
    if text.len() > MAX_LOCAL_WRITE {
        return Err(ApiError::new(
            "invalid_params",
            format!("the text is {:.1} MiB; a paste can be at most {} MiB", text.len() as f64 / f64::from(1u32 << 20), MAX_LOCAL_WRITE >> 20),
        ));
    }
    Ok(())
}

/// Saves `text` as the next `paste-<n>.md` in `root` (blocking): `n` is one past the largest
/// `paste-<n>.md` among the top-level entries (gaps are not refilled). A missing root is created
/// (0700); an existing one is left as it is (omp owns it). The file is created 0600 with `O_EXCL`,
/// so it never overwrites or follows anything already there; a name taken in the meantime moves
/// on to the next. Returns the name, its absolute path and the bytes written.
fn write_paste(root: &Path, text: &str) -> Result<(String, PathBuf, u64), ApiError> {
    match fs::metadata(root) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(ApiError::new("invalid_params", format!("{} is not a directory", root.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => crate::paths::create_private_dir(root).map_err(|e| io_error(e, root))?,
        Err(e) => return Err(io_error(e, root)),
    }
    let taken = fs::read_dir(root)
        .map_err(|e| io_error(e, root))?
        .filter_map(|e| e.ok()?.file_name().to_str().and_then(paste_number))
        .max()
        .unwrap_or(0);
    create_from(root, taken.saturating_add(1), text)
}

/// Creates `paste-<n>.md` for the first free `n` ≥ `first` (blocking; `root` exists).
fn create_from(root: &Path, first: u64, text: &str) -> Result<(String, PathBuf, u64), ApiError> {
    let mut n = first;
    for _ in 0..WRITE_TRIES {
        let name = format!("paste-{n}.md");
        let path = root.join(&name);
        match crate::paths::create_private_new(&path) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(text.as_bytes()).and_then(|()| f.flush()) {
                    drop(f);
                    let _ = fs::remove_file(&path);
                    return Err(io_error(e, &path));
                }
                return Ok((name, path, text.len() as u64));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => n = n.saturating_add(1),
            Err(e) => return Err(io_error(e, &path)),
        }
    }
    Err(ApiError::new("io_error", format!("{}: no free paste-<n>.md name after {WRITE_TRIES} tries", root.display())))
}

/// `<n>` of `paste-<n>.md` (ASCII digits only).
fn paste_number(name: &str) -> Option<u64> {
    let digits = name.strip_prefix("paste-")?.strip_suffix(".md")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

// ───────────────────────────── listing ─────────────────────────────

/// Lists `paths` (blocking): up to [`MAX_FILES`] other files and the [`MAX_LOGS`] newest `.log` files,
/// newest first, with the number of older logs left out.
pub(crate) fn list_paths(paths: &SessionPaths) -> SessionArtifacts {
    let mut walk = Walk { files: Vec::new(), logs: Vec::new(), visits: MAX_VISITS, log_visits: MAX_LOG_VISITS };
    walk_local(&paths.local_root, "", 0, &mut walk);
    walk_outputs(&paths.dir, "", 0, &mut walk);
    let Walk { mut files, mut logs, visits, .. } = walk;
    let newest = |a: &ArtifactFile, b: &ArtifactFile| b.mtime.cmp(&a.mtime).then_with(|| a.name.cmp(&b.name));
    files.sort_by(newest);
    logs.sort_by(newest);
    let truncated = files.len() > MAX_FILES || visits == 0;
    files.truncate(MAX_FILES);
    let logs_omitted = logs.len().saturating_sub(MAX_LOGS) as u64;
    logs.truncate(MAX_LOGS);
    for f in &mut files {
        let path = paths.root(f.kind).join(&f.name);
        if f.name.ends_with(".md") {
            f.title = md_title(&path);
        } else if f.name.ends_with(".html") || f.name.ends_with(".htm") {
            f.title = html_title(&path);
        }
    }
    files.extend(logs);
    files.sort_by(newest);
    SessionArtifacts {
        dir: Some(paths.dir.display().to_string()),
        local_root: Some(paths.local_root.display().to_string()),
        files,
        truncated,
        logs_omitted: (logs_omitted > 0).then_some(logs_omitted),
    }
}

/// What one listing collects and what it may still look at.
struct Walk {
    /// Everything but logs.
    files: Vec<ArtifactFile>,
    /// The `local://` `.log` files.
    logs: Vec<ArtifactFile>,
    visits: usize,
    log_visits: usize,
}

fn is_log(name: &str) -> bool {
    name.len() > 4 && name.as_bytes()[name.len() - 4..].eq_ignore_ascii_case(b".log")
}

/// `(name, file type, metadata)` of a dir's entries with UTF-8 names; symlinks are not followed. A
/// `.log` file is counted against `log_visits`, everything else against `visits`; a log's metadata
/// is read only when `log_meta` (the `local://` walk lists them).
fn entries(dir: &Path, walk: &mut Walk, log_meta: bool) -> Vec<(String, fs::FileType, Option<fs::Metadata>)> {
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let (Ok(name), Ok(ft)) = (e.file_name().into_string(), e.file_type()) else { continue };
        let log = ft.is_file() && is_log(&name);
        let budget = if log { &mut walk.log_visits } else { &mut walk.visits };
        if *budget == 0 {
            if log {
                continue; // logs past their budget are not counted; the walk goes on to the others
            }
            break;
        }
        *budget -= 1;
        let meta = if ft.is_file() && (!log || log_meta) { e.metadata().ok() } else { None };
        out.push((name, ft, meta));
    }
    out
}

fn join(rel: &str, name: &str) -> String {
    if rel.is_empty() { name.to_owned() } else { format!("{rel}/{name}") }
}

fn file(kind: ArtifactKind, name: String, url: Option<String>, meta: &fs::Metadata) -> ArtifactFile {
    ArtifactFile { kind, name, url, size: meta.len(), mtime: mtime(meta), title: None }
}

fn mtime(meta: &fs::Metadata) -> Millis {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as Millis)
}

fn walk_local(root: &Path, rel: &str, depth: usize, walk: &mut Walk) {
    for (name, ft, meta) in entries(&root.join(rel), walk, true) {
        let path = join(rel, &name);
        if ft.is_dir() && depth < LOCAL_DEPTH {
            walk_local(root, &path, depth + 1, walk);
        } else if let Some(meta) = meta.filter(|_| ft.is_file()) {
            let f = file(ArtifactKind::Local, path.clone(), Some(format!("local://{path}")), &meta);
            if is_log(&name) { walk.logs.push(f) } else { walk.files.push(f) }
        }
    }
}

/// Subagent outputs (`<id>.md` beside `<id>.jsonl`) under `dir/rel`, their subagents' dirs (`<id>/`
/// beside `<id>.jsonl`), and at the top the saved handoffs.
fn walk_outputs(dir: &Path, rel: &str, depth: usize, walk: &mut Walk) {
    let list = entries(&dir.join(rel), walk, false);
    let transcripts: HashSet<&str> = list.iter().filter(|(_, ft, _)| ft.is_file()).filter_map(|(n, _, _)| n.strip_suffix(".jsonl")).collect();
    let mut subdirs = Vec::new();
    for (name, ft, meta) in &list {
        if ft.is_dir() {
            if transcripts.contains(name.as_str()) && depth < AGENT_DEPTH {
                subdirs.push(join(rel, name));
            }
            continue;
        }
        let Some(meta) = meta.as_ref().filter(|_| ft.is_file()) else { continue };
        let Some(id) = name.strip_suffix(".md") else { continue };
        if transcripts.contains(id) {
            walk.files.push(file(ArtifactKind::Agent, join(rel, name), Some(format!("agent://{id}")), meta));
        } else if depth == 0 && name.starts_with("handoff-") {
            walk.files.push(file(ArtifactKind::Handoff, name.clone(), None, meta));
        }
    }
    for sub in subdirs {
        walk_outputs(dir, &sub, depth + 1, walk);
    }
}

/// The first Markdown heading (`#`–`###`) in the first 4 KiB, outside code fences.
fn md_title(path: &Path) -> Option<String> {
    let mut buf = Vec::new();
    File::open(path).ok()?.take(TITLE_BYTES).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut fenced = false;
    for line in text.lines() {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        let hashes = t.chars().take_while(|&c| c == '#').count();
        if (1..=3).contains(&hashes) && t[hashes..].starts_with(' ') {
            let title = t[hashes..].trim().trim_end_matches('#').trim();
            if !title.is_empty() {
                return Some(crate::util::clip(title, 120));
            }
        }
    }
    None
}

/// The text of the first `<title>` in the first 4 KiB (a presented page's name), entities for
/// `& < > " '` decoded, whitespace collapsed.
fn html_title(path: &Path) -> Option<String> {
    let mut buf = Vec::new();
    File::open(path).ok()?.take(TITLE_BYTES).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let lower = text.to_ascii_lowercase();
    let open = lower.find("<title")?;
    let start = open + lower[open..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;
    let raw = text[start..end].split_whitespace().collect::<Vec<_>>().join(" ");
    let title = raw.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
    (!title.is_empty()).then(|| crate::util::clip(&title, 120))
}

// ───────────────────────────── reading ─────────────────────────────

/// Checks a requested name: relative, `/`-separated, no `.`/`..`, and of the shape its kind lists.
fn check_name(kind: ArtifactKind, name: &str) -> Result<PathBuf, ApiError> {
    let bad = |why: &str| ApiError::new("invalid_params", format!("artifact name `{}`: {why}", crate::util::clip(name, 80)));
    if name.is_empty() || name.len() > MAX_NAME {
        return Err(bad("empty or too long"));
    }
    if name.contains(['\0', '\\']) || name.starts_with('/') {
        return Err(bad("must be a relative `/`-separated name"));
    }
    let segments: Vec<&str> = name.split('/').collect();
    if segments.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return Err(bad("`.`, `..` and empty segments are not allowed"));
    }
    let rel = PathBuf::from(name);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(bad("must stay inside the session's artifacts"));
    }
    match kind {
        ArtifactKind::Local => {}
        ArtifactKind::Agent => {
            if !name.ends_with(".md") || segments[0] == "local" {
                return Err(bad("not a subagent output"));
            }
        }
        ArtifactKind::Handoff => {
            if segments.len() != 1 || !name.starts_with("handoff-") || !name.ends_with(".md") {
                return Err(bad("not a handoff document"));
            }
        }
    }
    Ok(rel)
}

/// What a read answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadAs {
    /// UTF-8 `text`; binary files answer `binary` only.
    Text,
    /// The bytes as base64 `data`, whatever the file holds.
    Base64,
    /// The bytes from this offset on (at most the size) as base64 `data`, the offset echoed: one
    /// range of a file larger than a read.
    Range(u64),
}

/// Reads one artifact as text (blocking); the tests' shorthand for [`read_artifact_as`].
#[cfg(test)]
pub(crate) fn read_artifact(paths: &SessionPaths, kind: ArtifactKind, name: &str, max: u64) -> Result<ArtifactContent, ApiError> {
    read_artifact_as(paths, kind, name, max, ReadAs::Text)
}

/// Reads one artifact (blocking): `name` resolved in its kind's root, refused when its real path
/// (symlinks resolved) leaves that root.
pub(crate) fn read_artifact_as(paths: &SessionPaths, kind: ArtifactKind, name: &str, max: u64, how: ReadAs) -> Result<ArtifactContent, ApiError> {
    let rel = check_name(kind, name)?;
    let root = paths.root(kind);
    let target = root.join(&rel);
    if kind == ArtifactKind::Agent {
        let transcript = target.with_extension("jsonl");
        if !fs::symlink_metadata(&transcript).is_ok_and(|m| m.is_file()) {
            return Err(ApiError::new("not_found", format!("`{name}` is not a subagent output of this session")));
        }
    }
    let real_root = fs::canonicalize(root).map_err(|e| crate::ops::fs::io_error(e, root))?;
    let real = fs::canonicalize(&target).map_err(|e| crate::ops::fs::io_error(e, &target))?;
    if !real.starts_with(&real_root) {
        return Err(ApiError::new("invalid_params", format!("`{}` leads outside the session's artifacts", crate::util::clip(name, 80))));
    }
    let meta = fs::metadata(&real).map_err(|e| crate::ops::fs::io_error(e, &real))?;
    if !meta.is_file() {
        return Err(ApiError::new("invalid_params", format!("`{}` is not a file", crate::util::clip(name, 80))));
    }
    let size = meta.len();
    let start = if let ReadAs::Range(at) = how { at.min(size) } else { 0 };
    let io = |e| crate::ops::fs::io_error(e, &real);
    let ext = real.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    let known_binary = ext.as_deref().is_some_and(|e| BINARY_EXTENSIONS.contains(&e));
    let mut f = File::open(&real).map_err(io)?;
    // A range further in says nothing about the file's start: that is sniffed on its own.
    let head = if start > 0 && !known_binary {
        let mut head = Vec::with_capacity(SNIFF_BYTES.min(size as usize));
        (&mut f).take(SNIFF_BYTES as u64).read_to_end(&mut head).map_err(io)?;
        Some(head)
    } else {
        None
    };
    if start > 0 {
        f.seek(SeekFrom::Start(start)).map_err(io)?;
    }
    let mut bytes = Vec::with_capacity((size - start).min(max) as usize);
    f.take(max).read_to_end(&mut bytes).map_err(io)?;
    let truncated = start + (bytes.len() as u64) < size;
    let sample = head.as_deref().unwrap_or(&bytes[..bytes.len().min(SNIFF_BYTES)]);
    let binary = known_binary || !looks_like_text(sample);
    let (text, data) = match how {
        ReadAs::Text => ((!binary).then(|| decode(bytes, truncated)), None),
        ReadAs::Base64 | ReadAs::Range(_) => (None, Some(base64::engine::general_purpose::STANDARD.encode(&bytes))),
    };
    let url = match kind {
        ArtifactKind::Local => Some(format!("local://{name}")),
        ArtifactKind::Agent => rel.file_stem().and_then(|s| s.to_str()).map(|id| format!("agent://{id}")),
        ArtifactKind::Handoff => None,
    };
    let offset = matches!(how, ReadAs::Range(_)).then_some(start);
    Ok(ArtifactContent { kind, name: name.to_owned(), url, path: real.display().to_string(), size, mtime: mtime(&meta), text, data, truncated, binary, offset })
}

/// No NUL bytes and valid UTF-8, allowing a character cut off at the end of the sample.
fn looks_like_text(sample: &[u8]) -> bool {
    if sample.contains(&0) {
        return false;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none(),
    }
}

/// UTF-8 text of what was read: a character the read cut in half is dropped; invalid bytes further
/// in (past the sniffed start) become U+FFFD.
fn decode(mut bytes: Vec<u8>, truncated: bool) -> String {
    if truncated && let Err(e) = std::str::from_utf8(&bytes) && e.error_len().is_none() {
        bytes.truncate(e.valid_up_to());
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn write(path: &Path, text: &str, age_s: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
        let t = SystemTime::now() - Duration::from_secs(age_s);
        File::options().write(true).open(path).unwrap().set_modified(t).unwrap();
    }

    /// `<tmp>/sessions/-w/2026_S1.jsonl` and its artifacts dir, as omp lays them out.
    fn session(tmp: &Path) -> SessionPaths {
        let file = tmp.join("sessions/-w/2026-10-29T10-00-00-000Z_S1.jsonl");
        write(&file, "{}\n", 0);
        let paths = SessionPaths::of(&file, Some("S1"), false).unwrap();
        let d = &paths.dir;
        write(&d.join("local/auth-plan.md"), "---\nx: 1\n---\n\n```md\n# not this\n```\n## Auth plan ##\nsteps\n", 50);
        write(&d.join("local/reports/scan.md"), "# Scan report\n", 40);
        write(&d.join("local/data.json"), "{\"a\":1}", 30);
        // subagent outputs: top level and nested, each beside its transcript
        write(&d.join("Explore.jsonl"), "{}\n", 20);
        write(&d.join("Explore.md"), "# Findings\n", 20);
        write(&d.join("Brainstorm.jsonl"), "{}\n", 25);
        write(&d.join("Brainstorm/Brainstorm.Scout.jsonl"), "{}\n", 10);
        write(&d.join("Brainstorm/Brainstorm.Scout.md"), "Scout output", 10);
        write(&d.join("handoff-2026-10-29T10-00-00-000Z.md"), "# Handoff\n", 5);
        // noise: tool output artifacts, fetched pages, a .md without transcript, btw history
        write(&d.join("12.bash.log"), "log", 1);
        write(&d.join("url-search/page.md"), "# page", 1);
        write(&d.join("notes.md"), "# loose", 1);
        write(&d.join("btw-history/entry-1.json"), "{}", 1);
        paths
    }

    #[test]
    fn layout_of_a_session_file() {
        let p = SessionPaths::of(Path::new("/s/-w/2026_S1.jsonl"), Some("S1"), false).unwrap();
        assert_eq!(p.dir, Path::new("/s/-w/2026_S1"));
        assert_eq!(p.local_root, Path::new("/s/-w/2026_S1/local"));
        assert_eq!(SessionPaths::of(Path::new("/s/-w/x.json"), None, false), None);
        assert_eq!(SessionPaths::of(Path::new("/s/-w/.jsonl"), None, false), None);
        // Windows: a long local root moves to %TEMP%/omp-local/<safe session id> (omp shortLocalRoot)
        let long = format!("/{}/2026_01a1:b.jsonl", "d".repeat(200));
        let w = SessionPaths::of(Path::new(&long), None, true).unwrap();
        assert_eq!(w.local_root, std::env::temp_dir().join("omp-local").join("01a1_b"));
        let short = SessionPaths::of(Path::new("/s/2026_S1.jsonl"), Some("S1"), true).unwrap();
        assert_eq!(short.local_root, Path::new("/s/2026_S1/local"));
    }

    #[test]
    fn lists_local_files_outputs_and_handoffs_newest_first() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        let list = list_paths(&paths);
        let got: Vec<(ArtifactKind, &str, Option<&str>, Option<&str>)> =
            list.files.iter().map(|f| (f.kind, f.name.as_str(), f.url.as_deref(), f.title.as_deref())).collect();
        assert_eq!(
            got,
            vec![
                (ArtifactKind::Handoff, "handoff-2026-10-29T10-00-00-000Z.md", None, Some("Handoff")),
                (ArtifactKind::Agent, "Brainstorm/Brainstorm.Scout.md", Some("agent://Brainstorm.Scout"), None),
                (ArtifactKind::Agent, "Explore.md", Some("agent://Explore"), Some("Findings")),
                (ArtifactKind::Local, "data.json", Some("local://data.json"), None),
                (ArtifactKind::Local, "reports/scan.md", Some("local://reports/scan.md"), Some("Scan report")),
                (ArtifactKind::Local, "auth-plan.md", Some("local://auth-plan.md"), Some("Auth plan")),
            ]
        );
        assert!(!list.truncated);
        assert_eq!(list.files[3].size, 7);
        assert_eq!(list.local_root.as_deref(), Some(paths.local_root.to_str().unwrap()));
    }

    #[test]
    fn thousands_of_spill_logs_never_crowd_out_the_rest() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("sessions/-w/2026-10-29T10-00-00-000Z_S1.jsonl");
        write(&file, "{}\n", 0);
        let paths = SessionPaths::of(&file, Some("S1"), false).unwrap();
        let d = &paths.dir;
        write(&d.join("local/q3-plan.md"), "# Plan\n", 5000);
        write(&d.join("local/reports/scan.md"), "# Report\n", 5000);
        write(&d.join("Explore.jsonl"), "{}\n", 5000);
        write(&d.join("Explore.md"), "# Findings\n", 5000);
        // 2,000 spill logs, all newer than all of those, in the same dir as the plan and the session's own tool logs
        for n in 0..2000u64 {
            write(&d.join(format!("local/{n}.log")), "out", 1 + (2000 - n));
        }
        for n in 0..300 {
            write(&d.join(format!("{n}.bash.log")), "out", 1);
        }
        let list = list_paths(&paths);
        let local: Vec<&str> = list.files.iter().filter(|f| f.name.ends_with(".md")).map(|f| f.name.as_str()).collect();
        assert_eq!(local.len(), 3, "{local:?}");
        for want in ["q3-plan.md", "reports/scan.md", "Explore.md"] {
            assert!(local.contains(&want), "{want} missing: {local:?}");
        }
        let logs: Vec<&str> = list.files.iter().filter(|f| f.name.ends_with(".log")).map(|f| f.name.as_str()).collect();
        assert_eq!(logs.len(), MAX_LOGS);
        assert_eq!(list.logs_omitted, Some(2000 - MAX_LOGS as u64));
        // the newest logs are the ones kept (the highest numbers), and the list is newest first
        assert_eq!(logs[0], "1999.log");
        assert!(logs.contains(&"1900.log") && !logs.contains(&"1899.log"));
        assert!(list.files.windows(2).all(|w| w[0].mtime >= w[1].mtime));
        assert!(!list.truncated);
    }

    #[test]
    fn logs_do_not_use_up_the_walk_before_other_files_are_seen() {
        let mut walk = Walk { files: Vec::new(), logs: Vec::new(), visits: 3, log_visits: 2 };
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..10 {
            write(&tmp.path().join(format!("{n}.log")), "x", 0);
        }
        for n in 0..3 {
            write(&tmp.path().join(format!("{n}.md")), "x", 0);
        }
        let got = entries(tmp.path(), &mut walk, true);
        // 3 non-logs (their whole budget) and the 2 logs the log budget allows; the rest are skipped, not counted against the others
        assert_eq!(got.iter().filter(|(n, ..)| n.ends_with(".md")).count(), 3);
        assert_eq!(got.iter().filter(|(n, ..)| n.ends_with(".log")).count(), 2);
        assert_eq!((walk.visits, walk.log_visits), (0, 0));
    }

    #[test]
    fn missing_dirs_list_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = SessionPaths::of(&tmp.path().join("a/2026_S2.jsonl"), None, false).unwrap();
        let list = list_paths(&paths);
        assert!(list.files.is_empty() && !list.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn listing_skips_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        write(&tmp.path().join("secret.txt"), "secret", 0);
        std::os::unix::fs::symlink(tmp.path().join("secret.txt"), paths.local_root.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(tmp.path(), paths.local_root.join("up")).unwrap();
        let names: Vec<String> = list_paths(&paths).files.into_iter().map(|f| f.name).collect();
        assert!(!names.iter().any(|n| n.contains("link") || n.starts_with("up/")), "{names:?}");
    }

    #[test]
    fn reads_inside_its_root_only() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        write(&paths.dir.join("outside.md"), "# not local", 0);
        let ok = read_artifact(&paths, ArtifactKind::Local, "reports/scan.md", DEFAULT_READ).unwrap();
        assert_eq!(ok.text.as_deref(), Some("# Scan report\n"));
        assert_eq!(ok.url.as_deref(), Some("local://reports/scan.md"));
        assert!(!ok.truncated && !ok.binary);
        for name in ["../outside.md", "reports/../../outside.md", "/etc/passwd", "./auth-plan.md", "reports//scan.md", "a\\b.md", "", "x\0.md"] {
            let err = read_artifact(&paths, ArtifactKind::Local, name, DEFAULT_READ).unwrap_err();
            assert_eq!(err.code, "invalid_params", "{name:?}: {err:?}");
        }
        // a directory is no file; a missing one is not found
        assert_eq!(read_artifact(&paths, ArtifactKind::Local, "reports", DEFAULT_READ).unwrap_err().code, "invalid_params");
        assert_eq!(read_artifact(&paths, ArtifactKind::Local, "nope.md", DEFAULT_READ).unwrap_err().code, "not_found");
    }

    #[test]
    fn outputs_and_handoffs_keep_their_shape() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        let out = read_artifact(&paths, ArtifactKind::Agent, "Brainstorm/Brainstorm.Scout.md", DEFAULT_READ).unwrap();
        assert_eq!((out.text.as_deref(), out.url.as_deref()), (Some("Scout output"), Some("agent://Brainstorm.Scout")));
        // only outputs beside a transcript; never other files of the artifacts dir
        assert_eq!(read_artifact(&paths, ArtifactKind::Agent, "notes.md", DEFAULT_READ).unwrap_err().code, "not_found");
        assert_eq!(read_artifact(&paths, ArtifactKind::Agent, "Explore.jsonl", DEFAULT_READ).unwrap_err().code, "invalid_params");
        assert_eq!(read_artifact(&paths, ArtifactKind::Agent, "local/auth-plan.md", DEFAULT_READ).unwrap_err().code, "invalid_params");
        assert_eq!(read_artifact(&paths, ArtifactKind::Handoff, "12.bash.log", DEFAULT_READ).unwrap_err().code, "invalid_params");
        assert_eq!(read_artifact(&paths, ArtifactKind::Handoff, "url-search/handoff-x.md", DEFAULT_READ).unwrap_err().code, "invalid_params");
        let h = read_artifact(&paths, ArtifactKind::Handoff, "handoff-2026-10-29T10-00-00-000Z.md", DEFAULT_READ).unwrap();
        assert_eq!((h.text.as_deref(), h.url), (Some("# Handoff\n"), None));
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_that_leave_the_root_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        write(&tmp.path().join("secret.txt"), "secret", 0);
        std::os::unix::fs::symlink(tmp.path().join("secret.txt"), paths.local_root.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(tmp.path(), paths.local_root.join("up")).unwrap();
        std::os::unix::fs::symlink(paths.local_root.join("auth-plan.md"), paths.local_root.join("alias.md")).unwrap();
        for name in ["link.txt", "up/secret.txt"] {
            assert_eq!(read_artifact(&paths, ArtifactKind::Local, name, DEFAULT_READ).unwrap_err().code, "invalid_params", "{name}");
        }
        // a link that stays inside the root reads like its target
        assert!(read_artifact(&paths, ArtifactKind::Local, "alias.md", DEFAULT_READ).unwrap().text.unwrap().contains("Auth plan"));
        // a local root that is itself a link elsewhere: its files are inside that (real) root
        let elsewhere = tmp.path().join("elsewhere");
        write(&elsewhere.join("x.md"), "x", 0);
        let file = tmp.path().join("s2/2026_S3.jsonl");
        write(&file, "{}", 0);
        let p2 = SessionPaths::of(&file, None, false).unwrap();
        fs::create_dir_all(&p2.dir).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &p2.local_root).unwrap();
        assert_eq!(read_artifact(&p2, ArtifactKind::Local, "x.md", DEFAULT_READ).unwrap().text.as_deref(), Some("x"));
    }

    #[test]
    fn binary_and_truncated_files() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        write(&paths.local_root.join("shot.png"), "not really a png", 0);
        fs::write(paths.local_root.join("blob.bin"), b"ab\0cd").unwrap();
        fs::write(paths.local_root.join("latin1.txt"), b"caf\xe9 au lait").unwrap();
        for name in ["shot.png", "blob.bin", "latin1.txt"] {
            let r = read_artifact(&paths, ArtifactKind::Local, name, DEFAULT_READ).unwrap();
            assert!(r.binary && r.text.is_none(), "{name}");
        }
        // cut inside a multi-byte character: the half character is dropped
        let text = format!("{}é tail", "a".repeat(MIN_READ as usize - 1));
        write(&paths.local_root.join("long.md"), &text, 0);
        let r = read_artifact(&paths, ArtifactKind::Local, "long.md", MIN_READ).unwrap();
        assert!(r.truncated && !r.binary);
        assert_eq!(r.text.unwrap(), "a".repeat(MIN_READ as usize - 1));
        assert_eq!(r.size, text.len() as u64);
    }

    #[test]
    fn base64_reads_answer_any_file_as_data() {
        use base64::Engine as _;
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        let png = [0x89, b'P', b'N', b'G', 0, 1, 2, 0xff];
        fs::create_dir_all(paths.local_root.join("presented/report-v1.files")).unwrap();
        fs::write(paths.local_root.join("presented/report-v1.files/chart.png"), png).unwrap();
        let r = read_artifact_as(&paths, ArtifactKind::Local, "presented/report-v1.files/chart.png", DEFAULT_READ, ReadAs::Base64).unwrap();
        assert!(r.binary && r.text.is_none() && !r.truncated);
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(r.data.unwrap()).unwrap(), png);
        // text files too, and a read past `max` says so
        let text = "x".repeat(MIN_READ as usize + 10);
        write(&paths.local_root.join("style.css"), &text, 0);
        let r = read_artifact_as(&paths, ArtifactKind::Local, "style.css", MIN_READ, ReadAs::Base64).unwrap();
        assert!(r.truncated && !r.binary && r.text.is_none());
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(r.data.unwrap()).unwrap().len(), MIN_READ as usize);
        // the same scoping as text reads
        write(&paths.dir.join("outside.png"), "x", 0);
        let err = read_artifact_as(&paths, ArtifactKind::Local, "../outside.png", DEFAULT_READ, ReadAs::Base64).unwrap_err();
        assert_eq!(err.code, "invalid_params");
        // a text read never carries data
        assert!(read_artifact(&paths, ArtifactKind::Local, "style.css", MAX_READ).unwrap().data.is_none());
    }

    #[test]
    fn ranged_reads_answer_the_bytes_from_their_offset() {
        use base64::Engine as _;
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        // A clip of 8 KiB + 7 bytes, read in ranges of 4 KiB until it is whole.
        let body: Vec<u8> = (0..MIN_READ * 2 + 7).map(|i| (i % 251) as u8).collect();
        fs::create_dir_all(paths.local_root.join("presented")).unwrap();
        fs::write(paths.local_root.join("presented/demo-v1.mp4"), &body).unwrap();
        let name = "presented/demo-v1.mp4";
        let (mut joined, mut at) = (Vec::new(), 0);
        loop {
            let r = read_artifact_as(&paths, ArtifactKind::Local, name, MIN_READ, ReadAs::Range(at)).unwrap();
            assert_eq!((r.offset, r.size, r.text.as_deref(), r.binary), (Some(at), body.len() as u64, None, true));
            let bytes = base64::engine::general_purpose::STANDARD.decode(r.data.unwrap()).unwrap();
            at += bytes.len() as u64;
            joined.extend(bytes);
            assert_eq!(r.truncated, at < body.len() as u64);
            if !r.truncated {
                break;
            }
        }
        assert_eq!(joined, body);
        // Past the end: nothing, and nothing more to come; the offset is the size.
        let end = read_artifact_as(&paths, ArtifactKind::Local, name, MIN_READ, ReadAs::Range(1 << 40)).unwrap();
        assert_eq!((end.offset, end.data.as_deref(), end.truncated), (Some(body.len() as u64), Some(""), false));
        // Reads without a range name no offset (an app tells an older host by its absence).
        assert_eq!(read_artifact_as(&paths, ArtifactKind::Local, name, MIN_READ, ReadAs::Base64).unwrap().offset, None);
        assert_eq!(read_artifact(&paths, ArtifactKind::Local, name, MIN_READ).unwrap().offset, None);
        // The same scoping as every read.
        assert_eq!(read_artifact_as(&paths, ArtifactKind::Local, "../outside.mp4", MIN_READ, ReadAs::Range(0)).unwrap_err().code, "invalid_params");
    }

    #[test]
    fn a_range_further_in_is_text_or_binary_by_the_start_of_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        // Text in the first 8 KiB, NUL bytes after: text, whatever the range holds.
        let mut log = "x".repeat(SNIFF_BYTES).into_bytes();
        log.extend([0u8; 64]);
        fs::write(paths.local_root.join("run.log"), &log).unwrap();
        assert!(!read_artifact_as(&paths, ArtifactKind::Local, "run.log", MIN_READ, ReadAs::Range(SNIFF_BYTES as u64)).unwrap().binary);
        // A NUL byte first, plain text in the range: binary.
        let mut blob = vec![0u8];
        blob.extend("y".repeat(SNIFF_BYTES * 2).into_bytes());
        fs::write(paths.local_root.join("blob.dat"), &blob).unwrap();
        assert!(read_artifact_as(&paths, ArtifactKind::Local, "blob.dat", MIN_READ, ReadAs::Range(SNIFF_BYTES as u64)).unwrap().binary);
    }

    #[test]
    fn what_a_request_reads() {
        let plan = |offset: Option<u64>, base64: Option<bool>, max_bytes: Option<u64>| {
            read_plan(&ArtifactParams { agent_id: "a".into(), kind: ArtifactKind::Local, name: "x".into(), max_bytes, base64, offset })
        };
        assert_eq!(plan(None, None, None), (ReadAs::Text, DEFAULT_READ));
        assert_eq!(plan(None, Some(false), Some(u64::MAX)), (ReadAs::Text, MAX_READ));
        assert_eq!(plan(None, Some(true), Some(u64::MAX)), (ReadAs::Base64, MAX_DATA_READ));
        // An offset is a range whatever `base64` says: 4 KiB to 8 MiB.
        assert_eq!(plan(Some(5 << 20), None, Some(u64::MAX)), (ReadAs::Range(5 << 20), MAX_DATA_READ));
        assert_eq!(plan(Some(0), Some(false), Some(1)), (ReadAs::Range(0), MIN_READ));
    }

    #[test]
    fn presented_pages_are_listed_with_their_title() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = session(tmp.path());
        let page = "<!doctype html><html><head><meta charset=utf-8>\n<TITLE>\n  Q3 &amp; Q4\n  report </TITLE></head><body><title>not this</title></body></html>";
        write(&paths.local_root.join("presented/q3-report-v1.html"), page, 0);
        write(&paths.local_root.join("presented/bare-v1.html"), "<p>no title</p>", 0);
        let list = list_paths(&paths);
        let title = |name: &str| list.files.iter().find(|f| f.name == name).and_then(|f| f.title.clone());
        assert_eq!(title("presented/q3-report-v1.html").as_deref(), Some("Q3 & Q4 report"));
        assert_eq!(title("presented/bare-v1.html"), None);
    }

    #[test]
    fn titles_and_session_ids() {
        assert_eq!(safe_session_id(Some("01a1-x_y.z")), "01a1-x_y.z");
        assert_eq!(safe_session_id(Some("a/b c")), "a_b_c");
        assert_eq!(safe_session_id(Some("..")), "session");
        assert_eq!(safe_session_id(None), "session");
    }

    #[test]
    fn first_paste_creates_a_private_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("s/2026_S1/local");
        let (name, path, size) = write_paste(&root, "héllo\nworld\n").unwrap();
        assert_eq!((name.as_str(), size), ("paste-1.md", 13));
        assert_eq!(path, root.join("paste-1.md"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "héllo\nworld\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // Consecutive writes get consecutive names, and the listing shows them as local files.
        assert_eq!(write_paste(&root, "two").unwrap().0, "paste-2.md");
        assert_eq!(write_paste(&root, "three").unwrap().0, "paste-3.md");
        let paths = SessionPaths { dir: root.parent().unwrap().to_owned(), local_root: root.clone() };
        let listed = list_paths(&paths);
        let mut names: Vec<&str> = listed.files.iter().map(|f| f.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["paste-1.md", "paste-2.md", "paste-3.md"]);
    }

    #[test]
    fn numbering_continues_past_the_highest_existing_name() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        fs::create_dir_all(root.join("paste-9.md")).unwrap(); // any entry with the name counts as taken
        for decoy in ["paste-1.md", "paste-3.md", "paste-x.md", "paste-.md", "paste-2.txt", "paste-+7.md", "paste-٤٤.md", "Paste-50.md", "notes.md", "paste-99999999999999999999999.md"] {
            fs::write(root.join(decoy), "x").unwrap();
        }
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/paste-500.md"), "x").unwrap(); // subdirectories are not walked
        // Gaps are not refilled: 9 is the highest valid name.
        assert_eq!(write_paste(&root, "a").unwrap().0, "paste-10.md");
        assert_eq!(write_paste(&root, "b").unwrap().0, "paste-11.md");
    }

    #[test]
    fn an_existing_root_keeps_its_mode_and_other_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        fs::create_dir(&root).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(root.join("plan.md"), "keep").unwrap();
        let (_, path, _) = write_paste(&root, "x").unwrap();
        assert_eq!(path, root.join("paste-1.md"));
        assert_eq!(fs::read_to_string(root.join("plan.md")).unwrap(), "keep");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o755);
        }
    }

    #[test]
    fn a_root_that_is_a_file_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        fs::write(&root, "not a dir").unwrap();
        let err = write_paste(&root, "x").unwrap_err();
        assert!(err.code == "invalid_params" && err.message.contains("local"), "{err:?}");
        assert_eq!(fs::read_to_string(&root).unwrap(), "not a dir");
    }

    #[cfg(unix)]
    #[test]
    fn a_planted_symlink_is_never_followed_or_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        fs::create_dir(&root).unwrap();
        let secret = tmp.path().join("secret.txt");
        fs::write(&secret, "precious").unwrap();
        // Planted under the name the scan hands out next (dangling, then live) and one ahead.
        std::os::unix::fs::symlink(&secret, root.join("paste-1.md")).unwrap();
        std::os::unix::fs::symlink(tmp.path().join("nowhere"), root.join("paste-2.md")).unwrap();
        let (name, path, _) = write_paste(&root, "pasted").unwrap();
        assert_eq!(name, "paste-3.md");
        assert_eq!(fs::read_to_string(&secret).unwrap(), "precious");
        assert!(!tmp.path().join("nowhere").exists());
        assert_eq!(fs::read_to_string(path).unwrap(), "pasted");

        // A name taken between the scan and the create (a racing writer, omp's own TUI) moves on to
        // the next one, whatever took it.
        let racing = tmp.path().join("race");
        fs::create_dir(&racing).unwrap();
        std::os::unix::fs::symlink(&secret, racing.join("paste-1.md")).unwrap();
        fs::write(racing.join("paste-2.md"), "theirs").unwrap();
        assert_eq!(create_from(&racing, 1, "x").unwrap().0, "paste-3.md");
        assert_eq!(fs::read_to_string(&secret).unwrap(), "precious");
        assert_eq!(fs::read_to_string(racing.join("paste-2.md")).unwrap(), "theirs");
    }

    #[test]
    fn the_file_is_always_inside_the_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("local");
        for _ in 0..3 {
            let (name, path, _) = write_paste(&root, "x").unwrap();
            assert!(!name.contains('/') && !name.contains(".."), "{name}");
            assert_eq!(path.parent(), Some(root.as_path()));
            assert_eq!(path.file_name().and_then(|n| n.to_str()), Some(name.as_str()));
        }
    }

    #[test]
    fn empty_and_oversized_text_is_refused_before_the_disk() {
        assert_eq!(check_paste("").unwrap_err().message, "nothing to save");
        assert!(check_paste(&"a".repeat(MAX_LOCAL_WRITE)).is_ok());
        let err = check_paste(&"a".repeat(MAX_LOCAL_WRITE + 1)).unwrap_err();
        assert!(err.code == "invalid_params" && err.message.contains("4.0 MiB") && err.message.contains("at most 4 MiB"), "{err:?}");
        // Bytes count, not characters: 4 MiB of 2-byte characters is over the cap.
        assert!(check_paste(&"é".repeat(MAX_LOCAL_WRITE / 2 + 1)).is_err());
    }

    #[test]
    fn paste_names() {
        assert_eq!(paste_number("paste-1.md"), Some(1));
        assert_eq!(paste_number("paste-007.md"), Some(7));
        for no in ["paste-.md", "paste-x.md", "paste-1.txt", "paste-1.md.bak", "paste1.md", "paste--1.md", "paste-+1.md", "paste-1 .md", "xpaste-1.md"] {
            assert_eq!(paste_number(no), None, "{no}");
        }
    }
}
