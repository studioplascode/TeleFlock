import { Brain } from "lucide-react";
import type { ThinkingItem } from "@/core/gen";
import { cn, formatElapsed, Shimmer, useNow } from "@/design";

/** The chip of a thought: its row's, and what stands in for the row while the model thinks unseen. */
export const thoughtChip = (live: boolean) =>
  cn("inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-semibold shadow-hairline", live ? "bg-accent/10 text-accent-ink" : "bg-ink/[0.04] text-mute hover:text-ink");

/**
 * Since when the thought streaming in `item` is thought. A host before 0.10.2 doesn't say (`ThinkingItem.since`): the
 * first part of a reply (its id ends in `.0`) began with the request, which the row is dated by; of a later part
 * nobody knows.
 */
export function thoughtSince(item: ThinkingItem): number | undefined {
  return item.since ?? (item.id.endsWith(".0") ? item.at : undefined);
}

/** "Thought for 23s", or "Thought" where nobody knows how long, or it was over before a second had passed. */
export function thoughtFor(item: ThinkingItem): string {
  const s = Math.round((item.durationMs ?? 0) / 1000);
  return s > 0 ? `Thought for ${formatElapsed(s * 1000)}` : "Thought";
}

/** "Thinking · 23s", counting since `since`; without it nobody can say for how long. */
export function ThinkingNow({ since }: { since: number | undefined }) {
  const now = useNow(since === undefined ? null : 1000);
  return (
    <>
      <Brain className="tf-loop size-3 shrink-0 animate-breathe [--tf-breath:1.2s]" />
      <Shimmer className="shrink-0">
        {since !== undefined && now - since >= 1000 ? (
          <>
            {/* Its seconds are no news to a screen reader. */}
            Thinking · <time aria-live="off" className="tabular">{formatElapsed(now - since)}</time>
          </>
        ) : (
          "Thinking…"
        )}
      </Shimmer>
    </>
  );
}
