import { HardDrive, Recycle, X } from "lucide-react";
import { motion } from "motion/react";
import { useEffect } from "react";
import { core, navigate, useCore, useHosts } from "@/core";
import { formatBytes } from "@/core/upload";
import { Button, IconButton, cn, useNow } from "@/design";
import { NoticeLine, noticeRank, noticeRise, noticeRow, useNoticeView } from "@/features/board/notice";
import { keepReport, useKept } from "./cache";
import { diskLevel, showDiskNotice, SNOOZE_MS } from "./disk";
import { openPrune } from "./pruneStore";
import { NOTICE_FROM, biggestSet, folderName, peeksReport, prunes } from "./rebuild";
import { useCleanupPrefs } from "./store";

/**
 * Board notice: an online host's home file system (omp's sessions, herdr's worktrees) is low on space
 * (`diskLevel`), with a way to its Cleanup page. On hosts that prune (tf-hostd ≥ 0.10.0) it names what the biggest
 * idle worktrees' build output holds and opens their prune preview there. Hiding it lasts a day, or until it gets worse.
 */
export function LowDiskNotice({ hostId, order }: { hostId: string; order: number }) {
  const online = useHosts((s) => s.status[hostId]?.phase === "online");
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const kind = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.kind);
  const hostdVersion = useCore((s) => s.hosts[hostId]?.state.info.hostdVersion);
  // Primitives only: health patches arrive every few seconds; the row changes with the level and the shown size.
  const level = useCore((s) => {
    const h = s.hosts[hostId]?.state.health;
    return h ? diskLevel(h.diskFree, h.diskTotal) : "ok";
  });
  const free = useCore((s) => {
    const f = s.hosts[hostId]?.state.health?.diskFree;
    return f === undefined ? 0 : Math.round(f / 1024 ** 3 * 10) / 10;
  });
  const snooze = useCleanupPrefs((s) => s.diskSnooze[hostId]);
  const snoozeDisk = useCleanupPrefs((s) => s.snoozeDisk);
  const now = useNow(snooze ? 60_000 : null);
  const show = online && showDiskNotice(level, snooze, now);
  const view = useNoticeView(`disk:${hostId}`, show ? noticeRank("disk", order) : null);
  const report = useKept(hostId)?.report?.data;
  // Only hosts known to answer `peek` (tf-hostd ≥ 0.10.0) are asked: an older one ignores it and may start a scan.
  const peeks = peeksReport(kind, hostdVersion);
  // Shown: the host's Cleanup report as it keeps it now, however old (`peek`: never a scan), for what pruning frees.
  useEffect(() => {
    if (!show || !peeks) return;
    let live = true;
    core
      .host(hostId)
      .call("cleanup.worktrees", { refresh: false, waitMs: 0, latest: true, peek: true })
      .then(
        (data) => live && keepReport(hostId, data),
        () => {
          // The host can't be asked now: the notice links to Cleanup alone.
        },
      );
    return () => {
      live = false;
    };
  }, [show, peeks, hostId]);
  if (!view || level === "ok") return null;
  const tone = level === "critical" ? "error" : "needs-you";
  const icon = <HardDrive className="size-3.5 shrink-0 st-text" data-status={tone} aria-hidden />;
  const words = `${formatBytes(free * 1024 ** 3)} free${level === "critical" ? ": almost full" : ""}`;
  const biggest = prunes(report) ? biggestSet(report) : undefined;
  const offer = biggest && biggest.bytes >= NOTICE_FROM ? biggest : undefined;
  const cleanUp = (
    <Button size="sm" variant={offer ? "ghost" : "secondary"} className="shrink-0" onClick={() => navigate({ name: "cleanup", hostId })}>
      Clean up…
    </Button>
  );
  const prune = offer && (
    <Button
      size="sm"
      variant="secondary"
      icon={<Recycle />}
      className="shrink-0"
      onClick={() => {
        navigate({ name: "cleanup", hostId });
        openPrune(hostId, offer.items, offer.items.length === 1 ? "Prune its biggest idle worktree?" : `Prune the ${offer.items.length} biggest idle worktrees?`);
      }}
    >
      Prune {formatBytes(offer.bytes)}…
    </Button>
  );
  if (view === "line")
    return (
      <NoticeLine icon={icon} action={prune || cleanUp} className={level === "critical" ? "bg-error/8" : "bg-warn/8"}>
        <b className="text-ink">{name}</b> · {words}
      </NoticeLine>
    );
  const kinds = offer ? [...new Set(offer.items.flatMap((w) => w.rebuildable?.folders.map((f) => folderName(f.path.split("/").pop() ?? f.path)) ?? []))].slice(0, 3) : [];
  return (
    <motion.div layout layoutDependency={level} {...noticeRise} role="status" className={cn(noticeRow, level === "critical" ? "bg-error/8" : "bg-warn/8")}>
      {icon}
      <p className="min-w-0 flex-1 text-mute">
        <b className="text-ink">{name}</b> is low on disk space · {words}.{" "}
        {offer ? (
          <>
            Its {offer.items.length === 1 ? "biggest idle worktree holds" : `${offer.items.length} biggest idle worktrees hold`} {formatBytes(offer.bytes)} of build output
            {kinds.length > 0 && <> ({kinds.join(", ")})</>} a build makes again; the worktrees stay.
          </>
        ) : (
          "Merged and stale worktrees and omp's unreferenced blobs can go; sessions stay."
        )}
      </p>
      <span className="flex shrink-0 items-center gap-1">
        {prune}
        {cleanUp}
        <IconButton label={`Hide this for ${name} for a day`} size="sm" onClick={() => snoozeDisk(hostId, { level, until: Date.now() + SNOOZE_MS })}>
          <X />
        </IconButton>
      </span>
    </motion.div>
  );
}
