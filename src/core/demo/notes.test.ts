import { describe, expect, test } from "bun:test";
import type { Started } from "../gen";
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
  const call = async <T = unknown>(host: string, method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost(host, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  clock.advance(3000);
  return { clock, engine, call, state: () => state, note: (id: string) => state.agents[agentKey("forge", id)]?.note };
}

describe("demo: notes on agents", () => {
  test("a note is set, changed and taken away, with who wrote it", async () => {
    const r = rig();
    expect(r.note("ci")).toBeUndefined();
    await r.call("forge", "agent.setNote", { agentId: "ci", text: " merge after\r\nFriday " });
    expect(r.note("ci")).toMatchObject({ text: "merge after\nFriday", by: "Demo browser" });
    await r.call("forge", "agent.setNote", { agentId: "ci", text: "merge now" });
    expect(r.note("ci")?.text).toBe("merge now");
    await r.call("forge", "agent.setNote", { agentId: "ci", text: "" });
    expect(r.note("ci")).toBeUndefined();
    await expect(r.call("forge", "agent.setNote", { agentId: "ci", text: "x".repeat(501) })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("a parked agent takes one, and has it under the id it resumes with", async () => {
    const r = rig();
    await r.call("forge", "agent.setNote", { agentId: "gobump", text: "watch the release" });
    const { agentId } = await r.call<Started>("forge", "agent.resume", { agentId: "gobump" });
    expect(agentId).not.toBe("gobump");
    expect(r.note(agentId ?? "")?.text).toBe("watch the release");
  });

  test("an older host has none", async () => {
    const r = rig();
    let fingerprint: string | undefined;
    for (let i = 0; i < 400 && !fingerprint; i++) {
      r.clock.advance(100);
      fingerprint = r.state().status["studio-pc"]?.hostKey?.fingerprint;
    }
    await r.engine.callApp("hosts.trustKey", { hostId: "studio-pc", fingerprint });
    r.clock.advance(2000);
    expect(r.state().hosts.forge?.state.info.agentNotes).toBe(true);
    expect(r.state().hosts["studio-pc"]?.state.info.hostname).toBe("studio-pc");
    expect(r.state().hosts["studio-pc"]?.state.info.agentNotes).toBeUndefined();
    await expect(r.call("studio-pc", "agent.setNote", { agentId: "render", text: "x" })).rejects.toMatchObject({ code: "unknown_method" });
  });
});
