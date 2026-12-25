import { describe, expect, test } from "bun:test";
import { noteFound, noteLength, noteLine, tidyNote } from "./notes";

const note = (text: string) => ({ text, at: 1, by: "Desk" });

describe("notes on agents", () => {
  test("a text is kept as the host keeps it", () => {
    expect(tidyNote("  merge after\r\nFriday\tat 9\u0007\n\n")).toBe("merge after\nFriday at 9");
    expect(tidyNote(" \n ")).toBe("");
    // Characters, as the host counts them: an emoji is one, not two.
    expect(noteLength("ok 👍")).toBe(4);
  });

  test("search finds a note by all its words, never by scattered letters", () => {
    const n = note("Waiting for Tom's\nanswer");
    expect(noteFound(n, "tom ANSWER")).toBe(true);
    expect(noteFound(n, "wfta")).toBe(false);
    expect(noteFound(n, " ")).toBe(false);
    expect(noteFound(undefined, "tom")).toBe(false);
  });

  test("a long note is cut to one line", () => {
    expect(noteLine(note("one\ntwo"))).toBe("one two");
    expect(noteLine(note("merge after Friday"), 12)).toBe("merge after…");
  });
});
