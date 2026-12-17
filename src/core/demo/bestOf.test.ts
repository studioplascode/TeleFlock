import { describe, expect, test } from "bun:test";
import type { Agent, BestOf, BestOfList, BestOfVariant, HostState, WorktreeCreated } from "../gen";
import { BEST_OF_WATCH_MS, DemoBestOf, JUDGE_START_MS } from "./bestOf";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

interface Rig {
  clock: ManualClock;
  call<T>(hostId: string, method: string, params?: unknown): Promise<T>;
}

/** The demo host forge, five seconds in; each call gets 400 ms of demo time to answer. */
function rig(): Rig {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  engine.subscribe(() => {});
  clock.advance(5000);
  const call = async <T,>(hostId: string, method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost(hostId, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  return { clock, call };
}

const ROOT = "/home/demo/code/teleflock";
const TASK = "Add a dark mode toggle to the settings page";

async function fanOut(r: Rig, slug: string, keys: string[]) {
  const made = [];
  for (const key of keys) {
    const branch = `fanout/${slug}/${key}`;
    const w = await r.call<WorktreeCreated>("forge", "worktree.create", { cwd: ROOT, branch, label: `${slug}-${key}`, existing: false, trust: false, agent: { kind: "omp", name: `${slug}-${key}`, plan: false, prompt: TASK } });
    made.push({ key, branch, path: w.path, agentId: w.agent?.agentId });
  }
  return made;
}

describe("demo best of a fan-out", () => {
  test("waits for every variant, then starts the judge in fanout/<slug>/best; cancel stops a waiting one", async () => {
    const r = rig();
    const state = await r.call<HostState>("forge", "state.get");
    expect(state.info.bestOf).toBe(true);

    const variants = await fanOut(r, "dark-mode", ["opus", "luna"]);
    const judge = { kind: "omp", model: "anthropic/claude-opus-5", plan: false };
    const b = await r.call<BestOf>("forge", "fanout.bestOf", { cwd: ROOT, slug: "dark-mode", task: TASK, variants, trust: false, judge });
    expect(b).toMatchObject({ status: "waiting", done: 0, slug: "dark-mode" });
    // Registered again (a retry after a lost answer, the variants in another order): the same best of answers.
    expect(await r.call<BestOf>("forge", "fanout.bestOf", { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [...variants].reverse(), trust: false, judge })).toEqual(b);
    expect((await r.call<BestOfList>("forge", "fanout.bestOfList")).items.filter((x) => x.slug === "dark-mode")).toHaveLength(1);

    // Both variants start working: still waiting.
    r.clock.advance(2 * BEST_OF_WATCH_MS);
    let list = await r.call<BestOfList>("forge", "fanout.bestOfList");
    expect(list.items[0]).toMatchObject({ id: b.id, status: "waiting", done: 0 });

    // One closes (gone on two checks), the other is stopped after it was seen working.
    await r.call("forge", "agent.stop", { agentId: variants[0]?.agentId, mode: "exit" });
    await r.call("forge", "agent.stop", { agentId: variants[1]?.agentId, mode: "interrupt" });
    r.clock.advance(3 * BEST_OF_WATCH_MS + JUDGE_START_MS);
    list = await r.call<BestOfList>("forge", "fanout.bestOfList");
    const started = list.items.find((x) => x.id === b.id);
    expect(started).toMatchObject({ status: "started", done: 2, branch: "fanout/dark-mode/best" });
    const after = await r.call<HostState>("forge", "state.get");
    const agent = after.agents.find((a) => a.id === started?.agentId);
    expect(agent?.name).toBe("dark-mode-best");
    expect(after.workspaces.some((w) => w.id === started?.workspaceId && w.repo?.branch === "fanout/dark-mode/best")).toBe(true);

    // A second one waits on running variants until it is cancelled; cancelling it again answers it as it is.
    const more = await fanOut(r, "search", ["a", "b"]);
    const waiting = await r.call<BestOf>("forge", "fanout.bestOf", { cwd: ROOT, slug: "search", task: TASK, variants: more, trust: false, judge });
    const cancelled = await r.call<BestOf>("forge", "fanout.bestOfCancel", { id: waiting.id });
    expect(cancelled).toMatchObject({ status: "cancelled" });
    expect(await r.call<BestOf>("forge", "fanout.bestOfCancel", { id: waiting.id })).toEqual(cancelled);
    expect(await r.call<BestOf>("forge", "fanout.bestOfCancel", { id: b.id })).toMatchObject({ status: "started" });
    // A started one still answers a registration; a cancelled one doesn't count: the fan-out registers anew.
    expect(await r.call<BestOf>("forge", "fanout.bestOf", { cwd: ROOT, slug: "dark-mode", task: TASK, variants, trust: false, judge })).toMatchObject({ id: b.id, status: "started" });
    const anew = await r.call<BestOf>("forge", "fanout.bestOf", { cwd: ROOT, slug: "search", task: TASK, variants: more, trust: false, judge });
    expect(anew).toMatchObject({ status: "waiting" });
    expect(anew.id).not.toBe(waiting.id);
    await expect(r.call("forge", "fanout.bestOfCancel", { id: "bo-nope" })).rejects.toMatchObject({ code: "not_found", message: "best-of bo-nope does not exist" });
    for (const v of more) await r.call("forge", "agent.stop", { agentId: v.agentId, mode: "exit" });
    r.clock.advance(3 * BEST_OF_WATCH_MS + JUDGE_START_MS);
    list = await r.call<BestOfList>("forge", "fanout.bestOfList");
    expect(list.items.find((x) => x.id === waiting.id)?.status).toBe("cancelled");
    expect(list.items.find((x) => x.id === anew.id)).toMatchObject({ status: "started", branch: "fanout/search/best" });
  });

  test("refuses what tf-hostd refuses, with its words", () => {
    const bo = direct().bo;
    const ok = { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [variant("opus"), variant("luna")], trust: false, judge: { kind: "omp", plan: false } };
    const refused = (p: Record<string, unknown>) => {
      try {
        bo.call("fanout.bestOf", { ...ok, ...p });
      } catch (e) {
        return e as { code: string; message: string };
      }
      throw new Error("accepted");
    };
    expect(refused({ variants: [variant("opus")] })).toMatchObject({ code: "invalid_params", message: "the best of needs at least two variants" });
    expect(refused({ variants: [variant("opus"), variant("opus")] }).message).toBe("variant `opus` is listed twice");
    expect(refused({ variants: [variant("opus"), { ...variant("luna"), branch: " " }] }).message).toBe("variant `luna` has no branch");
    expect(refused({ variants: [variant("opus"), { ...variant("luna"), path: "" }] }).message).toBe("variant `luna` has no folder");
    expect(refused({ variants: [variant("opus"), variant(" ")] }).message).toBe("a variant has no key");
    expect(refused({ task: "  " }).message).toBe("task is empty");
    for (const slug of ["", "-x", "a b", "a..b", "x.lock", "a/b", "x."]) expect(refused({ slug }).code).toBe("invalid_params");
    expect(refused({ slug: "a/b" }).message).toBe("`a/b` is no fan-out name for a branch: letters, digits, `.`, `_` and `-`, at most 64");
    expect(refused({ cwd: "/home/demo/nowhere" })).toMatchObject({ code: "not_found", message: "/home/demo/nowhere does not exist" });
    expect(refused({ cwd: "/home/demo/notes" }).code).toBe("not_git_repo");
    // The judge's own settings, as a launch checks them.
    expect(refused({ judge: { kind: "omp", plan: false, model: "gpt" } })).toMatchObject({ code: "invalid_params", message: "judge: model must be `provider/id`, got `gpt`" });
    expect(refused({ judge: { kind: "omp", plan: false, model: "@1x" } }).message).toBe("judge: model must be `provider/id` or `@<role>`, got `@1x`");
    expect(refused({ judge: { kind: "omp", plan: false, roleModels: { smol: "mini" } } }).message).toMatch(/^judge: model role `smol`/);
    expect(refused({ judge: { kind: "omp", plan: false, autoAnswer: { enabled: true, afterSecs: 1, onlyWhenNoApp: false } } }).message).toMatch(/^judge: autoAnswer\.afterSecs/);
    expect(() => bo.call("fanout.bestOf", { ...ok, slug: "slow-judge", judge: { kind: "omp", plan: false, model: "@slow", thinking: "high" } })).not.toThrow();
  });

  test("cancel: a judge starting now is busy (retryable), an ended one is answered as it is", () => {
    const d = direct();
    const b = d.bo.call("fanout.bestOf", { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [variant("opus"), variant("luna")], trust: false, judge: { kind: "omp", plan: false } }) as BestOf;
    // Both variants' agents are gone: two checks, one more with all done, then the judge starts in the background.
    d.clock.advance(2 * BEST_OF_WATCH_MS);
    expect(d.bo.call("fanout.bestOfList", {})).toMatchObject({ items: [{ status: "waiting", done: 2 }] });
    d.clock.advance(BEST_OF_WATCH_MS);
    let busy: unknown;
    try {
      d.bo.call("fanout.bestOfCancel", { id: b.id });
    } catch (e) {
      busy = e;
    }
    expect(busy).toMatchObject({ code: "busy", retryable: true });
    d.clock.advance(JUDGE_START_MS);
    const started = d.bo.call("fanout.bestOfCancel", { id: b.id }) as BestOf;
    expect(started).toMatchObject({ status: "started", branch: "fanout/dark-mode/best", done: 2 });
    expect(d.created[0]).toMatchObject({ branch: "fanout/dark-mode/best", label: "dark-mode-best", agent: { name: "dark-mode-best", kind: "omp" } });
    expect(d.notes).toEqual([`Best of dark-mode started dark-mode-best`]);
  });

  test("a failed best of doesn't count: the same fan-out registers anew", () => {
    const d = direct(() => {
      throw new Error("fatal: 'fanout/dark-mode/best' is not a valid branch name");
    });
    const params = { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [variant("opus"), variant("luna")], trust: false, judge: { kind: "omp", plan: false } };
    const b = d.bo.call("fanout.bestOf", params) as BestOf;
    d.clock.advance(3 * BEST_OF_WATCH_MS + JUDGE_START_MS);
    expect(d.bo.call("fanout.bestOfCancel", { id: b.id })).toMatchObject({ status: "failed", error: "fatal: 'fanout/dark-mode/best' is not a valid branch name" });
    expect(d.notes).toEqual(["Best of dark-mode failed"]);
    const anew = d.bo.call("fanout.bestOf", params) as BestOf;
    expect(anew).toMatchObject({ status: "waiting" });
    expect(anew.id).not.toBe(b.id);
  });

  test("a judge start that can pass is tried again", () => {
    let tries = 0;
    const d = direct(() => {
      tries += 1;
      if (tries < 3) throw Object.assign(new Error("the new pane's shell never became ready (waited 45 s)"), { code: "busy", retryable: true });
    });
    const b = d.bo.call("fanout.bestOf", { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [variant("opus"), variant("luna")], trust: false, judge: { kind: "omp", plan: false } }) as BestOf;
    d.clock.advance(3 * BEST_OF_WATCH_MS + JUDGE_START_MS);
    expect(tries).toBe(1);
    expect(d.bo.call("fanout.bestOfList", {})).toMatchObject({ items: [{ id: b.id, status: "waiting" }] });
    // Every variant found done twice more before each try.
    d.clock.advance(4 * (2 * BEST_OF_WATCH_MS + JUDGE_START_MS));
    expect(tries).toBe(3);
    expect(d.bo.call("fanout.bestOfList", {})).toMatchObject({ items: [{ id: b.id, status: "started", branch: "fanout/dark-mode/best" }] });
  });

  test("variants that join, a fan-out made again, and an agent whose omp ended mid-turn", () => {
    const agents: Agent[] = [];
    const d = direct(undefined, () => agents);
    const params = { cwd: ROOT, slug: "dark-mode", task: TASK, variants: [variant("opus"), variant("luna")], trust: false, judge: { kind: "omp", plan: false } };
    const b = d.bo.call("fanout.bestOf", params) as BestOf;
    // Compared two; a retried third one runs too: it joins.
    const joined = d.bo.call("fanout.bestOf", { ...params, variants: [...params.variants, variant("kimi")] }) as BestOf;
    expect(joined).toMatchObject({ id: b.id, status: "waiting" });
    expect(joined.variants.map((v) => v.key)).toEqual(["opus", "luna", "kimi"]);
    // The same branches run by other agents (the fan-out made again after its branches were deleted): another best of.
    const again = d.bo.call("fanout.bestOf", { ...params, variants: params.variants.map((v) => ({ ...v, agentId: `${v.agentId}-again` })) }) as BestOf;
    expect(again.id).not.toBe(b.id);
    d.bo.call("fanout.bestOfCancel", { id: again.id });
    // Every variant had worked when herdr crashed: their ended cards are no "done" until they are back.
    const card = (id: string, turn: "idle" | "working" | "replying"): Agent =>
      ({ id, state: "idle", column: "review", archived: false, turns: 2, parked: { at: 1, sessionFile: "/s.jsonl", ended: { at: 1, cause: "herdrCrashed", reason: "herdr crashed", turn } } }) as unknown as Agent;
    agents.push(card("dark-mode-opus", "working"), card("dark-mode-luna", "replying"), card("dark-mode-kimi", "working"));
    d.clock.advance(10 * BEST_OF_WATCH_MS);
    expect(d.bo.call("fanout.bestOfList", {})).toMatchObject({ items: [{ id: again.id }, { id: b.id, status: "waiting", done: 0 }] });
    // Dismissed to Done: finished.
    for (const a of agents) delete a.parked?.ended;
    d.clock.advance(2 * BEST_OF_WATCH_MS + JUDGE_START_MS);
    expect(d.bo.call("fanout.bestOfCancel", { id: b.id })).toMatchObject({ status: "started", done: 3 });
  });

  test("a host whose tf-hostd predates best of answers unknown_method", async () => {
    const old = new DemoBestOf({ supported: false, clock: new ManualClock(), agents: () => [], folderExists: () => true, call: () => ({}), notify: () => {} });
    await expect(Promise.resolve().then(() => old.call("fanout.bestOfList", {}))).rejects.toMatchObject({ code: "unknown_method" });
  });
});

function variant(key: string): BestOfVariant {
  return { key, branch: `fanout/dark-mode/${key}`, path: `/home/demo/.herdr/worktrees/teleflock/fanout-dark-mode-${key}`, agentId: `dark-mode-${key}` };
}

/** DemoBestOf alone: no agents on the board (or `agents`), every folder a repository's or `notes`, worktree.create recorded (`refuse` may throw). */
function direct(refuse?: () => void, agents: () => Agent[] = () => []) {
  const clock = new ManualClock();
  const created: Record<string, unknown>[] = [];
  const notes: string[] = [];
  const bo = new DemoBestOf({
    supported: true,
    clock,
    agents,
    folderExists: (p) => p === ROOT || p === "/home/demo/notes",
    call: (_m, q) => {
      created.push(q);
      if (refuse) refuse();
      return { workspaceId: "w99", path: "/home/demo/.herdr/worktrees/teleflock/fanout-dark-mode-best", branch: q.branch, agent: { agentId: "dark-mode-best", paneId: "p1", workspaceId: "w99" } };
    },
    notify: (_a, _k, title) => notes.push(title),
  });
  return { clock, created, notes, bo };
}
