import { describe, expect, test } from "bun:test";
import { contextHint, contextLabel, contextPct, formatContextPct, readContext } from "./context";

const ctx = (tokens: number, window: number, pct = window > 0 ? (tokens / window) * 100 : 0) => ({ tokens, window, pct });

describe("context reading", () => {
  test("below the window it is a percentage", () => {
    expect(readContext(ctx(68_000, 272_000))).toEqual({ kind: "within", tokens: 68_000, window: 272_000, pct: 25 });
    expect(contextPct(ctx(68_000, 272_000))).toBe(25);
    expect(contextLabel(ctx(68_000, 272_000))).toBe("25%");
    expect(contextHint(ctx(68_000, 272_000), { whose: "this subagent's own" })).toBe("Context 25% full: 68K of 272K tokens in this subagent's own context window.");
  });

  test("exactly at the window is 100 %, not over", () => {
    expect(readContext(ctx(272_000, 272_000)).kind).toBe("within");
    expect(contextPct(ctx(272_000, 272_000))).toBe(100);
    expect(contextLabel(ctx(272_000, 272_000))).toBe("100%");
  });

  test("above the window there is no percentage, only the token count and an explanation", () => {
    const over = ctx(376_242, 272_000, 138.3);
    expect(readContext(over)).toEqual({ kind: "over", tokens: 376_242, window: 272_000 });
    expect(contextPct(over)).toBeUndefined();
    expect(contextLabel(over)).toBe("376K");
    expect(contextHint(over, { model: "gpt-6-luna" })).toBe(
      "376K tokens in context. omp lists gpt-6-luna's window as 272K, but the model is using more, so the window omp knows is too small; no percentage shown.",
    );
    expect(contextHint(over)).toContain("omp lists this model's window as 272K");
  });

  test("a share above 100 % from omp is over even when the token count looks equal", () => {
    expect(readContext(ctx(272_000, 272_000, 100.4)).kind).toBe("over");
  });

  test("an unknown window shows the tokens, never a percentage", () => {
    const unknown = ctx(12_400, 0, 0);
    expect(readContext(unknown)).toEqual({ kind: "noWindow", tokens: 12_400 });
    expect(contextPct(unknown)).toBeUndefined();
    expect(contextLabel(unknown)).toBe("12K");
    expect(contextHint(unknown, { whose: "this subagent's" })).toBe("12K tokens in this subagent's context (omp does not know its window size).");
  });

  test("small shares keep omp's decimal only when asked", () => {
    expect(formatContextPct(2.44, true)).toBe("2.4%");
    expect(formatContextPct(2.44)).toBe("2%");
    expect(formatContextPct(41.6, true)).toBe("42%");
    expect(contextLabel(ctx(6_637, 272_000), true)).toBe("2.4%");
  });
});
