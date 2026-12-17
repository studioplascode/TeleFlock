import { describe, expect, test } from "bun:test";
import { pickRangeTo, togglePicked } from "./selection";

const order = ["a", "b", "c", "d", "e"];

describe("togglePicked", () => {
  test("adds a row and anchors on it", () => {
    expect(togglePicked({ picked: ["a"], anchor: "a" }, "c")).toEqual({ picked: ["a", "c"], anchor: "c" });
  });
  test("removes a selected row but still anchors on it", () => {
    expect(togglePicked({ picked: ["a", "c"], anchor: "c" }, "a")).toEqual({ picked: ["c"], anchor: "a" });
  });
});

describe("pickRangeTo", () => {
  test("replaces the selection with the anchor..row range, whichever direction", () => {
    expect(pickRangeTo({ picked: ["a"], anchor: "b" }, "d", order, false)).toEqual({ picked: ["b", "c", "d"], anchor: "b" });
    expect(pickRangeTo({ picked: [], anchor: "d" }, "b", order, false)).toEqual({ picked: ["b", "c", "d"], anchor: "d" });
  });
  test("additive keeps the earlier picks first and does not duplicate", () => {
    expect(pickRangeTo({ picked: ["e", "c"], anchor: "b" }, "d", order, true)).toEqual({ picked: ["e", "c", "b", "d"], anchor: "b" });
  });
  test("without a usable anchor it selects just the row and anchors on it", () => {
    expect(pickRangeTo({ picked: ["a"], anchor: null }, "c", order, false)).toEqual({ picked: ["c"], anchor: "c" });
    expect(pickRangeTo({ picked: ["a"], anchor: "gone" }, "c", order, true)).toEqual({ picked: ["a", "c"], anchor: "c" });
    expect(pickRangeTo({ picked: ["c"], anchor: null }, "c", order, true)).toEqual({ picked: ["c"], anchor: "c" });
  });
  test("a row outside the visible order never joins a range", () => {
    expect(pickRangeTo({ picked: [], anchor: "a" }, "zzz", order, false)).toEqual({ picked: ["zzz"], anchor: "zzz" });
  });
});
