import { describe, expect, test } from "bun:test";
import { planDigest } from "@/features/activity/awayDigest";
import { awaySecs, defaultUntil, planFor, quietOffer } from "./away";
import type { Stall } from "./forecast";

const at = (h: number, m = 0, day = 16) => new Date(2026, 11, day, h, m).getTime();

describe("where the night ends", () => {
  test("the end of quiet hours (else 07:00), the next time the clock reads it; 1 min to 24 h", () => {
    expect(defaultUntil("06:30", at(23, 10))).toBe(at(6, 30, 17));
    expect(defaultUntil(undefined, at(5))).toBe(at(7));
    expect(awaySecs(at(7, 0, 17), at(23, 10))).toBe(7 * 3600 + 50 * 60);
    expect(awaySecs(at(23, 10), at(23, 10))).toBe(60);
  });

  test("offered once quiet hours start, in their first two hours, past midnight too", () => {
    expect(quietOffer("22:00", "07:00", at(22, 5))).toBe(at(22));
    expect(quietOffer("23:30", "07:00", at(0, 40, 17))).toBe(at(23, 30));
    expect(quietOffer("22:00", "07:00", at(3))).toBeNull();
    expect(quietOffer("22:00", "07:00", at(21, 59))).toBeNull();
    expect(quietOffer(undefined, undefined, at(22, 5))).toBeNull();
  });
});

test("each host's plan names its stalls and which were fixed; the morning digest reports against it", () => {
  const shown: Stall[] = [
    { kind: "prompt", id: "p1", hostId: "forge", agentKey: "forge::ana", agent: "ana", request: "its plan review", fate: "waits", why: "x", answerable: true },
    { kind: "prompt", id: "p2", hostId: "forge", agentKey: "forge::bo", agent: "bo", request: "its plan review", fate: "waits", why: "x", answerable: true },
    { kind: "limit", id: "l", provider: "anthropic", name: "Claude", window: "5 hours", outAt: 0, agentKeys: ["forge::bo", "lab::cy"], hostIds: ["forge", "lab"] },
    { kind: "power", id: "pw", hostId: "lab", host: "lab", agentKeys: [], saver: false },
  ];
  const plan = planFor("forge", shown, new Set(["p1"]), { agents: 3, answered: 2 });
  expect(plan.map((i) => [i.kind, i.agentId, i.fixed])).toEqual([
    ["prompt", "ana", true],
    ["prompt", "bo", false],
    ["limit", undefined, false],
    ["ask", undefined, true],
  ]);
  const d = planDigest(
    { since: at(23, 10), until: at(7, 0, 17), endedAt: at(7, 0, 17), plan, finished: 5, decided: 2, declined: 1, waiting: [{ name: "bo", foreseen: true }, { name: "db", foreseen: false }], spent: null },
    (t) => new Date(t).toTimeString().slice(0, 5),
  );
  expect(d.parts).toEqual([
    "away 23:10–07:00 as planned",
    "1 of 3 foreseen stalls fixed before you left",
    "asked 3 agents for decisions; answered 2 in advance",
    "decided 2 for you",
    "declined 1",
    "finished 5",
    "1 still waits as foreseen (bo)",
    "1 stalled unforeseen (db)",
  ]);
  expect(d).toMatchObject({ status: "needs-you", action: "answer" });
});
