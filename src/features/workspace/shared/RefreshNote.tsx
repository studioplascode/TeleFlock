import { motion } from "motion/react";
import { RotateCw, TriangleAlert } from "lucide-react";
import { cn, formatAge, Shimmer, useNow } from "@/design";
import type { HostQuery } from "./useHostQuery";

/** An answer is news again after this long: older ones say when they are from. */
const FRESH_MS = 60_000;

/**
 * Beside what a view shows from an earlier answer (`useHostQuery` with `keep`): that the host is asked again and how old
 * this is, or that it couldn't be refreshed, with Retry. Nothing when the host answers within a moment. `polled`: the
 * view asks again by itself every while, so one more request is no news until what it shows has got old.
 */
export function RefreshNote({ query, polled = false, className }: { query: HostQuery<unknown>; polled?: boolean; className?: string }) {
  const { at, error, loading, reload, waiting } = query;
  const now = useNow(at !== undefined && (loading || error) ? 10_000 : null);
  if (at === undefined || (!loading && !error)) return null;
  const from = now - at < FRESH_MS ? undefined : formatAge(now - at);
  if (polled && !error && !from) return null;
  if (error) {
    return (
      <span role="status" className={cn("flex min-w-0 items-center gap-1.5 text-2xs font-semibold text-warn", className)} title={[error.message, error.hint].filter(Boolean).join(" · ")}>
        <TriangleAlert className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">
          {waiting ? "Refreshes once the host is connected" : "Couldn't refresh"}
          {from && ` · this is from ${from}`}
        </span>
        {!waiting && (
          <button type="button" onClick={reload} className="relative flex shrink-0 touch-hit-tight items-center gap-1 rounded-xs font-bold text-ink-2 focus-ring hover:text-ink">
            <RotateCw className="size-3" aria-hidden />
            Retry
          </button>
        )}
      </span>
    );
  }
  return (
    <motion.span role="status" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.3, duration: 0.2 }} className={cn("min-w-0 truncate text-2xs font-semibold text-mute", className)}>
      <Shimmer>{from ? `From ${from} · refreshing…` : "Refreshing…"}</Shimmer>
    </motion.span>
  );
}
