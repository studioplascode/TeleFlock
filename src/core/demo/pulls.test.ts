import { describe, expect, test } from "bun:test";
import type { PullSetView } from "../gen";
import { DemoPulls } from "./pulls";

function demo() {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  const delivered: { agentId: string; text: string; steps: number }[] = [];
  const published: number[] = [];
  const pulls = new DemoPulls({
    now: () => now,
    after: (ms, fn) => timers.push({ at: now + ms, fn }),
    publish: (info) => published.push(info.rev),
    deliver: (agentId, text, steps) => delivered.push({ agentId, text, steps: steps.length }),
    device: () => "Pixel 9",
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (t.at <= now) t.fn();
      else timers.push(t);
    }
  };
  const get = (id = "ps-reliable") => pulls.call("pulls.get", { id }) as PullSetView;
  return { pulls, delivered, published, advance, get };
}

describe("the demo's pull request review", () => {
  test("the presented set: a stack, the agent's dependency, overlaps, CI that finishes", () => {
    const d = demo();
    const v = d.get();
    expect(v.plan.edges).toEqual([
      { before: 158, after: 159, kind: "stack" },
      { before: 160, after: 161, kind: "agent" },
    ]);
    expect(v.plan.overlaps.map((o) => [o.a, o.b, o.files.join()])).toEqual([
      [158, 157, "crates/tf-transport/src/ssh.rs"],
      [160, 161, "README.md"],
    ]);
    expect(v.pulls.find((p) => p.number === 159)?.checksSummary).toEqual({ passed: 2, failed: 0, pending: 2 });
    d.advance(60_000);
    expect(d.get().pulls.find((p) => p.number === 159)?.checksSummary).toEqual({ passed: 4, failed: 0, pending: 0 });
    expect(d.pulls.info().sets.map((s) => [s.id, s.status])).toEqual([
      ["ps-reliable", "review"],
      ["ps-limiter", "review"],
      ["ps-pool", "sent"],
    ]);
  });

  test("a GitLab set: merge requests by iid, the stack by target branch, approvals, and glab's words", () => {
    const d = demo();
    const info = d.pulls.info();
    expect(info.sets.find((s) => s.id === "ps-limiter")?.forge).toBe("gitlab");
    expect(info.forges?.map((f) => f.cli)).toEqual(["gh", "glab"]);
    const v = d.get("ps-limiter");
    expect(v.repo).toMatchObject({ forge: "gitlab", methods: ["merge", "squash"] });
    expect(v.plan.edges).toEqual([{ before: 12, after: 13, kind: "stack" }]);
    const thirteen = v.pulls.find((p) => p.number === 13);
    expect(thirteen?.approvals).toEqual({ approved: false, required: 2, left: 1, by: ["ana"] });
    expect(thirteen?.checks.map((c) => [c.workflow, c.bucket])).toEqual([
      ["build", "pass"],
      ["test", "pending"],
      ["test", "pending"],
      ["deploy", "skipping"],
    ]);
    expect(() => d.pulls.call("pulls.merge", { id: "ps-limiter", number: 12, method: "rebase" })).toThrow("no rebase merge");
    expect(() => d.pulls.call("pulls.merge", { id: "ps-limiter", number: 12, method: "squash", head: "old" })).toThrow("SHA does not match");
    expect(d.pulls.call("pulls.merge", { id: "ps-limiter", number: 13, method: "squash" })).toMatchObject({ auto: true, message: "!13 merges once its pipeline succeeds" });
    d.pulls.call("pulls.update", { id: "ps-limiter", reviews: [{ number: 12, verdict: "approved" }] });
    const preview = d.pulls.call("pulls.send", { id: "ps-limiter", instructions: { merge: true, fixConflicts: true, waitCi: true, deleteBranch: true, method: "squash" }, dryRun: true }) as { text: string };
    expect(preview.text).toContain("I reviewed the merge requests you presented in TeleFlock: “Rate limiter” in gitlab.com/demo/gateway.");
    expect(preview.text).toContain("1. !12 Rate limits: sliding window counter");
    expect(preview.text).toContain("glab mr merge <iid> --squash --remove-source-branch --sha <its head commit> --yes");
    expect(preview.text).not.toContain("gh pr");
  });

  test("review, then tell the agent: the approved ones in the order, the merge train merges them", () => {
    const d = demo();
    d.pulls.call("pulls.update", { id: "ps-reliable", order: [158, 157, 159, 160, 161], reviews: [{ number: 158, verdict: "approved" }, { number: 157, verdict: "approved" }, { number: 160, verdict: "changes", note: "Fix the Android test" }] });
    const ins = { merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "squash" };
    const preview = d.pulls.call("pulls.send", { id: "ps-reliable", instructions: ins, dryRun: true }) as { text: string };
    expect(preview.text).toContain("Merge these, one at a time, in this order:\n1. #158");
    expect(preview.text).toContain("2. #157");
    expect(preview.text).toContain("   My note: Fix the Android test");
    expect(d.delivered).toEqual([]);
    d.pulls.call("pulls.send", { id: "ps-reliable", instructions: ins });
    expect(d.delivered).toMatchObject([{ agentId: "reconnect" }]);
    expect(d.pulls.info().sets.find((s) => s.id === "ps-reliable")?.status).toBe("sent");
    d.advance(60_000);
    const v = d.get();
    expect(v.pulls.filter((p) => p.state === "MERGED").map((p) => p.number)).toEqual([158, 157]);
    expect(v.pulls.find((p) => p.number === 159)?.baseRef).toBe("main");
  });

  test("merging yourself: at the reviewed head only; a conflicting one is refused; checks still running turn auto-merge on", () => {
    const d = demo();
    expect(() => d.pulls.call("pulls.merge", { id: "ps-reliable", number: 158, method: "squash", head: "old" })).toThrow("Head branch was modified");
    expect(() => d.pulls.call("pulls.merge", { id: "ps-reliable", number: 161, method: "squash" })).toThrow("not mergeable");
    expect(d.pulls.call("pulls.merge", { id: "ps-reliable", number: 159, method: "squash" })).toMatchObject({ merged: false, auto: true });
    expect(d.pulls.call("pulls.merge", { id: "ps-reliable", number: 158, method: "squash" })).toMatchObject({ merged: true });
    expect(d.get().pulls.find((p) => p.number === 157)?.mergeState).toBe("DIRTY");
  });
});
