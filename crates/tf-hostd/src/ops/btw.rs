//! `agent.btw*`: side questions, omp's own `/btw`, through the session's bridge
//! (docs/bridge-protocol.md "Side questions").
//!
//! An answer can end in a message for the agent (`<inject>…</inject>`, omp's `btw.inject`).
//! `agent.btwInject` sends it on; whether the agent has it is read from the transcript
//! ([`mark_sent`]), so every device agrees, also after a restart of app or host, and a message taken
//! back can be sent again.

use std::collections::HashMap;

use tracing::info;

use tf_collab::replica::queue_key;
use tf_proto::methods::{BtwHistory, BtwInjectParams, BtwParams, BtwRef, BtwStarted, BtwStatus, BtwTurn};
use tf_proto::session::{SessionEvent, TranscriptItem};
use tf_proto::{ApiError, Millis};

use super::agent::{bridge_err, bridge_sid, make_way, needs_bridge, not_restarting, omp_agent};
use super::Ctx;
use crate::clients::ClientHandle;

/// First bridge whose `btw` is omp's own `/btw` and takes `btwId` follow-ups.
const FOLLOWUP_BRIDGE: &str = "1.1.0";

pub(super) async fn ask(ctx: &Ctx, p: BtwParams) -> Result<BtwStarted, ApiError> {
    if p.question.trim().is_empty() {
        return Err(ApiError::new("invalid_params", "empty question"));
    }
    let sid = session(ctx, &p.agent_id)?;
    // omp loads its bridge once per process: a session started before bridge 1.1.0 keeps the old
    // `btw`, which ignores `btwId` and would open a new hidden side turn instead of following up.
    let followups = |v: &str| tf_proto::version::cmp_semver(v, FOLLOWUP_BRIDGE).is_some_and(|o| o.is_ge());
    if p.btw_id.is_some() && ctx.bridge.by_session(&sid).is_some_and(|s| !followups(&s.bridge_version)) {
        return Err(ApiError::new("unsupported", "this session's TeleFlock bridge can't follow up on side questions")
            .with_hint("Restart the agent (resume its session) to load the current bridge."));
    }
    let started = ctx.bridge.btw(&sid, &p.question, p.btw_id.as_deref(), p.aside).await.map_err(bridge_err)?;
    // Every client (other devices too) sees the question at once; bridges before 1.1.0 stream
    // the answer without it. An aside that waits its turn is told of when it begins.
    if !started.queued
        && !started.to_agent
        && let Some(s) = ctx.omp.session(&sid)
    {
        s.send_extra(SessionEvent::Btw {
            btw_id: started.btw_id.clone(),
            turn: started.turn,
            question: Some(p.question.clone()),
            text: String::new(),
            done: false,
        });
    }
    Ok(started)
}

pub(super) async fn cancel(ctx: &Ctx, p: BtwRef) -> Result<(), ApiError> {
    let sid = session(ctx, &p.agent_id)?;
    ctx.bridge.btw_cancel(&sid, &p.btw_id).await.map_err(bridge_err)
}

pub(super) async fn history(ctx: &Ctx, agent_id: &str) -> Result<BtwHistory, ApiError> {
    let sid = session(ctx, agent_id)?;
    let mut history = ctx.bridge.btw_history(&sid).await.map_err(bridge_err)?;
    if let Some(s) = ctx.omp.session(&sid) {
        mark_sent(&mut history, s.lock().replica.rows());
    }
    Ok(history)
}

/// Sends the message an answer drafted to the agent, as omp does it: a steer while it works (one that
/// waits on a question gets it after the answer), a turn of its own once it rests. The bridge sends it
/// once however often it is asked.
pub(super) async fn inject(ctx: &Ctx, p: BtwInjectParams, client: &ClientHandle) -> Result<(), ApiError> {
    let sid = session(ctx, &p.agent_id)?;
    not_restarting(ctx, &omp_agent(ctx, &p.agent_id)?)?;
    make_way(ctx, &p.agent_id);
    info!(agent = %p.agent_id, device = %client.info().device, btw = %p.btw_id, turn = p.turn, "message from a side answer");
    ctx.bridge.btw_inject(&sid, &p.btw_id, p.turn).await.map_err(bridge_err)?;
    ctx.state.mark_dirty();
    Ok(())
}

fn session(ctx: &Ctx, agent_id: &str) -> Result<String, ApiError> {
    omp_agent(ctx, agent_id)?;
    bridge_sid(ctx, agent_id).ok_or_else(|| needs_bridge("Side questions"))
}

/// The message an answer drafts for the agent: its last closed `<inject>` block, as omp's
/// `splitBtwInject` reads it (`features/session/btw/btw.ts` and the bridge do the same).
fn drafted(answer: &str) -> Option<&str> {
    const OPEN: &str = "<inject>";
    const CLOSE: &str = "</inject>";
    let start = answer[..answer.rfind(CLOSE)?].rfind(OPEN)? + OPEN.len();
    let end = start + answer[start..].find(CLOSE)?;
    Some(answer[start..end].trim()).filter(|t| !t.is_empty())
}

/// What a turn holds for the agent: the message its answer drafted; for one that got no answer the
/// question, which omp hands the agent when its run ended before the aside was through.
fn for_agent(t: &BtwTurn) -> Option<&str> {
    match t.status {
        BtwStatus::Complete => drafted(&t.answer),
        BtwStatus::Cancelled | BtwStatus::Error => Some(t.question.as_str()),
        BtwStatus::Running | BtwStatus::Interrupted => None,
    }
}

/// Notes on every turn that holds something for the agent whether it has it: one of the user's
/// messages since then says the same, wherever it was sent from.
fn mark_sent<'a>(history: &mut BtwHistory, rows: impl Iterator<Item = &'a TranscriptItem>) {
    let turns = history.threads.iter_mut().flat_map(|t| &mut t.turns);
    let held: Vec<(&mut BtwTurn, String)> = turns.filter_map(|t| for_agent(t).map(queue_key).map(|key| (t, key))).collect();
    let Some(since) = held.iter().map(|(t, _)| t.at).min() else { return };
    let mut said: HashMap<String, Millis> = HashMap::new();
    for row in rows {
        if let TranscriptItem::User(u) = row
            && !u.synthetic
            && u.at >= since
        {
            let last = said.entry(queue_key(&u.text)).or_insert(u.at);
            *last = u.at.max(*last);
        }
    }
    for (turn, key) in held {
        turn.sent = Some(said.get(&key).is_some_and(|at| *at >= turn.at));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use tf_proto::methods::AgentRef;
    use tf_proto::HostMethod;
    use tokio::task::JoinHandle;

    use super::super::undo::op_tests::{says, user, Lab, ANA, FIRST};
    use super::*;
    use crate::bridge::fake::FakeExt;

    #[test]
    fn a_draft_is_the_last_closed_block() {
        assert_eq!(drafted("Yes.\n\n<inject>\nFix the logout too.\n</inject>"), Some("Fix the logout too."));
        assert_eq!(drafted("<inject>one</inject> or <inject>two</inject> it is"), Some("two"));
        assert_eq!(drafted("An `<inject>` tag alone. <inject>go</inject> and `</inject>`"), Some("go"), "tags the prose mentions around it");
        assert_eq!(drafted("<inject>still writing"), None);
        assert_eq!(drafted("<inject>  \n</inject>"), None);
        assert_eq!(drafted("</inject> nothing opened"), None);
    }

    /// A call of the app's, on its way while the test plays the bridge.
    fn call(lab: &Lab, method: HostMethod) -> JoinHandle<Result<Value, ApiError>> {
        let (ctx, client) = (lab.ctx.clone(), lab.client.clone());
        tokio::spawn(async move { crate::ops::agent::handle(&ctx, method, &client).await })
    }

    /// `sent` of every turn of `history`, as the app is told.
    async fn sent(lab: &mut Lab, history: &Value) -> Value {
        let asked = call(lab, HostMethod::AgentBtwHistory(AgentRef { agent_id: ANA.into() }));
        let req = lab.ext.recv_req().await;
        assert_eq!(req["op"], "getBtwHistory");
        lab.ext.ok(&req, history.clone()).await;
        let h = asked.await.unwrap().unwrap();
        h["threads"][0]["turns"].as_array().unwrap().iter().map(|t| t["sent"].clone()).collect()
    }

    /// The bridge is asked for the turn's message, and the history says that the agent has it once it
    /// is one of the user's messages. The same words from before the turn are another message.
    #[tokio::test]
    async fn a_drafted_message_goes_once_and_the_history_says_so() {
        let talk = [user(FIRST, "Fix the logout too."), says(FIRST + 10, "Fixed.")];
        let mut lab = Lab::new("btw-inject", &talk).await;
        lab.ext = FakeExt::connect(&lab.ctx.bridge).await;
        lab.connect_as("2.13.0", json!({ "live": 1, "dialogs": true, "prompt": true, "btwInject": true }), &talk).await;
        let asked_at = FIRST + 1_000;
        let turn = |question: &str, answer: &str, status: &str| json!({ "question": question, "answer": answer, "status": status, "at": asked_at });
        let history = json!({ "threads": [{ "btwId": "1111222233334444", "at": asked_at, "turns": [
            turn("Is the logout broken?", "No.", "complete"),
            turn("Tell it to fix it anyway", "Will do.\n\n<inject>\nFix the\nlogout too.\n</inject>", "complete"),
            turn("And the tests?", "", "cancelled"),
        ] }] });
        assert_eq!(sent(&mut lab, &history).await, json!([null, false, false]));

        let sends = call(&lab, HostMethod::AgentBtwInject(BtwInjectParams { agent_id: ANA.into(), btw_id: "1111222233334444".into(), turn: 1 }));
        let req = lab.ext.recv_req().await;
        assert_eq!((req["op"].as_str(), &req["params"]), (Some("btwInject"), &json!({ "btwId": "1111222233334444", "turn": 1 })));
        lab.ext.ok(&req, json!({})).await;
        sends.await.unwrap().unwrap();
        let lands = |at: Millis, text: &str| json!({ "type": "message_end", "message": { "role": "custom", "customType": "btw-inject", "attribution": "user", "display": true, "content": text, "timestamp": at } });
        lab.live(lands(asked_at + 10, "Fix the\nlogout too.")).await;
        lab.shows("the message", |rows| rows.iter().any(|r| matches!(r, TranscriptItem::User(u) if u.from_btw && !u.synthetic))).await;
        assert_eq!(sent(&mut lab, &history).await, json!([null, true, false]));
        // The agent's run ended before an aside was answered: omp gave the agent the question.
        lab.live(json!({ "type": "message_end", "message": { "role": "user", "content": "And the tests?", "timestamp": asked_at + 20 } })).await;
        lab.shows("the question", |rows| rows.iter().any(|r| matches!(r, TranscriptItem::User(u) if u.text == "And the tests?"))).await;
        assert_eq!(sent(&mut lab, &history).await, json!([null, true, true]));
    }

    /// An aside that waits for the one before it is no turn yet, nor is one the agent itself got.
    #[tokio::test]
    async fn only_a_question_that_is_being_answered_is_told_of() {
        let mut lab = Lab::new("btw-aside", &[user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")]).await;
        lab.ctx.omp.session(&lab.sid).unwrap().subscribe(&lab.client, ANA, 100, None);
        let waits = json!({ "btwId": "1111222233334444", "turn": 1, "queued": true });
        let to_agent = json!({ "btwId": "", "turn": 0, "toAgent": true });
        let answering = json!({ "btwId": "1111222233334444", "turn": 1 });
        for (answer, told) in [(waits, vec![]), (to_agent, vec![]), (answering, vec![json!(1)])] {
            let asks = call(&lab, HostMethod::AgentBtw(BtwParams { agent_id: ANA.into(), question: "Which port?".into(), btw_id: None, aside: true }));
            let req = lab.ext.recv_req().await;
            assert_eq!((req["op"].as_str(), &req["params"]["aside"]), (Some("btw"), &json!(true)));
            lab.ext.ok(&req, answer.clone()).await;
            assert_eq!(asks.await.unwrap().unwrap(), answer);
            let mut lines = Vec::new();
            lab.client.take_batch(&mut lines);
            let events = lines.iter().map(|l| serde_json::from_str::<Value>(l).unwrap()["ev"].clone());
            assert_eq!(events.filter(|ev| ev["k"] == "btw").map(|ev| ev["turn"].clone()).collect::<Vec<_>>(), told, "{answer}");
        }
    }
}
