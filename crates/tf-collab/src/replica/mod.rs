//! Session replica: omp collab frames → tf-proto session model.
//!
//! One [`Replica`] per hosted omp session. Feed it every [`GuestEvent`]; it keeps the transcript
//! rows, side-panel meta, liveness and the pending dialog, and returns the **compacted** stream
//! of [`SessionEvent`]s for clients.
//!
//! **Delta compaction.** omp's `message_update` repeats the whole message (twice). The replica
//! diffs each content block of the message against what it already emitted and sends only the
//! suffix as `append`. It never trusts `assistantMessageEvent.delta` alone: the host serializes
//! the (mutable) message lazily, so `message` may already be ahead of the delta (observed in
//! samples 01/02/11). Prefix-diffing is exact in both cases and makes mid-turn joins work too.
//!
//! **Ids** are stable across snapshot and live frames: user (and inbound IRC) `u<ts>`,
//! assistant/thinking blocks `a<ts>.<block>`, the error row of a message that failed without text
//! `a<ts>.e`, tools `t:<toolCallId>`, the user's quick commands (`user_runs.rs`) `x<ts>`,
//! model/thinking markers `m<entryId>`, compaction `c<entryId>`, notices `n<epoch>.<seq>` (a
//! standing notice the bridge announces again on every resync, e.g. a config warning: `n:<key>`),
//! retry streaks `r<epoch>.<seq>` (`epoch`: the replica's lifetime, so a later replica of the
//! session never reuses them).
//!
//! **Rows end as the session file has them.** A row's final content depends only on the session's
//! entries (collab's, or omp's session file that tf-hostd reads for bridge-served sessions) and on
//! what was noted of it live that the file does not keep ([`RowNote`]: the device that sent a
//! prompt, a steer, how long the model thought; tf-hostd persists notes and hands them back with
//! [`Replica::keep_notes`]). Live events build the row first; once its entry lands it is computed
//! again exactly as a snapshot computes it (a tool's arguments from the recorded call, durations
//! from omp's own timestamps), so a row built live and the same row rebuilt from the file after a
//! resync or a tf-hostd restart are equal field for field, and clients that cache rows by hash
//! keep them. Rows the file never gets are kept as [`LiveRow`]s (`live_rows.rs`: warning and error
//! notices, a turn's terminal error omp does not persist, i.e. a provider refusal) and put back
//! where they were. Live-only: info notices, retry streaks and progress a tool reports after its
//! result (async `task` calls of omp < 18.13, whose late updates refresh the row's view).

mod access;
mod ask_context;
pub mod branch;
mod compaction;
mod failure;
mod irc;
mod live_rows;
mod mcp_failure;
pub mod retry;
mod settings;
mod spend;
mod thinking;
mod tools;
mod subagents;
mod ui;
mod user_runs;
mod util;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tf_proto::{
    ActiveTool, AppendField, AssistantItem, Capabilities, ChangedFile, CompactionItem, CompactionRun, ContextUsage, CostInfo, CostSplit, FileStatus,
    HistoryPage, ImageRef, Liveness, Millis, ModeItem, ModelRef, NeedsYou, NoticeItem, NoticeLevel, OmpMode, PulseKind, QueueInfo,
    SessionEvent, SessionMeta, SessionSnapshot, Spender, Subagent, SubagentStatus, ThinkingItem, ThinkingLevel, TodoPhase, TpsSplit,
    TokenUsage, ToolItem, ToolStatus, TranscriptItem, UiRequest, UserItem, GoalInfo, IrcItem, Refusal,
};

use crate::frame::{AgentSnapshot, HostFrame, SessionHeader, SessionState, UiRequestFrame};
use crate::guest::{EndReason, GuestEvent, Snapshot};
use util::{arr, b, clip, content_images, content_text, f, first_line, non_empty, s, shown_sha256, ts, u};

pub use access::{refused_model, CredentialUse, TranscriptTail};
pub use ask_context::end_within;
pub use compaction::{is_shake_entry, readable_summary, MARKER as COMPACTION_MARKER};
pub use irc::{may_hold_irc, IrcFileScan, IrcRecord, IRC_USER};
pub use live_rows::{LiveRow, MAX_LIVE_ROWS};
pub use settings::setting_write;
pub use spend::{ArtifactCall, ArtifactKind, ArtifactLedger, ModelKey, Spend};
pub use ui::UiReply;
pub use util::is_session_internal;
use failure::{error_row_id, visible_text, Ending};
use spend::{ByModel, Playback};

/// Rows carried by the `reset` event; older rows page through [`Replica::history`].
pub const RESET_LIMIT: usize = 300;
/// Cap for a tool row's `output` (the tail is kept).
pub const OUTPUT_CAP: usize = 256 * 1024;
const TPS_WINDOW_MS: i64 = 3000;
/// Session entries the replica remembers by id ([`Replica::knows_entry`]): the newest this many.
const ENTRY_MEMORY: usize = 256;
/// `customType` of omp's hidden companion to a TUI-pasted image (`details: {index, path}`, sharing
/// the user row's timestamp): `path` is the file as pasted, before omp downscaled it.
const IMAGE_ATTACHMENT: &str = "image-attachment";
/// `customType` of a skill's prompt (`/skill:…`), the user's own when its `attribution` is `user`.
const SKILL_PROMPT: &str = "skill-prompt";
/// `customType` of the message a `/btw` side answer drafted and the user sent on (omp ≥ 19.8.2).
pub const BTW_INJECT: &str = "btw-inject";
/// omp's name for the compaction that writes a handoff summary, and the `customType` of the message
/// omps before 19 put that summary into.
pub const HANDOFF: &str = "handoff";
/// A bash or eval call that changed more files than this outside the edit tools (a checkout, a
/// worktree added or removed, a copy, a generator: omp lists every file, each with up to 64 KiB of
/// it) shows them in one card instead of one card each ([`Replica::change_cards`]).
const MAX_CHANGE_CARDS: usize = 20;
/// How much of a subagent's assignment the session's list of them carries, in characters: the list
/// goes out again with every step of any of them, and an assignment is often 14 KB long (the first
/// message of the subagent's transcript has it whole).
const TASK_SHOWN: usize = 300;
/// Diff text that one card keeps in all; a later file, or one whose diff is larger than
/// [`CHANGES_FILE_DIFF_MAX`], is listed without it (`FileDiff.omitted`).
const CHANGES_DIFF_BUDGET: usize = 256 * 1024;
const CHANGES_FILE_DIFF_MAX: usize = 16 * 1024;

/// A full-resolution copy tf-hostd kept of an image it sent ([`Replica::expect_originals`]).
#[derive(Debug, Clone, PartialEq)]
pub struct KeptOriginal {
    /// sha256 hex of the original's bytes (equal to the row's image when omp kept it as is).
    pub sha256: String,
    /// Where tf-hostd stored it (→ `ImageRef.original`).
    pub path: String,
}

/// What was seen of a row live that omp's session file does not keep, so the row rebuilt from the
/// file comes out as it was built live. Each field is set once (the first observation stands) and
/// never cleared, so notes merge in any order ([`RowNote::merge`]).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RowNote {
    /// The TeleFlock device that sent this prompt (user rows): every device shares one collab
    /// guest, and prompts through the bridge carry no sender at all.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// The prompt arrived while the agent was producing this turn's output (user rows: a steer).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub steering: bool,
    /// How long the model thought (thinking rows), where omp's record of the reply can't tell
    /// ([`thinking`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_ms: Option<u64>,
}

impl RowNote {
    /// Takes the fields of `other` this note does not have yet; true when anything changed.
    pub fn merge(&mut self, other: &RowNote) -> bool {
        let before = self.clone();
        if self.author.is_none() {
            self.author.clone_from(&other.author);
        }
        self.steering |= other.steering;
        if self.thinking_ms.is_none() {
            self.thinking_ms = other.thinking_ms;
        }
        *self != before
    }
}

/// A prompt TeleFlock sent, waited for until its row lands: `what` that row gets, or how it queued.
#[derive(Debug, Clone)]
struct Awaited<T> {
    /// Its place among all the replica was told to wait for ([`Replica`]'s `told`), by which
    /// [`Replica::take_over`] tells what came after the copy was made.
    nth: u64,
    text: String,
    what: T,
}

/// How a prompt TeleFlock sent while omp streamed waits ([`Replica::expect_queued`]).
#[derive(Debug, Clone)]
struct Queued {
    follow_up: bool,
    /// When it was sent (host epoch ms): only a user row from then on can be its echo.
    at: Millis,
}

/// Prompts waited for in each list ([`await_row`]).
const MAX_AWAITED: usize = 32;

/// Waits for the row of `text`; the oldest goes once there are too many.
fn await_row<T>(list: &mut VecDeque<Awaited<T>>, told: &mut u64, text: &str, what: T) {
    if list.len() >= MAX_AWAITED {
        list.pop_front();
    }
    list.push_back(Awaited { nth: *told, text: text.trim().to_owned(), what });
    *told += 1;
}

/// What is still waited for of `mine` now that `copy`, made when `told` rows had been waited for,
/// takes over: what the copy still waits for, and what it was never told of.
fn still_awaited<T>(mine: &mut VecDeque<Awaited<T>>, copy: &VecDeque<Awaited<T>>, told: u64) -> VecDeque<Awaited<T>> {
    let mut mine = std::mem::take(mine);
    mine.retain(|a| a.nth >= told || copy.iter().any(|c| c.nth == a.nth));
    mine
}

/// Comparison key of a queued message: omp's queue chips flatten line breaks (` ↵ `) and the
/// bridge reads them back from the rendered band, so whitespace and `↵` don't count.
pub fn queue_key(text: &str) -> String {
    text.split(|c: char| c.is_whitespace() || c == '↵').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `primary` (omp's own queue, read by the bridge) plus every message of `extra` (prompts
/// TeleFlock queued) it does not list yet, compared by [`queue_key`] across both lists; the
/// messages an MCP reload holds come from whichever lists them.
pub fn merge_queue(primary: &QueueInfo, extra: &QueueInfo) -> QueueInfo {
    let mut out = primary.clone();
    if out.after_reload.is_none() {
        out.after_reload = extra.after_reload.clone();
    }
    let mut listed: Vec<String> = primary.steering.iter().chain(&primary.follow_up).map(|t| queue_key(t)).collect();
    for (texts, follow_up) in [(&extra.steering, false), (&extra.follow_up, true)] {
        for t in texts {
            let key = queue_key(t);
            if let Some(i) = listed.iter().position(|k| *k == key) {
                listed.swap_remove(i);
            } else if follow_up {
                out.follow_up.push(t.clone());
            } else {
                out.steering.push(t.clone());
            }
        }
    }
    out
}

/// Discrete things that happened, for activity feeds and notifications.
#[derive(Debug, Clone, PartialEq)]
pub enum Signal {
    TurnStarted,
    /// The run ended: `error` is how its last message failed (omp's words, see
    /// `failure::Ending`), `refusal` when the provider refused it.
    TurnEnded { aborted: bool, error: Option<String>, refusal: Option<Refusal> },
    /// A message of the user, a guest or another agent entered the conversation.
    Prompted { text: String, author: Option<String> },
    Asked { request_id: String },
    UiSettled { request_id: String },
    Notice { level: NoticeLevel, text: String },
    ToolError { tool: String, error: String },
    /// A `present` call finished live with a document ([`ToolItem::artifact`]): never from a
    /// snapshot, a rebuild or an entry that only settles a row its events finished. tf-hostd's
    /// [`ArtifactLedger::take_presented`] reports the subagents' calls the same way.
    Presented { artifact: tf_proto::PresentedArtifact },
    ModelChanged { model: ModelRef },
    ThinkingChanged { level: ThinkingLevel },
    /// omp made room in the model's context just now (never from a snapshot).
    Compacted { item: CompactionItem },
    Retry { attempt: u32, max: u32, error: String },
    Ended { reason: String },
    /// A user row's images got originals tf-hostd kept ([`Replica::expect_originals`]), one slot
    /// per image; tf-hostd persists them and hands them back with [`Replica::keep_originals`].
    OriginalsKept { id: String, originals: Vec<Option<String>> },
    /// Row `id` got a note ([`RowNote`], the row's notes so far): tf-hostd persists it and hands
    /// it back with [`Replica::keep_notes`] before the session's next snapshot.
    Noted { id: String, note: RowNote },
    /// A row only seen live was kept ([`LiveRow`]): tf-hostd persists it and hands it back with
    /// [`Replica::keep_rows`] before the session's next snapshot.
    RowKept { row: LiveRow },
}

/// Result of [`Replica::apply`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Update {
    pub events: Vec<SessionEvent>,
    /// ui-responses the replica wants sent (multi-select loops, "Other" → editor text).
    pub replies: Vec<UiReply>,
    pub pulses: Vec<(PulseKind, u32)>,
    pub signals: Vec<Signal>,
    pub meta_changed: bool,
    pub liveness_changed: bool,
}

impl Update {
    fn pulse(&mut self, kind: PulseKind, n: u32) {
        if n == 0 {
            return;
        }
        match self.pulses.iter_mut().find(|(k, _)| *k == kind) {
            Some((_, m)) => *m += n,
            None => self.pulses.push((kind, n)),
        }
    }
}

/// How a compaction ended, in omp's words ([`Replica::compaction_over`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CompactionEnd {
    /// omp compacted the session.
    pub done: bool,
    /// Somebody cancelled it (`error` may say why).
    pub cancelled: bool,
    /// There was nothing to compact (`error` says why).
    pub skipped: bool,
    pub error: Option<String>,
    /// What was taken out, where omp leaves no `compaction` entry to say it (a shake, a spotlight).
    pub summary: Option<String>,
}

impl CompactionEnd {
    fn of(ev: &Value) -> CompactionEnd {
        let result = ev.get("result").filter(|r| r.is_object());
        let no_entry = |r: &&Value| matches!(r.pointer("/details/method").and_then(Value::as_str), Some("shake" | "spotlight"));
        CompactionEnd {
            done: result.is_some(),
            cancelled: b(ev, "aborted"),
            skipped: b(ev, "skipped"),
            error: non_empty(ev, "errorMessage").map(str::to_owned),
            summary: result.filter(no_entry).and_then(|r| non_empty(r, "summary")).map(str::to_owned),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// The model sends nothing: no token of its reply yet, or none since a part of it ended.
    Waiting,
    Thinking,
    Text,
    /// Tool call arguments streaming.
    ToolArgs,
}

#[derive(Debug, Clone, Default)]
struct MsgState {
    parts: Vec<thinking::Part>,
    /// Seen from its start: a part that is over at first sight ended right then.
    whole: bool,
    done: bool,
}

#[derive(Debug, Clone)]
struct ToolState {
    name: String,
    /// When `tool_execution_start` arrived (live): the duration shown until the result lands.
    started: Option<Millis>,
    ended: bool,
    /// The call's `toolCall` block was seen: the row's arguments and intent are the recorded ones,
    /// and `tool_execution_start`'s (omp's validated copy) does not replace them.
    block: bool,
    /// When omp finished the assistant message that made the call (`completedAt`).
    completed_at: Option<Millis>,
}

impl ToolState {
    fn new(name: &str) -> ToolState {
        ToolState { name: name.to_owned(), started: None, ended: false, block: false, completed_at: None }
    }
}

#[derive(Debug, Clone, Default)]
struct SubState {
    snapshot: Option<AgentSnapshot>,
    progress: Option<Value>,
    lifecycle: Option<String>,
    /// What it was given to do ([`TASK_SHOWN`]).
    description: Option<String>,
    /// Transcript file named by omp's lifecycle frames (`sessionFile`).
    session_file: Option<String>,
}

impl SubState {
    /// A newer `running` (a retry or resume runs the subagent again): a `failed` or `aborted` seen
    /// before it is stale and must not outrank it.
    fn restarted(&mut self) {
        if matches!(self.lifecycle.as_deref(), Some("failed" | "aborted")) {
            self.lifecycle = None;
        }
        if let Some(p) = self.progress.as_mut().filter(|p| matches!(s(p, "status"), Some("failed" | "aborted"))) {
            p["status"] = Value::String("running".to_owned());
        }
    }
}

/// What the main session journal says that collab does not mirror (`mode_change`, `custom`,
/// `model_usage`), plus the full images of user rows.
#[derive(Debug, Clone)]
struct Journal {
    /// Next byte offset of the main session JSONL to read.
    offset: u64,
    goal: Option<GoalInfo>,
    mode: OmpMode,
    /// omp's precise mode (omp ≥ 19.6): the latest `mode_change` entered it.
    precise: bool,
    /// Latest `/todo` edit by the user (`custom user_todo_edit`), until a newer todo tool result.
    todo_edit: Option<Vec<TodoPhase>>,
    /// The main agent's side calls (`model_usage`: judges, title, compaction helpers…).
    side: Spend,
    /// The same by model (kept apart from the turns': the journal is read before, between and
    /// after the entries, and each part must add up the same way every time).
    side_models: ByModel,
    /// User rows' images as the journal keeps them (omp blobs), by row id (`u<ts>`). They stand in
    /// for payloads collab cut from entries over 1 MiB, whichever of the two arrives first.
    images: HashMap<String, Vec<ImageRef>>,
    left: Left,
}

/// What the session file holds of branches the session left ([`Replica::leave_entries`]).
#[derive(Debug, Clone, Default)]
struct Left {
    /// The newest entries' ids ([`ENTRY_MEMORY`] of them, oldest first).
    entries: VecDeque<String>,
    /// The ids their rows would have.
    rows: HashSet<String>,
}

impl Default for Journal {
    fn default() -> Self {
        Journal {
            offset: 0,
            goal: None,
            mode: OmpMode::Normal,
            precise: false,
            todo_edit: None,
            side: Spend::default(),
            side_models: ByModel::default(),
            images: HashMap::new(),
            left: Left::default(),
        }
    }
}

/// Spend tf-hostd read from the session's artifacts dir ([`ArtifactLedger`]).
#[derive(Debug, Clone, Default, PartialEq)]
struct Artifacts {
    subagents: Spend,
    advisor: Spend,
    subagent_models: ByModel,
    advisor_models: ByModel,
}

impl Artifacts {
    fn of(ledger: &ArtifactLedger) -> Artifacts {
        Artifacts {
            subagents: ledger.subagents(),
            advisor: ledger.advisor(),
            subagent_models: ledger.models(ArtifactKind::Subagent),
            advisor_models: ledger.models(ArtifactKind::Advisor),
        }
    }
}

/// omp `Goal` (`mode_change.data.goal`) → `GoalInfo`; `None` once complete.
fn goal_info(g: &Value, paused: bool) -> Option<GoalInfo> {
    let objective = s(g, "objective")?.to_owned();
    let status = match s(g, "status").unwrap_or("active") {
        "complete" | "completed" | "dropped" => return None,
        _ if paused => "paused".to_owned(),
        other => other.to_owned(),
    };
    Some(GoalInfo { objective, status, tokens_used: u(g, "tokensUsed"), budget: u(g, "tokenBudget") })
}

#[derive(Debug, Clone)]
struct RetryStreak {
    id: String,
    at: Millis,
}

#[derive(Debug, Clone, PartialEq)]
struct LiveKey {
    streaming: bool,
    thinking: bool,
    thinking_since: Option<Millis>,
    tool: Option<(String, String)>,
    line: Option<String>,
    compacting: bool,
}

/// The session replica. See the module docs.
pub struct Replica {
    agent_id: String,
    order: Vec<String>,
    items: HashMap<String, TranscriptItem>,
    msgs: HashMap<Millis, MsgState>,
    tools: HashMap<String, ToolState>,
    header: Option<SessionHeader>,
    state: SessionState,
    meta: SessionMeta,
    read_only: bool,
    // live
    emit: bool,
    now: Millis,
    running: bool,
    /// The run is only what a `state` frame said: nothing of it was seen yet.
    said_running: bool,
    phase: Phase,
    request: thinking::Request,
    /// The first and the newest event of the newest reply ([`Self::heard`]).
    heard: Option<(Millis, Millis)>,
    /// omp compacts the session, by the events around it, and when the last one ended.
    compaction: Option<CompactionRun>,
    compacted_at: Option<Millis>,
    /// When the newest marker of a shake or a spotlight came ([`compaction::marker_row`]).
    marked_at: Option<Millis>,
    /// The newest `compaction` entry, if a snapcompact wrote it.
    snapcompact: Option<compaction::Snapcompact>,
    /// The title of the thought that arrives ([`thinking::title`]).
    thinks_about: Option<String>,
    turn_output: bool,
    /// How the last assistant message ended (its `message_end`), for `Signal::TurnEnded`.
    last_ending: Ending,
    /// The last message that failed without text (its error row is `a<ts>.e`): an auto-retry
    /// starting next supersedes it.
    last_failed: Option<Millis>,
    /// The row carrying the error of this run's last message (and its timestamp), while that is a
    /// failure: kept as a [`LiveRow`] when the run ends with it (omp does not persist every terminal
    /// error).
    turn_failure: Option<(Millis, String)>,
    /// Failed attempts omp's auto-retry superseded (message timestamps): no error row.
    retried: HashSet<Millis>,
    last_event_at: Option<Millis>,
    turn_started_at: Option<Millis>,
    /// Streamed chars this turn (for the per-turn average `SessionMeta.tps`).
    turn_chars: u64,
    turn_tps: Option<f32>,
    turn_ended_at: Option<Millis>,
    last_line: Option<String>,
    status_line: Option<String>,
    rate: VecDeque<(Millis, u32)>,
    active_tools: Vec<(String, ActiveTool)>,
    // bookkeeping
    /// The last notice or retry id given out; shared with a copy made to reload
    /// ([`Self::reload_copy`]), so the two never give out the same one.
    seq: Arc<AtomicU64>,
    /// This replica's lifetime in notice and retry ids ([`new_epoch`]): clients keep rows across
    /// tf-hostd restarts, so a new replica of the session must never reuse an earlier one's ids.
    epoch: String,
    retry: Option<RetryStreak>,
    /// omp is waiting to retry a provider error (`auto_retry_start` … its end, see [`retry`]).
    retry_wait: Option<tf_proto::RetryWait>,
    /// How the last run ended when it failed (omp's error text), until the next run starts.
    tail_error: Option<String>,
    /// The newest assistant message (its timestamp) and whether omp's retry would run its turn
    /// again ([`Ending::retryable`]), until a prompt follows it ([`Replica::tail_retryable`]).
    tail_stop: Option<(Millis, bool)>,
    counted: HashSet<String>,
    /// Ids of the newest session entries applied ([`ENTRY_MEMORY`] of them, oldest first): tf-hostd
    /// compares them with omp's session file ([`Replica::knows_entry`]).
    recent_entries: VecDeque<String>,
    /// The tool calls of each assistant entry that made any (entry id → call ids, in order):
    /// tf-hostd labels session-tree nodes with them ([`Replica::entry_tools`]).
    entry_calls: HashMap<String, Vec<String>>,
    /// The main agent's assistant turns (`None` until the first usage record).
    main_spend: Option<Spend>,
    /// The same by model.
    main_models: ByModel,
    /// The model of the main agent's latest assistant message: whom its streamed deltas go to.
    main_model: Option<ModelKey>,
    /// Completed `task` results (`details.usage`): the floor of the subagent spend.
    task_spend: Spend,
    /// The same by the model each subagent ran on (`details.results[]`).
    task_models: ByModel,
    /// How finished subagents ended, as the session file recorded it (agent id → outcome); see
    /// `subagents.rs`. Rebuilt with the replica from the same entries.
    outcomes: BTreeMap<String, subagents::Outcome>,
    /// The same, as the subagent transcripts record it (a nested subagent's end is only in its
    /// parent's transcript); from the [`ArtifactLedger`].
    artifact_outcomes: BTreeMap<String, subagents::Outcome>,
    /// Subagents whose own transcript ends mid-turn (their process died under them); from the
    /// [`ArtifactLedger`].
    interrupted: std::collections::BTreeSet<String>,
    /// Artifact transcripts (subagent tree, advisor), kept across resyncs of the same session.
    artifacts: Option<Artifacts>,
    /// Subagent/advisor replies being replayed for `Liveness.tps`.
    playback: Vec<Playback>,
    subs: BTreeMap<String, SubState>,
    ui: ui::UiState,
    ended: bool,
    /// Files each successful edit/write call changed (call id → files), in call order, for
    /// `SessionMeta.files`.
    file_edits: Vec<(String, Vec<ChangedFile>)>,
    /// Each call's place in `file_edits`.
    file_edit_at: HashMap<String, usize>,
    /// Each path's place in `meta.files`.
    changed_file_at: HashMap<String, usize>,
    /// A call settled again with other files: `meta.files` is folded anew ([`Self::refresh_meta`]).
    changed_files_stale: bool,
    /// Prompts we sent, awaiting their echo: the author device.
    expected_authors: VecDeque<Awaited<String>>,
    /// Prompts TeleFlock sent while omp was streaming, listed in `meta.queue` until their
    /// user row lands (or omp goes idle with nothing queued: aborted, dequeued, dropped).
    queued_sent: VecDeque<Awaited<Queued>>,
    /// How many rows the replica was told to wait for so far ([`Awaited`]'s `nth`).
    told: u64,
    /// What was noted of rows live that the session file does not keep (row id → note), kept
    /// across snapshot reloads and handed back by tf-hostd after a restart.
    notes: HashMap<String, RowNote>,
    /// Rows only seen live, oldest first ([`LiveRow`]), kept across snapshot reloads of the session
    /// and handed back by tf-hostd after a restart.
    live_rows: Vec<LiveRow>,
    /// Full-resolution originals of user rows' images (row id → one slot per image): TUI pastes'
    /// source files and copies tf-hostd kept. Kept across snapshot reloads.
    originals: HashMap<String, Vec<Option<String>>>,
    /// Prompts with images we sent, awaiting their echo: the kept originals.
    expected_originals: VecDeque<Awaited<Vec<KeptOriginal>>>,
    /// State read from the main session journal (entries collab does not mirror).
    journal: Journal,
    /// Each subagent's completion estimate (omp `completionPercent`) as last seen, with the host time
    /// it took that value (`Subagent.completion_at`). Kept across snapshot reloads of the session, so
    /// a resync replaying the same estimate keeps its time.
    completion: HashMap<String, (f32, Millis)>,
    /// The scripts of finished `bash` rows (call id → omp's script view, bridge ≥ 2.8.0), seen live
    /// or presented by tf-hostd from the session file's traces ([`Self::keep_scripts`]). Kept
    /// across snapshot reloads of the session: its file keeps each call's trace, not its script.
    scripts: HashMap<String, tf_proto::ShellScript>,
    /// The call ids in `scripts`, oldest first (at most [`MAX_SCRIPTS`]).
    script_order: VecDeque<String>,
    /// `write` calls to omp's reply URL (`out://`, omp ≥ 19.4): drawn as the agent's prose under
    /// the call's row id, never as tool rows.
    reply_calls: HashSet<String>,
    /// The rows each settled bash or eval call drew for the files it changed ([`Self::change_cards`]):
    /// a call settled again with other changes keeps only the rows it draws then.
    change_rows: HashMap<String, Vec<String>>,
    /// Rows of skills the user ran (`/skill:…`, omp's `skill-prompt` in the user's name): messages of
    /// theirs, unlike the ones an agent or omp loads ([`Self::last_sent`]).
    skills_run: HashSet<String>,
}

impl Replica {
    pub fn new(agent_id: impl Into<String>) -> Replica {
        Replica {
            agent_id: agent_id.into(),
            order: Vec::new(),
            items: HashMap::new(),
            msgs: HashMap::new(),
            tools: HashMap::new(),
            header: None,
            state: SessionState::default(),
            meta: empty_meta(),
            read_only: false,
            emit: true,
            now: 0,
            running: false,
            said_running: false,
            phase: Phase::Waiting,
            request: thinking::Request::Answered,
            heard: None,
            compaction: None,
            compacted_at: None,
            marked_at: None,
            snapcompact: None,
            thinks_about: None,
            turn_output: false,
            last_ending: Ending::default(),
            last_failed: None,
            turn_failure: None,
            retried: HashSet::new(),
            last_event_at: None,
            turn_started_at: None,
            turn_chars: 0,
            turn_tps: None,
            turn_ended_at: None,
            last_line: None,
            status_line: None,
            rate: VecDeque::new(),
            active_tools: Vec::new(),
            seq: Arc::default(),
            epoch: new_epoch(),
            retry: None,
            retry_wait: None,
            tail_error: None,
            tail_stop: None,
            counted: HashSet::new(),
            recent_entries: VecDeque::new(),
            entry_calls: HashMap::new(),
            main_spend: None,
            main_models: ByModel::default(),
            main_model: None,
            task_spend: Spend::default(),
            task_models: ByModel::default(),
            outcomes: BTreeMap::new(),
            artifact_outcomes: BTreeMap::new(),
            interrupted: std::collections::BTreeSet::new(),
            artifacts: None,
            playback: Vec::new(),
            subs: BTreeMap::new(),
            ui: ui::UiState::default(),
            ended: false,
            file_edits: Vec::new(),
            file_edit_at: HashMap::new(),
            changed_file_at: HashMap::new(),
            changed_files_stale: false,
            expected_authors: VecDeque::new(),
            queued_sent: VecDeque::new(),
            told: 0,
            notes: HashMap::new(),
            live_rows: Vec::new(),
            originals: HashMap::new(),
            expected_originals: VecDeque::new(),
            journal: Journal::default(),
            completion: HashMap::new(),
            scripts: HashMap::new(),
            script_order: VecDeque::new(),
            reply_calls: HashSet::new(),
            change_rows: HashMap::new(),
            skills_run: HashSet::new(),
        }
    }

    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// Attributes the next echo of `text` (a collab prompt, or a plain user message for
    /// prompts that went through herdr/the bridge) to `author`, the sending device. All
    /// devices share TeleFlock's single guest, so omp's `details.from` can't tell them apart.
    pub fn expect_prompt(&mut self, text: &str, author: &str) {
        await_row(&mut self.expected_authors, &mut self.told, text, author.to_owned());
    }

    /// Links the next echo of `text` to the originals tf-hostd kept of its images (one per image,
    /// in order). The row's images that are not byte-identical to theirs get `ImageRef.original`.
    pub fn expect_originals(&mut self, text: &str, originals: Vec<KeptOriginal>) {
        if originals.is_empty() {
            return;
        }
        await_row(&mut self.expected_originals, &mut self.told, text, originals);
    }

    /// Restores originals linked earlier (persisted from [`Signal::OriginalsKept`]).
    pub fn keep_originals(&mut self, id: &str, originals: Vec<Option<String>>) {
        self.originals.insert(id.to_owned(), originals);
    }

    /// Restores notes taken earlier (persisted from [`Signal::Noted`]), merged into those taken
    /// since. Call it before the session's next snapshot so the rows it rebuilds have them.
    pub fn keep_notes(&mut self, notes: impl IntoIterator<Item = (String, RowNote)>) {
        for (id, note) in notes {
            self.notes.entry(id).or_default().merge(&note);
        }
    }

    /// The notes taken of rows so far (row id → note).
    pub fn notes(&self) -> &HashMap<String, RowNote> {
        &self.notes
    }

    /// Restores rows only seen live (persisted from [`Signal::RowKept`], oldest first) ahead of
    /// those kept since. Call it before the session's next snapshot, which puts them back.
    pub fn keep_rows(&mut self, rows: impl IntoIterator<Item = LiveRow>) {
        let mut rows: Vec<LiveRow> = rows.into_iter().filter(|r| !self.live_rows.iter().any(|l| l.item.id() == r.item.id())).collect();
        rows.append(&mut self.live_rows);
        let over = rows.len().saturating_sub(MAX_LIVE_ROWS);
        rows.drain(..over);
        self.live_rows = rows;
    }

    /// The rows only seen live kept so far, oldest first.
    pub fn live_rows(&self) -> &[LiveRow] {
        &self.live_rows
    }

    /// The finished `bash` row of `call_id` has no script: its trace in the session file is still
    /// to be presented (tf-hostd, through a bridge's `shellPresent`).
    pub fn wants_script(&self, call_id: &str) -> bool {
        let finished = |s: ToolStatus| matches!(s, ToolStatus::Ok | ToolStatus::Error | ToolStatus::Aborted | ToolStatus::Denied);
        matches!(self.items.get(&tool_id(call_id)), Some(TranscriptItem::Tool(t)) if finished(t.status) && matches!(&t.view, Some(tf_proto::ToolView::Bash(v)) if v.script.is_none()))
    }

    /// Scripts tf-hostd presented from the session file's traces: kept for the session's reloads
    /// and put on their rows now (each one that has none yet).
    pub fn keep_scripts(&mut self, scripts: impl IntoIterator<Item = (String, tf_proto::ShellScript)>) -> Update {
        let mut out = Update::default();
        for (call_id, script) in scripts {
            self.remember_script(&call_id, &script);
            if let Some(TranscriptItem::Tool(t)) = self.items.get(&tool_id(&call_id))
                && let Some(tf_proto::ToolView::Bash(v)) = &t.view
                && v.script.is_none()
            {
                let mut t = t.clone();
                if let Some(tf_proto::ToolView::Bash(v)) = &mut t.view {
                    v.script = Some(script);
                }
                self.upsert(TranscriptItem::Tool(t), &mut out);
            }
        }
        out
    }

    fn remember_script(&mut self, call_id: &str, script: &tf_proto::ShellScript) {
        if self.scripts.insert(call_id.to_owned(), script.clone()).is_none() {
            self.script_order.push_back(call_id.to_owned());
            while self.script_order.len() > MAX_SCRIPTS {
                if let Some(old) = self.script_order.pop_front() {
                    self.scripts.remove(&old);
                }
            }
        }
    }

    /// Keeps `item` (a row in the transcript, as it is to come back) as a [`LiveRow`] after the row
    /// before it; goes out as [`Signal::RowKept`].
    fn keep_row(&mut self, item: TranscriptItem, out: &mut Update) {
        let id = item.id();
        let after = match self.order.iter().position(|x| *x == id) {
            Some(i) => i.checked_sub(1).map(|i| self.order[i].clone()),
            None => self.order.last().cloned(),
        };
        self.live_rows.retain(|r| r.item.id() != id);
        if self.live_rows.len() >= MAX_LIVE_ROWS {
            self.live_rows.remove(0);
        }
        let row = LiveRow { after, item };
        self.live_rows.push(row.clone());
        out.signals.push(Signal::RowKept { row });
    }

    /// Notes `add` on row `id`; a change goes out as [`Signal::Noted`] (also while a snapshot
    /// loads: what was noted then must be kept too).
    fn note(&mut self, id: &str, add: RowNote, out: &mut Update) {
        let note = self.notes.entry(id.to_owned()).or_default();
        if note.merge(&add) {
            out.signals.push(Signal::Noted { id: id.to_owned(), note: note.clone() });
        }
    }

    /// Lists `text` in `meta.queue` (as a steer, or a follow-up) until its user row lands. Ignored
    /// while omp is idle (the prompt starts a turn instead of queuing). Returns whether meta changed.
    pub fn expect_queued(&mut self, text: &str, follow_up: bool, now: Millis) -> bool {
        if text.trim().is_empty() || self.ended || !(self.running || self.state.is_streaming) {
            return false;
        }
        await_row(&mut self.queued_sent, &mut self.told, text, Queued { follow_up, at: now });
        self.refresh_meta();
        true
    }

    /// Drops the newest queued prompt matching `text` (pulled back out of omp's queue). Returns
    /// whether meta changed.
    pub fn forget_queued(&mut self, text: &str) -> bool {
        let key = queue_key(text);
        let Some(i) = self.queued_sent.iter().rposition(|q| queue_key(&q.text) == key) else { return false };
        self.queued_sent.remove(i);
        self.refresh_meta();
        true
    }

    /// Drops every queued prompt: omp had nothing left to pull back out of its queue, so what is
    /// still listed already reached the turn. Returns whether meta changed.
    pub fn clear_queued(&mut self) -> bool {
        if self.queued_sent.is_empty() {
            return false;
        }
        self.queued_sent.clear();
        self.refresh_meta();
        true
    }

    // ── public reads ───────────────────────────────────────────────────

    /// Newest `limit` rows plus meta and the pending dialog.
    pub fn snapshot(&self, limit: usize) -> SessionSnapshot {
        let start = self.order.len().saturating_sub(limit);
        let items: Vec<TranscriptItem> = self.order[start..].iter().filter_map(|id| self.items.get(id).cloned()).collect();
        SessionSnapshot {
            agent_id: self.agent_id.clone(),
            meta: self.meta.clone(),
            has_more: start > 0,
            cursor: (start > 0).then(|| self.order[start].clone()),
            items,
            ui: self.ui.current().cloned(),
            sync: None,
            cached: None,
        }
    }

    /// Rows older than `cursor` (an item id from a snapshot/page), newest `limit` of them;
    /// `None` when there is no row `cursor` (one a client kept from an earlier replica).
    pub fn history(&self, cursor: Option<&str>, limit: usize) -> Option<HistoryPage> {
        let end = match cursor {
            Some(c) => self.order.iter().position(|id| id == c)?,
            None => self.order.len(),
        };
        let start = end.saturating_sub(limit);
        Some(HistoryPage {
            items: self.order[start..end].iter().filter_map(|id| self.items.get(id).cloned()).collect(),
            has_more: start > 0,
            cursor: (start > 0).then(|| self.order[start].clone()),
        })
    }

    pub fn item(&self, id: &str) -> Option<&TranscriptItem> {
        self.items.get(id)
    }

    /// Every row, oldest first, without copying them (tf-hostd's `session.digest` reads the whole
    /// session under one lock).
    pub fn rows(&self) -> impl Iterator<Item = &TranscriptItem> + '_ {
        self.order.iter().filter_map(|id| self.items.get(id))
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    pub fn meta(&self) -> &SessionMeta {
        &self.meta
    }

    /// Latest host footer state.
    pub fn state(&self) -> &SessionState {
        &self.state
    }

    pub fn header(&self) -> Option<&SessionHeader> {
        self.header.as_ref()
    }

    pub fn is_streaming(&self) -> bool {
        self.running
    }

    /// Whether the copy shows work in flight: a turn running (its own, or omp's state says so). A
    /// copy that missed the end of a turn still has it running after omp went idle. Rows alone never
    /// count: a turn's end settles every row it left in flight (streaming rows end, open calls
    /// fail), so a row in flight outside a turn is one no run will finish, such as the call of an
    /// attempt that failed mid-reply and was retried, which a copy rebuilt from omp's file keeps
    /// queued for good (no repair could settle it).
    pub fn at_work(&self) -> bool {
        self.running || self.state.is_streaming
    }

    /// The session entry `id` (omp's `id` of a `message`, `custom_message`, `compaction`, … entry)
    /// is among the newest ones this replica applied, or left out as one of a branch the session
    /// left ([`Self::leave_entries`]).
    pub fn knows_entry(&self, id: &str) -> bool {
        self.recent_entries.iter().rev().chain(self.journal.left.entries.iter().rev()).any(|e| e == id)
    }

    /// The tool rows of the assistant entry `id` (omp's entry id, as the session tree names it) in
    /// call order; empty for an entry that made no calls or that this replica did not apply.
    pub fn entry_tools(&self, id: &str) -> Vec<&ToolItem> {
        let Some(calls) = self.entry_calls.get(id) else { return Vec::new() };
        calls
            .iter()
            .filter_map(|c| match self.items.get(&tool_id(c)) {
                Some(TranscriptItem::Tool(t)) => Some(t),
                _ => None,
            })
            .collect()
    }

    /// The agent roster as omp last sent it (its main agent and subagents), for a snapshot rebuilt
    /// without omp's own `agents` frame.
    pub fn agents(&self) -> Vec<AgentSnapshot> {
        self.subs.values().filter_map(|s| s.snapshot.clone()).collect()
    }

    pub fn read_only(&self) -> bool {
        self.read_only
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    pub fn turn_started_at(&self) -> Option<Millis> {
        self.turn_started_at.filter(|_| self.running)
    }

    /// omp is waiting to retry a provider error, while that holds ([`retry::STALE_AFTER_MS`] past
    /// its due time with no end it stops being claimed). Cleared by `auto_retry_end`, the delayed
    /// continue, an abort and a new run.
    pub fn retry_wait(&self, now: Millis) -> Option<&tf_proto::RetryWait> {
        self.retry_wait.as_ref().filter(|w| retry::current(w, now))
    }

    /// omp compacts the session right now, by the events it sends around it. Bridges before 2.12.0
    /// relay none of a compaction somebody asked for.
    pub fn compaction(&self) -> Option<&CompactionRun> {
        self.compaction.as_ref().filter(|_| !self.ended)
    }

    /// The turn's request went out and nothing of the reply arrived.
    pub fn awaiting_reply(&self) -> bool {
        self.running && matches!(self.request, thinking::Request::Sent(_))
    }

    /// When the first and the newest event of the newest reply came, its first one before it had
    /// anything to show.
    pub fn heard(&self) -> Option<(Millis, Millis)> {
        self.heard
    }

    /// omp's error text when the last run ended in a failure, until a new run starts. omp's
    /// provider errors (HTTP 429, overload, usage limits) end a run this way once its retries are
    /// over.
    pub fn tail_error(&self) -> Option<&str> {
        self.tail_error.as_deref().filter(|_| !self.running)
    }

    /// omp's retry (F5) has a turn to run again: the newest assistant message failed or was
    /// stopped (Esc and Stop included, whose aborted turn shows no error row when it wrote no
    /// text; a provider refusal excluded), no prompt followed it, nothing runs and omp does not
    /// wait to retry it itself. A rebuild from the session file knows it too.
    pub fn tail_retryable(&self) -> bool {
        !self.running && self.retry_wait.is_none() && self.tail_stop.is_some_and(|(_, retryable)| retryable)
    }

    /// The newest message the user sent (a skill they ran included), while the conversation still
    /// holds it as they sent it: `None` once omp summed it up.
    pub fn last_sent(&self) -> Option<&UserItem> {
        for item in self.order.iter().rev().filter_map(|id| self.items.get(id)) {
            match item {
                TranscriptItem::User(u) if !u.synthetic || self.skills_run.contains(&u.id) => return Some(u),
                TranscriptItem::Compaction(c) if !matches!(c.method.as_deref(), Some("shake" | "spotlight")) => return None,
                _ => {}
            }
        }
        None
    }

    /// The rows after row `id`, oldest first; none when it is not there.
    pub fn rows_after(&self, id: &str) -> impl Iterator<Item = &TranscriptItem> {
        let from = self.order.iter().rposition(|x| x == id).map_or(self.order.len(), |i| i + 1);
        self.order[from..].iter().filter_map(|id| self.items.get(id))
    }

    /// When the newest conversation row (user, assistant, thinking or tool; not notices,
    /// compactions or mode changes) started: anything omp summed up after this has seen the
    /// whole conversation so far (tf-hostd's idle recaps).
    pub fn last_turn_row_at(&self) -> Option<Millis> {
        self.order.iter().rev().filter_map(|id| self.items.get(id)).find_map(|item| match item {
            TranscriptItem::User(i) => Some(i.at),
            TranscriptItem::Assistant(i) => Some(i.at),
            TranscriptItem::Thinking(i) => Some(i.at),
            TranscriptItem::Tool(i) => Some(i.at),
            _ => None,
        })
    }

    /// Session spend as omp's status line totals it: main (assistant turns + journal
    /// `model_usage`) + subagents (`max` of task results, artifact tree, live progress) +
    /// advisor, each also by model. `None` until anything was billed. See [`spend`] for the
    /// sources.
    pub fn usage(&self) -> Option<CostInfo> {
        let mut main = self.main_spend.unwrap_or_default();
        main.add(&self.journal.side);
        let (subagents, subagent_models) = self.subagent_spend();
        let advisor = self.artifacts.as_ref().map(|a| a.advisor).unwrap_or_default();
        if self.main_spend.is_none() && main.is_empty() && subagents.is_empty() && advisor.is_empty() {
            return None;
        }
        let mut total = main;
        total.add(&subagents);
        total.add(&advisor);
        let mut main_models = self.main_models.clone();
        main_models.merge(&self.journal.side_models);
        let mut models = main_models.shares(Spender::Main, main.usd);
        models.extend(subagent_models.shares(Spender::Subagents, subagents.usd));
        models.extend(self.artifacts.as_ref().map(|a| a.advisor_models.shares(Spender::Advisor, advisor.usd)).unwrap_or_default());
        Some(CostInfo {
            usd: total.usd,
            input: total.input,
            output: total.output,
            cache_read: total.cache_read,
            cache_write: total.cache_write,
            split: Some(CostSplit { main: main.usd, subagents: subagents.usd, advisor: advisor.usd, models }),
        })
    }

    /// omp: `max(subagent tree, completed task results)`. Without artifact access (tests, a
    /// remote omp) the live `progress.cost` sum stands in for the tree; with it, progress still
    /// covers a subagent whose transcript is not on disk yet. Progress has no token split. Every
    /// sum is added up in a fixed order (progress by agent id: `subs` is ordered; the tree: see
    /// [`ArtifactLedger`]), so a rebuilt replica bills exactly what the live one did. The split by
    /// model is the winning source's, else the first other one's that has a split (the tree's, the
    /// task results', progress'): [`ByModel::shares`] scales it to the figure.
    fn subagent_spend(&self) -> (Spend, ByModel) {
        let (mut progress, mut progress_models) = (Spend::default(), ByModel::default());
        for p in self.subs.values().filter_map(|s| s.progress.as_ref()) {
            if let Some(cost) = f(p, "cost").filter(|c| c.is_finite()) {
                progress.usd += cost;
                progress_models.add(ModelKey::of_subagent(p).as_ref(), cost);
            }
        }
        let no_tree = Artifacts::default();
        let tree = self.artifacts.as_ref().unwrap_or(&no_tree);
        let sources = [(self.task_spend, &self.task_models), (tree.subagents, &tree.subagent_models), (progress, &progress_models)];
        let (spend, models) = sources.iter().fold((Spend::default(), None), |best, &(s, m)| if s.usd > best.0.usd { (s, Some(m)) } else { best });
        let models = models
            .filter(|m| !m.is_empty())
            .or_else(|| [&tree.subagent_models, &self.task_models, &progress_models].into_iter().find(|m| !m.is_empty()));
        (spend, models.cloned().unwrap_or_default())
    }

    /// Folds what tf-hostd read from the session's artifacts dir: the ledger's running totals and
    /// the calls that just completed (replayed for throughput when recent).
    pub fn apply_artifacts(&mut self, ledger: &ArtifactLedger, calls: &[ArtifactCall], now: Millis) -> Update {
        let mut out = Update::default();
        let before = self.meta.clone();
        self.artifacts = Some(Artifacts::of(ledger));
        self.set_artifact_outcomes(ledger.outcomes(), ledger.interrupted());
        self.playback.retain(|p| p.end > now);
        self.playback.extend(calls.iter().filter_map(|c| Playback::of(c, now)));
        self.refresh_meta();
        if self.meta != before {
            out.meta_changed = true;
            out.events.push(SessionEvent::Meta { meta: self.meta.clone() });
        }
        out
    }

    /// The replica's artifact totals differ from `ledger`'s (first scan, a resync of another
    /// session, a rewritten transcript).
    pub fn artifacts_stale(&self, ledger: &ArtifactLedger) -> bool {
        self.artifacts.as_ref() != Some(&Artifacts::of(ledger)) || self.artifact_outcomes != ledger.outcomes() || self.interrupted != ledger.interrupted()
    }

    /// A subagent/advisor reply is still being replayed into `Liveness.tps` at `now`.
    pub fn replaying(&self, now: Millis) -> bool {
        self.playback.iter().any(|p| p.end > now)
    }

    pub fn ui(&self) -> Option<&UiRequest> {
        self.ui.current()
    }

    /// Board "needs you" for the pending dialog.
    pub fn needs(&self) -> Option<NeedsYou> {
        self.ui.needs(!self.read_only)
    }

    /// Pending dialog `request_id` asks for a secret (bridge ≥ 2.9.0): what it says about it.
    pub fn secret_of(&self, request_id: &str) -> Option<&tf_proto::SecretAsk> {
        self.ui.secret_of(request_id)
    }

    /// Map a tf-proto [`tf_proto::Answer`] to ui-responses (exact labels).
    pub fn answer(&mut self, request_id: &str, answer: &tf_proto::Answer) -> Result<Vec<UiReply>, tf_proto::ApiError> {
        if self.read_only {
            return Err(tf_proto::ApiError::new("permission_denied", "this collab link is read-only"));
        }
        self.ui.answer(request_id, answer)
    }

    pub fn liveness(&self, now: Millis) -> Liveness {
        let k = self.live_key(now);
        let split = self.tps_split(now);
        let total = split.main + split.subagents + split.advisor;
        Liveness {
            last_event_at: self.last_event_at,
            streaming: k.streaming,
            thinking: k.thinking,
            thinking_since: k.thinking_since,
            tool: self.active_tools.last().map(|(_, t)| t.clone()),
            tps: (total > 0.0).then_some(total),
            tps_split: (total > 0.0).then_some(split),
            line: k.line,
            last_row: self.order.last().cloned(),
        }
    }

    /// The tool calls running now, oldest first: call id, the live entry and the call's arguments
    /// (`null` when the replica holds no row for it).
    pub fn running_tools(&self) -> impl Iterator<Item = (&str, &ActiveTool, &Value)> + '_ {
        static NO_ARGS: Value = Value::Null;
        self.active_tools.iter().map(|(call, t)| match self.items.get(&tool_id(call)) {
            Some(TranscriptItem::Tool(item)) => (call.as_str(), t, &item.args),
            _ => (call.as_str(), t, &NO_ARGS),
        })
    }

    /// Output tok/s per spender at `now`: the main agent's streamed deltas over the last 3 s
    /// (chars / 4), plus every subagent/advisor reply being replayed. Each also by model: the
    /// replayed reply's, and for the main agent the model of the message it streams.
    fn tps_split(&self, now: Millis) -> TpsSplit {
        let main = if self.running {
            let chars: u32 = self.rate.iter().filter(|(t, _)| now - t <= TPS_WINDOW_MS).map(|(_, n)| n).sum();
            chars as f32 / 4.0 / (TPS_WINDOW_MS as f32 / 1000.0)
        } else {
            0.0
        };
        let mut split = TpsSplit { main, subagents: 0.0, advisor: 0.0, models: Vec::new() };
        let (mut mains, mut subagents, mut advisors) = (ByModel::default(), ByModel::default(), ByModel::default());
        for p in self.playback.iter().filter(|p| p.start <= now && now < p.end) {
            let (figure, models) = match p.kind {
                ArtifactKind::Subagent => (&mut split.subagents, &mut subagents),
                ArtifactKind::Advisor => (&mut split.advisor, &mut advisors),
            };
            *figure += p.rate;
            models.add(p.model.as_ref(), p.rate.into());
        }
        if main > 0.0 {
            let session = || self.state.model.as_ref().and_then(ModelKey::of_session);
            mains.add(self.main_model.clone().or_else(session).as_ref(), main.into());
        }
        split.models = mains.shares(Spender::Main, main.into());
        split.models.extend(subagents.shares(Spender::Subagents, split.subagents.into()));
        split.models.extend(advisors.shares(Spender::Advisor, split.advisor.into()));
        split
    }

    fn live_key(&self, now: Millis) -> LiveKey {
        let tool = self.active_tools.last().map(|(_, t)| (t.name.clone(), t.label.clone()));
        let running = self.running;
        let phase = if self.request.is_quiet(now) { Phase::Waiting } else { self.phase };
        let line = if let Some((_, label)) = &tool {
            Some(label.clone())
        } else if running {
            self.status_line.clone().or_else(|| match phase {
                Phase::Text => self.last_line.clone(),
                _ if self.thinks_about.is_some() => self.thinks_about.clone(),
                Phase::Thinking => Some("Thinking…".into()),
                Phase::ToolArgs => self.last_line.clone().or_else(|| Some("Preparing tool call…".into())),
                Phase::Waiting => self.last_line.clone().or_else(|| Some("Working…".into())),
            })
        } else {
            self.last_line.clone()
        };
        // omp waiting to send a request again, or compacting, is not the model thinking.
        let model = running && tool.is_none() && self.retry_wait.is_none() && self.compaction.as_ref().is_none_or(|c| c.background);
        let thinking = model && matches!(phase, Phase::Thinking | Phase::Waiting);
        LiveKey {
            streaming: running && phase == Phase::Text && tool.is_none(),
            thinking,
            thinking_since: self.request.since().filter(|_| thinking),
            tool,
            line,
            compacting: self.compaction.is_some(),
        }
    }

    // ── apply ──────────────────────────────────────────────────────────

    /// Apply one guest event at time `now` (epoch ms).
    pub fn apply(&mut self, ev: &GuestEvent, now: Millis) -> Update {
        let mut out = Update::default();
        let live_before = self.live_key(now);
        let meta_before = self.meta.clone();
        let ui_before = self.ui.current().map(|r| r.id.clone());
        self.now = now;
        match ev {
            GuestEvent::Snapshot(snap) => self.load_snapshot(snap, &mut out),
            GuestEvent::Frame(frame) => {
                self.last_event_at = Some(now);
                self.frame(frame, &mut out);
            }
            GuestEvent::Reconnecting { .. } => {}
            GuestEvent::Ended(reason) => {
                let reason = match reason {
                    EndReason::Bye(r) => r.clone(),
                    EndReason::RoomGone => "collab room closed".into(),
                    EndReason::Rejected(m) | EndReason::Fatal(m) => m.clone(),
                    EndReason::Closed => "left".into(),
                };
                self.end(reason, &mut out);
            }
        }
        self.refresh_meta();
        if self.meta != meta_before {
            out.meta_changed = true;
            if !matches!(ev, GuestEvent::Snapshot(_)) {
                out.events.push(SessionEvent::Meta { meta: self.meta.clone() });
            }
        }
        let ui_after = self.ui.current().map(|r| r.id.clone());
        if ui_after != ui_before && !matches!(ev, GuestEvent::Snapshot(_)) {
            out.events.push(SessionEvent::Ui { request: self.ui.current().cloned() });
            if let Some(id) = ui_before {
                out.signals.push(Signal::UiSettled { request_id: id });
            }
            if let Some(id) = ui_after {
                out.signals.push(Signal::Asked { request_id: id });
            }
        }
        out.replies.extend(self.ui.take_replies());
        out.liveness_changed = self.live_key(now) != live_before;
        out
    }

    /// The compaction somebody asked for is over: what [`Self::apply`] hears from omp's
    /// `manual_compaction_end`, which bridges before 2.12.0 don't relay (tf-hostd has it from the
    /// answer of the bridge it asked).
    pub fn compaction_over(&mut self, end: &CompactionEnd, now: Millis) -> Update {
        let mut out = Update { liveness_changed: true, ..Update::default() };
        self.now = now;
        self.compaction_end(end, false, &mut out);
        out
    }

    fn end(&mut self, reason: String, out: &mut Update) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.running = false;
        self.active_tools.clear();
        self.ui.clear();
        out.events.push(SessionEvent::Ended { reason: reason.clone() });
        out.signals.push(Signal::Ended { reason });
    }

    /// This replica without its rows, to apply the session's next snapshot to (and a re-read of its
    /// journal before it) while this one stays as it is: a large session takes seconds to load, which
    /// no lock on this one should last. [`Self::take_over`] then puts the copy in its place.
    pub fn reload_copy(&self) -> Replica {
        Replica {
            agent_id: self.agent_id.clone(),
            header: self.header.clone(),
            state: self.state.clone(),
            meta: self.meta.clone(),
            running: self.running,
            seq: self.seq.clone(),
            epoch: self.epoch.clone(),
            main_spend: self.main_spend,
            main_models: self.main_models.clone(),
            task_spend: self.task_spend,
            task_models: self.task_models.clone(),
            artifacts: self.artifacts.clone(),
            playback: self.playback.clone(),
            subs: self.subs.clone(),
            expected_authors: self.expected_authors.clone(),
            queued_sent: self.queued_sent.clone(),
            told: self.told,
            notes: self.notes.clone(),
            live_rows: self.live_rows.clone(),
            originals: self.originals.clone(),
            expected_originals: self.expected_originals.clone(),
            compaction: self.compaction.clone(),
            journal: self.journal.clone(),
            completion: self.completion.clone(),
            scripts: self.scripts.clone(),
            script_order: self.script_order.clone(),
            ..Replica::new("")
        }
    }

    /// Puts `copy` ([`Self::reload_copy`]) in this replica's place once the session's snapshot, one
    /// omp took before the copy was made, was applied to it, which gave `out`: as if that snapshot
    /// had been applied to this replica now. What a snapshot keeps of the replica it is applied to
    /// ([`Self::load_snapshot`]) goes along as it is here by now: the prompts it was told of
    /// meanwhile, what it saw live that no snapshot has, what tf-hostd read for it. Where that
    /// changes what `out` says, `out` ends with how it is. Returns what this replica was: freeing the
    /// rows of a large session takes a while too.
    pub fn take_over(&mut self, mut copy: Replica, out: &mut Update) -> Replica {
        let same_session = matches!((&self.header, &copy.header), (Some(a), Some(b)) if a.id == b.id);
        let told = std::mem::replace(&mut copy.told, self.told);
        copy.expected_authors = still_awaited(&mut self.expected_authors, &copy.expected_authors, told);
        copy.expected_originals = still_awaited(&mut self.expected_originals, &copy.expected_originals, told);
        copy.ui.carry_on(&mut self.ui);
        // The rows the copy built without what came meanwhile are not what `out` says of them.
        let mut rows = false;
        for (id, note) in std::mem::take(&mut self.notes) {
            if copy.notes.get(&id) != Some(&note) {
                rows |= copy.items.get_mut(&id).is_some_and(|item| annotate(item, &note));
                copy.notes.entry(id).or_default().merge(&note);
            }
        }
        for (id, slots) in std::mem::take(&mut self.originals) {
            if !copy.originals.contains_key(&id) {
                if let Some(TranscriptItem::User(u)) = copy.items.get_mut(&id) {
                    rows |= apply_originals(&mut u.images, &slots);
                }
                copy.originals.insert(id, slots);
            }
        }
        if same_session || self.header.is_none() {
            copy.artifacts = self.artifacts.take();
            copy.playback = std::mem::take(&mut self.playback);
            // The live rows as they came: this replica's, then those of the snapshot's own frames.
            let ids = |rows: &[LiveRow]| rows.iter().map(|r| r.item.id().to_owned()).collect::<HashSet<String>>();
            let (mine, loaded) = (ids(&self.live_rows), ids(&copy.live_rows));
            let new: Vec<LiveRow> = self.live_rows.iter().filter(|r| !loaded.contains(r.item.id())).cloned().collect();
            live_rows::restore(&mut copy.order, &mut copy.items, &new, &copy.journal.left.rows);
            rows |= !new.is_empty();
            let own = std::mem::replace(&mut copy.live_rows, std::mem::take(&mut self.live_rows));
            copy.live_rows.extend(own.into_iter().filter(|r| !mine.contains(r.item.id())));
            let over = copy.live_rows.len().saturating_sub(MAX_LIVE_ROWS);
            copy.live_rows.drain(..over);
            let scripts: Vec<_> = std::mem::take(&mut self.script_order)
                .into_iter()
                .filter(|call| !copy.scripts.contains_key(call))
                .filter_map(|call| self.scripts.remove(&call).map(|script| (call, script)))
                .collect();
            rows |= !copy.keep_scripts(scripts).events.is_empty();
        }
        if same_session {
            copy.queued_sent = still_awaited(&mut self.queued_sent, &copy.queued_sent, told);
            for (id, seen) in std::mem::take(&mut self.completion) {
                let kept = copy.completion.entry(id).or_insert(seen);
                if kept.0 == seen.0 {
                    *kept = seen;
                }
            }
        }
        let before = copy.meta.clone();
        copy.refresh_meta();
        if rows {
            out.events.push(SessionEvent::Reset { snapshot: copy.snapshot(RESET_LIMIT) });
        } else if copy.meta != before {
            out.events.push(SessionEvent::Meta { meta: copy.meta.clone() });
        }
        std::mem::replace(self, copy)
    }

    fn load_snapshot(&mut self, snap: &Snapshot, out: &mut Update) {
        let was_running = self.running;
        let agent_id = std::mem::take(&mut self.agent_id);
        let notes = std::mem::take(&mut self.notes);
        let expected = std::mem::take(&mut self.expected_authors);
        let originals = std::mem::take(&mut self.originals);
        let expected_originals = std::mem::take(&mut self.expected_originals);
        // Journal state survives a resync of the same session (not a rotation), and so does what
        // tf-hostd read before the first snapshot: the artifacts dir, and the session file it
        // reads itself for bridge-backed sessions (journal first, then the snapshot).
        let same_session = self.header.as_ref().is_some_and(|h| h.id == snap.welcome.header.id);
        let keep_artifacts = same_session || self.header.is_none();
        let journal = if keep_artifacts { std::mem::take(&mut self.journal) } else { Journal::default() };
        let artifacts = if keep_artifacts { self.artifacts.take() } else { None };
        let playback = if keep_artifacts { std::mem::take(&mut self.playback) } else { Vec::new() };
        let queued_sent = if same_session { std::mem::take(&mut self.queued_sent) } else { VecDeque::new() };
        let compaction = self.compaction.take().filter(|_| same_session && snap.welcome.state.is_compacting == Some(true));
        // Subagent ids are the session's own: when their estimates changed goes with it.
        let completion = if same_session { std::mem::take(&mut self.completion) } else { HashMap::new() };
        let (scripts, script_order) = if keep_artifacts { (std::mem::take(&mut self.scripts), std::mem::take(&mut self.script_order)) } else { Default::default() };
        // Rows only seen live go back into this session's transcript (also the ones tf-hostd handed
        // back before the first snapshot).
        let live_rows = if keep_artifacts { std::mem::take(&mut self.live_rows) } else { Vec::new() };
        // Notice and retry ids (`n<epoch>.<seq>`, `r<epoch>.<seq>`) never repeat with other content
        // after a reload.
        let (seq, epoch, told) = (std::mem::take(&mut self.seq), std::mem::take(&mut self.epoch), self.told);
        *self = Replica::new(agent_id);
        self.seq = seq;
        self.epoch = epoch;
        self.told = told;
        self.notes = notes;
        self.expected_authors = expected;
        self.originals = originals;
        self.expected_originals = expected_originals;
        self.queued_sent = queued_sent;
        self.compaction = compaction;
        self.live_rows = live_rows;
        self.journal = journal;
        self.artifacts = artifacts;
        self.playback = playback;
        self.completion = completion;
        self.scripts = scripts;
        self.script_order = script_order;
        self.meta.goal = self.journal.goal.clone();
        self.meta.mode = self.journal.mode;
        self.meta.precise = self.journal.precise.then_some(true);
        self.now = out_now(self.now, snap);
        self.emit = false;
        self.header = Some(snap.welcome.header.clone());
        self.read_only = snap.welcome.read_only;
        self.state = snap.welcome.state.clone();
        for agent in &snap.welcome.agents {
            self.subs.entry(agent.id.clone()).or_default().snapshot = Some(agent.clone());
        }
        let (entries, retried) = failure::retried_attempts(&snap.entries);
        self.retried = retried;
        let mut scratch = Update::default();
        for entry in entries {
            self.entry(entry, &mut scratch);
        }
        live_rows::restore(&mut self.order, &mut self.items, &self.live_rows, &self.journal.left.rows);
        // What a reload links or notes (a prompt echoed only in the snapshot) must be kept too.
        out.signals.extend(scratch.signals.into_iter().filter(|s| matches!(s, Signal::Noted { .. } | Signal::OriginalsKept { .. })));
        // Rows from a durable snapshot are final.
        for id in &self.order {
            if let Some(item) = self.items.get_mut(id) {
                finalize(item);
            }
        }
        self.msgs.values_mut().for_each(|m| m.done = true);
        if let Some(todos) = self.journal.todo_edit.clone() {
            self.meta.todos = todos;
        }
        self.running = self.state.is_streaming;
        self.compacting_by_state();
        if self.running {
            self.phase = Phase::Waiting;
            self.request = thinking::Request::Sent(None);
            // A turn in progress (joined mid-turn, a resync, tf-hostd restarted): from here on it
            // is this replica's turn, and its end counts like any other (`TurnEnded`).
            self.turn_started_at = Some(self.now);
            if !was_running {
                out.signals.push(Signal::TurnStarted);
            }
        }
        self.emit = true;
        self.refresh_meta();
        out.meta_changed = true;
        out.liveness_changed = true;
        out.events.push(SessionEvent::Reset { snapshot: self.snapshot(RESET_LIMIT) });
    }

    fn frame(&mut self, frame: &HostFrame, out: &mut Update) {
        match frame {
            HostFrame::Event { event } => self.event(event, out),
            HostFrame::Entry { entry } => self.entry(entry, out),
            HostFrame::State { state } => {
                out.pulse(PulseKind::State, 1);
                // `state` is debounced (100 ms): a stale `isStreaming: true` can trail `agent_end`.
                // Adopt it only for mid-turn joins, never right after a turn ended.
                let quiet = self.turn_ended_at.is_none_or(|t| self.now - t > 2000);
                if state.is_streaming && !self.running && quiet {
                    self.running = true;
                    self.said_running = true;
                    self.phase = Phase::Waiting;
                    self.request = thinking::Request::Sent(None);
                    self.turn_started_at.get_or_insert(self.now);
                } else if !state.is_streaming && self.running && self.said_running {
                    // No event of it came, so none will end it: there was no turn, or its end came first.
                    self.running = false;
                    self.said_running = false;
                    self.turn_started_at = None;
                    self.request = thinking::Request::Answered;
                }
                self.state = state.clone();
                self.compacting_by_state();
            }
            HostFrame::Agents { agents } => {
                let ids: HashSet<&str> = agents.iter().map(|a| a.id.as_str()).collect();
                for (id, sub) in self.subs.iter_mut() {
                    if !ids.contains(id.as_str()) {
                        sub.snapshot = None;
                    }
                }
                for a in agents {
                    let sub = self.subs.entry(a.id.clone()).or_default();
                    // Running again after the roster said it was not (a retry or resume): the
                    // earlier failure is over. A first or repeated `running` proves nothing.
                    if a.status == "running" && sub.snapshot.as_ref().is_some_and(|prev| prev.status != "running") {
                        sub.restarted();
                    }
                    sub.snapshot = Some(a.clone());
                }
                self.subs.retain(|_, s| s.snapshot.is_some() || s.progress.is_some() || s.lifecycle.is_some());
                out.pulse(PulseKind::Event, 1);
            }
            HostFrame::Bus { channel, data } => {
                self.bus(channel, data);
                out.pulse(PulseKind::Event, 1);
            }
            HostFrame::UiRequest { request } => {
                let call = self.call_for_request(request);
                self.ui.request(request, &call, self.now);
            }
            HostFrame::UiRequestEnd { req_id } => self.ui.end(*req_id),
            HostFrame::Bye { reason } => self.end(reason.clone(), out),
            HostFrame::Error { message } => {
                let level = NoticeLevel::Warn;
                self.notice(level, message.clone(), Some("collab".into()), out);
            }
            HostFrame::Welcome(_) | HostFrame::SnapshotChunk(_) | HostFrame::Transcript(_) | HostFrame::Unknown(_) => {}
        }
    }

    // ── events ─────────────────────────────────────────────────────────

    fn event(&mut self, ev: &Value, out: &mut Update) {
        let ty = s(ev, "type").unwrap_or("");
        let only_said = self.said_running;
        if ["agent_", "turn_", "message_", "tool_execution_"].iter().any(|run| ty.starts_with(run)) {
            self.said_running = false;
        }
        match ty {
            "agent_start" => {
                // omp's delayed continue (once the retry is due) or a new run: nothing is waited for.
                if self.retry_wait.as_ref().is_some_and(|w| !self.running || retry::over_at_agent_start(w, self.now)) {
                    self.retry_wait = None;
                }
                if !self.running || only_said {
                    out.signals.push(Signal::TurnStarted);
                    self.turn_started_at = Some(self.now);
                    self.turn_chars = 0;
                    self.last_line = None;
                    self.tail_error = None;
                }
                self.running = true;
                self.phase = Phase::Waiting;
                self.request = thinking::Request::Sent(Some(self.now));
                self.status_line = None;
                out.pulse(PulseKind::Event, 1);
            }
            "agent_end" => {
                self.finish_turn(out);
                out.pulse(PulseKind::Event, 1);
            }
            // One round of the turn: a request to the model, then the tools its reply calls.
            "turn_start" => {
                self.turn_output = false;
                self.phase = Phase::Waiting;
                self.request = thinking::Request::Sent(Some(self.now));
                out.pulse(PulseKind::Event, 1);
            }
            "turn_end" => out.pulse(PulseKind::Event, 1),
            "message_start" | "message_update" | "message_end" => {
                let msg = ev.get("message").or_else(|| ev.get("assistantMessageEvent").and_then(|a| a.get("partial")));
                let Some(msg) = msg else { return };
                let fin = ty == "message_end";
                match s(msg, "role") {
                    Some("assistant") => {
                        // The part a `thinking_end`, `text_end` or `toolcall_end` closed.
                        let mut closed = None;
                        if let Some(ame) = ev.get("assistantMessageEvent") {
                            let kind = s(ame, "type").unwrap_or("");
                            // omp cut off a reply that went in circles and asked again: another one
                            // comes in its place.
                            if kind == "start" {
                                let t = self.msg_ts(msg);
                                self.msgs.entry(t).or_default().parts.clear();
                            }
                            self.phase = match kind {
                                t if t.starts_with("thinking") => Phase::Thinking,
                                t if t.starts_with("toolcall") => Phase::ToolArgs,
                                t if t.starts_with("text") => Phase::Text,
                                _ => self.phase,
                            };
                            closed = u(ame, "contentIndex").filter(|_| kind.ends_with("_end")).map(|i| i as usize);
                        }
                        if ty == "message_start" {
                            let t = self.msg_ts(msg);
                            self.msgs.entry(t).or_default().whole = true;
                            self.heard = None;
                        }
                        self.heard = Some((self.heard.map_or(self.now, |(first, _)| first), self.now));
                        self.assistant(msg, fin, closed, out);
                        if fin {
                            self.request = thinking::Request::Answered;
                            self.last_ending = Ending::of(msg);
                        }
                    }
                    Some("toolResult") => {
                        if fin {
                            self.tool_result(msg, true, out);
                        }
                    }
                    Some(role) if user_runs::is_user_run(role) => {
                        if ty == "message_start" || fin {
                            self.user_run(msg, out);
                        }
                    }
                    Some(_) => {
                        if ty == "message_start" || fin {
                            self.user_message(msg, None, out);
                        }
                    }
                    None => {}
                }
            }
            // A stopped command's last output can come after its message was taken back.
            "tool_execution_start" | "tool_execution_update" | "tool_execution_end" if self.left_call(s(ev, "toolCallId").unwrap_or("")) => {}
            "tool_execution_start" => self.tool_start(ev, out),
            "tool_execution_update" => self.tool_update(ev, out),
            "tool_execution_end" => {
                let call_id = s(ev, "toolCallId").unwrap_or("").to_owned();
                let name = s(ev, "toolName").unwrap_or("").to_owned();
                let result = ev.get("result").cloned().unwrap_or(Value::Null);
                self.tool_finish(&call_id, &name, &result, b(ev, "isError"), None, true, out);
            }
            "notice" => {
                let level = match s(ev, "level") {
                    Some("error") => NoticeLevel::Error,
                    Some("warning" | "warn") => NoticeLevel::Warn,
                    _ => NoticeLevel::Info,
                };
                let text = s(ev, "message").unwrap_or("").to_owned();
                let source = s(ev, "source").map(str::to_owned);
                // omp's `xd://` mount notices (`SessionTools.#notifyXdevMountDelta`): tool plumbing
                // that lists every mounted MCP tool, not something to read in the conversation.
                if level == NoticeLevel::Info && source.as_deref() == Some("xdev") {
                    return;
                }
                // Presence churn (our own joins/leaves on every resync) is not transcript-worthy.
                let presence = source.as_deref() == Some("collab")
                    && (text.ends_with("joined the collab session")
                        || text.ends_with("joined the collab session (read-only)")
                        || text.ends_with("left the collab session"));
                if presence {
                    out.signals.push(Signal::Notice { level, text });
                } else {
                    // A standing notice (bridge ≥ 2.1: config warnings) comes again with every resync.
                    self.notice_row(level, text, source, non_empty(ev, "key"), out);
                }
            }
            "auto_compaction_start" | "manual_compaction_start" => {
                let auto = ty == "auto_compaction_start";
                let mode = non_empty(ev, if auto { "action" } else { "mode" }).map(str::to_owned);
                // A handoff somebody asked for works beside the turns; omp's own upkeep never does.
                let background = !auto && mode.as_deref() == Some(HANDOFF);
                if !background {
                    self.status_line = Some(format!("{}…", tf_proto::compaction_words(mode.as_deref()).running));
                }
                let trigger = (s(ev, "reason") == Some("idle")).then(|| "idle-timer".to_owned());
                self.compaction = Some(CompactionRun { since: self.now, mode, auto, background, cancel: false, trigger });
                out.pulse(PulseKind::Event, 1);
            }
            "auto_compaction_end" | "manual_compaction_end" => self.compaction_end(&CompactionEnd::of(ev), ty == "auto_compaction_end", out),
            "auto_retry_start" => self.retry_start(ev, out),
            "auto_retry_end" => self.retry_end(ev, out),
            "thinking_level_changed" => {
                if let Some(level) = s(ev, "thinkingLevel").and_then(parse_thinking) {
                    self.state.thinking_level = s(ev, "thinkingLevel").map(str::to_owned);
                    out.signals.push(Signal::ThinkingChanged { level });
                }
            }
            _ => out.pulse(PulseKind::Event, 1),
        }
    }

    /// omp's compaction is over. One that went well shows as the entry or the marker it leaves; how
    /// any other ended goes into the transcript, in omp's words.
    fn compaction_end(&mut self, end: &CompactionEnd, auto: bool, out: &mut Update) {
        let run = self.compaction.take();
        self.compacted_at = Some(self.now);
        if run.as_ref().is_none_or(|r| !r.background) {
            self.status_line = None;
            // The request it held up goes out now.
            if let thinking::Request::Sent(_) = self.request {
                self.request = thinking::Request::Sent(Some(self.now));
            }
        }
        let what = tf_proto::compaction_words(run.as_ref().and_then(|r| r.mode.as_deref())).name;
        let error = end.error.as_deref();
        let (level, text) = if end.cancelled {
            let why = error.filter(|e| !e.starts_with("Compaction cancelled"));
            (NoticeLevel::Info, why.map_or(format!("{what} cancelled"), |why| format!("{what} cancelled: {why}")))
        } else if let Some(err) = error {
            match end {
                // Whoever asked for it was told.
                _ if end.skipped && !auto => return,
                // Not the end of it: omp goes on, or it is done and says what is wrong still.
                _ if end.skipped || end.done || err.contains("trying the next preferred") => (NoticeLevel::Warn, err.to_owned()),
                _ => (NoticeLevel::Error, format!("{what} failed: {err}")),
            }
        } else if let Some(summary) = end.summary.as_ref().filter(|_| !self.marked_at.is_some_and(|t| run.as_ref().is_some_and(|r| r.since <= t))) {
            (NoticeLevel::Info, summary.clone())
        } else {
            return;
        };
        self.notice(level, text, Some("compaction".into()), out);
    }

    /// omp's collab `state` says whether it compacts (omp ≥ 19.7), for a guest that joined
    /// meanwhile or missed the end. A `state` can trail the end by a moment.
    fn compacting_by_state(&mut self) {
        match (self.state.is_compacting, &self.compaction) {
            (Some(true), None) if self.compacted_at.is_none_or(|t| self.now - t > 2_000) => {
                self.compaction = Some(CompactionRun { since: self.now, mode: None, auto: true, background: false, cancel: false, trigger: None });
            }
            (Some(false), Some(run)) if !run.background => self.compaction = None,
            _ => {}
        }
    }

    fn finish_turn(&mut self, out: &mut Update) {
        let ending = std::mem::take(&mut self.last_ending);
        let aborted = ending.stop.as_deref() == Some("aborted");
        // Close anything still marked live.
        let streaming_ids: Vec<String> = self
            .order
            .iter()
            .filter(|id| match self.items.get(*id) {
                Some(TranscriptItem::Assistant(a)) => a.streaming,
                Some(TranscriptItem::Thinking(t)) => t.streaming,
                _ => false,
            })
            .cloned()
            .collect();
        for id in streaming_ids {
            if let Some(mut item) = self.items.get(&id).cloned() {
                finalize(&mut item);
                self.upsert(item, out);
            }
        }
        let open: Vec<String> = self
            .tools
            .iter()
            .filter(|(_, t)| !t.ended)
            .map(|(id, _)| id.clone())
            .collect();
        for call in open {
            let id = tool_id(&call);
            if let Some(TranscriptItem::Tool(mut t)) = self.items.get(&id).cloned() {
                if matches!(t.status, ToolStatus::Running | ToolStatus::Pending) {
                    t.status = if aborted { ToolStatus::Aborted } else { ToolStatus::Error };
                    if t.status == ToolStatus::Error && t.error.is_none() {
                        t.error = Some("tool did not complete".into());
                    }
                    self.upsert(TranscriptItem::Tool(t), out);
                }
            }
            if let Some(ts) = self.tools.get_mut(&call) {
                ts.ended = true;
            }
        }
        self.active_tools.clear();
        let was = self.running;
        self.turn_ended_at = Some(self.now);
        if let (true, Some(start)) = (was, self.turn_started_at) {
            let secs = (self.now - start) as f32 / 1000.0;
            if secs > 0.2 && self.turn_chars > 0 {
                self.turn_tps = Some(self.turn_chars as f32 / 4.0 / secs);
            }
        }
        self.running = false;
        // Nothing is being produced once the run is over. A bridge-served session reads omp's file
        // ahead of the live frames, so the next run's prompt can land between its `agent_start`
        // and `turn_start`: this run's output must not make that prompt a steer.
        self.turn_output = false;
        self.request = thinking::Request::Answered;
        self.status_line = None;
        self.tail_error = ending.error.clone().filter(|_| !aborted);
        if aborted {
            self.retry_wait = None;
        }
        if was {
            self.keep_turn_failure(out);
            out.signals.push(Signal::TurnEnded { aborted, error: ending.error, refusal: ending.refusal });
        }
    }

    /// The run ended in a failure: its error row is kept as a [`LiveRow`], since omp does not persist
    /// every terminal error (a provider refusal, never); a rebuild puts it back only where the file
    /// lacks it. A refusal's row comes back without the text the provider refused. A failed message
    /// with text is omp's to keep.
    fn keep_turn_failure(&mut self, out: &mut Update) {
        let Some((_, id)) = self.turn_failure.take() else { return };
        let Some(TranscriptItem::Assistant(row)) = self.items.get(&id) else { return };
        if row.error.is_none() || (!row.text.is_empty() && row.refusal.is_none()) {
            return;
        }
        let mut row = row.clone();
        row.text.clear();
        self.keep_row(TranscriptItem::Assistant(row), out);
    }

    fn retry_start(&mut self, ev: &Value, out: &mut Update) {
        let attempt = u(ev, "attempt").unwrap_or(1) as u32;
        let max = u(ev, "maxAttempts").unwrap_or(0) as u32;
        let error = s(ev, "errorMessage").unwrap_or("").to_owned();
        let delay = f(ev, "delayMs").unwrap_or(0.0) / 1000.0;
        // The failed attempt's error row is superseded by the retry notice (and stays away when the
        // session file brings the attempt back).
        if let Some(t) = self.last_failed.take() {
            self.retried.insert(t);
            self.remove(&error_row_id(t), out);
        }
        self.turn_failure = None;
        let streak = match &self.retry {
            Some(r) if attempt > 1 => r.clone(),
            _ => RetryStreak { id: format!("r{}.{}", self.epoch, self.next_seq()), at: self.now },
        };
        let text = format!("Retrying ({attempt}/{max}) in {delay:.1}s: {}", clip(&error, 160));
        self.status_line = Some(format!("Retrying ({attempt}/{max})…"));
        let item = TranscriptItem::Notice(NoticeItem {
            id: streak.id.clone(),
            at: streak.at,
            level: NoticeLevel::Warn,
            text,
            source: Some("retry".into()),
        });
        self.upsert(item, out);
        self.retry = Some(streak);
        self.retry_wait = Some(retry::wait(self.now, attempt, max, delay * 1000.0, &error));
        out.signals.push(Signal::Retry { attempt, max, error });
    }

    fn retry_end(&mut self, ev: &Value, out: &mut Update) {
        self.status_line = None;
        self.retry_wait = None;
        let Some(streak) = self.retry.take() else { return };
        let attempt = u(ev, "attempt").unwrap_or(0);
        let (level, text) = if b(ev, "success") {
            (NoticeLevel::Info, format!("Recovered after {attempt} {}", if attempt == 1 { "retry" } else { "retries" }))
        } else {
            let err = s(ev, "finalError").unwrap_or("retries exhausted");
            (NoticeLevel::Error, format!("Gave up after {attempt} retries: {}", clip(err, 160)))
        };
        self.upsert(
            TranscriptItem::Notice(NoticeItem { id: streak.id, at: streak.at, level, text, source: Some("retry".into()) }),
            out,
        );
    }

    fn notice(&mut self, level: NoticeLevel, text: String, source: Option<String>, out: &mut Update) {
        self.notice_row(level, text, source, None, out);
    }

    /// A notice row; warnings and errors are kept as [`LiveRow`]s. `key`: a standing notice (a config
    /// warning) that bridges ≥ 2.1 announce again with every resync: one row per key.
    fn notice_row(&mut self, level: NoticeLevel, text: String, source: Option<String>, key: Option<&str>, out: &mut Update) {
        let id = match key {
            Some(key) => {
                let id = format!("n:{}", clip(key, 96));
                if self.items.contains_key(&id) {
                    return;
                }
                id
            }
            None => format!("n{}.{}", self.epoch, self.next_seq()),
        };
        let text = failure::cap(&text, failure::ERROR_CAP);
        out.signals.push(Signal::Notice { level, text: text.clone() });
        let keep = self.emit && live_rows::keeps_notice(level, source.as_deref());
        let item = TranscriptItem::Notice(NoticeItem { id, at: self.now, level, text, source });
        self.upsert(item.clone(), out);
        if keep {
            self.keep_row(item, out);
        }
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    // ── messages ───────────────────────────────────────────────────────

    fn msg_ts(&mut self, msg: &Value) -> Millis {
        ts(msg).unwrap_or(self.now)
    }

    /// Diff an assistant message (any of start/update/end/entry) into rows. `closed`: the part that
    /// just ended, though none followed it.
    fn assistant(&mut self, msg: &Value, fin: bool, closed: Option<usize>, out: &mut Update) {
        let t = self.msg_ts(msg);
        let content = arr(msg, "content");
        let mut state = self.msgs.remove(&t).unwrap_or_default();
        state.parts.resize(content.len(), thinking::Part::default());
        let model = s(msg, "model").map(str::to_owned);
        if let Some(key) = ModelKey::of_call(msg) {
            self.main_model = Some(key);
        }
        let usage = msg.get("usage").map(token_usage);
        // How it ended goes on its last text row, else on an error row of its own (`a<ts>.e`).
        let ending = if fin { Ending::of(msg) } else { Ending::default() };
        let last_text = content.iter().rposition(visible_text);
        // omp stamps it when the message ended (omp ≥ 18.13): its tool calls start then.
        let completed_at = u(msg, "completedAt").map(|c| c as Millis);
        let last_live = content.len().saturating_sub(1);
        for (i, blk) in content.iter().enumerate() {
            let kind = if failure::prose(blk).is_some() { "text" } else { s(blk, "type").unwrap_or("") };
            let part = &mut state.parts[i];
            let newly_done = !part.done && (fin || i < last_live || closed == Some(i));
            if newly_done && (part.seen || state.whole) {
                part.ended = Some(self.now);
            }
            part.seen = true;
            part.done |= newly_done;
            let streaming = !part.done;
            match kind {
                "text" | "thinking" | "redactedThinking" => {
                    let id = format!("a{t}.{i}");
                    let text = failure::prose(blk).or_else(|| s(blk, "thinking")).unwrap_or("");
                    // Providers open empty text blocks; a row appears with the first character
                    // that shows.
                    if kind == "text" && text.trim().is_empty() && !self.items.contains_key(&id) {
                        continue;
                    }
                    if kind == "text" && !text.is_empty() {
                        self.turn_output = true;
                        if let Some(frag) = last_sentence(text) {
                            self.last_line = Some(frag);
                        }
                    }
                    let item = if kind == "text" {
                        let ends = fin && last_text == Some(i);
                        TranscriptItem::Assistant(AssistantItem {
                            id: id.clone(),
                            at: t,
                            text: text.to_owned(),
                            streaming,
                            model: if fin { model.clone() } else { None },
                            usage: if fin { usage.clone() } else { None },
                            stop_reason: if ends { ending.stop.clone() } else { None },
                            error: if ends { ending.error.clone() } else { None },
                            error_status: if ends { ending.status } else { None },
                            refusal: if ends { ending.refusal.clone() } else { None },
                        })
                    } else {
                        if newly_done || fin {
                            let noted = self.notes.get(&id).and_then(|n| n.thinking_ms);
                            let (thought, note) = thinking::thought(msg, t, &state.parts, i, noted, fin);
                            state.parts[i].thought = thought;
                            if note && self.emit {
                                self.note(&id, RowNote { thinking_ms: thought, ..RowNote::default() }, out);
                            }
                        }
                        TranscriptItem::Thinking(ThinkingItem {
                            id: id.clone(),
                            at: t,
                            text: text.to_owned(),
                            streaming,
                            duration_ms: state.parts[i].thought,
                            since: if streaming { thinking::began(msg, t, &state.parts, i) } else { None },
                            redacted: kind == "redactedThinking"
                                || (text.is_empty() && blk.get("thinkingSignature").is_some() && !streaming),
                            title: thinking::title(blk),
                        })
                    };
                    self.stream_text(item, newly_done, out);
                }
                "toolCall" => {
                    let call_id = s(blk, "id").unwrap_or("").to_owned();
                    if call_id.is_empty() {
                        continue;
                    }
                    self.turn_output = true;
                    self.tool_call_block(&call_id, blk, t, completed_at, !streaming, out);
                }
                _ => {}
            }
        }
        self.thinks_about = content.last().filter(|_| !fin).and_then(thinking::title);
        if fin {
            self.message_ended(t, ending, last_text, model, usage, out);
        } else {
            self.request = thinking::Request::reply(msg, t, &state.parts);
        }
        state.done = fin;
        self.msgs.insert(t, state);
    }

    /// A message ended (`message_end`, or its entry) with `ending`: one that failed without text gets
    /// its error row, unless omp's auto-retry superseded it. Remembers the failure for a retry that
    /// supersedes it and for the end of the run.
    fn message_ended(&mut self, t: Millis, ending: Ending, last_text: Option<usize>, model: Option<String>, usage: Option<TokenUsage>, out: &mut Update) {
        let failed = ending.failed();
        if self.tail_stop.is_none_or(|(f, _)| t >= f) {
            self.tail_stop = Some((t, ending.retryable()));
        }
        let errored_row = match last_text {
            Some(i) => failed.then(|| format!("a{t}.{i}")),
            None if failed && !self.retried.contains(&t) => {
                let id = error_row_id(t);
                let item = AssistantItem {
                    id: id.clone(),
                    at: t,
                    text: String::new(),
                    streaming: false,
                    model,
                    usage,
                    stop_reason: ending.stop,
                    error: ending.error,
                    error_status: ending.status,
                    refusal: ending.refusal,
                };
                self.upsert(TranscriptItem::Assistant(item), out);
                Some(id)
            }
            None => None,
        };
        // Newer messages only: a late entry of an older one does not change what the run ends with.
        if self.last_failed.is_none_or(|f| t >= f) {
            self.last_failed = (failed && last_text.is_none() && !self.retried.contains(&t)).then_some(t);
        }
        if self.emit && self.turn_failure.as_ref().is_none_or(|(f, _)| t >= *f) {
            self.turn_failure = errored_row.map(|id| (t, id));
        }
    }

    /// Upsert or append a text/thinking row, preferring `append` deltas.
    fn stream_text(&mut self, item: TranscriptItem, newly_done: bool, out: &mut Update) {
        let id = item.id().to_owned();
        let (new_text, field) = match &item {
            TranscriptItem::Assistant(a) => (a.text.as_str(), AppendField::Text),
            TranscriptItem::Thinking(t) => (t.text.as_str(), AppendField::Text),
            _ => return self.upsert(item, out),
        };
        let shown = match self.items.get(&id) {
            Some(TranscriptItem::Assistant(a)) => Some(a.text.as_str()),
            Some(TranscriptItem::Thinking(t)) => Some(t.text.as_str()),
            _ => None,
        };
        // A new title goes with the whole row: an append is its text alone.
        let titled = matches!(&item, TranscriptItem::Thinking(t) if t.title.is_some());
        let pulse_kind = if matches!(item, TranscriptItem::Thinking(_)) { PulseKind::Thinking } else { PulseKind::Token };
        match shown {
            Some(shown) if !newly_done && !titled && new_text.len() > shown.len() && new_text.starts_with(shown) => {
                let delta = new_text[shown.len()..].to_owned();
                let n = delta.chars().count() as u32;
                self.rate.push_back((self.now, n));
                self.turn_chars += n as u64;
                while self.rate.front().is_some_and(|(t, _)| self.now - t > TPS_WINDOW_MS) {
                    self.rate.pop_front();
                }
                out.pulse(pulse_kind, (n / 16).max(1));
                match self.items.get_mut(&id) {
                    Some(TranscriptItem::Assistant(a)) => a.text.push_str(&delta),
                    Some(TranscriptItem::Thinking(t)) => t.text.push_str(&delta),
                    _ => {}
                }
                if self.emit {
                    out.events.push(SessionEvent::Append { id, field, text: delta, at: None });
                }
            }
            _ => {
                if shown.is_none() {
                    let n = new_text.chars().count() as u32;
                    if n > 0 {
                        self.rate.push_back((self.now, n));
                        if self.emit {
                            self.turn_chars += n as u64;
                        }
                        out.pulse(pulse_kind, (n / 16).max(1));
                    }
                }
                self.upsert(item, out);
            }
        }
    }

    fn user_message(&mut self, msg: &Value, entry_ts: Option<Millis>, out: &mut Update) {
        let role = s(msg, "role").unwrap_or("");
        let custom_type = s(msg, "customType");
        if custom_type == Some("async-result") {
            self.learn_outcomes(msg.get("details"), "");
        }
        let t = entry_ts.or_else(|| ts(msg)).unwrap_or(self.now);
        let from_btw = custom_type == Some(BTW_INJECT);
        // A prompt after the turn: omp runs that next, not the turn again.
        if (role == "user" || from_btw) && self.tail_stop.is_some_and(|(f, _)| t >= f) {
            self.tail_stop = None;
        }
        let id = format!("u{t}");
        if custom_type == Some(IMAGE_ATTACHMENT) {
            self.attachment_source(id, msg, out);
            return;
        }
        if (role == "custom" || custom_type.is_some()) && msg.get("display").and_then(Value::as_bool) == Some(false) {
            return;
        }
        if let Some(message) = irc::incoming(role, custom_type, msg) {
            let is_new = !self.items.contains_key(&id);
            let (text, peer) = (message.text.clone(), message.peer.clone());
            self.upsert(TranscriptItem::Irc(IrcItem { id, at: t, message }), out);
            if is_new && self.emit {
                out.signals.push(Signal::Prompted { text, author: Some(format!("{peer} via IRC")) });
            }
            return;
        }
        match custom_type {
            // Live, omp's word that a shake or a spotlight cut the context: its cuts are in the
            // session file's entry, which the row may stand for already.
            Some(compaction::MARKER) => {
                if let Some(marker) = compaction::marker(msg.get("details"))
                    && !self.items.contains_key(&id)
                {
                    self.marked(marker, &[], id, t, out);
                }
                return;
            }
            Some(HANDOFF) => {
                let row = compaction::handoff_row(&content_text(msg.get("content")), id, t);
                return self.compacted(row, out);
            }
            _ => {}
        }
        let text = match custom_type {
            Some("advisor") => advisor_text(msg).unwrap_or_else(|| content_text(msg.get("content"))),
            _ => content_text(msg.get("content")),
        };
        let mut images = content_images(msg.get("content"));
        if let Some(full) = self.journal.images.get(&id) {
            fill_cut_images(&mut images, full);
        }
        if text.is_empty() && images.is_empty() {
            return;
        }
        if !images.is_empty() && !self.originals.contains_key(&id) {
            self.link_kept_originals(&id, text.trim(), &images, out);
        }
        if let Some(slots) = self.originals.get(&id) {
            apply_originals(&mut images, slots);
        }
        let is_new = !self.items.contains_key(&id);
        // Arrived while the agent was producing this turn's output: a steer. An omp that does not
        // say so itself (`steering` on the message) leaves none in its file either, so it is noted
        // for rows rebuilt from it.
        if is_new && self.emit && self.running && self.turn_output {
            self.note(&id, RowNote { steering: true, ..RowNote::default() }, out);
        }
        let (mut author, synthetic) = match (role, custom_type) {
            (_, Some("collab-prompt")) => (msg.get("details").and_then(|d| non_empty(d, "from")).map(str::to_owned), false),
            (_, Some(BTW_INJECT)) => (None, false),
            (_, Some(other)) => (Some(other.to_owned()), true),
            ("developer", _) => (None, true),
            _ => (None, b(msg, "synthetic")),
        };
        if !synthetic {
            if let Some(a) = self.notes.get(&id).and_then(|n| n.author.clone()) {
                author = Some(a);
            } else if let Some(i) = self.expected_authors.iter().position(|e| e.text == text.trim()) {
                let a = self.expected_authors.remove(i).expect("position is in range").what;
                self.note(&id, RowNote { author: Some(a.clone()), ..RowNote::default() }, out);
                author = Some(a);
            }
        }
        if is_new && !synthetic && !self.queued_sent.is_empty() {
            // A snapshot replays old rows too: only one at or after the send can be the echo.
            let key = queue_key(&text);
            if let Some(i) = self.queued_sent.iter().position(|q| t + 5_000 >= q.what.at && queue_key(&q.text) == key) {
                self.queued_sent.remove(i);
            }
        }
        if custom_type == Some(SKILL_PROMPT) && s(msg, "attribution") == Some("user") {
            self.skills_run.insert(id.clone());
        }
        let steering = b(msg, "steering") || self.notes.get(&id).is_some_and(|n| n.steering);
        let item = TranscriptItem::User(UserItem { id, at: t, text: text.clone(), images, author: author.clone(), steering, synthetic, from_btw });
        self.upsert(item, out);
        // omp's own notices (a background job's result, an advisor's note) are no prompts.
        if is_new && self.emit && !synthetic {
            out.signals.push(Signal::Prompted { text, author });
        }
    }

    /// omp made room in the model's context: its row, and live, that the context is as small as omp
    /// says until its next `state` counts it.
    fn compacted(&mut self, row: CompactionItem, out: &mut Update) {
        let is_new = !self.items.contains_key(&row.id);
        self.upsert(TranscriptItem::Compaction(row.clone()), out);
        if !self.emit || !is_new || row.branch {
            return;
        }
        if let (Some(after), Some(used)) = (row.tokens_after, &mut self.state.context_usage) {
            used.tokens = Some(after as f64);
            used.percent = None;
        }
        out.signals.push(Signal::Compacted { item: row });
    }

    /// omp's marker of a pass that wrote no summary, or, from an older omp, what it adds to the
    /// compaction right before it.
    fn marked(&mut self, marker: &Value, ops: &[Value], id: String, at: Millis, out: &mut Update) {
        if let Some(TranscriptItem::Compaction(last)) = self.order.last().and_then(|last| self.items.get(last))
            && let Some(row) = compaction::adds_to(last, marker)
        {
            return self.upsert(TranscriptItem::Compaction(row), out);
        }
        if self.emit {
            self.marked_at = Some(self.now);
        }
        let row = compaction::marker_row(marker, ops, id, at);
        // Without its bridge, tf-hostd hears of it this once (collab mirrors no `custom` entries).
        if self.emit && ops.is_empty() {
            self.compacted(row.clone(), out);
            self.keep_row(TranscriptItem::Compaction(row), out);
        } else {
            self.compacted(row, out);
        }
    }

    /// A quick command the user ran (`!`, `!!`, `$`, `$$`): omp's `bashExecution` /
    /// `pythonExecution` message, live or as its entry (`user_runs.rs`).
    fn user_run(&mut self, msg: &Value, out: &mut Update) {
        let row = user_runs::row(msg, ts(msg).unwrap_or(self.now));
        self.upsert(TranscriptItem::Tool(row), out);
    }

    /// The echo of a prompt whose originals tf-hostd kept: link those its images don't already show.
    fn link_kept_originals(&mut self, id: &str, text: &str, images: &[ImageRef], out: &mut Update) {
        let Some(i) = self.expected_originals.iter().position(|e| e.text == text && e.what.len() == images.len()) else { return };
        let kept = self.expected_originals.remove(i).expect("position is in range").what;
        let slots: Vec<Option<String>> =
            images.iter().zip(kept).map(|(img, k)| (shown_sha256(img).as_deref() != Some(k.sha256.as_str())).then_some(k.path)).collect();
        if slots.iter().any(Option::is_some) {
            out.signals.push(Signal::OriginalsKept { id: id.to_owned(), originals: slots.clone() });
            self.originals.insert(id.to_owned(), slots);
        }
    }

    /// omp's hidden `image-attachment` companion of a TUI-pasted image: the pasted file is the
    /// original of image `details.index` (1-based) of the user row sharing its timestamp.
    fn attachment_source(&mut self, id: String, msg: &Value, out: &mut Update) {
        let Some(details) = msg.get("details") else { return };
        let (Some(index), Some(path)) = (u(details, "index"), non_empty(details, "path")) else { return };
        let Some(slot) = (index as usize).checked_sub(1).filter(|i| *i < 64) else { return };
        let slots = self.originals.entry(id.clone()).or_default();
        if slots.get(slot).is_some_and(|o| o.as_deref() == Some(path)) {
            return;
        }
        if slots.len() <= slot {
            slots.resize(slot + 1, None);
        }
        slots[slot] = Some(path.to_owned());
        let patched = match (self.items.get(&id), self.originals.get(&id)) {
            (Some(TranscriptItem::User(u)), Some(slots)) => {
                let mut item = u.clone();
                apply_originals(&mut item.images, slots).then_some(item)
            }
            _ => None,
        };
        if let Some(item) = patched {
            self.upsert(TranscriptItem::User(item), out);
        }
    }

    // ── tools ──────────────────────────────────────────────────────────

    /// A `toolCall` block of an assistant message (streaming, ended, or its entry). Complete, its
    /// arguments as the session file records them ([`tool_args`]) are the row's for good: that is
    /// what a rebuild from the file shows, whatever `tool_execution_start` carried.
    fn tool_call_block(&mut self, call_id: &str, blk: &Value, at: Millis, completed_at: Option<Millis>, args_done: bool, out: &mut Update) {
        let id = tool_id(call_id);
        let name = s(blk, "name").unwrap_or("").to_owned();
        let raw = blk.get("arguments").unwrap_or(&Value::Null);
        let intent = non_empty(blk, "intent").or_else(|| non_empty(raw, "i")).map(str::to_owned);
        let args = tool_args(raw);
        match tools::reply_write(&name, &args) {
            // omp ≥ 19.4's mid-turn reply (`write out://…`): the agent's prose, streamed as its
            // arguments arrive, never a tool row.
            Some(true) => {
                self.reply_calls.insert(call_id.to_owned());
                return self.reply_row(call_id, &args, at, !args_done, out);
            }
            // A write whose path could still become `out://`: no row until it can tell.
            None if !args_done && !self.items.contains_key(&id) => return,
            _ => {}
        }
        let state = self.tools.entry(call_id.to_owned()).or_insert_with(|| ToolState::new(&name));
        state.block = true;
        state.completed_at = completed_at.or(state.completed_at);
        match self.items.get(&id) {
            None => {
                let item = ToolItem {
                    id,
                    at,
                    call_id: call_id.to_owned(),
                    title: tools::title(&name, &args),
                    label: tools::call_label(&name, &args, None),
                    setting: settings::change(&name, &args, None),
                    tool: name,
                    intent,
                    args,
                    status: ToolStatus::Pending,
                    duration_ms: None,
                    output: None,
                    truncated: false,
                    view: None,
                    error: None,
                    artifact: None,
                    user_run: None,
                    mcp: None,
                    jobs: None,
                };
                self.upsert(TranscriptItem::Tool(item), out);
            }
            Some(TranscriptItem::Tool(existing)) if args_done => {
                let mut t = existing.clone();
                if !name.is_empty() {
                    t.tool = name;
                }
                t.at = at;
                t.title = tools::title(&t.tool, &args);
                if t.label.is_none() {
                    t.label = tools::call_label(&t.tool, &args, None);
                }
                // What omp said of it stands: a result can be there before the call's entry.
                if t.setting.as_ref().is_none_or(|s| s.outcome.is_none()) {
                    t.setting = settings::change(&t.tool, &args, None);
                }
                t.args = args;
                t.intent = intent;
                self.upsert(TranscriptItem::Tool(t), out);
            }
            _ => {}
        }
    }

    fn ensure_tool(&mut self, call_id: &str, name: &str, args: Option<&Value>, intent: Option<&str>) -> ToolItem {
        let id = tool_id(call_id);
        match self.items.get(&id) {
            Some(TranscriptItem::Tool(t)) => t.clone(),
            _ => {
                let args = args.map(tool_args).unwrap_or(Value::Null);
                ToolItem {
                    id,
                    at: self.now,
                    call_id: call_id.to_owned(),
                    title: tools::title(name, &args),
                    label: tools::call_label(name, &args, None),
                    setting: settings::change(name, &args, None),
                    tool: name.to_owned(),
                    intent: intent.map(str::to_owned),
                    args,
                    status: ToolStatus::Pending,
                    duration_ms: None,
                    output: None,
                    truncated: false,
                    view: None,
                    error: None,
                    artifact: None,
                    user_run: None,
                    mcp: None,
                    jobs: None,
                }
            }
        }
    }

    /// [`tools::view`] with the time each subagent's completion estimate on a task card took its
    /// value ([`Self::completion_stamp`]).
    fn tool_view(&mut self, name: &str, args: &Value, result: Option<&Value>, is_error: Option<bool>) -> Option<tf_proto::ToolView> {
        let mut view = tools::view(name, args, result, is_error);
        if let Some(tf_proto::ToolView::Task(task)) = &mut view {
            for agent in &mut task.agents {
                agent.completion_at = agent.completion_pct.map(|pct| self.completion_stamp(&agent.id, pct));
            }
        }
        view
    }

    /// When subagent `id`'s completion estimate took the value `pct`: kept while the estimate stays
    /// (any number of progress frames and rebuilds), now when it changed.
    fn completion_stamp(&mut self, id: &str, pct: f32) -> Millis {
        match self.completion.get(id) {
            Some(&(seen, at)) if seen == pct => at,
            _ => {
                self.completion.insert(id.to_owned(), (pct, self.now));
                self.now
            }
        }
    }

    fn tool_start(&mut self, ev: &Value, out: &mut Update) {
        let call_id = s(ev, "toolCallId").unwrap_or("").to_owned();
        let name = s(ev, "toolName").unwrap_or("").to_owned();
        let args = ev.get("args").filter(|a| !a.is_null());
        if self.reply_calls.contains(&call_id) || args.is_some_and(|a| tools::reply_write(&name, a) == Some(true)) {
            self.reply_calls.insert(call_id.clone());
            if !self.items.contains_key(&tool_id(&call_id))
                && let Some(a) = args
            {
                self.reply_row(&call_id, &tool_args(a), self.now, false, out);
            }
            return;
        }
        let intent = non_empty(ev, "intent");
        let mut t = self.ensure_tool(&call_id, &name, args, intent);
        // The event carries omp's validated copy of the arguments: it stands in only until the
        // call's own block lands (a join mid-call), as the file never records it.
        if !self.tools.get(&call_id).is_some_and(|st| st.block) {
            if let Some(a) = args {
                t.args = tool_args(a);
                t.title = tools::title(&name, &t.args);
                t.label = tools::call_label(&name, &t.args, None);
                t.setting = settings::change(&name, &t.args, None);
            }
            if let Some(i) = intent {
                t.intent = Some(i.to_owned());
            }
        }
        t.status = ToolStatus::Running;
        // Bridge ≥ 2.8.0: the command as omp parses it, until the run's own script comes.
        let before = t.view.take();
        t.view = tools::view(&name, &t.args, None, None);
        if let Some(tf_proto::ToolView::Bash(v)) = &mut t.view {
            v.script = ev.get("shellViz").and_then(tools::shell_script);
        }
        keep_script(&mut t.view, before.as_ref());
        let label = tools::label(&name, &t.args, &t.title);
        let now = self.now;
        let state = self.tools.entry(call_id.clone()).or_insert_with(|| ToolState::new(&name));
        state.name.clone_from(&name);
        state.started = Some(now);
        state.ended = false;
        self.active_tools.retain(|(c, _)| c != &call_id);
        self.active_tools.push((call_id, ActiveTool { name, label, started_at: self.now }));
        self.turn_output = true;
        out.pulse(PulseKind::Tool, 1);
        self.upsert(TranscriptItem::Tool(t), out);
    }

    fn tool_update(&mut self, ev: &Value, out: &mut Update) {
        let call_id = s(ev, "toolCallId").unwrap_or("");
        let name = s(ev, "toolName").unwrap_or("").to_owned();
        let Some(partial) = ev.get("partialResult") else { return };
        if self.reply_calls.contains(call_id) {
            return;
        }
        if self.items.contains_key(&tool_id(call_id)) {
            self.tool_replies(call_id, partial.get("details"), self.now, out);
        }
        out.pulse(PulseKind::Tool, 1);
        let id = tool_id(call_id);
        let Some(TranscriptItem::Tool(current)) = self.items.get(&id).cloned() else {
            let mut t = self.ensure_tool(call_id, &name, ev.get("args"), None);
            t.status = ToolStatus::Running;
            t.output = Some(cap_output(&content_text(partial.get("content"))).0);
            t.view = self.tool_view(&name, &t.args, Some(partial), None);
            return self.upsert(TranscriptItem::Tool(t), out);
        };
        let text = content_text(partial.get("content"));
        let shown = current.output.clone().unwrap_or_default();
        let mut new_view = self.tool_view(&name, &current.args, Some(partial), None);
        keep_script(&mut new_view, current.view.as_ref());
        let jobs = tools::jobs(&name, partial.get("details"));
        // A bash view changes with its script; its output streams as appends.
        let view_changed = jobs != current.jobs || new_view.is_some() && new_view != current.view && (name == "bash" || !tools::streams_output(&name));
        if !view_changed && text.len() > shown.len() && text.starts_with(&shown) && text.len() <= OUTPUT_CAP {
            let delta = text[shown.len()..].to_owned();
            if let Some(TranscriptItem::Tool(t)) = self.items.get_mut(&id) {
                t.output = Some(text.clone());
            }
            if self.emit {
                out.events.push(SessionEvent::Append { id, field: AppendField::Output, text: delta, at: None });
            }
        } else if view_changed || text != shown {
            let mut t = current;
            let (o, trunc) = cap_output(&text);
            t.output = Some(o);
            t.truncated = trunc;
            if new_view.is_some() {
                t.view = new_view;
            }
            t.jobs = jobs;
            self.upsert(TranscriptItem::Tool(t), out);
        }
    }

    /// A call's result: `tool_execution_end` (`ended_at` none: its result message follows), or
    /// its result message (`ended_at`: the message's timestamp), live or as an entry. With the
    /// message the row is exactly what a rebuild from the file shows. `effects`: also fold the
    /// result into meta and liveness (not when an entry only settles a row its events finished).
    #[expect(clippy::too_many_arguments, reason = "the end event and the result message each supply these from their own fields")]
    fn tool_finish(&mut self, call_id: &str, name: &str, result: &Value, is_error: bool, ended_at: Option<Millis>, effects: bool, out: &mut Update) {
        let name = if name.is_empty() { self.tools.get(call_id).map(|t| t.name.clone()).unwrap_or_default() } else { name.to_owned() };
        if self.reply_calls.contains(call_id) {
            return self.reply_finished(call_id, result, is_error, out);
        }
        let mut t = self.ensure_tool(call_id, &name, None, None);
        let text = content_text(result.get("content"));
        let details = result.get("details");
        // `task` settles its own children; `wait` (and any tool that lists jobs) reports background
        // ones.
        self.learn_outcomes(details, &name);
        let (o, trunc) = cap_output(&text);
        let already_final = matches!(t.status, ToolStatus::Ok | ToolStatus::Error | ToolStatus::Aborted | ToolStatus::Denied);
        t.status = tools::status(&name, &text, details, is_error);
        t.output = (!o.is_empty()).then_some(o);
        t.truncated = trunc;
        let before = t.view.take();
        t.view = self.tool_view(&name, &t.args, Some(result), Some(is_error));
        // A result without a script (omp's session file keeps the trace, not the script) keeps the
        // row's, settled, else the one kept for the call across reloads.
        if let Some(tf_proto::ToolView::Bash(v)) = &mut t.view {
            if v.script.is_none() {
                v.script = match before {
                    Some(tf_proto::ToolView::Bash(b)) => b.script.map(settled),
                    _ => None,
                }
                .or_else(|| self.scripts.get(call_id).cloned());
            }
            if let Some(script) = v.script.clone() {
                self.remember_script(call_id, &script);
            }
        }
        t.mcp = match name.as_str() {
            _ if !is_error => None,
            "eval" => mcp_failure::in_eval(details, &text),
            _ => mcp_failure::failure(&name, details, &text),
        };
        t.label = tools::call_label(&name, &t.args, details);
        t.jobs = tools::jobs(&name, details);
        t.setting = settings::change(&name, &t.args, details.filter(|_| !is_error));
        // omp's diagnostic block starts `MCP failure`: its message says what failed (the call's, or
        // that of the first tool command of a bash call that failed).
        let commands = match &t.view {
            Some(tf_proto::ToolView::Bash(b)) => b.tool_commands.as_deref().unwrap_or_default(),
            _ => &[],
        };
        let diagnosed = t.mcp.as_ref().or_else(|| commands.iter().find_map(|c| c.mcp.as_ref())).filter(|_| first_line(&text) == "MCP failure");
        t.error = is_error.then(|| clip(diagnosed.map_or_else(|| first_line(&text), |m| m.message.as_str()), 300)).filter(|e| !e.is_empty());
        t.artifact = if is_error { None } else { tools::presented(&name, details) };
        // From omp's own records, so a rebuild finds the same: the tool's wall time (bash), else
        // from the call's start (its message ended) to its result. Until that result lands, what
        // the live events measured.
        let state = self.tools.get(call_id);
        let start = state.and_then(|st| st.completed_at).unwrap_or(t.at);
        let measured = state.and_then(|st| st.started).map(|st| (self.now - st).max(0) as u64);
        t.duration_ms = details
            .and_then(|d| f(d, "wallTimeMs"))
            .map(|ms| ms as u64)
            .or_else(|| ended_at.map(|end| (end - start).max(0) as u64))
            .or(measured)
            .or(t.duration_ms);
        if effects {
            if let Some(phases) = tools::todo_change(&name, details, is_error) {
                self.meta.todos = phases;
                if self.emit {
                    self.journal.todo_edit = None;
                }
            }
            if !is_error {
                self.record_file_edits(call_id, t.view.as_ref());
            }
            self.active_tools.retain(|(c, _)| c != call_id);
            out.pulse(PulseKind::Tool, 1);
            if is_error && !already_final && self.emit && t.status == ToolStatus::Error {
                out.signals.push(Signal::ToolError { tool: name.clone(), error: t.error.clone().unwrap_or_default() });
            }
            if !already_final
                && self.emit
                && let Some(artifact) = &t.artifact
            {
                out.signals.push(Signal::Presented { artifact: artifact.clone() });
            }
        }
        self.tools.entry(call_id.to_owned()).or_insert_with(|| ToolState::new(&name)).ended = true;
        self.upsert(TranscriptItem::Tool(t), out);
        // omp draws what the call replied (`details.replies`) and the files it changed outside the
        // edit tools (`details.changes`) after it.
        let at = ended_at.unwrap_or(self.now);
        self.tool_replies(call_id, details, at, out);
        self.change_cards(call_id, &name, details, at, effects, out);
    }

    /// Folds a diff view into `SessionMeta.files` (paths relative to the session cwd; omp-internal paths such as `local://` are left out).
    fn record_file_edits(&mut self, call_id: &str, view: Option<&tf_proto::ToolView>) {
        let Some(tf_proto::ToolView::Diff(d)) = view else { return };
        // `meta.cwd` is only refreshed after a snapshot replay, so read the source directly.
        let cwd = self.session_cwd().map(|c| format!("{}/", c.trim_end_matches('/')));
        let files: Vec<ChangedFile> = d
            .files
            .iter()
            // omp's own files (`local://…`) are artifacts, not changes to the repository.
            .filter(|f| !is_session_internal(&f.path))
            .map(|f| ChangedFile {
                path: cwd.as_deref().and_then(|c| f.path.strip_prefix(c)).unwrap_or(&f.path).to_owned(),
                added: f.added,
                removed: f.removed,
                status: f.status,
                old_path: None,
            })
            .collect();
        // Each call's files are folded in once: a resync replays every call again, and one bash
        // call brings up to thousands of change cards (`details.changes`).
        if let Some(&at) = self.file_edit_at.get(call_id) {
            if self.file_edits[at].1 != files {
                self.file_edits[at].1 = files;
                self.changed_files_stale = true;
            }
            return;
        }
        if !self.changed_files_stale {
            for f in &files {
                fold_changed_file(&mut self.meta.files, &mut self.changed_file_at, f);
            }
        }
        self.file_edit_at.insert(call_id.to_owned(), self.file_edits.len());
        self.file_edits.push((call_id.to_owned(), files));
    }

    /// `meta.files` folded anew from every call's files, once a call's own files changed.
    fn refold_changed_files(&mut self) {
        self.changed_files_stale = false;
        self.meta.files.clear();
        self.changed_file_at.clear();
        for f in self.file_edits.iter().flat_map(|(_, fs)| fs) {
            fold_changed_file(&mut self.meta.files, &mut self.changed_file_at, f);
        }
    }

    fn tool_result(&mut self, msg: &Value, effects: bool, out: &mut Update) {
        let call_id = s(msg, "toolCallId").unwrap_or("").to_owned();
        if call_id.is_empty() {
            return;
        }
        let name = s(msg, "toolName").unwrap_or("").to_owned();
        let result = serde_json::json!({"content": msg.get("content").cloned().unwrap_or(Value::Null), "details": msg.get("details").cloned().unwrap_or(Value::Null)});
        let ended_at = ts(msg);
        if !self.emit
            && let Some(end) = ended_at
        {
            // A snapshot's clock follows the file.
            self.now = end;
        }
        self.tool_finish(&call_id, &name, &result, b(msg, "isError"), ended_at, effects, out);
    }

    /// A reply write's row (`write out://…`): its content as the agent's prose, streaming while its
    /// arguments arrive; nothing until the content shows a character.
    fn reply_row(&mut self, call_id: &str, args: &Value, at: Millis, streaming: bool, out: &mut Update) {
        let id = tool_id(call_id);
        let text = s(args, "content").unwrap_or("");
        if text.trim().is_empty() && !self.items.contains_key(&id) {
            return;
        }
        self.turn_output = true;
        if let Some(frag) = last_sentence(text) {
            self.last_line = Some(frag);
        }
        let done = !streaming && matches!(self.items.get(&id), Some(TranscriptItem::Assistant(a)) if a.streaming);
        let item = AssistantItem { id, at, text: text.to_owned(), streaming, model: None, usage: None, stop_reason: None, error: None, error_status: None, refusal: None };
        self.stream_text(TranscriptItem::Assistant(item), done, out);
    }

    /// A reply write's result: the row stops streaming; a refused write keeps its text with omp's
    /// reason (`Write failed` without one).
    fn reply_finished(&mut self, call_id: &str, result: &Value, is_error: bool, out: &mut Update) {
        self.active_tools.retain(|(c, _)| c != call_id);
        if let Some(st) = self.tools.get_mut(call_id) {
            st.ended = true;
        }
        let Some(TranscriptItem::Assistant(mut a)) = self.items.get(&tool_id(call_id)).cloned() else { return };
        a.streaming = false;
        if is_error {
            let text = content_text(result.get("content"));
            a.error = Some(if text.trim().is_empty() { "Write failed".to_owned() } else { clip(first_line(&text), 300) });
            a.stop_reason = Some("error".to_owned());
        }
        self.upsert(TranscriptItem::Assistant(a), out);
    }

    /// What a bash or eval call replied to the user through `out://` (`details.replies`, omp ≥ 19.4),
    /// each as the agent's prose after the call (rows `t:<call>.reply<n>`), as its frames bring them.
    fn tool_replies(&mut self, call_id: &str, details: Option<&Value>, at: Millis, out: &mut Update) {
        let Some(replies) = details.and_then(|d| d.get("replies")).and_then(Value::as_array) else { return };
        for (n, reply) in replies.iter().enumerate() {
            let Some(text) = reply.as_str().filter(|t| !t.trim().is_empty()) else { continue };
            let id = format!("{}.reply{n}", tool_id(call_id));
            if self.items.contains_key(&id) {
                continue;
            }
            self.turn_output = true;
            if let Some(frag) = last_sentence(text) {
                self.last_line = Some(frag);
            }
            let item = AssistantItem { id, at, text: text.to_owned(), streaming: false, model: None, usage: None, stop_reason: None, error: None, error_status: None, refusal: None };
            self.upsert(TranscriptItem::Assistant(item), out);
        }
    }

    /// The files a settled bash or eval call changed outside the edit tools (`details.changes`, omp
    /// ≥ 19.4.2: `sed -i`, redirections, the Python it ran, whatever else its shell saw change),
    /// drawn after the call. Up to [`MAX_CHANGE_CARDS`] each as the settled card of the edit or
    /// write call that would have made the change (rows `t:<call>:change:<n>`), counted in the
    /// session's changed files like an edit's. More (a checkout, a worktree added or removed, a
    /// copy: thousands of files with their contents) as one card listing them (`t:<call>:changes`,
    /// [`Self::changes_card`]), which the session's changed files leave out. A call settled again
    /// keeps only the rows it draws then: none when its details list no changes (omp leaves
    /// `changes` out when no file changed), while a result without details leaves them as they are.
    fn change_cards(&mut self, call_id: &str, name: &str, details: Option<&Value>, at: Millis, effects: bool, out: &mut Update) {
        if name != "bash" && name != "eval" {
            return;
        }
        let Some(details) = details.filter(|d| d.is_object()) else { return };
        let changes = details.get("changes").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        // omp draws the changes of the edit and write tools only.
        let drawn: Vec<(usize, &str, &Value, &Value)> = changes
            .iter()
            .enumerate()
            .filter_map(|(n, change)| {
                let tool = s(change, "tool").filter(|t| *t == "edit" || *t == "write")?;
                let args = change.get("args").filter(|a| a.is_object())?;
                Some((n, tool, args, change))
            })
            .collect();
        let rows: Vec<String> = if drawn.len() <= MAX_CHANGE_CARDS {
            drawn.into_iter().map(|(n, tool, args, change)| self.change_card(call_id, n, tool, args, change, at, effects, out)).collect()
        } else {
            vec![self.changes_card(call_id, &drawn, at, out)]
        };
        for id in self.change_rows.remove(call_id).iter().flatten().filter(|id| !rows.contains(id)) {
            self.forget_file_edits(id);
            self.remove(id, out);
        }
        if !rows.is_empty() {
            self.change_rows.insert(call_id.to_owned(), rows);
        }
    }

    /// Change `n` of call `call_id` as the settled card of the edit or write call that would have
    /// made it; its id.
    #[expect(clippy::too_many_arguments, reason = "one change of the call, and how its call settled")]
    fn change_card(&mut self, call_id: &str, n: usize, tool: &str, args: &Value, change: &Value, at: Millis, effects: bool, out: &mut Update) -> String {
        let id = format!("{}:change:{n}", tool_id(call_id));
        let view = change_view(tool, args, change);
        if effects {
            self.record_file_edits(&id, view.as_ref());
        }
        let item = ToolItem {
            id: id.clone(),
            at,
            call_id: format!("{call_id}:change:{n}"),
            tool: tool.to_owned(),
            title: tools::title(tool, args),
            intent: None,
            args: args.clone(),
            status: ToolStatus::Ok,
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
        };
        self.upsert(TranscriptItem::Tool(item), out);
        id
    }

    /// The one card of a call that changed more than [`MAX_CHANGE_CARDS`] files (tool `changes`,
    /// a diff view of every file): each file with its line counts, with its diff while the card's
    /// diffs stay within [`CHANGES_DIFF_BUDGET`], else `omitted`. Titled by what became of the
    /// files (`1022 new`, `3 changed · 1 deleted`); its id.
    fn changes_card(&mut self, call_id: &str, drawn: &[(usize, &str, &Value, &Value)], at: Millis, out: &mut Update) -> String {
        let id = format!("{}:changes", tool_id(call_id));
        let mut files = Vec::with_capacity(drawn.len());
        let mut budget = CHANGES_DIFF_BUDGET;
        for (_, tool, args, change) in drawn {
            let Some(tf_proto::ToolView::Diff(d)) = change_view(tool, args, change) else { continue };
            for mut f in d.files {
                if f.patch.len() > CHANGES_FILE_DIFF_MAX.min(budget) {
                    f.patch = String::new();
                    f.omitted = Some(true);
                } else {
                    budget -= f.patch.len();
                }
                files.push(f);
            }
        }
        let count = |pick: fn(FileStatus) -> bool| files.iter().filter(|f| pick(f.status)).count();
        let title = [
            (count(|s| matches!(s, FileStatus::Added | FileStatus::Untracked)), "new"),
            (count(|s| matches!(s, FileStatus::Modified | FileStatus::Renamed)), "changed"),
            (count(|s| s == FileStatus::Deleted), "deleted"),
        ]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, what)| format!("{n} {what}"))
        .collect::<Vec<_>>()
        .join(" · ");
        let item = ToolItem {
            id: id.clone(),
            at,
            call_id: format!("{call_id}:changes"),
            tool: "changes".to_owned(),
            title,
            intent: None,
            args: Value::Object(serde_json::Map::new()),
            status: ToolStatus::Ok,
            duration_ms: None,
            output: None,
            truncated: false,
            view: Some(tf_proto::ToolView::Diff(tf_proto::DiffView { files })),
            error: None,
            artifact: None,
            user_run: None,
            mcp: None,
            label: None,
            jobs: None,
            setting: None,
        };
        self.upsert(TranscriptItem::Tool(item), out);
        id
    }

    /// Row `id` no longer stands for files it counted in `SessionMeta.files`: they are folded anew
    /// without it ([`Self::refresh_meta`]).
    fn forget_file_edits(&mut self, id: &str) {
        if let Some(&at) = self.file_edit_at.get(id)
            && !self.file_edits[at].1.is_empty()
        {
            self.file_edits[at].1.clear();
            self.changed_files_stale = true;
        }
    }

    /// Which tool call a ui-request belongs to (ask tool / approval); for an ask question, the index
    /// of its ★ recommended option: the call's `questions[].recommended`, which omp's ask dialog
    /// only shows as the initially selected row (`initialIndex`, also 0 without one); and what the
    /// agent wrote before asking. omp ≥ 18.18 asks with one HTML form (`html`), and a running form
    /// owns every dialog that is no approval: omp runs one ask at a time, and the bridge marks a
    /// form's ★ in its labels (omp's ` (Recommended)`).
    fn call_for_request(&self, req: &UiRequestFrame) -> ui::RequestCall {
        let title = req.title();
        // A secret (bridge ≥ 2.9.0): the agent's open `request_secret` call and what it wrote before
        // it; none for omp's own secret prompts.
        if req.secret().is_some() {
            return self
                .order
                .iter()
                .rev()
                .take(40)
                .find_map(|id| match self.items.get(id) {
                    Some(TranscriptItem::Tool(t)) if t.tool == "request_secret" && matches!(t.status, ToolStatus::Pending | ToolStatus::Running) => {
                        Some(ui::RequestCall { call_id: Some(t.call_id.clone()), recommended: None, context: Some(ask_context::ask_context(&self.order, &self.items, &t.id)) })
                    }
                    _ => None,
                })
                .unwrap_or_default();
        }
        if let Some(rest) = title.strip_prefix("Allow tool: ") {
            let tool = first_line(rest);
            let call = self
                .active_tools
                .iter()
                .rev()
                .find(|(c, a)| a.name == tool || self.tools.get(c).is_some_and(|t| t.name == tool))
                .map(|(c, _)| c.clone())
                .or_else(|| self.open_tool_named(tool));
            return ui::RequestCall { call_id: call, ..ui::RequestCall::default() };
        }
        let q = title.strip_prefix("Custom answer: ").unwrap_or(title);
        self.order
            .iter()
            .rev()
            .take(40)
            .find_map(|id| match self.items.get(id) {
                Some(TranscriptItem::Tool(t)) if t.tool == "ask" && matches!(t.status, ToolStatus::Pending | ToolStatus::Running) => {
                    let recommended = if t.args.get("html").is_some_and(Value::is_string) {
                        None
                    } else {
                        let question = arr(&t.args, "questions").iter().find(|qq| s(qq, "question") == Some(q))?;
                        question.get("recommended").and_then(Value::as_u64).and_then(|i| usize::try_from(i).ok())
                    };
                    let context = ask_context::ask_context(&self.order, &self.items, &t.id);
                    Some(ui::RequestCall { call_id: Some(t.call_id.clone()), recommended, context: Some(context) })
                }
                _ => None,
            })
            .unwrap_or_default()
    }

    fn open_tool_named(&self, tool: &str) -> Option<String> {
        self.order.iter().rev().take(40).find_map(|id| match self.items.get(id) {
            Some(TranscriptItem::Tool(t)) if t.tool == tool && matches!(t.status, ToolStatus::Pending | ToolStatus::Running) => {
                Some(t.call_id.clone())
            }
            _ => None,
        })
    }

    // ── entries ────────────────────────────────────────────────────────

    fn entry(&mut self, entry: &Value, out: &mut Update) {
        let entry_id = s(entry, "id").unwrap_or("").to_owned();
        let at = ts(entry).unwrap_or(self.now);
        if !entry_id.is_empty() && !self.knows_entry(&entry_id) {
            if self.recent_entries.len() >= ENTRY_MEMORY {
                self.recent_entries.pop_front();
            }
            self.recent_entries.push_back(entry_id.clone());
        }
        match s(entry, "type").unwrap_or("") {
            "message" => {
                let Some(msg) = entry.get("message") else { return };
                match s(msg, "role") {
                    Some("assistant") => {
                        if !self.emit {
                            self.now = ts(msg).unwrap_or(at);
                        }
                        // Live, the row already streamed: this only reconciles it.
                        self.assistant(msg, true, None, out);
                        self.count_cost(&entry_id, msg);
                        let calls: Vec<String> =
                            arr(msg, "content").iter().filter(|b| s(b, "type") == Some("toolCall")).filter_map(|b| s(b, "id")).filter(|c| !c.is_empty()).map(str::to_owned).collect();
                        if !entry_id.is_empty() && !calls.is_empty() {
                            self.entry_calls.insert(entry_id.clone(), calls);
                        }
                    }
                    Some("toolResult") => {
                        // Live, the call's events already finished it: the entry only settles the
                        // row as the file keeps it (what a rebuild shows); meta took the result then.
                        let settled = self.emit && self.tools.get(s(msg, "toolCallId").unwrap_or("")).is_some_and(|t| t.ended);
                        self.tool_result(msg, !settled, out);
                        if s(msg, "toolName") == Some("task") {
                            self.count_task_cost(&entry_id, msg);
                        }
                    }
                    Some(role) if user_runs::is_user_run(role) => self.user_run(msg, out),
                    Some(_) => self.user_message(msg, None, out),
                    None => {}
                }
            }
            "custom_message" => self.user_message(entry, Some(at), out),
            "model_change" => {
                let model = s(entry, "model").unwrap_or("").to_owned();
                self.upsert(TranscriptItem::Mode(ModeItem { id: format!("m{entry_id}"), at, text: format!("Model: {model}") }), out);
                if self.emit {
                    if let Some((provider, id)) = model.split_once('/') {
                        let r = ModelRef { provider: provider.into(), id: id.into(), label: None };
                        out.signals.push(Signal::ModelChanged { model: r });
                    }
                }
            }
            "thinking_level_change" => {
                let level = s(entry, "thinkingLevel").unwrap_or("off");
                self.upsert(TranscriptItem::Mode(ModeItem { id: format!("m{entry_id}"), at, text: format!("Thinking: {level}") }), out);
            }
            "compaction" => {
                if let Some(replaced) = self.snapcompact.as_ref().and_then(|last| last.replaced_by(entry)) {
                    let id = format!("c{replaced}");
                    self.remove(&id, out);
                }
                self.snapcompact = compaction::Snapcompact::of(entry);
                self.compacted(compaction::entry_row(entry, format!("c{entry_id}"), at), out);
            }
            "branch_summary" => self.compacted(compaction::branch_row(entry, format!("c{entry_id}"), at), out),
            "mode_change" | "custom" => {
                self.journal_entry(entry);
                if let Some(todos) = &self.journal.todo_edit {
                    self.meta.todos = todos.clone();
                }
                if let Some((marker, ops)) = compaction::shake(entry) {
                    // The id its live message has.
                    self.marked(marker, ops, format!("u{at}"), at, out);
                }
            }
            _ => {}
        }
    }

    // ── journal (entries collab does not mirror) ───────────────────────

    /// The main agent's id (`AgentSnapshot.kind == "main"`, usually `Main`): pass it to
    /// [`crate::Guest::fetch_transcript`] to read the session journal.
    pub fn main_agent_id(&self) -> Option<&str> {
        self.subs.values().filter_map(|s| s.snapshot.as_ref()).find(|a| a.kind == "main").map(|a| a.id.as_str())
    }

    /// Byte offset of the main session journal read so far (`from_byte` for the next fetch).
    pub fn journal_offset(&self) -> u64 {
        self.journal.offset
    }

    /// Ingest a slice of the main session's JSONL journal (a `fetch_transcript(main, journal_offset())`
    /// reply). omp's collab host mirrors neither `mode_change`, `custom` nor `model_usage` entries,
    /// so goal and plan mode (`meta.goal`, `meta.mode`), user `/todo` edits and the main agent's
    /// side-call spend come from here. Keep fetching while the reply's text is non-empty (replies
    /// are capped at 4 MiB).
    pub fn apply_journal(&mut self, chunk: &crate::guest::TranscriptChunk) -> Update {
        if chunk.error.is_some() {
            return Update::default();
        }
        let entries: Vec<Value> = chunk.text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
        self.apply_journal_entries(&entries, chunk.new_size)
    }

    /// [`Self::apply_journal`] for entries already parsed (tf-hostd reads the session file itself
    /// for bridge-backed sessions). `new_size` is the journal offset after them; one below the
    /// current offset means the file was replaced, and the journal state starts over. Entries the
    /// journal does not cover (assistant turns, tool results, …) are skipped.
    pub fn apply_journal_entries(&mut self, entries: &[Value], new_size: u64) -> Update {
        let mut out = Update::default();
        let before = self.meta.clone();
        if new_size < self.journal.offset {
            // File replaced/truncated: the slice starts over.
            self.journal = Journal { offset: 0, ..Journal::default() };
        }
        for entry in entries {
            match s(entry, "type") {
                Some("mode_change" | "custom") => self.journal_entry(entry),
                Some("model_usage") => self.side_call(entry),
                // Same timestamps as `entry` uses for the row id.
                Some("custom_message") if s(entry, "customType") == Some(IMAGE_ATTACHMENT) => {
                    if let Some(t) = ts(entry) {
                        self.attachment_source(format!("u{t}"), entry, &mut out);
                    }
                }
                Some("custom_message") => self.journal_images(entry, ts(entry), &mut out),
                Some("message") => {
                    let Some(msg) = entry.get("message") else { continue };
                    match s(msg, "role") {
                        // The list as the `todo` tool left it: an edit made before it is part of it.
                        Some("toolResult") => {
                            if tools::todo_change(s(msg, "toolName").unwrap_or(""), msg.get("details"), b(msg, "isError")).is_some() {
                                self.journal.todo_edit = None;
                            }
                        }
                        Some("assistant") => {}
                        _ => self.journal_images(msg, None, &mut out),
                    }
                }
                _ => {}
            }
        }
        if let Some(todos) = &self.journal.todo_edit {
            self.meta.todos = todos.clone();
        }
        self.journal.offset = new_size;
        self.meta.cost = self.usage();
        if self.meta != before {
            out.meta_changed = true;
            out.events.push(SessionEvent::Meta { meta: self.meta.clone() });
        }
        out
    }

    /// A call billed to the main agent beside its turns (omp `entryUsage` of a `model_usage` entry);
    /// collab never mirrors them.
    fn side_call(&mut self, entry: &Value) {
        let Some(usage) = entry.get("usage") else { return };
        let call = Spend::of_usage(usage);
        self.journal.side.add(&call);
        self.journal.side_models.add(ModelKey::of_call(entry).as_ref(), call.usd);
    }

    /// Entries of the session file on branches the session left ([`branch::split`]: a message taken
    /// back, a step back with `/tree`), oldest first; call it before [`Self::apply_journal_entries`]
    /// of the same read. Nothing of them is shown, and rows only seen live there go with them; what
    /// they cost stays in the session's spend, as in omp's own total.
    pub fn leave_entries(&mut self, left: &[Value]) {
        if left.is_empty() {
            return;
        }
        let mut gone = Replica::new("");
        gone.emit = false;
        for entry in left {
            match s(entry, "type") {
                Some("model_usage") => self.side_call(entry),
                _ => gone.entry(entry, &mut Update::default()),
            }
        }
        if let Some(spend) = &gone.main_spend {
            self.journal.side.add(spend);
        }
        self.journal.side_models.merge(&gone.main_models);
        let known = &mut self.journal.left;
        known.entries.extend(gone.recent_entries);
        known.entries.drain(..known.entries.len().saturating_sub(ENTRY_MEMORY));
        known.rows.extend(gone.items.into_keys());
    }

    /// Tool call `call_id` was made on a branch the session left ([`Self::leave_entries`]), and is no
    /// part of the conversation.
    fn left_call(&self, call_id: &str) -> bool {
        let id = tool_id(call_id);
        self.journal.left.rows.contains(&id) && !self.items.contains_key(&id)
    }

    /// Forgets what the journal said (goal, plan mode, todo edits, side-call spend, user images, the
    /// branches the session left), before tf-hostd re-reads a session file from its start. The rows
    /// and meta stay until the re-read replaces them.
    pub fn reset_journal(&mut self) {
        self.journal = Journal::default();
    }

    /// The transcript file of agent `id` (a subagent): from TeleFlock's bridge roster, else from
    /// omp's lifecycle frames.
    pub fn agent_session_file(&self, id: &str) -> Option<&str> {
        let sub = self.subs.get(id)?;
        sub.snapshot.as_ref().and_then(|a| a.session_file.as_deref()).or(sub.session_file.as_deref()).filter(|f| !f.is_empty())
    }

    fn journal_entry(&mut self, entry: &Value) {
        match s(entry, "type") {
            Some("mode_change") => {
                let mode = s(entry, "mode").unwrap_or("none");
                let data = entry.get("data");
                self.journal.mode = match mode {
                    "plan" => OmpMode::Plan,
                    "plan_paused" => OmpMode::PlanPaused,
                    _ => OmpMode::Normal,
                };
                // omp's session is in the mode of the latest change; precise mode excludes the others.
                self.journal.precise = mode == "precise";
                self.journal.goal = match mode {
                    "goal" | "goal_paused" => data.and_then(|d| d.get("goal")).and_then(|g| goal_info(g, mode == "goal_paused")),
                    _ => None,
                };
            }
            Some("custom") => match s(entry, "customType") {
                Some("goal-completed") => self.journal.goal = None,
                Some("user_todo_edit") => {
                    if let Some(phases) = tools::todo_phases("todo", entry.get("data")) {
                        self.journal.todo_edit = Some(phases);
                    }
                }
                _ => return,
            },
            _ => return,
        }
        self.meta.goal = self.journal.goal.clone();
        self.meta.mode = self.journal.mode;
        self.meta.precise = self.journal.precise.then_some(true);
    }

    /// A journal user row: remember its blobs and fill in a transcript row whose payloads collab cut.
    fn journal_images(&mut self, msg: &Value, entry_ts: Option<Millis>, out: &mut Update) {
        let Some(t) = entry_ts.or_else(|| ts(msg)) else { return };
        let full = content_images(msg.get("content"));
        if !full.iter().any(|i| i.blob.is_some()) {
            return;
        }
        let id = format!("u{t}");
        if let Some(TranscriptItem::User(u)) = self.items.get(&id) {
            let mut item = u.clone();
            if fill_cut_images(&mut item.images, &full) {
                self.upsert(TranscriptItem::User(item), out);
            }
        }
        self.journal.images.insert(id, full);
    }

    fn count_cost(&mut self, entry_id: &str, msg: &Value) {
        if entry_id.is_empty() || !self.counted.insert(entry_id.to_owned()) {
            return;
        }
        let Some(usage) = msg.get("usage") else { return };
        let call = Spend::of_usage(usage);
        self.main_spend.get_or_insert_default().add(&call);
        self.main_models.add(ModelKey::of_call(msg).as_ref(), call.usd);
    }

    /// A completed `task` result carries its children's spend (`details.usage`; absent for async
    /// spawns, whose children only show up in the artifact tree and `progress`). omp sums it from
    /// each child's own (`results[].usage`), next to the model the child ran on.
    fn count_task_cost(&mut self, entry_id: &str, msg: &Value) {
        let Some(details) = msg.get("details") else { return };
        let Some(usage) = details.get("usage").filter(|u| u.is_object()) else { return };
        if entry_id.is_empty() || !self.counted.insert(entry_id.to_owned()) {
            return;
        }
        self.task_spend.add_usage(usage);
        for r in arr(details, "results") {
            if let Some(usage) = r.get("usage").filter(|u| u.is_object()) {
                self.task_models.add(ModelKey::of_subagent(r).as_ref(), Spend::of_usage(usage).usd);
            }
        }
    }

    // ── subagents ──────────────────────────────────────────────────────

    fn bus(&mut self, channel: &str, data: &Value) {
        match channel {
            "task:subagent:progress" => {
                let Some(progress) = data.get("progress") else { return };
                let Some(id) = s(progress, "id") else { return };
                match tools::completion_estimate(progress) {
                    Some(pct) => {
                        self.completion_stamp(id, pct);
                    }
                    None => {
                        self.completion.remove(id);
                    }
                }
                let sub = self.subs.entry(id.to_owned()).or_default();
                if s(progress, "status") == Some("running") {
                    sub.restarted();
                }
                sub.progress = Some(progress.clone());
                sub.description = non_empty(data, "assignment").or_else(|| non_empty(progress, "description")).map(|d| clip(d, TASK_SHOWN));
            }
            "task:subagent:lifecycle" => {
                let Some(id) = s(data, "id") else { return };
                let sub = self.subs.entry(id.to_owned()).or_default();
                let status = s(data, "status");
                if status == Some("running") {
                    sub.restarted();
                }
                sub.lifecycle = status.map(str::to_owned);
                if sub.description.is_none() {
                    sub.description = non_empty(data, "description").map(|d| clip(d, TASK_SHOWN));
                }
                if let Some(file) = non_empty(data, "sessionFile") {
                    sub.session_file = Some(file.to_owned());
                }
            }
            _ => {}
        }
    }

    fn subagents(&self) -> Vec<Subagent> {
        let main = self.main_agent_id();
        self.subs
            .iter()
            .filter(|(_, s)| s.snapshot.as_ref().is_none_or(|a| a.kind != "main"))
            .map(|(id, st)| subagent_view(id, st, self.outcome_of(id), self.interrupted.contains(id), main, self.completion.get(id).copied()))
            .collect()
    }

    // ── meta ───────────────────────────────────────────────────────────

    /// Session working directory: live state first, then the session header.
    fn session_cwd(&self) -> Option<String> {
        (!self.state.cwd.is_empty()).then(|| self.state.cwd.clone()).or_else(|| self.header.as_ref().map(|h| h.cwd.clone()))
    }

    fn refresh_meta(&mut self) {
        if self.changed_files_stale {
            self.refold_changed_files();
        }
        let cwd = self.session_cwd();
        let subagents = self.subagents();
        let cost = self.usage();
        let st = &self.state;
        let m = &mut self.meta;
        m.session_id = self.header.as_ref().map(|h| h.id.clone()).filter(|s| !s.is_empty());
        m.title = st.session_name.clone().or_else(|| self.header.as_ref().and_then(|h| h.title.clone()));
        m.cwd = cwd;
        m.model = st.model.as_ref().and_then(|mv| {
            Some(ModelRef {
                provider: s(mv, "provider")?.to_owned(),
                id: s(mv, "id")?.to_owned(),
                label: s(mv, "name").map(str::to_owned),
            })
        });
        m.thinking = st.thinking_level.as_deref().and_then(parse_thinking);
        m.context = st.context_usage.as_ref().and_then(|c| {
            let window = c.context_window.or_else(|| st.model.as_ref().and_then(|mv| f(mv, "contextWindow")))?;
            let tokens = c.tokens?;
            let pct = c.percent.unwrap_or(if window > 0.0 { tokens / window * 100.0 } else { 0.0 });
            Some(ContextUsage { tokens: tokens as u64, window: window as u64, pct: pct as f32 })
        });
        m.cost = cost;
        // Average of the main agent's last finished turn; the live rate is in `Liveness.tps`.
        m.tps = self.turn_tps;
        m.subagents = subagents;
        m.started_at = self.header.as_ref().and_then(|h| util::parse_rfc3339(&h.timestamp));
        let w = !self.read_only && !self.ended;
        m.caps = Capabilities {
            prompt: w,
            steer: w,
            follow_up: false,
            abort: w,
            answer: w,
            model: false,
            thinking: false,
            fast: false,
            plan: false,
            goal: false,
            compact: false,
            rename: false,
            fork: false,
            branch: false,
            tree: false,
            btw: false,
            export: false,
            handoff: false,
            subagents: w,
            bridge: false,
            retry: w,
            subagent_retry: false,
            refusal_retry: false,
            shell: false,
            btw_inject: false,
            btw_aside: false,
        };
        // omp idle with nothing queued: what we listed was delivered, aborted or dropped.
        if self.ended || (!self.running && !st.is_streaming && st.queued_message_count == 0) {
            self.queued_sent.clear();
        }
        let listed = |follow_up: bool| self.queued_sent.iter().filter(|q| q.what.follow_up == follow_up).map(|q| q.text.clone()).collect();
        m.queue = QueueInfo { steering: listed(false), follow_up: listed(true), after_reload: None };
    }

    // ── row store ──────────────────────────────────────────────────────

    fn upsert(&mut self, item: TranscriptItem, out: &mut Update) {
        let id = item.id().to_owned();
        match self.items.get(&id) {
            Some(existing) if *existing == item => return,
            Some(_) => {}
            None => self.order.push(id.clone()),
        }
        if self.emit {
            out.events.push(SessionEvent::Upsert { item: item.clone(), h: None });
        }
        self.items.insert(id, item);
    }

    fn remove(&mut self, id: &str, out: &mut Update) {
        if self.items.remove(id).is_some() {
            self.order.retain(|x| x != id);
            if self.emit {
                out.events.push(SessionEvent::Remove { id: id.to_owned() });
            }
        }
    }
}

/// Folds one call's changed file into the session's (`at`: each path's place in `files`): the
/// first call to change a path places it, the line counts add up and a deletion sticks.
fn fold_changed_file(files: &mut Vec<ChangedFile>, at: &mut HashMap<String, usize>, f: &ChangedFile) {
    match at.get(&f.path) {
        Some(&i) => {
            let a = &mut files[i];
            a.added += f.added;
            a.removed += f.removed;
            if f.status == FileStatus::Deleted {
                a.status = FileStatus::Deleted;
            }
        }
        None => {
            at.insert(f.path.clone(), files.len());
            files.push(f.clone());
        }
    }
}

/// One of a call's `details.changes` through the view of the tool that would have made it: its
/// `args`, with its `inner` details as that tool's result. omp lists a file that did not exist
/// before the call as a `write` (`tools/file-changes.ts`): it is new.
fn change_view(tool: &str, args: &Value, change: &Value) -> Option<tf_proto::ToolView> {
    let result = serde_json::json!({ "content": [], "details": change.get("inner").cloned().unwrap_or(Value::Null) });
    let mut view = tools::view(tool, args, Some(&result), Some(false));
    if tool == "write"
        && let Some(tf_proto::ToolView::Diff(d)) = &mut view
    {
        for f in &mut d.files {
            f.status = FileStatus::Added;
        }
    }
    view
}

/// Puts what `note` says of its row on it, as building the row with the note does. Returns whether
/// anything changed.
fn annotate(item: &mut TranscriptItem, note: &RowNote) -> bool {
    match item {
        TranscriptItem::Thinking(t) if note.thinking_ms.is_some() && t.duration_ms != note.thinking_ms => {
            t.duration_ms = note.thinking_ms;
            true
        }
        TranscriptItem::User(u) => {
            let author = note.author.as_ref().filter(|a| !u.synthetic && u.author.as_ref() != Some(a)).cloned();
            let changed = author.is_some() || (note.steering && !u.steering);
            u.author = author.or(u.author.take());
            u.steering |= note.steering;
            changed
        }
        _ => false,
    }
}

/// Images collab cut (no payload, url or blob left) take the journal's copy of the same row
/// (keeping their `original`). Returns whether anything changed.
fn fill_cut_images(images: &mut [ImageRef], full: &[ImageRef]) -> bool {
    if images.len() != full.len() {
        return false;
    }
    let mut changed = false;
    for (img, j) in images.iter_mut().zip(full) {
        if img.data.is_none() && img.url.is_none() && img.blob.is_none() && j.blob.is_some() {
            *img = ImageRef { original: img.original.take(), ..j.clone() };
            changed = true;
        }
    }
    changed
}

/// Sets each image's `original` from its slot. Returns whether anything changed.
fn apply_originals(images: &mut [ImageRef], originals: &[Option<String>]) -> bool {
    let mut changed = false;
    for (img, original) in images.iter_mut().zip(originals) {
        if original.is_some() && img.original != *original {
            img.original = original.clone();
            changed = true;
        }
    }
    changed
}

fn out_now(now: Millis, snap: &Snapshot) -> Millis {
    if now != 0 {
        return now;
    }
    util::parse_rfc3339(&snap.welcome.header.timestamp).unwrap_or(0)
}

fn tool_id(call_id: &str) -> String {
    format!("t:{call_id}")
}

/// A call's arguments as its row shows them: the recorded `toolCall` arguments without omp's
/// intent field (`i`, shown as the row's `intent`) and without null members (strict-schema
/// providers send every optional field, as null; omp drops them before the tool runs, which is
/// the copy `tool_execution_start` carries).
fn tool_args(raw: &Value) -> Value {
    fn strip(v: &Value) -> Value {
        match v {
            Value::Object(map) => Value::Object(map.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), strip(v))).collect()),
            Value::Array(items) => Value::Array(items.iter().map(strip).collect()),
            other => other.clone(),
        }
    }
    let mut args = strip(raw);
    if let Value::Object(map) = &mut args {
        map.remove("i");
    }
    args
}

fn finalize(item: &mut TranscriptItem) {
    match item {
        TranscriptItem::Assistant(a) => a.streaming = false,
        TranscriptItem::Thinking(t) => (t.streaming, t.since) = (false, None),
        _ => {}
    }
}

fn cap_output(text: &str) -> (String, bool) {
    if text.len() <= OUTPUT_CAP {
        return (text.to_owned(), false);
    }
    let cut = text.len() - OUTPUT_CAP;
    let mut i = cut;
    while !text.is_char_boundary(i) {
        i += 1;
    }
    (text[i..].to_owned(), true)
}

fn token_usage(u_: &Value) -> TokenUsage {
    TokenUsage {
        input: u(u_, "input").unwrap_or(0),
        output: u(u_, "output").unwrap_or(0),
        cache_read: u(u_, "cacheRead").unwrap_or(0),
        cache_write: u(u_, "cacheWrite").unwrap_or(0),
        cost_usd: u_.get("cost").and_then(|c| f(c, "total")).unwrap_or(0.0),
    }
}

pub(crate) fn parse_thinking(level: &str) -> Option<ThinkingLevel> {
    Some(match level {
        "off" | "none" => ThinkingLevel::Off,
        "minimal" => ThinkingLevel::Minimal,
        "low" => ThinkingLevel::Low,
        "medium" | "med" => ThinkingLevel::Medium,
        "high" => ThinkingLevel::High,
        "xhigh" => ThinkingLevel::Xhigh,
        "max" => ThinkingLevel::Max,
        "auto" => ThinkingLevel::Auto,
        _ => return None,
    })
}

/// omp advisor notes (`customType: "advisor"`) carry the readable notes in `details.notes`;
/// `content` is the `<advisory …>` envelope meant for the model.
fn advisor_text(msg: &Value) -> Option<String> {
    let notes: Vec<String> = arr(msg.get("details")?, "notes")
        .iter()
        .filter_map(|n| {
            let note = non_empty(n, "note")?;
            Some(match non_empty(n, "severity") {
                Some(sev) => format!("{sev}: {note}"),
                None => note.to_owned(),
            })
        })
        .collect();
    (!notes.is_empty()).then(|| notes.join("\n"))
}

/// Last sentence fragment of streamed text, ≤ 80 chars, for `Liveness.line`.
fn last_sentence(text: &str) -> Option<String> {
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        return None;
    }
    let line = trimmed.lines().rev().map(str::trim).find(|l| !l.is_empty())?;
    // A sentence ends at `.`/`!`/`?` followed by whitespace, so `README.md` or `v1.2` stay whole.
    let mut cut = 0;
    let mut prev: Option<(usize, char)> = None;
    for (i, c) in line.char_indices() {
        if c.is_whitespace()
            && let Some((pi, pc)) = prev
            && matches!(pc, '.' | '!' | '?')
        {
            cut = pi + pc.len_utf8();
        }
        prev = Some((i, c));
    }
    let frag = line[cut..].trim();
    let frag = if frag.is_empty() { line } else { frag };
    let n = frag.chars().count();
    Some(if n > 80 { format!("…{}", frag.chars().skip(n - 79).collect::<String>()) } else { frag.to_owned() })
}

/// One subagent of `meta.subagents`; `completion`: its completion estimate as last seen, and since when.
fn subagent_view(id: &str, st: &SubState, outcome: Option<subagents::Outcome>, interrupted: bool, main: Option<&str>, completion: Option<(f32, Millis)>) -> Subagent {
    let p = st.progress.as_ref();
    let snap = st.snapshot.as_ref();
    let status = subagents::status(st, outcome.map(|o| o.status), interrupted);
    let line = p.and_then(tools::activity);
    let started = snap.map(|a| a.created_at).filter(|t| *t > 0);
    // A finished run ends where omp's own measure of it says (`durationMs`, final with its last
    // progress; omp's TUI shows the same): the roster's `lastActivity` moves when omp parks the
    // idle agent minutes later (a 2 s run would read 7:02). It also comes back the same from the
    // bridge's resync, so a rebuilt replica shows what the live one did. Without progress (an
    // agent omp restored from disk) the session file's record of the run says the same
    // (`details.jobs[].durationMs`); an agent no record names ends when its transcript was last
    // written.
    let ran = p.and_then(|p| f(p, "durationMs")).filter(|d| d.is_finite() && *d > 0.0).map(|d| d.round() as Millis).or_else(|| outcome.and_then(|o| o.ran));
    let ended = match status {
        SubagentStatus::Running => None,
        _ => started.zip(ran).map(|(at, ms)| at + ms).or_else(|| snap.map(|a| a.last_activity).filter(|t| *t > 0)),
    };
    Subagent {
        id: id.to_owned(),
        name: snap
            .map(|a| a.id.clone())
            .unwrap_or_else(|| id.to_owned()),
        description: st.description.clone(),
        status,
        started_at: started,
        ended_at: ended,
        cost_usd: p.and_then(|p| f(p, "cost")),
        tokens: p.and_then(|p| u(p, "tokens")),
        model: p.and_then(|p| non_empty(p, "resolvedModel")).map(str::to_owned),
        line,
        completion_pct: p.and_then(|p| tools::completion_pct(p, status)),
        completion_at: p.and_then(|p| tools::completion_pct(p, status)).and_then(|pct| completion.filter(|&(seen, _)| seen == pct)).map(|(_, at)| at),
        context: p.and_then(tools::subagent_context),
        tool_count: p.and_then(|p| u(p, "toolCount")).map(|n| n as u32),
        parent_id: subagents::parent(id, st, main),
    }
}

/// A new replica lifetime ([`Replica`]'s `epoch`): microseconds since the Unix epoch in base 36,
/// strictly increasing within the process. A tf-hostd restart takes far longer than a
/// microsecond per replica the previous process created, so a later process never repeats one.
fn new_epoch() -> String {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_micros() as u64);
    let mut last = LAST.load(Ordering::Relaxed);
    let mut v = loop {
        let next = now.max(last + 1);
        match LAST.compare_exchange_weak(last, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break next,
            Err(seen) => last = seen,
        }
    };
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((v % 36) as u32, 36).expect("a base-36 digit"));
        v /= 36;
        if v == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

fn empty_meta() -> SessionMeta {
    SessionMeta {
        session_id: None,
        session_file: None,
        title: None,
        cwd: None,
        model: None,
        thinking: None,
        fast: false,
        mode: OmpMode::Normal,
        goal: None,
        context: None,
        cost: None,
        tps: None,
        todos: Vec::<TodoPhase>::new(),
        subagents: Vec::new(),
        files: Vec::new(),
        queue: QueueInfo { steering: Vec::new(), follow_up: Vec::new(), after_reload: None },
        tree: None,
        caps: Capabilities {
            prompt: false,
            steer: false,
            follow_up: false,
            abort: false,
            answer: false,
            model: false,
            thinking: false,
            fast: false,
            plan: false,
            goal: false,
            compact: false,
            rename: false,
            fork: false,
            branch: false,
            tree: false,
            btw: false,
            export: false,
            handoff: false,
            subagents: false,
            bridge: false,
            retry: false,
            subagent_retry: false,
            refusal_retry: false,
            shell: false,
            btw_inject: false,
            btw_aside: false,
        },
        started_at: None,
        agent_chat: None,
        secrets: None,
        precise: None,
    }
}

/// The scripts the replica keeps for finished `bash` rows ([`Replica::keep_scripts`]).
const MAX_SCRIPTS: usize = 512;

/// `view`'s script when it has none: `before`'s (a frame, or the file's entry, without one never
/// takes away the script a row has).
fn keep_script(view: &mut Option<tf_proto::ToolView>, before: Option<&tf_proto::ToolView>) {
    if let (Some(tf_proto::ToolView::Bash(v)), Some(tf_proto::ToolView::Bash(b))) = (view.as_mut(), before)
        && v.script.is_none()
    {
        v.script.clone_from(&b.script);
    }
}

/// A script seen while its call ran, on the finished row: nothing runs any more.
fn settled(mut script: tf_proto::ShellScript) -> tf_proto::ShellScript {
    script.running = None;
    script.executing = None;
    for row in &mut script.rows {
        row.active = None;
        for seg in &mut row.segments {
            seg.active = None;
        }
    }
    script
}

/// Render a subagent transcript (JSONL session file slice from `fetch-transcript`) with the same
/// row mapping as the live replica: the branch omp shows. Unknown / header lines are skipped.
pub fn transcript_page(jsonl: &str) -> HistoryPage {
    let mut r = Replica::new("");
    r.emit = false;
    let entries: Vec<Value> = jsonl.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect();
    let (entries, _) = branch::split(entries, branch::Leaf::File);
    let (entries, retried) = failure::retried_attempts(&entries);
    r.retried = retried;
    for e in entries {
        r.entry(e, &mut Update::default());
    }
    for id in &r.order {
        if let Some(item) = r.items.get_mut(id) {
            finalize(item);
        }
    }
    HistoryPage {
        items: r.order.iter().filter_map(|id| r.items.get(id).cloned()).collect(),
        has_more: false,
        cursor: None,
    }
}

#[cfg(test)]
mod golden;

#[cfg(test)]
mod turn_errors;

#[cfg(test)]
mod retry_state;

#[cfg(test)]
mod thinking_time;

#[cfg(test)]
mod compaction_state;

#[cfg(test)]
mod run_state;

#[cfg(test)]
mod last_sent_tests {
    use serde_json::{Value, json};
    use tf_proto::session::TranscriptItem;

    use super::Replica;
    use crate::frame::HostFrame;
    use crate::guest::GuestEvent;

    /// The message an app offers to take back is the user's own (a skill they ran too), never one
    /// omp or an extension put in, and none once omp summed it up.
    #[test]
    fn the_newest_message_the_user_sent() {
        const T0: i64 = 1_797_840_000_000;
        let mut r = Replica::new("a");
        let apply = |r: &mut Replica, frame: HostFrame| drop(r.apply(&GuestEvent::Frame(frame), T0));
        let lands = |r: &mut Replica, message: Value| apply(r, HostFrame::Event { event: json!({ "type": "message_end", "message": message }) });
        let newest = |r: &Replica| r.last_sent().map(|u| u.text.clone());
        assert_eq!(newest(&r), None);
        lands(&mut r, json!({ "role": "user", "content": "fix the login", "timestamp": T0 }));
        lands(&mut r, json!({ "role": "assistant", "content": [{ "type": "text", "text": "Fixed." }], "stopReason": "stop", "timestamp": T0 + 1 }));
        lands(&mut r, json!({ "role": "custom", "customType": "async-result", "attribution": "agent", "display": true, "content": "job bg_1 ended", "timestamp": T0 + 2 }));
        assert_eq!(newest(&r).as_deref(), Some("fix the login"));
        assert_eq!(r.rows_after(&format!("u{T0}")).count(), 2, "the answer and the job's result");
        lands(&mut r, json!({ "role": "custom", "customType": "skill-prompt", "attribution": "user", "display": true, "content": "Review the diff.", "timestamp": T0 + 3 }));
        assert_eq!(newest(&r).as_deref(), Some("Review the diff."));
        lands(&mut r, json!({ "role": "custom", "customType": "btw-inject", "attribution": "user", "display": true, "content": "Also fix the logout.", "timestamp": T0 + 4 }));
        assert_eq!(newest(&r).as_deref(), Some("Also fix the logout."));
        apply(
            &mut r,
            HostFrame::Entry { entry: json!({ "type": "compaction", "id": "c1", "parentId": null, "timestamp": "2026-12-22T10:00:00.000Z", "summary": "They fixed the login.", "tokensBefore": 100 }) },
        );
        assert_eq!(newest(&r), None);
    }

    /// What a `/btw` side answer drafted and the user sent on is their message, marked where it came
    /// from: as it lands in a running turn, and read again from the session file.
    #[test]
    fn a_message_from_a_side_answer_is_the_users() {
        const T0: i64 = 1_797_840_000_000;
        let mut r = Replica::new("a");
        let event = |event: Value| GuestEvent::Frame(HostFrame::Event { event });
        let row = |r: &Replica| match r.rows().find(|i| i.id() == format!("u{}", T0 + 2)) {
            Some(TranscriptItem::User(u)) => (u.text.clone(), u.author.clone(), u.steering, u.synthetic, u.from_btw),
            other => panic!("{other:?}"),
        };
        let theirs = ("Also fix the logout.".to_owned(), None, true, false, true);
        r.apply(&event(json!({ "type": "agent_start" })), T0);
        r.apply(&event(json!({ "type": "message_end", "message": { "role": "assistant", "content": [{ "type": "text", "text": "Looking." }], "stopReason": "toolUse", "timestamp": T0 + 1 } })), T0 + 1);
        r.apply(&event(json!({ "type": "message_end", "message": { "role": "custom", "customType": "btw-inject", "attribution": "user", "display": true, "content": "Also fix the logout.", "timestamp": T0 + 2 } })), T0 + 2);
        assert_eq!(row(&r), theirs);
        let entry = json!({ "type": "custom_message", "id": "e5", "parentId": null, "customType": "btw-inject", "content": "Also fix the logout.", "display": true, "attribution": "user", "timestamp": "2026-12-21T08:00:00.002Z" });
        r.apply(&GuestEvent::Frame(HostFrame::Entry { entry }), T0 + 3);
        assert_eq!(row(&r), theirs);
    }
}

#[cfg(test)]
mod sentence_tests {
    use super::last_sentence;

    #[test]
    fn last_sentence_keeps_dotted_words() {
        assert_eq!(
            last_sentence("README.md describes this repo.").as_deref(),
            Some("README.md describes this repo.")
        );
        assert_eq!(last_sentence("Done. Bumped to v1.2 now").as_deref(), Some("Bumped to v1.2 now"));
        assert_eq!(last_sentence("First! Second?").as_deref(), Some("Second?"));
    }
}
