import { describe, expect, test } from "bun:test";
import { FIT_START, type FitState, fitStep } from "./fit";

/** Settles a row as its hook does after a render: measure, step, re-render, until nothing changes. */
function settle(state: FitState, room: number, needAt: (step: number) => number, last: number): FitState {
  for (let i = 0; i < 20; i++) {
    const next = fitStep(state, room, needAt(state.step), last);
    if (next === state) return state;
    state = next;
  }
  throw new Error("the row never settled");
}

// what a row takes at each step: everything, shorter context, fewer tools, the fewest
const widths = [300, 260, 200, 150];
const need = (s: number) => widths[s] as number;

describe("fitStep", () => {
  test("a row that fits stays whole", () => {
    expect(settle(FIT_START, 320, need, 3).step).toBe(0);
  });

  test("steps back only as far as it must", () => {
    expect(settle(FIT_START, 290, need, 3).step).toBe(1);
    expect(settle(FIT_START, 210, need, 3).step).toBe(2);
    expect(settle(FIT_START, 100, need, 3).step).toBe(3);
  });

  test("comes forward again once the room holds what the wider step took, and not before", () => {
    const narrow = settle(FIT_START, 210, need, 3);
    expect(narrow.step).toBe(2);
    // a little more room than the current step takes, less than the wider one took
    expect(settle(narrow, 250, need, 3).step).toBe(2);
    expect(settle(narrow, 260, need, 3).step).toBe(1);
    expect(settle(narrow, 400, need, 3).step).toBe(0);
  });

  test("a wider step that grew while hidden (text zoomed up) is tried once and dropped again", () => {
    const narrow = settle(FIT_START, 280, need, 3);
    expect(narrow.step).toBe(1);
    // the room reaches what step 0 took then; step 0 now takes more, so the row goes back to step 1
    const grown = (s: number) => (s === 0 ? 340 : need(s));
    const after = settle(narrow, 300, grown, 3);
    expect(after.step).toBe(1);
    expect(after.needs[1]).toBe(340);
  });

  test("subpixel differences never flip it", () => {
    expect(settle(FIT_START, 299.6, need, 3).step).toBe(0);
  });

  test("a row with fewer steps than before (a tool went away) clamps to its last", () => {
    expect(fitStep({ step: 3, needs: [] }, 100, 150, 1).step).toBe(1);
  });
});
