import type { QueueInfo, UndoPoint, UndoRan, UndoResult } from "@/core/gen";

/*
 * "Undo last message": an agent's newest message, taken back. When it is offered, and what the app
 * says about it (`./actions` does it).
 */

/** What {@link undoOffer} reads of an agent (an `AgentView` has it). */
export interface UndoFacts {
  parked?: unknown;
  omp?: { link: string; bridge?: boolean; undo?: UndoPoint; queue?: QueueInfo };
}

/**
 * The message Undo takes back: `message`, the newest one in the agent's conversation, or `queued`, one that has not
 * reached the agent yet (`held`: tf-hostd sends it after the session's MCP reload).
 */
export type UndoOffer = { kind: "message"; id: string; at: number } | { kind: "queued"; held: boolean };

/**
 * What Undo takes back for `a`, or nothing. The newest message counts, so one still in the queue comes before the ones
 * the agent has; `onItsWay`: this device just sent one the host does not list yet. A message in the conversation needs
 * the host's word that it can go (`OmpInfo.undo`; absent from older hosts and bridges).
 */
export function undoOffer(a: UndoFacts | undefined, onItsWay = false): UndoOffer | null {
  const omp = a?.omp;
  if (!omp || omp.link !== "live" || a.parked) return null;
  const queue = omp.queue;
  if (queue?.afterReload?.length) return { kind: "queued", held: true };
  if (onItsWay || queue?.steering.length || queue?.followUp.length) return omp.bridge ? { kind: "queued", held: false } : null;
  return omp.undo ? { kind: "message", id: omp.undo.id, at: omp.undo.at } : null;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function list(parts: readonly string[]): string {
  return parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** The question before a message goes whose agent did something since: taking it back leaves that as it is. */
export function confirmWords(name: string, ran: UndoRan | undefined): { title: string; body: string } {
  const did: string[] = [];
  if (ran?.commands) did.push(`ran ${count(ran.commands, "command")}`);
  if (ran?.files) did.push(`edited ${count(ran.files, "file")}`);
  if (ran?.subagents) did.push(`started ${count(ran.subagents, "subagent")}`);
  if (ran?.tools) did.push(`used other tools ${count(ran.tools, "time")}`);
  const stops = ran && ran.background + ran.subagents > 0 ? " What of it still runs stops." : "";
  return { title: "Undo your last message?", body: `${name} ${list(did) || "worked on it"} since. What that changed stays.${stops}` };
}

/** The toast once the host answered (`confirm` is asked about, never told). */
export function undoneToast(name: string, r: Pick<UndoResult, "outcome" | "resumed">): { title: string; description: string; status: "done" | "idle" } {
  if (r.outcome === "gone") return { title: "Already removed", description: `It is not in ${name}'s conversation any more.`, status: "idle" };
  return { title: "Message removed", description: r.resumed ? `${name} goes on without it.` : `${name} is back where it was.`, status: "done" };
}
