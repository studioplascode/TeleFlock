//! How omp made room in the model's context, as its session says it: the `compaction` entry of a
//! method that sums the older messages up, the marker of one that only cut old output out of the
//! context (a shake, a spotlight), the `handoff` message of omps before 19 and the summary of a
//! branch the session left (`/tree`). Each is one [`CompactionItem`].
//!
//! omp's marker (`IdleCompactionMarkerInfo`) comes three ways: live as a `custom` message
//! ([`MARKER`]) that starts and never ends, in the session file inside the `custom` entry that
//! records what a shake took out ([`SHAKE_DELTA`], with the same timestamp), and in files of older
//! omps as a message beside the `compaction` entry it adds to ([`adds_to`]).

use serde_json::Value;
use tf_proto::{CompactionFiles, CompactionItem, Millis};

use super::failure::cap;
use super::util::{arr, non_empty, s, u};

/// `customType` of omp's marker message.
pub const MARKER: &str = "idle-compaction-marker";
/// `customType` of the entry with a shake's cuts. One without a marker is omp's own housekeeping.
const SHAKE_DELTA: &str = "shake-delta-v1";
/// Longest summary a row carries.
const SUMMARY_CAP: usize = 64 * 1024;
/// Paths listed of each kind.
const MAX_FILES: usize = 100;
/// omp's summary where the provider gave it none to read (`getRemoteCompactionSummary`).
const KEPT_BY_PROVIDER: &str = "Remote compaction preserved provider-native history";

fn row(id: String, at: Millis) -> CompactionItem {
    CompactionItem {
        id,
        at,
        summary: String::new(),
        tokens_before: None,
        tokens_after: None,
        tokens_freed: None,
        method: None,
        trigger: None,
        fallback_from: None,
        no_summary: false,
        warning: None,
        files: None,
        branch: false,
    }
}

/// The summary a `compaction` or `branch_summary` entry holds for people to read. None where there
/// is none: a snapcompact's tells the model how to read its pictures, and a provider may keep it.
pub fn readable_summary(entry: &Value) -> Option<&str> {
    let written = non_empty(entry, "summary").or_else(|| non_empty(entry, "shortSummary"))?;
    (non_empty(entry, "method") != Some("snapcompact") && !written.starts_with(KEPT_BY_PROVIDER)).then_some(written)
}

/// What became of the older messages, where nobody can read a summary of them.
fn unread(entry: &Value) -> Option<String> {
    if non_empty(entry, "method") != Some("snapcompact") {
        let kept = non_empty(entry, "summary").is_some_and(|s| s.starts_with(KEPT_BY_PROVIDER));
        return kept.then(|| "The summary is encrypted, so only the model can read it.".to_owned());
    }
    let pictures = entry.pointer("/preserveData/snapcompact").map_or(0, |archive| arr(archive, "frames").len());
    Some(match pictures {
        0 => "omp packed the older messages into a dense text, which the model reads in their place.".to_owned(),
        1 => "omp drew the older messages as a picture, which the model reads in their place.".to_owned(),
        n => format!("omp drew the older messages as {n} pictures, which the model reads in their place."),
    })
}

/// A `compaction` entry.
pub(super) fn entry_row(entry: &Value, id: String, at: Millis) -> CompactionItem {
    let method = non_empty(entry, "method");
    let unread = unread(entry);
    let (summary, files) = with_files(entry, readable_summary(entry).unwrap_or(""));
    CompactionItem {
        no_summary: unread.is_some(),
        summary: unread.unwrap_or(summary),
        files,
        tokens_before: tokens(entry, "tokensBefore"),
        tokens_after: tokens(entry, "tokensAfter"),
        trigger: entry.get("idle").and_then(|i| non_empty(i, "trigger")).map(str::to_owned),
        fallback_from: entry.get("idle").and_then(|i| non_empty(i, "fallbackFrom")).filter(|f| Some(*f) != method).map(str::to_owned),
        method: method.map(str::to_owned),
        warning: non_empty(entry, "warning").map(|w| cap(w, 1000)),
        ..row(id, at)
    }
}

/// A `branch_summary` entry.
pub(super) fn branch_row(entry: &Value, id: String, at: Millis) -> CompactionItem {
    let (summary, files) = with_files(entry, s(entry, "summary").unwrap_or(""));
    CompactionItem { summary, files, branch: true, ..row(id, at) }
}

/// The `handoff` message an older omp put the summary into, for the model to go on from.
pub(super) fn handoff_row(text: &str, id: String, at: Millis) -> CompactionItem {
    let from = text.split_once("<handoff-context>").map_or(text, |(_, rest)| rest);
    let document = from.split_once("</handoff-context>").map_or(from, |(doc, _)| doc);
    CompactionItem { summary: cap(document.trim(), SUMMARY_CAP), method: Some("handoff".into()), ..row(id, at) }
}

/// omp's marker in `details` of a marker message, or in `data.marker` of a shake's entry.
pub(super) fn marker(v: Option<&Value>) -> Option<&Value> {
    v.filter(|m| non_empty(m, "method").is_some() && non_empty(m, "trigger").is_some() && m.get("tokensBefore").is_some_and(Value::is_u64))
}

/// The marker of a shake's `custom` entry, and what it cut (`data.ops`).
pub(super) fn shake(entry: &Value) -> Option<(&Value, &[Value])> {
    let data = entry.get("data").filter(|_| s(entry, "customType") == Some(SHAKE_DELTA))?;
    Some((marker(data.get("marker"))?, arr(data, "ops")))
}

/// Whether session entry `entry` is a `custom` one with a row of the transcript: a shake omp marked.
pub fn is_shake_entry(entry: &Value) -> bool {
    s(entry, "type") == Some("custom") && shake(entry).is_some()
}

/// A pass that wrote no summary, by its marker: nothing the user reads is gone, only what the model
/// was still sent of it.
pub(super) fn marker_row(marker: &Value, ops: &[Value], id: String, at: Millis) -> CompactionItem {
    let method = non_empty(marker, "method");
    let after = tokens(marker, "tokensAfter");
    let by = if method == Some("spotlight") { ", the parts that matter least first" } else { "" };
    CompactionItem {
        summary: format!("omp cut {} out of the model's context{by}. The conversation itself stays.", cuts(ops)),
        no_summary: true,
        tokens_before: tokens(marker, "tokensBefore"),
        tokens_after: after,
        tokens_freed: tokens(marker, "tokensFreed").filter(|_| after.is_none()),
        method: method.map(str::to_owned),
        trigger: non_empty(marker, "trigger").filter(|t| *t != "shake").map(str::to_owned),
        fallback_from: non_empty(marker, "fallbackFrom").filter(|f| Some(*f) != method).map(str::to_owned),
        ..row(id, at)
    }
}

/// `row` with what `marker` says of it, when an older omp wrote the marker beside `row`'s entry
/// (omp's `pairedIdleCompaction`).
pub(super) fn adds_to(row: &CompactionItem, marker: &Value) -> Option<CompactionItem> {
    let method = non_empty(marker, "method");
    let trigger = non_empty(marker, "trigger").filter(|t| *t != "shake")?;
    let same = row.trigger.is_none()
        && !row.branch
        && row.method.as_deref().or(Some("soft")) == method
        && row.tokens_before == tokens(marker, "tokensBefore")
        && row.tokens_after == tokens(marker, "tokensAfter");
    same.then(|| CompactionItem {
        trigger: Some(trigger.to_owned()),
        fallback_from: non_empty(marker, "fallbackFrom").filter(|f| Some(*f) != method).map(str::to_owned),
        ..row.clone()
    })
}

/// A snapcompact entry, by which one omp writes again right after (fewer pictures, because they
/// still took too much) is known to stand in its place.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Snapcompact {
    entry: String,
    first_kept: Option<String>,
    before: Option<u64>,
}

impl Snapcompact {
    pub(super) fn of(entry: &Value) -> Option<Snapcompact> {
        (s(entry, "method") == Some("snapcompact")).then(|| Snapcompact {
            entry: s(entry, "id").unwrap_or("").to_owned(),
            first_kept: s(entry, "firstKeptEntryId").map(str::to_owned),
            before: u(entry, "tokensBefore"),
        })
    }

    /// The entry `next` replaces, if it does this one.
    pub(super) fn replaced_by(&self, next: &Value) -> Option<&str> {
        let same = s(next, "parentId") == Some(&self.entry) && Snapcompact::of(next).is_some_and(|n| n.first_kept == self.first_kept && n.before == self.before);
        same.then_some(&self.entry)
    }
}

/// A token count; omp writes 0 where it has none.
fn tokens(v: &Value, key: &str) -> Option<u64> {
    u(v, key).filter(|n| *n > 0)
}

/// `summary` as a row carries it: the list of files omp ends it with (`<files>`, a tree with only
/// some of them) apart, as the entry's details name them.
fn with_files(entry: &Value, summary: &str) -> (String, Option<CompactionFiles>) {
    let listed = |key: &str| -> Vec<&str> {
        entry.get("details").map(|d| arr(d, key)).unwrap_or(&[]).iter().filter_map(Value::as_str).filter(|p| !p.is_empty()).collect()
    };
    let changed = listed("modifiedFiles");
    let read: Vec<&str> = listed("readFiles").into_iter().filter(|p| !changed.contains(p)).collect();
    if changed.is_empty() && read.is_empty() {
        return (cap(summary, SUMMARY_CAP), None);
    }
    let text = summary.trim_end();
    let text = text.strip_suffix("</files>").and_then(|t| t.rfind("<files>")).map_or(text, |at| text[..at].trim_end());
    let first = |paths: &[&str]| paths.iter().take(MAX_FILES).map(|p| (*p).to_owned()).collect();
    let files = CompactionFiles { changed: first(&changed), changed_count: changed.len() as u32, read: first(&read), read_count: read.len() as u32 };
    (cap(text, SUMMARY_CAP), Some(files))
}

/// What a shake's cuts took out: `80 tool results, 43 thoughts and 1 long passage`.
fn cuts(ops: &[Value]) -> String {
    let count = |kinds: &[&str]| ops.iter().filter(|op| s(op, "kind").is_some_and(|k| kinds.contains(&k))).count();
    let some = |n: usize, one: &str, many: &str| (n > 0).then(|| format!("{n} {}", if n == 1 { one } else { many }));
    let images = count(&["images"]);
    let parts: Vec<String> = [
        some(count(&["toolResult", "toolExchange", "prune"]), "tool result", "tool results"),
        some(count(&["thinking"]), "thought", "thoughts"),
        some(count(&["block", "prose"]), "long passage", "long passages"),
        (images > 0).then(|| format!("the images of {images} message{}", if images == 1 { "" } else { "s" })),
    ]
    .into_iter()
    .flatten()
    .collect();
    match parts.as_slice() {
        [] => "old output".to_owned(),
        [only] => only.clone(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tf_proto::{NoticeItem, SessionEvent, TranscriptItem};

    use super::*;
    use crate::frame::{HostFrame, SessionHeader, SessionState, Welcome};
    use crate::guest::{GuestEvent, Snapshot};
    use crate::replica::{transcript_page, Replica, Signal};

    /// 2026-12-22T10:00:00.000Z.
    const T0: Millis = 1_797_933_600_000;

    fn stamp(after: u32) -> String {
        format!("2026-12-22T10:00:{after:02}.000Z")
    }

    /// A `compaction` entry as omp 19.8 writes it.
    fn entry(id: &str, more: Value) -> Value {
        let mut e = json!({
            "type": "compaction", "id": id, "parentId": "p1", "timestamp": stamp(0), "runtime": { "version": "19.8.14" },
            "summary": "", "firstKeptEntryId": "k1", "tokensBefore": 735_153, "tokensAfter": 98_612, "fromExtension": false,
        });
        e.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        e
    }

    /// The rows of a session file with these entries.
    fn from_file(entries: &[Value]) -> Vec<CompactionItem> {
        let text = entries.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        let rows = transcript_page(&text).items.into_iter();
        rows.map(|i| if let TranscriptItem::Compaction(c) = i { c } else { panic!("{i:?}") }).collect()
    }

    fn only(entry: Value) -> CompactionItem {
        let mut rows = from_file(&[entry]);
        assert_eq!(rows.len(), 1);
        rows.remove(0)
    }

    const PLACEHOLDER: &str = "Remote compaction preserved provider-native history for this session. Estimated compacted input: 86,231 tokens.";
    const SUMMARY: &str = "## Goal\nKeep a login through a restart.\n\n## Done\n- [x] SQLite store";

    /// Every method, by the entry it leaves: its words, whether anyone can read what it summed up,
    /// and what the row says of the older messages when nobody can.
    #[test]
    fn each_method_leaves_its_row() {
        let say = |more: Value| {
            let c = only(entry("e1", more));
            assert_eq!((c.id.as_str(), c.at, c.tokens_before, c.tokens_after, c.trigger, c.branch), ("ce1", T0, Some(735_153), Some(98_612), None, false));
            (c.method.unwrap_or_default(), c.no_summary, c.summary)
        };
        let frames = |n: usize| json!({ "method": "snapcompact", "shortSummary": "Archived 611,204 chars of history onto 2 snapcompact frames", "summary": "Resume prior conversation. Earlier turns archived under HISTORY below, oldest→newest.",
            "preserveData": { "snapcompact": { "frames": vec![json!({ "data": "blob:sha256:00" }); n], "totalChars": 611_204 } } });
        let kept = "The summary is encrypted, so only the model can read it.";
        assert_eq!(say(json!({ "method": "remote", "shortSummary": "Remote compaction", "summary": PLACEHOLDER, "preserveData": { "openaiRemoteCompaction": { "usedTokens": 86_231 } } })), ("remote".into(), true, kept.into()));
        // Claude's own compaction hands its summary over.
        assert_eq!(say(json!({ "method": "remote", "shortSummary": "Remote compaction", "summary": SUMMARY })), ("remote".into(), false, SUMMARY.into()));
        assert_eq!(say(frames(1)).2, "omp drew the older messages as a picture, which the model reads in their place.");
        assert_eq!(say(frames(2)), ("snapcompact".into(), true, "omp drew the older messages as 2 pictures, which the model reads in their place.".into()));
        for method in ["handoff", "soft", "smolscan"] {
            assert_eq!(say(json!({ "method": method, "summary": SUMMARY })), (method.into(), false, SUMMARY.into()));
        }
        // An omp before 19 names no method; one to come may name another.
        assert_eq!(say(json!({ "shortSummary": "Kept the login.", "summary": SUMMARY })), (String::new(), false, SUMMARY.into()));
        assert_eq!(say(json!({ "method": "distill", "summary": SUMMARY })).0, "distill");
    }

    #[test]
    fn a_row_says_what_else_omp_noted() {
        let files = "\n\n<files>\n# src/\nauth.ts (RW)\n## store/\nmemory.ts (R)\n[…12 more…]\n</files>";
        let c = only(entry("e1", json!({
            "method": "soft", "summary": format!("{SUMMARY}{files}"), "idle": { "trigger": "idle-timer", "fallbackFrom": "remote" },
            "warning": "Compaction freed too little context to make progress — pausing automatic maintenance.",
            "details": { "readFiles": ["src/store/memory.ts", "src/auth.ts", ""], "modifiedFiles": ["src/auth.ts"] },
        })));
        assert_eq!((c.summary.as_str(), c.trigger.as_deref(), c.fallback_from.as_deref()), (SUMMARY, Some("idle-timer"), Some("remote")));
        assert!(c.warning.unwrap().starts_with("Compaction freed too little"));
        let f = c.files.unwrap();
        assert_eq!((f.changed, f.changed_count, f.read, f.read_count), (vec!["src/auth.ts".into()], 1, vec!["src/store/memory.ts".into()], 1));

        // omp did not count what was left, or could not count at all.
        let uncounted = only(entry("e2", json!({ "method": "soft", "summary": SUMMARY, "tokensAfter": null })));
        assert_eq!((uncounted.tokens_before, uncounted.tokens_after), (Some(735_153), None));
        assert_eq!(only(entry("e3", json!({ "summary": SUMMARY, "tokensBefore": 0, "tokensAfter": 0 }))).effect(), None);
        // A conversation that was about a file list ends with one of its own.
        let own = "The page lists:\n<files>\na.txt\n</files>";
        assert_eq!(only(entry("e4", json!({ "summary": own }))).summary, own);
    }

    /// omp's marker as omp 19.8 records a shake of a session that came back to a cold cache.
    fn shake_entry(marker: Value) -> Value {
        let op = |kind: &str| json!({ "kind": kind, "entryId": "m1" });
        let ops = [op("thinking"), op("thinking"), op("toolExchange"), op("toolResult"), op("prose")];
        json!({ "type": "custom", "id": "s1", "parentId": "p1", "timestamp": stamp(5), "customType": "shake-delta-v1", "data": { "at": T0 + 4_000, "ops": ops, "marker": marker } })
    }

    fn cold() -> Value {
        json!({ "method": "shake", "trigger": "cold-resume", "tokensBefore": 343_448, "tokensFreed": 184_442, "tokensAfter": 159_006 })
    }

    fn marker_event(marker: &Value) -> Value {
        json!({ "type": "message_start", "message": { "role": "custom", "customType": MARKER, "content": "Shaken [cold] · 343K → 159K tokens", "display": true, "details": marker, "attribution": "agent", "timestamp": T0 + 5_000 } })
    }

    fn session(entries: Vec<Value>) -> Replica {
        let header = SessionHeader { id: "01a1a40d-7b1c-7000-8000-000000000003".into(), timestamp: "2026-12-22T09:00:00.000Z".into(), cwd: "/w".into(), title: None, extra: Default::default() };
        let state: SessionState = serde_json::from_value(json!({ "contextUsage": { "tokens": 343_448, "contextWindow": 400_000, "percent": 85.9 } })).unwrap();
        let welcome = Welcome { proto: crate::COLLAB_PROTO, header, state, agents: Vec::new(), entry_count: entries.len() as u64, read_only: false };
        let mut r = Replica::new("x");
        r.apply(&GuestEvent::Snapshot(Snapshot { welcome, entries, resync: true }), T0);
        r
    }

    fn rows(r: &Replica) -> Vec<CompactionItem> {
        r.snapshot(usize::MAX).items.into_iter().filter_map(|i| if let TranscriptItem::Compaction(c) = i { Some(c) } else { None }).collect()
    }

    /// A shake is one row, whether its marker is heard live, read from the file, or both, in either
    /// order, and it is told once.
    #[test]
    fn a_shake_is_one_row_live_and_from_the_file() {
        let from_disk = only(shake_entry(cold()));
        assert_eq!((from_disk.id.as_str(), from_disk.at, from_disk.method.as_deref(), from_disk.trigger.as_deref()), (format!("u{}", T0 + 5_000).as_str(), T0 + 5_000, Some("shake"), Some("cold-resume")));
        assert_eq!(from_disk.summary, "omp cut 2 tool results, 2 thoughts and 1 long passage out of the model's context. The conversation itself stays.");
        assert!(from_disk.no_summary);
        assert_eq!(from_disk.effect().as_deref(), Some("343K → 159K tokens · after a cold resume"));

        let marker = cold();
        for entry_first in [true, false] {
            let mut r = session(Vec::new());
            let (event, entry) = (HostFrame::Event { event: marker_event(&marker) }, HostFrame::Entry { entry: shake_entry(marker.clone()) });
            let frames = if entry_first { [entry, event] } else { [event, entry] };
            let told: Vec<Signal> = frames.into_iter().flat_map(|f| r.apply(&GuestEvent::Frame(f), T0 + 5_000).signals).filter(|s| matches!(s, Signal::Compacted { .. })).collect();
            assert_eq!(told.len(), 1, "{told:?}");
            assert_eq!(rows(&r), std::slice::from_ref(&from_disk));
        }

        // Asked for (`/shake`), omp counts only what it took out; one it can't place has no count of what.
        let asked = json!({ "method": "spotlight", "trigger": "shake", "tokensBefore": 200_000, "tokensFreed": 60_400 });
        let mut r = session(Vec::new());
        r.apply(&GuestEvent::Frame(HostFrame::Event { event: marker_event(&asked) }), T0 + 5_000);
        let row = rows(&r).remove(0);
        assert_eq!((row.trigger.as_deref(), row.tokens_after, row.effect().as_deref()), (None, None, Some("60K tokens freed")));
        assert_eq!(row.summary, "omp cut old output out of the model's context, the parts that matter least first. The conversation itself stays.");
        // omp's housekeeping (a read made again) and a marker nobody can read leave no row.
        let mut quiet = shake_entry(cold());
        quiet["data"].as_object_mut().unwrap().remove("marker");
        assert_eq!(from_file(&[quiet, shake_entry(json!({ "method": "shake" }))]), []);
        assert!(is_shake_entry(&shake_entry(cold())));
    }

    /// Without its bridge a session's file is not read for `custom` entries: the row heard live
    /// stays through a reload.
    #[test]
    fn a_shake_heard_live_only_stays() {
        let mut r = session(Vec::new());
        let up = r.apply(&GuestEvent::Frame(HostFrame::Event { event: marker_event(&cold()) }), T0 + 5_000);
        let kept: Vec<_> = up.signals.into_iter().filter_map(|s| if let Signal::RowKept { row } = s { Some(row) } else { None }).collect();
        let mut again = Replica::new("x");
        again.keep_rows(kept);
        let header = SessionHeader { id: "01a1a40d-7b1c-7000-8000-000000000003".into(), timestamp: "2026-12-22T09:00:00.000Z".into(), cwd: "/w".into(), title: None, extra: Default::default() };
        let welcome = Welcome { proto: crate::COLLAB_PROTO, header, state: SessionState::default(), agents: Vec::new(), entry_count: 0, read_only: false };
        again.apply(&GuestEvent::Snapshot(Snapshot { welcome, entries: Vec::new(), resync: true }), T0 + 60_000);
        assert_eq!(rows(&again), rows(&r));
    }

    /// The shake says itself what omp's end of it repeats; an omp without the marker has only that.
    #[test]
    fn the_end_of_a_marked_shake_adds_nothing() {
        let end = json!({ "type": "manual_compaction_end", "result": { "summary": "Dropped 2 tool results.", "details": { "method": "shake" } } });
        let notices = |marked: bool| {
            let mut r = session(Vec::new());
            let mut events = vec![json!({ "type": "manual_compaction_start", "mode": "shake" })];
            if marked {
                events.push(marker_event(&cold()));
            }
            events.push(end.clone());
            for (i, event) in events.into_iter().enumerate() {
                r.apply(&GuestEvent::Frame(HostFrame::Event { event }), T0 + 5_000 + i as i64);
            }
            r.snapshot(usize::MAX).items.into_iter().filter_map(|i| if let TranscriptItem::Notice(NoticeItem { text, .. }) = i { Some(text) } else { None }).collect::<Vec<_>>()
        };
        assert_eq!(notices(true), [""; 0]);
        assert_eq!(notices(false), ["Dropped 2 tool results."]);
    }

    /// An omp between wrote the marker of an idle compaction as a message beside its entry.
    #[test]
    fn an_older_marker_adds_to_the_compaction_before_it() {
        let soft = entry("e1", json!({ "summary": SUMMARY }));
        let marker = |details: Value| json!({ "type": "custom_message", "id": "m2", "parentId": "e1", "timestamp": stamp(1), "customType": MARKER, "content": "Soft compacted · while idle", "display": true, "details": details });
        let same = json!({ "method": "soft", "trigger": "idle-timer", "tokensBefore": 735_153, "tokensAfter": 98_612, "fallbackFrom": "remote" });
        let folded = only_row(&[soft.clone(), marker(same.clone())]);
        assert_eq!((folded.id.as_str(), folded.trigger.as_deref(), folded.fallback_from.as_deref(), folded.summary.as_str()), ("ce1", Some("idle-timer"), Some("remote"), SUMMARY));
        // Of another compaction: a row of its own.
        let mut other = same;
        other["tokensBefore"] = json!(500_000);
        assert_eq!(from_file(&[soft, marker(other)]).len(), 2);
    }

    fn only_row(entries: &[Value]) -> CompactionItem {
        let mut rows = from_file(entries);
        assert_eq!(rows.len(), 1, "{rows:?}");
        rows.remove(0)
    }

    #[test]
    fn a_snapcompact_written_again_replaces_the_one_before() {
        let snap = |id: &str, parent: &str, after: u64| entry(id, json!({ "parentId": parent, "method": "snapcompact", "summary": "Resume prior conversation.", "tokensAfter": after }));
        assert_eq!(only_row(&[snap("e1", "p1", 190_000), snap("e2", "e1", 70_000)]).id, "ce2");
        let mut r = session(vec![snap("e1", "p1", 190_000)]);
        let up = r.apply(&GuestEvent::Frame(HostFrame::Entry { entry: snap("e2", "e1", 70_000) }), T0 + 9_000);
        assert!(up.events.iter().any(|e| matches!(e, SessionEvent::Remove { id } if id == "ce1")), "{:?}", up.events);
        assert_eq!(rows(&r).len(), 1);
        // Another one later is another one.
        assert_eq!(from_file(&[snap("e1", "p1", 190_000), snap("e2", "m7", 70_000)]).len(), 2);
    }

    /// omp before 19 had the model go on from a message with the handoff in it.
    #[test]
    fn an_older_handoff_message_is_a_handoff() {
        let text = format!("<handoff-context>\n{SUMMARY}\n</handoff-context>\n\nThe above is a handoff document from a previous session.");
        let row = only_row(&[json!({ "type": "custom_message", "id": "h1", "parentId": null, "timestamp": stamp(2), "customType": "handoff", "content": text, "display": true })]);
        assert_eq!((row.id, row.method.as_deref(), row.summary.as_str()), (format!("u{}", T0 + 2_000), Some("handoff"), SUMMARY));
        let branch = only_row(&[json!({ "type": "branch_summary", "id": "b1", "parentId": null, "timestamp": stamp(2), "fromId": "x", "summary": "Tried Redis." })]);
        assert_eq!((branch.id.as_str(), branch.branch, branch.method, branch.summary.as_str()), ("cb1", true, None, "Tried Redis."));
    }

    /// The context meter shows what omp says was left, not the size from before until omp's next
    /// `state`.
    #[test]
    fn the_context_is_as_small_as_omp_says() {
        let mut r = session(Vec::new());
        assert_eq!(r.meta().context.as_ref().map(|c| c.tokens), Some(343_448));
        let up = r.apply(&GuestEvent::Frame(HostFrame::Entry { entry: entry("e1", json!({ "method": "soft", "summary": SUMMARY, "tokensAfter": 100_000 })) }), T0 + 1);
        assert!(up.meta_changed);
        let context = r.meta().context.clone().unwrap();
        assert_eq!((context.tokens, context.window, context.pct), (100_000, 400_000, 25.0));
        // One in the file from before says nothing of the context now.
        let r = session(vec![entry("e1", json!({ "method": "soft", "summary": SUMMARY, "tokensAfter": 100_000 }))]);
        assert_eq!(r.meta().context.as_ref().map(|c| c.tokens), Some(343_448));
    }
}
