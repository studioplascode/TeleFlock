import type { Agent, FreshOmp, NewDefault } from "@/core/gen";
import { modelName } from "@/core/refusal";

/**
 * What sending to an idle agent does before it takes the message; a busy one takes it the normal way:
 *  - a restart onto a newer omp (`OmpInfo.fresh`, hosts ≥ 0.10.0, architecture §3.9): tf-hostd puts it
 *    on the card of an agent it launched that runs an older omp or TeleFlock bridge than the host has;
 *  - a move onto omp's new default model (`OmpInfo.newDefault`, hosts ≥ 0.10.1, §3.25): the agent was
 *    launched without a model and none was picked for it since. A restart brings that along
 *    (`FreshOmp.newDefault`).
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

/** `Opus 5.5 → 5.6 (new default)`, with `thinking max → high` when that changes too (or alone). */
export function defaultChange(n: NewDefault): string {
  const out: string[] = [];
  if (n.from.provider !== n.to.provider || n.from.id !== n.to.id) {
    const from = modelName(n.from).split(" ");
    const to = modelName(n.to).split(" ");
    // One family names itself once: "Opus 5.5 → 5.6".
    let same = 0;
    while (same < Math.min(from.length, to.length) - 1 && from[same] === to[same]) same++;
    out.push(`${from.join(" ")} → ${to.slice(same).join(" ")}`);
  }
  if (n.thinkingTo) out.push(n.thinkingFrom ? `thinking ${n.thinkingFrom} → ${n.thinkingTo}` : `thinking ${n.thinkingTo}`);
  return `${out.join(", ")} (new default)`;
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
  /** The restart runs now (else: sending starts one, or moves it onto the new default). */
  restarting: boolean;
  text: string;
}

/** What the composer says about what sending does first, if anything. */
export function freshNote(a: Agent | undefined): FreshNote | null {
  const o = a?.omp;
  if (!a || !o || a.parked) return null;
  const f = o.fresh;
  if (f?.restartingSince !== undefined) return { restarting: true, text: `Restarting onto ${freshOnto(f)}${f.newDefault ? ` on ${modelName(f.newDefault.to)}` : ""}…` };
  if (!idleForRestart(a)) return null;
  if (f) {
    const brings = [freshChanges(f) || freshOnto(f)];
    if (f.newDefault) brings.push(defaultChange(f.newDefault));
    return { restarting: false, text: `${brings.join(", ")}: sending restarts it first` };
  }
  return o.newDefault ? { restarting: false, text: `${defaultChange(o.newDefault)}: sending switches it first` } : null;
}
