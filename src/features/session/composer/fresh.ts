import type { Agent, FreshOmp } from "@/core/gen";

/**
 * A restart onto a newer omp (`OmpInfo.fresh`, hosts ≥ 0.10.0, architecture §3.9): tf-hostd puts on
 * the card of an agent it launched that runs an older omp or TeleFlock bridge than the host has, and
 * the next message sent to it while it is idle restarts it onto them first; a busy agent takes the
 * message the normal way.
 */

/** `omp 19.7.0`, `TeleFlock bridge 2.10.0`, or both: what a restart brings (the host's words). */
export function freshOnto(f: FreshOmp): string {
  if (f.ompTo && f.bridgeTo) return `omp ${f.ompTo} and TeleFlock bridge ${f.bridgeTo}`;
  if (f.ompTo) return `omp ${f.ompTo}`;
  if (f.bridgeTo) return `TeleFlock bridge ${f.bridgeTo}`;
  return "the host's omp";
}

/** `omp 19.5.1 → 19.7.0`, `TeleFlock bridge 2.9.1 → 2.10.0`, or both. */
export function freshChanges(f: FreshOmp): string {
  const out: string[] = [];
  if (f.ompFrom && f.ompTo) out.push(`omp ${f.ompFrom} → ${f.ompTo}`);
  if (f.bridgeFrom && f.bridgeTo) out.push(`TeleFlock bridge ${f.bridgeFrom} → ${f.bridgeTo}`);
  return out.join(", ");
}

/**
 * Idle the way tf-hostd asks before it restarts an agent: no turn, reply, tool, question,
 * subagents or background jobs that run, queued messages or retry wait.
 */
export function idleForRestart(a: Agent): boolean {
  const o = a.omp;
  if (!o || a.needs || (a.state !== "idle" && a.state !== "done")) return false;
  if (a.live.streaming || a.live.tool || o.turnStartedAt !== undefined) return false;
  if ((o.subagents?.live ?? 0) > 0 || (o.jobs?.running ?? 0) > 0 || o.retry) return false;
  return o.queue.steering.length === 0 && o.queue.followUp.length === 0;
}

export interface FreshNote {
  /** The restart runs now (else: sending starts one). */
  restarting: boolean;
  text: string;
}

/** What the composer says about a restart onto a newer omp, if anything. */
export function freshNote(a: Agent | undefined): FreshNote | null {
  const f = a?.omp?.fresh;
  if (!a || !f || a.parked) return null;
  if (f.restartingSince !== undefined) return { restarting: true, text: `Restarting onto ${freshOnto(f)}…` };
  if (!idleForRestart(a)) return null;
  return { restarting: false, text: `${freshChanges(f) || freshOnto(f)}: sending restarts it first` };
}
