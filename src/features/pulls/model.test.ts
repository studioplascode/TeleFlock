import { describe, expect, test } from "bun:test";
import type { Agent, PullEntry, PullRequest, PullSet, PullSetSummary } from "@/core/gen";
import {
  approvalWords,
  bodyText,
  checksByStage,
  ciOf,
  collectSets,
  conflictsInOrder,
  countWords,
  defaultInstructions,
  defaultMethod,
  endOf,
  finishOf,
  forgeWords,
  landingWords,
  mergeKind,
  mergeOffer,
  mergeWords,
  methodWords,
  moveInOrder,
  nextWaiting,
  openWords,
  orderProblems,
  presentedIn,
  reviewMoved,
  setOfCall,
  setState,
  showsSent,
  sortChecks,
  verdictCounts,
  waits,
  withOpen,
} from "./model";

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

const set = (pulls: PullEntry[], over: Partial<PullSet> = {}): PullSet => ({
  id: "ps1",
  agentId: "ana",
  agentName: "ana",
  title: "t",
  repo: "o/r",
  pulls,
  suggested: pulls.map((e) => e.number),
  status: "review",
  version: 1,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe("sets across hosts", () => {
  test("the user's turn first, longest waiting first, then the rest newest first; hosts without the feature add nothing", () => {
    const host = (sets: PullSetSummary[] | undefined) => ({ state: { info: { pulls: sets ? { rev: 1, sets } : undefined } } }) as never;
    const hosts = { a: host([summary("a-sent", "sent", 50), summary("a-new", "review", 30)]), b: host([summary("b-old", "review", 10)]), c: host(undefined) };
    expect(collectSets(hosts, ["a", "b", "c"]).map((s) => `${s.hostId}:${s.id}`)).toEqual(["b:b-old", "a:a-new", "a:a-sent"]);
  });

  test("a finished set waits for nobody, whatever status its host leaves it", () => {
    const merged = { ...summary("merged", "dismissed", 90), finished: { at: 90, merged: 2 } };
    const closed = { ...summary("closed", "sent", 95), finished: { at: 95, merged: 0 } };
    const hosts = { h: { state: { info: { pulls: { rev: 1, sets: [merged, closed, summary("sent", "sent", 5), summary("mine", "review", 1), summary("next", "review", 2)] } } } } as never };
    const sets = collectSets(hosts, ["h"]);
    expect(sets.map((s) => s.id)).toEqual(["mine", "next", "closed", "merged", "sent"]);
    expect(sets.map(setState)).toEqual(["review", "review", "closed", "merged", "sent"]);
    expect(sets.filter(waits)).toHaveLength(2);
    expect(nextWaiting(sets, "h", "mine")?.id).toBe("next");
    expect(nextWaiting(sets.slice(2), "h", "sent")).toBeUndefined();
  });

  test("a review request the user approved is approved, not put aside; merged once it is", () => {
    const approved = { ...summary("theirs", "dismissed", 1), request: { author: "mara", askedAt: 0, approved: { at: 1 } } };
    expect([setState(approved), waits(approved)]).toEqual(["approved", false]);
    expect(setState({ ...approved, finished: { at: 2, merged: 1 } })).toBe("merged");
    expect(waits({ ...approved, status: "review", request: { author: "mara", askedAt: 0 } })).toBe(true);
  });

  test("a pull request's set: the one waiting for the user, else the newest; repositories by name on their forge", () => {
    const of = (id: string, status: PullSetSummary["status"], updatedAt: number, over: Partial<PullSetSummary> = {}) => ({ ...summary(id, status, updatedAt), hostId: "h", ...over });
    const github = { forge: "github", name: "O/R" } as const;
    const gitlab = { forge: "gitlab", name: "o/r" } as const;
    const sets = [of("old", "sent", 10), of("waiting", "review", 20), of("newer", "sent", 30), of("elsewhere", "review", 40, { repo: "o/other" }), of("mr", "review", 50, { repo: "gitlab.com/o/r", forge: "gitlab" })];
    expect(presentedIn(sets, github, 2)?.id).toBe("waiting");
    expect(presentedIn(sets.filter((s) => s.id !== "waiting"), github, 2)?.id).toBe("newer");
    expect(presentedIn([of("over", "review", 60, { finished: { at: 60, merged: 2 } }), ...sets], github, 1)?.id).toBe("waiting");
    expect(presentedIn(sets, gitlab, 1)?.id).toBe("mr");
    expect(presentedIn(sets, github, 3)).toBeUndefined();
  });

  test("a transcript row finds its set by call id, else the agent's newest set naming its pull requests", () => {
    const sets = [{ ...summary("x", "review", 1), hostId: "h" }, { ...summary("y", "sent", 5), hostId: "h", callId: undefined }];
    const call = { hostId: "h", agentId: "ana", callId: "call-x", pulls: [9] };
    expect(setOfCall(sets, call)?.id).toBe("x");
    expect(setOfCall(sets, { ...call, callId: "other", pulls: [1, 2] })?.id).toBe("y");
    expect(setOfCall(sets, { ...call, agentId: "bob" })).toBeUndefined();
    expect(setOfCall(sets, { ...call, hostId: "g" })).toBeUndefined();
  });

  test("a transcript row's set follows its session to another card; under an older host the call and its pull requests name it", () => {
    const sets = [{ ...summary("x", "review", 1), hostId: "h", agentId: "term_old", sessionId: "s1" }];
    const call = { hostId: "h", agentId: "term_new", callId: "a later call", pulls: [1, 2] };
    expect(setOfCall(sets, { ...call, sessionId: "s1" })?.id).toBe("x");
    expect(setOfCall(sets, { ...call, sessionId: "s2" })).toBeUndefined();
    const older = [{ ...sets[0]!, sessionId: undefined }];
    expect(setOfCall(older, { ...call, sessionId: "s1", callId: "call-x" })?.id).toBe("x");
    expect(setOfCall(older, { ...call, sessionId: "s1", callId: "call-x", pulls: [7] })).toBeUndefined();
  });
});

describe("a set that is partly or all merged", () => {
  const entries: PullEntry[] = [
    { number: 1, dependsOn: [], verdict: "approved" },
    { number: 2, dependsOn: [], verdict: "changes", state: "MERGED" },
    { number: 3, dependsOn: [] },
  ];
  const at = (number: number, state: string, when = 0) => pr({ number, state, ...(state === "MERGED" ? { mergedAt: when } : state === "CLOSED" ? { closedAt: when } : {}) });

  test("merged and closed ones leave the counts: as read now, else as the host last knew them", () => {
    const view = { set: set(entries), pulls: [at(1, "OPEN"), at(3, "CLOSED")] };
    expect(entries.map((e) => endOf(view, e))).toEqual([undefined, "merged", "closed"]);
    expect(verdictCounts(view)).toEqual({ approved: 1, changes: 0, open: 0 });
    expect(finishOf(view)).toBeUndefined();
    expect(openWords(forgeWords(undefined), 3, 2)).toBe("1 of 3 pull requests open");
    expect(openWords(forgeWords("gitlab"), 3, 0)).toBe("3 merge requests");
  });

  test("finished once all are, also from a host that doesn't say so; one that couldn't be read leaves it open", () => {
    const pulls = [at(1, "MERGED", 50), at(2, "MERGED", 70), at(3, "CLOSED", 60)];
    expect(finishOf({ set: set(entries), pulls })).toEqual({ at: 70, merged: 2 });
    expect(finishOf({ set: set(entries), pulls: pulls.slice(0, 2) })).toBeUndefined();
    expect(finishOf({ set: set(entries, { finished: { at: 5, merged: 0 } }), pulls: [] })).toEqual({ at: 5, merged: 0 });
  });

  test("ordering the open ones leaves the merged ones where they are", () => {
    expect(withOpen([1, 2, 3, 4], [4, 1, 3])).toEqual([4, 2, 1, 3]);
    expect(withOpen([1, 2], [])).toEqual([1, 2]);
  });
});

describe("telling the agent", () => {
  test("what was sent stands in for the form until the set changes", () => {
    const sent = { at: 100, device: "Pixel", instructions: defaultInstructions(undefined), order: [1], text: "…" };
    expect(showsSent(set([], { status: "sent", sent, updatedAt: 100 }))).toBe(true);
    expect(showsSent(set([], { status: "sent", sent, updatedAt: 101 }))).toBe(false);
    expect(showsSent(set([], { status: "review", sent, updatedAt: 90, version: 2 }))).toBe(false);
  });

  test("says what becomes of the message: the running turn, a new one, a resume; an older host's waits for the turn's end", () => {
    const agent = (over: object) => ({ column: "ready", live: { streaming: false }, ...over }) as unknown as Agent;
    expect(landingWords(agent({}), "0.10.1")).toBe("It starts a turn with it.");
    expect(landingWords(agent({ column: "running" }), "0.10.1")).toBe("It lands in the current turn.");
    expect(landingWords(agent({ live: { streaming: false, tool: { name: "wait" } } }), "0.10.1")).toBe("It lands in the current turn.");
    expect(landingWords(agent({ column: "running" }), "0.10.0")).toBe("Queued: it reads it when this turn ends.");
    expect(landingWords(agent({ parked: { at: 1 } }), "0.10.1")).toBe("It resumes with it.");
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

  test("a description's HTML around pictures and paragraphs leaves what it holds", () => {
    expect(bodyText('<p align="center">\n<img src="a.png">\n</p>\n\nAfter')).toBe('<img src="a.png">\n\n\n\n\nAfter');
    expect(bodyText('<picture>\n<source media="(prefers-color-scheme: dark)" srcset="dark.png">\n<img alt="x" src="light.png">\n</picture>')).toBe('<img alt="x" src="light.png">');
    expect(bodyText('<a target="_blank" href="https://x.dev/v"><picture><img src="a.png" width="200"></picture></a>')).toBe('[<img src="a.png" width="200">](https://x.dev/v)');
    expect(bodyText("one<br>two\n| a<br/>b | c |")).toBe("one\\\ntwo\n| a b | c |");
    // code is quoted, not layout; a tag of another name stays
    for (const kept of ["`<p>` and `<br>`", "```html\n<p align=\"center\"><!-- x --></p>\n```", "<path> <pre>x</pre> a < b"]) expect(bodyText(kept)).toBe(kept);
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
    expect(verdictCounts({ set: set([{ number: 1, dependsOn: [], verdict: "approved" }, { number: 2, dependsOn: [], verdict: "changes" }, { number: 3, dependsOn: [] }]), pulls: [] })).toEqual({ approved: 1, changes: 1, open: 1 });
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
