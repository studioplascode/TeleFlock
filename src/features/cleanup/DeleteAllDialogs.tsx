import { Check, Trash2, X } from "lucide-react";
import { formatBytes } from "@/core/upload";
import { Button, Spinner, Tooltip, cn } from "@/design";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { tildify } from "@/features/workspace/shared/paths";
import { type DeleteAllOutcome, type DeleteAllPlan, type Doomed, outcomeTitle, plural, totalsWords, worktreeName } from "./deleteAll";

/*
 * A group's "Delete all" on the page: its button in the group's header, the two confirms' bodies (everything that
 * goes, then what is lost for good) and the results. The flow itself is `deleteAll` in actions.tsx.
 */

/** A group header's "Delete all N…": `off` says why the host can't (its tf-hostd predates it). */
export function DeleteAllButton({ count, progress, disabled, off, onRun }: { count: number; progress: string | null; disabled: boolean; off?: string; onRun(): void }) {
  const about =
    off ??
    `Delete ${count === 1 ? "its worktree" : `all ${count} worktrees`} whatever their state: uncommitted changes, locks, agents in them (stopped first). Asks first, listing everything that goes; branches are kept.`;
  return (
    <Tooltip content={about}>
      <span>
        <Button size="sm" variant="secondary" icon={progress ? <Spinner /> : <Trash2 />} disabled={disabled || !!off || !!progress} onClick={onRun}>
          {progress ?? (count === 1 ? "Delete all…" : `Delete all ${count}…`)}
        </Button>
      </span>
    </Tooltip>
  );
}

function Row({ d, home }: { d: Doomed; home?: string }) {
  const w = d.worktree;
  return (
    <li className="flex flex-col gap-0.5 py-1.5 first:pt-0 last:pb-0">
      <div className="flex gap-2">
        <span className="min-w-0 flex-1 truncate font-mono font-semibold text-ink" title={w.path}>
          {w.branch ?? `detached at ${w.head ?? "?"}`}
        </span>
        <span className="shrink-0 font-mono text-mute">{w.missing ? "gone" : w.size !== undefined ? `${w.sizePartial ? "≥ " : ""}${formatBytes(w.size)}` : ""}</span>
      </div>
      <span className="truncate font-mono text-mute-2" title={w.path}>
        {tildify(w.path, home)}
      </span>
      {d.losses.length > 0 && (
        <span className="flex flex-wrap gap-x-1.5">
          {d.losses.map((l, i) => (
            <span key={`${l.kind}:${l.text}`} className={l.grave ? "font-semibold text-warn" : "text-mute"}>
              {i > 0 && <span className="font-normal text-mute-2">· </span>}
              {l.text}
            </span>
          ))}
        </span>
      )}
    </li>
  );
}

/** The first confirm: every worktree that goes with what goes with it, the totals first, then what is left out. */
export function DeleteAllList({ plan, home }: { plan: DeleteAllPlan; home?: string }) {
  const t = plan.totals;
  const { grave, also } = totalsWords(t);
  return (
    <div className="flex flex-col gap-2">
      <p>
        {t.worktrees === 1 ? "This worktree goes" : `These ${t.worktrees} worktrees go`}, whatever {t.worktrees === 1 ? "its" : "their"} state
        {t.bytes > 0 && ` (${t.partial ? "≥ " : ""}${formatBytes(t.bytes)})`}, with every file in {t.worktrees === 1 ? "it" : "them"}.
        {t.agents > 0 && ` The agents in ${t.worktrees === 1 ? "it" : "them"} are stopped first; what they write until then goes too.`} Branches are kept.
      </p>
      {grave.length > 0 && <p className="font-semibold text-warn">{grave.join(" · ")}</p>}
      {also.length > 0 && <p className="text-xs text-mute">{also.join(" · ")}</p>}
      <ul className="max-h-72 overflow-auto rounded-md well p-2.5 text-2xs leading-relaxed divide-y divide-line">
        {plan.items.map((d) => (
          <Row key={d.worktree.path} d={d} home={home} />
        ))}
      </ul>
      {plan.left.length > 0 && (
        <p className="text-xs text-mute">
          Left out: {plan.left.map((l) => `${tildify(l.path, home)} (${l.why})`).join("; ")}.
        </p>
      )}
      {plan.gone.length > 0 && <p className="text-xs text-mute">Already gone: {plan.gone.map((p) => tildify(p, home)).join(", ")}.</p>}
    </div>
  );
}

/** The second confirm: only what is lost for good or stops, by worktree. */
export function GraveList({ plan }: { plan: DeleteAllPlan }) {
  const rows = plan.items.map((d) => ({ d, grave: d.losses.filter((l) => l.grave) })).filter((r) => r.grave.length > 0);
  return (
    <div className="flex flex-col gap-2">
      <p>Deleting {plan.items.length === 1 ? "the worktree" : `all ${plan.items.length} worktrees`} also does this:</p>
      <ul className="max-h-60 overflow-auto rounded-md well p-2.5 text-xs leading-relaxed">
        {rows.map(({ d, grave }) => (
          <li key={d.worktree.path}>
            <span className="font-mono font-semibold text-ink">{worktreeName(d.worktree)}</span>: <span className="font-semibold text-warn">{grave.map((l) => l.text).join(" · ")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** After a "Delete all": each worktree's result (`about`: whose worktrees they were). */
export function DeleteAllResults({ outcome, about, home, onClose }: { outcome: DeleteAllOutcome; about: string; home?: string; onClose(): void }) {
  return (
    <ResponsiveDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={outcomeTitle(outcome, formatBytes)}
      icon={<Trash2 />}
      width={520}
      footer={
        <div className="flex w-full justify-end">
          <Button variant="primary" onClick={onClose} autoFocus>
            Done
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 text-sm text-ink-2">
        <p className="text-xs text-mute">{about}</p>
        <ul className="max-h-80 overflow-auto rounded-md well p-2.5 text-xs leading-relaxed">
          {outcome.results.map(({ doomed: d, ok, why }) => {
            const w = d.worktree;
            const stopped = d.agents.length > 0 ? `, ${plural(d.agents.length, "agent")} stopped` : "";
            return (
              <li key={w.path} className="flex items-start gap-2 py-1">
                {ok ? <Check className="mt-0.5 size-3.5 shrink-0 text-done" aria-label="Deleted" /> : <X className="mt-0.5 size-3.5 shrink-0 text-error" aria-label="Not removed" />}
                <span className="min-w-0 flex-1">
                  <span className="font-mono font-semibold text-ink" title={tildify(w.path, home)}>
                    {worktreeName(w)}
                  </span>{" "}
                  <span className={cn(!ok && "text-error/90")}>
                    {ok ? (w.missing ? `git's record dropped${stopped}` : `deleted${w.size !== undefined ? `, ${formatBytes(w.size)}` : ""}${stopped}`) : `not removed: ${why ?? "unknown"}`}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {outcome.left.length > 0 && <p className="text-xs text-mute">Left out: {outcome.left.map((l) => `${tildify(l.path, home)} (${l.why})`).join("; ")}.</p>}
      </div>
    </ResponsiveDialog>
  );
}
