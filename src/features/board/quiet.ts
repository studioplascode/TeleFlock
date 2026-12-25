import type { Agent } from "@/core/gen";
import { retryOf } from "./retry";

/** A working agent that has said nothing for this long shows how long it has been silent (spec §4). */
export const QUIET_AFTER_MS = 90_000;

/**
 * Since when a working agent has said nothing, where something should be coming. Undefined while its silence is
 * expected: a tool runs (a build can take an hour), omp compacts the session, it waits for its background jobs or
 * subagents, or for a provider's limit to pass.
 */
export function silentSince(agent: Pick<Agent, "omp" | "autoResume" | "live"> | undefined): number | undefined {
  const omp = agent?.omp;
  if (agent?.live.tool || omp?.compaction || omp?.jobs?.waiting || omp?.jobs?.running || omp?.subagents?.live || retryOf(agent)) return undefined;
  return agent?.live.lastEventAt;
}
