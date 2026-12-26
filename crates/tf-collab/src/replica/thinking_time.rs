//! The thoughts of a reply. How long the model took for each: the same number live, rebuilt from the
//! session file with the notes tf-hostd kept, and, as far as omp wrote it down, from the file alone
//! (a parked session, a subagent's transcript). What it says a thought is about, and what comes as
//! a thought but is said to the user.

use serde_json::{json, Value};
use tf_proto::*;

use super::{transcript_page, Replica, RowNote, Signal};
use crate::frame::{HostFrame, SessionHeader, SessionState, Welcome};
use crate::guest::{GuestEvent, Snapshot};

/// When omp sent the request, which is the time its reply carries.
const T0: Millis = 1_793_300_000_000;

/// A session whose turn just began: its request goes out at `T0`.
struct Live {
    r: Replica,
    notes: Vec<(String, RowNote)>,
}

impl Live {
    fn new() -> Live {
        let mut live = Live { r: Replica::new("x"), notes: Vec::new() };
        live.r.apply(&snapshot(Vec::new()), T0 - 20);
        live.event(-10, json!({ "type": "agent_start" }));
        live.event(0, json!({ "type": "turn_start" }));
        live
    }

    /// An event `after` ms into the request.
    fn event(&mut self, after: Millis, event: Value) {
        let up = self.r.apply(&GuestEvent::Frame(HostFrame::Event { event }), T0 + after);
        self.notes.extend(up.signals.into_iter().filter_map(|s| match s {
            Signal::Noted { id, note } => Some((id, note)),
            _ => None,
        }));
    }

    /// The reply as it stood `after` ms into the request, `kind` having come of its part `i`.
    fn part(&mut self, after: Millis, kind: &str, i: usize, content: &[Value]) {
        let message = json!({ "role": "assistant", "content": content, "timestamp": T0 });
        self.event(after, json!({ "type": "message_update", "message": message, "assistantMessageEvent": { "type": kind, "contentIndex": i } }));
    }

    fn rows(&self) -> Vec<TranscriptItem> {
        self.r.snapshot(usize::MAX).items
    }

    /// Whether the model thinks `after` ms into the request, and since how many ms into it.
    fn thinking(&self, after: Millis) -> (bool, Option<Millis>) {
        let l = self.r.liveness(T0 + after);
        (l.thinking, l.thinking_since.map(|t| t - T0))
    }
}

fn snapshot(entries: Vec<Value>) -> GuestEvent {
    let header = SessionHeader { id: "01a1a40d-7b1c-7000-8000-000000000001".into(), timestamp: "2026-10-29T10:00:00.000Z".into(), cwd: "/w".into(), title: None, extra: Default::default() };
    let welcome = Welcome { proto: crate::COLLAB_PROTO, header, state: SessionState::default(), agents: Vec::new(), entry_count: entries.len() as u64, read_only: false };
    GuestEvent::Snapshot(Snapshot { welcome, entries, resync: true })
}

fn thinking(text: &str, duration: Option<u64>) -> Value {
    let mut part = json!({ "type": "thinking", "thinking": text });
    if let Some(ms) = duration {
        part["duration"] = json!(ms);
    }
    part
}

fn text(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// The finished reply as omp records it; `more`: what it stamped on it (`ttft`, `duration`, …).
fn reply(content: &[Value], more: Value) -> Value {
    let mut msg = json!({ "role": "assistant", "content": content, "stopReason": "stop", "model": "claude-opus-5-6", "timestamp": T0 });
    msg.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    msg
}

fn entry(msg: &Value) -> Value {
    json!({ "type": "message", "id": "e1", "parentId": null, "timestamp": "2026-10-29T10:00:00.000Z", "message": msg })
}

/// The rows of a session rebuilt from its file (tf-hostd restarted), with what it had noted.
fn rebuilt(msg: &Value, notes: &[(String, RowNote)]) -> Vec<TranscriptItem> {
    let mut r = Replica::new("x");
    r.keep_notes(notes.iter().cloned());
    r.apply(&snapshot(vec![entry(msg)]), T0 + 600_000);
    r.snapshot(usize::MAX).items
}

/// The rows of the file alone, as a subagent's transcript or a parked session is read.
fn from_file(msg: &Value) -> Vec<TranscriptItem> {
    transcript_page(&entry(msg).to_string()).items
}

/// How long the model took for each thought, in order.
fn thoughts(rows: &[TranscriptItem]) -> Vec<Option<u64>> {
    rows.iter().filter_map(|i| if let TranscriptItem::Thinking(t) = i { Some(t.duration_ms) } else { None }).collect()
}

fn thought(live: &Live, i: usize) -> ThinkingItem {
    match live.r.item(&format!("a{T0}.{i}")) {
        Some(TranscriptItem::Thinking(t)) => t.clone(),
        other => panic!("part {i}: {other:?}"),
    }
}

/// Claude Opus 5.6 thinks for a while without a word, then sends the thought and the reply at once.
#[test]
fn a_thought_sent_in_one_go_lasted_from_the_request_on() {
    let whole = "It holds the lock across the call. ".repeat(60);
    let mut live = Live::new();
    // Nothing of it arrives for 22 s, but the model is at it, and since when is known.
    assert_eq!(live.thinking(400), (true, Some(0)));
    assert_eq!(live.thinking(22_000), (true, Some(0)));
    live.part(22_900, "thinking_start", 0, &[thinking("", None)]);
    live.part(22_910, "thinking_delta", 0, &[thinking(&whole, None)]);
    let row = thought(&live, 0);
    assert_eq!((row.streaming, row.since, row.duration_ms), (true, Some(T0), None), "its timer runs from the request, not from its first token");
    live.part(22_940, "thinking_end", 0, &[thinking(&whole, None)]);
    let row = thought(&live, 0);
    assert_eq!((row.streaming, row.since, row.duration_ms), (false, None, Some(22_940)));
    live.part(22_960, "text_delta", 1, &[thinking(&whole, None), text("Drop the lock first.")]);

    let msg = reply(&[thinking(&whole, Some(40)), text("Drop the lock first.")], json!({ "ttft": 22_890, "duration": 23_100, "completedAt": T0 + 23_100 }));
    live.event(23_105, json!({ "type": "message_end", "message": msg }));
    assert_eq!(thoughts(&live.rows()), [Some(22_930)], "omp's own record, once it is there");
    assert_eq!(live.notes, [], "which tells it again after a reload");
    assert_eq!(rebuilt(&msg, &[]), live.rows());
    assert_eq!(from_file(&msg), live.rows());
}

#[test]
fn a_thought_streamed_as_it_came_counts_the_wait_for_its_first_word() {
    let mut live = Live::new();
    live.part(900, "thinking_delta", 0, &[thinking("The test", None)]);
    live.part(4_000, "thinking_delta", 0, &[thinking("The test reads too early,", None)]);
    assert_eq!(live.thinking(6_000), (true, Some(0)));
    live.part(8_010, "thinking_end", 0, &[thinking("The test reads too early, before the write.", None)]);
    live.part(8_300, "text_delta", 1, &[thinking("The test reads too early, before the write.", None), text("Fixed")]);
    assert_eq!(live.thinking(8_400), (false, None), "it writes");
    let msg = reply(&[thinking("The test reads too early, before the write.", Some(7_100)), text("Fixed.")], json!({ "ttft": 900, "duration": 8_500 }));
    live.event(8_510, json!({ "type": "message_end", "message": msg }));
    assert_eq!(thoughts(&live.rows()), [Some(8_000)]);
    assert_eq!((rebuilt(&msg, &live.notes), from_file(&msg)), (live.rows(), live.rows()));
}

/// Each later thought lasted since the part before it ended, which only who watched can tell of one
/// sent in one go: tf-hostd notes it.
#[test]
fn several_thoughts_in_one_reply_each_get_their_own_time() {
    let burst = "Both paths end in the same place. ".repeat(40);
    let call = json!({ "type": "toolCall", "id": "c1", "name": "bash", "arguments": { "command": "ls" } });
    let sofar = |b: &str| [thinking("Read it first.", None), text("Two paths."), thinking(b, None)];
    let mut live = Live::new();
    live.part(1_000, "thinking_delta", 0, &sofar("")[..1]);
    live.part(5_000, "thinking_end", 0, &sofar("")[..1]);
    live.part(5_100, "text_delta", 1, &sofar("")[..2]);
    live.part(7_000, "text_end", 1, &sofar("")[..2]);
    assert_eq!(live.thinking(7_300), (false, None), "the next part or the end usually follows at once");
    assert_eq!(live.thinking(15_000), (true, Some(7_000)), "it thinks again, unseen, since its text ended");
    live.part(19_000, "thinking_delta", 2, &sofar(&burst));
    assert_eq!(thought(&live, 2).since, Some(T0 + 7_000));
    live.part(19_030, "thinking_end", 2, &sofar(&burst));
    let content = [thinking("Read it first.", Some(4_000)), text("Two paths."), thinking(&burst, Some(30)), call];
    let msg = reply(&content, json!({ "ttft": 1_000, "duration": 19_400, "stopReason": "toolUse" }));
    live.event(19_410, json!({ "type": "message_end", "message": msg }));
    assert_eq!(thoughts(&live.rows()), [Some(5_000), Some(12_030)]);
    assert_eq!(thoughts(&rebuilt(&msg, &live.notes)), [Some(5_000), Some(12_030)]);
    assert_eq!(thoughts(&from_file(&msg)), [Some(5_000), None], "30 ms is how long it took to arrive: no number rather than that one");

    // One that streamed at a model's pace took what omp measured.
    let content = [thinking("Read it first.", Some(4_000)), text("Two paths."), thinking(&burst, Some(6_000))];
    assert_eq!(thoughts(&from_file(&reply(&content, json!({ "ttft": 1_000, "duration": 14_000 })))), [Some(5_000), Some(6_000)]);
}

#[test]
fn a_record_that_cannot_tell_gives_no_number() {
    // omp before 19.4.1 stamped no part's duration: when the thought ended and the text began is lost.
    let old = reply(&[thinking("Hm.", None), text("Done.")], json!({ "ttft": 900, "duration": 8_500 }));
    assert_eq!((thoughts(&rebuilt(&old, &[])), thoughts(&from_file(&old))), (vec![None], vec![None]));
    // Nothing came after the thought: it ended with the reply.
    let alone = reply(&[thinking("Hm.", None)], json!({ "completedAt": T0 + 6_200 }));
    assert_eq!(thoughts(&from_file(&alone)), [Some(6_200)]);
    // What TeleFlock noted before 0.10.2 was how long the text took to arrive.
    let note: RowNote = serde_json::from_value(json!({ "thoughtMs": 40 })).unwrap();
    assert_eq!(thoughts(&rebuilt(&old, &[(format!("a{T0}.0"), note)])), [None]);
}

/// omp's loop guard cut the reply off and asked again: the next one takes its place in the message.
#[test]
fn a_reply_that_starts_over_is_followed_from_its_start() {
    let mut live = Live::new();
    live.part(8_000, "thinking_delta", 0, &[thinking("Again and again.", None)]);
    live.part(8_010, "thinking_end", 0, &[thinking("Again and again.", None)]);
    live.part(8_100, "start", 0, &[]);
    live.part(20_000, "text_delta", 0, &[text("Drop the")]);
    assert_eq!(live.thinking(22_000), (false, None), "it writes");
    let row = live.rows().pop();
    assert!(matches!(&row, Some(TranscriptItem::Assistant(a)) if a.streaming && a.text == "Drop the"), "{row:?}");
}

/// With omp's `thinkingTitles` the provider writes short titles in place of a summary: the newest
/// one is what the model is at.
#[test]
fn a_titled_thought_says_what_it_is_about() {
    let titled = |t: &str| json!({ "type": "thinking", "thinking": t, "thinkingSignature": "sig", "titles": true });
    let line = |live: &Live| live.r.liveness(T0 + 5_000).line;
    let mut live = Live::new();
    live.part(900, "thinking_start", 0, &[titled("")]);
    assert_eq!((thought(&live, 0).title, line(&live).as_deref()), (None, Some("Thinking…")));
    live.part(1_000, "thinking_delta", 0, &[titled("Reading the failing test")]);
    assert_eq!((thought(&live, 0).title.as_deref(), line(&live).as_deref()), (Some("Reading the failing test"), Some("Reading the failing test")));
    live.part(3_000, "thinking_delta", 0, &[titled("Reading the failing test\nTracing the race in the pool\n")]);
    let row = thought(&live, 0);
    assert_eq!((row.title.as_deref(), row.text.as_str()), (Some("Tracing the race in the pool"), "Reading the failing test\nTracing the race in the pool\n"));
    let content = [titled("Reading the failing test\nTracing the race in the pool\n"), text("It reads too early.")];
    live.part(8_000, "text_delta", 1, &content);
    assert_eq!(line(&live).as_deref(), Some("It reads too early."));
    let msg = reply(&content, json!({ "ttft": 900, "duration": 8_500 }));
    live.event(8_510, json!({ "type": "message_end", "message": msg }));
    assert_eq!(from_file(&msg).iter().map(|i| if let TranscriptItem::Thinking(t) = i { t.title.clone() } else { None }).collect::<Vec<_>>(), [Some("Tracing the race in the pool".into()), None]);
    // A summary's last line is no title.
    assert!(matches!(&from_file(&reply(&[thinking("Hm.\nIt reads too early.", None)], json!({})))[0], TranscriptItem::Thinking(t) if t.title.is_none()));
}

/// Claude's narration between its tool calls comes as a thought; omp knows it from the signature
/// that ends it and shows it as the answer.
#[test]
fn what_claude_tells_the_user_between_calls_is_no_thought() {
    let said = "The lock is held across the call, so I'll move it.";
    let call = json!({ "type": "toolCall", "id": "c1", "name": "bash", "arguments": { "command": "ls" } });
    let narration = json!({ "type": "thinking", "thinking": said, "thinkingSignature": "sig", "narration": true });
    let mut live = Live::new();
    live.part(1_000, "thinking_delta", 0, &[thinking("The lock is held", None)]);
    assert!(matches!(&live.rows()[0], TranscriptItem::Thinking(_)));
    live.part(2_000, "thinking_end", 0, std::slice::from_ref(&narration));
    let row = live.rows().remove(0);
    assert!(matches!(&row, TranscriptItem::Assistant(a) if a.text == said && !a.streaming && a.id == format!("a{T0}.0")), "{row:?}");
    let content = [narration.clone(), call];
    live.part(2_050, "toolcall_end", 1, &content);
    assert_eq!(live.r.liveness(T0 + 2_100).line.as_deref(), Some(said), "what the agent said last");
    let msg = reply(&content, json!({ "stopReason": "toolUse" }));
    live.event(2_100, json!({ "type": "message_end", "message": msg }));
    assert_eq!(from_file(&msg)[0], live.rows()[0]);

    // One that failed after it carries its error, as after any other words.
    let failed = reply(&[narration], json!({ "stopReason": "error", "errorMessage": "529 Overloaded" }));
    let rows = from_file(&failed);
    assert!(matches!(&rows[..], [TranscriptItem::Assistant(a)] if a.error.as_deref() == Some("529 Overloaded") && a.text == said), "{rows:?}");
}

/// The provider refused the request at first: the waits between its attempts are no thinking.
#[test]
fn a_thought_counts_from_the_attempt_that_was_answered() {
    let tries = json!([{ "attempt": 1, "at": T0 + 1_000, "delayMs": 2_000, "status": 529 }, { "attempt": 2, "at": T0 + 4_000, "delayMs": 6_000, "status": 529 }]);
    let msg = reply(&[thinking("Hm.", Some(500)), text("Done.")], json!({ "ttft": 14_000, "duration": 16_000, "providerRetries": tries }));
    assert_eq!(thoughts(&from_file(&msg)), [Some(4_500)], "sent again at 10 s, over at 14.5 s");
}
