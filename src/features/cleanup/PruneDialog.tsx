import { Check, CircleDashed, CircleHelp, CircleStop, Recycle, RotateCw, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { core, toApiError } from "@/core";
import type { ApiError, CleanupPruneFolderResult, CleanupPruneLeftover, CleanupPrunePlan, CleanupPruneRun, CleanupRebuildFolder, CleanupWorktree } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, Skeleton, Spinner, toast, cn, useNow } from "@/design";
import { describeError } from "@/features/workspace/shared/errors";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { tildify } from "@/features/workspace/shared/paths";
import { ago } from "./classify";
import { worktreeName } from "./deleteAll";
import {
  type PlannedWorktree,
  type Unticked,
  defaultUnticked,
  folderKey,
  folderName,
  planTotals,
  plannedOf,
  pruneTargets,
  rebuildCommands,
  runTitle,
  runTotals,
} from "./rebuild";
import { closePrune, usePruneDialog } from "./pruneStore";
import type { PruneQuery } from "./useCleanup";

/*
 * The prune dialog (hosts ≥ 0.10.0): a preview of exactly what goes, asked of the host now (`cleanup.prunePlan`), every
 * folder ticked but those nothing says how to make again; then the prune as confirmed (`cleanup.prune`) with its
 * progress, the freed total and Stop (`cleanup.pruneCancel`); closed while it runs, the run goes on and the Disk tile
 * shows it. What a stopped or interrupted prune set aside goes with Remove what is left (`cleanup.pruneLeftovers`).
 */

/** Why the host prunes nothing in a worktree now, without its path: "sleep (pid 812) runs in it". */
export function whyNotNow(path: string, err: ApiError): string {
  return err.message.startsWith(`${path}: `) ? err.message.slice(path.length + 2) : err.message;
}

/**
 * What a folder of the preview says beside its size: what makes it again (or that nothing beside it says), what of it
 * stays linked elsewhere, and a size the last scan measured.
 */
function folderNote(f: CleanupRebuildFolder, now: number): string {
  const parts = [f.noManifest ? "no build or lock file beside it" : (f.rebuild ?? "its tool makes it again")];
  if (f.shared > 0) parts.push(`${formatBytes(f.shared)} linked from a package store stays`);
  if (f.scannedAt !== undefined) parts.push(`as the last scan measured it, ${ago(now - f.scannedAt)}`);
  return parts.join(" · ");
}

/** A size: at least it (`partial`), or about it (`about`: the last scan's). */
function size(bytes: number, partial?: boolean, about?: boolean): string {
  return `${partial ? "≥ " : about ? "≈ " : ""}${formatBytes(bytes)}`;
}

/** The preview: per worktree its folders, ticked as `off` says; what stays, and why a worktree is left now. */
function Preview({ items, off, setOff, home, hostName, now }: { items: PlannedWorktree[]; off: Unticked; setOff(next: Unticked): void; home?: string; hostName: string; now: number }) {
  const toggle = (keys: string[], on: boolean) => {
    const next = new Set(off);
    for (const k of keys) {
      if (on) next.delete(k);
      else next.add(k);
    }
    setOff(next);
  };
  return (
    <ul className="flex flex-col gap-2">
      {items.map(({ planned: p, worktree: w }) => {
        const keys = p.folders.map((f) => folderKey(p.path, f.path));
        const ticked = keys.filter((k) => !off.has(k));
        const name = w ? worktreeName(w) : (p.path.split(/[\\/]/).pop() ?? p.path);
        const on = p.folders.filter((f) => !off.has(folderKey(p.path, f.path)));
        const sub = on.reduce((n, f) => n + f.bytes, 0);
        const usable = !p.error && p.folders.length > 0;
        return (
          <li key={p.path} className={cn("rounded-lg px-3 py-2.5", usable && ticked.length > 0 ? "bg-accent/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]" : "bg-ink/[0.03] shadow-hairline")}>
            <label className={cn("flex min-w-0 items-start gap-2.5", usable && "cursor-pointer")}>
              {usable ? (
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-accent"
                  checked={ticked.length > 0}
                  ref={(el) => {
                    if (el) el.indeterminate = ticked.length > 0 && ticked.length < keys.length;
                  }}
                  // Partly ticked, it ticks them all (as a select-all does); all ticked, it unticks them.
                  onChange={() => toggle(keys, ticked.length < keys.length)}
                  aria-label={`Prune ${name}`}
                />
              ) : (
                <span className="mt-0.5 size-4 shrink-0" aria-hidden />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-sm font-bold text-ink">{name}</span>
                  {usable && <span className="shrink-0 font-mono text-xs font-semibold text-ink-2 tabular">{size(sub, p.partial, on.some((f) => f.scannedAt !== undefined))}</span>}
                </span>
                <span className="truncate font-mono text-2xs text-mute-2" title={p.path}>
                  {tildify(p.path, home)}
                </span>
              </span>
            </label>
            {p.error ? (
              p.error.code === "timeout" ? (
                <p className="mt-1 pl-[26px] text-xs text-mute">
                  <span className="font-semibold text-ink-2">Not looked at:</span> {hostName} ran out of time before it. Prune it again after these.
                </p>
              ) : (
                <p className="mt-1 pl-[26px] text-xs text-mute">
                  <span className="font-semibold text-ink-2">Not now:</span> {whyNotNow(p.path, p.error)}
                </p>
              )
            ) : p.folders.length === 0 ? (
              <p className="mt-1 pl-[26px] text-xs text-mute">Nothing to prune: no folder a build or an install makes again.</p>
            ) : (
              <ul className="mt-1.5 flex flex-col gap-0.5 pl-[26px]">
                {p.folders.map((f) => (
                  <FolderPick key={f.path} f={f} now={now} on={!off.has(folderKey(p.path, f.path))} onToggle={(v) => toggle([folderKey(p.path, f.path)], v)} />
                ))}
              </ul>
            )}
            {p.incomplete && !p.error && <p className="mt-1 pl-[26px] text-2xs text-mute-2">Not every folder in it was looked at: a prune afterwards finds the rest.</p>}
            {p.kept.length > 0 && (
              <p className="mt-1 pl-[26px] text-2xs text-mute-2">Stays: {p.kept.map((k) => `${folderName(k.path)} (${k.why})`).join(", ")}</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FolderPick({ f, on, now, onToggle }: { f: CleanupRebuildFolder; on: boolean; now: number; onToggle(on: boolean): void }) {
  const id = useId();
  const note = folderNote(f, now);
  return (
    // a folder's row is 32 px tall on touch screens: its label is what a finger hits
    <li className="flex min-w-0 items-center gap-2 text-xs">
      <input id={id} type="checkbox" className="size-3.5 shrink-0 accent-accent" checked={on} onChange={(e) => onToggle(e.target.checked)} />
      <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 [@media(hover:none)]:min-h-8 [@media(hover:none)]:items-center">
        <span className={cn("shrink-0 font-mono font-semibold", on ? "text-ink" : "text-mute line-through decoration-mute-2")}>{folderName(f.path)}</span>
        <span className={cn("min-w-0 flex-1 truncate", f.noManifest ? "text-warn" : "text-mute-2")} title={note}>
          {note}
        </span>
        <span className={cn("shrink-0 font-mono tabular", on ? "text-ink-2" : "text-mute-2")}>{size(f.bytes, f.partial, f.scannedAt !== undefined)}</span>
      </label>
    </li>
  );
}

const STATE_ICON = {
  waiting: <CircleDashed className="size-3.5 shrink-0 text-mute-2" aria-label="Waiting" />,
  pruning: <Spinner className="size-3.5 shrink-0" />,
  done: <Check className="size-3.5 shrink-0 text-done" aria-label="Deleted" />,
  kept: <X className="size-3.5 shrink-0 text-warn" aria-label="Left" />,
  stopped: <CircleStop className="size-3.5 shrink-0 text-warn" aria-label="Stopped" />,
} as const;

/**
 * How a run the host lost in a restart shows (`RunView`): as last seen, but for what the host says that run set aside
 * (`aside`, by `folderKey`: partly deleted). Folders go one at a time, so with one set aside the one seen being deleted
 * went; without, it may be partly deleted.
 */
interface Lost {
  aside: ReadonlySet<string>;
}

/**
 * One folder of a run: its state, what it freed (or would), and why it stayed. `lost`: the host lost the run in a
 * restart (see {@link Lost}); `stale`: the host isn't answering. Either way it shows as last seen.
 */
function FolderRun({ f, planned, lost, stale, aside }: { f: CleanupPruneFolderResult; planned?: number; lost?: Lost; stale?: boolean; aside?: boolean }) {
  const shown = f.state === "waiting" ? planned : f.freed;
  const seen = (lost || stale) && !aside && f.state === "pruning";
  const cut = aside || (seen && lost?.aside.size === 0);
  const note = aside
    ? "partly deleted: what is left of it is set aside"
    : seen
      ? `being deleted when last seen${cut ? ": may be partly deleted" : ""}`
      : lost && f.state === "waiting"
        ? "not started when last seen"
        : f.state === "stopped"
          ? (f.note ?? "stopped while being deleted: partly deleted, what is left set aside")
          : f.state === "done" && f.left > 0
            ? `${f.left} entr${f.left === 1 ? "y" : "ies"} stayed${f.note ? `: ${f.note}` : ""}`
            : f.state !== "pruning"
              ? f.note
              : undefined;
  const icon = cut ? (
    <TriangleAlert className="size-3.5 shrink-0 text-warn" aria-label="Partly deleted" />
  ) : seen ? (
    <CircleHelp className="size-3.5 shrink-0 text-mute-2" aria-label="Being deleted when last seen" />
  ) : (
    STATE_ICON[f.state]
  );
  return (
    <li className="flex min-w-0 flex-col text-xs" data-focus={cut ? "cut" : seen || f.state === "pruning" || f.state === "stopped" ? "now" : undefined}>
      <span className="flex min-w-0 items-center gap-2">
        {icon}
        <span className={cn("min-w-0 flex-1 truncate font-mono font-semibold", f.state === "kept" || (lost && !aside && f.state === "waiting") ? "text-mute" : "text-ink")}>{folderName(f.path)}</span>
        {shown !== undefined && shown > 0 && <span className={cn("shrink-0 font-mono tabular", f.state === "done" ? "text-ink-2" : "text-mute-2")}>{formatBytes(shown)}</span>}
      </span>
      {note && <span className={cn("pl-[22px] text-2xs", f.state === "kept" || f.state === "stopped" || cut ? "text-warn" : "text-mute-2")}>{note}</span>}
    </li>
  );
}

/**
 * The run: freed so far against what was planned, and every folder's state (`planned`: as the preview showed them),
 * scrolled to the folder being deleted (or the one a stop or restart left partly deleted). `lost`: it stopped when the
 * host restarted; `stale`: the host isn't answering; both show as last seen. `short`: more follows below it, so its list
 * takes less height.
 */
function RunView({
  run,
  rows,
  planned,
  home,
  lost,
  stale,
  short,
}: {
  run: CleanupPruneRun;
  rows: ReadonlyMap<string, CleanupWorktree>;
  planned: ReadonlyMap<string, CleanupRebuildFolder>;
  home?: string;
  lost?: Lost;
  stale?: boolean;
  short?: boolean;
}) {
  const t = runTotals(run);
  const pct = t.planned > 0 ? Math.min(100, (t.freed / t.planned) * 100) : t.of > 0 ? (t.done / t.of) * 100 : 0;
  const whole = t.finished && !run.stopped && !lost;
  const list = useRef<HTMLUListElement>(null);
  // Moves with each folder while it runs; once over, settles on the one left partly deleted.
  const focus = t.current ? folderKey(t.current.worktree, t.current.folder) : `${t.done}:${t.stopped}:${lost?.aside.size ?? 0}`;
  useEffect(() => {
    const box = list.current;
    const el = box?.querySelector<HTMLElement>('[data-focus="cut"]') ?? box?.querySelector<HTMLElement>("[data-focus]");
    if (box && el) box.scrollTop = el.offsetTop - box.clientHeight / 2;
  }, [focus]);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline gap-2">
          <span className="font-display text-2xl font-bold text-ink tabular">{formatBytes(t.freed)}</span>
          <span className="text-xs font-semibold text-mute">
            freed{t.planned > 0 && ` of ${formatBytes(t.planned)}`}
          </span>
          {/* While it runs, the folders through; once over, the ones deleted. */}
          <span className="ml-auto text-2xs text-mute-2 tabular">{t.finished || lost ? `${t.went}/${t.of} deleted` : `${t.done}/${t.of} folder${t.of === 1 ? "" : "s"}`}</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-ink/8" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <div
            className={cn("h-full rounded-full transition-[width] duration-500", whole ? "bg-done" : run.stopped || lost ? "bg-warn" : "bg-accent")}
            style={{ width: `${whole && t.kept < t.of ? 100 : pct}%` }}
          />
        </div>
      </div>
      <ul ref={list} className={cn("relative flex flex-col gap-2 overflow-auto", short ? "max-h-[30dvh]" : "max-h-[46dvh]")}>
        {run.worktrees.map((w) => {
          const row = rows.get(w.path);
          return (
            <li key={w.path} className="rounded-lg bg-ink/[0.03] px-3 py-2 shadow-hairline">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-sm font-bold text-ink" title={tildify(w.path, home)}>
                  {row ? worktreeName(row) : worktreeName({ path: w.path })}
                </span>
                {w.freed > 0 && <span className="shrink-0 font-mono text-xs text-ink-2 tabular">{formatBytes(w.freed)}</span>}
              </div>
              {w.error && <p className="mt-0.5 text-xs text-warn">Left as it was: {whyNotNow(w.path, w.error)}</p>}
              <ul className="mt-1 flex flex-col gap-0.5">
                {w.folders.map((f) => (
                  <FolderRun key={f.path} f={f} planned={planned.get(folderKey(w.path, f.path))?.bytes} lost={lost} stale={stale} aside={lost?.aside.has(folderKey(w.path, f.path))} />
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Folders prunes set aside and didn't finish deleting, as the host lists them, and Remove what is left. */
function Leftovers({ leftovers, rows, now, removing, onRemove }: { leftovers: readonly CleanupPruneLeftover[]; rows: ReadonlyMap<string, CleanupWorktree>; now: number; removing: boolean; onRemove(): void }) {
  const one = leftovers.length === 1;
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-warn/8 px-3 py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]">
      <p className="text-xs text-ink-2">
        <b className="text-ink">{one ? "One folder is" : `${leftovers.length} folders are`} partly deleted</b>, set aside under another name beside where {one ? "it was" : "they were"}.{" "}
        {one ? "Its old name is free: the next build or install makes it again." : "Their old names are free: the next build or install makes them again."}
      </p>
      <ul className="flex flex-col gap-0.5">
        {leftovers.map((l) => {
          const row = rows.get(l.worktree);
          return (
            <li key={`${l.worktree}\u0000${l.name}`} className="flex min-w-0 items-baseline gap-2 text-xs" title={`${l.worktree}/${l.path.includes("/") ? `${l.path.slice(0, l.path.lastIndexOf("/"))}/` : ""}${l.name}`}>
              <span className="shrink-0 font-mono font-semibold text-ink">{folderName(l.path)}</span>
              <span className="min-w-0 flex-1 truncate text-mute-2">
                {row ? worktreeName(row) : worktreeName({ path: l.worktree })} · set aside {ago(now - l.at)}
                {l.rebuild && ` · ${l.rebuild}`}
              </span>
              <span className="shrink-0 font-mono text-mute-2 tabular">≈ {formatBytes(l.bytes)} left</span>
            </li>
          );
        })}
      </ul>
      <Button size="sm" variant="secondary" icon={<Trash2 />} className="self-start" loading={removing} onClick={onRemove}>
        Remove what is left
      </Button>
    </div>
  );
}

type Phase = { name: "checking" } | { name: "preview"; plan: CleanupPrunePlan } | { name: "failed"; error: string } | { name: "run" };

/**
 * Mounted once by the Cleanup page for its host. Opened by a row's Prune, "Prune all idle" and the low-disk notice
 * (`openPrune`), or on the host's prune and what it left (`watchPrune`, the Disk tile's Show).
 */
export function PruneDialog({ hostId, hostName, home, rows, prune }: { hostId: string; hostName: string; home?: string; rows: readonly CleanupWorktree[]; prune: PruneQuery }) {
  const ask = usePruneDialog((s) => (s.ask?.hostId === hostId ? s.ask : null));
  const watching = usePruneDialog((s) => s.watch === hostId);
  const [phase, setPhase] = useState<Phase>({ name: "checking" });
  const [off, setOff] = useState<Unticked>(() => new Set());
  // Retry after a failed preview asks the host again.
  const [retry, setRetry] = useState(0);
  const [acting, setActing] = useState<"start" | "stop" | "remove" | null>(null);
  // The confirmed folders as the preview showed them (by `folderKey`): the run's waiting rows, what rebuilds them.
  const [planned, setPlanned] = useState<ReadonlyMap<string, CleanupRebuildFolder>>(() => new Map());
  const now = useNow(prune.stale ? 1_000 : 30_000);
  const byPath = new Map(rows.map((w) => [w.path, w]));

  // A new ask (or Retry): the host says what goes now; folders nothing says how to make again start unticked.
  useEffect(() => {
    if (!ask) return;
    let live = true;
    setPhase({ name: "checking" });
    core
      .host(ask.hostId)
      .call("cleanup.prunePlan", { worktrees: ask.worktrees })
      .then(
        (plan) => {
          if (!live) return;
          setOff(defaultUnticked(plan));
          setPhase({ name: "preview", plan });
        },
        (e: unknown) => live && setPhase({ name: "failed", error: describeError(e).title }),
      );
    return () => {
      live = false;
    };
  }, [ask, retry]);

  const open = !!ask || watching;
  const run = prune.run;
  // The host's prune: the one confirmed here (Remove what is left's after it), or (Show) the host's; once the host
  // lost it in a restart, as last seen.
  const showRun = run !== undefined && (watching || phase.name === "run");
  const going = showRun && run.finishedAt === undefined && !prune.interrupted;

  // The plan's worktrees named by the page's rows (their branches).
  const items = phase.name === "preview" ? plannedOf(phase.plan, rows) : [];
  const failed = (what: string, e: unknown) => {
    const err = toApiError(e);
    toast({ title: `Couldn't ${what} on ${hostName}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
  };
  const confirm = async () => {
    const targets = pruneTargets(items, off);
    if (targets.length === 0) return;
    setActing("start");
    setPlanned(new Map(items.flatMap(({ planned: p }) => p.folders.map((f) => [folderKey(p.path, f.path), f] as const))));
    try {
      await prune.start(targets);
      setPhase({ name: "run" });
    } catch (e) {
      failed("prune", e);
    } finally {
      setActing(null);
    }
  };
  const stop = async () => {
    setActing("stop");
    try {
      await prune.stop();
    } catch (e) {
      failed("stop the prune", e);
    } finally {
      setActing(null);
    }
  };
  const removeLeft = async () => {
    const left = prune.leftovers;
    setActing("remove");
    // What each was, for the run's waiting rows and what makes it again.
    setPlanned((m) => new Map([...m, ...left.map((l): [string, CleanupRebuildFolder] => [folderKey(l.worktree, l.path), { path: l.path, rebuild: l.rebuild, bytes: l.bytes, shared: 0, files: 0 }])]));
    try {
      await prune.removeLeftovers(left.map((l) => l.name));
      setPhase({ name: "run" });
    } catch (e) {
      failed("remove what is left", e);
    } finally {
      setActing(null);
    }
  };
  // What makes a folder of the run again: as the preview said, else (a run reopened) as the rows or the leftovers say.
  const rebuildOf = (worktree: string, folder: string): CleanupRebuildFolder[] => {
    const f =
      planned.get(folderKey(worktree, folder)) ??
      byPath.get(worktree)?.pruned?.folders.find((x) => x.path === folder) ??
      byPath.get(worktree)?.rebuildable?.folders.find((x) => x.path === folder);
    if (f) return [f];
    const l = prune.leftovers.find((x) => x.worktree === worktree && x.path === folder);
    return l ? [{ path: l.path, rebuild: l.rebuild, bytes: l.bytes, shared: 0, files: 0 }] : [];
  };
  // Shown once no run goes (the host prunes one run at a time).
  const leftovers = prune.leftovers.length > 0 && <Leftovers leftovers={prune.leftovers} rows={byPath} now={now} removing={acting === "remove"} onRemove={() => void removeLeft()} />;
  const stays = "The worktrees stay, with their branches, uncommitted changes and every other file.";

  let title = ask?.title ?? "Pruning";
  let icon = <Recycle />;
  let body;
  let footer;
  const done = (
    <Button variant="primary" onClick={closePrune} autoFocus>
      Done
    </Button>
  );
  const cancel = (
    <Button variant="secondary" onClick={closePrune}>
      Cancel
    </Button>
  );
  if (showRun) {
    const t = runTotals(run);
    // Lost in a restart: shown as last seen, but for what the host says this run set aside then (the truth, and newer).
    const mine = prune.interrupted ? prune.leftovers.filter((l) => l.at >= run.startedAt) : [];
    const lost: Lost | undefined = prune.interrupted ? { aside: new Set(mine.map((l) => folderKey(l.worktree, l.path))) } : undefined;
    title = lost ? `Stopped when ${hostName} restarted` : runTitle(run, formatBytes);
    icon = lost ? <TriangleAlert /> : run.stopped ? <CircleStop /> : t.finished ? <Check /> : <Recycle />;
    // What makes the folders that went (wholly or partly) again.
    const commands = rebuildCommands([
      ...run.worktrees.flatMap((w) => w.folders.filter((f) => f.state === "done" || f.state === "stopped" || (lost && f.state === "pruning")).flatMap((f) => rebuildOf(w.path, f.path))),
      ...mine.flatMap((l) => rebuildOf(l.worktree, l.path)),
    ]);
    // The folder being deleted when the host restarted: the one it set aside, else the one last seen.
    const cut = lost ? (mine[0] ? { worktree: mine[0].worktree, folder: mine[0].path } : t.current) : undefined;
    const cutName = cut && worktreeName(byPath.get(cut.worktree) ?? { path: cut.worktree });
    body = (
      <div className="flex flex-col gap-3 text-sm text-ink-2">
        {lost && (
          <p>
            The prune stopped when {hostName} restarted. As last seen, {t.went} of {t.of} folder{t.of === 1 ? "" : "s"} had gone ({formatBytes(t.freed)} freed).
            {cut && (
              <>
                {" "}
                <span className="font-mono">{folderName(cut.folder)}</span> in {cutName} was being deleted
                {mine.length > 0 ? ": it is partly deleted, what is left of it set aside below." : " when last seen and may be partly deleted."}
              </>
            )}
          </p>
        )}
        <RunView run={run} rows={byPath} planned={planned} home={home} lost={lost} stale={prune.stale} short={!going && (!!lost || prune.leftovers.length > 0)} />
        {prune.stale && (
          <p className="flex items-start gap-1.5 text-xs text-warn">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              As last seen{prune.seenAt !== undefined && ` ${ago(now - prune.seenAt)}`}: {hostName} isn't answering. This shows how far the prune got once {hostName} answers again.
            </span>
          </p>
        )}
        {!going && leftovers}
        <p className="text-xs text-mute">
          {going
            ? "Stop leaves the folder being deleted partly deleted and set aside; the rest stay as they are. Closing this leaves the prune running; the Disk tile shows how far it got."
            : `${stays}${commands.length > 0 ? ` The next build or install there makes the folders again (${commands.join(", ")}).` : ""}`}
        </p>
      </div>
    );
    footer = going ? (
      <div className="flex w-full items-center justify-end gap-2">
        <Button
          variant="secondary"
          icon={<CircleStop />}
          loading={acting === "stop" || prune.stopping}
          disabled={prune.stale}
          title={prune.stale ? `${hostName} isn't answering` : "Stop after the entry being deleted; the rest stay as they are"}
          onClick={() => void stop()}
        >
          {prune.stopping ? "Stopping…" : "Stop"}
        </Button>
        <Button variant="secondary" onClick={closePrune} autoFocus>
          Hide
        </Button>
      </div>
    ) : (
      <div className="flex w-full justify-end">{done}</div>
    );
  } else if (watching && !ask) {
    // Shown from the Disk tile with no run to show: what earlier prunes left, else nothing.
    title = prune.leftovers.length > 0 ? "Left by a stopped prune" : "Pruning";
    body = (
      <div className="flex flex-col gap-3 text-sm text-ink-2">
        {leftovers || <p>Nothing is being pruned on {hostName} now.</p>}
        {prune.leftovers.length > 0 && <p className="text-xs text-mute">{stays}</p>}
      </div>
    );
    footer = <div className="flex w-full justify-end">{done}</div>;
  } else if (phase.name === "preview") {
    const totals = planTotals(items, off);
    const nothing = items.every((i) => i.planned.error || i.planned.folders.length === 0);
    const all = items.flatMap(({ planned: p }) => (p.error ? [] : p.folders.map((f) => folderKey(p.path, f.path))));
    const commands = rebuildCommands(items.flatMap(({ planned: p }) => (p.error ? [] : p.folders)));
    body = (
      <div className="flex flex-col gap-3 text-sm text-ink-2">
        {nothing ? (
          <p>Nothing to prune on {hostName} now: {items.length === 1 ? "this worktree is" : "these worktrees are"} in use, or hold no folder a build or an install makes again.</p>
        ) : (
          <p>
            Deletes just these folders. The worktrees stay, with their branches, uncommitted changes and every other file (<span className="font-mono">.env</span> too).
            {commands.length > 0 && <> The next build or install there makes them again ({commands.join(", ")}).</>}
          </p>
        )}
        {all.length > 1 && (
          <div className="flex items-center gap-2 px-1 text-2xs text-mute-2">
            <span className="tabular">
              {totals.folders} of {all.length} folders
            </span>
            <button type="button" className="relative ml-auto touch-hit rounded-sm font-semibold text-mute focus-ring hover:text-ink" onClick={() => setOff(off.size > 0 ? new Set() : new Set(all))}>
              {off.size > 0 ? "Tick all" : "Untick all"}
            </button>
          </div>
        )}
        <div className="max-h-[52dvh] overflow-auto">
          <Preview items={items} off={off} setOff={setOff} home={home} hostName={hostName} now={now} />
        </div>
      </div>
    );
    footer = (
      <div className="flex w-full items-center justify-end gap-2">
        {cancel}
        {!nothing && (
          <Button variant="primary" icon={<Recycle />} loading={acting === "start"} disabled={totals.folders === 0} onClick={() => void confirm()}>
            {totals.folders === 0 ? "Prune" : `Prune ${size(totals.bytes, totals.partial, totals.scanned)}`}
          </Button>
        )}
      </div>
    );
  } else if (phase.name === "failed") {
    body = <p className="text-sm text-error/90">Couldn't ask {hostName} what can go: {phase.error}</p>;
    footer = (
      <div className="flex w-full items-center justify-end gap-2">
        {cancel}
        <Button variant="primary" icon={<RotateCw />} onClick={() => setRetry((n) => n + 1)} autoFocus>
          Retry
        </Button>
      </div>
    );
  } else {
    body = (
      <div className="flex flex-col gap-2" aria-busy>
        <p className="flex items-center gap-2 text-sm text-mute">
          <Spinner /> {phase.name === "run" ? `Starting on ${hostName}…` : `Checking what can go on ${hostName}…`}
        </p>
        <Skeleton className="h-16 rounded-lg" />
        {(ask?.worktrees.length ?? 0) > 1 && <Skeleton className="h-16 rounded-lg" />}
      </div>
    );
    footer = <div className="flex w-full justify-end">{cancel}</div>;
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={(o) => !o && closePrune()} title={title} icon={icon} width={600} footer={footer}>
      {body}
    </ResponsiveDialog>
  );
}
