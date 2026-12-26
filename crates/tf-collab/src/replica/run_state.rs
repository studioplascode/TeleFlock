//! Whether a run is on, by omp's events and by its `state`, which comes late and can be out of date;
//! and when a reply was heard of.

use serde_json::{json, Value};
use tf_proto::*;

use super::{Replica, Signal};
use crate::frame::{HostFrame, SessionHeader, SessionState, Welcome};
use crate::guest::{GuestEvent, Snapshot};

const T0: Millis = 1_793_300_000_000;

fn idle() -> Replica {
    let header = SessionHeader { id: "01a1a40d-7b1c-7000-8000-000000000001".into(), timestamp: "2026-10-29T10:00:00.000Z".into(), cwd: "/w".into(), title: None, extra: Default::default() };
    let welcome = Welcome { proto: crate::COLLAB_PROTO, header, state: SessionState::default(), agents: Vec::new(), entry_count: 0, read_only: false };
    let mut r = Replica::new("x");
    r.apply(&GuestEvent::Snapshot(Snapshot { welcome, entries: Vec::new(), resync: true }), T0);
    r
}

fn event(r: &mut Replica, after: Millis, event: Value) -> Vec<Signal> {
    r.apply(&GuestEvent::Frame(HostFrame::Event { event }), T0 + after).signals
}

fn state(r: &mut Replica, after: Millis, streaming: bool) -> Vec<Signal> {
    r.apply(&GuestEvent::Frame(HostFrame::State { state: SessionState { is_streaming: streaming, ..SessionState::default() } }), T0 + after).signals
}

fn ends(signals: &[Signal]) -> bool {
    signals.iter().any(|s| matches!(s, Signal::TurnEnded { .. }))
}

/// The copy that never came to rest: a `state` from before the end arrived long after it, and with
/// no event to follow nothing ended the run it was taken for.
#[test]
fn a_run_only_state_spoke_of_ends_with_state() {
    let mut r = idle();
    event(&mut r, 1_000, json!({ "type": "agent_start" }));
    assert!(ends(&event(&mut r, 9_000, json!({ "type": "agent_end", "messages": [] }))));
    state(&mut r, 9_100, true);
    assert!(!r.at_work() || r.turn_started_at().is_none(), "right after the end it is out of date");
    state(&mut r, 9_200, false);
    state(&mut r, 14_000, true);
    assert!(r.at_work() && r.turn_started_at().is_some());
    let over = state(&mut r, 15_000, false);
    assert!(!r.at_work() && r.turn_started_at().is_none() && !r.liveness(T0 + 15_000).thinking);
    assert!(!ends(&over), "nothing ran, so nothing finished");
}

/// Joined in the middle of a turn: once an event of it came, only its end ends it.
#[test]
fn a_run_with_events_ends_with_its_end() {
    let mut r = idle();
    state(&mut r, 5_000, true);
    event(&mut r, 6_000, json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash", "result": {}, "isError": false }));
    state(&mut r, 7_000, false);
    assert!(r.turn_started_at().is_some());
    assert!(ends(&event(&mut r, 7_050, json!({ "type": "agent_end", "messages": [] }))));
    assert!(!r.at_work());
}

/// A new run that begins while an old `state` still counts as one is a turn of its own.
#[test]
fn a_start_makes_a_said_run_a_turn() {
    let mut r = idle();
    state(&mut r, 5_000, true);
    let began = event(&mut r, 60_000, json!({ "type": "agent_start" }));
    assert!(began.iter().any(|s| matches!(s, Signal::TurnStarted)));
    assert_eq!(r.turn_started_at(), Some(T0 + 60_000));
}

#[test]
fn a_reply_is_heard_from_its_start_to_its_newest_event() {
    let mut r = idle();
    event(&mut r, 1_000, json!({ "type": "agent_start" }));
    event(&mut r, 1_000, json!({ "type": "turn_start" }));
    assert_eq!(r.heard(), None);
    let reply = |t: Millis, content: Value| json!({ "role": "assistant", "content": content, "timestamp": T0 + t });
    // Bedrock's `messageStart`: nothing to show yet, but an answer.
    event(&mut r, 3_000, json!({ "type": "message_start", "message": reply(1_100, json!([])) }));
    assert_eq!(r.heard(), Some((T0 + 3_000, T0 + 3_000)));
    event(&mut r, 9_000, json!({ "type": "message_update", "message": reply(1_100, json!([{ "type": "text", "text": "Hi" }])), "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0 } }));
    assert_eq!(r.heard(), Some((T0 + 3_000, T0 + 9_000)));
    event(&mut r, 9_500, json!({ "type": "message_end", "message": reply(1_100, json!([{ "type": "text", "text": "Hi" }])) }));
    event(&mut r, 20_000, json!({ "type": "message_start", "message": reply(10_000, json!([])) }));
    assert_eq!(r.heard(), Some((T0 + 20_000, T0 + 20_000)));
}
