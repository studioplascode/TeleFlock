import { useState } from "react";
import { parseAgentKey, useCore } from "@/core";
import type { CompactionRun } from "@/core/gen";
import { cn, Elapsed, Shimmer } from "@/design";
import { cancelCompaction } from "../compaction";
import { compactionIcon, compactionPill } from "./CompactionRow";
import { compactionWords, TRIGGER_WORDS } from "./compactionWords";

/** Asked to stop, omp went on this long: it can be asked again. */
const STOPS_WITHIN_MS = 15_000;

/**
 * omp compacts the session, however it came to that: for how long by now, and Cancel (omp's Esc) where that stops the
 * compaction alone. It stands where the transcript's "Compacted" row will, one line high like the working footer.
 */
export function CompactingLine({ agentKey, run }: { agentKey: string; run: CompactionRun }) {
  const online = useCore((s) => s.status[parseAgentKey(agentKey).hostId]?.phase === "online");
  /** The compaction (by when it began) being stopped from here. */
  const [stopping, setStopping] = useState<number>();
  const cancel = async () => {
    setStopping(run.since);
    const again = () => setStopping((since) => (since === run.since ? undefined : since));
    if (await cancelCompaction(agentKey)) setTimeout(again, STOPS_WITHIN_MS);
    else again();
  };
  const Icon = compactionIcon(run.mode);
  const trigger = run.trigger ? TRIGGER_WORDS[run.trigger]?.short : undefined;
  return (
    <div role="status" data-testid="compacting" className="flex h-8 items-center gap-2 pt-2">
      <span className="h-px flex-1 bg-gradient-to-r from-transparent to-review/40" />
      <span title={run.auto ? `omp makes room in its context by itself${trigger ? ` (${trigger})` : ""}` : undefined} className={cn(compactionPill, "shrink-0")}>
        <Icon className="tf-loop size-3 animate-breathe [--tf-breath:1.6s]" />
        <Shimmer>{stopping === run.since ? "Stopping…" : `${compactionWords(run.mode).running}…`}</Shimmer>
        {/* Its seconds are no news to a screen reader. */}
        <span aria-hidden>
          <Elapsed since={run.since} />
        </span>
      </span>
      {run.cancel && online && stopping !== run.since && (
        <button
          type="button"
          onClick={() => void cancel()}
          aria-label={run.mode === "handoff" ? "Cancel the handoff" : "Cancel the compaction"}
          className="pressable focus-ring relative touch-hit shrink-0 rounded-full px-2 py-1 text-[11.5px] font-bold text-ink-2 hover:bg-ink/6 hover:text-ink"
        >
          Cancel
        </button>
      )}
      <span className="h-px flex-1 bg-gradient-to-l from-transparent to-review/40" />
    </div>
  );
}
