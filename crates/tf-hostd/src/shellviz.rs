//! Scripts for `bash` rows built from omp session files (bridge 2.8.0 `caps.shellViz`,
//! docs/bridge-protocol.md "Script view").
//!
//! Live, a bridge ≥ 2.8.0 sends each bash call's script view (`details.shellViz`). omp's session
//! file keeps the call's trace instead (`details.trace`), so rows rebuilt from it have no script:
//! after a tf-hostd restart, a resync the replica has not seen the call in, in past sessions and in
//! subagent transcripts (read from their files). Those traces are presented by omp's own engine:
//! through the session's bridge when it has `caps.shellViz`, else any connected bridge with it,
//! else a throwaway omp running the deployed bridge in its present mode. Never in the transcript's
//! way: a live session's rows upsert when their scripts come ([`enrich`], the replica keeps them for
//! later reloads); rows read from a file for a request (a past session, a subagent transcript, a
//! parked session's find) wait [`FILE_WAIT`] at most ([`file_scripts`], what is known cached by
//! file and call, a call the file keeps no usable trace of included; a call still running stays
//! plain until its result is in the file; after a presentation that failed, the file's reads wait
//! [`FILE_BACKOFF`] before asking again). Bounded: the newest [`MAX_TRACES`] traced calls of a
//! file, none over [`MAX_TRACE_BYTES`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::Value;
use tf_proto::{ShellScript, ToolStatus, ToolView, TranscriptItem};
use tracing::{debug, warn};

use crate::bridge::BridgeHandle;
use crate::omp::{Inner, OmpSession};

/// Traced calls of one file presented, the newest first.
pub const MAX_TRACES: usize = 200;
/// A bigger trace is left out (omp keeps up to 8 MiB; restoring one that size takes omp long).
pub const MAX_TRACE_BYTES: usize = 4 << 20;
/// One `shellPresent` request: this many traces at most (the bridge takes 64)…
const BATCH_TRACES: usize = 32;
/// …and this many bytes (the bridge drops a connection over a 64 MiB line).
const BATCH_BYTES: usize = 16 << 20;
/// A read of rows from a file waits this long for their scripts; later reads have the rest.
pub const FILE_WAIT: Duration = Duration::from_millis(1500);
/// A throwaway omp (start ≈ 2 s, then the traces).
const ONESHOT_TIMEOUT: Duration = Duration::from_secs(60);
/// Scripts kept of calls read from files (file, call id).
const FILE_CACHED: usize = 2000;
/// After a presentation of a file's traces failed, its reads answer from the cache this long.
const FILE_BACKOFF: Duration = Duration::from_secs(60);
/// Present-mode variables of the companion extension (bridge ≥ 2.8.0; the input one is its marker).
const PRESENT_IN: &str = "TF_OMP_SHELLVIZ_IN";
const PRESENT_OUT: &str = "TF_OMP_SHELLVIZ_OUT";

/// `(call id, trace as JSON)` of bash calls, oldest first.
pub type Traces = Vec<(String, String)>;
/// `(call id, trace)` of bash calls taken out of session entries, not serialized yet, oldest first.
pub type RawTraces = Vec<(String, Value)>;

/// The trace of a session entry that is a bash result without a script, taken out of it (the
/// replica never reads it).
fn take_trace(entry: &mut Value) -> Option<(String, Value)> {
    let msg = entry.get_mut("message").filter(|m| m.get("role").and_then(Value::as_str) == Some("toolResult"))?;
    if msg.get("toolName").and_then(Value::as_str) != Some("bash") {
        return None;
    }
    let call = msg.get("toolCallId").and_then(Value::as_str)?.to_owned();
    let details = msg.get_mut("details").and_then(Value::as_object_mut)?;
    if details.contains_key("shellViz") {
        return None;
    }
    Some((call, details.remove("trace")?))
}

/// Takes the traces out of a session file's bash results that carry no script and returns the
/// newest [`MAX_TRACES`] of them (oldest first), not serialized: only those of rows still without a
/// script are ([`enrich`]). Blocking work: call it where the file was read.
pub fn take_traces(entries: &mut [Value]) -> RawTraces {
    let mut taken: RawTraces = entries.iter_mut().filter_map(take_trace).collect();
    taken.split_off(taken.len().saturating_sub(MAX_TRACES))
}

/// `traces` serialized for presenting, and apart the calls of those over [`MAX_TRACE_BYTES`] (omp's
/// engine is never asked for them). Blocking.
fn serialize(traces: RawTraces) -> (Traces, Vec<String>) {
    let mut out = Vec::with_capacity(traces.len());
    let mut too_big = Vec::new();
    for (call, trace) in traces {
        match serde_json::to_string(&trace) {
            Ok(t) if t.len() <= MAX_TRACE_BYTES => out.push((call, t)),
            _ => too_big.push(call),
        }
    }
    (out, too_big)
}

/// Calls being presented now, by owner (a session id or a file): each is asked for once.
static INFLIGHT: LazyLock<Mutex<HashSet<(String, String)>>> = LazyLock::new(Default::default);
/// One throwaway omp at a time.
static ONESHOT: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

/// What [`present`] got: omp's answer for each call it presented (its script, or `None` where omp
/// presents none), and whether a presentation failed (that batch's calls and the rest got none).
/// Calls already being presented for the same owner are in neither.
#[derive(Default)]
pub struct Presented {
    pub scripts: Vec<(String, Option<ShellScript>)>,
    pub failed: bool,
}

/// Presents `traces` (owned by `owner`, a session id or a file; calls already being presented for
/// it are skipped). `prefer`: the bridge to ask first.
pub async fn present(bridge: &BridgeHandle, prefer: Option<&str>, home: &Path, owner: &str, traces: Traces) -> Presented {
    let traces: Traces = {
        let mut inflight = INFLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        traces.into_iter().filter(|(call, _)| inflight.insert((owner.to_owned(), call.clone()))).collect()
    };
    let calls: Vec<String> = traces.iter().map(|(c, _)| c.clone()).collect();
    let mut out = Presented::default();
    let mut batch: Traces = Vec::new();
    let mut bytes = 0;
    let mut rest = traces.into_iter().peekable();
    while let Some(next) = rest.next() {
        bytes += next.1.len();
        batch.push(next);
        let full = batch.len() >= BATCH_TRACES || rest.peek().is_none_or(|(_, t)| bytes + t.len() > BATCH_BYTES);
        if !full {
            continue;
        }
        let traces: Vec<&str> = batch.iter().map(|(_, t)| t.as_str()).collect();
        let scripts = match presenter(bridge, prefer) {
            Some(session_id) => bridge.shell_present(&session_id, &traces).await.map_err(|e| e.to_string()),
            None => oneshot(home, &traces).await,
        };
        match scripts {
            Ok(scripts) => out.scripts.extend(batch.drain(..).zip(scripts).map(|((call, _), script)| (call, script))),
            Err(e) => {
                warn!(owner, "bash scripts not presented: {e}");
                out.failed = true;
                break;
            }
        }
        batch.clear();
        bytes = 0;
    }
    let mut inflight = INFLIGHT.lock().unwrap_or_else(|p| p.into_inner());
    for call in calls {
        inflight.remove(&(owner.to_owned(), call));
    }
    debug!(owner, scripts = out.scripts.iter().filter(|(_, s)| s.is_some()).count(), "bash scripts presented");
    out
}

/// The session of a connected bridge with `caps.shellViz`: `prefer`'s, else any.
fn presenter(bridge: &BridgeHandle, prefer: Option<&str>) -> Option<String> {
    prefer
        .and_then(|sid| bridge.by_session(sid))
        .filter(|b| b.caps.shell_viz)
        .or_else(|| bridge.sessions().into_iter().find(|b| b.caps.shell_viz))
        .map(|b| b.session_id)
}

/// The traces presented by a throwaway omp running the deployed companion extension in its
/// present mode (bridge ≥ 2.8.0; an older one would start as a bridge there, so it is not run).
async fn oneshot(home: &Path, traces: &[&str]) -> Result<Vec<Option<ShellScript>>, String> {
    let _one = ONESHOT.lock().await;
    let bin = crate::ops::host::omp_bin().ok_or("omp is not installed")?;
    let ext = home.join("ext").join("teleflock-bridge.ts");
    let source = tokio::fs::read_to_string(&ext).await.map_err(|e| format!("companion extension {}: {e}", ext.display()))?;
    if !source.contains(PRESENT_IN) {
        return Err("the deployed companion extension predates the present mode (bridge < 2.8.0)".into());
    }
    let run = home.join("run");
    let nanos = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let input = run.join(format!("omp-shellviz-in-{}-{nanos}.json", std::process::id()));
    let out = run.join(format!("omp-shellviz-out-{}-{nanos}.json", std::process::id()));
    let body = format!(r#"{{"traces":[{}]}}"#, traces.join(","));
    {
        let (path, body) = (input.clone(), body.into_bytes());
        tokio::task::spawn_blocking(move || {
            use std::io::Write as _;
            std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")))?;
            crate::paths::create_private_new(&path)?.write_all(&body)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{}: {e}", input.display()))?;
    }
    let result = crate::ops::omp_config::run_bridge_mode(&bin, &ext, &[(PRESENT_IN, &input), (PRESENT_OUT, &out)], &[("NO_COLOR", "1")], &out, "the bash scripts", ONESHOT_TIMEOUT).await;
    let _ = std::fs::remove_file(&input);
    let bytes = result?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|e| format!("present mode: {e}"))?;
    let scripts = v.get("scripts").and_then(Value::as_array).filter(|s| s.len() == traces.len());
    let Some(scripts) = scripts else {
        return Err(format!("present mode: {}", v.get("error").and_then(Value::as_str).unwrap_or("no scripts")));
    };
    Ok(scripts.iter().map(|s| serde_json::from_value(s.clone()).ok()).collect())
}

/// A live session read from its file: the traces of rows still without a script are presented in
/// the background (the others' traces are never serialized) and the scripts put on their rows (and
/// kept by the replica for later reloads).
pub(crate) fn enrich(inner: &Arc<Inner>, session: &Arc<OmpSession>, traces: RawTraces) {
    let traces: RawTraces = {
        let st = session.lock();
        traces.into_iter().filter(|(call, _)| st.replica.wants_script(call)).collect()
    };
    if traces.is_empty() {
        return;
    }
    let (weak, session) = (Arc::downgrade(inner), session.clone());
    tokio::spawn(async move {
        let Some((bridge, home)) = weak.upgrade().map(|i| (i.bridge.clone(), i.persist.home().to_owned())) else { return };
        let Ok((traces, _too_big)) = tokio::task::spawn_blocking(move || serialize(traces)).await else { return };
        let sid = session.session_id.clone();
        let scripts: Vec<(String, ShellScript)> = present(&bridge, Some(&sid), &home, &sid, traces).await.scripts.into_iter().filter_map(|(call, script)| Some((call, script?))).collect();
        let Some(inner) = weak.upgrade().filter(|_| !scripts.is_empty() && !session.is_closed()) else { return };
        let now = crate::util::now_ms();
        let (update, absorbed) = {
            let mut st = session.lock();
            let mut update = st.replica.keep_scripts(scripts);
            let absorbed = session.absorb(&mut st, &mut update);
            (update, absorbed)
        };
        crate::omp::publish(&inner, &session, &update, absorbed, now, false).await;
    });
}

/// What is known of finished bash calls read from session files, by (file, call id): omp's script,
/// or `None` when there is none to have (omp presented none, or the file keeps no usable trace of
/// the call: omp < 18.17, `display.shellVisualization` off, a PTY run, a trace over
/// [`MAX_TRACE_BYTES`]).
#[derive(Default)]
struct FileCache {
    scripts: HashMap<(PathBuf, String), Option<ShellScript>>,
    order: VecDeque<(PathBuf, String)>,
    /// When presenting a file's traces last failed: its reads answer from the cache for
    /// [`FILE_BACKOFF`] after that.
    failed: HashMap<PathBuf, Instant>,
}

impl FileCache {
    fn keep(&mut self, key: (PathBuf, String), script: Option<ShellScript>) {
        if self.scripts.insert(key.clone(), script).is_none() {
            self.order.push_back(key);
        }
        while self.order.len() > FILE_CACHED {
            if let Some(old) = self.order.pop_front() {
                self.scripts.remove(&old);
            }
        }
    }
}

static FILES: LazyLock<Mutex<FileCache>> = LazyLock::new(Default::default);

/// The scripts of `calls` (finished bash calls of the session file `file` whose rows have none: a
/// past session's, a live session's subagent transcript): from the cache, else presented now
/// (`prefer`: the bridge to ask first), waiting [`FILE_WAIT`] at most; what comes later is cached
/// for the next read. A call omp could not present now is asked for again by a later read, but a
/// file whose presentation failed is answered from the cache alone for [`FILE_BACKOFF`].
pub async fn file_scripts(bridge: &BridgeHandle, prefer: Option<&str>, home: &Path, file: &Path, calls: Vec<String>) -> HashMap<String, ShellScript> {
    let owner = file.display().to_string();
    let missing: HashSet<String> = {
        let cache = FILES.lock().unwrap_or_else(|p| p.into_inner());
        let inflight = INFLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        if cache.failed.get(file).is_some_and(|at| at.elapsed() < FILE_BACKOFF) {
            HashSet::new()
        } else {
            calls
                .iter()
                .filter(|call| !cache.scripts.contains_key(&(file.to_owned(), (*call).clone())) && !inflight.contains(&(owner.clone(), (*call).clone())))
                .cloned()
                .collect()
        }
    };
    if !missing.is_empty() {
        let (bridge, prefer, home, path) = (bridge.clone(), prefer.map(str::to_owned), home.to_owned(), file.to_owned());
        let task = tokio::spawn(async move {
            let scan = path.clone();
            let (traces, untraced) = tokio::task::spawn_blocking(move || file_traces(&scan, &missing)).await.unwrap_or_default();
            let presented = present(&bridge, prefer.as_deref(), &home, &owner, traces).await;
            let mut cache = FILES.lock().unwrap_or_else(|p| p.into_inner());
            for call in untraced {
                cache.keep((path.clone(), call), None);
            }
            for (call, script) in presented.scripts {
                cache.keep((path.clone(), call), script);
            }
            if presented.failed {
                cache.failed.retain(|_, at| at.elapsed() < FILE_BACKOFF);
                cache.failed.insert(path, Instant::now());
            } else {
                cache.failed.remove(&path);
            }
        });
        let _ = tokio::time::timeout(FILE_WAIT, task).await;
    }
    let cache = FILES.lock().unwrap_or_else(|p| p.into_inner());
    calls
        .into_iter()
        .filter_map(|call| {
            let script = cache.scripts.get(&(file.to_owned(), call.clone()))?.clone()?;
            Some((call, script))
        })
        .collect()
}

/// The bash rows among `items` (rows read from the session file `file`) whose call finished without
/// a script get theirs ([`file_scripts`]).
pub async fn fill_from_file(bridge: &BridgeHandle, prefer: Option<&str>, home: &Path, file: &Path, items: &mut [TranscriptItem]) {
    let scripts = file_scripts(bridge, prefer, home, file, bare(items).collect()).await;
    for item in items.iter_mut() {
        if let TranscriptItem::Tool(t) = item
            && let Some(ToolView::Bash(v)) = &mut t.view
            && v.script.is_none()
            && let Some(script) = scripts.get(&t.call_id)
        {
            v.script = Some(script.clone());
        }
    }
}

/// `item` with the script `scripts` has for it, when it is a bash row without one (a copy: the row
/// as the app gets it, for a count over rows that are not handed out).
pub(crate) fn with_script(item: &TranscriptItem, scripts: &HashMap<String, ShellScript>) -> Option<TranscriptItem> {
    let TranscriptItem::Tool(t) = item else { return None };
    let script = scripts.get(&t.call_id).filter(|_| matches!(&t.view, Some(ToolView::Bash(v)) if v.script.is_none()))?;
    let mut t = t.clone();
    if let Some(ToolView::Bash(v)) = &mut t.view {
        v.script = Some(script.clone());
    }
    Some(TranscriptItem::Tool(t))
}

/// Call ids of the finished bash rows without a script (a running call's result, and with it its
/// trace, is not in the file yet).
pub(crate) fn bare(items: &[TranscriptItem]) -> impl Iterator<Item = String> + '_ {
    items.iter().filter_map(|i| match i {
        TranscriptItem::Tool(t)
            if matches!(t.status, ToolStatus::Ok | ToolStatus::Error | ToolStatus::Aborted | ToolStatus::Denied)
                && matches!(&t.view, Some(ToolView::Bash(v)) if v.script.is_none()) =>
        {
            Some(t.call_id.clone())
        }
        _ => None,
    })
}

/// The `toolCallId` a session file line names, read off its text (omp writes `"toolCallId":"<id>"`;
/// a quote inside a string value is escaped, so the first such run is the message's own key).
fn line_call_id(line: &str) -> Option<&str> {
    const KEY: &str = "\"toolCallId\":\"";
    let rest = &line[line.find(KEY)? + KEY.len()..];
    Some(&rest[..rest.find('"')?])
}

/// The traces of `wanted` calls in the session file at `path` (its last
/// [`crate::find::files::READ_MAX`] bytes; only the result lines of those calls that carry a trace
/// are parsed), the newest [`MAX_TRACES`] of them serialized; and the wanted calls the file keeps no
/// usable trace of (none in their result, or one over [`MAX_TRACE_BYTES`]). Calls past the newest
/// [`MAX_TRACES`] are in neither: a later read asks for them. Blocking.
fn file_traces(path: &Path, wanted: &HashSet<String>) -> (Traces, Vec<String>) {
    let Ok(text) = crate::find::files::read_tail(path, crate::find::files::READ_MAX) else { return Default::default() };
    let mut taken: RawTraces = text
        .lines()
        .filter(|l| l.contains("\"toolResult\"") && l.contains("\"trace\"") && line_call_id(l).is_some_and(|call| wanted.contains(call)))
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|mut entry| take_trace(&mut entry))
        .filter(|(call, _)| wanted.contains(call))
        .collect();
    let traced: HashSet<String> = taken.iter().map(|(call, _)| call.clone()).collect();
    let newest = taken.split_off(taken.len().saturating_sub(MAX_TRACES));
    let (traces, mut untraced) = serialize(newest);
    untraced.extend(wanted.iter().filter(|call| !traced.contains(*call)).cloned());
    (traces, untraced)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn result(call: &str, details: Value) -> Value {
        json!({"type": "message", "id": format!("e-{call}"), "message": {"role": "toolResult", "toolCallId": call, "toolName": "bash", "content": [], "details": details}})
    }

    fn write_lines(path: &Path, lines: &[Value]) {
        std::fs::write(path, lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n") + "\n").unwrap();
    }

    #[test]
    fn traces_come_out_of_the_bash_results_without_a_script_newest_and_not_serialized() {
        let mut entries = vec![
            result("c1", json!({"trace": {"v": 1, "seq": 1}, "timeoutSeconds": 5})),
            result("c2", json!({"trace": {"v": 1, "seq": 2}, "shellViz": {"rows": []}})),
            json!({"type": "message", "id": "e3", "message": {"role": "toolResult", "toolCallId": "c3", "toolName": "read", "details": {"trace": 1}}}),
            result("c4", json!({"trace": {"v": 1, "big": "x".repeat(MAX_TRACE_BYTES)}})),
            json!({"type": "message", "id": "e5", "message": {"role": "user", "content": "hi"}}),
        ];
        let traces = take_traces(&mut entries);
        assert_eq!(traces.iter().map(|(call, _)| call.as_str()).collect::<Vec<_>>(), ["c1", "c4"]);
        // Taken out of the entries the replica reads (a scripted one keeps its own).
        assert_eq!(entries[0]["message"]["details"], json!({"timeoutSeconds": 5}));
        assert!(entries[1]["message"]["details"].get("trace").is_some());
        assert!(entries[3]["message"]["details"].get("trace").is_none());
        // Serialized only for presenting (`enrich`: the rows still without a script), a big one apart.
        let (serialized, too_big) = serialize(traces);
        assert_eq!(serialized, vec![("c1".to_owned(), r#"{"seq":1,"v":1}"#.to_owned())]);
        assert_eq!(too_big, ["c4"]);
        let mut many: Vec<Value> = (0..MAX_TRACES + 5).map(|i| result(&format!("c{i}"), json!({"trace": {"seq": i}}))).collect();
        let traces = take_traces(&mut many);
        assert_eq!(traces.len(), MAX_TRACES);
        assert_eq!((traces[0].0.as_str(), traces.last().unwrap().0.as_str()), ("c5", "c204"), "the newest, oldest first");
    }

    #[test]
    fn a_session_file_gives_the_traces_asked_for_and_names_the_calls_it_has_none_of() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        write_lines(
            &path,
            &[
                json!({"type": "session", "id": "S"}),
                result("call_a", json!({"trace": {"seq": 1}})),
                result("call_b", json!({"trace": {"seq": 2}})),
                // omp < 18.17, `display.shellVisualization` off, a PTY run: no trace.
                result("call_c", json!({"timeoutSeconds": 5})),
                result("call_d", json!({"trace": {"big": "x".repeat(MAX_TRACE_BYTES)}})),
            ],
        );
        let wanted: HashSet<String> = ["call_b", "call_c", "call_d", "call_e"].map(str::to_owned).into();
        let (traces, mut untraced) = file_traces(&path, &wanted);
        assert_eq!(traces, vec![("call_b".to_owned(), r#"{"seq":2}"#.to_owned())]);
        untraced.sort();
        assert_eq!(untraced, ["call_c", "call_d", "call_e"]);
        // The calls past the newest MAX_TRACES are in neither: a later read asks for them.
        let many: Vec<Value> = (0..MAX_TRACES + 3).map(|i| result(&format!("m{i}"), json!({"trace": {"seq": i}}))).collect();
        write_lines(&path, &many);
        let wanted: HashSet<String> = (0..MAX_TRACES + 3).map(|i| format!("m{i}")).collect();
        let (traces, untraced) = file_traces(&path, &wanted);
        assert_eq!((traces.len(), traces[0].0.as_str(), untraced.len()), (MAX_TRACES, "m3", 0));
    }

    #[test]
    fn a_lines_call_id_is_read_off_its_text() {
        // A quote inside a value is escaped: the run in the note is no key.
        let line = result("call_9", json!({"note": "\"toolCallId\":\"fake\""})).to_string();
        assert_eq!(line_call_id(&line), Some("call_9"));
        assert_eq!(line_call_id(r#"{"type":"message"}"#), None);
    }

    /// A trace in a result's details.
    fn traced(seq: u32) -> Option<Value> {
        Some(json!({"trace": {"v": 1, "seq": seq}}))
    }

    /// A session file with bash calls (`(id, details)`: a finished call's result details, `None` for
    /// a call still running, which has no result yet), and its rows (none has a script).
    fn bash_session(dir: &Path, calls: &[(&str, Option<Value>)]) -> (PathBuf, Vec<TranscriptItem>) {
        let file = dir.join("s.jsonl");
        let mut lines = vec![json!({"type": "session", "version": 3, "id": "S", "timestamp": "2026-11-29T10:00:00.000Z", "cwd": "/w"})];
        for (call, details) in calls {
            lines.push(json!({"type": "message", "id": format!("a-{call}"), "message": {"role": "assistant", "timestamp": 1, "content": [{"type": "toolCall", "id": call, "name": "bash", "arguments": {"command": "true"}}]}}));
            if let Some(details) = details {
                lines.push(result(call, details.clone()));
            }
        }
        write_lines(&file, &lines);
        let items = crate::find::files::rows(&file).unwrap().to_vec();
        (file, items)
    }

    fn scripts_of(items: &[TranscriptItem]) -> Vec<(String, Option<ShellScript>)> {
        items
            .iter()
            .filter_map(|i| match i {
                TranscriptItem::Tool(t) => match &t.view {
                    Some(ToolView::Bash(v)) => Some((t.call_id.clone(), v.script.clone())),
                    _ => None,
                },
                _ => None,
            })
            .collect()
    }

    /// What the cache holds of `file`, by call id.
    fn cached(file: &Path) -> Vec<(String, Option<ShellScript>)> {
        let cache = FILES.lock().unwrap_or_else(|p| p.into_inner());
        let mut held: Vec<_> = cache.scripts.iter().filter(|((f, _), _)| f == file).map(|((_, call), s)| (call.clone(), s.clone())).collect();
        held.sort_by(|a, b| a.0.cmp(&b.0));
        held
    }

    /// A script as a bridge answers it, and as hostd keeps it.
    fn script() -> (Value, ShellScript) {
        let json = json!({"rows": [{"depth": 0, "segments": [{"text": "true", "style": "cmd"}]}], "traced": true});
        let script = serde_json::from_value(json.clone()).unwrap();
        (json, script)
    }

    /// [`fill_from_file`] in the background (the test answers the bridge meanwhile).
    fn read(bridge: &BridgeHandle, prefer: Option<&str>, home: &Path, file: &Path, items: &[TranscriptItem]) -> tokio::task::JoinHandle<Vec<TranscriptItem>> {
        let (bridge, prefer, home, file, mut items) = (bridge.clone(), prefer.map(str::to_owned), home.to_owned(), file.to_owned(), items.to_vec());
        tokio::spawn(async move {
            fill_from_file(&bridge, prefer.as_deref(), &home, &file, &mut items).await;
            items
        })
    }

    fn traces_in(req: &Value) -> (Option<&str>, Option<usize>) {
        (req["op"].as_str(), req["params"]["traces"].as_array().map(Vec::len))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_read_keeps_what_is_known_and_asks_again_for_the_rest() {
        use crate::bridge::fake::{handle, FakeExt};
        let (bridge, dir) = handle();
        std::fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let no_trace = Some(json!({"timeoutSeconds": 5}));
        let (file, items) = bash_session(&dir, &[("c1", traced(0)), ("c2", traced(1)), ("c3", no_trace)]);
        let mut ext = FakeExt::connect(&bridge).await;
        ext.hello_caps(7, "s1", "2.8.0", Some(json!({"live": 1, "shellViz": true}))).await;
        let (json, presented) = script();

        // c1 is being presented for another read; c3's result has no trace.
        let busy = (file.display().to_string(), "c1".to_owned());
        INFLIGHT.lock().unwrap().insert(busy.clone());
        let first = read(&bridge, None, &home, &file, &items);
        let req = ext.recv_req().await;
        assert_eq!(traces_in(&req), (Some("shellPresent"), Some(1)), "c2 alone");
        ext.ok(&req, json!({"scripts": [json]})).await;
        let first = first.await.unwrap();
        INFLIGHT.lock().unwrap().remove(&busy);
        assert_eq!(scripts_of(&first), vec![("c1".to_owned(), None), ("c2".to_owned(), Some(presented.clone())), ("c3".to_owned(), None)]);
        assert_eq!(cached(&file), vec![("c2".to_owned(), Some(presented.clone())), ("c3".to_owned(), None)], "known: c3 has no script to have");

        // The next read asks for c1 alone; omp presents none for it.
        let second = read(&bridge, None, &home, &file, &items);
        let req = ext.recv_req().await;
        assert_eq!(traces_in(&req), (Some("shellPresent"), Some(1)), "c1 alone");
        ext.ok(&req, json!({"scripts": [null]})).await;
        second.await.unwrap();
        let known = vec![("c1".to_owned(), None), ("c2".to_owned(), Some(presented.clone())), ("c3".to_owned(), None)];
        assert_eq!(cached(&file), known, "omp's \"none\" is an answer too");

        // Everything is known: the file is not read again (c3 traced now would be asked for).
        let (file, _) = bash_session(&dir, &[("c1", traced(0)), ("c2", traced(1)), ("c3", traced(2))]);
        let mut third = items.clone();
        fill_from_file(&bridge, None, &home, &file, &mut third).await;
        assert!(tokio::time::timeout(Duration::from_millis(200), ext.recv_req()).await.is_err(), "a known call was asked for");
        assert_eq!(scripts_of(&third), known);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_presentation_backs_off_then_asks_again() {
        use crate::bridge::fake::{handle, FakeExt};
        let (bridge, dir) = handle();
        std::fs::create_dir_all(&dir).unwrap();
        // No bridge, and no companion extension deployed for a one-shot omp: presenting fails.
        let home = dir.join("home");
        let (file, items) = bash_session(&dir, &[("c1", traced(0))]);
        let mut first = items.clone();
        fill_from_file(&bridge, None, &home, &file, &mut first).await;
        assert_eq!(scripts_of(&first), vec![("c1".to_owned(), None)]);
        assert_eq!(cached(&file), vec![], "a failure is no answer");

        // A bridge connects, but the file backs off: its reads answer from the cache, at once.
        let mut ext = FakeExt::connect(&bridge).await;
        ext.hello_caps(7, "s1", "2.8.0", Some(json!({"live": 1, "shellViz": true}))).await;
        let started = Instant::now();
        let mut second = items.clone();
        fill_from_file(&bridge, None, &home, &file, &mut second).await;
        assert!(started.elapsed() < FILE_WAIT, "a read waited while the file backs off");
        assert!(tokio::time::timeout(Duration::from_millis(200), ext.recv_req()).await.is_err(), "the bridge was asked while the file backs off");

        // Once the back-off is over, the next read asks again; a presentation that works ends it.
        let over = Instant::now().checked_sub(FILE_BACKOFF).expect("the clock runs longer than the back-off");
        FILES.lock().unwrap().failed.insert(file.clone(), over);
        let third = read(&bridge, None, &home, &file, &items);
        let req = ext.recv_req().await;
        let (json, presented) = script();
        ext.ok(&req, json!({"scripts": [json]})).await;
        assert_eq!(scripts_of(&third.await.unwrap()), vec![("c1".to_owned(), Some(presented))]);
        assert!(!FILES.lock().unwrap().failed.contains_key(&file));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_subagent_transcript_asks_its_sessions_bridge_for_its_finished_calls() {
        use crate::bridge::fake::{handle, FakeExt};
        let (bridge, dir) = handle();
        std::fs::create_dir_all(&dir).unwrap();
        // The subagent's file while it runs: c1 finished, c2 still running (no result, no trace yet).
        let (file, items) = bash_session(&dir, &[("c1", traced(0)), ("c2", None)]);
        let c2 = items.iter().find_map(|i| match i {
            TranscriptItem::Tool(t) if t.call_id == "c2" => Some(t.status),
            _ => None,
        });
        assert!(matches!(c2, Some(ToolStatus::Running | ToolStatus::Pending)), "{items:?}");
        // Another session's bridge, and the bridge of the session the subagent runs in: both have `caps.shellViz`.
        let mut other = FakeExt::connect(&bridge).await;
        other.hello_caps(7, "s-other", "2.8.0", Some(json!({"live": 1, "shellViz": true}))).await;
        let mut own = FakeExt::connect(&bridge).await;
        own.hello_caps(8, "s-main", "2.8.0", Some(json!({"live": 1, "shellViz": true}))).await;
        let rows = read(&bridge, Some("s-main"), &dir.join("home"), &file, &items);
        let req = own.recv_req().await;
        assert_eq!(traces_in(&req), (Some("shellPresent"), Some(1)), "the finished call only");
        let (json, presented) = script();
        own.ok(&req, json!({"scripts": [json]})).await;
        let rows = rows.await.unwrap();
        // c2 stays as the file has it: running, no bash view of its own yet, so no script either.
        assert_eq!(scripts_of(&rows), vec![("c1".to_owned(), Some(presented.clone()))]);
        assert_eq!(cached(&file), vec![("c1".to_owned(), Some(presented))], "the running call waits for its result, uncached");
        assert!(tokio::time::timeout(Duration::from_millis(200), other.recv_req()).await.is_err(), "another session's bridge was asked");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
