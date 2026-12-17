//! Answering `search.query` from the session index (architecture §3.27 "Session index").
//!
//! **Words.** The index's own tokenizer (FTS5 `unicode61`, case and diacritics folded) cuts the
//! query into words. A word of two or more characters matches the words it begins, a one-character
//! word only itself; every word must be in one doc (a transcript row), or, for a session as a
//! whole, in its title and folder.
//! **Matches** are read newest transcript first (the rowid order), at most [`SCAN_MAX`] or for
//! [`SCAN_TIME`] (`partial`: only the newest matches of a very common query were weighed).
//! **Ranking.** Per session: the weight of its matching rows (a prompt 8, a summary 6, a reply 5,
//! thinking and tool calls 3, other messages 2, tool output 1; in a subagent's transcript ×0.75,
//! an advisor's ×0.5) as `8·ln(1 + weight)`, plus 30 when every word is in its title (12 when every
//! word is in its title or folder, 6 when some are in its title), plus `12·½^(age/30 days)`.
//! **Snippets.** A session's [`SNIPPETS`] best rows (heaviest first, then newest), read back from
//! their line in omp's file (the doc map says where) and shown oldest first, the query (else its
//! longest word) marked; a file that changed under the index gives no snippet.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use tf_proto::{Millis, PastSession, SearchSnippet, SessionSearchHit};

use super::build::{LINE_MAX, open_nofollow};
use super::docs::{self, ADVISOR, Doc, line_docs};
use super::store::{self, Fault};
use super::walk::{self, Root};
use crate::find::text::{Needle, collapse, snippet};

pub const LIMIT_DEFAULT: usize = 20;
pub const LIMIT_MAX: usize = 200;
/// Matching docs weighed per query at most…
pub const SCAN_MAX: u64 = 400_000;
/// …and for at most this long.
pub const SCAN_TIME: Duration = Duration::from_millis(200);
pub const SNIPPETS: usize = 3;
/// Reading snippets stops after this long (the rest of the hits come without).
const SNIPPET_TIME: Duration = Duration::from_millis(400);
/// Query words used at most.
const TERMS_MAX: usize = 8;
/// Characters of a row's start shown when the query cannot be marked in it.
const HEAD_CHARS: usize = 120;

/// What a query knows of one transcript.
#[derive(Debug, Clone)]
pub struct Fact {
    pub path: String,
    pub main: i64,
    pub label: Option<String>,
    pub root: i64,
    pub ino: i64,
    pub mtime: i64,
    pub sid: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub messages: i64,
    pub done: bool,
}

/// Every transcript the index holds, and the sessions.
#[derive(Debug, Default)]
pub struct Facts {
    pub files: HashMap<i64, Fact>,
    /// Top-level sessions (their own transcript's id).
    pub mains: Vec<i64>,
}

pub fn facts(conn: &Connection) -> Result<Facts, Fault> {
    let mut out = Facts::default();
    for r in store::files(conn)? {
        if r.main == r.id {
            out.mains.push(r.id);
        }
        let done = r.state == store::state::READ && r.mtime != 0;
        out.files.insert(
            r.id,
            Fact {
                path: r.path,
                main: r.main,
                label: r.label,
                root: r.root,
                ino: r.ino,
                mtime: r.mtime,
                sid: r.sid,
                cwd: r.cwd,
                title: r.title,
                messages: r.messages,
                done,
            },
        );
    }
    Ok(out)
}

/// A query.
pub struct Ask<'a> {
    pub query: &'a str,
    /// Only sessions that ran in this folder.
    pub cwd: Option<&'a Path>,
    pub limit: usize,
    /// Session file / id → (agent id, running), the board's.
    pub live: &'a HashMap<String, (String, bool)>,
    /// omp's session titles (session id → title).
    pub titles: &'a HashMap<String, String>,
    pub now: Millis,
}

pub struct Answer {
    pub hits: Vec<SessionSearchHit>,
    pub total: u32,
    pub partial: bool,
}

/// An in-memory table of the sessions' titles and folders, matched with the index's tokenizer the
/// way docs are; kept while the index and omp's titles are unchanged.
pub struct Meta {
    conn: Connection,
    /// What it holds: the facts' generation and a fingerprint of the titles.
    holds: Option<(u64, usize)>,
}

impl Meta {
    pub fn new() -> Result<Meta, Fault> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("CREATE VIRTUAL TABLE s USING fts5(title, folder, tokenize='unicode61 remove_diacritics 2');")?;
        Ok(Meta { conn, holds: None })
    }
}

/// The index's tokenizer, for the query's words.
static TOKENIZER: LazyLock<Mutex<Option<Connection>>> = LazyLock::new(|| Mutex::new(None));

/// The words of `text` as the index has them (folded), in order.
pub fn tokens(text: &str) -> Result<Vec<String>, Fault> {
    let mut guard = TOKENIZER.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_none() {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE VIRTUAL TABLE q USING fts5(x, tokenize='unicode61 remove_diacritics 2');
             CREATE VIRTUAL TABLE qv USING fts5vocab(q, instance);",
        )?;
        *guard = Some(conn);
    }
    let conn = guard.as_ref().expect("set above");
    conn.execute("INSERT INTO q(rowid, x) VALUES (1, ?1)", [text])?;
    let words = conn
        .prepare_cached("SELECT term FROM qv ORDER BY offset")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>();
    conn.execute("DELETE FROM q", [])?;
    Ok(words?)
}

/// The FTS5 terms of the query's words: each a prefix (one character: itself), each word once.
fn terms(words: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    words
        .iter()
        .filter(|w| seen.insert(w.as_str()))
        .take(TERMS_MAX)
        .map(|w| {
            let q = w.replace('"', "\"\"");
            if w.chars().count() >= 2 {
                format!("\"{q}\"*")
            } else {
                format!("\"{q}\"")
            }
        })
        .collect()
}

/// The FTS5 expression for the query's words: all of them.
pub fn expression(words: &[String]) -> Option<String> {
    let t = terms(words);
    (!t.is_empty()).then(|| t.join(" "))
}

/// Matches per session.
#[derive(Default)]
struct Acc {
    rows: u32,
    weight: f64,
    /// The best rows: (weight, rowid), heaviest first, newest first among equals.
    best: Vec<(f64, i64)>,
}

impl Acc {
    fn add(&mut self, w: f64, rowid: i64) {
        self.rows += 1;
        self.weight += w;
        if self.best.len() < SNIPPETS || self.best.last().is_some_and(|(bw, _)| w > *bw) {
            let at = self
                .best
                .iter()
                .position(|(bw, _)| w > *bw)
                .unwrap_or(self.best.len());
            self.best.insert(at, (w, rowid));
            self.best.truncate(SNIPPETS);
        }
    }
}

fn transcript_factor(f: &Fact) -> f64 {
    match f.label.as_deref() {
        None => 1.0,
        Some(ADVISOR) => 0.5,
        Some(_) => 0.75,
    }
}

/// Sessions (of `scope`) whose title holds every word, whose title or folder holds every word, and
/// whose title holds some.
fn meta_matches(
    m: &mut Meta,
    facts: &Facts,
    generation: u64,
    ask: &Ask,
    scope: &HashSet<i64>,
    words: &[String],
) -> Result<(HashSet<i64>, HashSet<i64>, HashSet<i64>), Fault> {
    let t = terms(words);
    if t.is_empty() {
        return Ok(Default::default());
    }
    let (all, some) = (t.join(" "), t.join(" OR "));
    let titles_print = ask.titles.len() + ask.titles.values().map(String::len).sum::<usize>();
    {
        if m.holds != Some((generation, titles_print)) {
            m.conn.execute_batch("BEGIN; DELETE FROM s;")?;
            {
                let mut ins = m
                    .conn
                    .prepare_cached("INSERT INTO s(rowid, title, folder) VALUES (?1, ?2, ?3)")?;
                for id in &facts.mains {
                    let f = &facts.files[id];
                    ins.execute(rusqlite::params![id, title_of(f, ask.titles), f.cwd])?;
                }
            }
            m.conn.execute_batch("COMMIT;")?;
            m.holds = Some((generation, titles_print));
        }
        let ids = |expr: String| -> Result<HashSet<i64>, Fault> {
            let mut stmt = m
                .conn
                .prepare_cached("SELECT rowid FROM s WHERE s MATCH ?1")?;
            let rows = stmt
                .query_map([expr], |r| r.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows.into_iter().filter(|id| scope.contains(id)).collect())
        };
        let title_all = ids(format!("title : ({all})"))?;
        let meta_all = ids(all.clone())?;
        let title_some = if t.len() > 1 {
            ids(format!("title : ({some})"))?
        } else {
            title_all.clone()
        };
        Ok((title_all, meta_all, title_some))
    }
}

fn title_of(f: &Fact, titles: &HashMap<String, String>) -> Option<String> {
    f.sid
        .as_ref()
        .and_then(|s| titles.get(s))
        .cloned()
        .or_else(|| f.title.clone())
}

/// Runs a query against the index (`generation`: the facts', for `meta`).
pub fn run(
    conn: &Connection,
    facts: &Facts,
    generation: u64,
    meta: &mut Meta,
    ask: &Ask,
) -> Result<Answer, Fault> {
    let words = tokens(ask.query)?;
    let Some(expr) = expression(&words) else {
        return Ok(Answer {
            hits: Vec::new(),
            total: 0,
            partial: false,
        });
    };
    let scope: HashSet<i64> = facts
        .mains
        .iter()
        .copied()
        .filter(|id| {
            ask.cwd.is_none_or(|want| {
                facts.files[id]
                    .cwd
                    .as_deref()
                    .is_some_and(|c| Path::new(c) == want)
            })
        })
        .collect();

    // Matching rows, newest transcripts first.
    let started = Instant::now();
    let mut acc: HashMap<i64, Acc> = HashMap::new();
    let mut partial = false;
    {
        let mut stmt =
            conn.prepare_cached("SELECT rowid FROM fts WHERE fts MATCH ?1 ORDER BY rowid DESC")?;
        let mut rows = stmt.query([&expr])?;
        let mut n = 0u64;
        while let Some(r) = rows.next()? {
            n += 1;
            if n % 4096 == 0 && (n >= SCAN_MAX || started.elapsed() >= SCAN_TIME) {
                partial = true;
                break;
            }
            let rowid: i64 = r.get(0)?;
            let (file, _, kind) = docs::split(rowid);
            let Some(f) = facts.files.get(&file) else {
                continue;
            };
            if !scope.contains(&f.main) {
                continue;
            }
            acc.entry(f.main)
                .or_default()
                .add(docs::weight(kind) * transcript_factor(f), rowid);
        }
    }
    let (title_all, meta_all, title_some) =
        meta_matches(meta, facts, generation, ask, &scope, &words)?;

    // Sessions and their scores.
    let mut ranked: Vec<(f64, i64)> = Vec::new();
    let candidates: HashSet<i64> = acc
        .keys()
        .copied()
        .chain(meta_all.iter().copied())
        .collect();
    for id in candidates {
        let f = &facts.files[&id];
        let rel = acc.get(&id).map_or(0.0, |a| a.weight);
        let bonus = if title_all.contains(&id) {
            30.0
        } else if meta_all.contains(&id) {
            12.0
        } else if title_some.contains(&id) {
            6.0
        } else {
            0.0
        };
        let age_days = (ask.now - f.mtime).max(0) as f64 / 86_400_000.0;
        let score = 8.0 * (1.0 + rel).ln() + bonus + 12.0 * 0.5f64.powf(age_days / 30.0);
        ranked.push((score, id));
    }
    ranked.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| facts.files[&b.1].mtime.cmp(&facts.files[&a.1].mtime))
    });
    let total = ranked.len() as u32;
    ranked.truncate(ask.limit);

    let snippets_until = Instant::now() + SNIPPET_TIME;
    let hits = ranked
        .into_iter()
        .map(|(score, id)| {
            let f = &facts.files[&id];
            let a = acc.get(&id);
            let snippets = a
                .map(|a| snippets_of(conn, facts, a, ask.query, snippets_until))
                .unwrap_or_default();
            SessionSearchHit {
                session: past_session(f, ask),
                matches: a.map_or(0, |a| a.rows),
                snippets,
                score: Some((score * 1000.0).round() / 1000.0),
                archived: (f.root == Root::Archive as i64).then_some(true),
            }
        })
        .collect();
    Ok(Answer {
        hits,
        total,
        partial,
    })
}

fn past_session(f: &Fact, ask: &Ask) -> PastSession {
    let path = Path::new(&f.path);
    let id = f.sid.clone().or_else(|| {
        let stem = path.file_name()?.to_str()?;
        let stem = stem
            .strip_suffix(".jsonl.gz")
            .or_else(|| stem.strip_suffix(".jsonl"))?;
        stem.rsplit_once('_').map(|(_, id)| id.to_owned())
    });
    let id = id.unwrap_or_default();
    let agent = ask.live.get(&f.path).or_else(|| ask.live.get(&id));
    PastSession {
        title: title_of(f, ask.titles),
        cwd: f.cwd.clone(),
        updated_at: f.mtime,
        messages: f.done.then_some(f.messages as u32),
        live: agent.is_some_and(|(_, running)| *running),
        agent_id: agent.map(|(a, _)| a.clone()),
        file: f.path.clone(),
        id,
    }
}

/// A session's best rows as snippets, oldest first.
fn snippets_of(
    conn: &Connection,
    facts: &Facts,
    a: &Acc,
    query: &str,
    until: Instant,
) -> Vec<SearchSnippet> {
    let mut out: Vec<SearchSnippet> = Vec::new();
    for &(_, rowid) in &a.best {
        if Instant::now() >= until {
            break;
        }
        let (file, seq, kind) = docs::split(rowid);
        let Some(f) = facts.files.get(&file) else {
            continue;
        };
        let Ok(Some((offset, index))) = store::locate(conn, file, seq) else {
            continue;
        };
        let Some(line) = read_line(f, offset) else {
            continue;
        };
        let Some(doc) = line_docs(&line, f.label.as_deref() == Some(ADVISOR))
            .into_iter()
            .nth(index)
        else {
            continue;
        };
        if doc.kind != kind {
            continue;
        }
        let sub = f.main != file;
        out.push(snippet_of(
            &doc,
            query,
            sub.then(|| f.label.clone()).flatten(),
            sub.then(|| f.path.clone()),
        ));
    }
    out.sort_by_key(|s| s.at.unwrap_or(i64::MAX));
    out
}

/// The query as written marked in the doc, else its longest word, else the doc's start.
pub fn snippet_of(
    doc: &Doc,
    query: &str,
    transcript: Option<String>,
    file: Option<String>,
) -> SearchSnippet {
    let mut words: Vec<&str> = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    words.sort_by_key(|w| std::cmp::Reverse(w.chars().count()));
    let found = std::iter::once(query.trim())
        .chain(words)
        .filter_map(|w| Needle::new(w, false))
        .find_map(|n| snippet(&doc.text, &n));
    let (before, hit, after) = found.unwrap_or_else(|| {
        let start = collapse(&doc.text);
        let start = start.trim();
        let cut: String = start.chars().take(HEAD_CHARS).collect();
        let more = if cut.len() < start.len() { "…" } else { "" };
        (String::new(), String::new(), format!("{cut}{more}"))
    });
    SearchSnippet {
        kind: doc.kind,
        before,
        hit,
        after,
        tool: doc.tool.clone(),
        row_id: doc.row_id.clone(),
        at: doc.at,
        transcript,
        file,
    }
}

/// The line at `offset` of a transcript, while it is the file the index read (same inode).
fn read_line(f: &Fact, offset: u64) -> Option<Vec<u8>> {
    let path = Path::new(&f.path);
    let file = open_nofollow(path).ok()?;
    if walk::ino(&file.metadata().ok()?) as i64 != f.ino {
        return None;
    }
    let reader: Box<dyn BufRead> = if walk::is_gz(path) {
        let mut d = BufReader::new(flate2::read::MultiGzDecoder::new(file));
        if std::io::copy(&mut (&mut d).take(offset), &mut std::io::sink()).ok()? != offset {
            return None;
        }
        Box::new(d)
    } else {
        let mut file = file;
        file.seek(SeekFrom::Start(offset)).ok()?;
        Box::new(BufReader::with_capacity(64 * 1024, file))
    };
    let mut line = Vec::new();
    reader
        .take(LINE_MAX as u64 + 1)
        .read_until(b'\n', &mut line)
        .ok()?;
    if line.len() > LINE_MAX {
        return None;
    }
    if line.last() == Some(&b'\n') {
        line.pop();
    }
    Some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_come_from_the_index_tokenizer() {
        assert_eq!(
            tokens("Café-Bar: fn main(x)").unwrap(),
            ["cafe", "bar", "fn", "main", "x"]
        );
        assert_eq!(
            expression(&tokens("Deploy deploy a").unwrap()).as_deref(),
            Some(r#""deploy"* "a""#)
        );
        assert_eq!(
            expression(&tokens("--- !!").unwrap()),
            None,
            "punctuation only: nothing to look for"
        );
        assert_eq!(
            expression(&tokens("0.9.11").unwrap()).as_deref(),
            Some(r#""0" "9" "11"*"#)
        );
    }

    #[test]
    fn a_snippet_marks_the_query_or_its_longest_word() {
        let doc = Doc {
            kind: tf_proto::SnippetKind::User,
            text: "Please deploy the gizmo to Hetzner now".into(),
            tool: None,
            row_id: Some("u1".into()),
            at: Some(1),
        };
        let s = snippet_of(&doc, "gizmo to", None, None);
        assert_eq!(
            (s.before.as_str(), s.hit.as_str(), s.after.as_str()),
            ("Please deploy the ", "gizmo to", " Hetzner now")
        );
        let s = snippet_of(&doc, "hetz deploy", None, None);
        assert_eq!(
            s.hit, "deploy",
            "the longest word when the query is not there as written"
        );
        let s = snippet_of(
            &doc,
            "zzz",
            Some("Explore".into()),
            Some("/s/x/Explore.jsonl".into()),
        );
        assert_eq!(
            (s.hit.as_str(), s.after.as_str(), s.transcript.as_deref()),
            (
                "",
                "Please deploy the gizmo to Hetzner now",
                Some("Explore")
            )
        );
    }
}
