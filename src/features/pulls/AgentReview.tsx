import { Check, ChevronDown, ChevronUp, MessageSquare, MessageSquareWarning, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { FindingSeverity, PullAdvice, PullAgentReview, PullFinding } from "@/core/gen";
import { Button, cn, formatAge, useNow } from "@/design";
import { Markdown } from "@/features/session/markdown/Markdown";
import { Ticks } from "@/features/shell/Ticks";
import { ADVICE_TONE, ADVICE_WORDS, findingsWords, newSince, placeOf, SEVERITY } from "./request";

/*
 * What the agent says about someone else's pull request (`PullEntry.review`, architecture §6.48):
 * what it advises, why, and each thing it found, beside the pull request and under its line in the
 * diff. The user picks the ones they want changed.
 */

const ADVICE_ICON: Record<PullAdvice, typeof Check> = { approve: Check, changes: MessageSquareWarning, comment: MessageSquare };

/** Longer than this, a text starts folded. */
const LONG_SUMMARY = 700;
const LONG_BODY = 320;

/** How serious a finding is. */
function Severity({ of }: { of: FindingSeverity }) {
  const { label, tone } = SEVERITY[of];
  return (
    <span data-status={tone === "neutral" ? undefined : tone} className={cn("shrink-0 rounded-full px-2 py-px text-2xs leading-[18px] font-bold", tone === "neutral" ? "bg-ink/8 text-mute" : "st-soft st-text")}>
      {label}
    </span>
  );
}

/** Markdown that folds when it is long. */
function Foldable({ text, long, className }: { text: string; long: number; className?: string }) {
  const folds = text.length > long;
  const [open, setOpen] = useState(false);
  const shut = folds && !open;
  return (
    <div>
      <div className={cn(shut && "max-h-28 overflow-hidden [mask-image:linear-gradient(to_bottom,black_55%,transparent)]")}>
        <Markdown text={text} className={className} />
      </div>
      {folds && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-ring mt-1 flex items-center gap-1 rounded-xs text-2xs font-semibold text-accent-ink touch-hit-tight relative">
          {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/**
 * What the agent advises and why. When the pull request has commits it has not looked at, it says so
 * and can be sent to look (`onLook`).
 */
export function AgentVerdict({ agentName, review, headOid, onLook }: { agentName: string; review: PullAgentReview; headOid?: string; onLook?: () => void }) {
  const now = useNow(60_000);
  const Icon = ADVICE_ICON[review.advice];
  const older = newSince(review, headOid);
  return (
    <section aria-label={`${agentName}'s review`} data-status={ADVICE_TONE[review.advice]} className="flex flex-col gap-2.5 rounded-lg bg-tile-2 px-4 py-3.5 st-ring max-md:px-3.5">
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-full st-soft [&_svg]:size-4" aria-hidden>
          <Icon strokeWidth={2.6} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <h3 className="text-sm font-bold text-ink [overflow-wrap:anywhere]">
            {agentName} {ADVICE_WORDS[review.advice]}
          </h3>
          <span className="text-2xs text-mute">
            {findingsWords(review.findings)} · {formatAge(now - review.at)}
            {review.head && (
              <>
                {" "}
                · at <span className="font-mono">{review.head.slice(0, 7)}</span>
              </>
            )}
          </span>
        </div>
      </div>
      {older && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md bg-warn/10 px-2.5 py-2 text-2xs text-warn">
          <span className="min-w-0 flex-1 basis-40">
            There are newer commits (<span className="font-mono">{headOid?.slice(0, 7)}</span>) it has not looked at.
          </span>
          {onLook && (
            <Button size="sm" variant="secondary" icon={<RefreshCw />} onClick={onLook}>
              Have it look
            </Button>
          )}
        </div>
      )}
      <Foldable text={review.summary} long={LONG_SUMMARY} className="text-[13px] leading-[1.55]" />
    </section>
  );
}

/** The box that picks a finding, with what picking it means beside it (`label`). */
function PickBox({ on, label, name, onToggle, className }: { on: boolean; label?: string; name: string; onToggle: () => void; className?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={`Have it changed: ${name}`}
      onClick={onToggle}
      className={cn("focus-ring relative flex shrink-0 touch-hit-tight items-center gap-1.5 rounded-sm text-2xs font-bold", on ? "text-accent-ink" : "text-mute hover:text-ink", className)}
    >
      <span className={cn("grid size-4 place-items-center rounded-[5px] transition-colors [&_svg]:size-3", on ? "bg-accent text-on-accent" : "shadow-[inset_0_0_0_1.5px_var(--color-mute-2)]")} aria-hidden>
        {on && <Check strokeWidth={4} />}
      </span>
      {label}
    </button>
  );
}

export interface Picks {
  picked: readonly number[];
  toggle: (id: number) => void;
}

/** One finding in the review's list: pick it, what it is, where (a tap shows it in the diff), why. */
function FindingRow({ finding: f, picks, onPlace }: { finding: PullFinding; picks?: Picks; onPlace: (f: PullFinding) => void }) {
  const place = placeOf(f);
  return (
    <li className="flex min-w-0 gap-2.5 py-3">
      {picks && <PickBox on={picks.picked.includes(f.id)} name={f.title} onToggle={() => picks.toggle(f.id)} className="mt-px self-start" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
          <Severity of={f.severity} />
          <span className="min-w-0 flex-1 basis-44 text-[13px] leading-snug font-semibold text-ink [overflow-wrap:anywhere]">
            <Ticks text={f.title} className="text-[0.9em]" />
          </span>
        </span>
        {place && (
          <button type="button" onClick={() => onPlace(f)} title="Show it in the changes" className="focus-ring relative self-start rounded-xs text-left font-mono text-2xs text-accent-ink [overflow-wrap:anywhere] touch-hit-tight hover:underline">
            {place}
          </button>
        )}
        {f.body && <Foldable text={f.body} long={LONG_BODY} className="text-xs leading-[1.6]" />}
      </div>
    </li>
  );
}

/** Everything the agent found, most serious first; with `picks` each can be picked to have it changed. */
export function Findings({ findings, picks, onPlace }: { findings: readonly PullFinding[]; picks?: Picks & { pick: (ids: readonly number[]) => void }; onPlace: (f: PullFinding) => void }) {
  if (!findings.length) return null;
  const all = picks !== undefined && findings.every((f) => picks.picked.includes(f.id));
  return (
    <section aria-label="Findings" className="flex min-w-0 flex-col">
      <div className="flex min-h-7 items-center gap-2 px-1">
        <span className="kicker">Findings</span>
        <span className="text-2xs font-bold text-mute-2 tabular">{findings.length}</span>
        <span className="flex-1" />
        {picks && findings.length > 1 && (
          <button type="button" onClick={() => picks.pick(all ? [] : findings.map((f) => f.id))} className="focus-ring relative rounded-xs px-1 text-2xs font-semibold text-mute touch-hit-tight hover:text-ink">
            {all ? "Pick none" : "Pick all"}
          </button>
        )}
      </div>
      <ul className="flex flex-col divide-y divide-line px-1">
        {findings.map((f) => (
          <FindingRow key={f.id} finding={f} picks={picks} onPlace={onPlace} />
        ))}
      </ul>
    </section>
  );
}

/** A finding under its line in the diff. */
export function FindingNote({ finding: f, agentName, picks }: { finding: PullFinding; agentName: string; picks?: Picks }) {
  const { tone } = SEVERITY[f.severity];
  return (
    <aside
      aria-label={`${agentName}: ${f.title}`}
      data-status={tone === "neutral" ? undefined : tone}
      className={cn("flex max-w-[760px] flex-col gap-1.5 rounded-md bg-tile-2 px-3.5 py-2.5", tone === "neutral" ? "shadow-hairline" : "st-ring")}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Severity of={f.severity} />
        <span className="min-w-0 truncate text-2xs font-semibold text-mute">{agentName}</span>
        <span className="flex-1" />
        {picks && <PickBox on={picks.picked.includes(f.id)} label="Have it changed" name={f.title} onToggle={() => picks.toggle(f.id)} />}
      </span>
      <span className="text-[13px] leading-snug font-semibold text-ink [overflow-wrap:anywhere]">
        <Ticks text={f.title} className="text-[0.9em]" />
      </span>
      {f.body && <Markdown text={f.body} className="text-xs leading-[1.6]" />}
    </aside>
  );
}
