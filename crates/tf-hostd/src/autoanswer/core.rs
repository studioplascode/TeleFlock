//! The decide-for-me state machine of one herdr session (architecture §3.23), free of I/O and
//! clocks so it is tested exactly: the policies (host default, per agent) and one countdown per
//! agent whose pending question qualifies.
//!
//! A countdown counts the time a question waited under its policy: `elapsed_ms` plus the running
//! stretch since `running_since`. Its wait is the policy's `afterSecs` plus `extra_ms`
//! (postponing), so a changed policy applies at once and the time already counted stays counted.
//! The clock stands still while the policy wants no app connected and one is (or tf-hostd started
//! less than [`START_GRACE_MS`] ago), after a cancel, and once it fell due.
//!
//! Every answer it sent becomes a review item ([`Decided`]): kept with the session's data until
//! someone marks it reviewed on any device, [`DECISION_KEEP_MS`] at most and the newest
//! [`DECISIONS_MAX`] (reviewed ones make room first).
//!
//! A request decide for me cannot answer ([`declinable`]: approvals, confirmations, browser and
//! secret requests, free-text inputs, asks without ★) gets a countdown too, under the same policy,
//! whose clock runs only while no app is connected: when it runs out the request is declined and
//! the agent told the user could not be reached. What each agent could not get waits in a [`Note`]
//! until an app is connected again, then goes to the agent once ([`Core::notes_due`]).
//!
//! While the user is away ([`AwayWindow`], `host.awaySet`) no app counts: every clock runs as with
//! none connected and notes wait for the window's end. Which requests are answered or declined
//! never changes. The window ends by itself at `until` ([`Core::away_tick`]); the clocks that ran
//! only because of it stand again from then.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use tf_proto::autoanswer::{
    AUTO_ANSWER_MAX_SECS, AWAY_MAX_SECS, AWAY_MIN_SECS, AWAY_PLAN_MAX, AgentAutoAnswer, AutoAnswer, AutoAnswerCountdown, AutoAnswerSource, AutoAnswerStatus, AutoDecision, AwayInfo,
    AwayPlanItem, AwayWindow,
};
use tf_proto::model::{Agent, LinkState, NeedsKind};
use tf_proto::{ApiError, Millis};

/// For this long after the session's context started (a tf-hostd restart), an app counts as
/// connected: apps that were connected before reconnect within seconds, and a countdown that wants
/// no app must not run (or fire) in between.
pub const START_GRACE_MS: Millis = 60_000;
/// A delivery that failed for a reason that passes (the session's link is down) is tried again
/// after this long.
pub const RETRY_MS: Millis = 5_000;
/// A countdown whose agent the board stopped showing is dropped after this long.
pub const STALE_MS: Millis = 10 * 60_000;
/// An agent's own policy outlives its agent on the board this long (a launch binds it before
/// herdr reports the agent).
pub const SWEEP_GRACE_MS: Millis = 5 * 60_000;
/// Review items kept per session: the newest (reviewed ones go first when there are more).
pub const DECISIONS_MAX: usize = 200;
/// A review item is kept this long after its answer, reviewed or not.
pub const DECISION_KEEP_MS: Millis = 30 * 24 * 3600 * 1000;
/// An Away window that ended stays published this long, so every device's "While you were away"
/// finds it and its plan.
pub const AWAY_KEEP_MS: Millis = 24 * 3600 * 1000;

const MAX_MS: i64 = AUTO_ANSWER_MAX_SECS as i64 * 1000;

/// What one herdr session keeps (`<home>/auto-answer.json`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionData {
    /// The host default (`host.autoAnswerSet`); never set = off.
    pub default: Option<AutoAnswer>,
    /// Agent id → its own policy (`AgentSpec.autoAnswer`, `agent.setAutoAnswer`).
    pub agents: BTreeMap<String, OwnPolicy>,
    /// Agent id → the countdown on its pending question.
    pub pending: BTreeMap<String, Countdown>,
    /// Questions decide for me answered, oldest first (review items, §3.23 "Review").
    pub decisions: Vec<Decided>,
    /// Agent id → what it could not get while nobody was connected, to tell it once an app is.
    pub notes: BTreeMap<String, Note>,
    /// "Away until" (`host.awaySet`): the window that holds, or the last one for
    /// [`AWAY_KEEP_MS`] after it ended.
    pub away: Option<AwayWindow>,
}

/// A request decide for me cannot answer, which it declines once nobody could be reached: how the
/// decline is sent, and how the agent and the user hear of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Declinable {
    /// omp's tool and `cfg://` approvals, TeleFlock's agent-tool approvals: denied.
    Approval,
    /// A Yes / No confirmation: no.
    Confirm,
    /// `use_user_browser`: `browserAnswer` not allowed.
    Browser,
    /// `request_secret`: declined.
    Secret,
    /// A free-text input: cancelled.
    Input,
    /// An ask without ★: cancelled.
    Ask,
}

/// What an agent could not get while nobody was connected (§3.23 "Unreachable"): it hears of it
/// once an app is connected again, in one message.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Note {
    /// What was declined, oldest first ("the approval “…”", "your request for the secret TOKEN").
    pub items: Vec<String>,
    /// The first `sending` items are handed out for delivery. Saved before they go out: after a
    /// restart they count as delivered (they may have reached the agent), so none goes twice.
    pub sending: usize,
    /// After a delivery that failed for a passing reason: the next attempt.
    pub retry_at: Option<Millis>,
    /// Last time the board showed the agent (not saved for this alone).
    pub seen_at: Millis,
    /// Something was declined while the user was away (an Away window held), not only while
    /// nobody was connected: the note says so.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub away: bool,
}

/// A note to deliver: everything `agent_id` could not get since its last note.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteFire {
    pub agent_id: String,
    pub items: Vec<String>,
    /// Some of it was declined while the user was away.
    pub away: bool,
}

/// How a note's delivery went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteOutcome {
    /// The agent has it.
    Delivered,
    /// Its link is down (or a similar passing reason): try again while an app is connected.
    Retry,
    /// The agent is gone, parked, or cannot take it: dropped.
    Gone,
}

/// Items a note keeps besides those handed out (the newest).
pub const NOTE_ITEMS_MAX: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnPolicy {
    pub policy: AutoAnswer,
    /// When it was set.
    pub at: Millis,
}

/// A question decide for me answered, and whether someone looked at it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decided {
    #[serde(flatten)]
    pub decision: AutoDecision,
    /// When it was marked reviewed, and on which device; `None` while it waits for a look.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_at: Option<Millis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_by: Option<String>,
}

/// The countdown on one agent's pending question.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Countdown {
    pub request_id: String,
    pub question: String,
    /// Exact option ids the answer sends (collab labels) and how the answer reads (with `text`).
    pub picks: Vec<String>,
    pub labels: Vec<String>,
    /// The typed ("Other") text the answer sends: an earlier answer's.
    pub text: Option<String>,
    /// The answer is the one the question already had (`NeedsYou.step`: Back reopened it, or it
    /// came up again), not ★.
    pub earlier: bool,
    /// When the countdown started.
    pub since: Millis,
    /// Added by postponing (negative when a cancelled countdown was started again with less time
    /// than its policy's wait had left): the wait is `afterSecs` plus this.
    pub extra_ms: i64,
    /// Time counted before the running stretch.
    pub elapsed_ms: i64,
    /// Start of the running stretch; `None` while the clock stands still.
    pub running_since: Option<Millis>,
    pub cancelled: bool,
    /// When it fell due: tf-hostd is answering, or waits to deliver the answer.
    pub due_at: Option<Millis>,
    /// The answer was delivered; the countdown waits for the question to go away.
    pub answered: bool,
    /// After a delivery that failed for a passing reason: the next attempt.
    pub retry_at: Option<Millis>,
    /// Last time the board showed the agent (not saved for this alone).
    pub seen_at: Millis,
    /// A delivery runs right now (never saved: a restart tries again).
    #[serde(skip)]
    pub in_flight: bool,
    /// A request decide for me cannot answer: declined when the wait ran out with no app
    /// connected (its clock runs only then), never answered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decline: Option<Declinable>,
}

/// A question that qualifies (an answerable omp `ask` with a ★ recommended option) and its answer,
/// or (`decline`) a request decide for me declines once nobody could be reached.
#[derive(Debug, Clone, PartialEq)]
pub struct Question {
    pub request_id: String,
    pub question: String,
    pub ids: Vec<String>,
    pub labels: Vec<String>,
    /// The typed text the answer sends (an earlier "Other" answer).
    pub text: Option<String>,
    /// The answer is the one the question already had, not ★.
    pub earlier: bool,
    pub decline: Option<Declinable>,
}

/// The question of `agent` decide-for-me may answer: an answerable `ask` (never approvals, plan
/// reviews, confirmations, free-text input, secrets or terminal-only prompts) with a ★ recommended
/// option. A single choice picks the first recommended option, a multi-select every recommended one.
/// A question that already has the user's answer (`NeedsYou.step`: Back reopened it, or it came up
/// again) gets that answer instead: its options and its typed text.
pub fn qualifying(agent: &Agent) -> Option<Question> {
    if agent.kind != "omp" || agent.parked.is_some() {
        return None;
    }
    let n = agent.needs.as_ref()?;
    if n.kind != NeedsKind::Ask || !n.answerable || n.secret.is_some() {
        return None;
    }
    let request_id = n.request_id.clone()?;
    // A suggested reply (§3.42) is the user's own message to the agent, never decided for them.
    if tf_proto::is_reply_request(&request_id) {
        return None;
    }
    let rec: Vec<_> = n.options.iter().filter(|o| o.recommended).take(if n.multi { usize::MAX } else { 1 }).collect();
    if rec.is_empty() {
        return None;
    }
    if let Some(step) = &n.step {
        let text = step.text.clone().filter(|t| !t.trim().is_empty());
        if !step.choices.is_empty() || text.is_some() {
            let label = |id: &String| n.options.iter().find(|o| &o.id == id).map_or_else(|| id.clone(), |o| o.label.clone());
            return Some(Question {
                request_id,
                question: n.question.clone(),
                ids: step.choices.clone(),
                labels: step.choices.iter().map(label).chain(text.clone()).collect(),
                text,
                earlier: true,
                decline: None,
            });
        }
    }
    Some(Question {
        request_id,
        question: n.question.clone(),
        ids: rec.iter().map(|o| o.id.clone()).collect(),
        labels: rec.iter().map(|o| o.label.clone()).collect(),
        text: None,
        earlier: false,
        decline: None,
    })
}

/// The request of `agent` decide for me cannot answer but declines once nobody could be reached:
/// any answerable omp request that does not qualify ([`qualifying`]): approvals of every kind,
/// confirmations, browser and secret requests, free-text inputs, asks without ★. Never a plan
/// review, a terminal-only prompt or wait (`answerable: false`, `blocked`) or an error.
pub fn declinable(agent: &Agent) -> Option<Question> {
    if agent.kind != "omp" || agent.parked.is_some() || qualifying(agent).is_some() {
        return None;
    }
    let n = agent.needs.as_ref().filter(|n| n.answerable && !n.request_id.as_deref().is_some_and(tf_proto::is_reply_request))?;
    let kind = if n.browser {
        Declinable::Browser
    } else if n.secret.is_some() {
        Declinable::Secret
    } else {
        match n.kind {
            NeedsKind::Approval => Declinable::Approval,
            NeedsKind::Confirm => Declinable::Confirm,
            NeedsKind::Input => Declinable::Input,
            NeedsKind::Ask => Declinable::Ask,
            NeedsKind::PlanReview | NeedsKind::Blocked | NeedsKind::Error => return None,
        }
    };
    Some(Question { request_id: n.request_id.clone()?, question: n.question.clone(), ids: Vec::new(), labels: Vec::new(), text: None, earlier: false, decline: Some(kind) })
}

/// A countdown that fell due: answer `request_id` of `agent_id` with `picks` (and `text`).
#[derive(Debug, Clone, PartialEq)]
pub struct Fire {
    pub agent_id: String,
    pub request_id: String,
    pub picks: Vec<String>,
    pub labels: Vec<String>,
    pub text: Option<String>,
    /// The question's earlier answer, not ★.
    pub earlier: bool,
    pub question: String,
    pub source: AutoAnswerSource,
    /// The wait that ran out (the policy's plus postponements).
    pub waited_ms: i64,
    /// Decline the request instead of answering it: nobody could be reached.
    pub decline: Option<Declinable>,
}

/// How a delivery went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// omp has the answer.
    Answered,
    /// The session's link is down (or a similar passing reason): try again.
    Retry,
    /// The question is gone (answered elsewhere, its turn ended).
    Gone,
    /// omp refused it: the question waits for a person.
    Failed,
    /// The policy no longer allows an answer (an app connected after the countdown fell due, the
    /// policy was turned off): nothing was sent; the countdown stands again.
    Hold,
}

pub struct Core {
    data: SessionData,
    /// Agents whose countdown came from disk and has not met its question since: the first
    /// qualifying question with the same text and picks adopts it (its request id may be new), and
    /// it never fires before that.
    restored: HashSet<String>,
    /// When the session's context started ([`START_GRACE_MS`]).
    started: Millis,
    /// Bumped by every change of what is saved (or shown); `saved`: as of the last save.
    changes: u64,
    saved: u64,
    /// Whether an app was connected when presence was last told (every delivery asks again).
    clients: bool,
}

impl Core {
    pub fn new(mut data: SessionData, now: Millis) -> Self {
        let restored = data.pending.keys().cloned().collect();
        // Review items past their time go at once (a daemon that was down for weeks), and are
        // saved that way.
        let expired = trim(&mut data.decisions, now);
        // Items a note had handed out when tf-hostd stopped may have reached the agent: they never
        // go again.
        let mut handed = false;
        data.notes.retain(|_, n| {
            if n.sending > 0 {
                n.items.drain(..n.sending.min(n.items.len()));
                n.sending = 0;
                handed = true;
            }
            n.seen_at = now;
            !n.items.is_empty()
        });
        let mut core = Self { data, restored, started: now, changes: u64::from(expired || handed), saved: 0, clients: false };
        // A window that ran out while tf-hostd was down ended at its `until`: the clocks that ran
        // only because of it stop there.
        core.away_tick(now, true);
        core
    }

    pub fn data(&self) -> &SessionData {
        &self.data
    }

    /// Counts changes: a caller that saw it move rebuilds the board or reschedules.
    pub fn changes(&self) -> u64 {
        self.changes
    }

    pub fn is_dirty(&self) -> bool {
        self.changes != self.saved
    }

    /// The data to save, when something changed since the last call.
    pub fn take_dirty(&mut self) -> Option<SessionData> {
        self.is_dirty().then(|| {
            self.saved = self.changes;
            self.data.clone()
        })
    }

    fn touch(&mut self, changed: bool) {
        self.changes += u64::from(changed);
    }

    /// The host default (off until set).
    pub fn host_default(&self) -> AutoAnswer {
        self.data.default.clone().unwrap_or(AutoAnswer::OFF)
    }

    pub fn own(&self, agent_id: &str) -> Option<AutoAnswer> {
        self.data.agents.get(agent_id).map(|o| o.policy.clone())
    }

    /// The policy in force for an agent: its own, else the host default while that is on.
    pub fn effective(&self, agent_id: &str) -> Option<(AutoAnswer, AutoAnswerSource)> {
        match self.data.agents.get(agent_id) {
            Some(own) => Some((own.policy.clone(), AutoAnswerSource::Agent)),
            None => self.data.default.clone().filter(|d| d.enabled).map(|d| (d, AutoAnswerSource::Host)),
        }
    }

    fn enabled(&self, agent_id: &str) -> Option<(AutoAnswer, AutoAnswerSource)> {
        self.effective(agent_id).filter(|(p, _)| p.enabled)
    }

    /// An app counts as connected (or tf-hostd started too recently to tell), unless the user is
    /// away: then none does, and every clock runs as with no app connected.
    pub fn apps(&self, now: Millis, has_clients: bool) -> bool {
        self.away_until(now).is_none() && (has_clients || now - self.started < START_GRACE_MS)
    }

    // ───────────────────────────── away ─────────────────────────────

    /// When the Away window that holds at `now` ends: set, not ended, `until` still ahead.
    pub fn away_until(&self, now: Millis) -> Option<Millis> {
        self.data.away.as_ref().filter(|w| w.ended_at.is_none() && now < w.until).map(|w| w.until)
    }

    /// `HostInfo.away`: the window that holds, or the last one for [`AWAY_KEEP_MS`] after it ended.
    pub fn away_info(&self) -> AwayInfo {
        AwayInfo { window: self.data.away.clone() }
    }

    /// `host.awaySet` from device `by`: away for the next `secs` seconds (a window that holds keeps
    /// its id and start and gets the new end; `plan` replaces its plan when given), or (`None`)
    /// back now: the window that holds ends. The clocks start or stop at once.
    pub fn set_away(&mut self, secs: Option<u32>, plan: Option<Vec<AwayPlanItem>>, by: &str, id: impl FnOnce() -> String, now: Millis, has_clients: bool) -> Result<(), ApiError> {
        // A window that ran out but was not seen to end yet ends at its `until` first.
        self.away_tick(now, has_clients);
        let holds = self.away_until(now).is_some();
        match secs {
            Some(secs) => {
                if !(AWAY_MIN_SECS..=AWAY_MAX_SECS).contains(&secs) {
                    return Err(ApiError::new("invalid_params", format!("away for {AWAY_MIN_SECS}–{AWAY_MAX_SECS} seconds (1 minute to 24 hours), not {secs}")));
                }
                let until = now + secs as i64 * 1000;
                let plan = plan.map(clip_plan);
                match self.data.away.as_mut().filter(|_| holds) {
                    Some(w) => {
                        w.until = until;
                        w.by = by.to_string();
                        if let Some(plan) = plan {
                            w.plan = plan;
                        }
                    }
                    None => self.data.away = Some(AwayWindow { id: id(), since: now, until, ended_at: None, by: by.to_string(), ended_by: None, plan: plan.unwrap_or_default() }),
                }
            }
            None => match self.data.away.as_mut().filter(|_| holds) {
                Some(w) => {
                    w.ended_at = Some(now);
                    w.ended_by = Some(by.to_string());
                }
                None => return Ok(()),
            },
        }
        self.touch(true);
        self.presence(now, has_clients);
        Ok(())
    }

    /// Ends the window whose `until` passed (the clocks that ran only because of it stop at
    /// `until`, and a due answer an app could now give stands again), and drops a window that
    /// ended over [`AWAY_KEEP_MS`] ago. True when anything changed.
    pub fn away_tick(&mut self, now: Millis, has_clients: bool) -> bool {
        let Some(w) = self.data.away.as_mut() else {
            return false;
        };
        match w.ended_at {
            None if now >= w.until => {
                let until = w.until;
                w.ended_at = Some(until);
                self.touch(true);
                self.presence(until, has_clients);
                true
            }
            Some(ended) if now - ended >= AWAY_KEEP_MS => {
                self.data.away = None;
                self.touch(true);
                true
            }
            _ => false,
        }
    }

    pub fn set_default(&mut self, policy: AutoAnswer, now: Millis, has_clients: bool) {
        if self.data.default.as_ref() != Some(&policy) {
            self.data.default = Some(policy);
            self.touch(true);
        }
        self.presence(now, has_clients);
    }

    /// Sets (`Some`) or clears an agent's own policy.
    pub fn set_own(&mut self, agent_id: &str, policy: Option<AutoAnswer>, now: Millis, has_clients: bool) {
        let changed = match policy {
            Some(policy) => self.data.agents.insert(agent_id.to_string(), OwnPolicy { policy: policy.clone(), at: now }).is_none_or(|old| old.policy != policy),
            None => self.data.agents.remove(agent_id).is_some(),
        };
        self.touch(changed);
        self.presence(now, has_clients);
    }

    /// Forgets an agent (resumed under another id).
    pub fn forget(&mut self, agent_id: &str) {
        let a = self.data.agents.remove(agent_id).is_some();
        let p = self.data.pending.remove(agent_id).is_some();
        let n = self.data.notes.remove(agent_id).is_some();
        self.restored.remove(agent_id);
        self.touch(a || p || n);
    }

    /// The board built `agent`: starts, keeps or drops its countdown and returns what the agent
    /// shows (`Agent.autoAnswer`). `has_clients`: an app is connected to the session.
    pub fn observe(&mut self, agent: &Agent, now: Millis, has_clients: bool) -> Option<AgentAutoAnswer> {
        if agent.kind != "omp" {
            return None;
        }
        // A parked agent is not there to hear what it could not get.
        if agent.parked.is_some() {
            let dropped = self.data.notes.remove(&agent.id).is_some();
            self.touch(dropped);
        } else if let Some(n) = self.data.notes.get_mut(&agent.id) {
            n.seen_at = now;
        }
        let effective = self.effective(&agent.id);
        self.clients = has_clients;
        let apps = self.apps(now, has_clients);
        // An app would hold the clocks that want none, but the user is away.
        let away = self.away_until(now).is_some() && (has_clients || now - self.started < START_GRACE_MS);
        match (effective.as_ref().filter(|(p, _)| p.enabled), qualifying(agent).or_else(|| declinable(agent))) {
            (Some((p, _)), Some(q)) => {
                let restored = self.restored.remove(&agent.id);
                let same = self.data.pending.get(&agent.id).is_some_and(|e| e.decline == q.decline && (e.request_id == q.request_id || (restored && e.question == q.question && e.picks == q.ids)));
                if same {
                    let e = self.data.pending.get_mut(&agent.id).expect("checked above");
                    e.seen_at = now;
                    let adopted = e.request_id != q.request_id;
                    if adopted {
                        e.request_id = q.request_id;
                    }
                    let stood = no_app_only(e, p) && apps && stands_down(e);
                    let run = runs(e, p, apps);
                    let changed = set_running(e, run, now) || stood;
                    self.touch(adopted || changed);
                } else {
                    let mut e = Countdown {
                        request_id: q.request_id,
                        question: q.question,
                        picks: q.ids,
                        labels: q.labels,
                        text: q.text,
                        earlier: q.earlier,
                        since: now,
                        seen_at: now,
                        decline: q.decline,
                        ..Default::default()
                    };
                    let run = runs(&e, p, apps);
                    set_running(&mut e, run, now);
                    self.data.pending.insert(agent.id.clone(), e);
                    self.touch(true);
                }
            }
            (Some(_), None) => {
                // No qualifying question. Once the session is live that means it went away
                // (answered, its turn ended); while the link is down a resync brings it back.
                if agent.omp.as_ref().is_some_and(|o| o.link == LinkState::Live) {
                    self.restored.remove(&agent.id);
                    let gone = self.data.pending.remove(&agent.id).is_some();
                    self.touch(gone);
                } else if let Some(e) = self.data.pending.get_mut(&agent.id) {
                    e.seen_at = now;
                }
            }
            (None, _) => {
                self.restored.remove(&agent.id);
                let gone = self.data.pending.remove(&agent.id).is_some();
                self.touch(gone);
            }
        }
        let (policy, source) = effective?;
        let shown = agent.needs.as_ref().and_then(|n| n.request_id.as_deref());
        let current = self.data.pending.get(&agent.id).filter(|e| Some(e.request_id.as_str()) == shown);
        // A decline goes apart: apps before 0.10.0 would show it as a pick.
        let (decline, countdown) = match current {
            Some(e) if e.decline.is_some() => (Some(view(e, &policy, away)), None),
            Some(e) => (None, Some(view(e, &policy, away && no_app_only(e, &policy)))),
            None => (None, None),
        };
        Some(AgentAutoAnswer { policy, source, countdown, decline })
    }

    /// Starts or stops every clock for the current presence of apps (and drops countdowns whose
    /// policy went off). True when anything changed.
    pub fn presence(&mut self, now: Millis, has_clients: bool) -> bool {
        self.clients = has_clients;
        let apps = self.apps(now, has_clients);
        let mut changed = false;
        let ids: Vec<String> = self.data.pending.keys().cloned().collect();
        for id in ids {
            let Some((p, _)) = self.enabled(&id) else {
                self.data.pending.remove(&id);
                self.restored.remove(&id);
                changed = true;
                continue;
            };
            let e = self.data.pending.get_mut(&id).expect("listed above");
            // It fell due while nobody was there (or an answer is waiting for its retry) and an
            // app is here now: that is not the time to answer. The clock stands at the full wait
            // and the answer follows the moment no app is connected again.
            if no_app_only(e, &p) && apps && stands_down(e) {
                changed = true;
            }
            let run = runs(e, &p, apps);
            changed |= set_running(e, run, now);
        }
        self.touch(changed);
        changed
    }

    /// Countdowns to answer now (each handed out once until [`Core::fired`] reports back).
    /// Marks the ones that ran out as due.
    pub fn due(&mut self, now: Millis) -> Vec<Fire> {
        let mut out = Vec::new();
        let ids: Vec<String> = self.data.pending.keys().cloned().collect();
        for id in ids {
            let Some((p, source)) = self.enabled(&id) else {
                continue;
            };
            let apps = self.apps(now, self.clients);
            let restored = self.restored.contains(&id);
            let e = self.data.pending.get_mut(&id).expect("listed above");
            if e.answered || e.cancelled || e.in_flight {
                continue;
            }
            // The policy is asked again at every delivery, retries included: a countdown that fell
            // due once is no standing permission.
            if no_app_only(e, &p) && apps && stands_down(e) {
                self.changes += 1;
                continue;
            }
            if e.due_at.is_none() {
                let Some(rs) = e.running_since else { continue };
                let left = budget(e, &p) - e.elapsed_ms - (now - rs);
                if left > 0 {
                    continue;
                }
                // Due: the clock stops at the full wait.
                e.due_at = Some(now + left);
                e.elapsed_ms = budget(e, &p);
                e.running_since = None;
                self.changes += 1;
            }
            if restored || e.retry_at.is_some_and(|t| t > now) {
                continue;
            }
            e.in_flight = true;
            e.retry_at = None;
            out.push(Fire {
                agent_id: id.clone(),
                request_id: e.request_id.clone(),
                picks: e.picks.clone(),
                labels: e.labels.clone(),
                text: e.text.clone(),
                earlier: e.earlier,
                question: e.question.clone(),
                source,
                waited_ms: budget(e, &p),
                decline: e.decline,
            });
        }
        out
    }

    /// Records how the delivery of `fire` went.
    pub fn fired(&mut self, fire: &Fire, outcome: Outcome, now: Millis) {
        let Some(e) = self.data.pending.get_mut(&fire.agent_id).filter(|e| e.request_id == fire.request_id) else {
            return;
        };
        e.in_flight = false;
        match outcome {
            Outcome::Answered => e.answered = true,
            Outcome::Retry => e.retry_at = Some(now + RETRY_MS),
            Outcome::Gone => {
                self.data.pending.remove(&fire.agent_id);
            }
            Outcome::Failed => {
                e.cancelled = true;
                e.due_at = None;
            }
            Outcome::Hold => {
                e.due_at = None;
                e.retry_at = None;
            }
        }
        self.touch(true);
    }

    /// Whether the policy allows delivering `fire` now (asked right before every delivery): a
    /// decline only while no app is connected.
    pub fn permitted(&mut self, fire: &Fire, now: Millis, has_clients: bool) -> bool {
        self.clients = has_clients;
        let apps = self.apps(now, has_clients);
        self.enabled(&fire.agent_id).is_some_and(|(p, _)| !((p.only_when_no_app || fire.decline.is_some()) && apps))
    }

    /// When something next falls due or needs another look (a retry, the end of the start
    /// grace while a clock waits for it).
    pub fn next_wake(&self, now: Millis) -> Option<Millis> {
        let mut next: Option<Millis> = None;
        let mut at = |t: Millis| next = Some(next.map_or(t, |n| n.min(t)));
        for (id, e) in &self.data.pending {
            let Some((p, _)) = self.enabled(id) else {
                continue;
            };
            if e.answered || e.cancelled || e.in_flight {
                continue;
            }
            if e.due_at.is_some() {
                if !self.restored.contains(id) {
                    at(e.retry_at.unwrap_or(now));
                }
            } else if let Some(rs) = e.running_since {
                at(rs + budget(e, &p) - e.elapsed_ms);
            } else if no_app_only(e, &p) && now - self.started < START_GRACE_MS {
                at(self.started + START_GRACE_MS);
            }
        }
        // Notes go out while an app is connected and the user is not away.
        if self.clients && self.away_until(now).is_none() {
            for n in self.data.notes.values().filter(|n| n.sending == 0 && !n.items.is_empty()) {
                at(n.retry_at.unwrap_or(now));
            }
        }
        // The window ends by itself.
        if let Some(until) = self.away_until(now) {
            at(until);
        }
        next
    }

    fn entry_mut(&mut self, agent_id: &str, request_id: &str) -> Result<&mut Countdown, ApiError> {
        self.data
            .pending
            .get_mut(agent_id)
            .filter(|e| e.request_id == request_id)
            .ok_or_else(|| ApiError::new("not_found", "this question has no decide-for-me countdown (it was answered, or decide for me is off)"))
    }

    /// `agent.autoAnswerCancel`: the question waits for a person.
    pub fn cancel(&mut self, agent_id: &str, request_id: &str, now: Millis) -> Result<(), ApiError> {
        let e = self.entry_mut(agent_id, request_id)?;
        if e.answered || e.in_flight || e.due_at.is_some() {
            return Err(ApiError::new("busy", "decide for me is already answering this question"));
        }
        if !e.cancelled {
            set_running(e, false, now);
            e.cancelled = true;
            self.touch(true);
        }
        Ok(())
    }

    /// `agent.autoAnswerPostpone`: `secs` more to wait (what is left is capped at 24 hours); a
    /// cancelled countdown, or one waiting to deliver its answer, starts again with `secs` left.
    pub fn postpone(&mut self, agent_id: &str, request_id: &str, secs: u32, now: Millis, has_clients: bool) -> Result<(), ApiError> {
        if secs == 0 || secs > AUTO_ANSWER_MAX_SECS {
            return Err(ApiError::new("invalid_params", format!("postpone by 1–{AUTO_ANSWER_MAX_SECS} seconds")));
        }
        let Some((p, _)) = self.enabled(agent_id) else {
            return Err(self.entry_mut(agent_id, request_id).err().unwrap_or_else(off));
        };
        let apps = self.apps(now, has_clients);
        let e = self.entry_mut(agent_id, request_id)?;
        if e.answered || e.in_flight {
            return Err(ApiError::new("busy", "decide for me is already answering this question"));
        }
        let counted = e.elapsed_ms + e.running_since.map_or(0, |rs| (now - rs).max(0));
        let left = budget(e, &p) - counted;
        let base = if e.cancelled || e.due_at.is_some() { 0 } else { left.max(0) };
        let want = (base + secs as i64 * 1000).min(MAX_MS);
        e.extra_ms += want - left;
        e.cancelled = false;
        e.due_at = None;
        e.retry_at = None;
        let run = runs(e, &p, apps);
        set_running(e, run, now);
        self.touch(true);
        Ok(())
    }

    /// Drops what belongs to agents the board no longer knows (`keep`: every agent id it shows,
    /// parked ones included): countdowns not seen for [`STALE_MS`], own policies set over
    /// [`SWEEP_GRACE_MS`] ago.
    pub fn sweep(&mut self, keep: &HashSet<String>, now: Millis) -> usize {
        let before = self.data.pending.len() + self.data.agents.len() + self.data.notes.len();
        self.data.pending.retain(|id, e| keep.contains(id) || now - e.seen_at < STALE_MS);
        self.data.agents.retain(|id, o| keep.contains(id) || now - o.at < SWEEP_GRACE_MS);
        self.data.notes.retain(|id, n| keep.contains(id) || n.sending > 0 || now - n.seen_at < STALE_MS);
        self.restored.retain(|id| self.data.pending.contains_key(id));
        let gone = before - self.data.pending.len() - self.data.agents.len() - self.data.notes.len();
        self.touch(gone > 0);
        gone
    }

    // ───────────────────────────── notes ─────────────────────────────

    /// `agent_id` could not get `item` (declined: nobody could be reached; `away`: while the user
    /// was away); it hears of it once an app is connected again and the user is not away.
    pub fn add_note(&mut self, agent_id: &str, item: String, away: bool, now: Millis) {
        let n = self.data.notes.entry(agent_id.to_string()).or_default();
        n.items.push(item);
        n.seen_at = now;
        n.away |= away;
        // The oldest go first, never one handed out already (`sending` accounts for those).
        let over = (n.items.len() - n.sending).saturating_sub(NOTE_ITEMS_MAX);
        n.items.drain(n.sending..n.sending + over);
        self.touch(true);
    }

    /// The notes to deliver now: only while an app is connected (tf-hostd's start grace does not
    /// count: nobody is there yet) and the user is not away (an app may stay connected then). Each
    /// is handed out once until [`Core::note_done`] reports back; save before sending them (a note
    /// handed out when tf-hostd stops is never sent again).
    pub fn notes_due(&mut self, now: Millis, has_clients: bool) -> Vec<NoteFire> {
        self.clients = has_clients;
        if !has_clients || self.away_until(now).is_some() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (id, n) in &mut self.data.notes {
            if n.sending > 0 || n.items.is_empty() || n.retry_at.is_some_and(|t| t > now) {
                continue;
            }
            n.sending = n.items.len();
            n.retry_at = None;
            out.push(NoteFire { agent_id: id.clone(), items: n.items.clone(), away: n.away });
        }
        self.touch(!out.is_empty());
        out
    }

    /// Records how the delivery of `fire` went.
    pub fn note_done(&mut self, fire: &NoteFire, outcome: NoteOutcome, now: Millis) {
        let Some(n) = self.data.notes.get_mut(&fire.agent_id) else {
            return;
        };
        match outcome {
            NoteOutcome::Delivered => {
                n.items.drain(..n.sending.min(n.items.len()));
                n.sending = 0;
                // What was declined since it was handed out waits for the next connection.
                if n.items.is_empty() {
                    self.data.notes.remove(&fire.agent_id);
                }
            }
            NoteOutcome::Retry => {
                n.sending = 0;
                n.retry_at = Some(now + RETRY_MS);
            }
            NoteOutcome::Gone => {
                self.data.notes.remove(&fire.agent_id);
            }
        }
        self.touch(true);
    }

    // ───────────────────────────── review items ─────────────────────────────

    /// Records a question decide for me answered: a review item until someone looks at it.
    pub fn decided(&mut self, d: AutoDecision, now: Millis) {
        self.data.decisions.push(Decided { decision: d, reviewed_at: None, reviewed_by: None });
        trim(&mut self.data.decisions, now);
        self.touch(true);
    }

    /// The review items nobody marked reviewed yet, oldest first: the answers sent
    /// (`HostInfo.decisions`), and the requests declined while nobody was connected
    /// (`HostInfo.declines`).
    pub fn review_items(&self) -> (Vec<AutoDecision>, Vec<AutoDecision>) {
        let mut out: Vec<AutoDecision> = self.data.decisions.iter().filter(|d| d.reviewed_at.is_none()).map(|d| d.decision.clone()).collect();
        out.sort_by_key(|d| d.at);
        out.into_iter().partition(|d| !d.declined)
    }

    /// `host.autoAnswerReview`: marks the items `ids` (with `all`: every one) reviewed on device
    /// `by`. Returns those that were unreviewed until now: their ids and their notifications.
    pub fn review(&mut self, ids: &[String], all: bool, now: Millis, by: &str) -> Vec<(String, Option<String>)> {
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut out = Vec::new();
        for d in self.data.decisions.iter_mut().filter(|d| d.reviewed_at.is_none() && (all || wanted.contains(d.decision.id.as_str()))) {
            d.reviewed_at = Some(now);
            d.reviewed_by = Some(by.to_string());
            out.push((d.decision.id.clone(), d.decision.notification_id.clone()));
        }
        self.touch(!out.is_empty());
        out
    }

    /// Drops review items past [`DECISION_KEEP_MS`]; true when any went.
    pub fn expire_decisions(&mut self, now: Millis) -> bool {
        let gone = trim(&mut self.data.decisions, now);
        self.touch(gone);
        gone
    }
}

fn off() -> ApiError {
    ApiError::new("not_found", "decide for me is off for this agent")
}

/// A plan as the window keeps it: at most [`AWAY_PLAN_MAX`] items, every text clipped.
fn clip_plan(mut plan: Vec<AwayPlanItem>) -> Vec<AwayPlanItem> {
    plan.truncate(AWAY_PLAN_MAX);
    for item in &mut plan {
        item.kind = crate::util::clip(&item.kind, 24);
        item.label = crate::util::clip(&item.label, 200);
        item.agent_id = item.agent_id.as_deref().map(|id| crate::util::clip(id, 200));
    }
    plan
}

/// Keeps the review items younger than [`DECISION_KEEP_MS`] and at most [`DECISIONS_MAX`] of
/// them: past the cap the oldest reviewed ones go first, then the oldest unreviewed. True when
/// any went.
fn trim(items: &mut Vec<Decided>, now: Millis) -> bool {
    let before = items.len();
    items.retain(|d| now - d.decision.at < DECISION_KEEP_MS);
    let mut over = items.len().saturating_sub(DECISIONS_MAX);
    if over > 0 {
        items.retain(|d| {
            let drop = over > 0 && d.reviewed_at.is_some();
            over -= usize::from(drop);
            !drop
        });
        items.drain(..over);
    }
    items.len() != before
}

/// The wait of a countdown under `p` (ms).
fn budget(e: &Countdown, p: &AutoAnswer) -> i64 {
    p.after_secs as i64 * 1000 + e.extra_ms
}

/// The clock of `e` stands while an app is connected: the policy says so, or it declines (a
/// request is declined only when nobody can be reached).
fn no_app_only(e: &Countdown, p: &AutoAnswer) -> bool {
    p.only_when_no_app || e.decline.is_some()
}

/// Whether the clock of `e` runs under `p`.
fn runs(e: &Countdown, p: &AutoAnswer, apps: bool) -> bool {
    !e.cancelled && !e.answered && e.due_at.is_none() && !(no_app_only(e, p) && apps)
}

/// A countdown that fell due, and whose answer is not being delivered right now, stands again
/// (the full wait counted, the clock still): it is due again the moment the policy allows an
/// answer. True when it did.
fn stands_down(e: &mut Countdown) -> bool {
    if e.due_at.is_none() || e.answered || e.in_flight {
        return false;
    }
    e.due_at = None;
    e.retry_at = None;
    true
}

/// Starts or stops the clock of `e`; true when it changed.
fn set_running(e: &mut Countdown, run: bool, now: Millis) -> bool {
    match (run, e.running_since) {
        (true, None) => {
            e.running_since = Some(now);
            true
        }
        (false, Some(rs)) => {
            e.elapsed_ms += (now - rs).max(0);
            e.running_since = None;
            true
        }
        _ => false,
    }
}

/// What the board shows of a countdown (`away`: it counts only because the user is away). Stable
/// while nothing changes (a running clock shows its deadline, a standing one what is left), so
/// rebuilds patch nothing in between.
fn view(e: &Countdown, p: &AutoAnswer, away: bool) -> AutoAnswerCountdown {
    let left = budget(e, p) - e.elapsed_ms;
    let (status, deadline, remaining_ms) = if e.answered || e.in_flight || e.due_at.is_some() {
        (AutoAnswerStatus::Answering, e.due_at, None)
    } else if e.cancelled {
        (AutoAnswerStatus::Cancelled, None, Some(left.max(0)))
    } else if let Some(rs) = e.running_since {
        (AutoAnswerStatus::Counting, Some(rs + left), None)
    } else {
        (AutoAnswerStatus::WaitingForNoApp, None, Some(left.max(0)))
    };
    let away = away && matches!(status, AutoAnswerStatus::Counting | AutoAnswerStatus::Answering);
    AutoAnswerCountdown { request_id: e.request_id.clone(), status, deadline, remaining_ms, picks: e.labels.clone(), earlier: e.earlier, decline: e.decline.is_some(), away }
}

/// A review item for tests: ★ "Use SQLite" of "Which database?", notification `n-<id>`.
#[cfg(test)]
pub(crate) fn sample_decision(id: &str, at: Millis) -> AutoDecision {
    use tf_proto::autoanswer::AutoDecisionOption;
    let opt = |label: &str, rec: bool| AutoDecisionOption { label: label.into(), recommended: rec, picked: rec };
    AutoDecision {
        id: id.into(),
        agent_id: "a1".into(),
        agent_name: "push".into(),
        request_id: "7".into(),
        title: "Question".into(),
        question: "Which database?".into(),
        options: vec![opt("Use SQLite", true), opt("Use Postgres", false)],
        multi: false,
        text: None,
        earlier: false,
        declined: false,
        away: false,
        at,
        waited_ms: 20 * 60_000,
        source: AutoAnswerSource::Host,
        session_id: Some("s-1".into()),
        session_file: Some("/s/push.jsonl".into()),
        cwd: Some("/w/push".into()),
        notification_id: Some(format!("n-{id}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tf_proto::model::{NeedsOption, NeedsYou, OptionTone};
    use tf_proto::session::AskStep;

    const MIN: Millis = 60_000;
    /// Past the start grace.
    const T0: Millis = 1_000_000;

    fn policy(mins: u32, only_when_no_app: bool) -> AutoAnswer {
        AutoAnswer { enabled: true, after_secs: mins * 60, only_when_no_app }
    }

    /// An option as the replica maps it: a recommended one keeps omp's exact label as its id.
    fn opt(label: &str, recommended: bool) -> NeedsOption {
        let id = if recommended { format!("{label} (Recommended)") } else { label.to_string() };
        NeedsOption { id, label: label.into(), description: None, recommended, tone: OptionTone::Neutral }
    }

    fn needs(kind: NeedsKind, req: &str, options: Vec<NeedsOption>, multi: bool) -> NeedsYou {
        NeedsYou {
            kind,
            request_id: Some(req.into()),
            since: 0,
            title: "Question".into(),
            question: "Which database?".into(),
            detail: None,
            options,
            multi,
            allow_other: true,
            allow_chat: true,
            command: None,
            answerable: true,
            context: None,
            step: None,
            browser: false,
            secret: None,
        }
    }

    fn ask(req: &str) -> NeedsYou {
        needs(NeedsKind::Ask, req, vec![opt("Use SQLite", true), opt("Use Postgres", false)], false)
    }

    fn agent(id: &str, needs: Option<NeedsYou>, link: LinkState) -> Agent {
        let mut a: Agent = serde_json::from_value(json!({
            "id": id, "name": id, "kind": "omp", "paneId": "p1", "tabId": "t1", "workspaceId": "w1",
            "state": "blocked", "stateSince": 0, "column": "needs", "archived": false, "turns": 1, "title": "task",
            "omp": { "link": "live", "bridge": true, "fast": false, "mode": "normal", "queue": { "steering": [], "followUp": [] } },
            "live": { "streaming": false, "thinking": false }
        }))
        .unwrap();
        a.needs = needs;
        a.omp.as_mut().unwrap().link = link;
        a
    }

    fn live(id: &str, needs: Option<NeedsYou>) -> Agent {
        agent(id, needs, LinkState::Live)
    }

    /// A session whose host default is `p`, started long before `T0`.
    fn core_with(p: AutoAnswer) -> Core {
        let mut c = Core::new(SessionData::default(), 0);
        c.set_default(p, 0, false);
        c
    }

    fn countdown(c: &mut Core, a: &Agent, now: Millis, apps: bool) -> AutoAnswerCountdown {
        c.observe(a, now, apps).and_then(|v| v.countdown).expect("a countdown")
    }

    #[test]
    fn policy_matrix() {
        let a = live("a1", Some(ask("7")));
        // Host default off, nothing of its own: nothing to show.
        let mut c = Core::new(SessionData::default(), 0);
        assert_eq!(c.observe(&a, T0, false), None);
        // Host default on.
        c.set_default(policy(20, false), T0, false);
        let v = c.observe(&a, T0, false).unwrap();
        assert_eq!((v.source, v.policy.after_secs), (AutoAnswerSource::Host, 1200));
        assert_eq!(v.countdown.unwrap().deadline, Some(T0 + 20 * MIN));
        // The agent's own policy wins, also when it is off.
        c.set_own("a1", Some(AutoAnswer { enabled: false, ..policy(5, false) }), T0, false);
        let v = c.observe(&a, T0, false).unwrap();
        assert_eq!((v.source, v.policy.enabled, v.countdown), (AutoAnswerSource::Agent, false, None));
        // Its own on while the host default is off.
        c.set_default(AutoAnswer { enabled: false, ..policy(20, false) }, T0, false);
        c.set_own("a1", Some(policy(5, false)), T0, false);
        assert_eq!(countdown(&mut c, &a, T0, false).deadline, Some(T0 + 5 * MIN));
        // Back to the host default (off): no countdown, nothing shown.
        c.set_own("a1", None, T0, false);
        assert_eq!(c.observe(&a, T0, false), None);
        assert!(c.data().pending.is_empty());
        // Non-omp agents never take part.
        c.set_default(policy(20, false), T0, false);
        let mut claude = a.clone();
        claude.kind = "claude".into();
        assert_eq!(c.observe(&claude, T0, false), None);
    }

    /// What decide for me does with each request: answers an ask with ★; declines, once nobody
    /// could be reached, every other request an app can answer (approvals, confirmations, browser
    /// and secret requests, free-text inputs, asks without ★); leaves plan reviews, terminal-only
    /// prompts and waits alone. Answers and declines show apart (`countdown`, `decline`).
    #[test]
    fn which_requests_are_answered_declined_or_left_alone() {
        let kind_of = |n: NeedsYou| {
            let a = live("a1", Some(n));
            (qualifying(&a).is_some(), declinable(&a).and_then(|q| q.decline))
        };
        let rec = |kind| needs(kind, "1", vec![opt("Approve", true), opt("Deny", false)], false);
        assert_eq!(kind_of(ask("1")), (true, None));
        assert_eq!(kind_of(rec(NeedsKind::Approval)), (false, Some(Declinable::Approval)), "an approval's ★ is never picked");
        assert_eq!(kind_of(rec(NeedsKind::Confirm)), (false, Some(Declinable::Confirm)));
        assert_eq!(kind_of(needs(NeedsKind::Input, "1", vec![], false)), (false, Some(Declinable::Input)));
        // An ask without a recommendation.
        assert_eq!(kind_of(needs(NeedsKind::Ask, "2", vec![opt("A", false), opt("B", false)], false)), (false, Some(Declinable::Ask)));
        // A secret request, whatever its kind and options say: declined, never answered.
        let mut secret = ask("5");
        secret.secret = Some(tf_proto::SecretAsk { name: Some("TOKEN".into()), reason: None, multiline: false });
        assert_eq!(kind_of(secret), (false, Some(Declinable::Secret)));
        let browser = NeedsYou { browser: true, ..needs(NeedsKind::Confirm, "browser-1", vec![opt("Allow", false), opt("Deny", false)], false) };
        assert_eq!(kind_of(browser), (false, Some(Declinable::Browser)));
        // A `<booldeck>` card has no ★: declined like any ask without one, also when Back (undo)
        // brought it up again with the side it had.
        let mut card = needs(NeedsKind::Ask, "6", vec![opt("Yes", false), opt("No", false)], false);
        let side = tf_proto::SwipeCard { yes: "Yes".into(), no: "No".into(), content: None };
        card.step =
            Some(AskStep { index: 1, total: 3, can_back: true, choices: vec!["No".into()], text: None, can_skip: true, can_finish: true, answered: Some(1), can_decline: false, card: Some(side) });
        assert_eq!(kind_of(card), (false, Some(Declinable::Ask)));
        // Left alone: plan reviews, terminal-only waits and prompts, errors.
        for kind in [NeedsKind::PlanReview, NeedsKind::Blocked, NeedsKind::Error] {
            assert_eq!(kind_of(rec(kind)), (false, None), "{kind:?}");
        }
        let mut term = rec(NeedsKind::Approval);
        term.answerable = false;
        assert_eq!(kind_of(term), (false, None));
        // A suggested reply (§3.42) is the user's own message: never answered, never declined,
        // even with a ★ among its replies.
        assert_eq!(kind_of(ask("reply:3f2a9c")), (false, None));
        assert_eq!(kind_of(needs(NeedsKind::Ask, "reply:3f2a9d", vec![opt("Yes, go ahead", false), opt("No, stop here", false)], false)), (false, None));
        let mut c = core_with(policy(1, false));
        // A parked agent has no requests; a non-omp agent takes no part.
        let mut parked = live("a1", Some(rec(NeedsKind::Approval)));
        parked.parked = Some(serde_json::from_value(json!({ "at": 0, "sessionFile": "/s.jsonl" })).unwrap());
        assert_eq!(declinable(&parked), None);
        let v = c.observe(&parked, T0, false).unwrap();
        assert_eq!((v.countdown, v.decline), (None, None));
        let mut claude = live("a1", Some(rec(NeedsKind::Approval)));
        claude.kind = "claude".into();
        assert_eq!(c.observe(&claude, T0, false), None);
        assert!(c.data().pending.is_empty());
        // The board: an ask's countdown in `countdown`, a decline's in `decline` (apps before
        // 0.10.0 would show it as a pick).
        let v = c.observe(&live("a1", Some(ask("7"))), T0, false).unwrap();
        assert!(v.countdown.is_some() && v.decline.is_none());
        let v = c.observe(&live("a1", Some(rec(NeedsKind::Approval))), T0, false).unwrap();
        let d = v.decline.expect("a decline countdown");
        assert!(v.countdown.is_none() && d.decline && d.picks.is_empty());
        assert_eq!((d.status, d.deadline), (AutoAnswerStatus::Counting, Some(T0 + MIN)));
        let f = c.due(T0 + MIN).remove(0);
        assert_eq!((f.decline, f.picks.is_empty()), (Some(Declinable::Approval), true));
    }

    /// A decline counts only while no app is connected, whatever the policy's own rule says: an
    /// app could answer it. An ask under the same policy counts with apps connected.
    #[test]
    fn a_decline_counts_only_while_no_app_is_connected() {
        let mut c = core_with(policy(20, false));
        let approval = live("a1", Some(needs(NeedsKind::Approval, "9", vec![opt("Approve", true), opt("Deny", false)], false)));
        let decline = |c: &mut Core, now, apps| c.observe(&approval, now, apps).and_then(|v| v.decline).expect("a decline countdown");
        // Asked while an app is connected: it stands at the full wait.
        let d = decline(&mut c, T0, true);
        assert_eq!((d.status, d.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, Some(20 * MIN)));
        assert!(c.due(T0 + 60 * MIN).is_empty());
        // The ask of another agent counts meanwhile.
        assert_eq!(countdown(&mut c, &live("a2", Some(ask("7"))), T0, true).status, AutoAnswerStatus::Counting);
        // No app from +30: due at +50, and only then.
        c.presence(T0 + 30 * MIN, false);
        assert_eq!(decline(&mut c, T0 + 31 * MIN, false).deadline, Some(T0 + 50 * MIN));
        // An app drops by at +40 (10 left): the clock stands until it is gone again.
        c.presence(T0 + 40 * MIN, true);
        assert_eq!(decline(&mut c, T0 + 45 * MIN, true).remaining_ms, Some(10 * MIN));
        let fires = c.due(T0 + 45 * MIN);
        assert!(fires.iter().all(|f| f.agent_id == "a2"), "only the ask: {fires:?}");
        c.presence(T0 + 50 * MIN, false);
        assert!(c.due(T0 + 60 * MIN - 1).is_empty());
        let f = c.due(T0 + 60 * MIN).remove(0);
        assert_eq!((f.agent_id.as_str(), f.decline, f.waited_ms), ("a1", Some(Declinable::Approval), 20 * MIN));
        // Every delivery asks again: an app that connected meanwhile holds it.
        assert!(!c.permitted(&f, T0 + 60 * MIN, true));
        assert!(c.permitted(&f, T0 + 60 * MIN, false));
        c.fired(&f, Outcome::Hold, T0 + 60 * MIN);
        assert_eq!(decline(&mut c, T0 + 61 * MIN, true).status, AutoAnswerStatus::WaitingForNoApp);
        // tf-hostd's start grace counts as an app: nothing is declined right after a restart.
        let mut c = Core::new(SessionData::default(), T0);
        c.set_default(policy(1, false), T0, false);
        assert_eq!(decline(&mut c, T0 + 1_000, false).status, AutoAnswerStatus::WaitingForNoApp);
        assert_eq!(c.next_wake(T0 + 1_000), Some(T0 + START_GRACE_MS));
    }

    /// Decide for me off (the host default, or the agent's own `enabled: false`): nothing is
    /// declined, a pending decline goes away.
    #[test]
    fn a_policy_that_is_off_declines_nothing() {
        let approval = live("a1", Some(needs(NeedsKind::Approval, "9", vec![opt("Approve", true), opt("Deny", false)], false)));
        let mut c = Core::new(SessionData::default(), 0);
        assert_eq!(c.observe(&approval, T0, false), None);
        c.set_default(policy(1, false), T0, false);
        assert!(c.observe(&approval, T0, false).unwrap().decline.is_some());
        c.set_own("a1", Some(AutoAnswer { enabled: false, ..policy(1, false) }), T0 + 1, false);
        assert!(c.data().pending.is_empty());
        let v = c.observe(&approval, T0 + 2, false).unwrap();
        assert_eq!((v.countdown, v.decline), (None, None));
        assert!(c.due(T0 + 60 * MIN).is_empty());
    }

    /// What an agent could not get while nobody was connected goes to it once an app is: all of
    /// it in one note, once; a note that could not go waits for the next attempt; one handed out
    /// when tf-hostd stopped never goes again; one not handed out yet survives the restart.
    #[test]
    fn a_note_goes_out_once_when_an_app_connects() {
        let mut c = core_with(policy(1, false));
        c.add_note("a1", "the approval “A”".into(), false, T0);
        c.add_note("a1", "your request for the secret TOKEN".into(), false, T0 + 1);
        // Nobody to tell yet.
        assert!(c.notes_due(T0 + 2, false).is_empty());
        assert_eq!(c.next_wake(T0 + 2), None);
        // An app connects: one note with both, handed out once.
        let n = c.notes_due(T0 + 3, true);
        assert_eq!(n, [NoteFire { agent_id: "a1".into(), items: vec!["the approval “A”".into(), "your request for the secret TOKEN".into()], away: false }]);
        assert!(c.notes_due(T0 + 4, true).is_empty(), "in flight");
        // The agent waits for an answer: it goes again later, while an app is connected.
        c.note_done(&n[0], NoteOutcome::Retry, T0 + 5);
        assert!(c.notes_due(T0 + 5 + RETRY_MS - 1, true).is_empty());
        assert_eq!(c.next_wake(T0 + 6), Some(T0 + 5 + RETRY_MS));
        let n = c.notes_due(T0 + 5 + RETRY_MS, true);
        assert_eq!(n[0].items.len(), 2);
        // Delivered: never again.
        c.note_done(&n[0], NoteOutcome::Delivered, T0 + 6 + RETRY_MS);
        assert!(c.data().notes.is_empty());
        assert!(c.notes_due(T0 + MIN, true).is_empty());
        // Declined while one was on its way: the next note has only that one.
        c.add_note("a1", "the confirmation “B”".into(), false, T0 + MIN);
        let n = c.notes_due(T0 + MIN, true);
        c.add_note("a1", "your question “C”".into(), false, T0 + MIN + 1);
        c.note_done(&n[0], NoteOutcome::Delivered, T0 + MIN + 2);
        assert_eq!(c.notes_due(T0 + MIN + 3, true)[0].items, ["your question “C”"]);
        // Gone (the agent ended): dropped.
        let n = NoteFire { agent_id: "a1".into(), items: vec![], away: false };
        c.note_done(&n, NoteOutcome::Gone, T0 + MIN + 4);
        assert!(c.data().notes.is_empty());

        // A restart: a note not handed out yet survives it; one handed out does not go again.
        let mut c = core_with(policy(1, false));
        c.add_note("a1", "the approval “A”".into(), false, T0);
        c.add_note("a2", "the approval “B”".into(), false, T0);
        let saved: SessionData = serde_json::from_str(&serde_json::to_string(&c.take_dirty().unwrap()).unwrap()).unwrap();
        let mut back = Core::new(saved, T0 + MIN);
        let n = back.notes_due(T0 + MIN, true);
        assert_eq!(n.iter().map(|n| n.agent_id.as_str()).collect::<Vec<_>>(), ["a1", "a2"]);
        // Handed out, saved (the worker saves before sending), then tf-hostd stopped.
        let saved: SessionData = serde_json::from_str(&serde_json::to_string(&back.take_dirty().unwrap()).unwrap()).unwrap();
        let mut again = Core::new(saved, T0 + 2 * MIN);
        assert!(again.notes_due(T0 + 2 * MIN, true).is_empty(), "never twice");
        assert!(again.data().notes.is_empty() && again.is_dirty());
    }

    /// Notes of agents gone from the board go with them; a parked agent hears nothing.
    #[test]
    fn notes_of_gone_or_parked_agents_are_dropped() {
        let mut c = core_with(policy(1, false));
        c.add_note("gone", "x".into(), false, T0);
        c.add_note("p", "y".into(), false, T0);
        let mut parked = live("p", None);
        parked.parked = Some(serde_json::from_value(json!({ "at": 0, "sessionFile": "/s.jsonl" })).unwrap());
        c.observe(&parked, T0 + 1, false);
        assert!(!c.data().notes.contains_key("p"));
        assert_eq!(c.sweep(&HashSet::new(), T0 + STALE_MS - 1), 0);
        assert_eq!(c.sweep(&HashSet::new(), T0 + STALE_MS), 1);
        assert!(c.data().notes.is_empty());
    }

    /// A declined request is a review item of its own list (`HostInfo.declines`), reviewed like
    /// the answers.
    #[test]
    fn declines_are_review_items_apart_from_the_answers() {
        let mut c = core_with(policy(20, false));
        c.decided(sample_decision("d1", T0), T0);
        c.decided(AutoDecision { declined: true, ..sample_decision("x1", T0 + 1) }, T0 + 1);
        let (answers, declines) = c.review_items();
        assert_eq!((answers.len(), answers[0].id.as_str(), declines.len(), declines[0].id.as_str()), (1, "d1", 1, "x1"));
        c.review(&["x1".into()], false, T0 + 2, "Desk");
        assert!(c.review_items().1.is_empty());
    }

    /// A decline countdown keeps what it is across a restart and adopts its request again.
    #[test]
    fn a_decline_countdown_survives_a_restart() {
        let mut c = core_with(policy(20, false));
        let approval = |req: &str| live("a1", Some(needs(NeedsKind::Approval, req, vec![opt("Approve", true), opt("Deny", false)], false)));
        c.observe(&approval("9"), T0, false);
        let saved: SessionData = serde_json::from_str(&serde_json::to_string(&c.take_dirty().unwrap()).unwrap()).unwrap();
        let mut c = Core::new(saved, T0 + 30 * MIN);
        let d = c.observe(&approval("12"), T0 + 30 * MIN + START_GRACE_MS, false).and_then(|v| v.decline).expect("adopted");
        assert_eq!(d.request_id, "12");
        let f = c.due(T0 + 30 * MIN + START_GRACE_MS).remove(0);
        assert_eq!((f.request_id.as_str(), f.decline), ("12", Some(Declinable::Approval)));
    }

    #[test]
    fn picks_first_recommended_or_every_recommended_of_a_multi_select() {
        let one = needs(NeedsKind::Ask, "1", vec![opt("A", false), opt("B", true), opt("C", true)], false);
        let q = qualifying(&live("a", Some(one))).unwrap();
        assert_eq!((q.ids, q.labels), (vec!["B (Recommended)".to_string()], vec!["B".to_string()]));
        let multi = needs(NeedsKind::Ask, "1", vec![opt("A", true), opt("B", false), opt("C", true)], true);
        assert_eq!(qualifying(&live("a", Some(multi))).unwrap().labels, ["A", "C"]);
    }

    /// A question that already has the user's answer (Back reopened it, or it came up again) gets
    /// that answer, not ★: picks, or the typed text. One without (a first visit) gets ★. Before,
    /// ★ replaced the user's own answer.
    #[test]
    fn a_question_with_an_earlier_answer_gets_that_answer() {
        let with = |req: &str, choices: &[&str], text: Option<&str>| {
            let mut n = ask(req);
            n.step = Some(AskStep {
                index: 1,
                total: 3,
                can_back: true,
                choices: choices.iter().map(|c| c.to_string()).collect(),
                text: text.map(str::to_owned),
                can_skip: false,
                can_finish: false,
                answered: None,
                can_decline: false,
                card: None,
            });
            live("a1", Some(n))
        };
        let mut c = core_with(policy(20, false));
        let cd = countdown(&mut c, &with("7", &["Use Postgres"], None), T0, false);
        assert_eq!((cd.picks.as_slice(), cd.earlier), (&["Use Postgres".to_string()][..], true));
        let fire = c.due(T0 + 20 * MIN).remove(0);
        assert_eq!((fire.picks.as_slice(), fire.text.as_deref(), fire.earlier), (&["Use Postgres".to_string()][..], None, true));
        let mut c = core_with(policy(20, false));
        let cd = countdown(&mut c, &with("8", &[], Some("MySQL 8")), T0, false);
        assert_eq!((cd.picks.as_slice(), cd.earlier), (&["MySQL 8".to_string()][..], true));
        let fire = c.due(T0 + 20 * MIN).remove(0);
        assert_eq!((fire.picks.is_empty(), fire.text.as_deref()), (true, Some("MySQL 8")));
        let mut c = core_with(policy(20, false));
        let cd = countdown(&mut c, &with("9", &[], None), T0, false);
        assert_eq!((cd.picks.as_slice(), cd.earlier), (&["Use SQLite".to_string()][..], false));
        assert_eq!(c.due(T0 + 20 * MIN).remove(0).picks, ["Use SQLite (Recommended)"]);
    }

    #[test]
    fn fires_at_the_deadline_once() {
        let mut c = core_with(policy(20, false));
        let a = live("a1", Some(ask("7")));
        let cd = countdown(&mut c, &a, T0, false);
        assert_eq!((cd.status, cd.deadline, cd.picks.as_slice()), (AutoAnswerStatus::Counting, Some(T0 + 20 * MIN), &["Use SQLite".to_string()][..]));
        assert_eq!(c.next_wake(T0), Some(T0 + 20 * MIN));
        // Rebuilds in between change nothing (no patch churn).
        assert_eq!(countdown(&mut c, &a, T0 + 5 * MIN, false), cd);
        assert!(c.due(T0 + 20 * MIN - 1).is_empty());
        let fires = c.due(T0 + 20 * MIN);
        assert_eq!(fires.len(), 1);
        assert_eq!((fires[0].picks.as_slice(), fires[0].waited_ms), (&["Use SQLite (Recommended)".to_string()][..], 20 * MIN));
        assert_eq!(countdown(&mut c, &a, T0 + 20 * MIN, false).status, AutoAnswerStatus::Answering);
        // In flight: never handed out twice.
        assert!(c.due(T0 + 21 * MIN).is_empty());
        c.fired(&fires[0], Outcome::Answered, T0 + 20 * MIN);
        assert!(c.due(T0 + 30 * MIN).is_empty());
        assert_eq!(c.next_wake(T0 + 30 * MIN), None);
        // The question goes away: the countdown with it.
        c.observe(&live("a1", None), T0 + 21 * MIN, false);
        assert!(c.data().pending.is_empty());
        // A new question starts a new countdown.
        assert_eq!(countdown(&mut c, &live("a1", Some(ask("8"))), T0 + 22 * MIN, false).deadline, Some(T0 + 42 * MIN));
    }

    #[test]
    fn retries_while_the_link_is_down_and_gives_up_on_refusals() {
        let mut c = core_with(policy(1, false));
        countdown(&mut c, &live("a1", Some(ask("7"))), T0, false);
        let f = c.due(T0 + MIN).pop().unwrap();
        c.fired(&f, Outcome::Retry, T0 + MIN);
        assert!(c.due(T0 + MIN + RETRY_MS - 1).is_empty());
        assert_eq!(c.next_wake(T0 + MIN), Some(T0 + MIN + RETRY_MS));
        let f = c.due(T0 + MIN + RETRY_MS).pop().unwrap();
        c.fired(&f, Outcome::Failed, T0 + MIN + RETRY_MS);
        assert_eq!(countdown(&mut c, &live("a1", Some(ask("7"))), T0 + 2 * MIN, false).status, AutoAnswerStatus::Cancelled);
        assert!(c.due(T0 + 60 * MIN).is_empty());
        // Gone: answered elsewhere meanwhile.
        let mut c = core_with(policy(1, false));
        countdown(&mut c, &live("a1", Some(ask("7"))), T0, false);
        let f = c.due(T0 + MIN).pop().unwrap();
        c.fired(&f, Outcome::Gone, T0 + MIN);
        assert!(c.data().pending.is_empty());
    }

    #[test]
    fn counts_only_while_no_app_is_connected() {
        let mut c = core_with(policy(20, true));
        let a = live("a1", Some(ask("7")));
        // Asked while an app is connected: it stands at the full wait.
        let cd = countdown(&mut c, &a, T0, true);
        assert_eq!((cd.status, cd.deadline, cd.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, None, Some(20 * MIN)));
        assert!(c.due(T0 + 60 * MIN).is_empty());
        assert_eq!(c.next_wake(T0 + 60 * MIN), None);
        // The last app disconnects at +60: the clock runs from there.
        assert!(c.presence(T0 + 60 * MIN, false));
        assert_eq!(countdown(&mut c, &a, T0 + 61 * MIN, false).deadline, Some(T0 + 80 * MIN));
        // An app connects at +70 (10 left): it stops; it disconnects at +90: 10 left again.
        assert!(c.presence(T0 + 70 * MIN, true));
        assert!(!c.presence(T0 + 75 * MIN, true));
        let cd = countdown(&mut c, &a, T0 + 75 * MIN, true);
        assert_eq!((cd.status, cd.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, Some(10 * MIN)));
        assert!(c.due(T0 + 89 * MIN).is_empty());
        c.presence(T0 + 90 * MIN, false);
        assert_eq!(c.next_wake(T0 + 90 * MIN), Some(T0 + 100 * MIN));
        assert!(c.due(T0 + 100 * MIN - 1).is_empty());
        assert_eq!(c.due(T0 + 100 * MIN).len(), 1);
    }

    #[test]
    fn a_policy_without_the_app_rule_counts_with_apps_connected() {
        let mut c = core_with(policy(20, false));
        let a = live("a1", Some(ask("7")));
        assert_eq!(countdown(&mut c, &a, T0, true).deadline, Some(T0 + 20 * MIN));
        assert!(!c.presence(T0 + MIN, true));
        assert_eq!(c.due(T0 + 20 * MIN).len(), 1);
    }

    #[test]
    fn rebuilds_apply_presence_too() {
        // The board's rebuild sees an app connect before the worker does.
        let mut c = core_with(policy(10, true));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        let cd = countdown(&mut c, &a, T0 + 4 * MIN, true);
        assert_eq!((cd.status, cd.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, Some(6 * MIN)));
    }

    #[test]
    fn start_grace_counts_as_an_app() {
        // tf-hostd just started: apps that were connected may still reconnect.
        let mut c = Core::new(SessionData::default(), T0);
        c.set_default(policy(10, true), T0, false);
        let a = live("a1", Some(ask("7")));
        assert_eq!(countdown(&mut c, &a, T0 + 1_000, false).status, AutoAnswerStatus::WaitingForNoApp);
        assert_eq!(c.next_wake(T0 + 1_000), Some(T0 + START_GRACE_MS));
        assert!(c.presence(T0 + START_GRACE_MS, false));
        assert_eq!(countdown(&mut c, &a, T0 + START_GRACE_MS, false).deadline, Some(T0 + START_GRACE_MS + 10 * MIN));
        // Without the app rule the grace changes nothing.
        let mut c = Core::new(SessionData::default(), T0);
        c.set_default(policy(10, false), T0, false);
        assert_eq!(countdown(&mut c, &a, T0 + 1_000, false).deadline, Some(T0 + 1_000 + 10 * MIN));
    }

    #[test]
    fn cancel_and_postpone() {
        let mut c = core_with(policy(20, false));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        assert_eq!(c.cancel("a1", "8", T0).unwrap_err().code, "not_found");
        assert_eq!(c.postpone("a1", "7", 0, T0, false).unwrap_err().code, "invalid_params");
        // +10 min at +5: 25 left.
        c.postpone("a1", "7", 600, T0 + 5 * MIN, false).unwrap();
        assert_eq!(countdown(&mut c, &a, T0 + 5 * MIN, false).deadline, Some(T0 + 30 * MIN));
        // Cancelled at +10: waits for a person, keeps what was left.
        c.cancel("a1", "7", T0 + 10 * MIN).unwrap();
        c.cancel("a1", "7", T0 + 10 * MIN).unwrap();
        let cd = countdown(&mut c, &a, T0 + 11 * MIN, false);
        assert_eq!((cd.status, cd.remaining_ms), (AutoAnswerStatus::Cancelled, Some(20 * MIN)));
        assert!(c.due(T0 + 120 * MIN).is_empty());
        assert_eq!(c.next_wake(T0 + 120 * MIN), None);
        // Postponing a cancelled one starts it again with that much left.
        c.postpone("a1", "7", 300, T0 + 120 * MIN, false).unwrap();
        assert_eq!(countdown(&mut c, &a, T0 + 120 * MIN, false).deadline, Some(T0 + 125 * MIN));
        // What is left is capped at 24 h.
        c.postpone("a1", "7", AUTO_ANSWER_MAX_SECS, T0 + 120 * MIN, false).unwrap();
        assert_eq!(countdown(&mut c, &a, T0 + 120 * MIN, false).deadline, Some(T0 + 120 * MIN + MAX_MS));
        // Too late to cancel once it is answering; postponing a due one waiting for the link works.
        let mut c = core_with(policy(1, false));
        countdown(&mut c, &a, T0, false);
        let f = c.due(T0 + MIN).pop().unwrap();
        assert_eq!(c.cancel("a1", "7", T0 + MIN).unwrap_err().code, "busy");
        c.fired(&f, Outcome::Retry, T0 + MIN);
        c.postpone("a1", "7", 120, T0 + MIN + 1_000, false).unwrap();
        assert_eq!(countdown(&mut c, &a, T0 + MIN + 1_000, false).deadline, Some(T0 + 3 * MIN + 1_000));
        // Decide for me off: nothing to cancel or postpone.
        c.set_default(AutoAnswer { enabled: false, ..policy(1, false) }, T0, false);
        assert_eq!(c.postpone("a1", "7", 60, T0, false).unwrap_err().code, "not_found");
    }

    #[test]
    fn policy_changes_apply_to_a_running_countdown() {
        let mut c = core_with(policy(20, false));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        // 8 minutes counted, the wait becomes 5: due at once.
        c.set_own("a1", Some(policy(5, false)), T0 + 8 * MIN, false);
        assert_eq!(c.due(T0 + 8 * MIN).len(), 1);
        // The app rule switched on while an app is connected stops the clock.
        let mut c = core_with(policy(20, false));
        countdown(&mut c, &a, T0, false);
        c.set_own("a1", Some(policy(20, true)), T0 + 5 * MIN, true);
        let cd = countdown(&mut c, &a, T0 + 6 * MIN, true);
        assert_eq!((cd.status, cd.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, Some(15 * MIN)));
        // Off drops it.
        c.set_own("a1", Some(AutoAnswer { enabled: false, ..policy(20, true) }), T0 + 7 * MIN, true);
        assert!(c.data().pending.is_empty());
    }

    #[test]
    fn a_link_that_drops_keeps_the_countdown() {
        let mut c = core_with(policy(20, false));
        countdown(&mut c, &live("a1", Some(ask("7"))), T0, false);
        // Resyncing: no needs for a moment.
        c.observe(&agent("a1", None, LinkState::Connecting), T0 + MIN, false);
        assert_eq!(c.data().pending.len(), 1);
        assert_eq!(countdown(&mut c, &live("a1", Some(ask("7"))), T0 + 2 * MIN, false).deadline, Some(T0 + 20 * MIN));
    }

    #[test]
    fn restart_keeps_countdowns_and_waits_for_the_question() {
        let mut c = core_with(policy(20, false));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        c.set_own("a2", Some(policy(30, true)), T0, false);
        let saved: SessionData = serde_json::from_str(&serde_json::to_string(&c.take_dirty().unwrap()).unwrap()).unwrap();
        assert!(c.take_dirty().is_none());

        // tf-hostd restarts at +25 (the deadline passed while it was down).
        let now = T0 + 25 * MIN;
        let mut c = Core::new(saved.clone(), now);
        assert_eq!(c.own("a2"), Some(policy(30, true)));
        // Not before the question is back on the board.
        assert!(c.due(now).is_empty());
        let mut back = a.clone();
        back.needs.as_mut().unwrap().request_id = Some("12".into()); // collab may number it anew
        let cd = countdown(&mut c, &back, now + 1_000, false);
        assert_eq!((cd.request_id.as_str(), cd.deadline), ("12", Some(T0 + 20 * MIN)));
        let fires = c.due(now + 1_000);
        assert_eq!((fires.len(), fires[0].request_id.as_str()), (1, "12"));

        // A different question after the restart starts over.
        let mut c = Core::new(saved, now);
        let mut other = ask("13");
        other.question = "Which ORM?".into();
        assert_eq!(countdown(&mut c, &live("a1", Some(other)), now, false).deadline, Some(now + 20 * MIN));
    }

    #[test]
    fn sweep_drops_what_belongs_to_gone_agents() {
        let mut c = core_with(policy(20, false));
        countdown(&mut c, &live("a1", Some(ask("7"))), T0, false);
        c.set_own("a1", Some(policy(5, false)), T0, false);
        c.set_own("new", Some(policy(5, false)), T0, false);
        let keep: HashSet<String> = ["a1".to_string()].into();
        assert_eq!(c.sweep(&keep, T0 + 60 * MIN), 1, "only the launch nobody saw goes");
        assert_eq!(c.sweep(&HashSet::new(), T0 + 2 * MIN), 0, "inside the graces");
        assert_eq!(c.sweep(&HashSet::new(), T0 + 60 * MIN), 2);
        assert!(c.data().pending.is_empty() && c.data().agents.is_empty());
    }

    #[test]
    fn forget_moves_nothing_along() {
        let mut c = core_with(policy(20, false));
        c.set_own("old", Some(policy(5, true)), T0, false);
        countdown(&mut c, &live("old", Some(ask("7"))), T0, false);
        c.forget("old");
        assert_eq!(c.own("old"), None);
        assert!(c.data().pending.is_empty());
    }

    #[test]
    fn a_countdown_that_fell_due_is_no_permission_to_answer_while_an_app_is_connected() {
        let mut c = core_with(policy(1, true));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        // The countdown runs out with no app: the answer is handed out, and its delivery fails
        // for a passing reason.
        let f = c.due(T0 + MIN).pop().unwrap();
        c.fired(&f, Outcome::Retry, T0 + MIN);
        // An app connects before the retry (the board's rebuild sees it first).
        assert_eq!(countdown(&mut c, &a, T0 + MIN + 1_000, true).status, AutoAnswerStatus::WaitingForNoApp);
        assert!(c.due(T0 + MIN + RETRY_MS).is_empty(), "the retry waits: somebody is here");
        assert!(c.due(T0 + 10 * MIN).is_empty());
        // The delivery itself asks again too (an app connected while it was handed out).
        assert!(!c.permitted(&f, T0 + MIN + RETRY_MS, true));
        assert!(c.permitted(&f, T0 + MIN + RETRY_MS, false));
        // The app goes: the answer is due again at once (the wait was counted in full).
        c.presence(T0 + 11 * MIN, false);
        let again = c.due(T0 + 11 * MIN);
        assert_eq!(again.len(), 1);
        c.fired(&again[0], Outcome::Answered, T0 + 11 * MIN);
    }

    #[test]
    fn an_answer_in_flight_when_an_app_connects_is_held_before_it_is_sent() {
        let mut c = core_with(policy(1, true));
        let a = live("a1", Some(ask("7")));
        countdown(&mut c, &a, T0, false);
        let f = c.due(T0 + MIN).pop().unwrap();
        // The driver asks right before sending: an app connected a moment ago.
        assert!(!c.permitted(&f, T0 + MIN + 10, true));
        c.fired(&f, Outcome::Hold, T0 + MIN + 10);
        assert_eq!(countdown(&mut c, &a, T0 + MIN + 20, true).status, AutoAnswerStatus::WaitingForNoApp);
        assert!(c.due(T0 + 5 * MIN).is_empty());
        c.presence(T0 + 6 * MIN, false);
        assert_eq!(c.due(T0 + 6 * MIN).len(), 1);
        // A policy that does not care about apps answers whoever is there; one turned off, nobody.
        let mut c = core_with(policy(1, false));
        countdown(&mut c, &a, T0, true);
        let f = c.due(T0 + MIN).pop().unwrap();
        assert!(c.permitted(&f, T0 + MIN, true));
        c.set_default(AutoAnswer { enabled: false, ..policy(1, false) }, T0 + MIN, true);
        assert!(!c.permitted(&f, T0 + MIN + 1, false), "turned off meanwhile");
    }

    #[test]
    fn answers_are_review_items_until_someone_looks() {
        let mut c = core_with(policy(20, false));
        c.decided(sample_decision("d1", T0), T0);
        c.decided(sample_decision("d2", T0 + MIN), T0 + MIN);
        let ids = |c: &Core| c.review_items().0.into_iter().map(|d| d.id).collect::<Vec<_>>();
        assert_eq!(ids(&c), ["d1", "d2"]);
        // Saved with the session's data, and there after a restart.
        let saved: SessionData = serde_json::from_str(&serde_json::to_string(&c.take_dirty().unwrap()).unwrap()).unwrap();
        let mut c = Core::new(saved, T0 + 2 * MIN);
        assert_eq!(ids(&c), ["d1", "d2"]);
        assert!(!c.is_dirty());
        // Reviewed on one device: gone for every device, with its notification named; reviewing it
        // again (another device, a moment later) changes nothing.
        assert_eq!(c.review(&["d1".into(), "nope".into()], false, T0 + 3 * MIN, "Desk"), [("d1".to_string(), Some("n-d1".to_string()))]);
        assert!(c.is_dirty());
        assert!(c.review(&["d1".into()], false, T0 + 4 * MIN, "Pixel").is_empty());
        assert_eq!(ids(&c), ["d2"]);
        let kept = &c.data().decisions[0];
        assert_eq!((kept.reviewed_at, kept.reviewed_by.as_deref()), (Some(T0 + 3 * MIN), Some("Desk")));
        // A reviewed item stays reviewed across a restart.
        let mut c = Core::new(c.take_dirty().unwrap(), T0 + 5 * MIN);
        assert_eq!(ids(&c), ["d2"]);
        assert_eq!(c.review(&[], true, T0 + 6 * MIN, "Desk").len(), 1);
        assert!(c.review_items().0.is_empty());
    }

    #[test]
    fn review_items_are_capped_and_expire() {
        let mut c = core_with(policy(20, false));
        for i in 0..DECISIONS_MAX {
            c.decided(sample_decision(&format!("d{i}"), T0 + i as i64), T0 + i as i64);
        }
        // Reviewed items make room for newer ones before any unreviewed one goes.
        c.review(&["d5".into(), "d9".into()], false, T0 + 300, "Desk");
        c.decided(sample_decision("new1", T0 + 400), T0 + 400);
        c.decided(sample_decision("new2", T0 + 401), T0 + 401);
        assert_eq!(c.data().decisions.len(), DECISIONS_MAX);
        assert!(c.data().decisions.iter().all(|d| d.reviewed_at.is_none()));
        assert_eq!(c.review_items().0[0].id, "d0");
        // Then the oldest unreviewed one goes.
        c.decided(sample_decision("new3", T0 + 402), T0 + 402);
        let list = c.review_items().0;
        assert_eq!((list.len(), list[0].id.as_str(), list[DECISIONS_MAX - 1].id.as_str()), (DECISIONS_MAX, "d1", "new3"));
        // Unreviewed or not, an item is kept 30 days.
        let mut c = core_with(policy(20, false));
        c.decided(sample_decision("old", T0), T0);
        c.decided(sample_decision("young", T0 + DECISION_KEEP_MS / 2), T0 + DECISION_KEEP_MS / 2);
        assert!(!c.expire_decisions(T0 + DECISION_KEEP_MS - 1));
        assert!(c.expire_decisions(T0 + DECISION_KEEP_MS));
        assert_eq!(c.review_items().0.into_iter().map(|d| d.id).collect::<Vec<_>>(), ["young"]);
        // A daemon that was down past their time drops them at start, and saves that.
        c.take_dirty();
        let c = Core::new(c.data().clone(), T0 + 2 * DECISION_KEEP_MS);
        assert!(c.review_items().0.is_empty() && c.is_dirty());
    }

    // ───────────────────────────── away ─────────────────────────────

    fn away(c: &mut Core, mins: u32, now: Millis, apps: bool) {
        c.set_away(Some(mins * 60), None, "Pixel", || "w1".into(), now, apps).unwrap();
    }

    fn approval(req: &str) -> NeedsYou {
        needs(NeedsKind::Approval, req, vec![opt("Approve", true), opt("Deny", false)], false)
    }

    /// The phone stays connected all night: an only-when-no-app policy would never pick, and no
    /// request would ever be declined. Away until lets both clocks run although it is connected,
    /// and every delivery asks again: allowed while the window holds.
    #[test]
    fn away_lets_both_clocks_run_while_an_app_stays_connected() {
        let mut c = core_with(policy(20, true));
        let q = live("a1", Some(ask("7")));
        let ok = live("a2", Some(approval("9")));
        assert_eq!(countdown(&mut c, &q, T0, true).status, AutoAnswerStatus::WaitingForNoApp);
        let d = c.observe(&ok, T0, true).and_then(|v| v.decline).unwrap();
        assert_eq!(d.status, AutoAnswerStatus::WaitingForNoApp);
        // Away for 8 h from +5 min, the phone still connected: both count from there, flagged.
        away(&mut c, 8 * 60, T0 + 5 * MIN, true);
        let cd = countdown(&mut c, &q, T0 + 6 * MIN, true);
        assert_eq!((cd.status, cd.deadline, cd.away), (AutoAnswerStatus::Counting, Some(T0 + 25 * MIN), true));
        let d = c.observe(&ok, T0 + 6 * MIN, true).and_then(|v| v.decline).unwrap();
        assert_eq!((d.status, d.deadline, d.away), (AutoAnswerStatus::Counting, Some(T0 + 25 * MIN), true));
        assert_eq!(c.next_wake(T0 + 6 * MIN), Some(T0 + 25 * MIN));
        let fires = c.due(T0 + 25 * MIN);
        assert_eq!(fires.len(), 2);
        for f in &fires {
            assert!(c.permitted(f, T0 + 25 * MIN, true), "allowed with the phone connected while away: {f:?}");
        }
        // The ★ question is answered with its pick; the approval is declined, never approved.
        let pick = fires.iter().find(|f| f.agent_id == "a1").unwrap();
        assert_eq!((pick.picks.as_slice(), pick.decline), (&["Use SQLite (Recommended)".to_string()][..], None));
        let no = fires.iter().find(|f| f.agent_id == "a2").unwrap();
        assert_eq!((no.picks.is_empty(), no.decline), (true, Some(Declinable::Approval)));
    }

    /// What decide for me never takes stays untouched in the window: a plan review gets no
    /// countdown, a policy that is off stays off.
    #[test]
    fn away_never_answers_a_plan_review_or_acts_without_a_policy() {
        let mut c = core_with(policy(1, true));
        away(&mut c, 60, T0, true);
        let plan = live("a1", Some(needs(NeedsKind::PlanReview, "3", vec![opt("Approve", true), opt("Reject", false)], false)));
        let v = c.observe(&plan, T0, true).unwrap();
        assert_eq!((v.countdown, v.decline), (None, None));
        assert!(c.due(T0 + 50 * MIN).is_empty());
        let mut off = Core::new(SessionData::default(), 0);
        away(&mut off, 60, T0, true);
        assert_eq!(off.observe(&live("a1", Some(ask("7"))), T0, true), None);
        assert!(off.due(T0 + 50 * MIN).is_empty());
    }

    /// The window ends by itself at `until`: the clocks that ran only because of it stand from
    /// there with what was left, and an answer that fell due is held while the phone is connected.
    #[test]
    fn the_window_ends_by_itself_and_its_clocks_stand_again() {
        let mut c = core_with(policy(20, true));
        let q = live("a1", Some(ask("7")));
        countdown(&mut c, &q, T0, true);
        away(&mut c, 10, T0, true);
        assert_eq!(c.next_wake(T0 + MIN), Some(T0 + 10 * MIN));
        // The worker wakes a little late: the clock stopped at `until`, 10 min counted.
        assert!(c.away_tick(T0 + 10 * MIN + 2_000, true));
        let w = c.away_info().window.unwrap();
        assert_eq!((w.ended_at, w.ended_by.as_deref()), (Some(T0 + 10 * MIN), None));
        let cd = countdown(&mut c, &q, T0 + 11 * MIN, true);
        assert_eq!((cd.status, cd.remaining_ms, cd.away), (AutoAnswerStatus::WaitingForNoApp, Some(10 * MIN), false));
        assert!(c.due(T0 + 60 * MIN).is_empty(), "not answered outside the window while the phone is connected");
        // A due answer not yet delivered when the window is ended early stands again.
        let mut c = core_with(policy(20, true));
        countdown(&mut c, &q, T0, true);
        away(&mut c, 60, T0, true);
        let f = c.due(T0 + 20 * MIN).remove(0);
        c.set_away(None, None, "Desk", || unreachable!(), T0 + 20 * MIN, true).unwrap();
        assert_eq!(c.away_info().window.unwrap().ended_by.as_deref(), Some("Desk"));
        assert!(!c.permitted(&f, T0 + 20 * MIN, true), "back: the phone could answer it");
        c.fired(&f, Outcome::Hold, T0 + 20 * MIN);
        let cd = countdown(&mut c, &q, T0 + 21 * MIN, true);
        assert_eq!((cd.status, cd.remaining_ms), (AutoAnswerStatus::WaitingForNoApp, Some(0)));
        assert!(c.due(T0 + 30 * MIN).is_empty());
        // With no app connected it goes the moment the phone is gone, as it always did.
        c.presence(T0 + 30 * MIN, false);
        assert_eq!(c.due(T0 + 30 * MIN).len(), 1);
    }

    /// The agents hear the user is back only once the window ended: a note never goes out while
    /// the user is away, however long an app is connected, and the worker does not spin on it.
    #[test]
    fn notes_wait_for_the_end_of_the_window() {
        let mut c = core_with(policy(20, true));
        away(&mut c, 30, T0, true);
        c.add_note("a1", "the approval “A”".into(), true, T0 + 20 * MIN);
        assert!(c.notes_due(T0 + 21 * MIN, true).is_empty());
        assert_eq!(c.next_wake(T0 + 21 * MIN), Some(T0 + 30 * MIN), "no wake for the note before the window ends");
        c.away_tick(T0 + 30 * MIN, true);
        let n = c.notes_due(T0 + 30 * MIN, true);
        assert_eq!(n, [NoteFire { agent_id: "a1".into(), items: vec!["the approval “A”".into()], away: true }]);
    }

    /// `host.awaySet`: 1 min to 24 h; setting it again keeps the window and moves its end, a plan
    /// given replaces the plan (clipped); back now ends it, once.
    #[test]
    fn setting_moving_and_ending_the_window() {
        let mut c = core_with(policy(20, true));
        for secs in [0, 59, AWAY_MAX_SECS + 1] {
            assert_eq!(c.set_away(Some(secs), None, "Desk", || "x".into(), T0, true).unwrap_err().code, "invalid_params");
        }
        assert_eq!(c.away_info().window, None);
        let item = |label: &str| AwayPlanItem { kind: "prompt".into(), agent_id: Some("a1".into()), label: label.into(), fixed: false };
        let plan: Vec<AwayPlanItem> = (0..AWAY_PLAN_MAX + 5).map(|i| item(&format!("stall {i}"))).collect();
        c.set_away(Some(3600), Some(plan), "Desk", || "w1".into(), T0, true).unwrap();
        let w = c.away_info().window.unwrap();
        assert_eq!((w.id.as_str(), w.since, w.until, w.by.as_str(), w.plan.len()), ("w1", T0, T0 + 60 * MIN, "Desk", AWAY_PLAN_MAX));
        // Again from the phone: same window, new end; no plan given keeps the plan.
        c.set_away(Some(7200), None, "Pixel", || "w2".into(), T0 + 10 * MIN, true).unwrap();
        let w = c.away_info().window.unwrap();
        assert_eq!((w.id.as_str(), w.since, w.until, w.by.as_str(), w.plan.len()), ("w1", T0, T0 + 130 * MIN, "Pixel", AWAY_PLAN_MAX));
        c.set_away(Some(7200), Some(vec![item(&"x".repeat(500))]), "Pixel", || "w2".into(), T0 + 11 * MIN, true).unwrap();
        assert!(c.away_info().window.unwrap().plan[0].label.chars().count() <= 200);
        // Back now.
        c.set_away(None, None, "Desk", || unreachable!(), T0 + 20 * MIN, true).unwrap();
        let w = c.away_info().window.unwrap();
        assert_eq!((w.ended_at, w.ended_by.as_deref()), (Some(T0 + 20 * MIN), Some("Desk")));
        assert_eq!(c.away_until(T0 + 21 * MIN), None);
        // Nothing holds any more: back now changes nothing; a new window is a new one.
        c.take_dirty();
        c.set_away(None, None, "Pixel", || unreachable!(), T0 + 21 * MIN, true).unwrap();
        assert!(!c.is_dirty());
        c.set_away(Some(600), None, "Pixel", || "w3".into(), T0 + 22 * MIN, true).unwrap();
        let w = c.away_info().window.unwrap();
        assert_eq!((w.id.as_str(), w.since, w.ended_at, w.plan.len()), ("w3", T0 + 22 * MIN, None, 0));
    }

    /// The window is saved with the session: a restart keeps it (and no start grace holds its
    /// clocks: an app would not count anyway); one that ran out while tf-hostd was down ended at
    /// its `until`, and an ended window is dropped a day later.
    #[test]
    fn the_window_survives_a_restart_and_ends_while_down() {
        let mut c = core_with(policy(20, true));
        away(&mut c, 60, T0, true);
        let mut c = Core::new(c.data().clone(), T0 + 5 * MIN);
        assert_eq!(c.away_until(T0 + 5 * MIN), Some(T0 + 60 * MIN));
        let cd = countdown(&mut c, &live("a1", Some(ask("7"))), T0 + 5 * MIN + 1_000, true);
        assert_eq!((cd.status, cd.away), (AutoAnswerStatus::Counting, true));
        let c = Core::new(c.data().clone(), T0 + 90 * MIN);
        let w = c.away_info().window.unwrap();
        assert_eq!(w.ended_at, Some(T0 + 60 * MIN));
        assert!(c.is_dirty());
        let mut c = Core::new(c.data().clone(), T0 + 90 * MIN);
        assert!(!c.away_tick(T0 + 60 * MIN + AWAY_KEEP_MS - 1, true));
        assert!(c.away_tick(T0 + 60 * MIN + AWAY_KEEP_MS, true));
        assert_eq!(c.away_info().window, None);
    }

    /// The board flags a countdown as away only while the window is what lets it count.
    #[test]
    fn the_away_flag_shows_only_what_counts_because_of_the_window() {
        let mut c = core_with(policy(20, false));
        away(&mut c, 60, T0, true);
        // Counts with an app anyway: not because of the window.
        assert!(!countdown(&mut c, &live("a1", Some(ask("7"))), T0, true).away);
        // A decline counts only because of it, while an app is connected.
        assert!(c.observe(&live("a2", Some(approval("9"))), T0, true).and_then(|v| v.decline).unwrap().away);
        assert!(!c.observe(&live("a2", Some(approval("9"))), T0 + MIN, false).and_then(|v| v.decline).unwrap().away);
        // Cancelled: nothing counts.
        c.cancel("a2", "9", T0 + 2 * MIN).unwrap();
        assert!(!c.observe(&live("a2", Some(approval("9"))), T0 + 2 * MIN, true).and_then(|v| v.decline).unwrap().away);
    }

    /// A select with omp's permission mark (`approval: true`: omp ≥ 19.5.1's `approval` dialog
    /// option, its collab-aware permission selects; bridge 2.10.0) is an approval as the replica maps
    /// it: never answered, whatever its labels read (a ★ included), only declined; without the mark
    /// the same select is an ask decide for me answers with its ★.
    #[test]
    fn an_approval_flagged_select_is_only_declined() {
        use tf_collab::frame::HostFrame;
        use tf_collab::guest::GuestEvent;
        use tf_collab::replica::Replica;
        let needs_of = |approval: &str| {
            let line = format!(
                r#"{{"t":"ui-request","request":{{"reqId":7,"kind":"select","title":"Deploy to production?","options":["Deploy (Recommended)","Not now"]{approval}}}}}"#
            );
            let mut rep = Replica::new("a1");
            rep.apply(&GuestEvent::Frame(HostFrame::parse(line.as_bytes()).unwrap()), T0);
            rep.needs()
        };
        for mark in [r#","approval":true"#, r#","approval":"yes""#] {
            let agent = live("a1", needs_of(mark));
            assert_eq!(agent.needs.as_ref().map(|n| n.kind), Some(NeedsKind::Approval), "{mark}");
            assert_eq!(qualifying(&agent), None, "{mark}: its ★ is never picked");
            assert_eq!(declinable(&agent).and_then(|q| q.decline), Some(Declinable::Approval), "{mark}");
        }
        let ask = live("a1", needs_of(""));
        assert_eq!(qualifying(&ask).map(|q| q.ids), Some(vec!["Deploy (Recommended)".to_string()]));
    }
}
