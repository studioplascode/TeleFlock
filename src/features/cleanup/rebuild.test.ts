import { describe, expect, test } from "bun:test";
import type { CleanupPruneRun, CleanupPrunePlan, CleanupPruneStatus, CleanupReport, CleanupWorktree } from "@/core/gen";
import { DemoCleanup } from "@/core/demo/cleanup";
import { ManualClock } from "@/core/demo/clock";
import { REPOS, WORKTREES } from "@/core/demo/data";
import {
  NO_PRUNE,
  PRUNE_ALL_MAX,
  biggestSet,
  defaultUnticked,
  folderKey,
  peeksReport,
  planTotals,
  plannedOf,
  pruneAllSet,
  pruneAnswered,
  pruneRetryIn,
  pruneTargets,
  pruneUnanswered,
  prunedLine,
  runTitle,
  runTotals,
} from "./rebuild";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const size = (b: number) => `${(b / GB).toFixed(1)} GB`;

function wt(path: string, over: Partial<CleanupWorktree> = {}): CleanupWorktree {
  return { path, missing: false, orphanCommits: false, agents: 0, busy: false, sizePartial: false, ...over };
}

const rebuildable = (bytes: number) => ({ bytes, folders: [{ path: "target", rebuild: "cargo build", bytes, shared: 0, files: 9 }], more: 0, at: 1 });
const reportOf = (worktrees: CleanupWorktree[]) => ({ scanning: false, repos: [{ root: "/r", name: "r", worktrees }], prune: true }) as CleanupReport;

/** A run going at its first folder, with what it planned. */
function going(startedAt: number, over: Partial<CleanupPruneRun> = {}): CleanupPruneRun {
  return {
    startedAt,
    planned: 4 * GB,
    freed: GB,
    worktrees: [{ path: "/wt/a", state: "pruning", freed: GB, folders: [{ path: "target", state: "pruning", freed: GB, left: 0 }] }],
    ...over,
  };
}

describe("rebuildable folders", () => {
  test("Prune all idle and the notice take idle worktrees only, biggest first; the notice only big ones, Prune all not trivia", () => {
    const report = reportOf([
      wt("/wt/small", { rebuildable: rebuildable(20 * MB) }),
      wt("/wt/big", { rebuildable: rebuildable(4 * GB) }),
      wt("/wt/busy", { agents: 1, busy: true, rebuildable: rebuildable(9 * GB) }),
      wt("/wt/gone", { missing: true, rebuildable: rebuildable(9 * GB) }),
      wt("/wt/mid", { rebuildable: rebuildable(GB) }),
      wt("/wt/tiny", { rebuildable: rebuildable(5 * MB) }),
    ]);
    const all = pruneAllSet(report);
    expect(all.items.map((w) => w.path)).toEqual(["/wt/big", "/wt/mid", "/wt/small"]);
    expect(all.bytes).toBe(5 * GB + 20 * MB);
    // The tile still counts every idle worktree; nothing was cut by the cap, so it reads "Prune all idle".
    expect(all.idle).toEqual({ worktrees: 4, bytes: 5 * GB + 25 * MB });
    expect(all.capped).toBe(false);
    expect(biggestSet(report)).toMatchObject({ bytes: 5 * GB });
    expect(biggestSet(report).items.map((w) => w.path)).toEqual(["/wt/big", "/wt/mid"]);
  });

  test("on a host with many idle worktrees Prune all idle plans only the biggest, and says so", () => {
    const many = Array.from({ length: PRUNE_ALL_MAX + 12 }, (_, i) => wt(`/wt/${String(i).padStart(3, "0")}`, { rebuildable: rebuildable((i + 11) * MB) }));
    const all = pruneAllSet(reportOf(many));
    expect(all.items).toHaveLength(PRUNE_ALL_MAX);
    expect(all.items[0]?.path).toBe(`/wt/${String(PRUNE_ALL_MAX + 11).padStart(3, "0")}`);
    expect(all.items.at(-1)?.path).toBe("/wt/012");
    expect(all.capped).toBe(true);
    expect(all.idle.worktrees).toBe(PRUNE_ALL_MAX + 12);
    expect(all.idle.bytes).toBeGreaterThan(all.bytes);
  });

  test("the preview prunes the ticked folders of the worktrees not refused, as the plan named them", () => {
    const plan: CleanupPrunePlan = {
      worktrees: [
        { path: "/wt/busy", folders: [], bytes: 0, kept: [], error: { code: "busy", message: "/wt/busy: sleep (pid 9) runs in it", retryable: true } },
        {
          path: "/wt/a",
          folders: [
            { path: "target", rebuild: "cargo build", bytes: 3 * GB, shared: 0, files: 1, id: "1:2" },
            { path: "node_modules", rebuild: "bun install", bytes: GB, shared: 5 * GB, files: 1, id: "1:3", partial: true },
          ],
          bytes: 4 * GB,
          kept: [{ path: "build", why: "git tracks files in it" }],
        },
      ],
    };
    const items = plannedOf(plan, [wt("/wt/a", { repoRoot: "/r", branch: "feat" })]);
    expect(items.map((i) => i.planned.path)).toEqual(["/wt/a", "/wt/busy"]);
    expect(planTotals(items, new Set())).toEqual({ worktrees: 1, folders: 2, bytes: 4 * GB, partial: true, scanned: false, refused: 1 });
    const off = new Set([folderKey("/wt/a", "node_modules")]);
    expect(planTotals(items, off)).toEqual({ worktrees: 1, folders: 1, bytes: 3 * GB, partial: false, scanned: false, refused: 1 });
    expect(pruneTargets(items, off)).toEqual([{ path: "/wt/a", repoRoot: "/r", folders: [{ path: "target", id: "1:2", bytes: 3 * GB }] }]);
    expect(pruneTargets(items, new Set([folderKey("/wt/a", "node_modules"), folderKey("/wt/a", "target")]))).toEqual([]);
  });

  test("a folder nothing says how to make again starts unticked; one measured by the last scan makes the total approximate", () => {
    const plan: CleanupPrunePlan = {
      worktrees: [
        {
          path: "/wt/a",
          folders: [
            { path: "node_modules", rebuild: "bun install", bytes: GB, shared: 0, files: 1, id: "1:2", scannedAt: 5 },
            { path: ".venv", bytes: 2 * GB, shared: 0, files: 1, id: "1:3", noManifest: true },
          ],
          bytes: 3 * GB,
          kept: [],
          incomplete: true,
        },
        { path: "/wt/late", folders: [{ path: ".venv", bytes: GB, shared: 0, files: 1, noManifest: true }], bytes: 0, kept: [], error: { code: "timeout", message: "/wt/late: out of time", retryable: true } },
      ],
    };
    const off = defaultUnticked(plan);
    expect([...off]).toEqual([folderKey("/wt/a", ".venv")]);
    const items = plannedOf(plan, []);
    expect(pruneTargets(items, off)).toEqual([{ path: "/wt/a", repoRoot: undefined, folders: [{ path: "node_modules", id: "1:2", bytes: GB }] }]);
    expect(planTotals(items, off)).toEqual({ worktrees: 1, folders: 1, bytes: GB, partial: false, scanned: true, refused: 1 });
  });

  test("a run's progress and its title, stopped or removing what prunes left too", () => {
    const run: CleanupPruneRun = {
      startedAt: 1,
      planned: 4 * GB,
      freed: GB,
      worktrees: [
        {
          path: "/wt/a",
          state: "pruning",
          freed: GB,
          folders: [
            { path: "target", state: "pruning", freed: GB, left: 0 },
            { path: "node_modules", state: "waiting", freed: 0, left: 0 },
          ],
        },
        { path: "/wt/b", state: "kept", freed: 0, folders: [{ path: "target", state: "kept", freed: 0, left: 0, note: "it was replaced since the preview" }] },
      ],
    };
    expect(runTotals(run)).toMatchObject({ done: 1, of: 3, went: 0, kept: 1, stopped: 0, finished: false, current: { worktree: "/wt/a", folder: "target" } });
    expect(runTitle(run, size)).toBe("Pruning… 1.0 GB freed");
    expect(runTitle({ ...run, finishedAt: 2 }, size)).toBe("Freed 1.0 GB");
    expect(runTitle({ ...run, freed: 0, finishedAt: 2, worktrees: [run.worktrees[1]!] }, size)).toBe("Nothing was pruned");
    expect(runTitle({ ...run, leftovers: true }, size)).toBe("Removing what is left… 1.0 GB freed");

    const stopped: CleanupPruneRun = {
      ...run,
      finishedAt: 3,
      stopped: true,
      worktrees: [
        {
          path: "/wt/a",
          state: "stopped",
          freed: GB,
          folders: [
            { path: "web/node_modules", state: "done", freed: 0, left: 0 },
            { path: "target", state: "stopped", freed: GB, left: 0, note: "set aside as .teleflock-pruning.target.18c2" },
            { path: "node_modules", state: "kept", freed: 0, left: 0, note: "not started: the prune was stopped" },
          ],
        },
      ],
    };
    expect(runTotals(stopped)).toMatchObject({ done: 3, of: 3, went: 1, kept: 1, stopped: 1, finished: true });
    expect(runTotals(stopped).current).toBeUndefined();
    expect(runTitle(stopped, size)).toBe("Stopped · freed 1.0 GB of 4.0 GB");
    expect(runTitle({ ...stopped, finishedAt: undefined }, size)).toBe("Stopping…");
  });

  test("a pruned row says what makes its folders again, never that a resume does", () => {
    const folder = (path: string, rebuild?: string, noManifest?: boolean) => ({ path, rebuild, bytes: 1, shared: 0, files: 0, noManifest });
    expect(prunedLine({ at: 1, bytes: 2, folders: [folder("target", "cargo build"), folder("web/node_modules", "bun install")] })).toBe(
      "the next build or install makes target/ and web/node_modules/ again (cargo build, bun install)",
    );
    expect(prunedLine({ at: 1, bytes: 2, folders: [folder("a", "x"), folder("b"), folder("c", "x"), folder("d")] })).toBe("the next build or install makes a/, b/ and 2 more again (x)");
    expect(prunedLine({ at: 1, bytes: 2, folders: [folder(".turbo")] })).toBe("the next build or install makes .turbo/ again");
    // A virtualenv made by hand, ticked anyway: nothing promises it comes back.
    expect(prunedLine({ at: 1, bytes: 2, folders: [folder("target", "cargo build"), folder(".venv", undefined, true)] })).toBe(
      "the next build or install makes target/ again (cargo build); .venv/ had no build or lock file beside it",
    );
    expect(prunedLine({ at: 1, bytes: 2, folders: [folder(".venv", undefined, true)] })).toBe(".venv/ had no build or lock file beside it");
  });

  test("the run shown: a run the host answers without after a restart stays, interrupted, ended once, with what it left", () => {
    const left = [{ worktree: "/wt/a", path: "target", name: ".teleflock-pruning.target.18c2", at: 1, bytes: 3 * GB }];
    const seen = pruneAnswered(NO_PRUNE, { run: going(100) }, 1000);
    expect(seen).toMatchObject({ run: { startedAt: 100 }, seenAt: 1000, ended: 0 });
    // tf-hostd restarted: no run in its memory, the folder it was deleting set aside.
    const lost = pruneAnswered(seen, { leftovers: left }, 2000);
    expect(lost.run).toBe(seen.run);
    expect(lost).toMatchObject({ interrupted: true, seenAt: 1000, leftovers: left, ended: 1 });
    // Asked again: still that run, ended once.
    expect(pruneAnswered(lost, {}, 3000)).toMatchObject({ run: { startedAt: 100 }, interrupted: true, leftovers: [], ended: 1 });
    // Remove what is left starts a run: followed.
    const removing = pruneAnswered(lost, { run: going(5000, { leftovers: true }) }, 5000);
    expect(removing).toMatchObject({ run: { startedAt: 5000, leftovers: true }, ended: 1 });
    expect(removing.interrupted).toBeUndefined();
  });

  test("the run shown: an end is counted once; a finished run stays shown after a restart; another run going is followed", () => {
    const seen = pruneAnswered(NO_PRUNE, { run: going(100) }, 1000);
    const done = pruneAnswered(seen, { run: { ...going(100), finishedAt: 1500 } }, 1600);
    expect(done).toMatchObject({ run: { finishedAt: 1500 }, ended: 1 });
    expect(pruneAnswered(done, { run: { ...going(100), finishedAt: 1500 } }, 2100).ended).toBe(1);
    // A restart after it finished: the last run stays shown, not as interrupted.
    const after = pruneAnswered(done, {}, 2600);
    expect(after).toMatchObject({ run: { startedAt: 100, finishedAt: 1500 }, ended: 1 });
    expect(after.interrupted).toBeUndefined();
    // Restarted while going, and another device started a prune since: that one is followed, the lost one ended.
    expect(pruneAnswered(seen, { run: going(1800) }, 2000)).toMatchObject({ run: { startedAt: 1800 }, ended: 1 });
    // …or another one already finished: the lost one stays, as it is what this page followed.
    expect(pruneAnswered(seen, { run: { ...going(1800), finishedAt: 1900 } }, 2000)).toMatchObject({ run: { startedAt: 100 }, interrupted: true, ended: 1 });
  });

  test("the run shown: a run going the host can't be asked about is shown as last seen until it answers, asked again less and less often", () => {
    const seen = pruneAnswered(NO_PRUNE, { run: going(100) }, 1000);
    const stale = pruneUnanswered(seen);
    expect(stale).toMatchObject({ run: { startedAt: 100 }, stale: true, seenAt: 1000 });
    expect(pruneUnanswered(stale)).toBe(stale);
    expect(pruneAnswered(stale, { run: going(100, { freed: 2 * GB }) }, 9000)).toMatchObject({ run: { freed: 2 * GB }, seenAt: 9000 });
    expect(pruneAnswered(stale, { run: going(100) }, 9000).stale).toBeUndefined();
    // Nothing going: nothing is last seen.
    const done = pruneAnswered(NO_PRUNE, { run: { ...going(100), finishedAt: 200 } }, 1000);
    expect(pruneUnanswered(done)).toBe(done);
    expect([1, 2, 3, 4, 5, 9].map(pruneRetryIn)).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
  });

  test("the low-disk notice asks only hosts whose tf-hostd knows `peek` (0.10.0 on), the demo host always", () => {
    expect(peeksReport("tailscaleSsh", "0.9.12")).toBe(false);
    expect(peeksReport("tailscaleSsh", "0.10.0")).toBe(true);
    expect(peeksReport("local", "tf-hostd 0.11.2")).toBe(true);
    expect(peeksReport("local", undefined)).toBe(false);
    expect(peeksReport("demo", undefined)).toBe(true);
  });

  test("the demo prunes what the preview listed: the row says so, its size and the host's disk get it back, an agent's worktree is refused", () => {
    const clock = new ManualClock();
    let freed = 0;
    const host = new DemoCleanup({
      supported: true,
      clock,
      state: () => ({ agents: [], workspaces: [] }) as never,
      call: (m: string) => (m === "worktree.list" ? { worktrees: [] } : {}),
      freed: (b) => (freed += b),
      prune: null,
    });
    const report = () => host.call("cleanup.worktrees", { refresh: false, waitMs: 0, latest: true }) as CleanupReport;
    const path = `${WORKTREES}/teleflock/ws-reconnect-v1`;
    const row = () => report().repos.flatMap((r) => r.worktrees).find((w) => w.path === path);
    const before = row();
    expect(report().prune).toBe(true);
    expect(before?.rebuildable?.folders.map((f) => f.path)).toEqual(["target", "node_modules"]);
    const main = REPOS.find((r) => r.name === "teleflock")?.root ?? "";
    const plan = host.call("cleanup.prunePlan", { worktrees: [{ path }, { path: main }] }) as CleanupPrunePlan;
    expect(plan.worktrees[1]?.error?.code).toBe("not_git_repo");
    const items = plannedOf(plan, report().repos.flatMap((r) => r.worktrees));
    const started = host.call("cleanup.prune", { worktrees: pruneTargets(items, defaultUnticked(plan)), waitMs: 0 }) as CleanupPruneStatus;
    expect(started.run?.finishedAt).toBeUndefined();
    expect(() => host.call("cleanup.prune", { worktrees: pruneTargets(items, new Set()), waitMs: 0 })).toThrow(/already pruning/);
    clock.advance(5000);
    const done = host.call("cleanup.pruneStatus", { waitMs: 0 }) as CleanupPruneStatus;
    expect(done.run?.finishedAt).toBeDefined();
    expect(done.run?.freed).toBe(plan.worktrees[0]?.bytes);
    expect(freed).toBe(plan.worktrees[0]?.bytes ?? -1);
    const after = row();
    expect(after?.rebuildable).toBeUndefined();
    expect(after?.size).toBe((before?.size ?? 0) - freed);
    expect(after?.pruned && prunedLine(after.pruned)).toBe("the next build or install makes target/ and node_modules/ again (cargo build, bun install)");
  });
});
