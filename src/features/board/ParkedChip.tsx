import { MoonStar } from "lucide-react";
import { useAgent, useResuming } from "@/core";
import { cn, Shimmer, Tooltip } from "@/design";
import { MovedChip } from "@/features/move/MovedChip";
import { EndedChip } from "./EndedChip";

/**
 * Quiet "closed" chip of a parked agent: Mark done closed its pane (and worktree workspace); its
 * omp session stays on disk and resumes when you open its terminal, prompt it, or press Resume. An
 * ended card (its omp ended without anyone closing it) shows `EndedChip` instead, with its ticket.
 */
export function ParkedChip({ agentKey, className }: { agentKey: string; className?: string }) {
  const agent = useAgent(agentKey);
  const parked = agent?.parked;
  const resuming = useResuming(agentKey);
  if (parked?.moved) return <MovedChip agentKey={agentKey} moved={parked.moved} className={className} />;
  if (parked?.ended) return <EndedChip agentKey={agentKey} ended={parked.ended} ar={agent?.autoResume} className={className} />;
  return (
    <Tooltip content={resuming ? "Resuming the session in a new pane…" : "Pane closed when it was marked done · resumes when you need it"}>
      {/* shrinks to its icon on a full row (a phone's card line): its words are in the tooltip */}
      <span className={cn("inline-flex min-w-0 items-center gap-1 rounded-full bg-ink/6 px-1.5 py-px text-[9.5px] font-bold whitespace-nowrap text-mute-2", className)}>
        <MoonStar className="size-2.5 shrink-0" aria-hidden />
        {resuming ? <Shimmer className="truncate">resuming…</Shimmer> : <span className="truncate">closed</span>}
      </span>
    </Tooltip>
  );
}
