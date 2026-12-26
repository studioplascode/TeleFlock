import { describe, expect, test } from "bun:test";
import { offsetFor, type Place } from "./scrollMemory";

/** Left at 2000 with `a`, `b` and `c` in sight, `a` cut by the top edge. */
const left: Place = {
  top: 2000,
  left: 0,
  rows: [
    { id: "a", y: -40 },
    { id: "b", y: 160 },
    { id: "c", y: 360 },
  ],
};
/** How far down each row stands now. */
const now = (rows: Record<string, number>) => (id: string) => rows[id];

describe("a list that opens again", () => {
  test("is where it was", () => {
    expect(offsetFor(left, now({ a: 1960, b: 2160, c: 2360 }))).toBe(2000);
  });

  test("shows the same rows when others came or went above them", () => {
    expect(offsetFor(left, now({ a: 2160, b: 2360, c: 2560 }))).toBe(2200);
    expect(offsetFor(left, now({ a: 1360, b: 1560, c: 1760 }))).toBe(1400);
  });

  test("closes up when a row in sight is gone (marked done in its session)", () => {
    expect(offsetFor(left, now({ b: 1960, c: 2160 }))).toBe(1800);
    expect(offsetFor(left, now({ a: 1960, c: 2160 }))).toBe(2000);
  });

  test("doesn't go along with the agent that was opened and works again at the top of the lane", () => {
    expect(offsetFor(left, now({ a: 2160, b: 0, c: 2360 }))).toBe(2000);
  });

  test("goes by the distance alone when none of its rows is there (another filter, a page without rows)", () => {
    expect(offsetFor(left, now({}))).toBe(2000);
    expect(offsetFor({ top: 1500, left: 0, rows: [] }, now({ a: 0 }))).toBe(1500);
  });
});
