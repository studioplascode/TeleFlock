import { describe, expect, test } from "bun:test";
import { hostDisks } from "@/features/cleanup/disk";
import { hostMetrics } from "@/features/hosts/metrics";
import type { HostHealth } from "../gen";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";
import type { DemoDiskKnob } from "./host";

/** Each host's health samples over the demo's first minute. */
function samples(hostId: string, disk: DemoDiskKnob = null): HostHealth[] {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock, disk });
  const out: HostHealth[] = [];
  engine.subscribe((e) => {
    if (e.type === "hostSnapshot" && e.hostId === hostId && e.state.health) out.push(e.state.health);
    if (e.type === "hostPatch" && e.hostId === hostId) for (const op of e.ops) if (op.op === "health") out.push(op.health);
  });
  clock.advance(60_000);
  return out;
}

describe("what the demo's hosts measure", () => {
  test("forge sends every measurement, moving within what a host shows", () => {
    const all = samples("forge");
    expect(all.length).toBeGreaterThan(20);
    for (const h of all) {
      expect(hostMetrics(h).map((m) => m.id)).toEqual(["cpu", "ram", "disk", "load", "swap", "io", "net", "temp"]);
      expect(h.disks?.[0]).toEqual({ mount: "/", free: h.diskFree, total: h.diskTotal });
      expect(h.ioWait).toBeGreaterThanOrEqual(0);
      expect(h.ioWait).toBeLessThan(40);
      expect(h.cpuTemp).toBeGreaterThan(40);
      expect(h.cpuTemp).toBeLessThan(90);
      for (const whole of [h.swapUsed, h.netDown, h.netUp, h.disks?.[1]?.free]) expect(Number.isInteger(whole)).toBe(true);
    }
    for (const pick of [(h: HostHealth) => h.netDown, (h: HostHealth) => h.ioWait, (h: HostHealth) => h.cpuTemp, (h: HostHealth) => h.swapUsed]) expect(new Set(all.map(pick)).size).toBeGreaterThan(5);
  });

  test("forge's repositories are on a fuller disk that is fine; `?demo&disk=low` runs its home low, studio-pc's is nearly full", () => {
    expect(hostDisks(samples("forge")[0] as HostHealth)[0]).toMatchObject({ mount: "/data", home: false, pct: 91, level: "ok" });
    expect(hostDisks(samples("forge", "low")[0] as HostHealth)[0]).toMatchObject({ mount: "/", home: true, level: "low" });
    const studio = samples("studio-pc")[0] as HostHealth;
    expect(hostDisks(studio)).toMatchObject([{ home: true, level: "low" }]);
    // It plays an older tf-hostd.
    expect(hostMetrics(studio).map((m) => m.id)).toEqual(["cpu", "ram", "disk", "load"]);
  });
});
