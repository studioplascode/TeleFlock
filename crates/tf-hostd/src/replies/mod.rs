//! Suggested replies and follow-ups (architecture §3.42).
//!
//! When an omp agent's turn ends, the board's rebuild hands it here ([`Replies::turn_ended`]): the
//! message the agent ended with is read from the session's replica, the leftovers it names
//! ("Next steps:", "Out of scope:", unchecked boxes) and the open items of its todo list become
//! follow-ups, and a message that may ask something ([`scan::asks`], a cheap pre-filter: a finished
//! report costs nothing) is queued for omp's tiny role. The session's worker ([`start_session`])
//! sorts one message at a time ([`crate::ops::ai::complete_unattended`], a budget that follows omp's
//! activity), with no app needed. The result is kept per turn in `<home>/replies.json` ([`store`]).
//!
//! Every rebuild then gives the agent what its turns left ([`Replies::attach`]): while it waits
//! after that turn, `Agent.replies` (the replies as an ask, request `reply:<turn>`), and when the
//! model is sure the message waits for an answer, the same ask as `Agent.needs` with the card in
//! Needs you: the Inbox, the Answer-next HUD, the Wall and the needs-you notification (its option
//! buttons and inline reply, also on Android) answer it like any ask, through `agent.answer`,
//! which sends the reply as a message ([`answer`]). Decide for me never answers one. The turn's
//! "finished" notification waits for the model up to [`HOLD_MS`], so a turn that moves to Needs you
//! notifies once. `Agent.followUps` lists the open follow-ups (parked agents too) until
//! `agent.followUpsDone`. `host.repliesSet` turns it all off for the session.

pub mod scan;
pub mod store;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::Notify;
use tracing::{debug, info, warn};

use tf_proto::methods::Delivery;
use tf_proto::model::{Agent, Column, Notification};
use tf_proto::session::TranscriptItem;
use tf_proto::{
    AiCompleteParams, AnswerParams, ApiError, FollowUp, FollowUpSource, FollowUpsDoneParams,
    Millis, PromptParams, RepliesInfo, RepliesSetParams, TurnReplies,
};

use self::scan::Classified;
use self::store::{OmpReplies, SessionFile, StoredFollowUp, Turn, TurnState};
use crate::clients::ClientHandle;
use crate::omp::OmpSession;
use crate::ops::Ctx;
use crate::paths::Paths;
use crate::util::{new_id, now_ms};

/// A turn's "finished" notification waits this long at most for its message to be sorted.
pub const HOLD_MS: Millis = 20_000;
/// One sorting call: it ends after this long without a line from omp, or after [`CAP`] in all.
const SILENCE: Duration = Duration::from_secs(90);
const CAP: Duration = Duration::from_secs(300);
/// The worker looks again at least this often.
const IDLE: Duration = Duration::from_secs(30);
/// Changes are written at most this often.
const SAVE_EVERY: Duration = Duration::from_secs(1);
/// omp sessions untouched this long are forgotten, and at most [`SESSIONS_MAX`] are kept, unless
/// an agent in herdr's panes holds one ([`Replies::sweep`]).
const FORGET_AFTER_MS: Millis = 30 * 24 * 3_600_000;
const SESSIONS_MAX: usize = 400;
/// How often old sessions are forgotten; the first time this long after the worker starts, when
/// the board knows which sessions its agents hold.
const SWEEP_EVERY: Duration = Duration::from_secs(3_600);
/// Open follow-ups kept per agent, and handled words remembered.
const FOLLOW_UPS_KEPT: usize = 12;
const HANDLED_KEPT: usize = 200;

/// The suggested replies of one herdr session. Cheap to clone.
#[derive(Clone)]
pub struct Replies {
    inner: Arc<Shared>,
}

struct Shared {
    session: String,
    file: PathBuf,
    data: Mutex<Data>,
    /// Wakes the worker: a message to sort, a notification to hold.
    wake: Notify,
}

struct Data {
    file: SessionFile,
    dirty: bool,
    /// Messages to sort, oldest first; one is sorted at a time.
    queue: VecDeque<Job>,
    running: bool,
    /// agent id → its turn's "finished" notification, held while the message is sorted.
    held: HashMap<String, Held>,
}

#[derive(Debug, Clone)]
struct Job {
    agent_id: String,
    session_id: String,
    key: String,
    message: String,
}

struct Held {
    key: String,
    note: Notification,
    until: Millis,
}

impl Replies {
    /// The session's handle, with what `<home>/replies.json` keeps for it.
    pub fn open(paths: &Paths, session: &str) -> Self {
        let file = store::path(paths);
        let data = store::load(&file, session);
        Self::with(file, session, data)
    }

    fn with(file: PathBuf, session: &str, data: SessionFile) -> Self {
        let data = Data {
            file: data,
            dirty: false,
            queue: VecDeque::new(),
            running: false,
            held: HashMap::new(),
        };
        Self {
            inner: Arc::new(Shared {
                session: session.to_string(),
                file,
                data: Mutex::new(data),
                wake: Notify::new(),
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Data> {
        self.inner.data.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn wake(&self) {
        self.inner.wake.notify_one();
    }

    /// `HostInfo.replies`.
    pub fn info(&self) -> RepliesInfo {
        RepliesInfo {
            enabled: self.lock().file.enabled,
        }
    }

    /// The board saw `agent_id`'s turn end in omp session `session_id` (not stopped, its replica in
    /// `session`): keeps the follow-ups of the message it ended with and, when the message may ask
    /// something, queues it for the model. Returns the turn's key while it is sorted: its
    /// "finished" notification then waits ([`Replies::hold`]).
    pub fn turn_ended(
        &self,
        agent_id: &str,
        session_id: &str,
        session: &OmpSession,
        now: Millis,
    ) -> Option<String> {
        if !self.lock().file.enabled {
            return None;
        }
        let (message, row_at, todos) = {
            let st = session.lock();
            let rows: Vec<&TranscriptItem> = st.replica.rows().collect();
            (
                scan::last_message(&rows),
                st.replica.last_turn_row_at(),
                scan::todo_left(&st.replica.meta().todos),
            )
        };
        let named = message.as_deref().map(scan::follow_ups).unwrap_or_default();
        let mut d = self.lock();
        d.dirty = true;
        // A newer turn: what was held for the agent's last one is moot.
        d.held.remove(agent_id);
        let s = d.file.sessions.entry(session_id.to_string()).or_default();
        s.at = now;
        merge_follow_ups(s, named, todos, now);
        let (Some(message), Some(row_at)) = (message, row_at) else {
            s.turn = None;
            return None;
        };
        let key = scan::turn_key(session_id, row_at, &message);
        if let Some(t) = s.turn.as_ref().filter(|t| t.key == key) {
            return (t.state == TurnState::Pending).then(|| key.clone());
        }
        let asks = scan::asks(&message);
        let question = if asks {
            scan::question_of(&message)
        } else {
            String::new()
        };
        s.turn = Some(Turn {
            key: key.clone(),
            row_at,
            ended_at: now,
            question,
            state: if asks {
                TurnState::Pending
            } else {
                TurnState::Settled
            },
        });
        if !asks {
            return None;
        }
        d.queue.push_back(Job {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
            key: key.clone(),
            message,
        });
        drop(d);
        self.wake();
        Some(key)
    }

    /// Holds the "finished" notification of `agent_id`'s turn `key` while its message is sorted
    /// (at most [`HOLD_MS`]): it goes out unless the turn moved to Needs you, which notifies itself.
    pub fn hold(&self, agent_id: &str, key: &str, note: Notification, now: Millis) {
        self.lock().held.insert(
            agent_id.to_string(),
            Held {
                key: key.to_string(),
                note,
                until: now + HOLD_MS,
            },
        );
        self.wake();
    }

    /// Gives a live omp agent of omp session `session_id`, as the board built it, its open
    /// follow-ups and, while it waits after the turn they answer (nothing newer in its replica,
    /// whose newest row started at `last_row_at`), the replies; when the model is sure, the replies
    /// are its needs-you ask and the card moves to Needs you.
    pub fn attach(&self, agent: &mut Agent, session_id: &str, last_row_at: Option<Millis>) {
        let d = self.lock();
        if !d.file.enabled {
            return;
        }
        let Some(s) = d.file.sessions.get(session_id) else {
            return;
        };
        if !s.follow_ups.is_empty() {
            agent.follow_ups = Some(s.follow_ups.iter().map(wire).collect());
        }
        let Some(t) = &s.turn else { return };
        let TurnState::Sorted { result } = &t.state else {
            return;
        };
        let Some(kind) = result.kind else { return };
        if agent.parked.is_some()
            || agent.column != Column::Review
            || agent.needs.is_some()
            || last_row_at != Some(t.row_at)
        {
            return;
        }
        let ask = scan::ask(&t.key, kind, &result.replies, &t.question, t.ended_at);
        if result.sure {
            agent.needs = Some(ask.clone());
            agent.column = Column::Needs;
        }
        agent.replies = Some(TurnReplies {
            kind,
            sure: result.sure,
            ask,
        });
    }

    /// Gives parked agents (marked done, pane closed) their open follow-ups.
    pub fn attach_parked(&self, agents: &mut [Agent]) {
        let d = self.lock();
        if !d.file.enabled {
            return;
        }
        for a in agents.iter_mut().filter(|a| a.parked.is_some()) {
            let sid = a.omp.as_ref().and_then(|o| o.session_id.as_deref());
            if let Some(s) = sid
                .and_then(|sid| d.file.sessions.get(sid))
                .filter(|s| !s.follow_ups.is_empty())
            {
                a.follow_ups = Some(s.follow_ups.iter().map(wire).collect());
            }
        }
    }

    /// The next message to sort, unless one is being sorted; jobs of turns that moved on are dropped.
    fn next_job(&self) -> Option<Job> {
        let mut d = self.lock();
        if d.running || !d.file.enabled {
            return None;
        }
        while let Some(job) = d.queue.pop_front() {
            let current = d
                .file
                .sessions
                .get(&job.session_id)
                .and_then(|s| s.turn.as_ref())
                .is_some_and(|t| t.key == job.key && t.state == TurnState::Pending);
            if current {
                d.running = true;
                return Some(job);
            }
        }
        None
    }

    /// The model sorted `job`'s message (`None`: it failed or answered junk). Returns the turn's held
    /// "finished" notification when it is to go out now: the turn did not move to Needs you.
    fn sorted(&self, job: &Job, result: Option<Classified>) -> Option<Notification> {
        let mut d = self.lock();
        d.running = false;
        let sure_ask = result.as_ref().is_some_and(|c| c.kind.is_some() && c.sure);
        let turn = d
            .file
            .sessions
            .get_mut(&job.session_id)
            .and_then(|s| s.turn.as_mut())
            .filter(|t| t.key == job.key && t.state == TurnState::Pending);
        if let Some(t) = turn {
            t.state = match result {
                Some(c) if c.kind.is_some() => TurnState::Sorted { result: c },
                _ => TurnState::Settled,
            };
            d.dirty = true;
        }
        if d.held.get(&job.agent_id).is_some_and(|h| h.key == job.key) {
            let held = d.held.remove(&job.agent_id)?;
            return (!sure_ask).then_some(held.note);
        }
        None
    }

    /// Held notifications whose wait is over, with their agents.
    fn due_notes(&self, now: Millis) -> Vec<(String, Notification)> {
        let mut d = self.lock();
        let due: Vec<String> = d
            .held
            .iter()
            .filter(|(_, h)| h.until <= now)
            .map(|(id, _)| id.clone())
            .collect();
        due.into_iter()
            .filter_map(|id| d.held.remove(&id).map(|h| (id, h.note)))
            .collect()
    }

    /// When the worker has something to do next: a held notification falling due.
    fn next_due(&self) -> Option<Millis> {
        self.lock().held.values().map(|h| h.until).min()
    }

    /// Takes the replies of turn `key` of `session_id` for one answer: they leave the agent at once,
    /// so a second tap (or another device) finds them gone. `None` when they are not offered now.
    fn claim(&self, session_id: &str, key: &str) -> Option<Classified> {
        let mut d = self.lock();
        let t = d
            .file
            .sessions
            .get_mut(session_id)
            .and_then(|s| s.turn.as_mut())
            .filter(|t| t.key == key)?;
        let TurnState::Sorted { result } = std::mem::replace(&mut t.state, TurnState::Settled)
        else {
            return None;
        };
        d.dirty = true;
        Some(result)
    }

    /// The answer taken by [`Replies::claim`] did not reach the agent: its replies are offered again,
    /// unless the agent has moved on to another turn meanwhile.
    fn unclaim(&self, session_id: &str, key: &str, result: Classified) {
        let mut d = self.lock();
        if let Some(t) = d
            .file
            .sessions
            .get_mut(session_id)
            .and_then(|s| s.turn.as_mut())
            .filter(|t| t.key == key && t.state == TurnState::Settled)
        {
            t.state = TurnState::Sorted { result };
            d.dirty = true;
        }
    }

    /// These follow-ups of `session_id` were sent, drafted or dismissed: gone, and their words remembered.
    fn follow_ups_done(&self, session_id: &str, ids: &[String], now: Millis) -> usize {
        let mut d = self.lock();
        let Some(s) = d.file.sessions.get_mut(session_id) else {
            return 0;
        };
        let before = s.follow_ups.len();
        let gone: Vec<String> = s
            .follow_ups
            .iter()
            .filter(|f| ids.contains(&f.id))
            .map(|f| scan::norm(&f.text))
            .collect();
        s.follow_ups.retain(|f| !ids.contains(&f.id));
        for w in gone {
            if !s.handled.contains(&w) {
                s.handled.push(w);
            }
        }
        let over = s.handled.len().saturating_sub(HANDLED_KEPT);
        s.handled.drain(..over);
        s.at = now;
        let done = before - s.follow_ups.len();
        if done > 0 {
            d.dirty = true;
        }
        done
    }

    /// `host.repliesSet`. Off drops everything kept (no message is sorted, no follow-up shows) and
    /// returns the held notifications, which go out as they are.
    fn set_enabled(&self, enabled: bool) -> Vec<Notification> {
        let mut d = self.lock();
        if d.file.enabled == enabled {
            return Vec::new();
        }
        d.file.enabled = enabled;
        d.dirty = true;
        if enabled {
            return Vec::new();
        }
        d.file.sessions.clear();
        d.queue.clear();
        d.held.drain().map(|(_, h)| h.note).collect()
    }

    /// Forgets omp sessions untouched for [`FORGET_AFTER_MS`], and the oldest beyond [`SESSIONS_MAX`],
    /// but never one an agent in herdr's panes holds (`keep`): its question waits in Needs you, and
    /// its follow-ups stay, until the user acts, however long it rests.
    fn sweep(&self, now: Millis, keep: &HashSet<String>) -> usize {
        let mut d = self.lock();
        let before = d.file.sessions.len();
        d.file
            .sessions
            .retain(|k, s| keep.contains(k) || now - s.at < FORGET_AFTER_MS);
        let extra = d.file.sessions.len().saturating_sub(SESSIONS_MAX);
        if extra > 0 {
            let mut ages: Vec<(Millis, String)> = d
                .file
                .sessions
                .iter()
                .filter(|(k, _)| !keep.contains(*k))
                .map(|(k, s)| (s.at, k.clone()))
                .collect();
            ages.sort();
            for (_, k) in ages.into_iter().take(extra) {
                d.file.sessions.remove(&k);
            }
        }
        let gone = before - d.file.sessions.len();
        if gone > 0 {
            d.dirty = true;
        }
        gone
    }

    fn take_dirty(&self) -> Option<SessionFile> {
        let mut d = self.lock();
        std::mem::take(&mut d.dirty).then(|| d.file.clone())
    }
}

/// This turn's follow-ups join the open ones: the todo list's open items replace the last turn's
/// (the list is the truth about its own items), named ones are added newest first; none whose words
/// are open already or were handled.
fn merge_follow_ups(
    s: &mut OmpReplies,
    named: Vec<(FollowUpSource, String)>,
    todos: Vec<String>,
    now: Millis,
) {
    s.follow_ups.retain(|f| f.source != FollowUpSource::Todo);
    let handled: HashSet<&str> = s.handled.iter().map(String::as_str).collect();
    let mut seen: HashSet<String> = s.follow_ups.iter().map(|f| scan::norm(&f.text)).collect();
    let mut fresh = Vec::new();
    for (source, text) in named
        .into_iter()
        .chain(todos.into_iter().map(|t| (FollowUpSource::Todo, t)))
    {
        let words = scan::norm(&text);
        if words.is_empty() || handled.contains(words.as_str()) || !seen.insert(words) {
            continue;
        }
        fresh.push(StoredFollowUp {
            id: new_id("f"),
            text,
            source,
            at: now,
        });
    }
    fresh.append(&mut s.follow_ups);
    fresh.truncate(FOLLOW_UPS_KEPT);
    s.follow_ups = fresh;
}

fn wire(f: &StoredFollowUp) -> FollowUp {
    FollowUp {
        id: f.id.clone(),
        text: f.text.clone(),
        source: f.source,
        at: f.at,
    }
}

// ───────────────────────────── methods ─────────────────────────────

fn off() -> ApiError {
    ApiError::new("unsupported", "Suggested replies are off on this host")
        .with_hint("Turn them on in Settings → Help and AI")
}

/// `agent.answer` of a `reply:<turn>` request: the chosen reply's words (or `Answer.text`, the
/// user's own) go to the agent as a message, as `agent.prompt` sends one; a cancel dismisses the
/// replies (the card goes back to Review). A reply to a turn the agent has moved on from is `stale`.
pub async fn answer(ctx: &Ctx, p: AnswerParams, client: &ClientHandle) -> Result<(), ApiError> {
    let r = ctx.state.replies().ok_or_else(off)?;
    let stale = || {
        ApiError::new(
            "stale",
            "The agent has moved on: this reply is no longer offered",
        )
        .with_hint("Open the agent to see where it is")
    };
    let agent = ctx
        .state
        .agent(&p.agent_id)
        .ok_or_else(|| ApiError::new("not_found", format!("no agent `{}`", p.agent_id)))?;
    let replies = agent
        .replies
        .filter(|t| t.ask.request_id.as_deref() == Some(p.request_id.as_str()))
        .ok_or_else(stale)?;
    let session_id = agent.omp.and_then(|o| o.session_id).ok_or_else(stale)?;
    let key = p
        .request_id
        .trim_start_matches(tf_proto::REPLY_REQUEST_PREFIX)
        .to_string();
    if p.answer.cancel {
        // Dismissed: the replies leave the agent, the card goes back to Review.
        r.claim(&session_id, &key);
        ctx.state.mark_dirty();
        return Ok(());
    }
    let own = p
        .answer
        .text
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty());
    let text = match (own, p.answer.choices.first()) {
        (Some(t), _) => t.to_string(),
        (None, Some(id)) => replies
            .ask
            .options
            .iter()
            .find(|o| &o.id == id)
            .map(|o| o.label.clone())
            .ok_or_else(|| ApiError::new("invalid_params", format!("no reply `{id}`")))?,
        (None, None) => {
            return Err(ApiError::new(
                "invalid_params",
                "pick a reply or write your own",
            ));
        }
    };
    // One answer per turn: taken before it is sent, so a double tap or a second device is `stale`.
    let Some(claimed) = r.claim(&session_id, &key) else {
        return Err(stale());
    };
    ctx.state.mark_dirty();
    let sent = crate::ops::agent::prompt_or_restart(
        ctx,
        PromptParams {
            agent_id: p.agent_id.clone(),
            text,
            images: Vec::new(),
            delivery: Delivery::Auto,
        },
        client,
    )
    .await;
    if sent.is_err() {
        r.unclaim(&session_id, &key, claimed);
        ctx.state.mark_dirty();
    }
    sent
}

/// `agent.followUpsDone`.
pub fn follow_ups_done(ctx: &Ctx, p: FollowUpsDoneParams) -> Result<(), ApiError> {
    let r = ctx.state.replies().ok_or_else(off)?;
    let agent = ctx
        .state
        .agent(&p.agent_id)
        .ok_or_else(|| ApiError::new("not_found", format!("no agent `{}`", p.agent_id)))?;
    let session_id = agent
        .omp
        .and_then(|o| o.session_id)
        .or_else(|| ctx.state.omp_session_of(&p.agent_id));
    let Some(session_id) = session_id else {
        return Ok(());
    };
    if r.follow_ups_done(&session_id, &p.ids, now_ms()) > 0 {
        r.wake();
        ctx.state.mark_dirty();
    }
    Ok(())
}

/// `host.repliesSet`.
pub fn set_enabled(ctx: &Ctx, p: RepliesSetParams) -> Result<RepliesInfo, ApiError> {
    let r = ctx.state.replies().ok_or_else(|| {
        ApiError::new(
            "unsupported",
            "This host's session has no suggested replies yet",
        )
        .retryable()
    })?;
    let released = r.set_enabled(p.enabled);
    info!(session = %r.inner.session, enabled = p.enabled, "suggested replies set");
    for note in released {
        ctx.state.broadcast_notification(note);
    }
    r.wake();
    ctx.state.mark_dirty();
    Ok(r.info())
}

// ───────────────────────────── worker ─────────────────────────────

/// Starts the session's worker and hands its handle to the board (once per context).
pub fn start_session(ctx: &Arc<Ctx>) {
    let r = Replies::open(&ctx.paths, &ctx.herdr_session);
    ctx.state.set_replies(r.clone());
    tokio::spawn(run(ctx.clone(), r));
}

async fn run(ctx: Arc<Ctx>, r: Replies) {
    let mut last_save: Option<Instant> = None;
    let mut last_sweep = Instant::now();
    loop {
        let now = now_ms();
        for (agent_id, note) in r.due_notes(now) {
            // Only while the agent still rests after that turn.
            if ctx
                .state
                .agent(&agent_id)
                .is_some_and(|a| matches!(a.column, Column::Review | Column::Done))
            {
                ctx.state.broadcast_notification(note);
            }
        }
        if let Some(job) = r.next_job() {
            tokio::spawn(classify(ctx.clone(), r.clone(), job));
        }
        if last_sweep.elapsed() >= SWEEP_EVERY {
            last_sweep = Instant::now();
            // Only a board built from a loaded herdr snapshot tells which sessions agents hold.
            if let Some(keep) = ctx.state.omp_sessions_in_use() {
                let gone = r.sweep(now, &keep);
                if gone > 0 {
                    info!(session = %r.inner.session, gone, "suggested replies: forgot old sessions");
                }
            }
        }
        let mut sleep = r.next_due().map_or(IDLE, |at| {
            Duration::from_millis((at - now).clamp(0, IDLE.as_millis() as i64) as u64)
        });
        if r.lock().dirty {
            match last_save.map(|t| t.elapsed()) {
                Some(since) if since < SAVE_EVERY => sleep = sleep.min(SAVE_EVERY - since),
                _ => {
                    save(&r).await;
                    last_save = Some(Instant::now());
                }
            }
        }
        tokio::select! {
            _ = r.inner.wake.notified() => {}
            _ = tokio::time::sleep(sleep) => {}
            _ = ctx.cancel.cancelled() => {
                save(&r).await;
                break;
            }
        }
    }
}

/// Sorts one message with omp's tiny role, then publishes what came of it.
async fn classify(ctx: Arc<Ctx>, r: Replies, job: Job) {
    let p = AiCompleteParams {
        task: "replies".into(),
        system: scan::SYSTEM.into(),
        prompt: scan::prompt(&job.message),
        role: None,
        timeout_ms: None,
        cwd: None,
        call_id: None,
        silence_ms: None,
        cap_ms: None,
    };
    let result = match crate::ops::ai::complete_unattended(&p, SILENCE, CAP).await {
        Ok(answer) => {
            let c = scan::parse_answer(&answer.text, &job.message);
            if c.is_none() {
                debug!(session = %r.inner.session, agent = %job.agent_id, "suggested replies: the model's answer named no kind");
            }
            c
        }
        Err(e) => {
            debug!(session = %r.inner.session, agent = %job.agent_id, code = %e.code, "suggested replies: no answer from the model");
            None
        }
    };
    let note = r.sorted(&job, result);
    if let Some(note) = note {
        ctx.state.broadcast_notification(note);
    }
    ctx.state.mark_dirty();
    r.wake();
}

async fn save(r: &Replies) {
    let Some(data) = r.take_dirty() else { return };
    let (file, session) = (r.inner.file.clone(), r.inner.session.clone());
    match tokio::task::spawn_blocking(move || store::save(&file, &session, &data)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => warn!(session = %r.inner.session, "suggested replies: could not save: {e}"),
        Err(e) => warn!(session = %r.inner.session, "suggested replies: save task failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::model::{HerdrState, Liveness, NeedsKind, NotifyKind};
    use tf_proto::{OmpInfo, ReplyKind};

    fn replies() -> Replies {
        Replies::with(
            PathBuf::from("/nonexistent/replies.json"),
            "default",
            SessionFile::default(),
        )
    }

    fn omp(sid: &str) -> OmpInfo {
        serde_json::from_value(serde_json::json!({
            "sessionId": sid, "link": "live", "bridge": true, "fast": false, "mode": "normal", "queue": { "steering": [], "followUp": [] }
        }))
        .unwrap()
    }

    /// An omp agent of `sid` resting in Review after a turn.
    fn resting(sid: &str) -> Agent {
        Agent {
            id: "a1".into(),
            name: "fix-auth".into(),
            kind: "omp".into(),
            pane_id: "p1".into(),
            tab_id: "t1".into(),
            workspace_id: "w1".into(),
            state: HerdrState::Idle,
            state_since: 0,
            column: Column::Review,
            archived: false,
            turns: 1,
            title: "Fix auth".into(),
            cwd: None,
            repo: None,
            branch: None,
            started_at: None,
            omp: Some(omp(sid)),
            live: Liveness {
                last_event_at: None,
                streaming: false,
                thinking: false,
                tool: None,
                tps: None,
                tps_split: None,
                line: None,
            },
            needs: None,
            diff: None,
            parked: None,
            auto_resume: None,
            auto_answer: None,
            chat: false,
            browser: None,
            replies: None,
            follow_ups: None,
        }
    }

    /// A turn of `sid` the model sorted: `row_at` 50.
    fn sorted_turn(r: &Replies, sid: &str, sure: bool) -> String {
        let key = scan::turn_key(sid, 50, "Shall I also update the docs?");
        let mut d = r.lock();
        d.file.sessions.entry(sid.into()).or_default().turn = Some(Turn {
            key: key.clone(),
            row_at: 50,
            ended_at: 60,
            question: "Shall I also update the docs?".into(),
            state: TurnState::Pending,
        });
        d.queue.push_back(Job {
            agent_id: "a1".into(),
            session_id: sid.into(),
            key: key.clone(),
            message: "Shall I also update the docs?".into(),
        });
        drop(d);
        let job = r.next_job().unwrap();
        r.sorted(
            &job,
            Some(Classified {
                kind: Some(ReplyKind::Continue),
                sure,
                replies: vec!["Yes, go ahead".into(), "No, stop here".into()],
            }),
        );
        key
    }

    #[test]
    fn a_sure_ask_moves_the_card_to_needs_you_while_the_turn_stands() {
        let r = replies();
        let key = sorted_turn(&r, "s1", true);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert_eq!(a.column, Column::Needs);
        let needs = a.needs.as_ref().unwrap();
        assert_eq!(
            (needs.kind, needs.request_id.as_deref()),
            (NeedsKind::Ask, Some(format!("reply:{key}").as_str()))
        );
        assert_eq!(
            a.replies.as_ref().map(|t| (t.kind, t.sure)),
            Some((ReplyKind::Continue, true))
        );
        // A newer row (the user wrote, the agent works) ends the replies.
        let mut later = resting("s1");
        r.attach(&mut later, "s1", Some(51));
        assert_eq!(
            (later.column, later.needs.is_none(), later.replies.is_none()),
            (Column::Review, true, true)
        );
        // A card marked done gets no replies; nor does a card with a real question.
        let mut done = resting("s1");
        done.column = Column::Done;
        r.attach(&mut done, "s1", Some(50));
        assert!(done.replies.is_none());
    }

    #[test]
    fn a_waiting_question_is_never_forgotten_while_its_agent_holds_the_session() {
        let r = replies();
        let key = sorted_turn(&r, "s1", true);
        sorted_turn(&r, "s2", true);
        // A month and a day later: s1's agent still rests in its pane, s2's pane is gone.
        let now = FORGET_AFTER_MS + 86_400_000;
        let keep: HashSet<String> = HashSet::from(["s1".to_string()]);
        assert_eq!(r.sweep(now, &keep), 1);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert_eq!(a.column, Column::Needs);
        assert_eq!(
            a.needs.and_then(|n| n.request_id),
            Some(format!("reply:{key}"))
        );
        let mut gone = resting("s2");
        r.attach(&mut gone, "s2", Some(50));
        assert!(gone.needs.is_none() && gone.replies.is_none());
        // Past the cap the oldest sessions go first, never the one an agent holds (the oldest of all).
        {
            let mut d = r.lock();
            for i in 0..SESSIONS_MAX {
                let at = now + i as Millis;
                d.file.sessions.insert(
                    format!("old{i:03}"),
                    OmpReplies {
                        at,
                        ..OmpReplies::default()
                    },
                );
            }
        }
        assert_eq!(r.sweep(now + 1_000, &keep), 1);
        let d = r.lock();
        assert_eq!(d.file.sessions.len(), SESSIONS_MAX);
        assert!(d.file.sessions.contains_key("s1"));
        assert!(!d.file.sessions.contains_key("old000"));
        assert!(d.file.sessions.contains_key("old001"));
    }

    #[test]
    fn a_turn_takes_one_answer_and_gets_its_replies_back_when_it_did_not_go_out() {
        let r = replies();
        let key = sorted_turn(&r, "s1", true);
        let taken = r.claim("s1", &key).expect("offered");
        // A second tap, or another device, finds them gone.
        assert_eq!(r.claim("s1", &key), None);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert!(a.replies.is_none() && a.needs.is_none());
        // The message did not reach the agent: they are offered again.
        r.unclaim("s1", &key, taken);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert_eq!(a.column, Column::Needs);
    }

    #[test]
    fn an_unsure_ask_keeps_the_card_in_review_with_its_replies() {
        let r = replies();
        sorted_turn(&r, "s1", false);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert_eq!((a.column, a.needs.is_none()), (Column::Review, true));
        assert_eq!(a.replies.as_ref().map(|t| t.ask.options.len()), Some(2));
    }

    #[test]
    fn a_held_finished_notification_goes_out_unless_the_turn_moved_to_needs_you() {
        let note = |id: &str| Notification {
            id: id.into(),
            at: 1,
            kind: NotifyKind::Finished,
            agent_id: "a1".into(),
            title: "fix-auth finished".into(),
            body: String::new(),
            request_id: None,
            actions: vec![],
        };
        for (sure, kind, out) in [
            (true, Some(ReplyKind::Continue), false),
            (false, Some(ReplyKind::Continue), true),
            (true, None, true),
        ] {
            let r = replies();
            let key = scan::turn_key("s1", 50, "m");
            {
                let mut d = r.lock();
                d.file.sessions.entry("s1".into()).or_default().turn = Some(Turn {
                    key: key.clone(),
                    row_at: 50,
                    ended_at: 60,
                    question: String::new(),
                    state: TurnState::Pending,
                });
                d.queue.push_back(Job {
                    agent_id: "a1".into(),
                    session_id: "s1".into(),
                    key: key.clone(),
                    message: "m".into(),
                });
            }
            r.hold("a1", &key, note("n1"), 100);
            let job = r.next_job().unwrap();
            let released = r.sorted(
                &job,
                Some(Classified {
                    kind,
                    sure,
                    replies: vec!["Yes".into(), "No".into()],
                }),
            );
            assert_eq!(released.is_some(), out, "sure {sure}, kind {kind:?}");
            assert!(r.due_notes(i64::MAX).is_empty());
        }
        // A model that never answers lets the notification go out after the hold.
        let r = replies();
        r.hold("a1", "k", note("n2"), 100);
        assert!(r.due_notes(100 + HOLD_MS - 1).is_empty());
        assert_eq!(r.due_notes(100 + HOLD_MS).len(), 1);
    }

    #[test]
    fn follow_ups_accumulate_and_handled_ones_never_return() {
        let r = replies();
        let mut d = r.lock();
        let s = d.file.sessions.entry("s1".into()).or_default();
        merge_follow_ups(
            s,
            vec![(FollowUpSource::Next, "Add a demo agent".into())],
            vec!["Write the docs".into()],
            1,
        );
        merge_follow_ups(
            s,
            vec![
                (FollowUpSource::Later, "Translations".into()),
                (FollowUpSource::Next, "add a demo agent!".into()),
            ],
            vec![],
            2,
        );
        let texts: Vec<_> = s
            .follow_ups
            .iter()
            .map(|f| (f.source, f.text.as_str()))
            .collect();
        // The todo list no longer has the item: it is gone; the repeated item stays once.
        assert_eq!(
            texts,
            [
                (FollowUpSource::Later, "Translations"),
                (FollowUpSource::Next, "Add a demo agent")
            ]
        );
        let id = s.follow_ups[1].id.clone();
        drop(d);
        assert_eq!(r.follow_ups_done("s1", &[id], 3), 1);
        let mut d = r.lock();
        let s = d.file.sessions.get_mut("s1").unwrap();
        merge_follow_ups(
            s,
            vec![(FollowUpSource::Next, "Add a demo agent".into())],
            vec![],
            4,
        );
        assert_eq!(
            s.follow_ups
                .iter()
                .map(|f| f.text.as_str())
                .collect::<Vec<_>>(),
            ["Translations"]
        );
    }

    #[test]
    fn turning_it_off_drops_what_was_kept_and_releases_held_notifications() {
        let r = replies();
        sorted_turn(&r, "s1", true);
        r.hold(
            "a1",
            "k",
            Notification {
                id: "n".into(),
                at: 1,
                kind: NotifyKind::Finished,
                agent_id: "a1".into(),
                title: String::new(),
                body: String::new(),
                request_id: None,
                actions: vec![],
            },
            1,
        );
        assert_eq!(r.set_enabled(false).len(), 1);
        let mut a = resting("s1");
        r.attach(&mut a, "s1", Some(50));
        assert!(a.replies.is_none() && a.needs.is_none() && a.follow_ups.is_none());
        assert!(!r.info().enabled);
    }
}
