import { CalendarClock, ChevronRight, SquareArrowOutUpRight, Trash2 } from "lucide-react";
import { useState } from "react";
import { navigate, useCore } from "@/core";
import type { CleanupOwner, CleanupWorktree } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, Chip, Spinner, Tile, Tooltip, cn } from "@/design";
import { GROUP_PAGE, KIND_WORDS } from "./AgentSection";
import { HOLD_WORDS } from "./actions";
import { ago, classify } from "./classify";
import { DeleteAllButton } from "./DeleteAllDialogs";
import type { AutomationGroup } from "./groups";
import { WorktreeRow } from "./WorktreeRow";

/**
 * The worktrees one automation made (`groupByAutomation`): a header with its name, how many worktrees, their size and
 * last use, the Automations page, Delete for all of them but the ones a bulk action leaves alone (the existing
 * bulk safety; its own worktree that every run still works in included: that one goes by its row's Delete), and
 * "Delete all" for every one whatever its state (hosts ≥ 0.10.0). Its own worktree comes first, marked "reused by
 * every run"; each row names the run's agent. Collapsible, its rows paged.
 */
export function AutomationSection({
  hostId,
  group,
  owners,
  home,
  now,
  staleDays,
  removing,
  multiRepo,
  open,
  onToggle,
  onDelete,
  onClean,
  progress,
  onDeleteAll,
  allProgress,
  allOff,
  disabled,
  wait,
  forgetOff,
  onPrune,
  pruneOff,
}: {
  hostId: string;
  group: AutomationGroup;
  /** The report's owners by key: rows name the run's agent. */
  owners?: ReadonlyMap<string, CleanupOwner>;
  home?: string;
  now: number;
  staleDays: number;
  removing: ReadonlySet<string>;
  /** Worktrees of several repositories are listed: rows name theirs. */
  multiRepo: boolean;
  open: boolean;
  onToggle(): void;
  onDelete(w: CleanupWorktree): void;
  onClean(): void;
  /** Its bulk removal's progress ("Removing 2/5…"). */
  progress: string | null;
  /** "Delete all": every worktree of the automation, whatever its state. */
  onDeleteAll(): void;
  /** Its progress ("Checking…", "Removing 2/5…"). */
  allProgress: string | null;
  /** Why "Delete all" is off: the host's tf-hostd predates it. */
  allOff?: string;
  /** Another bulk removal runs, the report is not the host's current one yet, or an older host scans. */
  disabled: boolean;
  /** Why its rows' Delete waits. */
  wait?: string;
  /** Why its rows' Forget is off: the host's tf-hostd predates `forget`. */
  forgetOff?: string;
  /** A row's Prune (hosts ≥ 0.10.0). */
  onPrune?(w: CleanupWorktree): void;
  /** Why its rows' Prune waits: a prune runs on the host. */
  pruneOff?: string;
}) {
  const [shown, setShown] = useState(GROUP_PAGE);
  const agentIds = useCore((s) => (s.hosts[hostId]?.state.agents ?? []).map((a) => a.id).join("\n"));
  const live = new Set(agentIds.split("\n"));
  const n = group.items.length;
  const clean = group.clean;
  const kinds = KIND_WORDS.filter(([k]) => group.byKind[k] > 0).map(([k, word]) => `${group.byKind[k]} ${word}`);
  const repos = group.repos.length > 3 ? `${group.repos.slice(0, 3).join(", ")} +${group.repos.length - 3}` : group.repos.join(", ");
  const rest = n - shown;
  const held = clean.held.map((h) => HOLD_WORDS[h.hold]);
  const about = `Delete its ${clean.items.length} worktree${clean.items.length === 1 ? "" : "s"} (asks first; branches are kept).${
    held.length > 0 ? ` ${held.length} more left alone: ${[...new Set(held)].join("; ")}.` : ""
  }`;

  return (
    <section aria-label={`Automation ${group.name}`}>
      <Tile className="overflow-hidden p-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pr-3 max-md:pr-0">
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex min-w-0 flex-1 basis-80 items-start gap-2.5 px-4 py-3 text-left focus-ring max-md:basis-full max-md:px-3.5"
          >
            <ChevronRight className={cn("mt-0.5 size-4 shrink-0 text-mute transition-transform", open && "rotate-90")} aria-hidden />
            <CalendarClock className="mt-0.5 size-4 shrink-0 text-mute" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 truncate text-sm font-bold text-ink">{group.name}</span>
                <Chip tone="accent" className="h-5 px-2 text-2xs">
                  Automation
                </Chip>
              </span>
              <span className="text-2xs text-mute">
                <b className="font-semibold text-ink-2">
                  {n} worktree{n === 1 ? "" : "s"}
                </b>
                {group.bytes > 0 && ` · ${group.partial ? "≥ " : ""}${formatBytes(group.bytes)}`}
                {group.usedAt !== undefined && ` · used ${ago(now - group.usedAt)}`}
                {multiRepo && repos && ` · ${repos}`}
                {group.own && " · its own worktree is reused by every run"}
                {kinds.length > 0 && <span className="text-mute-2"> · {kinds.join(" · ")}</span>}
              </span>
            </span>
          </button>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 max-md:w-full max-md:px-3.5 max-md:pb-3">
            <Button size="sm" variant="ghost" icon={<SquareArrowOutUpRight />} onClick={() => navigate({ name: "automations", hostId })}>
              Automations
            </Button>
            {clean.items.length > 0 && (
              <Tooltip content={about}>
                <span>
                  <Button size="sm" variant="danger" icon={progress ? <Spinner /> : <Trash2 />} disabled={disabled} onClick={onClean}>
                    {progress ?? `Delete ${clean.items.length}${clean.bytes > 0 ? ` · ${formatBytes(clean.bytes)}` : ""}`}
                  </Button>
                </span>
              </Tooltip>
            )}
            {n > 0 && <DeleteAllButton count={n} progress={allProgress} disabled={disabled} off={allOff} onRun={onDeleteAll} />}
          </div>
        </div>
        {open && n > 0 && (
          <>
            <ol className="flex flex-col divide-y divide-line border-t border-line">
              {group.items.slice(0, shown).map(({ worktree: w, repo }) => {
                const owner = w.owner && owners?.get(w.owner.key);
                const named = owner ? owner.agentId : w.lastAgent?.agentId;
                return (
                  <WorktreeRow
                    key={w.path}
                    hostId={hostId}
                    worktree={w}
                    verdict={classify(w, now, staleDays)}
                    home={home}
                    now={now}
                    removing={removing.has(w.path)}
                    liveAgent={!!named && live.has(named)}
                    owner={owner}
                    inAutomation
                    repo={multiRepo ? repo : undefined}
                    onDelete={() => onDelete(w)}
                    wait={wait}
                    forgetOff={forgetOff}
                    onPrune={onPrune && (() => onPrune(w))}
                    pruneOff={pruneOff}
                  />
                );
              })}
            </ol>
            {rest > 0 && (
              <div className="border-t border-line px-4 py-2 max-md:px-3.5">
                <Button size="sm" variant="ghost" onClick={() => setShown((s) => s + GROUP_PAGE)}>
                  Show {Math.min(rest, GROUP_PAGE)} more ({rest} not shown)
                </Button>
              </div>
            )}
          </>
        )}
      </Tile>
    </section>
  );
}
