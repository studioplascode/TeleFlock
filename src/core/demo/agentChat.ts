import type { AgentChatInfo, AgentChatLog, AgentChatMessage, AgentMeshInfo, AgentMeshView, IrcReceipt, MeshInstance, MeshMessage, MeshPeer, MeshState, Subagent, TranscriptItem } from "@/core/gen";
import { apiError } from "../errors";
import { ircOf } from "../irc";
import type { AgentSim } from "./agent";
import { HOME } from "./data";
import { poolTurn, type SubagentSpec } from "./scripts";

/**
 * Demo host: each omp session's agent chat log (`session.agentChat`, `SessionMeta.agentChat`;
 * tf-hostd's `agent_chat.rs`, architecture §3.34). pool's tree talks the way omp's IRC bus would
 * carry it while its task runs: the subagents' messages to Main and Main's answers (the
 * `IrcSpec`s of `poolTurn`, which Main's transcript shows too), PoolBench orchestrating its sweep
 * and summary, the nested sweep orchestrating one bench per size, scouts asking each other, two
 * broadcasts, one cut off before it reached anyone, replies and a send refused because its
 * recipient had ended. Other sessions' logs are their transcript's IRC rows. What the user sends
 * a subagent from the app joins as `user`.
 * What omp queued for a busy recipient (`injected`) is `received` once the recipient takes it in,
 * when its current step ends (QueryScout takes Main's answer in only after a long run).
 * Messages get ids in the order they appear and a log revision on every change, like tf-hostd's.
 * forge's omp instances also write to each other across instances (omp's agent mesh, `mesh.rs`):
 * limits asks pool about its connection cap and pool answers while limits is busy (queued, then
 * delivered), quota and limits settle a column, ci answers an omp outside herdr (the release
 * checklist), and quota's last ask is refused because it spent omp's budget with limits. Each
 * message shows in both ends' logs and transcripts, and once in `host.agentMesh`.
 */

export interface AgentChatDeps {
  /** forge plays a tf-hostd ≥ 0.9.0; studio-pc one before (no log: the app shows transcript rows). */
  supported(): boolean;
  now(): number;
  /** The host's agents (the mesh's ends). */
  sims(): Iterable<AgentSim>;
}

const MAIN = "Main";
const USER = "user";
/** omp settles a delivery (its receipt) this long after the send starts, as Main's transcript shows it. */
const SETTLE_MS = 700;
/** A send to an agent that isn't running is refused at once. */
const REFUSE_MS = 120;
/** The user's broadcast arrives as one request per subagent: requests this close with the same text are one message. */
const BROADCAST_SLACK_MS = 30_000;
/** A busy recipient takes in what omp queued for it when its current step ends: this long after it was queued, unless `SLOW_TAKE_IN` says otherwise. */
const TAKE_IN_MS = 1_800;
/** Messages a busy recipient takes in late, by key: QueryScout is tracing `db.Open` call sites when Main answers it. */
const SLOW_TAKE_IN: Record<string, number> = { "irc:QueryScout:0:reply": 12_000 };

/** One message before it has an id: `key` names it across syncs (and in `replyTo`). */
interface Draft {
  key: string;
  from: string;
  to: string[];
  broadcast: boolean;
  text: string;
  at: number;
  replyTo?: string;
  wakeRelay: boolean;
  progress: boolean;
  receipts: IrcReceipt[];
}

/**
 * What pool's subagents say to each other (not to or from Main), ms after its task starts; agents
 * by omp id (a nested one under its parent's). `to` absent: a broadcast (`agent://all`) omp cut
 * off with its sender before any leg went out, so it names no recipient. `replyTo`: the key of the
 * message it answers (`irc:<subagent>:<n>`: the n-th `IrcSpec` of that subagent). `outcome`: omp's
 * receipt (default `injected`: the recipient was busy). A send to an agent that isn't running at
 * that moment fails.
 */
interface TreeLine {
  key: string;
  at: number;
  from: string;
  to?: string;
  text: string;
  replyTo?: string;
  progress?: boolean;
  outcome?: "injected" | "woken";
}

const POOL_TREE: TreeLine[] = [
  {
    key: "plan",
    at: 1_600,
    from: "PoolBench",
    to: "PoolBench.Sweep",
    text: "Sweep pool sizes **16, 32 and 64** against the staging replica: one bench per size, 10 s each at 1.2k RPS. Report p99 per size.",
  },
  { key: "ack", at: 2_300, from: "PoolBench.Sweep", to: "PoolBench", replyTo: "plan", progress: true, text: "On it: Size16, Size32 and Size64 are starting. p99 per size in about 20 s." },
  {
    key: "cap",
    at: 3_800,
    from: "PoolBench.Sweep",
    to: "PoolBench.Sweep.Size64",
    text: "Heads-up: staging allows **50 connections in total** and Size16 + Size32 already hold 48. Back off if you're refused.",
  },
  // StaleProbe is stopped (superseded by LockAudit) while it announces its probe to everyone: the send never got out.
  { key: "probe", at: 5_600, from: "StaleProbe", text: "Sampling `pg_stat_activity` every 2 s for idle-in-transaction sessions: hold long transactions for a minute." },
  { key: "ask", at: 7_400, from: "QueryScout", to: "LockAudit", text: "Does `/v1/search` keep any session state? It's my top handler and I'd rank it first for the pool." },
  {
    key: "stateless",
    at: 9_100,
    from: "LockAudit",
    to: "QueryScout",
    replyTo: "ask",
    text: "No, search is stateless. Only `/v1/billing` (advisory locks) and `/v1/tenants` (`SET search_path`) hold session state.",
  },
  {
    key: "refused",
    at: 10_200,
    from: "PoolBench.Sweep.Size64",
    to: "PoolBench.Sweep",
    replyTo: "cap",
    text: "Staging refused the 64-connection pool: `FATAL: sorry, too many clients already` (max_connections 50). Stopping.",
  },
  // Size64 ended at 10.5 s: omp refuses this one.
  { key: "retry", at: 12_200, from: "PoolBench.Sweep", to: "PoolBench.Sweep.Size64", text: "Retry with 48 connections?" },
  { key: "skip64", at: 12_900, from: "PoolBench.Sweep", to: "PoolBench", text: "Size64 failed: staging caps `max_connections` at 50. Carrying on with 16 and 32." },
  { key: "size16", at: 16_200, from: "PoolBench.Sweep.Size16", to: "PoolBench.Sweep", text: "size=16: p99 **18 ms** at 1.2k RPS, no waits for a connection." },
  { key: "ack-all", at: 16_400, from: "LockAudit", to: "PoolBench", replyTo: "irc:PoolBench:1", text: "Ack: my audit runs read-only queries on one connection." },
  { key: "size32", at: 18_800, from: "PoolBench.Sweep.Size32", to: "PoolBench.Sweep", text: "size=32: p99 **17 ms** at 1.2k RPS; 9 connections idle on average." },
  { key: "share", at: 22_000, from: "QueryScout", to: "PoolBench", text: "For your chart: `/v1/search` makes 61% of connection opens (3 per request), `/v1/tenants` 22%." },
  {
    key: "swept",
    at: 26_800,
    from: "PoolBench.Sweep",
    to: "PoolBench",
    replyTo: "plan",
    outcome: "woken",
    text: "Sweep done: size=16 → p99 18 ms, size=32 → 17 ms, size=64 refused by staging. **16 is the knee.**",
  },
  { key: "chart", at: 28_700, from: "PoolBench", to: "PoolBench.Summary", text: "Chart p99 per pool size into `bench/pool.svg`: 8 → 41 ms, 16 → 18 ms, 32 → 17 ms; mark 64 as refused by staging." },
  { key: "charted", at: 32_200, from: "PoolBench.Summary", to: "PoolBench", replyTo: "chart", outcome: "woken", text: "Chart written to `bench/pool.svg`, the knee at 16 marked." },
];

/** pool's task: the subagents whose `IrcSpec`s Main's transcript shows. */
const POOL_SUBS: SubagentSpec[] = poolTurn().flatMap((s) => (s.t === "tool" && s.spec.subagents ? s.spec.subagents : []));

/**
 * When recipient `to` takes in what omp queued for it at `queuedAt`: `takeIn` later (its current
 * step ends), or when it ends if that comes first. Main's transcript shows what reaches it at once.
 */
function takenAt(to: string, queuedAt: number, takeIn: number, ended: (id: string) => number | undefined): number {
  if (to === MAIN) return queuedAt;
  const end = ended(to);
  return Math.max(queuedAt, Math.min(queuedAt + takeIn, end ?? Number.POSITIVE_INFINITY));
}

/** Who of a session's tree is running, and when one ended. */
interface Tree {
  running(id: string, at: number): boolean;
  ended(id: string): number | undefined;
}

/** The tree of a session's subagents (by omp id: their names), Main always running. */
function treeOf(subs: readonly Subagent[]): Tree {
  const rows = new Map(subs.map((s) => [s.name, s]));
  return {
    running: (id, at) => {
      if (id === MAIN) return true;
      const r = rows.get(id);
      return r?.startedAt !== undefined && r.startedAt <= at && (r.endedAt === undefined ? r.status === "running" : r.endedAt > at);
    },
    ended: (id) => (id === MAIN ? undefined : rows.get(id)?.endedAt),
  };
}

/**
 * Receipts of a send at `at` to `to`, as of `now`: pending until omp settles it, then omp's
 * outcome; what it queued (`injected`) is `received` once the recipient takes it in (`takenAt`).
 */
function settled(to: readonly string[], at: number, now: number, tree: Tree, outcome = "injected", takeIn = TAKE_IN_MS): IrcReceipt[] {
  return to.map((t) => {
    if (!tree.running(t, at)) return now >= at + REFUSE_MS ? { to: t, outcome: "failed", error: `Failed: ${t} is not running.` } : { to: t, outcome: "pending" };
    if (now < at + SETTLE_MS) return { to: t, outcome: "pending" };
    return { to: t, outcome: outcome === "injected" && now >= takenAt(t, at + SETTLE_MS, takeIn, tree.ended) ? "received" : outcome };
  });
}

/** pool's conversation so far, once its task runs (from `t0`, its first subagent's start). */
function poolDrafts(subs: readonly Subagent[], now: number, tree: Tree): { t0: number; drafts: Draft[] } | undefined {
  const first = POOL_SUBS[0];
  const t0 = subs.find((s) => s.name === first?.name && s.parentId === undefined)?.startedAt;
  if (t0 === undefined) return undefined;
  const out: Draft[] = [];
  for (const sub of POOL_SUBS) {
    sub.irc?.forEach((m, j) => {
      const key = `irc:${sub.name}:${j}`;
      const at = t0 + m.at;
      if (at > now) return;
      const to = m.broadcast ? [MAIN, ...subs.filter((s) => s.name !== sub.name && tree.running(s.name, at)).map((s) => s.name)] : [MAIN];
      // A wake relay answers what Main last told it.
      const asked = m.relay ? out.filter((d) => d.from === MAIN && d.to[0] === sub.name && d.at < at).at(-1)?.key : undefined;
      out.push({ key, from: sub.name, to, broadcast: m.broadcast ?? false, text: m.text, at, replyTo: asked, wakeRelay: m.relay ?? false, progress: false, receipts: settled(to, at, now, tree) });
      const r = m.reply;
      if (r && at + r.after <= now) {
        const reply = `${key}:reply`;
        out.push({ key: reply, from: MAIN, to: [sub.name], broadcast: false, text: r.text, at: at + r.after, replyTo: key, wakeRelay: false, progress: false, receipts: settled([sub.name], at + r.after, now, tree, "injected", SLOW_TAKE_IN[reply]) });
      }
    });
  }
  for (const l of POOL_TREE) {
    const at = t0 + l.at;
    if (at > now || !tree.running(l.from, at)) continue;
    const to = l.to === undefined ? [] : [l.to];
    out.push({ key: l.key, from: l.from, to, broadcast: l.to === undefined, text: l.text, at, replyTo: l.replyTo, wakeRelay: false, progress: l.progress ?? false, receipts: settled(to, at, now, tree, l.outcome) });
  }
  return { t0, drafts: out };
}

/**
 * A session's log from its transcript's IRC rows before `before` (what Main sent and what reached
 * it), as of `now`: what reached Main is in its transcript; what it sent a busy subagent is
 * received once the subagent takes it in.
 */
function transcriptDrafts(items: readonly TranscriptItem[], now: number, tree: Tree, before = Number.POSITIVE_INFINITY): Draft[] {
  const keyOf = new Map<string, string>();
  const out: Draft[] = [];
  for (const row of items) {
    const e = ircOf(row);
    // The mesh's rows are its script's (`meshDrafts`).
    if (!e || e.at >= before || row.id.startsWith(MESH_ROW)) continue;
    const m = e.message;
    const key = `row:${row.id}`;
    if (m.messageId) keyOf.set(m.messageId, key);
    const replyTo = m.replyTo ? keyOf.get(m.replyTo) : undefined;
    if (m.direction === "in") {
      out.push({ key, from: m.peer, to: [MAIN], broadcast: m.broadcast, text: m.text, at: e.at, replyTo, wakeRelay: m.wakeRelay, progress: false, receipts: [{ to: MAIN, outcome: "received" }] });
      continue;
    }
    const to = m.peer === "all" ? m.receipts.map((r) => r.to) : [m.peer];
    const pending = e.status === "pending" || e.status === "running";
    const failed = e.status === "error" || e.status === "aborted" || e.status === "denied";
    const settledReceipts = m.receipts.map((r) => (r.outcome === "injected" && now >= takenAt(r.to, e.at + SETTLE_MS, TAKE_IN_MS, tree.ended) ? { ...r, outcome: "received" } : r));
    const receipts = pending ? to.map((t) => ({ to: t, outcome: "pending" })) : failed ? to.map((t) => ({ to: t, outcome: "failed", error: e.error })) : settledReceipts;
    out.push({ key, from: MAIN, to, broadcast: m.broadcast || m.peer === "all", text: m.text, at: e.at, replyTo, wakeRelay: m.wakeRelay, progress: false, receipts });
  }
  return out;
}

// ── omp's agent mesh ──

/** An omp instance on forge that isn't a TeleFlock agent (started outside herdr). */
const RELEASE = { id: "release", pid: 51_234, sessionId: "01JRELEASEXX7K", title: "Release checklist", cwd: `${HOME}/code/infra` };
/** Transcript rows of the mesh start so (`meshTranscripts`). */
const MESH_ROW = "mesh-";

/**
 * What forge's instances say to each other, ms after the demo's first look at the mesh: agents by
 * id. `outcome`: omp's for the sender (`injected`: the recipient was busy and takes it in
 * `takeIn` later; `refused`: the sender spent omp's budget with the recipient).
 */
interface MeshLine {
  key: string;
  at: number;
  from: string;
  to: string;
  text: string;
  replyTo?: string;
  outcome: "woken" | "injected" | "refused";
  takeIn?: number;
}

const MESH: MeshLine[] = [
  { key: "cap", at: 4_000, from: "limits", to: "pool", text: "Is the pool still capped at 16 connections? My sliding window does one `UPDATE` per request on `tenant_limits`.", outcome: "woken" },
  { key: "cap-yes", at: 11_000, from: "pool", to: "limits", replyTo: "cap", text: "Yes, 16, and the p99 knee sits right there (`bench/size16.json`). Batch the counter writes or they queue behind the pool.", outcome: "injected", takeIn: 6_000 },
  { key: "column", at: 17_000, from: "quota", to: "limits", text: "Which column holds the per-tenant limit? The backfill needs it.", outcome: "injected", takeIn: 3_000 },
  { key: "column-is", at: 24_000, from: "limits", to: "quota", replyTo: "column", text: "`tenant_limits.rpm` (int, per minute). Migration `0042` adds it; it's on my branch.", outcome: "woken" },
  { key: "ship", at: 30_000, from: RELEASE.id, to: "ci", text: "Is the bun cache change safe to ship today?", outcome: "injected", takeIn: 4_000 },
  { key: "ship-yes", at: 37_000, from: "ci", to: RELEASE.id, replyTo: "ship", text: "Yes: 96% cache hits over the last 20 runs, and the key includes `bun.lock`.", outcome: "woken" },
  { key: "burst", at: 44_000, from: "quota", to: "limits", text: "Could you also add a `burst` column while you're in there?", outcome: "refused" },
  { key: "heads-up", at: 50_000, from: "limits", to: "pool", text: "Heads-up: `burst` adds a second write per request. Still fine at 16?", outcome: "injected", takeIn: 45_000 },
];

/** Where forge's instances stand in the mesh, by agent (the rest joined). */
const MESH_STATE: Record<string, { mesh: MeshState; note?: string }> = {
  reconnect: { mesh: "off", note: "omp's task.crossInstance setting is off for this agent." },
  hero: { mesh: "unavailable", note: "Not connected to the agent mesh. omp's daemon has no agents room (an older omp started it) or none runs. Restart the agent to try again." },
  deps: { mesh: "unknown", note: "TeleFlock reaches this omp without its bridge." },
  flaky: { mesh: "unknown", note: "TeleFlock reaches this omp without its bridge." },
};

/** An end of a mesh line: a forge agent's omp, or the release checklist. */
interface MeshEnd {
  id: string;
  pid: number;
  sessionId: string;
  title: string;
  cwd?: string;
  sim?: AgentSim;
}

/** The sender's receipt as of `now`: pending until omp settles it, then omp's outcome; what it queued is `received` once the recipient takes it in. */
function meshReceipt(l: MeshLine, at: number, now: number, to: number): IrcReceipt {
  const address = String(to);
  if (now < at + SETTLE_MS) return { to: address, outcome: "pending" };
  if (l.outcome === "refused") return { to: address, outcome: "failed", error: `Refused: instance ${to} accepts at most 20 messages per 10 minutes from one peer until its user types.` };
  if (l.outcome === "injected") return { to: address, outcome: now >= at + SETTLE_MS + (l.takeIn ?? TAKE_IN_MS) ? "received" : "injected" };
  return { to: address, outcome: l.outcome };
}

/** When the recipient's transcript has it (never: refused). */
function meshTakenAt(l: MeshLine, at: number): number | undefined {
  if (l.outcome === "refused") return undefined;
  return at + SETTLE_MS + (l.outcome === "injected" ? (l.takeIn ?? TAKE_IN_MS) : 0);
}

/** The host's mesh view as last exported, for its revisions. */
interface MeshLog {
  epoch: string;
  rev: number;
  shapes: Map<string, string>;
  revs: Map<string, number>;
  announced: number;
}

/** What the user sent from the app (`agent.subagent` chat): one message per text, a broadcast's requests together. */
interface UserLine {
  n: number;
  at: number;
  to: string[];
  text: string;
  broadcast: boolean;
}

interface Log {
  epoch: string;
  rev: number;
  /** Next message number (`m<n>`). */
  next: number;
  ids: Map<string, string>;
  messages: Map<string, AgentChatMessage>;
  /** Each message as last exported, without its revision: a change bumps it. */
  shapes: Map<string, string>;
  user: UserLine[];
  /** The revision the session's meta last went out with. */
  announced: number;
}

export class DemoAgentChat {
  private readonly logs = new WeakMap<AgentSim, Log>();
  /** When the mesh's script starts (the demo's first look at it). */
  private meshBase: number | undefined;
  /** The mesh rows put into transcripts, by row id: their shape. */
  private readonly meshRows = new Map<string, string>();
  private mesh: MeshLog | undefined;

  constructor(private readonly deps: AgentChatDeps) {}

  private logOf(sim: AgentSim): Log {
    let log = this.logs.get(sim);
    if (!log) {
      log = { epoch: Math.round(this.deps.now() * 1000).toString(36), rev: 0, next: 1, ids: new Map(), messages: new Map(), shapes: new Map(), user: [], announced: 0 };
      this.logs.set(sim, log);
    }
    return log;
  }

  /** Folds what the sources say now into the log: new messages get the next ids, changed ones a new revision. */
  private sync(sim: AgentSim): Log {
    const log = this.logOf(sim);
    const now = this.deps.now();
    this.meshTranscripts(now);
    // pool's own rows from its task on are the script's; any before it (and other sessions') are as the transcript has them.
    const tree = treeOf(sim.subagents);
    const pool = poolDrafts(sim.subagents, now, tree);
    const drafts = [...transcriptDrafts(sim.items, now, tree, pool?.t0), ...(pool?.drafts ?? []), ...this.meshDrafts(sim, now)];
    for (const u of log.user) {
      const receipts = u.to.map((t) => ({ to: t, outcome: now >= takenAt(t, u.at, TAKE_IN_MS, tree.ended) ? "received" : "injected" }));
      drafts.push({ key: `user:${u.n}`, from: USER, to: u.to, broadcast: u.broadcast, text: u.text, at: u.at, wakeRelay: false, progress: false, receipts });
    }
    drafts.sort((a, b) => a.at - b.at);
    for (const d of drafts) if (!log.ids.has(d.key)) log.ids.set(d.key, `m${log.next++}`);
    for (const d of drafts) {
      const id = log.ids.get(d.key) as string;
      const replyTo = d.replyTo === undefined ? undefined : log.ids.get(d.replyTo);
      const msg = { id, from: d.from, to: d.to, broadcast: d.broadcast, text: d.text, at: d.at, ...(replyTo ? { replyTo } : {}), wakeRelay: d.wakeRelay, progress: d.progress, receipts: d.receipts };
      const shape = JSON.stringify(msg);
      if (log.shapes.get(id) === shape) continue;
      log.shapes.set(id, shape);
      log.rev += 1;
      log.messages.set(id, { ...msg, rev: log.rev });
    }
    return log;
  }

  // ── omp's agent mesh ──

  /** The ends of the mesh: forge's live omp agents (by agent id) and the release checklist. */
  private meshEnds(): Map<string, MeshEnd> {
    const ends = new Map<string, MeshEnd>([[RELEASE.id, { ...RELEASE }]]);
    for (const sim of this.deps.sims()) {
      const omp = sim.agent.omp;
      if (!sim.omp || !omp?.pid || !omp.sessionId || sim.agent.archived) continue;
      ends.set(sim.agent.id, { id: sim.agent.id, pid: omp.pid, sessionId: omp.sessionId, title: sim.agent.title, cwd: sim.agent.cwd, sim });
    }
    return ends;
  }

  /** The script's lines said by `now`, with both ends. */
  private meshLines(now: number): { line: MeshLine; at: number; from: MeshEnd; to: MeshEnd }[] {
    if (!this.deps.supported()) return [];
    this.meshBase ??= now;
    const ends = this.meshEnds();
    const out: { line: MeshLine; at: number; from: MeshEnd; to: MeshEnd }[] = [];
    for (const line of MESH) {
      const at = this.meshBase + line.at;
      const from = ends.get(line.from);
      const to = ends.get(line.to);
      if (at <= now && from && to) out.push({ line, at, from, to });
    }
    return out;
  }

  /** A session's end of the mesh: what its omp sent (with omp's receipt), and what reached it. */
  private meshDrafts(sim: AgentSim, now: number): Draft[] {
    const out: Draft[] = [];
    for (const { line, at, from, to } of this.meshLines(now)) {
      const key = `mesh:${line.key}`;
      const replyTo = line.replyTo ? `mesh:${line.replyTo}` : undefined;
      const base = { key, broadcast: false, text: line.text, at, replyTo, wakeRelay: false, progress: false };
      if (from.sim === sim) out.push({ ...base, from: MAIN, to: [String(to.pid)], receipts: [meshReceipt(line, at, now, to.pid)] });
      const taken = meshTakenAt(line, at);
      if (to.sim === sim && taken !== undefined && now >= taken) out.push({ ...base, from: String(from.pid), to: [MAIN], receipts: [{ to: MAIN, outcome: "received" }] });
    }
    return out;
  }

  /** The mesh's rows in the transcripts of the agents it involves: a send as omp's tool row shows it, what reached an agent once it took it in. */
  private meshTranscripts(now: number): void {
    for (const { line, at, from, to } of this.meshLines(now)) {
      const replyTo = line.replyTo ? `${MESH_ROW}${line.replyTo}` : undefined;
      if (from.sim) {
        const receipt = meshReceipt(line, at, now, to.pid);
        this.meshRow(from.sim, { kind: "irc", id: `${MESH_ROW}${line.key}`, at, message: { direction: "out", peer: String(to.pid), text: line.text, replyTo, broadcast: false, wakeRelay: false, fromParent: false, receipts: [receipt], sentAt: at, peerLabel: to.title } });
      }
      const taken = meshTakenAt(line, at);
      if (to.sim && taken !== undefined && now >= taken) {
        this.meshRow(to.sim, { kind: "irc", id: `${MESH_ROW}${line.key}-in`, at: taken, message: { direction: "in", peer: String(from.pid), text: line.text, messageId: `${MESH_ROW}${line.key}`, replyTo, broadcast: false, wakeRelay: false, fromParent: false, receipts: [], sentAt: at, peerLabel: from.title } });
      }
    }
  }

  private meshRow(sim: AgentSim, item: TranscriptItem): void {
    const shape = JSON.stringify(item);
    if (this.meshRows.get(item.id) === shape) return;
    this.meshRows.set(item.id, shape);
    sim.addRow(item);
  }

  /** Who the log's addresses of other instances are (`AgentChatLog.peers`). */
  private meshPeers(log: Log): MeshPeer[] {
    const byPid = new Map([...this.meshEnds().values()].map((e) => [String(e.pid), e]));
    const peers: MeshPeer[] = [];
    const seen = new Set<string>();
    for (const m of log.messages.values()) {
      for (const address of [m.from, ...m.to]) {
        const end = byPid.get(address);
        if (!end || seen.has(address)) continue;
        seen.add(address);
        peers.push({ address, pid: end.pid, ...(end.sim ? { agentId: end.id } : {}), sessionId: end.sessionId, title: end.title, cwd: end.cwd });
      }
    }
    return peers;
  }

  /** The host's view (`host.agentMesh`): forge's instances and their place in the mesh, each message once. */
  private meshView(now: number): AgentMeshView {
    const mesh = (this.mesh ??= { epoch: `mesh-${Math.round(now).toString(36)}`, rev: 0, shapes: new Map(), revs: new Map(), announced: -1 });
    const lines = this.meshLines(now);
    const instances: MeshInstance[] = [...this.meshEnds().values()].map((e) => {
      const state = MESH_STATE[e.id];
      return { key: e.sessionId, pid: e.pid, ...(e.sim ? { agentId: e.id, status: e.sim.agent.state } : {}), sessionId: e.sessionId, title: e.title, cwd: e.cwd, mesh: state?.mesh ?? "joined", ...(state?.note ? { meshNote: state.note } : {}) };
    });
    const ids = new Map(MESH.map((l, i) => [l.key, `x${i + 1}`]));
    const messages: MeshMessage[] = lines.map(({ line, at, from, to }) => {
      const id = ids.get(line.key) as string;
      const replyTo = line.replyTo ? ids.get(line.replyTo) : undefined;
      const msg = { id, from: { instance: from.sessionId, agent: MAIN }, to: { instance: to.sessionId, agent: MAIN }, text: line.text, at, ...(replyTo ? { replyTo } : {}), progress: false, wakeRelay: false, receipt: meshReceipt(line, at, now, to.pid) };
      const shape = JSON.stringify(msg);
      if (mesh.shapes.get(id) !== shape) {
        mesh.shapes.set(id, shape);
        mesh.rev += 1;
        mesh.revs.set(id, mesh.rev);
      }
      return { ...msg, rev: mesh.revs.get(id) ?? mesh.rev };
    });
    const shape = JSON.stringify(instances);
    if (mesh.shapes.get("instances") !== shape) {
      mesh.shapes.set("instances", shape);
      mesh.rev += 1;
    }
    return { epoch: mesh.epoch, rev: mesh.rev, instances, messages, truncated: false };
  }

  /** `host.agentMesh` (tf-hostd ≥ 0.9.8; studio-pc plays an older one). */
  meshPage(): AgentMeshView {
    if (!this.deps.supported()) throw apiError("unknown_method", "unknown method: host.agentMesh");
    return this.meshView(this.deps.now());
  }

  /** Moves the mesh on (its rows into transcripts); `HostInfo.agentMesh` when it changed since last asked (none on studio-pc). */
  tickMesh(): AgentMeshInfo | undefined {
    if (!this.deps.supported()) return undefined;
    const now = this.deps.now();
    this.meshTranscripts(now);
    const view = this.meshView(now);
    const mesh = this.mesh as MeshLog;
    if (mesh.announced === view.rev) return undefined;
    mesh.announced = view.rev;
    return { epoch: view.epoch, rev: view.rev, count: view.messages.length, joined: view.instances.filter((i) => i.mesh === "joined").length };
  }

  /** `SessionMeta.agentChat` (none from a host before 0.9.0). */
  info(sim: AgentSim): AgentChatInfo | undefined {
    if (!this.deps.supported() || !sim.omp) return undefined;
    const log = this.sync(sim);
    return { epoch: log.epoch, rev: log.rev, count: log.messages.size, live: true };
  }

  /** The log moved since the session's meta last went out (the host then sends the meta again). */
  moved(sim: AgentSim): boolean {
    const rev = this.info(sim)?.rev;
    const log = this.logs.get(sim);
    if (rev === undefined || !log || rev === log.announced) return false;
    log.announced = rev;
    return true;
  }

  /** `session.agentChat {agentId, epoch?, after?}`: what changed after `after` in `epoch`, else the whole log. */
  page(sim: AgentSim, p: Record<string, unknown>): AgentChatLog {
    if (!this.deps.supported()) throw apiError("unknown_method", "unknown method: session.agentChat");
    const log = this.sync(sim);
    const after = p.epoch === log.epoch && typeof p.after === "number" ? p.after : undefined;
    const seq = (id: string) => Number(id.slice(1));
    const messages = [...log.messages.values()].filter((m) => after === undefined || m.rev > after).sort((a, b) => a.at - b.at || seq(a.id) - seq(b.id));
    const peers = this.meshPeers(log);
    return { epoch: log.epoch, rev: log.rev, messages, reset: after === undefined, truncated: false, live: true, ...(peers.length ? { peers } : {}) };
  }

  /** Subagent `to` took in Main's message sent at `at`, so its own transcript shows it (as omp writes it when the subagent takes it in). */
  reached(sim: AgentSim, to: string, at: number): boolean {
    const m = [...this.sync(sim).messages.values()].find((x) => x.from === MAIN && x.at === at && x.to.includes(to));
    return m === undefined || m.receipts.some((r) => r.to === to && r.outcome === "received");
  }

  /** The user sent subagent `to` a message from the app; `broadcast`: one of a message to every running subagent. */
  userSent(sim: AgentSim, to: string, text: string, broadcast: boolean): void {
    const log = this.logOf(sim);
    const now = this.deps.now();
    const last = log.user.at(-1);
    if (broadcast && last?.broadcast && last.text === text && now - last.at <= BROADCAST_SLACK_MS && !last.to.includes(to)) last.to = [...last.to, to];
    else log.user.push({ n: log.user.length + 1, at: now, to: [to], text, broadcast });
  }
}
