import { describe, expect, test } from "bun:test";
import type { CleanupPlan, CleanupPlanAgent, CleanupPlanned, CleanupWorktree } from "@/core/gen";
import { discardOf, expectForAll, outcomeTitle, planDeleteAll, totalsWords, whyNot } from "./deleteAll";

const MB = 1024 * 1024;

function wt(path: string, p: Partial<CleanupWorktree> = {}): CleanupWorktree {
  return { path, repoRoot: "/r", branch: path.split("/").pop(), head: "abc1234", missing: false, dirty: 0, orphanCommits: false, agents: 0, busy: false, sizePartial: false, size: 100 * MB, ...p };
}

function planned(w: CleanupWorktree, p: Partial<CleanupPlanned> = {}): CleanupPlanned {
  return { path: w.path, worktree: w, ignored: [], ignoredMore: 0, agents: [], gone: false, ...p };
}

const kanban: CleanupPlanAgent = { agentId: "term_4", name: "kanban", state: "working" };

/** One worktree of every state, a main checkout the group named, and one gone since the report. */
function group(): CleanupPlan {
  return {
    worktrees: [
      planned(wt("/wt/busy", { workspaceId: "w4", agents: 1, busy: true, dirty: 3 }), { agents: [kanban], ignored: [".env.local", "node_modules/"], ignoredMore: 2 }),
      planned(wt("/wt/ahead", { unpushed: 2 })),
      planned(wt("/wt/det", { branch: undefined, head: "0b9d3f4", orphanCommits: true })),
      planned(wt("/wt/locked", { locked: "external disk" })),
      planned(wt("/wt/gone", { missing: true, dirty: undefined, size: undefined })),
      planned(wt("/wt/slow", { dirty: undefined, size: 7 * MB, sizePartial: true })),
      { path: "/r", ignoredMore: 0, agents: [], gone: false, error: { code: "not_git_repo", message: "/r is the repository's main checkout", hint: "Only linked worktrees.", retryable: false } },
      { path: "/wt/away", ignoredMore: 0, agents: [], gone: true },
    ],
  };
}

describe("a group's Delete all", () => {
  test("lists what goes with each worktree, the gravest first, and the totals; the main checkout and what is gone are left out", () => {
    const plan = planDeleteAll(group(), (w) => (w.path === "/wt/ahead" ? ["gobump"] : []));
    expect(plan.items.map((d) => d.worktree.path)).toEqual(["/wt/busy", "/wt/ahead", "/wt/det", "/wt/locked", "/wt/gone", "/wt/slow"]);
    const words = (path: string) => plan.items.find((d) => d.worktree.path === path)?.losses.map((l) => l.text);
    expect(words("/wt/busy")).toEqual(["stops kanban (working)", "3 uncommitted changes", "files git ignores: .env.local, node_modules/ +2", "its herdr workspace closes"]);
    expect(words("/wt/ahead")).toEqual(["2 commits not pushed (kept on ahead)", "gobump leaves Done"]);
    expect(words("/wt/det")).toEqual(["commits on no branch (detached at 0b9d3f4)"]);
    expect(words("/wt/locked")).toEqual(["locked: external disk"]);
    expect(words("/wt/gone")).toEqual(["folder already gone: git's record of it goes"]);
    expect(words("/wt/slow")).toEqual(["uncommitted changes unknown (git didn't answer in time)"]);
    expect(plan.left).toEqual([{ path: "/r", why: "/r is the repository's main checkout — Only linked worktrees." }]);
    expect(plan.gone).toEqual(["/wt/away"]);
    expect(plan.totals).toMatchObject({ worktrees: 6, bytes: 407 * MB, partial: true, dirty: 3, dirtyIn: 1, dirtyUnknown: 1, unpushed: 2, unpushedIn: 1, orphans: 1, ignoredIn: 1, agents: 1, locked: 1, missing: 1, workspaces: 1 });
    expect(plan.grave).toBe(true);
    expect(totalsWords(plan.totals)).toEqual({
      grave: ["1 agent stopped", "3 uncommitted changes in 1 worktree", "unknown changes in 1 worktree", "commits on no branch in 1 detached worktree", "1 locked worktree", "1 folder already gone (git's record goes)"],
      also: ["files git ignores in 1 worktree", "1 herdr workspace closed", "2 commits not pushed stay on their branches"],
    });
  });

  test("clean worktrees, ignored files and commits kept on their branches need no second confirm", () => {
    const plan = planDeleteAll({ worktrees: [planned(wt("/wt/a", { unpushed: 4 }), { ignored: [".env.local"] }), planned(wt("/wt/b", { pr: { number: 9, url: "u", title: "t", state: "OPEN", draft: false } }))] });
    expect(plan.grave).toBe(false);
    expect(plan.items[1]?.losses.map((l) => l.text)).toEqual(["PR #9 stays open"]);
    const mr = planDeleteAll({ worktrees: [planned(wt("/wt/mr", { pr: { number: 9, url: "https://gitlab.com/g/sub/r/-/merge_requests/9", title: "t", state: "OPEN", draft: false, forge: "gitlab" } }))] });
    expect(mr.items[0]?.losses.map((l) => l.text)).toEqual(["MR !9 stays open"]);
    // Anything lost for good, or someone's work that stops, asks again.
    for (const p of [{ dirty: 1 }, { orphanCommits: true }, { locked: "" }, { missing: true }]) expect(planDeleteAll({ worktrees: [planned(wt("/wt/c", p))] }).grave).toBe(true);
    expect(planDeleteAll({ worktrees: [planned(wt("/wt/c"), { agents: [{ ...kanban, state: "idle" }] })] }).grave).toBe(true);
  });

  test("each removal sends exactly what was confirmed: the facts it showed, without the pull request it was not chosen for", () => {
    const plan = planDeleteAll(group());
    const [busy, , det, locked, gone] = plan.items;
    expect(busy && discardOf(busy)).toEqual({ dirty: 3, orphanCommits: false, locked: false, missing: false, agents: ["term_4"] });
    expect(det && discardOf(det)).toMatchObject({ orphanCommits: true, locked: false });
    expect(locked && discardOf(locked)).toMatchObject({ locked: true, dirty: 0 });
    expect(gone && discardOf(gone)).toEqual({ dirty: undefined, orphanCommits: false, locked: false, missing: true, agents: [] });
    const merged = wt("/wt/m", { pr: { number: 41, url: "u", title: "t", state: "MERGED", draft: false }, unpushed: 1, workspaceId: "w9", agents: 1 });
    const e = expectForAll(merged);
    expect(e).toMatchObject({ head: "abc1234", branch: "m", unpushed: 1, agents: 1, workspaceId: "w9", repoRoot: "/r", automationInUse: false });
    expect(e.pr).toBeUndefined();
    expect(e.staleBefore).toBeUndefined();
  });

  test("results name why a worktree stayed, without repeating its path", () => {
    const changed = { code: "worktree_changed", message: "/wt/a changed since you confirmed: its HEAD moved to 1234567", hint: "Nothing was deleted.", retryable: false };
    expect(whyNot("/wt/a", changed)).toBe("changed since you confirmed: its HEAD moved to 1234567");
    const back = { code: "not_missing", message: "/wt/a: the folder is there again. Nothing was forgotten.", hint: "Delete it on its own.", retryable: false };
    expect(whyNot("/wt/a", back)).toBe("the folder is there again. Nothing was forgotten.");
    const stuck = { code: "busy", message: "agent kanban still runs in /wt/a: it did not stop", hint: "Stop it from its card.", retryable: true };
    expect(whyNot("/wt/a", stuck)).toBe("agent kanban still runs in /wt/a: it did not stop — Stop it from its card.");
    const plan = planDeleteAll(group());
    const size = (b: number) => `${b / MB} MB`;
    const all = { results: plan.items.map((doomed) => ({ doomed, ok: true })), left: [], gone: [] };
    expect(outcomeTitle(all, size)).toBe("Deleted all 6 worktrees, 407 MB freed");
    const some = { ...all, results: all.results.map((r, i) => (i === 0 ? { ...r, ok: false, why: "busy" } : r)) };
    expect(outcomeTitle(some, size)).toBe("Deleted 5 of 6 worktrees, 307 MB freed");
  });
});
