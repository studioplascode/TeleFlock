import type { Agent, HostState, SessionEvent, StatePatch, TranscriptItem } from "@/core/gen";
import { agentKey, parseAgentKey } from "../keys";
import { type Expected, layAgent, layMeta, stillExpected } from "./expected";
import { agentGone, agentSeen, dropPruned, newlyPruned, noteSuccessor } from "./lifecycle";
import {
  type AgentBeat,
  type AgentView,
  type CoreEvent,
  type CoreState,
  type Effect,
  emptySession,
  type HeldAgent,
  type HostNotification,
  type SessionEntry,
} from "./state";
import { share } from "./share";
import { Tx } from "./tx";

const MAX_NOTIFICATIONS = 200;
/** Activity events kept per host: as many as tf-hostd keeps, so all it has can be paged in. */
const MAX_ACTIVITY = 1000;

export interface ReduceResult {
  state: CoreState;
  effects: Effect[];
}

/**
 * Applies a batch of events in order and returns the next state with structural sharing:
 * untouched hosts, agents, sessions and transcript rows keep their identity, so fine-grained
 * selectors only re-render what changed. An agent's beat (`AgentBeat`) is kept apart, so an event that
 * moves nothing else leaves the agent and its host as they are. `now` dates parked agents leaving
 * (resume following).
 */
export function reduceEvents(prev: CoreState, events: readonly CoreEvent[], now = Date.now()): ReduceResult {
  const tx = new Tx();
  const effects: Effect[] = [];
  let s = prev;
  const draft = (): CoreState => {
    s = tx.own(s);
    return s;
  };

  for (const e of events) {
    switch (e.type) {
      case "profiles": {
        const d = draft();
        const kept = new Set(e.profiles.map((p) => p.id));
        for (const p of d.profiles) if (!kept.has(p.id)) forgetHost(tx, d, p.id);
        d.profiles = e.profiles;
        d.profilesLoaded = true;
        break;
      }
      case "$hostsList": {
        const d = draft();
        d.profiles = e.result.profiles;
        d.profilesLoaded = true;
        d.status = tx.own(d.status);
        for (const st of e.result.statuses) d.status[st.hostId] = st.status;
        break;
      }
      case "hostStatus": {
        const was = s.status[e.hostId]?.phase;
        const d = draft();
        d.status = tx.own(d.status);
        d.status[e.hostId] = e.status;
        if (e.status.phase === "online" && was !== undefined && was !== "online") {
          effects.push({ kind: "hostOnline", hostId: e.hostId });
        }
        break;
      }
      case "hostSnapshot":
        replaceHost(tx, draft(), e.hostId, e.state, e.rev, effects, now);
        break;
      case "$stateGet": {
        const rev = s.hosts[e.hostId]?.rev ?? null;
        // Newer state came while the answer was on its way.
        if (rev !== e.asked) break;
        replaceHost(tx, draft(), e.hostId, e.state, rev, effects, now);
        break;
      }
      case "hostPatch": {
        const host = s.hosts[e.hostId];
        if (!host) {
          // Patch for a host we have no snapshot of: we can't apply it.
          effects.push({ kind: "resync", hostId: e.hostId });
          break;
        }
        if (host.rev !== null && e.rev <= host.rev) break; // duplicate / stale
        const gap = host.rev !== null && e.rev !== host.rev + 1;
        if (gap) effects.push({ kind: "resync", hostId: e.hostId });
        applyPatch(tx, draft(), e.hostId, e.rev, e.ops, effects, now);
        break;
      }
      case "session":
        applySession(tx, draft, e.hostId, e.agentId, e.ev);
        if (e.ev.k === "ended") relinkIfMoved(s, e.hostId, e.agentId, effects);
        break;
      case "$sessionLoading": {
        const key = agentKey(e.hostId, e.agentId);
        const d = draft();
        d.sessions = tx.own(d.sessions);
        const cur = d.sessions[key];
        if (cur) {
          const next = tx.own(cur);
          next.status = "loading";
          next.error = undefined;
          d.sessions[key] = next;
        } else {
          d.sessions[key] = tx.fresh(emptySession("loading"));
        }
        break;
      }
      case "$sessionError": {
        const key = agentKey(e.hostId, e.agentId);
        const d = draft();
        d.sessions = tx.own(d.sessions);
        const cur = d.sessions[key] ?? emptySession("error");
        const next = tx.own(cur);
        next.status = "error";
        next.error = e.error;
        d.sessions[key] = next;
        break;
      }
      case "$sessionDrop": {
        const key = agentKey(e.hostId, e.agentId);
        if (!(key in s.sessions)) break;
        const d = draft();
        d.sessions = tx.own(d.sessions);
        delete d.sessions[key];
        break;
      }
      case "$history": {
        const key = agentKey(e.hostId, e.agentId);
        const cur = s.sessions[key];
        if (!cur) break;
        const d = draft();
        d.sessions = tx.own(d.sessions);
        const sess = tx.own(cur);
        sess.items = tx.own(sess.items);
        const older: string[] = [];
        for (const item of e.page.items) {
          if (item.id in sess.items) continue;
          sess.items[item.id] = item;
          older.push(item.id);
        }
        sess.itemIds = older.concat(sess.itemIds);
        sess.hasMore = e.page.hasMore;
        sess.cursor = e.page.cursor;
        d.sessions[key] = sess;
        break;
      }
      case "notify": {
        const at = s.notifications.findIndex((n) => n.id === e.notification.id && n.hostId === e.hostId);
        if (at >= 0) {
          // The same id again: an escalation (same text), or the host updated it (a newer version of a
          // presented document): it takes the new text and action and keeps whether it was read.
          const cur = s.notifications[at] as HostNotification;
          const next = e.notification;
          if (cur.at === next.at && cur.title === next.title && cur.body === next.body && JSON.stringify(cur.actions) === JSON.stringify(next.actions)) break;
          const d = draft();
          d.notifications = d.notifications.map((n, i) => (i === at ? { ...cur, ...next } : n));
          break;
        }
        // a late notification about an agent whose session was deleted
        if (s.hosts[e.hostId]?.state.info.pruned?.some((p) => p.agentId === e.notification.agentId)) break;
        const d = draft();
        const n: HostNotification = { ...e.notification, hostId: e.hostId, read: false };
        d.notifications = [n, ...d.notifications].slice(0, MAX_NOTIFICATIONS);
        effects.push({ kind: "lanes", hostId: e.hostId });
        break;
      }
      case "notifyDone": {
        const ids = new Set(e.ids);
        const hit = (n: HostNotification) => n.hostId === e.hostId && ids.has(n.id) && (!n.read || (e.resolved && !n.resolved));
        if (s.notifications.some(hit)) {
          const d = draft();
          d.notifications = d.notifications.map((n) => (hit(n) ? { ...n, read: true, resolved: n.resolved || e.resolved } : n));
        }
        break;
      }
      case "$activity": {
        const d = draft();
        d.activity = tx.own(d.activity);
        const cur = d.activity[e.hostId];
        const incoming = e.page.events.map((ev) => ({ ...ev, hostId: e.hostId }));
        const seen = new Set(cur?.events.map((ev) => ev.id));
        // A newest page that doesn't reach what is loaded leaves a hole nothing would fill: start over from it.
        const joins = cur !== undefined && (e.older || !e.page.hasMore || incoming.some((ev) => seen.has(ev.id)));
        const events = joins ? cur.events.concat(incoming.filter((ev) => !seen.has(ev.id))) : incoming;
        events.sort((a, b) => b.at - a.at);
        d.activity[e.hostId] = {
          events: events.slice(0, MAX_ACTIVITY),
          hasMore: (joins && !e.older ? cur.hasMore : e.page.hasMore) && events.length < MAX_ACTIVITY,
          loaded: true,
        };
        break;
      }
      case "settings":
        draft().settings = e.settings;
        break;
      case "tunnels":
        draft().tunnels = e.tunnels;
        break;
      case "forwards":
        draft().forwards = e.forwards;
        break;
      case "browser":
        draft().browser = e.status;
        break;
      case "openAgent":
        effects.push({ kind: "openAgent", hostId: e.hostId, agentId: e.agentId });
        break;
      case "$successor":
        noteSuccessor(tx, draft(), e.hostId, e.from, e.to);
        break;
      case "$expect":
        expectNow(tx, draft(), e.key, [...(s.expected[e.key] ?? []), e.expected]);
        break;
      case "$expectMet": {
        const cur = s.expected[e.key];
        if (cur?.some((x) => x.id === e.id)) expectNow(tx, draft(), e.key, cur.map((x) => (x.id === e.id ? { ...x, met: true } : x)));
        break;
      }
      case "$expectOver": {
        const cur = s.expected[e.key];
        if (cur?.some((x) => x.id === e.id)) expectNow(tx, draft(), e.key, cur.filter((x) => x.id !== e.id));
        break;
      }
      case "answerNext":
        effects.push({ kind: "answerNext" });
        break;
      case "pulse":
      case "term":
        // Imperative buses; never reach the store.
        break;
    }
  }
  return { state: s, effects };
}

/** A host the user removed: nothing of it stays. */
function forgetHost(tx: Tx, d: CoreState, hostId: string): void {
  d.hosts = tx.own(d.hosts);
  delete d.hosts[hostId];
  d.status = tx.own(d.status);
  delete d.status[hostId];
  d.activity = tx.own(d.activity);
  delete d.activity[hostId];
  d.agents = tx.own(d.agents);
  d.beats = tx.own(d.beats);
  d.expected = tx.own(d.expected);
  d.sessions = tx.own(d.sessions);
  for (const map of [d.agents, d.beats, d.expected, d.sessions]) {
    for (const key of Object.keys(map)) if (key.startsWith(`${hostId}::`)) delete map[key];
  }
  d.notifications = d.notifications.filter((n) => n.hostId !== hostId);
}

/** An agent as its host sent it, taken apart: the agent (`before` itself when nothing of it changed) and its beat. */
function apart({ live, ...rest }: Agent, before: HeldAgent | undefined): { agent: HeldAgent; beat: AgentBeat } {
  const { lastEventAt, tps, tpsSplit, ...still } = live;
  return { agent: share<HeldAgent>(before, { ...rest, live: still }), beat: { lastEventAt, tps, tpsSplit } };
}

function viewOf(hostId: string, a: HeldAgent, expected?: Expected[]): AgentView {
  return { ...layAgent(a, expected), hostId, key: agentKey(hostId, a.id) };
}

/** Replaces what is expected of an agent, less what its host says already, and shows it and its open session accordingly. */
function expectNow(tx: Tx, d: CoreState, key: string, expected: Expected[]): void {
  const { hostId, agentId } = parseAgentKey(key);
  const said = d.hosts[hostId]?.state.agents.find((a) => a.id === agentId);
  const sess = d.sessions[key];
  const left = stillExpected(expected, said, sess?.said);
  d.expected = tx.own(d.expected);
  if (left.length > 0 && said) d.expected[key] = left;
  else delete d.expected[key];
  if (!said) return;
  d.agents = tx.own(d.agents);
  d.agents[key] = viewOf(hostId, said, d.expected[key]);
  if (!sess) return;
  const next = tx.own(sess);
  next.meta = layMeta(sess.said, d.expected[key]);
  d.sessions = tx.own(d.sessions);
  d.sessions[key] = next;
}

function replaceHost(
  tx: Tx,
  d: CoreState,
  hostId: string,
  state: HostState,
  rev: number | null,
  effects: Effect[],
  now: number,
): void {
  d.hosts = tx.own(d.hosts);
  const before = d.hosts[hostId]?.state;
  const pruned = newlyPruned(before?.info.pruned, state.info.pruned);
  d.agents = tx.own(d.agents);
  d.beats = tx.own(d.beats);
  const agents = state.agents.map((a) => {
    const key = agentKey(hostId, a.id);
    const { agent, beat } = apart(a, before?.agents.find((x) => x.id === a.id));
    d.beats[key] = share(d.beats[key], beat);
    return agent;
  });
  d.hosts[hostId] = { rev, state: { ...state, agents } };
  const prefix = `${hostId}::`;
  const keep = new Set<string>();
  let lanesChanged = false;
  for (const a of agents) {
    const key = agentKey(hostId, a.id);
    keep.add(key);
    const old = d.agents[key];
    const expected = d.expected[key];
    if (old && !expected && before?.agents.includes(a)) continue;
    if (!old || old.column !== a.column) lanesChanged = true;
    relinkIfLive(tx, d, hostId, old, a, effects);
    if (expected) expectNow(tx, d, key, expected);
    else d.agents[key] = viewOf(hostId, a);
    agentSeen(tx, d, hostId, a, now);
  }
  for (const key of Object.keys(d.agents)) {
    const old = d.agents[key];
    if (old && key.startsWith(prefix) && !keep.has(key)) {
      delete d.agents[key];
      delete d.beats[key];
      if (key in d.expected) expectNow(tx, d, key, []);
      agentGone(tx, d, old, now);
      lanesChanged = true;
    }
  }
  dropPruned(tx, d, hostId, pruned);
  if (lanesChanged) effects.push({ kind: "lanes", hostId });
}

/**
 * An open session that failed or ended (tf-hostd restarted before it rejoined the room, omp moved to another session)
 * opens again once the agent's link is live, or serves another session. It loads from this change on, so what shows
 * never says that an agent which is back has ended. So does one opened while its agent had ended or was parked: its
 * rows stay on show meanwhile, but nothing kept them current.
 */
function relinkIfLive(tx: Tx, d: CoreState, hostId: string, old: AgentView | undefined, next: HeldAgent, effects: Effect[]): void {
  if (next.omp?.link !== "live" || (old?.omp?.link === "live" && old.omp.sessionId === next.omp.sessionId)) return;
  const key = agentKey(hostId, next.id);
  const sess = d.sessions[key];
  if (!sess || sess.status === "loading") return;
  if (sess.status === "live") {
    if (!old || old.omp?.link === "live") return;
  } else {
    d.sessions = tx.own(d.sessions);
    d.sessions[key] = { ...sess, status: "loading", error: undefined };
  }
  effects.push({ kind: "relink", hostId, agentId: next.id });
}

/** The same for an end that comes after the board already named the agent's next session. */
function relinkIfMoved(s: CoreState, hostId: string, agentId: string, effects: Effect[]): void {
  const key = agentKey(hostId, agentId);
  const omp = s.agents[key]?.omp;
  const ended = s.sessions[key]?.meta?.sessionId;
  if (omp?.link === "live" && omp.sessionId !== undefined && ended !== undefined && omp.sessionId !== ended) effects.push({ kind: "relink", hostId, agentId });
}

function upsertById<T extends { id: string }>(list: T[], id: string, value: T | null): T[] {
  const i = list.findIndex((x) => x.id === id);
  if (value === null) return i < 0 ? list : list.filter((_, j) => j !== i);
  if (i < 0) return [...list, value];
  const next = list.slice();
  next[i] = value;
  return next;
}

function applyPatch(tx: Tx, d: CoreState, hostId: string, rev: number, ops: StatePatch[], effects: Effect[], now: number): void {
  d.hosts = tx.own(d.hosts);
  const prevEntry = d.hosts[hostId];
  if (!prevEntry) return;
  const entry = tx.own(prevEntry);
  d.hosts[hostId] = entry;
  entry.rev = rev;
  /** The host's state to change: a patch that only moves beats never asks for it, and the state stays the same object. */
  const own = () => (entry.state = tx.own(entry.state));
  for (const op of ops) {
    switch (op.op) {
      case "info":
        dropPruned(tx, d, hostId, newlyPruned(entry.state.info.pruned, op.info.pruned));
        own().info = op.info;
        break;
      case "health":
        own().health = op.health;
        break;
      case "usage":
        own().usage = op.usage;
        break;
      case "workspace":
        own().workspaces = upsertById(entry.state.workspaces, op.id, op.value);
        break;
      case "agent": {
        const key = agentKey(hostId, op.id);
        const old = d.agents[key];
        d.beats = tx.own(d.beats);
        if (op.value === null) {
          own().agents = upsertById(entry.state.agents, op.id, null);
          delete d.beats[key];
          if (old) {
            d.agents = tx.own(d.agents);
            delete d.agents[key];
            if (key in d.expected) expectNow(tx, d, key, []);
            agentGone(tx, d, old, now);
            effects.push({ kind: "lanes", hostId });
          }
          break;
        }
        const before = entry.state.agents.find((a) => a.id === op.id);
        const { agent, beat } = apart(op.value, before);
        d.beats[key] = share(d.beats[key], beat);
        if (agent === before) break;
        own().agents = upsertById(entry.state.agents, op.id, agent);
        d.agents = tx.own(d.agents);
        if (!old || old.column !== agent.column) effects.push({ kind: "lanes", hostId });
        relinkIfLive(tx, d, hostId, old, agent, effects);
        const expected = d.expected[key];
        if (expected) expectNow(tx, d, key, expected);
        else d.agents[key] = viewOf(hostId, agent);
        agentSeen(tx, d, hostId, agent, now);
        break;
      }
    }
  }
}

function applySession(
  tx: Tx,
  draft: () => CoreState,
  hostId: string,
  agentId: string,
  ev: SessionEvent,
): void {
  const key = agentKey(hostId, agentId);
  const d0 = draft();
  const cur = d0.sessions[key];
  if (ev.k === "reset") {
    // Every reconnect resets the open sessions, mostly to what they show already: unchanged rows keep
    // their identity (nothing re-renders), and the older pages the reader loaded stay above them.
    const sessionId = ev.snapshot.meta.sessionId;
    const same = cur && sessionId !== undefined && cur.meta?.sessionId === sessionId ? cur : undefined;
    const first = ev.snapshot.items[0]?.id;
    const olderCount = same && ev.snapshot.hasMore && first !== undefined ? Math.max(0, same.itemIds.indexOf(first)) : 0;
    const items: Record<string, TranscriptItem> = {};
    const itemIds: string[] = [];
    for (const id of same?.itemIds.slice(0, olderCount) ?? []) {
      const item = same?.items[id];
      if (!item) continue;
      items[id] = item;
      itemIds.push(id);
    }
    for (const item of ev.snapshot.items) {
      if (!(item.id in items)) itemIds.push(item.id);
      const old = same?.items[item.id];
      items[item.id] = old && JSON.stringify(old) === JSON.stringify(item) ? old : item;
    }
    d0.sessions = tx.own(d0.sessions);
    d0.sessions[key] = tx.fresh<SessionEntry>({
      status: "live",
      meta: layMeta(ev.snapshot.meta, d0.expected[key]),
      said: ev.snapshot.meta,
      itemIds,
      items,
      ...(ev.snapshot.cached && { cached: true }),
      ui: ev.snapshot.ui ?? null,
      hasMore: same && olderCount > 0 ? same.hasMore : ev.snapshot.hasMore,
      cursor: same && olderCount > 0 ? same.cursor : ev.snapshot.cursor,
      // Side conversations belong to one omp session: a rotation (/new, /resume, /fork) drops them.
      btw: cur && cur.meta?.sessionId === ev.snapshot.meta.sessionId ? cur.btw : {},
    });
    return;
  }
  // Events for sessions we don't track (not opened, or already dropped) are ignored.
  if (!cur) return;
  d0.sessions = tx.own(d0.sessions);
  const sess = tx.own(cur);
  d0.sessions[key] = sess;
  switch (ev.k) {
    case "upsert": {
      const exists = ev.item.id in sess.items;
      sess.items = tx.own(sess.items);
      sess.items[ev.item.id] = ev.item;
      if (!exists) {
        sess.itemIds = tx.own(sess.itemIds);
        sess.itemIds.push(ev.item.id);
      }
      break;
    }
    case "append": {
      const item = sess.items[ev.id];
      if (!item) break;
      sess.items = tx.own(sess.items);
      const next = tx.own(item) as TranscriptItem & { text?: string; output?: string };
      if (ev.field === "text" && "text" in next) next.text = (next.text ?? "") + ev.text;
      else if (ev.field === "output" && next.kind === "tool") next.output = (next.output ?? "") + ev.text;
      sess.items[ev.id] = next;
      break;
    }
    case "remove": {
      if (!(ev.id in sess.items)) break;
      sess.items = tx.own(sess.items);
      delete sess.items[ev.id];
      sess.itemIds = sess.itemIds.filter((id) => id !== ev.id);
      break;
    }
    case "meta":
      // tf-hostd ≥ 0.5.1 sends the session tree only when it changed: keep the one we have.
      sess.said = ev.meta.tree === undefined && sess.said?.tree ? { ...ev.meta, tree: sess.said.tree } : ev.meta;
      if (d0.expected[key]) expectNow(tx, d0, key, d0.expected[key]);
      else sess.meta = sess.said;
      break;
    case "ui":
      sess.ui = ev.request;
      break;
    case "btw": {
      sess.btw = tx.own(sess.btw);
      const turns = [...(sess.btw[ev.btwId]?.turns ?? [])];
      const i = ev.turn ?? 0; // hosts before follow-ups send no turn
      while (turns.length <= i) turns.push(undefined);
      const prev = turns[i];
      // A finished turn stays finished: hostd's question announcement may trail the answer.
      turns[i] = { question: ev.question ?? prev?.question, text: (prev?.text ?? "") + ev.text, done: ev.done || prev?.done === true };
      sess.btw[ev.btwId] = { turns };
      break;
    }
    case "ended":
      sess.status = "ended";
      sess.endedReason = ev.reason;
      break;
  }
}
