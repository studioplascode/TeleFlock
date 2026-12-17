import { describe, expect, test } from "bun:test";
import type { Agent, PrInfo } from "@/core/gen";
import { type FixRun, fixBlocker, fixOffer, fixPhase, mergeChecking, PIPELINE_PROMPT, prNext, rebaseOnto, rebasePrompt, START_GRACE_MS, worktreeAgent } from "./fix";

const pr = (p: Partial<PrInfo> = {}): PrInfo => ({ number: 7, url: "u", title: "t", state: "OPEN", draft: false, mergeable: true, checks: { passed: 5, failed: 0, pending: 0 }, ...p });

function agent(id: string, p: Partial<Agent> = {}): Agent {
  return {
    id, name: id, kind: "omp", paneId: "p", tabId: "t", workspaceId: "w1", state: "idle", stateSince: 0, column: "review", archived: false, turns: 1, title: "",
    omp: { link: "live", bridge: true, fast: false, mode: "normal", queue: { steering: [], followUp: [] } },
    live: { streaming: false, thinking: false }, ...p,
  };
}

const run = (p: Partial<FixRun> = {}): FixRun => ({ kind: "green", agentKey: "h::a", agentName: "a", step: "sent", at: 0, sentAt: 0, ...p });

describe("ship: make it green / rebase", () => {
  test("what an open pull request needs", () => {
    expect(fixOffer(pr({ checks: { passed: 3, failed: 2, pending: 0 } }))).toEqual({ green: true, rebase: undefined });
    expect(fixOffer(pr({ mergeable: false }))).toEqual({ green: false, rebase: "conflicts" });
    expect(fixOffer(pr({ mergeState: "BEHIND" }))).toEqual({ green: false, rebase: "behind" });
    expect(fixOffer(pr({ state: "MERGED", checks: { passed: 0, failed: 2, pending: 0 } }))).toEqual({ green: false });
    expect(prNext(pr({ checks: { passed: 3, failed: 2, pending: 0 } }))).toBe("Make #7 green");
    expect(prNext(pr({ checks: { passed: 3, failed: 2, pending: 1 } }))).toBe("#7 checks running");
    expect(prNext(pr({ mergeable: false }))).toBe("Rebase #7");
    expect(prNext(pr())).toBe("Merge #7");
    expect(rebaseOnto(pr({ baseRef: "develop" }), "main")).toBe("origin/develop");
    expect(rebaseOnto(undefined, undefined)).toBe("origin/main");
    expect(rebasePrompt("origin/main", "conflicts")).toContain("git fetch origin main");
    expect(rebasePrompt("origin/main", "behind")).toContain("--force-with-lease");
  });

  test("a GitLab merge request: the same offers, in its own words", () => {
    const mr = (p: Partial<PrInfo> = {}) => pr({ forge: "gitlab", url: "https://gitlab.com/g/sub/r/-/merge_requests/7", ...p });
    expect(fixOffer(mr({ mergeable: false, mergeState: "DIRTY" }))).toEqual({ green: false, rebase: "conflicts" });
    expect(fixOffer(mr({ mergeState: "BEHIND" }))).toEqual({ green: false, rebase: "behind" });
    expect(prNext(mr({ checks: { passed: 3, failed: 2, pending: 0 } }))).toBe("Make !7 green");
    expect(prNext(mr({ checks: { passed: 3, failed: 0, pending: 2 } }))).toBe("!7 checks running");
    expect(prNext(mr({ mergeable: false }))).toBe("Rebase !7");
    expect(prNext(mr())).toBe("Merge !7");
    expect(prNext(mr({ state: "CLOSED" }))).toBe("MR !7 closed");
    // an address alone tells a merge request
    expect(prNext(pr({ url: "https://gitlab.example.com/g/r/-/merge_requests/7" }))).toBe("Merge !7");
    expect(rebasePrompt("origin/main", "conflicts", "gitlab")).toContain("GitLab reports merge conflicts between this branch's merge request and origin/main.");
    expect(rebasePrompt("origin/main", "behind", "gitlab")).toContain("This branch's merge request is behind origin/main, and the project requires");
    expect(rebasePrompt("origin/main", "conflicts")).toContain("GitHub reports merge conflicts between this branch's pull request and origin/main.");
  });

  test("still checking whether it merges: GitHub's unknown mergeable, GitLab's checking; GitLab's other blocks are known", () => {
    expect(mergeChecking(pr({ mergeable: undefined }))).toBe(true);
    expect(mergeChecking(pr({ mergeable: undefined, mergeState: "BLOCKED" }))).toBe(true);
    expect(mergeChecking(pr())).toBe(false);
    expect(mergeChecking(pr({ forge: "gitlab", mergeable: undefined, mergeState: "UNKNOWN" }))).toBe(true);
    expect(mergeChecking(pr({ forge: "gitlab", mergeable: undefined }))).toBe(true);
    expect(mergeChecking(pr({ forge: "gitlab", mergeable: undefined, mergeState: "BLOCKED" }))).toBe(false);
    expect(mergeChecking(pr({ forge: "gitlab", mergeable: undefined, mergeState: "DRAFT" }))).toBe(false);
  });

  test("the worktree's agent: live in the workspace (idle first), else the latest parked one in its checkout", () => {
    const ws = { id: "w1", cwd: "/r", worktree: { path: "/wt/x", branch: "x", repoRoot: "/r", main: false, locked: false, prunable: false } } as never;
    const busy = agent("busy", { column: "running", stateSince: 9 });
    const idle = agent("idle", { stateSince: 1 });
    expect(worktreeAgent([busy, idle], ws)?.id).toBe("idle");
    const old = agent("old", { workspaceId: "", cwd: "/wt/x", parked: { at: 1, sessionFile: "/s1" } });
    const recent = agent("recent", { workspaceId: "", cwd: "/elsewhere", parked: { at: 5, sessionFile: "/s2", worktree: { path: "/wt/x", repoRoot: "/r" } } });
    expect(worktreeAgent([old, recent, agent("other", { workspaceId: "w2" })], ws)?.id).toBe("recent");
    expect(worktreeAgent([agent("plain", { kind: "claude" })], ws)).toBeUndefined();
    expect(fixBlocker(busy, "green")).toContain("working");
    expect(fixBlocker(agent("nb", { omp: { link: "live", bridge: false, fast: false, mode: "normal", queue: { steering: [], followUp: [] } } }), "green")).toContain("bridge");
    expect(fixBlocker(old, "green")).toBeUndefined();
    expect(fixBlocker(undefined, "rebase")).toBeDefined();
    // a GitLab merge request's agent is asked in words (omp's /green watches GitHub's runs): no bridge needed
    expect(fixBlocker(agent("nb", { omp: { link: "live", bridge: false, fast: false, mode: "normal", queue: { steering: [], followUp: [] } } }), "green", "gitlab")).toBeUndefined();
    expect(PIPELINE_PROMPT).toContain("glab ci status --live");
    expect(PIPELINE_PROMPT).not.toContain("gh ");
  });

  test("progress follows the agent, then the pull request", () => {
    const failing = pr({ checks: { passed: 3, failed: 2, pending: 0 } });
    expect(fixPhase(run({ step: "resuming" }), undefined, failing, 0)).toBe("resuming");
    expect(fixPhase(run(), agent("a", { column: "running" }), failing, 1)).toBe("working");
    expect(fixPhase(run(), agent("a", { column: "needs" }), failing, 1)).toBe("needsYou");
    expect(fixPhase(run(), agent("a"), failing, 1)).toBe("starting");
    expect(fixPhase(run(), agent("a"), failing, START_GRACE_MS + 1)).toBe("stopped");
    expect(fixPhase(run({ worked: true }), agent("a"), failing, 1)).toBe("stopped");
    expect(fixPhase(run({ worked: true }), agent("a"), pr({ checks: { passed: 3, failed: 0, pending: 2 } }), 1)).toBe("checksRunning");
    expect(fixPhase(run({ worked: true }), agent("a"), pr(), 1)).toBe("done");
    const rebase = run({ kind: "rebase", worked: true });
    expect(fixPhase(rebase, agent("a"), pr({ mergeable: undefined }), 1)).toBe("recheck");
    expect(fixPhase(rebase, agent("a"), pr({ mergeable: false }), 1)).toBe("stopped");
    expect(fixPhase(rebase, agent("a"), pr({ mergeState: "CLEAN" }), 1)).toBe("done");
    expect(fixPhase(rebase, agent("a"), pr({ state: "MERGED" }), 1)).toBe("done");
    // GitLab: rebased and waiting for approval is done; still checking is a recheck; still behind is not done
    expect(fixPhase(rebase, agent("a"), pr({ forge: "gitlab", mergeable: undefined, mergeState: "BLOCKED" }), 1)).toBe("done");
    expect(fixPhase(rebase, agent("a"), pr({ forge: "gitlab", mergeable: undefined, mergeState: "UNKNOWN" }), 1)).toBe("recheck");
    expect(fixPhase(rebase, agent("a"), pr({ forge: "gitlab", mergeable: true, mergeState: "BEHIND" }), 1)).toBe("stopped");
  });
});
