//! Session view of one omp agent: transcript items, side panels, live session events.

use crate::model::{ContextUsage, CostInfo, GoalInfo, ModelRef, NeedsOption, OmpMode, QueueInfo, ThinkingLevel};
use crate::Millis;

wire_enum! {
    pub enum TodoStatus { Pending, InProgress, Completed, Abandoned, Blocked }
}

wire_struct! {
    pub struct TodoTask {
        pub content: String,
        pub status: TodoStatus,
        pub blocker: Option<String>,
    }
}

wire_struct! {
    pub struct TodoPhase {
        pub name: String,
        pub tasks: Vec<TodoTask>,
    }
}

wire_enum! {
    /// `Parked` is no longer produced: omp parking an idle subagent says it finished, not how, so
    /// the replica keeps its known outcome (`Done`/`Failed`/`Aborted`), else `Done`. Older hostds
    /// and session caches still carry it; clients show it as `Done`.
    pub enum SubagentStatus { Running, Done, Failed, Aborted, Parked }
}

wire_struct! {
    pub struct Subagent {
        pub id: String,
        pub name: String,
        pub description: Option<String>,
        pub status: SubagentStatus,
        pub started_at: Option<Millis>,
        pub ended_at: Option<Millis>,
        pub cost_usd: Option<f64>,
        pub tokens: Option<u64>,
        pub model: Option<String>,
        /// Latest activity line.
        pub line: Option<String>,
        /// The subagent's own estimate of how far along its task is, 0..=100. omp's completion probe
        /// asks the running subagent periodically (first after ~2 min); absent until it answers and
        /// once the subagent stops running. omp's TUI shows it as `· 40%` on the task row.
        pub completion_pct: Option<f32>,
        /// When `completion_pct` last changed (host time): with `started_at` the basis of the
        /// subagent's time-left estimate. Absent with `completion_pct` (and from hosts < 0.9.5).
        pub completion_at: Option<Millis>,
        /// The subagent's own context-window usage (omp's TUI: `· 2.4%/272K`).
        pub context: Option<ContextUsage>,
        pub tool_count: Option<u32>,
        /// The subagent this one runs under (omp's agent registry `parentId`; without a roster
        /// entry omp's naming, `A.B.C` under `A.B`); absent for the main agent's own subagents.
        /// Hosts before 0.9.0 sent `Main` for those, and the spawning tool call's id until omp's
        /// roster listed the subagent.
        pub parent_id: Option<String>,
    }
}

wire_enum! {
    pub enum FileStatus { Modified, Added, Deleted, Renamed, Untracked }
}

wire_struct! {
    pub struct ChangedFile {
        pub path: String,
        pub added: u32,
        pub removed: u32,
        pub status: FileStatus,
        pub old_path: Option<String>,
    }
}

wire_enum! {
    pub enum TreeNodeKind { User, Assistant, Summary, Compaction, Other }
}

wire_struct! {
    pub struct TreeNode {
        /// Session entry id (usable with `agent.branch` / `agent.navigate` / `agent.fork`).
        pub id: String,
        pub parent_id: Option<String>,
        pub kind: TreeNodeKind,
        pub label: String,
        pub at: Millis,
        /// On the path from the root to the current leaf.
        pub on_path: bool,
        pub children: u32,
    }
}

wire_struct! {
    pub struct TreeInfo {
        pub nodes: Vec<TreeNode>,
        pub leaf_id: Option<String>,
    }
}

wire_struct! {
    /// Which controls are available for this session right now.
    pub struct Capabilities {
        pub prompt: bool,
        pub steer: bool,
        pub follow_up: bool,
        pub abort: bool,
        pub answer: bool,
        pub model: bool,
        pub thinking: bool,
        pub fast: bool,
        pub plan: bool,
        pub goal: bool,
        pub compact: bool,
        pub rename: bool,
        pub fork: bool,
        pub branch: bool,
        pub tree: bool,
        pub btw: bool,
        pub export: bool,
        pub handoff: bool,
        pub subagents: bool,
        /// Controls go through the companion extension (precise) instead of keystroke injection.
        pub bridge: bool,
        /// `agent.retry` works for the agent (omp's F5: retry the failed or stopped last turn).
        #[serde(default)]
        pub retry: bool,
        /// `agent.retry` works for its subagents (bridge ≥ 2.1.0 with omp's task internals).
        #[serde(default)]
        pub subagent_retry: bool,
        /// `agent.refusalRetry` works ("Retry with <model>" after a provider refusal) and the host's
        /// refusal fallback rules apply to this session: TeleFlock's bridge ≥ 2.3.0 serves it.
        #[serde(default)]
        pub refusal_retry: bool,
        /// `agent.shell` works: omp's quick commands (`!`, `!!`, `$`, `$$`) run in the session
        /// (TeleFlock's bridge ≥ 2.5.0 in omp's TUI).
        #[serde(default)]
        pub shell: bool,
        /// `agent.btwInject` works: the message a side answer drafted goes to the agent as omp sends
        /// it (hosts ≥ 0.10.3, bridge ≥ 2.13.0, omp ≥ 19.8.2).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub btw_inject: bool,
        /// omp has a side conversation of its own for what is asked while the agent works
        /// (`agent.btw` with `aside`; hosts ≥ 0.10.3, bridge ≥ 2.13.0, omp ≥ 19.8.2): a question
        /// asked while another is answered waits for it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub btw_aside: bool,
    }
}

wire_struct! {
    pub struct SessionMeta {
        pub session_id: Option<String>,
        pub session_file: Option<String>,
        pub title: Option<String>,
        pub cwd: Option<String>,
        pub model: Option<ModelRef>,
        pub thinking: Option<ThinkingLevel>,
        pub fast: bool,
        pub mode: OmpMode,
        pub goal: Option<GoalInfo>,
        pub context: Option<ContextUsage>,
        pub cost: Option<CostInfo>,
        pub tps: Option<f32>,
        pub todos: Vec<TodoPhase>,
        pub subagents: Vec<Subagent>,
        pub files: Vec<ChangedFile>,
        pub queue: QueueInfo,
        pub tree: Option<TreeInfo>,
        pub caps: Capabilities,
        pub started_at: Option<Millis>,
        /// The session's agent chat log (hosts ≥ 0.9.0): every omp IRC message exchanged inside
        /// its agent tree. Fetch the messages with `session.agentChat`; absent from older hosts
        /// (the app then shows the IRC rows of the session's own transcript).
        pub agent_chat: Option<AgentChatInfo>,
        /// How many secrets are stored for this omp session (hosts ≥ 0.9.8, §3.38): list them with
        /// `agent.secrets`, send one with `agent.secretSend`. Absent from older hosts, which have
        /// neither.
        pub secrets: Option<u32>,
        /// omp's precise mode is on (`/precise`, omp ≥ 19.6; hosts ≥ 0.10.0): a turn goes on while
        /// omp finds cut corners. It excludes plan, vibe and goal modes (`mode` is `normal`
        /// meanwhile). Absent while off, and from older hosts.
        pub precise: Option<bool>,
    }
}

wire_struct! {
    pub struct ImageRef {
        pub mime: String,
        /// Base64 payload (inline images) …
        pub data: Option<String>,
        /// … or a URL the client can load …
        pub url: Option<String>,
        /// … or an omp blob (sha256 hex) holding the image omp kept: fetch it with `session.image`.
        /// None of the three: the payload was cut from a collab frame (entries are capped at 1 MiB)
        /// and the journal, which keeps it as a blob, has not caught up yet.
        pub blob: Option<String>,
        /// Full-resolution original on the host when the image above is omp's downscaled copy (omp
        /// resizes images it queues for the model, and TUI pastes): an absolute path, or a
        /// `local://` URL of the agent's omp session. Fetch it with `session.image` (`original`).
        pub original: Option<String>,
        pub width: Option<u32>,
        pub height: Option<u32>,
    }
}

wire_struct! {
    pub struct TokenUsage {
        pub input: u64,
        pub output: u64,
        pub cache_read: u64,
        pub cache_write: u64,
        pub cost_usd: f64,
    }
}

wire_struct! {
    pub struct UserItem {
        pub id: String,
        pub at: Millis,
        pub text: String,
        pub images: Vec<ImageRef>,
        /// Display name of the author when not the local user (collab guests, other TeleFlock clients).
        pub author: Option<String>,
        /// Sent while the agent was streaming (steer).
        pub steering: bool,
        /// Synthetic/system-originated user turn (todo reminders, async results, …).
        pub synthetic: bool,
        /// A message a `/btw` side answer drafted and the user sent on (omp's `btw-inject`, hosts
        /// ≥ 0.10.3). Older hosts report it as synthetic, `btw-inject` its author.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub from_btw: bool,
    }
}

wire_struct! {
    /// A provider's refusal of a turn: omp's `stopDetails` of type `refusal` or `sensitive`
    /// (Anthropic's safety classifiers), without what the provider attached for omp's own use.
    pub struct Refusal {
        /// omp's `stopDetails.type`: `refusal` (the model declined) or `sensitive` (a safety filter
        /// flagged the content).
        pub kind: String,
        /// The policy area the provider named, e.g. `cyber`.
        pub category: Option<String>,
        /// The provider's explanation.
        pub explanation: Option<String>,
    }
}

wire_struct! {
    /// An assistant text row, or the error row of a message that failed without any text. A
    /// message's outcome (`stopReason` … `refusal`) is on its last text row (or its error row) only.
    pub struct AssistantItem {
        pub id: String,
        pub at: Millis,
        pub text: String,
        pub streaming: bool,
        pub model: Option<String>,
        pub usage: Option<TokenUsage>,
        pub stop_reason: Option<String>,
        /// What went wrong, as omp words it: a provider error, a refusal, or an abort's own reason
        /// (never a user interrupt).
        pub error: Option<String>,
        /// HTTP status the provider answered the failed request with (omp `errorStatus`).
        pub error_status: Option<u16>,
        /// The provider refused the turn (`error` holds omp's text for it).
        pub refusal: Option<Refusal>,
    }
}

wire_struct! {
    pub struct ThinkingItem {
        pub id: String,
        pub at: Millis,
        pub text: String,
        pub streaming: bool,
        /// How long the model thought, the silence before its first token included: from when omp sent
        /// the request, or from the end of the reply's part before, to the end of the thought. Absent
        /// while it streams and where it can't be known (sessions of older omps); hosts before 0.10.2
        /// measured the streaming alone.
        pub duration_ms: Option<u64>,
        /// While it streams: when that time began (host time). Absent once it ended, where it can't
        /// be known, and from hosts before 0.10.2.
        pub since: Option<Millis>,
        /// Provider returned encrypted/redacted thinking only.
        pub redacted: bool,
        /// What the model is thinking about, where the provider writes short titles in place of a
        /// summary (omp ≥ 19.8 with `thinkingTitles`): the newest one. `text` then holds them all,
        /// one per line (hosts ≥ 0.10.3).
        pub title: Option<String>,
    }
}

wire_enum! {
    pub enum ToolStatus { Pending, Running, Ok, Error, Aborted, Denied }
}

wire_struct! {
    pub struct FileDiff {
        pub path: String,
        /// Unified diff text.
        pub patch: String,
        pub added: u32,
        pub removed: u32,
        pub status: FileStatus,
        pub lang: Option<String>,
        /// The file changed, but its diff is left out (`patch` is empty): omp ≥ 19.4 leaves out one
        /// larger than its transcript preview (`diffOmitted` on a bash or eval call's
        /// `details.changes`; `added` / `removed` are 0), and the one card of a call that changed
        /// many files keeps their diffs within a budget (hosts from 0.9.10; the counts stay). Apps
        /// before 0.9.8 show an empty diff.
        pub omitted: Option<bool>,
    }
}

wire_struct! {
    pub struct DiffView {
        pub files: Vec<FileDiff>,
    }
}

wire_struct! {
    pub struct BashView {
        pub command: String,
        pub cwd: Option<String>,
        /// Output with ANSI escapes preserved (may be truncated, see `ToolItem.truncated`).
        pub output: String,
        pub exit_code: Option<i32>,
        pub background: bool,
        pub timed_out: bool,
        /// omp's script view of `command` (hosts ≥ 0.9.7 with bridge ≥ 2.8.0, omp ≥ 18.17 with
        /// `display.shellVisualization` on): absent, the app shows `command` as text.
        pub script: Option<ShellScript>,
        /// The call's deadline in seconds as omp ran it (`details.timeoutSeconds`, else the
        /// `timeout` argument); absent when unknown or disabled.
        pub timeout_s: Option<u32>,
        /// Tools the run invoked as commands, in order (omp `details.toolCommands`: MCP tools,
        /// extension tools omp mounts as commands, TeleFlock's `teleflock_*` tools): each drawn as
        /// its tool's card inside the bash card. Apps before 0.9.8 ignore it.
        pub tool_commands: Option<Vec<ToolCommand>>,
        /// The most consequential work the run did through omp's shell filesystem
        /// (`details.access`): `read`, `write` or `execute`.
        pub access: Option<String>,
        /// The background job the call became (`details.async` while it runs): its id.
        pub job: Option<String>,
    }
}

wire_struct! {
    /// A tool the agent ran as a command inside a bash call (omp `ToolCommandDispatch`).
    pub struct ToolCommand {
        /// The command's name (`mcp__github_get_issue`, `teleflock_board`, …).
        pub tool: String,
        /// What omp calls it: `server/tool` for an MCP tool, else its name.
        pub label: String,
        /// `<tool> --help`: the tool's help, no call.
        pub help: bool,
        pub exit_code: i32,
        /// The arguments the tool ran with (null for `--help`).
        #[ts(type = "unknown")]
        pub args: serde_json::Value,
        /// The tool's own card for its arguments and the details it returned, where TeleFlock has one.
        pub view: Option<ToolView>,
        /// The whole call was this one command: the bash call's output is this command's, shown in
        /// its card (the bash card then has no Output of its own).
        pub sole: Option<bool>,
        /// A failed MCP tool command (hosts ≥ 0.10.0): its server and why it failed.
        pub mcp: Option<McpFailure>,
    }
}

wire_enum! {
    /// Why a call of an MCP tool failed, as omp's diagnostics tell (architecture §3.15 "Failed
    /// calls"):
    /// * `signedOut`: the server wants a new sign-in: omp's stored OAuth login expired or its
    ///   authorization server refused the refresh, or the server answered 401 with an OAuth challenge.
    /// * `authFailed`: the server refused the credentials it got: 403, or 401 without an OAuth
    ///   challenge (a key or token in its configuration).
    /// * `unreachable`: no connection (refused, no route, unknown host), a connection lost (reset,
    ///   closed), a gateway saying the server is down (502, 503, 504), or an HTTP server that no
    ///   longer knows the session omp holds (404: it restarted; a reload starts a new one).
    /// * `timeout`: no answer within the server's timeout.
    /// * `toolError`: anything else: the server ran the tool and answered with an error, a protocol
    ///   error, or a failure omp's diagnostics don't place.
    pub enum McpFailureKind { SignedOut, AuthFailed, Unreachable, Timeout, ToolError }
}

wire_struct! {
    /// A failed call of an MCP tool: on [`ToolItem::mcp`] (a call of the tool itself) or
    /// [`ToolCommand::mcp`] (the tool run as a command inside a bash call).
    pub struct McpFailure {
        /// The server's configured name (omp's `details.serverName`).
        pub server: String,
        /// The tool's name on that server (`details.mcpToolName`).
        pub tool: String,
        pub kind: McpFailureKind,
        /// omp says the request never reached the server, so calling again is safe as it is
        /// (`retryable: yes`); a call that may have run says no.
        pub retryable: bool,
        /// omp's code: an HTTP status, a JSON-RPC error code or a system error (`401`, `-32602`,
        /// `ECONNREFUSED`).
        pub code: Option<String>,
        /// omp's message about the failure, or the server's own error text (bounded). The whole
        /// result stays the row's (or the bash call's) output.
        pub message: String,
    }
}

wire_enum! {
    /// A statement's outcome in omp's shell trace (`ShellTraceState`).
    pub enum ShellState { Pending, Running, Ok, Fail, Skipped }
}

wire_struct! {
    /// One run of styled text in a [`ShellRow`] (omp `ShellVizSegment`).
    pub struct ShellSegment {
        pub text: String,
        /// Space-separated semantic tokens as omp's engine emits them: `comment`, `kw`, `var`,
        /// `secret`, `str`, `path`, `num`, `op`, `cmd`, `fn`, `chip`, `badge`
        /// (`badge-discard-out|err|all`); any other token is plain text.
        pub style: Option<String>,
        /// The governing statement's outcome, when it differs from the row's.
        pub state: Option<ShellState>,
        /// This span is the statement executing now (bold while the script runs); absent: the
        /// row's `active` decides.
        pub active: Option<bool>,
        /// omp's hover text for the span.
        pub tip: Option<String>,
    }
}

wire_struct! {
    /// The latest value a row's statement set (omp `ShellVizWatch`), shown `‹ name = "value" ›`.
    pub struct ShellWatch {
        pub name: String,
        pub value: String,
        /// omp kept only the start of the value: show an ellipsis after it.
        pub truncated: Option<bool>,
    }
}

wire_struct! {
    /// A side effect omp's engine reads into a row (heuristic, never a guarantee).
    pub struct ShellEffect {
        /// `network`, `write`, `destructive`, `secret`, `privilege` or `background`.
        pub kind: String,
        /// What omp draws inline (an emoji or symbol).
        pub glyph: String,
        /// Short explanation, e.g. "writes files".
        pub label: String,
    }
}

wire_struct! {
    /// One physical row of omp's script view (omp `ShellVizRow`); structural line breaks are
    /// separate rows.
    pub struct ShellRow {
        /// Nesting level (two characters of indent each).
        pub depth: u32,
        /// Holds the statement executing now, or text it runs (its inline script or heredoc).
        pub active: Option<bool>,
        pub state: Option<ShellState>,
        pub segments: Vec<ShellSegment>,
        pub effects: Option<Vec<ShellEffect>>,
        /// Runtime facts exactly as omp words them, e.g. `30.00s` or `exit 1`; drawn dim after
        /// the row, in the error colour on a failed row.
        pub meta: Option<String>,
        /// Values the row's statement set, newest setter only.
        pub annotations: Option<Vec<ShellWatch>>,
    }
}

wire_struct! {
    /// omp's script view of a `bash` call, as omp's own shell engine presents it (default
    /// preferences: the Python-like pseudo view with every layer on), computed in the bridge from
    /// the call's trace or, before the run, from its command.
    pub struct ShellScript {
        pub rows: Vec<ShellRow>,
        /// A statement executes now: rows without an active span dim, the active span is bold and
        /// its row is marked `▶`.
        pub running: Option<bool>,
        /// The script has not ended (it may be between statements).
        pub executing: Option<bool>,
        /// Read from the run's trace (outcomes, values, timings); otherwise only the parsed
        /// command, every row pending.
        pub traced: Option<bool>,
        /// What omp's engine says about the presentation, if anything.
        pub message: Option<String>,
    }
}

wire_struct! {
    pub struct ReadView {
        pub path: String,
        /// e.g. `1-88`.
        pub range: Option<String>,
        pub lines: Option<u32>,
        pub preview: Option<String>,
        pub lang: Option<String>,
    }
}

wire_struct! {
    pub struct SearchHit {
        pub path: String,
        pub line: Option<u32>,
        pub text: Option<String>,
    }
}

wire_struct! {
    pub struct SearchView {
        pub query: String,
        pub matches: u32,
        pub files: u32,
        pub hits: Vec<SearchHit>,
    }
}

wire_struct! {
    pub struct TodoView {
        pub phases: Vec<TodoPhase>,
    }
}

wire_struct! {
    pub struct TaskView {
        pub agents: Vec<Subagent>,
    }
}

wire_struct! {
    pub struct WebSource {
        pub title: String,
        pub url: String,
        pub snippet: Option<String>,
    }
}

wire_struct! {
    pub struct WebView {
        pub query: Option<String>,
        pub sources: Vec<WebSource>,
        pub answer: Option<String>,
    }
}

wire_struct! {
    pub struct ImageView {
        pub image: ImageRef,
        pub alt: Option<String>,
        /// Page URL for browser screenshots.
        pub url: Option<String>,
    }
}

wire_struct! {
    pub struct AskQuestion {
        pub question: String,
        pub options: Vec<String>,
        pub answer: Option<String>,
        /// The notes on it (omp's `OptionNote`s, hosts ≥ 0.10.3).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<AskNote>>", optional)]
        pub notes: Vec<AskNote>,
    }
}

wire_struct! {
    /// A note the user wrote on an option of an ask form, picked or not, or on a deck's card.
    pub struct AskNote {
        /// The option's label; a card's side, or `Skip`.
        pub option: String,
        pub text: String,
    }
}

wire_struct! {
    pub struct AskView {
        pub questions: Vec<AskQuestion>,
    }
}

wire_struct! {
    pub struct MarkdownView {
        pub text: String,
    }
}

wire_enum! {
    /// `in`: a peer's message delivered to this agent; `out`: this agent's send to a peer.
    pub enum IrcDirection { In, Out }
}

wire_struct! {
    /// Delivery outcome for one recipient of an outbound IRC send (omp `IrcDeliveryReceipt`).
    pub struct IrcReceipt {
        pub to: String,
        /// `injected` | `woken` | `revived` | `failed`.
        pub outcome: String,
        pub error: Option<String>,
    }
}

wire_struct! {
    /// One omp IRC (agent ↔ agent) message, seen from this agent: inbound from `peer`, or outbound
    /// to `peer`. Peers are omp agent ids (`Main`, subagent ids; `all` = broadcast send), or omp's
    /// mesh addresses of agents in other omp instances (`<pid>`, `<pid>/<id>`).
    pub struct IrcMessage {
        pub direction: IrcDirection,
        pub peer: String,
        /// Markdown body.
        pub text: String,
        /// omp message id (inbound).
        pub message_id: Option<String>,
        /// Message id this one answers.
        pub reply_to: Option<String>,
        /// One leg of an `agent://all` broadcast (or the broadcast send itself).
        pub broadcast: bool,
        /// omp relayed the peer's final output when its wake turn stopped (not a hand-written send).
        pub wake_relay: bool,
        /// Sent by this agent's parent.
        pub from_parent: bool,
        /// Outbound: per-recipient delivery outcomes once the send finished.
        pub receipts: Vec<IrcReceipt>,
        /// When omp sent the message (inbound). A row carried by a `wait` call is stamped with the
        /// call's start, so prefer this for display, ordering and unread.
        pub sent_at: Option<Millis>,
        /// omp's name of a peer in another omp instance: its session title (`fromLabel` of an
        /// inbound message, `toLabel` of a send's result). Absent for this session's own agents.
        pub peer_label: Option<String>,
    }
}

wire_struct! {
    /// What a session's agent chat log holds now (`SessionMeta::agent_chat`): enough to know when
    /// to fetch (`session.agentChat`) and what.
    pub struct AgentChatInfo {
        /// Names this log's message ids and revisions: when it changes (tf-hostd restarted and
        /// rebuilt the log), drop what was fetched before and fetch from scratch.
        pub epoch: String,
        /// Revision of the last change (a message added or updated).
        pub rev: u64,
        pub count: u32,
        /// The session's bridge reports each message as it is sent (bridge ≥ 2.3.0,
        /// `caps.agentChat`): `rev` moves by itself. Otherwise the log is read from the session's
        /// transcript files on every `session.agentChat`, so fetch again while it is shown.
        pub live: bool,
    }
}

wire_struct! {
    /// One message of a session's agent chat: an omp IRC message between two agents of the
    /// session's tree (the main agent, subagents at any depth), a broadcast, what the user sent
    /// an agent from the message board, or a message between one of them and an agent of another
    /// omp instance on the host (omp's agent mesh).
    pub struct AgentChatMessage {
        /// Stable within the log's epoch.
        pub id: String,
        /// omp agent id of the sender (`Main`, subagent ids such as `Orchestrator.WorkerA`),
        /// `user`: the user, from TeleFlock, or omp's mesh address of an agent of another omp
        /// instance (`5894`: its main agent, `5894/Scout`; [`AgentChatLog::peers`] says who).
        pub from: String,
        /// Recipients by agent id (or mesh address). A broadcast (`agent://all`) lists the agents
        /// it went to as far as known.
        pub to: Vec<String>,
        pub broadcast: bool,
        /// Markdown body.
        pub text: String,
        /// When it was sent.
        pub at: Millis,
        /// `id` (in this log) of the message this one answers, when that message is in the log.
        pub reply_to: Option<String>,
        /// omp relayed the recipient's turn output when its wake turn ended (not a hand-written send).
        pub wake_relay: bool,
        /// A progress note: the sender promises a reply later.
        pub progress: bool,
        /// Per recipient: `pending` (in flight), `injected` / `woken` / `revived` (omp's delivery
        /// outcomes; `injected`: queued for a busy recipient, which takes it in when its current
        /// step ends), `received` (the recipient's transcript has it; tf-hostd ≥ 0.9.5 also turns
        /// `injected` into it), `failed` (with `error`).
        pub receipts: Vec<IrcReceipt>,
        /// Log revision of its last change (`session.agentChat {after}`).
        pub rev: u64,
    }
}

wire_struct! {
    /// A page of a session's agent chat log (`session.agentChat`), oldest first.
    pub struct AgentChatLog {
        pub epoch: String,
        pub rev: u64,
        /// Everything changed after the asked revision, or the whole log (`reset`).
        pub messages: Vec<AgentChatMessage>,
        /// `messages` is the whole log: the asked `epoch` is gone (or none was asked).
        pub reset: bool,
        /// The log keeps the newest messages only; older ones were dropped.
        pub truncated: bool,
        /// See [`AgentChatInfo::live`].
        pub live: bool,
        /// Who the agents of other omp instances that the messages name are (`5894`,
        /// `5894/Scout`), as tf-hostd knows them now: every such address of the log, whatever
        /// page. Absent from hosts before 0.9.8 (and while there are none).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<crate::mesh::MeshPeer>>", optional)]
        pub peers: Vec<crate::mesh::MeshPeer>,
    }
}

/// Rich renderer hint for a tool item. Absent → generic args/output rendering.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum ToolView {
    Diff(DiffView),
    Bash(BashView),
    Read(ReadView),
    Search(SearchView),
    Todo(TodoView),
    Task(TaskView),
    Web(WebView),
    Image(ImageView),
    Ask(AskView),
    Markdown(MarkdownView),
    /// Outbound IRC send (`write agent://<id>`) or a message consumed by `wait`.
    Irc(IrcMessage),
}

wire_struct! {
    pub struct ToolItem {
        pub id: String,
        pub at: Millis,
        pub call_id: String,
        /// Tool name as omp knows it (`bash`, `edit`, `read`, `task`, …).
        pub tool: String,
        /// One-line human title, e.g. `bun test src/board`.
        pub title: String,
        /// omp's stated intent for the call.
        pub intent: Option<String>,
        #[ts(type = "unknown")]
        pub args: serde_json::Value,
        pub status: ToolStatus,
        pub duration_ms: Option<u64>,
        /// Plain text output (ANSI preserved) when no richer view applies.
        pub output: Option<String>,
        pub truncated: bool,
        pub view: Option<ToolView>,
        pub error: Option<String>,
        /// A finished `present` call (bridge ≥ 2.3.0): the document the agent showed the user.
        /// Apps before 0.9.0 ignore it and show the call as a generic tool row.
        pub artifact: Option<crate::artifacts::PresentedArtifact>,
        /// Not a call of the model's: a quick command the user ran in omp's composer, typed there or
        /// sent with `agent.shell` (hosts ≥ 0.9.4). `tool` is `bash` or `python`, `view` a
        /// [`BashView`] of the command or code with its output, `status` `aborted` when omp
        /// cancelled it and `error` for a non-zero exit code. Apps before 0.9.4 ignore it and show
        /// the row as a call of the model's.
        pub user_run: Option<UserRun>,
        /// A failed call of an MCP tool (hosts ≥ 0.10.0): its server and why it failed, from omp's
        /// result; an `eval` call names the MCP call that failed it (hosts ≥ 0.10.3). Apps before
        /// 0.10.0 ignore it and show the generic failed card.
        pub mcp: Option<McpFailure>,
        /// What to call the tool where its name isn't it: `server/tool` for an MCP tool (hosts
        /// ≥ 0.10.3).
        pub label: Option<String>,
        /// Background jobs the call left running (omp's `details.backgroundJobs`, and an `eval` call
        /// omp moved to the background itself), as `jobs.list` names them (hosts ≥ 0.10.3). A bash
        /// call's own job is [`BashView::job`].
        pub jobs: Option<Vec<ToolJob>>,
        /// A `write` to omp's settings (`cfg://…`, hosts ≥ 0.10.3): what it changed, in place of a
        /// view. Older hosts send it as a new file.
        pub setting: Option<SettingChange>,
    }
}

wire_struct! {
    /// A background job a call left running ([`ToolItem::jobs`]).
    pub struct ToolJob {
        /// omp's job id (`Job.id`).
        pub id: String,
        /// omp's words for what it runs; absent where the call itself is the job.
        pub label: Option<String>,
    }
}

wire_struct! {
    /// What a `write` to `cfg://<setting>` did (omp's `CfgWriteDetails`): its words, values as omp
    /// prints them (credentials hidden).
    pub struct SettingChange {
        /// The setting (`task.perCallModel`).
        pub path: String,
        /// Its value before.
        pub previous: Option<String>,
        pub value: String,
        /// `applied`, `declined` (the user said no) or `unchanged` (it already had the value).
        /// Absent while the call runs, and for one that failed.
        pub outcome: Option<String>,
        /// Written to omp's settings file; else it holds for this session.
        pub saved: bool,
        /// Saved, but the session goes by this other value: a project's settings or the
        /// environment decide it.
        pub effective: Option<String>,
        /// The model preset a save changed in place of the settings file.
        pub preset: Option<String>,
    }
}

wire_struct! {
    /// omp's record of a quick command the user ran (its `bashExecution` / `pythonExecution`
    /// message), on [`ToolItem::user_run`].
    pub struct UserRun {
        /// `$` / `$$`: Python in omp's eval kernel; else a shell command (`!` / `!!`).
        pub python: bool,
        /// `!!` / `$$`: omp kept the output out of the agent's context.
        pub excluded: bool,
    }
}

wire_enum! {
    pub enum NoticeLevel { Info, Warn, Error }
}

wire_struct! {
    pub struct NoticeItem {
        pub id: String,
        pub at: Millis,
        pub level: NoticeLevel,
        pub text: String,
        pub source: Option<String>,
    }
}

wire_struct! {
    /// omp made room in the model's context: a compaction, a handoff, a pass that only cut old
    /// output out (a shake, a spotlight), or a branch the session left summed up. Hosts before
    /// 0.10.3 send `summary` (omp's short one) and `tokens_before` alone.
    pub struct CompactionItem {
        pub id: String,
        pub at: Millis,
        /// The summary the model goes on with, as Markdown; with `no_summary` a sentence on what
        /// became of the older messages instead.
        pub summary: String,
        /// The context's tokens before it, and right after.
        pub tokens_before: Option<u64>,
        pub tokens_after: Option<u64>,
        /// The tokens it took out, where omp counted those and not what was left.
        pub tokens_freed: Option<u64>,
        /// How, in omp's word: `remote`, `snapcompact`, `handoff`, `soft`, `spotlight`, `shake`,
        /// `smolscan` ([`crate::compaction_words`]).
        pub method: Option<String>,
        /// When omp did it with no turn running, in its word: `idle-timer` (the session rested),
        /// `cold-resume` (it came back to a cold cache), `model-switch`.
        pub trigger: Option<String>,
        /// The method omp tried before this one and gave up.
        pub fallback_from: Option<String>,
        /// Nobody can read a summary: there is none, or only the model can.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub no_summary: bool,
        /// omp's warning about it (it freed too little).
        pub warning: Option<String>,
        /// The files omp noted the summed-up part worked with.
        pub files: Option<CompactionFiles>,
        /// Not the session's own past: a branch it left (`/tree`), summed up where it went on.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub branch: bool,
    }
}

wire_struct! {
    /// The files a compaction's summary names ([`CompactionItem::files`]): the first of each kind,
    /// as omp wrote them, and how many there are.
    pub struct CompactionFiles {
        pub changed: Vec<String>,
        pub changed_count: u32,
        /// Read, not changed.
        pub read: Vec<String>,
        pub read_count: u32,
    }
}

wire_struct! {
    /// Model / thinking / mode change marker.
    pub struct ModeItem {
        pub id: String,
        pub at: Millis,
        pub text: String,
    }
}

wire_struct! {
    /// Inbound IRC message (omp `irc:incoming`, or a parent's `<irc from="parent">` steer).
    pub struct IrcItem {
        pub id: String,
        pub at: Millis,
        pub message: IrcMessage,
    }
}

/// One row of the transcript. Rows are keyed by `id` and updated in place.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum TranscriptItem {
    User(UserItem),
    Assistant(AssistantItem),
    Thinking(ThinkingItem),
    Tool(ToolItem),
    Notice(NoticeItem),
    Compaction(CompactionItem),
    Mode(ModeItem),
    Irc(IrcItem),
}

impl TranscriptItem {
    pub fn id(&self) -> &str {
        match self {
            Self::User(i) => &i.id,
            Self::Assistant(i) => &i.id,
            Self::Thinking(i) => &i.id,
            Self::Tool(i) => &i.id,
            Self::Notice(i) => &i.id,
            Self::Compaction(i) => &i.id,
            Self::Mode(i) => &i.id,
            Self::Irc(i) => &i.id,
        }
    }
}

wire_enum! {
    pub enum UiKind { Select, MultiSelect, Editor, Confirm, PlanReview, Input }
}

wire_struct! {
    pub struct PlanReview {
        pub title: Option<String>,
        /// Plan markdown.
        pub content: String,
        pub path: Option<String>,
    }
}

wire_struct! {
    /// A pending dialog in the omp session that TeleFlock can answer with `agent.answer`.
    pub struct UiRequest {
        pub id: String,
        pub kind: UiKind,
        pub title: String,
        pub message: Option<String>,
        pub options: Vec<NeedsOption>,
        pub allow_other: bool,
        pub allow_chat: bool,
        /// Prefilled text for editors.
        pub initial: Option<String>,
        pub plan: Option<PlanReview>,
        /// The tool call this dialog belongs to (ask tool / approval), when known.
        pub call_id: Option<String>,
        /// Ask dialogs (hosts ≥ 0.8.0): what the agent wrote before asking, as Markdown: the text
        /// of the assistant message that carries the ask call, else its latest text since the
        /// last prompt; never thinking. At most about 4 KB: a longer text keeps its end, cut at a
        /// paragraph and led by `…`. Empty when the agent wrote nothing; absent for other dialogs
        /// and from older hosts.
        pub context: Option<String>,
        /// Multi-question asks (bridge ≥ 2.2.0): this question's place, Back, and the answer it
        /// already has. Absent for single questions, older bridges and collab-only sessions.
        pub step: Option<AskStep>,
        /// The dialog asks for a secret (hosts ≥ 0.9.8 with bridge ≥ 2.9.0, §3.38): answer with
        /// `Answer.text` in a masked field, keep no draft of it. Its `kind` is then `confirm` with
        /// no options and `message` says where to answer, for apps that predate it.
        pub secret: Option<crate::secrets::SecretAsk>,
        /// Ask forms (bridge ≥ 2.9.0): the pictures `context` and `step.card.content` show, as
        /// `data:image/…` URLs; the Markdown names the n-th as `![alt](media:<n>)`. Only here, never
        /// in `NeedsYou` (surfaces without the session's dialog show the alt text).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub media: Vec<String>,
    }
}

wire_struct! {
    /// One question of a multi-question ask: where it stands and what it was answered before.
    pub struct AskStep {
        /// 0-based position of the question.
        pub index: u32,
        /// Questions in the ask.
        pub total: u32,
        /// `Answer.back` reopens the previous question.
        pub can_back: bool,
        /// The answer it already has (Back brought it up again): option ids to show picked …
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub choices: Vec<String>,
        /// … and the "Other" text.
        pub text: Option<String>,
        /// Ask forms (bridge ≥ 2.9.0): `Answer.skip` leaves this question unanswered (a required
        /// one too) and goes on to the next; the form keeps its other answers.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub can_skip: bool,
        /// Ask forms (bridge ≥ 2.9.0), once a question has an answer: `Answer.finish` ends the form
        /// now with the answers given (`answered` of them).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub can_finish: bool,
        /// Ask forms (bridge ≥ 2.9.0): how many of the form's questions have an answer now (this
        /// one's, when it has one, included): what `Answer.finish` sends, and what a cancel would
        /// throw away. Absent from older bridges (every question before `index` was answered then).
        pub answered: Option<u32>,
        /// A declinable form (an MCP server's elicitation, bridge ≥ 2.9.0): `Answer.decline`
        /// refuses it; a cancel only closes it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub can_decline: bool,
        /// A `<booldeck>` card of an ask form (omp ≥ 19.4, bridge ≥ 2.9.0): a yes / no question
        /// to draw as a card, answered with one of its two sides; `Answer.skip` leaves it out.
        pub card: Option<SwipeCard>,
        /// The question takes a note along with whatever answers it, a skip too: `Answer.note`
        /// (a card of omp ≥ 19.7, bridge ≥ 2.13.0, hosts ≥ 0.10.3).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub can_note: bool,
        /// The note it has (Back brought it up again).
        pub note: Option<String>,
        /// A text field of an ask form (bridge ≥ 2.13.0, hosts ≥ 0.10.3): what it takes. Absent for
        /// other questions and from older bridges: any text, on several lines.
        pub input: Option<AskInput>,
    }
}

wire_struct! {
    /// The control behind a text question ([`AskStep::input`], omp's `TextField`).
    pub struct AskInput {
        /// Its `<input type>` (`text`, `number`, `date`, `email`, `url`, …), or `textarea`. A type
        /// the app doesn't know is a line of text.
        #[serde(rename = "type")]
        pub kind: String,
        pub placeholder: Option<String>,
    }
}

wire_struct! {
    /// A `<booldeck>` card ([`AskStep::card`], omp's `SwipeCard`): the option ids of its two sides and its content.
    pub struct SwipeCard {
        /// The option swiping right gives (`true`).
        pub yes: String,
        /// The option swiping left gives (`false`).
        pub no: String,
        /// The card's content besides its question (`title`), as Markdown: pictures (`media:<n>`,
        /// [`UiRequest::media`]), Mermaid fences, lists, tables, code. Bounded like `context`.
        pub content: Option<String>,
    }
}

wire_struct! {
    pub struct SessionSnapshot {
        pub agent_id: String,
        pub meta: SessionMeta,
        /// Most recent transcript rows, oldest first (a delta snapshot: only the rows the client
        /// lacked or held stale, see [`SessionSync::delta`]).
        pub items: Vec<TranscriptItem>,
        pub has_more: bool,
        /// Pass to `session.history` to page older rows.
        pub cursor: Option<String>,
        pub ui: Option<UiRequest>,
        /// Present when the client passed `have` (`sessionSync` feature).
        pub sync: Option<SessionSync>,
        /// The app's own copy: the host's newest rows are still on their way (set by the app core).
        pub cached: Option<bool>,
    }
}

wire_struct! {
    /// One transcript row a client holds, with the hash the host gave it (`SessionSync::hashes`,
    /// `upsert.h`). Hashes are opaque: compare for equality only.
    pub struct RowDigest {
        pub id: String,
        pub h: String,
    }
}

wire_struct! {
    /// What a client already holds of an agent's session (`session.open { have }`), so the host
    /// ships only rows that are missing or stale.
    pub struct SessionHave {
        /// omp session id the cached rows belong to; another session gets a full snapshot.
        pub session_id: String,
        /// The cached window, newest first (at most 500 rows).
        pub rows: Vec<RowDigest>,
        /// [`SessionSync::meta_hash`] of the cached meta.
        pub meta_hash: Option<String>,
    }
}

wire_struct! {
    /// How a client applies a snapshot it asked for with `have`, and where the live stream starts.
    pub struct SessionSync {
        /// Seq of the last event folded into this snapshot; live `session` messages continue at
        /// `seq + 1` (a gap: re-open with `have`).
        pub seq: u64,
        /// `items` holds only the rows the client lacks or holds stale; `order` is the window.
        pub delta: bool,
        /// Every row id of the window, oldest first (delta snapshots). Cached rows of the window
        /// that are not listed are gone (another branch, a rewritten session).
        pub order: Option<Vec<String>>,
        /// Hash of each row in `items`.
        pub hashes: Vec<RowDigest>,
        /// Hash of the full meta (tree included).
        pub meta_hash: String,
        /// The client's cached meta is current: `meta` is a placeholder, keep the cached one.
        pub meta_same: bool,
    }
}

wire_enum! {
    pub enum AppendField { Text, Output }
}

/// Live update for an open session (`session.open` subscribes the client).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "k", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum SessionEvent {
    /// Replace everything (first open, resync, session rotation).
    Reset { snapshot: SessionSnapshot },
    /// Insert or replace a row by id (appends when new).
    Upsert {
        item: TranscriptItem,
        /// Row hash (`sessionSync` subscriptions).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        h: Option<String>,
    },
    /// Streaming append to a row's `text` (user/assistant/thinking) or `output` (tool).
    Append {
        id: String,
        field: AppendField,
        text: String,
        /// UTF-8 byte length of the field before this append (`sessionSync` subscriptions): a
        /// client holding another length missed something and re-opens with `have`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        at: Option<u64>,
    },
    Remove { id: String },
    Meta { meta: SessionMeta },
    /// `sessionSync` subscriptions only (the app core turns it into a full `meta` for the UI):
    /// JSON merge patch of the top-level [`SessionMeta`] fields except `tree` (`null` clears a
    /// field), and the hash of the full meta after it.
    MetaPatch {
        #[ts(type = "Record<string, unknown>")]
        set: serde_json::Map<String, serde_json::Value>,
        hash: String,
    },
    /// `sessionSync` subscriptions only: tree nodes added or changed, nodes removed, the new
    /// leaf, and the hash of the full meta after it.
    TreePatch {
        upsert: Vec<TreeNode>,
        remove: Vec<String>,
        leaf_id: Option<String>,
        hash: String,
    },
    /// Pending dialog changed (`null` = none).
    Ui { request: Option<UiRequest> },
    /// Side-question (`agent.btw`, or `/btw` asked in omp's TUI) answer stream, per turn of the
    /// conversation. `text` is appended; `question` comes with the turn's first event.
    Btw {
        btw_id: String,
        #[serde(default)]
        turn: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        question: Option<String>,
        text: String,
        done: bool,
    },
    /// The session ended or rotated (`/new`, `/resume`, `/fork`); re-open the agent.
    Ended { reason: String },
}

wire_struct! {
    pub struct HistoryPage {
        pub items: Vec<TranscriptItem>,
        pub has_more: bool,
        pub cursor: Option<String>,
    }
}

wire_struct! {
    /// One of the user's prompts in a [`SessionDigest`].
    pub struct DigestPrompt {
        /// Its place among the session's prompts, from 1.
        pub n: u32,
        /// The prompt as sent; a longer one keeps its start and its end around ` … `.
        pub text: String,
    }
}

wire_struct! {
    /// A subagent in a [`SessionDigest`].
    pub struct DigestSubagent {
        /// Its omp name, e.g. `RenderCore`.
        pub name: String,
        /// What it works on, in one line: omp's label for it, else the first line of its assignment.
        pub task: Option<String>,
        pub running: bool,
    }
}

wire_struct! {
    /// `session.digest` (hosts ≥ 0.9.1): what an omp session is about as a whole, bounded for a small
    /// model; "Name it again" names the agent from it. Built from every row tf-hostd holds of the
    /// session (all of it since it started), else from its session file.
    pub struct SessionDigest {
        /// The user's prompts in order, steers included (omp's own reminders and results are not
        /// prompts): the first and the newest up to 4,000 chars each, the ones between up to 400
        /// chars each and at most 40 of them, spread over the session when there are more (very
        /// short ones such as "yes" are left out first).
        pub prompts: Vec<DigestPrompt>,
        /// How many prompts the session has.
        pub prompt_count: u32,
        /// omp's compaction summaries, oldest first: the newest 3, up to 2,000 chars each.
        pub summaries: Vec<String>,
        /// The todo list: up to 12 phases of up to 20 items, each item up to 120 chars.
        pub todos: Vec<TodoPhase>,
        /// The subagents it started, in the order they started: the first 8 and the newest 32 when
        /// there are more.
        pub subagents: Vec<DigestSubagent>,
        /// How many subagents it started.
        pub subagent_count: u32,
    }
}

wire_struct! {
    /// `session.subagentDigest` (hosts ≥ 0.10.0): where one subagent of an omp session stands,
    /// bounded for a small model; the app's hover card summarises it. Read from the subagent's
    /// transcript as `session.subagentTranscript` reads it; nothing is written.
    pub struct SubagentDigest {
        /// Its assignment: the first prompt of its transcript, up to 1,500 chars (a longer one keeps
        /// its start and its end around ` … `).
        pub assignment: Option<String>,
        /// The prompts it got since (steers from its parent or the user), oldest first: the newest 3,
        /// on one line, up to 300 chars each.
        pub steers: Vec<String>,
        /// What it wrote (its replies; thinking left out), oldest first: the newest 3, up to 600
        /// chars each.
        pub notes: Vec<String>,
        /// Its tool calls, oldest first, one line each (`tool: what it does`, ` (failed)` after one
        /// that failed): the newest 8, up to 160 chars each.
        pub tools: Vec<String>,
        /// How many tool calls its transcript holds.
        pub tool_count: u32,
        /// When its newest row was written (host time).
        pub last_at: Option<Millis>,
    }
}
