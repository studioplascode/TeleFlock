//! Agent tools against a board with two omp agents (ana, bob) whose bridges are scripted
//! extensions: the bridge's call path (`welcome` offers it, a call reaches the server with its
//! session, its `ret` goes back), and [`AgentTools::answer`]: reads run, actions ask, "Allow once"
//! and "Allow for this session", off, deny, a message delivered through bob's bridge, and what the
//! activity feed and the apps get.

use std::time::Duration;

use serde_json::{json, Value};
use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, Snapshot};
use tf_proto::host::ServerMsg;
use tf_proto::model::ActivityKind;
use tf_proto::{AgentToolMode, AgentToolsSetParams, ClientInfo};
use tokio_util::sync::CancellationToken;

use super::policy::Approve;
use super::*;
use crate::bridge::fake::{handle, FakeExt};
use crate::clients::ClientHandle;
use crate::state::StateHandle;

const ANA: &str = "term_ana";
const BOB: &str = "term_bob";
const ANA_SID: &str = "s-ana";
const BOB_SID: &str = "s-bob";

struct Lab {
    tools: AgentTools,
    state: StateHandle,
    ana: Caller,
    bob_ext: FakeExt,
    _ana_ext: FakeExt,
    app: ClientHandle,
    _dirs: (tempfile::TempDir, std::path::PathBuf),
}

fn herdr_agent(id: &str, name: &str, pane: &str, sid: &str) -> AgentInfo {
    let session = AgentSession { kind: AgentSessionKind::Id, value: sid.into(), ..Default::default() };
    AgentInfo {
        pane_id: pane.into(),
        terminal_id: id.into(),
        workspace_id: "w1".into(),
        tab_id: "w1:t1".into(),
        name: Some(name.into()),
        agent: Some("omp".into()),
        agent_session: Some(session),
        cwd: Some("/w".into()),
        ..Default::default()
    }
}

impl Lab {
    async fn new() -> Lab {
        let (bridge, bridge_dir) = handle();
        let td = tempfile::tempdir().unwrap();
        let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
        let stopped = CancellationToken::new();
        stopped.cancel();
        let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
        let state = StateHandle::new("lab", persist, omp.clone(), bridge.clone());
        let caps = json!({ "live": 1, "agentTools": true });
        let mut ana_ext = FakeExt::connect(&bridge).await;
        ana_ext.hello_caps(4001, ANA_SID, "2.9.0", Some(caps.clone())).await;
        let mut bob_ext = FakeExt::connect(&bridge).await;
        bob_ext.hello_caps(4002, BOB_SID, "2.9.0", Some(caps)).await;
        let agents = vec![herdr_agent(ANA, "ana", "w1:p1", ANA_SID), herdr_agent(BOB, "bob", "w1:p2", BOB_SID)];
        state.rebuild_with(Some(Snapshot { agents, ..Default::default() }));
        let ctx = Ctx::for_test("lab", td.path(), state.clone(), omp, bridge.clone()).await;
        let info = ClientInfo { app: "test".into(), version: "0.9.8".into(), platform: "linux".into(), device: "Desk".into(), features: None };
        let app = ClientHandle::new("app".into(), info);
        state.attach_client(&app);
        let ana = Caller { ctx, agent: state.agent(ANA).expect("ana on the board"), session: ANA_SID.into(), sub: None };
        let tools = AgentTools::open(td.path());
        Lab { tools, state, ana, bob_ext, _ana_ext: ana_ext, app, _dirs: (td, bridge_dir) }
    }

    async fn call(&self, method: &str, params: Value, approve: Option<Approve>) -> Result<Value, Value> {
        self.tools.answer(&self.ana, method, &params, approve).await
    }

    fn activity(&self) -> Vec<(ActivityKind, String, String)> {
        let (events, _) = self.state.activity_page(None, 50, Some(ANA));
        events.into_iter().rev().map(|e| (e.kind, e.title, e.detail.unwrap_or_default())).collect()
    }

    /// The notifications the app got since the last call.
    fn notifications(&self) -> Vec<(String, String)> {
        let mut lines = Vec::new();
        self.app.take_batch(&mut lines);
        lines
            .iter()
            .filter_map(|l| match serde_json::from_str::<ServerMsg>(l) {
                Ok(ServerMsg::Notify { notification, .. }) => Some((notification.title, notification.body)),
                _ => None,
            })
            .collect()
    }
}

fn code(e: &Value) -> &str {
    e["code"].as_str().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_run_without_asking_and_name_the_caller() {
    let lab = Lab::new().await;
    let board = lab.call("agents", json!({}), None).await.unwrap();
    let text = board["text"].as_str().unwrap();
    assert!(text.contains("- ana (you) ["), "{text}");
    assert!(text.contains("- bob ["), "{text}");
    assert_eq!(board["details"]["agents"].as_array().unwrap().len(), 2);
    let bob = lab.call("agents", json!({ "agent": "BOB" }), None).await.unwrap();
    assert!(bob["text"].as_str().unwrap().starts_with(&format!("bob (id {BOB})")), "{bob}");
    let missing = lab.call("agents", json!({ "agent": "carol" }), None).await.unwrap_err();
    assert_eq!(code(&missing), "not_found");
    assert!(missing["hint"].as_str().unwrap().contains("ana, bob"), "the hint names the agents: {missing}");
    let activity = lab.call("activity", json!({ "limit": 5 }), None).await.unwrap();
    assert!(activity["text"].as_str().unwrap().starts_with("Nothing in the activity feed") || activity["details"]["events"].is_array());
    assert!(lab.activity().is_empty(), "reads leave nothing in the activity feed");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_action_asks_then_runs_once_allowed() {
    let lab = Lab::new().await;
    let asked = lab.call("notify", json!({ "message": "Build is green", "title": "CI" }), None).await.unwrap_err();
    assert_eq!(code(&asked), "approval_required");
    assert_eq!(asked["ask"], json!({ "question": "Allow ana to notify your devices: “CI” — “Build is green”?", "group": "notify" }));
    assert!(lab.notifications().is_empty(), "nothing went out before the user answered");

    let done = lab.call("notify", json!({ "message": "Build is green", "title": "CI" }), Some(Approve::Once)).await.unwrap();
    assert!(done["text"].as_str().unwrap().contains("“CI”"), "{done}");
    assert_eq!(lab.notifications(), [("CI".to_string(), "Build is green".to_string())]);
    let (kind, title, detail) = lab.activity().pop().unwrap();
    assert_eq!((kind, title.as_str()), (ActivityKind::Prompted, "Notified you: CI"));
    assert!(detail.ends_with("teleflock_notify · you allowed it once"), "{detail}");

    // Once was once: the next call asks again.
    let again = lab.call("notify", json!({ "message": "Deployed" }), None).await.unwrap_err();
    assert_eq!(code(&again), "approval_required");
    assert_eq!(again["ask"]["question"], "Allow ana to notify your devices: “Deployed”?");
}

#[tokio::test(flavor = "multi_thread")]
async fn allow_for_this_session_covers_the_group_for_that_agent_only() {
    let mut lab = Lab::new().await;
    lab.call("notify", json!({ "message": "one" }), Some(Approve::Session)).await.unwrap();
    lab.call("notify", json!({ "message": "two" }), None).await.expect("the grant covers later calls");
    assert_eq!(lab.notifications().len(), 2);
    let msg = lab.call("message", json!({ "agent": "bob", "text": "hi" }), None).await.unwrap_err();
    assert_eq!(code(&msg), "approval_required", "another group still asks");
    // A subagent of the same session has its own grants.
    lab.ana.sub = Some(("sub-7".into(), "Explorer".into()));
    let sub = lab.call("notify", json!({ "message": "three" }), None).await.unwrap_err();
    assert_eq!(sub["ask"]["question"], "Allow ana's subagent Explorer to notify your devices: “three”?");
}

#[tokio::test(flavor = "multi_thread")]
async fn off_refuses_and_a_denial_is_logged() {
    let lab = Lab::new().await;
    let set = AgentToolsSetParams { notify: Some(AgentToolMode::Off), read: None, dispatch: None, message: None, automations: None };
    lab.tools.policy.set(&set).unwrap();
    // Off wins over whatever the user answered (a question asked before it was turned off).
    let off = lab.call("notify", json!({ "message": "hello" }), Some(Approve::Once)).await.unwrap_err();
    assert_eq!(code(&off), "off");
    assert!(off["message"].as_str().unwrap().starts_with("Notifying the user is turned off"), "{off}");
    let denied = lab.call("message", json!({ "agent": "bob", "text": "rebase please" }), Some(Approve::Deny)).await.unwrap_err();
    assert_eq!(code(&denied), "denied");
    let log: Vec<(ActivityKind, String)> = lab.activity().into_iter().map(|(k, t, _)| (k, t)).collect();
    assert_eq!(log, [(ActivityKind::Denied, "Refused: notify you: “ana: hello”".to_string()), (ActivityKind::Denied, "Denied: message bob: “rebase please”".to_string())]);
    assert!(lab.notifications().is_empty());
    // Reads off: the board too.
    lab.tools.policy.set(&AgentToolsSetParams { read: Some(AgentToolMode::Off), ..set }).unwrap();
    assert_eq!(code(&lab.call("agents", json!({}), None).await.unwrap_err()), "off");
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_calls_fail_before_anyone_is_asked() {
    let lab = Lab::new().await;
    for (method, params, want) in [
        ("message", json!({ "agent": "bob" }), "invalid_params"),
        ("message", json!({ "agent": "ana", "text": "me?" }), "invalid_params"),
        ("message", json!({ "agent": "nobody", "text": "hi" }), "not_found"),
        ("dispatch", json!({ "task": "x", "place": "moon" }), "invalid_params"),
        ("dispatch", json!({ "task": "x", "name": "Bad Name" }), "invalid_params"),
        ("usage", json!({ "period": "fortnight" }), "invalid_params"),
        ("agents", json!({ "state": "sleeping" }), "invalid_params"),
        ("teleport", json!({}), "unknown_method"),
    ] {
        let e = lab.call(method, params.clone(), None).await.unwrap_err();
        assert_eq!(code(&e), want, "{method} {params}: {e}");
    }
    assert!(lab.activity().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_reaches_the_other_agent_through_its_bridge_and_names_the_sender() {
    let mut lab = Lab::new().await;
    let set = AgentToolsSetParams { message: Some(AgentToolMode::Allow), read: None, dispatch: None, automations: None, notify: None };
    lab.tools.policy.set(&set).unwrap();
    let params = json!({ "agent": "bob", "text": "Please rebase on main." });
    let Lab { tools, ana, bob_ext, .. } = &mut lab;
    let fut = tools.answer(ana, "message", &params, None);
    let serve = async {
        let req = bob_ext.recv_req().await;
        bob_ext.ok(&req, json!({ "steering": [], "followUp": [] })).await;
        req
    };
    let (reply, req) = tokio::join!(fut, serve);
    let reply = reply.unwrap();
    let text = req["params"]["text"].as_str().unwrap();
    assert!(text.starts_with("[Message from agent ana through TeleFlock. To answer, use teleflock_message ana.]"), "{text}");
    assert!(text.ends_with("Please rebase on main."), "{text}");
    assert!(reply["text"].as_str().unwrap().starts_with("Sent to bob:"), "{reply}");
    let (kind, title, detail) = lab.activity().pop().unwrap();
    assert_eq!((kind, title.as_str()), (ActivityKind::Prompted, "Messaged bob: Please rebase on main."));
    assert!(detail.ends_with("teleflock_message · allowed on this host"), "{detail}");
    assert!(lab.notifications().is_empty(), "messages do not notify");
}

/// The call path in `crate::bridge`: offered in `welcome` only while something serves it; a call
/// carries its connection's session, the agent and the user's answer; `ret` goes back on it.
#[tokio::test(flavor = "multi_thread")]
async fn the_bridge_offers_calls_routes_them_and_answers() {
    let (bridge, _dir) = handle();
    let hello = |sid: &str| json!({ "t": "hello", "v": 2, "reason": "connect", "pid": 77, "sessionId": sid, "cwd": "/w", "bridgeVersion": "2.9.0", "tui": true, "caps": { "live": 1, "agentTools": true } });

    // No server yet: the welcome offers nothing and a call is refused.
    let mut ext = FakeExt::connect(&bridge).await;
    ext.send(json!({ "t": "call", "id": 1, "method": "agents", "params": {} })).await;
    let early = ext.recv().await;
    assert_eq!((early["t"].as_str(), early["id"].as_u64(), early["error"]["code"].as_str()), (Some("ret"), Some(1), Some("not_ready")));
    ext.send(hello("s1")).await;
    let welcome = ext.recv().await;
    assert!(welcome["caps"].get("agentTools").is_none(), "{welcome}");
    ext.send(json!({ "t": "call", "id": 2, "method": "agents", "params": {} })).await;
    assert_eq!(ext.recv().await["error"]["code"], "unsupported");

    let mut calls = bridge.serve_calls();
    let mut ext = FakeExt::connect(&bridge).await;
    ext.send(hello("s2")).await;
    assert_eq!(ext.recv().await["caps"]["agentTools"], json!(crate::bridge::AGENT_TOOLS));
    ext.send(json!({ "t": "call", "id": "c9", "method": "notify", "params": { "message": "x" }, "agent": { "kind": "sub", "id": "7", "name": "Explorer" }, "approve": "once" })).await;
    let call = tokio::time::timeout(Duration::from_secs(5), calls.recv()).await.unwrap().unwrap();
    assert_eq!((call.session.session_id.as_str(), call.method.as_str(), call.params.clone(), call.approve.as_deref()), ("s2", "notify", json!({ "message": "x" }), Some("once")));
    assert_eq!(call.agent, Some(json!({ "kind": "sub", "id": "7", "name": "Explorer" })));
    bridge.answer(call.conn, &call.id, Ok(json!({ "text": "done" })));
    assert_eq!(ext.recv().await, json!({ "t": "ret", "id": "c9", "ok": true, "result": { "text": "done" } }));
    bridge.answer(call.conn, &call.id, Err(json!({ "code": "denied", "message": "no" })));
    assert_eq!(ext.recv().await, json!({ "t": "ret", "id": "c9", "ok": false, "error": { "code": "denied", "message": "no" } }));
}
