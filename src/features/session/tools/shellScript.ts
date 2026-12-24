import type { ShellEffect, ShellRow, ShellSegment, ShellWatch } from "@/core/gen";
import { TOKEN_CLASS } from "../lib/highlight";

/*
 * omp's script view of a bash call (`BashView.script`) as omp 19.4's terminal draws it
 * (ui/styles/tools/shell-viz.ts, bash.ts, frame.ts): the pure parts ShellScriptView renders and
 * Find counts. The bridge resolves omp's failure rules: structural rows never carry `fail`, and a
 * span's `fail` marks the first failed span of its command only.
 */

/**
 * The row gutter: `fail` (×) a statement that failed, `run` (▶) the one executing now. omp marks a
 * failed statement there and a failed span (the bridge keeps `fail` on those) inline before it; a
 * row whose first span failed takes that mark in the gutter, where it keeps the row in line, unless
 * effect glyphs lead the row (omp draws them before its text: `⇅ × ssh …`).
 */
export function gutterMark(row: ShellRow, running: boolean): "fail" | "run" | undefined {
  const segments = row.segments ?? [];
  if (row.state === "fail" && !segments.some((s) => s.state === "fail")) return "fail";
  if (running && segments.some((s) => s.active === true)) return "run";
  return segments[0]?.state === "fail" && !row.effects?.length ? "fail" : undefined;
}

/** What a row's state says to a screen reader, where the gutter shows it ("" when nothing). */
export function rowStateLabel(row: ShellRow, running: boolean): string {
  const mark = gutterMark(row, running);
  if (mark === "fail") return "failed";
  if (mark === "run") return "running";
  return row.state === "skipped" ? "skipped" : "";
}

/** A span fades while it is not executing (or never ran) and is bold while it executes. */
export function segmentLook(seg: ShellSegment, row: ShellRow, running: boolean): { faint: boolean; bold: boolean } {
  const faint = (running && !(seg.active ?? row.active)) || (seg.state ?? row.state) === "skipped";
  return { faint, bold: !faint && running && seg.active === true };
}

/** Chips and badges (omp's accent): an idiom omp read into the command (`⇡ first 8`) or a discarded stream (`🔇 err`), as pills. */
export const SEGMENT_CHIP = "rounded-[4px] bg-accent/12 px-[2px] text-accent-hi [box-decoration-break:clone]";

/** The highlighter's class for a span's semantic tokens (omp's `tokenColor`; plain text: ""). */
export function segmentClass(style: string | undefined): string {
  const tokens = style ? style.split(" ") : [];
  const has = (t: string) => tokens.includes(t);
  if (has("comment")) return TOKEN_CLASS.com;
  if (has("kw")) return TOKEN_CLASS.kw;
  if (has("var") || has("secret")) return TOKEN_CLASS.var;
  if (has("str") || has("path")) return TOKEN_CLASS.str;
  if (has("num")) return TOKEN_CLASS.num;
  if (has("op")) return TOKEN_CLASS.op;
  if (has("cmd") || has("fn")) return TOKEN_CLASS.fn;
  if (has("chip") || tokens.some((t) => t === "badge" || t.startsWith("badge-"))) return SEGMENT_CHIP;
  return "";
}

/** An effect glyph's tooltip: its kind and omp's reason (`privilege: sudo dmsetup ls (heuristic, …)`), the kind alone when that is all omp said. */
export function effectTip(e: ShellEffect): string {
  return !e.label || e.label === e.kind ? e.kind : `${e.kind}: ${e.label}`;
}

/** One row's text: omp draws line breaks inside it as spaces. */
export function flat(text: string): string {
  return text.replace(/[\r\n]/g, " ");
}

/** A watched value as omp shows it: JSON-quoted, `…` after one it kept only the start of. */
export function watchValue(w: ShellWatch): string {
  return flat(JSON.stringify(w.value ?? "")) + (w.truncated ? "…" : "");
}

/** `‹ a = "1" · b = "2" ›`, the values a row's statement set ("" without any). */
export function watchesText(watches: readonly ShellWatch[] | undefined): string {
  return watches?.length ? `‹ ${watches.map((w) => `${flat(w.name)} = ${watchValue(w)}`).join(" · ")} ›` : "";
}

/**
 * A row as text, as its card shows it and Find counts it: the spans, `  meta`, `  ‹ annotations ›`.
 * The gutter, failure marks, effect glyphs and screen-reader words are drawn outside the text.
 * Mirrored for rows the client has not loaded by tf-hostd's find/rows.rs `shell_row_text`.
 */
export function rowText(row: ShellRow): string {
  let text = flat((row.segments ?? []).map((s) => s.text).join(""));
  if (row.meta) text += `  ${flat(row.meta)}`;
  const watches = watchesText(row.annotations);
  if (watches) text += `  ${watches}`;
  return text;
}

/** The rows a script shows before "Show N more lines": all within `fold + slack`, else `fold` unless a running script executes a row past it. */
export function shownRows(rows: readonly ShellRow[], running: boolean, fold: number, slack: number): number {
  if (rows.length <= fold + slack) return rows.length;
  return running && rows.slice(fold).some((r) => gutterMark(r, true) === "run") ? rows.length : fold;
}

/** omp's footer durations: `36ms`, `21.0s`, `1m`, `1m30s`, `2h5m`. */
export function shortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) {
    const tenths = Math.round(ms / 100);
    return tenths < 600 ? `${(tenths / 10).toFixed(1)}s` : "1m";
  }
  if (ms < 3_600_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.floor((ms % 60_000) / 1000);
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

/** A running call's clock: whole seconds, none in its first second (omp's live clock). */
export function liveElapsed(ms: number): number | undefined {
  return ms >= 1000 ? Math.floor(ms / 1000) * 1000 : undefined;
}

/** The footer: `21.0s/1m30s` (run time / timeout), `30.4s`, `timeout 1m30s`, or nothing. */
export function footerText(elapsedMs: number | undefined, timeoutS: number | undefined): string | undefined {
  const timeout = timeoutS != null && timeoutS > 0 ? shortDuration(timeoutS * 1000) : undefined;
  const elapsed = elapsedMs != null ? shortDuration(elapsedMs) : undefined;
  if (elapsed && timeout) return `${elapsed}/${timeout}`;
  return elapsed ?? (timeout && `timeout ${timeout}`);
}

/** Output rows a bash call's script view shows, the latest (omp's collapsed shell output). */
export const OUTPUT_TAIL_ROWS = 10;

/** omp's line over an output tail: `… (5 earlier lines, showing 10 of 15)`. */
export function tailMarker(total: number, shown: number): string {
  return `… (${total - shown} earlier lines, showing ${shown} of ${total})`;
}

/** Lines `text` takes in a text box at the least, its long ones not wrapped (a line end at its very end adds none). */
export function hardRows(text: string): number {
  let rows = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < text.length - 1; i = text.indexOf("\n", i + 1)) rows++;
  return rows;
}

/** Lines of `lineHeight` px a text box `scrollHeight` px tall holds, `padding` px of it not text (its wrapped lines). */
export function wrappedRows(scrollHeight: number, padding: number, lineHeight: number): number {
  return lineHeight > 0 ? Math.max(0, Math.round((scrollHeight - padding) / lineHeight)) : 0;
}
