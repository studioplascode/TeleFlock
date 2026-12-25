import { describe, expect, test } from "bun:test";
import type { Agent, AwayPlanItem, AwayWindow, HostInfo } from "@/core/gen";
import { awayDigest, endedWindow, planDigest, planOutcome } from "./awayDigest";

test("awayDigest names what waits, and only what is known", () => {
  expect(awayDigest({ finished: 2, needsNow: 1, decided: 3, spent: 1.2 })).toEqual(["finished 2", "needs you 1", "decided 3 questions for you", "spent $1.20"]);
  expect(awayDigest({ finished: 0, needsNow: 1, decided: 1, spent: null })).toEqual(["finished 0", "needs you 1", "decided 1 question for you"]);
});

describe("the report on an Away window", () => {
  const HOUR = 3_600_000;
  const plan: AwayPlanItem[] = [{ kind: "prompt", agentId: "bo", label: "bo · its plan review", fixed: false }];
  const window: AwayWindow = { id: "w1", since: 0, until: 8 * HOUR, endedAt: 8 * HOUR, by: "Desk", plan };
  const info = (w: AwayWindow, more: Partial<HostInfo> = {}) => ({ away: { window: w }, ...more }) as HostInfo;
  const waits = (id: string, since: number, more: Partial<Agent> = {}) => ({ id, name: id, column: "needs", needs: { since }, ...more }) as Agent;

  test("only a window that is over, and lasted longer than a moment, has one", () => {
    expect(endedWindow(info(window))?.id).toBe("w1");
    expect(endedWindow(info({ ...window, endedAt: undefined }))).toBeUndefined();
    expect(endedWindow(info({ ...window, endedAt: 60_000 }))).toBeUndefined();
  });

  test("it counts what fell into the window, and who still waits since then", () => {
    const w = endedWindow(info(window));
    if (!w) throw new Error("no window");
    const decisions = [{ at: HOUR }, { at: 9 * HOUR }] as HostInfo["decisions"];
    const agents = [waits("bo", 2 * HOUR), waits("db", HOUR), waits("late", 9 * HOUR), waits("gone", HOUR, { parked: {} as Agent["parked"] })];
    const d = planDigest(planOutcome({ info: info(window, { decisions }), agents }, w, null), (at) => `${at / HOUR}:00`);
    // no "finished": the loaded activity doesn't reach back to the window's start
    expect(d.parts).toEqual(["away 0:00–8:00 as planned", "0 of 1 foreseen stall fixed before you left", "decided 1 for you", "1 still waits as foreseen (bo)", "1 stalled unforeseen (db)"]);
    expect(d.action).toBe("answer");
  });

  test("a quiet night leads nowhere in particular", () => {
    const w = endedWindow(info(window));
    if (!w) throw new Error("no window");
    expect(planDigest(planOutcome({ info: info(window), agents: [] }, w, 5), String)).toMatchObject({ status: "review", action: undefined });
  });
});
