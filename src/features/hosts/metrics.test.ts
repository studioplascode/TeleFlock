import { describe, expect, test } from "bun:test";
import type { HostHealth } from "@/core/gen";
import { describeVitals, formatUptime, hostMetrics, hostVitals, tileLayout } from "./metrics";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** A host before 0.10.3: what every tf-hostd sends. */
const old = (p: Partial<HostHealth> = {}): HostHealth => ({
  at: 1,
  cpuPct: 62.4,
  cores: 16,
  load1: 5.68,
  memUsed: 24.5 * GB,
  memTotal: 59.6 * GB,
  diskFree: 384 * GB,
  diskTotal: 931 * GB,
  uptimeS: 86_400 * 12,
  ...p,
});
const host = (p: Partial<HostHealth> = {}): HostHealth => old({ swapUsed: 1.4 * GB, swapTotal: 8 * GB, ioWait: 4.2, netDown: 1.2 * MB, netUp: 320 * 1024, cpuTemp: 61.6, ...p });

const ids = (h: HostHealth) => hostMetrics(h).map((m) => m.id);
const metric = (h: HostHealth, id: string) => {
  const m = hostMetrics(h).find((x) => x.id === id);
  if (!m) throw new Error(`no ${id}`);
  return { ...m, text: m.value.map((f) => f.text).join(" "), full: m.full?.map((f) => f.text).join(" ") };
};

describe("a host's metrics", () => {
  test("come in a fixed order, only what the host sends", () => {
    expect(ids(host())).toEqual(["cpu", "ram", "disk", "load", "swap", "io", "net", "temp"]);
    expect(ids(old())).toEqual(["cpu", "ram", "disk", "load"]);
    // A few pages parked in swap are no news; a disk or a memory of unknown size says nothing.
    expect(ids(host({ swapUsed: 40 * MB }))).not.toContain("swap");
    expect(ids(old({ diskFree: 0, diskTotal: 0, memTotal: 0 }))).toEqual(["cpu", "load"]);
  });

  test("words, short and in full", () => {
    const h = host();
    expect(["cpu", "ram", "disk", "load", "swap", "io", "net", "temp"].map((id) => metric(h, id).text)).toEqual(["62%", "41%", "59%", "5.7/16", "1.4 GB", "4%", "↓1.2 ↑0.3 MB/s", "62 °C"]);
    expect(metric(h, "ram").full).toBe("24.5/59.6 GB");
    expect(metric(h, "disk").full).toBe("59% · 384 GB free");
    expect(metric(host({ memUsed: 118.4 * GB, memTotal: 251.6 * GB }), "ram").full).toBe("118/252 GB");
    expect(metric(host({ load1: 128.4, cores: 48 }), "load").text).toBe("128/48");
  });

  test("a figure's room stays the same while its number changes", () => {
    const rooms = (h: HostHealth) => hostMetrics(h).map((m) => [...m.value, ...(m.full ?? [])].map((f) => f.widest.replace(/\d/g, "0")).join("|"));
    const quiet = host({ cpuPct: 3, load1: 0.4, memUsed: 9.9 * GB, memTotal: 64 * GB, diskFree: 9.9 * GB, diskTotal: 100 * GB, swapUsed: 1.1 * GB, ioWait: 0, netDown: 0, netUp: 0, cpuTemp: 41 });
    const busy = host({ cpuPct: 100, load1: 21.6, memUsed: 51.2 * GB, memTotal: 64 * GB, diskFree: 10.1 * GB, diskTotal: 100 * GB, swapUsed: 7.9 * GB, ioWait: 72, netDown: 88.8 * MB, netUp: 12.3 * MB, cpuTemp: 88 });
    expect(rooms(busy)).toEqual(rooms(quiet));
    for (const h of [quiet, busy]) for (const m of hostMetrics(h)) for (const f of [...m.value, ...(m.full ?? [])]) expect(f.widest.length).toBeGreaterThanOrEqual(f.text.length);
  });

  test("amber and red where little is left", () => {
    const tone = (p: Partial<HostHealth>, id: string) => metric(host(p), id).tone;
    expect(tone({}, "ram")).toBeUndefined();
    expect(tone({ memUsed: 54 * GB }, "ram")).toBe("warn");
    expect(tone({ diskFree: 12 * GB, diskTotal: 120 * GB }, "disk")).toBeUndefined();
    expect(tone({ diskFree: 8 * GB }, "disk")).toBe("warn");
    expect(tone({ diskFree: 1 * GB }, "disk")).toBe("error");
    expect(tone({ load1: 31.9 }, "load")).toBeUndefined();
    expect(tone({ load1: 32 }, "load")).toBe("warn");
    expect(tone({ swapUsed: 7.5 * GB }, "swap")).toBe("warn");
    expect(tone({ ioWait: 63 }, "io")).toBe("warn");
    expect(tone({ cpuTemp: 93 }, "temp")).toBe("warn");
  });

  test("the disk shown is the one to worry about; the tooltip names them all", () => {
    const disks = [
      { mount: "/", free: 384 * GB, total: 931 * GB },
      { mount: "/data", free: 168 * GB, total: 1863 * GB },
      { mount: "/var", free: 6 * GB, total: 50 * GB },
    ];
    const h = host({ disks });
    expect(metric(h, "disk")).toMatchObject({ full: "88% · 6 GB free", tone: "warn" });
    expect(hostVitals(h).filter((v) => v.name.startsWith("Disk /")).map((v) => `${v.name} ${v.value} ${v.detail}`)).toEqual([
      "Disk /var 88% 6 GB free of 50 GB",
      "Disk /data 91% 168 GB free of 1.8 TB",
      "Disk / 59% 384 GB free of 931 GB",
    ]);
  });

  test("everything in words", () => {
    expect(describeVitals(host())).toBe(
      "CPU 62%, of 16 cores; Memory 41%, 24.5 GB of 59.6 GB; Disk 59%, 384 GB free of 931 GB; Load 5.7, tasks for 16 cores; Swap 18%, 1.4 GB of 8 GB; Disk wait 4%, of the last 10 s; Network ↓ 1.2 MB/s, ↑ 320 KB/s; Temperature 62 °C, of the CPU; up 12 days",
    );
    expect(describeVitals(old({ cores: 1, load1: 1 }))).toBe("CPU 62%, of 1 core; Memory 41%, 24.5 GB of 59.6 GB; Disk 59%, 384 GB free of 931 GB; Load 1.0, task for 1 core; up 12 days");
    expect([90, 7300, 86_400, 86_400 * 30].map(formatUptime)).toEqual(["1 min", "2 h", "1 day", "30 days"]);
  });

  test("what an online host gets of the board's tile, which keeps its height", () => {
    // px a host takes: its name 16, a line of metrics 17 under it, a table's 20 a row; an offline host 35, 10 between them
    const height = (online: number, offline: number) => {
      const l = tileLayout(online, offline);
      const one = 20 + (l.table ? (3 + Math.ceil(Math.min(l.rest, 5) / 2)) * 20 - 5 : l.lines * 17);
      return online * one + offline * 35 + (online + offline - 1) * 10;
    };
    for (const [online, offline] of [[1, 0], [1, 1], [1, 2], [2, 0], [2, 1], [3, 0]] as const) expect([online, offline, height(online, offline) <= 145]).toEqual([online, offline, true]);
    expect(tileLayout(1, 0)).toMatchObject({ table: true });
    expect(tileLayout(2, 0)).toEqual({ table: false, lines: 2 });
    expect(tileLayout(5, 0)).toEqual({ table: false, lines: 1 });
  });
});
