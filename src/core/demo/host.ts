import type {
  ActivityEvent,
  ActivityKind,
  Agent,
  AiCompleteResult,
  AppEvent,
  BranchInfo,
  ChangedFile,
  CommandInfo,
  ConnPhase,
  ConnStatus,
  DictationContext,
  FreshOmp,
  FsEntry,
  GitBadge,
  HistoryPage,
  HostHealth,
  HostInfo,
  HostProfile,
  HostState,
  NewDefault,
  Notification,
  NotifyKind,
  PastSession,
  PrInfo,
  PulseKind,
  SessionEvent,
  SessionRoleModels,
  SessionSnapshot,
  SetupIssue,
  SetupStatus,
  Started,
  StatePatch,
  SuggestPeekParams,
  SuggestWorkParams,
  Tab,
  TranscriptItem,
  UiRequest,
  UsageParams,
  UsageTotals,
  Workspace,
  WorktreeEntry,
  WorktreeList,
  CloseResult,
} from "@/core/gen";
import { apiError } from "../errors";
import { demoForge } from "./forgeRefs";
import { demoSuggest, demoSuggestPeek, demoSuggestShow } from "./suggest";
import { forgeWords } from "../forge";
import { demoSecrets, simSecrets, storeDemoSecret } from "./secrets";
import { ircOf } from "../irc";
import { OMP_COMMAND_NAMES, ompCommand, ompCommandName } from "../ompCommands";
import { quickCommand } from "../quickCommand";
import { AgentSim, type SimHost } from "./agent";
import { demoAiComplete, demoAiLatency } from "./ai";
import { DemoAutomations } from "./automations";
import { DemoBtws } from "./btw";
import { DemoPulls } from "./pulls";
import { REVIEWER, reviewerHistory } from "./reviewRequests";
import { DemoPrFeedback } from "./prFeedback";
import { DemoRadar } from "./radar";
import { DemoAccounts } from "./accounts";
import { DemoAuthFlows } from "./auth";
import { DemoGithub } from "./github";
import { DemoGitlab } from "./gitlab";
import type { DemoClock } from "./clock";
import { fileBody, fileDiff } from "./codegen";
import { demoDoc } from "./docs";
import { demoMediaPath, demoMediaRead } from "./media";
import { DemoOmpRecommendations } from "./ompRecommend";
import { DemoOmpSettings } from "./ompSettings";
import { type AgentOmp, agentOmpOf, selectorParts } from "./roleModels";
import { DemoMcp } from "./mcp";
import { DemoPlugins } from "./plugins";
import { DemoRules, omfgSteps } from "./rules";
import { demoHostSync } from "./hostSync";
import { DemoCleanup } from "./cleanup";
import { DemoIdleShells } from "./idleShells";
import { CHATS, chatLabel, chatSeed, chatTargetRefused, DemoChats } from "./chats";
import { DemoNotify } from "./notify";
import { DemoClientSettings, readSyncKnob, savedClientSettings } from "./clientSettings";
import { demoFirstPrompt, demoLaunchCommand } from "./dispatchAuto";
import {
  AGENTS,
  type AgentDef,
  HOME,
  WORKTREES,
  MODELS,
  modelByRef,
  prUrlOf,
  REPOS,
  type RepoDef,
  repoByName,
  repoForge,
  repoForPath,
  slug,
  STUDIO_AGENTS,
  WORKSPACES,
  type WorkspaceDef,
} from "./data";
import { hash, Rng } from "./rng";
import {
  ciTurn,
  DIRECTOR_PROMPTS,
  injectedAsk,
  kanbanTurn,
  LIMITS_APPROVAL,
  limitsAfter,
  poolTurn,
  PUSH_ASK,
  pushAfter,
  quotaTurn,
  renderTurn,
} from "./scripts";
import { boardReportSteps } from "./presented";
import { historyFor, longHistory } from "./seeds";
import { BUSY_BACKDATE_MS, busyKnob, busyTurn } from "./busy";
import { LV_BACKDATE_MS } from "./shellTrace";
import { demoProgram, seedDemoShells, withPaneProcesses } from "./shells";
import { DemoParking, PARK_GRACE_MS } from "./parking";
import { DemoResume } from "./resume";
import { DemoRefusal } from "./refusal";
import { DemoReplies } from "./replies";
import { seedNotes, setNote } from "./notes";
import { DemoAgentTools } from "./agentTools";
import { DemoBrowserAgents } from "./browserAgents";
import { DemoAgentChat } from "./agentChat";
import { seedAskForms } from "./askForms";
import { mcpRetryTurn, seedMcpFailures } from "./mcpFailures";
import { COMPACTIONS } from "./omp198";
import { seedOmpPrompts } from "./ompPrompts";
import { AUTO_ANSWER_OFF, AUTO_ANSWER_ON, DemoAutoAnswer } from "./autoAnswer";
import { DemoSearch } from "./search";
import { DemoTerm } from "./term";
import { DemoQuickRuns, type ShellContext } from "./quickRuns";
import { DemoHerdr } from "./herdrHealth";
import { DemoTools } from "./tools";
import { demoFresh, demoIdle, demoNewDefault, ON_DEFAULT, RESTART_MS, restartedOmp, restartingOmp } from "./freshOmp";
import { DemoAgentLoads } from "./agentLoads";
import { DemoUploads } from "./uploads";
import { DemoJobs } from "./jobs";
import { demoUsageReport } from "./usage";
import { demoWrapped } from "./wrapped";
import { demoInsight } from "./insight";
import { demoDigest, demoSubagentDigest } from "./digest";
import { withFreed, withVitals } from "./vitals";
import { demoVocabulary } from "./vocabulary";
import { demoRepoDigest } from "./repoDigest";
import { exchangeOf, subagentExchange } from "../exchange";
import { type DemoPr, demoPrView, greenTurn, rebaseTarget, rebaseTurn } from "./fixes";
import { DEMO_VERSION, STUDIO_VERSION } from "./version";

export type HostVariant = "forge" | "studio";

/** `?demo&disk=low`: forge runs low on disk, so the board's low-disk notice offers to prune its biggest idle worktrees. */
export type DemoDiskKnob = "low" | null;

function readDiskKnob(): DemoDiskKnob {
  try {
    return typeof location !== "undefined" && new URLSearchParams(location.search).get("disk") === "low" ? "low" : null;
  } catch {
    return null;
  }
}

/**
 * `?demo&hostd=…`: this app's tf-hostd on its way to forge (`ConnStatus.hostdUpdate`). `update`: an older one
 * serves until it is there; `first`: nothing serves meanwhile; `failed`: it couldn't be put in place.
 */
function readHostdKnob(): "update" | "first" | "failed" | null {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("hostd");
    return v === "update" || v === "first" || v === "failed" ? v : null;
  } catch {
    return null;
  }
}

/** `?demo&next=empty`: forge's agents in Review are done, all but those that go on by themselves, so the board's Next up is empty. */
function readNextKnob(): boolean {
  try {
    return typeof location !== "undefined" && new URLSearchParams(location.search).get("next") === "empty";
  } catch {
    return false;
  }
}

/**
 * `?demo&lag=N` (ms, up to 10 s): `session.open` and `session.history` answer after N ms instead of
 * 40, as from a host over a slow link, and a session the app opened before shows the rows it had when
 * the app closed it at once, the answer following, as the device's session cache does (tf-client
 * `session_cache.rs`: the cached rows as a `reset`, then the host's). 0: off.
 */
function readLagKnob(): number {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("lag");
    return v === null ? 0 : Math.max(0, Math.min(10_000, Math.floor(Number(v)) || 0));
  } catch {
    return 0;
  }
}

/** What `pi.getCommands()` returns on the demo host: a prompt template, a skill, an extension command. */
const DEMO_CUSTOM_COMMANDS: CommandInfo[] = [
  { name: "review", description: "Review the current diff for bugs and risky changes", source: "prompt" },
  { name: "skill:release-notes", description: "Draft release notes from merged commits", source: "skill" },
  { name: "deploy-preview", description: "Deploy this branch to a preview environment", source: "extension" },
  // omp's bundled prompt command (Make it green in the ship panel).
  { name: "green", description: "Generate a prompt to iterate on CI failures until the branch is green", source: "prompt" },
];

export interface HostEnv {
  clock: DemoClock;
  emit(e: AppEvent): void;
  seed: number;
  /** Extra rows seeded before pool's history (long-transcript perf knob). */
  longTranscript?: number;
  /** Is a same-port tunnel to `port` of this host open (sign-in callbacks)? */
  tunnelOpen?(hostId: string, port: number): boolean;
  /** The host read these notifications on every device (tf-hostd's `notifyDone`; the core reports them read). */
  notificationsRead?(hostId: string, ids: string[]): void;
  /** The device the demo's app reports (Settings → device name). */
  device?(): string;
  /** Demo knob (`?demo&disk=low`); read from the page URL when absent. */
  disk?: DemoDiskKnob;
  /** `?demo&hosts=connecting` (`./engine`): forge never gets through connecting; its last snapshot shows meanwhile. */
  connecting?: boolean;
}

const OTHER_DEVICE = "Pixel 9";
const TICK = 100;
/** PTY grid of a demo pane nobody controls yet (the user's own herdr TUI sized it). */
const DEMO_PANE_GRID = { cols: 110, rows: 32 };
const OFFLINE: ConnPhase[] = ["offline", "error", "reconnecting", "authRequired", "hostKey", "idle"];
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Host setup fixes that install software: they run after the `host.setupApply` reply, like on a real host. */
const SETUP_INSTALLS: Record<string, true> = { "install-omp": true, "install-bun": true, "install-herdr": true, "install-git": true, "install-gh": true, "install-glab": true, "install-ffmpeg": true };
const SETUP_INSTALL_MS = 3500;

interface WsModel {
  ws: Workspace;
  repo?: RepoDef;
  /** Linked worktree path, when a worktree workspace. */
  path: string;
  shellPanes: string[];
}

/** A demo merge request's pipeline: its e2e and review-app jobs run this long after it opened. */
const PIPELINE_MS = 30 * 60_000;

/**
 * What tf-hostd answers for a demo GitLab merge request (glab's, in GitHub's words): the head pipeline's jobs as
 * checks, two still running for its first half hour (GitLab's `ci_still_running`: BLOCKED, mergeability left out),
 * then all passed and mergeable.
 */
function gitlabView(view: PrInfo, pr: DemoPr, now: number): PrInfo {
  if (view.state !== "OPEN") return view;
  if (now - pr.createdAt < PIPELINE_MS) return { ...view, checks: { passed: 6, failed: 0, pending: 2 }, mergeable: undefined, mergeState: "BLOCKED" };
  return { ...view, checks: { passed: 8, failed: 0, pending: 0 }, mergeable: true, mergeState: "CLEAN" };
}

/**
 * One simulated herdr host: board state, agent simulations, sessions, terminals, fs/git/gh,
 * connection lifecycle, and a director that keeps every lane alive.
 */
export class DemoHost implements SimHost {
  readonly id: string;
  readonly rng: Rng;
  status: ConnStatus;
  private rev = 0;
  private readonly sims = new Map<string, AgentSim>();
  private readonly wss = new Map<string, WsModel>();
  private readonly subscribed = new Set<string>();
  /** `?demo&lag=N` (`readLagKnob`). */
  private readonly lag = readLagKnob();
  /** With `lag`: what the app held of each session when it closed it (the device's session cache). */
  private readonly cachedSessions = new Map<string, SessionSnapshot>();
  private readonly terms = new Map<string, DemoTerm>();
  /** Each pane's PTY grid: set by the controlling terminal, followed by observers (like hostd). */
  private readonly paneGrids = new Map<string, { cols: number; rows: number }>();
  private readonly dirtyAgents = new Set<string>();
  private readonly dirtyMeta = new Set<string>();
  private readonly removedAgents = new Set<string>();
  private readonly dirtyWs = new Set<string>();
  private readonly removedWs = new Set<string>();
  private pulses = new Map<string, { kind: PulseKind; n: number }>();
  private activityLog: ActivityEvent[] = [];
  private prs = new Map<string, DemoPr>();
  /** Pull requests of linked worktrees whose workspace closed with a parked agent's pane, by worktree path. */
  private parkedPrs = new Map<string, DemoPr>();
  private info: HostInfo;
  private health: HostHealth;
  /** Each live agent's share of the host (`HostHealth.agents`), on a random stream of its own. */
  private readonly loads = new DemoAgentLoads();
  private loadRng!: Rng;
  private vitalRng!: Rng;
  private usageTotals: UsageTotals;
  private usageDirty = false;
  private setup: SetupStatus;
  /** ffmpeg's first demo install fails (the package mirror is unreachable), to show a per-fix failure. */
  private ffmpegInstallTried = false;
  private tickN = 0;
  private lastDirector = 0;
  private noNeedsSince: number;
  private askKind = 0;
  /** When the director first saw each pending request (auto-answer from "another device" after 4 min). */
  private readonly seenRequests = new Map<string, number>();
  /** Messages sent to each subagent (`agent.subagent` chat), replayed into its transcript. */
  private readonly subSteers = new Map<string, { at: number; text: string }[]>();
  /** Side questions (`./btw`); studio-pc plays a tf-hostd before 0.10.3. */
  private readonly btws = new DemoBtws({
    supported: () => this.variant === "forge",
    now: () => this.now(),
    after: (ms, fn) => this.env.clock.after(ms, fn),
    rng: () => this.rng,
    session: (id, ev) => this.session(id, ev),
    files: (id) => this.repoFiles(id).files,
  });
  private promptIdx = 0;
  /** When the demo's own run began (end of `build`): the director files away only cards that reached Review since, never the seeded showcase cards. */
  private builtAt = Number.POSITIVE_INFINITY;
  /** After the seeded ones. */
  private nextWs = Math.max(...WORKSPACES.map((w) => Number(w.id.slice(1)))) + 1;
  private nextPane = 2;
  private nextTerm = 1;
  private nextPr = 143;
  private nextNotif = 1;
  private nextAct = 1;
  private stopTick: (() => void) | null = null;
  private phaseTimer: (() => void) | null = null;
  private cycle = 0;
  /** studio-pc presents an unknown SSH host key until the user trusts it (`hosts.trustKey`). */
  private keyTrusted = false;
  private everOnline = false;
  private readonly tools: DemoTools;
  /** Restarts onto a newer omp under way, by agent (./freshOmp): messages sent meanwhile follow them. */
  private readonly restarts = new Map<string, Promise<void>>();
  /** Agents launched without a model: they follow omp's default one until a model is picked for them (./freshOmp). */
  private readonly onDefault = new Set<string>();
  /** herdr's server health and its methods (`./herdrHealth`). */
  private readonly herdr: DemoHerdr;
  private readonly ompSettings = new DemoOmpSettings();
  /** TeleFlock's recommended omp settings (`HostInfo.ompRecommendations`, `omp.recommend*`; `./ompRecommend`). */
  private readonly ompRecs = new DemoOmpRecommendations(
    this.ompSettings,
    () => this.now(),
    (ompRecommendations) => {
      this.info = { ...this.info, ompRecommendations };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
  );
  /** Each agent's own omp model roles and fallback chains (launch spec, `agent.setRoleModels`). */
  private readonly agentOmp = new Map<string, AgentOmp>();
  /** Sign-ins (`auth.*`, `./auth`): account links here, MCP OAuth from the MCP demo. */
  readonly auth: DemoAuthFlows;
  /** omp's accounts and keys (`accounts.*`, `./accounts`); also answers `host.limits`. */
  private readonly accounts: DemoAccounts;
  /** gh's sign-in and git's identity (`gh.authStatus`, `gh.authStart`, `git.identity`, `git.setIdentity`; `./github`). */
  private readonly github: DemoGithub;
  /** glab's sign-in (`glab.authStatus`, `glab.authStart`; `./gitlab`): forge only, studio-pc plays a tf-hostd before 0.10.0. */
  private readonly gitlab?: DemoGitlab;
  /** Done agents' lifecycle (`./parking`): Mark done closes panes, parked agents resume, pruned ones go. */
  private readonly parking = new DemoParking({
    now: () => this.now(),
    after: (ms, fn) => this.env.clock.after(ms, fn),
    online: () => this.online,
    sims: this.sims,
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    closePane: (agentId, wsId, paneId) => {
      for (const t of [...this.terms.values()]) {
        if (t.agentId !== agentId) continue;
        t.close("pane closed");
        this.terms.delete(t.termId);
      }
      const m = this.wss.get(wsId);
      if (!m) return;
      for (const tab of m.ws.tabs) for (const p of tab.panes) if (p.id === paneId) p.agentId = undefined;
      // a main checkout's last pane closes its workspace alone: the worktrees grouped under it stay
      this.closePaneIn(m, paneId);
    },
    parkWorktree: (wsId) => {
      const m = this.wss.get(wsId);
      if (!m?.ws.worktree) return undefined;
      const primary = m.ws.worktree.primaryWorkspaceId ? this.wss.get(m.ws.worktree.primaryWorkspaceId) : undefined;
      const pr = this.prs.get(m.ws.id);
      if (pr) this.parkedPrs.set(m.path, pr);
      return { path: m.path, repoRoot: primary?.path ?? m.repo?.root ?? m.path };
    },
    openPane: (agentId, place, shell) => {
      if (place.chat && !shell) return this.chatTab(place.cwd, agentId, chatLabel(place.cwd));
      const kept = place.workspaceId ? this.wss.get(place.workspaceId) : undefined;
      const m = kept ?? this.addWorkspace(place.repo, place.branch, place.worktree, this.wss.size, undefined, false, place.cwd);
      // a worktree reopened in a new workspace takes its pull request back
      const pr = kept ? undefined : this.parkedPrs.get(m.path);
      if (pr) {
        this.prs.set(m.ws.id, pr);
        this.parkedPrs.delete(m.path);
      }
      const paneId = shell ?? (kept ? this.addPane(m.ws.id, null) : (m.ws.tabs[0]?.panes[0]?.id as string));
      m.shellPanes = m.shellPanes.filter((x) => x !== paneId);
      const tab = m.ws.tabs.find((t) => t.panes.some((p) => p.id === paneId));
      for (const p of tab?.panes ?? []) if (p.id === paneId) Object.assign(p, { agentId, title: "omp" });
      this.dirtyWs.add(m.ws.id);
      return { paneId, tabId: tab?.id ?? "", workspaceId: m.ws.id };
    },
    rekey: (sim, id) => {
      const old = sim.agent.id;
      this.sims.delete(old);
      this.removedAgents.add(old);
      this.dirtyAgents.delete(old);
      this.subscribed.delete(old);
      sim.agent.id = id;
      this.sims.set(id, sim);
      this.decide.rekey(old, id);
      this.agentChanged(id);
    },
    remove: (id) => this.removeAgent(id),
    setPruned: (pruned) => {
      this.info = { ...this.info, pruned };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
    changed: (id) => this.agentChanged(id),
    activity: (id, kind, title, detail) => this.activity(id, kind, title, detail),
    notify: (id, kind, title, body) => this.notify(id, kind, title, body),
    herdrUp: () => this.herdr.status().state === "up",
    autoResume: () => this.resumes.enabled(),
  });
  /** Full-text search over past sessions and `session.find` (`./search`); studio-pc plays a tf-hostd before 0.7.0. */
  private readonly searches = new DemoSearch({
    now: () => this.now(),
    supported: () => this.variant === "forge",
    sessions: () => this.pastSessions(undefined, 1000),
    rows: (agentId) => this.sims.get(agentId)?.items,
  });
  /** omp's retry and auto-resume after provider limits (`./resume`); studio-pc plays a tf-hostd before 0.7.0. */
  private readonly resumes = new DemoResume({
    now: () => this.now(),
    after: (ms, fn) => this.env.clock.after(ms, fn),
    supported: () => this.variant === "forge",
    ompSim: (id) => this.ompSim(id),
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    changed: (id) => this.agentChanged(id),
    metaChanged: (id) => this.metaChanged(id),
  });
  /** Each session's agent chat log (`./agentChat`, `session.agentChat`); studio-pc plays a tf-hostd before 0.9.0. */
  private readonly agentChat = new DemoAgentChat({ supported: () => this.variant === "forge", now: () => this.now(), sims: () => this.sims.values() });
  /** Refusal fallback (`./refusal`): the host's rules, and `authbug`, refused by Opus, that Retry with takes over; studio-pc plays a tf-hostd before 0.9.0. */
  private readonly refusals = new DemoRefusal({
    now: () => this.now(),
    supported: () => this.variant === "forge",
    ompSim: (id) => this.ompSim(id),
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    changed: (id) => this.agentChanged(id),
    metaChanged: (id) => this.metaChanged(id),
    activity: (id, title, detail) => this.activity(id, "modelChanged", title, detail),
  });
  /** TeleFlock's agent tools (`./agentTools`): the host's policy per group; studio-pc plays a tf-hostd before 0.9.8. */
  private readonly agentTools = new DemoAgentTools(() => this.variant === "forge");
  /** Suggested replies and follow-ups (`./replies`): `retries` and `purge`; studio-pc plays a tf-hostd before 0.10.0. */
  private readonly replies = new DemoReplies({
    supported: () => this.variant === "forge",
    now: () => this.now(),
    ompSim: (id) => this.ompSim(id),
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    prompt: (p) => this.prompt(p),
    changed: (id) => this.agentChanged(id),
    setInfo: (replies) => {
      this.info = { ...this.info, replies };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
  });
  /** The TeleFlock Browser (`./browserAgents`): agents attached to a device's browser and their requests; the demo's app core (`./browser`) drives it. studio-pc plays a tf-hostd before 0.9.0. */
  readonly browser = new DemoBrowserAgents({
    supported: () => this.variant === "forge",
    now: () => this.now(),
    sims: this.sims,
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    changed: (id) => this.agentChanged(id),
    activity: (id, kind, title, detail) => this.activity(id, kind, title, detail),
  });
  /** Decide for me (`./autoAnswer`): forge's default is on after 20 min, studio-pc's off; countdowns and picks at the deadline, decisions to review. */
  private readonly decide = new DemoAutoAnswer({
    now: () => this.now(),
    initial: () => (this.variant === "forge" ? AUTO_ANSWER_ON : AUTO_ANSWER_OFF),
    sims: this.sims,
    // before the first connect counts as connected (tf-hostd's start grace)
    apps: () => this.online || !this.everOnline,
    seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)),
    setDefault: (autoAnswer) => {
      this.info = { ...this.info, autoAnswer };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
    setDecisions: (decisions, declines) => {
      const info: HostInfo = { ...this.info, decisions, declines };
      if (decisions.length === 0) delete info.decisions;
      if (declines.length === 0) delete info.declines;
      this.info = info;
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
    // Away until (tf-hostd ≥ 0.10.0): forge; studio-pc plays an older tf-hostd.
    supportsAway: () => this.variant === "forge",
    setAway: (away) => {
      this.info = { ...this.info, away };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
    device: () => this.env.device?.() ?? "Demo browser",
    sessions: () => this.pastSessions(undefined, 1000),
    changed: (id) => this.agentChanged(id),
    activity: (id, kind, title, detail) => this.activity(id, kind, title, detail),
    noteId: () => `n-${this.id}-${this.nextNotif++}`,
    notify: (id, kind, title, body, o) => this.notify(id, kind, title, body, undefined, o?.actions, o?.id),
    notificationsRead: (ids) => this.env.notificationsRead?.(this.id, ids),
  });
  /** tf-hostd's automations (`./automations`); studio-pc plays a host whose tf-hostd predates them. */
  private automations?: DemoAutomations;
  /** Pull requests agents presented for review (`pulls.*`, `HostInfo.pulls`, `./pulls`); studio-pc plays a tf-hostd before 0.10.0. */
  private pulls?: DemoPulls;
  /** PR feedback finds its agent (`prFeedback.*`, `HostInfo.prFeedback`, `./prFeedback`); studio-pc plays a tf-hostd before 0.10.0. */
  private prFeedback?: DemoPrFeedback;
  /** The collision radar (`radar.*`, `HostInfo.radar`, `./radar`); studio-pc plays a tf-hostd before 0.10.0. */
  private radar?: DemoRadar;
  /** The app settings kept for the user's devices (`host.clientSettings*`, `./clientSettings`); studio-pc plays a tf-hostd before 0.10.2. */
  private readonly clientSettings?: DemoClientSettings;
  /** `upload.*` (files for prompts, terminal pastes): offsets only, nothing stored. */
  private uploads?: DemoUploads;
  /** Background jobs and daemon services (`jobs.*`, `services.*`, `./jobs`). */
  private demoJobs?: DemoJobs;
  private jobsSim(): DemoJobs {
    return (this.demoJobs ??= new DemoJobs({
      now: () => this.now(),
      agents: () => this.agentsList(),
      setJobs: (agentId, jobs) => {
        const sim = this.sims.get(agentId);
        if (!sim?.agent.omp) return;
        sim.agent.omp = { ...sim.agent.omp, jobs };
        this.dirtyAgents.add(agentId);
      },
      // Its dev servers on its card (§3.48): studio-pc plays a tf-hostd before 0.10.0, which has none.
      setDevServers: (agentId, devServers) => {
        const sim = this.sims.get(agentId);
        if (!sim?.agent.omp || this.variant !== "forge") return;
        sim.agent.omp = { ...sim.agent.omp, devServers };
        this.dirtyAgents.add(agentId);
      },
    }));
  }
  /** omp's MCP servers (`mcp.*`, `./mcp`); studio-pc plays a host whose tf-hostd predates them. */
  private mcp?: DemoMcp;
  /** omp's skills and plugins (`skills.*`, `plugins.*`, `./plugins`); studio-pc plays a host whose tf-hostd predates them. */
  private plugins?: DemoPlugins;
  /** omp's rules (`rules.*`, `./rules`); studio-pc plays a host whose tf-hostd predates them (its omp's `/omfg` still saves). */
  private rules?: DemoRules;
  private rulesSim(): DemoRules {
    return (this.rules ??= new DemoRules({
      supported: this.variant === "forge",
      clock: this.env.clock,
      home: HOME,
      agents: () => this.agentsList(),
      ompVersion: () => this.info.omp?.version,
      folderExists: (path) => this.isDir(path),
    }));
  }
  /** The notification routing (`notify.*`, `./notify`); studio-pc plays a host older than 0.7.0. */
  private notifyRouting?: DemoNotify;
  /** omp's quick commands of the agents (`agent.shell`, or typed in their terminals; `./quickRuns`). */
  private quickRuns?: DemoQuickRuns;
  /** The Cleanup page (`cleanup.*`, `./cleanup`); studio-pc plays a host whose tf-hostd predates it. */
  private cleanup?: DemoCleanup;
  /** Idle shells (`HostInfo.idleShells`, `cleanup.idleShells*`, `./idleShells`); studio-pc plays a tf-hostd before 0.9.0. */
  private readonly idleShells = new DemoIdleShells({
    supported: () => this.variant === "forge",
    now: () => this.now(),
    after: (ms, fn) => this.env.clock.after(ms, fn),
    state: () => this.hostState(),
    viewed: (paneId) => [...this.terms.values()].some((t) => t.paneId === paneId && !t.isClosed),
    closePane: (paneId) => this.dispatch("pane.close", { paneId }),
    publish: (idleShells) => {
      this.info = { ...this.info, idleShells };
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    },
    activity: (workspace, title, detail) => this.activity("", "shellClosed", title, detail, workspace),
    // Like tf-hostd's: opening it (or Review) opens the host's Cleanup page at its idle shells.
    notify: (title, body) => this.notify("", "info", title, body, undefined, [{ id: "open:idleShells", label: "Review" }]),
  });
  /** Chat tasks (`chat.*`, `./chats`): forge's daemon starts them; studio-pc plays one before them. */
  private readonly chats?: DemoChats;

  constructor(
    private readonly env: HostEnv,
    readonly profile: HostProfile,
    readonly variant: HostVariant,
  ) {
    this.id = profile.id;
    this.auth = new DemoAuthFlows(env.clock, (port) => env.tunnelOpen?.(profile.id, port) ?? false);
    this.accounts = new DemoAccounts({ id: profile.id, now: () => this.now(), agents: () => this.agentsList(), auth: this.auth });
    this.rng = new Rng(env.seed ^ hash(`${variant}`));
    const now = this.now();
    this.noNeedsSince = now;
    const hostname = variant === "forge" ? "forge" : "studio-pc";
    this.setup =
      variant === "forge"
        ? {
            herdrIntegration: true,
            globalSharing: false,
            globalBridge: false,
            relay: true,
            issues: [
              { id: "install-global-bridge", severity: "warn", title: "Install the TeleFlock bridge for every session", detail: "Lets TeleFlock follow and control omp sessions it did not start (live transcript, questions and approvals, subagents, model and other controls), including sessions herdr restores.", fixable: true, recommended: true },
              { id: "enable-global-sharing", severity: "info", title: "Share every omp session with TeleFlock (fallback)", detail: "Sets collab.autoStart: control and collab.relayUrl: ws://127.0.0.1:47466 in ~/.omp/agent/config.yml. Only needed for sessions without the TeleFlock bridge.", fixable: true, recommended: false },
              {
                id: "move-herdr-out-of-login-session",
                severity: "warn",
                title: "Move herdr out of its login session",
                detail:
                  "The herdr server of session default (pid 4894) and 23 processes under it (pane shells, omp agents and their tools) run in login session c16 (session-c16.scope). When logind tears that session down (on logout with KillUserProcesses=yes, or when a restarted logind cleans up sessions that already ended), systemd stops the scope and every agent in it dies. Moves them, still running, into their own systemd scope (teleflock-herdr-…); nothing is stopped or restarted.",
                fixable: true,
                recommended: true,
              },
              { id: "install-ffmpeg", severity: "info", title: "Install ffmpeg", detail: "omp reads video attachments with ffmpeg and ffprobe. Runs `sudo -n apt-get install -y -q --no-install-recommends ffmpeg` (passwordless sudo).", fixable: true, recommended: false },
            ],
          }
        : {
            herdrIntegration: false,
            globalSharing: false,
            globalBridge: false,
            relay: true,
            issues: [
              { id: "install-herdr-integration", severity: "error", title: "herdr omp integration missing", detail: "herdr can't tell when omp is working or blocked. Installs ~/.omp/agent/extensions/herdr-omp-agent-state.ts.", fixable: true, recommended: true },
              {
                id: "install-ffmpeg",
                severity: "info",
                title: "Install ffmpeg",
                detail: "omp reads video attachments with ffmpeg and ffprobe. TeleFlock installs system packages only as root or with passwordless sudo: run `sudo apt-get install -y -q --no-install-recommends ffmpeg` on the host.",
                fixable: false,
                recommended: false,
              },
            ],
          };
    // forge signs in to GitHub from Host setup; studio-pc is signed in.
    this.github = new DemoGithub({
      signedIn: variant !== "forge",
      home: HOME,
      auth: this.auth,
      changed: () => {
        this.setup = this.gitItems(this.setup);
        this.publishSetup();
      },
    });
    // forge's board has repositories on GitHub and GitLab, glab installed but signed out.
    if (variant === "forge")
      this.gitlab = new DemoGitlab({
        home: HOME,
        auth: this.auth,
        changed: () => {
          this.setup = this.gitItems(this.setup);
          this.publishSetup();
        },
      });
    this.setup = this.gitItems(this.setup);
    this.tools = new DemoTools(variant, env.clock, (tools, installed) => {
      this.info = { ...this.info, tools, ...(installed === "omp" && this.info.omp ? { omp: { ...this.info.omp, version: tools.omp.current ?? this.info.omp.version } } : {}) };
      // A newer omp, or the restart setting changed: what a message to each agent would restart (./freshOmp).
      this.refreshFresh();
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    });
    if (variant === "forge")
      this.clientSettings = new DemoClientSettings(
        () => this.now(),
        (clientSettings) => {
          this.info = { ...this.info, clientSettings };
          if (!this.online) return;
          this.rev += 1;
          this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
        },
        savedClientSettings(this.now()),
        readSyncKnob() !== "old",
      );
    this.herdr = new DemoHerdr(variant, env.clock, () => [...this.sims.values()].filter((s) => s.omp).length, (herdrHealth) => {
      this.info = { ...this.info, herdrHealth };
      // herdr runs again: ended cards get their tickets (hostd's ledger worker)
      this.parking.herdrChanged();
      if (!this.online) return;
      this.rev += 1;
      this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
    });
    this.chats =
      variant === "forge" ? new DemoChats({ now: () => this.now(), sims: this.sims, forget: (sim) => this.forgetChat(sim) }, env.seed ^ hash(`${profile.id}:chats`)) : undefined;
    this.info = {
      hostname,
      os: "linux",
      arch: "x86_64",
      home: HOME,
      hostdVersion: variant === "forge" ? DEMO_VERSION : STUDIO_VERSION,
      // forge's installed herdr is newer than the server it runs (`herdrHealth.update`)
      herdr: { version: variant === "forge" ? "0.9.6" : "0.9.0", path: "/usr/local/bin/herdr", ok: true },
      omp: { version: "18.12.3", path: `${HOME}/.local/bin/omp`, ok: true },
      herdrSession: profile.herdrSession || "default",
      herdrSessions: ["default", "tf-lab"],
      relayPort: 47466,
      setup: this.setup,
      tools: this.tools.status(),
      herdrHealth: this.herdr.status(),
      autoAnswer: this.decide.hostDefault(),
      ...(variant === "forge" ? { away: this.decide.awayInfo() } : {}),
      ...(this.chats ? { chats: CHATS } : {}),
      // forge's tf-hostd (root, systemd) runs itself, sshd, tailscaled, herdr and omp above what the
      // agents run (§3.35); studio-pc plays a tf-hostd before 0.9.5, which does not report it.
      ...(variant === "forge" ? { priority: { raised: ["TeleFlock", "SSH server", "Tailscale", "herdr", "omp"], checkedAt: now - 2 * 60_000 } } : {}),
      // forge plays a current tf-hostd: it keeps notes on agents (hosts ≥ 0.10.2, `./notes`).
      ...(variant === "forge" ? { agentNotes: true } : {}),
      ...(this.clientSettings ? { clientSettings: this.clientSettings.info() } : {}),
      ...(variant === "forge" ? { prFeedback: this.prFeedbackSim().info() } : {}),
    };
    // forge has room (its Cleanup page still shows what its idle worktrees' build output holds); `?demo&disk=low` runs it
    // low, so the board's low-disk notice offers to prune the biggest (which frees it, `./cleanup`). studio-pc's is nearly
    // full, and its tf-hostd predates the Cleanup page.
    const low = (env.disk === undefined ? readDiskKnob() : env.disk) === "low";
    const disk = variant === "forge" ? { diskFree: low ? 9.4e9 : 412e9, diskTotal: 1000e9 } : { diskFree: 6.4e9, diskTotal: 512e9 };
    this.health = { at: now, cpuPct: 34, cores: variant === "forge" ? 16 : 24, load1: 2.1, memUsed: 21.4e9, memTotal: 64e9, ...disk, uptimeS: 86400 * 12 + 3600 * 5 };
    this.usageTotals = { costUsd: 0, tokens: 0, input: 0, output: 0 };
    this.status = { phase: "idle", since: now, attempt: 0 };
    this.build();
    // forge's collision radar: its worktrees whose changes meet, main moving under the redesign (./radar).
    if (variant === "forge") this.info = { ...this.info, radar: this.radarSim().info() };
    // The pull request sets name their agents' omp sessions, which are there by now (./pulls).
    if (variant === "forge") this.info = { ...this.info, pulls: this.pullsSim().info() };
    // forge: `linear` still runs an older omp than the host, so a message restarts it first (./freshOmp).
    const older = variant === "forge" ? this.sims.get("linear")?.agent.omp : undefined;
    if (older) older.version = "18.12.1";
    if (variant === "forge") for (const id of ON_DEFAULT) this.onDefault.add(id);
    this.refreshFresh();
    this.loadRng = new Rng(env.seed ^ hash(`${profile.id}:loads`));
    this.health = { ...this.health, agents: this.loads.next(this.agentsList(), this.health.cores, this.loadRng) };
    this.vitalRng = new Rng(env.seed ^ hash(`${profile.id}:vitals`));
    // forge plays a current tf-hostd: it measures more than CPU, memory and its home folder's disk (hosts ≥ 0.10.3).
    if (variant === "forge") this.health = withVitals(this.health, this.vitalRng);
    const idleShells = this.idleShells.status();
    // omp's agent mesh on forge (tf-hostd ≥ 0.9.8): its revision goes out with the host's info.
    const agentMesh = this.agentChat.tickMesh();
    if (agentMesh) this.info = { ...this.info, agentMesh };
    if (idleShells) this.info = { ...this.info, idleShells };
    // TeleFlock's recommended omp settings: forge has three to decide on, studio-pc kept omp's defaults a week ago.
    if (variant === "studio") for (const r of this.ompRecs.status().items) if (r.status === "open") this.ompRecs.decline(r.key, this.now() - 7 * 86_400_000);
    this.info = { ...this.info, ompRecommendations: this.ompRecs.status() };
  }

  now(): number {
    return this.env.clock.now();
  }

  // ---------------------------------------------------------------- world construction

  private build(): void {
    const now = this.now();
    const wsDefs: WorkspaceDef[] = this.variant === "forge" ? WORKSPACES : [{ id: "w1", repo: "teleflock", branch: "main", worktree: false, order: 0 }];
    for (const d of wsDefs) {
      const m = this.addWorkspace(d.repo, d.branch, d.worktree, d.order, d.id, d.shellPane, d.cwd, d.label);
      // No agent runs here: drop the agent's pane; seedDemoShells puts the workspace's shell in.
      if (d.shellOnly) for (const tab of m.ws.tabs) tab.panes = [];
    }
    seedDemoShells(this.variant, this.wss.values());
    const defs = this.variant === "forge" ? AGENTS : STUDIO_AGENTS;
    for (const def of defs) {
      const sim = this.addAgent(def, def.workspace);
      if (!sim.omp || def.fresh) continue;
      const to = now - (def.column === "running" ? 2000 : def.since * 1000);
      const from = now - def.age * 1000;
      const steps = def.id === REVIEWER ? reviewerHistory() : historyFor(def);
      if (def.id === "push") steps.push({ t: "ui", ui: PUSH_ASK, then: pushAfter });
      if (def.id === "limits") steps.push({ t: "ui", ui: LIMITS_APPROVAL, then: limitsAfter });
      if (def.id === "reconnect") steps.push(...DemoPulls.presentSteps());
      const long = def.id === "pool" ? (this.env.longTranscript ?? 0) : 0;
      if (long > 0) sim.seed(longHistory(long), from - long * 15_000, from);
      sim.seed(steps, from, to);
      if (def.id === "pool") sim.seedCompaction(from + (to - from) * 0.55, COMPACTIONS.server);
      if (def.column === "needs" && sim.agent.needs) {
        sim.agent.needs.since = now - def.since * 1000;
        sim.agent.stateSince = now - def.since * 1000;
      }
      if (def.column === "running") sim.agent.stateSince = now - def.since * 1000;
    }
    if (this.variant === "forge") {
      // kanban ends its turn presenting the board's test report (a `presented` notification); the director asks for a new version now and then
      this.sims.get("kanban")?.resume([...kanbanTurn(), ...boardReportSteps(1)], 2500);
      // `?demo&busy=N`: pool coordinates N live subagents instead (the scroll lab's load, ./busy).
      const busy = busyKnob();
      this.sims.get("pool")?.resume(busy > 0 ? busyTurn(busy) : poolTurn(), busy > 0 ? BUSY_BACKDATE_MS : 4000);
      // ci opens in a traced bash call's `sleep 30`, then watches the warm CI run
      this.sims.get("ci")?.resume(ciTurn(), LV_BACKDATE_MS);
      // quota waits out a 429: it is already in omp's retry wait when the demo opens, and has been quiet for 3 minutes
      const quota = this.sims.get("quota");
      quota?.resume(quotaTurn());
      quota?.tick(0);
      if (quota) quota.agent.live = { ...quota.agent.live, lastEventAt: now - 200_000 };
      // reconnect's draft PR conflicts with main: Review offers "Rebase onto origin/main and resolve"
      this.prs.set("w6", { number: 142, url: "https://github.com/demo/teleflock/pull/142", title: "Auto-reconnect SSH and resume herdr attach", state: "OPEN", draft: true, mergeable: true, checks: { passed: 9, failed: 0, pending: 0 }, createdAt: now - 1_500_000, problem: "conflicts" });
      // gobump's branch was merged: pushed (nothing ahead), so Done offers "Delete worktree"
      this.prs.set("w13", { number: 91, url: "https://github.com/demo/api-gateway/pull/91", title: "Bump Go to 1.25 and drop deprecated helpers", state: "MERGED", draft: false, createdAt: now - 3_000_000 });
      const gobump = this.wss.get("w13")?.ws.repo;
      if (gobump) gobump.ahead = 0;
      // linear's merge request on GitLab (omp-plugins): its work committed and pushed, the pipeline runs (`gitlabView`)
      this.sims.get("linear")?.commit();
      const linear = this.wss.get("w18")?.ws.repo;
      const plugins = repoByName("omp-plugins");
      if (linear && plugins) {
        linear.ahead = 0;
        const headSha = `${linear.head ?? ""}${new Rng(hash("w18:head")).hex(40)}`.slice(0, 40);
        this.prs.set("w18", { number: 23, url: prUrlOf(plugins, 23), title: "Linear tool: sync issue states from the agent's todos", state: "OPEN", draft: false, createdAt: now - 240_000, forge: "gitlab", headSha });
      }
      // rss's pull request only waits for the merge: pushed, green, and clean against main
      this.sims.get("rss")?.commit();
      const rss = this.wss.get("w20")?.ws.repo;
      if (rss) {
        rss.ahead = 0;
        const headSha = `${rss.head ?? ""}${new Rng(hash("w20:head")).hex(40)}`.slice(0, 40);
        this.prs.set("w20", { number: 34, url: "https://github.com/demo/marketing-site/pull/34", title: "RSS feed for the blog", state: "OPEN", draft: false, createdAt: now - 11_300_000, headSha });
      }
      this.seedActivity(defs);
      this.usageTotals = { costUsd: 18.42, tokens: 2_310_000, input: 2_080_000, output: 230_000 };
      // before parking, which parks the done chat
      if (this.chats) this.seedChats(this.chats);
      this.parking.seed();
      seedNotes((id) => this.sims.get(id)?.agent, now);
      this.prFeedbackSim().seed();
      this.resumes.seed();
      this.refusals.seed();
      this.replies.seed();
      const repliesInfo = this.replies.info();
      if (repliesInfo) this.info = { ...this.info, replies: repliesInfo };
      this.decide.seed();
      seedOmpPrompts({ now: () => this.now(), seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)) });
      seedAskForms({ now: () => this.now(), seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)) });
      seedMcpFailures({ now: () => this.now(), seedSim: (def, wsId) => this.addAgent(def, wsId, this.addPane(wsId, null)) });
      if (readNextKnob()) for (const s of this.sims.values()) if (s.agent.column === "review" && s.agent.autoResume?.status !== "waiting") this.archive(s, true);
    } else {
      this.usageTotals = { costUsd: 1.31, tokens: 160_000, input: 140_000, output: 20_000 };
      this.sims.get("render")?.resume(renderTurn());
    }
    for (const id of this.sims.keys()) this.dirtyAgents.delete(id);
    this.dirtyMeta.clear();
    this.builtAt = now;
  }

  private addWorkspace(repoName: string | undefined, branch: string | undefined, worktree: boolean, order: number, id?: string, shellPane = false, cwdOverride?: string, label?: string): WsModel {
    const repo = repoName ? repoByName(repoName) : undefined;
    const wsId = id ?? `w${this.nextWs++}`;
    const path = cwdOverride ?? (repo ? (worktree ? `${WORKTREES}/${repo.name}/${slug(branch ?? "main")}` : repo.root) : `${HOME}`);
    const primary = worktree && repo ? [...this.wss.values()].find((m) => m.repo === repo && !m.ws.worktree) : undefined;
    const panes = [`${wsId}:p1`];
    const shellPanes: string[] = [];
    if (shellPane) {
      panes.push(`${wsId}:p2`);
      shellPanes.push(`${wsId}:p2`);
    }
    const tab: Tab = { id: `${wsId}:t1`, label: "main", panes: panes.map((p, i) => ({ id: p, terminalId: `term-${p.replace(":", "-")}`, title: i === 0 ? "omp" : "zsh", cwd: path, focused: i === 0 })) };
    // forge's tf-hostd (≥ 0.10.0) says where each repository is hosted; studio-pc's predates it
    const forge = repo && this.variant === "forge" ? repoForge(repo) : undefined;
    const ws: Workspace = {
      id: wsId,
      label: label ?? (worktree ? slug(branch ?? "") : (repo?.name ?? path.split("/").pop() ?? "workspace")),
      cwd: path,
      repo: repo ? { root: repo.root, name: repo.name, branch, head: new Rng(hash(path)).hex(7), dirty: 0, ahead: worktree ? 3 : 0, behind: 0, remoteUrl: repo.remote, ...(forge ? { forge } : {}) } : undefined,
      worktree: worktree ? { path, branch, primaryWorkspaceId: primary?.ws.id } : undefined,
      tabs: [tab],
      rollup: "idle",
      order,
    };
    const model: WsModel = { ws, repo, path, shellPanes };
    this.wss.set(wsId, model);
    if (repo && branch && !this.branchesOf(repo).includes(branch)) this.newBranches.push(`${repo.name}\u0000${branch}`);
    this.dirtyWs.add(wsId);
    return model;
  }

  /** Branches created on this host (the static repo data is shared and never mutated). */
  private readonly newBranches: string[] = [];

  private branchesOf(repo: RepoDef): string[] {
    const extra = this.newBranches.filter((b) => b.startsWith(`${repo.name}\u0000`)).map((b) => b.slice(repo.name.length + 1));
    return [...repo.branches, ...extra];
  }

  private addAgent(def: AgentDef, wsId: string, paneId?: string): AgentSim {
    const m = this.wss.get(wsId);
    if (!m) throw apiError("not_found", `workspace ${wsId} not found`);
    const pane = paneId ?? (m.ws.tabs[0]?.panes[0]?.id as string);
    const sim = new AgentSim(this, def, pane, pane.split(":")[0] + ":t1", { id: wsId, cwd: m.path, repo: m.repo?.name, branch: m.ws.repo?.branch });
    // hostd ≥ 0.10.3 with omp ≥ 19.8.2 (./btw).
    if (this.variant === "forge" && sim.caps.btw) sim.caps = { ...sim.caps, btwInject: true, btwAside: true };
    this.sims.set(def.id, sim);
    sim.chatInfo = () => this.agentChat.info(sim);
    for (const tab of m.ws.tabs) for (const p of tab.panes) if (p.id === pane) p.agentId = def.id;
    this.dirtyWs.add(wsId);
    this.agentChanged(def.id);
    return sim;
  }

  private seedActivity(defs: AgentDef[]): void {
    const now = this.now();
    const add = (agentId: string, kind: ActivityKind, title: string, ago: number, detail?: string) =>
      this.activityLog.push({ id: `act-${this.nextAct++}`, at: now - ago * 1000, agentId, agentName: agentId, kind, title, detail });
    for (const d of defs) {
      add(d.id, "started", `${d.id} started`, d.age, d.title);
      if (d.column === "done") {
        add(d.id, "finished", `${d.id} finished`, d.since + 600);
        add(d.id, "committed", `${d.id}: ${d.line ?? "merged"}`, d.since + 120);
        add(d.id, "archived", `${d.id} archived`, d.since);
      }
      if (d.column === "review") add(d.id, "finished", `${d.id} finished`, d.since, d.line);
      if (d.column === "needs") add(d.id, "asked", `${d.id} asked a question`, d.since);
    }
    add("pool", "compacted", "Server compacted", 1400, "342K → 61K tokens");
    add("pool", "modelChanged", "pool switched to gpt-5.5 · xhigh", 1700);
    add("kanban", "toolError", "kanban: bun test src/board failed", 30, "9 failing");
    add("reconnect", "committed", "reconnect committed", 1600, "resume herdr attach after network change");
    // Older history for paging.
    const older: [ActivityKind, string][] = [
      ["finished", "finished a turn"],
      ["prompted", "prompted"],
      ["committed", "committed"],
      ["answered", "answered"],
    ];
    for (let i = 0; i < 60; i++) {
      const d = defs[i % defs.length] as AgentDef;
      const [kind, verb] = older[i % older.length] as [ActivityKind, string];
      add(d.id, kind, `${d.id} ${verb}`, 90_000 + i * 2400);
    }
    this.activityLog.sort((a, b) => b.at - a.at);
  }

  // ---------------------------------------------------------------- SimHost

  session(agentId: string, ev: SessionEvent): void {
    if (!this.online || !this.subscribed.has(agentId)) return;
    this.env.emit({ type: "session", hostId: this.id, agentId, ev });
  }

  /** The collision radar (`./radar`), made on first use; each change goes out in `HostInfo.radar`. */
  private radarSim(): DemoRadar {
    return (this.radar ??= new DemoRadar({
      now: () => this.now(),
      hostname: () => this.info.hostname,
      agents: () =>
        [...this.sims.values()].map((s) => {
          const m = this.wss.get(s.agent.workspaceId);
          return {
            id: s.agent.id,
            column: s.agent.column,
            archived: s.agent.archived,
            chat: s.agent.chat === true,
            stateSince: s.agent.stateSince,
            path: m?.repo ? m.path : undefined,
            remote: m?.repo?.remote,
            files: s.branchFiles(),
          };
        }),
      publish: (radar) => {
        this.info = { ...this.info, radar };
        if (!this.online) return;
        this.rev += 1;
        this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
      },
    }));
  }

  agentChanged(agentId: string): void {
    this.dirtyAgents.add(agentId);
  }

  metaChanged(agentId: string): void {
    this.dirtyMeta.add(agentId);
  }

  pulse(agentId: string, kind: PulseKind, n: number): void {
    const cur = this.pulses.get(agentId);
    const rank: Record<PulseKind, number> = { state: 4, token: 3, tool: 2, thinking: 1, event: 0 };
    if (!cur) this.pulses.set(agentId, { kind, n });
    else this.pulses.set(agentId, { kind: rank[kind] > rank[cur.kind] ? kind : cur.kind, n: cur.n + n });
  }

  /** PR feedback (`./prFeedback`), made on first use; each change goes out in `HostInfo.prFeedback`. */
  private prFeedbackSim(): DemoPrFeedback {
    return (this.prFeedback ??= new DemoPrFeedback({
      now: () => this.now(),
      after: (ms, fn) => this.env.clock.after(ms, fn),
      publish: (prFeedback) => {
        const info: HostInfo = { ...this.info, prFeedback };
        if (!prFeedback) delete info.prFeedback;
        this.info = info;
        // Where agents review what the user is asked to review is one of its settings.
        this.pulls?.changed();
        if (!this.online) return;
        this.rev += 1;
        this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
      },
      prompt: (agentId, text) => this.dispatch("agent.prompt", { agentId, text, images: [], delivery: "followUp" }),
      parked: (agentId) => !!this.sims.get(agentId)?.agent.parked,
      notify: (notification) => {
        if (this.online) this.env.emit({ type: "notify", hostId: this.id, notification });
      },
      activity: (agentId, title, detail) => this.activity(agentId, "prompted", title, detail),
    }));
  }

  /** The pull request sets (`./pulls`), made on first use; each change goes out in `HostInfo.pulls`. */
  private pullsSim(): DemoPulls {
    return (this.pulls ??= new DemoPulls({
      now: () => this.now(),
      after: (ms, fn) => this.env.clock.after(ms, fn),
      publish: (pulls) => {
        this.info = { ...this.info, pulls };
        if (!this.online) return;
        this.rev += 1;
        this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
      },
      deliver: (agentId, text, steps) => {
        const sim = this.ompSim(agentId);
        if (sim.agent.parked) this.dispatch("agent.prompt", { agentId, text, images: [], delivery: "auto" });
        else if (sim.agent.state === "working") sim.steer(text);
        else sim.startTurn(text, { steps });
      },
      device: () => this.env.device?.() || "this device",
      sessionOf: (agentId) => this.sims.get(agentId)?.agent.omp?.sessionId,
      agentOf: (sessionId) => [...this.sims.values()].find((s) => s.agent.omp?.sessionId === sessionId)?.agent,
      read: (ids) => this.env.notificationsRead?.(this.id, ids),
      reviewRepos: () => this.prFeedbackSim().reviewRepos(),
      startReview: (name, branch, text, steps) => {
        const { agent } = this.worktreeCreate({ cwd: `${HOME}/code/teleflock`, branch, agent: { kind: "omp", name } }) as { agent: { agentId: string } };
        this.env.clock.after(1_500, () => this.sims.get(agent.agentId)?.startTurn(text, { steps }));
        return agent.agentId;
      },
      endReview: (agentId, over) => {
        const sim = this.sims.get(agentId);
        const path = sim?.agent.cwd;
        if (!sim || !path) return over();
        if (sim.busy) sim.abort();
        this.dispatch("agent.archive", { agentId, archived: true, close: true });
        this.env.clock.after(PARK_GRACE_MS + 1_000, () => {
          if (!sim.agent.archived) return over(`you brought ${sim.agent.name} back`);
          this.worktreeRemovePath(path, false, false);
          over();
        });
      },
      notify: (agentId, title, body, id) => this.notify(agentId, "info", title, body, undefined, undefined, id),
    }));
  }

  notify(agentId: string, kind: NotifyKind, title: string, body: string, ui?: UiRequest, actions?: Notification["actions"], id?: string): void {
    if (!this.online) return;
    const asking = kind === "needs" ? this.sims.get(agentId) : undefined;
    const note = asking ? this.decide.needsNote(asking) : null;
    const notification: Notification = {
      id: id ?? `n-${this.id}-${this.nextNotif++}`,
      at: this.now(),
      kind,
      agentId,
      title,
      body: note ? `${body}\n${note}` : body,
      requestId: ui?.id,
      actions:
        actions ??
        (ui
          ? ui.options.slice(0, 3).map((o) => ({ id: o.id, label: o.label, answer: { choices: [o.id], cancel: false, chat: false } }))
          : [{ id: "open", label: "Open" }]),
    };
    this.env.emit({ type: "notify", hostId: this.id, notification });
  }

  activity(agentId: string, kind: ActivityKind, title: string, detail?: string, agentName?: string): void {
    const name = agentName ?? this.sims.get(agentId)?.agent.name ?? agentId;
    this.activityLog.unshift({ id: `act-${this.nextAct++}`, at: this.now(), agentId, agentName: name, kind, title, detail });
    if (this.activityLog.length > 600) this.activityLog.length = 600;
  }

  usage(tokensIn: number, tokensOut: number, usd: number): void {
    this.usageTotals = {
      costUsd: this.usageTotals.costUsd + usd,
      tokens: this.usageTotals.tokens + tokensIn + tokensOut,
      input: this.usageTotals.input + tokensIn,
      output: this.usageTotals.output + tokensOut,
    };
    this.usageDirty = true;
  }


  termWrite(agentId: string, text: string): void {
    for (const t of this.terms.values()) if (t.agentId === agentId) t.agentOutput(text);
  }

  repoFiles(agentId: string): { repo: string; files: string[] } {
    const sim = this.sims.get(agentId);
    const repo = sim?.agent.repo ? repoByName(sim.agent.repo) : undefined;
    return { repo: repo?.name ?? "workspace", files: repo?.files ?? [] };
  }

  // ---------------------------------------------------------------- state

  get online(): boolean {
    return this.status.phase === "online";
  }

  private agentsList(): Agent[] {
    return [...this.sims.values()].map((s) => structuredClone(s.agent));
  }

  private rollup(wsId: string): Workspace["rollup"] {
    const states = [...this.sims.values()].filter((s) => s.agent.workspaceId === wsId).map((s) => s.agent.state);
    if (states.includes("blocked")) return "blocked";
    if (states.includes("working")) return "working";
    if (states.includes("done")) return "done";
    return "idle";
  }

  private workspace(m: WsModel): Workspace {
    const dirty = [...this.sims.values()].filter((s) => s.agent.workspaceId === m.ws.id).reduce((n, s) => n + s.files.length, 0);
    return withPaneProcesses(structuredClone({ ...m.ws, rollup: this.rollup(m.ws.id), repo: m.ws.repo ? { ...m.ws.repo, dirty } : undefined }));
  }

  hostState(): HostState {
    return {
      info: { ...this.info, setup: this.setup },
      health: this.health,
      workspaces: [...this.wss.values()].sort((a, b) => a.ws.order - b.ws.order).map((m) => this.workspace(m)),
      agents: this.agentsList(),
      usage: { ...this.usageTotals, costUsd: Math.round(this.usageTotals.costUsd * 100) / 100 },
    };
  }

  private emitSnapshot(): void {
    this.rev += 1;
    this.dirtyAgents.clear();
    this.removedAgents.clear();
    this.dirtyWs.clear();
    this.removedWs.clear();
    this.env.emit({ type: "hostSnapshot", hostId: this.id, rev: this.rev, state: this.hostState() });
  }

  private setPhase(phase: ConnPhase, extra: Partial<ConnStatus> = {}): void {
    const now = this.now();
    const prevOnline = this.online;
    this.status = {
      phase,
      since: now,
      attempt: extra.attempt ?? 0,
      latencyMs: phase === "online" ? 38 + this.rng.int(0, 30) : undefined,
      lastOnlineAt: phase === "online" ? undefined : prevOnline ? now : this.status.lastOnlineAt,
      hostdVersion: this.info.hostdVersion,
      ...extra,
    };
    this.env.emit({ type: "hostStatus", hostId: this.id, status: this.status });
    if (phase === "online") {
      this.everOnline = true;
      this.emitSnapshot();
      // Reopened sessions get fresh snapshots via the client's session.open.
    }
    if (prevOnline && phase !== "online") {
      for (const t of this.terms.values()) t.close("connection lost");
      this.terms.clear();
      this.subscribed.clear();
    }
  }

  private schedule(ms: number, fn: () => void): void {
    this.phaseTimer?.();
    this.phaseTimer = this.env.clock.after(ms, fn);
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.stopTick = this.env.clock.every(TICK, () => this.tick());
    if (this.variant === "forge" && !this.env.connecting) this.connectSequence(false);
    else {
      // Cached snapshot shown stale while the host is unreachable (forge held connecting: a minute after it went).
      this.status =
        this.variant === "forge"
          ? { phase: "connecting", since: this.now(), attempt: 1, lastOnlineAt: this.now() - 60_000, message: `Connecting to ${this.info.hostname}…` }
          : { phase: "offline", since: this.now(), attempt: 0, lastOnlineAt: this.now() - 3 * 3600_000, message: "studio-pc is offline (last seen 3h ago)" };
      this.env.emit({ type: "hostStatus", hostId: this.id, status: this.status });
      this.rev += 1;
      this.env.emit({ type: "hostSnapshot", hostId: this.id, rev: this.rev, state: this.hostState() });
      if (this.variant === "studio") this.schedule(9000, () => this.studioCycle());
    }
  }

  dispose(): void {
    this.stopTick?.();
    this.phaseTimer?.();
    for (const t of this.terms.values()) t.close("host removed");
    this.tools.stop();
    this.herdr.stop();
  }

  /** This app's tf-hostd arrives at a phone's speed, from `share` of it on, then `done`. */
  private bringHostd(share: number, done: () => void): void {
    const total = 12_249_539;
    const hostdUpdate = { version: DEMO_VERSION, sent: Math.round(total * share), total, leftMs: Math.round(((1 - share) * total) / 160) };
    this.status = { ...this.status, hostdUpdate };
    this.env.emit({ type: "hostStatus", hostId: this.id, status: this.status });
    this.schedule(500, () => (share < 1 ? this.bringHostd(Math.min(1, share + 80_000 / total), done) : done()));
  }

  private connectSequence(withAuth: boolean): void {
    const hostd = this.variant === "forge" && !this.everOnline ? readHostdKnob() : null;
    this.setPhase("connecting", { message: `Connecting to ${this.info.hostname}…` });
    this.schedule(350, () => {
      this.setPhase("authenticating", { message: "Tailscale SSH (tailnet identity)" });
      if (hostd === "first") {
        this.schedule(350, () => {
          this.setPhase("deploying", { message: `Uploading tf-hostd ${DEMO_VERSION}…` });
          this.bringHostd(0, () => this.connectSequence(withAuth));
          this.everOnline = true;
        });
        return;
      }
      this.schedule(withAuth ? 300 : 350, () => {
        this.setPhase("starting", { message: "tf-hostd attach --session default" });
        this.schedule(400, () => {
          this.setPhase("online");
          if (hostd === "failed") {
            const error = { code: "io_error", message: "upload bin/tf-hostd failed (exit 1): zstd: error 25 : Write error : No space left on device", retryable: true };
            this.status = { ...this.status, hostdVersion: "0.10.2", hostdUpdate: { version: DEMO_VERSION, sent: 0, total: 0, error } };
            this.env.emit({ type: "hostStatus", hostId: this.id, status: this.status });
          } else if (hostd === "update") {
            this.status = { ...this.status, hostdVersion: "0.10.2" };
            this.bringHostd(0, () => {
              this.setPhase("starting", { message: "Starting tf-hostd…" });
              this.schedule(900, () => this.setPhase("online"));
            });
          }
          if (this.variant === "studio") {
            this.schedule(90_000, () => {
              this.setPhase("reconnecting", { attempt: 1, nextRetryAt: this.now() + 4000, message: "Network changed; reconnecting", error: { code: "not_connected", message: "SSH channel closed (network changed)", retryable: true } });
              this.schedule(4000, () => this.studioCycle());
            });
          }
        });
      });
    });
  }

  /**
   * studio-pc: offline → reconnecting → connecting → hostKey (odd cycles, until trusted) or
   * authenticating → authRequired → error → …
   */
  private studioCycle(): void {
    this.cycle++;
    const attempt = this.cycle;
    this.setPhase("reconnecting", { attempt, nextRetryAt: this.now() + 6000, message: `Retrying in 6s (attempt ${attempt})` });
    this.schedule(6000, () => {
      this.setPhase("connecting", { attempt, message: "Connecting to studio-pc…" });
      this.schedule(1500, () => {
        if (!this.keyTrusted && attempt % 2 === 1) {
          this.askHostKey(attempt);
          return;
        }
        this.setPhase("authenticating", { attempt, message: "Tailscale SSH" });
        this.schedule(1500, () => {
          this.setPhase("authRequired", {
            attempt,
            authUrl: `https://login.tailscale.com/a/${new Rng(this.cycle).hex(12)}`,
            message: "Tailscale SSH check mode: approve this device in your browser",
          });
          this.schedule(25_000, () => {
            this.setPhase("error", { attempt, error: { code: "auth_required", message: "Tailscale check-mode approval timed out", hint: "Open the approval link again, or retry", retryable: true } });
            this.schedule(6000, () => {
              this.setPhase("offline", { attempt, message: "studio-pc is offline" });
              this.schedule(12_000, () => this.studioCycle());
            });
          });
        });
      });
    });
  }

  /** First connection over a non-tailnet address: wait for the user to confirm the key fingerprint. */
  private askHostKey(attempt: number): void {
    const rng = new Rng(hash(`${this.id}:hostkey`));
    let b64 = "";
    for (let i = 0; i < 43; i++) b64 += B64[rng.int(0, 63)];
    this.setPhase("hostKey", {
      attempt,
      message: "Unknown host key for studio-pc.example.net",
      hostKey: { address: "203.0.113.42:22", algorithm: "ssh-ed25519", fingerprint: `SHA256:${b64}` },
    });
    this.schedule(20_000, () => {
      this.setPhase("error", { attempt, error: { code: "transport.hostKeyUnconfirmed", message: "The host key wasn't confirmed", hint: "Reconnect and verify the fingerprint", retryable: true } });
      this.schedule(6000, () => {
        this.setPhase("offline", { attempt, message: "studio-pc is offline" });
        this.schedule(12_000, () => this.studioCycle());
      });
    });
  }

  /** `hosts.trustKey`: pins the presented key and finishes the connection. */
  trustKey(fingerprint: string): void {
    if (this.status.phase !== "hostKey" || this.status.hostKey?.fingerprint !== fingerprint) {
      throw apiError("invalid_params", "That fingerprint isn't the key waiting for confirmation", { hint: "Reconnect and verify the fingerprint again" });
    }
    this.keyTrusted = true;
    this.connectSequence(true);
  }

  connect(): void {
    // Already online or mid-handshake: a repeated connect must not restart the sequence.
    if (this.online || ["connecting", "authenticating", "hostKey", "deploying", "starting"].includes(this.status.phase)) return;
    if (this.variant === "studio" && !this.keyTrusted && this.status.phase !== "authRequired") {
      this.setPhase("connecting", { message: "Connecting to studio-pc…" });
      this.schedule(900, () => this.askHostKey(this.status.attempt));
      return;
    }
    this.connectSequence(this.status.phase === "authRequired");
  }

  /** The user opened the Tailscale approval link. */
  completeAuth(url: string): boolean {
    if (this.status.phase !== "authRequired" || this.status.authUrl !== url) return false;
    this.schedule(1800, () => this.connectSequence(true));
    return true;
  }

  disconnect(): void {
    this.phaseTimer?.();
    this.setPhase("offline", { message: "Disconnected" });
  }

  // ---------------------------------------------------------------- tick

  private tick(): void {
    if (!this.online) return;
    this.tickN++;
    for (const sim of this.sims.values()) sim.tick(TICK);
    this.decide.tick();
    this.idleShells.tick();
    if (this.variant === "forge" && this.tickN % 5 === 0) this.jobsSim().tick();
    // tf-hostd looks at the board every two seconds; edits move a worktree's index.
    if (this.variant === "forge" && this.tickN % 20 === 0) this.radar?.tick();
    const now = this.now();
    // Pulses every tick (≤ 10 Hz).
    if (this.pulses.size) {
      const pulses = [...this.pulses].map(([agentId, p]) => ({ agentId, kind: p.kind, n: p.n }));
      this.pulses = new Map();
      this.env.emit({ type: "pulse", hostId: this.id, at: now, pulses });
    }
    // State patches at 5 Hz.
    if (this.tickN % 2 === 0) this.flushPatch();
    // Session meta at 2.5 Hz.
    if (this.tickN % 4 === 0) {
      // omp's agent mesh moves on its own: its new revision goes out with the host's info.
      const agentMesh = this.agentChat.tickMesh();
      if (agentMesh) {
        this.info = { ...this.info, agentMesh };
        if (this.online) {
          this.rev += 1;
          this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
        }
      }
      // The agent chat moves without a meta change of its own (tf-hostd announces every new revision).
      for (const id of this.subscribed) {
        const sim = this.sims.get(id);
        if (sim && this.agentChat.moved(sim)) this.dirtyMeta.add(id);
      }
      for (const id of this.dirtyMeta) {
        const sim = this.sims.get(id);
        if (sim && this.subscribed.has(id)) this.session(id, { k: "meta", meta: sim.meta() });
      }
      this.dirtyMeta.clear();
    }
    if (this.tickN % 20 === 0) this.jitterHealth();
    if (now - this.lastDirector >= 5000) {
      this.lastDirector = now;
      this.direct();
    }
    if (this.tickN % 10 === 0) this.copyAgent();
  }

  private flushPatch(): void {
    const ops: StatePatch[] = [];
    for (const id of this.removedWs) ops.push({ op: "workspace", id, value: null });
    for (const id of this.dirtyWs) {
      const m = this.wss.get(id);
      if (m) ops.push({ op: "workspace", id, value: this.workspace(m) });
    }
    for (const id of this.removedAgents) ops.push({ op: "agent", id, value: null });
    const touchedWs = new Set<string>();
    for (const id of this.dirtyAgents) {
      const sim = this.sims.get(id);
      if (!sim) continue;
      ops.push({ op: "agent", id, value: structuredClone(sim.agent) });
      touchedWs.add(sim.agent.workspaceId);
    }
    for (const wsId of touchedWs) {
      const m = this.wss.get(wsId);
      if (!m || this.dirtyWs.has(wsId)) continue;
      const rollup = this.rollup(wsId);
      if (rollup !== m.ws.rollup) {
        m.ws.rollup = rollup;
        ops.push({ op: "workspace", id: wsId, value: this.workspace(m) });
      }
    }
    if (this.usageDirty) {
      this.usageDirty = false;
      ops.push({ op: "usage", usage: { ...this.usageTotals, costUsd: Math.round(this.usageTotals.costUsd * 1000) / 1000 } });
    }
    this.dirtyAgents.clear();
    this.removedAgents.clear();
    this.dirtyWs.clear();
    this.removedWs.clear();
    if (!ops.length) return;
    this.rev += 1;
    this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops });
  }

  /** A prune on the Cleanup page freed `bytes` on the host's disk. */
  private freeDisk(bytes: number): void {
    this.health = withFreed(this.health, bytes);
    this.rev += 1;
    this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "health", health: this.health }] });
  }

  /** The Cleanup page's `?demo&prune=restart`: tf-hostd restarted mid-prune, so its `attach` link drops and comes back. */
  private hostdRestarted(): void {
    this.setPhase("reconnecting", {
      attempt: 1,
      nextRetryAt: this.now() + 2500,
      message: "tf-hostd restarted; reconnecting",
      error: { code: "not_connected", message: "tf-hostd attach ended (tf-hostd restarted)", retryable: true },
    });
    this.schedule(2500, () => this.connectSequence(false));
  }

  private jitterHealth(): void {
    const h = this.health;
    const working = [...this.sims.values()].filter((s) => s.agent.state === "working").length;
    const agents = this.loads.next(this.agentsList(), h.cores, this.loadRng);
    const agentsCpu = agents.reduce((n, a) => n + a.cpuPct, 0);
    const target = Math.max(18 + working * 11, agentsCpu + 8);
    // The agents run on the host: it is never less busy, nor uses less memory, than they do.
    const cpu = Math.max(agentsCpu + 2, Math.min(97, h.cpuPct + (target - h.cpuPct) * 0.3 + this.rng.range(-6, 6)), 3);
    this.health = {
      ...h,
      at: this.now(),
      cpuPct: Math.round(Math.min(100, cpu) * 10) / 10,
      load1: Math.round(Math.max(0.1, (cpu / 100) * h.cores * 0.6 + this.rng.range(-0.3, 0.3)) * 100) / 100,
      memUsed: Math.round(Math.max(8e9, agents.reduce((n, a) => n + a.mem, 6e9), Math.min(h.memTotal * 0.9, h.memUsed + this.rng.range(-4e8, 4e8)))),
      diskFree: h.diskFree - this.rng.int(0, 2_000_000),
      uptimeS: h.uptimeS + 2,
      agents,
    };
    if (h.disks) this.health = withVitals(this.health, this.vitalRng);
    this.rev += 1;
    this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "health", health: this.health }] });
  }

  /** Non-omp agent: herdr-only state flips between working and done. */
  private copyAgent(): void {
    const sim = this.sims.get("copy");
    if (!sim) return;
    const now = this.now();
    const a = sim.agent;
    const elapsed = now - a.stateSince;
    if (a.state === "working") {
      a.live = { ...a.live, lastEventAt: now, line: undefined };
      this.pulse("copy", "event", 1);
      this.agentChanged("copy");
      if (elapsed > 70_000) sim.setState("done");
    } else if (a.state === "done" && !a.archived && elapsed > 45_000) {
      sim.setState("working");
    }
  }

  /** Keeps the board alive: re-prompt idle agents, inject questions, resolve stale ones. */
  private direct(): void {
    const now = this.now();
    const sims = [...this.sims.values()].filter((s) => s.omp && s.agent.omp?.link === "live");
    // one that waits on its provider keeps nothing on the board moving
    const running = sims.filter((s) => s.agent.state === "working" && !s.waiting);
    // a question decide for me picks soon (or that waits for no app) is left to it
    const needs = sims.filter((s) => s.agent.state === "blocked" && !this.decide.holds(s));
    if (needs.length) this.noNeedsSince = now;
    if (running.length < 2) {
      // an agent whose pull request is merged, or waits to be, is finished: it keeps showing "Delete worktree", or Next up's
      // "Merge"; a chat is the user's own conversation; one whose last message offers replies keeps them for the user: nobody
      // else messages it
      const idle = sims
        .filter((s) => (s.agent.state === "done" || s.agent.state === "idle") && !s.agent.chat && !s.agent.replies && s.caps.prompt && s.agent.turns > 0 && now - s.agent.stateSince > 20_000 && (this.prs.get(s.agent.workspaceId)?.draft ?? true) && !this.resumes.holds(s))
        .sort((a, b) => Number(a.agent.archived) - Number(b.agent.archived) || a.agent.stateSince - b.agent.stateSince)[0];
      if (idle) idle.startTurn(DIRECTOR_PROMPTS[this.promptIdx++ % DIRECTOR_PROMPTS.length] as string, { author: OTHER_DEVICE });
    }
    if (!needs.length && now - this.noNeedsSince > 40_000) {
      const target = running.find((s) => s.acceptsInjection);
      if (target) {
        target.injectNext(injectedAsk(this.askKind++, target.agent.name));
        this.noNeedsSince = now;
      }
    }
    for (const s of needs) {
      const p = s.pending;
      if (p && !this.seenRequests.has(p.request.id)) this.seenRequests.set(p.request.id, now);
      if (p && now - (this.seenRequests.get(p.request.id) ?? now) > 240_000) {
        const rec = p.request.options.find((o) => o.recommended) ?? p.request.options[0];
        s.answer(p.request.id, { choices: rec ? [rec.id] : [], text: rec ? undefined : "Looks good, go ahead.", cancel: false, chat: false }, OTHER_DEVICE);
      }
    }
    const review = sims.filter((s) => s.agent.column === "review" && s.agent.turns > 0 && s.agent.stateSince >= this.builtAt && !this.resumes.holds(s)).sort((a, b) => a.agent.stateSince - b.agent.stateSince);
    if (review.length > 3) {
      const oldest = review[0] as AgentSim;
      if (now - oldest.agent.stateSince > 60_000) this.archive(oldest, true, OTHER_DEVICE);
    }
  }

  private archive(sim: AgentSim, archived: boolean, author = "You"): void {
    sim.agent.archived = archived;
    if (archived) sim.dropHeld();
    if (sim.agent.state !== "working" && sim.agent.state !== "blocked") {
      sim.agent.column = archived ? "done" : "review";
      sim.agent.stateSince = this.now();
    }
    this.pulse(sim.agent.id, "state", 1);
    this.agentChanged(sim.agent.id);
    this.activity(sim.agent.id, archived ? "archived" : "unarchived", `${author} ${archived ? "archived" : "unarchived"} ${sim.agent.name}`);
  }

  // ---------------------------------------------------------------- methods

  async call(method: string, params: unknown): Promise<unknown> {
    if (!this.online) {
      throw apiError("not_connected", `${this.info.hostname} is ${this.status.phase}`, { hint: this.status.phase === "authRequired" ? "Approve the Tailscale check-mode link, then retry" : "Reconnect the host and retry", retryable: true });
    }
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === "ai.complete") return this.aiComplete(p);
    if (method === "ai.prewarm") return { ready: true };
    // Demo calls answer within their first request: there is never one to wait for or stop.
    if (method === "ai.wait") throw apiError("not_found", "This host no longer has that AI call (it ended a while ago, or the host restarted)");
    if (method === "ai.cancel") return { cancelled: false };
    // session.open takes its snapshot (and subscribes) as it answers: an event in between would
    // reach the app before the session it belongs to, and be dropped there.
    const open = method === "session.open";
    const cached = open && typeof p.agentId === "string" ? this.cachedSessions.get(p.agentId) : undefined;
    if (cached) this.env.emit({ type: "session", hostId: this.id, agentId: p.agentId as string, ev: { k: "reset", snapshot: cached } });
    const out = open ? undefined : this.dispatch(method, p);
    // Small, realistic latency so spinners show briefly (creating a worktree takes a moment).
    const latency =
      this.lag > 0 && (open || method === "session.history")
        ? this.lag
        : method === "worktree.create"
          ? 350
          : method.startsWith("git.") || method.startsWith("gh.") || method.startsWith("glab.")
            ? 180
            : 40;
    await new Promise<void>((resolve) => this.env.clock.after(latency, resolve));
    return open ? this.dispatch(method, p) : out;
  }

  /** `ai.complete`: deterministic answers after 600–1400 ms (`./ai`; a `ramble` by its role's speed). */
  private async aiComplete(p: Record<string, unknown>): Promise<AiCompleteResult> {
    const task = this.str(p, "task");
    const prompt = this.str(p, "prompt");
    this.str(p, "system");
    const role = typeof p.role === "string" ? p.role : "tiny";
    const ms = demoAiLatency(prompt, task, role);
    await new Promise<void>((resolve) => this.env.clock.after(ms, resolve));
    return { ...demoAiComplete(task, prompt), ms, role };
  }

  private sim(agentId: unknown): AgentSim {
    const s = typeof agentId === "string" ? this.sims.get(agentId) : undefined;
    if (!s) throw apiError("not_found", `agent ${String(agentId)} not found`);
    return s;
  }

  private ompSim(agentId: unknown): AgentSim {
    const s = this.sim(agentId);
    if (!s.omp) throw apiError("unsupported", `${s.agent.name} is a ${s.agent.kind} agent; only the terminal is available`, { hint: "Open the terminal" });
    if (s.agent.omp?.link !== "live") throw apiError("not_connected", "This omp session isn't shared with TeleFlock", { hint: "Connect it to enable the transcript and controls" });
    return s;
  }

  private str(p: Record<string, unknown>, key: string): string {
    const v = p[key];
    if (typeof v !== "string") throw apiError("invalid_params", `missing ${key}`);
    return v;
  }

  private dispatch(method: string, p: Record<string, unknown>): unknown {
    // before parking: a parked or ended chat is deleted like a live one
    if (method.startsWith("chat.")) {
      if (!this.chats) throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.chats.call(method, p);
    }
    // before parking too: a Done agent's PR feedback revives it (Revive & address), as tf-hostd's does
    if (method.startsWith("prFeedback.")) {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.prFeedbackSim().call(method, p);
    }
    if (method === "agent.answer" && String(p.requestId).startsWith("prfb:")) return this.prFeedbackSim().answer(p);
    // and too: a parked agent takes a note like any other
    if (method === "agent.setNote") {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      const { agent } = this.sim(p.agentId);
      setNote(agent, this.str(p, "text"), this.now(), this.env.device?.() || "this device");
      this.agentChanged(agent.id);
      return {};
    }
    const parked = this.parking.call(method, p);
    if (parked !== undefined) return parked;
    const resumed = this.resumes.call(method, p);
    if (resumed !== undefined) return resumed;
    const replied = this.replies.call(method, p);
    if (replied !== undefined) return replied;
    const refused = this.refusals.call(method, p);
    if (refused !== undefined) return refused;
    const toolPolicy = this.agentTools.call(method, p);
    if (toolPolicy !== undefined) return toolPolicy;
    const decided = this.decide.call(method, p);
    if (decided !== undefined) return decided;
    const searched = this.searches.call(method, p);
    if (searched !== undefined) return searched;
    if (method.startsWith("automation.")) return (this.automations ??= new DemoAutomations({ supported: this.variant === "forge", now: () => this.now(), herdrSession: this.info.herdrSession, call: (m, q) => this.dispatch(m, q) })).call(method, p);
    if (method.startsWith("radar.")) {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.radarSim().call(method, p);
    }
    // Issue and pull request references (./forgeRefs): studio-pc plays a tf-hostd before 0.10.0.
    if (method.startsWith("forge.")) {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return demoForge(method, p, this.now());
    }
    // Suggest work (./suggest): studio-pc plays a tf-hostd before 0.10.0.
    if (method === "suggest.work") {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return demoSuggest(p as unknown as SuggestWorkParams, this.now());
    }
    if (method === "suggest.peek") {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return demoSuggestPeek(p as unknown as SuggestPeekParams);
    }
    if (method.startsWith("pulls.")) {
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.pullsSim().call(method, p);
    }
    if (method.startsWith("upload.")) return (this.uploads ??= new DemoUploads(this.env.clock, HOME)).call(method, p);
    if (method === "session.artifacts" || method === "session.artifact" || method === "session.writeLocal" || method === "session.context") {
      const sim = this.sim(p.agentId);
      return demoInsight(method, p, sim.agent, this.now(), HOME, sim.items);
    }
    if (method === "session.agentChat") return this.agentChat.page(this.ompSim(p.agentId), p);
    if (method === "host.agentMesh") return this.agentChat.meshPage();
    if (method.startsWith("host.clientSettings")) {
      if (!this.clientSettings) throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.clientSettings.call(method, p);
    }
    if (method === "session.digest") {
      // studio-pc plays a tf-hostd before 0.9.1: Name it again names its agents from their latest task
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      const sim = this.ompSim(p.agentId);
      return demoDigest(sim.items, sim.meta());
    }
    if (method === "session.vocabulary") {
      // studio-pc plays a tf-hostd before 0.10.0: dictation there knows the app's own names only
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return demoVocabulary(typeof p.agentId === "string" ? this.ompSim(p.agentId).items : []);
    }
    if (method === "session.dictationContext") {
      // studio-pc plays a tf-hostd before 0.10.3: Rambler reads there what the app holds of a session
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.dictationContext(p);
    }
    if (method === "session.subagentDigest") {
      // studio-pc plays a tf-hostd before 0.10.0: hover cards summarise its subagents from the roster alone
      if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
      return demoSubagentDigest(this.subagentTranscript(this.ompSim(p.agentId), this.str(p, "subagentId")).items);
    }
    if (method.startsWith("jobs.") || method.startsWith("services.")) return this.jobsSim().call(method, p);
    if (method.startsWith("cleanup.idleShells")) return this.idleShells.call(method, p);
    if (method.startsWith("cleanup."))
      return (this.cleanup ??= new DemoCleanup({
        supported: this.variant === "forge",
        clock: this.env.clock,
        state: () => this.hostState(),
        call: (m, q) => this.dispatch(m, q),
        freed: (bytes) => this.freeDisk(bytes),
        restarted: () => this.hostdRestarted(),
      })).call(method, p);
    if (method.startsWith("auth.")) return this.auth.call(method, p);
    if (method.startsWith("accounts.")) return this.accounts.call(method, p);
    if (method.startsWith("gh.auth") || method === "git.identity" || method === "git.setIdentity") return this.github.call(method, p);
    if (method.startsWith("glab.")) {
      if (!this.gitlab) throw apiError("unknown_method", `unknown method \`${method}\``);
      return this.gitlab.call(method, p);
    }
    if (method.startsWith("notify.")) return (this.notifyRouting ??= new DemoNotify({ supported: this.variant === "forge", now: () => this.now() })).call(method, p);
    if (method.startsWith("hostSync.")) return demoHostSync(this, () => ({ id: this.id, variant: this.variant, clock: this.env.clock, agents: () => this.agentsList(), ompVersion: () => this.info.omp?.version })).call(method, p);
    if (method.startsWith("mcp.")) {
      const answer = (this.mcp ??= new DemoMcp({
        supported: this.variant === "forge",
        clock: this.env.clock,
        home: HOME,
        agents: () => this.agentsList(),
        auth: this.auth,
        ompVersion: () => this.info.omp?.version,
        folderExists: (path) => this.isDir(path),
        signedIn: (s) => {
          // tf-hostd keeps the newest sign-in per definition and tells every device (`HostInfo.mcpSignIns`).
          const kept = (this.info.mcpSignIns ?? []).filter((x) => !(x.name === s.name && x.scope === s.scope && x.path === s.path));
          this.info = { ...this.info, mcpSignIns: [...kept, s].slice(-32) };
          if (!this.online) return;
          this.rev += 1;
          this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: { ...this.info, setup: this.setup } }] });
        },
      })).call(method, p);
      // tf-hostd sends a reload's follow-up once the reload ran (a failed MCP call's "Tell the agent to retry"): now when
      // the session is idle, else it holds it in the session's queue until the turn ends.
      if (method === "mcp.reloadSession" && typeof p.followUp === "string" && p.followUp.trim()) {
        const sim = this.ompSim(p.agentId);
        if (sim.agent.state === "working") sim.holdAfterReload(p.followUp, mcpRetryTurn(sim.agent.id, p.followUp));
        else this.deliverPrompt(sim, { text: p.followUp, delivery: "followUp" });
      }
      return answer;
    }
    if (method.startsWith("skills.") || method.startsWith("plugins."))
      return (this.plugins ??= new DemoPlugins({
        supported: this.variant === "forge",
        clock: this.env.clock,
        home: HOME,
        agents: () => this.agentsList(),
        ompVersion: () => this.info.omp?.version,
        folderExists: (path) => this.isDir(path),
        upload: (id) => this.uploads?.finishedFile(id),
      })).call(method, p);
    if (method.startsWith("rules.")) return this.rulesSim().call(method, p);
    switch (method) {
      case "state.get":
        return this.hostState();
      case "session.open": {
        const sim = this.ompSim(p.agentId);
        this.subscribed.add(sim.agent.id);
        return sim.snapshot(typeof p.limit === "number" ? p.limit : 200);
      }
      case "session.close":
        if (typeof p.agentId === "string") {
          this.subscribed.delete(p.agentId);
          const sim = this.sims.get(p.agentId);
          if (this.lag > 0 && sim?.agent.omp?.link === "live") this.cachedSessions.set(p.agentId, sim.snapshot(200));
        }
        return {};
      case "session.watchTree":
        return {}; // every demo snapshot and meta carries the tree
      case "session.history":
        return this.ompSim(p.agentId).history(this.str(p, "cursor"), typeof p.limit === "number" ? p.limit : 100);
      case "session.subagentTranscript":
        return this.subagentTranscript(this.ompSim(p.agentId), this.str(p, "subagentId"));
      case "agent.prompt":
        return this.prompt(p);
      case "agent.abort":
        this.ompSim(p.agentId).abort();
        return {};
      case "agent.secretSend":
      case "agent.secrets":
      case "agent.secretDelete":
        return demoSecrets(this, { sim: (id) => simSecrets(this.ompSim(id)), prompt: (q) => this.prompt(q), metaChanged: (id) => this.metaChanged(id), now: () => this.now() }).call(method, p);
      case "agent.answer": {
        // `back` (multi-question asks) is refused with `invalid_params` where the question has no `step.canBack`,
        // an ask form's `skip` / `finish` where it has no `step.canSkip` / `canFinish`, a `note` where no `step.canNote`.
        const sim = this.ompSim(p.agentId);
        const answer = p.answer as { choices?: string[]; text?: string; cancel?: boolean; chat?: boolean; back?: boolean; skip?: boolean; finish?: boolean; note?: string } | undefined;
        // A secret (§3.38): the value goes to the session's secrets as its size alone; the demo agent never sees it.
        const secretAsk = sim.pendingSecret(this.str(p, "requestId"));
        if (secretAsk && answer && !answer.cancel) {
          if (!answer.text) throw apiError("invalid_params", "this dialog asks for a secret: send it as text, or decline");
          storeDemoSecret(simSecrets(sim), secretAsk.name ?? "SECRET", new TextEncoder().encode(answer.text).length, "requested", secretAsk.reason, this.now());
          answer.text = undefined;
          this.metaChanged(sim.agent.id);
        }
        const ok = sim.answer(this.str(p, "requestId"), {
          choices: answer?.choices ?? [],
          text: answer?.text,
          cancel: answer?.cancel ?? false,
          chat: answer?.chat ?? false,
          back: answer?.back === true,
          skip: answer?.skip === true,
          finish: answer?.finish === true,
          note: answer?.note,
        });
        if (!ok) throw apiError("not_found", "That question was already answered", { hint: "Refresh the card" });
        return {};
      }
      case "agent.setModel": {
        const sim = this.ompSim(p.agentId);
        const m = modelByRef(this.str(p, "model"));
        if (!m) throw apiError("invalid_params", `Unknown model ${String(p.model)}`, { hint: "Pick one from host.models" });
        sim.model = { provider: m.provider, id: m.id, label: m.label };
        if (typeof p.thinking === "string") sim.thinking = p.thinking as AgentSim["thinking"];
        this.control(sim, `Model: ${m.label}${sim.thinking ? ` · ${sim.thinking}` : ""}`);
        this.activity(sim.agent.id, "modelChanged", `${sim.agent.name} switched to ${m.label}`);
        this.onDefault.delete(sim.agent.id);
        this.refreshFresh();
        return {};
      }
      case "agent.setThinking": {
        const sim = this.ompSim(p.agentId);
        sim.thinking = this.str(p, "level") as AgentSim["thinking"];
        this.control(sim, `Thinking: ${sim.thinking}`);
        return {};
      }
      case "agent.getRoleModels":
        return this.roleModels(this.roleSim(p.agentId));
      case "agent.setRoleModels":
        return this.setRoleModels(p);
      case "agent.setFast": {
        const sim = this.ompSim(p.agentId);
        sim.fast = Boolean(p.on);
        this.control(sim, `Fast mode ${sim.fast ? "on" : "off"}`);
        return {};
      }
      case "agent.setPlan": {
        const sim = this.ompSim(p.agentId);
        // As hostd ≥ 0.10.0: omp ≥ 19.6's precise mode excludes plan mode.
        if (p.on && sim.precise) throw apiError("unsupported", "Precise mode is on", { hint: "Leave it first (/precise): plan and precise modes exclude each other" });
        sim.mode = p.on ? "plan" : "normal";
        this.control(sim, p.on ? "Plan mode on" : "Plan mode off");
        return {};
      }
      case "agent.goal":
        return this.goal(p);
      case "agent.compact":
      case "agent.handoff": {
        // tf-hostd ≥ 0.10.2 answers once omp is at it, an older one once omp is done.
        const shown = this.variant === "forge";
        const over = this.ompSim(p.agentId).compact(typeof p.instructions === "string" ? p.instructions : undefined, method === "agent.handoff", shown);
        return shown ? { running: true } : over;
      }
      case "agent.compactCancel":
        if (this.variant !== "forge") throw apiError("unknown_method", `unknown method \`${method}\``);
        if (!this.ompSim(p.agentId).cancelCompaction()) throw apiError("not_found", "omp is not compacting this session any more");
        return {};
      case "agent.rename": {
        const sim = this.ompSim(p.agentId);
        sim.agent.title = this.str(p, "title");
        this.control(sim, `Renamed: ${sim.agent.title}`);
        return {};
      }
      case "agent.fork":
        return this.fork(p);
      case "agent.branch":
      case "agent.navigate": {
        const sim = this.ompSim(p.agentId);
        this.control(sim, method === "agent.branch" ? `Branched from ${String(p.entryId)}` : `Moved to ${String(p.entryId)} in the session tree`);
        return {};
      }
      case "agent.newSession": {
        const sim = this.ompSim(p.agentId);
        if (sim.busy) throw apiError("busy", "The agent is working", { hint: "Stop it first", retryable: true });
        sim.newSession();
        sim.note("mode", "New session");
        return {};
      }
      case "agent.export":
        return { path: `${HOME}/.omp/agent/exports/${this.ompSim(p.agentId).agent.id}-${this.now()}.html` };
      case "agent.btw":
        return this.btws.ask(this.ompSim(p.agentId), p);
      case "agent.btwCancel":
        return this.btws.cancel(this.ompSim(p.agentId), this.str(p, "btwId"));
      case "agent.btwHistory":
        return this.btws.history(this.ompSim(p.agentId));
      case "agent.btwInject":
        return this.btws.inject(this.ompSim(p.agentId), p);
      case "agent.slash":
        return this.slash(p);
      case "agent.shell":
        return this.shell(p);
      case "agent.commands": {
        const sim = this.ompSim(p.agentId);
        if (!sim.caps.bridge) throw apiError("unsupported", "Listing custom commands needs the TeleFlock bridge extension in this omp session");
        return { commands: DEMO_CUSTOM_COMMANDS };
      }
      case "agent.undoMessage": {
        const sim = this.ompSim(p.agentId);
        if (!sim.caps.bridge) throw apiError("unsupported", "Taking a message back needs the TeleFlock bridge extension in this omp session");
        const done = sim.undoMessage(this.str(p, "messageId"), p.confirmed === true);
        if (done.outcome === "removed" && this.resumes.holds(sim)) this.resumes.call("agent.autoResumeCancel", { agentId: sim.agent.id });
        return done;
      }
      case "agent.dequeue": {
        const sim = this.ompSim(p.agentId);
        if (!sim.caps.bridge) throw apiError("unsupported", "Pulling back queued messages needs the TeleFlock bridge extension in this omp session");
        return { text: sim.dequeue(p.afterReload === true) };
      }
      case "agent.keys": {
        const sim = this.sim(p.agentId);
        const keys = Array.isArray(p.keys) ? (p.keys as string[]) : [];
        if (keys.some((k) => k === "esc" || k === "ctrl+c")) sim.abort("Interrupted (keys)");
        return {};
      }
      case "agent.subagent":
        return this.subagentCmd(p);
      case "agent.archive": {
        const sim = this.sim(p.agentId);
        this.archive(sim, Boolean(p.archived));
        return {};
      }
      case "agent.connect": {
        const sim = this.sim(p.agentId);
        if (!sim.agent.omp) throw apiError("unsupported", "Not an omp agent");
        if (sim.agent.omp.link === "live") return {};
        sim.agent.omp = { ...sim.agent.omp, link: "connecting", linkReason: "joining", linkVia: "collab", linkSince: this.env.clock.now(), linkError: undefined };
        this.agentChanged(sim.agent.id);
        this.env.clock.after(1600, () => {
          if (!sim.agent.omp) return;
          sim.agent.omp = { ...sim.agent.omp, link: "live", bridge: true, linkReason: undefined, linkVia: "collab", linkSince: this.env.clock.now() };
          sim.caps = { ...sim.caps, prompt: true, steer: true, followUp: true, abort: true, answer: true, model: true, thinking: true, fast: true, plan: true, goal: true, compact: true, rename: true, fork: true, branch: true, tree: true, btw: true, export: true, handoff: true, subagents: true, bridge: true, retry: true, subagentRetry: true, refusalRetry: true };
          this.agentChanged(sim.agent.id);
        });
        return {};
      }
      case "agent.start":
        return this.startAgent(p);
      case "agent.stop":
        return this.stopAgent(p);
      case "agent.renameHandle": {
        const sim = this.sim(p.agentId);
        const name = this.str(p, "name");
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw apiError("invalid_params", "Agent names are lowercase letters, digits, - and _ (max 32), starting with a letter");
        if ([...this.sims.values()].some((s) => s !== sim && s.agent.name === name)) throw apiError("herdr_error", `agent name '${name}' is already taken`);
        sim.agent.name = name;
        this.agentChanged(sim.agent.id);
        return {};
      }
      case "workspace.create":
        return this.workspaceCreate(p);
      case "workspace.rename": {
        const m = this.wsModel(p.workspaceId);
        m.ws.label = this.str(p, "label");
        this.dirtyWs.add(m.ws.id);
        return {};
      }
      case "workspace.close":
        return this.workspaceClose(p);
      case "tab.rename": {
        const { tab, m } = this.findTab(this.str(p, "tabId"));
        const label = this.str(p, "label").trim();
        if (!label) throw apiError("invalid_params", "Tab label can't be empty");
        tab.label = label;
        this.dirtyWs.add(m.ws.id);
        return {};
      }
      case "tab.close": {
        const { tab, m } = this.findTab(this.str(p, "tabId"));
        // Validate before touching anything: a refused close must leave every pane in place.
        const others = m.ws.tabs.filter((t) => t !== tab).reduce((n, t) => n + t.panes.length, 0);
        const linked = this.linkedOf(m);
        if (others === 0 && linked.length) {
          throw apiError("herdr_error", `workspace_group_close_required: closing the last tab closes ${m.ws.label}, which has ${linked.length} linked worktree workspace(s)`, { hint: "Close the whole workspace group instead" });
        }
        if (others === 0) this.closeWs(m);
        else for (const pane of [...tab.panes]) this.closePaneIn(m, pane.id);
        return {};
      }
      case "pane.close": {
        const paneId = this.str(p, "paneId");
        const m = [...this.wss.values()].find((x) => x.ws.tabs.some((t) => t.panes.some((pp) => pp.id === paneId)));
        if (!m) throw apiError("not_found", `pane ${paneId} not found`);
        this.closePaneIn(m, paneId);
        return {};
      }
      case "pane.closeOrAsk":
      case "tab.closeOrAsk":
      case "workspace.closeOrAsk":
        return this.closeOrAsk(method.split(".")[0] as "pane" | "tab" | "workspace", this.str(p, "id"), Boolean(p.stop));
      case "worktree.list":
        return this.worktreeList(this.str(p, "cwd"));
      case "worktree.create":
        return this.worktreeCreate(p);
      case "worktree.remove":
        return this.worktreeRemove(p);
      case "fs.home":
        return { path: HOME };
      case "fs.list":
        return this.fsList(this.str(p, "path"), Boolean(p.hidden));
      case "fs.search":
        return this.fsSearch(this.str(p, "root"), this.str(p, "query"), typeof p.limit === "number" ? p.limit : 50);
      case "fs.read":
        return this.fsRead(this.str(p, "path"), p);
      case "git.status":
        return this.gitStatus(this.str(p, "cwd"));
      case "git.branches":
        return this.gitBranches(this.str(p, "cwd"));
      case "git.diff":
        return this.gitDiff(this.str(p, "cwd"), typeof p.path === "string" ? p.path : undefined);
      case "git.show":
        return this.gitShow(p);
      case "git.commit":
        return this.gitCommit(this.str(p, "cwd"), this.str(p, "message"));
      case "git.push":
        return this.gitPush(this.str(p, "cwd"));
      case "gh.prStatus":
        return this.prStatus(this.str(p, "cwd"));
      case "gh.prCreate":
        return this.prCreate(p);
      case "gh.prMerge":
        return this.prMerge(p);
      case "term.open":
        return this.termOpen(p);
      case "term.resize": {
        const t = this.term(p.termId);
        const grid = { cols: Number(p.cols) || t.cols, rows: Number(p.rows) || t.rows };
        t.resize(grid.cols, grid.rows);
        if (t.mode === "control") {
          this.paneGrids.set(t.paneId, grid);
          for (const o of this.terms.values()) if (o.paneId === t.paneId && o.mode === "observe" && !o.isClosed) o.resize(grid.cols, grid.rows);
        }
        return {};
      }
      case "term.scroll":
        this.term(p.termId);
        return {};
      case "term.close": {
        const t = this.terms.get(String(p.termId));
        if (t) {
          t.close("closed");
          this.terms.delete(t.termId);
        }
        return {};
      }
      case "host.health":
        return this.health;
      case "host.usage":
        // Apps ≥ 0.7.0 ask for a view; older callers get the legacy daily answer.
        if (typeof p.view === "string") return demoUsageReport(this.id, this.variant === "forge", p as UsageParams, this.now(), this.usageTotals);
        return this.usageReport(typeof p.days === "number" ? p.days : 14);
      case "host.limits":
        return this.accounts.limits(true);
      case "host.models":
        // Like omp: no usable credential (every account unlinked or expired), no model.
        return { models: this.accounts.usable() ? MODELS.map(({ inPerM: _i, outPerM: _o, ...m }) => m) : [], roles: this.ompSettings.roles() };
      case "omp.settings":
        return this.ompSettings.get();
      case "omp.settingsSet": {
        const settings = this.ompRecs.settingsChanged(this.ompSettings.set(p.changes));
        // A new default model reaches the agents that follow it with their next message.
        this.refreshFresh();
        return settings;
      }
      case "omp.recommendApply":
        return this.ompRecs.apply(String(p.key));
      case "omp.recommendDecline":
        return this.ompRecs.decline(String(p.key));
      case "omp.settingValues":
        return this.ompSettings.values(p.keys);
      case "host.sessions":
        return { sessions: this.pastSessions(typeof p.cwd === "string" ? p.cwd : undefined, typeof p.limit === "number" ? p.limit : 50) };
      case "host.resume":
        return this.resume(p);
      case "host.setup":
        return this.setup;
      case "host.setupApply":
        return this.setupApply(Array.isArray(p.fixes) ? (p.fixes as string[]) : []);
      case "host.activity":
        return this.activityPage(p);
      case "host.wrapped":
        return demoWrapped(this.id, this.variant === "forge", { since: Number(p.since), until: typeof p.until === "number" ? p.until : undefined }, this.now());
      case "host.toolsUpdate":
      case "host.toolsConfig":
        return this.tools.call(method, p);
      case "host.herdrRestart":
      case "host.herdrLoad":
      case "host.herdrConfig":
        return this.herdr.call(method, p);
      default:
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  private control(sim: AgentSim, text: string): void {
    sim.note("mode", text);
    sim.refreshDerived();
    this.agentChanged(sim.agent.id);
    this.metaChanged(sim.agent.id);
  }

  private prompt(p: Record<string, unknown>): unknown {
    const sim = this.ompSim(p.agentId);
    // A restart onto the host's newer omp runs: this message follows it, as tf-hostd's do.
    const restarting = this.restarts.get(sim.agent.id);
    if (restarting) return restarting.then(() => this.prompt(p));
    if (!sim.caps.prompt) throw apiError("permission_denied", "Prompting is disabled for this session (read-only link)", { hint: "Open the terminal to type directly" });
    const text = this.str(p, "text").trim();
    if (!text) throw apiError("invalid_params", "Empty prompt");
    if (sim.agent.state === "blocked") throw apiError("agent_blocked", `${sim.agent.name} is waiting for an answer`, { hint: "Answer the pending question first" });
    const fresh = sim.agent.omp?.fresh;
    if (fresh && this.tools.status().restartIdle === true && demoIdle(sim.agent)) return this.restartFirst(sim, fresh, p);
    const moves = sim.agent.omp?.newDefault;
    if (moves && demoIdle(sim.agent)) {
      this.toNewDefault(sim, moves);
      this.activity(sim.agent.id, "modelChanged", "Moved to omp's new default model", `${moves.from.label ?? moves.from.id} → ${sim.model?.label}, before your message`);
    }
    return this.deliverPrompt(sim, p);
  }

  /** `OmpInfo.fresh` and `newDefault` of every omp agent (./freshOmp): what a message to it does first. */
  private refreshFresh(): void {
    const enabled = this.tools.status().restartIdle === true;
    const role = this.ompSettings.roles().find((r) => r.role === "default")?.model;
    for (const sim of this.sims.values()) {
      const o = sim.agent.omp;
      if (!o || this.restarts.has(sim.agent.id)) continue;
      const moves = this.onDefault.has(sim.agent.id) ? demoNewDefault(o, role) : undefined;
      const fresh = demoFresh(sim.agent, this.info.omp?.version, enabled, moves);
      const newDefault = fresh ? undefined : moves;
      if (JSON.stringify([fresh, newDefault]) === JSON.stringify([o.fresh, o.newDefault])) continue;
      sim.agent.omp = { ...o, fresh, newDefault };
      this.agentChanged(sim.agent.id);
    }
  }

  /** The session runs omp's new default model from here on. */
  private toNewDefault(sim: AgentSim, n: NewDefault): void {
    sim.model = modelByRef(`${n.to.provider}/${n.to.id}`) ?? n.to;
    if (n.thinkingTo) sim.thinking = n.thinkingTo;
    this.control(sim, `Model: ${sim.model.label ?? sim.model.id}${sim.thinking ? ` · ${sim.thinking}` : ""}`);
    this.refreshFresh();
  }

  /** tf-hostd's restart onto the host's newer omp before a message (./freshOmp), then the message. */
  private restartFirst(sim: AgentSim, fresh: FreshOmp, p: Record<string, unknown>): Promise<unknown> {
    const id = sim.agent.id;
    const o = sim.agent.omp;
    if (o) sim.agent.omp = restartingOmp(o, fresh, this.now());
    this.agentChanged(id);
    const done = new Promise<void>((resolve) =>
      this.env.clock.after(RESTART_MS, () => {
        const cur = sim.agent.omp;
        if (cur) sim.agent.omp = restartedOmp(cur, fresh, this.now());
        this.restarts.delete(id);
        if (fresh.newDefault) this.toNewDefault(sim, fresh.newDefault);
        this.activity(id, "started", `Restarted on omp ${fresh.ompTo}`, `omp ${fresh.ompFrom} → ${fresh.ompTo}, before your message`);
        this.agentChanged(id);
        resolve();
      }),
    );
    this.restarts.set(id, done);
    return done.then(() => this.deliverPrompt(sim, p));
  }

  private deliverPrompt(sim: AgentSim, p: Record<string, unknown>): unknown {
    // A new message drops what tf-hostd holds for the reload (the reload stays).
    sim.dropHeld();
    const text = this.str(p, "text").trim();
    const delivery = typeof p.delivery === "string" ? p.delivery : "auto";
    const onto = rebaseTarget(text);
    // Images the prompt carries (the composer's, Send what you see's) land on its user row.
    const images = (Array.isArray(p.images) ? p.images : [])
      .filter((i): i is { mime: string; data: string } => typeof i?.mime === "string" && typeof i?.data === "string")
      .slice(0, 8)
      .map((i) => ({ mime: i.mime, data: i.data }));
    if (sim.busy && sim.agent.state !== "blocked") {
      if (delivery === "followUp") sim.followUp(text, images);
      else sim.steer(text, undefined, images);
    } else if (onto && this.askFix(sim)) sim.startTurn(text, { steps: rebaseTurn(onto), images });
    else sim.startTurn(text, { steps: mcpRetryTurn(sim.agent.id, text), images });
    return {};
  }

  private goal(p: Record<string, unknown>): unknown {
    const sim = this.ompSim(p.agentId);
    const op = this.str(p, "op");
    const budget = typeof p.budget === "number" ? p.budget : undefined;
    if (op === "set") sim.goal = { objective: this.str(p, "objective"), status: "active", tokensUsed: 0, budget };
    else if (op === "drop") sim.goal = undefined;
    else if (!sim.goal) throw apiError("invalid_params", "No goal set");
    else if (op === "pause") sim.goal = { ...sim.goal, status: "paused" };
    else if (op === "resume") sim.goal = { ...sim.goal, status: "active" };
    else if (op === "budget") sim.goal = { ...sim.goal, budget };
    this.control(sim, sim.goal ? `Goal ${op}: ${sim.goal.objective}` : "Goal dropped");
    if (op === "set" && !sim.busy) sim.startTurn(`/goal ${sim.goal?.objective ?? ""}`);
    return {};
  }

  private fork(p: Record<string, unknown>): unknown {
    const sim = this.ompSim(p.agentId);
    if (p.placement === "pane") {
      const name = this.uniqueName(`${sim.agent.name}-fork`);
      const pane = this.addPane(sim.agent.workspaceId, "right");
      const def: AgentDef = { id: name, kind: "omp", workspace: sim.agent.workspaceId, title: `${sim.agent.title} (fork)`, column: "review", model: sim.model?.label, thinking: sim.thinking, since: 0, age: 0, ctxPct: 30 };
      const fork = this.addAgent(def, sim.agent.workspaceId, pane);
      fork.seed([{ t: "mode", text: `Forked from ${sim.agent.name}${p.entryId ? ` at ${String(p.entryId)}` : ""}` }], this.now(), this.now());
      this.activity(name, "started", `${name} forked from ${sim.agent.name}`);
    } else this.control(sim, `Forked session in place${p.entryId ? ` from ${String(p.entryId)}` : ""}`);
    return {};
  }

  private slash(p: Record<string, unknown>): unknown {
    const sim = this.ompSim(p.agentId);
    const command = this.str(p, "command").trim();
    if (!command.startsWith("/") || /[\r\n]/.test(command)) throw apiError("invalid_params", "slash commands are one line and start with `/`");
    // Same acceptance as hostd: builtins, `/skill:<name>`, and the session's own commands.
    const name = ompCommandName(command);
    const custom = DEMO_CUSTOM_COMMANDS.some((c) => c.name === name) || (name.startsWith("skill:") && name.length > 6);
    if (!OMP_COMMAND_NAMES.has(name) && !custom) {
      throw apiError("unsupported", `\`/${name}\` is not a known omp command`, { hint: "Unknown commands would be sent to the model as a prompt" });
    }
    const arg = command.slice(1 + name.length).replace(/^:/, "").trim();
    switch (custom ? "" : name) {
      case "model":
      case "switch": {
        if (!arg) {
          this.control(sim, `Opened /${name} in the terminal`);
          break;
        }
        const m = modelByRef(arg);
        if (!m) throw apiError("invalid_params", `Unknown model ${arg}`);
        sim.model = { provider: m.provider, id: m.id, label: m.label };
        const level = arg.split(":")[1];
        if (level) sim.thinking = level as AgentSim["thinking"];
        this.control(sim, `Model: ${m.label}`);
        break;
      }
      case "effort":
        if (!arg) {
          this.control(sim, "Opened /effort in the terminal");
          break;
        }
        sim.thinking = arg as AgentSim["thinking"];
        this.control(sim, `Thinking: ${arg}`);
        break;
      case "fast":
        sim.fast = arg !== "off";
        this.control(sim, `Fast mode ${sim.fast ? "on" : "off"}`);
        break;
      case "plan":
        if (sim.precise) {
          this.control(sim, "Exit precise mode first.");
          break;
        }
        sim.mode = sim.mode === "plan" ? "planPaused" : sim.mode === "planPaused" ? "normal" : "plan";
        this.control(sim, `Plan mode: ${sim.mode}`);
        if (arg && sim.mode === "plan") sim.startTurn(arg);
        break;
      case "precise":
        // omp ≥ 19.6: exclusive with plan and goal modes.
        if (sim.mode !== "normal" || sim.goal) {
          this.control(sim, `Exit ${sim.goal ? "goal" : "plan"} mode first.`);
          break;
        }
        sim.precise = !sim.precise;
        this.control(sim, `Precise mode ${sim.precise ? "enabled" : "disabled"}.`);
        if (arg && sim.precise) sim.startTurn(arg);
        break;
      case "compact":
        void sim.compact(arg || undefined, false, this.variant === "forge");
        break;
      case "rename":
        sim.agent.title = arg;
        this.control(sim, `Renamed: ${arg}`);
        break;
      case "goal": {
        const [sub = "", ...rest] = arg.split(/\s+/);
        if (!arg || ["show", "pause", "resume", "drop", "budget"].includes(sub)) {
          this.control(sim, `Ran ${command}`);
          break;
        }
        const objective = sub === "set" ? rest.join(" ") : arg;
        sim.goal = { objective, status: "active", tokensUsed: 0 };
        this.control(sim, `Goal: ${objective}`);
        // Goal mode works toward it right away.
        if (!sim.busy) sim.startTurn(objective);
        break;
      }
      case "new":
        sim.newSession();
        break;
      case "queue":
        if (!arg) throw apiError("invalid_params", "/queue needs a message");
        if (sim.busy) sim.followUp(arg);
        else sim.startTurn(arg);
        break;
      case "omfg": {
        // omp forges a rule from the complaint, shows it in its question of where to save it, saves it (`./rules`).
        this.control(sim, `Ran ${command}`);
        if (!arg || sim.busy) break;
        const cwd = sim.agent.cwd && sim.agent.cwd !== HOME ? sim.agent.cwd : undefined;
        sim.resume(omfgSteps(arg, { project: cwd, home: HOME, save: (at, name, text) => this.rulesSim().omfgSave(at, cwd, name, text) }), 0, true);
        sim.setState("working");
        break;
      }
      case "":
        // Prompt templates, skills and extension commands expand into a prompt.
        if (sim.busy) sim.steer(command);
        else if (name === "green" && this.askFix(sim)) sim.startTurn(command, { steps: greenTurn() });
        else sim.startTurn(command);
        break;
      default:
        this.control(sim, `Ran ${command}`);
        // A builtin whose arguments are a task (`/vibe build it`, `/loop 3 fix the tests`) starts on it.
        if (arg && ompCommand(name)?.task && !sim.busy) sim.startTurn(arg);
    }
    return {};
  }

  /** `agent.shell`: one of omp's quick commands, run in the agent's folder (`./quickRuns`). */
  private shell(p: Record<string, unknown>, typed = false): Promise<unknown> {
    const sim = this.ompSim(p.agentId);
    const ctx = this.shellContext(this.wsModel(sim.agent.workspaceId), sim.agent.cwd);
    return (this.quickRuns ??= new DemoQuickRuns(this.env.clock)).run(sim, this.str(p, "text"), ctx, typed);
  }

  /** A line typed in an agent's terminal: omp's TUI runs a quick command itself, anything else is a prompt (a steer while it works). */
  private terminalLine(sim: AgentSim, text: string): void {
    if (!quickCommand(text)) {
      if (!sim.busy) sim.startTurn(text);
      else if (sim.agent.state === "working") sim.steer(text);
      return;
    }
    try {
      void this.shell({ agentId: sim.agent.id, text }, true);
    } catch (e) {
      this.termWrite(sim.agent.id, `\r\n\x1b[33m${e instanceof Error ? e.message : String(e)}\x1b[0m\r\n`);
    }
  }

  private subagentCmd(p: Record<string, unknown>): unknown {
    const sim = this.ompSim(p.agentId);
    const id = this.str(p, "subagentId");
    const i = sim.subagents.findIndex((s) => s.id === id);
    if (i < 0) throw apiError("not_found", `subagent ${id} not found`);
    const sub = sim.subagents[i] as AgentSim["subagents"][number];
    const action = this.str(p, "action");
    if (action === "kill") sim.subagents[i] = { ...sub, status: "aborted", endedAt: this.now() };
    else if (action === "revive") {
      sim.subagents[i] = { ...sub, status: "running", endedAt: undefined, completionPct: undefined, completionAt: undefined, line: "revived" };
      this.env.clock.after(20_000, () => {
        const j = sim.subagents.findIndex((s) => s.id === id);
        if (j >= 0) sim.subagents[j] = { ...(sim.subagents[j] as typeof sub), status: "done", endedAt: this.now(), completionPct: undefined, completionAt: undefined, line: "done" };
        sim.refreshDerived();
        this.agentChanged(sim.agent.id);
        this.metaChanged(sim.agent.id);
      });
    } else {
      const text = String(p.message ?? "");
      sim.subagents[i] = { ...sub, line: `↳ ${text}` };
      this.subSteers.set(id, [...(this.subSteers.get(id) ?? []), { at: this.now(), text }]);
      this.agentChat.userSent(sim, sub.name, text, p.broadcast === true);
    }
    sim.refreshDerived();
    this.agentChanged(sim.agent.id);
    this.metaChanged(sim.agent.id);
    return {};
  }

  /** What a dictation is about: a session's newest exchange, a subagent's, or a folder's repository in short. */
  private dictationContext(p: Record<string, unknown>): DictationContext {
    if (typeof p.agentId !== "string") {
      const cwd = this.resolve(this.str(p, "cwd"));
      const repo = repoForPath(cwd);
      if (!repo) return {};
      const here = [...this.wss.values()].find((m) => m.path === cwd);
      const agents = [...this.sims.values()].map((s) => s.agent).filter((a) => a.column !== "done" && this.wss.get(a.workspaceId)?.repo === repo);
      return {
        repo: demoRepoDigest(repo, {
          at: this.now(),
          branch: here?.ws.repo?.branch,
          changed: here ? this.wsFiles(here).map((f) => f.path) : [],
          agents: agents.map((a) => `${a.name}: ${a.title}`),
        }),
      };
    }
    const sim = this.ompSim(p.agentId);
    if (typeof p.subagentId === "string") return { exchange: subagentExchange(this.subagentTranscript(sim, p.subagentId).items) };
    const plan = sim.snapshot(0).ui?.plan?.content;
    return { exchange: { ...exchangeOf(sim.items), ...(plan ? { plan } : {}) } };
  }

  private subagentTranscript(sim: AgentSim, subagentId: string): HistoryPage {
    const sub = sim.subagents.find((s) => s.id === subagentId);
    if (!sub) throw apiError("not_found", `subagent ${subagentId} not found`);
    const now = this.now();
    const t0 = sub.startedAt ?? now;
    const running = sub.status === "running";
    const files = this.repoFiles(sim.agent.id).files;
    // The transcript grows while the subagent runs: one tool call every ~2.5 s, a note every 4 calls.
    const calls = Math.min(60, Math.floor(((running ? now : (sub.endedAt ?? now)) - t0) / 2500) + 1);
    const items: TranscriptItem[] = [
      { kind: "user", id: `${subagentId}-u`, at: t0, text: sub.description ?? sub.name, images: [], steering: false, synthetic: true },
      { kind: "thinking", id: `${subagentId}-t`, at: t0 + 500, text: "Scoping the task and picking files to read.", streaming: false, durationMs: 2100, redacted: false },
    ];
    for (let i = 0; i < calls; i++) {
      const at = t0 + 2600 + i * 2500;
      const live = running && i === calls - 1;
      const tool = ["read", "grep", "read", "bash"][i % 4] as string;
      const file = files[(i + 3) % Math.max(1, files.length)] ?? "README.md";
      items.push({
        kind: "tool",
        id: `${subagentId}-tool${i}`,
        at,
        callId: `c${i}`,
        tool,
        title: tool === "bash" ? `go test ./... -run ${sub.name}` : file,
        args: {},
        status: live ? "running" : "ok",
        durationMs: live ? undefined : 600 + (i % 5) * 200,
        output: tool === "bash" && !live ? `ok  \tgithub.com/acme/api-gateway/internal/db\t${(0.4 + i / 10).toFixed(2)}s` : undefined,
        truncated: false,
      });
      if (i % 4 === 3 && !live) items.push({ kind: "assistant", id: `${subagentId}-n${i}`, at: at + 1200, text: `Checked \`${file}\`: ${i + 1} of the hot paths covered so far.`, streaming: false });
    }
    for (const [i, s] of (this.subSteers.get(subagentId) ?? []).entries()) items.push({ kind: "user", id: `${subagentId}-steer${i}`, at: s.at, text: s.text, images: [], steering: true, synthetic: false });
    // The parent's IRC with this subagent, seen from the subagent: its sends to `Main`, Main's answers.
    for (const row of sim.items) {
      const e = ircOf(row);
      if (!e || e.message.peer !== sub.name || e.message.wakeRelay || (e.status != null && e.status !== "ok")) continue;
      const id = `${subagentId}-irc-${row.id}`;
      const text = e.message.text;
      if (e.message.direction === "out") {
        // omp writes Main's message into the subagent's transcript when the subagent takes it in.
        if (this.agentChat.reached(sim, sub.name, e.at)) items.push({ kind: "irc", id, at: e.at, message: { ...e.message, direction: "in", peer: "Main", fromParent: true, receipts: [] } });
      } else {
        // Its broadcast reached Main as one of its legs: it sent it to everyone.
        const to = e.message.broadcast ? "all" : "Main";
        const view = { type: "irc" as const, direction: "out" as const, peer: to, text, broadcast: e.message.broadcast, wakeRelay: false, fromParent: false, receipts: [{ to: "Main", outcome: "injected" }] };
        items.push({ kind: "tool", id, at: e.at, callId: id, tool: "write", title: `agent://${to}`, args: { path: `agent://${to}`, content: text }, status: "ok", durationMs: 40, output: e.message.broadcast ? "Delivered to every live agent." : "Delivered to Main.", truncated: false, view });
      }
    }
    if (!running) items.push({ kind: "assistant", id: `${subagentId}-a`, at: Math.max(sub.endedAt ?? now, t0 + 2600 + calls * 2500), text: `Result: ${sub.line ?? "done"}.`, streaming: false });
    items.sort((a, b) => a.at - b.at);
    return { items, hasMore: false };
  }

  private uniqueName(base: string): string {
    const clean = base.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z]+/, "a").slice(0, 28);
    let name = clean;
    for (let i = 2; this.sims.has(name) || [...this.sims.values()].some((s) => s.agent.name === name); i++) name = `${clean}-${i}`;
    return name;
  }

  private wsModel(id: unknown): WsModel {
    const m = typeof id === "string" ? this.wss.get(id) : undefined;
    if (!m) throw apiError("not_found", `workspace ${String(id)} not found`);
    return m;
  }

  private addPane(wsId: string, split: string | null): string {
    const m = this.wsModel(wsId);
    const pane = `${wsId}:p${this.nextPane++ + 10}`;
    const info = { id: pane, terminalId: `term-${pane.replace(":", "-")}`, title: "omp", cwd: m.path, focused: true };
    if (split === "tab") m.ws.tabs.push({ id: `${wsId}:t${m.ws.tabs.length + 1}`, label: `tab ${m.ws.tabs.length + 1}`, panes: [info] });
    else m.ws.tabs[0]?.panes.push(info);
    this.dirtyWs.add(wsId);
    return pane;
  }

  private newAgentFromSpec(spec: Record<string, unknown>, wsId: string, pane: string, fallbackName: string, own?: AgentOmp): AgentSim {
    const autoAnswer = this.decide.checkSpec(spec);
    const kind = typeof spec.kind === "string" ? spec.kind : "omp";
    const requested = this.requestedName(spec);
    const name = requested ?? this.uniqueName(fallbackName);
    // A `default` role of the agent's own is its main model; `model` / `thinking` aren't passed then.
    // A main model `@<role>` runs that role's model (the agent's own binding first), as omp's `--model @<role>`.
    const role = typeof spec.model === "string" && spec.model.startsWith("@") ? spec.model.slice(1) : null;
    const bound = role ? (own?.roles[role] ?? this.ompSettings.roles().find((r) => r.role === role)?.model) : undefined;
    const main = own?.roles.default ? selectorParts(own.roles.default) : bound ? selectorParts(bound) : undefined;
    const model = main ? modelByRef(main.model)?.label : typeof spec.model === "string" ? modelByRef(spec.model)?.label : undefined;
    const thinking = own?.roles.default ? main?.thinking : ((spec.thinking as AgentDef["thinking"]) ?? main?.thinking);
    const prompt = demoFirstPrompt(spec);
    // A launch's command (`AgentSpec.command`, a Dispatch message that is one).
    const command = demoLaunchCommand(spec);
    // Its title: the first prompt, or the task a command's arguments give (what omp's first message would be).
    const verb = command ? ompCommandName(command) : "";
    const builtin = ompCommand(verb);
    const told = prompt ?? (command && (!builtin || builtin.task) ? command.slice(1 + verb.length).replace(/^:/, "").trim() : undefined);
    // A just-started session: zero turns until its first prompt runs (the UI shows "Ready" / "Starting").
    const def: AgentDef = { id: name, kind, workspace: wsId, title: told ? told.slice(0, 80) : name, column: "review", model: model ?? "opus-5", thinking: thinking ?? "high", since: 0, age: 0, ctxPct: 2, cost: 0, files: [], todos: [], fresh: true };
    const sim = this.addAgent(def, wsId, pane);
    this.decide.bind(sim, autoAnswer);
    if (own && (Object.keys(own.roles).length > 0 || Object.keys(own.chains).length > 0)) this.agentOmp.set(sim.agent.id, own);
    if (spec.model === undefined && !own?.roles.default) this.onDefault.add(sim.agent.id);
    sim.agent.state = "idle";
    sim.agent.stateSince = this.now();
    sim.agent.live = { streaming: false, thinking: false, lastEventAt: this.now() };
    if (sim.agent.omp) {
      sim.agent.omp = { ...sim.agent.omp, link: "connecting", linkReason: "starting", linkVia: undefined, linkSince: this.env.clock.now(), linkError: undefined };
      if (spec.plan) sim.mode = "plan";
      this.env.clock.after(1400, () => {
        if (!sim.agent.omp) return;
        sim.agent.omp = { ...sim.agent.omp, link: "live", linkReason: undefined, linkVia: "bridge", linkSince: this.env.clock.now() };
        sim.refreshDerived();
        this.agentChanged(sim.agent.id);
        if (command) {
          // As hostd runs it: typed into omp's composer the way `agent.slash` does; a refusal is an activity.
          try {
            this.slash({ agentId: sim.agent.id, command });
          } catch (e) {
            this.activity(sim.agent.id, "error", `${command.split(/\s/, 1)[0]} didn't run`, e instanceof Error ? e.message : String(e));
          }
        } else if (prompt) sim.startTurn(prompt);
      });
    }
    this.activity(name, "started", `${name} started`, prompt);
    return sim;
  }

  /** A live omp agent whose bridge changes model roles (hostd: the bridge's `caps.roleModels`). */
  private roleSim(agentId: unknown): AgentSim {
    const sim = this.ompSim(agentId);
    if (!sim.caps.bridge) {
      throw apiError("unsupported", `${sim.agent.name}'s omp has no TeleFlock bridge, which changes model roles`, {
        hint: "Restart the agent so its omp loads the current TeleFlock bridge: Mark done, then Resume it, or start a new agent",
      });
    }
    return sim;
  }

  /** `agent.getRoleModels`: the agent's own roles and chains, the host's, and the model it runs. */
  private roleModels(sim: AgentSim, warning?: string): SessionRoleModels {
    const own = this.agentOmp.get(sim.agent.id);
    return {
      session: { ...own?.roles },
      host: Object.fromEntries(this.ompSettings.roles().map((r) => [r.role, r.model])),
      sessionChains: Object.fromEntries(Object.entries(own?.chains ?? {}).map(([k, v]) => [k, [...v]])),
      hostChains: this.ompSettings.chains(),
      active: sim.model ? `${sim.model.provider}/${sim.model.id}` : undefined,
      ...(warning ? { warning } : {}),
    };
  }

  /** `agent.setRoleModels`: replaces the agent's own maps; a changed `default` (own, else the host's) switches its model like `agent.setModel`. */
  private setRoleModels(p: Record<string, unknown>): SessionRoleModels {
    const own = agentOmpOf(p);
    const sim = this.roleSim(p.agentId);
    const hostDefault = this.ompSettings.roles().find((r) => r.role === "default")?.model;
    const before = this.agentOmp.get(sim.agent.id)?.roles.default ?? hostDefault;
    const after = own.roles.default ?? hostDefault;
    if (Object.keys(own.roles).length > 0 || Object.keys(own.chains).length > 0) this.agentOmp.set(sim.agent.id, own);
    else this.agentOmp.delete(sim.agent.id);
    let warning: string | undefined;
    if (after && after !== before) {
      const main = selectorParts(after);
      const m = modelByRef(main.model);
      if (!m) warning = `${main.model} isn't one of this host's models; the session stays on ${sim.model?.label ?? sim.model?.id ?? "its model"}`;
      else {
        sim.model = { provider: m.provider, id: m.id, label: m.label };
        if (main.thinking) sim.thinking = main.thinking;
        this.control(sim, `Model: ${m.label}${sim.thinking ? ` · ${sim.thinking}` : ""}`);
        this.activity(sim.agent.id, "modelChanged", `${sim.agent.name} switched to ${m.label}`);
      }
    }
    return this.roleModels(sim, warning);
  }

  private startAgent(p: Record<string, unknown>): unknown {
    const target = (p.target ?? {}) as Record<string, unknown>;
    const spec = (p.spec ?? {}) as Record<string, unknown>;
    const own = agentOmpOf(spec);
    // Checked before any pane is made, as hostd checks it.
    demoLaunchCommand(spec);
    let wsId: string;
    let pane: string;
    if (target.kind === "workspace") {
      wsId = this.wsModel(target.workspaceId).ws.id;
      pane = this.addPane(wsId, typeof target.split === "string" ? target.split : null);
    } else if (target.kind === "pane") {
      const paneId = this.str(target, "paneId");
      const m = [...this.wss.values()].find((x) => x.ws.tabs.some((t) => t.panes.some((pp) => pp.id === paneId)));
      if (!m) throw apiError("not_found", `pane ${paneId} not found`);
      if ([...this.sims.values()].some((s) => s.agent.paneId === paneId)) throw apiError("busy", `pane ${paneId} already runs an agent`, { hint: "Pick a shell pane or split a new one" });
      wsId = m.ws.id;
      pane = paneId;
    } else if (target.kind === "cwd") {
      const cwd = this.resolve(this.str(target, "cwd"));
      // a chat folder opens as a new tab of the Chats workspace (made again, empty, when it went)
      if (this.chats?.isFolder(cwd)) return this.startChat(spec, own, cwd);
      if (!this.isDir(cwd)) throw apiError("not_found", `${cwd} does not exist`);
      const repo = repoForPath(cwd);
      const m = this.addWorkspace(repo?.name, repo ? "main" : undefined, false, this.wss.size, undefined, false, cwd, typeof target.label === "string" ? target.label : undefined);
      wsId = m.ws.id;
      pane = m.ws.tabs[0]?.panes[0]?.id as string;
    } else if (target.kind === "chat") return this.startChat(spec, own);
    else throw apiError("invalid_params", "target.kind must be workspace, pane, cwd or chat");
    const sim = this.newAgentFromSpec(spec, wsId, pane, (this.wss.get(wsId)?.ws.label ?? "agent").split(/[·/]/).pop() ?? "agent", own);
    return { agentId: sim.agent.id, paneId: pane, workspaceId: wsId };
  }

  /** The launch spec's agent name, checked as herdr checks it; none: the host picks one. */
  private requestedName(spec: Record<string, unknown>): string | undefined {
    const requested = typeof spec.name === "string" && spec.name ? spec.name : undefined;
    if (requested && !/^[a-z][a-z0-9_-]{0,31}$/.test(requested)) throw apiError("invalid_params", "Agent names are lowercase letters, digits, - and _ (max 32), starting with a letter");
    if (requested && [...this.sims.values()].some((s) => s.agent.name === requested)) throw apiError("herdr_error", `agent name '${requested}' is already taken`);
    return requested;
  }

  /**
   * A chat (`./chats`): `agent.start` with the chat target, or with a chat folder as `cwd`. The spec is checked like
   * every start before anything is made; the agent runs in a new tab of the Chats workspace, labelled with its name, in
   * its own folder (new and empty, named after it; a chat folder given that went is made again, empty), with no repository.
   */
  private startChat(spec: Record<string, unknown>, own: AgentOmp, folder?: string): Started {
    if (!this.chats) throw chatTargetRefused();
    this.decide.checkSpec(spec);
    const name = this.chatName(spec, folder);
    // Agent ids are names here, and a deleted chat's id stays in `HostInfo.pruned` (clients drop what they keep for it): never reuse one.
    let id = name;
    for (let i = 2; this.sims.has(id) || this.info.pruned?.some((p) => p.agentId === id); i++) id = `${name.slice(0, 28)}-${i}`;
    if (folder) this.chats.ensure(folder);
    const dir = folder ?? this.chats.create(name);
    const at = this.chatTab(dir, id, name);
    const sim = this.newAgentFromSpec({ ...spec, name: id }, at.workspaceId, at.paneId, id, own);
    Object.assign(sim.agent, { name, chat: true, cwd: dir, tabId: at.tabId, title: sim.agent.title === id ? name : sim.agent.title });
    return { agentId: sim.agent.id, paneId: at.paneId, workspaceId: at.workspaceId };
  }

  /**
   * A chat's herdr name, as tf-hostd picks it: in a chat folder given as `cwd`, the name asked for (herdr refuses one in
   * use), else one made from the folder; a new chat keeps the name asked for while it is a valid name no agent has, else
   * gets one made from it, else from its prompt (`chatSeed`).
   */
  private chatName(spec: Record<string, unknown>, folder: string | undefined): string {
    if (folder) return this.requestedName(spec) ?? this.uniqueName(folder.slice(CHATS.length + 1));
    const asked = typeof spec.name === "string" && spec.name ? spec.name : undefined;
    if (asked && /^[a-z][a-z0-9_-]{0,31}$/.test(asked) && !this.sims.has(asked) && ![...this.sims.values()].some((s) => s.agent.name === asked)) return asked;
    return this.uniqueName(asked ?? chatSeed(typeof spec.prompt === "string" ? spec.prompt : undefined));
  }

  /** A new tab `label` of the host's one Chats workspace (made for the first chat, gone with its last tab) whose pane runs `agentId` in `folder`. */
  private chatTab(folder: string, agentId: string, label: string): Omit<Started, "agentId"> & { tabId: string } {
    const m = [...this.wss.values()].find((x) => x.path === CHATS);
    if (!m) {
      const made = this.addWorkspace(undefined, undefined, false, this.wss.size, undefined, false, CHATS, "Chats");
      const tab = made.ws.tabs[0] as Tab;
      tab.label = label;
      for (const pane of tab.panes) Object.assign(pane, { cwd: folder, agentId });
      return { workspaceId: made.ws.id, tabId: tab.id, paneId: tab.panes[0]?.id as string };
    }
    // numbered from the pane counter: a closed chat's tab id is never handed out again
    const n = this.nextPane++ + 10;
    const paneId = `${m.ws.id}:p${n}`;
    m.ws.tabs.push({ id: `${m.ws.id}:t${n}`, label, panes: [{ id: paneId, terminalId: `term-${paneId.replace(":", "-")}`, title: "omp", cwd: folder, focused: true, agentId }] });
    this.dirtyWs.add(m.ws.id);
    return { workspaceId: m.ws.id, tabId: `${m.ws.id}:t${n}`, paneId };
  }

  /** `chat.delete` (`./chats`): the chat's pane closes (its tab; the Chats workspace with the last one), and its card and what the host keeps for it go. */
  private forgetChat(sim: AgentSim): void {
    const { id, name, workspaceId, paneId, cwd } = sim.agent;
    this.parking.forget(sim);
    const m = this.wss.get(workspaceId);
    if (m && paneId) this.closePaneIn(m, paneId);
    this.decide.forget(id);
    this.agentOmp.delete(id);
    this.btws.forget(id);
    this.activity(id, "stopped", `${name} deleted`, cwd);
  }

  /** forge's chats (`./chats`), in the Chats workspace: `lisbon` in Review and `postcodes`, which parking parks at seed. */
  private seedChats(chats: DemoChats): void {
    const now = this.now();
    for (const { def, folder, steps, turn } of chats.seed()) {
      const at = this.chatTab(folder, def.id, def.id);
      const sim = this.addAgent(def, at.workspaceId, at.paneId);
      Object.assign(sim.agent, { chat: true, cwd: folder, tabId: at.tabId });
      sim.seed(steps, now - def.age * 1000, now - def.since * 1000);
      // a chat in the middle of its turn (`?demo&chat=running`); a chat gets no injected dialogs
      if (turn) {
        sim.agent.stateSince = now - def.since * 1000;
        sim.resume(turn, 0, true);
      }
    }
  }

  private removeAgent(id: string): void {
    this.sims.delete(id);
    this.removedAgents.add(id);
    this.dirtyAgents.delete(id);
    this.subscribed.delete(id);
    for (const t of [...this.terms.values()]) {
      if (t.agentId === id) {
        t.close("agent exited");
        this.terms.delete(t.termId);
      }
    }
  }

  private stopAgent(p: Record<string, unknown>): unknown {
    const sim = this.sim(p.agentId);
    const mode = this.str(p, "mode");
    if (mode === "interrupt") {
      sim.abort();
      return {};
    }
    const id = sim.agent.id;
    const m = this.wss.get(sim.agent.workspaceId);
    this.parking.exit(sim);
    this.session(id, { k: "ended", reason: "omp exited" });
    this.removeAgent(id);
    this.activity(id, "stopped", `${sim.agent.name} ${mode === "exit" ? "exited" : "pane closed"}`);
    if (m) {
      for (const tab of m.ws.tabs) {
        for (const pane of tab.panes) if (pane.agentId === id) pane.agentId = undefined;
        if (mode === "closePane") tab.panes = tab.panes.filter((pp) => pp.id !== sim.agent.paneId);
        else for (const pane of tab.panes) if (pane.id === sim.agent.paneId) pane.title = "zsh";
      }
      if (mode === "exit") m.shellPanes.push(sim.agent.paneId);
      this.dirtyWs.add(m.ws.id);
    }
    return {};
  }

  private workspaceCreate(p: Record<string, unknown>): unknown {
    const cwd = this.resolve(this.str(p, "cwd"));
    if (!this.isDir(cwd)) throw apiError("not_found", `${cwd} does not exist`, { hint: "Pick an existing folder" });
    const repo = repoForPath(cwd);
    const m = this.addWorkspace(repo && cwd === repo.root ? repo.name : undefined, repo ? "main" : undefined, false, this.wss.size, undefined, true, cwd, typeof p.label === "string" ? p.label : undefined);
    m.shellPanes.push(m.ws.tabs[0]?.panes[0]?.id as string);
    if (m.ws.tabs[0]?.panes[0]) m.ws.tabs[0].panes[0].title = "zsh";
    return { workspaceId: m.ws.id };
  }

  private linkedOf(m: WsModel): WsModel[] {
    return [...this.wss.values()].filter((x) => x.ws.worktree?.primaryWorkspaceId === m.ws.id);
  }

  private closeWs(m: WsModel): void {
    for (const s of [...this.sims.values()]) if (s.agent.workspaceId === m.ws.id) this.removeAgent(s.agent.id);
    this.wss.delete(m.ws.id);
    this.removedWs.add(m.ws.id);
    this.dirtyWs.delete(m.ws.id);
  }

  private findTab(tabId: string): { tab: WsModel["ws"]["tabs"][number]; m: WsModel } {
    for (const m of this.wss.values()) {
      const tab = m.ws.tabs.find((t) => t.id === tabId);
      if (tab) return { tab, m };
    }
    throw apiError("not_found", `tab ${tabId} not found`);
  }

  /**
   * tf-hostd's one Close (`ops/workspace/close.rs`, §3.5 "Closing"): an agent's own pane is refused; with something
   * running (an agent of a tab or workspace, a program in a shell) it answers `confirm` naming it unless `stop`; then
   * it closes, a repository's main checkout alone (`closePaneIn`), its worktrees staying open.
   */
  private closeOrAsk(kind: "pane" | "tab" | "workspace", id: string, stop: boolean): CloseResult {
    const m = [...this.wss.values()].find((x) => (kind === "workspace" ? x.ws.id === id : x.ws.tabs.some((t) => (kind === "tab" ? t.id === id : t.panes.some((pp) => pp.id === id)))));
    if (!m) return { outcome: "gone" };
    const panes = m.ws.tabs.flatMap((t) => t.panes.filter((pp) => kind === "workspace" || (kind === "tab" ? t.id === id : pp.id === id)));
    const agentOf = (paneId: string) => [...this.sims.values()].find((s) => s.agent.paneId === paneId)?.agent.name;
    const agents = panes.map((pp) => agentOf(pp.id)).filter((a): a is string => !!a);
    if (kind === "pane" && agents[0]) throw apiError("busy", `${agents[0]} is working in this pane.`, { hint: "Stop it or mark it done from its card." });
    // a demo shell's program runs until Ctrl+C returns it to zsh (`./shells`)
    const running = panes.filter((pp) => !agentOf(pp.id) && pp.process && pp.process !== "zsh").map((pp) => pp.title ?? pp.process ?? "");
    if (!stop && (agents.length || running.length)) return { outcome: "confirm", running, agents };
    for (const pp of panes) {
      for (const tab of m.ws.tabs) for (const x of tab.panes) if (x.id === pp.id) x.agentId = undefined;
      if (this.wss.has(m.ws.id)) this.closePaneIn(m, pp.id);
    }
    return { outcome: "closed" };
  }

  /**
   * herdr semantics: closing a pane kills its process (agent included); an emptied tab goes away,
   * and closing the last pane of a workspace closes the workspace. A repository's main checkout
   * closes alone, the way tf-hostd closes it (`ops/workspace/close.rs`): the linked worktree
   * workspaces grouped under it stay open, no longer grouped under anything.
   */
  private closePaneIn(m: WsModel, paneId: string): void {
    const total = m.ws.tabs.reduce((n, t) => n + t.panes.length, 0);
    if (total <= 1) {
      for (const l of this.linkedOf(m)) {
        if (l.ws.worktree) l.ws.worktree = { ...l.ws.worktree, primaryWorkspaceId: undefined };
        this.dirtyWs.add(l.ws.id);
      }
      this.closeWs(m);
      return;
    }
    const sim = [...this.sims.values()].find((s) => s.agent.paneId === paneId);
    if (sim) {
      this.removeAgent(sim.agent.id);
      this.activity(sim.agent.id, "stopped", `${sim.agent.name} pane closed`);
    }
    for (const t of [...this.terms.values()]) {
      if (t.paneId === paneId) {
        t.close("pane closed");
        this.terms.delete(t.termId);
      }
    }
    for (const tab of m.ws.tabs) tab.panes = tab.panes.filter((pp) => pp.id !== paneId);
    m.ws.tabs = m.ws.tabs.filter((t) => t.panes.length > 0);
    m.shellPanes = m.shellPanes.filter((x) => x !== paneId);
    this.dirtyWs.add(m.ws.id);
  }

  private workspaceClose(p: Record<string, unknown>): unknown {
    const m = this.wsModel(p.workspaceId);
    // Without `group` a main checkout closes alone (tf-hostd ≥ 0.10.0): its worktrees stay open.
    if (p.group) for (const l of this.linkedOf(m)) this.closeWs(l);
    else
      for (const l of this.linkedOf(m)) {
        if (l.ws.worktree) l.ws.worktree = { ...l.ws.worktree, primaryWorkspaceId: undefined };
        this.dirtyWs.add(l.ws.id);
      }
    this.closeWs(m);
    return {};
  }

  private wsDirty(wsId: string): number {
    return [...this.sims.values()].filter((s) => s.agent.workspaceId === wsId).reduce((n, s) => n + s.files.length, 0);
  }

  private worktreeList(cwd: string): WorktreeList {
    const repo = repoForPath(this.resolve(cwd));
    if (!repo) throw apiError("git_error", `fatal: not a git repository: ${cwd}`);
    const worktrees: WorktreeEntry[] = [...this.wss.values()]
      .filter((m) => m.repo === repo)
      .map((m) => ({ path: m.path, branch: m.ws.repo?.branch, head: m.ws.repo?.head, primary: !m.ws.worktree, workspaceId: m.ws.id, dirty: this.wsDirty(m.ws.id) }));
    // A linked worktree on disk that no herdr workspace shows.
    if (repo.name === "teleflock") worktrees.push({ path: `${WORKTREES}/teleflock/spike-collab-relay`, branch: "spike/collab-relay", head: "9d0e4c1", primary: false, dirty: 0 });
    return { worktrees };
  }

  private worktreeCreate(p: Record<string, unknown>): unknown {
    const cwd = this.resolve(this.str(p, "cwd"));
    const branch = this.str(p, "branch").trim();
    // The agent's own roles are checked before anything is created, like hostd.
    const own = p.agent && typeof p.agent === "object" ? agentOmpOf(p.agent as Record<string, unknown>) : undefined;
    if (cwd.includes("untrusted") && !p.trust) {
      throw apiError("herdr_error", `fatal: detected dubious ownership in repository at '${cwd}'`, { hint: "Confirm that you trust this repository to continue" });
    }
    const repo = repoForPath(cwd);
    if (!repo) throw apiError("git_error", `fatal: not a git repository (or any of the parent directories): ${cwd}`);
    if (!/^[\w./-]+$/.test(branch) || branch.endsWith("/") || branch.includes("..")) throw apiError("git_error", `fatal: '${branch}' is not a valid branch name`);
    const inUse = [...this.wss.values()].find((m) => m.repo === repo && m.ws.repo?.branch === branch);
    if (inUse) throw apiError("git_error", `fatal: '${branch}' is already used by worktree at '${inUse.path}'`, { hint: "Pick another branch, or open the existing workspace" });
    const known = this.branchesOf(repo);
    if (p.existing && !known.includes(branch)) throw apiError("git_error", `fatal: invalid reference: ${branch}`);
    if (!p.existing && known.includes(branch)) throw apiError("git_error", `fatal: a branch named '${branch}' already exists`, { hint: "Use the existing branch instead" });
    const path = typeof p.path === "string" && p.path ? this.resolve(p.path) : `${WORKTREES}/${repo.name}/${slug(branch)}`;
    if (this.isDir(path)) throw apiError("git_error", `fatal: '${path}' already exists`);
    const primary = [...this.wss.values()].find((m) => m.repo === repo && !m.ws.worktree);
    const order = primary ? primary.ws.order + 0.5 + this.linkedOf(primary).length * 0.01 : this.wss.size;
    const m = this.addWorkspace(repo.name, branch, true, order, undefined, false, path, typeof p.label === "string" && p.label ? p.label : undefined);
    this.activity("", "started", `Worktree ${branch} created`, path);
    let agent: unknown;
    if (p.agent && typeof p.agent === "object") {
      const pane = m.ws.tabs[0]?.panes[0]?.id as string;
      const sim = this.newAgentFromSpec(p.agent as Record<string, unknown>, m.ws.id, pane, branch.split("/").pop() ?? "agent", own);
      agent = { agentId: sim.agent.id, paneId: pane, workspaceId: m.ws.id };
    } else {
      m.shellPanes.push(m.ws.tabs[0]?.panes[0]?.id as string);
      if (m.ws.tabs[0]?.panes[0]) m.ws.tabs[0].panes[0].title = "zsh";
    }
    return { workspaceId: m.ws.id, path, branch, agent };
  }

  private worktreeRemove(p: Record<string, unknown>): unknown {
    if (!p.workspaceId && typeof p.path === "string") return this.worktreeRemovePath(this.resolve(p.path), Boolean(p.force), Boolean(p.trust));
    const m = this.wsModel(p.workspaceId);
    if (!m.ws.worktree) throw apiError("invalid_params", "Not a linked worktree workspace", { hint: "Close the workspace instead" });
    if (m.path.includes("untrusted") && !p.trust) throw apiError("herdr_error", `fatal: detected dubious ownership in repository at '${m.path}'`, { hint: "Confirm that you trust this repository to continue" });
    const dirty = [...this.sims.values()].filter((s) => s.agent.workspaceId === m.ws.id).reduce((n, s) => n + s.files.length, 0);
    if (dirty > 0 && !p.force) throw apiError("herdr_error", `dirty_worktree_requires_force: ${m.path} has ${dirty} uncommitted change(s)`, { hint: "Commit or discard the changes, or remove with force" });
    this.closeWs(m);
    // PRs are keyed by workspace here: drop it with the workspace
    this.prs.delete(m.ws.id);
    this.dropParkedIn(m.path);
    return {};
  }

  /** `worktree.remove {path}`: a parked agent's worktree, whose workspace closed with its pane (hostd ≥ 0.5.2). */
  private worktreeRemovePath(path: string, force: boolean, trust: boolean): unknown {
    const held = [...this.wss.values()].find((m) => m.ws.worktree && m.path === path);
    if (held) return this.worktreeRemove({ workspaceId: held.ws.id, force, trust });
    const owners = [...this.sims.values()].filter((s) => s.agent.parked?.worktree?.path === path);
    if (path.includes("untrusted") && !trust) throw apiError("untrusted_repo", `detected dubious ownership in repository at '${path}'`, { hint: "Retry with “Trust repository”" });
    const dirty = owners.reduce((n, s) => n + s.files.length, 0);
    if (dirty > 0 && !force) throw apiError("dirty_worktree", `'${path}' contains modified or untracked files, use --force to delete it`, { hint: "Remove it with “force” to discard them (the branch is kept)." });
    this.parkedPrs.delete(path);
    this.dropParkedIn(path);
    return {};
  }

  /** The checkout is gone: parked cards that ran there leave the board (their sessions stay in Past sessions). */
  private dropParkedIn(path: string): void {
    for (const s of [...this.sims.values()]) {
      const parked = s.agent.parked;
      if (!parked || parked.moved?.state === "moving" || parked.moved?.state === "interrupted") continue;
      const cwd = s.agent.cwd ?? "";
      if (parked.worktree?.path === path || cwd === path || cwd.startsWith(`${path}/`)) this.removeAgent(s.agent.id);
    }
  }

  // ---------------------------------------------------------------- fs

  private resolve(path: string): string {
    let p = path.trim();
    if (p === "~" || p === "") p = HOME;
    else if (p.startsWith("~/")) p = `${HOME}/${p.slice(2)}`;
    if (!p.startsWith("/")) p = `${HOME}/${p}`;
    const parts: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return `/${parts.join("/")}`;
  }

  /** Directory → children names (dirs end with `/`). */
  private tree(): Map<string, Set<string>> {
    const t = new Map<string, Set<string>>();
    const addPath = (full: string, isDir: boolean) => {
      const parts = full.split("/").filter(Boolean);
      let cur = "";
      for (let i = 0; i < parts.length; i++) {
        const parent = cur || "/";
        cur = `${cur}/${parts[i]}`;
        const last = i === parts.length - 1;
        if (!t.has(parent)) t.set(parent, new Set());
        (t.get(parent) as Set<string>).add(last && !isDir ? (parts[i] as string) : `${parts[i]}/`);
      }
      if (isDir && !t.has(cur)) t.set(cur, new Set());
    };
    for (const d of ["code/dotfiles", "code/sandbox", "notes", ".config/herdr", ".omp/agent/sessions", ".teleflock/bin", "Downloads"]) addPath(`${HOME}/${d}`, true);
    for (const f of ["notes/ideas.md", "notes/todo.md", "code/dotfiles/.zshrc", "code/dotfiles/install.sh", "code/sandbox/scratch.ts", ".config/herdr/config.toml", ".zshrc", ".gitconfig"]) addPath(`${HOME}/${f}`, false);
    for (const c of this.chats?.paths() ?? []) addPath(c.path, c.dir);
    for (const r of REPOS) {
      addPath(r.root, true);
      for (const f of r.files) addPath(`${r.root}/${f}`, false);
    }
    for (const m of this.wss.values()) {
      addPath(m.path, true);
      if (m.ws.worktree && m.repo) for (const f of m.repo.files) addPath(`${m.path}/${f}`, false);
    }
    return t;
  }

  private isDir(path: string): boolean {
    return this.tree().has(this.resolve(path));
  }

  private badge(path: string): GitBadge | undefined {
    const ws = [...this.wss.values()].find((m) => m.path === path);
    if (ws?.repo) return { repoRoot: true, worktree: Boolean(ws.ws.worktree), branch: ws.ws.repo?.branch, dirty: this.wsDirty(ws.ws.id) };
    const repo = REPOS.find((r) => r.root === path);
    if (repo) return { repoRoot: true, worktree: false, branch: "main", dirty: repo.name === "infra" ? 2 : 0 };
    return undefined;
  }

  private fsList(path: string, hidden: boolean): unknown {
    const abs = this.resolve(path);
    const tree = this.tree();
    const kids = tree.get(abs);
    if (!kids) {
      const parent = abs.slice(0, abs.lastIndexOf("/")) || "/";
      if (tree.get(parent)?.has(abs.split("/").pop() ?? "")) throw apiError("invalid_params", `${abs} is not a directory`);
      throw apiError("not_found", `No such directory: ${abs}`);
    }
    const rng = new Rng(hash(abs));
    const entries: FsEntry[] = [...kids]
      .map((k) => {
        const dir = k.endsWith("/");
        const name = dir ? k.slice(0, -1) : k;
        const full = abs === "/" ? `/${name}` : `${abs}/${name}`;
        return { name, path: full, kind: dir ? ("dir" as const) : ("file" as const), hidden: name.startsWith("."), git: dir ? this.badge(full) : undefined, size: dir ? undefined : rng.int(200, 48_000), modified: this.now() - rng.int(60, 86400 * 30) * 1000 };
      })
      .filter((e) => hidden || !e.hidden)
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
    const containing = [...this.wss.values()].find((m) => abs === m.path || abs.startsWith(`${m.path}/`));
    const repo = repoForPath(abs);
    const git = containing?.repo ? this.badge(containing.path) : repo ? this.badge(repo.root) : undefined;
    return { path: abs, parent: abs === "/" ? undefined : abs.slice(0, abs.lastIndexOf("/")) || "/", entries, git };
  }

  private fsSearch(root: string, query: string, limit: number): unknown {
    const abs = this.resolve(root);
    const repo = repoForPath(abs);
    const files = repo ? repo.files : [];
    const q = query.toLowerCase();
    const score = (f: string): number => {
      const s = f.toLowerCase();
      if (!q) return 1;
      if (s.includes(q)) return 100 - s.indexOf(q) - s.length * 0.1;
      let i = 0;
      for (const ch of s) if (ch === q[i]) i++;
      return i === q.length ? 10 - s.length * 0.01 : -1;
    };
    const ranked = files.map((f) => [f, score(f)] as const).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]);
    return { files: ranked.slice(0, limit).map(([f]) => f), truncated: ranked.length > limit };
  }

  private fsRead(path: string, p: Record<string, unknown>): unknown {
    const abs = this.resolve(path);
    // Review's binary files: the working tree's bytes, in ranges as hostd reads them.
    const media = demoMediaPath(abs);
    if (media) {
      const read = demoMediaRead(media, "after", typeof p.offset === "number" ? p.offset : undefined, typeof p.maxBytes === "number" ? p.maxBytes : undefined);
      if (!read) throw apiError("not_found", `No such file: ${abs}`);
      return read.then((r) => ({ path: abs, ...r }));
    }
    // The Markdown documents the demo's diffs change: the working-tree version.
    const doc = demoDoc(abs.slice(abs.indexOf("/docs/") + 1))?.after;
    if (doc !== undefined && abs.includes("/docs/")) return { path: abs, size: doc.length, text: doc, truncated: false };
    const tree = this.tree();
    const parent = abs.slice(0, abs.lastIndexOf("/")) || "/";
    const name = abs.split("/").pop() ?? "";
    if (tree.has(abs)) throw apiError("invalid_params", `${abs} is a directory`);
    if (!tree.get(parent)?.has(name)) throw apiError("not_found", `No such file: ${abs}`);
    const chatText = this.chats?.read(abs);
    if (chatText !== undefined) return { path: abs, size: chatText.length, text: chatText, truncated: false };
    if (name.endsWith(".png")) return { path: abs, size: 48_211, base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", mime: "image/png", truncated: false };
    const text = name === "README.md" ? `# ${repoForPath(abs)?.name ?? "project"}\n\n${fileBody(abs, 30)}` : fileBody(abs, 80);
    return { path: abs, size: text.length, text, truncated: false };
  }

  // ---------------------------------------------------------------- git / gh

  private wsForCwd(cwd: string): WsModel {
    const abs = this.resolve(cwd);
    const m = [...this.wss.values()].sort((a, b) => b.path.length - a.path.length).find((x) => abs === x.path || abs.startsWith(`${x.path}/`));
    if (!m?.repo) throw apiError("git_error", `fatal: not a git repository: ${abs}`);
    return m;
  }

  private wsFiles(m: WsModel): ChangedFile[] {
    return [...this.sims.values()].filter((s) => s.agent.workspaceId === m.ws.id).flatMap((s) => s.files);
  }

  private gitStatus(cwd: string): unknown {
    const m = this.wsForCwd(cwd);
    const branch = m.ws.repo?.branch ?? "main";
    return {
      root: m.path,
      branch,
      upstream: m.ws.worktree ? `origin/${branch}` : "origin/main",
      ahead: m.ws.repo?.ahead ?? 0,
      behind: m.ws.worktree ? 0 : 0,
      defaultBranch: "main",
      base: new Rng(hash(`${m.path}base`)).hex(7),
      files: this.wsFiles(m),
    };
  }

  private gitBranches(cwd: string): unknown {
    const repo = repoForPath(this.resolve(cwd));
    if (!repo) throw apiError("git_error", `fatal: not a git repository: ${cwd}`);
    const now = this.now();
    const rng = new Rng(hash(repo.name));
    const current = this.wsForCwd(cwd).ws.repo?.branch;
    const branches: BranchInfo[] = [];
    const all = this.branchesOf(repo);
    for (const b of all) {
      const ws = [...this.wss.values()].find((m) => m.repo === repo && m.ws.repo?.branch === b);
      branches.push({ name: b, current: b === current, remote: false, upstream: `origin/${b}`, worktreePath: ws?.path, lastCommitAt: now - rng.int(5, 3000) * 60_000 });
    }
    for (const b of all.slice(0, 4)) branches.push({ name: `origin/${b}`, current: false, remote: true, lastCommitAt: now - rng.int(5, 3000) * 60_000 });
    branches.push({ name: "origin/release/1.0", current: false, remote: true, lastCommitAt: now - 9 * 86400_000 });
    return { branches, defaultBranch: "main", defaultBase: "origin/main" };
  }

  private gitDiff(cwd: string, path?: string): unknown {
    const m = this.wsForCwd(cwd);
    // Like real hostd: merge-base with the default branch, committed work included.
    const files = [...this.sims.values()].filter((s) => s.agent.workspaceId === m.ws.id).flatMap((s) => s.branchFiles()).filter((f) => !path || f.path === path);
    const patch = files.map((f) => fileDiff(f).patch).join("\n");
    return { base: `origin/main (${new Rng(hash(`${m.path}base`)).hex(7)})`, patch, files, truncated: false };
  }

  /** `git.show`: a binary file's base version (Review's "Before"); studio-pc plays a tf-hostd before 0.9.1. */
  private gitShow(p: Record<string, unknown>): unknown {
    if (this.variant !== "forge") throw apiError("unknown_method", "unknown method `git.show`");
    this.wsForCwd(this.str(p, "cwd"));
    const rev = this.str(p, "rev");
    const path = this.str(p, "path");
    if (path.includes("\\") || path.split("/").some((c) => c === "" || c === "." || c === "..")) throw apiError("invalid_params", `\`${path}\` is not a path inside the repository`);
    const pulled = this.pulls?.show(rev, path);
    if (pulled) return pulled;
    const quoted = demoSuggestShow(this.str(p, "cwd"), rev, path);
    if (quoted) return quoted;
    const read = demoMediaRead(path, "before", typeof p.offset === "number" ? p.offset : 0, typeof p.maxBytes === "number" ? p.maxBytes : undefined);
    if (!read) throw apiError("not_found", `\`${path}\` is not in \`${rev}\``);
    return read;
  }

  private gitCommit(cwd: string, message: string): unknown {
    const m = this.wsForCwd(cwd);
    const sims = [...this.sims.values()].filter((s) => s.agent.workspaceId === m.ws.id);
    const count = sims.reduce((n, s) => n + s.files.length, 0);
    if (!count) throw apiError("git_error", "nothing to commit, working tree clean");
    for (const s of sims) {
      s.commit();
      this.agentChanged(s.agent.id);
      this.metaChanged(s.agent.id);
    }
    if (m.ws.repo) m.ws.repo.ahead = (m.ws.repo.ahead ?? 0) + 1;
    this.dirtyWs.add(m.ws.id);
    const sha = this.rng.hex(40);
    const summary = message.split("\n")[0] ?? message;
    this.activity(sims[0]?.agent.id ?? "", "committed", `Committed on ${m.ws.repo?.branch ?? "main"}`, summary);
    return { sha, summary };
  }

  private gitPush(cwd: string): unknown {
    const m = this.wsForCwd(cwd);
    const branch = m.ws.repo?.branch ?? "main";
    if (m.ws.repo) m.ws.repo.ahead = 0;
    this.dirtyWs.add(m.ws.id);
    return { code: 0, stdout: "", stderr: `To ${m.repo?.remote}\n   ${this.rng.hex(7)}..${this.rng.hex(7)}  ${branch} -> ${branch}\nbranch '${branch}' set up to track 'origin/${branch}'.` };
  }

  /** Marks the pull request of the agent's workspace as being fixed by it (Make it green, rebase). */
  private askFix(sim: AgentSim): boolean {
    const pr = this.prs.get(sim.agent.workspaceId);
    if (!pr?.problem) return false;
    pr.fixAgent = sim.agent.id;
    pr.fixAt = this.now();
    return true;
  }

  private prView(pr: DemoPr): PrInfo {
    const sim = pr.fixAgent ? this.sims.get(pr.fixAgent) : undefined;
    const ended = sim?.agent.omp?.lastTurnEndedAt;
    const fixedAt = pr.fixAt !== undefined && ended !== undefined && ended > pr.fixAt && !sim?.busy ? ended : undefined;
    const view = demoPrView(pr, this.now(), fixedAt);
    return pr.forge === "gitlab" ? gitlabView(view, pr, this.now()) : view;
  }

  /** `gh.prStatus`: on a GitLab repository (omp-plugins) glab's merge request, and the forge even without one. */
  private prStatus(cwd: string): unknown {
    const abs = this.resolve(cwd);
    const parked = this.parkedPrs.get(abs);
    // a parked agent's worktree has no workspace any more: its PR is known by path
    if (parked && ![...this.wss.values()].some((m) => m.path === abs)) return { pr: this.prView(parked), ...(parked.forge === "gitlab" ? { forge: parked.forge } : {}) };
    const m = this.wsForCwd(cwd);
    const pr = this.prs.get(m.ws.id);
    const forge = m.repo && repoForge(m.repo) === "gitlab" ? { forge: "gitlab" as const } : {};
    return pr ? { pr: this.prView(pr), ...forge } : forge;
  }

  private prCreate(p: Record<string, unknown>): unknown {
    const m = this.wsForCwd(this.str(p, "cwd"));
    const gitlab = !!m.repo && repoForge(m.repo) === "gitlab";
    if (gitlab) {
      if (!m.ws.worktree) throw apiError("glab_error", "could not create merge request: the source branch is the target branch", { hint: "Create the MR from a feature branch" });
      const open = this.prs.get(m.ws.id);
      if (open) throw apiError("glab_error", `Another open merge request already exists for this source branch: !${open.number}`, { hint: "A merge request for this branch already exists." });
    } else {
      if (!m.ws.worktree) throw apiError("gh_error", "pull request create failed: head branch is the default branch", { hint: "Create the PR from a feature branch" });
      if (this.prs.has(m.ws.id)) throw apiError("gh_error", `a pull request for branch "${m.ws.repo?.branch}" already exists`);
    }
    const num = this.nextPr++;
    const url = m.repo ? prUrlOf(m.repo, num) : `https://github.com/demo/repo/pull/${num}`;
    const forge = gitlab ? { forge: "gitlab" as const, headSha: `${m.ws.repo?.head ?? ""}${this.rng.hex(40)}`.slice(0, 40) } : {};
    // The hero branch's first CI run fails (lint + a reduced-motion test): Review offers "Make it green".
    const pr: DemoPr = { number: num, url, title: this.str(p, "title"), state: "OPEN", draft: Boolean(p.draft), mergeable: false, createdAt: this.now(), ...forge, ...(m.ws.id === "w9" ? { problem: "checks" as const } : {}) };
    this.prs.set(m.ws.id, pr);
    const agent = [...this.sims.values()].find((s) => s.agent.workspaceId === m.ws.id);
    const w = forgeWords(pr.forge);
    this.activity(agent?.agent.id ?? "", "committed", `${w.short} ${w.ref(num)} opened`, pr.title);
    return this.prView(pr);
  }

  /** `gh.prMerge`: GitLab (glab, as tf-hostd) merges or squashes only, and only the head the app showed. */
  private prMerge(p: Record<string, unknown>): unknown {
    const m = this.wsForCwd(this.str(p, "cwd"));
    const pr = this.prs.get(m.ws.id);
    if (m.repo && repoForge(m.repo) === "gitlab") {
      if (p.method === "rebase") {
        throw apiError("invalid_params", "GitLab merges with a merge commit or a squash", { hint: "Pick Merge or Squash: the project's merge method (merge commit, semi-linear, fast-forward) decides the rest." });
      }
      if (!pr || pr.state !== "OPEN") throw apiError("glab_error", "there is no open merge request for this branch", { hint: "Create one first." });
      if (typeof p.head === "string" && p.head && pr.headSha && p.head !== pr.headSha) {
        throw apiError("glab_error", `SHA does not match HEAD of source branch: ${pr.headSha}`, { hint: "The branch moved since you looked: read it again before merging." });
      }
      if ((this.prView(pr).checks?.pending ?? 0) > 0) {
        throw apiError("glab_error", "405 Method Not Allowed: the pipeline must succeed", { hint: "GitLab can't merge it yet: conflicts, a pipeline that must pass, missing approvals, unresolved threads, or a rebase the project needs." });
      }
    } else {
      if (!pr) throw apiError("gh_error", "no pull requests found for this branch");
      if (this.now() - pr.createdAt < 10_000) throw apiError("gh_error", "Pull request is not mergeable: required checks are pending", { retryable: true });
    }
    pr.state = "MERGED";
    const agent = [...this.sims.values()].find((s) => s.agent.workspaceId === m.ws.id);
    const w = forgeWords(pr.forge);
    this.activity(agent?.agent.id ?? "", "committed", `${w.short} ${w.ref(pr.number)} merged`, pr.title);
    return {};
  }

  // ---------------------------------------------------------------- terminals

  private term(id: unknown): DemoTerm {
    const t = typeof id === "string" ? this.terms.get(id) : undefined;
    if (!t || t.isClosed) throw apiError("not_found", `terminal ${String(id)} is not open`);
    return t;
  }

  private termOpen(p: Record<string, unknown>): unknown {
    const target = (p.target ?? {}) as Record<string, unknown>;
    let paneId: string;
    let agentId: string | undefined;
    let ws: WsModel | undefined;
    if (target.kind === "agent") {
      const sim = this.sim(target.agentId);
      paneId = sim.agent.paneId;
      agentId = sim.omp ? sim.agent.id : undefined;
      ws = this.wss.get(sim.agent.workspaceId);
    } else if (target.kind === "pane") {
      paneId = this.str(target, "paneId");
      ws = [...this.wss.values()].find((m) => m.ws.tabs.some((t) => t.panes.some((pp) => pp.id === paneId)));
      if (!ws) throw apiError("not_found", `pane ${paneId} not found`);
      const sim = [...this.sims.values()].find((s) => s.agent.paneId === paneId);
      agentId = sim?.omp ? sim.agent.id : undefined;
    } else if (target.kind === "shell") {
      const wsId = typeof target.workspaceId === "string" ? target.workspaceId : undefined;
      ws = wsId ? this.wsModel(wsId) : [...this.wss.values()][0];
      if (!ws) throw apiError("not_found", "no workspace to open a shell in");
      paneId = this.addPane(ws.ws.id, typeof target.split === "string" ? target.split : "right");
      ws.shellPanes.push(paneId);
      for (const tab of ws.ws.tabs) for (const pp of tab.panes) if (pp.id === paneId) pp.title = "zsh";
    } else throw apiError("invalid_params", "target.kind must be pane, agent or shell");
    const mode = p.mode === "observe" ? "observe" : "control";
    if (mode === "control") {
      const holder = [...this.terms.values()].find((t) => t.paneId === paneId && t.mode === "control" && !t.isClosed);
      if (holder) {
        if (!p.takeover) throw apiError("busy", "Another client holds the input lease for this pane", { hint: "Open with takeover, or watch read-only", retryable: true });
        holder.close("terminal attach taken over");
        this.terms.delete(holder.termId);
      }
    }
    // Control sizes the pane; an observer is framed at the pane's grid (the user's herdr TUI by default).
    const asked = { cols: Number(p.cols) || 100, rows: Number(p.rows) || 30 };
    const grid = mode === "control" ? asked : (this.paneGrids.get(paneId) ?? DEMO_PANE_GRID);
    if (mode === "control") {
      this.paneGrids.set(paneId, grid);
      for (const o of this.terms.values()) if (o.paneId === paneId && o.mode === "observe" && !o.isClosed) o.resize(grid.cols, grid.rows);
    }
    const termId = `t${this.nextTerm++}-${this.id}`;
    const wsm = ws as WsModel;
    const sim = agentId ? this.sims.get(agentId) : undefined;
    const term = new DemoTerm(
      termId,
      paneId,
      agentId,
      mode,
      grid.cols,
      grid.rows,
      {
        hostname: this.info.hostname,
        ...this.shellContext(wsm),
        stopHerdr: () => this.herdr.stopServer(),
        prompt: sim ? (text) => this.terminalLine(sim, text) : undefined,
        abort: sim ? () => sim.abort("Interrupted (Esc)") : undefined,
        render: sim ? (rows) => sim.renderTui(rows) : undefined,
        dialogKey: sim ? (data) => sim.terminalKey(data) : undefined,
        program: agentId ? undefined : demoProgram(wsm, paneId, () => this.dirtyWs.add(wsm.ws.id)),
        after: (ms, cb) => {
          this.env.clock.after(ms, cb);
        },
      },
      (ev) => this.env.emit({ type: "term", hostId: this.id, termId, ev }),
    );
    this.terms.set(termId, term);
    this.env.clock.after(20, () => term.start());
    return { termId, paneId, title: term.title };
  }

  /** The demo shell's view of workspace `wsm` at `cwd`: its terminals, and its agents' `!` commands. */
  private shellContext(wsm: WsModel, cwd = wsm.path): ShellContext {
    return {
      cwd,
      branch: wsm.ws.repo?.branch,
      agents: () => [...this.sims.values()].map((s) => ({ name: s.agent.name, state: s.agent.state, pane: s.agent.paneId })),
      gitStatus: () => {
        const files = this.wsFiles(wsm);
        return files.length ? [`On branch ${wsm.ws.repo?.branch ?? "main"}`, "Changes not staged for commit:", ...files.map((f) => `  \x1b[31m${f.status === "added" ? "new file" : "modified"}:   ${f.path}\x1b[0m`)] : [`On branch ${wsm.ws.repo?.branch ?? "main"}`, "nothing to commit, working tree clean"];
      },
    };
  }

  termInput(termId: string, data: string): void {
    this.terms.get(termId)?.input(data);
  }

  // ---------------------------------------------------------------- host.*

  private usageReport(days: number): unknown {
    const now = new Date(this.now());
    const rng = new Rng(hash(`${this.id}usage`));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400_000);
      const weekend = d.getDay() === 0 || d.getDay() === 6;
      const cost = i === 0 ? this.usageTotals.costUsd : (weekend ? 3 : 14) + rng.range(-3, 12);
      out.push({ day: d.toISOString().slice(0, 10), costUsd: Math.round(cost * 100) / 100, tokens: i === 0 ? this.usageTotals.tokens : Math.round(cost * 120_000 + rng.range(0, 200_000)) });
    }
    const total = out.reduce((n, d) => n + d.costUsd, 0);
    const share = [0.46, 0.27, 0.19, 0.05, 0.03];
    return {
      today: { ...this.usageTotals, costUsd: Math.round(this.usageTotals.costUsd * 100) / 100 },
      days: out,
      models: MODELS.map((m, i) => ({ model: `${m.provider}/${m.id}`, costUsd: Math.round(total * (share[i] ?? 0.01) * 100) / 100, tokens: Math.round(total * (share[i] ?? 0.01) * 110_000) })),
    };
  }

  private pastSessions(cwd: string | undefined, limit: number): PastSession[] {
    const now = this.now();
    const session = (s: AgentSim): PastSession => ({ file: s.agent.omp?.sessionFile ?? "", id: s.agent.omp?.sessionId ?? s.agent.id, title: s.agent.title, cwd: s.agent.cwd, updatedAt: s.agent.live.lastEventAt ?? now, messages: s.items.length, live: false });
    const live: PastSession[] = [...this.sims.values()].filter((s) => s.agent.omp).map((s) => ({ ...session(s), live: true, agentId: s.agent.id }));
    const exited = [...this.parking.exited.values()].map(session);
    const titles = ["Spike: collab relay in Rust", "Investigate herdr pane resize flicker", "Draft pricing page copy", "Port settings to Radix", "Profile cold start on Android", "Fix WSL path translation", "Write release notes 0.9", "Evaluate xterm WebGL fallback", "Audit notification permissions", "Clean up dead feature flags", "Benchmark russh vs ssh2", "Explore offline snapshot cache"];
    const rng = new Rng(hash(`${this.id}sessions`));
    const old: PastSession[] = titles.map((title, i) => {
      const repo = REPOS[i % REPOS.length] as RepoDef;
      return { file: `${HOME}/.omp/agent/sessions/${repo.name}-${i}.jsonl`, id: `01JOLD${i}${rng.hex(6).toUpperCase()}`, title, cwd: repo.root, updatedAt: now - (i + 1) * rng.int(3, 20) * 3600_000, messages: rng.int(8, 240), live: false };
    });
    return [...live, ...exited, ...old, ...(this.chats?.sessions() ?? [])].filter((s) => !cwd || s.cwd?.startsWith(this.resolve(cwd))).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  private resume(p: Record<string, unknown>): unknown {
    const file = this.str(p, "sessionFile");
    const target = (p.target ?? {}) as Record<string, unknown>;
    const back = this.parking.reopen(file, target.kind === "pane" ? this.str(target, "paneId") : undefined);
    if (back) return back;
    const session = this.pastSessions(undefined, 100).find((s) => s.file === file);
    if (!session) throw apiError("not_found", `session file ${file} not found`);
    if (session.live) throw apiError("busy", "That session is open in a running omp", { hint: `Open agent ${session.agentId ?? ""} instead` });
    const res = this.startAgent({ target: p.target, spec: { kind: "omp" } }) as { agentId: string; paneId: string; workspaceId: string };
    const sim = this.sims.get(res.agentId);
    if (sim) {
      sim.agent.title = session.title ?? sim.agent.title;
      const t = this.now();
      sim.seed([{ t: "user", text: session.title ?? "Resume" }, { t: "say", text: "Earlier work restored from the session file." }, { t: "mode", text: `Resumed ${file.split("/").pop()}` }], t - 60_000, t);
      this.agentChanged(sim.agent.id);
    }
    return res;
  }

  /**
   * Like tf-hostd, every fix runs on its own: config fixes apply at once, installs one after
   * another (~3.5 s each) after the reply, which lists them in `applying`; `HostInfo.setup` follows
   * each outcome (a failed install stays open with `failed`).
   */
  private setupApply(fixes: string[]): SetupStatus {
    const known = new Set(this.setup.issues.map((i) => i.id));
    for (const f of fixes) if (!known.has(f)) throw apiError("invalid_params", `Unknown fix ${f}`);
    const installs = fixes.filter((f) => SETUP_INSTALLS[f]);
    const issues: SetupIssue[] = this.setup.issues.filter((i) => installs.includes(i.id) || !fixes.includes(i.id));
    this.setup = {
      ...this.setup,
      herdrIntegration: this.setup.herdrIntegration || fixes.includes("install-herdr-integration"),
      globalSharing: this.setup.globalSharing || fixes.includes("enable-global-sharing"),
      globalBridge: this.setup.globalBridge || fixes.includes("install-global-bridge"),
      relay: true,
      issues,
      applying: [...(this.setup.applying ?? []), ...installs],
      failed: (this.setup.failed ?? []).filter((f) => !fixes.includes(f.id)),
    };
    installs.forEach((id, i) => this.env.clock.after((i + 1) * SETUP_INSTALL_MS, () => this.finishInstall(id)));
    this.publishSetup();
    return this.setup;
  }

  private finishInstall(id: string): void {
    const applying = (this.setup.applying ?? []).filter((f) => f !== id);
    const offline = id === "install-ffmpeg" && !this.ffmpegInstallTried;
    if (id === "install-ffmpeg") this.ffmpegInstallTried = true;
    const error = { code: "install_failed", message: "E: Failed to fetch http://deb.debian.org/debian/pool/main/f/ffmpeg/ffmpeg_7.1.1-1_amd64.deb  Temporary failure resolving 'deb.debian.org' (exit 100)", retryable: false };
    this.setup = offline
      ? { ...this.setup, applying, failed: [...(this.setup.failed ?? []), { id, error }] }
      : { ...this.setup, applying, issues: this.setup.issues.filter((i) => i.id !== id) };
    this.publishSetup();
  }

  /** Host setup's GitHub items, then GitLab's with the board's forges (tf-hostd's order). */
  private gitItems(setup: SetupStatus): SetupStatus {
    const github = this.github.applyTo(setup);
    return this.gitlab ? this.gitlab.applyTo(github, ["github", "gitlab"]) : github;
  }

  private publishSetup(): void {
    this.info = { ...this.info, setup: this.setup };
    if (!this.online) return;
    this.rev += 1;
    this.env.emit({ type: "hostPatch", hostId: this.id, rev: this.rev, ops: [{ op: "info", info: this.info }] });
  }

  private activityPage(p: Record<string, unknown>): unknown {
    const before = typeof p.before === "number" ? p.before : Number.POSITIVE_INFINITY;
    const limit = typeof p.limit === "number" ? p.limit : 50;
    const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
    const all = this.activityLog.filter((e) => e.at < before && (!agentId || e.agentId === agentId));
    return { events: all.slice(0, limit), hasMore: all.length > limit };
  }

  /** For tests: whether the host ever reached online. */
  get wasOnline(): boolean {
    return this.everOnline;
  }

  /** For tests / director: the agent simulations. */
  agentSims(): AgentSim[] {
    return [...this.sims.values()];
  }

  /** True when the phase means "show stale". */
  get offlineLike(): boolean {
    return OFFLINE.includes(this.status.phase);
  }
}
