import { describe, expect, test } from "bun:test";
import type { AgentView } from "@/core";
import type { AccountLimits, AutoAnswerCountdown, Automation } from "@/core/gen";
import { backWords, type Gap, gapWords, type Hours, hoursOf, type HoursHost, isQuiet, leadOf, linesOf, lineTime, ownWords, placeOf, textOf, ticksOf } from "./hours";

const MIN = 60_000;
/** On this computer's clock: the card tells the time in it. */
const NOW = new Date(2026, 9, 2, 14, 24).getTime();

function agent(name: string, p: Partial<AgentView> = {}, omp: Record<string, unknown> = {}): AgentView {
  return {
    key: `h::${name}`,
    hostId: "h",
    id: name,
    name,
    kind: "omp",
    column: "running",
    omp: { model: { provider: "anthropic", id: "claude-opus-5" }, sessionId: `s-${name}`, ...omp },
    ...p,
  } as AgentView;
}
/** Half done after `min` minutes: back in as many. */
const halfway = (min: number) => ({ progress: { pct: 50, at: NOW, since: NOW - min * MIN } });
/** `pct` done at that, but it should have been done half an hour ago. */
const past = (pct: number) => ({ progress: { pct, at: NOW - 30 * MIN - (100 - pct) * MIN, since: NOW - 30 * MIN - 100 * MIN } });
const asks = (name: string, countdown: Partial<AutoAnswerCountdown>) =>
  agent(name, { column: "needs", needs: { requestId: "r1" } as AgentView["needs"], autoAnswer: { countdown: { requestId: "r1", status: "counting", picks: ["SQLite"], ...countdown } } as AgentView["autoAnswer"] });
const stopped = (name: string, resumeIn: number, p: Partial<NonNullable<AgentView["autoResume"]>> = {}) =>
  agent(name, { column: "review", autoResume: { status: "waiting", kind: "usageLimit", reason: "", provider: "anthropic", resumeAt: NOW + resumeIn, basis: "window", since: NOW, attempts: 0, root: true, subagentIds: [], ...p } as AgentView["autoResume"] });

/** One account whose 5-hour window is at `used`, 20 % an hour more, and resets in `resetIn`. */
const limits = (used: number, resetIn: number): AccountLimits => ({
  fetchedAt: NOW,
  sessions: [],
  accounts: [
    {
      key: "anthropic|email:me",
      provider: "anthropic",
      label: "me",
      fetchedAt: NOW,
      notes: [],
      disabled: false,
      windows: [
        {
          id: "anthropic:5h",
          label: "Claude 5 Hour",
          window: "5 Hour",
          durationMs: 5 * 60 * MIN,
          resetsAt: NOW + resetIn,
          used,
          status: "ok",
          unit: "percent",
          notes: [],
          samples: [
            { at: NOW - 30 * MIN, used: used - 0.1 },
            { at: NOW - 10 * MIN, used: used - 0.04 },
            { at: NOW, used },
          ],
        },
      ],
    },
  ],
});
const automation = (name: string, inMs: number) => ({ id: name, name, nextRunAt: NOW + inMs }) as Automation;
const host = (agents: AgentView[], p: Partial<HoursHost> = {}): HoursHost => ({ hostId: "h", agents, ...p });
const lead = (h: Hours) => textOf(leadOf(h, NOW));
const list = (h: Hours) => linesOf(h, NOW).map((l) => `${lineTime(l, NOW)} ${textOf(l)}`);

describe("who is back when", () => {
  test("soonest first by each one's own estimate, then those past theirs, then those that say nothing", () => {
    const h = hoursOf(
      [
        host([
          agent("migration", {}, halfway(60)),
          agent("ci", {}, halfway(24)),
          agent("no-estimate"),
          // a minute in: too early to tell
          agent("just-started", {}, { progress: { pct: 2, at: NOW, since: NOW - 30_000 } }),
          agent("over", {}, past(50)),
          agent("nearly", {}, past(85)),
        ]),
      ],
      NOW,
    );
    expect(h.backs.map((b) => `${b.name}: ${backWords(b)}`)).toEqual(["ci: ~14:48", "migration: ~15:24", "nearly: past its estimate · 85%", "over: past its estimate · 50%", "just-started: no estimate yet", "no-estimate: no estimate yet"]);
    expect(lead(h)).toBe("First back: ci, around 14:48");
    expect(list(h)).toEqual(["~15:24 migration finishes", "late nearly, 85% done", "late over, 50% done"]);
  });

  test("an estimate that has just passed is any minute now", () => {
    const h = hoursOf([host([agent("ci", {}, { progress: { pct: 50, at: NOW - 21 * MIN, since: NOW - 41 * MIN } })])], NOW);
    expect(h.backs).toMatchObject([{ name: "ci", state: "due" }]);
    expect(lead(h)).toBe("First back: ci, any minute now");
  });

  test("agents past their estimates come before one that needs hours, and none of them is told as the first back", () => {
    const long = agent("long", {}, { progress: { pct: 10, at: NOW, since: NOW - 60 * MIN } });
    const h = hoursOf([host([long, agent("a", {}, past(70)), agent("b", {}, past(55))])], NOW);
    expect(h.backs.map((b) => b.name)).toEqual(["a", "b", "long"]);
    expect(lead(h)).toBe("2 agents are past their estimates");
    expect(list(h)).toEqual(["late a, 70% done", "late b, 55% done"]);
    // Alone it is the first line itself.
    const one = hoursOf([host([agent("a", {}, past(70))])], NOW);
    expect([lead(one), list(one)]).toEqual(["a is past its estimate", []]);
    // What happens at a time comes first.
    const own = hoursOf([host([agent("a", {}, past(70)), asks("push", { deadline: NOW + 12 * MIN })])], NOW);
    expect([lead(own), list(own)]).toEqual(["Next: push auto-picks its ★, at 14:36", ["late a, 70% done"]]);
  });

  test("beyond two hours the bar runs to the edge, and the list leaves it out", () => {
    const h = hoursOf([host([agent("a", {}, halfway(20)), agent("long", {}, { progress: { pct: 10, at: NOW, since: NOW - 30 * MIN } })])], NOW);
    expect(h.backs.map((b) => placeOf(b.at, NOW))).toEqual([1 / 6, 1]);
    expect(list(h)).toEqual([]);
  });

  test("no agent says how long, nothing is left out", () => {
    expect(lead(hoursOf([host([agent("a")])], NOW))).toBe("a is at work, no estimate");
    expect(lead(hoursOf([host([agent("a"), agent("b")])], NOW))).toBe("2 agents at work, no estimate");
  });
});

describe("limits", () => {
  test("two hosts on one provider: one gap, with the agents of both", () => {
    const l = limits(0.9, 95 * MIN);
    const h = hoursOf([host([agent("a"), agent("b")], { limits: l }), host([agent("c", { key: "g::c", hostId: "g" })], { hostId: "g", limits: l })], NOW);
    // 10 % left, and 4 % went in the last ten minutes
    expect(h.gaps).toEqual([{ provider: "anthropic", name: "Claude", window: "5h", agents: 3, outAt: NOW + 25 * MIN, backAt: NOW + 95 * MIN }]);
    expect(gapWords(h.gaps[0] as Gap, NOW)).toBe("empty ~14:49 to 15:59 · 3 agents wait");
    expect(list(h)).toEqual(["~14:49 Claude runs out, 3 agents wait", "15:59 Claude is back"]);
  });

  test("a window that resets first, or runs out after the two hours, is no gap; its reset is what comes next", () => {
    expect(hoursOf([host([agent("a")], { limits: limits(0.9, 20 * MIN) })], NOW).gaps).toEqual([]);
    const h = hoursOf([host([agent("a")], { limits: limits(0.3, 200 * MIN) })], NOW);
    expect(h.gaps).toEqual([]);
    expect(h.next.reset).toEqual({ name: "Claude 5h", at: NOW + 200 * MIN });
  });

  test("agents a limit already stopped tell of it without any reading: from now until the first resumes", () => {
    const h = hoursOf([host([agent("ci", {}, halfway(20)), stopped("audit", 94 * MIN), stopped("sync", 95 * MIN)])], NOW);
    expect(h.gaps).toEqual([{ provider: "anthropic", name: "Claude", outAt: NOW, agents: 2, backAt: NOW + 94 * MIN }]);
    expect(gapWords(h.gaps[0] as Gap, NOW)).toBe("empty to 15:58 · 2 agents wait");
    // the list says it once: the limit is back and they go on with it
    expect(list(h)).toEqual(["now Claude is empty, 2 agents wait", "15:58 Claude is back, audit and sync resume"]);
  });

  test("a week's window comes back on another day; a return nobody knows is none", () => {
    const h = hoursOf([host([stopped("audit", 70 * 60 * MIN)])], NOW);
    expect(gapWords(h.gaps[0] as Gap, NOW)).toMatch(/^empty to \S+ 12:24 · 1 agent waits$/);
    expect(lead(h)).toMatch(/^Claude is empty, back \S+ 12:24$/);
    expect(list(h)).toEqual(["now Claude is empty, 1 agent waits"]);
    // the agent looks at the usage again then: no reset
    const guess = hoursOf([host([stopped("audit", 60 * MIN, { basis: "backoff" })])], NOW);
    expect(gapWords(guess.gaps[0] as Gap, NOW)).toBe("empty · 1 agent waits");
    expect(lead(guess)).toBe("Next: audit resumes, around 15:24");
  });
});

describe("what goes on without the user", () => {
  const h = hoursOf(
    [
      host(
        [
          asks("push", { deadline: NOW + 12 * MIN }),
          asks("plan", { deadline: NOW + 30 * MIN, decline: true }),
          asks("again", { deadline: NOW + 40 * MIN, earlier: true }),
          // stands while an app is connected, or was stopped: nobody knows when
          asks("stands", { status: "waitingForNoApp" }),
          // answered since: its countdown is another request's
          agent("answered", { ...asks("answered", { deadline: NOW + 9 * MIN, requestId: "r0" }) }),
          asks("tonight", { deadline: NOW + 200 * MIN }),
          stopped("audit", 94 * MIN, { provider: undefined, basis: "backoff" }),
          agent("byHand", { column: "review", autoResume: { status: "manual", kind: "usageLimit" } as AgentView["autoResume"] }),
          agent("quota", {}, { retry: { retryAt: NOW + 20 * MIN } }),
        ],
        { automations: [automation("Nightly audit", 100 * MIN), automation("Standup", 18 * 60 * MIN), { id: "off", name: "Off" } as Automation] },
      ),
    ],
    NOW,
  );

  test("its answers, resumes, retries and automations within the two hours, each at its time", () => {
    expect(h.own.map((o) => `${lineTime(o, NOW)} ${textOf(ownWords(o))}`)).toEqual([
      "14:36 push auto-picks its ★",
      "14:44 quota tries again",
      "14:54 plan's request is declined",
      "15:04 again gets your earlier answer",
      "~15:58 audit resumes",
      "16:04 Nightly audit starts",
    ]);
    expect(lead(h)).toBe("Next: push auto-picks its ★, at 14:36");
    expect(list(h)).toHaveLength(5);
    expect(h.next.automation).toMatchObject({ name: "Nightly audit", at: NOW + 100 * MIN });
  });

  test("quiet: nothing in the two hours, what comes after them", () => {
    const quiet = hoursOf([host([agent("parked", { column: "review" })], { automations: [automation("Standup", 18 * 60 * MIN)] })], NOW);
    expect(isQuiet(quiet)).toBe(true);
    expect(lead(quiet)).toBe("Quiet");
    expect(quiet.next.automation?.name).toBe("Standup");
    expect(isQuiet(h)).toBe(false);
    expect(isQuiet(hoursOf([host([agent("a")])], NOW))).toBe(false);
  });
});

test("the axis: the half hours of this device's clock", () => {
  const at = (h: number, m: number) => new Date(2026, 9, 2, h, m).getTime();
  expect(ticksOf(NOW)).toEqual([at(14, 30), at(15, 0), at(15, 30), at(16, 0)]);
  expect(ticksOf(at(14, 30))).toEqual([at(15, 0), at(15, 30), at(16, 0), at(16, 30)]);
});
