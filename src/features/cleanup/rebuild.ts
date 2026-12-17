import type {
  CleanupPruneLeftover,
  CleanupPrunePlan,
  CleanupPrunePlanned,
  CleanupPruneRun,
  CleanupPruneStatus,
  CleanupPruneTarget,
  CleanupPruned,
  CleanupRebuildFolder,
  CleanupReport,
  CleanupWorktree,
  HostKind,
} from "@/core/gen";
import { versionBelow } from "@/features/hosts/version";

/*
 * Rebuildable folders on the Cleanup page (hosts ≥ 0.10.0, `CleanupReport.prune`): what of an idle worktree a build or an
 * install makes again (`target/`, `node_modules/`, `.venv/` that git ignores whole), pruned after a preview while the
 * worktree, its branch, its uncommitted changes and `.env` stay. Pure, so the page, the low-disk notice and their tests
 * agree.
 */

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** A row shows its rebuildable folders from this much on ("4.2 GB rebuildable"). */
export const SHOWN_FROM = 100 * MB;
/** The low-disk notice offers pruning from this much on. */
export const NOTICE_FROM = GB;
/** The worktrees the low-disk notice links to at most: the biggest. */
export const NOTICE_MAX = 5;
/**
 * "Prune all idle" asks for a plan of the biggest idle worktrees only, at most this many: the host plans 200 at most, 4
 * at a time within 22 s, and leaves the rest of a plan that runs out of time (`timeout`).
 */
export const PRUNE_ALL_MAX = 50;
/** "Prune all idle" leaves worktrees with less rebuildable than this out of its plan. */
export const PRUNE_ALL_FROM = 10 * MB;
/** tf-hostd from this version on prunes, and answers `cleanup.worktrees {peek}` without starting a scan. */
export const PRUNE_MIN_HOSTD = "0.10.0";

/** The host prunes rebuildable folders (tf-hostd ≥ 0.10.0). */
export function prunes(report: CleanupReport | undefined): boolean {
  return report?.prune === true;
}

/**
 * The low-disk notice may ask this host for its report (`peek`: as it is, no scan): its tf-hostd is known to be
 * 0.10.0 or newer (the demo host always is). Older ones ignore `peek` and may start a scan, so they are never asked.
 */
export function peeksReport(kind: HostKind | undefined, hostdVersion: string | undefined): boolean {
  return kind === "demo" || (!!hostdVersion && !versionBelow(hostdVersion, PRUNE_MIN_HOSTD));
}

/** No agent is in it and its folder is there: the host measures what of it is rebuildable. */
export function idle(w: CleanupWorktree): boolean {
  return !w.missing && !w.busy && w.agents === 0;
}

/** What pruning an idle worktree frees, as the last scan measured it; 0 for one in use. */
export function rebuildableBytes(w: CleanupWorktree): number {
  return idle(w) ? (w.rebuildable?.bytes ?? 0) : 0;
}

/** The row says "4.2 GB rebuildable" with its Prune. */
export function showsRebuildable(w: CleanupWorktree): boolean {
  return rebuildableBytes(w) >= SHOWN_FROM;
}

export interface PruneSet {
  /** Biggest first. */
  items: CleanupWorktree[];
  bytes: number;
}

function setOf(worktrees: CleanupWorktree[], min: number, max = Number.POSITIVE_INFINITY): PruneSet {
  const items = worktrees
    .filter((w) => rebuildableBytes(w) >= min)
    .sort((a, b) => rebuildableBytes(b) - rebuildableBytes(a) || a.path.localeCompare(b.path))
    .slice(0, max);
  return { items, bytes: items.reduce((n, w) => n + rebuildableBytes(w), 0) };
}

export interface PruneAllSet extends PruneSet {
  /** Every idle worktree with anything rebuildable: what the Disk tile counts and hatches. */
  idle: { worktrees: number; bytes: number };
  /** More idle worktrees hold {@link PRUNE_ALL_FROM} or more than the plan takes: `items` are the biggest only. */
  capped: boolean;
}

/**
 * "Prune all idle": the idle worktrees with {@link PRUNE_ALL_FROM} or more rebuildable, the biggest first, at most
 * {@link PRUNE_ALL_MAX}; with what every idle worktree holds.
 */
export function pruneAllSet(report: CleanupReport | undefined): PruneAllSet {
  const idle = setOf((report?.repos ?? []).flatMap((r) => r.worktrees), 1);
  // Biggest first: the ones worth offering lead.
  const worth = idle.items.findIndex((w) => rebuildableBytes(w) < PRUNE_ALL_FROM);
  const offered = worth === -1 ? idle.items.length : worth;
  const items = idle.items.slice(0, Math.min(offered, PRUNE_ALL_MAX));
  return {
    items,
    bytes: items.reduce((n, w) => n + rebuildableBytes(w), 0),
    idle: { worktrees: idle.items.length, bytes: idle.bytes },
    capped: offered > items.length,
  };
}

/** What the low-disk notice links to: the biggest idle ones a row shows, at most {@link NOTICE_MAX}. */
export function biggestSet(report: CleanupReport | undefined): PruneSet {
  return setOf((report?.repos ?? []).flatMap((r) => r.worktrees), SHOWN_FROM, NOTICE_MAX);
}

/** A folder as the page writes it: `target/`, `web/node_modules/`. */
export function folderName(path: string): string {
  return `${path}/`;
}

/** "a, b and c". */
function and(parts: string[]): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What makes the folders again, each once in order: `cargo build`, `bun install`. */
export function rebuildCommands(folders: readonly CleanupRebuildFolder[]): string[] {
  return [...new Set(folders.map((f) => f.rebuild).filter((r): r is string => !!r))];
}

/** Folders as a line names them: "target/ and node_modules/", "a/, b/ and 2 more". */
function namesOf(folders: readonly CleanupRebuildFolder[]): string {
  const names = folders.map((f) => folderName(f.path));
  return and(names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names);
}

/**
 * What makes a pruned worktree's folders again, in a line (the row's, after "Pruned 1.2 GB just now · "): "the next
 * build or install makes target/ and node_modules/ again (cargo build, bun install)". Nothing makes them by itself: a
 * resume runs no install. Folders without a command are caches their tool's next run makes again; one with no build or
 * lock file beside it (`noManifest`, ticked by hand) is named apart.
 */
export function prunedLine(pruned: CleanupPruned): string {
  const made = pruned.folders.filter((f) => !f.noManifest);
  const loose = pruned.folders.filter((f) => f.noManifest);
  const commands = rebuildCommands(made);
  const parts = made.length > 0 ? [`the next build or install makes ${namesOf(made)} again${commands.length > 0 ? ` (${commands.join(", ")})` : ""}`] : [];
  if (loose.length > 0) parts.push(`${namesOf(loose)} had no build or lock file beside ${loose.length === 1 ? "it" : "them"}`);
  return parts.join("; ");
}

/** The selection of a preview: what is unticked, by worktree and folder. */
export type Unticked = ReadonlySet<string>;

export const folderKey = (worktree: string, folder: string) => `${worktree}\u0000${folder}`;

/**
 * What a preview leaves unticked at first: folders nothing beside or above them says how to make again (`noManifest`:
 * a virtualenv made by hand, release artifacts). Every other folder starts ticked.
 */
export function defaultUnticked(plan: CleanupPrunePlan): Unticked {
  return new Set(plan.worktrees.flatMap((p) => (p.error ? [] : p.folders.filter((f) => f.noManifest).map((f) => folderKey(p.path, f.path)))));
}

/** One worktree of a preview as the confirm lists it. */
export interface PlannedWorktree {
  planned: CleanupPrunePlanned;
  /** The page's row of it (its branch, its repository). */
  worktree?: CleanupWorktree;
}

export interface PlanTotals {
  /** Worktrees with a ticked folder. */
  worktrees: number;
  folders: number;
  bytes: number;
  /** A ticked folder's measurement stopped at its budget: at least `bytes`. */
  partial: boolean;
  /** A ticked folder's size is the last scan's (`scannedAt`, the plan ran out of time): about `bytes`. */
  scanned: boolean;
  /** Worktrees nothing is pruned in now (in use, gone, not a linked worktree, not looked at in time). */
  refused: number;
}

/** What the ticked folders of a preview free. */
export function planTotals(items: readonly PlannedWorktree[], off: Unticked): PlanTotals {
  const t: PlanTotals = { worktrees: 0, folders: 0, bytes: 0, partial: false, scanned: false, refused: 0 };
  for (const { planned } of items) {
    if (planned.error) {
      t.refused += 1;
      continue;
    }
    const ticked = planned.folders.filter((f) => !off.has(folderKey(planned.path, f.path)));
    if (ticked.length === 0) continue;
    t.worktrees += 1;
    t.folders += ticked.length;
    for (const f of ticked) {
      t.bytes += f.bytes;
      t.partial ||= !!f.partial;
      t.scanned ||= f.scannedAt !== undefined;
    }
  }
  return t;
}

/** The plan's worktrees with the page's rows, in the order asked, and those with nothing to prune last. */
export function plannedOf(plan: CleanupPrunePlan, rows: readonly CleanupWorktree[]): PlannedWorktree[] {
  const byPath = new Map(rows.map((w) => [w.path, w]));
  const items = plan.worktrees.map((planned) => ({ planned, worktree: byPath.get(planned.path) }));
  const empty = (p: PlannedWorktree) => (p.planned.error || p.planned.folders.length === 0 ? 1 : 0);
  return items.map((p, i) => ({ p, i })).sort((a, b) => empty(a.p) - empty(b.p) || a.i - b.i).map(({ p }) => p);
}

/** What `cleanup.prune` deletes: the ticked folders, as the plan named them. */
export function pruneTargets(items: readonly PlannedWorktree[], off: Unticked): CleanupPruneTarget[] {
  return items.flatMap(({ planned, worktree }) => {
    if (planned.error) return [];
    const folders = planned.folders
      .filter((f) => f.id !== undefined && !off.has(folderKey(planned.path, f.path)))
      .map((f) => ({ path: f.path, id: f.id as string, bytes: f.bytes }));
    return folders.length > 0 ? [{ path: planned.path, repoRoot: worktree?.repoRoot, folders }] : [];
  });
}

export interface RunTotals {
  /** Folders through so far (deleted, left or stopped), of all. */
  done: number;
  of: number;
  /** Folders deleted. */
  went: number;
  freed: number;
  planned: number;
  /** Folders left as they were (changed since the preview, in use, not started before a Stop). */
  kept: number;
  /** Folders deleted with entries left inside. */
  partly: number;
  /** Folders stopped while being deleted: partly deleted, what is left set aside. */
  stopped: number;
  finished: boolean;
  /** The worktree and folder being deleted now (as last seen). */
  current?: { worktree: string; folder: string };
}

export function runTotals(run: CleanupPruneRun): RunTotals {
  const t: RunTotals = { done: 0, of: 0, went: 0, freed: run.freed, planned: run.planned, kept: 0, partly: 0, stopped: 0, finished: run.finishedAt !== undefined };
  for (const w of run.worktrees) {
    for (const f of w.folders) {
      t.of += 1;
      if (f.state === "done" || f.state === "kept" || f.state === "stopped") t.done += 1;
      if (f.state === "done") t.went += 1;
      if (f.state === "kept") t.kept += 1;
      if (f.state === "stopped") t.stopped += 1;
      if (f.state === "done" && f.left > 0) t.partly += 1;
      if (f.state === "pruning") t.current = { worktree: w.path, folder: f.path };
    }
  }
  return t;
}

/**
 * The run in a line: "Pruning… 3.1 GB freed", "Freed 12.4 GB", "Stopped · freed 1.2 GB of 4.0 GB", "Nothing was
 * pruned"; a run removing what prunes left, "Removing what is left…". `size` formats bytes.
 */
export function runTitle(run: CleanupPruneRun, size: (bytes: number) => string): string {
  const t = runTotals(run);
  if (!t.finished) {
    if (run.stopped) return "Stopping…";
    const doing = run.leftovers ? "Removing what is left…" : "Pruning…";
    return t.freed > 0 ? `${doing} ${size(t.freed)} freed` : doing;
  }
  if (run.stopped) return `Stopped · freed ${size(t.freed)}${t.planned > 0 ? ` of ${size(t.planned)}` : ""}`;
  if (t.freed > 0) return `Freed ${size(t.freed)}`;
  return t.kept === t.of ? "Nothing was pruned" : "Pruned";
}

/** The prune run the page shows (`usePruneRun`): the host's, else the last one seen during the visit. */
export interface PruneView {
  run?: CleanupPruneRun;
  /**
   * `run` stopped when the host's tf-hostd restarted mid-way (runs live in its memory: it answered without it, or with
   * another run): it never finished, and its folders are as last seen.
   */
  interrupted?: boolean;
  /** Asking the host failed since `run` was last seen going (`seenAt`): its progress is as last seen. */
  stale?: boolean;
  /** When the host last answered with `run`. */
  seenAt?: number;
  /** Folders prunes set aside and did not finish deleting, as the host lists them (`CleanupPruneStatus.leftovers`). */
  leftovers: CleanupPruneLeftover[];
  /** Runs seen ending during the visit, an interrupted one too (the page then asks for the report again). */
  ended: number;
}

export const NO_PRUNE: PruneView = { leftovers: [], ended: 0 };

/** The run shown is still going, as far as the page knows: not finished, not lost in a restart. */
export function pruneGoing(view: PruneView): boolean {
  return view.run !== undefined && view.run.finishedAt === undefined && !view.interrupted;
}

/**
 * The view once the host answered at `at` (`cleanup.pruneStatus`, or the `cleanup.prune*` call that started or stopped
 * a run): the host's run, else the last one seen. A run seen going that the host answers without (no run, or another
 * one that is not going) stopped when its tf-hostd restarted: it stays shown, `interrupted`, and counts as ended.
 * Another run going is followed (the host prunes again: Remove what is left, another device).
 */
export function pruneAnswered(prev: PruneView, answer: CleanupPruneStatus, at: number): PruneView {
  const leftovers = answer.leftovers ?? [];
  const now = answer.run;
  const same = now !== undefined && prev.run !== undefined && now.startedAt === prev.run.startedAt;
  const lost = pruneGoing(prev) && !same;
  if (now && (same || now.finishedAt === undefined || (!lost && !prev.interrupted))) {
    const ended = lost || (pruneGoing(prev) && now.finishedAt !== undefined);
    return { run: now, seenAt: at, leftovers, ended: prev.ended + (ended ? 1 : 0) };
  }
  return { run: prev.run, interrupted: prev.interrupted || lost || undefined, seenAt: prev.seenAt, leftovers, ended: prev.ended + (lost ? 1 : 0) };
}

/** The view once asking the host failed (or it went offline): a run still going is shown as last seen. */
export function pruneUnanswered(prev: PruneView): PruneView {
  return pruneGoing(prev) && !prev.stale ? { ...prev, stale: true } : prev;
}

const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 15_000;

/** After `failures` asks in a row failed while a run was going, ask again in this long: 1 s, doubling, at most 15 s. */
export function pruneRetryIn(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
}
