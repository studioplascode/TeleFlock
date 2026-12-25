import { describe, expect, test } from "bun:test";
import { type BulkAgent, bulkActions, pickRangeTo, togglePicked } from "./selection";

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

describe("bulkActions", () => {
  const live = { link: "live" };
  const review: BulkAgent = { key: "review", column: "review", omp: live };
  const stopped: BulkAgent = { key: "stopped", column: "review", omp: { ...live, retryable: true } };
  const running: BulkAgent = { key: "running", column: "running", omp: { ...live, retryable: true } };
  const asking: BulkAgent = { key: "asking", column: "needs", needs: { kind: "question" }, omp: { ...live, retryable: true } };
  const done: BulkAgent = { key: "done", column: "done", omp: live };
  const rows = (agents: BulkAgent[], muted: string[] = [], notable: string[] = []) => bulkActions(agents, muted, 0, notable).map((a) => [a.label, a.keys]);

  test("each action takes its own agents and says how many inside the phrase", () => {
    expect(rows([review, running, asking, done, stopped])).toEqual([
      ["Mark 2 done", ["review", "stopped"]],
      ["Reopen 1", ["done"]],
      ["Resume 1", ["stopped"]],
      ["Stop 1", ["running"]],
      ["Mute 5", ["review", "running", "asking", "done", "stopped"]],
    ]);
  });

  test("no bulk action ends an agent that runs or waits on the user", () => {
    expect(rows([running, asking])).toEqual([
      ["Stop 1", ["running"]],
      ["Mute 2", ["running", "asking"]],
    ]);
  });

  test("one note for the agents whose hosts keep notes", () => {
    expect(rows([asking, done, review], [], ["asking", "review", "elsewhere"])).toContainEqual(["Note for 2", ["asking", "review"]]);
    expect(rows([asking, done]).flat()).not.toContain("Note for 2");
  });

  test("Unmute once every selected agent is muted", () => {
    expect(rows([review, done], ["review"]).at(-1)).toEqual(["Mute 2", ["review", "done"]]);
    expect(rows([review, done], ["review", "done"]).at(-1)).toEqual(["Unmute 2", ["review", "done"]]);
  });
});
