import { describe, expect, test } from "bun:test";
import { goOn, leaveOff } from "./caret";

function field(value: string) {
  const f = {
    value,
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: "none" as "forward" | "backward" | "none",
    scrollTop: 0,
    setSelectionRange(start: number | null, end: number | null, direction?: "forward" | "backward" | "none") {
      f.selectionStart = start ?? 0;
      f.selectionEnd = end ?? 0;
      f.selectionDirection = direction ?? "none";
    },
  };
  return f;
}

describe("the caret of a note being written", () => {
  test("starts at the end, and is where it was when the card is drawn anew elsewhere", () => {
    const first = field("waiting for Tom");
    expect(goOn(1, first)).toBeNull();
    expect([first.selectionStart, first.selectionEnd]).toEqual([15, 15]);
    first.setSelectionRange(3, 7, "backward");
    first.scrollTop = 24;
    leaveOff(1, first, true);
    const next = field("waiting for Tom");
    expect(goOn(1, next)).toMatchObject({ ours: true });
    expect([next.selectionStart, next.selectionEnd, next.selectionDirection, next.scrollTop]).toEqual([3, 7, "backward", 24]);
  });

  test("stays inside a text that is shorter by now, and another note's starts at its own end", () => {
    const first = field("waiting for Tom");
    first.setSelectionRange(12, 15);
    leaveOff(2, first, false);
    const shorter = field("wait");
    expect(goOn(2, shorter)).toMatchObject({ ours: false });
    expect([shorter.selectionStart, shorter.selectionEnd]).toEqual([4, 4]);
    const other = field("merge now");
    expect(goOn(3, other)).toBeNull();
    expect(other.selectionStart).toBe(9);
  });
});
