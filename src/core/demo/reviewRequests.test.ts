import { describe, expect, test } from "bun:test";
import type { PullDiff, PullsInfo, PullSet, PullSetView } from "../gen";
import { DemoPulls } from "./pulls";

function demo() {
  let now = 1_000_000_000;
  let repos = 1;
  let gone: ((kept?: string) => void) | undefined;
  const timers: { at: number; fn: () => void }[] = [];
  const delivered: string[] = [];
  const read: string[] = [];
  const told: string[] = [];
  let info: PullsInfo | undefined;
  const pulls = new DemoPulls({
    now: () => now,
    after: (ms, fn) => timers.push({ at: now + ms, fn }),
    publish: (next) => (info = next),
    deliver: (agentId) => delivered.push(agentId),
    device: () => "Pixel 9",
    sessionOf: (agentId) => `s-${agentId}`,
    agentOf: () => undefined,
    read: (ids) => read.push(...ids),
    reviewRepos: () => repos,
    startReview: (name) => name,
    endReview: (_, over) => (gone = over),
    notify: (_, title) => told.push(title),
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (t.at <= now) t.fn();
      else timers.push(t);
    }
  };
  const id = "ps-review-163";
  return {
    pulls,
    delivered,
    read,
    told,
    advance,
    id,
    closed: (kept?: string) => gone?.(kept),
    off: () => {
      repos = 0;
      pulls.changed();
    },
    info: () => info ?? pulls.info(),
    get: (set = id) => pulls.call("pulls.get", { id: set }) as PullSetView,
    summary: (set = id) => pulls.info().sets.find((s) => s.id === set),
  };
}

describe("the demo's review requests", () => {
  test("someone else's pull request comes with the agent's review, each finding on a line of the change", () => {
    const d = demo();
    expect(d.summary()).toMatchObject({ status: "review", request: { author: "maya" }, advice: "changes", findings: 3 });
    const review = d.get().set.pulls[0]?.review;
    const { patch } = d.pulls.call("pulls.diff", { id: d.id, number: 163 }) as PullDiff;
    for (const f of review?.findings ?? []) {
      const file = patch.split("diff --git ").find((p) => p.includes(` b/${f.path}\n`)) ?? "";
      const [, start = "0"] = /@@ -\S+ \+(\d+)/.exec(file) ?? [];
      const lines = file.slice(file.indexOf("@@")).split("\n").slice(1).filter((l) => !l.startsWith("-"));
      expect(lines[(f.line ?? 0) - Number(start)]?.[0]).toBe("+");
    }
  });

  test("the user picks what should change: their agent pushes it and shows it again, with what is left", () => {
    const d = demo();
    const ask = (over: object) => d.pulls.call("pulls.askChanges", { id: d.id, number: 163, findings: [], dryRun: false, ...over }) as { text: string; set?: PullSet };
    expect(() => ask({})).toThrow("Pick a finding");
    const preview = ask({ findings: [1], message: "Log it too.", dryRun: true }).text;
    expect(preview).toContain("1. A refused upload is tried again forever (src/core/upload/retry.ts:12)");
    expect(preview).toContain("Log it too.");
    expect(preview).toContain("HEAD:fix/upload-retry");
    expect(d.delivered).toEqual([]);
    const before = d.get().pulls[0]?.headOid;
    expect(ask({ findings: [1, 2] }).set?.status).toBe("sent");
    expect(d.delivered).toEqual(["review-163"]);
    d.advance(60_000);
    const { set, pulls } = d.get();
    expect(set).toMatchObject({ status: "review", version: 2 });
    expect(pulls[0]?.headOid).not.toBe(before);
    expect(set.pulls[0]?.review?.findings.map((f) => [f.id, f.severity])).toEqual([[1, "minor"]]);
    expect(d.told).toEqual(["#163 by @maya is ready for your review"]);
  });

  test("approving: the commit the user saw, then the agent is done and its worktree gone, or it says why it stays", () => {
    const d = demo();
    const approve = (head?: string) => d.pulls.call("pulls.approve", { id: d.id, number: 163, head }) as PullSet;
    expect(() => approve("older")).toThrow("new commits");
    const head = d.get().pulls[0]?.headOid;
    expect(approve(head)).toMatchObject({ status: "dismissed", request: { approved: { head, device: "Pixel 9" }, closing: { done: false } } });
    expect(d.read).toEqual(["n-pulls-review-163"]);
    d.closed("you brought review-163 back");
    expect(d.info().sets.find((s) => s.id === d.id)?.request?.closing).toMatchObject({ done: true, kept: "you brought review-163 back" });
  });

  test("one that waits starts with a tap, and becomes a set; its agent can't push to a fork that lets nobody", () => {
    const d = demo();
    expect(d.info().requests?.map((r) => [r.number, r.wait])).toEqual([
      [165, "outside"],
      [164, "draft"],
    ]);
    d.pulls.call("pulls.reviewSkip", { repo: "demo/teleflock", number: 164 });
    d.pulls.call("pulls.reviewStart", { repo: "demo/teleflock", number: 165 });
    expect(d.info().requests?.map((r) => r.state)).toEqual(["starting"]);
    d.advance(5_000);
    expect(d.info().requests).toMatchObject([{ state: "reviewing", agentId: "review-165" }]);
    d.advance(60_000);
    expect(d.info().requests).toEqual([]);
    expect(d.summary("ps-review-165")).toMatchObject({ advice: "changes", request: { author: "pkgsmith" } });
    expect(() => d.pulls.call("pulls.askChanges", { id: "ps-review-165", number: 165, findings: [1], dryRun: false })).toThrow("can't push");
  });

  test("switched off, nothing waits for an agent any more; what was presented stays", () => {
    const d = demo();
    d.off();
    expect(d.info()).toMatchObject({ requests: [], reviewRepos: 0 });
    expect(d.info().sets.some((s) => s.id === d.id)).toBe(true);
  });
});
