import { describe, expect, test } from "bun:test";
import type { ShellRow } from "@/core/gen";
import { TOKEN_CLASS } from "../lib/highlight";
import {
  effectTip,
  footerText,
  gutterMark,
  hardRows,
  liveElapsed,
  rowStateLabel,
  rowText,
  segmentClass,
  SEGMENT_CHIP,
  segmentLook,
  shortDuration,
  shownRows,
  tailMarker,
  watchesText,
  wrappedRows,
} from "./shellScript";

const row = (over: Partial<ShellRow> = {}): ShellRow => ({ depth: 0, segments: [{ text: "sleep 30" }], ...over });

describe("gutter", () => {
  test("× a failed statement; a failed first span takes the gutter, a later one stays inline", () => {
    expect(gutterMark(row({ state: "fail" }), false)).toBe("fail");
    const first = row({ state: "fail", segments: [{ text: 'd = ⟨readlink "-f" x⟩', state: "fail" }] });
    expect(gutterMark(first, false)).toBe("fail");
    const later = row({ state: "ok", segments: [{ text: "docker ps" }, { text: " → " }, { text: "sed s/x//", state: "fail" }] });
    expect(gutterMark(later, false)).toBeUndefined();
    expect(rowStateLabel(first, false)).toBe("failed");
    // effect glyphs lead the row (omp: `⇅ × ssh …`): the failed first span keeps its mark inline, after them
    const remote = row({ state: "fail", segments: [{ text: "ssh", state: "fail" }, { text: " h 'ls'" }], effects: [{ kind: "network", glyph: "⇅", label: "ssh → remote" }] });
    expect(gutterMark(remote, false)).toBeUndefined();
  });

  test("▶ only for an executing span while the script runs", () => {
    const active = row({ state: "running", active: true, segments: [{ text: "sleep", active: true }, { text: " 30", active: true }] });
    expect(gutterMark(active, true)).toBe("run");
    expect(gutterMark(active, false)).toBeUndefined();
    expect(rowStateLabel(active, true)).toBe("running");
    // a heredoc's text rows run with their statement, the ▶ stays on the statement
    expect(gutterMark(row({ active: true }), true)).toBeUndefined();
    // a pipeline still executing after its first stage failed: ▶, and the failure stays inline
    const piping = row({ active: true, segments: [{ text: "false", state: "fail" }, { text: " → " }, { text: "sleep 5", active: true }] });
    expect(gutterMark(piping, true)).toBe("run");
    expect(rowStateLabel(row({ state: "skipped" }), false)).toBe("skipped");
    expect(rowStateLabel(row({ state: "ok" }), false)).toBe("");
  });
});

describe("spans", () => {
  test("fade while another statement executes or when skipped; the executing span is bold", () => {
    const idle = row({ state: "ok" });
    expect(segmentLook({ text: "a" }, idle, true)).toEqual({ faint: true, bold: false });
    expect(segmentLook({ text: "a" }, idle, false)).toEqual({ faint: false, bold: false });
    const active = row({ active: true });
    expect(segmentLook({ text: "sleep", active: true }, active, true)).toEqual({ faint: false, bold: true });
    // the row decides for a span that says nothing; a span outside the executing part of its row fades
    expect(segmentLook({ text: "<<EOF" }, active, true)).toEqual({ faint: false, bold: false });
    expect(segmentLook({ text: "x", active: false }, active, true)).toEqual({ faint: true, bold: false });
    expect(segmentLook({ text: "x" }, row({ state: "skipped" }), false).faint).toBe(true);
    expect(segmentLook({ text: "x", state: "skipped" }, row({ state: "ok" }), false).faint).toBe(true);
  });

  test("take the highlighter's colours by omp's tokens; chips and badges are accent pills", () => {
    expect(segmentClass("comment")).toBe(TOKEN_CLASS.com);
    expect(segmentClass("kw")).toBe(TOKEN_CLASS.kw);
    expect(segmentClass("var def")).toBe(TOKEN_CLASS.var);
    expect(segmentClass("secret")).toBe(TOKEN_CLASS.var);
    expect(segmentClass("str uncompiled")).toBe(TOKEN_CLASS.str);
    expect(segmentClass("path")).toBe(TOKEN_CLASS.str);
    expect(segmentClass("num")).toBe(TOKEN_CLASS.num);
    expect(segmentClass("op")).toBe(TOKEN_CLASS.op);
    expect(segmentClass("cmd")).toBe(TOKEN_CLASS.fn);
    expect(segmentClass("fn")).toBe(TOKEN_CLASS.fn);
    // the first matching token wins, as in omp: an operator stays an operator even if it is a badge too
    expect(segmentClass("comment kw")).toBe(TOKEN_CLASS.com);
    expect(segmentClass("op badge")).toBe(TOKEN_CLASS.op);
    for (const chip of ["chip", "badge", "redir badge badge-discard-err", "badge-discard-out"]) expect(segmentClass(chip)).toBe(SEGMENT_CHIP);
    for (const plain of [undefined, "", "arg", "emb", "field"]) expect(segmentClass(plain)).toBe("");
  });

  test("effects say what they are and why", () => {
    expect(effectTip({ kind: "privilege", glyph: "⇪", label: "sudo dmsetup ls (heuristic, not a safety guarantee)" })).toBe("privilege: sudo dmsetup ls (heuristic, not a safety guarantee)");
    expect(effectTip({ kind: "network", glyph: "⇅", label: "network" })).toBe("network");
    expect(effectTip({ kind: "write", glyph: "✎", label: "" })).toBe("write");
  });
});

describe("row text", () => {
  test("spans, then meta and the values the statement set", () => {
    const failed = row({
      state: "fail",
      segments: [{ text: 'd = ⟨readlink "-f" "/dev/x"⟩', style: "var def", state: "fail" }],
      meta: "exit 1",
      annotations: [{ name: "d", value: "" }],
    });
    expect(rowText(failed)).toBe('d = ⟨readlink "-f" "/dev/x"⟩  exit 1  ‹ d = "" ›');
    expect(rowText(row({ meta: "30.00s" }))).toBe("sleep 30  30.00s");
    expect(rowText(row({ segments: [{ text: "a = ⟨awk⟩" }], annotations: [{ name: "a", value: "13209833226" }] }))).toBe('a = ⟨awk⟩  ‹ a = "13209833226" ›');
  });

  test("values are JSON-quoted, joined, and cut values end in …; line breaks draw as spaces", () => {
    expect(watchesText(undefined)).toBe("");
    expect(watchesText([])).toBe("");
    expect(watchesText([{ name: "a", value: "1" }, { name: "b", value: 'say "hi"\nbye', truncated: true }])).toBe('‹ a = "1" · b = "say \\"hi\\"\\nbye"… ›');
    expect(rowText(row({ segments: [{ text: "echo\r\nx" }] }))).toBe("echo  x");
  });
});

describe("folding", () => {
  const rows = (n: number, executing?: number) => Array.from({ length: n }, (_, i) => row(i === executing ? { active: true, segments: [{ text: "x", active: true }] } : {}));
  test("past the fold and its slack only, unless the executing row is past it", () => {
    expect(shownRows(rows(20), false, 16, 4)).toBe(20);
    expect(shownRows(rows(21), false, 16, 4)).toBe(16);
    expect(shownRows(rows(30, 18), true, 16, 4)).toBe(30);
    expect(shownRows(rows(30, 18), false, 16, 4)).toBe(16);
    expect(shownRows(rows(30, 3), true, 16, 4)).toBe(16);
  });
});

describe("durations and the footer", () => {
  test("omp's short durations", () => {
    expect([0, -5, Number.NaN, 36, 999.9, 1000, 21_000, 30_400, 59_940, 59_960, 60_000, 90_000, 3_599_000, 3_600_000, 3_660_000].map(shortDuration)).toEqual([
      "0ms",
      "0ms",
      "0ms",
      "36ms",
      "999ms",
      "1.0s",
      "21.0s",
      "30.4s",
      "59.9s",
      "1m",
      "1m",
      "1m30s",
      "59m59s",
      "1h",
      "1h1m",
    ]);
  });

  test("run time over timeout, a live clock in whole seconds from the first one", () => {
    expect(footerText(21_000, 90)).toBe("21.0s/1m30s");
    expect(footerText(30_400, undefined)).toBe("30.4s");
    expect(footerText(36, 3600)).toBe("36ms/1h");
    expect(footerText(undefined, 90)).toBe("timeout 1m30s");
    expect(footerText(undefined, 0)).toBeUndefined();
    expect(footerText(undefined, undefined)).toBeUndefined();
    expect(liveElapsed(999)).toBeUndefined();
    expect(liveElapsed(21_900)).toBe(21_000);
    expect(footerText(liveElapsed(21_900), 90)).toBe("21.0s/1m30s");
  });
});

describe("output tail", () => {
  test("omp's marker and the wrapped lines a pane holds", () => {
    expect(tailMarker(15, 10)).toBe("… (5 earlier lines, showing 10 of 15)");
    expect(wrappedRows(18.4 * 15 + 16, 16, 18.4)).toBe(15);
    expect(wrappedRows(18.4 * 10 + 8, 8, 18.4)).toBe(10);
    expect(wrappedRows(8, 8, 18.4)).toBe(0);
    expect(wrappedRows(100, 0, 0)).toBe(0);
  });
  test("the lines an output has before it is measured: a line end at its very end is no line of its own", () => {
    expect(hardRows("one")).toBe(1);
    expect(hardRows("one\ntwo\n")).toBe(2);
    expect(hardRows("one\n\n")).toBe(2);
    expect(hardRows(Array.from({ length: 300 }, (_, i) => `line ${i}\n`).join(""))).toBe(300);
  });
});
