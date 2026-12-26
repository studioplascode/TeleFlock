import { describe, expect, test } from "bun:test";
import type { CleanupOwner, CleanupOwnerState, CleanupReport, CleanupWorktree, DiskSpace } from "@/core/gen";
import { formatAge } from "@/design/lib/format";
import { ago, bulkSet, classify, repoForge, sortForPage, totals } from "./classify";
import { CRITICAL_BYTES, diskLevel, hostDisks, showDiskNotice, SNOOZE_MS } from "./disk";
import { type AgentGroup, type AutomationGroup, groupByAutomation, groupByOwner, ownerLabel } from "./groups";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function wt(path: string, p: Partial<CleanupWorktree> = {}): CleanupWorktree {
  return {
    path,
    branch: path.split("/").pop(),
    missing: false,
    dirty: 0,
    orphanCommits: false,
    agents: 0,
    busy: false,
    sizePartial: false,
    activeAt: NOW - 2 * DAY,
    createdAt: NOW - 20 * DAY,
    ...p,
  };
}

const pr = (state: string) => ({ number: 7, url: "https://github.com/o/r/pull/7", title: "t", state, draft: false });

describe("worktree classification", () => {
  test("merged and closed pull requests go with Delete merged/closed, open ones stay", () => {
    expect(classify(wt("/w/a", { pr: pr("MERGED") }), NOW, 14)).toMatchObject({ kind: "merged", shipped: true, stale: false });
    expect(classify(wt("/w/a", { pr: pr("CLOSED") }), NOW, 14)).toMatchObject({ kind: "closed", shipped: true });
    // An open PR is work in review: never stale, however old.
    expect(classify(wt("/w/a", { pr: pr("OPEN"), activeAt: NOW - 400 * DAY }), NOW, 14)).toMatchObject({ kind: "open", shipped: false, stale: false });
  });

  test("a repository's forge: the board's, else a row's merge request, else glab failing for it", () => {
    const mr = { ...pr("MERGED"), url: "https://gitlab.com/g/sub/r/-/merge_requests/7", forge: "gitlab" as const };
    expect(repoForge({ worktrees: [wt("/w/a"), wt("/w/b", { pr: mr })] })).toBe("gitlab");
    expect(repoForge({ worktrees: [wt("/w/a")], prError: "glab (the GitLab CLI) is missing on this host" })).toBe("gitlab");
    expect(repoForge({ worktrees: [wt("/w/a")], prError: "glab has no working sign-in for gitlab.example.com" })).toBe("gitlab");
    expect(repoForge({ worktrees: [wt("/w/a")], prError: "no GitHub remote" })).toBeUndefined();
    expect(repoForge({ worktrees: [wt("/w/a")] }, "gitlab")).toBe("gitlab");
    expect(repoForge({ worktrees: [wt("/w/a", { pr: pr("OPEN") })] })).toBe("github");
  });

  test("stale: no pull request, nothing open in it, untouched for the chosen days", () => {
    const old = wt("/w/old", { activeAt: NOW - 20 * DAY });
    expect(classify(old, NOW, 14)).toMatchObject({ kind: "stale", stale: true, shipped: false });
    expect(classify(old, NOW, 30)).toMatchObject({ kind: "active", stale: false });
    expect(classify(old, NOW, 14).idleDays).toBeCloseTo(20);
    // Open in herdr, or an (idle) agent in it: in use, not stale.
    expect(classify({ ...old, workspaceId: "w4" }, NOW, 14).kind).toBe("active");
    expect(classify({ ...old, agents: 1 }, NOW, 14).kind).toBe("active");
    // No activity known: falls back to when it was created; neither known: never stale.
    expect(classify(wt("/w/x", { activeAt: undefined, createdAt: NOW - 40 * DAY }), NOW, 14).kind).toBe("stale");
    expect(classify(wt("/w/x", { activeAt: undefined, createdAt: undefined }), NOW, 14)).toMatchObject({ kind: "active", idleDays: null });
  });

  test("a folder already gone is never taken by a bulk action (it may be on an unmounted disk)", () => {
    expect(classify(wt("/w/gone", { missing: true, dirty: undefined, activeAt: NOW - 90 * DAY }), NOW, 14)).toMatchObject({ kind: "missing", stale: false, shipped: false });
  });

  test("safety: busy, locked, unsaved detached commits and uncommitted changes keep bulk actions away", () => {
    const merged = { pr: pr("MERGED") };
    expect(classify(wt("/w/a", { ...merged, busy: true, agents: 1 }), NOW, 14)).toMatchObject({ kind: "busy", hold: "busy", shipped: false });
    expect(classify(wt("/w/a", { ...merged, locked: "" }), NOW, 14)).toMatchObject({ kind: "merged", hold: "locked", shipped: false });
    expect(classify(wt("/w/a", { ...merged, orphanCommits: true }), NOW, 14)).toMatchObject({ hold: "orphan", shipped: false });
    expect(classify(wt("/w/a", { ...merged, dirty: 3 }), NOW, 14)).toMatchObject({ hold: "dirty", shipped: false });
    // Unknown change count (git timed out): git itself refuses a dirty one without force.
    expect(classify(wt("/w/a", { ...merged, dirty: undefined }), NOW, 14)).toMatchObject({ hold: undefined, shipped: true });
    expect(classify(wt("/w/gone", { missing: true, locked: "usb disk" }), NOW, 14)).toMatchObject({ kind: "missing", hold: "locked", stale: false });
    expect(classify(wt("/w/old", { activeAt: NOW - 90 * DAY, dirty: 1 }), NOW, 14)).toMatchObject({ kind: "stale", hold: "dirty", stale: false });
  });
});

describe("ages", () => {
  test("the page says how long ago with \"just now\" in the first seconds, never a bare \"now\" (\"Pruned 1.3 GB just now\")", () => {
    expect(ago(0)).toBe("just now");
    expect(ago(1_999)).toBe("just now");
    // A clock a little ahead of the host's.
    expect(ago(-5_000)).toBe("just now");
    for (const ms of [2_000, 12 * 60_000, 3 * DAY]) expect(ago(ms)).toBe(formatAge(ms));
  });
});

describe("bulk sets and totals", () => {
  const report: CleanupReport = {
    scanning: false,
    scannedAt: NOW,
    repos: [
      {
        root: "/r/app",
        name: "app",
        worktrees: [
          wt("/w/merged", { pr: pr("MERGED"), size: 300 }),
          wt("/w/closed-dirty", { pr: pr("CLOSED"), dirty: 2, size: 50 }),
          wt("/w/stale", { activeAt: NOW - 30 * DAY, size: 1000 }),
          wt("/w/gone", { missing: true, dirty: undefined }),
          wt("/w/fresh", { size: 20 }),
          wt("/w/busy", { pr: pr("MERGED"), busy: true, agents: 1, size: 5 }),
        ],
      },
      { root: "/r/lib", name: "lib", worktrees: [wt("/w/lib-merged", { pr: pr("MERGED"), size: 7, sizePartial: true })] },
    ],
  };

  test("Delete merged/closed takes what is safe and lists the rest with why", () => {
    const s = bulkSet(report, "shipped", NOW, 14);
    expect(s.items.map((w) => w.path)).toEqual(["/w/merged", "/w/lib-merged"]);
    expect(s.bytes).toBe(307);
    expect(s.held.map((h) => [h.worktree.path, h.hold])).toEqual([["/w/closed-dirty", "dirty"]]);
  });

  test("Prune stale takes stale ones, not the folders already gone", () => {
    const s = bulkSet(report, "stale", NOW, 14);
    expect(s.items.map((w) => w.path)).toEqual(["/w/stale"]);
    expect(bulkSet(report, "stale", NOW, 60).items).toEqual([]);
  });

  test("totals count kinds and known sizes", () => {
    const t = totals(report, NOW, 14);
    expect(t.worktrees).toBe(7);
    expect(t.bytes).toBe(300 + 50 + 1000 + 20 + 5 + 7);
    expect(t.partial).toBe(true);
    expect(t.byKind).toMatchObject({ merged: 2, closed: 1, stale: 1, missing: 1, active: 1, busy: 1 });
  });

  test("the page lists removable kinds first, the longest idle first within a kind", () => {
    const ws = [wt("/w/z-active"), wt("/w/stale-new", { activeAt: NOW - 20 * DAY }), wt("/w/stale-old", { activeAt: NOW - 50 * DAY }), wt("/w/m", { pr: pr("MERGED") })];
    expect(sortForPage(ws, NOW, 14).map((w) => w.path)).toEqual(["/w/m", "/w/stale-old", "/w/stale-new", "/w/z-active"]);
  });
});

describe("low disk", () => {
  const GIB = 1024 ** 3;
  test("levels by free space and share of the disk", () => {
    expect(diskLevel(1.5 * GIB, 16 * GIB)).toBe("critical");
    expect(diskLevel(CRITICAL_BYTES, 4000 * GIB)).toBe("low");
    expect(diskLevel(9 * GIB, 4000 * GIB)).toBe("low");
    expect(diskLevel(9 * GIB, 32 * GIB)).toBe("ok");
    expect(diskLevel(400 * GIB, 1000 * GIB)).toBe("ok");
    expect(diskLevel(0, 0)).toBe("ok");
    // A 2 TB disk at 91 % is fine; with less than a twentieth left it isn't, however much that is.
    expect(diskLevel(180 * GIB, 2000 * GIB)).toBe("ok");
    expect(diskLevel(80 * GIB, 2000 * GIB)).toBe("low");
  });

  test("of several disks the lowest on space comes first, then the fullest, the home folder's before its equals", () => {
    const at = (mount: string, free: number, total: number): DiskSpace => ({ mount, free: free * GIB, total: total * GIB });
    const order = (...disks: DiskSpace[]) => hostDisks({ diskFree: disks[0]?.free ?? 0, diskTotal: disks[0]?.total ?? 0, disks }).map((d) => d.mount);
    expect(order(at("/home", 400, 1000), at("/data", 180, 2000))).toEqual(["/data", "/home"]);
    expect(order(at("/home", 400, 1000), at("/data", 180, 2000), at("/var", 5, 60))).toEqual(["/var", "/data", "/home"]);
    expect(order(at("/home", 5, 60), at("/data", 180, 2000), at("/var", 1, 500))).toEqual(["/var", "/home", "/data"]);
    expect(order(at("/home", 500, 1000), at("/data", 1000, 2000))).toEqual(["/home", "/data"]);
    // One disk (or an older host): no name, and it is the home folder's.
    expect(hostDisks({ diskFree: 5 * GIB, diskTotal: 100 * GIB })).toEqual([{ mount: undefined, home: true, free: 5 * GIB, total: 100 * GIB, pct: 95, level: "low" }]);
    expect(hostDisks({ diskFree: 0, diskTotal: 0 })).toEqual([]);
  });

  test("hiding the notice lasts a day, unless the disk gets worse", () => {
    expect(showDiskNotice("ok", undefined, NOW)).toBe(false);
    expect(showDiskNotice("low", undefined, NOW)).toBe(true);
    const snooze = { level: "low" as const, until: NOW + SNOOZE_MS };
    expect(showDiskNotice("low", snooze, NOW + 1000)).toBe(false);
    expect(showDiskNotice("critical", snooze, NOW + 1000)).toBe(true);
    expect(showDiskNotice("low", snooze, NOW + SNOOZE_MS)).toBe(true);
  });
});

describe("agent groups", () => {
  const owner = (key: string, state: CleanupOwnerState, name?: string): CleanupOwner => ({ key, state, name, title: `${key} task` });
  const report: CleanupReport = {
    scanning: false,
    scannedAt: NOW,
    owners: [owner("/s/live.jsonl", "live", "kanban"), owner("/s/gone.jsonl", "gone")],
    repos: [
      {
        root: "/r/app",
        name: "app",
        worktrees: [
          wt("/w/k1", { owner: { key: "/s/live.jsonl", subagents: [] }, size: 10 }),
          wt("/w/g-merged", { owner: { key: "/s/gone.jsonl", subagents: ["Fix"] }, pr: pr("MERGED"), size: 100 }),
          wt("/w/g-dirty", { owner: { key: "/s/gone.jsonl", subagents: ["Fix"] }, pr: pr("CLOSED"), dirty: 2, size: 5 }),
          wt("/w/nobody", { activeAt: NOW - 30 * DAY, size: 1 }),
        ],
      },
      { root: "/r/lib", name: "lib", worktrees: [wt("/w/g-stale", { owner: { key: "/s/gone.jsonl", subagents: [] }, activeAt: NOW - 40 * DAY, size: 7 })] },
    ],
  };

  test("worktrees go under their main agent, subagent worktrees included; unattributed ones last", () => {
    const groups = groupByOwner(report, NOW, 14);
    expect(groups.map((g) => g.key)).toEqual(["/s/gone.jsonl", "/s/live.jsonl", null]);
    const gone = groups[0] as AgentGroup;
    expect(gone.items.map((p) => p.worktree.path)).toEqual(["/w/g-merged", "/w/g-dirty", "/w/g-stale"]);
    expect(gone.repos).toEqual(["app", "lib"]);
    expect(gone.bytes).toBe(112);
    expect(ownerLabel(gone.owner)).toBe("/s/gone.jsonl task");
    expect(ownerLabel(groups[1]?.owner)).toBe("kanban");
  });

  test("a group's Delete takes its merged, closed and stale worktrees with the bulk safety", () => {
    const [gone, , nobody] = groupByOwner(report, NOW, 14) as [AgentGroup, AgentGroup, AgentGroup];
    expect(gone.cleanable.items.map((w) => w.path)).toEqual(["/w/g-merged", "/w/g-stale"]);
    expect(gone.cleanable.held.map((h) => [h.worktree.path, h.hold])).toEqual([["/w/g-dirty", "dirty"]]);
    expect(nobody.cleanable.items.map((w) => w.path)).toEqual(["/w/nobody"]);
  });
});

describe("automation groups", () => {
  const made = (id: string, name: string, kind: "run" | "dedicated", inUse = false) => ({ automation: name, automationId: id, automationKind: kind, automationInUse: inUse });
  const report: CleanupReport = {
    scanning: false,
    scannedAt: NOW,
    owners: [],
    repos: [
      {
        root: "/r/app",
        name: "app",
        worktrees: [
          wt("/w/own", { ...made("au1", "Weekly triage", "dedicated", true), pr: pr("MERGED"), size: 500 }),
          wt("/w/run-merged", { ...made("au1", "Weekly triage", "run"), pr: pr("MERGED"), size: 100 }),
          wt("/w/run-open", { ...made("au1", "Weekly triage", "run"), pr: pr("OPEN"), size: 10 }),
          wt("/w/run-dirty", { ...made("au1", "Weekly triage", "run"), dirty: 2, size: 5 }),
          wt("/w/run-gone", { ...made("au1", "Weekly triage", "run"), missing: true, dirty: undefined }),
          wt("/w/old-own", { ...made("au1", "Weekly triage", "dedicated"), activeAt: NOW - 30 * DAY, size: 1 }),
          wt("/w/deleted", { ...made("au9", "Lockfile refresh", "run"), size: 7 }),
          // A host before 0.9.7 names the automation only.
          wt("/w/legacy", { automation: "Nightly audit", size: 3 }),
          wt("/w/agent", { owner: { key: "/s/a.jsonl", subagents: [] }, size: 2 }),
        ],
      },
    ],
  };

  test("its own worktree that every run works in is held from every bulk action, Delete merged/closed too", () => {
    const own = report.repos[0]?.worktrees[0] as CleanupWorktree;
    expect(classify(own, NOW, 14)).toMatchObject({ kind: "merged", hold: "reused", shipped: false });
    expect(bulkSet(report, "shipped", NOW, 14).held.some((h) => h.worktree === own && h.hold === "reused")).toBe(true);
    // No longer used by its automation: an ordinary worktree.
    expect(classify({ ...own, automationInUse: false }, NOW, 14)).toMatchObject({ hold: undefined, shipped: true });
  });

  test("worktrees go under the automation that made it, its own first; the others stay with their agent", () => {
    const groups = groupByAutomation(report, NOW, 14);
    expect(groups.map((g) => [g.key, g.name])).toEqual([
      ["au1", "Weekly triage"],
      ["au9", "Lockfile refresh"],
      ["name:Nightly audit", "Nightly audit"],
    ]);
    const triage = groups[0] as AutomationGroup;
    expect(triage.items[0]?.worktree.path).toBe("/w/own");
    expect(triage.own?.path).toBe("/w/own");
    expect(triage.bytes).toBe(500 + 100 + 10 + 5 + 1);
    const placed = new Set(groups.flatMap((g) => g.items.map((p) => p.worktree.path)));
    const agents = groupByOwner(report, NOW, 14, placed);
    expect(agents.flatMap((g) => g.items.map((p) => p.worktree.path))).toEqual(["/w/agent"]);
  });

  test("its Delete takes every worktree but the held ones, its own included, and lists what stays and why", () => {
    const triage = groupByAutomation(report, NOW, 14)[0] as AutomationGroup;
    expect(triage.clean.items.map((w) => w.path).sort()).toEqual(["/w/old-own", "/w/run-merged", "/w/run-open"]);
    expect(triage.clean.bytes).toBe(111);
    expect(triage.clean.held.map((h) => [h.worktree.path, h.hold])).toEqual([
      ["/w/own", "reused"],
      ["/w/run-gone", "missing"],
      ["/w/run-dirty", "dirty"],
    ]);
  });
});
