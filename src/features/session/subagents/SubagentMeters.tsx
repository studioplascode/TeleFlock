import type { ContextUsage, Subagent } from "@/core/gen";
import { type Estimate, paceText, subagentEstimate, TIME_LEFT_TICK_MS, timeLeft, timeLeftText } from "@/core/progress";
import { CONTEXT_HOT_PCT, cn, contextHint, contextLabel, contextPct, ProgressRing, Tooltip, useNow } from "@/design";

/** Tooltip text for omp's completion estimate (`Subagent.completionPct`). */
export function completionHint(pct: number): string {
  return `About ${Math.round(pct)}% done: the subagent's own estimate of how far along its task is. omp asks each running subagent every few minutes (first after 2 min); this is the percentage omp's terminal shows next to it.`;
}

/** The subagent's completion estimate: a small ring and "40% done", then "· ~3m left" once its pace tells (`estimate`); `terse`: "40% · ~3m". */
export function CompletionMeter({ pct, estimate, size = "sm", terse = false, className }: { pct: number; estimate?: Estimate; size?: "sm" | "md"; terse?: boolean; className?: string }) {
  const ring = size === "md" ? 18 : 13;
  const now = useNow(estimate ? TIME_LEFT_TICK_MS : null);
  const left = estimate && timeLeft(estimate, now);
  return (
    <Tooltip
      content={
        <span className="flex max-w-64 flex-col gap-1">
          <span>{completionHint(pct)}</span>
          {estimate && <span>{paceText(estimate, now)}</span>}
        </span>
      }
    >
      <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap", className)}>
        <ProgressRing done={pct} total={100} size={ring} stroke={size === "md" ? 2.5 : 2} label={null} ariaLabel={`About ${Math.round(pct)}% done (subagent's own estimate)`} />
        <span className={cn("font-bold tabular text-accent-hi", size === "md" ? "text-xs" : "text-2xs")}>{Math.round(pct)}%</span>
        <span className={cn("text-mute-2", size === "md" ? "text-xs" : "text-2xs")}>
          {!terse && "done"}
          {left && ` · ${timeLeftText(left, terse)}`}
        </span>
      </span>
    </Tooltip>
  );
}

/**
 * The subagent's context-window usage: a short bar and "2.4% ctx", or just the token count ("376K ctx",
 * no bar) when there is no share to show: omp's window for the model is unknown or smaller than what it uses.
 */
export function ContextMeter({ ctx, model, size = "sm", className }: { ctx: ContextUsage; model?: string; size?: "sm" | "md"; className?: string }) {
  const pct = contextPct(ctx);
  const hot = pct != null && pct >= CONTEXT_HOT_PCT;
  const hint = contextHint(ctx, { whose: "this subagent's own", model, precise: true });
  return (
    <Tooltip content={<span className="block max-w-64">{hint}</span>}>
      <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap", className)} aria-label={hint}>
        {pct != null && (
          <span className={cn("overflow-hidden rounded-full bg-ink/8", size === "md" ? "h-1 w-8" : "h-[3px] w-5")} aria-hidden>
            <span className={cn("block h-full rounded-full transition-[width] duration-700", hot ? "bg-warn" : "bg-run")} style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
          </span>
        )}
        <span className={cn("font-mono tabular", hot ? "text-warn" : "text-mute", size === "md" ? "text-xs" : "text-2xs")}>{contextLabel(ctx, true)}</span>
        <span className={cn("text-mute-2", size === "md" ? "text-xs" : "text-2xs")}>ctx</span>
      </span>
    </Tooltip>
  );
}

/**
 * The two percentages omp's terminal shows on a subagent row: its completion estimate (`40%`, only while
 * it runs and once omp's probe has answered, with the time left its pace implies) and its context usage
 * (`2.4%/272K`). Renders nothing when neither is known.
 */
export function SubagentMeters({ sub, size = "sm", className }: { sub: Subagent; size?: "sm" | "md"; className?: string }) {
  const completion = sub.status === "running" ? sub.completionPct : undefined;
  if (completion == null && !sub.context) return null;
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1", className)}>
      {completion != null && <CompletionMeter pct={completion} estimate={subagentEstimate(sub)} size={size} />}
      {sub.context && <ContextMeter ctx={sub.context} model={sub.model} size={size} />}
    </span>
  );
}
