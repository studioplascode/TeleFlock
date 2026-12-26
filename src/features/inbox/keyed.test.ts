import { describe, expect, test } from "bun:test";
import { keyedQuestion } from "./keyed";

const keys = ["a", "b", "c", "d"];
const at = (over: { focused?: string; selected?: string; seen?: string[] }) => ({ focused: over.focused ?? null, selected: over.selected ?? null, seen: new Set(over.seen ?? []) });

describe("the Inbox question the number keys answer", () => {
  test("is the top one on screen, and none once its answers are scrolled away", () => {
    expect(keyedQuestion(keys, at({ seen: ["a", "b"] }))).toBe("a");
    expect(keyedQuestion(keys, at({ seen: ["c", "b"] }))).toBe("b");
    expect(keyedQuestion(keys, at({}))).toBeUndefined();
  });

  test("is the one J / K went to while it is on screen, else one that is", () => {
    expect(keyedQuestion(keys, at({ selected: "b", seen: ["a", "b"] }))).toBe("b");
    expect(keyedQuestion(keys, at({ selected: "b", seen: ["c"] }))).toBe("c");
  });

  test("is the one with the focus in it: a digit never answers another card than the one worked in, nor that one out of sight", () => {
    expect(keyedQuestion(keys, at({ focused: "b", selected: "a", seen: ["a", "b"] }))).toBe("b");
    expect(keyedQuestion(keys, at({ focused: "d", selected: "b", seen: ["a", "b"] }))).toBeUndefined();
  });

  test("moves on once its question is answered", () => {
    expect(keyedQuestion(["b", "c"], at({ focused: "a", selected: "a", seen: ["a", "b"] }))).toBe("b");
  });
});
