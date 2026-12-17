import { describe, expect, test } from "bun:test";
import { parsePatch } from "@/features/review/diff/parse";
import { fileRuns } from "@/features/radar/overlap";
import type { GitDiffResult, RadarIndex } from "../gen";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async <T = unknown>(hostId: string, method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost(hostId, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  return { clock, call, get state() { return state; } };
}

describe("the demo's collision radar (?demo)", () => {
  test("forge pairs push and reconnect on the same lines, quota and pool on one file; main moved under push; studio-pc has no radar", async () => {
    const r = rig();
    r.clock.advance(5000);
    const radar = r.state.hosts.forge?.state.info.radar;
    // quota works in api-gateway's main checkout, which other agents share: every one of them sees the pair
    expect(radar?.pairs.map((p) => [p.a.agents.includes("pool") ? "pool" : p.a.agents[0], p.b.agents.includes("quota") ? "quota" : p.b.agents[0], p.kind, p.files.map((f) => f.path)])).toEqual([
      ["pool", "quota", "files", ["internal/http/middleware.go"]],
      ["push", "reconnect", "lines", ["crates/tf-client/src/lib.rs"]],
    ]);
    expect(radar?.upstream.map((u) => [u.agents, u.base, u.files])).toEqual([[["push"], "origin/main", ["crates/tf-client/src/lib.rs", "android/app/build.gradle.kts"]]]);
    expect(r.state.hosts["studio-pc"]?.state.info.radar).toBeUndefined();
  });

  test("the index's ranges are the popover's: what git.diff answers for the same worktree and file", async () => {
    const r = rig();
    r.clock.advance(5000);
    const index = await r.call<RadarIndex>("forge", "radar.get");
    for (const w of index.worktrees.filter((x) => x.agents.includes("push") || x.agents.includes("reconnect"))) {
      const file = w.files.find((f) => f.path === "crates/tf-client/src/lib.rs");
      const diff = await r.call<GitDiffResult>("forge", "git.diff", { cwd: w.path, path: file?.path });
      const parsed = parsePatch(diff.patch).find((f) => f.path === file?.path);
      expect(parsed && fileRuns(parsed)).toEqual(file?.hunks);
    }
  });

  test("an ignored pair goes for every device, and back with Show them again", async () => {
    const r = rig();
    r.clock.advance(5000);
    const pair = r.state.hosts.forge?.state.info.radar?.pairs.find((p) => p.kind === "lines");
    await r.call("forge", "radar.ignore", { a: { host: "forge", path: pair?.b.path }, b: { host: "forge", path: pair?.a.path }, kind: "lines" });
    expect(r.state.hosts.forge?.state.info.radar?.pairs.map((p) => p.kind)).toEqual(["files"]);
    expect(r.state.hosts.forge?.state.info.radar?.ignored.length).toBe(1);
    await r.call("forge", "radar.settings", { clearIgnored: true });
    expect(r.state.hosts.forge?.state.info.radar?.pairs.length).toBe(2);
  });
});
