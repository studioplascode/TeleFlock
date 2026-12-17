//! The host's copy of the registry: SQLite at `<home>/cache/mcp-registry/catalog.db` (owner-only
//! folder and file, WAL).
//!
//! * `servers`: one row per server (its latest version) with what search, filters and order need:
//!   the publisher's label, the words of its short name and title, the sort key, score, flags
//!   ([`super::derive::flag`]), the runners its packages need, its times, and the generation of the
//!   whole copy that last saw it (`generation`).
//! * `blobs`: the entry as the registry sent it (deflated JSON), apart so scans stay small.
//! * `fts`: FTS5 over short name, title, publisher, description and packages/hosts; contentless,
//!   `detail=column` (no positions: matching and filters, the order comes from [`query`]'s own rank).
//! * `meta`: the copy's state (see [`Meta`]).
//!
//! Anything that is not this schema (another version, a damaged file) is removed and built again:
//! it is a cache of a public listing.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, params_from_iter, Connection, ErrorCode, OpenFlags, OptionalExtension};
use tf_proto::{McpCatalogCounts, McpCatalogKind, McpCatalogSort, Millis};

use super::derive::{derive, flag};
use super::registry::{Fetched, Status};

/// `PRAGMA user_version` of this schema.
const SCHEMA: i64 = 1;
/// `PRAGMA application_id`: "TFMC".
const APP_ID: i64 = 0x5446_4d43;

const TABLES: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE servers(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL,
  pub TEXT NOT NULL,
  shortw TEXT NOT NULL,
  titlew TEXT NOT NULL,
  sortkey TEXT NOT NULL,
  score INTEGER NOT NULL,
  flags INTEGER NOT NULL,
  runners INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  published INTEGER NOT NULL
);
CREATE INDEX servers_score ON servers(score DESC, updated DESC);
CREATE INDEX servers_updated ON servers(updated DESC);
CREATE INDEX servers_sortkey ON servers(sortkey);
CREATE INDEX servers_gen ON servers(generation);
CREATE TABLE blobs(id INTEGER PRIMARY KEY, data BLOB NOT NULL);
CREATE VIRTUAL TABLE fts USING fts5(short, title, publisher, description, extra, content='', contentless_delete=1, detail=column, tokenize='unicode61 remove_diacritics 2');
";

/// What went wrong with the database.
#[derive(Debug)]
pub enum Fault {
    /// Not a catalog of this version, or damaged: remove it and start again.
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
        if matches!(e.sqlite_error_code(), Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)) {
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

fn companion(db: &Path, suffix: &str) -> PathBuf {
    let mut s = db.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Removes the database and its companions.
pub fn remove(db: &Path) {
    for p in [db.to_path_buf(), companion(db, "-wal"), companion(db, "-shm")] {
        let _ = std::fs::remove_file(p);
    }
}

fn check_schema(conn: &Connection) -> Result<bool, Fault> {
    let app: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if app == APP_ID && version == SCHEMA {
        return Ok(true);
    }
    let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))?;
    if app == 0 && version == 0 && tables == 0 {
        return Ok(false);
    }
    Err(Fault::Damaged(format!("not an MCP catalog of version {SCHEMA} (application {app:#x}, version {version})")))
}

fn open_once(db: &Path) -> Result<Connection, Fault> {
    if let Some(dir) = db.parent() {
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        crate::secure::ensure_private_dir(dir)?;
    }
    if !db.exists() {
        crate::secure::write_private_atomic(db, &companion(db, ".new"), b"")?;
    }
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    // Schema check and creation under the write lock: another process never sees half a schema.
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let made = check_schema(&conn).and_then(|ours| {
        if !ours {
            conn.execute_batch(&format!("PRAGMA auto_vacuum = INCREMENTAL; {TABLES} PRAGMA application_id = {APP_ID}; PRAGMA user_version = {SCHEMA};"))?;
        }
        Ok(())
    });
    conn.execute_batch(if made.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
    made?;
    conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA cache_size = -8192; PRAGMA temp_store = MEMORY; PRAGMA journal_size_limit = 4194304;")?;
    Ok(conn)
}

/// Opens the copy (created owner-only when missing); a damaged or foreign file is removed and a new
/// copy started.
pub fn open(db: &Path) -> Result<Connection, Fault> {
    // A request and the sync task can open a new copy at once: one at a time, the second one finds
    // the first one's file and schema instead of replacing it or taking it for a foreign one.
    static OPENING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = OPENING.lock().unwrap_or_else(|e| e.into_inner());
    match open_once(db) {
        Err(Fault::Damaged(why)) => {
            tracing::warn!("mcp catalog {}: {why}; starting a new copy", db.display());
            remove(db);
            open_once(db)
        }
        other => other,
    }
}

// ───────────────────────────── meta ─────────────────────────────

/// The copy's state.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Meta {
    /// The registry it copies (another one starts a new copy).
    pub registry: Option<String>,
    /// Generation of the current (or last) whole copy; rows it didn't see are dropped when it ends.
    pub generation: i64,
    /// A whole copy runs: where to continue (`""`: from the start).
    pub cursor: Option<String>,
    /// When the running or last whole copy started (host clock, ms).
    pub pass_started: Option<Millis>,
    /// When the last whole copy ended.
    pub pass_done: Option<Millis>,
    /// A whole copy ended at least once.
    pub complete: bool,
    /// `updated_since` of the next update (RFC 3339).
    pub since: Option<String>,
    /// When the copy was last brought up to date.
    pub synced_at: Option<Millis>,
}

fn get(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()
}

fn set(conn: &Connection, key: &str, value: Option<&str>) -> rusqlite::Result<()> {
    match value {
        Some(v) => conn.execute("INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, v])?,
        None => conn.execute("DELETE FROM meta WHERE key = ?1", [key])?,
    };
    Ok(())
}

pub fn read_meta(conn: &Connection) -> rusqlite::Result<Meta> {
    let num = |k: &str| -> rusqlite::Result<Option<i64>> { Ok(get(conn, k)?.and_then(|v| v.parse().ok())) };
    Ok(Meta {
        registry: get(conn, "registry")?,
        generation: num("generation")?.unwrap_or(0),
        cursor: get(conn, "cursor")?,
        pass_started: num("pass_started")?,
        pass_done: num("pass_done")?,
        complete: get(conn, "complete")?.as_deref() == Some("1"),
        since: get(conn, "since")?,
        synced_at: num("synced_at")?,
    })
}

pub fn write_meta(conn: &Connection, m: &Meta) -> rusqlite::Result<()> {
    set(conn, "registry", m.registry.as_deref())?;
    set(conn, "generation", Some(&m.generation.to_string()))?;
    set(conn, "cursor", m.cursor.as_deref())?;
    set(conn, "pass_started", m.pass_started.map(|v| v.to_string()).as_deref())?;
    set(conn, "pass_done", m.pass_done.map(|v| v.to_string()).as_deref())?;
    set(conn, "complete", m.complete.then_some("1"))?;
    set(conn, "since", m.since.as_deref())?;
    set(conn, "synced_at", m.synced_at.map(|v| v.to_string()).as_deref())?;
    Ok(())
}

/// Servers in the copy.
pub fn count(conn: &Connection) -> rusqlite::Result<u32> {
    conn.query_row("SELECT count(*) FROM servers", [], |r| r.get(0))
}

/// Forgets every server (another registry).
pub fn clear(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("DELETE FROM fts; DELETE FROM blobs; DELETE FROM servers; DELETE FROM meta;")
}

// ───────────────────────────── writes ─────────────────────────────

/// The stored form of an entry: the registry's `server` object and its lifecycle.
pub fn pack(f: &Fetched) -> Vec<u8> {
    let v = serde_json::json!({
        "server": f.raw,
        "status": match f.status { Status::Deprecated => "deprecated", Status::Deleted => "deleted", Status::Active => "active" },
        "statusMessage": f.status_message,
        "publishedAt": f.published_at,
        "updatedAt": f.updated_at,
    });
    let json = serde_json::to_vec(&v).unwrap_or_default();
    let mut enc = flate2::write::DeflateEncoder::new(Vec::with_capacity(json.len() / 2), flate2::Compression::default());
    let _ = enc.write_all(&json);
    enc.finish().unwrap_or_default()
}

/// [`pack`]'s bytes as the entry again.
pub fn unpack(data: &[u8]) -> Option<Fetched> {
    let mut json = Vec::new();
    flate2::read::DeflateDecoder::new(data).take(4 << 20).read_to_end(&mut json).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&json).ok()?;
    let raw = v.get("server")?.clone();
    let server = super::registry::normalize(&raw)?;
    let status = match v.get("status").and_then(|s| s.as_str()) {
        Some("deprecated") => Status::Deprecated,
        Some("deleted") => Status::Deleted,
        _ => Status::Active,
    };
    Some(Fetched {
        server,
        raw,
        status,
        status_message: v.get("statusMessage").and_then(|s| s.as_str()).map(str::to_string),
        published_at: v.get("publishedAt").and_then(|s| s.as_i64()),
        updated_at: v.get("updatedAt").and_then(|s| s.as_i64()),
    })
}

/// Saves an entry (seen by whole copy `generation`), replacing the server's earlier one.
pub fn upsert(conn: &Connection, f: &Fetched, generation: i64) -> rusqlite::Result<()> {
    let d = derive(f);
    let id: Option<i64> = conn.query_row("SELECT id FROM servers WHERE name = ?1", [&f.server.name], |r| r.get(0)).optional()?;
    let (updated, published) = (f.updated_at.unwrap_or(0), f.published_at.unwrap_or(0));
    let id = match id {
        Some(id) => {
            conn.execute(
                "UPDATE servers SET generation = ?2, pub = ?3, shortw = ?4, titlew = ?5, sortkey = ?6, score = ?7, flags = ?8, runners = ?9, updated = ?10, published = ?11 WHERE id = ?1",
                params![id, generation, d.label, d.shortw, d.titlew, d.sortkey, d.score, d.flags, d.runners, updated, published],
            )?;
            conn.execute("DELETE FROM fts WHERE rowid = ?1", [id])?;
            id
        }
        None => {
            conn.execute(
                "INSERT INTO servers(name, generation, pub, shortw, titlew, sortkey, score, flags, runners, updated, published) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![f.server.name, generation, d.label, d.shortw, d.titlew, d.sortkey, d.score, d.flags, d.runners, updated, published],
            )?;
            conn.last_insert_rowid()
        }
    };
    conn.execute("INSERT INTO blobs(id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = excluded.data", params![id, pack(f)])?;
    let [a, b, c, e, x] = &d.fts;
    conn.execute("INSERT INTO fts(rowid, short, title, publisher, description, extra) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", params![id, a, b, c, e, x])?;
    Ok(())
}

/// Drops a server (deleted from the registry).
pub fn delete(conn: &Connection, name: &str) -> rusqlite::Result<()> {
    if let Some(id) = conn.query_row("SELECT id FROM servers WHERE name = ?1", [name], |r| r.get::<_, i64>(0)).optional()? {
        conn.execute("DELETE FROM fts WHERE rowid = ?1", [id])?;
        conn.execute("DELETE FROM blobs WHERE id = ?1", [id])?;
        conn.execute("DELETE FROM servers WHERE id = ?1", [id])?;
    }
    Ok(())
}

/// Drops the servers a whole copy (`generation`) didn't see: gone from the registry.
pub fn drop_unseen(conn: &Connection, generation: i64) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM servers WHERE generation < ?1)", [generation])?;
    conn.execute("DELETE FROM blobs WHERE id IN (SELECT id FROM servers WHERE generation < ?1)", [generation])?;
    conn.execute("DELETE FROM servers WHERE generation < ?1", [generation])
}

/// Saves a page in one transaction: upserts, deletions, and the copy's state after it.
pub fn save_page(conn: &mut Connection, entries: &[Fetched], generation: i64, meta: &Meta) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    for f in entries {
        match f.status {
            Status::Deleted => delete(&tx, &f.server.name)?,
            _ => upsert(&tx, f, generation)?,
        }
    }
    write_meta(&tx, meta)?;
    tx.commit()
}

// ───────────────────────────── queries ─────────────────────────────

/// What `mcp.catalog` asks the copy.
#[derive(Debug, Clone)]
pub struct Ask {
    /// The query's words (lower case), at most 8.
    pub words: Vec<String>,
    pub kind: Option<McpCatalogKind>,
    pub no_key: bool,
    pub domain: bool,
    pub runnable: bool,
    /// The runners on the host's PATH ([`super::derive::runner`] bits).
    pub host_runners: i64,
    pub sort: McpCatalogSort,
    pub offset: u32,
    pub limit: u32,
}

/// The answer: the page's entries, the matches with the filters, the counts per filter.
#[derive(Debug)]
pub struct Found {
    pub entries: Vec<Fetched>,
    pub total: u32,
    pub counts: McpCatalogCounts,
    pub left_out: u32,
}

/// The FTS5 expression of the words: all of them, each a prefix (one character: itself).
pub fn expression(words: &[String]) -> Option<String> {
    let terms: Vec<String> = words
        .iter()
        .map(|w| {
            let q = w.replace('"', "\"\"");
            if w.chars().count() >= 2 { format!("\"{q}\"*") } else { format!("\"{q}\"") }
        })
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

/// The filters as SQL over `s` (no parameters: numbers only).
fn filters(a: &Ask) -> String {
    let mut out = vec![format!("(s.flags & {}) = 0", flag::BUILTIN)];
    match a.kind {
        Some(McpCatalogKind::Remote) => out.push(format!("(s.flags & {}) != 0", flag::REMOTE)),
        Some(McpCatalogKind::Local) => out.push(format!("(s.flags & {}) != 0", flag::LOCAL)),
        None => {}
    }
    if a.no_key {
        out.push(format!("(s.flags & {}) != 0", flag::NO_KEY));
    }
    if a.domain {
        out.push(format!("(s.flags & {}) != 0", flag::DOMAIN));
    }
    if a.runnable {
        out.push(runnable(a.host_runners));
    }
    out.join(" AND ")
}

fn runnable(host: i64) -> String {
    format!("((s.flags & {}) != 0 OR (s.runners & {host}) != 0)", flag::REMOTE)
}

/// How well a row matches the words: the publisher's name (`notion` for notion.com) first, then
/// whole words of the server's short name and title, then words that start there; the entry's
/// completeness breaks ties. Parameters `?2…` are the words.
fn rank(words: &[String]) -> String {
    let mut parts = Vec::new();
    for (i, w) in words.iter().enumerate() {
        let p = i + 2;
        let long = if w.chars().count() >= 4 { format!("WHEN instr(s.pub, ?{p}) > 0 THEN 60 ") } else { String::new() };
        parts.push(format!(
            "(CASE WHEN s.pub = ?{p} THEN 100 {long}ELSE 0 END) \
             + (CASE WHEN instr(s.shortw, ' ' || ?{p} || ' ') > 0 THEN 50 WHEN instr(s.shortw, ' ' || ?{p}) > 0 THEN 25 ELSE 0 END) \
             + (CASE WHEN instr(s.titlew, ' ' || ?{p} || ' ') > 0 THEN 40 WHEN instr(s.titlew, ' ' || ?{p}) > 0 THEN 20 ELSE 0 END)"
        ));
    }
    parts.push("s.score / 4.0".into());
    parts.join(" + ")
}

/// Runs a search (words) or a browse (none) over the copy.
pub fn query(conn: &Connection, a: &Ask) -> rusqlite::Result<Found> {
    let expr = expression(&a.words);
    // With words: the FTS matches (parameter 1); without: every server.
    let from = if expr.is_some() { "servers s JOIN (SELECT rowid AS id FROM fts WHERE fts MATCH ?1) m ON m.id = s.id" } else { "servers s" };
    let mut args: Vec<String> = Vec::new();
    if let Some(e) = &expr {
        args.push(e.clone());
        args.extend(a.words.iter().cloned());
    }
    let keep = format!("(s.flags & {}) = 0", flag::BUILTIN);
    let counts_sql = format!(
        "SELECT \
           coalesce(sum({keep}), 0), \
           coalesce(sum({keep} AND (s.flags & {r}) != 0), 0), \
           coalesce(sum({keep} AND (s.flags & {l}) != 0), 0), \
           coalesce(sum({keep} AND (s.flags & {n}) != 0), 0), \
           coalesce(sum({keep} AND (s.flags & {d}) != 0), 0), \
           coalesce(sum({keep} AND {run}), 0), \
           coalesce(sum(NOT {keep}), 0), \
           coalesce(sum({f}), 0) \
         FROM {from}",
        r = flag::REMOTE,
        l = flag::LOCAL,
        n = flag::NO_KEY,
        d = flag::DOMAIN,
        run = runnable(a.host_runners),
        f = filters(a),
    );
    // The counts only use parameter 1 (the expression).
    let count_args: Vec<&String> = args.iter().take(usize::from(expr.is_some())).collect();
    let (all, remote, local, no_key, domain, run, left_out, total): (u32, u32, u32, u32, u32, u32, u32, u32) =
        conn.query_row(&counts_sql, params_from_iter(count_args), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)))?;

    let order = match (a.sort, expr.is_some()) {
        (McpCatalogSort::Relevance, true) => format!("({}) DESC, s.updated DESC, s.name", rank(&a.words)),
        (McpCatalogSort::Relevance, false) => "s.score DESC, s.updated DESC, s.name".to_string(),
        (McpCatalogSort::Recent, _) => "s.updated DESC, s.name".to_string(),
        (McpCatalogSort::Name, _) => "s.sortkey, s.name".to_string(),
    };
    let page_args: Vec<&String> = if matches!(a.sort, McpCatalogSort::Relevance) { args.iter().collect() } else { args.iter().take(usize::from(expr.is_some())).collect() };
    let sql = format!(
        "SELECT b.data FROM {from} JOIN blobs b ON b.id = s.id WHERE {} ORDER BY {order} LIMIT {} OFFSET {}",
        filters(a),
        a.limit,
        a.offset
    );
    let mut stmt = conn.prepare(&sql)?;
    let entries = stmt.query_map(params_from_iter(page_args), |r| r.get::<_, Vec<u8>>(0))?.filter_map(|b| b.ok().and_then(|b| unpack(&b))).collect();
    Ok(Found { entries, total, counts: McpCatalogCounts { all, remote, local, no_key, verified_domain: domain, runnable: run }, left_out })
}
