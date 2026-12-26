//! `agent.undoMessage` (architecture §3.5 "Undo"): the newest message sent to an agent, taken back.
//!
//! TeleFlock's bridge does it in omp (`undoMessage`, docs/bridge-protocol.md "Bridge 2.11.0"): what
//! runs stops, the session steps back to right before the message, and a turn it steered goes on
//! without it. Around that, hostd
//! * asks first when the agent did something since that stays ([`ran`]);
//! * drops what would act on the message: an auto-resume, a restart plan, messages a reload holds,
//!   suggested replies and follow-ups of its turn, notifications about it;
//! * holds the agent's card still meanwhile, and puts it back where it was (`state::undo`).

use std::collections::HashSet;
use std::time::Duration;

use tf_collab::replica::is_session_internal;
use tf_proto::model::{ActivityKind, HerdrState};
use tf_proto::session::{ToolStatus, ToolView, TranscriptItem};
use tf_proto::{ApiError, ArchiveParams, ImageRef, Millis, UndoMessageParams, UndoOutcome, UndoRan, UndoResult};
use tokio::time::Instant;
use tracing::{debug, info};

use super::agent::{archive, bridge_err, bridge_sid, needs_bridge, not_shared, omp_agent};
use super::Ctx;
use crate::bridge::BridgeError;
use crate::clients::ClientHandle;
use crate::omp::OmpSession;
use crate::state::undo::{Back, UndoHold, Undone};
use crate::util::{clip, now_ms};

/// Tools that change nothing outside the conversation (beside the ones that only read,
/// [`crate::restart::decide::reads_only`]).
const WITHIN: &[&str] = &["todo", "ask", "present", "present_pull_requests", "request_secret", "use_user_browser", "checkpoint", "rewind"];
/// The transcript follows the bridge's step back within a moment (it reads the session file again).
const ROW_GONE_WITHIN: Duration = Duration::from_secs(5);
/// So does herdr's word on whether the agent works.
const SETTLED_WITHIN: Duration = Duration::from_secs(4);
const LOOK_EVERY: Duration = Duration::from_millis(50);

/// The message as the transcript has it, and what the agent did since.
struct Sent {
    at: Millis,
    /// Absent for a skill the user ran: its row holds the skill's words, not theirs.
    text: Option<String>,
    images: Vec<ImageRef>,
    ran: UndoRan,
    /// When the agent began to act on it.
    acted_at: Option<Millis>,
}

/// Message `id` of the session; `None`: the transcript has no such row (any more).
fn sent(session: &OmpSession, id: &str, agent: &str) -> Result<Option<Sent>, ApiError> {
    let st = session.lock();
    let Some(TranscriptItem::User(u)) = st.replica.item(id) else { return Ok(None) };
    match st.replica.last_sent() {
        Some(last) if last.id == u.id => {}
        Some(_) => return Err(ApiError::new("conflict", format!("a newer message was sent to {agent} since; take that one back first"))),
        None => return Err(ApiError::new("conflict", "omp has summed up the conversation since, and the message is part of the summary")),
    }
    if st.undo_point(now_ms()).is_none() {
        return Err(ApiError::new("conflict", format!("a newer message is on its way to {agent}")).with_hint("Try again in a moment").retryable());
    }
    Ok(Some(Sent {
        at: u.at,
        text: (!u.synthetic).then(|| u.text.clone()),
        images: u.images.clone(),
        ran: ran(st.replica.rows_after(id)),
        acted_at: st.replica.rows_after(id).find_map(|r| match r {
            TranscriptItem::Assistant(i) => Some(i.at),
            TranscriptItem::Thinking(i) => Some(i.at),
            TranscriptItem::Tool(i) if i.user_run.is_none() => Some(i.at),
            _ => None,
        }),
    }))
}

/// What the agent did in `rows` that stays when they leave the transcript.
fn ran<'a>(rows: impl Iterator<Item = &'a TranscriptItem>) -> UndoRan {
    let mut ran = UndoRan::default();
    let mut files: HashSet<&str> = HashSet::new();
    for row in rows {
        let TranscriptItem::Tool(t) = row else { continue };
        // The user's own `!` runs are not the agent's, and a call that never ran did nothing.
        if t.user_run.is_some() || matches!(t.status, ToolStatus::Pending | ToolStatus::Denied) {
            continue;
        }
        match &t.view {
            Some(ToolView::Diff(d)) if t.status != ToolStatus::Error => {
                files.extend(d.files.iter().map(|f| f.path.as_str()).filter(|p| !is_session_internal(p)));
            }
            Some(ToolView::Diff(_)) => {}
            Some(ToolView::Task(v)) if t.tool == "task" => ran.subagents += v.agents.len().max(1) as u32,
            // omp watched the run: it only read files.
            Some(ToolView::Bash(b)) if b.access.as_deref() == Some("read") => {}
            _ if matches!(t.tool.as_str(), "bash" | "eval") => ran.commands += 1,
            _ if crate::restart::decide::reads_only(&t.tool, t.args.get("action").and_then(|a| a.as_str())) || WITHIN.contains(&t.tool.as_str()) => {}
            _ => ran.tools += 1,
        }
    }
    ran.files = files.len() as u32;
    ran
}

fn nothing(ran: &UndoRan) -> bool {
    ran.commands + ran.files + ran.subagents + ran.tools == 0
}

fn answer(outcome: UndoOutcome) -> UndoResult {
    UndoResult { outcome, ran: None, text: None, images: Vec::new(), resumed: false }
}

pub async fn undo(ctx: &Ctx, p: UndoMessageParams, client: &ClientHandle) -> Result<UndoResult, ApiError> {
    let a = omp_agent(ctx, &p.agent_id)?;
    if ctx.state.restarting(&p.agent_id) {
        return Err(ApiError::new("busy", format!("{} is restarting onto a newer omp", a.name)).with_hint("Try again once it is back").retryable());
    }
    let sid = bridge_sid(ctx, &p.agent_id).ok_or_else(|| needs_bridge("Taking a message back"))?;
    let session = ctx.omp.session(&sid).ok_or_else(not_shared)?;
    // One at a time, until its card moves on: a second tap, on this device or another, waits and
    // finds the message gone.
    let one = session.undoing.clone().lock_owned().await;
    let Some(mut msg) = sent(&session, &p.message_id, &a.name)? else { return Ok(answer(UndoOutcome::Gone)) };
    if !p.confirmed && !nothing(&msg.ran) {
        msg.ran.background = background(ctx, &sid, msg.acted_at).await;
        return Ok(UndoResult { ran: Some(msg.ran), ..answer(UndoOutcome::Confirm) });
    }

    let device = client.info().device.clone();
    info!(agent = %p.agent_id, %device, sent_at = msg.at, "taking a message back");
    crate::limit_resume::intervened(ctx, &p.agent_id, "a message was taken back");
    crate::restart::intervened(ctx, &p.agent_id);
    crate::ops::mcp::reload::drop_held(ctx, &p.agent_id, "a message was taken back");
    let hold = ctx.state.undo_began(&p.agent_id);
    let done = match ctx.bridge.undo_message(&sid, msg.at).await {
        Ok(done) => done,
        // Someone took it back in the terminal.
        Err(BridgeError::Rejected { code, .. }) if code == "not_found" => return Ok(answer(UndoOutcome::Gone)),
        Err(e) => return Err(bridge_err(e)),
    };
    let undone_at = now_ms();
    session.lock().sent_at = None;
    let gone = wait_until(ROW_GONE_WITHIN, || session.lock().replica.item(&p.message_id).is_none()).await;
    if !gone {
        debug!(agent = %p.agent_id, session = %sid, "the transcript still shows the message taken back");
    }
    let last_row_at = session.lock().replica.last_turn_row_at().filter(|at| *at < msg.at);
    if let Some(r) = ctx.state.replies() {
        r.undone(&p.agent_id, &session, msg.at, !done.resumed, now_ms());
    }
    ctx.notify.read_since(&ctx.herdr_session, &p.agent_id, msg.at, &device);
    let next = if done.resumed { "it goes on without it" } else { "it is back where it was" };
    ctx.state.record_activity(&p.agent_id, ActivityKind::Stopped, format!("Message removed, {next}"), msg.text.as_deref().map(|t| clip(t, 120)));
    let (ctx, agent_id) = (ctx.arc(), p.agent_id);
    let undone = Undone { sent_at: msg.at, at: undone_at, resumed: done.resumed, last_row_at, last_sent_at: None };
    // The answer goes out now; the card moves on once herdr has caught up.
    tokio::spawn(async move {
        settle(&ctx, &session, &agent_id, hold, undone).await;
        drop(one);
    });
    Ok(UndoResult { text: msg.text, images: msg.images, resumed: done.resumed, ..answer(UndoOutcome::Removed) })
}

/// Background commands the agent started since `acted_at` that still run: they stop with the message.
async fn background(ctx: &Ctx, sid: &str, acted_at: Option<Millis>) -> u32 {
    let Some(since) = acted_at.filter(|_| ctx.bridge.by_session(sid).is_some_and(|b| b.caps.jobs)) else { return 0 };
    match super::jobs::list(&ctx.bridge, sid, &[], false).await {
        Ok(v) => v.jobs.iter().filter(|j| j.owner_id.is_none() && j.kind != "task" && j.status == tf_proto::JobStatus::Running && j.started_at >= since).count() as u32,
        Err(e) => {
            debug!(session = sid, "background jobs since the message: {}", e.message);
            0
        }
    }
}

async fn wait_until(within: Duration, mut done: impl FnMut() -> bool) -> bool {
    let until = Instant::now() + within;
    while !done() {
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
    true
}

/// Lets go of the agent's card once herdr says what omp does now, or the next turn began, and marks
/// an agent done again that the message had taken out of Done.
async fn settle(ctx: &Ctx, session: &OmpSession, agent_id: &str, hold: UndoHold, undone: Undone) {
    let mut began = false;
    wait_until(SETTLED_WITHIN, || {
        let works = matches!(ctx.state.herdr_state(agent_id), Some(HerdrState::Working | HerdrState::Blocked));
        let waits = ctx.bridge.by_session(&session.session_id).is_some_and(|b| b.jobs.is_some_and(|j| j.waiting));
        let turn = session.lock().replica.turn_started_at();
        began |= turn.is_some();
        match turn {
            Some(at) => if undone.resumed { works } else { at >= undone.at },
            None => if undone.resumed { began } else { !works || waits },
        }
    })
    .await;
    let last_sent_at = session.lock().replica.last_sent().map(|u| u.at);
    if ctx.state.undo_ended(hold, Undone { last_sent_at, ..undone }) == Back::Parked {
        let done = ArchiveParams { agent_id: agent_id.to_string(), archived: true, close: Some(true) };
        if let Err(e) = archive(ctx, done).await {
            debug!(agent = agent_id, "could not mark it done again: {}", e.message);
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tf_proto::session::{BashView, DiffView, FileDiff, FileStatus, ToolItem, UserRun};

    use super::*;

    fn tool(name: &str, status: ToolStatus, view: Option<ToolView>) -> TranscriptItem {
        TranscriptItem::Tool(ToolItem {
            id: format!("t:{name}"),
            at: 1,
            call_id: name.into(),
            tool: name.into(),
            title: name.into(),
            intent: None,
            args: json!({}),
            status,
            duration_ms: None,
            output: None,
            truncated: false,
            view,
            error: None,
            artifact: None,
            user_run: None,
            mcp: None,
            label: None,
            jobs: None,
            setting: None,
        })
    }

    fn bash(status: ToolStatus, access: Option<&str>) -> TranscriptItem {
        let view = BashView { command: "make".into(), cwd: None, output: String::new(), exit_code: None, background: false, timed_out: false, script: None, timeout_s: None, tool_commands: None, access: access.map(str::to_owned), job: None };
        tool("bash", status, Some(ToolView::Bash(view)))
    }

    fn edit(status: ToolStatus, paths: &[&str]) -> TranscriptItem {
        let file = |p: &&str| FileDiff { path: p.to_string(), patch: String::new(), added: 1, removed: 0, status: FileStatus::Modified, lang: None, omitted: None };
        tool("edit", status, Some(ToolView::Diff(DiffView { files: paths.iter().map(file).collect() })))
    }

    #[test]
    fn only_what_stays_is_asked_about() {
        use ToolStatus::*;
        // Reading, planning, a call that never ran, a refused edit, the agent's own notes: nothing stays.
        let mut lsp = tool("lsp", Ok, None);
        if let TranscriptItem::Tool(t) = &mut lsp {
            t.args = json!({ "action": "hover" });
        }
        let mut own = bash(Ok, None);
        if let TranscriptItem::Tool(t) = &mut own {
            t.user_run = Some(UserRun { python: false, excluded: false });
        }
        let harmless = [tool("read", Ok, None), tool("todo", Ok, None), lsp, bash(Ok, Some("read")), bash(Pending, None), edit(Error, &["src/a.rs"]), edit(Ok, &["local://PLAN.md"]), own];
        assert!(nothing(&ran(harmless.iter())), "{:?}", ran(harmless.iter()));

        // A command cut off or failed may have done something; a file counts once.
        let rows = [bash(Ok, Some("write")), bash(Aborted, None), bash(Error, None), edit(Ok, &["src/a.rs", "src/b.rs"]), edit(Ok, &["src/a.rs"]), tool("mcp__github_create_issue", Ok, None)];
        assert_eq!(ran(rows.iter()), UndoRan { commands: 3, files: 2, subagents: 0, tools: 1, background: 0 });
    }
}

/// The whole op against a scripted bridge serving ana's session.
#[cfg(all(test, unix))]
pub(crate) mod op_tests {
    use std::sync::Arc;

    use serde_json::{json, Value};
    use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, AgentStatus, Snapshot};
    use tf_proto::model::Column;
    use tf_proto::{ClientInfo, HostMethod};

    use super::*;
    use crate::bridge::fake::{handle, FakeExt};

    pub(crate) const ANA: &str = "term_ana";
    /// When her messages were sent.
    pub(crate) const FIRST: Millis = 1_797_840_000_000;
    const SECOND: Millis = FIRST + 60_000;

    /// ana, whose session a scripted bridge serves.
    pub(crate) struct Lab {
        pub(crate) ctx: Arc<Ctx>,
        pub(crate) ext: FakeExt,
        pub(crate) client: ClientHandle,
        pub(crate) sid: String,
        seq: u64,
        running: tokio_util::sync::CancellationToken,
        bridge_dir: std::path::PathBuf,
        _td: tempfile::TempDir,
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            self.running.cancel();
            let _ = std::fs::remove_dir_all(&self.bridge_dir);
        }
    }

    pub(crate) fn user(at: Millis, text: &str) -> Value {
        json!({ "role": "user", "content": [{ "type": "text", "text": text }], "timestamp": at })
    }

    pub(crate) fn says(at: Millis, text: &str) -> Value {
        json!({ "role": "assistant", "content": [{ "type": "text", "text": text }], "provider": "mock", "model": "m", "timestamp": at, "stopReason": "stop" })
    }

    fn calls_bash(at: Millis, command: &str) -> [Value; 2] {
        let call = json!({ "type": "toolCall", "id": "c1", "name": "bash", "arguments": { "command": command } });
        [
            json!({ "role": "assistant", "content": [call], "provider": "mock", "model": "m", "timestamp": at, "stopReason": "toolUse" }),
            json!({ "role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{ "type": "text", "text": "ok" }], "details": {}, "isError": false, "timestamp": at + 1 }),
        ]
    }

    impl Lab {
        /// ana rests; her session's conversation is `messages`.
        pub(crate) async fn new(sid: &str, messages: &[Value]) -> Lab {
            let sid = format!("{sid}-{}", std::process::id());
            let (bridge, bridge_dir) = handle();
            let td = tempfile::tempdir().unwrap();
            let registry_dir = td.path().join("collab-hosts");
            std::fs::create_dir_all(&registry_dir).unwrap();
            let registry = tf_collab::Registry::with_dir(registry_dir).omp_bin("/nonexistent/omp");
            let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
            let running = tokio_util::sync::CancellationToken::new();
            let omp = crate::omp::OmpHandle::start_with(0, persist.clone(), running.clone(), bridge.clone(), registry).await;
            let state = crate::state::StateHandle::new("lab", persist, omp.clone(), bridge.clone());
            let ext = FakeExt::connect(&bridge).await;
            let ctx = Ctx::for_test("lab", td.path(), state, omp, bridge).await;
            let info = ClientInfo { app: "teleflock-android".into(), version: "0.10.1".into(), platform: "android".into(), device: "Pixel".into(), features: None };
            let mut lab = Lab { ctx, ext, client: ClientHandle::new("c1".into(), info), sid, seq: 0, running, bridge_dir, _td: td };
            lab.connect(messages).await;
            let agent = AgentInfo {
                pane_id: "w1:p1".into(),
                terminal_id: ANA.into(),
                workspace_id: "w1".into(),
                tab_id: "w1:t1".into(),
                name: Some("ana".into()),
                agent: Some("omp".into()),
                agent_status: AgentStatus::Idle,
                agent_session: Some(AgentSession { kind: AgentSessionKind::Id, value: lab.sid.clone(), ..Default::default() }),
                cwd: Some("/w".into()),
                ..Default::default()
            };
            lab.ctx.state.rebuild_with(Some(Snapshot { agents: vec![agent], ..Default::default() }));
            lab
        }

        pub(crate) async fn connect(&mut self, messages: &[Value]) {
            self.connect_as("2.11.0", json!({ "live": 1, "dialogs": true, "prompt": true, "undoMessage": true }), messages).await;
        }

        pub(crate) async fn connect_as(&mut self, bridge_version: &str, caps: Value, messages: &[Value]) {
            self.ext
                .send(json!({
                    "t": "hello", "v": 2, "reason": "connect", "pid": std::process::id(), "sessionId": self.sid,
                    "sessionFile": format!("/tmp/{}.jsonl", self.sid), "cwd": "/w", "ompVersion": "19.8.14", "bridgeVersion": bridge_version, "tui": true,
                    "caps": caps,
                    "state": { "fast": false, "mode": "normal", "idle": true, "queue": { "steering": [], "followUp": [] }, "attached": false },
                }))
                .await;
            // hostd's feed can ask before the hello's `welcome` arrives.
            let (mut welcome, mut subscribe) = (false, None);
            while !welcome || subscribe.is_none() {
                let line = self.ext.recv().await;
                match line["t"].as_str() {
                    Some("welcome") => welcome = true,
                    Some("req") => subscribe = Some(line),
                    _ => {}
                }
            }
            self.conversation(messages).await;
            self.ext.ok(&subscribe.unwrap(), json!({})).await;
            self.shows("the conversation", |rows| !rows.is_empty()).await;
        }

        /// The session's file is not written yet: the feed starts over with its entries inline.
        async fn conversation(&mut self, messages: &[Value]) {
            self.seq += 1;
            let entry = |i: usize, m: &Value| {
                let parent = i.checked_sub(1).map(|p| format!("e{p}"));
                json!({ "t": "entry", "entry": { "type": "message", "id": format!("e{i}"), "parentId": parent, "timestamp": "2026-12-22T10:00:00.000Z", "message": m } })
            };
            let mut frames: Vec<Value> = messages.iter().enumerate().map(|(i, m)| entry(i, m)).collect();
            let leaf = messages.len().checked_sub(1).map(|i| format!("e{i}"));
            frames.push(json!({ "t": "state", "state": { "isStreaming": false, "queuedMessageCount": 0, "cwd": "/w", "participants": [] } }));
            frames.push(json!({ "t": "agents", "agents": [{ "id": "Main", "displayName": "main", "kind": "main", "status": "idle" }] }));
            self.ext.send(json!({ "t": "resync", "seq": self.seq, "sessionId": self.sid, "leafId": leaf, "lastEntryId": null, "live": { "streaming": false, "frames": frames } })).await;
        }

        /// An event of omp's session, as the bridge's live feed carries it.
        pub(crate) async fn live(&mut self, event: Value) {
            self.seq += 1;
            self.ext.send(json!({ "t": "live", "seq": self.seq, "f": { "t": "event", "event": event } })).await;
        }

        pub(crate) async fn shows(&self, what: &str, want: impl Fn(&[TranscriptItem]) -> bool) {
            let shown = wait_until(Duration::from_secs(10), || self.ctx.omp.session(&self.sid).is_some_and(|s| want(&s.lock().replica.snapshot(usize::MAX).items))).await;
            assert!(shown, "{what}");
        }

        fn undo(&self, id: &str, confirmed: bool) -> tokio::task::JoinHandle<Result<Value, ApiError>> {
            let (ctx, client) = (self.ctx.clone(), self.client.clone());
            let p = UndoMessageParams { agent_id: ANA.into(), message_id: id.into(), confirmed };
            tokio::spawn(async move { crate::ops::agent::handle(&ctx, HostMethod::AgentUndoMessage(p), &client).await })
        }

        /// What the app offers to take back.
        fn offered(&self) -> Option<String> {
            self.ctx.state.rebuild_with(None);
            self.ctx.state.agent(ANA).and_then(|a| a.omp).and_then(|o| o.undo).map(|u| u.id)
        }
    }

    /// The newest message goes, with everything after it; the one before is the newest then. What
    /// the agent ran since is asked about first, and nothing is touched before the answer. A second
    /// tap, or another device, finds the message gone.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_newest_message_is_taken_back_once_what_stays_was_confirmed() {
        let [call, result] = calls_bash(SECOND + 10, "make clean");
        let all = [user(FIRST, "fix the login"), says(FIRST + 10, "Fixed."), user(SECOND, "delete everything"), call, result, says(SECOND + 20, "Deleted.")];
        let mut lab = Lab::new("undo-newest", &all[..]).await;
        let (first, second) = (format!("u{FIRST}"), format!("u{SECOND}"));
        assert_eq!(lab.offered().as_deref(), Some(second.as_str()));

        assert_eq!(lab.undo(&first, true).await.unwrap().unwrap_err().code, "conflict", "a newer message was sent since");
        let asked = lab.undo(&second, false).await.unwrap().unwrap();
        assert_eq!((asked["outcome"].as_str(), &asked["ran"]["commands"], &asked["ran"]["files"]), (Some("confirm"), &json!(1), &json!(0)));

        let call = lab.undo(&second, true);
        let req = lab.ext.recv_req().await;
        assert_eq!((req["op"].as_str(), &req["params"]["at"]), (Some("undoMessage"), &json!(SECOND)), "the first thing the bridge hears of it");
        lab.conversation(&all[..2]).await;
        lab.ext.ok(&req, json!({ "resumed": false, "stoppedJobs": 0 })).await;
        let done = call.await.unwrap().unwrap();
        assert_eq!((done["outcome"].as_str(), done["text"].as_str(), done.get("resumed")), (Some("removed"), Some("delete everything"), None));

        assert_eq!(lab.undo(&second, true).await.unwrap().unwrap()["outcome"], "gone");
        lab.shows("what came before the message", |rows| rows.len() == 2).await;
        assert_eq!(lab.offered().as_deref(), Some(first.as_str()));
        assert_eq!(lab.ctx.state.agent(ANA).unwrap().column, Column::Review);
    }

    /// A message just sent that has not landed: the one before it is not taken for it.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_on_its_way_keeps_the_one_before_it() {
        let all = [user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")];
        let mut lab = Lab::new("undo-on-its-way", &all).await;
        let session = lab.ctx.omp.session(&lab.sid).unwrap();
        let sends = tokio::spawn(async move { session.prompt("and the logout", Vec::new(), tf_proto::methods::Delivery::Auto, crate::bridge::TUI).await });
        let req = lab.ext.recv_req().await;
        lab.ext.ok(&req, json!({})).await;
        sends.await.unwrap().unwrap();
        assert_eq!(lab.offered(), None);
        assert_eq!(lab.undo(&format!("u{FIRST}"), true).await.unwrap().unwrap_err().code, "conflict");
        // It lands, and is the one to take back.
        let at = now_ms() + 1;
        lab.conversation(&[&all[..], &[user(at, "and the logout")]].concat()).await;
        lab.shows("the new message", |rows| rows.len() == 3).await;
        assert_eq!(lab.offered(), Some(format!("u{at}")));
    }

    /// The bridge could not take it back: the user hears why, and the card moves on again.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_refusal_reaches_the_user_and_leaves_everything_as_it_was() {
        let all = [user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")];
        let mut lab = Lab::new("undo-refused", &all).await;
        let id = format!("u{FIRST}");
        let call = lab.undo(&id, false);
        let req = lab.ext.recv_req().await;
        lab.ext.send(json!({ "t": "res", "id": req["id"], "ok": false, "error": { "code": "busy", "message": "omp is compacting the conversation" } })).await;
        let refused = call.await.unwrap().unwrap_err();
        assert!(refused.message.contains("omp is compacting"), "{refused:?}");
        lab.shows("the message", |rows| rows.len() == 2).await;
        assert_eq!(lab.offered(), Some(id), "it can be tried again");
    }
}
