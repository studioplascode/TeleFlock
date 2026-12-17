import { describe, expect, test } from "bun:test";
import type { PullRequest, PullSetSummary } from "@/core/gen";
import { approvalWords, bodyText, checksByStage, ciOf, collectSets, conflictsInOrder, countWords, defaultInstructions, defaultMethod, forgeWords, mergeKind, mergeOffer, mergeWords, methodWords, moveInOrder, orderProblems, reviewMoved, setOfCall, sortChecks, verdictCounts } from "./model";

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  url: "https://github.com/o/r/pull/1",
  title: "t",
  body: "",
  state: "OPEN",
  draft: false,
  baseRef: "main",
  headRef: "b",
  headOid: "a".repeat(40),
  crossRepo: false,
  mergeable: true,
  mergeState: "CLEAN",
  reviews: [],
  checks: [],
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  files: [],
  labels: [],
  ...over,
});

const summary = (id: string, status: PullSetSummary["status"], updatedAt: number): PullSetSummary => ({
  id,
  agentId: "ana",
  agentName: "ana",
  title: id,
  repo: "o/r",
  status,
  version: 1,
  numbers: [1, 2],
  reviewed: 0,
  createdAt: 0,
  updatedAt,
  callId: `call-${id}`,
});

describe("sets across hosts", () => {
  test("the user's turn first, longest waiting first, then the rest newest first; hosts without the feature add nothing", () => {
    const host = (sets: PullSetSummary[] | undefined) => ({ state: { info: { pulls: sets ? { rev: 1, sets } : undefined } } }) as never;
    const hosts = { a: host([summary("a-sent", "sent", 50), summary("a-new", "review", 30)]), b: host([summary("b-old", "review", 10)]), c: host(undefined) };
    expect(collectSets(hosts, ["a", "b", "c"]).map((s) => `${s.hostId}:${s.id}`)).toEqual(["b:b-old", "a:a-new", "a:a-sent"]);
  });

  test("a transcript row finds its set by call id, else the agent's newest set naming its pull requests", () => {
    const sets = [{ ...summary("x", "review", 1), hostId: "h" }, { ...summary("y", "sent", 5), hostId: "h", callId: undefined }];
    expect(setOfCall(sets, "h", "ana", "call-x", [9])?.id).toBe("x");
    expect(setOfCall(sets, "h", "ana", "other", [1, 2])?.id).toBe("y");
    expect(setOfCall(sets, "h", "bob", "call-x", [1])).toBeUndefined();
  });
});

describe("one pull request", () => {
  test("CI in one word: a failure wins over running checks", () => {
    expect(ciOf(pr())).toBe("none");
    expect(ciOf(pr({ checksSummary: { passed: 3, failed: 1, pending: 2 } }))).toBe("fail");
    expect(ciOf(pr({ checksSummary: { passed: 3, failed: 0, pending: 2 } }))).toBe("pending");
    expect(ciOf(pr({ checksSummary: { passed: 3, failed: 0, pending: 0 } }))).toBe("pass");
  });

  test("checks read failures first", () => {
    const c = (name: string, bucket: "pass" | "fail" | "pending" | "skipping" | "cancel") => ({ name, bucket, state: bucket.toUpperCase() });
    expect(sortChecks([c("b", "pass"), c("a", "pending"), c("z", "fail"), c("s", "skipping"), c("x", "cancel"), c("a2", "pass")]).map((x) => x.name)).toEqual(["z", "x", "a", "a2", "b", "s"]);
  });

  test("where it stands for merging, and what the merge button offers then", () => {
    expect(mergeKind(pr({ state: "MERGED" }))).toBe("merged");
    expect(mergeKind(pr({ mergeable: false, mergeState: "DIRTY" }))).toBe("conflicts");
    expect(mergeKind(pr({ mergeState: "BEHIND" }))).toBe("behind");
    expect(mergeOffer(pr())).toEqual({ now: true, auto: false });
    expect(mergeOffer(pr({ mergeState: "BLOCKED", checksSummary: { passed: 1, failed: 0, pending: 2 } }))).toEqual({ now: false, auto: true, why: undefined });
    expect(mergeOffer(pr({ mergeState: "UNSTABLE", checksSummary: { passed: 1, failed: 0, pending: 2 } }))).toMatchObject({ now: false, auto: true });
    expect(mergeOffer(pr({ mergeState: "UNSTABLE", checksSummary: { passed: 1, failed: 1, pending: 0 } }))).toMatchObject({ now: true });
    expect(mergeOffer(pr({ mergeable: false, mergeState: "DIRTY" }))).toMatchObject({ now: false, auto: false });
    expect(mergeOffer(pr({ draft: true }))).toMatchObject({ now: false, auto: false });
    expect(mergeOffer(pr({ mergeState: "BLOCKED", autoMerge: { method: "squash" } }))).toMatchObject({ now: false, auto: false });
  });

  test("a description hides a template's HTML comments, as GitHub does", () => {
    expect(bodyText("<!-- Describe your change -->\r\n## Summary\r\nRetries.<!--\nmore\n-->\n")).toBe("## Summary\nRetries.");
  });

  test("a review given at an older head moved", () => {
    expect(reviewMoved({ reviewedHead: "old" }, pr({ headOid: "new" }))).toBe(true);
    expect(reviewMoved({ reviewedHead: "a".repeat(40) }, pr())).toBe(false);
    expect(reviewMoved({}, pr())).toBe(false);
  });
});

describe("the merge plan", () => {
  test("an order that puts a stacked or dependent pull request first breaks its edge", () => {
    const edges = [
      { before: 12, after: 14, kind: "stack" as const },
      { before: 16, after: 15, kind: "agent" as const },
    ];
    expect(orderProblems([12, 14, 16, 15], edges)).toEqual([]);
    expect(orderProblems([14, 12, 15, 16], edges)).toEqual(edges);
  });

  test("of two overlapping pull requests, the one merging second may conflict, whichever order", () => {
    const overlaps = [{ a: 12, b: 15, files: ["README.md"], more: 0 }];
    expect(conflictsInOrder([12, 15], overlaps)).toEqual([{ number: 15, first: 12, files: ["README.md"], more: 0 }]);
    expect(conflictsInOrder([15, 12], overlaps)).toEqual([{ number: 12, first: 15, files: ["README.md"], more: 0 }]);
  });

  test("reordering moves one pull request and keeps the rest", () => {
    expect(moveInOrder([1, 2, 3, 4], 3, 0)).toEqual([4, 1, 2, 3]);
    expect(moveInOrder([1, 2, 3, 4], 0, 9)).toEqual([2, 3, 4, 1]);
  });

  test("verdicts counted; instructions start from the repository's settings", () => {
    expect(verdictCounts({ pulls: [{ number: 1, dependsOn: [], verdict: "approved" }, { number: 2, dependsOn: [], verdict: "changes" }, { number: 3, dependsOn: [] }] })).toEqual({ approved: 1, changes: 1, open: 1 });
    const repo = { nameWithOwner: "o/r", methods: ["merge", "rebase"] as const, defaultMethod: "squash" as const, deleteBranchOnMerge: true };
    expect(defaultMethod({ ...repo, methods: [...repo.methods] })).toBe("merge");
    expect(defaultInstructions({ ...repo, methods: [...repo.methods] })).toEqual({ merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "merge" });
    expect(defaultInstructions(undefined)).toMatchObject({ deleteBranch: false, method: "squash" });
  });
});

describe("GitLab merge requests", () => {
  test("named in GitLab's words: !12, merge requests; absent is GitHub", () => {
    expect([forgeWords("gitlab").sigil, countWords(forgeWords("gitlab"), 2), forgeWords("gitlab").site]).toEqual(["!", "2 merge requests", "GitLab"]);
    expect([forgeWords(undefined).sigil, countWords(forgeWords(undefined), 1)]).toEqual(["#", "1 pull request"]);
    expect(mergeWords("blocked", "gitlab")).toBe("Blocked: pipeline, approvals or threads");
    expect(mergeWords("blocked")).toBe("Blocked by branch protection");
    expect([methodWords("merge", "gitlab"), methodWords("merge"), methodWords("squash", "gitlab")]).toEqual(["Merge", "Create a merge commit", "Squash and merge"]);
  });

  test("the merge button: no rebase merge, no waiting on a branch that needs a rebase, the pipeline instead of checks", () => {
    expect(defaultMethod(undefined, "gitlab")).toBe("merge");
    expect(defaultInstructions(undefined, "gitlab").method).toBe("merge");
    expect(mergeOffer(pr({ mergeState: "BEHIND" }), "gitlab")).toEqual({ now: false, auto: false, why: "GitLab needs the branch rebased first: tell the agent" });
    expect(mergeOffer(pr({ mergeState: "BEHIND" }))).toMatchObject({ now: false, auto: true });
    expect(mergeOffer(pr({ mergeState: "BLOCKED", mergeable: undefined }), "gitlab")).toMatchObject({ now: false, auto: true });
    expect(mergeOffer(pr({ draft: true }), "gitlab").why).toContain("on GitLab");
    expect(mergeOffer(pr({ mergeState: "BLOCKED", autoMerge: { method: "merge" } }), "gitlab").why).toBe("It merges when its pipeline succeeds");
  });

  test("approvals in words, only when some are required or given", () => {
    expect(approvalWords({ approved: false, required: 2, left: 1, by: ["ana"] })).toEqual({ text: "Approved 1 of 2", approved: false });
    expect(approvalWords({ approved: false, required: 2, left: 2, by: [] })).toEqual({ text: "Needs 2 approvals", approved: false });
    expect(approvalWords({ approved: true, required: 2, left: 0, by: ["ana", "bo"] })).toEqual({ text: "Approved", approved: true });
    expect(approvalWords({ approved: true, required: 0, left: 0, by: [] })).toBeUndefined();
    expect(approvalWords(undefined)).toBeUndefined();
  });

  test("a pipeline's jobs by stage, in the pipeline's order, failures first within a stage", () => {
    const job = (name: string, stage: string, bucket: "pass" | "fail" | "pending") => ({ name, workflow: stage, bucket, state: bucket.toUpperCase() });
    expect(checksByStage([job("build", "build", "pass"), job("unit", "test", "pass"), job("lint", "test", "fail"), job("deploy", "deploy", "pending")]).map((s) => [s.stage, s.checks.map((c) => c.name)])).toEqual([
      ["build", ["build"]],
      ["test", ["lint", "unit"]],
      ["deploy", ["deploy"]],
    ]);
  });
});
