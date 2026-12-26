import { describe, expect, test } from "bun:test";
import { holdCard } from "./held";
import type { LaneKeys } from "./Kanban";

const lanes = (over: Partial<LaneKeys>): LaneKeys => ({ needs: [], running: [], review: [], done: [], ...over });

describe("a card whose note is being written", () => {
  test("stays in its lane at its place when its agent moves on", () => {
    const was = lanes({ needs: ["q"], running: ["a", "me", "b"], review: ["r"] });
    const now = lanes({ needs: ["q"], running: ["a", "b"], review: ["me", "r"] });
    expect(holdCard(was, now, "me")).toEqual(lanes({ needs: ["q"], running: ["a", "me", "b"], review: ["r"] }));
  });

  test("keeps what is above it: a newcomer and a re-sorted card go below, a card that left is gone", () => {
    const was = lanes({ review: ["x", "y", "me", "z"] });
    // The newest first: "new" just finished, y was asked something else and finished again, x is done.
    const now = lanes({ review: ["y", "new", "me", "z"], done: ["x"] });
    expect(holdCard(was, now, "me")).toEqual(lanes({ review: ["y", "me", "new", "z"], done: ["x"] }));
  });

  test("stays while the board's filter no longer finds it, and goes where it belongs once nobody holds it", () => {
    const was = lanes({ running: ["a", "me"] });
    expect(holdCard(was, lanes({ running: ["a"] }), "me").running).toEqual(["a", "me"]);
    const now = lanes({ done: ["me"] });
    // It wasn't drawn here: nothing to hold.
    expect(holdCard(lanes({ running: ["a"] }), now, "me")).toEqual(now);
  });
});
