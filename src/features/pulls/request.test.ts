import { describe, expect, test } from "bun:test";
import type { HostState, PullFinding, ReviewRequest } from "@/core/gen";
import { adviceLine, closingLine, collectRequests, findingsWords, newSince, requestLine, reviewRepos } from "./request";

const request = (number: number, state: ReviewRequest["state"], at: number, over: Partial<ReviewRequest> = {}): ReviewRequest => ({
  repo: "o/r",
  number,
  title: `t${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  author: "mara",
  at,
  state,
  ...over,
});

/** Hosts whose info says only what the test needs. */
const hosts = (pulls: Record<string, HostState["info"]["pulls"]>) => Object.fromEntries(Object.entries(pulls).map(([id, p]) => [id, { state: { info: { pulls: p } } as HostState }]));

const finding = (severity: PullFinding["severity"]): Pick<PullFinding, "severity"> => ({ severity });

describe("a pull request the user was asked to review", () => {
  test("what the agent says of it, in the words the page and the lists use", () => {
    expect(findingsWords([finding("minor"), finding("blocker"), finding("minor"), finding("nit")])).toBe("1 blocker, 2 minor, 1 nit");
    expect(findingsWords([])).toBe("nothing found");
    expect(adviceLine({ advice: "changes", findings: 1 })).toBe("wants changes · 1 finding");
    expect(adviceLine({ advice: "approve" })).toBe("would approve it · nothing found");
    // A set of the user's own agents has no advice.
    expect(adviceLine({})).toBeUndefined();
  });

  test("commits the agent has not looked at: only when both heads are known", () => {
    expect(newSince({ head: "a" }, "b")).toBe(true);
    expect(newSince({ head: "a" }, "a")).toBe(false);
    expect(newSince({}, "b")).toBe(false);
    expect(newSince({ head: "a" }, undefined)).toBe(false);
  });

  test("the requests that need the user's word stand first, then those under way; the longest waiting first in each", () => {
    const at = hosts({
      forge: { rev: 1, sets: [], requests: [request(1, "queued", 10), request(2, "reviewing", 20), request(3, "waiting", 30, { wait: "draft" })] },
      studio: { rev: 1, sets: [], requests: [request(4, "failed", 25), request(5, "starting", 5)] },
      old: undefined,
    });
    expect(collectRequests(at, ["forge", "studio", "old", "gone"]).map((r) => `${r.hostId} ${r.number}`)).toEqual(["studio 4", "forge 3", "forge 2", "studio 5", "forge 1"]);
  });

  test("a button only where nothing goes on by itself", () => {
    const starts = (r: ReviewRequest) => requestLine(r).start !== undefined;
    expect([request(1, "waiting", 0, { wait: "before" }), request(1, "waiting", 0, { wait: "outside" }), request(1, "waiting", 0, { wait: "draft" }), request(1, "failed", 0)].map(starts)).toEqual([true, true, true, true]);
    expect([request(1, "queued", 0), request(1, "starting", 0), request(1, "reviewing", 0)].map(starts)).toEqual([false, false, false]);
    expect(requestLine(request(1, "failed", 0, { error: "No checkout of o/r on this host" })).text).toBe("No checkout of o/r on this host");
    expect(requestLine(request(1, "reviewing", 0, { agentName: "review-1" })).text).toBe("review-1 reviews it");
  });

  test("whether any host can, and in how many repositories one does", () => {
    const info = (reviewRepos?: number) => ({ rev: 1, sets: [], reviewRepos });
    // Hosts before 0.10.4 say nothing: the app offers nothing.
    expect(reviewRepos(hosts({ a: info(), b: undefined }), ["a", "b"])).toBeUndefined();
    expect(reviewRepos(hosts({ a: info(0), b: undefined }), ["a", "b"])).toBe(0);
    expect(reviewRepos(hosts({ a: info(2), b: info(1) }), ["a", "b"])).toBe(3);
  });

  test("after the approval: under way, over, or why the worktree stays", () => {
    expect(closingLine({}, "review-1")).toBeUndefined();
    expect(closingLine({ closing: { done: false } }, "review-1")?.state).toBe("running");
    expect(closingLine({ closing: { done: true } }, "review-1")).toEqual({ state: "done", text: "review-1 is done, its worktree is gone." });
    expect(closingLine({ closing: { done: true, kept: "2 uncommitted files in it" } }, "review-1")).toEqual({ state: "kept", text: "2 uncommitted files in it" });
  });
});
