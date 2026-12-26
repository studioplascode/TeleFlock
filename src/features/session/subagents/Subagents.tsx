import { type ReactNode, useState } from "react";
import type { Subagent, SubagentStatus } from "@/core/gen";
import { cn, Elapsed, formatElapsed, formatUsd, Shimmer, type Status, StatusOrb } from "@/design";
import { subagentEstimate } from "@/core/progress";
import { CompletionMeter, ContextMeter, SubagentMeters } from "./SubagentMeters";
import { outcomeOf, rollupParts, type SubagentTally } from "./grouping";

/** `parked` (omp's idle park, only from older hostds and caches) is a finished agent: green like done, not its own colour. */
export const SUB_STATUS: Record<SubagentStatus, Status> = { running: "running", done: "done", failed: "error", aborted: "idle", parked: "done" };
export const SUB_LABEL: Record<SubagentStatus, string> = { running: "Running", done: "Done", failed: "Failed", aborted: "Stopped", parked: "Done" };

/**
 * What the subagent does, and between two of its calls what it did last: hosts before 0.10.3 name nothing there, and a
 * line that comes and goes every few seconds reads as broken. Never empty while it runs.
 */
export function SubagentActivity({ sub, className }: { sub: Subagent; className?: string }) {
  const [last, setLast] = useState(sub.line);
  if (sub.line && sub.line !== last) setLast(sub.line);
  if (sub.status === "running") return <Shimmer className={className}>{sub.line || last || "Working…"}</Shimmer>;
  return sub.line ? <span className={className}>{sub.line}</span> : null;
}

/** "✓ 12:30": how long it ran, or runs by now. */
function SubagentTime({ sub }: { sub: Subagent }) {
  const outcome = outcomeOf(sub.status);
  return (
    <span className={cn(outcome === "done" ? "text-done" : outcome === "failed" ? "text-error" : "text-mute")}>
      {outcome === "done" && "✓ "}
      {outcome === "failed" && "✗ "}
      {sub.startedAt ? sub.status === "running" ? <Elapsed since={sub.startedAt} /> : formatElapsed((sub.endedAt ?? sub.startedAt) - sub.startedAt) : SUB_LABEL[sub.status]}
    </span>
  );
}

/**
 * One subagent in the Subagents panel: its name, estimate and timer, and under them what it does and its context. Click
 * opens its transcript + controls. `label`: the name shown in its parent's branch (the full name stays its tooltip);
 * `note`: a hint after the name.
 * Two lines while it runs, whatever omp sends of it: a row that grew and shrank moved the ones below it. They are one
 * line-height tall (`1lh`, 18 px) rather than 18 px: Android's text zoom grows the line height, not a box.
 */
export function SubagentRow({ sub, onOpen, label = sub.name, note }: { sub: Subagent; onOpen: () => void; label?: string; note?: ReactNode }) {
  const running = sub.status === "running";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-status={SUB_STATUS[sub.status]}
      className="group/sub focus-ring pressable flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-ink/[0.04]"
    >
      <StatusOrb status={SUB_STATUS[sub.status]} activity={running ? "busy" : "silent"} size={8} className="mt-[5px]" label={SUB_LABEL[sub.status]} />
      <span className="min-w-0 flex-1 leading-[18px]">
        <span className="flex h-[1lh] min-w-0 items-center gap-2">
          <b className="min-w-0 truncate text-[12.5px] font-extrabold text-ink" title={label !== sub.name ? sub.name : undefined}>
            {label}
          </b>
          {note && <span className="min-w-0 truncate text-2xs font-semibold text-mute">{note}</span>}
          <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-1 text-2xs font-bold tabular">
            {running && sub.completionPct != null && <CompletionMeter pct={sub.completionPct} estimate={subagentEstimate(sub)} terse />}
            <SubagentTime sub={sub} />
          </span>
        </span>
        {(running || sub.line || sub.context) && (
          <span className="mt-0.5 flex h-[1lh] min-w-0 items-center gap-2.5">
            <SubagentActivity sub={sub} className="min-w-0 truncate font-mono text-[11px] text-mute" />
            {sub.context && <ContextMeter ctx={sub.context} model={sub.model} className="ml-auto" />}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * One subagent in a tool card: orb, name, its assignment, live line, completion estimate + context, timer. Its height
 * holds while it runs: whole-pixel lines, the meters keeping their room before omp sends any, on one line. A card that
 * grew and shrank with them moved the transcript under the reader.
 */
export function SubagentCard({ sub, onOpen }: { sub: Subagent; onOpen?: () => void }) {
  const running = sub.status === "running";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-status={SUB_STATUS[sub.status]}
      className="group/sub focus-ring pressable relative flex w-full min-w-0 items-start gap-2.5 overflow-hidden rounded-lg bg-ink/[0.025] px-3 py-2 text-left shadow-hairline hover:bg-ink/[0.05] max-md:px-2.5 max-md:py-1.5"
    >
      {running && <span className="tf-loop live-gradient absolute inset-x-0 top-0 h-[1.5px] opacity-80" aria-hidden />}
      <StatusOrb status={SUB_STATUS[sub.status]} activity={running ? "busy" : "silent"} size={8} className="mt-[5px]" label={SUB_LABEL[sub.status]} />
      <span className="min-w-0 flex-1">
        <span className="flex h-[1lh] min-w-0 items-baseline gap-2 leading-[18px]">
          <b className="max-w-full shrink-0 truncate text-[12.5px] font-extrabold text-ink">{sub.name}</b>
          {sub.description && <span className="min-w-0 truncate text-xs text-mute">{sub.description}</span>}
        </span>
        {(running || sub.line) && <SubagentActivity sub={sub} className="mt-0.5 block h-[1lh] truncate font-mono text-[11px] leading-[18px] text-mute" />}
        {running && sub.completionPct == null && !sub.context ? (
          <span className="mt-1 block h-[1lh] leading-[18px]" aria-hidden />
        ) : (
          // One line of fixed height: a meter that doesn't fit wraps onto the hidden second line whole (the
          // context first), never cut mid-word or pushed past the card.
          <SubagentMeters sub={sub} className="mt-1 flex h-[1lh] flex-wrap gap-y-[1lh] overflow-hidden leading-[18px]" />
        )}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-2xs leading-4 font-bold tabular">
        <SubagentTime sub={sub} />
        {(sub.costUsd != null || sub.toolCount != null) && (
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
