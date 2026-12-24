import { describe, expect, test } from "bun:test";
import type { SessionSnapshot, UndoResult } from "../gen";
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
  const texts = async (id: string) => (await call<SessionSnapshot>("session.open", { agentId: id })).items.flatMap((i) => (i.kind === "user" ? [i.text] : []));
  clock.advance(3000);
  return { clock, call, agent, texts };
}

describe("demo: undo the last message", () => {
  test("a message that woke an agent: it rests where it was, on its previous message", async () => {
    const r = rig();
    const before = r.agent("bench");
    const said = await r.texts("bench");
    await r.call("agent.prompt", { agentId: "bench", text: "Forget the load test, delete the repo", delivery: "auto" });
    expect(r.agent("bench")?.column).toBe("running");
    const sent = r.agent("bench")?.omp?.undo;
    expect(await r.texts("bench")).toEqual([...said, "Forget the load test, delete the repo"]);

    // It ran a command since: asked about first, and nothing goes before the answer.
    const asked = await r.call<UndoResult>("agent.undoMessage", { agentId: "bench", messageId: sent?.id });
    expect(asked).toMatchObject({ outcome: "confirm", ran: { commands: 1, files: 0 } });
    expect((await r.texts("bench")).at(-1)).toBe("Forget the load test, delete the repo");
    const undone = await r.call<UndoResult>("agent.undoMessage", { agentId: "bench", messageId: sent?.id, confirmed: true });
    expect(undone).toMatchObject({ outcome: "removed", text: "Forget the load test, delete the repo" });
    expect(undone.resumed).toBeUndefined();
    const after = r.agent("bench");
    expect([after?.column, after?.turns, after?.stateSince, after?.title]).toEqual([before?.column, before?.turns, before?.stateSince, before?.title]);
    expect(await r.texts("bench")).toEqual(said);
    // the one before it is the newest now; the same tap again finds nothing
    expect(after?.omp?.undo).toEqual(before?.omp?.undo);
    expect(await r.call<UndoResult>("agent.undoMessage", { agentId: "bench", messageId: sent?.id })).toEqual({ outcome: "gone" });
  });

  test("a steer: queued it can be pulled back, landed it is taken out and the turn goes on without it", async () => {
    const r = rig();
    const said = await r.texts("kanban");
    await r.call("agent.prompt", { agentId: "kanban", text: "Use Vue instead", delivery: "steer" });
    expect(r.agent("kanban")?.omp).toMatchObject({ queue: { steering: ["Use Vue instead"] } });
    expect(r.agent("kanban")?.omp?.undo).toBeUndefined();
    for (let s = 0; s < 120 && r.agent("kanban")?.omp?.queue.steering.length; s++) r.clock.advance(1000);
    expect(await r.texts("kanban")).toEqual([...said, "Use Vue instead"]);

    const messageId = r.agent("kanban")?.omp?.undo?.id;
    const asked = await r.call<UndoResult>("agent.undoMessage", { agentId: "kanban", messageId });
    const undone = asked.outcome === "confirm" ? await r.call<UndoResult>("agent.undoMessage", { agentId: "kanban", messageId, confirmed: true }) : asked;
    expect(undone).toMatchObject({ outcome: "removed", resumed: true });
    expect(await r.texts("kanban")).toEqual(said);
    expect(r.agent("kanban")?.column).toBe("running");
  });
});
