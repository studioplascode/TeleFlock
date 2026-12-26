import type { CompactionItem, ImageRef, QueueInfo, SecretAsk, SecretInfo } from "@/core/gen";
import type {
  AgentChatInfo,
  Agent,
  Answer,
  AskStep,
  Capabilities,
  ChangedFile,
  HistoryPage,
  NeedsOption,
  NeedsYou,
  NotifyAction,
  NotifyKind,
  PulseKind,
  SessionEvent,
  SessionMeta,
  SessionSnapshot,
  Subagent,
  ThinkingLevel,
  TodoPhase,
  ToolItem,
  ToolStatus,
  TranscriptItem,
  TreeInfo,
  TpsSplit,
  UiRequest,
  ActivityKind,
  OmpMode,
  GoalInfo,
  ModelRef,
  ModelShare,
  UndoPoint,
  UndoResult,
} from "@/core/gen";
import { apiError } from "../errors";
import { lastRefusalRowId } from "../refusal";
import { lastTurnRetryable } from "../retryable";
import { chatTurn } from "./chats";
import { fileDiff } from "./codegen";
import { MODELS, type AgentDef } from "./data";
import { parseFormAnswer } from "../formAnswer";
import { boardReportSteps, formAnswerSteps, PRESENT_KIND_WORD } from "./presented";
import { estimatePct, lastAsk, nextAsk, stageOf, stepMs } from "./progress";
import { DemoRequest } from "./requestTrace";
import { hash, type Rng } from "./rng";
import { replyTurn, type Step, subagentRow, type TaskSub, taskSubs, think, type ToolSpec, type UiSpec } from "./scripts";
import { type Before, lastSent, ranIn } from "./undo";

/** What an agent simulation needs from its host. */
export interface SimHost {
  now(): number;
  rng: Rng;
  /** Session event for subscribers of this agent (dropped when nobody listens). */
  session(agentId: string, ev: SessionEvent): void;
  agentChanged(agentId: string): void;
  metaChanged(agentId: string): void;
  pulse(agentId: string, kind: PulseKind, n: number): void;
  notify(agentId: string, kind: NotifyKind, title: string, body: string, ui?: UiRequest, actions?: NotifyAction[]): void;
  activity(agentId: string, kind: ActivityKind, title: string, detail?: string): void;
  usage(tokensIn: number, tokensOut: number, usd: number): void;
  /** Mirror text into terminals attached to this agent (omp-like TUI). */
  termWrite(agentId: string, text: string): void;
  repoFiles(agentId: string): { repo: string; files: string[] };
}

type Active =
  /** `itemId` null: the model sends nothing of the thought until it is over (`unseen`). */
  | { k: "think"; itemId: string | null; start: number; ms: number; text: string; shown: number }
  | { k: "say"; itemId: string; text: string; shown: number; rate: number }
  | { k: "tool"; itemId: string; start: number; spec: ToolSpec; outShown: number; output: string; subs: TaskSub[]; irc: Map<string, string>; frame: number }
  | { k: "retry"; until: number }
  | { k: "wait"; start: number; until: number };

interface PendingUi {
  request: UiRequest;
  spec: UiSpec;
  then: Extract<Step, { t: "ui" }>["then"];
  toolItemId?: string;
  /** What the agent wrote before asking (asks), the same for every question of the ask. */
  context?: string;
  /** A multi-question ask (`spec.questions`): the open question and the answers given before it. */
  /** `answers[i]`: undefined while question i has none (not reached, skipped); `notes[i]`: the note on a deck's card, skipped or not. */
  ask?: { index: number; answers: Array<Answer | undefined>; notes: Array<string | undefined> };
}

const CHARS_PER_SEC = 160; // ≈ 40 tok/s
/** A queued steer waits at least this long for a step boundary (omp delivers between steps). */
const STEER_LAND_MS = 2500;
/** omp's F5 mid-request: the old request ends, and the next one is answered, after this long. */
const RESTART_MS = 1500;
/** omp compacts a demo session for this long. */
const COMPACT_MS = 25_000;
/** The advisor reviews each finished reply/tool with a reviewer model (omp `modelRoles.advisor`). */
const ADVISOR_MODEL = MODELS.find((m) => m.id === "gpt-5.5");
/** omp's `smol` role, which serves the main agent's side calls (session titles, judges). */
const SIDE_MODEL = MODELS.find((m) => m.id === "gpt-6-luna");
type Spender = Exclude<keyof TpsSplit, "models">;

/** A model as `CostSplit.models` / `TpsSplit.models` group it: `provider/id`. */
function modelKey(m: { provider: string; id: string } | undefined): string | undefined {
  return m && `${m.provider}/${m.id}`;
}

function addPart(parts: Map<string, number>, key: string | undefined, value: number): void {
  if (key && value > 0) parts.set(key, (parts.get(key) ?? 0) + value);
}

/** `figure` in the proportions of `parts` (`provider/id` → value), the largest first, as tf-hostd's `ModelShare`s. */
function shares(spender: Spender, parts: Map<string, number>, figure: number): ModelShare[] {
  const known = [...parts.values()].reduce((n, v) => n + v, 0);
  if (!(figure > 0 && known > 0)) return [];
  return [...parts]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([key, v]) => ({ spender, model: key.slice(key.indexOf("/") + 1), provider: key.slice(0, key.indexOf("/")), value: (v * figure) / known }));
}

const TODO_STATUS_LABEL: Record<string, string> = { completed: "✓", inProgress: "●", pending: "○", blocked: "◆", abandoned: "✗" };

export class AgentSim {
  readonly agent: Agent;
  readonly omp: boolean;
  items: TranscriptItem[] = [];
  private readonly byId = new Map<string, TranscriptItem>();
  private seq = 0;
  private queue: Step[] = [];
  private cur: Active | null = null;
  /** Tool calls running alongside the turn (`ToolSpec.background`). */
  private bg: Extract<Active, { k: "tool" }>[] = [];
  pending: PendingUi | null = null;
  private tokenLog: { at: number; n: number; src: Spender; model?: string }[] = [];
  private ctxTokens: number;
  private window: number;
  files: ChangedFile[];
  todos: TodoPhase[];
  subagents: Subagent[] = [];
  queueSteer: string[] = [];
  /** The images sent with each queued steer and follow-up (Send what you see), by its text. */
  private queuedImages = new Map<string, ImageRef[]>();
  /** Messages a side answer drafted (`./btw`), by their text, until their row lands. */
  readonly fromBtw = new Set<string>();
  /** Who sent each `queueSteer` entry (other devices' steers carry their name). */
  private steerAuthors: (string | undefined)[] = [];
  /** When the oldest queued steer was sent. */
  private steerSince = 0;
  queueFollow: string[] = [];
  /** What tf-hostd holds for the session's MCP reload (`QueueInfo.afterReload`): sent once omp's queue is done, the first with its own turn. */
  queueHeld: { text: string; steps?: Step[] }[] = [];
  model?: ModelRef;
  thinking?: ThinkingLevel;
  fast = false;
  mode: OmpMode = "normal";
  /** omp ≥ 19.6's precise mode (`/precise`); it excludes plan and goal modes. */
  precise = false;
  goal?: GoalInfo;
  caps: Capabilities;
  /** USD billed by the main agent's own calls and by its advisor; subagents bill through their rows. */
  mainUsd: number;
  /** `mainUsd` by model (`provider/id`): the models it ran on and its side calls' (`CostSplit.models`). */
  private mainByModel = new Map<string, number>();
  advisorUsd: number;
  /** The advisor is reviewing (streaming its notes) until then, at `advisorRate` tok/s. */
  private advisorUntil = 0;
  private advisorRate = 0;
  tokensIn = 0;
  tokensOut = 0;
  private lastPulseTool = 0;
  /** Simulates a quiet stretch (no events) while still working. */
  private silentSince: number | null = null;
  /** The provider request in flight: from a reply's first thought to the tool call, dialog or end that closes it. */
  private request: DemoRequest | null = null;
  /** Where each message sent here found the agent, by its row (`undoMessage`). */
  private readonly before = new Map<string, Before>();
  /** Main-agent output this turn, and the last finished turn's average (`SessionMeta.tps`). */
  private turnOut = 0;
  private lastTurnTps: number | undefined;
  /** `SessionMeta.agentChat`: the host's agent chat log of this session (set by the host; absent on a host before 0.9.0). */
  chatInfo?: () => AgentChatInfo | undefined;

  constructor(
    private readonly host: SimHost,
    def: AgentDef,
    paneId: string,
    tabId: string,
    workspace: { id: string; cwd: string; repo?: string; branch?: string },
  ) {
    const now = host.now();
    this.omp = def.kind === "omp";
    const m = def.model ? MODELS.find((x) => x.label === def.model) : undefined;
    this.model = m ? { provider: m.provider, id: m.id, label: m.label } : undefined;
    this.thinking = def.thinking;
    this.window = m?.contextWindow ?? 200_000;
    this.ctxTokens = Math.round(((def.ctxPct ?? 10) / 100) * this.window);
    // Seeded history: a slice of the def's spend went to the advisor (omp agents only), and of the
    // main agent's a little to its side calls (titles, judges) on the smol model.
    this.advisorUsd = this.omp ? (def.cost ?? 0) * 0.07 : 0;
    this.mainUsd = (def.cost ?? 0) - this.advisorUsd;
    addPart(this.mainByModel, modelKey(m), this.mainUsd * 0.96);
    addPart(this.mainByModel, modelKey(SIDE_MODEL), this.mainUsd * 0.04);
    // Changed files accumulate from the seeded history's edit calls (see seeds.ts), not from the def.
    this.files = [];
    this.todos = structuredClone(def.todos ?? []);
    const state = def.fresh ? "idle" : def.column === "running" ? "working" : def.column === "needs" ? "blocked" : def.column === "review" ? "done" : "idle";
    this.caps = capsFor(this.omp && def.link !== "notShared", def.id === "deps");
    this.agent = {
      id: def.id,
      name: def.id,
      kind: def.kind,
      paneId,
      tabId,
      workspaceId: workspace.id,
      state,
      stateSince: now - def.since * 1000,
      column: def.column,
      archived: def.column === "done",
      turns: def.fresh ? 0 : Math.max(1, Math.round(def.age / 600)),
      title: def.title,
      cwd: workspace.cwd,
      repo: workspace.repo,
      branch: workspace.branch,
      startedAt: now - def.age * 1000,
      live: { lastEventAt: now - (def.column === "running" ? 0 : def.since * 1000), streaming: false, thinking: false, line: def.line },
    };
    if (this.omp) {
      this.agent.omp = {
        sessionId: `01J${def.id.toUpperCase().padEnd(8, "X")}${(def.age % 9973).toString(36).toUpperCase()}`,
        sessionFile: `/home/demo/.omp/agent/sessions/${def.id}.jsonl`,
        // Distinct per agent: omp's agent mesh addresses an instance by its pid.
        pid: 40_000 + (hash(def.id) % 25_000),
        version: "18.12.3",
        link: def.link ?? "live",
        linkReason: def.link === "notShared" ? "noRoom" : undefined,
        linkVia: def.link === "notShared" ? undefined : def.id === "deps" ? "collab" : "bridge",
        linkError: def.link === "notShared" ? "omp runs without the TeleFlock bridge and isn't sharing a room on TeleFlock's relay (started by hand before the bridge was installed)." : undefined,
        bridge: def.link !== "notShared" && def.id !== "deps",
        fast: false,
        mode: "normal",
        queue: { steering: [], followUp: [] },
      };
      if (def.recap) this.agent.omp.recap = { text: def.recap, at: now - Math.max(0, def.since - 240) * 1000 };
    }
    this.refreshDerived();
  }

  // ---------------------------------------------------------------- derived state

  private get state() {
    return this.agent.state;
  }

  refreshDerived(): void {
    const a = this.agent;
    const branch = this.branchFiles();
    const added = branch.reduce((n, f) => n + f.added, 0);
    const removed = branch.reduce((n, f) => n + f.removed, 0);
    a.diff = branch.length ? { added, removed, files: branch.length } : undefined;
    if (!a.omp) return;
    const tasks = this.todos.flatMap((p) => p.tasks);
    const live = this.subagents.filter((s) => s.status === "running").length;
    a.omp = {
      ...a.omp,
      model: this.model,
      thinking: this.thinking,
      fast: this.fast,
      mode: this.mode,
      goal: this.goal,
      // Unclamped like omp's own: a model's real window can exceed the one omp lists (`ctxPct` > 100), the meters show tokens then.
      context: { tokens: this.ctxTokens, window: this.window, pct: Math.round((this.ctxTokens / this.window) * 100) },
      cost: this.costInfo(),
      todos: tasks.length
        ? { done: tasks.filter((t) => t.status === "completed").length, total: tasks.length, current: tasks.find((t) => t.status === "inProgress")?.content }
        : undefined,
      subagents: this.subagents.length ? { live, total: this.subagents.length, completionPct: meanCompletion(this.subagents) } : undefined,
      queue: this.queueInfo(),
      // omp's F5 (tf-hostd ≥ 0.10.0): a stopped or failed turn to run again (not a refusal); a request to restart: `tellRequest`
      retryable: this.retryable,
      undo: this.undoPoint,
    };
  }

  /** The message Undo takes back (`OmpInfo.undo`): the newest in the conversation, while none is queued after it. */
  private get undoPoint(): UndoPoint | undefined {
    if (!this.caps.bridge || this.queueSteer.length || this.queueFollow.length) return undefined;
    const sent = lastSent(this.items);
    return sent && { id: sent.id, at: sent.at };
  }

  /** `OmpInfo.request`, and with one in flight omp's F5 mid-request (`requestRestart`), where the session's bridge has them. */
  private tellRequest(): void {
    const { omp, id } = this.agent;
    const request = this.request?.at(this.host.now());
    if (!omp || !this.caps.retry || request === omp.request) return;
    this.agent.omp = { ...omp, request, requestRestart: request ? true : undefined };
    this.host.agentChanged(id);
  }

  /** omp's subagent spend: every subagent row's own bill. */
  private subagentUsd(): number {
    return this.subagents.reduce((n, s) => n + (s.costUsd ?? 0), 0);
  }

  private costInfo(): NonNullable<NonNullable<Agent["omp"]>["cost"]> {
    const subagents = this.subagentUsd();
    const split = { main: round3(this.mainUsd), subagents: round3(subagents), advisor: round3(this.advisorUsd) };
    const subModels = new Map<string, number>();
    for (const s of this.subagents) addPart(subModels, modelKey(MODELS.find((m) => m.label === s.model)), s.costUsd ?? 0);
    const advisorModels = new Map<string, number>();
    addPart(advisorModels, modelKey(ADVISOR_MODEL), this.advisorUsd);
    return {
      usd: round3(this.mainUsd + subagents + this.advisorUsd),
      input: this.tokensIn + 380_000,
      output: this.tokensOut + 36_000,
      cacheRead: 1_240_000,
      cacheWrite: 88_000,
      split: {
        ...split,
        models: [...shares("main", this.mainByModel, split.main), ...shares("subagents", subModels, split.subagents), ...shares("advisor", advisorModels, split.advisor)],
      },
    };
  }

  /** The session's secrets (`SessionMeta.secrets`, demo/secrets.ts): names and sizes, never a value. */
  secretList: SecretInfo[] = [];

  /** What the pending dialog `requestId` asks for when it asks for a secret. */
  pendingSecret(requestId: string): SecretAsk | undefined {
    return this.pending?.request.id === requestId ? this.pending.request.secret : undefined;
  }

  /**
   * The session's meta as an event carries it: copies of the lists this sim goes on changing in place (todos' statuses,
   * subagent rows, changed files), as the wire's JSON would be. The app keeps what an event carried and the React
   * Compiler memoizes on those lists' identity, so a shared list left the inspector's cards as they were first sent.
   */
  meta(): SessionMeta {
    const a = this.agent;
    return {
      sessionId: a.omp?.sessionId,
      sessionFile: a.omp?.sessionFile,
      title: a.title,
      cwd: a.cwd,
      model: this.model,
      thinking: this.thinking,
      fast: this.fast,
      mode: this.mode,
      ...(this.precise ? { precise: true } : {}),
      goal: this.goal,
      context: a.omp?.context,
      cost: a.omp?.cost,
      tps: this.lastTurnTps,
      todos: structuredClone(this.todos),
      subagents: [...this.subagents],
      // Hosts before 0.9.0 also listed omp's own `local://` writes here; the inspector drops them.
      files: this.agent.id === "kanban" ? [...this.branchFiles(), { path: "local://PLAN.md", added: 38, removed: 0, status: "added" }, { path: "local://reports/scan.md", added: 64, removed: 0, status: "added" }] : [...this.branchFiles()],
      queue: this.queueInfo(),
      tree: this.tree(),
      caps: this.caps,
      startedAt: a.startedAt,
      agentChat: this.chatInfo?.(),
      secrets: this.secretList.length,
    };
  }

  private tree(): TreeInfo {
    const nodes: TreeInfo["nodes"] = [];
    let parent: string | undefined;
    for (const it of this.items) {
      if (it.kind !== "user" && !(it.kind === "assistant" && !it.streaming)) continue;
      nodes.push({ id: it.id, parentId: parent, kind: it.kind, label: it.text.slice(0, 64), at: it.at, onPath: true, children: 1 });
      parent = it.id;
    }
    const last = nodes[nodes.length - 1];
    if (last) last.children = 0;
    if (this.agent.id === "push" && nodes.length > 2) {
      const forkFrom = nodes[1] as TreeInfo["nodes"][number];
      forkFrom.children = 2;
      nodes.push({ id: "push-fork-1", parentId: forkFrom.id, kind: "user", label: "try-unifiedpush: what would UnifiedPush need?", at: forkFrom.at + 60_000, onPath: false, children: 1 });
      nodes.push({ id: "push-fork-2", parentId: "push-fork-1", kind: "assistant", label: "A distributor app per device plus…", at: forkFrom.at + 90_000, onPath: false, children: 0 });
    }
    return { nodes, leafId: last?.id };
  }

  snapshot(limit: number): SessionSnapshot {
    const start = Math.max(0, this.items.length - limit);
    return {
      agentId: this.agent.id,
      meta: this.meta(),
      items: this.items.slice(start),
      hasMore: start > 0,
      cursor: start > 0 ? String(start) : undefined,
      // a prompt only the terminal answers has no dialog in the app
      ui: this.pending?.spec.terminal ? undefined : this.pending?.request,
    };
  }

  history(cursor: string, limit: number): HistoryPage {
    const end = Math.max(0, Math.min(this.items.length, Number(cursor) || 0));
    const start = Math.max(0, end - limit);
    return { items: this.items.slice(start, end), hasMore: start > 0, cursor: start > 0 ? String(start) : undefined };
  }

  // ---------------------------------------------------------------- transcript primitives

  private id(): string {
    return `${this.agent.id}-${(++this.seq).toString(36)}`;
  }

  /** Puts a row another script writes into this transcript (the agent mesh's messages, `agentChat.ts`). */
  addRow(item: TranscriptItem): void {
    this.put(item);
  }

  private put(item: TranscriptItem, emit = true): void {
    const isNew = !this.byId.has(item.id);
    this.byId.set(item.id, item);
    if (isNew) this.items.push(item);
    else this.items[this.items.findIndex((x) => x.id === item.id)] = item;
    if (emit) {
      this.host.session(this.agent.id, { k: "upsert", item });
      this.touch("event", 1);
    }
  }

  private append(id: string, field: "text" | "output", text: string): void {
    const item = this.byId.get(id);
    if (!item) return;
    let next: TranscriptItem;
    if (field === "text" && (item.kind === "assistant" || item.kind === "thinking")) next = { ...item, text: item.text + text };
    else if (field === "output" && item.kind === "tool") next = { ...item, output: (item.output ?? "") + text };
    else return;
    this.byId.set(id, next);
    this.items[this.items.findIndex((x) => x.id === id)] = next;
    this.host.session(this.agent.id, { k: "append", id, field, text });
  }

  private touch(kind: PulseKind, n: number): void {
    const now = this.host.now();
    this.agent.live = { ...this.agent.live, lastEventAt: now };
    this.host.pulse(this.agent.id, kind, n);
    this.host.agentChanged(this.agent.id);
  }

  private tokens(n: number, src: Exclude<Spender, "subagents"> = "main"): void {
    const now = this.host.now();
    const m = src === "advisor" ? ADVISOR_MODEL : MODELS.find((x) => x.id === this.model?.id);
    if (src === "main") this.request?.received(now, n * 4);
    this.tokenLog.push({ at: now, n, src, model: modelKey(m) });
    this.tokensOut += n;
    if (src === "main") this.ctxTokens = Math.min(this.window * 0.97, this.ctxTokens + n);
    const usd = (n * (m?.outPerM ?? 10)) / 1e6;
    if (src === "advisor") this.advisorUsd += usd;
    else {
      this.mainUsd += usd;
      addPart(this.mainByModel, modelKey(m), usd);
      this.turnOut += n;
    }
    this.host.usage(0, n, usd);
  }

  /** Running subagents stream `n` tokens between them, each on its own model. Their output is billed by their rows (`subagentRow` cost), counted in `tick`. */
  private subagentTokens(n: number, running: Subagent[]): void {
    const at = this.host.now();
    this.tokensOut += n;
    for (const s of running) this.tokenLog.push({ at, n: n / running.length, src: "subagents", model: modelKey(MODELS.find((m) => m.label === s.model)) });
  }

  private inputTokens(n: number): void {
    this.tokensIn += n;
    this.ctxTokens = Math.min(this.window * 0.97, this.ctxTokens + Math.round(n * 0.15));
    const m = MODELS.find((x) => x.id === this.model?.id);
    const usd = (n * (m?.inPerM ?? 3) * 0.25) / 1e6; // mostly cache reads
    this.mainUsd += usd;
    addPart(this.mainByModel, modelKey(m), usd);
    this.host.usage(n, 0, usd);
  }

  /** The advisor starts reviewing the latest step: it reads the context and streams a short note. */
  private advise(now: number): void {
    const rng = this.host.rng;
    const read = 6000 + rng.int(0, 6000);
    const usd = (read * (ADVISOR_MODEL?.inPerM ?? 3) * 0.25) / 1e6;
    this.advisorUsd += usd;
    this.tokensIn += read;
    this.host.usage(read, 0, usd);
    this.advisorUntil = now + rng.range(1500, 3200);
    this.advisorRate = rng.range(45, 75);
  }

  /** Rolling output tok/s over the last 3 s, per spender (same window as tf-hostd's main rate), and per model. */
  private tps(now: number): { tps?: number; split?: TpsSplit } {
    this.tokenLog = this.tokenLog.filter((x) => now - x.at <= 3000);
    const split = { main: 0, subagents: 0, advisor: 0 };
    const parts: Record<Spender, Map<string, number>> = { main: new Map(), subagents: new Map(), advisor: new Map() };
    for (const x of this.tokenLog) {
      split[x.src] += x.n / 3;
      addPart(parts[x.src], x.model, x.n / 3);
    }
    const total = split.main + split.subagents + split.advisor;
    if (total <= 0) return {};
    const r = (v: number) => Math.round(v * 10) / 10;
    const rounded = { main: r(split.main), subagents: r(split.subagents), advisor: r(split.advisor) };
    const models = (["main", "subagents", "advisor"] as const).flatMap((s) => shares(s, parts[s], rounded[s]).map((m) => ({ ...m, value: r(m.value) })));
    return { tps: r(total), split: { ...rounded, models: models.filter((m) => m.value > 0) } };
  }

  // ---------------------------------------------------------------- seeding (instant)

  /** Runs steps instantly to build history, spreading timestamps across [from, to]. */
  seed(steps: Step[], from: number, to: number): void {
    const flat = steps.length;
    let i = 0;
    for (const step of steps) {
      const at = Math.round(from + ((to - from) * i++) / Math.max(1, flat));
      if (step.t === "ui") {
        this.openUi(step.ui, step.then, at, false);
        break;
      }
      this.instant(step, at);
    }
    // the seeded history decides whether F5 has a turn to run again and what Undo takes back; nothing else of the derived state changes here
    if (this.agent.omp) this.agent.omp = { ...this.agent.omp, retryable: this.retryable, undo: this.undoPoint };
  }

  /** omp's F5 has a turn to run again (`OmpInfo.retryable`, tf-hostd ≥ 0.10.0): stopped or failed, not refused, nothing runs. */
  get retryable(): boolean {
    const row = (i: number) => this.items[i];
    return !this.busy && (this.stopped || lastTurnRetryable(this.items.length, row)) && lastRefusalRowId(this.items.length, row) === undefined;
  }

  private instant(step: Exclude<Step, { t: "ui" }>, at: number): void {
    switch (step.t) {
      case "user":
        this.put({ kind: "user", id: this.id(), at, text: step.text, images: step.images ?? [], author: step.author, steering: step.steering ?? false, synthetic: step.synthetic ?? false }, false);
        break;
      case "think":
        this.put({ kind: "thinking", id: this.id(), at, text: step.text, streaming: false, durationMs: step.ms, redacted: false, title: step.title }, false);
        break;
      case "say":
        this.put({ kind: "assistant", id: this.id(), at, text: step.text, streaming: false, model: this.model?.label, usage: usageFor(step.text.length) }, false);
        break;
      case "tool": {
        const spec = step.spec;
        const output = spec.output?.join("\n");
        if (spec.subagents) {
          // The call's own subagents end with it; theirs start `after` into their parent's run.
          for (const t of taskSubs(spec.subagents, () => `${this.agent.id}-sub-${(++this.seq).toString(36)}`)) {
            let root = t;
            while (root.parent) root = root.parent;
            this.subagents.push(subagentRow(t, at - root.spec.ms + t.at, at));
          }
        }
        this.put(this.finishedTool(this.id(), at, spec, output ?? "", spec.error ? "error" : "ok", at), false);
        this.emitIrc(spec, at - spec.ms, Number.POSITIVE_INFINITY, new Map(), false);
        for (const f of spec.files ?? []) this.addFile(f);
        break;
      }
      case "todo":
        this.setTodo(step.task, step.status);
        break;
      case "notice":
        this.put({ kind: "notice", id: this.id(), at, level: step.level, text: step.text, source: step.source ?? "omp" }, false);
        break;
      case "fail":
        this.put(this.failRow(step, at), false);
        break;
      case "mode":
        this.put({ kind: "mode", id: this.id(), at, text: step.text }, false);
        break;
      case "compacted":
        this.seedCompaction(at, step.item);
        break;
      case "retry":
      case "wait":
        break;
    }
  }

  /** Adds a compaction row to history. */
  seedCompaction(at: number, item: Omit<CompactionItem, "id" | "at">): void {
    this.put({ ...item, kind: "compaction", id: this.id(), at }, false);
  }

  // ---------------------------------------------------------------- live run

  /** Runs `step` right after the current one (director-injected questions). */
  injectNext(step: Step): void {
    this.queue.unshift(step);
  }

  get busy(): boolean {
    return this.state === "working" || this.state === "blocked" || this.compaction !== null;
  }

  /** Working, with nothing to see: its provider request shows nothing (`wait`). */
  get waiting(): boolean {
    return this.busy && this.cur?.k === "wait";
  }

  /** Whether the director may inject a question into the current turn. */
  get acceptsInjection(): boolean {
    return !this.noInject && !this.pending && !this.queue.some((s) => s.t === "ui");
  }

  private noInject = false;

  /** The last turn was stopped (Esc, Stop), with or without text: omp's F5 runs it again (`OmpInfo.retryable`). */
  stopped = false;

  /** Starts a new turn: user row + scripted work. */
  startTurn(text: string, opts: { author?: string; steps?: Step[]; images?: ImageRef[] } = {}): void {
    const now = this.host.now();
    const images = opts.images ?? this.queuedImages.get(text) ?? [];
    this.queuedImages.delete(text);
    const id = this.id();
    this.before.set(id, this.whereabouts());
    this.put({ kind: "user", id, at: now, text, images, author: opts.author, steering: false, synthetic: false, ...(this.fromBtw.delete(text) && { fromBtw: true }) });
    this.termLine(`\r\n\x1b[1;35m❯\x1b[0m ${text}\r\n`);
    if (this.agent.archived) {
      this.agent.archived = false;
      this.host.activity(this.agent.id, "unarchived", `${this.agent.name} started working again`);
    }
    this.host.activity(this.agent.id, "prompted", `${this.agent.name} prompted${opts.author ? ` from ${opts.author}` : ""}`, text);
    // Single-answer turns (commit messages) must not get director-injected dialogs or retitle the task; a chat gets no injected dialogs either.
    const single = /commit message/i.test(text);
    this.noInject = single || this.agent.chat === true;
    if (!single && (this.agent.title === "" || this.agent.title === this.agent.name)) this.agent.title = text.slice(0, 80);
    const { repo, files } = this.host.repoFiles(this.agent.id);
    // A form the user answered in a presented page (§3.32 "Forms").
    const answer = parseFormAnswer(text);
    this.queue =
      opts.steps ??
      (this.agent.chat
        ? chatTurn(text, this.host.rng)
        : answer
          ? formAnswerSteps(answer)
          : /\breport\b/i.test(text) && this.mode !== "plan"
          ? [think("Writing the latest results up as a report you can open.", 2400), ...boardReportSteps(this.nextReportVersion())]
          : replyTurn(text, { repo, files, rng: this.host.rng, plan: this.mode === "plan", title: this.agent.title, branch: this.agent.branch, changed: this.files, secrets: `/home/demo/.teleflock/secrets/${this.agent.omp?.sessionId ?? this.agent.id}` }));
    this.cur = null;
    this.setState("working");
    // A new turn makes the idle recap out of date (the host stops sending it).
    if (this.agent.omp) this.agent.omp = { ...this.agent.omp, turnStartedAt: now, recap: undefined };
    this.startProgress(now);
    this.turnOut = 0;
    this.inputTokens(4000 + this.host.rng.int(0, 9000));
    this.host.metaChanged(this.agent.id);
  }

  /** Resume the scripted work of an agent seeded mid-turn; the first step starts `backdateMs` in the past. */
  resume(steps: Step[], backdateMs = 0, noInject = false): void {
    this.queue = steps;
    this.cur = null;
    this.backdate = backdateMs;
    this.noInject = noInject;
    this.resumeProgress(backdateMs);
  }

  private backdate = 0;

  /** omp's retry (F5, `agent.retry`): the failed or stopped last turn runs again, without a new user row. */
  retryTurn(steps: Step[]): void {
    const now = this.host.now();
    this.termLine("\r\n\x1b[2m↻ retrying the last turn\x1b[0m\r\n");
    this.host.activity(this.agent.id, "prompted", `${this.agent.name} retried its last turn`);
    this.queue = steps;
    this.cur = null;
    this.setState("working");
    if (this.agent.omp) this.agent.omp = { ...this.agent.omp, turnStartedAt: now };
    this.startProgress(now);
    this.turnOut = 0;
    this.inputTokens(4000 + this.host.rng.int(0, 9000));
    this.host.metaChanged(this.agent.id);
  }

  /** omp's F5 mid-request (`restartRequest`): a request in flight (thinking, writing, or silent) goes out again and the turn goes on. */
  restartRequest(): { inFlight: boolean; started: boolean } {
    const c = this.cur;
    if (!this.busy || !c || (c.k !== "wait" && c.k !== "think" && c.k !== "say")) return { inFlight: false, started: false };
    if (this.request?.restarting) return { inFlight: true, started: false };
    const now = this.host.now();
    if (c.k === "wait") {
      this.request?.restart(now);
      c.start = now;
      c.until = now + RESTART_MS;
    } else this.request = new DemoRequest(this.model, now);
    this.tellRequest();
    this.termLine("\r\n\x1b[33m↻ request restarted\x1b[0m\r\n");
    this.touch("event", 1);
    return { inFlight: true, started: true };
  }

  // ---------------------------------------------------------------- progress (`OmpInfo.progress`)

  /** When the current turn began, the basis of its estimates; when the bridge asks next (0: no turn to ask about). */
  private turnSince = 0;
  private nextProgressAt = 0;

  /** A new turn: no estimate until the bridge's first ask is answered. */
  private startProgress(now: number): void {
    this.turnSince = now;
    this.nextProgressAt = now + nextAsk(0);
    if (this.agent.omp?.progress) this.agent.omp = { ...this.agent.omp, progress: undefined };
  }

  /** Seeded mid-turn (`resume`): the turn began with its state, and the bridge's last ask so far has its answer. */
  private resumeProgress(backdateMs: number): void {
    const now = this.host.now();
    this.turnSince = this.agent.omp?.turnStartedAt ?? this.agent.stateSince;
    const elapsed = now - this.turnSince;
    this.nextProgressAt = this.turnSince + nextAsk(elapsed);
    const asked = lastAsk(elapsed);
    if (!this.agent.omp || asked === undefined) return;
    // The work ahead at that ask: what has run since, and the script from here (its first step began `backdateMs` ago).
    const ahead = elapsed - asked + this.remainingMs(now) - backdateMs;
    this.agent.omp = { ...this.agent.omp, progress: { pct: estimatePct(asked, ahead, this.agent.id), stage: this.stage(), at: this.turnSince + asked, since: this.turnSince } };
  }

  /** The bridge's ask, when due; not while omp waits out a provider error (the model can't answer until it is back). */
  private askProgress(now: number): void {
    if (!this.agent.omp || !this.nextProgressAt || now < this.nextProgressAt || this.cur?.k === "retry") return;
    const elapsed = now - this.turnSince;
    this.nextProgressAt = this.turnSince + nextAsk(elapsed);
    this.agent.omp = { ...this.agent.omp, progress: { pct: estimatePct(elapsed, this.remainingMs(now), this.agent.id), stage: this.stage(), at: now, since: this.turnSince } };
    this.host.agentChanged(this.agent.id);
  }

  /** The scripted work left: the rest of the current step, then every queued one. */
  private remainingMs(now: number): number {
    const c = this.cur;
    const rest = c?.k === "think" ? c.ms - (now - c.start) : c?.k === "tool" ? c.spec.ms - (now - c.start) : c?.k === "say" ? ((c.text.length - c.shown) / c.rate) * 1000 : c ? c.until - now : 0;
    return Math.max(0, rest) + this.queue.reduce((n, s) => n + stepMs(s, CHARS_PER_SEC), 0);
  }

  /** The agent's current step in its words: the running step, else the next one, else its todo in progress. */
  private stage(): string | undefined {
    const c = this.cur;
    const step: Step | undefined = c?.k === "tool" ? { t: "tool", spec: c.spec } : c?.k === "think" ? { t: "think", ms: c.ms, text: c.text } : c?.k === "say" ? { t: "say", text: c.text } : c ? undefined : this.queue[0];
    return stageOf(step) ?? this.todos.flatMap((p) => p.tasks).find((t) => t.status === "inProgress")?.content;
  }

  /** Queued like omp's steering queue: listed in `queue.steering` until the next step boundary. */
  steer(text: string, author?: string, images?: ImageRef[]): void {
    if (images?.length) this.queuedImages.set(text, images);
    if (!this.queueSteer.length) this.steerSince = this.host.now();
    this.queueSteer.push(text);
    this.steerAuthors.push(author);
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
  }

  /** The queued steers reach the model: they land as user rows and the agent folds them in. */
  private landSteers(now: number): void {
    const steers = this.queueSteer.map((text, i) => ({ text, author: this.steerAuthors[i] }));
    this.queueSteer = [];
    this.steerAuthors = [];
    const before: Before = { ...this.whereabouts(), steps: [...this.queue] };
    for (const s of steers) {
      const images = this.queuedImages.get(s.text) ?? [];
      this.queuedImages.delete(s.text);
      const id = this.id();
      this.before.set(id, before);
      this.put({ kind: "user", id, at: now, text: s.text, images, author: s.author, steering: true, synthetic: false, ...(this.fromBtw.delete(s.text) && { fromBtw: true }) });
    }
    const text = steers.map((s) => s.text).join(" / ");
    this.queue.unshift(
      { t: "think", ms: 1800, text: `The user wants me to adjust course: "${text}". Folding that in before continuing.` },
      { t: "say", text: `Got it: ${text.length > 80 ? `${text.slice(0, 80)}…` : text}. Adjusting.` },
    );
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
  }

  followUp(text: string, images?: ImageRef[]): void {
    if (images?.length) this.queuedImages.set(text, images);
    this.queueFollow.push(text);
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
  }

  private queueInfo(): QueueInfo {
    return { steering: [...this.queueSteer], followUp: [...this.queueFollow], ...(this.queueHeld.length ? { afterReload: this.queueHeld.map((h) => h.text) } : {}) };
  }

  /** tf-hostd holds `text` until the session's MCP reload ran, after this turn (`mcp.reloadSession {followUp}`); `steps`: its turn. */
  holdAfterReload(text: string, steps?: Step[]): void {
    this.queueHeld.push({ text, steps });
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
  }

  /** Stop, Mark done and every new message drop what tf-hostd holds for the reload (the reload stays). */
  dropHeld(): void {
    if (!this.queueHeld.length) return;
    this.queueHeld = [];
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
  }

  /**
   * Alt+Up in omp: pull the last queued message back out (last steer first, then last follow-up). What tf-hostd
   * holds for the reload goes after all of them, so it comes back first; `afterReload`: only that.
   */
  dequeue(afterReload = false): string | undefined {
    const held = this.queueHeld.pop()?.text;
    const text = held ?? (afterReload ? undefined : this.queueSteer.length ? this.queueSteer.pop() : this.queueFollow.pop());
    if (held === undefined && this.steerAuthors.length > this.queueSteer.length) this.steerAuthors.pop();
    if (text === undefined) return undefined;
    this.fromBtw.delete(text);
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
    return text;
  }

  setState(state: Agent["state"]): void {
    const a = this.agent;
    const now = this.host.now();
    const prevColumn = a.column;
    a.state = state;
    a.stateSince = now;
    this.placeColumn();
    if (state !== "blocked") a.needs = undefined;
    if (state === "working") this.stopped = false;
    if (state !== "working") {
      a.live = { ...a.live, streaming: false, thinking: false, thinkingSince: undefined, tool: undefined, tps: undefined, tpsSplit: undefined };
      this.request = null;
      this.tellRequest();
    }
    // The turn is over: hostd drops its estimate, and the bridge stops asking.
    if (state === "done" || state === "idle") {
      this.nextProgressAt = 0;
      if (a.omp?.progress) a.omp = { ...a.omp, progress: undefined };
    }
    if (prevColumn !== a.column) this.host.pulse(a.id, "state", 1);
    this.refreshDerived();
    this.host.agentChanged(a.id);
  }

  /** The card's column, as tf-hostd places it: an agent whose session is compacted works. */
  private placeColumn(): void {
    const a = this.agent;
    a.column = a.state === "blocked" ? "needs" : a.state === "working" || this.compaction ? "running" : a.archived ? "done" : "review";
  }

  private openUi(spec: UiSpec, then: PendingUi["then"], at: number, live: boolean): void {
    let toolItemId: string | undefined;
    if (spec.tool) {
      toolItemId = this.id();
      const t = spec.tool;
      const questions = spec.questions?.map((q) => ({ question: q.message, options: q.options.map((o) => o.label) })) ?? [{ question: spec.message ?? spec.title, options: spec.options.map((o) => o.label) }];
      const item: ToolItem & { kind: "tool" } = {
        kind: "tool",
        id: toolItemId,
        at,
        callId: `call_${toolItemId}`,
        tool: t.tool,
        title: t.title,
        intent: t.intent,
        args: t.args,
        // a gated call waits to start; a call omp asks about in its terminal runs meanwhile
        status: spec.needs === "approval" && !spec.terminal ? "pending" : "running",
        truncated: false,
        view: t.tool === "ask" ? { type: "ask", questions } : undefined,
      };
      this.put(item, live);
    }
    // As tf-hostd fills an ask's `context`: the agent's latest text this turn (its own message here).
    const asks = spec.needs === "ask" || (!spec.needs && (spec.kind === "select" || spec.kind === "multiSelect"));
    const context = spec.context ?? (asks ? this.latestText() : undefined);
    this.raise({ spec, then, toolItemId, context, ask: spec.questions ? { index: 0, answers: [], notes: [] } : undefined }, at, live, true);
  }

  /** The agent's latest assistant text since the last prompt; never thinking. */
  private latestText(): string {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it?.kind === "user" && !it.synthetic) break;
      if (it?.kind === "assistant" && it.text.trim()) return it.text.trim();
    }
    return "";
  }

  /**
   * Opens `p`'s dialog as a new request: a multi-question ask's current question, with its place, Back
   * and the answer it already has (`step`). `first`: the ask itself (notified, logged, Needs-you since
   * now); its later questions keep that `since`, so the agent keeps its place in the oldest-first Inbox.
   */
  private raise(p: Omit<PendingUi, "request">, at: number, live: boolean, first: boolean): void {
    const { spec, ask } = p;
    const q = ask ? spec.questions?.[ask.index] : undefined;
    const kind = q?.kind ?? spec.kind;
    const message = q ? q.message : spec.message;
    const options = q?.options ?? spec.options;
    const allowOther = (q ? q.allowOther : spec.allowOther) ?? false;
    const had = ask?.answers[ask.index];
    const noted = ask?.notes[ask.index];
    const total = spec.questions?.length ?? 0;
    // An ask form (bridge ≥ 2.9.0): Skip, Send answers so far once one has an answer (or a note), a `<booldeck>` card and its note, what a text field takes.
    const answered = ask && spec.questions ? spec.questions.filter((_, i) => ask.answers[i] || ask.notes[i]).length : 0;
    const form = spec.form
      ? {
          canSkip: total > 1 || !!q?.card,
          canFinish: total > 1 && answered > 0,
          answered,
          ...(q?.card ? { card: q.card, canNote: true, ...(noted ? { note: noted } : {}) } : {}),
          ...(q?.input ? { input: q.input } : {}),
        }
      : {};
    const step: AskStep | undefined =
      ask && spec.questions
        ? { index: ask.index, total, canBack: ask.index > 0, ...(had?.choices.length ? { choices: had.choices } : {}), ...(had?.text && kind !== "editor" ? { text: had.text } : {}), ...form }
        : undefined;
    // A form's own text before the question goes with what the agent wrote.
    const context = q?.about ? [p.context, q.about].filter(Boolean).join("\n\n") : p.context;
    const reqId = `ui-${this.agent.id}-${(++this.seq).toString(36)}`;
    const request: UiRequest = {
      id: reqId,
      kind,
      // One of omp's own dialogs: its question, then the rest of what it says.
      ...(spec.detail ? { title: message ?? spec.title, message: spec.detail } : { title: spec.title, message }),
      options,
      allowOther,
      allowChat: spec.allowChat ?? false,
      initial: (kind === "editor" ? had?.text : undefined) ?? spec.initial,
      plan: spec.plan,
      callId: p.toolItemId ? `call_${p.toolItemId}` : undefined,
      context,
      step,
      secret: spec.secret,
      ...(spec.media?.length ? { media: spec.media } : {}),
    };
    this.pending = { ...p, request };
    // A prompt only the terminal answers: Needs you `blocked`, nothing to answer in the app (tf-hostd's
    // wait it infers for omp's own dialog on an older bridge), the call running while omp asks.
    const terminal = spec.terminal !== undefined;
    if (terminal) this.terminalPick = spec.terminal?.initial ?? 0;
    const needs: NeedsYou = terminal
      ? {
          kind: "blocked",
          since: first ? at : (this.agent.needs?.since ?? at),
          title: "Waiting in the terminal",
          question: message ?? spec.title,
          detail: spec.detail,
          options: [],
          multi: false,
          allowOther: false,
          allowChat: false,
          answerable: false,
          context: "",
        }
      : {
          kind: (q?.kind === "editor" ? "input" : spec.needs) ?? (kind === "planReview" ? "planReview" : kind === "confirm" ? "confirm" : kind === "editor" || kind === "input" ? "input" : "ask"),
          requestId: reqId,
          since: first ? at : (this.agent.needs?.since ?? at),
          title: spec.secret ? "Secret" : spec.title,
          question: message ?? spec.title,
          detail: spec.detail ?? spec.plan?.content.split("\n")[0],
          options,
          multi: kind === "multiSelect",
          allowOther,
          allowChat: spec.allowChat ?? false,
          command: spec.command,
          answerable: true,
          context,
          step,
          secret: spec.secret,
        };
    const a = this.agent;
    a.state = "blocked";
    if (first) a.stateSince = at;
    a.column = "needs";
    a.needs = needs;
    const tool = terminal && spec.tool ? { name: spec.tool.tool, label: `${spec.tool.tool} ${spec.tool.title}`, startedAt: at } : undefined;
    a.live = { ...a.live, streaming: false, thinking: false, thinkingSince: undefined, tool, tps: undefined, tpsSplit: undefined, line: message?.split("\n")[0] ?? spec.title };
    if (!live) return;
    if (!terminal) this.host.session(a.id, { k: "ui", request });
    if (first) this.host.pulse(a.id, "state", 1);
    this.host.agentChanged(a.id);
    this.host.metaChanged(a.id);
    if (first) {
      this.host.notify(a.id, "needs", `${a.name} needs you`, needs.question, terminal ? undefined : request);
      if (!terminal) this.host.activity(a.id, "asked", `${a.name} asked: ${needs.title}`, needs.question);
    }
    this.termLine(terminal ? `\r\n${this.terminalDialog()}\r\n` : `\r\n\x1b[38;5;208m◆ ${needs.title}${step ? ` ${step.index + 1}/${step.total}` : ""}\x1b[0m ${needs.question.split("\n")[0]}\r\n`);
  }

  /**
   * Resolves the pending dialog. Returns false if `requestId` doesn't match. `logged: false`: the caller records the activity (decide for me).
   * A multi-question ask moves to its next question (or back to the previous one: `answer.back`, only where `step.canBack`, else
   * `invalid_params` as tf-hostd answers) as a new request; its tool row completes with every answer after the last one.
   */
  answer(requestId: string, answer: Answer, author?: string, logged = true): boolean {
    const p = this.pending;
    if (!p || p.request.id !== requestId) return false;
    const now = this.host.now();
    const questions = p.spec.questions;
    // The note on a deck's card (bridge ≥ 2.13.0) comes with whatever answers the card; empty takes it back.
    const notes = [...(p.ask?.notes ?? [])];
    if (answer.note !== undefined) {
      if (!p.ask || !p.request.step?.canNote) throw apiError("invalid_params", "This question takes no note");
      notes[p.ask.index] = answer.note.trim() || undefined;
    }
    if (answer.back) {
      if (!p.ask || !p.request.step?.canBack) throw apiError("invalid_params", "This question has no previous question to go back to");
      this.host.session(this.agent.id, { k: "ui", request: null });
      this.raise({ ...p, ask: { index: p.ask.index - 1, answers: p.ask.answers, notes } }, now, true, false);
      return true;
    }
    // An ask form (bridge ≥ 2.9.0): Skip leaves the question unanswered, Send answers so far ends the form.
    const formEnd = !!p.ask && !!questions && !!p.spec.form && (answer.skip === true || answer.finish === true);
    if (formEnd && ((answer.skip && !p.request.step?.canSkip) || (answer.finish && !p.request.step?.canFinish))) {
      throw apiError("invalid_params", answer.skip ? "This question cannot be skipped" : "This form has no answers to send yet");
    }
    const given = p.ask ? [...p.ask.answers] : [];
    if (p.ask && answer.skip) given[p.ask.index] = undefined;
    if (p.ask && questions && !answer.cancel && !answer.chat && !answer.finish && p.ask.index < questions.length - 1) {
      if (!answer.skip) given[p.ask.index] = answer;
      this.host.session(this.agent.id, { k: "ui", request: null });
      if (logged) this.host.activity(this.agent.id, "answered", `${author ?? "You"} answered ${this.agent.name}`, answer.skip ? "Skipped this question" : answerText(p.request.options, answer));
      this.raise({ ...p, ask: { index: p.ask.index + 1, answers: given, notes } }, now, true, false);
      return true;
    }
    this.pending = null;
    // Each question's answer; a skipped one (or one Send answers so far never reached) reads as a skip. Each with its note.
    const unanswered: Answer = { choices: [], cancel: false, chat: false, skip: true };
    const all: Answer[] = (formEnd
      ? (questions ?? []).map((_, i) => given[i] ?? unanswered)
      : p.ask
        ? [...given.slice(0, p.ask.index).map((x) => x ?? unanswered), answer]
        : [answer]
    ).map((a, i) => ({ ...a, note: notes[i] }));
    const approval = p.spec.needs === "approval";
    const allowed = approval && !answer.cancel && answer.choices.some((c) => c.startsWith("Allow") || c.startsWith("Always"));
    if (p.toolItemId) {
      const item = this.byId.get(p.toolItemId);
      if (item?.kind === "tool") {
        if (approval) {
          if (allowed) {
            this.items = this.items.filter((x) => x.id !== item.id);
            this.byId.delete(item.id);
            this.host.session(this.agent.id, { k: "remove", id: item.id });
          } else {
            this.put({ ...item, status: "denied", durationMs: now - item.at });
          }
        } else if (p.spec.secret) {
          // A secret (§3.38): the call's result names the file, never what was typed.
          const name = p.spec.secret.name ?? "SECRET";
          const path = this.secretList.find((s) => s.name.toLowerCase() === name.toLowerCase())?.path;
          this.put({ ...item, status: answer.cancel ? "aborted" : "ok", durationMs: now - item.at, output: answer.cancel ? `The user declined to give ${name}.` : `The user gave ${name}. It is in the file ${path ?? "(stored)"}; omp hides its value from you.` });
        } else {
          // One entry per question; questions a cancel or chat never reached stay unanswered.
          const asked = questions ?? [{ message: p.request.message ?? p.request.title, options: p.request.options }];
          this.put({
            ...item,
            status: answer.cancel ? "aborted" : "ok",
            durationMs: now - item.at,
            view: {
              type: "ask",
              questions: asked.map((q, i) => {
                const a = all[i];
                const given = a && !a.skip ? answerText(q.options, a) : undefined;
                return { question: q.message, options: q.options.map((o) => o.label), answer: given, ...(a?.note ? { notes: [{ option: given ?? "Skip", text: a.note }] } : {}) };
              }),
            },
          });
        }
      }
    }
    this.host.session(this.agent.id, { k: "ui", request: null });
    const kind: ActivityKind = approval ? (allowed ? "approved" : "denied") : "answered";
    const detail = answer.text ?? (answer.choices.join(", ") || (answer.chat ? "Chat about this" : answer.finish ? "Sent the answers so far" : answer.skip ? "Skipped this question" : answer.cancel ? "Skipped" : ""));
    // A secret (tf-hostd §3.38): the feed names it, never what was typed.
    if (logged && p.spec.secret) this.host.activity(this.agent.id, kind, answer.cancel ? "Declined to give a secret" : "Gave a secret", p.spec.secret.name);
    else if (logged) this.host.activity(this.agent.id, kind, `${author ?? "You"} ${kind} ${this.agent.name}`, detail);
    if (answer.chat) this.put({ kind: "user", id: this.id(), at: now, text: "Let's chat about this first.", images: [], author, steering: false, synthetic: false });
    this.queue = [...p.then(answer, all), ...this.queue];
    this.cur = null;
    this.setState("working");
    this.host.metaChanged(this.agent.id);
    return true;
  }

  /** The highlighted option of a pending prompt only the terminal answers (`UiSpec.terminal`). */
  private terminalPick = 0;

  /** omp's dialog of a pending prompt only the terminal answers, as its TUI draws it; "" when none is pending. */
  private terminalDialog(): string {
    const p = this.pending;
    if (!p?.spec.terminal) return "";
    const rows = [`\x1b[38;5;208m╭─ ${p.request.message ?? p.request.title}\x1b[0m`, `│ ${p.spec.terminal.shows}`];
    p.spec.options.forEach((o, i) => rows.push(i === this.terminalPick ? `│ \x1b[1;36m❯ ${o.label}\x1b[0m` : `│   ${o.label}`));
    rows.push("│ \x1b[2m↑/↓ navigate  ⏎ select  ⎋ cancel\x1b[0m", "╰─");
    return rows.join("\r\n");
  }

  /**
   * A key typed into the agent's terminal while a prompt only the terminal answers is pending: ↑/↓ move
   * the highlight, Enter answers with the highlighted option, Esc cancels it (omp denies a dismissed
   * approval). False when no such prompt is pending (the terminal handles the key itself).
   */
  terminalKey(data: string): boolean {
    const p = this.pending;
    if (!p?.spec.terminal) return false;
    const n = p.spec.options.length;
    // xterm sends ↑/↓ as CSI or, in application cursor mode, SS3
    const up = data === "\x1b[A" || data === "\x1bOA";
    if (up || data === "\x1b[B" || data === "\x1bOB") {
      this.terminalPick = (this.terminalPick + (up ? n - 1 : 1)) % n;
      this.termLine(`\r\n${this.terminalDialog()}\r\n`);
    } else if (data === "\r" || data === "\n") {
      const o = p.spec.options[this.terminalPick];
      if (o) this.answer(p.request.id, { choices: [o.id], cancel: false, chat: false, back: false });
    } else if (data === "\x1b") {
      this.answer(p.request.id, { choices: [], cancel: true, chat: false, back: false });
    }
    return true;
  }

  /**
   * `use_user_browser` (bridge tool): the agent asks to use the user's TeleFlock Browser and waits. hostd
   * raises no dialog for it: the card carries the request (`Agent.browser.request`, `needs` with
   * `browser`), and the app with the browser answers it (`browserAnswered`).
   */
  askBrowser(needs: NeedsYou & { requestId: string }, then: (allowed: boolean) => Step[], live = true): void {
    const at = needs.since;
    const toolItemId = this.id();
    this.put({ kind: "tool", id: toolItemId, at, callId: `call_${toolItemId}`, tool: "use_user_browser", title: "Use my browser", intent: needs.question, args: { reason: needs.question }, status: "running", truncated: false }, live);
    this.browserAsk = { id: needs.requestId, toolItemId, then };
    this.request = null;
    this.tellRequest();
    const a = this.agent;
    a.state = "blocked";
    a.stateSince = at;
    a.column = "needs";
    a.needs = needs;
    a.browser = { ...a.browser, request: { id: needs.requestId, reason: needs.question, at } };
    a.live = { ...a.live, streaming: false, thinking: false, thinkingSince: undefined, tool: undefined, tps: undefined, tpsSplit: undefined, line: needs.title };
    if (!live) return;
    this.host.pulse(a.id, "state", 1);
    this.host.agentChanged(a.id);
    this.host.metaChanged(a.id);
    this.termLine(`\r\n\x1b[38;5;208m◆ ${needs.title}\x1b[0m ${needs.question}\r\n`);
  }

  /** The pending `use_user_browser` request's id. */
  get browserRequest(): string | undefined {
    return this.browserAsk?.id;
  }

  /** The user answered the browser request `id`: its tool row ends with `output` and the turn goes on. False: not pending here. */
  browserAnswered(id: string, allowed: boolean, output: string): boolean {
    const ask = this.browserAsk;
    if (!ask || ask.id !== id) return false;
    this.browserAsk = null;
    const item = this.byId.get(ask.toolItemId);
    if (item?.kind === "tool") this.put({ ...item, status: "ok", durationMs: this.host.now() - item.at, output });
    this.agent.browser = this.agent.browser?.attached ? { attached: this.agent.browser.attached } : undefined;
    this.queue = [...ask.then(allowed), ...this.queue];
    this.cur = null;
    this.setState("working");
    this.host.metaChanged(this.agent.id);
    return true;
  }

  private browserAsk: { id: string; toolItemId: string; then: (allowed: boolean) => Step[] } | null = null;

  abort(reason = "Interrupted by user"): void {
    this.cancelCompaction();
    if (!this.busy) return;
    const now = this.host.now();
    const c = this.cur;
    if (c?.k === "tool") {
      const item = this.byId.get(c.itemId);
      if (item?.kind === "tool") this.put({ ...item, status: "aborted", durationMs: now - c.start });
      this.endSubagents("aborted");
    } else if (c?.k === "say" || (c?.k === "think" && c.itemId !== null)) {
      const item = this.byId.get(c.itemId as string);
      if (item && (item.kind === "assistant" || item.kind === "thinking")) this.put({ ...item, streaming: false, ...(item.kind === "assistant" ? { stopReason: "aborted" } : { durationMs: now - item.at }) });
    }
    if (this.pending) {
      if (this.pending.toolItemId) {
        const item = this.byId.get(this.pending.toolItemId);
        if (item?.kind === "tool") this.put({ ...item, status: "aborted", durationMs: now - item.at });
      }
      this.pending = null;
      this.host.session(this.agent.id, { k: "ui", request: null });
    }
    if (this.browserAsk) {
      const item = this.byId.get(this.browserAsk.toolItemId);
      if (item?.kind === "tool") this.put({ ...item, status: "aborted", durationMs: now - item.at });
      this.browserAsk = null;
      this.agent.browser = this.agent.browser?.attached ? { attached: this.agent.browser.attached } : undefined;
    }
    this.cur = null;
    this.queue = [];
    this.queueSteer = [];
    this.steerAuthors = [];
    this.fromBtw.clear();
    // tf-hostd drops what it holds for the reload: a retry would start a turn right after the one stopped.
    this.queueHeld = [];
    this.put({ kind: "notice", id: this.id(), at: now, level: "warn", text: reason, source: "omp" });
    this.host.activity(this.agent.id, "stopped", `${this.agent.name} stopped`, reason);
    this.stopped = true;
    this.termLine(`\r\n\x1b[33m■ ${reason}\x1b[0m\r\n`);
    this.endTurn(false);
  }

  private endTurn(notify: boolean): void {
    const now = this.host.now();
    this.agent.turns += 1;
    const started = this.agent.omp?.turnStartedAt;
    if (started !== undefined && now - started > 200 && this.turnOut > 0) this.lastTurnTps = Math.round((this.turnOut / ((now - started) / 1000)) * 10) / 10;
    if (this.agent.omp) this.agent.omp = { ...this.agent.omp, lastTurnEndedAt: now, retry: undefined };
    const lastSay = [...this.items].reverse().find((x) => x.kind === "assistant");
    const summary = lastSay?.kind === "assistant" ? firstSentence(lastSay.text) : "Turn finished";
    this.agent.live = { ...this.agent.live, line: summary };
    this.setState("done");
    this.host.metaChanged(this.agent.id);
    if (notify) {
      this.host.notify(this.agent.id, "finished", `${this.agent.name} finished`, summary);
      this.host.activity(this.agent.id, "finished", `${this.agent.name} finished`, summary);
    }
    const next = this.queueFollow.shift();
    if (next !== undefined) {
      this.refreshDerived();
      this.startTurn(next);
      return;
    }
    // omp's queue is done: tf-hostd's reload runs, then what it held (the first a turn of its own, the rest its follow-ups).
    const [held, ...more] = this.queueHeld;
    if (held) {
      this.queueHeld = [];
      this.queueFollow.push(...more.map((h) => h.text));
      this.refreshDerived();
      this.startTurn(held.text, { steps: held.steps });
    }
  }

  private whereabouts(): Before {
    const { archived, state, stateSince, title, turns, live, omp } = this.agent;
    return { agent: { archived, state, stateSince, title, turns }, line: live.line, turnStartedAt: omp?.turnStartedAt, lastTurnEndedAt: omp?.lastTurnEndedAt, stopped: this.stopped };
  }

  /**
   * `agent.undoMessage`: the newest message sent leaves the conversation with everything after it. A turn it steered goes
   * on with what it had left; an agent it woke rests where it was. Asks first when what the agent did since stays.
   */
  undoMessage(id: string, confirmed: boolean): UndoResult {
    const from = this.items.findIndex((x) => x.id === id);
    const msg = this.items[from];
    if (msg?.kind !== "user") return { outcome: "gone" };
    if (lastSent(this.items)?.id !== id) throw apiError("conflict", `a newer message was sent to ${this.agent.name} since; take that one back first`);
    const ran = ranIn(this.items.slice(from + 1));
    if (!confirmed && ran.commands + ran.files + ran.subagents + ran.tools > 0) return { outcome: "confirm", ran };

    const a = this.agent;
    const seeded = { archived: a.archived, state: this.items.slice(0, from).some((x) => x.kind === "assistant") ? ("done" as const) : ("idle" as const), stateSince: this.items[from - 1]?.at ?? a.stateSince, title: a.title, turns: a.turns };
    const before = this.before.get(id) ?? { agent: seeded, stopped: false };
    for (const gone of this.items.splice(from)) {
      this.byId.delete(gone.id);
      this.before.delete(gone.id);
    }
    this.cur = null;
    this.pending = null;
    this.browserAsk = null;
    this.request = null;
    this.silentSince = null;
    this.bg = this.bg.filter((c) => c.start < msg.at);
    this.subagents = this.subagents.filter((s) => (s.startedAt ?? 0) < msg.at);
    this.queue = before.steps ? [...before.steps] : [];
    Object.assign(a, before.agent);
    a.live = { ...a.live, line: before.line };
    if (a.omp) a.omp = { ...a.omp, turnStartedAt: before.steps && before.turnStartedAt, lastTurnEndedAt: before.lastTurnEndedAt };
    this.setState(before.steps ? "working" : before.agent.state);
    a.stateSince = before.agent.stateSince;
    this.stopped = before.stopped;
    this.refreshDerived();
    this.host.session(a.id, { k: "reset", snapshot: this.snapshot(200) });
    // What was queued behind it has its turn now.
    const next = before.steps ? undefined : this.queueFollow.shift();
    if (next !== undefined) this.startTurn(next);
    const resumed = before.steps !== undefined || next !== undefined;
    this.host.activity(a.id, "stopped", `Message removed, ${resumed ? "it goes on without it" : "it is back where it was"}`, msg.text);
    this.termLine("\r\n\x1b[2m↶ the last message was taken back\x1b[0m\r\n");
    this.host.metaChanged(a.id);
    this.host.agentChanged(a.id);
    return { outcome: "removed", text: msg.text, images: msg.images, resumed: resumed || undefined };
  }

  /** Advance the simulation; `dt` is the tick length (ms). */
  tick(dt: number): void {
    if (!this.omp) return;
    if (this.compaction) {
      if (this.host.now() < this.compaction.until) return;
      this.compactionOver(true);
    }
    if (this.state !== "working") return;
    const now = this.host.now();
    const subBefore = this.subagentUsd();
    const costBefore = this.mainUsd + subBefore + this.advisorUsd;
    if (now < this.advisorUntil) this.tokens(Math.max(1, Math.round((this.advisorRate * dt) / 1000)), "advisor");
    if (this.bg.length) this.bg = this.bg.filter((c) => !this.advanceTool(c, now, dt));
    let budget = 4; // steps that may complete within one tick
    while (budget-- > 0) {
      if (!this.cur) {
        // Queued steers reach the model at a step boundary (after a beat, so the queue shows).
        if (this.queueSteer.length && (this.queue.length === 0 || now - this.steerSince >= STEER_LAND_MS)) this.landSteers(now);
        const step = this.queue.shift();
        if (!step) {
          this.endTurn(true);
          return;
        }
        const startAt = now - this.backdate;
        this.backdate = 0;
        if (!this.begin(step, startAt)) continue; // instant step done
        if (this.pending) {
          this.tellRequest();
          return; // blocked on a dialog
        }
      }
      if (!this.advance(now, dt)) break; // still running
      this.cur = null;
    }
    this.tellRequest();
    this.askProgress(now);
    const subAfter = this.subagentUsd();
    if (subAfter > subBefore) this.host.usage(0, 0, subAfter - subBefore);
    if (Math.round((this.mainUsd + subAfter + this.advisorUsd) * 1000) !== Math.round(costBefore * 1000)) {
      // Cost/context tick visibly on the card (rounded to a tenth of a cent).
      this.refreshDerived();
      this.host.agentChanged(this.agent.id);
    }
    const live = this.agent.live;
    const { tps, split } = this.tps(now);
    const c = this.cur as Active | null;
    // as tf-hostd: what the provider sends is an event of the agent's, shown or not
    const heardAt = this.agent.omp?.request?.lastFrameAt ?? 0;
    // As tf-hostd: since the request's last attempt went out.
    const retried = this.agent.omp?.request?.retries?.at(-1);
    const nextLive = {
      ...live,
      streaming: c?.k === "say",
      thinking: c?.k === "think" || c?.k === "wait",
      thinkingSince: c?.k === "think" || c?.k === "wait" ? (retried ? retried.at + retried.delayMs : c.start) : undefined,
      tool: c?.k === "tool" ? { name: c.spec.tool, label: c.spec.title, startedAt: c.start } : undefined,
      tps,
      tpsSplit: split,
      lastEventAt: this.silentSince ?? (heardAt > (live.lastEventAt ?? 0) ? heardAt : live.lastEventAt),
    };
    if (
      nextLive.streaming !== live.streaming ||
      nextLive.thinking !== live.thinking ||
      nextLive.thinkingSince !== live.thinkingSince ||
      nextLive.tool?.label !== live.tool?.label ||
      nextLive.tps !== live.tps ||
      JSON.stringify(nextLive.tpsSplit) !== JSON.stringify(live.tpsSplit) ||
      nextLive.line !== live.line ||
      nextLive.lastEventAt !== live.lastEventAt
    ) {
      this.agent.live = nextLive;
      this.host.agentChanged(this.agent.id);
    }
  }

  /** Starts a step. Returns false for instant steps (already done). */
  private begin(step: Step, now: number): boolean {
    if (step.t === "think" || step.t === "say") this.request ??= new DemoRequest(this.model, now);
    else if (step.t === "wait") this.request = new DemoRequest(this.model, now, step.request);
    else if (step.t !== "todo" && step.t !== "notice") this.request = null;
    switch (step.t) {
      case "ui":
        this.openUi(step.ui, step.then, now, true);
        return true;
      case "think": {
        const itemId = step.unseen ? null : this.id();
        if (itemId !== null) this.put({ kind: "thinking", id: itemId, at: now, since: now, text: "", streaming: true, redacted: false });
        this.cur = { k: "think", itemId, start: now, ms: step.ms, text: step.text, shown: 0 };
        this.agent.live = { ...this.agent.live, line: "thinking…" };
        return true;
      }
      case "say": {
        const itemId = this.id();
        this.put({ kind: "assistant", id: itemId, at: now, text: "", streaming: true, model: this.model?.label });
        this.cur = { k: "say", itemId, text: step.text, shown: 0, rate: CHARS_PER_SEC * this.host.rng.range(0.8, 1.25) * (this.fast ? 1.6 : 1) * (this.burst ? 20 : 1) };
        this.burst = false;
        this.termLine("\r\n\x1b[35m●\x1b[0m ");
        return true;
      }
      case "tool": {
        const spec = step.spec;
        const itemId = this.id();
        this.put({
          kind: "tool",
          id: itemId,
          at: now,
          callId: `call_${itemId}`,
          tool: spec.tool,
          title: spec.title,
          intent: spec.intent,
          args: spec.args,
          status: "running",
          truncated: false,
          label: spec.label,
          setting: spec.setting && { ...spec.setting, outcome: undefined },
          view: spec.view?.type === "bash" ? { ...spec.view, output: "", script: spec.frames?.[0]?.script ?? spec.view.script } : spec.subagents ? { type: "task", agents: [] } : undefined,
        });
        const subs = spec.subagents ? taskSubs(spec.subagents, () => `${this.agent.id}-sub-${(++this.seq).toString(36)}`) : [];
        this.cur = { k: "tool", itemId, start: now, spec, outShown: 0, output: "", subs, irc: new Map(), frame: 0 };
        this.agent.live = { ...this.agent.live, line: spec.title };
        this.termLine(`\r\n\x1b[36m⏺ ${spec.tool}\x1b[0m ${spec.title}\r\n`);
        if (spec.silent) this.silentSince = now;
        if (spec.subagents) {
          // Nested ones appear once their parent spawns them (`advanceTool`).
          for (const t of subs) if (t.at === 0) this.subagents.push(subagentRow(t, now, now));
          this.refreshDerived();
          this.host.metaChanged(this.agent.id);
        }
        // omp's async task: the turn goes on, the call advances beside it (`tick`).
        if (spec.background && this.cur.k === "tool") {
          this.bg.push(this.cur);
          this.cur = null;
          return false;
        }
        return true;
      }
      case "retry": {
        const retryAt = now + step.ms;
        this.put({ kind: "notice", id: this.id(), at: now, level: "warn", text: `Retrying (${step.attempt}/${step.max}) in ${(step.ms / 1000).toFixed(1)}s: ${step.error}`, source: "retry" });
        if (this.agent.omp) this.agent.omp = { ...this.agent.omp, retry: { kind: step.kind, attempt: step.attempt, maxAttempts: step.max, since: now, retryAt, error: step.error } };
        this.agent.live = { ...this.agent.live, line: `Retrying (${step.attempt}/${step.max})…` };
        this.cur = { k: "retry", until: retryAt };
        this.host.agentChanged(this.agent.id);
        return true;
      }
      case "wait":
        this.cur = { k: "wait", start: now, until: now + step.ms };
        return true;
      default:
        this.instantLive(step, now);
        return false;
    }
  }

  /** The error row of a turn that failed without text (as tf-hostd builds it: `a<ts>.e`). */
  private failRow(step: Extract<Step, { t: "fail" }>, at: number): TranscriptItem {
    return { kind: "assistant", id: this.id(), at, text: "", streaming: false, model: this.model?.label, stopReason: "error", error: step.error, errorStatus: step.status, refusal: step.refusal };
  }

  private instantLive(step: Extract<Step, { t: "user" | "todo" | "notice" | "mode" | "fail" | "compacted" }>, now: number): void {
    switch (step.t) {
      case "user":
        this.put({ kind: "user", id: this.id(), at: now, text: step.text, images: step.images ?? [], author: step.author, steering: step.steering ?? false, synthetic: step.synthetic ?? false });
        break;
      case "todo":
        this.setTodo(step.task, step.status);
        this.touch("event", 1);
        this.host.metaChanged(this.agent.id);
        this.termLine(`\x1b[2m  ${TODO_STATUS_LABEL[step.status] ?? "·"} ${step.task}\x1b[0m\r\n`);
        break;
      case "fail": {
        this.put(this.failRow(step, now));
        const title = step.refusal ? `${this.agent.name}: ${step.refusal.kind === "sensitive" ? "Flagged by safety filters" : "Refused"}${step.refusal.category ? ` · ${step.refusal.category}` : ""}` : `${this.agent.name} hit an error`;
        this.host.notify(this.agent.id, "error", title, step.refusal?.explanation ?? step.error);
        this.host.activity(this.agent.id, "error", step.refusal ? title : "Turn failed", step.refusal?.explanation ?? step.error);
        break;
      }
      case "notice":
        this.put({ kind: "notice", id: this.id(), at: now, level: step.level, text: step.text, source: step.source ?? "omp" });
        if (step.level === "error") {
          this.host.notify(this.agent.id, "error", `${this.agent.name}: error`, step.text);
          this.host.activity(this.agent.id, "error", `${this.agent.name} hit an error`, step.text);
        }
        break;
      case "mode":
        this.put({ kind: "mode", id: this.id(), at: now, text: step.text });
        break;
      case "compacted":
        this.ctxTokens = step.item.tokensAfter ?? this.ctxTokens;
        this.put({ ...step.item, kind: "compaction", id: this.id(), at: now });
        break;
    }
  }

  /** Advances the active step; true when it finished. */
  private advance(now: number, dt: number): boolean {
    const c = this.cur;
    if (!c) return true;
    switch (c.k) {
      case "retry":
        if (now < c.until) return false;
        if (this.agent.omp) this.agent.omp = { ...this.agent.omp, retry: undefined };
        this.host.agentChanged(this.agent.id);
        return true;
      case "wait":
        if (now < c.until) return false;
        this.request = null;
        return true;
      case "think": {
        if (c.itemId === null) {
          if (now - c.start < c.ms) return false;
          this.put({ kind: "thinking", id: this.id(), at: c.start, text: c.text, streaming: false, durationMs: now - c.start, redacted: false });
          this.burst = true;
          return true;
        }
        const target = Math.min(c.text.length, Math.ceil((c.text.length * (now - c.start)) / c.ms));
        if (target > c.shown) {
          const chunk = c.text.slice(c.shown, target);
          c.shown = target;
          this.append(c.itemId, "text", chunk);
          this.tokens(Math.ceil(chunk.length / 4));
          this.touch("thinking", Math.max(1, Math.round(chunk.length / 16)));
        }
        if (now - c.start < c.ms) return false;
        const item = this.byId.get(c.itemId);
        if (item?.kind === "thinking") this.put({ ...item, since: undefined, text: c.text, streaming: false, durationMs: now - c.start });
        return true;
      }
      case "say": {
        const n = Math.max(1, Math.round((c.rate * dt) / 1000 * this.host.rng.range(0.6, 1.4)));
        const chunk = c.text.slice(c.shown, c.shown + n);
        if (chunk) {
          c.shown += chunk.length;
          this.append(c.itemId, "text", chunk);
          this.tokens(Math.max(1, Math.round(chunk.length / 4)));
          this.touch("token", Math.max(1, Math.round(chunk.length / 16)));
          this.termLine(chunk.replace(/\n/g, "\r\n"));
          const shown = c.text.slice(0, c.shown);
          this.agent.live = { ...this.agent.live, line: lastFragment(shown) };
        }
        if (c.shown < c.text.length) return false;
        const item = this.byId.get(c.itemId);
        if (item?.kind === "assistant") this.put({ ...item, text: c.text, streaming: false, usage: usageFor(c.text.length), stopReason: "stop" });
        this.advise(now);
        this.termLine("\r\n");
        return true;
      }
      case "tool":
        return this.advanceTool(c, now, dt);
    }
  }

  private advanceTool(c: Extract<Active, { k: "tool" }>, now: number, dt: number): boolean {
    const spec = c.spec;
    const elapsed = now - c.start;
    const lines = spec.output ?? [];
    // A traced bash call: its script view moves on frame by frame, with what it printed by then.
    const frame = spec.frames?.findLastIndex((f) => f.at <= elapsed) ?? -1;
    const shown = spec.frames?.[frame];
    if (shown && frame !== c.frame) {
      c.frame = frame;
      const item = this.byId.get(c.itemId);
      if (item?.kind === "tool" && item.view?.type === "bash") this.put({ ...item, view: { ...item.view, script: shown.script } });
    }
    if (!spec.silent && lines.length) {
      const target = Math.min(lines.length, shown ? shown.printed : Math.floor((lines.length * elapsed) / Math.max(1, spec.ms)) + 1);
      while (c.outShown < target) {
        const line = `${lines[c.outShown] ?? ""}\n`;
        c.outShown++;
        c.output += line;
        this.append(c.itemId, "output", line);
        this.termLine(line.replace(/\n/g, "\r\n"));
        this.touch("tool", 1);
      }
    }
    if (spec.subagents) {
      // Each running subagent streams its own replies; their bill shows on their rows.
      const running = this.subagents.filter((s) => s.status === "running" && c.subs.some((t) => t.id === s.id));
      if (running.length) this.subagentTokens(Math.max(1, Math.round((running.length * this.host.rng.range(28, 46) * dt) / 1000)), running);
      let changed = false;
      for (const t of c.subs) {
        if (elapsed < t.at) continue;
        const row = subagentRow(t, c.start + t.at, now);
        const idx = this.subagents.findIndex((s) => s.id === t.id);
        if (idx < 0) {
          // Its parent spawns it now, unless the parent no longer runs (killed).
          if (t.parent && this.subagents.find((s) => s.id === t.parent?.id)?.status !== "running") continue;
          this.subagents.push(row);
          changed = true;
          continue;
        }
        const prev = this.subagents[idx] as Subagent;
        if (prev.status !== "running") continue;
        if (row.line !== prev.line || row.status !== prev.status || row.completionPct !== prev.completionPct || Math.abs((row.context?.pct ?? 0) - (prev.context?.pct ?? 0)) >= 0.5) {
          this.subagents[idx] = row;
          changed = true;
          if (row.status === "done" && !t.parent) this.host.activity(this.agent.id, "finished", `${t.name} (subagent of ${this.agent.name}) finished`, t.spec.description);
        }
      }
      if (changed) {
        const item = this.byId.get(c.itemId);
        // The call's card lists the subagents it started; theirs are in the Subagents panel.
        if (item?.kind === "tool") this.put({ ...item, view: { type: "task", agents: this.subagents.filter((s) => c.subs.some((t) => !t.parent && t.id === s.id)) } });
        this.refreshDerived();
        this.host.metaChanged(this.agent.id);
      }
      this.emitIrc(spec, c.start, elapsed, c.irc, true);
    } else if (!spec.silent && now - this.lastPulseTool > 450) {
      this.lastPulseTool = now;
      this.touch("tool", 1);
    }
    if (elapsed < spec.ms) return false;
    // Finished.
    if (spec.silent) {
      this.silentSince = null;
      for (const l of lines) {
        c.output += `${l}\n`;
        this.termLine(`${l}\r\n`);
      }
    }
    if (spec.subagents) {
      this.emitIrc(spec, c.start, Number.POSITIVE_INFINITY, c.irc, true);
      // Only its own: a background task's end leaves the others running.
      this.endSubagents("done", c.subs);
    }
    for (const f of spec.files ?? []) this.addFile(f);
    const status: ToolStatus = spec.error ? "error" : "ok";
    this.put(this.finishedTool(c.itemId, c.start, spec, c.output.replace(/\n$/, ""), status, now));
    // A document presented live (tf-hostd's `presented` notification; seeded history never notifies).
    const doc = status === "ok" ? spec.artifact : undefined;
    if (doc) {
      const body = doc.version > 1 ? `${PRESENT_KIND_WORD[doc.kind]} · version ${doc.version}` : PRESENT_KIND_WORD[doc.kind];
      this.host.notify(this.agent.id, "presented", `${this.agent.name} presented ${doc.title}`, body, undefined, [{ id: `open:${doc.name}`, label: "View" }]);
    }
    this.inputTokens(1500 + this.host.rng.int(0, 5000));
    this.advise(now);
    if (spec.files?.length) this.host.metaChanged(this.agent.id);
    if (spec.error) this.host.activity(this.agent.id, "toolError", `${this.agent.name}: ${spec.title} failed`, spec.error);
    if (spec.tool === "bash" && /git commit/.test(spec.title)) this.host.activity(this.agent.id, "committed", `${this.agent.name} committed`, spec.title);
    return true;
  }

  private endSubagents(status: "done" | "aborted", only?: readonly TaskSub[]): void {
    const now = this.host.now();
    let changed = false;
    this.subagents = this.subagents.map((s) => {
      if (s.status !== "running" || (only && !only.some((t) => t.id === s.id))) return s;
      changed = true;
      // omp only reports the completion estimate while a subagent runs.
      return { ...s, status, endedAt: now, completionPct: undefined, completionAt: undefined };
    });
    if (changed) {
      this.refreshDerived();
      this.host.metaChanged(this.agent.id);
    }
  }

  /**
   * The subagents' scripted IRC `elapsed` ms into a task call that started at `start`: their
   * messages as inbound rows, the parent's answers as `write agent://<name>` sends (running, then
   * delivered). `sent` remembers what was emitted (key → row id) across ticks.
   */
  private emitIrc(spec: ToolSpec, start: number, elapsed: number, sent: Map<string, string>, live: boolean): void {
    spec.subagents?.forEach((sub, i) =>
      sub.irc?.forEach((m, j) => {
        const key = `${i}.${j}`;
        if (elapsed >= m.at && !sent.has(`${key}<`)) {
          const id = this.id();
          sent.set(`${key}<`, id);
          const at = start + m.at;
          this.put({ kind: "irc", id, at, message: { direction: "in", peer: sub.name, text: m.text, messageId: at.toString(16), broadcast: m.broadcast ?? false, wakeRelay: m.relay ?? false, fromParent: false, receipts: [] } }, live);
          if (live) this.termLine(`\r\n\x1b[35mIRC ← ${sub.name}${m.broadcast ? " (all)" : ""}\x1b[0m ${firstSentence(m.text)}\r\n`);
        }
        const r = m.reply;
        if (!r || elapsed < m.at + r.after) return;
        const delivered = elapsed >= m.at + r.after + 700;
        const at = start + m.at + r.after;
        const id = sent.get(`${key}>`);
        if (!id) {
          const nid = this.id();
          sent.set(`${key}>`, nid);
          this.put(ircSend(nid, at, sub.name, r.text, delivered), live);
          if (live) this.termLine(`\r\n\x1b[36m⏺ write\x1b[0m agent://${sub.name}\r\n`);
        } else if (delivered && !sent.has(`${key}✓`)) {
          this.put(ircSend(id, at, sub.name, r.text, true), live);
        }
        if (delivered) sent.set(`${key}✓`, "");
      }),
    );
  }

  /** The next version of this agent's board test report (`presented/board-test-report-v<n>.md`): one past the newest its transcript shows. */
  private nextReportVersion(): number {
    let newest = 0;
    for (const item of this.byId.values()) if (item.kind === "tool" && item.artifact?.slug === "board-test-report") newest = Math.max(newest, item.artifact.version);
    return newest + 1;
  }

  private finishedTool(id: string, start: number, spec: ToolSpec, output: string, status: ToolStatus, end: number): TranscriptItem {
    let view = spec.view;
    if (view?.type === "bash") view = { ...view, output, exitCode: spec.exitCode ?? 0 };
    if (spec.files?.length && !view) view = { type: "diff", files: spec.files.map((f) => fileDiff(f)) };
    if (spec.subagents) view = { type: "task", agents: this.subagents.filter((s) => spec.subagents?.some((x) => x.name === s.name)) };
    return {
      kind: "tool",
      id,
      at: start,
      callId: `call_${id}`,
      tool: spec.tool,
      title: spec.title,
      intent: spec.intent,
      args: spec.args,
      status,
      durationMs: Math.max(1, (end - start) || spec.ms),
      output: view?.type === "bash" || !output ? undefined : output,
      truncated: false,
      view,
      error: spec.error,
      artifact: spec.artifact,
      mcp: status === "error" ? spec.mcp : undefined,
      label: spec.label,
      jobs: spec.jobs,
      setting: spec.setting,
    };
  }

  /** Committed on the branch since the merge-base (git.commit moves uncommitted files here). */
  private committed: ChangedFile[] = [];

  /** Branch changes vs the merge-base: committed + uncommitted, merged per path. */
  branchFiles(): ChangedFile[] {
    if (!this.committed.length) return this.files;
    const out = this.committed.map((f) => ({ ...f }));
    for (const f of this.files) {
      const prev = out.find((x) => x.path === f.path);
      if (prev) {
        prev.added += f.added;
        prev.removed += f.removed;
      } else out.push({ ...f });
    }
    return out;
  }

  /** `git commit -a`: uncommitted files become part of the branch history. */
  commit(): void {
    const merged = this.branchFiles();
    this.committed = merged === this.files ? this.files.map((f) => ({ ...f })) : merged;
    this.files = [];
    this.refreshDerived();
  }

  addFile(f: ChangedFile): void {
    const i = this.files.findIndex((x) => x.path === f.path);
    if (i < 0) this.files.push({ ...f });
    else {
      const prev = this.files[i] as ChangedFile;
      this.files[i] = { ...prev, added: prev.added + f.added, removed: prev.removed + f.removed };
    }
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
  }

  setTodo(task: string, status: TodoPhase["tasks"][number]["status"]): void {
    for (const p of this.todos) {
      for (const t of p.tasks) {
        if (t.content === task) {
          t.status = status;
          if (status !== "blocked") t.blocker = undefined;
        }
      }
    }
    this.refreshDerived();
  }

  /** Adds a mode/notice row immediately (control methods). */
  note(kind: "mode" | "notice", text: string, level: "info" | "warn" | "error" = "info"): void {
    const now = this.host.now();
    if (kind === "mode") this.put({ kind: "mode", id: this.id(), at: now, text });
    else this.put({ kind: "notice", id: this.id(), at: now, level, text, source: "teleflock" });
  }

  /**
   * A quick command the user ran (`agent.shell`, or typed in omp's terminal) ended: omp's record of it,
   * a tool row with `userRun`, and its output in the attached terminals as omp's TUI shows it.
   */
  ran(run: { python: boolean; excluded: boolean; body: string; output: string; exitCode: number }): void {
    const at = this.host.now();
    const id = this.id();
    this.put({
      kind: "tool",
      id,
      at,
      callId: id,
      tool: run.python ? "python" : "bash",
      title: run.body.split("\n")[0] ?? "",
      args: null,
      status: run.exitCode === 0 ? "ok" : "error",
      truncated: false,
      view: { type: "bash", command: run.body, output: run.output, exitCode: run.exitCode, background: false, timedOut: false },
      userRun: { python: run.python, excluded: run.excluded },
    });
    this.termLine(`\r\n\x1b[2m${run.python ? ">>>" : "$"} ${run.body.replace(/\n/g, "\r\n")}\x1b[0m\r\n${run.output.replace(/\n/g, "\r\n")}`);
  }

  /** What an unseen thought was followed by: all of the reply at once. */
  private burst = false;
  /** omp compacts the session until then; `line`: what the card said before. */
  private compaction: { until: number; summary: string; handoff: boolean; line?: string; turnStartedAt?: number; over: () => void } | null = null;

  /**
   * omp begins to compact the session, or to write its handoff; the turn under way waits, and so do messages. `tell`:
   * the card and the session say so (`OmpInfo.compaction`; a host before 0.10.2 doesn't). Resolves once omp is done.
   */
  compact(instructions: string | undefined, handoff: boolean, tell: boolean): Promise<Record<string, never>> {
    if (this.compaction) throw apiError("busy", "omp is compacting this session already", { retryable: true });
    const now = this.host.now();
    const summary = instructions ? `Compacted with focus: ${instructions}` : "Compacted the conversation: decisions, open todos and changed files kept.";
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    const over = new Promise<Record<string, never>>((resolve) => {
      this.compaction = { until: now + COMPACT_MS, summary, handoff, line: this.agent.live.line, turnStartedAt: this.agent.omp?.turnStartedAt, over: () => resolve({}) };
    });
    if (!tell || !this.agent.omp) return over;
    const turnStartedAt = this.state === "working" ? this.agent.omp.turnStartedAt : now;
    this.agent.omp = { ...this.agent.omp, turnStartedAt, compaction: { since: now, mode: handoff ? "handoff" : undefined, auto: false, background: false, cancel: true } };
    this.agent.live = { streaming: false, thinking: false, line: handoff ? "Handing off…" : "Compacting…" };
    this.placeColumn();
    this.host.agentChanged(this.agent.id);
    return over;
  }

  /** omp's Esc while it compacts. False: nothing to cancel. */
  cancelCompaction(): boolean {
    if (!this.compaction) return false;
    this.compactionOver(false);
    return true;
  }

  private compactionOver(done: boolean): void {
    const c = this.compaction;
    if (!c) return;
    const now = this.host.now();
    this.compaction = null;
    if (this.agent.omp) this.agent.omp = { ...this.agent.omp, turnStartedAt: c.turnStartedAt, compaction: undefined };
    this.agent.live = { ...this.agent.live, line: c.line, lastEventAt: now };
    if (done) {
      const before = this.ctxTokens;
      this.ctxTokens = Math.round(before * 0.28);
      this.put({ kind: "compaction", id: this.id(), at: now, summary: c.summary, tokensBefore: before, tokensAfter: this.ctxTokens, method: c.handoff ? "handoff" : "soft" });
      this.host.activity(this.agent.id, "compacted", c.handoff ? "Handed off" : "Soft compacted", `${Math.round(before / 1000)}K → ${Math.round(this.ctxTokens / 1000)}K tokens`);
    } else this.put({ kind: "notice", id: this.id(), at: now, level: "info", text: c.handoff ? "Handoff cancelled" : "Compaction cancelled", source: "compaction" });
    this.placeColumn();
    this.refreshDerived();
    this.host.agentChanged(this.agent.id);
    this.host.metaChanged(this.agent.id);
    c.over();
    if (this.busy) return;
    // What was sent meanwhile has its turn now.
    const next = this.queueSteer.shift() ?? this.queueFollow.shift();
    this.steerAuthors = [];
    if (next !== undefined) this.startTurn(next);
  }

  /** Resets transcript for `agent.newSession`. */
  newSession(): void {
    this.items = [];
    this.byId.clear();
    this.ctxTokens = 3000;
    this.todos = [];
    this.subagents = [];
    this.mainUsd = 0;
    this.mainByModel.clear();
    this.advisorUsd = 0;
    this.advisorUntil = 0;
    this.lastTurnTps = undefined;
    this.files = [];
    this.refreshDerived();
    this.host.session(this.agent.id, { k: "reset", snapshot: this.snapshot(200) });
    this.host.agentChanged(this.agent.id);
  }

  /** Text for attached omp terminals. */
  private termLine(text: string): void {
    this.host.termWrite(this.agent.id, text);
  }

  /** Recent transcript rendered as terminal text (initial frame of an agent terminal), under it omp's dialog of a prompt only the terminal answers. */
  renderTui(rows: number): string {
    const out: string[] = [];
    for (const it of this.items.slice(-30)) {
      if (it.kind === "user") out.push(`\x1b[1;35m❯\x1b[0m ${it.text}`);
      else if (it.kind === "assistant") out.push(`\x1b[35m●\x1b[0m ${it.text}`);
      else if (it.kind === "thinking") out.push(`\x1b[2m✻ Thought for ${Math.round((it.durationMs ?? 0) / 1000)}s\x1b[0m`);
      else if (it.kind === "tool") {
        out.push(`\x1b[36m⏺ ${it.tool}\x1b[0m ${it.title} \x1b[2m${it.status}\x1b[0m`);
        // omp's task rows: `· 40%` (completion estimate, live only) then `· 2.4%/272K` (context).
        if (it.view?.type === "task") for (const s of it.view.agents) out.push(`  ${s.status === "running" ? "\x1b[36m◆" : "\x1b[32m✓"}\x1b[0m ${s.name}${s.completionPct != null ? ` · \x1b[36m${s.completionPct}%\x1b[0m` : ""}${s.context ? `\x1b[2m · ${s.context.pct.toFixed(1)}%/${Math.round(s.context.window / 1000)}K\x1b[0m` : ""}`);
      } else if (it.kind === "notice") out.push(`\x1b[33m! ${it.text}\x1b[0m`);
    }
    // omp's dialog sits at the bottom, where its composer goes
    const dialog = this.terminalDialog();
    if (dialog) out.push(...dialog.split("\r\n"));
    const lines = out.join("\n").split("\n").slice(-(rows - 3));
    return lines.join("\r\n");
  }
}

/** How an answer reads in the ask tool row and Activity: the picked labels, the typed text, or what ended the ask. */
function answerText(options: readonly NeedsOption[], a: Answer): string {
  if (a.cancel) return "(dismissed)";
  if (a.chat) return "(chat about this)";
  return a.text ?? a.choices.map((id) => options.find((o) => o.id === id)?.label ?? id).join(", ");
}

/** Mean of the running subagents' completion estimates, as tf-hostd summarises them for the board. */
function meanCompletion(subs: Subagent[]): number | undefined {
  const est = subs.flatMap((s) => (s.completionPct != null ? [s.completionPct] : []));
  return est.length ? est.reduce((a, b) => a + b, 0) / est.length : undefined;
}

function capsFor(live: boolean, readOnly: boolean): Capabilities {
  const on = live && !readOnly;
  return {
    prompt: on,
    steer: on,
    followUp: on,
    abort: live,
    answer: live,
    model: on,
    thinking: on,
    fast: on,
    plan: on,
    goal: on,
    compact: on,
    rename: live,
    fork: on,
    branch: on,
    tree: live,
    btw: on,
    export: live,
    handoff: on,
    subagents: on,
    bridge: on,
    retry: on,
    subagentRetry: on,
    refusalRetry: on,
    shell: on,
  };
}

function usageFor(chars: number) {
  const output = Math.round(chars / 4);
  return { input: 1200 + output * 3, output, cacheRead: 18_000 + output * 10, cacheWrite: 900, costUsd: round2((output * 25) / 1e6 + 0.004) };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function firstSentence(text: string): string {
  const plain = text.replace(/[*`|#]/g, "").replace(/\s+/g, " ").trim();
  const m = plain.match(/^(.{1,120}?[.!?])(\s|$)/);
  return (m?.[1] ?? plain.slice(0, 100)).trim();
}

function lastFragment(text: string): string {
  const plain = text.replace(/[*`#|]/g, "").replace(/\s+/g, " ").trim();
  const parts = plain.split(/(?<=[.!?:])\s/);
  const last = parts[parts.length - 1] ?? plain;
  return last.length > 80 ? `…${last.slice(-79)}` : last;
}

/** The parent's `write agent://<peer>` send, as hostd normalizes it (running → delivered). */
function ircSend(id: string, at: number, peer: string, text: string, delivered: boolean): TranscriptItem {
  return {
    kind: "tool",
    id,
    at,
    callId: `call_${id}`,
    tool: "write",
    title: `agent://${peer}`,
    args: { path: `agent://${peer}`, content: text },
    status: delivered ? "ok" : "running",
    durationMs: delivered ? 40 : undefined,
    output: delivered ? `Delivered to ${peer}.` : undefined,
    truncated: false,
    view: { type: "irc", direction: "out", peer, text, broadcast: false, wakeRelay: false, fromParent: false, receipts: delivered ? [{ to: peer, outcome: "injected" }] : [] },
  };
}
