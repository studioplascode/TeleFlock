//! `agent.compact`, `agent.handoff` and `agent.compactCancel` against a scripted bridge. omp takes
//! longer over a compaction than anybody between it and the app waits for an answer: the session
//! compacts until omp says how it ended.

use std::time::Duration;

use serde_json::{json, Value};
use tf_proto::methods::{AgentRef, CompactParams};
use tf_proto::model::{Agent, Column};
use tf_proto::{ApiError, HostMethod, TranscriptItem};
use tokio::task::JoinHandle;

use super::undo::op_tests::{says, user, Lab, ANA, FIRST};
use crate::bridge::fake::FakeExt;

fn call(lab: &Lab, method: HostMethod) -> JoinHandle<Result<Value, ApiError>> {
    let (ctx, client) = (lab.ctx.clone(), lab.client.clone());
    tokio::spawn(async move { crate::ops::agent::handle(&ctx, method, &client).await })
}

fn params(focus: Option<&str>) -> CompactParams {
    CompactParams { agent_id: ANA.into(), instructions: focus.map(str::to_owned) }
}

fn cancel() -> HostMethod {
    HostMethod::AgentCompactCancel(AgentRef { agent_id: ANA.into() })
}

/// ana as the board shows her.
fn card(lab: &Lab) -> Agent {
    lab.ctx.state.rebuild_with(None);
    lab.ctx.state.agent(ANA).unwrap()
}

/// Longer than every timeout there is.
async fn ages() {
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(45 * 60)).await;
    tokio::time::resume();
}

fn said(rows: &[TranscriptItem], text: &str) -> bool {
    rows.iter().any(|r| matches!(r, TranscriptItem::Notice(n) if n.text == text))
}

fn compacting(lab: &Lab) {
    let a = card(lab);
    assert_eq!((a.column, a.live.line.as_deref(), a.live.last_event_at), (Column::Running, Some("Compacting…"), None));
    let omp = a.omp.unwrap();
    let run = omp.compaction.unwrap();
    assert!(run.cancel && !run.auto && !run.background, "{run:?}");
    assert_eq!(omp.turn_started_at, Some(run.since));
}

fn over(lab: &Lab) {
    let a = card(lab);
    assert_eq!((a.column, a.omp.unwrap().compaction), (Column::Review, None));
}

/// A bridge before 2.12.0 answers `compact` once omp is done, and says nothing before.
#[tokio::test]
async fn an_older_bridge_answers_at_the_end_and_the_session_compacts_until_then() {
    let mut lab = Lab::new("compact-older", &[user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")]).await;
    let asked = call(&lab, HostMethod::AgentCompact(params(Some("the API"))));
    let req = lab.ext.recv_req().await;
    assert_eq!((req["op"].as_str(), req["params"]["instructions"].as_str()), (Some("compact"), Some("the API")));
    assert_eq!(asked.await.unwrap().unwrap(), json!({ "running": true }), "omp did not refuse");
    // The state such a bridge reports every now and then says nothing of it.
    lab.ext.state_titled(&lab.sid.clone(), "Login").await;
    ages().await;
    compacting(&lab);
    assert_eq!(call(&lab, HostMethod::AgentCompact(params(None))).await.unwrap().unwrap_err().code, "busy");

    // omp's Esc: such a bridge has omp's abort for it.
    let stop = call(&lab, cancel());
    let abort = lab.ext.recv_req().await;
    assert_eq!(abort["op"], "abort");
    lab.ext.ok(&abort, json!({})).await;
    stop.await.unwrap().unwrap();
    compacting(&lab);
    lab.ext.send(json!({ "t": "res", "id": req["id"], "ok": false, "error": { "code": "omp_error", "message": "Compaction cancelled" } })).await;
    lab.shows("how it ended", |rows| said(rows, "Compaction cancelled")).await;
    over(&lab);
    assert_eq!(call(&lab, cancel()).await.unwrap().unwrap_err().code, "not_found");

    // It can't tell why omp ended one without a summary: the session says that much, not nothing.
    let asked = call(&lab, HostMethod::AgentCompact(params(None)));
    let req = lab.ext.recv_req().await;
    ages().await;
    assert_eq!(asked.await.unwrap().unwrap(), json!({ "running": true }));
    lab.ext.send(json!({ "t": "res", "id": req["id"], "ok": false, "error": { "code": "nothing_to_compact", "message": "Nothing to compact" } })).await;
    lab.shows("that it ended", |rows| said(rows, "omp ended the compaction without a summary. Its terminal says why.")).await;
    over(&lab);
}

/// omp's reason not to compact is the request's answer, not a compaction that failed.
#[tokio::test]
async fn omps_reason_not_to_begin_answers_the_request() {
    let mut lab = Lab::new("compact-refused", &[user(FIRST, "hi"), says(FIRST + 10, "Hi.")]).await;
    let asked = call(&lab, HostMethod::AgentCompact(params(None)));
    let req = lab.ext.recv_req().await;
    lab.ext.send(json!({ "t": "res", "id": req["id"], "ok": false, "error": { "code": "nothing_to_compact", "message": "Nothing to compact (session too small)" } })).await;
    assert_eq!(asked.await.unwrap().unwrap_err().message, "Nothing to compact (session too small)");
    over(&lab);
}

/// A bridge ≥ 2.12.0 answers once omp is at it; its state and its feed say the rest, of a compaction
/// begun in the terminal just the same.
#[tokio::test]
async fn a_newer_bridge_tells_of_it_from_the_start_to_the_end() {
    let talk = [user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")];
    let mut lab = Lab::new("compact-newer", &talk).await;
    lab.ext = FakeExt::connect(&lab.ctx.bridge).await;
    lab.connect_as("2.12.0", json!({ "live": 1, "dialogs": true, "prompt": true, "compaction": true }), &talk).await;
    let asked = call(&lab, HostMethod::AgentCompact(params(None)));
    let req = lab.ext.recv_req().await;
    lab.ext.ok(&req, json!({ "running": true })).await;
    assert_eq!(asked.await.unwrap().unwrap(), json!({ "running": true }));
    let state = |run: Value| {
        json!({ "t": "event", "event": "state", "sessionId": lab.sid, "data": { "fast": false, "mode": "normal", "idle": true,
            "queue": { "steering": [], "followUp": [] }, "attached": false, "compaction": run } })
    };
    let (began, ended) = (state(json!({ "since": FIRST + 20, "auto": false, "background": false })), state(Value::Null));
    lab.ext.send(began).await;
    lab.live(json!({ "type": "manual_compaction_start" })).await;
    let told = async {
        while card(&lab).omp.unwrap().compaction.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), told).await.expect("the state says so");
    ages().await;
    compacting(&lab);
    assert_eq!(call(&lab, HostMethod::AgentHandoff(params(None))).await.unwrap().unwrap_err().code, "busy");

    let stop = call(&lab, cancel());
    let req = lab.ext.recv_req().await;
    assert_eq!(req["op"], "compactCancel");
    lab.ext.ok(&req, json!({})).await;
    stop.await.unwrap().unwrap();
    lab.ext.send(ended).await;
    lab.live(json!({ "type": "manual_compaction_end", "aborted": true, "errorMessage": "Compaction cancelled" })).await;
    lab.shows("how it ended", |rows| said(rows, "Compaction cancelled")).await;
    over(&lab);
}
