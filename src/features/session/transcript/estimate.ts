import type { ImageView, ShellRow, ToolItem, TranscriptItem } from "@/core/gen";
import { shownEvalCells } from "../tools/evalArgs";
import { diffOpensAtFirst } from "../tools/diffCard";
import { OUTPUT_TAIL_ROWS, rowText } from "../tools/shellScript";

/*
 * Row heights before a row is measured (px, without the gap between rows). The virtualiser sizes
 * the transcript from these until each row has rendered once, so the closer they are, the less the
 * scrollbar thumb (and the content under it) jumps while scrolling up measures older rows in.
 * A single figure per kind overestimated a long session by ~40% (a read or grep call is a one-line
 * 38 px card, not 320 px). Calibrated against the rendered rows at 1440×900 and 412×915; mirrors
 * the row layouts coarsely: ToolCard's open-by-default views and the caps on their bodies.
 */

interface Metrics {
  /** A collapsed tool card (one line). */
  toolHead: number;
  /** One line of monospace output / diff. */
  codeLine: number;
  /** Characters per line of a user bubble / of omp's markdown text. */
  userChars: number;
  textChars: number;
  /** Fixed parts of a user / assistant row around its text. */
  userChrome: number;
  assistantChrome: number;
  /** The "You ran" line over a quick command the user ran. */
  runChrome: number;
  /** A drawn Mermaid / SVG figure (header, padding and a typical diagram). */
  figure: number;
  /** A call's code card around its lines: header, padding, margins (tools/CodeCard.tsx). */
  codeChrome: number;
  /** Characters per line of a call's code card, where its long lines wrap. */
  codeChars: number;
  /** Characters of a one-line bash command its card's header shows before it cuts it off (the body then shows it whole). */
  headChars: number;
}

const WIDE: Metrics = { toolHead: 38, codeLine: 19.2, userChars: 88, textChars: 96, userChrome: 48, assistantChrome: 26, runChrome: 28, figure: 300, codeChrome: 65, codeChars: 95, headChars: 72 };
/** Phones: tighter cards, narrower text, no avatar column. */
const DENSE: Metrics = { toolHead: 34, codeLine: 17.8, userChars: 46, textChars: 52, userChrome: 36, assistantChrome: 22, runChrome: 18, figure: 240, codeChrome: 57, codeChars: 48, headChars: 24 };

const TEXT_LINE = 21.5;
/** Output panes (bash, ANSI) and diffs stop growing here (AnsiText maxHeight, DiffBody COLLAPSED_LINES). */
const OUTPUT_MAX = 280;
const DIFF_LINES = 36;
/** A call's code card folds past CODE_FOLD lines, plus FOLD_SLACK (CodeCard CODE_FOLD_LINES, CodeBlock FOLD_SLACK). */
const CODE_FOLD = 16;
const FOLD_SLACK = 4;
const IMAGE_MAX_H = 420;
const IMAGE_MAX_W = 480;

/** Lines `text` wraps into at `perLine` characters; hard breaks count, blank lines a little. */
export function wrappedLines(text: string, perLine: number): number {
  let lines = 0;
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const len = end - start;
    lines += len === 0 ? 0.4 : Math.ceil(len / perLine);
    start = end + 1;
  }
  return Math.max(1, lines);
}

/** omp's markdown: paragraphs and list items wrap, table rows and code lines don't, blocks add margins. */
function markdownHeight(text: string, m: Metrics): number {
  let h = 0;
  let code = false;
  let figure = false;
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    if (line.startsWith("```")) {
      // fence: the block's chrome (padding, header) once per open/close pair; a Mermaid or SVG fence draws as a picture
      if (!code) {
        figure = /^```\s*(?:mermaid|mmd|svg)\s*$/i.test(line);
        h += figure ? m.figure : 34;
      }
      code = !code;
    } else if (code) h += figure ? 0 : m.codeLine;
    else if (line.trim() === "") h += 8;
    else if (line.startsWith("|")) h += /^\|[\s:|-]+\|?$/.test(line) ? 0 : 33;
    else if (line.startsWith("#")) h += 30;
    else h += TEXT_LINE * Math.ceil(line.length / m.textChars);
  }
  return h;
}

function lineCount(text: string): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** A call's code card: its chrome and its lines, wrapped at `codeChars`, up to the fold and its "Show N more lines". */
function codeCardHeight(code: string, m: Metrics): number {
  let lines = 0;
  let rows = 0;
  let shown = 0;
  for (let start = 0; start <= code.length; lines++) {
    let end = code.indexOf("\n", start);
    if (end < 0) end = code.length;
    const wraps = Math.max(1, Math.ceil((end - start) / m.codeChars));
    rows += wraps;
    if (lines < CODE_FOLD) shown += wraps;
    start = end + 1;
  }
  return m.codeChrome + (lines > CODE_FOLD + FOLD_SLACK ? shown * m.codeLine + 18 : rows * m.codeLine);
}

/** An image view's figure: the picture within its caps, padding and caption. */
function imageHeight(v: ImageView): number {
  const w = v.image?.width ?? IMAGE_MAX_W;
  const h = v.image?.height ?? 270;
  return 38 + Math.min(IMAGE_MAX_H, h * Math.min(1, IMAGE_MAX_W / w));
}

/**
 * A traced bash call (ShellScriptView): its rows wrapped beside the gutter and folded like a call's
 * code, the output's last lines under its label (and the marker counting the rest), the footer.
 */
function scriptHeight(item: ToolItem, rows: ShellRow[], message: string | undefined, out: string, timeoutS: number | undefined, m: Metrics): number {
  const fold = rows.length > CODE_FOLD + FOLD_SLACK;
  let lines = 0;
  for (const r of fold ? rows.slice(0, CODE_FOLD) : rows) lines += Math.max(1, Math.ceil((rowText(r).length + 2 * (r.depth ?? 0)) / (m.codeChars - 2)));
  const card = m.codeChrome + lines * m.codeLine + (fold ? 18 : 0) + (message ? 24 : 0);
  const outLines = out ? wrappedLines(out, m.codeChars) : 0;
  const output = item.status === "pending" ? 0 : 22 + (out ? Math.min(OUTPUT_TAIL_ROWS, outLines) * 18.4 + 20 + (outLines > OUTPUT_TAIL_ROWS ? 22 : 0) : 26);
  const footer = item.durationMs != null || item.status === "running" || timeoutS ? 24 : 0;
  return card + output + footer;
}

function toolHeight(item: ToolItem, m: Metrics): number {
  const v = item.view;
  const head = m.toolHead;
  // An eval call opens on its cells' code, then its output and a screenshot.
  const cells = shownEvalCells(item);
  if (cells.length > 0) {
    const out = item.output ?? "";
    const code = cells.reduce((h, c) => h + codeCardHeight(c.code, m), 0);
    return head + 1 + code + (out ? Math.min(OUTPUT_MAX, lineCount(out) * m.codeLine + 16) + 1 : 0) + (v?.type === "image" ? imageHeight(v) : 0);
  }
  // Views arrive in pieces while a call runs (a bash view before its output, …): every part is optional here.
  switch (v?.type) {
    case "bash": {
      const a = v.output ?? "";
      const b = item.output ?? "";
      const out = b.length > a.length ? b : a;
      const command = v.command ?? "";
      const rows = v.script?.rows ?? [];
      if (rows.length > 0) return head + 1 + scriptHeight(item, rows, v.script?.message, out, v.timeoutS, m);
      // the command shows whole in a code card when the header shows only its first line or cuts it off
      const card = command.includes("\n") || command.length > m.headChars ? codeCardHeight(command, m) : 0;
      return head + 35 + card + (out ? Math.min(OUTPUT_MAX, lineCount(out) * m.codeLine + 16) : 20);
    }
    case "diff": {
      // DiffBody opens up to three files, each showing its first DIFF_LINES lines; a card of many files starts collapsed
      if (!diffOpensAtFirst(v)) return head;
      const files = v.files ?? [];
      return files.reduce((sum, f, i) => {
        if (files.length > 3) return sum + 36;
        const lines = lineCount(f.patch ?? "");
        return sum + 40 + Math.min(lines, DIFF_LINES) * (m.codeLine - 0.6) + (lines > DIFF_LINES ? 32 : 0) + (i > 0 ? 6 : 0);
      }, head + 8);
    }
    case "todo":
      return head + 9 + 22 * (v.phases ?? []).reduce((n, p) => n + 1 + (p.tasks?.length ?? 0), 0);
    case "task":
      return head + 7 + 80 * (v.agents?.length ?? 0);
    case "web":
      // the answer, then one title + snippet per source
      return head + 69 + 60 * (v.sources?.length ?? 0);
    case "image":
      return head + imageHeight(v);
    case "ask":
      return head + 30 + 40 * (v.questions?.length ?? 1);
    case "markdown":
      return head + 12 + markdownHeight(v.text ?? "", m);
    case "irc":
      return 55 + TEXT_LINE * (wrappedLines(v.text ?? "", m.textChars) - 1);
    default:
      // read, search and plain calls start collapsed; a failed one opens on its error / output
      if (item.status !== "error") return head;
      return head + 20 + Math.min(OUTPUT_MAX, wrappedLines(item.error ?? item.output ?? "", m.textChars) * m.codeLine);
  }
}

function rowHeight(item: TranscriptItem, m: Metrics): number {
  switch (item.kind) {
    case "user":
      return item.synthetic ? 46 : m.userChrome + TEXT_LINE * wrappedLines(item.text ?? "", m.userChars) + ((item.images?.length ?? 0) > 0 ? 168 : 0);
    case "assistant":
      return m.assistantChrome + markdownHeight(item.text ?? "", m) + (item.error ? 44 : 0);
    case "thinking":
      // the collapsed pill; while streaming, a tail of the thoughts under it
      return item.streaming ? 90 : 25;
    case "tool":
      return (item.userRun ? m.runChrome : 0) + toolHeight(item, m);
    case "notice":
      return 28;
    case "mode":
      return 20;
    case "compaction":
      return 32;
    case "irc":
      return 34 + TEXT_LINE * wrappedLines(item.message?.text ?? "", m.textChars);
    default:
      return 48;
  }
}

const cache = { wide: new WeakMap<TranscriptItem, number>(), dense: new WeakMap<TranscriptItem, number>() };

/**
 * Estimated height of one transcript row (px). Cached per item object: the store replaces an item
 * when it changes, so an edited row is estimated again while the rest cost a lookup.
 */
export function estimateRowHeight(item: TranscriptItem | undefined, dense: boolean): number {
  if (!item) return 48;
  const memo = dense ? cache.dense : cache.wide;
  let h = memo.get(item);
  if (h === undefined) {
    h = Math.round(rowHeight(item, dense ? DENSE : WIDE));
    memo.set(item, h);
  }
  return h;
}

/**
 * The virtualiser's estimate of each row (`ids[i]`): the first one `estimate` gave for it, kept in
 * `held`. The virtualiser keeps a row's measured size only when it differs from the row's estimate,
 * and goes on reading the estimate for a row measured at exactly that. An estimate that changed with
 * the row's content then moved the rows below it while the row itself kept its size on screen (a
 * message streaming in: its estimate wraps a line at 96 characters, the row at its real width), a
 * move no scroll correction sees, since nothing on screen changed size.
 */
export function heldEstimates(held: Map<string, number>, ids: readonly string[], estimate: (i: number) => number): (i: number) => number {
  return (i) => {
    const id = ids[i];
    if (id === undefined) return estimate(i);
    let h = held.get(id);
    if (h === undefined) {
      h = estimate(i);
      held.set(id, h);
    }
    return h;
  };
}

/**
 * Where a transcript that opens at the bottom starts scrolling: its estimated height less one
 * viewport. The scroll box can't go past that, so a transcript shorter than the viewport starts at 0
 * and its first rows render (an offset of the whole estimated height, which no scroll event ever
 * corrected, left a short transcript without its first rows and a gap in their place).
 */
export function initialScrollOffset(totalHeight: number, viewportHeight: number): number {
  return Math.max(0, totalHeight - viewportHeight);
}
