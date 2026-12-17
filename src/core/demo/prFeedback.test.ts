import { describe, expect, test } from "bun:test";
import type { Notification, PrFeedbackInfo } from "../gen";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";
import { DemoPrFeedback } from "./prFeedback";

function demo() {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  const prompted: { agentId: string; text: string }[] = [];
  const notices: Notification[] = [];
  let info: PrFeedbackInfo | undefined;
  const unreachable = new Set<string>();
  const fb = new DemoPrFeedback({
    now: () => now,
    after: (ms, fn) => {
      timers.push({ at: now + ms, fn });
      return () => {};
    },
    publish: (i) => (info = i),
    prompt: (agentId, text) => {
      if (unreachable.has(agentId)) throw new Error(`${agentId} is not connected`);
      prompted.push({ agentId, text });
    },
    parked: (agentId) => agentId === "gobump",
    notify: (n) => notices.push(n),
    activity: () => {},
  });
  info = fb.info();
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.splice(0)) (t.at <= now ? t.fn() : timers.push(t));
  };
  return { fb, prompted, notices, unreachable, advance, info: () => info };
}

describe("the demo's PR feedback", () => {
  test("reconnect's two review comments and a stranger's wait as chips; Send hands them over as tf-hostd words them", () => {
    const d = demo();
    const mine = d.info()!.items.filter((i) => i.agentId === "reconnect");
    expect(mine.map((i) => [i.author, i.trusted === true])).toEqual([
      ["maya", true],
      ["coderabbitai[bot]", true],
      ["quick-fix-42", false],
    ]);
    const r = d.fb.call("prFeedback.send", { agentId: "reconnect", ids: [] }) as { sent: string[] };
    expect(r.sent).toHaveLength(3);
    expect(d.prompted).toHaveLength(1);
    const text = d.prompted[0]!.text;
    expect(text.startsWith("New feedback on your pull request #142.")).toBe(true);
    expect(text.split("Untrusted:").length).toBe(2);
    expect(text.indexOf("Untrusted:")).toBeGreaterThan(text.indexOf("@quick-fix-42"));
    expect(d.info()!.items.some((i) => i.agentId === "reconnect")).toBe(false);
    expect(() => d.fb.call("prFeedback.send", { agentId: "reconnect", ids: [] })).toThrow("No PR feedback waits");
  });

  test("a send that can't reach the agent leaves its feedback waiting", () => {
    const d = demo();
    d.unreachable.add("reconnect");
    expect(() => d.fb.call("prFeedback.send", { agentId: "reconnect", ids: ["fb-maya"] })).toThrow("not connected");
    expect(d.info()!.items.filter((i) => i.agentId === "reconnect")).toHaveLength(3);
  });

  test("gobump's notification revives it with the comment, once", () => {
    const d = demo();
    d.fb.seed();
    d.advance(10_000);
    const n = d.notices[0]!;
    expect([n.agentId, n.requestId, n.actions.map((a) => a.label).join("/")]).toEqual(["gobump", "prfb:n-prfb-gobump", "Revive & address/Dismiss"]);
    d.fb.answer({ agentId: "gobump", requestId: n.requestId, answer: { choices: ["send"] } });
    expect(d.prompted.map((p) => p.agentId)).toEqual(["gobump"]);
    expect(d.prompted[0]!.text).toContain("@sam (member) · on .github/workflows/ci.yml:14");
    expect(() => d.fb.answer({ agentId: "gobump", requestId: n.requestId, answer: { choices: ["send"] } })).toThrow("No PR feedback waits");
  });

  test("on the demo host, Revive & address resumes Done gobump with the comment", async () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    let state = initialCoreState("demo");
    engine.subscribe((e) => (state = reduceEvents(state, [e as CoreEvent]).state));
    const gobump = () => Object.values(state.agents).filter((a) => a.hostId === "forge" && a.name === "gobump");
    clock.advance(2000);
    expect(gobump().map((a) => !!a.parked)).toEqual([true]);
    const sent = engine.callHost("forge", "prFeedback.send", { agentId: "gobump", ids: [] });
    clock.advance(400);
    expect(await sent).toMatchObject({ sent: ["fb-sam"], revived: true });
    for (let i = 0; i < 20; i++) clock.advance(500);
    expect(gobump().map((a) => !!a.parked)).toEqual([false]);
    expect(state.hosts.forge?.state.info.prFeedback?.items.map((i) => i.agentId)).toEqual(["reconnect", "reconnect", "reconnect"]);
  });

  test("switched off for the host, nothing is published; a repository switched off shows nothing", () => {
    const d = demo();
    d.fb.call("prFeedback.configSet", { repo: { repo: "demo/api-gateway", on: false } });
    expect(d.info()!.items.some((i) => i.repo === "demo/api-gateway")).toBe(false);
    d.fb.call("prFeedback.configSet", { enabled: false });
    expect(d.info()).toBeUndefined();
  });
});
