/**
 * What forge measures besides its CPU and memory (`HostHealth`, hosts ≥ 0.10.3; tf-hostd: `ops/health.rs`): a second
 * disk, swap, waits for a disk, traffic and the CPU's temperature, moving with how busy it is from one health tick to
 * the next. On a random stream of its own. studio-pc plays an older tf-hostd, which sends none of it.
 */
import type { HostHealth } from "../gen";
import type { Rng } from "./rng";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** Where forge's repositories are: fuller than its home folder's disk, with plenty left (91 % of 2 TB). */
const DATA = { mount: "/data", free: 168 * GB, total: 1863 * GB };

/** One tick's step from `was` toward `want`. */
const glide = (was: number, want: number, pace: number) => was + (want - was) * pace;

/** `h` with its further measurements, the ones it has moved on by a tick. */
export function withVitals(h: HostHealth, rng: Rng): HostHealth {
  const busy = h.cpuPct / 100;
  // Now and then an install or an image comes down for a few ticks.
  const pulling = (h.netDown ?? 0) > 8 * MB ? rng.chance(0.8) : rng.chance(0.06);
  const data = h.disks?.[1] ?? DATA;
  return {
    ...h,
    disks: [
      { mount: "/", free: h.diskFree, total: h.diskTotal },
      { ...data, free: data.free - rng.int(0, 6 * MB) },
    ],
    swapTotal: 8 * GB,
    swapUsed: Math.round(glide(h.swapUsed ?? 1.4 * GB, (0.8 + busy * 1.2) * GB, 0.05)),
    ioWait: Math.max(0, glide(h.ioWait ?? 3, busy * 14 + rng.range(-3, 6), 0.4)),
    netDown: Math.round(glide(h.netDown ?? 1.2 * MB, (pulling ? rng.range(14, 38) : rng.range(0.2, 2.4)) * MB, 0.6)),
    netUp: Math.round(glide(h.netUp ?? 0.4 * MB, rng.range(0.1, 0.9) * MB, 0.5)),
    cpuTemp: glide(h.cpuTemp ?? 58, 44 + busy * 38 + rng.range(-1.5, 1.5), 0.3),
  };
}

/** `h` with `bytes` more free on the home folder's disk. */
export function withFreed(h: HostHealth, bytes: number): HostHealth {
  const diskFree = Math.min(h.diskTotal, h.diskFree + bytes);
  return { ...h, diskFree, disks: h.disks?.map((d, i) => (i === 0 ? { ...d, free: diskFree } : d)) };
}
