//! The session index end to end: files on disk, passes, queries (architecture §3.27 "Session index").

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

use tf_proto::SnippetKind;

use super::*;
use crate::find::scan::tests::session_lines;

const T0: i64 = 1_760_000_000_000;
const DAY: Duration = Duration::from_secs(86_400);

struct Lab {
    dir: tempfile::TempDir,
    idx: Arc<Index>,
    walker: Walker,
    /// The writer's connection of passes the test runs itself (a worker opens its own).
    conn: Option<Connection>,
}

impl Lab {
    fn new() -> Lab {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("agent");
        std::fs::create_dir_all(agent.join("sessions")).unwrap();
        let idx = Index::new(
            dir.path().join("home/cache/search/index.db"),
            Roots::of(&agent),
        );
        Lab {
            dir,
            idx,
            walker: Walker::default(),
            conn: None,
        }
    }

    fn conn(&mut self) -> &Connection {
        self.conn
            .get_or_insert_with(|| store::open_or_rebuild(&self.idx.db).unwrap())
    }

    fn sessions(&self) -> PathBuf {
        self.idx.roots.sessions.clone()
    }

    fn pass(&mut self) -> Status {
        self.pass_with(Budget::Fixed(64 << 20))
    }

    fn pass_with(&mut self, budget: Budget) -> Status {
        self.conn();
        let conn = self.conn.as_ref().expect("opened above");
        self.idx
            .pass(conn, &mut self.walker, budget, &|| false)
            .unwrap()
    }

    fn search(&self, q: &str) -> SearchResults {
        self.search_in(q, None)
    }

    fn search_in(&self, q: &str, cwd: Option<&Path>) -> SearchResults {
        let (live, titles) = (HashMap::new(), HashMap::new());
        self.idx
            .search(&query::Ask {
                query: q,
                cwd,
                limit: 20,
                live: &live,
                titles: &titles,
                now: crate::util::now_ms(),
            })
            .unwrap()
    }

    fn ids(&self, q: &str) -> Vec<String> {
        self.search(q)
            .hits
            .into_iter()
            .map(|h| h.session.id)
            .collect()
    }
}

fn write_lines(path: &Path, lines: &[String]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
}

fn append(path: &Path, text: &str) {
    std::fs::OpenOptions::new()
        .append(true)
        .open(path)
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
}

fn age(path: &Path, by: Duration) {
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - by)
        .unwrap();
}

fn js(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

fn prompt(t: i64, text: &str) -> String {
    format!(
        r#"{{"type":"message","id":"p{t}","message":{{"role":"user","timestamp":{t},"content":[{{"type":"text","text":{}}}]}}}}"#,
        js(text)
    )
}

fn output(t: i64, text: &str) -> String {
    format!(
        r#"{{"type":"message","id":"r{t}","message":{{"role":"toolResult","toolCallId":"c{t}","toolName":"bash","timestamp":{t},"content":[{{"type":"text","text":{}}}]}}}}"#,
        js(text)
    )
}

/// A session file: title slot, header, `lines`.
fn session(dir: &Path, id: &str, title: &str, cwd: &str, lines: &[String]) -> PathBuf {
    let path = dir
        .join(format!(
            "-{}",
            cwd.trim_start_matches('/').replace('/', "-")
        ))
        .join(format!("2026-10-20T10-00-00-000Z_{id}.jsonl"));
    let mut all = vec![
        format!(r#"{{"type":"title","v":1,"title":{}}}"#, js(title)),
        format!(
            r#"{{"type":"session","version":3,"id":"{id}","timestamp":"2026-10-20T10:00:00.000Z","cwd":{}}}"#,
            js(cwd)
        ),
    ];
    all.extend_from_slice(lines);
    write_lines(&path, &all);
    path
}

/// Stops the worker when a test ends, also when it fails (a scoped thread is joined first).
struct StopOnDrop<'a>(&'a Index);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn appends_rewrites_deletions_and_new_subagents_are_indexed_as_they_happen() {
    let mut lab = Lab::new();
    let main = lab.sessions().join("-w/2026-10-20T10-00-00-000Z_s1.jsonl");
    write_lines(&main, &session_lines("s1", "/w", "gizmo"));
    let st = lab.pass();
    assert_eq!(
        (
            st.sessions,
            st.sessions_total,
            st.files,
            st.files_total,
            st.building
        ),
        (1, 1, 1, 1, false)
    );

    let r = lab.search("gizmo");
    assert_eq!(r.hits.len(), 1);
    let hit = &r.hits[0];
    assert_eq!(
        (
            hit.session.id.as_str(),
            hit.session.cwd.as_deref(),
            hit.session.title.as_deref(),
            hit.session.messages
        ),
        ("s1", Some("/w"), Some("About gizmo"), Some(3))
    );
    assert_eq!(
        hit.matches, 5,
        "prompt, thinking, tool call, tool output, summary; not the title slot or settings"
    );
    // The best three rows (prompt, summary, tool call), oldest first, each naming its row.
    let rows: Vec<(SnippetKind, &str)> = hit
        .snippets
        .iter()
        .map(|s| (s.kind, s.row_id.as_deref().unwrap_or("")))
        .collect();
    assert_eq!(
        rows,
        [
            (SnippetKind::User, format!("u{T0}").as_str()),
            (SnippetKind::ToolCall, "t:call_1"),
            (SnippetKind::Summary, "ck1")
        ]
    );
    let s = &hit.snippets[0];
    assert_eq!(
        (
            s.before.as_str(),
            s.hit.as_str(),
            s.after.as_str(),
            s.at,
            s.transcript.as_deref()
        ),
        ("Please fix the ", "gizmo", " bug", Some(T0), None)
    );
    assert_eq!(hit.snippets[1].tool.as_deref(), Some("bash"));
    let row = |lab: &mut Lab| {
        store::file_by_path(lab.conn(), main.to_str().unwrap())
            .unwrap()
            .unwrap()
    };
    assert_eq!((row(&mut lab).docs, row(&mut lab).messages), (6, 3));

    // Appended: only the new line is read, what was read stays.
    append(&main, &(prompt(T0 + 10, "now the sprocket") + "\n"));
    lab.pass();
    assert_eq!(lab.ids("sprocket"), ["s1"]);
    assert_eq!(lab.search("gizmo").hits[0].matches, 5);
    assert_eq!(
        (row(&mut lab).docs, row(&mut lab).messages),
        (7, 4),
        "one doc and one message more, none twice"
    );

    // A line still being written counts once it is complete.
    append(
        &main,
        r#"{"type":"message","id":"x","message":{"role":"user","timestamp":9,"content":"half a wid"#,
    );
    lab.pass();
    assert!(lab.search("widget").hits.is_empty() && lab.search("half").hits.is_empty());
    append(&main, "get\"}}\n");
    lab.pass();
    assert_eq!(lab.ids("widget"), ["s1"]);

    // A new subagent transcript: its matches belong to the session, named by transcript.
    let sub = main.with_extension("").join("Explore.jsonl");
    write_lines(&sub, &[prompt(T0 + 20, "find the doohickey")]);
    let st = lab.pass();
    assert_eq!((st.sessions_total, st.files_total), (1, 2));
    let r = lab.search("doohickey");
    assert_eq!(r.hits.len(), 1);
    assert_eq!(r.hits[0].session.file, main.display().to_string());
    let sn = &r.hits[0].snippets[0];
    assert_eq!(
        (
            sn.transcript.as_deref(),
            sn.file.as_deref(),
            sn.hit.as_str()
        ),
        (Some("Explore"), sub.to_str(), "doohickey")
    );

    // Rewritten (no longer the file that was read): its old docs go.
    write_lines(&main, &session_lines("s1", "/w", "thingamajig"));
    lab.pass();
    assert!(
        lab.search("gizmo").hits.is_empty()
            && lab.search("sprocket").hits.is_empty()
            && lab.search("widget").hits.is_empty()
    );
    assert_eq!(lab.ids("thingamajig"), ["s1"]);
    assert_eq!(
        lab.ids("doohickey"),
        ["s1"],
        "the subagent's transcript did not change"
    );

    // Deleted with its subagents: forgotten.
    std::fs::remove_file(&main).unwrap();
    std::fs::remove_dir_all(main.with_extension("")).unwrap();
    let st = lab.pass();
    assert_eq!(st.files_total, 0);
    assert!(lab.search("thingamajig").hits.is_empty() && lab.search("doohickey").hits.is_empty());
    assert!(store::files(lab.conn()).unwrap().is_empty());
}

#[test]
fn prompts_titles_and_recent_sessions_rank_first() {
    let mut lab = Lab::new();
    let dir = lab.sessions();
    let a = session(
        &dir,
        "prompt",
        "Cache work",
        "/w",
        &[prompt(T0, "frobnicate the cache")],
    );
    let b = session(
        &dir,
        "output",
        "Logs",
        "/w",
        &[
            output(T0, "frobnicate failed"),
            output(T0 + 1, "frobnicate failed again"),
        ],
    );
    let c = session(
        &dir,
        "title",
        "Frobnicate rollout",
        "/w",
        &[output(T0, "frobnicate ok")],
    );
    let d = session(
        &dir,
        "older",
        "Old cache work",
        "/other",
        &[prompt(T0, "frobnicate the cache")],
    );
    for (path, days) in [(&a, 10), (&b, 10), (&c, 10), (&d, 60)] {
        age(path, DAY * days);
    }
    lab.pass();
    let r = lab.search("frobnicate");
    assert_eq!(
        r.hits
            .iter()
            .map(|h| h.session.id.as_str())
            .collect::<Vec<_>>(),
        ["title", "prompt", "older", "output"]
    );
    assert!(r.hits.windows(2).all(|w| w[0].score >= w[1].score));
    assert_eq!((r.total, r.partial), (4, false));
    assert_eq!(lab.ids("frob").len(), 4, "words match as prefixes");
    assert_eq!(
        lab.ids("frobnicate cache"),
        ["prompt", "older"],
        "all words in one row"
    );
    assert_eq!(lab.ids("rollout"), ["title"], "the title alone matches");
    let scoped: Vec<String> = lab
        .search_in("frobnicate", Some(Path::new("/other")))
        .hits
        .into_iter()
        .map(|h| h.session.id)
        .collect();
    assert_eq!(scoped, ["older"]);
    let s = &lab.search("FROBNICATE the cache").hits[0].snippets[0];
    assert_eq!(
        (s.before.as_str(), s.hit.as_str(), s.after.as_str()),
        ("", "frobnicate the cache", ""),
        "the query marked as written"
    );
    let s = &lab.search("cache frobnicate").hits[0].snippets[0];
    assert_eq!(
        (s.before.as_str(), s.hit.as_str(), s.after.as_str()),
        ("", "frobnicate", " the cache"),
        "else its longest word"
    );
    assert!(lab.search("zzzz").hits.is_empty());
}

#[test]
fn the_index_stays_within_its_budget_newest_sessions_first() {
    let mut lab = Lab::new();
    let dir = lab.sessions();
    // 24 sessions of distinct words (the costliest kind), oldest first.
    let word = |i: usize, k: usize| {
        format!(
            "q{i}z{:x}",
            (k as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 40
        )
    };
    let mut paths = Vec::new();
    for i in 0..24 {
        let lines: Vec<String> = (0..24)
            .map(|p| {
                prompt(
                    T0 + p as i64,
                    &(0..1000)
                        .map(|k| word(i, p * 1000 + k))
                        .collect::<Vec<_>>()
                        .join(" "),
                )
            })
            .collect();
        let path = session(&dir, &format!("s{i:02}"), "Words", "/w", &lines);
        age(&path, Duration::from_secs(3600 * (48 - i as u64)));
        paths.push(path);
    }
    let budget = 3 << 20;
    let st = lab.pass_with(Budget::Fixed(budget));
    let used = store::disk_bytes(&lab.idx.db);
    assert!(used <= budget, "{used} bytes in a budget of {budget}");
    assert!(
        st.left_out > 0 && st.left_out < 24,
        "some sessions left out: {}",
        st.left_out
    );
    assert!(
        st.note
            .as_deref()
            .is_some_and(|n| n.contains("size budget")),
        "{:?}",
        st.note
    );
    assert_eq!((st.bytes, st.budget), (used, budget));
    assert_eq!(
        lab.ids(&word(23, 5)),
        ["s23"],
        "the newest session is indexed"
    );
    assert!(
        lab.search(&word(0, 5)).hits.is_empty(),
        "the oldest is left out"
    );

    // Passing again changes nothing; the newest session growing pushes an older one out.
    let again = lab.pass_with(Budget::Fixed(budget));
    assert_eq!(again.left_out, st.left_out);
    append(
        &paths[23],
        &(prompt(
            T0 + 99,
            &(0..1000).map(|k| word(99, k)).collect::<Vec<_>>().join(" "),
        ) + "\n"),
    );
    let grown = lab.pass_with(Budget::Fixed(budget));
    assert!(store::disk_bytes(&lab.idx.db) <= budget);
    assert_eq!(lab.ids(&word(99, 7)), ["s23"]);
    assert!(grown.left_out >= st.left_out);
}

#[test]
fn archived_and_recorded_sessions_are_indexed() {
    let mut lab = Lab::new();
    let archived = lab
        .idx
        .roots
        .archive
        .join("-w/2026-01-01T00-00-00-000Z_old.jsonl.gz");
    std::fs::create_dir_all(archived.parent().unwrap()).unwrap();
    let mut gz = flate2::write::GzEncoder::new(
        std::fs::File::create(&archived).unwrap(),
        flate2::Compression::default(),
    );
    gz.write_all((session_lines("old", "/w", "zeppelin").join("\n") + "\n").as_bytes())
        .unwrap();
    gz.finish().unwrap();
    let recorded = lab.dir.path().join("custom/elsewhere.jsonl");
    write_lines(&recorded, &session_lines("ext", "/x", "blimp"));
    std::fs::create_dir_all(&lab.idx.roots.markers).unwrap();
    std::fs::write(
        lab.idx.roots.markers.join("0474125"),
        recorded.display().to_string(),
    )
    .unwrap();
    let st = lab.pass();
    assert_eq!((st.sessions, st.sessions_total), (2, 2));

    let r = lab.search("zeppelin");
    let hit = &r.hits[0];
    assert_eq!(
        (
            hit.session.id.as_str(),
            hit.session.title.as_deref(),
            hit.session.cwd.as_deref(),
            hit.archived
        ),
        ("old", Some("About zeppelin"), Some("/w"), Some(true))
    );
    assert_eq!(hit.snippets.len(), 3, "snippets read back from the archive");
    assert_eq!(hit.snippets[0].hit, "zeppelin");

    let r = lab.search("blimp");
    assert_eq!(
        (r.hits[0].session.file.as_str(), r.hits[0].archived),
        (recorded.to_str().unwrap(), None)
    );
    assert!(
        lab.idx.known(recorded.to_str().unwrap()).is_some(),
        "search.read may open what the index holds"
    );
    assert!(lab.idx.known("/etc/passwd").is_none());
}

#[test]
fn a_damaged_index_is_found_and_built_again() {
    let mut lab = Lab::new();
    let main = lab.sessions().join("-w/2026-10-20T10-00-00-000Z_s1.jsonl");
    write_lines(&main, &session_lines("s1", "/w", "gizmo"));
    lab.pass();
    assert_eq!(lab.ids("gizmo"), ["s1"]);
    // Garbage where the database was (a torn write, a bad disk), nothing beside it.
    lab.conn = None;
    lab.idx.readers.lock().unwrap().clear();
    std::fs::write(&lab.idx.db, vec![0x5a; 64 * 1024]).unwrap();
    for log in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{log}", lab.idx.db.display()));
    }
    let (live, titles) = (HashMap::new(), HashMap::new());
    let ask = query::Ask {
        query: "gizmo",
        cwd: None,
        limit: 5,
        live: &live,
        titles: &titles,
        now: 0,
    };
    assert_eq!(
        lab.idx.search(&ask).unwrap_err().code,
        "unavailable",
        "a query finds the damage"
    );
    // The worker removes the file and builds the index again.
    let idx = lab.idx.clone();
    std::thread::scope(|s| {
        let _stop = StopOnDrop(&idx);
        let worker = s.spawn(|| idx.work(Budget::Fixed(64 << 20), &|| false));
        wait_until("the rebuild", || {
            idx.search(&ask).is_ok_and(|r| r.hits.len() == 1)
        });
        let stopped = Instant::now();
        idx.shutdown();
        worker.join().unwrap();
        assert!(
            stopped.elapsed() < Duration::from_secs(2),
            "the worker stops at once when idle"
        );
    });
}

/// Bench, in a lab only (it writes the lab's index): the first build over the lab's omp agent dir
/// (`PI_CODING_AGENT_DIR`, copies of real session files), a pass with nothing new, and query
/// latency. Release build, then inside the lab:
/// `scripts/lab/run <name> -- <tf_hostd test binary> --ignored --nocapture find::index::tests::lab_build_and_query`
#[test]
#[ignore = "bench"]
fn lab_build_and_query() {
    let (Some(lab), Some(agent), Some(home)) = (
        std::env::var_os("TF_LAB"),
        std::env::var_os("PI_CODING_AGENT_DIR"),
        std::env::var_os("TF_HOSTD_HOME"),
    ) else {
        eprintln!(
            "run it in a lab (scripts/lab/run): TF_LAB, PI_CODING_AGENT_DIR and TF_HOSTD_HOME must be set"
        );
        return;
    };
    let (agent, home) = (PathBuf::from(agent), PathBuf::from(home));
    let root = PathBuf::from(format!("/tmp/tf-lab-{}", lab.to_string_lossy()));
    assert!(
        agent.starts_with(&root) && home.starts_with(&root),
        "the lab's own folders only"
    );
    let idx = Index::new(home.join("cache/search/index.db"), Roots::of(&agent));
    store::remove(&idx.db);
    let conn = store::open_or_rebuild(&idx.db).unwrap();
    let mut walker = Walker::default();
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;

    let t = Instant::now();
    let listed = walker.list(&idx.roots);
    let bytes: u64 = listed.iter().map(|f| f.len).sum();
    println!(
        "list: {} transcripts ({} sessions), {:.2} GB, {:.0} ms",
        listed.len(),
        listed.iter().filter(|f| f.is_main()).count(),
        bytes as f64 / 1e9,
        ms(t)
    );
    let t = Instant::now();
    let st = idx
        .pass(&conn, &mut walker, Budget::Auto, &|| false)
        .unwrap();
    let build = ms(t);
    let docs: i64 = conn
        .query_row("SELECT sum(docs) FROM files", [], |r| r.get(0))
        .unwrap();
    println!(
        "first build: {:.1} s ({:.0} MB/s), {docs} docs; index {:.1} MB = {:.1} MB per GB of sessions (budget {:.0} MB, {} left out, note {:?})",
        build / 1e3,
        bytes as f64 / 1e6 / (build / 1e3),
        st.bytes as f64 / 1e6,
        st.bytes as f64 / 1e6 / (bytes as f64 / 1e9),
        st.budget as f64 / 1e6,
        st.left_out,
        st.note
    );
    let t = Instant::now();
    idx.pass(&conn, &mut walker, Budget::Auto, &|| false)
        .unwrap();
    println!("a pass with nothing new: {:.1} ms", ms(t));

    let titles = crate::ops::host::session_titles();
    let t = Instant::now();
    let n = 20;
    for _ in 0..n {
        crate::ops::host::session_titles();
    }
    println!(
        "omp's session titles ({}): {:.2} ms per read",
        titles.len(),
        ms(t) / n as f64
    );
    let live = HashMap::new();
    for q in [
        "the",
        "fix",
        "deploy",
        "cargo test",
        "hetzner",
        "websocket reconnect",
        "teleflock search",
        "error: expected",
        "zz",
        "a",
        "e",
        "worktree cleanup merged",
        "qwertyuiop",
    ] {
        let ask = query::Ask {
            query: q,
            cwd: None,
            limit: 8,
            live: &live,
            titles: &titles,
            now: crate::util::now_ms(),
        };
        let first = Instant::now();
        let r = idx.search(&ask).unwrap();
        let cold = ms(first);
        let mut times: Vec<f64> = (0..15)
            .map(|_| {
                let t = Instant::now();
                idx.search(&ask).unwrap();
                ms(t)
            })
            .collect();
        times.sort_by(f64::total_cmp);
        println!(
            "{q:>26}: {:>4} sessions{}, first {cold:6.1} ms, median {:6.1} ms, max {:6.1} ms; best: {:?}",
            r.total,
            if r.partial { " (partial)" } else { "" },
            times[times.len() / 2],
            times[times.len() - 1],
            r.hits.first().map(|h| (
                h.session.title.clone(),
                h.snippets
                    .first()
                    .map(|s| format!("{}[{}]{}", s.before, s.hit, s.after))
            ))
        );
    }
}

#[test]
fn the_worker_holds_while_the_host_is_busy_and_stops_promptly() {
    let lab = Lab::new();
    let main = lab.sessions().join("-w/2026-10-20T10-00-00-000Z_s1.jsonl");
    write_lines(&main, &session_lines("s1", "/w", "gizmo"));
    let busy = AtomicBool::new(true);
    let idx = lab.idx.clone();
    std::thread::scope(|s| {
        let _stop = StopOnDrop(&idx);
        let worker =
            s.spawn(|| idx.work(Budget::Fixed(64 << 20), &|| busy.load(Ordering::Relaxed)));
        wait_until("the pass to start", || idx.status().building);
        std::thread::sleep(Duration::from_millis(600));
        let r = lab.search("gizmo");
        assert!(r.hits.is_empty(), "nothing is read while the host is busy");
        assert_eq!(
            (r.index.files, r.index.files_total, r.index.building),
            (0, 1, true)
        );
        busy.store(false, Ordering::Relaxed);
        wait_until("the file to be read", || {
            lab.search("gizmo").hits.len() == 1
        });
        // Busy again, mid-pass or idle: shutdown is prompt either way.
        busy.store(true, Ordering::Relaxed);
        let stopped = Instant::now();
        idx.shutdown();
        worker.join().unwrap();
        assert!(stopped.elapsed() < Duration::from_secs(2));
    });
}
