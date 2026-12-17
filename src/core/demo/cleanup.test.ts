import { describe, expect, test } from "bun:test";
import { expectOf } from "@/features/cleanup/background";
import { bulkSet, classify } from "@/features/cleanup/classify";
import { discardOf, expectForAll, planDeleteAll } from "@/features/cleanup/deleteAll";
import { diskLevel, showDiskNotice } from "@/features/cleanup/disk";
import { groupByAutomation, groupByOwner } from "@/features/cleanup/groups";
import { NOTICE_FROM, biggestSet, defaultUnticked, plannedOf, pruneAllSet, pruneTargets, showsRebuildable } from "@/features/cleanup/rebuild";
import { DemoCleanup, type DemoPruneKnob } from "./cleanup";
import { ManualClock } from "./clock";
import type { CleanupPlan, CleanupPrunePlan, CleanupPruneStatus, CleanupReport, CleanupStorage, CleanupWorktree, HostHealth, HostState } from "../gen";
import { REPOS, WORKTREES } from "./data";
import { DemoEngine } from "./engine";
import type { DemoDiskKnob } from "./host";

const MIN = 60_000;

function rig(disk: DemoDiskKnob = null) {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock, disk });
  /** forge's health as its snapshot said it. */
  let health: HostHealth | undefined;
  engine.subscribe((e) => {
    if (e.type === "hostSnapshot" && e.hostId === "forge") health = e.state.health;
  });
  clock.advance(5000);
  /** A call that is given `ms` of demo time to answer. */
  const call = async <T,>(hostId: string, method: string, params: unknown = {}, ms = 400): Promise<T> => {
    const p = engine.callHost(hostId, method, params);
    clock.advance(ms);
    return (await p) as T;
  };
  // Without `latest` (apps before 0.9.6) the seeded report, 12 minutes old, starts a scan.
  const scanned = () => call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 5000 }, 2500);
  return { clock, call, scanned, health: () => health };
}

const all = (r: CleanupReport): CleanupWorktree[] => r.repos.flatMap((x) => x.worktrees);
const at = (r: CleanupReport, path: string) => all(r).find((w) => w.path === path);

/** forge's Cleanup host alone (no agents on its board), on a clock the test moves: what its prunes gave the disk, its restarts. */
function alone(knob: DemoPruneKnob = null) {
  const clock = new ManualClock();
  let freed = 0;
  let restarts = 0;
  const host = new DemoCleanup({
    supported: true,
    clock,
    state: () => ({ agents: [], workspaces: [] }) as never,
    call: (m: string) => (m === "worktree.list" ? { worktrees: [] } : {}),
    freed: (b) => (freed += b),
    restarted: () => (restarts += 1),
    prune: knob,
  });
  const call = <T,>(method: string, params: Record<string, unknown> = {}) => host.call(method, params) as T;
  const row = (path: string) => at(call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 0, latest: true }), path);
  /** Plans the worktrees and prunes every folder the preview ticks. */
  const prune = (paths: string[]) => {
    const plan = call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: paths.map((path) => ({ path })) });
    return { plan, started: call<CleanupPruneStatus>("cleanup.prune", { worktrees: pruneTargets(plannedOf(plan, []), defaultUnticked(plan)), waitMs: 0 }) };
  };
  return { clock, call, row, prune, freed: () => freed, restarts: () => restarts };
}

const WS_V1 = `${WORKTREES}/teleflock/ws-reconnect-v1`;
const DOCS = `${WORKTREES}/herdr-web/docs-typos`;

describe("demo cleanup", () => {
  test("without `latest` a report over a minute old starts a scan that fills sizes and pull requests in, then answers at once", async () => {
    const r = rig();
    const first = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0 });
    expect(first.scanning).toBe(true);
    expect(all(first).every((w) => w.size === undefined && w.pr === undefined)).toBe(true);
    const done = await r.scanned();
    expect(done.scanning).toBe(false);
    expect(typeof done.scannedAt).toBe("number");
    expect(all(done).some((w) => w.size !== undefined)).toBe(true);
    // gobump: a parked agent's worktree whose pull request is merged
    const gobump = all(done).find((w) => w.lastAgent?.name === "gobump");
    expect(gobump?.pr?.state).toBe("MERGED");
    expect(gobump?.lastAgent?.parked).toBe(true);
  });

  test("a 0.9.6 host answers `latest` at once from the report of its background pass 12 minutes ago: no scan starts", async () => {
    const r = rig();
    const t0 = r.clock.now();
    const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 5000, latest: true });
    expect(report.scanning).toBe(false);
    expect(report.scannedAt).toBe(t0 - 12 * MIN);
    expect(report.background).toEqual({ everyMs: 30 * MIN, running: false, nextAt: t0 + 18 * MIN - 1200 });
    expect(report.stats).toMatchObject({ kind: "background", at: t0 - 12 * MIN, low: true, cancelled: false, statuses: 0, sizeWalks: 0, dirReads: 0, prLookups: 0, sessionBytes: 0 });
    expect(report.stats?.statusesKept).toBe(all(report).length);
    // Sizes and pull requests are filled in already.
    expect(all(report).filter((w) => !w.missing).every((w) => w.size !== undefined)).toBe(true);
    expect(all(report).find((w) => w.lastAgent?.name === "gobump")?.pr?.state).toBe("MERGED");
    const again = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    expect(again).toMatchObject({ scanning: false, scannedAt: t0 - 12 * MIN });
    // Rescan runs a scan the page follows (`background.running` false).
    const rescan = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: true, waitMs: 0, latest: true });
    expect(rescan).toMatchObject({ scanning: true, background: { running: false } });
    const done = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 5000, latest: true }, 2500);
    expect(done.scanning).toBe(false);
    expect(done.stats).toMatchObject({ kind: "refresh", low: false });
    expect(done.scannedAt).toBeGreaterThan(t0);
  });

  test("a background pass every 30 minutes: not followed, sizes kept while it runs, then the report's time", () => {
    const clock = new ManualClock();
    const host = new DemoCleanup({ supported: true, clock, state: () => ({ agents: [], workspaces: [] }) as never, call: (m: string) => (m === "worktree.list" ? { worktrees: [] } : {}) });
    const ask = () => host.call("cleanup.worktrees", { refresh: false, waitMs: 5000, latest: true }) as CleanupReport;
    const t0 = clock.now();
    expect(ask().background?.nextAt).toBe(t0 + 18 * MIN - 1200);
    clock.advance(18 * MIN - 600);
    const during = ask();
    expect(during).toMatchObject({ scanning: true, scannedAt: t0 - 12 * MIN, background: { everyMs: 30 * MIN, running: true } });
    expect(during.background?.nextAt).toBeUndefined();
    expect(all(during).filter((w) => !w.missing).every((w) => w.size !== undefined)).toBe(true);
    clock.advance(1000);
    const after = ask();
    expect(after).toMatchObject({ scanning: false, scannedAt: t0 + 18 * MIN, background: { running: false, nextAt: t0 + 48 * MIN - 1200 } });
    expect(after.stats).toMatchObject({ kind: "background", low: true, ms: 1200 });
  });

  test("forget drops only git's record of a folder that is gone; one that is there is refused (not_missing)", async () => {
    const r = rig();
    const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    const present = `${WORKTREES}/teleflock/ws-reconnect-v1`;
    const gone = `${WORKTREES}/teleflock/try-yjs`;
    expect(at(report, gone)?.missing).toBe(true);
    await expect(r.call("forge", "cleanup.remove", { path: present, force: false, trust: false, forget: true })).rejects.toMatchObject({ code: "not_missing" });
    await r.call("forge", "cleanup.remove", { path: gone, force: false, trust: false, forget: true, expect: expectOf(at(report, gone) as CleanupWorktree) });
    const after = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    expect(at(after, gone)).toBeUndefined();
    expect(at(after, present)).toBeDefined();
  });

  test("a removal confirmed on facts that changed since is refused (worktree_changed); the current ones pass", async () => {
    const r = rig();
    const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    const w = at(report, `${WORKTREES}/teleflock/ws-reconnect-v1`) as CleanupWorktree;
    const shown = expectOf(w);
    await expect(r.call("forge", "cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: { ...shown, head: "0000000" } })).rejects.toMatchObject({
      code: "worktree_changed",
      message: expect.stringContaining("HEAD moved"),
    });
    await expect(r.call("forge", "cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: { ...shown, branch: "feat/other" } })).rejects.toMatchObject({ code: "worktree_changed" });
    // A herdr workspace shows this one now: the page saw none.
    const open = all(report).find((x) => x.workspaceId !== undefined) as CleanupWorktree;
    await expect(r.call("forge", "cleanup.remove", { path: open.path, force: false, trust: false, forget: false, expect: { ...expectOf(open), workspaceId: undefined } })).rejects.toMatchObject({
      code: "worktree_changed",
    });
    // An automation works in this one again as its own worktree: the page showed a former one.
    const own = all(report).find((x) => x.automationInUse) as CleanupWorktree;
    await expect(r.call("forge", "cleanup.remove", { path: own.path, force: false, trust: false, forget: false, expect: { ...expectOf(own), automationInUse: false } })).rejects.toMatchObject({
      code: "worktree_changed",
      message: expect.stringContaining("automation works in it again"),
    });
    // Its folder is another repository's checkout now: the page listed it under this one.
    await expect(r.call("forge", "cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: { ...shown, repoRoot: "/home/dev/code/elsewhere" } })).rejects.toMatchObject({
      code: "worktree_changed",
      message: expect.stringContaining("checkout of"),
    });
    expect(at(await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true }), w.path)).toBeDefined();
    await r.call("forge", "cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: shown });
    expect(at(await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true }), w.path)).toBeUndefined();
  });

  test("every kind and safety hold shows up", async () => {
    const r = rig();
    const report = await r.scanned();
    const now = r.clock.now();
    const kinds = new Set(all(report).map((w) => classify(w, now, 14).kind));
    for (const k of ["merged", "closed", "stale", "missing", "active"]) expect(kinds.has(k as never)).toBe(true);
    const holds = new Set(all(report).map((w) => classify(w, now, 14).hold));
    for (const h of ["dirty", "locked", "orphan"]) expect(holds.has(h as never)).toBe(true);
    const shipped = bulkSet(report, "shipped", now, 14);
    expect(shipped.items.length).toBeGreaterThan(0);
    expect(shipped.held.map((h) => h.hold)).toContain("dirty");
  });

  test("omp-plugins is on GitLab: its worktrees' merge requests, merged or open, say so", async () => {
    const r = rig();
    const report = await r.scanned();
    const plugins = report.repos.find((x) => x.name === "omp-plugins");
    const rows = Object.fromEntries((plugins?.worktrees ?? []).map((w) => [w.path.split("/").pop(), w.pr]));
    expect(rows["jira-sync"]).toMatchObject({ number: 19, state: "MERGED", forge: "gitlab", url: "https://gitlab.com/demo/tools/omp-plugins/-/merge_requests/19" });
    expect(rows["feat-linear"]).toMatchObject({ number: 23, state: "OPEN", forge: "gitlab" });
    expect(classify(at(report, `${WORKTREES}/omp-plugins/jira-sync`) as CleanupWorktree, r.clock.now(), 14).kind).toBe("merged");
    // GitHub's rows stay as they were
    expect(all(report).find((w) => w.lastAgent?.name === "gobump")?.pr?.forge).toBeUndefined();
  });

  test("cleanup.remove keeps hostd's checks: locked never, unsaved commits and changes need force", async () => {
    const r = rig();
    await r.scanned();
    const locked = `${WORKTREES}/marketing-site/hero-v1`;
    await expect(r.call("forge", "cleanup.remove", { path: locked, force: true, trust: false })).rejects.toMatchObject({ code: "worktree_locked" });
    const orphan = `${WORKTREES}/teleflock/bisect-flaky`;
    await expect(r.call("forge", "cleanup.remove", { path: orphan, force: false, trust: false })).rejects.toMatchObject({ code: "orphan_commits" });
    await r.call("forge", "cleanup.remove", { path: orphan, force: true, trust: false });
    const dirty = `${WORKTREES}/api-gateway/fix-rate-limit`;
    await expect(r.call("forge", "cleanup.remove", { path: dirty, force: false, trust: false })).rejects.toMatchObject({ code: "dirty_worktree" });
    const stale = `${WORKTREES}/teleflock/ws-reconnect-v1`;
    await r.call("forge", "cleanup.remove", { path: stale, force: false, trust: false });
    const after = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0 });
    expect(at(after, stale)).toBeUndefined();
    expect(at(after, orphan)).toBeUndefined();
    expect(at(after, locked)).toBeDefined();
  });

  test("a parked agent's merged worktree goes by path and its card with it", async () => {
    const r = rig();
    const report = await r.scanned();
    const gobump = all(report).find((w) => w.lastAgent?.name === "gobump") as CleanupWorktree;
    await r.call("forge", "cleanup.remove", { path: gobump.path, force: false, trust: false });
    const again = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: true, waitMs: 5000 }, 2500);
    expect(at(again, gobump.path)).toBeUndefined();
  });

  test("omp storage: a dry run of blobs, WAL and compression; apply only what was picked; sessions never", async () => {
    const r = rig();
    const idle = await r.call<CleanupStorage>("forge", "cleanup.storage", { waitMs: 0 });
    expect(idle.check).toBeUndefined();
    await expect(r.call("forge", "cleanup.storageRun", { apply: true, categories: [] })).rejects.toMatchObject({ code: "invalid_params" });
    const checked = await r.call<CleanupStorage>("forge", "cleanup.storageRun", { apply: false, categories: [] }, 3000);
    expect(checked.running).toBeUndefined();
    expect(checked.check?.categories).toEqual(["blobs", "compress", "wal"]);
    expect(checked.check?.blobs?.wouldDelete).toBeGreaterThan(0);
    expect(checked.check?.compress?.supported).toBe(false);
    expect(checked.sessions?.bytes).toBeGreaterThan(0);
    const applied = await r.call<CleanupStorage>("forge", "cleanup.storageRun", { apply: true, categories: ["blobs"] }, 2000);
    expect(applied.applied).toMatchObject({ apply: true, categories: ["blobs"] });
    expect(applied.applied?.blobs?.deleted).toBe(checked.check?.blobs?.wouldDelete);
    expect(applied.applied?.wal).toBeUndefined();
    const recheck = await r.call<CleanupStorage>("forge", "cleanup.storageRun", { apply: false, categories: [] }, 3000);
    expect(recheck.check?.blobs?.wouldDelete).toBe(0);
    expect(recheck.check?.wal?.walBytes).toBeGreaterThan(0);
  });

  test("worktrees name their main agent: cards, sessions without one, and subagents' worktrees", async () => {
    const r = rig();
    const report = await r.scanned();
    const owners = new Map((report.owners ?? []).map((o) => [o.key, o]));
    const ownerOf = (path: string) => owners.get(at(report, path)?.owner?.key ?? "");
    const sweep = all(report).filter((w) => ownerOf(w.path)?.title === "Security sweep across every service");
    expect(new Set(sweep.map((w) => w.path.split("/").at(-2))).size).toBe(3);
    expect(ownerOf(sweep[0]?.path ?? "")?.state).toBe("gone");
    expect(sweep.flatMap((w) => w.owner?.subagents ?? [])).toContain("SweepSecrets.Verify");
    expect(ownerOf(`${WORKTREES}/api-gateway/invoices-pdf`)?.agentId).toBe("invoices");
    expect(ownerOf(`${WORKTREES}/teleflock/try-yjs`)).toBeUndefined();
  });

  test("a group's Delete all: the plan says what each worktree is now; each goes whatever its state, its agent stopped first; one that changed since stays", async () => {
    const r = rig();
    const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    expect(report.deleteAll).toBe(true);
    const kanban = groupByOwner(report, r.clock.now(), 14).find((g) => g.owner?.agentId === "kanban");
    const paths = kanban?.items.map((p) => p.worktree.path) ?? [];
    const main = REPOS.find((x) => x.name === "teleflock")?.root as string;
    const plan = planDeleteAll(await r.call<CleanupPlan>("forge", "cleanup.plan", { worktrees: [...paths, main].map((path) => ({ path })) }));
    expect(plan.items.map((d) => d.worktree.path).sort()).toEqual([...paths].sort());
    expect(plan.left.map((l) => l.path)).toEqual([main]);
    expect(plan.totals).toMatchObject({ agents: 1, orphans: 1, locked: 1, missing: 1, unpushed: 2 });
    expect(plan.totals.dirty).toBeGreaterThanOrEqual(4);
    expect(plan.grave).toBe(true);
    const busy = plan.items.find((d) => d.agents.length > 0);
    expect(busy?.agents.map((a) => a.name)).toEqual(["kanban"]);
    const dnd = plan.items.find((d) => d.worktree.branch === "kanban/drag-and-drop");
    expect(dnd?.losses.map((l) => l.kind)).toEqual(["dirty", "ignored", "unpushed"]);

    // Confirmed on fewer changes, or without the agent in it: refused, nobody stopped.
    const send = (d: NonNullable<typeof busy>, discard = discardOf(d)) =>
      r.call("forge", "cleanup.remove", { path: d.worktree.path, force: true, trust: false, forget: d.worktree.missing, expect: expectForAll(d.worktree), discard });
    if (!busy || !dnd) throw new Error("the kanban group lacks its seeded worktrees");
    await expect(send(dnd, { ...discardOf(dnd), dirty: 1 })).rejects.toMatchObject({ code: "worktree_changed", message: expect.stringContaining("uncommitted changes now") });
    await expect(send(busy, { ...discardOf(busy), agents: [] })).rejects.toMatchObject({ code: "worktree_changed", message: expect.stringContaining("agent kanban is in it now") });
    expect((await r.call<HostState>("forge", "state.get")).agents.some((a) => a.id === "kanban")).toBe(true);

    // As confirmed: every one goes, the agent stopped first; the main checkout was never asked to go.
    for (const d of plan.items) await send(d);
    const after = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    expect(paths.filter((p) => at(after, p) !== undefined)).toEqual([]);
    expect((await r.call<HostState>("forge", "state.get")).agents.some((a) => a.id === "kanban")).toBe(false);
  });

  test("studio-pc's tf-hostd predates the page; its disk is nearly full", () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    let health: { diskFree: number; diskTotal: number } | undefined;
    engine.subscribe((e) => {
      if (e.type === "hostSnapshot" && e.hostId === "studio-pc") health = e.state.health;
    });
    clock.advance(5000);
    expect(health && health.diskFree / health.diskTotal).toBeLessThan(0.05);
    const old = new DemoCleanup({ supported: false, clock, state: () => ({}) as never, call: () => ({}) });
    expect(() => old.call("cleanup.worktrees", {})).toThrow();
  });

  test("forge has room on its disk and its rows still show what idle worktrees' build output holds; `?demo&disk=low` runs it low, so the board's notice offers to prune the biggest", async () => {
    for (const disk of [null, "low"] as const) {
      const r = rig(disk);
      const h = r.health();
      if (!h) throw new Error("forge sent no snapshot");
      const level = diskLevel(h.diskFree, h.diskTotal);
      expect(level).toBe(disk === "low" ? "low" : "ok");
      expect(showDiskNotice(level, undefined, r.clock.now())).toBe(disk === "low");
      const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
      expect(all(report).some(showsRebuildable)).toBe(true);
      expect(pruneAllSet(report).bytes).toBeGreaterThan(0);
      expect(biggestSet(report).bytes).toBeGreaterThanOrEqual(NOTICE_FROM);
    }
  });

  test("automation worktrees group per automation; its Delete takes all but the held ones, its own worktree in use stays", async () => {
    const r = rig();
    const report = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    const now = r.clock.now();
    const groups = groupByAutomation(report, now, 14);
    const byName = new Map(groups.map((g) => [g.name, g]));
    expect([...byName.keys()].sort()).toEqual(["Lockfile refresh", "Nightly dependency audit", "Weekly flaky test triage"]);
    const triage = byName.get("Weekly flaky test triage");
    expect(triage?.own?.branch).toBe("automation/weekly-flaky-test-triage");
    expect(triage?.items[0]?.worktree).toMatchObject({ automationKind: "dedicated", automationInUse: true });
    expect(triage?.clean.held.map((h) => h.hold)).toEqual(["reused"]);
    // Delete merged/closed leaves it alone too, though its pull request is merged.
    expect(bulkSet(report, "shipped", now, 14).held.some((h) => h.worktree.path === triage?.own?.path && h.hold === "reused")).toBe(true);
    const audit = byName.get("Nightly dependency audit");
    expect(audit?.clean.items).toHaveLength(2);
    expect(audit?.clean.held.map((h) => h.hold)).toEqual(["dirty"]);
    // The page's Delete: one `cleanup.remove` each, as confirmed.
    for (const w of audit?.clean.items ?? []) await r.call("forge", "cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: expectOf(w) });
    const after = await r.call<CleanupReport>("forge", "cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
    const left = groupByAutomation(after, now, 14).find((g) => g.name === "Nightly dependency audit");
    expect(left?.items.map((p) => p.worktree.dirty)).toEqual([2]);
  });

  test("Stop: the folder being deleted stops there, set aside and listed; the ones not started stay; Remove what is left frees the rest", () => {
    const h = alone();
    const before = h.row(WS_V1);
    const { plan } = h.prune([WS_V1]);
    const target = plan.worktrees[0]?.folders[0];
    if (target?.path !== "target") throw new Error("ws-reconnect-v1's biggest folder is its target/");
    h.clock.advance(350);
    const stopped = h.call<CleanupPruneStatus>("cleanup.pruneCancel", { waitMs: 3000 });
    expect(stopped.run).toMatchObject({ stopped: true, finishedAt: h.clock.now() });
    const folders = stopped.run?.worktrees[0]?.folders ?? [];
    expect(folders.map((f) => f.state)).toEqual(["stopped", "kept"]);
    expect(folders[1]?.note).toBe("not started: the prune was stopped");
    // A third of its way through: about a third of it went.
    const part = folders[0]?.freed ?? 0;
    expect(part).toBeGreaterThan(target.bytes / 5);
    expect(part).toBeLessThan(target.bytes / 2);
    expect(stopped.leftovers).toEqual([
      { worktree: WS_V1, path: "target", name: expect.stringContaining(".teleflock-pruning.target."), at: expect.any(Number), bytes: target.bytes - part, rebuild: "cargo build" },
    ]);
    // What went is free and target/'s name too (the row no longer offers it); what is left of it still takes its space.
    expect(h.freed()).toBe(part);
    expect(h.row(WS_V1)?.rebuildable?.folders.map((f) => f.path)).toEqual(["node_modules"]);
    expect(h.row(WS_V1)?.size).toBe((before?.size ?? 0) - part);
    // Nothing runs: a second Stop answers the status as it is.
    expect(h.call<CleanupPruneStatus>("cleanup.pruneCancel", {}).run?.worktrees[0]?.folders.map((f) => f.state)).toEqual(["stopped", "kept"]);

    const names = stopped.leftovers?.map((l) => l.name) ?? [];
    const removing = h.call<CleanupPruneStatus>("cleanup.pruneLeftovers", { names, waitMs: 0 });
    expect(removing.run).toMatchObject({ leftovers: true, worktrees: [{ path: WS_V1, folders: [{ path: "target", state: "waiting" }] }] });
    expect(removing.run?.finishedAt).toBeUndefined();
    expect(() => h.call("cleanup.pruneLeftovers", { names })).toThrow(/already pruning/);
    h.clock.advance(5000);
    const after = h.call<CleanupPruneStatus>("cleanup.pruneStatus", {});
    expect(after.run?.finishedAt).toBeDefined();
    expect(after.leftovers).toBeUndefined();
    expect(h.freed()).toBe(target.bytes);
    expect(h.row(WS_V1)?.size).toBe((before?.size ?? 0) - target.bytes);
    expect(h.row(WS_V1)?.pruned?.folders).toEqual([expect.objectContaining({ path: "target", bytes: target.bytes, rebuild: "cargo build" })]);
  });

  test("`peek` answers the report as it is, however old: no scan starts, and a background pass runs on as one", () => {
    const h = alone();
    const t0 = h.clock.now();
    // 12 minutes old: an ask without `latest` (apps before 0.9.6) starts a scan for that; `peek` never does.
    const peeked = h.call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 5000, latest: false, peek: true });
    expect(peeked).toMatchObject({ scanning: false, scannedAt: t0 - 12 * MIN });
    expect(h.call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 0, latest: false, peek: true }).scanning).toBe(false);
    expect(h.call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 0, latest: false }).scanning).toBe(true);

    const b = alone();
    b.clock.advance(18 * MIN - 600);
    expect(b.call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 5000, latest: false, peek: true })).toMatchObject({ scanning: true, background: { running: true } });
    b.clock.advance(1000);
    expect(b.call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 0, latest: true }).stats).toMatchObject({ kind: "background", low: true });
  });

  test("`?demo&prune=restart`: tf-hostd restarts midway through the first prune; it answers no run then, the folder being deleted is set aside, the ones done stay pruned", () => {
    const h = alone("restart");
    const { plan } = h.prune([DOCS, WS_V1]);
    const [modules, dist] = plan.worktrees[0]?.folders ?? [];
    if (modules?.path !== "node_modules" || dist?.path !== "dist") throw new Error("docs-typos holds node_modules/ and dist/");
    h.clock.advance(10_000);
    expect(h.restarts()).toBe(1);
    const status = h.call<CleanupPruneStatus>("cleanup.pruneStatus", {});
    expect(status.run).toBeUndefined();
    const pruned = h.row(DOCS)?.pruned?.folders ?? [];
    // About what is left of it: what went of it is pruned.
    expect(status.leftovers).toEqual([expect.objectContaining({ worktree: DOCS, path: "dist", bytes: dist.bytes - (pruned[1]?.bytes ?? 0) })]);
    expect(pruned.map((f) => f.path)).toEqual(["node_modules", "dist"]);
    expect(pruned[0]?.bytes).toBe(modules.bytes);
    // Halfway through dist/: about half of it went.
    expect(pruned[1]?.bytes).toBeGreaterThan(dist.bytes / 3);
    expect(pruned[1]?.bytes).toBeLessThan((dist.bytes * 2) / 3);
    expect(h.freed()).toBe(modules.bytes + (pruned[1]?.bytes ?? 0));
    // ws-reconnect-v1 was never started: still all there. A prune runs again, to its end this time.
    expect(h.row(WS_V1)?.pruned).toBeUndefined();
    h.prune([WS_V1]);
    h.clock.advance(10_000);
    expect(h.restarts()).toBe(1);
    expect(h.call<CleanupPruneStatus>("cleanup.pruneStatus", {}).run).toMatchObject({ finishedAt: expect.any(Number), worktrees: [{ path: WS_V1, state: "done" }] });
  });

  test("`?demo&prune=fail`: the first preview fails as a timeout, asked again it is answered", () => {
    const h = alone("fail");
    const ask = () => h.call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: [{ path: WS_V1 }] });
    expect(ask).toThrow(/didn't answer/);
    expect(ask().worktrees[0]?.folders.map((f) => f.path)).toEqual(["target", "node_modules"]);
  });

  test("a virtualenv made by hand is never counted as rebuildable; a plan lists it, and the preview leaves it unticked", () => {
    const h = alone();
    const path = `${WORKTREES}/infra/audit-iam`;
    expect(h.row(path)?.rebuildable?.folders.map((f) => f.path)).toEqual([".turbo", "node_modules"]);
    const plan = h.call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: [{ path }] });
    const venv = plan.worktrees[0]?.folders.find((f) => f.path === ".venv");
    expect(venv).toMatchObject({ noManifest: true, id: "demo:.venv" });
    expect(venv?.rebuild).toBeUndefined();
    expect(pruneTargets(plannedOf(plan, []), defaultUnticked(plan))[0]?.folders.map((f) => f.path)).toEqual([".turbo", "node_modules"]);
  });
});
