/*
 * Free space on a host's file systems: which one its metrics show, and when little is left (the host's metrics turn
 * amber or red, the board warns). The home folder's (`HostHealth.diskFree` / `diskTotal`) is where omp keeps its sessions
 * and herdr its worktrees; hosts whose agents use others too send them all (`HostHealth.disks`, hosts ≥ 0.10.3).
 */
import type { HostHealth } from "@/core/gen";

const GIB = 1024 ** 3;

/** Below this much free space a disk is critical, whatever its size. */
export const CRITICAL_BYTES = 2 * GIB;
/** Below this much, and below {@link LOW_FRACTION} of the disk, it is low. */
export const LOW_BYTES = 10 * GIB;
export const LOW_FRACTION = 0.15;
/** Below this fraction it is low, however much that is. */
export const FULL_FRACTION = 0.05;

export type DiskLevel = "ok" | "low" | "critical";

/**
 * `critical` under 2 GiB free; `low` under 5 % of the disk, or under 10 GiB that is also under 15 % of it (a small disk
 * with 9 GiB of 32 free is fine, and so is a 2 TB one at 91 %; a 4 TB one with 9 GiB left is not); else `ok`. Unknown
 * sizes are `ok`.
 */
export function diskLevel(free: number, total: number): DiskLevel {
  if (!(total > 0) || !(free >= 0)) return "ok";
  if (free < CRITICAL_BYTES) return "critical";
  if (free / total < FULL_FRACTION || (free < LOW_BYTES && free / total < LOW_FRACTION)) return "low";
  return "ok";
}

const RANK: Record<DiskLevel, number> = { ok: 0, low: 1, critical: 2 };

/** One of a host's disks. */
export interface HostDisk {
  /** Where it is mounted, on a host whose agents use more than one. */
  mount?: string;
  /** The home folder is on it. */
  home: boolean;
  free: number;
  total: number;
  /** Used, whole percent. */
  pct: number;
  level: DiskLevel;
}

/** The disks a host's agents use, the one to look at first: the lowest on space, then the fullest, the home folder's before its equals. */
export function hostDisks(h: Pick<HostHealth, "diskFree" | "diskTotal" | "disks">): HostDisk[] {
  const list: { mount?: string; free: number; total: number }[] = h.disks?.length ? h.disks : [{ free: h.diskFree, total: h.diskTotal }];
  return list
    .filter((d) => d.total > 0)
    .map(({ mount, free, total }) => ({ mount, home: free === h.diskFree && total === h.diskTotal, free, total, pct: Math.round((1 - free / total) * 100), level: diskLevel(free, total) }))
    .sort((a, b) => RANK[b.level] - RANK[a.level] || b.pct - a.pct);
}

/** How long a hidden low-disk notice stays hidden (unless it gets worse). */
export const SNOOZE_MS = 24 * 3600_000;

/** A hidden notice: at which level, until when. */
export interface DiskSnooze {
  level: DiskLevel;
  until: number;
}

/** Whether the notice shows: the disk is low, and it wasn't hidden at this level (or better) within a day. */
export function showDiskNotice(level: DiskLevel, snooze: DiskSnooze | undefined, now: number): boolean {
  if (level === "ok") return false;
  if (!snooze || now >= snooze.until) return true;
  return RANK[level] > RANK[snooze.level];
}
