import { type CoreState, parseAgentKey, selectAgentKeys } from "@/core";
import type { Delivery } from "@/core/gen";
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
  return sendBlock(gate, "board") ?? null;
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
 * What a finished send may still do to the dialog, judged against the dialog as it is now (`now`)
 * rather than as it was when the send started (`sent`); its toast shows in every case.
 * - `elsewhere`: the dialog was opened again meanwhile, a new one with its own draft and picks: leave it alone.
 * - `done`: every agent got it and the box still holds what was sent: clear it and close.
 * - `retry`: some failed and the box still holds what was sent: stay open, untick the agents it reached.
 * - `keep`: the text changed while it was sending: stay open over the new text, showing who got the
 *   earlier one, picks as they are.
 */
export type SendSettle = "elsewhere" | "done" | "retry" | "keep";

export function settleSend(sent: SendState, now: SendState, failed: number): SendSettle {
  if (now.gen !== sent.gen) return "elsewhere";
  if (now.draft !== sent.draft) return "keep";
  return failed === 0 ? "done" : "retry";
}
