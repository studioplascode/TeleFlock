import type { ReactNode } from "react";
import { useCore, useHosts } from "@/core";
import { cn, Sparkline } from "@/design";
import type { HealthView } from "@/features/shell/healthHistory";
import { connSummary } from "@/features/shell/status";
import { useHostName } from "./HerdrControls";
import { type Figure, formatUptime, type HostMetric, hostMetrics, hostVitals, type MetricLayout, type MetricTone } from "./metrics";

export const TONE_TEXT: Record<MetricTone, string> = { warn: "text-warn", error: "text-error" };
const TONE_FILL: Record<MetricTone, string> = { warn: "bg-warn", error: "bg-error" };

/** A metric's figures, each right-aligned in the room of its widest. */
function Figures({ figures, tone }: { figures: readonly Figure[]; tone?: MetricTone }) {
  return (
    <b className={cn("flex shrink-0 gap-1.5 tabular", tone ? TONE_TEXT[tone] : "text-ink-2")}>
      {figures.map((f, i) => (
        <span key={i} data-widest={f.widest} className="flex flex-col items-end after:invisible after:h-0 after:overflow-hidden after:content-[attr(data-widest)]">
          {f.text}
        </span>
      ))}
    </b>
  );
}

/** How full: a bar, or for the CPU its last minutes. Nothing for what has no whole (traffic, a temperature). */
function Meter({ metric, cpu, className }: { metric: HostMetric; cpu: readonly number[]; className?: string }) {
  if (metric.id === "cpu") {
    const now = metric.fill ?? 0;
    return <Sparkline values={cpu.length > 1 ? cpu : [now, now]} height={12} status="idle" live={false} className={className} aria-label="CPU history" />;
  }
  if (metric.fill === undefined) return null;
  return (
    <span className={cn("h-1 overflow-hidden rounded-full bg-ink/8", className)} aria-hidden>
      <span className={cn("tf-glide-width block h-full rounded-full", metric.tone ? TONE_FILL[metric.tone] : "bg-ink/42")} style={{ width: `${metric.fill}%` }} />
    </span>
  );
}

/**
 * A host's metrics in their order on `lines` lines of `--line` height, as many as fit: one that doesn't wraps onto a
 * line past the box, which cuts it off whole, and so everything after it. `full`: figures in full. `meter`: classes of
 * the meters (hide them where room is short). `lead`: what stays before the first.
 */
export function MetricLines({ view, lines = 1, full, meter, lead, className }: { view: HealthView; lines?: 1 | 2; full?: boolean; meter?: string; lead?: ReactNode; className?: string }) {
  if (!view.health) return null;
  return (
    <span className={cn("flex min-w-0 flex-wrap gap-x-2.5 overflow-hidden whitespace-nowrap", lines === 2 ? "max-h-[calc(var(--line)*2)]" : "max-h-(--line)", className)}>
      {hostMetrics(view.health).map((m, i) => (
        <span key={m.id} data-metric={m.id} className="flex h-(--line) items-center gap-1">
          {i === 0 && lead}
          {m.label}
          <Meter metric={m} cpu={view.cpu} className={cn("w-9 shrink-0", meter)} />
          <Figures figures={(full && m.full) || m.value} tone={m.tone} />
        </span>
      ))}
    </span>
  );
}

/** A host's metrics as a table: the first three a line each, their meters of one length; up to `rest` more two to a line. */
function MetricTable({ view, rest }: { view: HealthView; rest: number }) {
  if (!view.health) return null;
  const metrics = hostMetrics(view.health);
  const row = (m: HostMetric) => (
    <>
      {m.label && <span>{m.label}</span>}
      <Meter metric={m} cpu={view.cpu} className="min-w-0" />
      <span className={cn("flex", m.label ? "col-start-3 justify-end" : "col-span-3")}>
        <Figures figures={m.full ?? m.value} tone={m.tone} />
      </span>
    </>
  );
  const columns = "grid grid-cols-[minmax(1.75rem,auto)_minmax(0,1fr)_auto] items-center gap-x-1.5";
  return (
    <span className="flex flex-col gap-[5px] whitespace-nowrap">
      <span className={cn(columns, "gap-y-[5px]")}>
        {metrics.slice(0, 3).map((m) => (
          <span key={m.id} data-metric={m.id} className="contents">
            {row(m)}
          </span>
        ))}
      </span>
      <span className="grid grid-cols-2 gap-x-4 gap-y-[5px]">
        {metrics.slice(3, 3 + rest).map((m) => (
          <span key={m.id} data-metric={m.id} className={columns}>
            {row(m)}
          </span>
        ))}
      </span>
    </span>
  );
}

/** An online host's metrics on the board, in the room its tile (a container) has: meters where CPU, memory and disk fit with them. */
export function BoardMetrics({ view, layout }: { view: HealthView; layout: MetricLayout }) {
  if (layout.table) return <MetricTable view={view} rest={layout.rest} />;
  return <MetricLines view={view} lines={layout.lines} full={layout.lines === 2} meter="hidden @min-[18.25rem]:block" />;
}

/** Everything a host measures: the tooltip of its metrics in the title bar and on the board. */
export function HostVitals({ hostId }: { hostId: string }) {
  const health = useCore((s) => s.hosts[hostId]?.state.health);
  const name = useHostName(hostId);
  const summary = useHosts((s) => connSummary(s.status[hostId]));
  if (!health) return null;
  return (
    <span className="grid grid-cols-[auto_minmax(4.5rem,auto)_1fr] gap-x-3 gap-y-1 py-0.5 text-2xs whitespace-nowrap text-mute tabular">
      <span className="col-span-3 flex items-baseline justify-between gap-6 pb-0.5">
        <b className="text-xs font-bold text-ink">{name}</b>
        <span>
          {summary} · up {formatUptime(health.uptimeS)}
        </span>
      </span>
      {hostVitals(health).map((v) => (
        <span key={v.name} className="contents">
          <span>{v.name}</span>
          <b className={cn("text-right font-bold", v.tone ? TONE_TEXT[v.tone] : "text-ink")}>{v.value}</b>
          <span className={v.tone && TONE_TEXT[v.tone]}>{v.detail}</span>
        </span>
      ))}
    </span>
  );
}
