import { type CoreState, parseAgentKey, selectAgentKeys } from "@/core";
import type { ApiError, Delivery } from "@/core/gen";
import { sendBlock } from "@/features/session/composer/sendBlock";

/*
 * "Queue a message for all running agents" (QueueAllDialog): who gets it, and why some can't.
 * The rules and their words are the session composer's (`sendBlock`), from what the board knows
 * without an open session: the host, its herdr, the agent's kind and its link to omp. An open
 * session's capabilities add what only they tell (a read-only link).
 */

/** The board filters that pick the recipients: a host id or `"all"`, and a repo (null: every repo). */
export interface QueueScope {
  hostId: string;
  repo: string | null;
}

/** Running agents in scope, in the Running lane's order (longest running first). */
export function runningKeys(s: CoreState, scope: QueueScope): string[] {
  return selectAgentKeys(s, { column: "running", hostId: scope.hostId, repo: scope.repo ?? undefined });
}

/**
 * Why the agent can't take the message now, in a few words for its row; null when it can. Also for
 * agents no longer running (their row stays while the dialog is open): one whose turn ended takes it
 * at once, one waiting on a question or closed meanwhile does not (a prompt would resume a closed one).
 */
export function queueBlock(s: CoreState, key: string): string | null {
  const a = s.agents[key];
  const hostId = a?.hostId ?? parseAgentKey(key).hostId;
  const gate = {
    agent: a,
    hostName: s.profiles.find((p) => p.id === hostId)?.name ?? hostId,
    phase: s.status[hostId]?.phase,
    herdr: s.hosts[hostId]?.state.info.herdrHealth,
    caps: s.sessions[key]?.meta?.caps,
    resuming: false,
  };
  return sendBlock(gate, "board")?.why ?? null;
}

/** The last message sent to an agent from the dialog. */
export interface QueueSend {
  /** The prompt's `sendId`: the host delivers it once, however often it is asked. */
  id: string;
  text: string;
  delivery: Delivery;
  state: "sending" | "sent" | "failed";
  /** Why it `failed`: the host's message and hint. */
  error?: string;
  /** No answer came: the host may have it all the same. */
  unsure?: boolean;
}

/** By agent. */
export type QueueSends = Readonly<Record<string, QueueSend>>;

/** `text` goes out to these agents. One whose host never answered is asked again under the same id, so it gets the message once. */
export function sendingTo(sends: QueueSends, keys: readonly string[], text: string, delivery: Delivery, newId: () => string): QueueSends {
  const next: Record<string, QueueSend> = { ...sends };
  for (const key of keys) {
    const last = next[key];
    const again = last?.unsure === true && last.text === text && last.delivery === delivery;
    next[key] = { id: again ? last.id : newId(), text, delivery, state: "sending" };
  }
  return next;
}

/** The rows once the send `id` of an agent is answered. Another message sent to it since then is still out. */
export function answeredBy(sends: QueueSends, key: string, id: string, failed?: ApiError): QueueSends {
  const send = sends[key];
  if (send?.id !== id) return sends;
  const { text, delivery } = send;
  if (!failed) return { ...sends, [key]: { id, text, delivery, state: "sent" } };
  const unsure = failed.code === "timeout" || failed.code === "not_connected" || failed.code === "io_error";
  return { ...sends, [key]: { id, text, delivery, state: "failed", error: [failed.message, failed.hint].filter(Boolean).join(" — "), unsure } };
}

/** The sends still out, which a dialog opened anew goes on showing. */
export function stillOut(sends: QueueSends): QueueSends {
  return Object.fromEntries(Object.entries(sends).filter(([, s]) => s.state === "sending"));
}

/** One agent's outcome after Send. */
export interface QueueResult {
  key: string;
  name: string;
  /** The host's message (and hint) when it failed; absent when it went through. */
  error?: string;
}

/**
 * The toast's title after Send: "Queued for 5 agents", "Queued for 3 of 5 agents" (the failed ones
 * listed under it), "Couldn't queue the message"; a steer says "Sent to …".
 */
export function queueSummary(results: readonly QueueResult[], delivery: Delivery): { title: string; failed: QueueResult[] } {
  const failed = results.filter((r) => r.error !== undefined);
  const ok = results.length - failed.length;
  const queued = delivery === "followUp";
  if (ok === 0) return { title: queued ? "Couldn't queue the message" : "Couldn't send the message", failed };
  const who = failed.length > 0 ? `${ok} of ${results.length} agents` : results.length === 1 ? (results[0]?.name ?? "1 agent") : `${results.length} agents`;
  return { title: `${queued ? "Queued for" : "Sent to"} ${who}`, failed };
}

/** The dialog as a send sees it: which opening it is (`gen`, bumped on every open) and its draft's text. */
export interface SendState {
  gen: number;
  draft: string;
}

/**
 * What an answer may still do to the dialog, judged against the dialog as it is now (`now`) rather than as it was
 * when the send started (`sent`). Its row and the toast tell the outcome in every case.
 * - `leave`: the dialog was opened again meanwhile, a new one with its own draft and picks, or the text changed: the
 *   picks and the text stay as they are.
 * - `untick`: the agent has what the box still holds, others don't yet: sending again leaves it out.
 * - `close`: every agent it went to has it: clear the box and close.
 */
export type SendSettle = "leave" | "untick" | "close";

export function settleSend(sent: SendState, now: SendState & { sends: QueueSends }): SendSettle {
  if (now.gen !== sent.gen || now.draft !== sent.draft) return "leave";
  const text = sent.draft.trim();
  return Object.values(now.sends).every((s) => s.text !== text || s.state === "sent") ? "close" : "untick";
}
