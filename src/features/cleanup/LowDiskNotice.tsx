import { HardDrive, Recycle, X } from "lucide-react";
import { motion } from "motion/react";
import { useEffect } from "react";
import { core, navigate, useCore, useHosts } from "@/core";
import { formatBytes } from "@/core/upload";
import { Button, IconButton, cn, useNow } from "@/design";
import { NoticeLine, noticeRank, noticeRise, noticeRow, useNoticeView } from "@/features/board/notice";
import { keepReport, useKept } from "./cache";
import { type HostDisk, hostDisks, showDiskNotice, SNOOZE_MS } from "./disk";
import { openPrune } from "./pruneStore";
import { NOTICE_FROM, biggestSet, folderName, peeksReport, prunes } from "./rebuild";
import { useCleanupPrefs } from "./store";

/** As the row shows them: health patches arrive every few seconds, the row changes with the level and the shown size. */
const looksSame = (a?: HostDisk, b?: HostDisk) => a?.level === b?.level && a?.mount === b?.mount && a?.home === b?.home && formatBytes(a?.free ?? 0) === formatBytes(b?.free ?? 0);

/**
 * Board notice: a disk an online host's agents use is low on space (`diskLevel`; the lowest of them, `hostDisks`). When
 * that is the home folder's (omp's sessions, herdr's worktrees), with a way to its Cleanup page and, on hosts that prune
 * (tf-hostd ≥ 0.10.0), what the biggest idle worktrees' build output holds and their prune preview; else with one to the
 * host's disks on Hosts. Hiding it lasts a day, or until it gets worse.
 */
export function LowDiskNotice({ hostId, order }: { hostId: string; order: number }) {
  const online = useHosts((s) => s.status[hostId]?.phase === "online");
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const kind = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.kind);
  const hostdVersion = useCore((s) => s.hosts[hostId]?.state.info.hostdVersion);
  const disk = useCore((s) => {
    const h = s.hosts[hostId]?.state.health;
    return h && hostDisks(h)[0];
  }, looksSame);
  const level = disk?.level ?? "ok";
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
  if (!view || !disk || level === "ok") return null;
  const tone = level === "critical" ? "error" : "needs-you";
  const icon = <HardDrive className="size-3.5 shrink-0 st-text" data-status={tone} aria-hidden />;
  const words = `${formatBytes(disk.free)} free${disk.home ? "" : ` on ${disk.mount}`}${level === "critical" ? ": almost full" : ""}`;
  const biggest = disk.home && prunes(report) ? biggestSet(report) : undefined;
  const offer = biggest && biggest.bytes >= NOTICE_FROM ? biggest : undefined;
  const cleanUp = (
    <Button size="sm" variant={offer ? "ghost" : "secondary"} className="shrink-0" onClick={() => navigate(disk.home ? { name: "cleanup", hostId } : { name: "hosts" })}>
      {disk.home ? "Clean up…" : "Show disks"}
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
        ) : disk.home ? (
          "Merged and stale worktrees and omp's unreferenced blobs can go; sessions stay."
        ) : (
          "The home folder, with herdr's worktrees and omp's sessions, is on another disk."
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
