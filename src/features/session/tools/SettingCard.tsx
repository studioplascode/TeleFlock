import { ArrowRight } from "lucide-react";
import type { SettingChange, ToolItem } from "@/core/gen";
import { cn } from "@/design";

/** What became of a change of omp's settings, beside its header: `on → off · this session`. */
export function SettingSummary({ change }: { change: SettingChange }) {
  const { outcome, previous, value } = change;
  if (outcome === "declined") return <span className="text-sun-2">you said no</span>;
  if (outcome === "unchanged") return <span>already {value}</span>;
  return (
    <span>
      {previous !== undefined && `${previous} → `}
      <span className="text-ink-2">{value}</span>
      {outcome && ` · ${change.saved ? "saved" : "this session"}`}
    </span>
  );
}

/** A `write` to omp's settings (`cfg://…`): the values, and how long the new one holds. Find reads the values, the words are chrome. */
export function SettingBody({ item, change }: { item: ToolItem; change: SettingChange }) {
  const { outcome, previous, value, saved, effective, preset } = change;
  const dropped = outcome === "declined" || item.status === "error" || item.status === "denied";
  return (
    <div className="flex flex-col gap-1.5 px-3 py-2.5 max-md:px-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-[12px]">
        {previous !== undefined && (
          <>
            <span className={cn("min-w-0 break-all", dropped ? "font-bold text-ink" : "text-mute")}>{previous}</span>
            <ArrowRight className="size-3 shrink-0 text-mute-2" aria-label="to" />
          </>
        )}
        <span className={cn("min-w-0 break-all", dropped ? "text-mute line-through" : "font-bold text-ink")}>{value}</span>
      </div>
      {outcome && (
        <p className="text-xs text-mute">
          {outcome === "declined" ? (
            <span data-find-skip>You said no, so it stays as it was.</span>
          ) : outcome === "unchanged" ? (
            <span data-find-skip>It had this value already.</span>
          ) : !saved ? (
            <span data-find-skip>For this session only.</span>
          ) : preset ? (
            <>
              <span data-find-skip>Saved to the model preset </span>
              <b className="text-ink-2">{preset}</b>
            </>
          ) : (
            <span data-find-skip>Saved to omp's settings.</span>
          )}
        </p>
      )}
      {effective !== undefined && (
        <p data-status="needs-you" className="self-start rounded-md st-soft px-2.5 py-1.5 text-xs font-semibold">
          <span data-find-skip>This session goes by </span>
          <span className="font-mono">{effective}</span>
          <span data-find-skip> all the same: the project's settings or the environment decide it.</span>
        </p>
      )}
    </div>
  );
}
