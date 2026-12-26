import { describe, expect, test } from "bun:test";
import type { ImageBlob, PullSet, PullSetView } from "../gen";
import { DemoPulls } from "./pulls";

function demo() {
  let now = 1_000_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  const delivered: { agentId: string; text: string; steps: number }[] = [];
  const published: number[] = [];
  const read: string[] = [];
  /** The card each omp session runs under. */
  const cards = new Map(["reconnect", "limits", "pool", "gobump"].map((name) => [`s-${name}`, { id: name, name }]));
  const pulls = new DemoPulls({
    now: () => now,
    after: (ms, fn) => timers.push({ at: now + ms, fn }),
    publish: (info) => published.push(info.rev),
    deliver: (agentId, text, steps) => delivered.push({ agentId, text, steps: steps.length }),
    device: () => "Pixel 9",
    sessionOf: (agentId) => `s-${agentId}`,
    agentOf: (sessionId) => cards.get(sessionId),
    read: (ids) => read.push(...ids),
    reviewRepos: () => 1,
    startReview: (name) => name,
    endReview: (_, over) => over(),
    notify: () => {},
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (t.at <= now) t.fn();
      else timers.push(t);
    }
  };
  const get = (id = "ps-reliable") => pulls.call("pulls.get", { id }) as PullSetView;
  const summary = (id: string) => pulls.info().sets.find((s) => s.id === id);
  return { pulls, delivered, published, read, cards, advance, get, summary };
}

const INSTRUCTIONS = { merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "squash" };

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
    expect(d.pulls.info().sets.map((s) => [s.id, s.status, s.finished?.merged])).toEqual([
      ["ps-reliable", "review", undefined],
      ["ps-limiter", "review", undefined],
      ["ps-review-163", "review", undefined],
      ["ps-pool", "sent", undefined],
      ["ps-go", "dismissed", 2],
    ]);
  });

  test("a set goes with its agent's omp session: presented from another card, resumed under a new one", () => {
    const d = demo();
    expect(d.summary("ps-pool")).toMatchObject({ agentId: "pool", sessionId: "s-pool" });
    d.cards.set("s-reconnect", { id: "reconnect-r1", name: "reconnect" });
    expect(d.get().set.agentId).toBe("reconnect-r1");
    d.pulls.call("pulls.update", { id: "ps-reliable", reviews: [{ number: 158, verdict: "approved" }] });
    d.pulls.call("pulls.send", { id: "ps-reliable", instructions: INSTRUCTIONS });
    expect(d.delivered).toMatchObject([{ agentId: "reconnect-r1" }]);
  });

  test("the host hands out the pictures a description names, and no others", () => {
    const d = demo();
    const picture = (id: string, number: number, src: string) => d.pulls.call("pulls.image", { id, number, src }) as ImageBlob;
    const named = (body: string) => [...body.matchAll(/(?:src="|!\[[^\]]*\]\()((?:https:\/\/github\.com)?\/[^")\s]+)/g)].map((m) => m[1] ?? "");
    const shots = named(d.get().pulls.find((p) => p.number === 160)?.body ?? "");
    const uploads = named(d.get("ps-limiter").pulls.find((p) => p.number === 12)?.body ?? "");
    expect([shots.length, uploads.length]).toEqual([3, 1]);
    for (const src of shots) expect(atob(picture("ps-reliable", 160, src).data)).toMatch(/^<svg /);
    expect(picture("ps-limiter", 12, uploads[0] ?? "").mime).toBe("image/svg+xml");
    expect(() => picture("ps-reliable", 158, shots[0] ?? "")).toThrow("only pictures the description has");
    expect(() => picture("ps-reliable", 157, "https://dependabot-badges.githubapp.com/badges/compatibility_score?dependency-name=russh")).toThrow("on GitHub itself");
  });

  test("the last pull request merged finishes the set: out of the user's turn, its notification read, nothing left to send", () => {
    const d = demo();
    d.pulls.call("pulls.update", { id: "ps-limiter", reviews: [{ number: 12, verdict: "approved" }, { number: 13, verdict: "approved" }] });
    expect(d.pulls.call("pulls.merge", { id: "ps-limiter", number: 12, method: "squash" })).toMatchObject({ merged: true });
    expect(d.summary("ps-limiter")).toMatchObject({ status: "review", ended: 1, reviewed: 1 });
    expect(d.pulls.call("pulls.send", { id: "ps-limiter", instructions: INSTRUCTIONS, dryRun: true })).toMatchObject({ text: expect.stringContaining("Already merged: !12") });
    expect(d.read).toEqual([]);
    d.pulls.call("pulls.merge", { id: "ps-limiter", number: 13, method: "squash" });
    d.advance(60_000);
    expect(d.summary("ps-limiter")).toMatchObject({ ended: 2, finished: { merged: 2 } });
    expect(d.summary("ps-limiter")?.status).not.toBe("review");
    expect(d.read).toEqual(["n-pulls-limiter"]);
    expect(() => d.pulls.call("pulls.send", { id: "ps-limiter", instructions: INSTRUCTIONS })).toThrow("merged or closed already");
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
    const preview = d.pulls.call("pulls.send", { id: "ps-reliable", instructions: INSTRUCTIONS, dryRun: true }) as { text: string };
    expect(preview.text).toContain("Merge these, one at a time, in this order:\n1. #158");
    expect(preview.text).toContain("2. #157");
    expect(preview.text).toContain("   My note: Fix the Android test");
    expect(d.delivered).toEqual([]);
    const { set } = d.pulls.call("pulls.send", { id: "ps-reliable", instructions: INSTRUCTIONS }) as { set: PullSet };
    expect(d.delivered).toMatchObject([{ agentId: "reconnect" }]);
    expect(set).toMatchObject({ status: "sent", sent: { device: "Pixel 9", order: [158, 157] } });
    expect(set.updatedAt).toBe(set.sent?.at ?? 0);
    expect(d.summary("ps-reliable")?.status).toBe("sent");
    expect(d.read).toEqual(["n-pulls-reliable"]);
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
