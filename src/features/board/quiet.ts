import type { AgentView } from "@/core";
import { retryOf } from "./retry";

/** A working agent that has said nothing for this long shows how long it has been silent (spec §4). */
export const QUIET_AFTER_MS = 90_000;

/**
 * Since when a working agent has said nothing (`lastEventAt`, its beat's), where something should be coming. Undefined
 * while its silence is expected: a tool runs (a build can take an hour), omp compacts the session, it waits for its
 * background jobs or subagents, or for a provider's limit to pass; and while omp can't see its provider's stream, so
 * nobody knows whether anything comes. A ping counts: some models think for minutes without a word.
 */
export function silentSince(agent: Pick<AgentView, "omp" | "autoResume" | "live"> | undefined, lastEventAt: number | undefined): number | undefined {
  const omp = agent?.omp;
  if (agent?.live.tool || omp?.compaction || omp?.jobs?.waiting || omp?.jobs?.running || omp?.subagents?.live || omp?.request?.untraced || retryOf(agent)) return undefined;
  return lastEventAt === undefined ? undefined : Math.max(lastEventAt, omp?.request?.lastPingAt ?? 0);
}
