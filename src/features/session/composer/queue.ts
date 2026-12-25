import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { type CoreState, useCore } from "@/core";
import type { QueueInfo } from "@/core/gen";
import type { PendingImage } from "../api";

export type QueueKind = "steer" | "follow";
/** A chip's kind: a steer or a follow-up, or a message tf-hostd sends once the session's MCP reload ran (`QueueInfo.afterReload`). */
export type ChipKind = QueueKind | "afterReload";

/**
 * Where a message this client sent stands: `waiting` to go (behind an earlier one, or until the host can be reached),
 * asked of the host and unanswered (`sending`), taken by it (`sent`), or `failed`, when the user decides.
 */
export type SendState = "waiting" | "sending" | "sent" | "failed";

/**
 * A message this client sent, from the key press on (`outbox.ts` delivers it). It shows at once: into a working agent as
 * a chip of the "Queued" strip (`steer`, `follow`), else as a message at the end of the transcript (`turn`). It goes when
 * the host's queue lists it (its chip takes over) or its user row lands in the transcript. A landed one stays, unseen,
 * while the host still lists its text: the host's queue can lag the transcript, and a message that reached the agent must
 * not stand in the strip meanwhile.
 */
export interface PendingSend {
  /** Also the prompt's `sendId`: the host delivers it once, however often it is asked. */
  id: string;
  text: string;
  images: PendingImage[];
  kind: QueueKind | "turn";
  /** Client clock (ms) when the user sent it. */
  at: number;
  /** Ids of the user rows with this text at send time: any other such row is its echo. */
  before: string[];
  state: SendState;
  /** The host was asked to deliver it, and did not refuse: a user row with its text is its own, whatever became of the answer. */
  asked?: boolean;
  /** When the host took it (`sent`). */
  sentAt?: number;
  /** Why it `failed`. */
  error?: { title: string; hint?: string };
  /** The host's queue listed it: once it no longer does, it was delivered or pulled back. */
  seen: boolean;
  /** Id of its user row once that landed: it hides one host listing of its text from then on. */
  landed?: string;
}

/** One chip of the "Queued" strip. `id` is stable (kind + text + occurrence) so a pending chip
 * hands over to the host's chip for the same message without re-animating. */
export interface QueueChip {
  id: string;
  text: string;
  kind: ChipKind;
  /** Not listed by the host (yet): this client's own message. */
  own?: PendingSend;
}

/** Taken by the host, but neither listed nor landed, with nothing left to deliver it: it reached the agent in another form. */
export const IDLE_GRACE_MS = 6_000;
/** Safety net for a message the host took and neither its queue nor the transcript ever resolves. */
export const MAX_PENDING_MS = 10 * 60_000;

/** Comparison key: omp's queue chips flatten line breaks (` ↵ `), so whitespace and `↵` don't count. */
export function queueKey(text: string): string {
  return text
    .split(/[\s↵]+/)
    .filter(Boolean)
    .join(" ");
}

export interface UserRow {
  id: string;
  text: string;
}

/** What `reconcileQueue` makes of the host's queue and this client's messages. */
export interface Reconciled {
  chips: QueueChip[];
  /** The messages to show at the end of the transcript. */
  turns: PendingSend[];
  /** The messages not resolved yet. */
  keep: PendingSend[];
}

/**
 * Merges the host's queue with this client's messages and decides which of those are resolved: listed by the host
 * (`seen`, hidden behind the host's chip), gone from the host's queue after being listed, stale (taken by the host, and
 * nothing of it since), or landed (a new user row with its text). A landed one hides one host listing of its text for as
 * long as the host has one: the host's queue (omp's, read by the bridge, and the prompts hostd listed itself) can lag the
 * transcript, and a chip of a message that already reached the agent could not be pulled back. Delivered messages leave
 * with their rows, together when they land together. What the host hasn't taken yet stays, whatever its age. The messages
 * tf-hostd holds for the session's MCP reload come last: they go after everything else.
 */
export function reconcileQueue(
  pending: readonly PendingSend[],
  host: QueueInfo | undefined,
  rows: readonly UserRow[],
  working: boolean,
  now: number,
): Reconciled {
  const hostLeft = new Map<string, number>();
  for (const t of [...(host?.steering ?? []), ...(host?.followUp ?? [])]) hostLeft.set(queueKey(t), (hostLeft.get(queueKey(t)) ?? 0) + 1);
  /** Claims one host listing of `key`; whether there was one left. */
  const claim = (key: string): boolean => {
    const n = hostLeft.get(key) ?? 0;
    if (n > 0) hostLeft.set(key, n - 1);
    return n > 0;
  };
  // Rows the messages that landed earlier stand for.
  const used = new Set(pending.flatMap((p) => (p.landed === undefined ? [] : [p.landed])));
  const next: (PendingSend | undefined)[] = [];
  const shown: PendingSend[] = [];
  const landed: number[] = [];
  for (const [i, p] of pending.entries()) {
    const key = queueKey(p.text);
    // The host never took it on: a row or a listing with its text is another message's.
    if (!p.asked) {
      next.push(p);
      shown.push(p);
      continue;
    }
    const row = p.landed === undefined ? rows.find((r) => !used.has(r.id) && !p.before.includes(r.id) && queueKey(r.text) === key) : undefined;
    if (row) used.add(row.id);
    if (p.landed !== undefined || row) {
      landed.push(i);
      next.push(row ? { ...p, landed: row.id } : p);
      continue;
    }
    if (claim(key)) {
      next.push(p.seen ? p : { ...p, seen: true });
      continue;
    }
    const age = p.state === "sent" ? now - (p.sentAt ?? p.at) : 0;
    if (p.seen || age > MAX_PENDING_MS || ((p.kind === "turn" || !working) && age > IDLE_GRACE_MS)) {
      next.push(undefined);
      continue;
    }
    next.push(p);
    shown.push(p);
  }
  // After the messages still queued took theirs: a landed one hides a listing of its text that is
  // left, else it is done.
  const hidden = new Map<string, number>();
  for (const i of landed) {
    const key = queueKey(pending[i]!.text);
    if (claim(key)) hidden.set(key, (hidden.get(key) ?? 0) + 1);
    else next[i] = undefined;
  }
  const occurrences = new Map<string, number>();
  const chip = (text: string, kind: ChipKind, own?: PendingSend): QueueChip => {
    const base = `${kind}:${queueKey(text)}`;
    const n = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, n);
    return { id: `${base}#${n}`, text, kind, own };
  };
  /** The host's listings of one kind, less the oldest ones landed messages hide. */
  const listed = (texts: readonly string[], kind: QueueKind): QueueChip[] =>
    texts
      .filter((t) => {
        const key = queueKey(t);
        const n = hidden.get(key) ?? 0;
        if (n > 0) hidden.set(key, n - 1);
        return n === 0;
      })
      .map((t) => chip(t, kind));
  const chips = [
    ...listed(host?.steering ?? [], "steer"),
    ...shown.filter((p) => p.kind === "steer").map((p) => chip(p.text, "steer", p)),
    ...listed(host?.followUp ?? [], "follow"),
    ...shown.filter((p) => p.kind === "follow").map((p) => chip(p.text, "follow", p)),
    ...(host?.afterReload ?? []).map((t) => chip(t, "afterReload")),
  ];
  return { chips, turns: shown.filter((p) => p.kind === "turn"), keep: next.filter((p): p is PendingSend => p !== undefined) };
}

/** The messages this client sent and that aren't resolved yet, per agent key, oldest first. Written by `outbox.ts` only. */
export const useOutbox = create<{ byAgent: Record<string, PendingSend[]> }>()(() => ({ byAgent: {} }));

const NO_SENDS: PendingSend[] = [];
/** Rows looked through for a message's own: it lands at the end. */
const RECENT_ROWS = 400;

/**
 * The newest user rows of the agent's open session whose text one of `sends` has, oldest first, as `id\0text` (strings,
 * so a shallow compare of the list stays cheap).
 */
function echoRows(s: CoreState, agentKey: string, sends: readonly PendingSend[]): string[] {
  const e = s.sessions[agentKey];
  if (!e || sends.length === 0) return [];
  const keys = new Set(sends.map((p) => queueKey(p.text)));
  const out: string[] = [];
  for (const id of e.itemIds.slice(-RECENT_ROWS)) {
    const it = e.items[id];
    if (it?.kind === "user" && !it.synthetic && keys.has(queueKey(it.text))) out.push(`${id}\0${it.text}`);
  }
  return out;
}

const rowsOf = (echoes: readonly string[]): UserRow[] =>
  echoes.map((k) => {
    const i = k.indexOf("\0");
    return { id: k.slice(0, i), text: k.slice(i + 1) };
  });

/** Is a turn running in this agent, as far as its messages go? */
export function agentWorks(s: CoreState, agentKey: string): boolean {
  const a = s.agents[agentKey];
  return a?.column === "running" || a?.live.streaming === true || a?.live.tool != null;
}

/** `reconcileQueue` for one agent's messages as the store has it now. */
export function reconcileAgent(s: CoreState, agentKey: string, now: number): Reconciled {
  const sends = useOutbox.getState().byAgent[agentKey] ?? NO_SENDS;
  const host = s.sessions[agentKey]?.meta?.queue ?? s.agents[agentKey]?.omp?.queue;
  return reconcileQueue(sends, host, rowsOf(echoRows(s, agentKey, sends)), agentWorks(s, agentKey), now);
}

/**
 * What waits for one agent: the chips of its "Queued" strip (the host's queue plus this client's messages) and the
 * messages to show at the end of its transcript, reconciled in the render their rows land in.
 */
export function useQueue(agentKey: string): Reconciled {
  const sends = useOutbox((s) => s.byAgent[agentKey] ?? NO_SENDS);
  const host = useCore((s) => s.sessions[agentKey]?.meta?.queue ?? s.agents[agentKey]?.omp?.queue);
  const working = useCore((s) => agentWorks(s, agentKey));
  const echoes = useCore(useShallow((s) => echoRows(s, agentKey, sends)));
  return useMemo(() => reconcileQueue(sends, host, rowsOf(echoes), working, Date.now()), [sends, host, echoes, working]);
}

/** Ids of the loaded user rows with this text (the baseline a later echo is told apart from). */
export function userRowsWithText(s: CoreState, agentKey: string, text: string): string[] {
  const e = s.sessions[agentKey];
  if (!e) return [];
  const key = queueKey(text);
  return e.itemIds.filter((id) => {
    const it = e.items[id];
    return it?.kind === "user" && queueKey(it.text) === key;
  });
}
