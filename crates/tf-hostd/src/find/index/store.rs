//! The session index's database (architecture §3.27 "Session index"): SQLite at
//! `<home>/cache/search/index.db`, owner-only (the folder 0700, the files 0600), WAL.
//!
//! * `fts`: FTS5, contentless with deletes (`contentless_delete`), no positions (`detail=none`):
//!   the docs' words only, never their text, which stays in omp's files. A doc's rowid names its
//!   transcript, its number in it and its kind ([`super::docs::rowid`]).
//! * `files`: every transcript: how far it was read (offset, the [`MARK`] bytes before it, its
//!   size, identity and time when last read), its session (`main`), subagent name, folder and
//!   header facts, docs and `message` entries so far.
//! * `docmap`: where each doc's line starts, per batch of a file: varints of (line offset delta,
//!   docs on the line), so a snippet reads exactly its line.
//!
//! Anything that is not this schema (garbage, another version, a damaged file) is removed and
//! built again; a transaction per batch keeps a crash from leaving half a batch.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, params};

/// `PRAGMA user_version` of this schema, raised too when a line's docs change, so that every file is
/// read again (2: Claude's narration is part of the reply; summaries nobody can read are none).
pub const SCHEMA: i64 = 2;
/// `PRAGMA application_id`: "TFSI".
const APP_ID: i64 = 0x5446_5349;
/// Bytes before a file's read offset kept to tell a grown file from a rewritten one.
pub const MARK: u64 = 64;

/// What went wrong with the database.
#[derive(Debug)]
pub enum Fault {
    /// Not a session index of this version, or damaged: remove it and build it again.
    Damaged(String),
    Io(String),
}

impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fault::Damaged(e) => write!(f, "damaged: {e}"),
            Fault::Io(e) => f.write_str(e),
        }
    }
}

impl From<rusqlite::Error> for Fault {
    fn from(e: rusqlite::Error) -> Self {
        if matches!(
            e.sqlite_error_code(),
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
        ) {
            Fault::Damaged(e.to_string())
        } else {
            Fault::Io(e.to_string())
        }
    }
}

impl From<std::io::Error> for Fault {
    fn from(e: std::io::Error) -> Self {
        Fault::Io(e.to_string())
    }
}

const TABLES: &str = "
CREATE TABLE files(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  main INTEGER NOT NULL,
  label TEXT,
  root INTEGER NOT NULL,
  len INTEGER NOT NULL DEFAULT 0,
  ino INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0,
  mark BLOB NOT NULL DEFAULT x'',
  docs INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  sid TEXT,
  cwd TEXT,
  title TEXT,
  state INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE docmap(file INTEGER NOT NULL, first INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(file, first)) WITHOUT ROWID;
CREATE VIRTUAL TABLE fts USING fts5(text, content='', contentless_delete=1, detail=none, tokenize='unicode61 remove_diacritics 2');
";

/// The `-wal` / `-shm` companions of the database file.
fn companion(db: &Path, suffix: &str) -> PathBuf {
    let mut s = db.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Removes the database and its companions.
pub fn remove(db: &Path) {
    for p in [
        db.to_path_buf(),
        companion(db, "-wal"),
        companion(db, "-shm"),
    ] {
        let _ = std::fs::remove_file(p);
    }
}

/// Bytes the index takes on disk (the database and its write-ahead log).
pub fn disk_bytes(db: &Path) -> u64 {
    [db.to_path_buf(), companion(db, "-wal")]
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum()
}

/// Bytes of the write-ahead log.
pub fn wal_bytes(db: &Path) -> u64 {
    std::fs::metadata(companion(db, "-wal")).map_or(0, |m| m.len())
}

/// What an open file is.
enum Schema {
    /// A session index of this version.
    Ours,
    /// A session index an older (or newer) tf-hostd built.
    OtherVersion(i64),
    /// Nothing in it yet.
    Empty,
}

fn check_schema(conn: &Connection) -> Result<Schema, Fault> {
    let app: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if app == APP_ID {
        return Ok(if version == SCHEMA { Schema::Ours } else { Schema::OtherVersion(version) });
    }
    let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))?;
    if app == 0 && version == 0 && tables == 0 {
        return Ok(Schema::Empty);
    }
    Err(Fault::Damaged(format!("not a session index (application {app:#x}, version {version})")))
}

/// Opens the index for writing, creating it (owner-only) when absent. `Damaged` when the file is
/// something else: [`open_or_rebuild`] removes it.
pub fn open(db: &Path) -> Result<Connection, Fault> {
    if let Some(dir) = db.parent() {
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        crate::secure::ensure_private_dir(dir)?;
    }
    if !db.exists() {
        crate::secure::write_private_atomic(db, &companion(db, ".new"), b"")?;
    }
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    match check_schema(&conn)? {
        Schema::Ours => {}
        Schema::OtherVersion(v) => return Err(Fault::Damaged(format!("its version is {v}, this tf-hostd's is {SCHEMA}"))),
        Schema::Empty => {
            // auto_vacuum only takes before the first table: deletions give their pages back.
            conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL;")?;
            conn.execute_batch(&format!("BEGIN; {TABLES} PRAGMA application_id = {APP_ID}; PRAGMA user_version = {SCHEMA}; COMMIT;"))?;
        }
    }
    // The log is checkpointed every 1 MiB and kept at 1 MiB: it counts against the size budget.
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -4096; PRAGMA wal_autocheckpoint = 256; PRAGMA journal_size_limit = 1048576; PRAGMA temp_store = MEMORY;")?;
    Ok(conn)
}

/// [`open`], and on a damaged or foreign file: remove it and start a new index.
pub fn open_or_rebuild(db: &Path) -> Result<Connection, Fault> {
    match open(db) {
        Err(Fault::Damaged(why)) => {
            tracing::warn!("session index {}: {why}; building it again", db.display());
            remove(db);
            open(db)
        }
        other => other,
    }
}

/// A connection for queries (never writes). `None` when there is no index yet: searches then read the
/// session files themselves.
pub fn open_reader(db: &Path) -> Result<Option<Connection>, Fault> {
    if !db.exists() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(2))?;
    // Empty while the writer creates it; another version's after an update, until the writer replaces it.
    if !matches!(check_schema(&conn)?, Schema::Ours) {
        return Ok(None);
    }
    conn.execute_batch("PRAGMA cache_size = -8192; PRAGMA temp_store = MEMORY;")?;
    Ok(Some(conn))
}

/// How a transcript stands in the index.
pub mod state {
    /// Read up to its offset.
    pub const READ: i64 = 0;
    /// Not indexed: the index is at its size budget (newer sessions took the room).
    pub const LEFT_OUT: i64 = 1;
    /// Read up to [`super::super::docs::SEQ_MAX`] docs; the rest is not indexed.
    pub const CAPPED: i64 = 2;
}

/// One row of `files`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FileRow {
    pub id: i64,
    pub path: String,
    pub main: i64,
    pub label: Option<String>,
    pub root: i64,
    pub len: i64,
    pub ino: i64,
    pub mtime: i64,
    pub offset: i64,
    pub mark: Vec<u8>,
    pub docs: i64,
    pub messages: i64,
    pub sid: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub state: i64,
}

const COLUMNS: &str = "id, path, main, label, root, len, ino, mtime, offset, mark, docs, messages, sid, cwd, title, state";

fn row_of(r: &rusqlite::Row<'_>) -> rusqlite::Result<FileRow> {
    Ok(FileRow {
        id: r.get(0)?,
        path: r.get(1)?,
        main: r.get(2)?,
        label: r.get(3)?,
        root: r.get(4)?,
        len: r.get(5)?,
        ino: r.get(6)?,
        mtime: r.get(7)?,
        offset: r.get(8)?,
        mark: r.get(9)?,
        docs: r.get(10)?,
        messages: r.get(11)?,
        sid: r.get(12)?,
        cwd: r.get(13)?,
        title: r.get(14)?,
        state: r.get(15)?,
    })
}

pub fn files(conn: &Connection) -> Result<Vec<FileRow>, Fault> {
    let mut stmt = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM files"))?;
    let rows = stmt
        .query_map([], row_of)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The row of a file the index holds, by its path as listed.
pub fn file_by_path(conn: &Connection, path: &str) -> Result<Option<FileRow>, Fault> {
    let mut stmt = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM files WHERE path = ?1"))?;
    Ok(stmt.query_row([path], row_of).optional()?)
}

/// A new transcript row (of session `main`, or its own session when `None`); its id.
pub fn insert_file(
    conn: &Connection,
    path: &str,
    main: Option<i64>,
    label: Option<&str>,
    root: i64,
) -> Result<i64, Fault> {
    let id: i64 = conn.prepare_cached("INSERT INTO files(path, main, label, root) VALUES (?1, coalesce(?2, 0), ?3, ?4) RETURNING id")?.query_row(params![path, main, label, root], |r| r.get(0))?;
    if main.is_none() {
        conn.prepare_cached("UPDATE files SET main = id WHERE id = ?1")?
            .execute([id])?;
    }
    Ok(id)
}

pub fn save_file(conn: &Connection, f: &FileRow) -> Result<(), Fault> {
    conn.prepare_cached("UPDATE files SET len = ?2, ino = ?3, mtime = ?4, offset = ?5, mark = ?6, docs = ?7, messages = ?8, sid = ?9, cwd = ?10, title = ?11, state = ?12 WHERE id = ?1")?
        .execute(params![f.id, f.len, f.ino, f.mtime, f.offset, f.mark, f.docs, f.messages, f.sid, f.cwd, f.title, f.state])?;
    Ok(())
}

/// Drops a transcript's docs (and where they were).
pub fn drop_docs(conn: &Connection, id: i64) -> Result<(), Fault> {
    let (lo, hi) = super::docs::file_rowids(id);
    conn.prepare_cached("DELETE FROM fts WHERE rowid BETWEEN ?1 AND ?2")?
        .execute([lo, hi])?;
    conn.prepare_cached("DELETE FROM docmap WHERE file = ?1")?
        .execute([id])?;
    Ok(())
}

/// Forgets a transcript.
pub fn delete_file(conn: &Connection, id: i64) -> Result<(), Fault> {
    drop_docs(conn, id)?;
    conn.prepare_cached("DELETE FROM files WHERE id = ?1")?
        .execute([id])?;
    Ok(())
}

pub fn insert_doc(conn: &Connection, rowid: i64, text: &str) -> Result<(), Fault> {
    conn.prepare_cached("INSERT INTO fts(rowid, text) VALUES (?1, ?2)")?
        .execute(params![rowid, text])?;
    Ok(())
}

/// Records where the docs from `first` on are: `lines` = (line offset, docs on it), in order.
pub fn put_map(
    conn: &Connection,
    file: i64,
    first: i64,
    lines: &[(u64, u32)],
) -> Result<(), Fault> {
    if lines.is_empty() {
        return Ok(());
    }
    conn.prepare_cached("INSERT OR REPLACE INTO docmap(file, first, data) VALUES (?1, ?2, ?3)")?
        .execute(params![file, first, encode_map(lines)])?;
    Ok(())
}

/// Where doc `seq` of `file` is: its line's offset and its number among the line's docs.
pub fn locate(conn: &Connection, file: i64, seq: u32) -> Result<Option<(u64, usize)>, Fault> {
    let chunk: Option<(i64, Vec<u8>)> = conn
        .prepare_cached("SELECT first, data FROM docmap WHERE file = ?1 AND first <= ?2 ORDER BY first DESC LIMIT 1")?
        .query_row(params![file, i64::from(seq)], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((first, data)) = chunk else {
        return Ok(None);
    };
    let mut at = first as u64;
    for (offset, n) in decode_map(&data) {
        let n = u64::from(n);
        if u64::from(seq) < at + n {
            return Ok(Some((offset, (u64::from(seq) - at) as usize)));
        }
        at += n;
    }
    Ok(None)
}

/// Gives the pages of dropped docs back: the free pages go back to the file system, then FTS5
/// merges segments that hold deleted docs, at most `pages` pages a step and [`COMPACT_STEPS`]
/// steps (fewer than two changes: nothing was left to merge), the log emptied after each.
pub fn compact(conn: &Connection, pages: i64) -> Result<(), Fault> {
    vacuum(conn)?;
    checkpoint(conn)?;
    for _ in 0..COMPACT_STEPS {
        let before = conn.total_changes();
        // Negative: any segments may merge, not only ones of a level.
        conn.execute("INSERT INTO fts(fts, rank) VALUES ('merge', ?1)", [-pages])?;
        let merged = conn.total_changes() >= before + 2;
        vacuum(conn)?;
        checkpoint(conn)?;
        if !merged {
            break;
        }
    }
    Ok(())
}

/// Merge steps per [`compact`].
const COMPACT_STEPS: usize = 8;

/// Returns the free pages (what FTS5's merges and dropped docs leave) to the file system. The
/// pragma frees one page per step, so it is stepped to its end.
pub fn vacuum(conn: &Connection) -> Result<(), Fault> {
    let mut stmt = conn.prepare_cached("PRAGMA incremental_vacuum")?;
    let mut rows = stmt.query([])?;
    while rows.next()?.is_some() {}
    Ok(())
}

/// Copies the write-ahead log into the database and empties it (the end of a pass: at rest the
/// index is its database file alone).
pub fn checkpoint(conn: &Connection) -> Result<(), Fault> {
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    Ok(())
}

fn put_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push((v as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn get_varint(data: &[u8], at: &mut usize) -> Option<u64> {
    let mut v = 0u64;
    for shift in (0..64).step_by(7) {
        let b = *data.get(*at)?;
        *at += 1;
        v |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

pub fn encode_map(lines: &[(u64, u32)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines.len() * 3);
    let mut prev = 0u64;
    for &(offset, n) in lines {
        put_varint(&mut out, offset - prev);
        put_varint(&mut out, u64::from(n));
        prev = offset;
    }
    out
}

pub fn decode_map(data: &[u8]) -> Vec<(u64, u32)> {
    let mut out = Vec::new();
    let (mut at, mut prev) = (0usize, 0u64);
    while at < data.len() {
        let (Some(delta), Some(n)) = (get_varint(data, &mut at), get_varint(data, &mut at)) else {
            break;
        };
        prev += delta;
        out.push((prev, n as u32));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::SnippetKind;

    #[test]
    fn maps_round_trip_and_locate_docs() {
        let lines = [(0u64, 1u32), (120, 3), (5_000_000_000, 2)];
        assert_eq!(decode_map(&encode_map(&lines)), lines);
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("search/index.db");
        let conn = open(&db).unwrap();
        let id = insert_file(&conn, "/s/a.jsonl", None, None, 0).unwrap();
        put_map(&conn, id, 0, &lines).unwrap();
        put_map(&conn, id, 6, &[(6_000_000_000, 4)]).unwrap();
        assert_eq!(locate(&conn, id, 0).unwrap(), Some((0, 0)));
        assert_eq!(locate(&conn, id, 3).unwrap(), Some((120, 2)));
        assert_eq!(locate(&conn, id, 4).unwrap(), Some((5_000_000_000, 0)));
        assert_eq!(locate(&conn, id, 9).unwrap(), Some((6_000_000_000, 3)));
        assert_eq!(locate(&conn, id, 10).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_index_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cache/search/index.db");
        let conn = open(&db).unwrap();
        insert_doc(
            &conn,
            super::super::docs::rowid(1, 0, SnippetKind::User),
            "hello",
        )
        .unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(db.parent().unwrap()), 0o700);
        assert_eq!(mode(&db), 0o600);
        assert_eq!(
            mode(&companion(&db, "-wal")),
            0o600,
            "SQLite gives its log the database's mode"
        );
    }

    fn conn_version(db: &Path, version: i64) {
        Connection::open(db).unwrap().execute_batch(&format!("PRAGMA user_version = {version};")).unwrap();
    }

    #[test]
    fn a_damaged_or_foreign_file_is_built_again() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("search/index.db");
        {
            let conn = open(&db).unwrap();
            insert_file(&conn, "/s/a.jsonl", None, None, 0).unwrap();
        }
        // Garbage where the database was.
        std::fs::write(&db, vec![0x5a; 8192]).unwrap();
        let _ = std::fs::remove_file(companion(&db, "-wal"));
        let _ = std::fs::remove_file(companion(&db, "-shm"));
        assert!(matches!(open(&db), Err(Fault::Damaged(_))));
        let conn = open_or_rebuild(&db).unwrap();
        assert!(files(&conn).unwrap().is_empty(), "a new, empty index");
        drop(conn);
        // Another version's, after an update: built again, and until then searches read the files.
        conn_version(&db, SCHEMA - 1);
        assert!(open_reader(&db).unwrap().is_none());
        assert!(matches!(open(&db), Err(Fault::Damaged(_))));
        drop(open_or_rebuild(&db).unwrap());
        assert!(open_reader(&db).unwrap().is_some());
        // Another program's database is not ours either.
        remove(&db);
        Connection::open(&db)
            .unwrap()
            .execute_batch("CREATE TABLE other(x); PRAGMA user_version = 7;")
            .unwrap();
        assert!(matches!(open(&db), Err(Fault::Damaged(_))));
        assert!(open_or_rebuild(&db).is_ok());
    }
}
