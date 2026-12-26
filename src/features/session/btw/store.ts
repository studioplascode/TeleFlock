/**
 * A session's side questions for the views that show them (the btw card, the header's chip, the phone's tab), and what can
 * be done with them: ask beside the agent's turn, send or edit the message an answer drafted for the agent.
 */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { agentKey as keyOf, core, drafts, getRoute, navigate, parseAgentKey, useBtw, useCore, useSession } from "@/core";
import type { BtwThread } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { toast } from "@/design";
import { errorText, hostCall } from "../api";
import { inLane, sendMessage } from "../composer/outbox";
import { queueKey, useOutbox, userRowsWithText } from "../composer/queue";
import { type BtwMarks, marksOf, sessionScope, useInspectorCards, visibleBtw } from "../inspector/cards";
import { composerDraftKey, useSessionUi } from "../state";
import { type BtwRow, btwRows, type Draft, forAgent, fromBtw, hasText, newDraft, type Said } from "./btw";

// ---------------------------------------------------------------- what was asked

interface History {
  sessionId?: string;
  threads: readonly BtwThread[];
  /** Why the last look at it failed. */
  error?: string;
}

/** omp's `/btw` history of each session as last read (asked here or in omp's terminal). */
const useHistories = create<Record<string, History | undefined>>()(() => ({}));

/** What is being read, per agent: a second view asking for the same waits for that. */
const reading = new Map<string, string>();

async function read(agentKey: string, sessionId: string | undefined, ended: number): Promise<void> {
  const what = `${sessionId}/${ended}`;
  if (reading.get(agentKey) === what) return;
  reading.set(agentKey, what);
  const { hostId, agentId } = parseAgentKey(agentKey);
  let next: History;
  try {
    next = { sessionId, threads: (await core.host(hostId).call("agent.btwHistory", { agentId })).threads };
  } catch (e) {
    const had = useHistories.getState()[agentKey];
    next = { sessionId, threads: had && had.sessionId === sessionId ? had.threads : [], error: errorText(e).title };
  }
  // A newer look is under way.
  if (reading.get(agentKey) !== what) return;
  reading.delete(agentKey);
  useHistories.setState({ [agentKey]: next });
}

const NO_THREADS: readonly BtwThread[] = [];

export interface SideQuestions {
  /** The session answers side questions. */
  enabled: boolean;
  /** Newest conversation first, without the ones the user dismissed. */
  rows: BtwRow[];
  /** omp answers one at a time, and is at one. */
  answering: boolean;
  /** Where the user's marks of this session are kept (`sessionScope`). */
  scope: string;
  marks: BtwMarks;
  error?: string;
}

/** The side questions of a session: omp's history, read again as each live answer ends (it says how), and what streams since. */
export function useSideQuestions(agentKey: string): SideQuestions {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const enabled = meta?.caps.btw ?? false;
  const sessionId = meta?.sessionId;
  const live = useBtw(agentKey);
  const ended = Object.values(live).reduce((n, e) => n + e.turns.filter((t) => t?.done).length, 0);
  useEffect(() => {
    if (enabled) void read(agentKey, sessionId, ended);
  }, [agentKey, enabled, sessionId, ended]);
  const held = useHistories((s) => s[agentKey]);
  const history = held?.sessionId === sessionId ? held : undefined;
  const threads = history?.threads ?? NO_THREADS;
  const all = useMemo(() => btwRows(threads, live), [threads, live]);
  // Dismissed side questions stay gone for this session on this device (also after a reload).
  const scope = sessionScope(hostId, agentId, sessionId);
  const marks = useInspectorCards((s) => marksOf(s.btw, scope));
  return { enabled, rows: visibleBtw(all, marks), answering: all.some((r) => r.turns.some((t) => !t.done)), scope, marks, error: history?.error };
}

/** What the agent has of the user's words since `from` (`hasText`): in its transcript, in omp's queue, in this app's outbox. */
function useSaid(agentKey: string, from: number): Said {
  // Replaced whenever a row comes or goes; what one of the user's messages says stays.
  const itemIds = useCore((s) => s.sessions[agentKey]?.itemIds);
  const queue = useCore((s) => s.sessions[agentKey]?.meta?.queue);
  const sends = useOutbox((s) => s.byAgent[agentKey]);
  const rows = useMemo(() => {
    const at = new Map<string, number>();
    const session = coreStore.getState().sessions[agentKey];
    const first = itemIds?.[0];
    if (!session || !itemIds || from === Number.POSITIVE_INFINITY) return { at, since: Number.POSITIVE_INFINITY };
    for (const id of itemIds) {
      const it = session.items[id];
      if (it?.kind !== "user" || it.at < from || (it.synthetic && !fromBtw(it))) continue;
      const key = queueKey(it.text);
      at.set(key, Math.max(it.at, at.get(key) ?? 0));
    }
    // The app's own copy of a session lacks its newest rows.
    if (session.cached || (session.status !== "live" && session.status !== "ended")) return { at, since: Number.POSITIVE_INFINITY };
    return { at, since: session.hasMore && first !== undefined ? (session.items[first]?.at ?? Number.POSITIVE_INFINITY) : 0 };
  }, [agentKey, itemIds, from]);
  return useMemo(() => {
    const waiting = (sends ?? []).filter((p) => p.state !== "failed").map((p) => p.text);
    return { ...rows, queued: new Set([...(queue?.steering ?? []), ...(queue?.followUp ?? []), ...waiting].map(queueKey)) };
  }, [rows, queue, sends]);
}

/** What the agent has of what `rows` hold for it. */
export function useSaidSince(agentKey: string, rows: readonly BtwRow[]): Said {
  let from = Number.POSITIVE_INFINITY;
  for (const row of rows) for (const t of row.turns) if (t.at !== undefined && forAgent(t)) from = Math.min(from, t.at);
  return useSaid(agentKey, from);
}

/** The newest message a side answer drafted that the user has neither sent nor seen. */
export function useNewDraft(agentKey: string): Draft | undefined {
  const { rows, marks } = useSideQuestions(agentKey);
  const said = useSaidSince(agentKey, rows);
  return newDraft(rows, said, marks.seen ?? 0, Date.now());
}

/** Shows the session's btw card at side conversation `btwId`: scrolls to it in the inspector, or opens the sheet it is in. */
export function showBtw(agentKey: string, btwId: string): void {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const scope = sessionScope(hostId, agentId, coreStore.getState().sessions[agentKey]?.meta?.sessionId);
  useInspectorCards.getState().markBtw(scope, "collapsed", [btwId], false);
  const ui = useSessionUi.getState();
  ui.setTab(agentKey, "btw", btwId);
  ui.setSheet(agentKey, true);
}

// ---------------------------------------------------------------- what an answer drafted for the agent

/** Drafts this device sent, from the tap until the transcript or omp's queue shows them. */
const useSending = create<Record<string, "sending" | "sent" | undefined>>()(() => ({}));
const SHOWS_WITHIN_MS = 15_000;

/** Where a draft stands: `ready` to be sent, on its way, with the agent, or `unknown` (an older host can't tell). */
export type DraftState = "ready" | "sending" | "sent" | "unknown";

export function useDraftState(agentKey: string, d: Draft | undefined, said: Said): DraftState {
  const mark = useSending((s) => (d ? s[`${agentKey}/${d.btwId}:${d.turn}`] : undefined));
  if (!d) return "unknown";
  const has = hasText(said, d.text, d);
  return has ? "sent" : (mark ?? (has === false ? "ready" : "unknown"));
}

/**
 * Sends the agent what a side answer drafted, once: as omp's own "Send as steer" (`agent.btwInject`), which steers a
 * running turn and starts one otherwise; where the host, the bridge or omp can't, as the user's message, the way an
 * older omp sends it itself.
 */
export async function sendDraft(agentKey: string, d: Draft): Promise<void> {
  const id = `${agentKey}/${d.btwId}:${d.turn}`;
  const onItsWay = (useOutbox.getState().byAgent[agentKey] ?? []).some((p) => p.state !== "failed" && queueKey(p.text) === queueKey(d.text));
  if (useSending.getState()[id] || onItsWay) return;
  if (!coreStore.getState().sessions[agentKey]?.meta?.caps.btwInject) {
    void sendMessage(agentKey, { text: d.text });
    return;
  }
  const { hostId, agentId } = parseAgentKey(agentKey);
  useSending.setState({ [id]: "sending" });
  // After the messages sent before it, as anything else the user sends.
  const res = await inLane(agentKey, () => hostCall(hostId, "agent.btwInject", { agentId, btwId: d.btwId, turn: d.turn }, { failure: "Not sent to the agent" }));
  useSending.setState({ [id]: res.ok ? "sent" : undefined });
  if (res.ok) setTimeout(() => useSending.setState({ [id]: undefined }), SHOWS_WITHIN_MS);
}

/** Puts `text` in the session's composer, before what is typed there, to be changed and sent; a second press adds nothing. */
export function editInComposer(agentKey: string, text: string): void {
  const key = composerDraftKey(agentKey);
  const typed = drafts.get(key);
  if (!typed.includes(text)) drafts.set(key, typed.trim() ? `${text}\n\n${typed}` : text);
  const ui = useSessionUi.getState();
  ui.setSheet(agentKey, false);
  ui.focusComposer(agentKey);
}

// ---------------------------------------------------------------- asked beside the agent's turn

/** An aside asked from here that waits for the answer before it. */
export interface WaitingAside {
  id: string;
  question: string;
  /** The turn it waits for: its own is a later one of that conversation. */
  btwId: string;
  turn: number;
  /** The user's messages with these words before it was asked: a new one is this question, handed to the agent. */
  before: readonly string[];
}

const useWaiting = create<Record<string, readonly WaitingAside[] | undefined>>()(() => ({}));
const NONE_WAITING: readonly WaitingAside[] = [];

export function dropAside(agentKey: string, id: string): void {
  useWaiting.setState((s) => ({ [agentKey]: s[agentKey]?.filter((w) => w.id !== id) }));
}

/** The asides that still wait: neither asked (a later turn of `rows`) nor with the agent (`said`). */
export function useWaitingAsides(agentKey: string, rows: readonly BtwRow[], said: Said): readonly WaitingAside[] {
  const waiting = useWaiting((s) => s[agentKey]) ?? NONE_WAITING;
  const left = useMemo(() => {
    if (waiting.length === 0) return waiting;
    const state = coreStore.getState();
    // Two asides with the same words are two turns.
    const taken = new Set<string>();
    return waiting.filter((w) => {
      const key = queueKey(w.question);
      const asked = rows.find((r) => r.id === w.btwId)?.turns.find((t) => t.turn > w.turn && !taken.has(`${w.btwId}:${t.turn}`) && queueKey(t.question ?? "") === key);
      if (asked) taken.add(`${w.btwId}:${asked.turn}`);
      return !asked && !said.queued.has(key) && !userRowsWithText(state, agentKey, w.question).some((id) => !w.before.includes(id));
    });
  }, [agentKey, waiting, rows, said]);
  useEffect(() => {
    if (left.length < waiting.length) useWaiting.setState({ [agentKey]: left });
  }, [agentKey, left, waiting]);
  return left;
}

/**
 * "Ask aside": the question is answered beside the agent's turn, and the btw card shows it. False: it wasn't asked (the
 * reason is told).
 */
export async function askAside(agentKey: string, question: string): Promise<boolean> {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const before = userRowsWithText(coreStore.getState(), agentKey, question);
  const res = await hostCall(hostId, "agent.btw", { agentId, question, aside: true }, { failure: "Not asked" });
  if (!res.ok) return false;
  const { btwId, turn, queued, toAgent } = res.value;
  if (toAgent) {
    toast({ title: "The agent just finished", description: "It got your question as a message.", status: "idle" });
    return true;
  }
  if (queued) useWaiting.setState((s) => ({ [agentKey]: [...(s[agentKey] ?? []), { id: crypto.randomUUID(), question, btwId, turn, before }] }));
  const route = getRoute();
  if (route.name === "agent" && keyOf(route.hostId, route.agentId) === agentKey) showBtw(agentKey, btwId);
  else {
    // A wall tile or a split has no inspector.
    const open = () => {
      navigate({ name: "agent", hostId, agentId });
      showBtw(agentKey, btwId);
    };
    toast({ title: "Asked aside", description: "The answer comes in the session's btw card.", status: "running", action: { label: "Open", onClick: open } });
  }
  return true;
}

