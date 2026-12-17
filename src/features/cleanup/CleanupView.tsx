import { CircleStop, FolderGit2, HardDrive, Recycle, RotateCw, Server, Sparkles, Trash2, TriangleAlert, WifiOff } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { navigate, toApiError, useCore, useHostIds, useHostState, useHosts } from "@/core";
import { forgeWords } from "@/core/forge";
import type { CleanupOwner, CleanupPruneLeftover, CleanupPruneRun, CleanupRepo, CleanupWorktree } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, EmptyState, IconButton, PageHeader, SegmentedControl, Select, Skeleton, Spinner, Tile, Tooltip, cn, toast, useIsMobile, useNow } from "@/design";
import { OutdatedHost } from "@/features/automations/parts";
import { ChatCleanup } from "@/features/chats/ChatCleanup";
import { HostPicker } from "@/features/dispatch/RepoBar";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { tildify } from "@/features/workspace/shared/paths";
import { deleteAll, removeMany, removeOne } from "./actions";
import { AgentSection } from "./AgentSection";
import { AutomationSection } from "./AutomationSection";
import { backgroundNote, followsScan } from "./background";
import { type BulkKind, STALE_DAYS, ago, bulkSet, classify, repoForge, sortForPage, staleCutoff, totals } from "./classify";
import { type DeleteAllOutcome, deletesAll, worktreeName } from "./deleteAll";
import { DeleteAllButton, DeleteAllResults } from "./DeleteAllDialogs";
import { type AgentGroup, type AutomationGroup, groupByAutomation, groupByOwner, ownerLabel } from "./groups";
import { diskLevel } from "./disk";
import { IdleShellsSection } from "./IdleShellsSection";
import { PruneDialog } from "./PruneDialog";
import { openPrune, watchPrune } from "./pruneStore";
import { type PruneAllSet, pruneAllSet, prunes, runTitle } from "./rebuild";
import { StorageSection } from "./StorageSection";
import { type CleanupGrouping, useCleanupPrefs } from "./store";
import { useCleanupReport, useCleanupStorage, usePruneRun } from "./useCleanup";
import { WorktreeRow, useRepoForge } from "./WorktreeRow";

/** The Disk tile's prune part (hosts ≥ 0.10.0): what the idle worktrees could free, a prune that runs, what one left. */
interface DiskPrune {
  set: PruneAllSet;
  /** The host's prune while it goes. */
  running?: CleanupPruneRun;
  /** `running` is as last seen: the host isn't answering. */
  stale: boolean;
  stopping: boolean;
  /** Folders prunes set aside and didn't finish deleting. */
  leftovers: CleanupPruneLeftover[];
  /** Why "Prune all idle" waits (the host is offline, its report is from before this visit). */
  off?: string;
  onPruneAll(): void;
  onShowRun(): void;
  onStop(): void;
}

/**
 * Free space of the host's home file system, with the low-disk level's tone; on hosts that prune, the part of it idle
 * worktrees' rebuildable folders take (hatched) with "Prune all idle" (the biggest only on hosts with many), a prune's
 * progress with Stop while it runs, and what a stopped one left.
 */
function DiskTile({ hostId, prune }: { hostId: string; prune?: DiskPrune }) {
  const free = useCore((s) => s.hosts[hostId]?.state.health?.diskFree);
  const total = useCore((s) => s.hosts[hostId]?.state.health?.diskTotal);
  if (free === undefined || total === undefined || total <= 0) return null;
  const level = diskLevel(free, total);
  const used = Math.min(100, Math.max(0, (1 - free / total) * 100));
  const idle = prune?.set.idle;
  const running = prune?.running;
  const left = prune?.leftovers ?? [];
  // The rebuildable part of what is used, at its end (what pruning would hand back).
  const back = idle && used > 0 ? Math.min(100, (idle.bytes / total / (used / 100)) * 100) : 0;
  return (
    <Tile data-status={level === "ok" ? undefined : level === "critical" ? "error" : "needs-you"} className="flex flex-col gap-1.5 p-4 max-md:p-3.5">
      <div className="kicker flex items-center gap-1.5">
        <HardDrive className="size-3.5" /> Disk
      </div>
      <div className="font-display text-lg font-bold tabular">
        {formatBytes(free)} <span className="text-xs font-semibold text-mute">free of {formatBytes(total)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-ink/8">
        <div className={cn("relative h-full overflow-hidden rounded-full", level === "ok" ? "bg-done" : "st-bg")} style={{ width: `${used}%` }}>
          {back > 0 && (
            <div
              className="absolute inset-y-0 right-0 bg-[repeating-linear-gradient(135deg,var(--color-sheet-1)_0_2px,transparent_2px_5px)] opacity-80"
              style={{ width: `${Math.max(back, 1.5)}%` }}
              title="Rebuildable folders in idle worktrees"
            />
          )}
        </div>
      </div>
      {level !== "ok" && <p className="text-2xs font-semibold st-text">{level === "critical" ? "Almost full: builds and agents start failing." : "Running low."}</p>}
      {prune && running ? (
        <div className="mt-auto flex items-center gap-2 pt-1 text-xs text-ink-2">
          {prune.stale ? <TriangleAlert className="size-3.5 shrink-0 text-warn" aria-hidden /> : <Spinner />}
          <span className="min-w-0 flex-1 truncate tabular" title={prune.stale ? "As last seen: the host isn't answering" : undefined}>
            {runTitle(running, formatBytes)}
            {prune.stale && <span className="text-mute-2"> · as last seen</span>}
          </span>
          <Button size="sm" variant="ghost" icon={<CircleStop />} loading={prune.stopping} disabled={prune.stale} onClick={prune.onStop}>
            Stop
          </Button>
          <Button size="sm" variant="ghost" onClick={prune.onShowRun}>
            Show
          </Button>
        </div>
      ) : (
        prune &&
        (left.length > 0 || prune.set.items.length > 0) && (
          <div className="mt-auto flex flex-col gap-1.5 pt-1">
            {left.length > 0 && (
              <p className="flex items-center gap-1.5 text-2xs text-warn">
                <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">A stopped prune left {left.length === 1 ? "a folder" : `${left.length} folders`} partly deleted</span>
                <Button size="sm" variant="ghost" className="-my-1 h-6" onClick={prune.onShowRun}>
                  Show
                </Button>
              </p>
            )}
            {prune.set.items.length > 0 && idle && (
              <>
                <p className="flex items-center gap-1.5 text-2xs text-mute">
                  <Recycle className="size-3.5 shrink-0 text-accent-ink" aria-hidden />
                  <span>
                    <b className="font-semibold text-ink-2 tabular">{formatBytes(idle.bytes)}</b> rebuildable in {idle.worktrees} idle worktree
                    {idle.worktrees === 1 ? "" : "s"}
                  </span>
                </p>
                <Tooltip
                  content={
                    prune.off ??
                    `Delete just their build output and installs (target/, node_modules/, .venv/, …); the worktrees stay.${prune.set.capped ? ` The ${prune.set.items.length} biggest (${formatBytes(prune.set.bytes)}) at a time.` : ""} Shows exactly what goes first.`
                  }
                >
                  <span className="self-start">
                    <Button size="sm" variant={level === "ok" ? "secondary" : "primary"} icon={<Recycle />} disabled={!!prune.off} onClick={prune.onPruneAll}>
                      {prune.set.capped ? `Prune the ${prune.set.items.length} biggest…` : "Prune all idle…"}
                    </Button>
                  </span>
                </Tooltip>
              </>
            )}
          </div>
        )
      )}
    </Tile>
  );
}

interface BulkTileProps {
  title: string;
  about: string;
  count: number;
  held: number;
  bytes: number;
  label: string;
  disabled: boolean;
  progress: string | null;
  onRun(): void;
  children?: ReactNode;
}

function BulkTile({ title, about, count, held, bytes, label, disabled, progress, onRun, children }: BulkTileProps) {
  return (
    <Tile className="flex flex-col gap-1.5 p-4 max-md:p-3.5">
      <div className="kicker">{title}</div>
      <div className="font-display text-lg font-bold tabular">
        {count} <span className="text-xs font-semibold text-mute">worktree{count === 1 ? "" : "s"}{bytes > 0 ? ` · ${formatBytes(bytes)}` : ""}</span>
      </div>
      <p className="text-2xs text-mute-2">
        {about}
        {held > 0 && ` ${held} more left alone (uncommitted changes, locked, unsaved commits, or an automation's own worktree).`}
      </p>
      {children}
      <Button size="sm" variant="danger" icon={progress ? <Spinner /> : <Trash2 />} className="mt-auto self-start" disabled={disabled || count === 0} onClick={onRun}>
        {progress ?? label}
      </Button>
    </Tile>
  );
}

function RepoSection({
  hostId,
  repo,
  owners,
  home,
  now,
  staleDays,
  removing,
  onDelete,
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
  repo: CleanupRepo;
  /** The report's owners by key (hosts ≥ 0.9.0): rows name the agent they belong to. */
  owners?: ReadonlyMap<string, CleanupOwner>;
  home?: string;
  now: number;
  staleDays: number;
  removing: ReadonlySet<string>;
  onDelete(w: CleanupWorktree): void;
  /** "Delete all": every linked worktree of the repository, whatever its state. */
  onDeleteAll(): void;
  /** Its progress ("Checking…", "Removing 2/5…"). */
  allProgress: string | null;
  /** Why "Delete all" is off: the host's tf-hostd predates it. */
  allOff?: string;
  /** Another bulk removal runs, or the report is not the host's current one yet. */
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
  const agentIds = useCore((s) => (s.hosts[hostId]?.state.agents ?? []).map((a) => a.id).join("\n"));
  const live = new Set(agentIds.split("\n"));
  const bytes = repo.worktrees.reduce((n, w) => n + (w.size ?? 0), 0);
  // a GitLab repository's merge requests ("merge requests unknown (glab … is missing on this host)")
  const words = forgeWords(repoForge(repo, useRepoForge(hostId, repo.root)));
  return (
    <section aria-label={repo.name} className="flex flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1">
        <h3 className="flex items-center gap-1.5 text-sm font-bold text-ink">
          <FolderGit2 className="size-4 text-mute" aria-hidden /> {repo.name}
        </h3>
        <span className="min-w-0 truncate font-mono text-2xs text-mute-2">{tildify(repo.root, home)}</span>
        <span className="ml-auto text-2xs text-mute">
          {repo.worktrees.length} worktree{repo.worktrees.length === 1 ? "" : "s"}
          {bytes > 0 && ` · ${formatBytes(bytes)}`}
          {repo.prError && ` · ${words.noun}s unknown (${repo.prError})`}
        </span>
        {repo.worktrees.length > 0 && (
          <DeleteAllButton count={repo.worktrees.length} progress={allProgress} disabled={disabled} off={allOff} onRun={onDeleteAll} />
        )}
      </div>
      {repo.error ? (
        <Tile className="px-4 py-3 text-xs text-error/90">{repo.error}</Tile>
      ) : (
        <Tile className="overflow-hidden p-0">
          <ol className="flex flex-col divide-y divide-line">
            {sortForPage(repo.worktrees, now, staleDays).map((w) => {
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
                  onDelete={() => onDelete(w)}
                  wait={wait}
                  forgetOff={forgetOff}
                  onPrune={onPrune && (() => onPrune(w))}
                  pruneOff={pruneOff}
                />
              );
            })}
          </ol>
        </Tile>
      )}
    </section>
  );
}

/**
 * Route `#/cleanup[/:hostId]`: one host's linked worktrees with their pull request, age, changes, size and
 * last agent; bulk "Delete merged/closed" and "Prune stale"; omp's own storage cleanup (never sessions).
 */
export function CleanupView({ hostId: routeHost }: { hostId?: string }) {
  const mobile = useIsMobile();
  const hostIds = useHostIds();
  const status = useHosts((s) => s.status);
  const profiles = useHosts((s) => s.profiles);
  const { lastHost, setLastHost, staleDays, setStaleDays, groupBy, setGroupBy } = useCleanupPrefs();
  const hostId =
    routeHost && hostIds.includes(routeHost)
      ? routeHost
      : lastHost && hostIds.includes(lastHost)
        ? lastHost
        : (hostIds.find((id) => status[id]?.phase === "online") ?? hostIds[0]);
  const hostName = profiles.find((p) => p.id === hostId)?.name ?? hostId ?? "";
  const home = useHostState(hostId ?? "")?.info.home;
  const phase = hostId ? (status[hostId]?.phase ?? "idle") : "idle";
  useEffect(() => {
    if (routeHost && routeHost === hostId) setLastHost(routeHost);
  }, [routeHost, hostId, setLastHost]);
  const pickHost = (id: string) => {
    setLastHost(id);
    navigate({ name: "cleanup", hostId: id }, { replace: true });
  };

  const q = useCleanupReport(hostId);
  const storage = useCleanupStorage(hostId);
  const pruning = usePruneRun(hostId, prunes(q.data));
  const now = useNow(60_000);
  const pruneEnded = pruning.ended;
  const reload = q.reload;
  // A prune that ended during the visit: the rows say what it pruned, and their sizes drop.
  useEffect(() => {
    if (pruneEnded > 0) reload();
  }, [pruneEnded, reload]);
  // A bulk removal: a tile's, a group's ("cleanable", "automation"), or a group's Delete all ("all", `checking` while
  // the host says what each worktree is now).
  const [removing, setRemoving] = useState<{
    hostId?: string;
    paths: Set<string>;
    bulk?: { which: BulkKind | "all"; group?: string | null; done: number; of: number; checking?: boolean };
  }>({
    paths: new Set(),
  });
  // The results of the last Delete all, shown until dismissed.
  const [allDone, setAllDone] = useState<{ hostId: string; about: string; outcome: DeleteAllOutcome } | null>(null);
  const busyPaths = removing.hostId === hostId ? removing.paths : new Set<string>();
  const bulkRun = removing.hostId === hostId ? removing.bulk : undefined;
  // Groups the user opened or closed; the rest follow the page's size (open while it is small).
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

  const report = q.data;
  const t = totals(report, now, staleDays);
  const shipped = bulkSet(report, "shipped", now, staleDays);
  const stale = bulkSet(report, "stale", now, staleDays);
  // This device's copy of the report (from before this visit, or of a host that is offline) is shown
  // but nothing is deleted on it: the host's current one decides. Hosts ≥ 0.9.6 answer at once from the
  // report they keep fresh by themselves, so this lasts a moment there.
  const wait = q.waiting ? `${hostName} is offline: deleting waits until it is back` : !q.fresh ? "Waits for the host's current report" : undefined;
  const scanning = !!report?.scanning && !wait;
  // A scan the page follows: one it asked for (Rescan, a report older than the host's interval), or any
  // scan of an older host; never the host's own background scan.
  const following = scanning && followsScan(report);
  // Hosts ≥ 0.9.6 check each worktree again right before removing it (`expect`), so their bulk actions act
  // at once; older hosts' wait for a running scan, as they always did.
  const bulkDisabled = (!q.revalidates && scanning) || !!bulkRun || !!wait;
  // An older tf-hostd knows no `forget`: it would delete a folder that came back instead of forgetting it.
  const forgetOff = q.revalidates ? undefined : `Update TeleFlock on ${hostName} to forget worktrees here: its tf-hostd could delete a folder that came back instead of forgetting it.`;
  // A group's Delete all needs `cleanup.plan` and `cleanup.remove {discard}` (tf-hostd ≥ 0.10.0).
  const allOff = q.fresh && !deletesAll(report) ? `Update TeleFlock on ${hostName} to delete a whole group whatever its state.` : undefined;
  // Hosts ≥ 0.9.0 say who each worktree belongs to; older ones are listed by repository only. The worktrees an
  // automation made are listed by automation instead, its own worktree among them.
  const byAgent = groupBy === "agent" && report?.owners !== undefined;
  const autoGroups = byAgent ? groupByAutomation(report, now, staleDays) : [];
  const groups = byAgent ? groupByOwner(report, now, staleDays, new Set(autoGroups.flatMap((g) => g.items.map((p) => p.worktree.path)))) : [];
  const owners = report?.owners ? new Map(report.owners.map((o) => [o.key, o])) : undefined;
  // Rebuildable folders (tf-hostd ≥ 0.10.0): a row's Prune, "Prune all idle" in the Disk tile.
  const pruneHost = hostId !== undefined && prunes(report) ? hostId : undefined;
  const onPrune = pruneHost ? (w: CleanupWorktree) => openPrune(pruneHost, [w], `Prune ${worktreeName(w)}?`) : undefined;
  const idleSet = pruneAllSet(report);
  // The host prunes one run at a time: while one goes, the rows' Prune waits.
  const pruneRunning = pruning.run !== undefined && pruning.run.finishedAt === undefined && !pruning.interrupted ? pruning.run : undefined;
  const pruneOff = pruneRunning ? `${hostName} is pruning: prune this once that is through` : undefined;
  const stopPrune = () =>
    void pruning.stop().catch((e: unknown) => {
      const err = toApiError(e);
      toast({ title: `Couldn't stop the prune on ${hostName}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
    });
  const diskPrune: DiskPrune | undefined = pruneHost
    ? {
        set: idleSet,
        running: pruneRunning,
        stale: pruning.stale,
        stopping: pruning.stopping,
        leftovers: pruning.leftovers,
        off: wait,
        onPruneAll: () =>
          openPrune(pruneHost, idleSet.items, idleSet.capped ? `Prune the ${idleSet.items.length} biggest idle worktrees?` : "Prune all idle worktrees?"),
        onShowRun: () => watchPrune(pruneHost),
        onStop: stopPrune,
      }
    : undefined;

  const deleteOne = async (w: CleanupWorktree) => {
    if (!hostId) return;
    setRemoving((r) => ({ hostId, paths: new Set([...(r.hostId === hostId ? r.paths : []), w.path]), bulk: r.bulk }));
    // A row shown as stale goes only while it is still untouched since the cutoff (the host asks again).
    const staleBefore = classify(w, now, staleDays).kind === "stale" ? staleCutoff(now, staleDays) : undefined;
    const gone = await removeOne(hostId, w, home, { revalidates: q.revalidates, reloadRow: q.reloadRow, hostName, staleBefore });
    setRemoving((r) => ({ ...r, paths: new Set([...r.paths].filter((p) => p !== w.path)) }));
    if (gone) q.reload();
  };

  const runBulk = async (which: BulkKind) => {
    if (!hostId) return;
    const set = which === "shipped" ? shipped : stale;
    const paths = new Set(set.items.map((w) => w.path));
    const out = await removeMany(hostId, which, set, home, (done) => setRemoving({ hostId, paths, bulk: { which, done, of: set.items.length } }), {
      revalidates: q.revalidates,
      staleBefore: staleCutoff(now, staleDays),
    });
    setRemoving({ hostId, paths: new Set() });
    if (out) q.reload();
  };

  /** An agent group's "Delete merged, closed and stale". */
  const cleanGroup = async (g: AgentGroup) => {
    if (!hostId) return;
    const set = g.cleanable;
    const paths = new Set(set.items.map((w) => w.path));
    const n = set.items.length;
    const title = g.key === null ? `Delete ${n} worktree${n === 1 ? "" : "s"} no agent worked in?` : `Delete ${n} worktree${n === 1 ? "" : "s"} of ${ownerLabel(g.owner)}?`;
    const out = await removeMany(hostId, "cleanable", set, home, (done) => setRemoving({ hostId, paths, bulk: { which: "cleanable", group: g.key, done, of: n } }), {
      revalidates: q.revalidates,
      title,
      staleBefore: staleCutoff(now, staleDays),
    });
    setRemoving({ hostId, paths: new Set() });
    if (out) q.reload();
  };

  /**
   * An automation group's Delete: every worktree it made but the held ones and its own while every run works in it,
   * with the bulk safety; none was chosen as stale, so its last use is not asked again.
   */
  const cleanAutomation = async (g: AutomationGroup) => {
    if (!hostId) return;
    const set = g.clean;
    const paths = new Set(set.items.map((w) => w.path));
    const n = set.items.length;
    const out = await removeMany(hostId, "automation", set, home, (done) => setRemoving({ hostId, paths, bulk: { which: "automation", group: g.key, done, of: n } }), {
      revalidates: q.revalidates,
      title: `Delete ${n} worktree${n === 1 ? "" : "s"} of the automation “${g.name}”?`,
    });
    setRemoving({ hostId, paths: new Set() });
    if (out) q.reload();
  };

  /**
   * A group's Delete all (`id`: the group's, `of`: whose worktrees they are, for the confirm). The page refreshes after,
   * and shows each worktree's result.
   */
  const deleteAllOf = async (id: string, of: string, worktrees: CleanupWorktree[]) => {
    if (!hostId) return;
    setRemoving({ hostId, paths: new Set(), bulk: { which: "all", group: id, done: 0, of: 0, checking: true } });
    const out = await deleteAll(hostId, worktrees, {
      of,
      home,
      onChecked: () => setRemoving({ hostId, paths: new Set() }),
      onProgress: (done, total, paths) => setRemoving({ hostId, paths: new Set(paths), bulk: { which: "all", group: id, done, of: total } }),
    });
    setRemoving({ hostId, paths: new Set() });
    if (out) {
      setAllDone({ hostId, about: `The worktrees ${of} on ${hostName}.`, outcome: out });
      q.reload();
    }
  };

  const hostPicker = hostId && hostIds.length > 1 ? <HostPicker target={hostId} hostIds={hostIds} groups={[]} onChange={pickHost} /> : null;
  const counter = (run: NonNullable<typeof bulkRun>) => `Removing ${Math.min(run.done + 1, run.of)}/${run.of}…`;
  const progress = (which: BulkKind) => (bulkRun?.which === which ? counter(bulkRun) : null);
  const groupProgress = (which: BulkKind, key: string | null) => (bulkRun?.which === which && bulkRun.group === key ? counter(bulkRun) : null);
  const allProgress = (id: string) => (bulkRun?.which === "all" && bulkRun.group === id ? (bulkRun.checking ? "Checking…" : counter(bulkRun)) : null);

  // Nothing to show yet: no report, or the host's first scan has nothing yet.
  const empty = !report || (report.scannedAt === undefined && report.repos.length === 0);
  let body;
  if (!hostId) {
    body = (
      <EmptyState
        icon={<Server />}
        title="No hosts yet"
        description="Cleanup works on a host's worktrees. Add one first."
        action={<Button onClick={() => navigate({ name: "hosts" })}>Add a host</Button>}
        className="mt-6"
      />
    );
  } else if (q.outdated) {
    body = <OutdatedHost hostName={hostName} />;
  } else if (empty && (q.waiting || (q.error && phase !== "online"))) {
    body = (
      <EmptyState
        icon={<WifiOff />}
        title={`Waiting for ${hostName}`}
        description={`The host is ${phase}. Its worktrees show up here once it's connected.`}
        action={
          <Button variant="secondary" onClick={() => navigate({ name: "hosts" })}>
            Hosts
          </Button>
        }
        className="mt-6"
      />
    );
  } else if (empty && q.error) {
    body = (
      <EmptyState
        icon={<FolderGit2 />}
        title="Couldn't list the worktrees"
        description={q.error.hint ? `${q.error.message} · ${q.error.hint}` : q.error.message}
        action={
          <Button variant="secondary" icon={<RotateCw />} onClick={q.reload}>
            Retry
          </Button>
        }
        className="mt-6"
      />
    );
  } else if (!report || empty) {
    body = (
      <div className="flex flex-col gap-3" aria-busy>
        <Skeleton className="h-[120px] rounded-tile" />
        <Skeleton className="h-[220px] rounded-tile" />
      </div>
    );
  } else {
    const repos = report.repos;
    // When the report shown was made: its scan's end, else when this device got it.
    const shownAt = report.scannedAt ?? q.receivedAt;
    // Hosts ≥ 0.9.6 keep the report fresh by themselves: the line says so, and when their own scan runs.
    const note = q.revalidates ? backgroundNote(report, now, hostName) : undefined;
    body = (
      <>
        <div className="grid gap-3 sm:grid-cols-3">
          <DiskTile hostId={hostId} prune={diskPrune} />
          <BulkTile
            title="Merged or closed"
            about="Their pull request is merged or closed."
            count={shipped.items.length}
            held={shipped.held.length}
            bytes={shipped.bytes}
            label="Delete merged/closed…"
            disabled={bulkDisabled}
            progress={progress("shipped")}
            onRun={() => void runBulk("shipped")}
          />
          <BulkTile
            title="Stale"
            about={`No pull request, not open in herdr, no agent, untouched for ${staleDays} days. Folders already gone are left to "Forget" one by one.`}
            count={stale.items.length}
            held={stale.held.length}
            bytes={stale.bytes}
            label="Prune stale…"
            disabled={bulkDisabled}
            progress={progress("stale")}
            onRun={() => void runBulk("stale")}
          >
            <Select
              aria-label="Stale after"
              className="h-8 min-w-0 self-start text-xs"
              value={String(staleDays)}
              onValueChange={(v) => setStaleDays(Number(v))}
              options={STALE_DAYS.map((d) => ({ value: String(d), label: `Untouched ${d}+ days` }))}
            />
          </BulkTile>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-mute">
          <span>
            <b className="text-ink">{t.worktrees}</b> linked worktree{t.worktrees === 1 ? "" : "s"} in {repos.length} repositor{repos.length === 1 ? "y" : "ies"}
            {t.bytes > 0 && (
              <>
                {" "}
                · <b className="text-ink">{t.partial ? "≥ " : ""}{formatBytes(t.bytes)}</b>
              </>
            )}
          </span>
          {q.waiting ? (
            <span className="inline-flex items-center gap-1.5">
              <WifiOff className="size-3.5" aria-hidden /> {hostName} is offline: its last report{shownAt !== undefined && `, scanned ${ago(now - shownAt)}`}
            </span>
          ) : q.updating ? (
            <>
              {shownAt !== undefined && <span>scanned {ago(now - shownAt)}</span>}
              <span className="inline-flex items-center gap-1.5">
                <Spinner /> Updating…
              </span>
            </>
          ) : note ? (
            <Tooltip content={note.about}>
              <span className="inline-flex items-center gap-1.5">
                {note.running && <Spinner />} {note.text}
              </span>
            </Tooltip>
          ) : scanning ? (
            <span className="inline-flex items-center gap-1.5">
              <Spinner /> sizes and pull requests are filling in…
            </span>
          ) : (
            report.scannedAt !== undefined && <span>scanned {ago(now - report.scannedAt)}</span>
          )}
          {q.error && !q.waiting && <span className="text-error/90">Couldn't update: {q.error.message}</span>}
          {report.owners !== undefined && repos.length > 0 && (
            <SegmentedControl<CleanupGrouping>
              aria-label="Group worktrees by"
              size="sm"
              className="ml-auto max-md:ml-0"
              value={groupBy}
              onValueChange={setGroupBy}
              options={[
                { value: "agent", label: "By agent" },
                { value: "repo", label: "By repository" },
              ]}
            />
          )}
        </div>
        {byAgent && (report.sessionsPending ?? 0) > 0 && (
          <p className="px-1 text-2xs text-mute-2">
            Still reading {report.sessionsPending} of omp's session files on {hostName}: some worktrees may find their agent on the next scan.
          </p>
        )}
        {report.ghError && (
          <Tile data-status="needs-you" className="flex items-start gap-3 p-4 text-xs text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--st-solid)_35%,transparent)] max-md:p-3.5">
            <Sparkles className="mt-0.5 size-4 shrink-0 st-text" aria-hidden />
            <span>
              <b className="text-ink">No pull requests from gh on {hostName}:</b> {report.ghError}. Merged and closed worktrees can't be told apart until gh is signed in
              there (run <span className="font-mono">gh auth login</span>); stale ones are judged by age alone.
            </span>
          </Tile>
        )}
        {repos.length === 0 ? (
          <Tile className="p-0">
            <EmptyState
              compact
              icon={<FolderGit2 />}
              title="No linked worktrees"
              description="The repositories TeleFlock knows on this host (its workspaces, done agents and automations) have no linked worktrees."
            />
          </Tile>
        ) : byAgent ? (
          <>
            {autoGroups.length > 0 && groups.length > 0 && <h2 className="kicker px-1">Automations</h2>}
            {autoGroups.map((g) => {
              const key = `automation:${g.key}`;
              return (
                <AutomationSection
                  key={key}
                  hostId={hostId}
                  group={g}
                  owners={owners}
                  home={home}
                  now={now}
                  staleDays={staleDays}
                  removing={busyPaths}
                  multiRepo={repos.length > 1}
                  open={toggled[key] ?? t.worktrees <= 24}
                  onToggle={() => setToggled((o) => ({ ...o, [key]: !(o[key] ?? t.worktrees <= 24) }))}
                  onDelete={(w) => void deleteOne(w)}
                  onClean={() => void cleanAutomation(g)}
                  progress={groupProgress("automation", g.key)}
                  onDeleteAll={() => void deleteAllOf(key, `of the automation “${g.name}”`, g.items.map((p) => p.worktree))}
                  allProgress={allProgress(key)}
                  allOff={allOff}
                  disabled={bulkDisabled}
                  wait={wait}
                  forgetOff={forgetOff}
                  onPrune={onPrune}
                  pruneOff={pruneOff}
                />
              );
            })}
            {autoGroups.length > 0 && groups.length > 0 && <h2 className="kicker px-1 pt-1">Agents</h2>}
            {groups.map((g) => {
              const key = g.key ?? "";
              const all = `agent:${key}`;
              return (
                <AgentSection
                  key={key}
                  hostId={hostId}
                  group={g}
                  home={home}
                  now={now}
                  staleDays={staleDays}
                  removing={busyPaths}
                  multiRepo={repos.length > 1}
                  open={toggled[key] ?? t.worktrees <= 24}
                  onToggle={() => setToggled((o) => ({ ...o, [key]: !(o[key] ?? t.worktrees <= 24) }))}
                  onDelete={(w) => void deleteOne(w)}
                  onClean={() => void cleanGroup(g)}
                  progress={groupProgress("cleanable", g.key)}
                  onDeleteAll={() => void deleteAllOf(all, g.key === null ? "no agent worked in" : `of ${ownerLabel(g.owner)}`, g.items.map((p) => p.worktree))}
                  allProgress={allProgress(all)}
                  allOff={allOff}
                  disabled={bulkDisabled}
                  wait={wait}
                  forgetOff={forgetOff}
                  onPrune={onPrune}
                  pruneOff={pruneOff}
                />
              );
            })}
          </>
        ) : (
          repos.map((r) => (
            <RepoSection
              key={r.root}
              hostId={hostId}
              repo={r}
              owners={owners}
              home={home}
              now={now}
              staleDays={staleDays}
              removing={busyPaths}
              onDelete={(w) => void deleteOne(w)}
              onDeleteAll={() => void deleteAllOf(`repo:${r.root}`, `of ${r.name}`, r.worktrees)}
              allProgress={allProgress(`repo:${r.root}`)}
              allOff={allOff}
              disabled={bulkDisabled}
              wait={wait}
              forgetOff={forgetOff}
              onPrune={onPrune}
              pruneOff={pruneOff}
            />
          ))
        )}
        <ChatCleanup hostId={hostId} hostName={hostName} home={home} />
        <IdleShellsSection hostId={hostId} />
        <StorageSection q={storage} hostName={hostName} home={home} />
      </>
    );
  }

  const rescan = hostId && report && !q.outdated && (
    <Button variant="secondary" icon={following ? <Spinner /> : <RotateCw />} disabled={following || q.waiting} onClick={q.rescan}>
      {following ? "Scanning…" : "Rescan"}
    </Button>
  );

  const results = (
    <>
      {allDone && allDone.hostId === hostId && <DeleteAllResults outcome={allDone.outcome} about={allDone.about} home={home} onClose={() => setAllDone(null)} />}
      {pruneHost && <PruneDialog hostId={pruneHost} hostName={hostName} home={home} rows={report?.repos.flatMap((r) => r.worktrees) ?? []} prune={pruning} />}
    </>
  );

  if (mobile) {
    return (
      <div className="flex min-h-full flex-col">
        <MobileHeader
          title="Cleanup"
          subtitle={hostName}
          back
          actions={
            hostId && report && !q.outdated ? (
              <IconButton label="Rescan" size="lg" disabled={following || q.waiting} onClick={q.rescan}>
                {following ? <Spinner /> : <RotateCw />}
              </IconButton>
            ) : undefined
          }
        />
        {hostPicker && <div className="px-3 pt-1 pb-1">{hostPicker}</div>}
        <div className="flex flex-col gap-3 px-3 pt-1 pb-6">{body}</div>
        {results}
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-4 px-8 pt-7 pb-12">
      <PageHeader
        kicker="Housekeeping"
        title="Cleanup"
        meta={hostPicker}
        description={`Worktrees on ${hostName || "a host"}: pull request, age, uncommitted changes, size and last agent. Deleting one keeps its branch; omp's sessions are never deleted here.`}
        actions={rescan || undefined}
        className="mb-1"
      />
      {body}
      {results}
    </div>
  );
}
