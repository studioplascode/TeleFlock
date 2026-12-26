//! Request methods.
//!
//! * [`HostMethod`]: served by `tf-hostd`. The frontend calls them through the app core with
//!   a `hostId`; the app core forwards them as [`crate::host::ClientMsg::Req`].
//! * [`AppMethod`]: served by the app core itself (host profiles, settings, tunnels, …).
//!
//! The generated TypeScript `HostMethods` / `AppMethods` interfaces map method name →
//! `{ params; result }`.

use std::collections::BTreeMap;

use crate::accounts::{
    AccountLinkParams, AccountPreferParams, AccountUnlinkParams, AccountsListParams, AccountsSnapshot, AuthFlow, AuthFlowList, AuthFlowRef,
    AuthSubmitParams, AuthWaitParams,
};
use crate::app::{DiagReport, HostProfile, HostSecrets, HostStatusEntry, PowerState, Settings, TunnelInfo, UpdateCheckParams, UpdateStatus, WslDistro, AppCapabilities};
use crate::tailnet::{TailnetDeviceNameParams, TailnetSignInParams, TailnetStatus};
use crate::autoanswer::{AutoAnswer, AutoAnswerPostponeParams, AutoAnswerRef, AutoAnswerReviewParams, AutoAnswerReviewed, AwayInfo, AwaySetParams, SetAutoAnswerParams};
use crate::artifacts::{ArtifactContent, ArtifactParams, LocalWriteParams, LocalWritten, SessionArtifacts};
use crate::agenttools::{AgentToolsPolicy, AgentToolsSetParams};
use crate::replies::{FollowUpsDoneParams, RepliesInfo, RepliesSetParams};
use crate::autoresume::{AutoResumeConfig, AutoResumeSetParams, RefusalFallback, RefusalFallbackSetParams, RefusalRetryParams, RetryParams, RetryResult, UseAccountParams};
use crate::chats::{ChatDeleteParams, ChatDeletion, ChatFolders};
use crate::cleanup::{
    CleanupPlan, CleanupPlanParams, CleanupPruneLeftoversParams, CleanupPruneParams, CleanupPrunePlan, CleanupPrunePlanParams, CleanupPruneStatus,
    CleanupPruneStatusParams, CleanupRemoveParams, CleanupReport, CleanupScanParams, CleanupStorage, CleanupStorageParams, CleanupStorageRunParams,
    IdleShells, IdleShellsCloseParams, IdleShellsCloseResult, IdleShellsSetParams,
};
use crate::clientsettings::{ClientSettings, ClientSettingsForgetParams, ClientSettingsLeaveParams, ClientSettingsParams, ClientSettingsPutParams};
use crate::close::{CloseParams, CloseResult};
use crate::dictation::{
    DictationContext, DictationContextParams, DictationLanguageParams, DictationMicrophoneAccess, DictationMicrophoneParams, DictationMicrophones,
    DictationModelRef, DictationSelectParams, DictationSessionRef, DictationStartParams, DictationState, Vocabulary, VocabularyParams,
};
use crate::find::{SearchPage, SearchPollParams, SearchQueryParams, SearchRef, SearchResults, SearchStartParams, SessionFindParams, SessionFindResult, SessionReadParams, SessionRows};
use crate::forge::{Forge, GlabAuthStartParams, GlabAuthStatus};
use crate::github::{GhAuthStartParams, GhAuthStatus, GitIdentity, GitIdentityParams};
use crate::jobs::{JobCancelParams, JobsListParams, JobsView, Service, ServiceList, ServiceLogs, ServiceLogsParams, ServiceRef, ServicesListParams};
use crate::hostsync::{SyncApplied, SyncApplyParams, SyncKey, SyncPlan, SyncPlanParams, SyncProfile, SyncSealParams, SyncSealed};
use crate::mcp::{
    McpCatalog, McpCatalogParams, McpChanged, McpEnableParams, McpList, McpListParams, McpReload, McpReloadParams, McpSaveParams, McpServerRef,
    McpSessionReload, McpSessionReloadParams, McpTestParams, McpTestResult,
};
use crate::plugins::{
    MarketplaceAddParams, MarketplaceRefParams, PluginCatalog, PluginDiscoverParams, PluginEnableParams, PluginInstallParams, PluginList,
    PluginRef, PluginUpgradeParams, PluginsChanged, PluginsListParams, SkillArchive, SkillArchiveInstallParams, SkillArchiveParams,
    SkillEnableParams, SkillInstallParams, SkillList, SkillRemoveParams, SkillRemoveUploadedParams, SkillSearchParams, SkillSearchResult,
    SkillUpdateParams, SkillsChanged, SkillsListParams,
};
use crate::notes::SetNoteParams;
use crate::model::{ActivityEvent, Answer, HostHealth, HostState, SetupStatus, ThinkingLevel, ToolUpdates};
use crate::moves::{MoveCheck, MoveCheckParams, MoveChunk, MoveFinishParams, MoveProbe, MoveProbeParams, MoveReadParams, MoveReceiveParams, MoveRef, MoveStartParams, MoveStatus};
use crate::notify::{NotifyConfig, NotifyPolicy, NotifyTestParams, NotifyTestResult, PushChannelRef, PushChannelSave, UiPresence};
use crate::mesh::AgentMeshView;
use crate::session::{AgentChatLog, ChangedFile, HistoryPage, SessionDigest, SessionSnapshot, SubagentDigest};
use crate::term::{ScrollDirection, Split, TermMode};
use crate::undo::{UndoMessageParams, UndoResult};
use crate::upload::{UploadBeginParams, UploadBegun, UploadChunkParams, UploadFinishParams, UploadFinished, UploadProgress, UploadRef};
use crate::usage::{UsageParams, UsageReport};
use crate::wrapped::{WrappedParams, WrappedReport};
use crate::xray::ContextXray;
use crate::herdr::{HerdrConfigParams, HerdrHealth, HerdrRestartParams};
use crate::forward::{ForwardList, ForwardRemoveParams, ForwardSaveParams, ForwardStopParams};
use crate::browser::{
    BrowserAgentParams, BrowserAnswerHostParams, BrowserAnswerParams, BrowserAttachParams, BrowserAttached, BrowserClearParams, BrowserConfig,
    BrowserConfigSetParams, BrowserExtensionActionParams, BrowserExtensionAddParams, BrowserExtensionOffer, BrowserExtensionRef,
    BrowserExtensionSourceParams, BrowserExtensions, BrowserInstallParams, BrowserLendParams, BrowserLockParams, BrowserRevealParams,
    BrowserStageParams, BrowserStaged, BrowserStartParams, BrowserStatus, BrowserTabParams,
};
use crate::recording::{
    RecordingAppendParams, RecordingAppended, RecordingBundle, RecordingBytes, RecordingDetail, RecordingFrameParams, RecordingInfo, RecordingList,
    RecordingReadParams, RecordingRef, RecordingReleaseParams, RecordingRenderParams, RecordingStartParams, RecordingUpdateParams,
};
use crate::recommend::{OmpRecommendRef, OmpRecommendations};
use crate::refs::{AgentIssue, ForgeIssue, ForgeIssueParams, ForgeItemsParams, ForgeItemsResult, ForgeRefsParams, ForgeRefsResult};
use crate::prfeedback::{
    PrFeedbackConfig, PrFeedbackConfigSetParams, PrFeedbackEdited, PrFeedbackItemsParams, PrFeedbackPauseParams, PrFeedbackSendParams,
    PrFeedbackSendResult,
};
use crate::pulls::{
    PullDiff, PullDiffParams, PullImageParams, PullMergeParams, PullMergeResult, PullSendParams, PullSendResult, PullSet, PullSetGetParams,
    PullSetList, PullSetUpdateParams, PullSetView,
};
use crate::radar::{RadarIgnoreParams, RadarIndex, RadarSettingsParams};
use crate::rules::{RuleBuiltinParams, RuleEnableParams, RuleList, RuleRemoveParams, RuleSaveParams, RulesChanged, RulesListParams};
use crate::secrets::{SecretList, SecretRef, SecretSendParams, SecretSent};
use crate::suggest::{SuggestPeekParams, SuggestWorkParams, WorkSuggestions};
use crate::{Empty, Millis};

macro_rules! methods {
    ($enum:ident, $ts_name:literal, { $( $name:literal => $variant:ident ( $params:ty ) -> $result:ty ; )* }) => {
        /// Typed request (`{ "method": …, "params": … }`).
        #[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
        #[serde(tag = "method", content = "params")]
        pub enum $enum {
            $( #[serde(rename = $name)] $variant($params), )*
        }

        impl $enum {
            pub const NAMES: &'static [&'static str] = &[$($name),*];

            pub fn name(&self) -> &'static str {
                match self { $( Self::$variant(_) => $name, )* }
            }

            /// Parse a request from its method name and raw params.
            pub fn parse(method: &str, params: serde_json::Value) -> Result<Self, crate::ApiError> {
                if !Self::NAMES.contains(&method) {
                    return Err(crate::ApiError::new("unknown_method", format!("unknown method `{method}`")));
                }
                serde_json::from_value(serde_json::json!({ "method": method, "params": params }))
                    .map_err(|e| crate::ApiError::new("invalid_params", format!("{method}: {e}")))
            }

            /// TypeScript `interface <name> { "<method>": { params: P; result: R }; … }`.
            pub fn ts_interface(cfg: &ts_rs::Config) -> String {
                use ts_rs::TS;
                let mut imports = std::collections::BTreeSet::new();
                let mut body = String::new();
                $(
                    imports.insert(<$params as TS>::ident(cfg));
                    imports.insert(<$result as TS>::ident(cfg));
                    body.push_str(&format!(
                        "  {:?}: {{ params: {}; result: {} }};\n",
                        $name,
                        <$params as TS>::name(cfg),
                        <$result as TS>::name(cfg),
                    ));
                )*
                let mut out = String::from("// Generated by tf-proto (methods.rs). Do not edit.\n");
                for ident in imports {
                    out.push_str(&format!("import type {{ {ident} }} from \"./{ident}\";\n"));
                }
                out.push_str(&format!("\nexport interface {} {{\n{}}}\n", $ts_name, body));
                out
            }
        }
    };
}

// ───────────────────────────── shared params ─────────────────────────────

wire_struct! { pub struct AgentRef { pub agent_id: String } }

wire_enum! {
    /// `auto`: start a turn when idle, steer when streaming.
    pub enum Delivery { Auto, Steer, FollowUp }
}

wire_struct! {
    pub struct ImageInput {
        pub mime: String,
        /// Base64 payload.
        pub data: String,
    }
}

wire_struct! {
    pub struct PromptParams {
        pub agent_id: String,
        pub text: String,
        #[serde(default)]
        pub images: Vec<ImageInput>,
        pub delivery: Delivery,
        /// This message's own id, made by the app (hosts ≥ 0.10.2). The host delivers an id once: asked
        /// again (the answer was lost with the connection, or took longer than the app waits), it answers
        /// as the first time, or once that one is through. So an app may repeat a prompt until it knows.
        pub send_id: Option<String>,
    }
}

wire_struct! {
    pub struct AnswerParams {
        pub agent_id: String,
        pub request_id: String,
        pub answer: Answer,
    }
}

wire_struct! {
    pub struct SetModelParams {
        pub agent_id: String,
        /// `provider/id`.
        pub model: String,
        pub thinking: Option<ThinkingLevel>,
    }
}

wire_struct! {
    pub struct SetThinkingParams {
        pub agent_id: String,
        pub level: ThinkingLevel,
    }
}

wire_struct! {
    /// `agent.setRoleModels`: replaces one running agent's own omp model roles and fallback
    /// chains (bridge ≥ 2.1.0 with `caps.roleModels`). Only that agent's omp process changes; the
    /// host's omp config stays as it is.
    pub struct SetRoleModelsParams {
        pub agent_id: String,
        /// The agent's complete role map (role → `provider/id[:thinking]`). A role left out uses
        /// the host's assignment again ("host default"). When the `default` role's model changes,
        /// the session switches to it (for this session only).
        #[serde(default)]
        #[ts(as = "Option<BTreeMap<String, String>>", optional)]
        pub role_models: BTreeMap<String, String>,
        /// The agent's complete own `retry.fallbackChains`; a key left out uses the host's chain.
        #[serde(default)]
        #[ts(as = "Option<BTreeMap<String, Vec<String>>>", optional)]
        pub fallback_chains: BTreeMap<String, Vec<String>>,
    }
}

wire_struct! {
    /// `agent.getRoleModels` / `agent.setRoleModels`: the model roles and fallback chains of one
    /// running omp session, split into the agent's own and the host's. A role or chain key uses
    /// the agent's own value when it has one, else the host's.
    pub struct SessionRoleModels {
        /// The agent's own role assignments: set for it through TeleFlock (at launch or later),
        /// plus omp's own per-process overrides (`--model`, `PI_SMOL_MODEL`, …).
        pub session: BTreeMap<String, String>,
        /// What the host's omp config (global, then project) assigns; on a session on an omp model
        /// preset (`preset`), the preset's roles in place of the config's for the roles it sets (a
        /// role it unsets is left out).
        pub host: BTreeMap<String, String>,
        /// The agent's own `retry.fallbackChains` entries.
        pub session_chains: BTreeMap<String, Vec<String>>,
        /// The host's `retry.fallbackChains` (global, then project).
        pub host_chains: BTreeMap<String, Vec<String>>,
        /// The model the session runs now (`provider/id`).
        pub active: Option<String>,
        /// `agent.setRoleModels`: why the active model did not follow a changed `default` role.
        pub warning: Option<String>,
        /// The omp model preset the session is on (omp ≥ 19.6.1, `/modelpreset switch`; bridge ≥
        /// 2.10.0): the roles it sets are in `host`, and the agent's own roles go over them.
        pub preset: Option<String>,
    }
}

wire_struct! {
    pub struct ToggleParams {
        pub agent_id: String,
        pub on: bool,
    }
}

wire_enum! { pub enum GoalOp { Set, Pause, Resume, Drop, Budget } }

wire_struct! {
    pub struct GoalParams {
        pub agent_id: String,
        pub op: GoalOp,
        pub objective: Option<String>,
        /// Token budget for `set` / `budget` (`budget` with none = off).
        pub budget: Option<u64>,
    }
}

wire_struct! {
    pub struct CompactParams {
        pub agent_id: String,
        pub instructions: Option<String>,
    }
}

wire_struct! {
    /// `agent.compact` and `agent.handoff`: omp took it on. A failure is omp's reason why it did not
    /// begin (nothing to compact, no model).
    pub struct CompactStarted {
        /// omp is at it still: `OmpInfo.compaction` says for how long, the transcript how it ends.
        /// Absent: it is done already. Hosts before 0.10.2 answer only then, however long it takes.
        pub running: Option<bool>,
        /// With `running`: omp tells the host nothing of it (a handoff through a bridge older than
        /// 2.12.0, a command typed into an omp without one), so the session may not show it.
        pub unseen: Option<bool>,
    }
}

wire_struct! {
    pub struct RenameParams {
        pub agent_id: String,
        pub title: String,
    }
}

wire_struct! {
    pub struct HandleParams {
        pub agent_id: String,
        /// herdr agent name, `[a-z][a-z0-9_-]{0,31}`.
        pub name: String,
    }
}

wire_enum! { pub enum ForkPlacement { InPlace, Pane } }

wire_struct! {
    pub struct ForkParams {
        pub agent_id: String,
        /// Fork from this entry (default: whole session).
        pub entry_id: Option<String>,
        pub placement: ForkPlacement,
    }
}

wire_struct! {
    pub struct EntryParams {
        pub agent_id: String,
        pub entry_id: String,
    }
}

wire_struct! {
    pub struct BtwParams {
        pub agent_id: String,
        pub question: String,
        /// Follow up on this side conversation (omp `/btw` history topic) instead of starting one.
        pub btw_id: Option<String>,
        /// "Ask aside" (hosts ≥ 0.10.3), without `btw_id`: while the agent works, the question goes to
        /// the run's own side conversation where omp has one (`caps.btwAside`), else, and once the
        /// agent rests, it is a new `/btw`. Older hosts always start one.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub aside: bool,
    }
}

wire_struct! {
    pub struct BtwStarted {
        /// The omp `/btw` history topic id (same for every follow-up of the conversation).
        pub btw_id: String,
        /// Turn index in the conversation: 0 is the first question, then one per follow-up.
        #[serde(default)]
        pub turn: u32,
        /// An aside that waits its turn: `turn` of `btw_id` is still being answered.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub queued: bool,
        /// An aside the agent's run ended before: omp sent it to the agent as an ordinary message
        /// (`btw_id` is empty).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub to_agent: bool,
    }
}

wire_struct! { pub struct BtwRef { pub agent_id: String, pub btw_id: String } }

wire_struct! {
    /// The turn of a side conversation whose drafted message goes to the agent.
    pub struct BtwInjectParams {
        pub agent_id: String,
        pub btw_id: String,
        pub turn: u32,
    }
}

wire_enum! { pub enum BtwStatus { Running, Complete, Cancelled, Error, Interrupted } }

wire_struct! {
    pub struct BtwTurn {
        pub question: String,
        /// A message the answer drafts for the agent is in it as omp writes it: `<inject>…</inject>`.
        pub answer: String,
        pub status: BtwStatus,
        pub error: Option<String>,
        pub at: Millis,
        /// Whether the agent has what this turn holds for it (hosts ≥ 0.10.3): the message a complete
        /// answer drafted, else the question itself (omp hands the agent an aside its run ended
        /// before). Absent when the turn holds nothing for it, and from older hosts.
        pub sent: Option<bool>,
    }
}

wire_struct! {
    /// One `/btw` side conversation: the question and its follow-ups, oldest first.
    pub struct BtwThread {
        pub btw_id: String,
        pub at: Millis,
        pub turns: Vec<BtwTurn>,
    }
}

wire_struct! {
    /// The session's `/btw` history (asked in the GUI or in omp's TUI), oldest first.
    pub struct BtwHistory { pub threads: Vec<BtwThread> }
}

wire_struct! {
    pub struct CommandInfo {
        /// Name without the leading `/`, e.g. `deploy`, `skill:review`.
        pub name: String,
        pub description: Option<String>,
        /// `extension` | `prompt` | `skill` (omp `SlashCommandSource`).
        pub source: String,
    }
}

wire_struct! { pub struct CommandList { pub commands: Vec<CommandInfo> } }

wire_struct! {
    pub struct DequeueParams {
        pub agent_id: String,
        /// Pull back only a message tf-hostd holds for the session's MCP reload
        /// (`QueueInfo::after_reload`), never one of omp's queue: `text` is absent when none
        /// waits any more (hosts ≥ 0.10.0; older ones have none).
        pub after_reload: Option<bool>,
    }
}

wire_struct! {
    pub struct Dequeued {
        /// The message pulled back out of the queue (last steering, else last follow-up);
        /// none when the queue was empty.
        pub text: Option<String>,
    }
}

wire_struct! {
    pub struct SlashParams {
        pub agent_id: String,
        /// Full slash command with arguments, e.g. `/switch openai/gpt-5.5:high`.
        pub command: String,
    }
}

wire_struct! {
    /// `agent.shell`: one of omp's quick commands, run as if typed into omp's own composer: `!cmd`
    /// runs a shell command in the session's directory and adds its output to the agent's context,
    /// `!!cmd` keeps the output out of it; `$ code` / `$$ code` do the same with Python in omp's eval
    /// kernel. Needs `Capabilities.shell` (TeleFlock's bridge ≥ 2.5.0 in omp's TUI); the run lands in
    /// the transcript as a tool row with `userRun`.
    pub struct ShellParams {
        pub agent_id: String,
        /// The command as typed (trimmed), prefix included, e.g. `!!git status`.
        pub text: String,
    }
}

wire_struct! {
    pub struct ShellResult {
        /// omp finished the run within 15 s; false: it still runs, its row lands when it ends.
        pub settled: bool,
    }
}

wire_struct! {
    pub struct KeysParams {
        pub agent_id: String,
        /// herdr logical keys, e.g. `["esc"]`, `["ctrl+c"]`, `["down","enter"]`.
        pub keys: Vec<String>,
    }
}

wire_enum! { pub enum SubagentAction { Chat, Kill, Revive } }

wire_struct! {
    pub struct SubagentCmdParams {
        pub agent_id: String,
        pub subagent_id: String,
        pub action: SubagentAction,
        pub message: Option<String>,
        /// Chat: one of a message the user sends every running subagent at once (the message
        /// board's "All running subagents"): the agent chat log shows it as one message (hosts ≥
        /// 0.9.0; older hosts ignore it).
        pub broadcast: Option<bool>,
    }
}

wire_struct! {
    pub struct SubagentRef {
        pub agent_id: String,
        pub subagent_id: String,
    }
}

wire_struct! {
    /// `session.agentChat`: the session's agent chat log (hosts ≥ 0.9.0, `SessionMeta::agent_chat`).
    pub struct AgentChatParams {
        pub agent_id: String,
        /// The epoch the client's copy belongs to …
        pub epoch: Option<String>,
        /// … and the revision it has: only messages changed after it come back. Without both (or
        /// with another epoch) the whole log does.
        pub after: Option<u64>,
    }
}

wire_struct! {
    pub struct ArchiveParams {
        pub agent_id: String,
        pub archived: bool,
        /// With `archived`: close the agent's herdr pane (and its worktree workspace when nothing
        /// else runs there) after a short undo window, once the agent is idle; it stays in Done as
        /// parked (`Agent.parked`). Unarchiving a parked agent resumes it. Absent = keep the pane.
        pub close: Option<bool>,
    }
}

/// Where to start an agent.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum StartTarget {
    /// New pane in an existing workspace (split of its active pane, or a new tab).
    Workspace { workspace_id: String, split: Option<Split> },
    /// An existing idle shell pane.
    Pane { pane_id: String },
    /// New workspace at `cwd`. A chat folder (under `HostInfo.chats`) opens as a new tab of the
    /// host's workspace for chats instead (§3.31).
    Cwd { cwd: String, label: Option<String> },
    /// A chat task (§3.31): no repository or folder of the user's. tf-hostd makes a new empty
    /// folder for it (`<hostd home>/chats/<name>-<id>/`, named after the agent) and opens the agent
    /// in a new tab of its workspace for chats. Hosts without chat tasks (`HostInfo.chats`
    /// absent) refuse it with `invalid_params`.
    Chat {},
}

wire_struct! {
    pub struct AgentSpec {
        /// herdr agent name; derived from the branch/folder when absent.
        pub name: Option<String>,
        /// herdr agent kind (`omp`).
        pub kind: String,
        /// Main model: `provider/id`, or one of omp's model roles as `@<role>` (`@slow`; hosts ≥ 0.9.6,
        /// resolved by omp at start like `--model @<role>`, the agent's own `role_models` included).
        pub model: Option<String>,
        pub thinking: Option<ThinkingLevel>,
        pub plan: bool,
        /// Initial prompt, submitted once the agent is ready.
        pub prompt: Option<String>,
        /// A slash command run once the agent is ready, after plan mode and before `prompt` (hosts
        /// ≥ 0.9.1; older ones ignore the field, so apps send none to them): one line, typed into
        /// omp's composer as `agent.slash` does, a builtin or a skill, prompt-template or extension
        /// command the new session lists (`/plan add a settings page`, `/skill:review`). A Dispatch
        /// message that is a command starts its agent this way.
        pub command: Option<String>,
        /// Images sent with the initial prompt (an image-only first message is allowed).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ImageInput>>", optional)]
        pub images: Vec<ImageInput>,
        /// omp model roles for this agent only (role → `provider/id[:thinking]`, e.g. `smol` →
        /// `openai/gpt-5-mini:low`), written to the agent's own `--config` overlay, never to the
        /// host's omp config; roles left out use the host's assignment. A `default` entry is the
        /// agent's main model and wins over `model` / `thinking` (architecture §3.7).
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, String>>", optional)]
        pub role_models: BTreeMap<String, String>,
        /// omp `retry.fallbackChains` for this agent only: key (a role, `provider/model`,
        /// `provider/*` or `provider/prefix/*`) → fallback selectors tried in order
        /// (`provider/id[:thinking]`). Merged over the host's chains; a key here replaces the
        /// host's chain of the same key.
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, Vec<String>>>", optional)]
        pub fallback_chains: BTreeMap<String, Vec<String>>,
        /// Decide for me (§3.23) for this agent: answer a question it asks with its ★ recommended
        /// option(s) after the wait. Absent: the host default; `enabled: false`: never, whatever
        /// the host default says.
        pub auto_answer: Option<AutoAnswer>,
        /// The issues it starts from (hosts ≥ 0.10.0; older ones ignore the field): kept with the
        /// agent, and PR feedback (§3.46) brings it their later comments.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<AgentIssue>>", optional)]
        pub issues: Vec<AgentIssue>,
    }
}

wire_struct! {
    pub struct StartParams {
        pub target: StartTarget,
        pub spec: AgentSpec,
    }
}

wire_struct! {
    pub struct Started {
        /// Known once herdr detected the agent (normally immediately).
        pub agent_id: Option<String>,
        pub pane_id: String,
        pub workspace_id: String,
    }
}

wire_enum! {
    /// `interrupt`: abort the current turn. `exit`: quit omp, keep the shell pane.
    /// `closePane`: close the pane (and its process).
    pub enum StopMode { Interrupt, Exit, ClosePane }
}

wire_struct! {
    pub struct StopParams {
        pub agent_id: String,
        pub mode: StopMode,
    }
}

wire_struct! {
    pub struct SessionOpenParams {
        pub agent_id: String,
        /// Max transcript rows in the snapshot (default 200).
        pub limit: Option<u32>,
        /// What the client caches of this agent's session (`sessionSync` feature): the snapshot
        /// then ships only missing or stale rows ([`crate::session::SessionSync`]).
        pub have: Option<crate::session::SessionHave>,
        /// The session goes out as `session` events alone, in one order with its live ones, and the
        /// answer says only so (`{"streamed": true}`): a row that came between the answer and its
        /// arrival at the page would be lost. For the page of TeleFlock's app core, never sent on.
        pub stream: Option<bool>,
    }
}

wire_struct! {
    pub struct SessionHistoryParams {
        pub agent_id: String,
        pub cursor: String,
        pub limit: Option<u32>,
    }
}

wire_struct! {
    /// A transcript image in full: its omp `blob` (`ImageRef.blob`), or its `original`
    /// (`ImageRef.original`; `agentId` resolves `local://` URLs against that agent's omp session).
    pub struct ImageParams {
        pub blob: Option<String>,
        pub original: Option<String>,
        pub agent_id: Option<String>,
    }
}

wire_struct! {
    /// The image, base64, and its type sniffed from the bytes: an original's format can differ
    /// from its `ImageRef`'s (a PNG behind omp's WebP copy).
    pub struct ImageBlob { pub data: String, pub mime: Option<String> }
}

wire_struct! { pub struct ExportResult { pub path: String } }

// ───────────────────────────── workspaces & worktrees ─────────────────────────────

wire_struct! {
    pub struct WorkspaceCreateParams {
        pub cwd: String,
        pub label: Option<String>,
    }
}

wire_struct! { pub struct WorkspaceRef { pub workspace_id: String } }

wire_struct! { pub struct PaneRef { pub pane_id: String } }

wire_struct! { pub struct TabRef { pub tab_id: String } }

wire_struct! {
    pub struct TabRenameParams {
        pub tab_id: String,
        pub label: String,
    }
}

wire_struct! {
    pub struct WorkspaceRenameParams {
        pub workspace_id: String,
        pub label: String,
    }
}

wire_struct! {
    pub struct WorkspaceCloseParams {
        pub workspace_id: String,
        /// Also close the linked worktree workspaces herdr groups under a repository's main
        /// checkout. Without it a main checkout's workspace closes alone and they stay open (hosts
        /// ≥ 0.10.0; older ones refuse with `group_close_required`).
        pub group: bool,
    }
}

wire_struct! { pub struct CwdParams { pub cwd: String } }

wire_struct! {
    pub struct WorktreeEntry {
        pub path: String,
        pub branch: Option<String>,
        pub head: Option<String>,
        pub primary: bool,
        /// herdr workspace showing this worktree, if open.
        pub workspace_id: Option<String>,
        pub dirty: Option<u32>,
    }
}

wire_struct! { pub struct WorktreeList { pub worktrees: Vec<WorktreeEntry> } }

wire_struct! {
    pub struct WorktreeCreateParams {
        /// Repository (or any path inside it).
        pub cwd: String,
        pub branch: String,
        /// Base ref for a new branch. Default: `BranchList.default_base` (`origin/<default>`,
        /// fetched first), so new worktrees fork from the remote, not a stale local branch.
        pub base: Option<String>,
        /// Checkout path (default `<worktrees.directory>/<repo>/<branch-slug>`).
        pub path: Option<String>,
        pub label: Option<String>,
        /// Check out an existing branch instead of creating one.
        pub existing: bool,
        /// Pass `--trust-repository` (user confirmed).
        pub trust: bool,
        /// Start an agent in the new workspace.
        pub agent: Option<AgentSpec>,
    }
}

wire_struct! {
    pub struct WorktreeCreated {
        pub workspace_id: String,
        pub path: String,
        pub branch: String,
        pub agent: Option<Started>,
    }
}

wire_struct! {
    pub struct WorktreeRemoveParams {
        /// The worktree's herdr workspace (herdr removes the checkout and closes the workspace).
        /// Empty when removing by `path`.
        #[serde(default)]
        pub workspace_id: String,
        /// A linked worktree that no herdr workspace holds (a parked agent's, `Parked.worktree`):
        /// hostd removes it with `git worktree remove` (hosts ≥ 0.5.2). With `workspaceId` empty.
        pub path: Option<String>,
        pub force: bool,
        pub trust: bool,
    }
}

// ───────────────────────────── files & git ─────────────────────────────

wire_struct! { pub struct PathResult { pub path: String } }

wire_enum! { pub enum FsKind { Dir, File, Symlink, Other } }

wire_struct! {
    pub struct GitBadge {
        /// This directory is a repository root (or linked worktree root).
        pub repo_root: bool,
        pub worktree: bool,
        pub branch: Option<String>,
        pub dirty: Option<u32>,
    }
}

wire_struct! {
    pub struct FsEntry {
        pub name: String,
        pub path: String,
        pub kind: FsKind,
        pub hidden: bool,
        pub git: Option<GitBadge>,
        pub size: Option<u64>,
        pub modified: Option<Millis>,
    }
}

wire_struct! {
    pub struct FsListParams {
        /// Absolute path or `~`-relative.
        pub path: String,
        pub hidden: bool,
    }
}

wire_struct! {
    pub struct FsListing {
        /// Resolved absolute path.
        pub path: String,
        pub parent: Option<String>,
        pub entries: Vec<FsEntry>,
        pub git: Option<GitBadge>,
    }
}

wire_struct! {
    pub struct FsSearchParams {
        pub root: String,
        pub query: String,
        pub limit: Option<u32>,
    }
}

wire_struct! {
    pub struct FsSearchResult {
        /// Paths relative to `root`, best match first.
        pub files: Vec<String>,
        pub truncated: bool,
    }
}

wire_struct! {
    pub struct FsReadParams {
        pub path: String,
        pub max_bytes: Option<u64>,
        /// Read from this byte on, always as base64 (ranged reads of large files). Hosts ≥ 0.9.1
        /// echo it in `FsReadResult.offset`; older ones ignore it and read from the start.
        pub offset: Option<u64>,
    }
}

wire_struct! {
    pub struct FsReadResult {
        pub path: String,
        pub size: u64,
        pub text: Option<String>,
        /// Base64 when the file is not UTF-8, and for every ranged read.
        pub base64: Option<String>,
        pub mime: Option<String>,
        /// More of the file follows what was read.
        pub truncated: bool,
        /// Where the read started, when the request named an `offset` (hosts ≥ 0.9.1).
        pub offset: Option<u64>,
    }
}

wire_struct! {
    pub struct GitStatusResult {
        pub root: String,
        pub branch: Option<String>,
        pub upstream: Option<String>,
        pub ahead: u32,
        pub behind: u32,
        /// Default branch of the repo (`main`).
        pub default_branch: Option<String>,
        /// Merge-base of HEAD with the default branch.
        pub base: Option<String>,
        pub files: Vec<ChangedFile>,
    }
}

wire_struct! {
    pub struct BranchInfo {
        pub name: String,
        /// Checked out in the worktree at `cwd`.
        pub current: bool,
        pub remote: bool,
        pub upstream: Option<String>,
        /// Path of the worktree that has this branch checked out, if any.
        pub worktree_path: Option<String>,
        pub last_commit_at: Option<Millis>,
    }
}

wire_struct! {
    pub struct BranchList {
        pub branches: Vec<BranchInfo>,
        pub default_branch: Option<String>,
        /// What new worktrees fork from by default: `origin/<default>` when that remote-tracking
        /// branch exists, else the default branch.
        pub default_base: Option<String>,
    }
}

wire_struct! {
    pub struct GitDiffParams {
        pub cwd: String,
        /// Compare against this ref (default: merge-base with the default branch, including
        /// uncommitted changes).
        pub base: Option<String>,
        pub path: Option<String>,
        pub context: Option<u32>,
    }
}

wire_struct! {
    pub struct GitDiffResult {
        pub base: String,
        pub patch: String,
        pub files: Vec<ChangedFile>,
        pub truncated: bool,
    }
}

wire_struct! {
    /// One file as a revision has it (Review's old side of a binary file): bytes of a blob, read
    /// in ranges like `fs.read`.
    pub struct GitShowParams {
        pub cwd: String,
        /// The commit or tree the file is read from (a sha, `HEAD`, a branch).
        pub rev: String,
        /// Repository-relative, `/`-separated; must stay inside the repository.
        pub path: String,
        pub offset: Option<u64>,
        /// Default 512 KiB, at most 8 MiB.
        pub max_bytes: Option<u64>,
    }
}

wire_struct! {
    pub struct GitShowResult {
        /// The blob's size in bytes.
        pub size: u64,
        /// Up to `maxBytes` bytes from `offset`.
        pub base64: String,
        /// From the path's extension.
        pub mime: Option<String>,
        pub offset: u64,
        /// More of the blob follows what was read.
        pub truncated: bool,
    }
}

wire_struct! {
    pub struct GitCommitParams {
        pub cwd: String,
        pub message: String,
        /// Stage all changes (`git add -A`) first.
        pub all: bool,
    }
}

wire_struct! {
    pub struct GitCommitResult {
        pub sha: String,
        pub summary: String,
    }
}

wire_struct! {
    pub struct CommandOutput {
        pub code: i32,
        pub stdout: String,
        pub stderr: String,
    }
}

wire_struct! {
    pub struct ChecksSummary {
        pub passed: u32,
        pub failed: u32,
        pub pending: u32,
    }
}

wire_struct! {
    /// A pull request, or a GitLab merge request (`forge: gitlab`: `number` is its `!iid`, the
    /// checks are its head pipeline's jobs, the states and merge state in GitHub's words).
    pub struct PrInfo {
        pub number: u32,
        pub url: String,
        pub title: String,
        /// `OPEN` | `CLOSED` | `MERGED`.
        pub state: String,
        pub draft: bool,
        pub mergeable: Option<bool>,
        pub checks: Option<ChecksSummary>,
        /// GitHub's `mergeStateStatus`: `BEHIND` (the base moved on and the repo requires an
        /// up-to-date branch), `DIRTY` (conflicts), `BLOCKED`, `UNSTABLE`, `CLEAN`, `HAS_HOOKS`,
        /// `DRAFT`, `UNKNOWN` (hosts ≥ 0.7.0). GitLab's `detailed_merge_status` in these words.
        pub merge_state: Option<String>,
        /// Branch the pull request merges into (`main`; hosts ≥ 0.7.0).
        pub base_ref: Option<String>,
        /// Absent: GitHub (and hosts before 0.10.0).
        pub forge: Option<Forge>,
        /// The head commit (full sha): what `gh.prMerge {head}` pins a merge to (hosts ≥ 0.10.0).
        pub head_sha: Option<String>,
    }
}

wire_struct! {
    pub struct PrStatusResult {
        pub pr: Option<PrInfo>,
        /// The repository's forge, also when it has no pull request yet (Ship's "Create merge
        /// request"). Absent: GitHub, a repository on no known forge, or a host before 0.10.0.
        pub forge: Option<Forge>,
    }
}

wire_struct! {
    pub struct PrCreateParams {
        pub cwd: String,
        pub title: String,
        pub body: String,
        pub draft: bool,
        pub base: Option<String>,
    }
}

wire_enum! { pub enum MergeMethod { Merge, Squash, Rebase } }

wire_struct! {
    pub struct PrMergeParams {
        pub cwd: String,
        /// GitLab merges `merge` or `squash` (its project's merge method decides the rest);
        /// `rebase` is refused there.
        pub method: MergeMethod,
        pub delete_branch: bool,
        /// Merge only while the head is still this commit (`PrInfo.headSha`): gh's
        /// `--match-head-commit`, glab's `--sha`. Older hosts ignore it.
        pub head: Option<String>,
    }
}

// ───────────────────────────── terminal ─────────────────────────────

/// What a terminal attaches to.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum TermTarget {
    Pane { pane_id: String },
    Agent { agent_id: String },
    /// Create a new shell pane first (in a workspace, or a new workspace at `cwd`).
    Shell { workspace_id: Option<String>, cwd: Option<String>, split: Option<Split> },
}

wire_struct! {
    pub struct TermOpenParams {
        pub target: TermTarget,
        pub cols: u16,
        pub rows: u16,
        pub mode: TermMode,
        /// Evict another client's input lease.
        pub takeover: bool,
    }
}

wire_struct! {
    pub struct TermOpened {
        pub term_id: String,
        pub pane_id: String,
        pub title: Option<String>,
    }
}

wire_struct! {
    pub struct TermResizeParams {
        pub term_id: String,
        pub cols: u16,
        pub rows: u16,
    }
}

wire_struct! {
    pub struct TermScrollParams {
        pub term_id: String,
        pub direction: ScrollDirection,
        pub lines: u16,
    }
}

wire_struct! { pub struct TermRef { pub term_id: String } }

// ───────────────────────────── host ─────────────────────────────

wire_struct! {
    pub struct LimitsParams {
        /// Skip hostd's 5 min cache and ask omp again now (omp still serves its own per-account
        /// cache, so provider usage endpoints are hit at most every ~5 min per account).
        pub refresh: Option<bool>,
    }
}

wire_enum! {
    /// omp's `UsageStatus` for one limit window.
    pub enum LimitStatus { Ok, Warning, Exhausted, Unknown }
}

wire_struct! {
    /// One utilization reading of a limit window.
    pub struct LimitSample {
        pub at: Millis,
        /// Used fraction (0..1; above 1 = overage).
        pub used: f64,
    }
}

wire_struct! {
    /// One quota window of an account (omp `UsageLimit`).
    pub struct LimitWindow {
        /// omp's limit id, e.g. `anthropic:5h`, `anthropic:7d:fable`, `openai-codex:primary`.
        pub id: String,
        /// e.g. `Claude 5 Hour`.
        pub label: String,
        /// Window label, e.g. `5 Hour`, `7 days`.
        pub window: Option<String>,
        /// Model tier the window is scoped to (e.g. `fable`); absent = shared by every model.
        pub tier: Option<String>,
        pub duration_ms: Option<i64>,
        pub resets_at: Option<Millis>,
        /// Used fraction (0..1; above 1 = overage); absent when the provider gave no amount.
        pub used: Option<f64>,
        pub status: LimitStatus,
        /// Absolute amounts when the provider meters in a real unit (tokens, requests, usd, …).
        pub amount: Option<f64>,
        pub limit: Option<f64>,
        /// What is left of a balance the provider reports without a limit, in `unit` (prepaid
        /// credits; below 0: overdrawn). Hosts ≥ 0.10.3.
        pub remaining: Option<f64>,
        /// `percent` | `tokens` | `requests` | `credits` | `usd` | `kwh` | `minutes` | `bytes` | `unknown`.
        pub unit: String,
        pub notes: Vec<String>,
        /// Readings in the current window period (oldest first, ≤ 120: every reading of the last
        /// hour, older ones evenly spaced): omp's hourly usage history plus hostd's own readings of
        /// omp's reports (about one a minute while agents work). Drives the pace projection.
        pub samples: Vec<LimitSample>,
    }
}

wire_struct! {
    /// One connected account (OAuth login / subscription) of a provider.
    pub struct LimitAccount {
        /// `provider|identity` (identity as omp keys credentials: `email:…|org:…`, `account:…`).
        pub key: String,
        /// omp provider id (`anthropic`, `openai-codex`, …).
        pub provider: String,
        /// Email, else account / project id.
        pub label: String,
        pub org: Option<String>,
        /// Plan / tier the provider reported (e.g. Codex `prolite`).
        pub plan: Option<String>,
        /// When omp fetched this report (provider endpoint or response headers).
        pub fetched_at: Option<Millis>,
        pub windows: Vec<LimitWindow>,
        /// Banked limit resets the account can redeem (`omp usage reset`).
        pub resets_available: Option<u32>,
        pub notes: Vec<String>,
        /// Why there are no windows: no usage report from omp, or the credential is disabled.
        pub error: Option<String>,
        /// omp disabled the credential (e.g. expired refresh token); re-login needed.
        pub disabled: bool,
        /// What the agents' requests showed about models on this account (architecture §3.22
        /// "Model access"), newest first: absent when nothing current is known, and from older
        /// daemons.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<ModelAccess>>", optional)]
        pub models: Vec<ModelAccess>,
    }
}

wire_struct! {
    /// One model on one account as omp's requests showed it (`LimitAccount.models`): the provider
    /// answered with it, or refused it because the account has no access to it (Anthropic's 404
    /// `not_found_error` "model: …"). tf-hostd learns it from the agents' transcripts and keeps
    /// it while it holds: a refusal for a day, an answer for a week; a newer request replaces it.
    pub struct ModelAccess {
        /// Model id as omp requests it (`claude-mythos-5-2`).
        pub model: String,
        /// The provider refused the model on this account; `false`: it answered.
        pub denied: bool,
        /// When the request that showed it ran (host clock).
        pub at: Millis,
    }
}

wire_struct! {
    /// A live omp session on this host and the account omp routes it through.
    pub struct LimitSession {
        pub session_id: String,
        pub provider: String,
        /// `LimitAccount.key`; absent when omp hasn't pinned the session to an account yet.
        pub account_key: Option<String>,
        /// The pin is explicit (`/session pin`, or an account TeleFlock moved the session to): omp's
        /// ranking never moves it. Absent from older daemons.
        pub explicit: Option<bool>,
        /// omp's stored credential the session is pinned to (an id of this host's omp).
        pub credential_id: Option<i64>,
    }
}

wire_struct! {
    pub struct AccountLimits {
        /// When hostd last asked omp (`omp usage --json`).
        pub fetched_at: Millis,
        pub accounts: Vec<LimitAccount>,
        pub sessions: Vec<LimitSession>,
        /// The last refresh failed (omp missing, timed out, …); `accounts` is the previous snapshot.
        pub error: Option<String>,
    }
}

wire_struct! {
    pub struct ModelInfo {
        pub provider: String,
        pub id: String,
        pub label: Option<String>,
        pub thinking: Vec<ThinkingLevel>,
        pub context_window: Option<u64>,
    }
}

wire_struct! {
    pub struct RoleBinding {
        /// `default`, `smol`, `slow`, `plan`, `task`, …
        pub role: String,
        /// `provider/id[:level]`.
        pub model: String,
    }
}

wire_struct! {
    pub struct ModelsParams {
        /// As `forge.items` has it: the app takes the last catalog the host has while it reads a
        /// newer one, and waits up to this long (ms, ≤ 20 000) for that one. Absent (apps before
        /// 0.10.3): the answer waits for a catalog under 5 minutes old.
        pub wait_ms: Option<u32>,
    }
}

wire_struct! {
    pub struct ModelCatalog {
        pub models: Vec<ModelInfo>,
        /// The roles a new agent runs: omp's `modelRoles`, and on omp ≥ 19.6.1 under a default model
        /// preset (`preset`) the preset's roles in their place (a role it unsets is left out).
        pub roles: Vec<RoleBinding>,
        /// The omp model preset new sessions start on (omp ≥ 19.6.1 `modelPreset`, set by
        /// `/modelpreset switch`), when it exists (hosts ≥ 0.10.0).
        pub preset: Option<String>,
        /// This is the last catalog; the host reads a newer one now (only for an ask with `waitMs`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub refreshing: bool,
    }
}

wire_struct! {
    pub struct SessionsParams {
        pub cwd: Option<String>,
        pub limit: Option<u32>,
    }
}

wire_struct! {
    pub struct PastSession {
        pub file: String,
        pub id: String,
        pub title: Option<String>,
        pub cwd: Option<String>,
        pub updated_at: Millis,
        pub messages: Option<u32>,
        /// Currently open in an omp process (resuming would fork it).
        pub live: bool,
        pub agent_id: Option<String>,
    }
}

wire_struct! { pub struct PastSessions { pub sessions: Vec<PastSession> } }

wire_struct! {
    pub struct ResumeParams {
        pub session_file: String,
        pub target: StartTarget,
    }
}

wire_struct! { pub struct SetupApplyParams { pub fixes: Vec<String> } }

wire_struct! {
    pub struct ActivityParams {
        pub before: Option<Millis>,
        pub limit: Option<u32>,
        pub agent_id: Option<String>,
    }
}

wire_struct! {
    pub struct ActivityPage {
        pub events: Vec<ActivityEvent>,
        pub has_more: bool,
    }
}

// ───────────────────────────── ai ─────────────────────────────

/// `timeoutMs` of `ai.complete` / `ai.wait` when absent, and its bounds: how long the host holds one request.
pub const AI_TIMEOUT_DEFAULT_MS: u32 = 20_000;
pub const AI_TIMEOUT_MIN_MS: u32 = 2_000;
pub const AI_TIMEOUT_MAX_MS: u32 = 60_000;

/// How long the host holds one `ai.complete` / `ai.wait` request with this `timeoutMs` (default and clamp
/// applied): clients time the request by it.
pub fn ai_request_ms(timeout_ms: Option<u32>) -> u32 {
    timeout_ms.unwrap_or(AI_TIMEOUT_DEFAULT_MS).clamp(AI_TIMEOUT_MIN_MS, AI_TIMEOUT_MAX_MS)
}

wire_struct! {
    /// One completion from omp's model role on the host (an `omp --mode rpc` worker or `omp --mode json`, no tools).
    pub struct AiCompleteParams {
        /// `branch` | `agentName` | `agentRename` | `agentSummary` | `title` | `commit` | `pr` | `templateName` | `ramble`: logs and the demo only.
        pub task: String,
        pub system: String,
        /// The user message.
        pub prompt: String,
        /// omp model role (default `tiny`), run with the model and thinking level omp has for it.
        pub role: Option<String>,
        /// How long this request may take ([`ai_request_ms`]: default 20 000, clamped to 2 000..=60 000; queue time
        /// counts). Without `callId` the call then ends with `timeout`; with it the request answers `pending`.
        pub timeout_ms: Option<u32>,
        pub cwd: Option<String>,
        /// Lets the call outlive the request (hosts ≥ 0.10.0; older ones ignore it and end the call at `timeoutMs`):
        /// while omp still works on it, the answer is `pending` with its progress, and `ai.wait` waits for more. Its
        /// budget follows omp's activity: it ends after `silenceMs` without any event from omp, or after `capMs` in
        /// all. Chosen by the client, unique per call: 1–64 of `[A-Za-z0-9_-]`. An `ai.complete` repeating the
        /// `callId` of a call the host still has waits for that call.
        pub call_id: Option<String>,
        /// With `callId`: give up after this long without any event from omp. Default 90 000, clamped 10 000..=600 000.
        pub silence_ms: Option<u32>,
        /// With `callId`: give up after this long in all. Default 600 000, clamped 10 000..=1 800 000.
        pub cap_ms: Option<u32>,
    }
}

wire_enum! {
    /// Where a call with a `callId` is.
    pub enum AiPhase {
        /// Waiting for a free slot (3 calls run at once per host).
        Queued,
        /// omp is starting, or clearing a worker's former context.
        Starting,
        /// The prompt is with the model; nothing came back yet.
        Waiting,
        /// The model streams its reasoning.
        Thinking,
        /// The model streams its answer.
        Writing,
    }
}

wire_struct! {
    /// Progress of a call with a `callId` (`pending` answers).
    pub struct AiProgress {
        pub phase: AiPhase,
        /// The role it runs with now (`smol` after a failed attempt with another role).
        pub role: String,
        /// `provider/model` omp runs the role with, once its omp said.
        pub model: Option<String>,
        /// The thinking level omp runs it with (`low`, `max`, …), once its omp said.
        pub thinking: Option<String>,
        /// Since the call started.
        pub elapsed_ms: u32,
        /// Since the last event from omp for the call (or since it started, before omp's first).
        pub idle_ms: u32,
    }
}

wire_struct! {
    pub struct AiCompleteResult {
        /// Final assistant text, thinking stripped, trimmed; empty while `pending`.
        pub text: String,
        pub model: Option<String>,
        pub ms: u32,
        /// The role that answered (`smol` after a fallback). Hosts ≥ 0.10.0.
        pub role: Option<String>,
        /// The call (`callId`) is still running: wait for it with `ai.wait`.
        pub pending: Option<bool>,
        /// With `pending`: where the call is.
        pub progress: Option<AiProgress>,
    }
}

wire_struct! {
    /// Waits for a call started with a `callId`: its answer, its error, or `pending` with its progress after
    /// `timeoutMs` (sooner once its phase, role or model changed and the request has waited 2 s). `not_found` for
    /// a call the host no longer has (ended over a minute ago, the host restarted).
    pub struct AiWaitParams {
        pub call_id: String,
        /// As in `ai.complete`.
        pub timeout_ms: Option<u32>,
    }
}

wire_struct! {
    /// Stops a call started with a `callId`: omp's work on it is cut short and its answer dropped.
    pub struct AiCancelParams {
        pub call_id: String,
    }
}

wire_struct! {
    pub struct AiCancelResult {
        /// A running call was stopped (`false`: none runs under that id).
        pub cancelled: bool,
    }
}

wire_struct! {
    /// Starts the warm omp worker an `ai.complete` with the same `system`, `role` and `cwd` would use, so
    /// its first call finds startup done. Answers at once; hosts older than 0.9.0 answer `unknown_method`.
    pub struct AiPrewarmParams {
        /// As in [`AiCompleteParams`]: logs only.
        pub task: String,
        pub system: String,
        /// omp model role (default `tiny`).
        pub role: Option<String>,
        pub cwd: Option<String>,
    }
}

wire_struct! {
    pub struct AiPrewarmResult {
        /// A worker for these parameters is already idle (`false`: it is starting).
        pub ready: bool,
    }
}

// ───────────────────────────── omp settings ─────────────────────────────

wire_struct! {
    pub struct OmpSettingOption {
        pub value: String,
        pub label: String,
        pub description: Option<String>,
    }
}

wire_struct! {
    /// One omp setting as omp's own schema declares it (`config/all-settings` of the omp build on
    /// the host), with its current value.
    pub struct OmpSetting {
        /// Dotted key, as `omp config get/set` take it (`compaction.enabled`).
        pub id: String,
        /// `string` | `number` | `boolean` | `enum` | `array` | `record`.
        #[serde(rename = "type")]
        pub kind: String,
        /// Current value (omp's global config, else the default); absent when unset with no
        /// default, and always for credentials.
        #[ts(type = "unknown")]
        pub value: Option<serde_json::Value>,
        #[ts(type = "unknown")]
        pub default: Option<serde_json::Value>,
        /// Allowed values of an `enum`.
        pub values: Option<Vec<String>>,
        /// omp `/settings` tab (`model`, `interaction`, `appearance`, …); absent = not in omp's
        /// settings UI (edited in config.yml or with `omp config set`).
        pub tab: Option<String>,
        pub group: Option<String>,
        pub label: Option<String>,
        pub description: Option<String>,
        /// Labelled choices omp's settings UI offers (enum values, or presets of a number/string).
        pub options: Option<Vec<OmpSettingOption>>,
        /// omp computes the choices at runtime (themes, composer shapes): enter the value as text.
        #[serde(default)]
        pub runtime_options: bool,
        /// omp shows it only when this holds (`macOS`, `vimModeEnabled`, …).
        pub condition: Option<String>,
        pub warning: Option<String>,
        /// `json`: edit as JSON.
        pub editor: Option<String>,
        /// A secret (API key, token): its value never leaves the host; `redacted` says one is set.
        #[serde(default)]
        pub credential: bool,
        #[serde(default)]
        pub redacted: bool,
        /// Environment variable that overrides it.
        pub env: Option<String>,
        /// Item schema of an `array`, when omp declares one.
        #[ts(type = "unknown")]
        pub items: Option<serde_json::Value>,
    }
}

wire_struct! {
    pub struct OmpSettings {
        /// omp version the schema was read from.
        pub version: String,
        /// `schema`: omp's full settings schema (labels, tabs, choices); `cli`: only what
        /// `omp config list --json` reports (older omp).
        pub source: String,
        pub settings: Vec<OmpSetting>,
        /// omp's global config file.
        pub config_path: Option<String>,
    }
}

wire_struct! {
    pub struct OmpSettingsParams {
        /// Read the schema again instead of the cached one.
        pub refresh: Option<bool>,
    }
}

wire_struct! {
    pub struct OmpSettingChange {
        pub key: String,
        /// New value; absent / `null` resets the key to omp's default (`omp config reset`).
        #[ts(type = "unknown")]
        pub value: Option<serde_json::Value>,
    }
}

wire_struct! {
    /// `omp.settingsSet`: writes omp's global config through `omp config set|reset`, in order.
    pub struct OmpSettingsSetParams { pub changes: Vec<OmpSettingChange> }
}

wire_struct! {
    /// `omp.settingValues`: current global values of a few omp settings (at most 64 keys), cheaper
    /// than the whole schema in `omp.settings`: what the app needs to behave like omp's own TUI
    /// (e.g. `paste.largeMenuThreshold`).
    pub struct OmpSettingValuesParams {
        pub keys: Vec<String>,
        /// A project folder on the host (hosts ≥ 0.10.0): the values a session started there sees,
        /// its project's `.omp/config.yml` / `.omp/settings.json` over the global config. Absent:
        /// the global values (older hosts answer those whatever is sent).
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// `omp.settingValues`.
    pub struct OmpSettingValues {
        /// Key → current value (global config, else omp's default). Keys omp doesn't know, unset
        /// ones without a default, and credentials are absent.
        #[ts(type = "Record<string, unknown>")]
        pub values: BTreeMap<String, serde_json::Value>,
    }
}

// ───────────────────────────── tool updates ─────────────────────────────

wire_struct! {
    pub struct ToolsUpdateParams {
        /// `omp` | `herdr`; absent = both.
        pub tool: Option<String>,
        /// Only look for a newer version.
        #[serde(default)]
        pub check_only: bool,
    }
}

wire_struct! {
    /// `host.toolsConfig`: the settings to change (at least one).
    pub struct ToolsConfigParams {
        /// Update omp and herdr automatically.
        pub auto: Option<bool>,
        /// Restart idle agents onto a newer omp when they are messaged (`ToolUpdates.restartIdle`,
        /// hosts ≥ 0.10.0; older hosts refuse a call without `auto`).
        pub restart_idle: Option<bool>,
    }
}

// ───────────────────────────── automations ─────────────────────────────

wire_struct! {
    /// An automation on the host: tf-hostd starts an omp agent with `prompt` whenever one of its
    /// `triggers` fires (a schedule tick, a one-time run, a GitHub event, `tf-hostd fire`) and on
    /// Run now, in a fresh worktree of `cwd` (forked from `origin/<default>`), in the
    /// automation's own worktree of it, or in `cwd` itself (`worktreeMode`). Stored in
    /// `~/.teleflock/automations.json`; runs whether or not an app is connected.
    pub struct Automation {
        pub id: String,
        pub name: String,
        /// Off: no trigger starts it, only Run now.
        pub enabled: bool,
        /// 5-field cron expression (minute hour day-of-month month day-of-week) in the host's
        /// local time, e.g. `0 9 * * 1-5`: the cron of its first `schedule` trigger, `""` when it
        /// has none (hosts ≥ 0.10.0; apps before them know only this).
        pub schedule: String,
        /// What starts it by itself (hosts ≥ 0.10.0, which list `AutomationList.triggerKinds`;
        /// older hosts: `schedule` alone). Empty: only Run now.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<AutomationTriggerSpec>>", optional)]
        pub triggers: Vec<AutomationTriggerSpec>,
        /// The repositories its GitHub triggers watch and how the host's last check of each went
        /// (hosts ≥ 0.10.0; computed by `automation.list`, never stored), then the GitLab projects
        /// its GitLab triggers watch (hosts ≥ 0.10.0; `forge: gitlab`).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<GithubWatch>>", optional)]
        pub watches: Vec<GithubWatch>,
        /// Repository (worktree modes) or folder the agent starts in.
        pub cwd: String,
        /// Runs work in a worktree: a fresh one each run (`automation/<slug>-<yyyymmdd-hhmm>`), or
        /// the automation's own (`worktreeMode`); false = in `cwd`.
        pub worktree: bool,
        /// Where runs work (hosts ≥ 0.9.7 always send it; older ones: `worktree` says a fresh
        /// worktree per run or in place).
        pub worktree_mode: Option<AutomationWorktreeMode>,
        /// Its own worktree (hosts ≥ 0.9.7): made when it was saved in `dedicated` mode (made
        /// again by a run that found its folder gone), kept when it switches to another mode or is
        /// deleted, and used again when it switches back.
        pub dedicated: Option<AutomationWorktree>,
        pub prompt: String,
        pub model: Option<String>,
        pub thinking: Option<ThinkingLevel>,
        pub plan: bool,
        /// Model roles and fallback chains for each run's agent only (see `AgentSpec`).
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, String>>", optional)]
        pub role_models: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, Vec<String>>>", optional)]
        pub fallback_chains: BTreeMap<String, Vec<String>>,
        /// Run once when the host comes back after missing scheduled runs (it was off, …).
        pub catch_up: bool,
        /// Decide for me for each run's agent (see `AgentSpec.autoAnswer`); absent = host default.
        pub auto_answer: Option<AutoAnswer>,
        /// herdr session the agents start in.
        pub herdr_session: String,
        pub created_at: Millis,
        pub updated_at: Millis,
        /// Next run of its schedule and one-time triggers; absent while disabled or when none
        /// is ahead.
        pub next_run_at: Option<Millis>,
        pub last_run: Option<AutomationRun>,
    }
}

/// One way an automation starts by itself (`Automation.triggers`, hosts ≥ 0.10.0). An automation
/// combines any number of them; while it is off none of them starts it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export)]
pub enum AutomationTriggerSpec {
    /// Every tick of a 5-field cron in the host's local time (`0 9 * * 1-5`).
    Schedule { cron: String },
    /// Once at `at`. When it has run and no other trigger can start the automation any more, the
    /// automation turns itself off.
    Once { at: Millis },
    /// An event of a GitHub repository. tf-hostd notices it by asking GitHub through `gh` on the
    /// host about once a minute; each matching event starts its own run.
    Github {
        /// `owner/name` (github.com) or `<host>/owner/name` (GitHub Enterprise). A draft may leave
        /// it out: saving fills in the GitHub repository of the automation's folder.
        repo: Option<String>,
        event: GithubEvent,
        /// The actions that start it; empty: every action of `event` the host notices.
        #[serde(default)]
        actions: Vec<GithubAction>,
        /// Every filter must match.
        #[serde(default)]
        filters: Vec<GithubFilter>,
        /// Whose pull requests and issues start it (hosts ≥ 0.10.0): any of these. `writeAccess`:
        /// people GitHub says may push to the repository (its permission check, per author);
        /// the others: authors by their association with it (GitHub's `author_association`, which
        /// says nothing of access: an organization's member may only read the repository, a
        /// collaborator only triage it). The app's new triggers take people with write access.
        /// Empty: anyone's, which on a public repository is anyone on GitHub (triggers saved
        /// without it, or the editor's explicit “Anyone”). Releases take none: only people with
        /// write access publish them.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<GithubAuthor>>", optional)]
        authors: Vec<GithubAuthor>,
    },
    /// An event of a GitLab project (hosts ≥ 0.10.0, which list `gitlab` in
    /// `AutomationList.triggerKinds` while glab is installed on them). tf-hostd notices it by
    /// asking GitLab through `glab` on the host about once a minute; each matching event starts its
    /// own run. A kind of its own: apps before 0.10.0 can't save it as a GitHub trigger.
    Gitlab {
        /// `group/sub/name` on gitlab.com, `<host>/group/sub/name` on a self-managed GitLab (and on
        /// gitlab.com when the top group's name has a dot). A draft may leave it out: saving fills
        /// in the GitLab project of the automation's folder.
        repo: Option<String>,
        /// `pullRequest`: the project's merge requests.
        event: GithubEvent,
        /// As a GitHub trigger's, but for `prereleased` (GitLab has no pre-releases).
        #[serde(default)]
        actions: Vec<GithubAction>,
        /// As a GitHub trigger's, but for a release's `draft` and `prerelease` (GitLab has neither).
        /// `@me` stands for the account glab is signed in with on the host.
        #[serde(default)]
        filters: Vec<GithubFilter>,
        /// Whose merge requests and issues start it: their author's role in the project. The app's
        /// new triggers take developers, maintainers and owners. Empty: anyone's, which on a public
        /// project is anyone with an account on its GitLab. Releases take none: only developers and
        /// up create them.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<GitlabAccess>>", optional)]
        authors: Vec<GitlabAccess>,
    },
    /// `tf-hostd fire <automation> [--text …]` on the host (`AutomationList.fireCommand`):
    /// scripts, CI or alerting, locally or over ssh. The text reaches the agent as data.
    Api {},
}

wire_enum! {
    /// The trigger kinds a host offers (`AutomationList.triggerKinds`).
    pub enum AutomationTriggerKind { Schedule, Once, Github, Gitlab, Api }
}

wire_enum! {
    /// A merge request's or issue's author's role in its GitLab project (`members/all`, so a role
    /// inherited from a group counts): who may start a GitLab trigger's runs (`authors`).
    pub enum GitlabAccess {
        /// Owner (access level 50).
        Owner,
        /// Maintainer (40).
        Maintainer,
        /// Developer (30): pushes to the project.
        Developer,
        /// Reporter (20).
        Reporter,
        /// Guest or Planner (10, 15).
        Guest,
        /// Not a member of the project (or one with minimal access only).
        None,
    }
}

wire_enum! {
    /// What a GitHub trigger listens to. The actions and filter fields each one takes:
    /// - `pullRequest`: opened, edited, closed, reopened, synchronize, readyForReview,
    ///   convertedToDraft, reviewRequested, labeled, unlabeled, assigned, unassigned; author,
    ///   title, body, baseBranch, headBranch, labels, draft, merged, reviewers, assignees.
    /// - `issue`: opened, edited, closed, reopened, labeled, unlabeled, assigned, unassigned;
    ///   author, title, body, labels, assignees.
    /// - `release`: created, published, released, prereleased, edited; author, title (its name),
    ///   body, tag, draft, prerelease.
    pub enum GithubEvent { PullRequest, Issue, Release }
}

wire_enum! {
    /// GitHub's action names (webhook `action`, camelCase): what happened to the item.
    pub enum GithubAction {
        Opened,
        /// Title, body (or a pull request's base branch; a release's name, body or tag) changed.
        Edited,
        Closed,
        Reopened,
        /// New commits on a pull request's head branch.
        Synchronize,
        /// A draft pull request was marked ready for review (one opened ready is `opened` with
        /// `draft` false).
        ReadyForReview,
        ConvertedToDraft,
        /// Someone (a user or a team) was asked to review the pull request.
        ReviewRequested,
        Labeled,
        Unlabeled,
        Assigned,
        Unassigned,
        /// A release (a draft too) appeared.
        Created,
        /// A release was published (or a draft one became public).
        Published,
        /// A published release that is no pre-release (or a pre-release that became one).
        Released,
        /// A published pre-release.
        Prereleased,
    }
}

wire_enum! {
    /// What a GitHub trigger's filter looks at. Logins and labels compare case-insensitively.
    pub enum GithubField {
        /// Who opened it (a release: who published it).
        Author,
        /// A release: its name.
        Title,
        Body,
        BaseBranch,
        HeadBranch,
        Labels,
        /// `true` / `false`.
        Draft,
        /// `true` / `false`.
        Merged,
        /// Users (`login`) and teams (`org/slug`) currently asked to review.
        Reviewers,
        Assignees,
        Tag,
        /// `true` / `false`.
        Prerelease,
    }
}

wire_enum! {
    /// Who may start a GitHub trigger's runs (`authors`): people with write access to the
    /// repository, or authors by their association with it ([`GithubAssociation`]).
    pub enum GithubAuthor {
        /// GitHub says they may push to the repository: its permission `admin`, `maintain` or
        /// `write` (`collaborators/<login>/permission`, grants through teams and the organization
        /// included).
        WriteAccess,
        /// Association: owns the repository.
        Owner,
        /// Association: a member of the organization that owns the repository, whatever their
        /// access to it.
        Member,
        /// Association: invited to collaborate on the repository, with any role (read and triage
        /// too).
        Collaborator,
        /// Association: has committed to the repository before.
        Contributor,
        /// Association: has never committed to the repository before.
        FirstTimeContributor,
        /// Association: has never committed on GitHub before.
        FirstTimer,
        /// Association: a placeholder for an imported user not claimed by an account.
        Mannequin,
        /// Association: none with the repository.
        None,
    }
}

wire_enum! {
    /// A pull request's or issue's author's association with its repository (GitHub's
    /// `author_association`), which a GitHub trigger's association `authors` compare with. It says
    /// nothing of access: write access is GitHub's permission check ([`GithubAuthor::WriteAccess`]).
    pub enum GithubAssociation {
        /// Owns the repository.
        Owner,
        /// A member of the organization that owns the repository.
        Member,
        /// Invited to collaborate on the repository.
        Collaborator,
        /// Has committed to the repository before.
        Contributor,
        /// Has never committed to the repository before.
        FirstTimeContributor,
        /// Has never committed on GitHub before.
        FirstTimer,
        /// A placeholder for an imported user not claimed by an account.
        Mannequin,
        /// No association with the repository.
        None,
    }
}

wire_enum! {
    /// How a filter compares. On a list field (labels, reviewers, assignees) it holds when an
    /// item of the list matches (`notOneOf`: when none is one of the values). `matches` is a
    /// regular expression over the whole value; booleans take `equals` only.
    pub enum GithubOp { Equals, Contains, StartsWith, OneOf, NotOneOf, Matches }
}

wire_struct! {
    pub struct GithubFilter {
        pub field: GithubField,
        pub op: GithubOp,
        /// One value (`oneOf` / `notOneOf`: one or more). `@me` stands for the account gh is
        /// signed in with on the host.
        pub values: Vec<String>,
    }
}

wire_struct! {
    /// One repository an automation's GitHub triggers watch, or one project its GitLab triggers
    /// watch (`Automation.watches`).
    pub struct GithubWatch {
        pub repo: String,
        /// `gitlab` for a GitLab project (hosts ≥ 0.10.0); absent: a GitHub repository.
        pub forge: Option<Forge>,
        /// The host's last successful check of what the automation's triggers there listen to (the
        /// oldest of them).
        pub checked_at: Option<Millis>,
        /// Why the last check of what they listen to failed (gh not signed in, no access to the
        /// repository, issues turned off, …).
        pub error: Option<String>,
        /// Whether the repository is public, as the host last read it (absent: not known yet).
        /// There, a pull request or issue trigger that takes anyone's (`authors` empty) lets anyone
        /// on GitHub start a run. A GitLab project counts as public when it is public or internal
        /// (any account on its GitLab sees it).
        pub public: Option<bool>,
    }
}

wire_struct! {
    /// What started an event run (`AutomationRun.event`): a GitHub or GitLab event, or the text
    /// sent with `tf-hostd fire` or Run now.
    pub struct AutomationEvent {
        /// One line: `#123 Fix the login · ready for review`, `!12 Fix the login · opened` (a
        /// GitLab merge request), `v1.2.0 · published`, or the text's first line.
        pub summary: String,
        pub url: Option<String>,
        pub repo: Option<String>,
        /// `gitlab` for a GitLab event (hosts ≥ 0.10.0); absent: a GitHub one, or a text.
        pub forge: Option<Forge>,
        /// The pull request's, merge request's or issue's number.
        pub number: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<GithubAction>>", optional)]
        pub actions: Vec<GithubAction>,
    }
}

wire_enum! {
    /// Why a run started: a schedule tick, Run now, a missed tick or event run when the host came
    /// back (`catchUp`), a one-time trigger, a GitHub event, `tf-hostd fire` (hosts ≥ 0.10.0 for
    /// those three), a GitLab event (hosts ≥ 0.10.0).
    pub enum AutomationTrigger { Schedule, Manual, CatchUp, Once, Github, Api, Gitlab }
}

wire_enum! { pub enum AutomationRunStatus { Started, Failed, Skipped } }

wire_enum! {
    /// Where an automation's runs work (`Automation.worktreeMode`, hosts ≥ 0.9.7).
    pub enum AutomationWorktreeMode {
        /// A fresh worktree per run (`automation/<slug>-<yyyymmdd-hhmm>` from the default base),
        /// kept after the run.
        PerRun,
        /// Its own worktree (`automation/<slug>` from the default base), made when the automation
        /// is saved in this mode: every run works in it.
        Dedicated,
        /// In `cwd` itself.
        InPlace,
    }
}

wire_enum! {
    /// Why an automation made a worktree (`CleanupWorktree.automationKind`, hosts ≥ 0.9.7).
    pub enum AutomationWorktreeKind {
        /// One run's fresh worktree.
        Run,
        /// The automation's own worktree, which every run works in.
        Dedicated,
    }
}

wire_struct! {
    /// An automation's own worktree (`Automation.dedicated`).
    pub struct AutomationWorktree {
        pub path: String,
        pub branch: String,
        /// Main worktree of its repository.
        pub repo_root: String,
        /// When tf-hostd made it (a run that found its folder gone made it again then).
        pub created_at: Millis,
    }
}

wire_struct! {
    pub struct AutomationRun {
        pub id: String,
        pub automation_id: String,
        pub at: Millis,
        pub trigger: AutomationTrigger,
        pub status: AutomationRunStatus,
        pub agent_id: Option<String>,
        pub workspace_id: Option<String>,
        pub branch: Option<String>,
        pub path: Option<String>,
        /// Where it worked: a fresh worktree, the automation's own or its folder (hosts ≥ 0.9.7;
        /// older ones: a fresh worktree when `branch` is set).
        pub worktree_mode: Option<AutomationWorktreeMode>,
        /// Why it failed or was skipped.
        pub error: Option<String>,
        /// The GitHub event or the text that started it (hosts ≥ 0.10.0).
        pub event: Option<AutomationEvent>,
    }
}

wire_struct! {
    /// What keeps automations running on this host.
    pub struct AutomationScheduler {
        /// `systemd`: a systemd timer brings tf-hostd back after reboots and crashes (Linux with
        /// systemd: root, or lingering users); `launchd`: a launchd agent does (macOS), and
        /// `taskScheduler`: a Task Scheduler task does (Windows), both once the user has logged
        /// in; `daemon`: runs while tf-hostd runs (it starts when a TeleFlock app connects).
        pub kind: String,
        /// The timer, agent or task is installed and active.
        pub persistent: bool,
        /// What is missing and how to fix it (e.g. `loginctl enable-linger`).
        pub note: Option<String>,
        /// The host's local time zone (IANA name, else UTC offset), which schedules use.
        pub timezone: String,
    }
}

wire_struct! {
    pub struct AutomationList {
        /// Automations of the client's herdr session.
        pub automations: Vec<Automation>,
        /// Their recent runs, newest first (≤ 100).
        pub runs: Vec<AutomationRun>,
        pub scheduler: AutomationScheduler,
        /// The worktree modes this host runs automations in (hosts ≥ 0.9.7: all three). Older
        /// hosts know only `worktree` (a fresh worktree per run, or in place): apps offer
        /// `dedicated` only where it is listed.
        pub worktree_modes: Option<Vec<AutomationWorktreeMode>>,
        /// The trigger kinds this host offers (hosts ≥ 0.10.0: schedule, once, github and api;
        /// hosts ≥ 0.10.0 add gitlab while glab is installed on them). Older hosts run automations
        /// on `schedule` alone: apps edit `triggers` only where this is listed.
        pub trigger_kinds: Option<Vec<AutomationTriggerKind>>,
        /// How to fire an automation with an API trigger on this host, ready to append
        /// `<automation id> [--text …]` (`/home/u/.teleflock/bin/tf-hostd fire`, with
        /// `TF_HOSTD_HOME=…` in front for another home and `--relay-port <port>` after it for a
        /// daemon on another relay port).
        pub fire_command: Option<String>,
    }
}

wire_struct! {
    /// `automation.save`: create (no `id`) or replace an automation.
    pub struct AutomationDraft {
        pub id: Option<String>,
        pub name: String,
        pub enabled: bool,
        /// Without `triggers` (apps before 0.10.0): its first schedule trigger (`""`: none), the one
        /// `Automation.schedule` showed them; its other triggers, other schedules included, stay as
        /// saved.
        pub schedule: String,
        /// Its triggers (apps ≥ 0.10.0, to hosts whose `AutomationList.triggerKinds` lists them);
        /// they decide over `schedule`.
        pub triggers: Option<Vec<AutomationTriggerSpec>>,
        pub cwd: String,
        /// Without `worktreeMode` (apps before 0.9.7): true keeps an automation that works in its
        /// own worktree there, else means a fresh worktree per run; false = in place.
        pub worktree: bool,
        /// Where runs work (apps ≥ 0.9.7, to hosts whose `AutomationList.worktreeModes` lists it);
        /// it decides over `worktree`.
        pub worktree_mode: Option<AutomationWorktreeMode>,
        pub prompt: String,
        pub model: Option<String>,
        pub thinking: Option<ThinkingLevel>,
        pub plan: bool,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, String>>", optional)]
        pub role_models: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        #[ts(as = "Option<BTreeMap<String, Vec<String>>>", optional)]
        pub fallback_chains: BTreeMap<String, Vec<String>>,
        pub catch_up: bool,
        pub auto_answer: Option<AutoAnswer>,
    }
}

wire_struct! { pub struct AutomationRef { pub id: String } }

wire_struct! {
    /// `automation.run`: run it now.
    pub struct AutomationRunParams {
        pub id: String,
        /// Context for this run, which reaches the agent as data after the prompt (hosts ≥ 0.10.0;
        /// older ones ignore it).
        pub text: Option<String>,
    }
}

wire_struct! { pub struct SchedulePreviewParams { pub schedule: String } }

wire_struct! {
    pub struct SchedulePreview {
        pub valid: bool,
        pub error: Option<String>,
        /// The next run times (≤ 5).
        pub next: Vec<Millis>,
        /// Plain-English reading, e.g. `At 09:00, Monday through Friday`.
        pub description: Option<String>,
    }
}

// ───────────────────────────── fan-out: best of ─────────────────────────────

wire_struct! {
    /// One variant of a fan-out (`BestOfParams.variants`).
    pub struct BestOfVariant {
        /// Its key (`opus`): the last part of its branch.
        pub key: String,
        /// `fanout/<slug>/<key>`.
        pub branch: String,
        /// Its worktree folder.
        pub path: String,
        /// Its agent, as `worktree.create` started it.
        pub agent_id: Option<String>,
        /// What it runs (`provider/id`, `@role`; absent: the host default), for the judge.
        pub model: Option<String>,
    }
}

wire_struct! {
    /// `fanout.bestOf`: once every variant of a fan-out is done, tf-hostd makes the worktree
    /// `fanout/<slug>/best` from the variants' base and starts a judge agent there that compares
    /// them and brings the best one into its branch.
    pub struct BestOfParams {
        /// The repository the variants were made in.
        pub cwd: String,
        /// The fan-out's name (`fanout/<slug>/…`).
        pub slug: String,
        /// The task every variant got.
        pub task: String,
        /// Their base as sent to `worktree.create` (absent: the default base).
        pub base: Option<String>,
        /// At least two.
        pub variants: Vec<BestOfVariant>,
        /// The variants' worktrees were made trusting the repository (`WorktreeCreateParams.trust`):
        /// the judge's is too.
        #[serde(default)]
        pub trust: bool,
        /// The judge agent: model, thinking, plan, roles, decide for me (kind, name and prompt
        /// are the host's).
        pub judge: AgentSpec,
    }
}

wire_enum! {
    /// Where a best-of is: waiting for its variants, its judge started, failed to start it, or
    /// cancelled before it started.
    pub enum BestOfStatus { Waiting, Started, Failed, Cancelled }
}

wire_struct! {
    /// A best-of of this herdr session (`fanout.bestOfList`).
    pub struct BestOf {
        pub id: String,
        pub cwd: String,
        pub slug: String,
        pub task: String,
        pub base: Option<String>,
        pub variants: Vec<BestOfVariant>,
        pub status: BestOfStatus,
        /// Variants done so far.
        pub done: u32,
        pub created_at: Millis,
        /// When its judge started, failed or it was cancelled.
        pub ended_at: Option<Millis>,
        /// The judge's worktree branch (`fanout/<slug>/best`) and folder, once made.
        pub branch: Option<String>,
        pub path: Option<String>,
        pub agent_id: Option<String>,
        pub workspace_id: Option<String>,
        /// Why it failed.
        pub error: Option<String>,
    }
}

wire_struct! {
    pub struct BestOfList {
        /// Newest first.
        pub items: Vec<BestOf>,
    }
}

wire_struct! { pub struct BestOfRef { pub id: String } }

methods!(HostMethod, "HostMethods", {
    "state.get" => StateGet(Empty) -> HostState;
    "session.open" => SessionOpen(SessionOpenParams) -> SessionSnapshot;
    "session.close" => SessionClose(AgentRef) -> Empty;
    "session.history" => SessionHistory(SessionHistoryParams) -> HistoryPage;
    "session.subagentTranscript" => SubagentTranscript(SubagentRef) -> HistoryPage;
    "session.image" => SessionImage(ImageParams) -> ImageBlob;
    "session.find" => SessionFind(SessionFindParams) -> SessionFindResult;
    "session.artifacts" => SessionArtifactList(AgentRef) -> SessionArtifacts;
    "session.artifact" => SessionArtifactRead(ArtifactParams) -> ArtifactContent;
    "session.writeLocal" => SessionWriteLocal(LocalWriteParams) -> LocalWritten;
    "session.context" => SessionContextXray(AgentRef) -> ContextXray;
    "session.agentChat" => SessionAgentChat(AgentChatParams) -> AgentChatLog;
    // The app shows the session tree (`SessionMeta::tree`) for the next 30 s: it is kept current
    // meanwhile (`FEATURE_TREE_WATCH`). Hosts before 0.10.3 answer `unknown_method` and keep it
    // current anyway.
    "session.watchTree" => SessionWatchTree(AgentRef) -> Empty;
    "session.digest" => SessionDigestGet(AgentRef) -> SessionDigest;
    "session.subagentDigest" => SubagentDigestGet(SubagentRef) -> SubagentDigest;
    // The words a dictation to an agent (or into a folder) is likely to hold (ops/vocabulary.rs,
    // §3.47): hosts before 0.10.0 answer `unknown_method`.
    "session.vocabulary" => SessionVocabulary(VocabularyParams) -> Vocabulary;
    // What a dictation is about: the newest exchange, or a repository in short
    // (ops/dictation_context.rs, §3.47); hosts before 0.10.3 answer `unknown_method`.
    "session.dictationContext" => SessionDictationContext(DictationContextParams) -> DictationContext;

    "agent.prompt" => AgentPrompt(PromptParams) -> Empty;
    "agent.abort" => AgentAbort(AgentRef) -> Empty;
    // Taking the last message back (undo.rs, §3.5 "Undo"); hosts before 0.10.1 answer `unknown_method`.
    "agent.undoMessage" => AgentUndoMessage(UndoMessageParams) -> UndoResult;
    "agent.answer" => AgentAnswer(AnswerParams) -> Empty;
    "agent.setModel" => AgentSetModel(SetModelParams) -> Empty;
    "agent.setThinking" => AgentSetThinking(SetThinkingParams) -> Empty;
    "agent.getRoleModels" => AgentGetRoleModels(AgentRef) -> SessionRoleModels;
    "agent.setRoleModels" => AgentSetRoleModels(SetRoleModelsParams) -> SessionRoleModels;
    "agent.setFast" => AgentSetFast(ToggleParams) -> Empty;
    "agent.setPlan" => AgentSetPlan(ToggleParams) -> Empty;
    "agent.goal" => AgentGoal(GoalParams) -> Empty;
    "agent.compact" => AgentCompact(CompactParams) -> CompactStarted;
    // omp's Esc while it compacts (`OmpInfo.compaction.cancel`); hosts before 0.10.2 answer `unknown_method`.
    "agent.compactCancel" => AgentCompactCancel(AgentRef) -> Empty;
    "agent.rename" => AgentRename(RenameParams) -> Empty;
    "agent.fork" => AgentFork(ForkParams) -> Empty;
    "agent.branch" => AgentBranch(EntryParams) -> Empty;
    "agent.navigate" => AgentNavigate(EntryParams) -> Empty;
    "agent.newSession" => AgentNewSession(AgentRef) -> Empty;
    "agent.handoff" => AgentHandoff(CompactParams) -> CompactStarted;
    "agent.export" => AgentExport(AgentRef) -> ExportResult;
    "agent.btw" => AgentBtw(BtwParams) -> BtwStarted;
    "agent.btwCancel" => AgentBtwCancel(BtwRef) -> Empty;
    "agent.btwHistory" => AgentBtwHistory(AgentRef) -> BtwHistory;
    "agent.btwInject" => AgentBtwInject(BtwInjectParams) -> Empty;
    "agent.slash" => AgentSlash(SlashParams) -> Empty;
    "agent.shell" => AgentShell(ShellParams) -> ShellResult;
    "agent.commands" => AgentCommands(AgentRef) -> CommandList;
    "agent.dequeue" => AgentDequeue(DequeueParams) -> Dequeued;
    "agent.keys" => AgentKeys(KeysParams) -> Empty;
    "agent.subagent" => AgentSubagent(SubagentCmdParams) -> Empty;
    "agent.archive" => AgentArchive(ArchiveParams) -> Empty;
    "agent.connect" => AgentConnect(AgentRef) -> Empty;
    "agent.start" => AgentStart(StartParams) -> Started;
    "agent.stop" => AgentStop(StopParams) -> Empty;
    "agent.renameHandle" => AgentRenameHandle(HandleParams) -> Empty;
    "agent.resume" => AgentResume(AgentRef) -> Started;
    "agent.retry" => AgentRetry(RetryParams) -> RetryResult;
    "agent.autoResumeNow" => AgentAutoResumeNow(AgentRef) -> RetryResult;
    "agent.autoResumeCancel" => AgentAutoResumeCancel(AgentRef) -> Empty;
    // Model access (limit_resume.rs, §3.22): "Use <account> for this session" (omp's `/session pin`), then resume.
    "agent.useAccount" => AgentUseAccount(UseAccountParams) -> RetryResult;
    // Refusal fallback (refusal.rs, §3.22): "Retry with <model>" after a provider refusal.
    "agent.refusalRetry" => AgentRefusalRetry(RefusalRetryParams) -> RetryResult;
    "agent.setAutoAnswer" => AgentSetAutoAnswer(SetAutoAnswerParams) -> Empty;
    "agent.autoAnswerCancel" => AgentAutoAnswerCancel(AutoAnswerRef) -> Empty;
    "agent.autoAnswerPostpone" => AgentAutoAnswerPostpone(AutoAnswerPostponeParams) -> Empty;
    // The TeleFlock Browser (browser.rs, §3.33): the calling app (wire feature `browser`) lends its
    // browser to the agent; hosts before 0.9.0 answer `unknown_method`.
    "agent.browserAttach" => AgentBrowserAttach(BrowserAttachParams) -> BrowserAttached;
    "agent.browserDetach" => AgentBrowserDetach(AgentRef) -> Empty;
    "agent.browserAnswer" => AgentBrowserAnswer(BrowserAnswerHostParams) -> Empty;
    // Secrets for agents (secrets.rs, §3.38): a value stored owner-only on the host for the
    // agent's omp session, never in its transcript; hosts before 0.9.8 answer `unknown_method`.
    "agent.secretSend" => AgentSecretSend(SecretSendParams) -> SecretSent;
    "agent.secrets" => AgentSecrets(AgentRef) -> SecretList;
    "agent.secretDelete" => AgentSecretDelete(SecretRef) -> SecretList;
    // Follow-ups (replies/, §3.42): sent, drafted or dismissed, gone from the agent on every
    // device; hosts before 0.10.0 answer `unknown_method`.
    "agent.followUpsDone" => AgentFollowUpsDone(FollowUpsDoneParams) -> Empty;
    // The user's note on an agent, also a parked one (state/agent_notes.rs, §3.5 "Notes"); hosts
    // before 0.10.2 answer `unknown_method`.
    "agent.setNote" => AgentSetNote(SetNoteParams) -> Empty;

    // Chat tasks (chats.rs, §3.31): the folders TeleFlock made for agents started without one.
    "chat.list" => ChatListReq(Empty) -> ChatFolders;
    "chat.delete" => ChatDelete(ChatDeleteParams) -> ChatDeletion;

    "workspace.create" => WorkspaceCreate(WorkspaceCreateParams) -> WorkspaceRef;
    "workspace.rename" => WorkspaceRename(WorkspaceRenameParams) -> Empty;
    "workspace.close" => WorkspaceClose(WorkspaceCloseParams) -> Empty;
    "tab.rename" => TabRename(TabRenameParams) -> Empty;
    "tab.close" => TabClose(TabRef) -> Empty;
    "pane.close" => PaneClose(PaneRef) -> Empty;
    // Closing the way the user means it (close.rs, §3.5 "Closing"): asks before stopping what runs,
    // never closes a worktree group; hosts before 0.10.0 answer `unknown_method`.
    "pane.closeOrAsk" => PaneCloseOrAsk(CloseParams) -> CloseResult;
    "tab.closeOrAsk" => TabCloseOrAsk(CloseParams) -> CloseResult;
    "workspace.closeOrAsk" => WorkspaceCloseOrAsk(CloseParams) -> CloseResult;
    "worktree.list" => WorktreeListReq(CwdParams) -> WorktreeList;
    "worktree.create" => WorktreeCreate(WorktreeCreateParams) -> WorktreeCreated;
    "worktree.remove" => WorktreeRemove(WorktreeRemoveParams) -> Empty;

    "fs.home" => FsHome(Empty) -> PathResult;
    "fs.list" => FsList(FsListParams) -> FsListing;
    "fs.search" => FsSearch(FsSearchParams) -> FsSearchResult;
    "fs.read" => FsRead(FsReadParams) -> FsReadResult;
    "git.status" => GitStatus(CwdParams) -> GitStatusResult;
    "git.branches" => GitBranches(CwdParams) -> BranchList;
    "git.diff" => GitDiff(GitDiffParams) -> GitDiffResult;
    // A blob's bytes at a revision, in ranges (Review's old side of images, videos, PDFs); hosts
    // before 0.9.1 answer `unknown_method`.
    "git.show" => GitShow(GitShowParams) -> GitShowResult;
    "git.commit" => GitCommit(GitCommitParams) -> GitCommitResult;
    "git.push" => GitPush(CwdParams) -> CommandOutput;
    "gh.prStatus" => GhPrStatus(CwdParams) -> PrStatusResult;
    "gh.prCreate" => GhPrCreate(PrCreateParams) -> PrInfo;
    "gh.prMerge" => GhPrMerge(PrMergeParams) -> Empty;
    // The GitHub CLI's sign-in and git's commit identity (github.rs): Host setup, from any device.
    "gh.authStatus" => GhAuthStatusReq(Empty) -> GhAuthStatus;
    "gh.authStart" => GhAuthStart(GhAuthStartParams) -> AuthFlow;
    // The GitLab CLI's sign-in (forge.rs, §3.41): hosts before 0.10.0 answer `unknown_method`.
    "glab.authStatus" => GlabAuthStatusReq(Empty) -> GlabAuthStatus;
    "glab.authStart" => GlabAuthStart(GlabAuthStartParams) -> AuthFlow;
    "git.identity" => GitIdentityReq(Empty) -> GitIdentity;
    "git.setIdentity" => GitSetIdentity(GitIdentityParams) -> GitIdentity;

    "term.open" => TermOpen(TermOpenParams) -> TermOpened;
    "term.resize" => TermResize(TermResizeParams) -> Empty;
    "term.scroll" => TermScroll(TermScrollParams) -> Empty;
    "term.close" => TermClose(TermRef) -> Empty;

    "host.health" => HostHealthReq(Empty) -> HostHealth;
    "host.usage" => HostUsage(UsageParams) -> UsageReport;
    "host.limits" => HostLimits(LimitsParams) -> AccountLimits;
    "host.models" => HostModels(ModelsParams) -> ModelCatalog;
    "host.sessions" => HostSessions(SessionsParams) -> PastSessions;
    "host.resume" => HostResume(ResumeParams) -> Started;
    // Full-text search over the host's omp session files (ops/search.rs): started, polled, cancelled.
    "search.start" => SearchStart(SearchStartParams) -> SearchPage;
    "search.poll" => SearchPoll(SearchPollParams) -> SearchPage;
    "search.cancel" => SearchCancel(SearchRef) -> Empty;
    "search.read" => SearchRead(SessionReadParams) -> SessionRows;
    // Ranked search over the host's session index (find/index): hosts ≥ 0.10.0.
    "search.query" => SearchQuery(SearchQueryParams) -> SearchResults;
    "host.setup" => HostSetup(Empty) -> SetupStatus;
    "host.setupApply" => HostSetupApply(SetupApplyParams) -> SetupStatus;
    "host.activity" => HostActivity(ActivityParams) -> ActivityPage;
    "host.wrapped" => HostWrapped(WrappedParams) -> WrappedReport;
    "host.toolsUpdate" => HostToolsUpdate(ToolsUpdateParams) -> ToolUpdates;
    "host.toolsConfig" => HostToolsConfig(ToolsConfigParams) -> ToolUpdates;
    "host.autoResume" => HostAutoResume(Empty) -> AutoResumeConfig;
    "host.autoResumeSet" => HostAutoResumeSet(AutoResumeSetParams) -> AutoResumeConfig;
    "host.refusalFallback" => HostRefusalFallback(Empty) -> RefusalFallback;
    "host.refusalFallbackSet" => HostRefusalFallbackSet(RefusalFallbackSetParams) -> RefusalFallback;
    "host.autoAnswerSet" => HostAutoAnswerSet(AutoAnswer) -> AutoAnswer;
    // Decide for me's review items (`HostInfo.decisions`, §3.23 "Review"): reviewed for every
    // device of the session; hosts before 0.9.0 answer `unknown_method`.
    "host.autoAnswerReview" => HostAutoAnswerReview(AutoAnswerReviewParams) -> AutoAnswerReviewed;
    // "Away until <time>" (`HostInfo.away`, §3.23 "Away"): decide for me counts as if no app were
    // connected until then; hosts before 0.10.0 answer `unknown_method`.
    "host.awaySet" => HostAwaySet(AwaySetParams) -> AwayInfo;
    // The herdr server's lifecycle (§3.29, tf-hostd `herdr_health`): start it now, load the
    // installed herdr now (live handoff, else stop + start), per-host settings.
    "host.herdrRestart" => HostHerdrRestart(HerdrRestartParams) -> HerdrHealth;
    "host.herdrLoad" => HostHerdrLoad(Empty) -> HerdrHealth;
    "host.herdrConfig" => HostHerdrConfig(HerdrConfigParams) -> HerdrHealth;
    // TeleFlock's agent tools (`agent_tools/`, §3.37): what omp agents on this host may do through
    // the bridge's `teleflock_*` tools, per group (allow / ask / off); hosts before 0.9.8 answer
    // `unknown_method`.
    "host.agentTools" => HostAgentTools(Empty) -> AgentToolsPolicy;
    "host.agentToolsSet" => HostAgentToolsSet(AgentToolsSetParams) -> AgentToolsPolicy;
    // omp's agent mesh on this host (`mesh.rs`, §3.34): every top-level omp instance and every
    // message between them, once; hosts before 0.9.8 answer `unknown_method`.
    "host.agentMesh" => HostAgentMesh(Empty) -> AgentMeshView;
    // Suggested replies and follow-ups on this host (replies/, §3.42, `HostInfo.replies`): on or
    // off; hosts before 0.10.0 answer `unknown_method`.
    "host.repliesSet" => HostRepliesSet(RepliesSetParams) -> RepliesInfo;
    // Saved app settings (client_settings.rs, §3.50, `HostInfo.clientSettings`): the user's own app
    // settings, one set for computers, one for phones and one for all of them, merged setting by
    // setting; hosts before 0.10.2 answer `unknown_method`, `clientSettingsLeave` ones before 0.10.3.
    "host.clientSettings" => HostClientSettings(ClientSettingsParams) -> ClientSettings;
    "host.clientSettingsPut" => HostClientSettingsPut(ClientSettingsPutParams) -> ClientSettings;
    "host.clientSettingsForget" => HostClientSettingsForget(ClientSettingsForgetParams) -> Empty;
    "host.clientSettingsLeave" => HostClientSettingsLeave(ClientSettingsLeaveParams) -> Empty;

    "omp.settings" => OmpSettingsGet(OmpSettingsParams) -> OmpSettings;
    "omp.settingsSet" => OmpSettingsSet(OmpSettingsSetParams) -> OmpSettings;
    "omp.settingValues" => OmpSettingValuesGet(OmpSettingValuesParams) -> OmpSettingValues;
    // TeleFlock's recommended omp settings (`HostInfo.ompRecommendations`, §3.10, hosts ≥ 0.10.0):
    // set one to TeleFlock's value (written like `omp.settingsSet`), or keep the host's value.
    "omp.recommendApply" => OmpRecommendApply(OmpRecommendRef) -> OmpSettings;
    "omp.recommendDecline" => OmpRecommendDecline(OmpRecommendRef) -> OmpRecommendations;

    "automation.list" => AutomationListReq(Empty) -> AutomationList;
    "automation.save" => AutomationSave(AutomationDraft) -> Automation;
    "automation.delete" => AutomationDelete(AutomationRef) -> Empty;
    "automation.run" => AutomationRunNow(AutomationRunParams) -> AutomationRun;
    "automation.preview" => AutomationPreview(SchedulePreviewParams) -> SchedulePreview;

    // Best of a fan-out (bestof.rs, hosts ≥ 0.10.0): a judge agent once every variant is done.
    "fanout.bestOf" => FanoutBestOf(BestOfParams) -> BestOf;
    "fanout.bestOfList" => FanoutBestOfList(Empty) -> BestOfList;
    "fanout.bestOfCancel" => FanoutBestOfCancel(BestOfRef) -> BestOf;

    // Pull request review (ops/pulls, §3.40, hosts ≥ 0.10.0): the sets of pull requests agents
    // presented, read through gh on the host; the user's review, the message to the agent, merges.
    "pulls.list" => PullsList(Empty) -> PullSetList;
    "pulls.get" => PullsGet(PullSetGetParams) -> PullSetView;
    "pulls.diff" => PullsDiff(PullDiffParams) -> PullDiff;
    // A picture a description names (hosts ≥ 0.10.1; before: `unknown_method`).
    "pulls.image" => PullsImage(PullImageParams) -> ImageBlob;
    "pulls.update" => PullsUpdate(PullSetUpdateParams) -> PullSet;
    "pulls.send" => PullsSend(PullSendParams) -> PullSendResult;
    "pulls.merge" => PullsMerge(PullMergeParams) -> PullMergeResult;

    // Collision radar (radar/, §3.44, hosts ≥ 0.10.0): the worktrees of this session's running,
    // waiting and Review agents with their changed files and lines (`HostInfo.radar.rev` says when
    // it moved), a pair ignored for every device, the host's ignore list.
    "radar.get" => RadarGet(Empty) -> RadarIndex;
    "radar.ignore" => RadarIgnore(RadarIgnoreParams) -> Empty;
    "radar.settings" => RadarSettings(RadarSettingsParams) -> Empty;

    // PR feedback finds its agent (prfeedback/, §3.46, hosts ≥ 0.10.0): the host's switch and each
    // repository's settings; outside feedback on agents' pull requests sent to the agent (a parked
    // one resumes with it), taken into the composer, dismissed; auto-send paused per pull request.
    "prFeedback.config" => PrFeedbackConfigReq(Empty) -> PrFeedbackConfig;
    "prFeedback.configSet" => PrFeedbackConfigSet(PrFeedbackConfigSetParams) -> PrFeedbackConfig;
    "prFeedback.send" => PrFeedbackSend(PrFeedbackSendParams) -> PrFeedbackSendResult;
    "prFeedback.edit" => PrFeedbackEdit(PrFeedbackItemsParams) -> PrFeedbackEdited;
    "prFeedback.dismiss" => PrFeedbackDismiss(PrFeedbackItemsParams) -> Empty;
    "prFeedback.pause" => PrFeedbackPause(PrFeedbackPauseParams) -> Empty;

    // Issue and pull request references (ops/refs, §3.45, hosts ≥ 0.10.0): `#12` / `!7` resolved
    // against the forge of a checkout's remote, its open issues and pull or merge requests for the
    // `#` picker, an issue's text and comments for a task; through gh or glab on the host.
    "forge.refs" => ForgeRefs(ForgeRefsParams) -> ForgeRefsResult;
    "forge.items" => ForgeItems(ForgeItemsParams) -> ForgeItemsResult;
    "forge.issue" => ForgeIssueGet(ForgeIssueParams) -> ForgeIssue;

    // Suggest work (ops/suggest, §3.49, hosts ≥ 0.10.0): a bounded, read-only scan of a repository
    // on request (TODO clusters, issues for agents, the user's red pull requests, the default
    // branch's failing checks), ranked, each with a drafted task and its sources.
    "suggest.work" => SuggestWork(SuggestWorkParams) -> WorkSuggestions;
    // A file a suggestion quotes, from the checkout's working tree (a file chip's peek in place).
    "suggest.peek" => SuggestPeek(SuggestPeekParams) -> FsReadResult;

    // Cleanup page (cleanup.rs): linked worktrees with their pull requests, sizes and agents; omp's storage gc.
    "cleanup.worktrees" => CleanupWorktrees(CleanupScanParams) -> CleanupReport;
    "cleanup.remove" => CleanupRemove(CleanupRemoveParams) -> Empty;
    // A group's "Delete all" (hosts ≥ 0.10.0, `CleanupReport.deleteAll`): what deleting each worktree loses, asked now.
    "cleanup.plan" => CleanupPlanReq(CleanupPlanParams) -> CleanupPlan;
    // Rebuildable folders (hosts ≥ 0.10.0, rows with `rebuildable`): what a prune deletes, asked
    // now; the prune as confirmed, one run per host, followed with `cleanup.pruneStatus`; Stop
    // (`cleanup.pruneCancel`, answered once the run stopped or after `waitMs`); what a stopped or
    // interrupted prune left set aside, removed (`cleanup.pruneLeftovers`).
    "cleanup.prunePlan" => CleanupPrunePlanReq(CleanupPrunePlanParams) -> CleanupPrunePlan;
    "cleanup.prune" => CleanupPruneReq(CleanupPruneParams) -> CleanupPruneStatus;
    "cleanup.pruneStatus" => CleanupPruneStatusReq(CleanupPruneStatusParams) -> CleanupPruneStatus;
    "cleanup.pruneCancel" => CleanupPruneCancel(CleanupPruneStatusParams) -> CleanupPruneStatus;
    "cleanup.pruneLeftovers" => CleanupPruneLeftovers(CleanupPruneLeftoversParams) -> CleanupPruneStatus;
    "cleanup.storage" => CleanupStorageReq(CleanupStorageParams) -> CleanupStorage;
    "cleanup.storageRun" => CleanupStorageRun(CleanupStorageRunParams) -> CleanupStorage;
    // Idle shells (cleanup.rs; `HostInfo.idleShells` lists them): the host's settings, closing some.
    "cleanup.idleShellsSet" => CleanupIdleShellsSet(IdleShellsSetParams) -> IdleShells;
    "cleanup.idleShellsClose" => CleanupIdleShellsClose(IdleShellsCloseParams) -> IdleShellsCloseResult;

    // Background jobs of an omp session (jobs.rs; bridge ≥ 2.1.0 with `caps.jobs`).
    "jobs.list" => JobsList(JobsListParams) -> JobsView;
    "jobs.cancel" => JobsCancel(JobCancelParams) -> JobsView;

    // Processes omp's daemon broker supervises on the host (jobs.rs, `omp ps`).
    "services.list" => ServicesList(ServicesListParams) -> ServiceList;
    "services.logs" => ServicesLogs(ServiceLogsParams) -> ServiceLogs;
    "services.stop" => ServicesStop(ServiceRef) -> Service;
    "services.kill" => ServicesKill(ServiceRef) -> Service;
    "services.restart" => ServicesRestart(ServiceRef) -> Service;

    "ai.complete" => AiComplete(AiCompleteParams) -> AiCompleteResult;
    "ai.wait" => AiWait(AiWaitParams) -> AiCompleteResult;
    "ai.cancel" => AiCancel(AiCancelParams) -> AiCancelResult;
    "ai.prewarm" => AiPrewarm(AiPrewarmParams) -> AiPrewarmResult;

    "upload.begin" => UploadBegin(UploadBeginParams) -> UploadBegun;
    "upload.chunk" => UploadChunk(UploadChunkParams) -> UploadProgress;
    "upload.status" => UploadStatus(UploadRef) -> UploadProgress;
    "upload.finish" => UploadFinish(UploadFinishParams) -> UploadFinished;
    "upload.cancel" => UploadCancel(UploadRef) -> Empty;

    // Moving an agent to another host (moves.rs): preflights, source and target jobs, the relay.
    "move.check" => MoveCheckReq(MoveCheckParams) -> MoveCheck;
    "move.probe" => MoveProbeReq(MoveProbeParams) -> MoveProbe;
    "move.start" => MoveStart(MoveStartParams) -> MoveStatus;
    "move.status" => MoveStatusReq(MoveRef) -> MoveStatus;
    "move.read" => MoveRead(MoveReadParams) -> MoveChunk;
    "move.receive" => MoveReceive(MoveReceiveParams) -> MoveStatus;
    "move.finish" => MoveFinish(MoveFinishParams) -> MoveStatus;
    "move.abort" => MoveAbort(MoveRef) -> MoveStatus;

    // Sign-ins run on the host (accounts.rs): shared by accounts.link and mcp.authStart.
    "auth.list" => AuthList(Empty) -> AuthFlowList;
    "auth.wait" => AuthWait(AuthWaitParams) -> AuthFlow;
    "auth.submit" => AuthSubmit(AuthSubmitParams) -> AuthFlow;
    "auth.cancel" => AuthCancel(AuthFlowRef) -> Empty;

    // omp subscription accounts and keys (accounts.rs).
    "accounts.list" => AccountsList(AccountsListParams) -> AccountsSnapshot;
    "accounts.link" => AccountsLink(AccountLinkParams) -> AuthFlow;
    "accounts.unlink" => AccountsUnlink(AccountUnlinkParams) -> AccountsSnapshot;
    "accounts.prefer" => AccountsPrefer(AccountPreferParams) -> AccountsSnapshot;

    // omp's MCP servers (mcp.rs): list with status, edit, switch, test, sign in, reload sessions.
    "mcp.list" => McpListReq(McpListParams) -> McpList;
    "mcp.save" => McpSave(McpSaveParams) -> McpChanged;
    "mcp.remove" => McpRemove(McpServerRef) -> McpChanged;
    "mcp.setEnabled" => McpSetEnabled(McpEnableParams) -> McpChanged;
    "mcp.test" => McpTest(McpTestParams) -> McpTestResult;
    "mcp.reload" => McpReloadReq(McpReloadParams) -> McpReload;
    "mcp.reloadSession" => McpReloadSession(McpSessionReloadParams) -> McpSessionReload;
    "mcp.authStart" => McpAuthStart(McpServerRef) -> AuthFlow;
    "mcp.signOut" => McpSignOut(McpServerRef) -> McpChanged;
    // The MCP Registry's servers from the host's copy (hosts ≥ 0.10.0): search, filters, pages.
    "mcp.catalog" => McpCatalogReq(McpCatalogParams) -> McpCatalog;

    // omp's skills and plugins (plugins.rs): installed and registry skills, packages and
    // marketplace plugins, catalogs, installs and switches, reload of running sessions.
    "skills.list" => SkillsListReq(SkillsListParams) -> SkillList;
    "skills.search" => SkillsSearch(SkillSearchParams) -> SkillSearchResult;
    "skills.install" => SkillsInstall(SkillInstallParams) -> SkillsChanged;
    "skills.update" => SkillsUpdate(SkillUpdateParams) -> SkillsChanged;
    "skills.remove" => SkillsRemove(SkillRemoveParams) -> SkillsChanged;
    "skills.setEnabled" => SkillsSetEnabled(SkillEnableParams) -> SkillsChanged;
    // Skills from an uploaded `.zip` / `.skill` (hosts ≥ 0.10.0): read it, unpack chosen skills as
    // plain folders in omp's skill folders, delete such a folder again.
    "skills.inspectArchive" => SkillsInspectArchive(SkillArchiveParams) -> SkillArchive;
    "skills.installArchive" => SkillsInstallArchive(SkillArchiveInstallParams) -> SkillsChanged;
    "skills.removeUploaded" => SkillsRemoveUploaded(SkillRemoveUploadedParams) -> SkillsChanged;
    "plugins.list" => PluginsListReq(PluginsListParams) -> PluginList;
    "plugins.discover" => PluginsDiscover(PluginDiscoverParams) -> PluginCatalog;
    "plugins.install" => PluginsInstall(PluginInstallParams) -> PluginsChanged;
    "plugins.remove" => PluginsRemove(PluginRef) -> PluginsChanged;
    "plugins.setEnabled" => PluginsSetEnabled(PluginEnableParams) -> PluginsChanged;
    "plugins.upgrade" => PluginsUpgrade(PluginUpgradeParams) -> PluginsChanged;
    "plugins.marketplaceAdd" => PluginsMarketplaceAdd(MarketplaceAddParams) -> PluginsChanged;
    "plugins.marketplaceRemove" => PluginsMarketplaceRemove(MarketplaceRefParams) -> PluginsChanged;
    "plugins.marketplaceUpdate" => PluginsMarketplaceUpdate(MarketplaceRefParams) -> PluginsChanged;
    "plugins.reload" => PluginsReload(McpReloadParams) -> McpReload;
    // omp's rules (rules.rs, hosts ≥ 0.10.0): every rule a session loads with its source, the
    // files of omp's user and project rules folders written with a content-hash check, switches.
    "rules.list" => RulesListReq(RulesListParams) -> RuleList;
    "rules.save" => RulesSave(RuleSaveParams) -> RulesChanged;
    "rules.remove" => RulesRemove(RuleRemoveParams) -> RulesChanged;
    "rules.setEnabled" => RulesSetEnabled(RuleEnableParams) -> RulesChanged;
    "rules.setBuiltin" => RulesSetBuiltin(RuleBuiltinParams) -> RulesChanged;

    // "Make this host like that one" (hostsync.rs): omp settings, roles, MCP servers, sealed secrets.
    "hostSync.export" => HostSyncExport(Empty) -> SyncProfile;
    "hostSync.plan" => HostSyncPlan(SyncPlanParams) -> SyncPlan;
    "hostSync.keyBegin" => HostSyncKeyBegin(Empty) -> SyncKey;
    "hostSync.seal" => HostSyncSeal(SyncSealParams) -> SyncSealed;
    "hostSync.apply" => HostSyncApply(SyncApplyParams) -> SyncApplied;

    // Notifications that find you (notify.rs): routing policy, connected devices, push channels.
    "notify.config" => NotifyConfigGet(Empty) -> NotifyConfig;
    "notify.setPolicy" => NotifySetPolicy(NotifyPolicy) -> NotifyConfig;
    "notify.saveChannel" => NotifySaveChannel(PushChannelSave) -> NotifyConfig;
    "notify.removeChannel" => NotifyRemoveChannel(PushChannelRef) -> NotifyConfig;
    "notify.test" => NotifyTest(NotifyTestParams) -> NotifyTestResult;
});

// ───────────────────────────── app methods ─────────────────────────────

wire_struct! { pub struct HostRef { pub host_id: String } }

wire_struct! {
    pub struct TrustKeyParams {
        pub host_id: String,
        /// Must equal the `ConnStatus.hostKey.fingerprint` being confirmed.
        pub fingerprint: String,
    }
}

wire_struct! {
    /// `hosts.save` / `hosts.test` params: the profile plus write-only sign-in secrets.
    pub struct HostSaveParams {
        #[serde(flatten)]
        pub profile: HostProfile,
        /// `hosts.save`: changes to the host's saved secrets ([`HostSecrets`] has the rules).
        /// `hosts.test`: secrets to try instead of the saved ones of the same host id.
        pub secrets: Option<HostSecrets>,
    }
}

wire_struct! {
    /// `hosts.secretStatus`: which sign-in secrets are saved for a host (never the secrets).
    pub struct SecretStatus {
        pub password: bool,
        pub private_key: bool,
        pub passphrase: bool,
    }
}

wire_struct! {
    pub struct HostsListResult {
        pub profiles: Vec<HostProfile>,
        pub statuses: Vec<HostStatusEntry>,
    }
}

wire_struct! { pub struct WslDistrosResult { pub distros: Vec<WslDistro> } }

wire_struct! {
    pub struct TunnelOpenParams {
        pub host_id: String,
        pub port: u16,
        /// Remote host to connect to from the agent host (default `127.0.0.1`): only its loopback,
        /// `127.0.0.1`, `::1` (a dev server listening on IPv6 loopback only, `DevServer::ipv6_ports`)
        /// or `localhost` (either may answer it).
        pub remote_host: Option<String>,
        /// Listen on exactly this port of the device's loopback (`127.0.0.1`, and `[::1]` when
        /// free) instead of a free one: an OAuth redirect to `http://localhost:<port>/…` opened in
        /// the device's browser then reaches the callback server of the same port on the host.
        /// Taken → `port_in_use`. Absent: any free port.
        pub local_port: Option<u16>,
    }
}

wire_struct! { pub struct TunnelRef { pub tunnel_id: String } }

wire_struct! { pub struct TunnelListResult { pub tunnels: Vec<TunnelInfo> } }

wire_struct! { pub struct UrlParams { pub url: String } }

wire_struct! {
    /// `app.notifyRead`: the user acted on the host's (or one agent's) notifications in the
    /// app (opened the agent, read the list, opened a presented document). Unread ones become
    /// read (`AppEvent::NotifyDone`) and their OS notifications are retracted, except needs-you
    /// ones whose request is still pending: those stay until the request is resolved. Opening an
    /// agent (`agent_id` without `ids`) leaves its presented documents unread: one is read when
    /// its document is opened (`ids`), or with the host's whole list.
    pub struct NotifyReadParams {
        pub host_id: String,
        /// Only this agent's notifications (default: every notification of the host).
        pub agent_id: Option<String>,
        /// Only these notifications (the ones of a presented document the user opened).
        pub ids: Option<Vec<String>>,
    }
}

wire_struct! {
    pub struct AppInfo {
        pub version: String,
        /// `windows` | `android` | `linux` | `web`.
        pub platform: String,
        /// tf-hostd version embedded in this build (deployed to hosts).
        pub hostd_version: String,
        pub data_dir: String,
        pub capabilities: AppCapabilities,
    }
}

methods!(AppMethod, "AppMethods", {
    "app.info" => AppInfoReq(Empty) -> AppInfo;
    "app.openExternal" => AppOpenExternal(UrlParams) -> Empty;
    "app.notifyTest" => AppNotifyTest(Empty) -> Empty;
    "app.notifyRead" => AppNotifyRead(NotifyReadParams) -> Empty;
    // What the UI sees of the user; the app core reports the device's presence to its hosts.
    "app.presence" => AppPresence(UiPresence) -> Empty;
    // This device's power source (then `AppEvent::Power`); `unsupported` where the core can't
    // read it (the devserver, the Android app): the page asks its browser.
    "app.power" => AppPowerReq(Empty) -> PowerState;
    // Self-update: handled by the Tauri shell (src-tauri/src/update), `unsupported` elsewhere.
    "app.updateStatus" => AppUpdateStatus(Empty) -> UpdateStatus;
    "app.updateCheck" => AppUpdateCheck(UpdateCheckParams) -> UpdateStatus;
    "app.updateInstall" => AppUpdateInstall(Empty) -> UpdateStatus;
    // On-device dictation (tf-client dictation.rs, feature `voice`): the desktop app and lab
    // devservers; `unsupported` elsewhere (Android: its system speech recognizer).
    "dictation.models" => DictationModels(Empty) -> DictationState;
    "dictation.install" => DictationInstall(DictationModelRef) -> DictationState;
    "dictation.cancelInstall" => DictationCancelInstall(DictationModelRef) -> DictationState;
    "dictation.remove" => DictationRemove(DictationModelRef) -> DictationState;
    "dictation.select" => DictationSelect(DictationSelectParams) -> DictationState;
    "dictation.setLanguage" => DictationSetLanguage(DictationLanguageParams) -> DictationState;
    "dictation.microphones" => DictationMicrophonesReq(Empty) -> DictationMicrophones;
    "dictation.setMicrophone" => DictationSetMicrophone(DictationMicrophoneParams) -> DictationState;
    // What keeps the microphone from the app, read without prompting: the system's privacy
    // setting (the app core), and in the desktop app whether its settings page opens here and
    // whether its window remembers a Block (the Tauri shell completes the answer). The shell
    // answers the two that act; elsewhere they are `unsupported`.
    "dictation.microphoneAccess" => DictationMicrophoneAccessReq(Empty) -> DictationMicrophoneAccess;
    "dictation.openMicrophoneSettings" => DictationOpenMicrophoneSettings(Empty) -> Empty;
    "dictation.allowWindowMicrophone" => DictationAllowWindowMicrophone(Empty) -> Empty;
    // A live session: its events are `AppEvent::DictationSession`; one runs at a time (a start
    // finishes the one running). Stop finishes the utterance being spoken, cancel drops it; both
    // answer at once and are no-ops for a session that already ended.
    "dictation.start" => DictationStart(DictationStartParams) -> Empty;
    "dictation.stop" => DictationStop(DictationSessionRef) -> Empty;
    "dictation.cancel" => DictationCancel(DictationSessionRef) -> Empty;
    "hosts.list" => HostsList(Empty) -> HostsListResult;
    "hosts.save" => HostsSave(HostSaveParams) -> HostProfile;
    "hosts.remove" => HostsRemove(HostRef) -> Empty;
    "hosts.connect" => HostsConnect(HostRef) -> Empty;
    "hosts.disconnect" => HostsDisconnect(HostRef) -> Empty;
    "hosts.test" => HostsTest(HostSaveParams) -> DiagReport;
    "hosts.trustKey" => HostsTrustKey(TrustKeyParams) -> Empty;
    "hosts.secretStatus" => HostsSecretStatus(HostRef) -> SecretStatus;
    "wsl.distros" => WslDistros(Empty) -> WslDistrosResult;
    "settings.get" => SettingsGet(Empty) -> Settings;
    "settings.set" => SettingsSet(Settings) -> Settings;
    // Tailscale in TeleFlock (tf-client tailnet.rs): the Android app's own Tailscale node;
    // `unsupported` without `AppCapabilities.tailnet`.
    "tailnet.status" => TailnetStatusReq(Empty) -> TailnetStatus;
    "tailnet.signIn" => TailnetSignIn(TailnetSignInParams) -> TailnetStatus;
    "tailnet.signOut" => TailnetSignOut(Empty) -> TailnetStatus;
    "tailnet.setDeviceName" => TailnetSetDeviceName(TailnetDeviceNameParams) -> TailnetStatus;
    "tunnel.open" => TunnelOpen(TunnelOpenParams) -> TunnelInfo;
    "tunnel.close" => TunnelClose(TunnelRef) -> Empty;
    "tunnel.list" => TunnelList(Empty) -> TunnelListResult;
    // Host-to-host forwarding (forward.rs), relayed and saved by this app core.
    "forward.list" => ForwardListReq(Empty) -> ForwardList;
    "forward.save" => ForwardSave(ForwardSaveParams) -> ForwardList;
    "forward.remove" => ForwardRemove(ForwardRemoveParams) -> ForwardList;
    "forward.stop" => ForwardStop(ForwardStopParams) -> ForwardList;
    // The TeleFlock Browser (browser.rs, §5.2): this device's browser, run by this app core.
    "browser.status" => BrowserStatusReq(Empty) -> BrowserStatus;
    "browser.start" => BrowserStart(BrowserStartParams) -> BrowserStatus;
    "browser.stop" => BrowserStop(Empty) -> BrowserStatus;
    "browser.attach" => BrowserAttach(BrowserAgentParams) -> BrowserStatus;
    "browser.detach" => BrowserDetach(BrowserAgentParams) -> BrowserStatus;
    "browser.answer" => BrowserAnswer(BrowserAnswerParams) -> BrowserStatus;
    "browser.config" => BrowserConfigReq(Empty) -> BrowserConfig;
    "browser.configSet" => BrowserConfigSet(BrowserConfigSetParams) -> BrowserConfig;
    // TeleFlock's own browser (Chrome for Testing): progress in `BrowserStatus.install`; `start`
    // chooses it and starts the browser once it is there. Cancel stops a download (nothing kept).
    "browser.installEngine" => BrowserInstallEngine(BrowserInstallParams) -> BrowserStatus;
    "browser.cancelInstall" => BrowserCancelInstall(Empty) -> BrowserStatus;
    "browser.clearData" => BrowserClearData(BrowserClearParams) -> BrowserStatus;
    "browser.stageFile" => BrowserStageFile(BrowserStageParams) -> BrowserStaged;
    "browser.revealDownload" => BrowserRevealDownload(BrowserRevealParams) -> Empty;
    // Shows the persistent profile's folder (`BrowserStatus::profile_dir`) in the file manager.
    "browser.revealProfile" => BrowserRevealProfile(Empty) -> Empty;
    // Tabs and their owners: the user takes an agent's tab over, hands it back, or lends one; a
    // tab no agent opened can be locked to its page for agents (`BrowserStatus::locked_tabs`).
    "browser.takeOver" => BrowserTakeOver(BrowserTabParams) -> BrowserStatus;
    "browser.handBack" => BrowserHandBack(BrowserTabParams) -> BrowserStatus;
    "browser.lendTab" => BrowserLendTab(BrowserLendParams) -> BrowserStatus;
    "browser.lockTab" => BrowserLockTab(BrowserLockParams) -> BrowserStatus;
    // Extensions (0.10.0): the profile's, and Chrome Web Store extensions TeleFlock adds itself
    // (inspected first: what it is and what it may do); the toolbar button of one for a tab.
    "browser.extensions" => BrowserExtensionsReq(Empty) -> BrowserExtensions;
    "browser.extensionInspect" => BrowserExtensionInspect(BrowserExtensionSourceParams) -> BrowserExtensionOffer;
    // Adds exactly the package the user approved (id, version, hash of the inspection's offer).
    "browser.extensionAdd" => BrowserExtensionAdd(BrowserExtensionAddParams) -> BrowserExtensions;
    "browser.extensionRemove" => BrowserExtensionRemove(BrowserExtensionRef) -> BrowserExtensions;
    // An update that wants more access is held: the user keeps the version they approved.
    "browser.extensionKeep" => BrowserExtensionKeep(BrowserExtensionRef) -> BrowserExtensions;
    "browser.extensionAction" => BrowserExtensionAction(BrowserExtensionActionParams) -> Empty;
    // Session recording (recording.rs): this device records its own browser tabs, voice and the
    // UI's event log, and keeps them in its data dir until the user sends one.
    "recording.start" => RecordingStart(RecordingStartParams) -> RecordingInfo;
    "recording.append" => RecordingAppend(RecordingAppendParams) -> RecordingAppended;
    "recording.pause" => RecordingPause(RecordingRef) -> RecordingInfo;
    "recording.resume" => RecordingResume(RecordingRef) -> RecordingInfo;
    // State `processing`: the video and the transcription follow (AppEvent::Recordings).
    "recording.stop" => RecordingStop(RecordingRef) -> RecordingInfo;
    "recording.list" => RecordingListReq(Empty) -> RecordingList;
    "recording.get" => RecordingGet(RecordingRef) -> RecordingDetail;
    "recording.frame" => RecordingFrameReq(RecordingFrameParams) -> RecordingBytes;
    "recording.read" => RecordingRead(RecordingReadParams) -> RecordingBytes;
    "recording.update" => RecordingUpdate(RecordingUpdateParams) -> RecordingInfo;
    "recording.render" => RecordingRender(RecordingRenderParams) -> RecordingBundle;
    // The upload of a render ended: its folder goes.
    "recording.release" => RecordingRelease(RecordingReleaseParams) -> Empty;
    "recording.transcribe" => RecordingTranscribe(RecordingRef) -> RecordingInfo;
    "recording.delete" => RecordingDelete(RecordingRef) -> RecordingList;
});

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes `HostMethods.ts`, `AppMethods.ts` and `index.ts` next to the ts-rs output.
    /// Run through `scripts/gen-proto-ts.sh`.
    #[test]
    fn export_bindings_method_maps() {
        let Ok(dir) = std::env::var("TS_RS_EXPORT_DIR") else { return };
        let cfg = ts_rs::Config::from_env();
        let dir = std::path::Path::new(&dir);
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("HostMethods.ts"), HostMethod::ts_interface(&cfg)).unwrap();
        std::fs::write(dir.join("AppMethods.ts"), AppMethod::ts_interface(&cfg)).unwrap();
    }

    #[test]
    fn parse_roundtrip() {
        let req = HostMethod::parse("agent.prompt", serde_json::json!({
            "agentId": "term_1", "text": "hi", "images": [], "delivery": "followUp"
        }))
        .unwrap();
        assert_eq!(req.name(), "agent.prompt");
        let HostMethod::AgentPrompt(p) = req else { panic!() };
        assert_eq!(p.delivery, Delivery::FollowUp);
        assert_eq!(HostMethod::parse("nope", serde_json::Value::Null).unwrap_err().code, "unknown_method");
        assert_eq!(
            HostMethod::parse("agent.abort", serde_json::json!({})).unwrap_err().code,
            "invalid_params"
        );
    }

    /// What apps and hosts before 0.9.7 send still parses, as what they meant: a draft without
    /// `worktreeMode` (hostd keeps a `dedicated` automation there), an automation and its runs
    /// without the new fields, a list without `worktreeModes` (no `dedicated` offered).
    #[test]
    fn automations_before_worktree_modes_parse() {
        let draft: AutomationDraft = serde_json::from_value(serde_json::json!({
            "name": "n", "enabled": true, "schedule": "0 3 * * *", "cwd": "/r", "worktree": true, "prompt": "p", "plan": false, "catchUp": false
        }))
        .unwrap();
        assert!(draft.worktree && draft.worktree_mode.is_none());
        let list: AutomationList = serde_json::from_value(serde_json::json!({
            "automations": [{ "id": "au1", "name": "n", "enabled": true, "schedule": "0 3 * * *", "cwd": "/r", "worktree": true, "prompt": "p", "plan": false, "catchUp": false, "herdrSession": "s", "createdAt": 1, "updatedAt": 2 }],
            "runs": [{ "id": "ar1", "automationId": "au1", "at": 3, "trigger": "manual", "status": "started", "branch": "automation/n-20261128-0300", "path": "/w" }],
            "scheduler": { "kind": "daemon", "persistent": false, "timezone": "UTC" }
        }))
        .unwrap();
        assert!(list.worktree_modes.is_none() && list.automations[0].worktree_mode.is_none() && list.automations[0].dedicated.is_none());
        assert!(list.runs[0].worktree_mode.is_none());

        let own = AutomationWorktree { path: "/w/automation-n".into(), branch: "automation/n".into(), repo_root: "/r".into(), created_at: 5 };
        let a = Automation { worktree_mode: Some(AutomationWorktreeMode::Dedicated), dedicated: Some(own), ..list.automations[0].clone() };
        let v = serde_json::to_value(&a).unwrap();
        assert_eq!((v["worktreeMode"].as_str(), v["dedicated"]["repoRoot"].as_str(), v["worktree"].as_bool()), (Some("dedicated"), Some("/r"), Some(true)));
        assert_eq!(serde_json::from_value::<Automation>(v).unwrap(), a);
        assert_eq!(serde_json::to_value(AutomationWorktreeMode::PerRun).unwrap(), "perRun");
        assert_eq!(serde_json::to_value(AutomationWorktreeMode::InPlace).unwrap(), "inPlace");
        assert_eq!(serde_json::to_value(AutomationWorktreeKind::Run).unwrap(), "run");
    }

    /// Triggers on the wire: tagged by `kind`; a draft from an app before 0.10.0 has none (its
    /// `schedule` is its schedule trigger); runs and lists from older hosts lack the new fields.
    #[test]
    fn automation_triggers_parse() {
        let draft: AutomationDraft = serde_json::from_value(serde_json::json!({
            "name": "n", "enabled": true, "schedule": "", "cwd": "/r", "worktree": true, "prompt": "p", "plan": false, "catchUp": false,
            "triggers": [
                { "kind": "schedule", "cron": "0 9 * * 1-5" },
                { "kind": "once", "at": 5 },
                { "kind": "github", "event": "pullRequest", "actions": ["readyForReview"], "filters": [
                    { "field": "author", "op": "equals", "values": ["alice"] },
                    { "field": "reviewers", "op": "equals", "values": ["@me"] }
                ] },
                { "kind": "api" }
            ]
        }))
        .unwrap();
        let triggers = draft.triggers.unwrap();
        assert_eq!(triggers[0], AutomationTriggerSpec::Schedule { cron: "0 9 * * 1-5".into() });
        assert_eq!(triggers[1], AutomationTriggerSpec::Once { at: 5 });
        let AutomationTriggerSpec::Github { repo, event, actions, filters, authors } = &triggers[2] else { panic!("{:?}", triggers[2]) };
        assert_eq!((repo, event, actions.as_slice()), (&None, &GithubEvent::PullRequest, [GithubAction::ReadyForReview].as_slice()));
        assert_eq!(filters[1], GithubFilter { field: GithubField::Reviewers, op: GithubOp::Equals, values: vec!["@me".into()] });
        assert!(authors.is_empty(), "saved before the author filter: anyone's");
        assert_eq!(triggers[3], AutomationTriggerSpec::Api {});
        // A GitHub trigger without actions or filters: any action, no filter.
        let bare: AutomationTriggerSpec = serde_json::from_value(serde_json::json!({ "kind": "github", "repo": "o/r", "event": "release" })).unwrap();
        assert_eq!(bare, AutomationTriggerSpec::Github { repo: Some("o/r".into()), event: GithubEvent::Release, actions: vec![], filters: vec![], authors: vec![] });
        assert_eq!(serde_json::to_value(GithubAction::ReadyForReview).unwrap(), "readyForReview");
        assert_eq!(serde_json::to_value(GithubField::BaseBranch).unwrap(), "baseBranch");
        // Whose changes start it: write access, GitHub's associations, camelCase; none sent when anyone's.
        let trusted = AutomationTriggerSpec::Github {
            repo: Some("o/r".into()),
            event: GithubEvent::PullRequest,
            actions: vec![],
            filters: vec![],
            authors: vec![GithubAuthor::WriteAccess, GithubAuthor::FirstTimeContributor],
        };
        let v = serde_json::to_value(&trusted).unwrap();
        assert_eq!(v["authors"], serde_json::json!(["writeAccess", "firstTimeContributor"]));
        assert_eq!(serde_json::from_value::<AutomationTriggerSpec>(v).unwrap(), trusted);
        assert!(serde_json::to_value(&bare).unwrap().get("authors").is_none());

        let old: AutomationDraft = serde_json::from_value(serde_json::json!({
            "name": "n", "enabled": true, "schedule": "0 3 * * *", "cwd": "/r", "worktree": true, "prompt": "p", "plan": false, "catchUp": false
        }))
        .unwrap();
        assert!(old.triggers.is_none());
        let run: AutomationRun = serde_json::from_value(serde_json::json!({ "id": "ar1", "automationId": "au1", "at": 3, "trigger": "github", "status": "started",
            "event": { "summary": "#12 Fix login · ready for review", "url": "https://github.com/o/r/pull/12", "repo": "o/r", "number": 12, "actions": ["readyForReview"] } }))
        .unwrap();
        assert_eq!((run.trigger, run.event.unwrap().number), (AutomationTrigger::Github, Some(12)));
        // Run now from an app before 0.10.0: no text.
        assert!(matches!(HostMethod::parse("automation.run", serde_json::json!({ "id": "au1" })).unwrap(), HostMethod::AutomationRunNow(AutomationRunParams { text: None, .. })));
    }

    /// GitLab triggers (hosts ≥ 0.10.0): a kind of their own, with GitHub's events, actions and
    /// filters and GitLab roles as `authors`; their watches and events say `forge: gitlab`, GitHub's
    /// say nothing (as before).
    #[test]
    fn gitlab_triggers_on_the_wire() {
        let t: AutomationTriggerSpec = serde_json::from_value(serde_json::json!({
            "kind": "gitlab", "repo": "group/sub/app", "event": "pullRequest", "actions": ["opened", "readyForReview"],
            "filters": [{ "field": "labels", "op": "oneOf", "values": ["bug"] }], "authors": ["owner", "maintainer", "developer"]
        }))
        .unwrap();
        let AutomationTriggerSpec::Gitlab { repo, event, actions, filters, authors } = &t else { panic!("{t:?}") };
        assert_eq!((repo.as_deref(), *event, actions.len(), filters.len()), (Some("group/sub/app"), GithubEvent::PullRequest, 2, 1));
        assert_eq!(authors, &[GitlabAccess::Owner, GitlabAccess::Maintainer, GitlabAccess::Developer]);
        assert_eq!(serde_json::to_value(&t).unwrap()["kind"], "gitlab");
        let bare: AutomationTriggerSpec = serde_json::from_value(serde_json::json!({ "kind": "gitlab", "event": "release" })).unwrap();
        assert_eq!(bare, AutomationTriggerSpec::Gitlab { repo: None, event: GithubEvent::Release, actions: vec![], filters: vec![], authors: vec![] });
        assert!(serde_json::to_value(&bare).unwrap().get("authors").is_none(), "anyone's: none sent");
        assert_eq!(serde_json::to_value(GitlabAccess::None).unwrap(), "none");
        assert_eq!(serde_json::to_value(AutomationTriggerKind::Gitlab).unwrap(), "gitlab");
        assert_eq!(serde_json::to_value(AutomationTrigger::Gitlab).unwrap(), "gitlab");
        let watch: GithubWatch = serde_json::from_value(serde_json::json!({ "repo": "o/r", "checkedAt": 5 })).unwrap();
        assert_eq!((watch.forge, watch.checked_at), (None, Some(5)), "a host before 0.10.0: GitHub");
        assert!(serde_json::to_value(&watch).unwrap().get("forge").is_none());
        let gitlab = GithubWatch { forge: Some(Forge::Gitlab), ..watch };
        assert_eq!(serde_json::to_value(&gitlab).unwrap()["forge"], "gitlab");
        let event: AutomationEvent = serde_json::from_value(serde_json::json!({ "summary": "!12 Fix · opened", "repo": "group/app", "forge": "gitlab", "number": 12 })).unwrap();
        assert_eq!((event.forge, event.number), (Some(Forge::Gitlab), Some(12)));
    }
}
