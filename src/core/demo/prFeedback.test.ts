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
  test("reconnect's two review comments, a stranger's and yours on issue #96 wait as chips; Send hands them over as tf-hostd words them", () => {
    const d = demo();
    const mine = d.info()!.items.filter((i) => i.agentId === "reconnect");
    expect(mine.map((i) => `${i.author}:${i.trusted === true}`).sort()).toEqual(["coderabbitai[bot]:true", "demo:true", "maya:true", "quick-fix-42:false"]);
    const r = d.fb.call("prFeedback.send", { agentId: "reconnect", ids: [] }) as { sent: string[] };
    expect(r.sent).toHaveLength(4);
    expect(d.prompted).toHaveLength(1);
    const text = d.prompted[0]!.text;
    expect(text.startsWith("New feedback on your pull request #142")).toBe(true);
    expect(text).toContain("#96");
    expect(text.split("Untrusted:").length).toBe(2);
    expect(text.indexOf("Untrusted:")).toBeGreaterThan(text.indexOf("@quick-fix-42"));
    expect(d.info()!.items.some((i) => i.agentId === "reconnect")).toBe(false);
    expect(() => d.fb.call("prFeedback.send", { agentId: "reconnect", ids: [] })).toThrow("No feedback waits");
  });

  test("Full text reads the message Send would send, sends nothing, and says what was taken out", () => {
    const d = demo();
    const r = d.fb.call("prFeedback.send", { agentId: "reconnect", ids: ["fb-rabbit"], dryRun: true }) as { text: string; sent: string[] };
    expect(r.sent).toEqual([]);
    expect(r.text).toContain("Hidden text (invisible characters, HTML and Markdown comments) was taken out of it");
    expect(r.text).toContain("> **Actionable comments posted: 1**");
    expect(d.prompted).toHaveLength(0);
    expect(d.info()!.items.some((i) => i.id === "fb-rabbit")).toBe(true);
  });

  test("a send that can't reach the agent leaves its feedback waiting", () => {
    const d = demo();
    d.unreachable.add("reconnect");
    expect(() => d.fb.call("prFeedback.send", { agentId: "reconnect", ids: ["fb-maya"] })).toThrow("not connected");
    expect(d.info()!.items.filter((i) => i.agentId === "reconnect")).toHaveLength(4);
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
    expect(() => d.fb.answer({ agentId: "gobump", requestId: n.requestId, answer: { choices: ["send"] } })).toThrow("No feedback waits");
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
    expect(state.hosts.forge?.state.info.prFeedback?.items.some((i) => i.agentId === "gobump")).toBe(false);
  });

  test("kanban, dispatched from issue #412, has your comment there and an outsider's: one goes as is, the other marked untrusted", () => {
    const d = demo();
    const mine = d.info()!.items.filter((i) => i.agentId === "kanban");
    expect(mine.map((i) => [i.author, i.issue, i.number, i.mine === true, i.trusted === true])).toEqual([
      ["demo", true, 412, true, true],
      ["lanefan99", true, 412, false, false],
    ]);
    expect(d.info()!.pulls.find((p) => p.agentId === "kanban")).toMatchObject({ number: 412, issue: true });
    d.fb.call("prFeedback.send", { agentId: "kanban", ids: [] });
    const text = d.prompted[0]!.text;
    expect(text.startsWith("New comments on issue #412, the issue you were started from.")).toBe(true);
    expect(text).toContain('<issue-comments repo="demo/teleflock" issue="412"');
    expect(text).toContain("@demo, written with the gh account this host uses (the user, or an agent using that account) · comment");
    expect(text).not.toContain("the user's own");
    expect(text.split("Untrusted:").length).toBe(2);
    expect(text.indexOf("Untrusted:")).toBeGreaterThan(text.indexOf("@lanefan99"));
  });

  test("on the demo host, Revive & send brings Done docs back with the comment left on its issue #133", async () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    let state = initialCoreState("demo");
    engine.subscribe((e) => (state = reduceEvents(state, [e as CoreEvent]).state));
    const docs = () => Object.values(state.agents).find((a) => a.hostId === "forge" && a.name === "docs");
    clock.advance(2000);
    expect(docs()?.archived).toBe(true);
    const sent = engine.callHost("forge", "prFeedback.send", { agentId: "docs", ids: [] });
    clock.advance(400);
    expect(await sent).toMatchObject({ text: expect.stringContaining('<issue-comments repo="demo/teleflock" issue="133"') });
    for (let i = 0; i < 20; i++) clock.advance(500);
    expect(docs()?.archived).toBe(false);
    expect(state.hosts.forge?.state.info.prFeedback?.items.some((i) => i.agentId === "docs")).toBe(false);
  });

  test("reconnect, started from issue #96, has feedback on its pull request #142 and your comment on the issue, each with its thread", () => {
    const info = demo().info()!;
    const where = info.items.filter((i) => i.agentId === "reconnect").map((i) => (i.issue ? `issue #${i.number}` : `#${i.number}`));
    expect(new Set(where)).toEqual(new Set(["#142", "issue #96"]));
    expect(info.pulls.filter((p) => p.agentId === "reconnect").map((p) => [p.number, p.issue === true])).toEqual([
      [142, false],
      [96, true],
    ]);
  });

  test("switched off for issue comments, the repository's pull request feedback stays", () => {
    const d = demo();
    d.fb.call("prFeedback.configSet", { repo: { repo: "demo/teleflock", issues: false } });
    expect(d.info()!.items.some((i) => i.issue)).toBe(false);
    expect(d.info()!.items.some((i) => i.agentId === "reconnect")).toBe(true);
  });

  test("switched off for the host, nothing is published; a repository switched off shows nothing", () => {
    const d = demo();
    d.fb.call("prFeedback.configSet", { repo: { repo: "demo/api-gateway", on: false } });
    expect(d.info()!.items.some((i) => i.repo === "demo/api-gateway")).toBe(false);
    d.fb.call("prFeedback.configSet", { enabled: false });
    expect(d.info()).toBeUndefined();
  });
});
