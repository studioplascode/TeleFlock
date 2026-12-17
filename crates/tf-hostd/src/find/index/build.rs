//! Reading transcripts into the session index (architecture §3.27 "Session index").
//!
//! **A pass** lists the transcripts ([`super::walk`]), forgets the ones that are gone, adds the new
//! ones (oldest sessions first, each with its subagents, so file ids follow age and a query that
//! reads matches newest id first sees the newest sessions first) and reads what changed: the newest
//! sessions first, each session's own transcript before its subagents'.
//!
//! **Incremental.** omp only appends to a transcript (it rewrites the title slot on line 1 in place,
//! at the same length): a file is read to the end of its last complete line, then from there on when
//! it grows. One that shrank, was replaced (another inode) or whose [`MARK`] bytes before that point
//! changed is read again from the start, its old docs dropped first. An archived `.jsonl.gz` is read
//! whole. Lines over [`LINE_MAX`] (inline media) are skipped.
//!
//! **Batches.** Docs go in a transaction per [`BATCH_BYTES`] read or [`BATCH_TEXT`] of doc text
//! (less while the budget is tight) with the file's new offset, so a crash loses at most the batch
//! it was in, and between batches the reader stops when asked (shutdown), holds while the host is
//! busy and yields.
//!
//! **Size budget.** The index (its database and write-ahead log) takes at most [`Budget::Auto`]: a
//! twentieth of the room on its disk (free space plus itself), at least [`BUDGET_MIN`], at most
//! [`BUDGET_MAX`], and it never grows while less than [`FREE_MIN`] is free. It grows only below
//! [`FILL`] percent of the budget (merges and the log need room), in batches no larger than a quarter
//! of the room left. When that room is used up, the oldest sessions older than the one being read
//! give way (their docs dropped, the pages given back, `left out`), and when none is older the pass
//! stops: newer sessions win, the index never grows past its budget, and the status says how many
//! sessions are left out.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::Connection;

use super::Status;
use super::docs::{self, ADVISOR, SEQ_MAX, line_docs};
use super::store::{self, Fault, FileRow, MARK, state};
use super::walk::{self, Found, Roots, Walker};

/// Longest line read; longer ones (inline media) are skipped.
pub const LINE_MAX: usize = 64 * 1024 * 1024;
/// Bytes read per batch at most…
const BATCH_BYTES: usize = 4 << 20;
/// …and doc text (less while the budget is tight, at least [`BATCH_TEXT_MIN`]).
const BATCH_TEXT: usize = 1 << 20;
const BATCH_TEXT_MIN: usize = 16 << 10;
pub const BUDGET_MIN: u64 = 64 << 20;
pub const BUDGET_MAX: u64 = 512 << 20;
/// The index may take this share (1/n) of its disk's room.
const BUDGET_SHARE: u64 = 20;
/// Below this much free disk the index does not grow.
pub const FREE_MIN: u64 = 1 << 30;
/// The index grows only below this percentage of its budget…
pub const FILL: u64 = 90;
/// …and only when this share (1/n) of the budget, at least [`ROOM_MIN`], is left below that line.
const ROOM_SHARE: u64 = 50;
const ROOM_MIN: u64 = 64 << 10;
/// While the host is busy the reader looks again this often, for at most [`HOLD_MAX`] per pause.
const HOLD_STEP: Duration = Duration::from_millis(500);
const HOLD_MAX: Duration = Duration::from_secs(10 * 60);

/// How big the index may get.
#[derive(Debug, Clone, Copy)]
pub enum Budget {
    /// From the free space of its disk.
    Auto,
    Fixed(u64),
}

/// What a pass works with.
pub struct Env<'a> {
    pub db: &'a Path,
    pub budget: Budget,
    /// Stop as soon as possible (the daemon stops).
    pub stop: &'a dyn Fn() -> bool,
    /// The host is busy: hold between batches.
    pub busy: &'a dyn Fn() -> bool,
    /// A batch was committed: queries see it.
    pub committed: &'a dyn Fn(),
    /// Progress, before every file and at the end.
    pub progress: &'a dyn Fn(&Status),
}

/// Free bytes on the file system of `path`.
#[cfg(unix)]
pub fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: an all-zero statvfs is a valid out-param.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is NUL-terminated and `st` is properly sized.
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

#[cfg(not(unix))]
pub fn free_bytes(_: &Path) -> Option<u64> {
    None
}

/// The disk the index is on has less than [`FREE_MIN`] free.
fn disk_full(env: &Env) -> bool {
    matches!(env.budget, Budget::Auto)
        && env
            .db
            .parent()
            .and_then(free_bytes)
            .is_some_and(|f| f < FREE_MIN)
}

/// The budget of this pass, and why the index may not grow at all.
fn budget_now(env: &Env) -> (u64, Option<String>) {
    let used = store::disk_bytes(env.db);
    match env.budget {
        Budget::Fixed(b) => (b, None),
        Budget::Auto if disk_full(env) => (
            used.max(BUDGET_MIN),
            Some(format!(
                "The disk has less than {} GiB free: the index does not grow",
                FREE_MIN >> 30
            )),
        ),
        Budget::Auto => match env.db.parent().and_then(free_bytes) {
            Some(free) => (
                ((free + used) / BUDGET_SHARE).clamp(BUDGET_MIN, BUDGET_MAX),
                None,
            ),
            None => (BUDGET_MAX, None),
        },
    }
}

/// Bytes the index may still grow by now (none while the disk is too full).
fn room_left(env: &Env, budget: u64) -> u64 {
    if disk_full(env) {
        return 0;
    }
    (budget / 100 * FILL).saturating_sub(store::disk_bytes(env.db))
}

/// The index may grow now.
fn room(env: &Env, budget: u64) -> bool {
    room_left(env, budget) >= (budget / ROOM_SHARE).max(ROOM_MIN)
}

/// Pages one merge step writes at most (smaller steps for a small budget).
fn merge_pages(budget: u64) -> i64 {
    ((budget / 4096 / 32) as i64).clamp(16, 500)
}

/// Waits while the host is busy (at most [`HOLD_MAX`]), then yields.
fn hold(env: &Env) {
    let since = Instant::now();
    while (env.busy)() && since.elapsed() < HOLD_MAX && !(env.stop)() {
        std::thread::sleep(HOLD_STEP);
    }
    std::thread::yield_now();
}

fn due(row: &FileRow, f: &Found) -> bool {
    match row.state {
        // Read again only when replaced or shrunk.
        state::CAPPED => row.ino != f.ino as i64 || (f.len as i64) < row.offset,
        state::LEFT_OUT => true,
        _ => row.len != f.len as i64 || row.ino != f.ino as i64 || row.mtime != f.mtime,
    }
}

/// A row with nothing read (the transcript's place in the index is kept).
fn unread(r: &FileRow, state: i64) -> FileRow {
    FileRow {
        id: r.id,
        path: r.path.clone(),
        main: r.main,
        label: r.label.clone(),
        root: r.root,
        state,
        ..FileRow::default()
    }
}

/// One pass over every transcript; the status it ends with.
pub fn pass(
    conn: &Connection,
    walker: &mut Walker,
    roots: &Roots,
    env: &Env,
) -> Result<Status, Fault> {
    let found = walker.list(roots);
    let listed: HashMap<&str, &Found> = found
        .iter()
        .filter_map(|f| Some((f.path.to_str()?, f)))
        .collect();
    let mut rows: HashMap<String, FileRow> = store::files(conn)?
        .into_iter()
        .map(|r| (r.path.clone(), r))
        .collect();
    let (budget, note) = budget_now(env);

    // Transcripts that are gone (deleted, archived, moved): their docs go.
    let gone: Vec<i64> = rows
        .values()
        .filter(|r| !listed.contains_key(r.path.as_str()))
        .map(|r| r.id)
        .collect();
    for chunk in gone.chunks(64) {
        if (env.stop)() {
            return Ok(Status::default());
        }
        in_tx(conn, || {
            chunk
                .iter()
                .try_for_each(|id| store::delete_file(conn, *id))
        })?;
        (env.committed)();
    }
    if !gone.is_empty() {
        rows.retain(|p, _| listed.contains_key(p.as_str()));
        store::compact(conn, merge_pages(budget))?;
    }

    // Sessions: their newest transcript's time.
    let mut recency: HashMap<&Path, i64> = HashMap::new();
    for f in &found {
        let r = recency.entry(f.main.as_path()).or_insert(f.mtime);
        *r = (*r).max(f.mtime);
    }
    let session_at = |f: &Found| recency.get(f.main.as_path()).copied().unwrap_or(0);

    // New ones: oldest sessions first, each followed by its subagents.
    let mut new: Vec<&Found> = listed
        .iter()
        .filter(|(p, _)| !rows.contains_key(**p))
        .map(|(_, f)| *f)
        .collect();
    new.sort_by(|a, b| {
        (session_at(a), &a.main, !a.is_main(), a.mtime, &a.path).cmp(&(
            session_at(b),
            &b.main,
            !b.is_main(),
            b.mtime,
            &b.path,
        ))
    });
    if !new.is_empty() {
        in_tx(conn, || {
            for f in &new {
                let Some(path) = f.path.to_str() else {
                    continue;
                };
                let main = if f.is_main() {
                    None
                } else {
                    match f.main.to_str().and_then(|m| rows.get(m)) {
                        Some(r) => Some(r.id),
                        None => continue,
                    }
                };
                let id = store::insert_file(conn, path, main, f.label.as_deref(), f.root as i64)?;
                rows.insert(
                    path.to_owned(),
                    FileRow {
                        id,
                        path: path.to_owned(),
                        main: main.unwrap_or(id),
                        label: f.label.clone(),
                        root: f.root as i64,
                        ..FileRow::default()
                    },
                );
            }
            Ok(())
        })?;
        (env.committed)();
    }

    // Each listed transcript's session (by its row id), and the sessions' times.
    let mains: HashMap<&Path, i64> = found
        .iter()
        .filter_map(|f| Some((f.path.as_path(), rows.get(f.main.to_str()?)?.id)))
        .collect();
    let recency: HashMap<i64, i64> = found
        .iter()
        .filter_map(|f| Some((*mains.get(f.path.as_path())?, session_at(f))))
        .collect();
    let mut due_files: Vec<&Found> = found
        .iter()
        .filter(|f| {
            mains.contains_key(f.path.as_path())
                && f.path
                    .to_str()
                    .and_then(|p| rows.get(p))
                    .is_some_and(|r| due(r, f))
        })
        .collect();
    due_files.sort_by_cached_key(|f| {
        (
            Reverse(session_at(f)),
            f.main.clone(),
            !f.is_main(),
            Reverse(f.mtime),
            f.path.clone(),
        )
    });

    let mut pending: HashMap<i64, u32> = HashMap::new();
    for f in &due_files {
        *pending.entry(mains[f.path.as_path()]).or_default() += 1;
    }
    let mut status = Status {
        sessions_total: found.iter().filter(|f| f.is_main()).count() as u32,
        files_total: found.len() as u32,
        files: (found.len() - due_files.len()) as u32,
        bytes: store::disk_bytes(env.db),
        budget,
        ..Status::default()
    };
    status.sessions = found
        .iter()
        .filter(|f| {
            f.is_main()
                && mains
                    .get(f.path.as_path())
                    .is_some_and(|m| !pending.contains_key(m))
        })
        .count() as u32;

    let mut full = false;
    'files: for f in &due_files {
        if (env.stop)() {
            break;
        }
        let Some(path) = f.path.to_str() else {
            continue;
        };
        let m = mains[f.path.as_path()];
        let newer_than = recency.get(&m).copied().unwrap_or(0);
        status.building = true;
        (env.progress)(&status);
        hold(env);
        loop {
            if note.is_some()
                || (!room(env, budget)
                    && !make_room(conn, &mut rows, &recency, newer_than, env, budget)?)
            {
                full = true;
                break 'files;
            }
            let Some(row) = rows.get_mut(path) else {
                continue 'files;
            };
            match read_file(conn, row, f, env, budget)? {
                Outcome::Done => {
                    status.files += 1;
                    if let Some(p) = pending.get_mut(&m) {
                        *p -= 1;
                        if *p == 0 {
                            status.sessions += 1;
                        }
                    }
                    break;
                }
                Outcome::Raced => break,
                Outcome::Stopped => break 'files,
                // The index filled up midway: make room, and read on.
                Outcome::Full => {}
            }
        }
        status.bytes = store::disk_bytes(env.db);
    }
    // Left out: sessions not read for want of room.
    let unread: HashSet<i64> = rows
        .values()
        .filter(|r| r.state == state::LEFT_OUT || (full && r.offset == 0 && r.mtime == 0))
        .map(|r| r.main)
        .collect();
    status.left_out = unread.len() as u32;
    status.note = note.or_else(|| {
        (full && status.left_out > 0)
            .then(|| "The index is at its size budget: the oldest sessions are left out".to_owned())
    });
    status.building = false;
    // At rest the index is its database alone.
    store::checkpoint(conn)?;
    status.bytes = store::disk_bytes(env.db);
    (env.progress)(&status);
    Ok(status)
}

/// Runs `f` in a transaction (rolled back when it fails).
fn in_tx(conn: &Connection, f: impl FnOnce() -> Result<(), Fault>) -> Result<(), Fault> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match f() {
        Ok(()) => Ok(conn.execute_batch("COMMIT")?),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Makes room for a session last active at `newer_than`: drops the docs of the oldest sessions
/// older than it, one by one, giving their pages back, until the index may grow again. False when
/// no older session holds docs (the newer sessions keep the room).
fn make_room(
    conn: &Connection,
    rows: &mut HashMap<String, FileRow>,
    recency: &HashMap<i64, i64>,
    newer_than: i64,
    env: &Env,
    budget: u64,
) -> Result<bool, Fault> {
    let holding: HashSet<i64> = rows
        .values()
        .filter(|r| r.docs > 0 || r.offset > 0)
        .map(|r| r.main)
        .collect();
    let mut older: Vec<(i64, i64)> = recency
        .iter()
        .filter(|(m, at)| **at < newer_than && holding.contains(*m))
        .map(|(m, at)| (*at, *m))
        .collect();
    older.sort();
    for (_, m) in older {
        if (env.stop)() {
            return Ok(false);
        }
        in_tx(conn, || {
            for r in rows.values_mut().filter(|r| r.main == m) {
                store::drop_docs(conn, r.id)?;
                *r = unread(r, state::LEFT_OUT);
                store::save_file(conn, r)?;
            }
            Ok(())
        })?;
        (env.committed)();
        store::compact(conn, merge_pages(budget))?;
        if room(env, budget) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Debug, PartialEq)]
enum Outcome {
    /// Read to its end.
    Done,
    /// It changed while being opened (gone, replaced): the next pass reads it.
    Raced,
    /// Asked to stop.
    Stopped,
    /// The index reached its budget: room must be made before it reads on.
    Full,
}

/// Opens a transcript for reading; a symbolic link is refused (on Unix).
pub fn open_nofollow(p: &Path) -> std::io::Result<File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NOFOLLOW);
    }
    o.open(p)
}

/// [`open_nofollow`] found a symbolic link where a transcript was (it is not read).
fn is_link(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        e.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = e;
        false
    }
}

/// The [`MARK`] bytes before `offset`.
fn read_mark(path: &Path, offset: u64) -> Option<Vec<u8>> {
    let start = offset.saturating_sub(MARK);
    let mut f = open_nofollow(path).ok()?;
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0; (offset - start) as usize];
    f.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// The file is the one read so far, grown: reading on from its offset is enough.
fn continues(row: &FileRow, f: &Found) -> bool {
    row.offset > 0
        && row.ino == f.ino as i64
        && f.len >= row.offset as u64
        && read_mark(&f.path, row.offset as u64).is_some_and(|m| m == row.mark)
}

/// Skips the rest of a line: bytes skipped, and whether its newline came.
fn skip_line(r: &mut dyn BufRead) -> std::io::Result<(u64, bool)> {
    let mut n = 0u64;
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            return Ok((n, false));
        }
        if let Some(i) = memchr::memchr(b'\n', buf) {
            r.consume(i + 1);
            return Ok((n + i as u64 + 1, true));
        }
        let len = buf.len();
        r.consume(len);
        n += len as u64;
    }
}

/// Reads a transcript from where its row stands, a transaction per batch.
fn read_file(
    conn: &Connection,
    row: &mut FileRow,
    f: &Found,
    env: &Env,
    budget: u64,
) -> Result<Outcome, Fault> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match read_batches(conn, row, f, env, budget) {
        Ok(r) => {
            conn.execute_batch("COMMIT")?;
            (env.committed)();
            settle(conn, env, budget)?;
            Ok(r)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Doc text a batch may hold now: a quarter of the room left, within [`BATCH_TEXT_MIN`] and [`BATCH_TEXT`].
fn text_cap(env: &Env, budget: u64) -> usize {
    ((room_left(env, budget) / 4) as usize).clamp(BATCH_TEXT_MIN, BATCH_TEXT)
}

/// Saves a batch: where its docs are, the file's new offset, the pages merges freed given back.
fn flush(
    conn: &Connection,
    row: &mut FileRow,
    f: &Found,
    first: i64,
    lines: &mut Vec<(u64, u32)>,
) -> Result<(), Fault> {
    store::put_map(conn, row.id, first, lines)?;
    lines.clear();
    if !f.gz() {
        row.mark = read_mark(&f.path, row.offset as u64).unwrap_or_default();
    }
    store::save_file(conn, row)?;
    store::vacuum(conn)
}

/// After a batch's commit: a log grown past a sixteenth of the budget is copied into the database
/// and emptied (SQLite does so itself every MiB; a small budget needs it sooner).
fn settle(conn: &Connection, env: &Env, budget: u64) -> Result<(), Fault> {
    if store::wal_bytes(env.db) > budget / 16 {
        store::checkpoint(conn)?;
    }
    Ok(())
}

fn read_batches(
    conn: &Connection,
    row: &mut FileRow,
    f: &Found,
    env: &Env,
    budget: u64,
) -> Result<Outcome, Fault> {
    let gz = f.gz();
    let advisor = f.label.as_deref() == Some(ADVISOR);
    let mut file = match open_nofollow(&f.path) {
        Ok(file) => file,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
            ) || is_link(&e) =>
        {
            return Ok(Outcome::Raced);
        }
        Err(e) => return Err(e.into()),
    };
    if walk::ino(&file.metadata()?) != f.ino {
        return Ok(Outcome::Raced);
    }
    if gz || !continues(row, f) {
        if row.docs > 0 || row.offset > 0 {
            store::drop_docs(conn, row.id)?;
        }
        *row = unread(row, state::READ);
    }
    row.state = state::READ;
    row.ino = f.ino as i64;
    if f.is_main() && !gz {
        let head = crate::ops::host::read_head(&f.path);
        (row.sid, row.cwd, row.title) = (head.id, head.cwd, head.title);
    }
    let mut reader: Box<dyn BufRead> = if gz {
        Box::new(BufReader::with_capacity(
            1 << 20,
            flate2::read::MultiGzDecoder::new(file),
        ))
    } else {
        file.seek(SeekFrom::Start(row.offset as u64))?;
        Box::new(BufReader::with_capacity(1 << 20, file))
    };
    let mut pos = row.offset as u64;
    let mut line = Vec::with_capacity(64 * 1024);
    let mut lines: Vec<(u64, u32)> = Vec::new();
    let mut first = row.docs;
    let (mut batch_bytes, mut batch_text) = (0usize, 0usize);
    let mut cap = text_cap(env, budget);
    // An archive's title slot and header: its first two lines.
    let mut heads: Vec<String> = Vec::new();
    // Bytes of a last line still being written.
    let mut tail = 0u64;
    loop {
        line.clear();
        let n = match reader
            .by_ref()
            .take(LINE_MAX as u64 + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(n) => n,
            // A damaged archive: what came before the damage counts.
            Err(_) if gz => break,
            Err(e) => return Err(e.into()),
        };
        if n == 0 {
            break;
        }
        let complete = line.last() == Some(&b'\n');
        if !complete && line.len() > LINE_MAX {
            let (rest, ended) = skip_line(&mut *reader)?;
            if !ended {
                tail = n as u64 + rest;
                break;
            }
            pos += n as u64 + rest;
            row.offset = pos as i64;
            continue;
        }
        if !complete && !gz {
            tail = n as u64;
            break;
        }
        let start = pos;
        pos += n as u64;
        let body = if complete { &line[..n - 1] } else { &line[..] };
        if gz && f.is_main() && heads.len() < 2 {
            heads.push(String::from_utf8_lossy(docs::head_bytes(body, 64 * 1024)).into_owned());
        }
        if docs::is_message(body) {
            row.messages += 1;
        }
        let found = line_docs(body, advisor);
        if !found.is_empty() {
            if row.docs as u64 + found.len() as u64 > u64::from(SEQ_MAX) {
                row.state = state::CAPPED;
                break;
            }
            for (i, d) in found.iter().enumerate() {
                store::insert_doc(
                    conn,
                    docs::rowid(row.id, (row.docs as usize + i) as u32, d.kind),
                    &d.text,
                )?;
                batch_text += d.text.len();
            }
            lines.push((start, found.len() as u32));
            row.docs += found.len() as i64;
        }
        row.offset = pos as i64;
        batch_bytes += n;
        if batch_bytes >= BATCH_BYTES || batch_text >= cap {
            flush(conn, row, f, first, &mut lines)?;
            conn.execute_batch("COMMIT")?;
            (env.committed)();
            settle(conn, env, budget)?;
            first = row.docs;
            (batch_bytes, batch_text) = (0, 0);
            let more = room(env, budget);
            conn.execute_batch("BEGIN IMMEDIATE")?;
            if (env.stop)() {
                return Ok(Outcome::Stopped);
            }
            if !more {
                return Ok(Outcome::Full);
            }
            cap = text_cap(env, budget);
            hold(env);
        }
    }
    if !heads.is_empty() {
        let head = crate::ops::host::parse_session_head(
            &heads[0],
            heads.get(1).map_or("", String::as_str),
        );
        (row.sid, row.cwd, row.title) = (head.id, head.cwd, head.title);
    }
    row.len = if gz {
        f.len as i64
    } else {
        (pos + tail) as i64
    };
    row.mtime = f.mtime;
    flush(conn, row, f, first, &mut lines)?;
    Ok(Outcome::Done)
}
