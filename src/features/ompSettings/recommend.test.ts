import { describe, expect, test } from "bun:test";
import type { OmpRecommendation, OmpRecommendationStatus, OmpValueSource } from "@/core/gen";
import { changeText, givesText, keepFirst, keepLabel, openRecommendations, recommendationFor, recommendsText, valueWords } from "./recommend";

function rec(key: string, status: OmpRecommendationStatus, source: OmpValueSource = "default"): OmpRecommendation {
  return {
    key,
    title: "Subagents can start their own subagents",
    why: "…",
    label: "Max Task Recursion",
    current: source === "own" ? 2 : 1,
    source,
    ompDefault: 1,
    recommended: -1,
    currentLabel: source === "own" ? "Double" : "Single",
    defaultLabel: "Single",
    recommendedLabel: "Unlimited",
    status,
  };
}

describe("TeleFlock's recommended omp settings", () => {
  test("the board and Host setup offer only open recommendations; older hosts send none", () => {
    expect(openRecommendations(undefined)).toEqual([]);
    const items = [rec("a", "declined"), rec("b", "open"), rec("c", "inPlace"), rec("d", "open", "own")];
    expect(openRecommendations({ items }).map((r) => r.key)).toEqual(["b", "d"]);
    // The settings page marks every one, whatever its status.
    expect(recommendationFor({ items }, "c")?.status).toBe("inPlace");
    expect(recommendationFor({ items }, "theme.dark")).toBeUndefined();
  });

  test("omp's default is applied first; a value the user set is kept first", () => {
    expect([keepFirst([rec("a", "open")]), keepLabel([rec("a", "open")])]).toEqual([false, "Keep omp's default"]);
    expect([keepFirst([rec("a", "open", "own")]), keepLabel([rec("a", "open", "own")])]).toEqual([true, "Keep my setting"]);
    expect(keepLabel([rec("a", "open"), rec("b", "open")])).toBe("Keep omp's defaults");
    expect(keepLabel([rec("a", "open", "own"), rec("b", "open", "own")])).toBe("Keep my settings");
    // Mixed: applying still leads, and the button keeps both as they are.
    const mixed = [rec("a", "open"), rec("b", "open", "own")];
    expect([keepFirst(mixed), keepLabel(mixed)]).toEqual([false, "Keep as is"]);
  });

  test("values read in omp's own words", () => {
    expect(changeText(rec("task.maxRecursionDepth", "open"))).toBe("Max Task Recursion: Single (1) → Unlimited (-1)");
    expect(valueWords(true)).toBe("on");
    expect(valueWords(undefined)).toBe("not set");
    expect(valueWords("sloppy", "sloppy")).toBe("sloppy");
    expect(valueWords(["a"])).toBe('["a"]');
    expect(recommendsText(1, "forge")).toBe("TeleFlock recommends 1 omp setting on forge");
    expect(recommendsText(2, "forge")).toBe("TeleFlock recommends 2 omp settings on forge");
  });

  test("a notice names up to three settings, and counts the rest of more", () => {
    const items = ["A", "B", "C", "D", "E"].map((title) => ({ ...rec(title, "open"), title }));
    expect(givesText(items.slice(0, 1))).toBe("A");
    expect(givesText(items.slice(0, 3))).toBe("A; B; C");
    expect(givesText(items)).toBe("A; B; and 3 more");
  });
});
