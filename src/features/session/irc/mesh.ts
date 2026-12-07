import type { AgentMeshView, IrcReceipt, MeshEnd, MeshInstance, MeshMessage, MeshPeer, MeshState } from "@/core/gen";

/**
 * omp's agent mesh as the app shows it (architecture §6.17, host side §3.34): omp instances on one
 * host message each other's agents by pid (`agent://5894`, `agent://5894/Scout`). Who an address
 * is (a TeleFlock agent, else omp's title for the instance), the host-wide view's conversations
 * per pair of instances, its graph, and each instance's place in the mesh in words.
 */

/** An agent of another omp instance: its pid, and the subagent (none: the instance's main agent). */
export interface MeshAddress {
  pid: number;
  agent?: string;
}

/** `5894` or `5894/Scout`, as omp's `agent://<pid>[/<id>]` names them (`5894/Main` is `5894`). */
export function parseMeshAddress(id: string): MeshAddress | undefined {
  const m = /^([1-9]\d{0,9})(?:\/([^/\s]+))?$/.exec(id);
  if (!m) return undefined;
  const pid = Number(m[1]);
  if (pid > 4_294_967_295) return undefined;
  return m[2] === undefined || m[2] === "Main" ? { pid } : { pid, agent: m[2] };
}

/** A TeleFlock agent of the same host, as addresses are matched to it. */
export interface PeerAgent {
  key: string;
  id: string;
  name: string;
  title?: string;
  cwd?: string;
  omp?: { pid?: number; sessionId?: string };
}

/** Who an address of another omp instance is. */
export interface PeerWho {
  address: string;
  pid: number;
  /** The subagent the address names (none: the instance's main agent). */
  agent?: string;
  /** The TeleFlock agent that runs the instance. */
  agentKey?: string;
  /** The instance's name: its TeleFlock agent's, else omp's title for it, else "omp 5894". */
  name: string;
  /** Its task (a TeleFlock agent's title), else omp's session title. */
  title?: string;
  cwd?: string;
  /** The instance in the host's mesh view (`MeshInstance.key`). */
  instance?: string;
}

/** What tells who an address is: the log's peer table, the host's agents, the host's mesh view. */
export interface PeerSources {
  peers?: readonly MeshPeer[];
  agents: readonly PeerAgent[];
  instances?: readonly MeshInstance[];
}

/**
 * Who `address` is: the TeleFlock agent the host matched it to (by the instance's agent, else
 * its omp session, else its live pid), else omp's title for the instance (the log's peer table,
 * the mesh view, `label`: omp's own label on the row), else "omp <pid>". Not an address: undefined.
 */
export function whoIs(address: string, src: PeerSources, label?: string): PeerWho | undefined {
  const a = parseMeshAddress(address);
  if (!a) return undefined;
  const peer = src.peers?.find((p) => p.pid === a.pid && p.subagent === a.agent) ?? src.peers?.find((p) => p.pid === a.pid);
  const sid = peer?.sessionId;
  const inst = (sid ? src.instances?.find((i) => i.sessionId === sid) : undefined) ?? src.instances?.find((i) => i.pid === a.pid);
  const agentId = peer?.agentId ?? inst?.agentId;
  const session = sid ?? inst?.sessionId;
  const agent =
    (agentId ? src.agents.find((x) => x.id === agentId) : undefined) ??
    (session ? src.agents.find((x) => x.omp?.sessionId === session) : undefined) ??
    src.agents.find((x) => x.omp?.pid === a.pid);
  const title = peer?.title ?? inst?.title;
  const named = label && !parseMeshAddress(label) ? label.split("/")[0] : undefined;
  return {
    address,
    pid: a.pid,
    agent: a.agent,
    agentKey: agent?.key,
    name: agent?.name ?? title ?? named ?? `omp ${a.pid}`,
    title: agent?.title ?? title,
    cwd: agent?.cwd ?? peer?.cwd ?? inst?.cwd,
    instance: inst?.key,
  };
}

/** "agent on this host" and where it runs, for tooltips: "Another omp agent on this host (pid 5894, ~/code/api)". */
export function peerTip(who: PeerWho): string {
  const where = [`pid ${who.pid}`, who.cwd].filter(Boolean).join(", ");
  const sub = who.agent ? `${who.agent}, a subagent of ${who.name}: ` : "";
  const open = who.agentKey ? "" : "\nNot a TeleFlock agent: omp runs it outside herdr.";
  return `${sub}another omp agent on this host (${where}), not one of this session's subagents. omp's agent mesh carries messages between them.${open}`;
}

// ── delivery ──

/** omp's refusal once an instance spent its budget with another: "accepts at most 20 messages per 10 minutes from one peer". */
const BUDGET = /accepts at most (\d+) messages per (\d+) minutes/;

/**
 * A failed send in words: omp's mesh refusals and errors as the app says them (`label` on the
 * delivery line, `tip` what happened), anything else as omp put it.
 */
export function failureText(error: string | undefined): { label: string; tip?: string } {
  if (!error) return { label: "not delivered" };
  const budget = BUDGET.exec(error);
  if (budget) {
    return {
      label: `refused: ${budget[1]} messages per ${budget[2]} min used up`,
      tip: `omp refused it: one omp instance takes at most ${budget[1]} messages per ${budget[2]} minutes from another until someone types in it.\n${error}`,
    };
  }
  const gone = /No live omp instance with pid (\d+)/.exec(error);
  if (gone) return { label: "not delivered: no such instance", tip: `No omp instance with pid ${gone[1]} runs on this host any more.` };
  if (error.includes("Not connected to the agent mesh")) {
    return { label: "not delivered: not in the agent mesh", tip: "This omp isn't in omp's agent mesh, so it can't reach other instances." };
  }
  if (error.includes("timed out")) return { label: "unconfirmed: no answer", tip: "The other instance didn't confirm in time; it may still get the message." };
  return { label: `not delivered: ${error}`, tip: error };
}

/** "waits until pool finishes its current step": what a queued message waits for, after its label. */
export function queuedNote(name: string): string {
  return `waits until ${name} finishes its current step`;
}

/** One message's delivery in the host's view: its tone and words. */
export function meshDelivery(r: IrcReceipt, recipient: string): { tone: "sending" | "queued" | "done" | "failed"; label: string; tip?: string } {
  switch (r.outcome) {
    case "pending":
      return { tone: "sending", label: "sending" };
    case "injected":
      return { tone: "queued", label: `queued: ${queuedNote(recipient)}`, tip: `omp queued it: ${recipient} was busy and takes it in when its current step ends.` };
    case "received":
      return { tone: "done", label: "delivered", tip: `${recipient} has it` };
    case "woken":
      return { tone: "done", label: "woke it", tip: `${recipient} was idle: the message started its turn` };
    case "revived":
      return { tone: "done", label: "revived it", tip: `${recipient} was parked: omp revived it with the message` };
    case "failed": {
      const f = failureText(r.error);
      return { tone: "failed", label: f.label, tip: f.tip };
    }
    default:
      return { tone: "done", label: r.outcome };
  }
}

// ── the host's view ──

/** An omp instance's place in the mesh in words: `why` says what keeps it out. */
export function meshStateText(i: Pick<MeshInstance, "mesh" | "meshNote">): { label: string; why?: string } {
  const note = i.meshNote ?? undefined;
  const STATES: Record<MeshState, { label: string; why?: string }> = {
    joined: { label: "in the mesh" },
    off: { label: "mesh off", why: note ?? "omp's task.crossInstance setting is off for this agent." },
    unavailable: { label: "not in the mesh", why: note ?? "omp's daemon has no agents room (an older omp started it) or none runs. Restart the agent to try again." },
    unsupported: { label: "omp too old", why: note ?? "omp before 19.3 has no agent mesh." },
    unknown: { label: "unknown", why: note },
  };
  return STATES[i.mesh];
}

/** The messages between two instances (either way), oldest first. */
export interface MeshThread {
  /** `threadKey` of the two instances. */
  key: string;
  a: string;
  b: string;
  messages: MeshMessage[];
  /** The newest message's time. */
  last: number;
}

/** A pair of instances as one key, either way round. */
export function threadKey(a: string, b: string): string {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

/** The view's conversations: one per pair of instances that wrote, the newest first. */
export function meshThreads(messages: readonly MeshMessage[]): MeshThread[] {
  const by = new Map<string, MeshThread>();
  for (const m of messages) {
    const key = threadKey(m.from.instance, m.to.instance);
    let t = by.get(key);
    if (!t) {
      const [a = "", b = ""] = key.split("\n");
      t = { key, a, b, messages: [], last: 0 };
      by.set(key, t);
    }
    t.messages.push(m);
    t.last = Math.max(t.last, m.at);
  }
  const threads = [...by.values()];
  for (const t of threads) t.messages.sort((x, y) => x.at - y.at);
  return threads.sort((x, y) => y.last - x.last);
}

/** Messages of a thread after `seenAt`. */
export function threadUnread(t: MeshThread, seenAt: number): number {
  let n = 0;
  for (const m of t.messages) if (m.at > seenAt) n++;
  return n;
}

/** An instance on the graph: how much it wrote and got. */
export interface MeshNode {
  key: string;
  sent: number;
  got: number;
}

/** Who wrote to whom on the graph, with how many messages, the newest's time and how many failed. */
export interface MeshEdge {
  from: string;
  to: string;
  count: number;
  last: number;
  failed: number;
}

/**
 * The graph of a view: the instances that wrote or got a message, the busiest first, and one edge
 * per direction between two of them (`meshLayout` places them).
 */
export function meshGraph(view: Pick<AgentMeshView, "messages">): { nodes: MeshNode[]; edges: MeshEdge[] } {
  const count = new Map<string, { sent: number; got: number }>();
  const edges = new Map<string, MeshEdge>();
  for (const m of view.messages) {
    const from = count.get(m.from.instance) ?? { sent: 0, got: 0 };
    from.sent++;
    count.set(m.from.instance, from);
    const to = count.get(m.to.instance) ?? { sent: 0, got: 0 };
    to.got++;
    count.set(m.to.instance, to);
    const key = `${m.from.instance}\n${m.to.instance}`;
    const e = edges.get(key) ?? { from: m.from.instance, to: m.to.instance, count: 0, last: 0, failed: 0 };
    e.count++;
    e.last = Math.max(e.last, m.at);
    if (m.receipt.outcome === "failed") e.failed++;
    edges.set(key, e);
  }
  const nodes = [...count]
    .sort((a, b) => b[1].sent + b[1].got - (a[1].sent + a[1].got) || (a[0] < b[0] ? -1 : 1))
    .map(([key, c]): MeshNode => ({ key, sent: c.sent, got: c.got }));
  return { nodes, edges: [...edges.values()] };
}

/** An end of a message in words: the instance's name, or "Scout in pool" for one of its subagents. */
export function endName(end: MeshEnd, instanceName: (key: string) => string): string {
  const name = instanceName(end.instance);
  return end.agent === "Main" ? name : `${end.agent} in ${name}`;
}

/** An instance's name: its TeleFlock agent's, else omp's title for it, else "omp 5894" (else its key). */
export function instanceName(inst: MeshInstance | undefined, agents: readonly PeerAgent[], key: string): string {
  const agent = inst?.agentId ? agents.find((a) => a.id === inst.agentId) : undefined;
  return agent?.name ?? inst?.title ?? (inst?.pid ? `omp ${inst.pid}` : key);
}

/**
 * The conversation the view opens on: the named one, else the newest between the instance with
 * `pid` and the one running TeleFlock agent `withAgent`, else the newest of either of them.
 */
export function focusThread(focus: { thread?: string; pid?: number; withAgent?: string }, threads: readonly MeshThread[], instances: readonly MeshInstance[]): string | undefined {
  if (focus.thread && threads.some((t) => t.key === focus.thread)) return focus.thread;
  const byPid = new Set(instances.filter((i) => focus.pid !== undefined && i.pid === focus.pid).map((i) => i.key));
  if (focus.pid !== undefined) byPid.add(`pid:${focus.pid}`);
  const byAgent = new Set(instances.filter((i) => focus.withAgent !== undefined && i.agentId === focus.withAgent).map((i) => i.key));
  const has = (t: MeshThread, keys: Set<string>) => keys.has(t.a) || keys.has(t.b);
  return (threads.find((t) => has(t, byPid) && has(t, byAgent)) ?? threads.find((t) => (focus.pid !== undefined ? has(t, byPid) : has(t, byAgent))))?.key;
}
