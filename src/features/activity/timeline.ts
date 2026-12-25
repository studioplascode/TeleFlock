import type { ActivityEvent, Notification } from "@/core/gen";

/**
 * Whether a live notification gets its own row in the Activity timeline: a notice of the host's own (no agent: herdr's
 * health, a test, idle shells it closed), which its activity feed has no entry for. One about an agent comes with its
 * activity entry, which stands for it.
 */
export function isTimelineNotice(n: Pick<Notification, "agentId">): boolean {
  return !n.agentId;
}

/**
 * Turns that finished on a host from `since` to `until`, by its loaded activity (`events`, newest first). Null when that
 * doesn't reach back to `since`; `whole`: the host has no older entries.
 */
export function finishedIn(events: readonly Pick<ActivityEvent, "kind" | "at">[], since: number, until: number, whole: boolean): number | null {
  const oldest = events.at(-1);
  if (!whole && (!oldest || oldest.at > since)) return null;
  return events.filter((ev) => ev.kind === "finished" && ev.at >= since && ev.at <= until).length;
}
