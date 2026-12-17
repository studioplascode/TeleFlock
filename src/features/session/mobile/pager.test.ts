import { describe, expect, test } from "bun:test";
import { dotsFor, pagerWindow } from "./pager";

const keys = Array.from({ length: 15 }, (_, i) => `forge::a${i}`);

describe("pager dots", () => {
  test("a phone's row holds whole 32 px dots, at least three, never more than twelve", () => {
    expect(dotsFor(344)).toBe(10);
    expect(dotsFor(396)).toBe(12);
    expect(dotsFor(1000)).toBe(12);
    expect(dotsFor(40)).toBe(3);
  });

  test("all agents get a dot when they fit", () => {
    expect(pagerWindow(keys.slice(0, 5), "forge::a4", 10)).toEqual({ keys: keys.slice(0, 5), before: false, after: false });
  });

  test("the open agent keeps its dot wherever it is in the list", () => {
    for (const k of keys) {
      const w = pagerWindow(keys, k, 10);
      expect(w.keys).toHaveLength(10);
      expect(w.keys).toContain(k);
    }
  });

  test("the window centres on the open agent and says which sides go on", () => {
    expect(pagerWindow(keys, "forge::a0", 5)).toEqual({ keys: keys.slice(0, 5), before: false, after: true });
    expect(pagerWindow(keys, "forge::a7", 5)).toEqual({ keys: keys.slice(5, 10), before: true, after: true });
    expect(pagerWindow(keys, "forge::a14", 5)).toEqual({ keys: keys.slice(10, 15), before: true, after: false });
  });
});
