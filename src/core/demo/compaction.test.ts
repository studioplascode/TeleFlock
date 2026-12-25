import { expect, test } from "bun:test";
import type { SessionSnapshot } from "../gen";
import { agentKey } from "../keys";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async <T = unknown>(method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost("forge", method, params);
    clock.advance(400);
    return (await p) as T;
  };
  const agent = (id: string) => state.agents[agentKey("forge", id)];
  const last = async (id: string) => (await call<SessionSnapshot>("session.open", { agentId: id })).items.at(-1);
  clock.advance(3000);
  return { clock, call, agent, last };
}

test("a compaction shows while omp is at it, holds a message back, and ends with its row", async () => {
  const r = rig();
  const before = r.agent("bench");
  expect(before?.column).toBe("review");
  expect(await r.call("agent.compact", { agentId: "bench" })).toEqual({ running: true });
  r.clock.advance(5_000);
  const meanwhile = r.agent("bench");
  expect([meanwhile?.column, meanwhile?.live.line, meanwhile?.omp?.compaction?.cancel]).toEqual(["running", "Compacting…", true]);
  await expect(r.call("agent.compact", { agentId: "bench" })).rejects.toMatchObject({ code: "busy" });
  await r.call("agent.prompt", { agentId: "bench", text: "Now the docs?", delivery: "auto" });
  expect(r.agent("bench")?.omp?.queue.steering).toEqual(["Now the docs?"]);
  for (let s = 0; s < 60 && r.agent("bench")?.omp?.compaction; s++) r.clock.advance(1_000);
  expect(r.agent("bench")?.omp?.context?.tokens).toBeLessThan((before?.omp?.context?.tokens ?? 0) / 2);
  const { items } = await r.call<SessionSnapshot>("session.open", { agentId: "bench" });
  const at = items.findLastIndex((i) => i.kind === "compaction");
  expect(items[at + 1]).toMatchObject({ kind: "user", text: "Now the docs?" });
  expect(r.agent("bench")?.omp?.queue.steering).toEqual([]);
});

test("a cancelled compaction leaves the agent as it was", async () => {
  const r = rig();
  const before = r.agent("bench");
  await r.call("agent.handoff", { agentId: "bench" });
  expect(r.agent("bench")?.live.line).toBe("Handing off…");
  await r.call("agent.compactCancel", { agentId: "bench" });
  const after = r.agent("bench");
  expect([after?.column, after?.live.line, after?.omp?.compaction, after?.omp?.context]).toEqual(["review", before?.live.line, undefined, before?.omp?.context]);
  expect(await r.last("bench")).toMatchObject({ kind: "notice", text: "Handoff cancelled" });
  await expect(r.call("agent.compactCancel", { agentId: "bench" })).rejects.toMatchObject({ code: "not_found" });
});

test("a model that thinks unseen shows since when, then how long it took", async () => {
  const r = rig();
  await r.call("agent.prompt", { agentId: "bench", text: "Think about the lock", delivery: "auto" });
  r.clock.advance(10_000);
  expect(r.agent("bench")?.live).toMatchObject({ thinking: true, streaming: false });
  const since = r.agent("bench")?.live.thinkingSince ?? 0;
  expect((await r.last("bench"))?.kind).toBe("user");
  for (let s = 0; s < 60 && r.agent("bench")?.live.thinking; s++) r.clock.advance(1_000);
  const { items } = await r.call<SessionSnapshot>("session.open", { agentId: "bench" });
  const thought = items.findLast((i) => i.kind === "thinking");
  expect(thought).toMatchObject({ at: since, streaming: false });
  expect(thought?.kind === "thinking" && Math.round((thought.durationMs ?? 0) / 1000)).toBe(24);
});
