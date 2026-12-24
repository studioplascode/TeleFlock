import { describe, expect, test } from "bun:test";
import type { OmpInfo } from "../gen";
import { agentKey } from "../keys";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";
import { RESTART_MS } from "./freshOmp";

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async (method: string, params: unknown = {}, ms = 400): Promise<unknown> => {
    const p = engine.callHost("forge", method, params);
    clock.advance(ms);
    return await p;
  };
  const send = (agentId: string, ms?: number) => call("agent.prompt", { agentId, text: "Go on", images: [], delivery: "auto" }, ms);
  const omp = (id: string): OmpInfo => state.agents[agentKey("forge", id)]?.omp as OmpInfo;
  clock.advance(3000);
  return { call, send, omp };
}

describe("demo agents on omp's default model", () => {
  test("a message to an idle one switches its session onto the new default first", async () => {
    const r = rig();
    expect(r.omp("hero")).toMatchObject({ model: { id: "claude-sonnet-5" }, newDefault: { to: { id: "claude-opus-5" }, thinkingTo: "high" } });
    expect(r.omp("reconnect").newDefault).toBeUndefined();
    await r.send("hero");
    expect(r.omp("hero")).toMatchObject({ model: { id: "claude-opus-5" }, thinking: "high" });
    expect(r.omp("hero").newDefault).toBeUndefined();
  });

  test("a restart onto a newer omp brings it along", async () => {
    const r = rig();
    expect(r.omp("linear").newDefault).toBeUndefined();
    expect(r.omp("linear").fresh).toMatchObject({ ompFrom: "18.12.1", newDefault: { from: { id: "claude-sonnet-5" }, to: { id: "claude-opus-5" } } });
    await r.send("linear", RESTART_MS + 400);
    expect(r.omp("linear")).toMatchObject({ version: "18.12.3", model: { id: "claude-opus-5" }, thinking: "high" });
    expect(r.omp("linear").fresh).toBeUndefined();
  });

  test("a changed default reaches the ones on it, not the ones a model was picked for", async () => {
    const r = rig();
    await r.call("agent.setModel", { agentId: "hero", model: "openai/gpt-5.5" });
    await r.call("omp.settingsSet", { changes: [{ key: "modelRoles", value: { default: "openai-codex/gpt-6-luna:low" } }] });
    expect(r.omp("reconnect").newDefault).toMatchObject({ from: { id: "claude-opus-5" }, to: { id: "gpt-6-luna" }, thinkingFrom: "high", thinkingTo: "low" });
    expect(r.omp("hero").newDefault).toBeUndefined();
  });
});
