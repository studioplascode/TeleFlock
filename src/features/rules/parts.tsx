import { BookOpen, CircleOff, Pin, Zap } from "lucide-react";
import type { ReactNode } from "react";
import type { RuleApplies } from "@/core/gen";
import { cn } from "@/design";
import type { When } from "./model";

/** The icon of how a rule applies: a trigger, always in the prompt, listed on request, never. */
export const APPLIES_ICON: Record<RuleApplies, typeof Zap> = { trigger: Zap, always: Pin, onRequest: BookOpen, never: CircleOff };

const WHEN_TONE: Record<RuleApplies, string> = {
  trigger: "bg-accent/12 text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]",
  always: "bg-done/10 text-done shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_26%,transparent)]",
  onRequest: "bg-ink/6 text-ink-2 shadow-hairline",
  never: "bg-warn/12 text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_34%,transparent)]",
};

/** "Trigger · /once_cell::/ · edit/write *.rs", "Always", "On request · src/api/**", "Never applies". */
export function WhenChip({ when, className }: { when: When; className?: string }) {
  return (
    <span title={when.title} className={cn("inline-flex h-5 min-w-0 shrink items-center gap-1.5 rounded-full px-2 text-[11px] font-bold whitespace-nowrap", WHEN_TONE[when.kind], className)}>
      <span className="shrink-0">{when.label}</span>
      {when.detail && <span className="min-w-0 truncate font-mono text-[10.5px] font-semibold opacity-85">{when.detail}</span>}
    </span>
  );
}

/** Where a rule TeleFlock can't change comes from (a plugin, `.agents`, omp itself). */
export function SourceChip({ label, title, icon }: { label: string; title: string; icon?: ReactNode }) {
  return (
    <span title={title} className="inline-flex h-5 max-w-40 shrink-0 items-center gap-1 rounded-full bg-ink/[0.05] px-2 text-[10.5px] font-semibold text-mute shadow-hairline [&_svg]:size-3">
      {icon}
      <span className="truncate">{label}</span>
    </span>
  );
}

/** A group's empty line: what goes there and how a rule gets there. */
export function GroupHint({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed border-line-2 px-3.5 py-3 text-xs text-mute">{children}</p>;
}

/** Inline code in a sentence (a path, a command). */
export function Code({ children }: { children: ReactNode }) {
  return <code className="rounded-xs bg-ink/[0.06] px-1 py-px font-mono text-[0.92em] text-ink-2">{children}</code>;
}
