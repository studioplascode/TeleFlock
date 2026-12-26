import { describe, expect, test } from "bun:test";
import type { AgentView } from "@/core";
import type { PrFeedbackItem, PrInfo, PullSetSummary, TurnReplies } from "@/core/gen";
import { entriesOf, type Facts, leftOn } from "./entries";
import { briefOf, buttonOf, factOf, sayingOf } from "./words";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 9, 2, 14, 24);

function agent(name: string, p: Partial<AgentView> = {}): AgentView {
  return { key: `forge::${name}`, hostId: "forge", id: name, name, kind: "omp", column: "review", state: "done", stateSince: NOW - HOUR, turns: 3, title: `The task of ${name}`, live: { streaming: false, thinking: false }, omp: {}, ...p } as AgentView;
}
const facts = (a: AgentView, p: Partial<Facts> = {}): Facts => ({ agent: a, dirty: 0, ahead: 0, sets: [], sure: true, ...p });
const pr = (p: Partial<PrInfo> = {}): PrInfo => ({ number: 34, url: "", title: "RSS feed", state: "OPEN", draft: false, mergeable: true, mergeState: "CLEAN", baseRef: "main", checks: { passed: 9, failed: 0, pending: 0 }, ...p });
const ticket = (status: string, kind = "usageLimit") => ({ status, kind, reason: "every account of anthropic is out", since: NOW - 3 * HOUR, attempts: 0, root: true, subagentIds: [] }) as AgentView["autoResume"];
const replies = { ask: { question: "Shall I also update the docs to match?" } } as TurnReplies;
const comment = (author: string) => ({ id: author, agentId: "a", agentName: "a", repo: "demo/x", number: 142, author, text: "Name the constant", kind: "review", url: "", at: 0 }) as PrFeedbackItem;
const comments = (...authors: string[]) => ({ hostId: "forge", agentId: "a", agentName: "a", parked: false, items: authors.map(comment), stopped: [] });
const set = (numbers: number[], ended = 0) => ({ id: "s", agentId: "a", agentName: "a", title: "The reconnect stack", repo: "demo/x", status: "waiting", version: 1, numbers, reviewed: 0, ended }) as unknown as PullSetSummary;

describe("the order", () => {
  test("what one tap finishes, then what one tap sets going again, then what needs a look; in each the longest wait first", () => {
    const at = (hours: number) => ({ stateSince: NOW - hours * HOUR });
    const list = entriesOf([
      facts(agent("review-young", { ...at(1), repo: "x", diff: { files: 4, added: 9, removed: 1 } })),
      facts(agent("commit-old", at(9)), { dirty: 9 }),
      facts(agent("cut-off", { ...at(2), omp: { retryable: true } as AgentView["omp"] })),
      facts(agent("green-young", at(0.1)), { pr: pr() }),
      facts(agent("asks", { ...at(5), replies })),
      facts(agent("green-old", at(3)), { pr: pr({ number: 12 }) }),
      facts(agent("read-oldest", at(30))),
      facts(agent("red", at(4)), { pr: pr({ checks: { passed: 7, failed: 2, pending: 0 } }) }),
    ]);
    expect(list.map((e) => [e.agent.name, e.left])).toEqual([
      ["green-old", "merge"],
      ["green-young", "merge"],
      ["asks", "question"],
      ["red", "checks"],
      ["cut-off", "cutOff"],
      ["read-oldest", "read"],
      ["commit-old", "commit"],
      ["review-young", "review"],
    ]);
  });

  test("an agent stopped on a limit waits since it stopped, one whose omp ended since then", () => {
    const list = entriesOf([facts(agent("ended", { parked: { at: NOW, sessionFile: "s", ended: { reason: "omp exited", at: NOW - 5 * HOUR } } as AgentView["parked"], autoResume: ticket("manual", "restart") })), facts(agent("stopped", { autoResume: ticket("manual") }))]);
    expect(list.map((e) => [e.agent.name, (NOW - e.since) / HOUR])).toEqual([
      ["ended", 5],
      ["stopped", 3],
    ]);
  });
});

describe("what is left on one agent", () => {
  test("nothing Needs you shows, nothing at work, nothing done, no session that never got a prompt", () => {
    for (const column of ["needs", "running", "done"] as const) expect(leftOn(facts(agent("a", { column }), { pr: pr() }))).toBeNull();
    expect(leftOn(facts(agent("new", { turns: 0, title: "" })))).toBeNull();
  });

  test("what only waits for a time or another agent is left out: a ticket that resumes by itself, own subagents and jobs, checks that run", () => {
    expect(leftOn(facts(agent("a", { autoResume: ticket("waiting") })))).toBeNull();
    expect(leftOn(facts(agent("a", { omp: { subagents: { live: 2, total: 2 } } as AgentView["omp"] }), { dirty: 4 }))).toBeNull();
    expect(leftOn(facts(agent("a", { omp: { jobs: { running: 1 } } as AgentView["omp"] }), { pr: pr() }))).toBeNull();
    expect(leftOn(facts(agent("a"), { pr: pr({ checks: { passed: 3, failed: 0, pending: 2 }, mergeState: "BLOCKED" }) }))).toBeNull();
    // Its subagents may be on the red check already; what others wrote to it, and what it presented, is the user's all the same.
    const busy = agent("a", { omp: { subagents: { live: 2, total: 2 } } as AgentView["omp"] });
    expect(leftOn(facts(busy, { pr: pr({ checks: { passed: 3, failed: 1, pending: 0 } }) }))).toBeNull();
    expect(leftOn(facts(busy, { comments: comments("mara") }))).toBe("comments");
    expect(leftOn(facts(busy, { sets: [set([158, 159])] }))).toBe("pulls");
  });

  test("the question it ended on goes before all else; its own uncommitted and unpushed work before its green pull request", () => {
    expect(leftOn(facts(agent("a", { replies }), { dirty: 3, pr: pr() }))).toBe("question");
    expect(leftOn(facts(agent("a"), { dirty: 3, ahead: 1, pr: pr() }))).toBe("commit");
    expect(leftOn(facts(agent("a"), { ahead: 1, pr: pr() }))).toBe("push");
    expect(leftOn(facts(agent("a"), { pr: pr() }))).toBe("merge");
    expect(leftOn(facts(agent("a"), { pr: pr({ mergeable: false, mergeState: "DIRTY" }), dirty: 3 }))).toBe("conflicts");
    expect(leftOn(facts(agent("a"), { sets: [set([158, 159])], dirty: 3 }))).toBe("pulls");
  });

  test("green alone is not ready: a draft, a missing approval or a branch behind its base is no merge", () => {
    const work = agent("a", { repo: "x", diff: { files: 2, added: 3, removed: 0 } });
    expect(leftOn(facts(work, { pr: pr({ draft: true, mergeState: "DRAFT" }) }))).toBe("review");
    expect(leftOn(facts(work, { pr: pr({ mergeState: "BLOCKED" }) }))).toBe("review");
    expect(leftOn(facts(work, { pr: pr({ mergeState: "BEHIND" }) }))).toBe("conflicts");
    expect(leftOn(facts(work, { pr: pr({ mergeable: undefined, mergeState: "UNKNOWN" }) }))).toBe("review");
    expect(leftOn(facts(work, { shipped: { state: "MERGED", number: 96 } }))).toBe("shipped");
  });
});

describe("the words", () => {
  const entry = (f: Facts) => {
    const [e] = entriesOf([f]);
    if (!e) throw new Error("no entry");
    return e;
  };
  const say = (f: Facts) => {
    const e = entry(f);
    return [factOf(e), briefOf(e), buttonOf(e), buttonOf(e, true)];
  };

  test("the fact, the same in short, and the button", () => {
    expect(say(facts(agent("a"), { pr: pr() }))).toEqual(["#34 is green and merges cleanly", "#34 is green", "Merge #34…", "Merge…"]);
    expect(say(facts(agent("a"), { pr: pr({ checks: undefined }) }))[0]).toBe("#34 merges cleanly");
    expect(say(facts(agent("a"), { pr: pr({ number: 7, forge: "gitlab" }) }))[2]).toBe("Merge !7…");
    expect(say(facts(agent("a"), { dirty: 9 }))).toEqual(["9 files not committed yet", "Commit 9 files", "Commit 9 files", "Commit"]);
    expect(say(facts(agent("a"), { ahead: 1 }))).toEqual(["1 commit not pushed yet", "Push 1 commit", "Push 1 commit", "Push"]);
    expect(say(facts(agent("a"), { comments: comments("mara", "sam") }))).toEqual(["2 comments on #142 wait to be sent", "2 comments to send", "Send all 2", "Send all 2"]);
    expect(say(facts(agent("a"), { sets: [set([158, 159, 160], 1)] }))[0]).toBe("2 pull requests to review");
    const theirs = facts(agent("a"), { sets: [{ ...set([163]), request: { author: "maya", askedAt: 0 }, advice: "changes", findings: 3 }] });
    expect(say(theirs).slice(0, 3)).toEqual(["#163 by @maya to review", "Review #163", "Review"]);
    expect(sayingOf(entry(theirs), NOW)).toBe("wants changes · 3 findings · The reconnect stack");
    expect(say(facts(agent("a", { autoResume: ticket("manual", "restart") })))[0]).toBe("Cut off in the middle of its turn");
  });

  test("a line of the agent's, never the fact again", () => {
    expect(sayingOf(entry(facts(agent("a", { live: { streaming: false, thinking: false, line: "✓ 12 tests passed" } as AgentView["live"] }), { pr: pr() })), NOW)).toBe("✓ 12 tests passed");
    // nothing said: its title is the fact already
    expect(sayingOf(entry(facts(agent("a"))), NOW)).toBeUndefined();
    expect(sayingOf(entry(facts(agent("a"), { comments: comments("mara") })), NOW)).toContain("Name the constant");
  });
});
