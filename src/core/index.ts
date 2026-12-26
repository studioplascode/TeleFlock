/**
 * TeleFlock frontend core. See `src/core/README.md`.
 * Wire types come from `@/core/gen` (generated from crates/tf-proto).
 */
export type { Backend, CoreTransport } from "./transport/types";
export type { CoreClient, HostClient } from "./client";
export {
  core,
  startCore,
  onAppEvent,
  refreshHost,
  refreshAll,
  openSession,
  closeSession,
  loadOlder,
  flushCoreEvents,
} from "./client";
export { showAtOnce } from "./atOnce";
export { agentKey, parseAgentKey } from "./keys";
export { isResuming, markResuming, onAgentMoved, onAgentsPruned, resumeAgent, useResuming, whenAgent } from "./agentLifecycle";
export type { PrunedGone } from "./agentLifecycle";
export { linkProps, openLink, safeHref } from "./links";
export type { LinkProps } from "./links";
export { CoreError, apiError, isApiError, toApiError } from "./errors";
export { pulseBus, termBus } from "./buses";
export type { PulseListener, PulseAllListener, TermListener } from "./buses";
export type {
  AgentBeat,
  AgentView,
  BtwEntry,
  BtwTurnView,
  CoreState,
  HeldAgent,
  HeldHostState,
  HostActivityEvent,
  HostEntry,
  HostNotification,
  SessionEntry,
  SessionStatus,
} from "./store/state";
export {
  DEFAULT_SETTINGS,
  createdAtOf,
  getAgentViews,
  getBeat,
  getHostStates,
  getWorkspacesSnapshot,
  loadOlderActivity,
  markAgentNotificationsRead,
  markNotificationsRead,
  getSessionItem,
  getTranscript,
  selectAgentKeys,
  useActivity,
  useAgent,
  useAgentKeys,
  useBackend,
  useBtw,
  useColumnKeys,
  useCore,
  useHostIds,
  useHostSilence,
  useHostStale,
  useHostState,
  useHostStates,
  useHosts,
  isMuted,
  useIsMuted,
  useInbox,
  useIrcEntries,
  useLastEventAt,
  useNotifications,
  useSession,
  useSessionItem,
  useSettings,
  useSuccessor,
  useTps,
  useTpsSplit,
  useTunnels,
  useForwards,
  useBrowser,
  getBrowserStatus,
  onBrowserStatus,
  useWorkspaces,
} from "./hooks";
export type { AgentFilter, BoardSort, HostsView, NotificationsView, SessionView, SettingsView } from "./hooks";
export { ircOf } from "./irc";
export type { IrcEntry } from "./irc";
export {
  describePace,
  formatPct,
  formatSpan,
  LIMITS_EVERY_MS,
  LIMITS_USAGE_EVERY_MS,
  paceBasis,
  projectWindow,
  refreshLimits,
  sessionLimits,
  tightestWindow,
  useAccountLimits,
  windowsForModel,
} from "./limits";
export type { HostLimits, PaceOutcome, SessionLimits, WindowPace } from "./limits";
export {
  bucketStart,
  calendar,
  hourOffsetAt,
  rangeSince,
  refreshUsage,
  todaySpend,
  USAGE_BOARD_EVERY_MS,
  USAGE_PAGE_EVERY_MS,
  USAGE_RANGES,
  usageIsStale,
  useHostUsage,
  useTodaySpend,
} from "./usage";
export type { Calendar, HostUsage, TodayInput, TodaySpend, UsageRange } from "./usage";
export { navigate, useRoute, getRoute, parentRoute, parseHash, routeToHash, SETTINGS_PAGES } from "./nav";
export type { Route, RouteName, SettingsPage } from "./nav";
export { useUi } from "./ui";
export type { UiDialog, SplitState, UiState } from "./ui";
export { usePrefs } from "./prefs";
export type { Prefs, RamblerRole } from "./prefs";
export {
  aiNamingEnabled,
  prewarmRamble,
  suggestAgentName,
  suggestAgentRename,
  suggestBranch,
  suggestCommitMessage,
  suggestPullRequest,
  suggestRamble,
  suggestTemplateName,
  suggestTitle,
  useAiNaming,
  useAiSuggestion,
} from "./ai";
export type { AgentRenameInput, AiCallOptions, AiFailure, AiOutcome, AiTask } from "./ai";
export type { RambleInput } from "./ramblePrompt";
export { createRambler } from "./rambler";
export type { RambleOptions, RambleResult, RambleState, Rambler } from "./rambler";
export { DRAFT_LIMITS, draftKey, draftKeyParts, drafts, flushDrafts, formChanges, pruneDrafts, startDrafts, useDraft, useDraftState, useDrafts, useFormDraft, withChanges } from "./drafts";
export { answerFlushRequests, flushAll, trackDraftWork } from "./draftFlush";
export type { DraftEntry, DraftLimits, DraftSetter, FormChanges, FormDraft } from "./drafts";
export { useDraftImages } from "./draftImages";
export type { DraftImage } from "./draftImages";
export { ANSWER_SCOPE, answerDraftKey, clearAnswerDrafts, startDraftSweep } from "./draftSweep";
