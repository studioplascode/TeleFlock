import { describe, expect, test } from "bun:test";
import type { HostState, OmpRecommendations, OmpSettings } from "../gen";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

const DEPTH = "task.maxRecursionDepth";

/** The demo hosts, five seconds in; each call gets 400 ms of demo time to answer. */
function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  engine.subscribe(() => {});
  clock.advance(5000);
  const call = async <T,>(hostId: string, method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost(hostId, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  return { clock, engine, call };
}

describe("demo TeleFlock-recommended omp settings", () => {
  test("forge offers the subagent depth; a kept default holds; Apply puts it in place", async () => {
    const { call } = rig();
    const status = async () => (await call<HostState>("forge", "state.get")).info.ompRecommendations?.items.find((r) => r.key === DEPTH);
    expect(await status()).toMatchObject({ status: "open", source: "default", current: 1, recommended: -1, currentLabel: "Single", recommendedLabel: "Unlimited" });

    const kept = await call<OmpRecommendations>("forge", "omp.recommendDecline", { key: DEPTH });
    expect(kept.items[0]?.status).toBe("declined");
    expect((await status())?.status).toBe("declined");

    const after = await call<OmpSettings>("forge", "omp.recommendApply", { key: DEPTH });
    expect(after.settings.find((s) => s.id === DEPTH)?.value).toBe(-1);
    expect((await status())?.status).toBe("inPlace");

    // Reset on the settings page: omp's default again, and the decline still holds (nothing new to see).
    await call("forge", "omp.settingsSet", { changes: [{ key: DEPTH, value: null }] });
    expect((await status())?.status).toBe("declined");
    await expect(call("forge", "omp.recommendApply", { key: "theme.dark" })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("forge has three to decide on and two in place", async () => {
    const { call } = rig();
    const items = (await call<HostState>("forge", "state.get")).info.ompRecommendations?.items ?? [];
    const keys = (status: string) => items.filter((r) => r.status === status).map((r) => r.key);
    expect(keys("open")).toEqual([DEPTH, "task.softRequestBudget", "title.refreshAfterPrompts"]);
    expect(keys("inPlace")).toEqual(["startup.setupWizard", "task.isolation.enabled"]);
  });

  test("studio-pc kept omp's defaults", async () => {
    const { clock, engine, call } = rig();
    // studio-pc asks to trust its host key first.
    let fingerprint: string | undefined;
    const unsubscribe = engine.subscribe((e) => {
      if (e.type === "hostStatus" && e.hostId === "studio-pc") fingerprint = e.status.hostKey?.fingerprint ?? fingerprint;
    });
    for (let i = 0; i < 400 && !fingerprint; i++) clock.advance(100);
    unsubscribe();
    await engine.callApp("hosts.trustKey", { hostId: "studio-pc", fingerprint });
    clock.advance(2000);
    const recs = (await call<HostState>("studio-pc", "state.get")).info.ompRecommendations;
    expect(recs?.items.filter((r) => r.status === "open")).toEqual([]);
    expect(recs?.items[0]).toMatchObject({ key: DEPTH, status: "declined", source: "default", declinedAt: expect.any(Number) });
  });
});
