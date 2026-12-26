import { describe, expect, test } from "bun:test";
import { lruMemo, MEMO_CHARS } from "./lru";

/** A memo that says how often it computed. */
function counted(max: number) {
  let runs = 0;
  const memo = lruMemo(max, (s) => ({ n: s.length, run: ++runs }));
  return { memo, runs: () => runs };
}

describe("lruMemo", () => {
  test("text that streams in doesn't stay in memory once per chunk", () => {
    const { memo, runs } = counted(10_000);
    // A tenth of the limit more per chunk: the first four versions are the limit already.
    const version = (n: number) => "x".repeat((MEMO_CHARS / 10) * n);
    for (let n = 1; n <= 8; n++) memo(version(n));
    expect(memo(version(8)).run).toBe(8);
    memo(version(3));
    expect(runs()).toBe(9);
  });

  test("a text longer than the limit is kept while it is the newest, and what was let go no longer counts", () => {
    const { memo, runs } = counted(200);
    const long = "y".repeat(MEMO_CHARS * 2);
    expect(memo(long)).toBe(memo(long));
    // Short ones after it: all of them stay, the long one goes.
    const short = Array.from({ length: 100 }, (_, i) => `row ${i}`);
    for (const s of short) memo(s);
    const before = runs();
    for (const s of short) memo(s);
    expect(runs()).toBe(before);
    memo(long);
    expect(runs()).toBe(before + 1);
  });
});
