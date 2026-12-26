import { describe, expect, test } from "bun:test";
import { buildRows, type DiffLayout, type DiffNotePlace } from "./DiffViewer";
import { parsePatch } from "./parse";

const files = parsePatch(
  ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -10,3 +10,4 @@", " ten", "-old", "+eleven", "+twelve", " thirteen", "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-one", "+uno", ""].join("\n"),
);

/** The rows as a reader sees them: `a.ts`, `+12`, `-11`, a note's key. */
function shown(places: DiffNotePlace[], { layout = "unified", collapsed = [] }: { layout?: DiffLayout; collapsed?: string[] } = {}): string[] {
  return buildRows(files, layout, new Set(collapsed), undefined, places).flatMap((r) => {
    if (r.t === "file") return [r.file.path];
    if (r.t === "note") return [`note ${r.key}`];
    if (r.t === "line") return [r.line.kind === "del" ? `-${r.line.oldNo}` : `${r.line.newNo}`];
    return r.t === "pair" ? [`${r.left?.oldNo ?? ""}|${r.right?.newNo ?? ""}`] : [];
  });
}

describe("notes in a diff", () => {
  test("each stands under its line of the new version, in both layouts", () => {
    const places = [
      { key: "x", path: "a.ts", line: 11 },
      { key: "y", path: "a.ts", line: 13 },
      { key: "z", path: "a.ts", line: 11 },
    ];
    // Line 11 of the old version is the one taken out: no note belongs under it.
    expect(shown(places)).toEqual(["a.ts", "10", "-11", "11", "note x", "note z", "12", "13", "note y", "b.ts", "-1", "1"]);
    expect(shown(places, { layout: "split" })).toEqual(["a.ts", "10|10", "11|11", "note x", "note z", "|12", "12|13", "note y", "b.ts", "1|1"]);
  });

  test("one without a line, or on a line the diff doesn't show, stands above the changes; a folded file hides its own", () => {
    const places = [
      { key: "file", path: "b.ts" },
      { key: "far", path: "a.ts", line: 200 },
      { key: "elsewhere", path: "c.ts", line: 1 },
    ];
    expect(shown(places)).toEqual(["a.ts", "note far", "10", "-11", "11", "12", "13", "b.ts", "note file", "-1", "1"]);
    expect(shown(places, { collapsed: ["a.ts"] })).toEqual(["a.ts", "b.ts", "note file", "-1", "1"]);
  });
});
