//! omp's compactions as its session shows them: from omp's word that one began until its word how it
//! ended, however long that takes, whoever asked for it and whoever says so.

use serde_json::{json, Value};
use tf_proto::*;

use super::{CompactionEnd, Replica};
use crate::frame::{HostFrame, SessionHeader, SessionState, Welcome};
use crate::guest::{GuestEvent, Snapshot};

const T0: Millis = 1_793_300_000_000;

fn session() -> Replica {
    let header = SessionHeader { id: "01a1a40d-7b1c-7000-8000-000000000002".into(), timestamp: "2026-10-29T10:00:00.000Z".into(), cwd: "/w".into(), title: None, extra: Default::default() };
    let welcome = Welcome { proto: crate::COLLAB_PROTO, header, state: SessionState::default(), agents: Vec::new(), entry_count: 0, read_only: false };
    let mut r = Replica::new("x");
    r.apply(&GuestEvent::Snapshot(Snapshot { welcome, entries: Vec::new(), resync: true }), T0);
    r
}

fn event(r: &mut Replica, at: Millis, event: Value) {
    r.apply(&GuestEvent::Frame(HostFrame::Event { event }), at);
}

/// omp's collab `state`, which says whether it compacts since 19.7.
fn state(r: &mut Replica, at: Millis, is_compacting: bool) {
    r.apply(&GuestEvent::Frame(HostFrame::State { state: SessionState { is_compacting: Some(is_compacting), ..Default::default() } }), at);
}

fn notices(r: &Replica) -> Vec<(NoticeLevel, String)> {
    let rows = r.snapshot(usize::MAX).items;
    rows.into_iter().filter_map(|i| if let TranscriptItem::Notice(n) = i { Some((n.level, n.text)) } else { None }).collect()
}

/// A compaction asked for at `T0` that omp ended with `end` four minutes later.
fn ended(mode: Option<&str>, end: Value) -> Replica {
    let mut r = session();
    event(&mut r, T0, json!({ "type": "manual_compaction_start", "mode": mode }));
    let run = r.compaction().cloned().expect("it runs");
    assert_eq!((run.since, run.auto, run.mode.as_deref()), (T0, false, mode));
    let mut done = json!({ "type": "manual_compaction_end" });
    done.as_object_mut().unwrap().extend(end.as_object().unwrap().clone());
    event(&mut r, T0 + 240_000, done);
    assert_eq!(r.compaction(), None);
    r
}

#[test]
fn a_compaction_ends_with_what_omp_says() {
    // Done: the entry omp leaves is its row.
    assert_eq!(notices(&ended(None, json!({ "result": { "summary": "All of it", "tokensBefore": 180_000 } }))), []);
    assert_eq!(notices(&ended(None, json!({ "aborted": true, "errorMessage": "Compaction cancelled" }))), [(NoticeLevel::Info, "Compaction cancelled".into())]);
    assert_eq!(notices(&ended(Some("handoff"), json!({ "aborted": true }))), [(NoticeLevel::Info, "Handoff cancelled".into())]);
    let failed = json!({ "errorMessage": "529 Overloaded" });
    assert_eq!(notices(&ended(None, failed.clone())), [(NoticeLevel::Error, "Compaction failed: 529 Overloaded".into())]);
    assert_eq!(notices(&ended(Some("handoff"), failed)), [(NoticeLevel::Error, "Handoff failed: 529 Overloaded".into())]);
    // omp leaves no entry for these, so what was taken out is said here.
    let shake = json!({ "result": { "summary": "Removed 3 images", "details": { "method": "shake" } } });
    assert_eq!(notices(&ended(Some("shake"), shake)), [(NoticeLevel::Info, "Removed 3 images".into())]);
    // The request that found nothing to compact was answered with that.
    assert_eq!(notices(&ended(None, json!({ "skipped": true, "errorMessage": "Nothing to compact" }))), []);
}

#[test]
fn compacting_in_the_middle_of_a_turn_is_no_thinking() {
    let mut r = session();
    event(&mut r, T0, json!({ "type": "agent_start" }));
    event(&mut r, T0, json!({ "type": "turn_start" }));
    assert!(r.liveness(T0 + 100).thinking);
    event(&mut r, T0 + 200, json!({ "type": "auto_compaction_start", "reason": "threshold", "action": "remote" }));
    let run = r.compaction().cloned().unwrap();
    assert!(run.auto && !run.background, "{run:?}");
    let live = r.liveness(T0 + 60_000);
    assert_eq!((live.thinking, live.line.as_deref()), (false, Some("Server compacting…")));
    // One method gave up; omp goes on with the next.
    event(&mut r, T0 + 60_000, json!({ "type": "auto_compaction_end", "aborted": false, "willRetry": false, "errorMessage": "remote: 500; trying the next preferred method" }));
    event(&mut r, T0 + 60_001, json!({ "type": "auto_compaction_start", "reason": "threshold", "action": "context-full" }));
    assert_eq!(r.liveness(T0 + 61_000).line.as_deref(), Some("Compacting…"));
    assert_eq!(notices(&r), [(NoticeLevel::Warn, "remote: 500; trying the next preferred method".into())]);
    event(&mut r, T0 + 90_000, json!({ "type": "auto_compaction_end", "aborted": false, "willRetry": false, "result": { "summary": "All of it" } }));
    // The request it held up goes out now.
    let live = r.liveness(T0 + 95_000);
    assert_eq!((r.compaction(), live.thinking, live.thinking_since), (None, true, Some(T0 + 90_000)));
}

#[test]
fn a_handoff_works_beside_the_turn() {
    let mut r = session();
    event(&mut r, T0, json!({ "type": "manual_compaction_start", "mode": "handoff" }));
    assert!(r.compaction().unwrap().background);
    event(&mut r, T0 + 10, json!({ "type": "agent_start" }));
    event(&mut r, T0 + 20, json!({ "type": "turn_start" }));
    let live = r.liveness(T0 + 5_000);
    assert_eq!((live.thinking, live.thinking_since), (true, Some(T0 + 20)));
}

/// A collab guest that joined in the middle of it, or missed the end, hears it from omp's `state`.
#[test]
fn a_guest_that_missed_the_events_is_told_by_the_state() {
    let mut r = session();
    state(&mut r, T0 + 5_000, true);
    assert_eq!(r.compaction().map(|c| c.since), Some(T0 + 5_000));
    state(&mut r, T0 + 65_000, true);
    assert_eq!(r.compaction().map(|c| c.since), Some(T0 + 5_000), "still the same one");
    state(&mut r, T0 + 70_000, false);
    assert_eq!(r.compaction(), None);
    // A `state` sent before the end can arrive after it.
    event(&mut r, T0 + 80_000, json!({ "type": "manual_compaction_start" }));
    event(&mut r, T0 + 90_000, json!({ "type": "manual_compaction_end", "aborted": true }));
    state(&mut r, T0 + 90_100, true);
    assert_eq!(r.compaction(), None);
}

/// A bridge before 2.12.0 has no events of it, only its late answer.
#[test]
fn a_late_answer_ends_it_like_the_event_does() {
    let mut r = session();
    r.compaction_over(&CompactionEnd { error: Some("529 Overloaded".into()), ..Default::default() }, T0 + 240_000);
    r.compaction_over(&CompactionEnd { cancelled: true, ..Default::default() }, T0 + 250_000);
    assert_eq!(notices(&r), [(NoticeLevel::Error, "Compaction failed: 529 Overloaded".into()), (NoticeLevel::Info, "Compaction cancelled".into())]);
}

/// The session's next snapshot (a resync, a reload of its file) comes while omp is still at it.
#[test]
fn a_reload_keeps_it_going() {
    let mut r = session();
    event(&mut r, T0, json!({ "type": "manual_compaction_start" }));
    let copy = r.reload_copy();
    assert_eq!(copy.compaction().map(|c| c.since), Some(T0));
}
