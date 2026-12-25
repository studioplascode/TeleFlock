import { describe, expect, test } from "bun:test";
import { finishedIn, isTimelineNotice } from "./timeline";

test("only the host's own notices get a row: one about an agent shows once, as its activity entry", () => {
  // herdr stopped, a test notification, "Closed 3 idle shells"
  expect(isTimelineNotice({ agentId: "" })).toBe(true);
  // "ana · continued on Sonnet 5.5" comes with the entry "Opus 5.5 refused (cyber); switched to Sonnet 5.5 and continued"
  expect(isTimelineNotice({ agentId: "term_1" })).toBe(false);
});

describe("finishedIn", () => {
  const at = (n: number, kind: "finished" | "asked" = "finished") => ({ kind, at: n });

  test("counts the turns that finished in the span", () => {
    expect(finishedIn([at(90), at(50), at(40, "asked"), at(30), at(5)], 20, 60, false)).toBe(2);
  });

  test("unknown while the loaded activity doesn't reach back to its start, unless there is no more", () => {
    expect(finishedIn([at(50), at(30)], 20, 60, false)).toBeNull();
    expect(finishedIn([], 20, 60, false)).toBeNull();
    expect(finishedIn([at(50), at(30)], 20, 60, true)).toBe(2);
  });
});
