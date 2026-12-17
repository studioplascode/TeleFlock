import { describe, expect, test } from "bun:test";
import type { RadarFile } from "@/core/gen";
import { type DiffFile, parsePatch } from "@/features/review/diff/parse";
import { fileRuns, hunkRuns, hunksToShow, linesMeet, overlap, patchOf, rangeWords } from "./overlap";

const file = (path: string, hunks?: [number, number][], from?: string): RadarFile => ({ path, ...(hunks ? { hunks } : {}), ...(from ? { from } : {}) });

describe("lines meet as git's merge sees them (tf-hostd's rules, for pairs of two hosts)", () => {
  test("the same line, adjacent lines and two insertions at one place conflict; one untouched line between merges", () => {
    expect(linesMeet([[10, 11]], [[10, 11]])).toBe(true);
    expect(linesMeet([[10, 11]], [[11, 12]])).toBe(true);
    expect(linesMeet([[10, 11]], [[12, 13]])).toBe(false);
    expect(linesMeet([[11, 11]], [[11, 11]])).toBe(true);
    expect(linesMeet([[11, 11]], [[10, 11]])).toBe(true);
    expect(linesMeet([[11, 11]], [[12, 13]])).toBe(false);
    expect(linesMeet([[1, 2], [40, 90]], [[5, 6], [20, 21], [60, 61]])).toBe(true);
    expect(linesMeet([[1, 2], [40, 50]], [[5, 6], [20, 21], [60, 61]])).toBe(false);
  });

  test("a whole file meets any change with lines; a change without lines meets nothing", () => {
    expect(linesMeet(undefined, [[300, 301]])).toBe(true);
    expect(linesMeet(undefined, [])).toBe(false);
    expect(linesMeet([], [[1, 9]])).toBe(false);
  });

  test("pairs by the path in the merge base: a rename meets the file it came from; meeting lines lead", () => {
    const a = [file("src/auth.ts", [[40, 58]]), file("src/util.ts", [[3, 4]]), file("README.md", [[1, 2]])];
    const b = [file("src/auth.ts", [[10, 12]]), file("src/session/util.ts", [[4, 4]], "src/util.ts"), file("docs/x.md", [[1, 2]])];
    expect(overlap(a, b)).toEqual({
      kind: "lines",
      files: [
        { path: "src/util.ts", lines: true },
        { path: "src/auth.ts", lines: false },
      ],
      more: 0,
    });
    expect(overlap(a, [file("other.rs")])).toBeNull();
    const many = (n: number, r: [number, number]) => Array.from({ length: n }, (_, i) => file(`f${String(i).padStart(2, "0")}.rs`, [r]));
    const capped = overlap(many(25, [1, 2]), many(25, [9, 10]));
    expect([capped?.kind, capped?.files.length, capped?.more]).toEqual(["files", 20, 5]);
  });
});

const PATCH = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,8 +10,9 @@ export function login() {
 a
 b
-c
+C
 d
 e
+inserted
 f
 g
@@ -40,3 +41,3 @@ function validateToken() {
 x
-y
+Y
 z
`;

describe("the popover's hunks", () => {
  test("a hunk with context holds one range per run of changes; added lines alone are an insertion", () => {
    const f = parsePatch(PATCH)[0] as DiffFile;
    expect(f.hunks.map(hunkRuns)).toEqual([
      [
        [12, 13],
        [15, 15],
      ],
      [[41, 42]],
    ]);
    expect(fileRuns(f)).toEqual([
      [12, 13],
      [15, 15],
      [41, 42],
    ]);
  });

  test("shows the hunks that meet the other side's change, else the first ones", () => {
    const f = parsePatch(PATCH)[0] as DiffFile;
    expect(hunksToShow(f, [[41, 41]])).toEqual([1]);
    // line 15 changed on the other side: next to this side's insertion before it
    expect(hunksToShow(f, [[15, 16]])).toEqual([0]);
    // line 16: line 15 stays untouched between it and the insertion, so nothing meets (the first hunks show)
    expect(hunksToShow(f, [[16, 17]])).toEqual([0, 1]);
    expect(hunksToShow(f, [[200, 201]])).toEqual([0, 1]);
    expect(hunksToShow(f, undefined)).toEqual([0, 1]);
    const one = patchOf(f, [1]);
    expect(one).toContain("@@ -40,3 +41,3 @@ function validateToken() {");
    expect(one).not.toContain("inserted");
    expect(parsePatch(one)[0]?.hunks.length).toBe(1);
  });

  test("a new or binary file counts whole", () => {
    expect(fileRuns({ binary: true, status: "modified", hunks: [] })).toBeUndefined();
    expect(fileRuns({ binary: false, status: "added", hunks: [] })).toBeUndefined();
  });

  test("line ranges in words", () => {
    expect([rangeWords([40, 59]), rangeWords([12, 13]), rangeWords([10, 10])]).toEqual(["lines 40–58", "line 12", "after line 9"]);
  });
});
