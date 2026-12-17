import type { ReactNode } from "react";
import type { Subagent, SubagentStatus } from "@/core/gen";
import { cn, Elapsed, formatElapsed, formatUsd, Shimmer, type Status, StatusOrb } from "@/design";
import { SubagentMeters } from "./SubagentMeters";
import { outcomeOf, rollupParts, type SubagentTally } from "./grouping";

/** `parked` (omp's idle park, only from older hostds and caches) is a finished agent: green like done, not its own colour. */
export const SUB_STATUS: Record<SubagentStatus, Status> = { running: "running", done: "done", failed: "error", aborted: "idle", parked: "done" };
export const SUB_LABEL: Record<SubagentStatus, string> = { running: "Running", done: "Done", failed: "Failed", aborted: "Stopped", parked: "Done" };

/**
 * One subagent: orb, name, live line, completion estimate + context, timer. Click opens its transcript + controls.
 * `label`: the name shown in its parent's branch (the full name stays its tooltip); `note`: a hint after the name.
 * Its height holds while it runs: whole-pixel lines, the live line and the meters keeping their room
 * while omp sends none (between the subagent's calls, before its first estimate), the meters on one
 * line. A card that grew and shrank with them moved the transcript under the reader. The lines are one
 * line-height tall (`1lh`, 18 px) rather than 18 px: Android's text zoom grows the line height, not a box.
 */
export function SubagentCard({ sub, onOpen, dense = false, label, note }: { sub: Subagent; onOpen?: () => void; dense?: boolean; label?: string; note?: ReactNode }) {
  const running = sub.status === "running";
  const outcome = outcomeOf(sub.status);
  return (
    <button
      type="button"
      onClick={onOpen}
      data-status={SUB_STATUS[sub.status]}
      className={cn(
        "group/sub focus-ring pressable relative flex w-full min-w-0 items-start gap-2.5 overflow-hidden rounded-lg text-left",
        dense ? "px-2 py-1.5 hover:bg-ink/[0.04]" : "bg-ink/[0.025] px-3 py-2 shadow-hairline hover:bg-ink/[0.05] max-md:px-2.5 max-md:py-1.5",
      )}
    >
      {running && <span className="tf-loop live-gradient absolute inset-x-0 top-0 h-[1.5px] opacity-80" aria-hidden />}
      <StatusOrb status={SUB_STATUS[sub.status]} activity={running ? "busy" : "silent"} size={8} className="mt-[5px]" label={SUB_LABEL[sub.status]} />
      <span className="min-w-0 flex-1">
        <span className="flex h-[1lh] min-w-0 items-baseline gap-2 leading-[18px]">
          <b className="max-w-full shrink-0 truncate text-[12.5px] font-extrabold text-ink" title={label !== undefined && label !== sub.name ? sub.name : undefined}>
            {label ?? sub.name}
          </b>
          {note && <span className="min-w-0 truncate text-2xs font-semibold text-mute">{note}</span>}
          {!dense && sub.description && <span className="min-w-0 truncate text-xs text-mute">{sub.description}</span>}
        </span>
        {(running || sub.line) && (
          <span className="mt-0.5 block h-[1lh] truncate font-mono text-[11px] leading-[18px] text-mute">{sub.line && (running ? <Shimmer>{sub.line}</Shimmer> : sub.line)}</span>
        )}
        {running && sub.completionPct == null && !sub.context ? (
          <span className="mt-1 block h-[1lh] leading-[18px]" aria-hidden />
        ) : (
          // One line of fixed height: a meter that doesn't fit wraps onto the hidden second line whole (the
          // context first), never cut mid-word or pushed past the card.
          <SubagentMeters sub={sub} className="mt-1 flex h-[1lh] flex-wrap gap-y-[1lh] overflow-hidden leading-[18px]" />
        )}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-2xs leading-4 font-bold tabular">
        <span className={cn(outcome === "done" ? "text-done" : outcome === "failed" ? "text-error" : "text-mute")}>
          {outcome === "done" && "✓ "}
          {outcome === "failed" && "✗ "}
          {sub.startedAt ? running ? <Elapsed since={sub.startedAt} /> : formatElapsed((sub.endedAt ?? sub.startedAt) - sub.startedAt) : SUB_LABEL[sub.status]}
        </span>
        {!dense && (sub.costUsd != null || sub.toolCount != null) && (
          <span className="text-mute-2">
            {sub.toolCount != null && `${sub.toolCount} tools`}
            {sub.toolCount != null && sub.costUsd != null && " · "}
            {sub.costUsd != null && formatUsd(sub.costUsd)}
          </span>
        )}
      </span>
    </button>
  );
}

/** A branch's roll-up line, "3 subagents · 2 running · 1 failed", the counts that need a look tinted. */
export function RollupText({ tally, className }: { tally: SubagentTally; className?: string }) {
  return (
    <span className={cn("tabular", className)}>
      {rollupParts(tally).map((p, i) => (
        <span key={p.text} className={p.tone === "running" ? "text-accent-hi" : p.tone === "failed" ? "text-error" : undefined}>
          {i > 0 && " · "}
          {p.text}
        </span>
      ))}
    </span>
  );
}
