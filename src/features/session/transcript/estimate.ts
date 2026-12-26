import type { FormAnswer } from "@/core/formAnswer";
import type { ImageView, McpFailure, ShellRow, ToolCommand, ToolItem, TranscriptItem } from "@/core/gen";
import { fixActions, TIMEOUT_HINT } from "@/features/mcp/fix";
import { ANSWER_CARD, answerOf } from "../artifacts/formSend";
import { isLongValue } from "../artifacts/forms";
import { fromBtw } from "../btw/btw";
import { shownEvalCells } from "../tools/evalArgs";
import { diffOpensAtFirst } from "../tools/diffCard";
import { OUTPUT_TAIL_ROWS, rowText } from "../tools/shellScript";
import { callFacts, commandItem } from "../tools/toolCommands";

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
  /** omp's intent line under an open card's header: its margins and padding, characters per line. */
  intentChrome: number;
  intentChars: number;
  /** Characters per line of a failed MCP call's notes (the server's message, the hints under its fixes). */
  noteChars: number;
  /** A failed MCP call's fixes wrap under its line, two to a row (else beside it). */
  fixesUnder: boolean;
  /** A form answer's card: its "You" line, head and foot; characters per line of its values. */
  answerChrome: number;
  answerChars: number;
}

const WIDE: Metrics = {
  toolHead: 38,
  codeLine: 19.2,
  userChars: 88,
  textChars: 96,
  userChrome: 48,
  assistantChrome: 26,
  runChrome: 28,
  figure: 300,
  codeChrome: 65,
  codeChars: 95,
  headChars: 72,
  intentChrome: 2,
  intentChars: 100,
  noteChars: 100,
  fixesUnder: false,
  answerChrome: 144,
  answerChars: 68,
};
/** Phones: tighter cards, narrower text, no avatar column. */
const DENSE: Metrics = {
  toolHead: 34,
  codeLine: 17.8,
  userChars: 46,
  textChars: 52,
  userChrome: 36,
  assistantChrome: 22,
  runChrome: 18,
  figure: 240,
  codeChrome: 57,
  codeChars: 48,
  headChars: 24,
  intentChrome: 4,
  intentChars: 50,
  noteChars: 50,
  fixesUnder: true,
  answerChrome: 136,
  answerChars: 44,
};

const TEXT_LINE = 21.5;
/** Output panes (bash, ANSI) and diffs stop growing here (AnsiText maxHeight, DiffBody COLLAPSED_LINES). */
const OUTPUT_MAX = 280;
const DIFF_LINES = 36;
/** A call's code card folds past CODE_FOLD lines, plus FOLD_SLACK (CodeCard CODE_FOLD_LINES, CodeBlock FOLD_SLACK). */
const CODE_FOLD = 16;
const FOLD_SLACK = 4;
const IMAGE_MAX_H = 420;
const IMAGE_MAX_W = 480;
/** A line of the intent under a card's header (text-xs). */
const INTENT_LINE = 16;
/** An output pane's line (AnsiText: 11.5 px at 1.6) and its padding; "(no output)" in its place. */
const OUTPUT_LINE = 18.4;
const OUTPUT_PAD = 16;
const NO_OUTPUT = 33;
/** A bash body's folder line (`in <cwd>`, when the command isn't shown whole) and its footer of facts (`read · Job bg-3`). */
const CWD_LINE = 28;
const FACTS_LINE = 24;
/** The strip of a call's own error under a card's body (one line of mono text, padded). */
const ERROR_PAD = 17;
const ERROR_LINE = 17.25;
/** The box of tools a bash call ran as commands: its border and padding, the gap between their cards. */
const COMMANDS_BOX = 17;
const COMMANDS_GAP = 6;
/**
 * A command card opened on its arguments (GenericBody: the `args` kicker and the code block's
 * margins; the block's header and padding, its lines up to its cap), and the call's output after
 * them under its kicker (border included).
 */
const ARGS_KICKER = 35;
const ARGS_BLOCK = 40;
const ARGS_MAX = 260;
const OUTPUT_KICKER = 24;
/**
 * A failed MCP call's strip (FixStrip): its padding, the line, a row of fixes (small buttons) and
 * the gap between them, the gap before a note and a note's lines (the server's message; a hint);
 * the Raw error fold under the strip.
 */
const STRIP_PAD = 20;
const STRIP_LINE = 24;
const FIX_ROW = 32;
const FIX_ROW_GAP = 6;
const STRIP_GAP = 8;
const MESSAGE_LINE = 16;
const HINT_LINE = 14.7;
const RAW_FOLD = 28;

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

/** Rows `text` takes in an output pane, its long lines wrapped at `perLine` (an empty line is a whole row there). */
function outputRows(text: string, perLine: number): number {
  let rows = 0;
  for (let start = 0; start <= text.length; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    rows += Math.max(1, Math.ceil((end - start) / perLine));
    start = end + 1;
  }
  return rows;
}

/** An output pane (AnsiText) of `out`, at its cap; "(no output)" / "waiting for output…" without any. */
function outputHeight(out: string, m: Metrics): number {
  return out ? Math.min(OUTPUT_MAX, outputRows(out, m.codeChars) * OUTPUT_LINE + OUTPUT_PAD) : NO_OUTPUT;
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
 * code, the cards of the tools it ran as commands (`commands`), the output's last lines under its
 * label (and the marker counting the rest; none when a command was the whole call), the footer.
 */
function scriptHeight(item: ToolItem, rows: ShellRow[], message: string | undefined, out: string, timeoutS: number | undefined, commands: number, sole: boolean, m: Metrics): number {
  const fold = rows.length > CODE_FOLD + FOLD_SLACK;
  let lines = 0;
  for (const r of fold ? rows.slice(0, CODE_FOLD) : rows) lines += Math.max(1, Math.ceil((rowText(r).length + 2 * (r.depth ?? 0)) / (m.codeChars - 2)));
  const card = m.codeChrome + lines * m.codeLine + (fold ? 18 : 0) + (message ? 24 : 0);
  const outLines = out ? wrappedLines(out, m.codeChars) : 0;
  const output = item.status === "pending" || sole ? 0 : 22 + (out ? Math.min(OUTPUT_TAIL_ROWS, outLines) * OUTPUT_LINE + 20 + (outLines > OUTPUT_TAIL_ROWS ? 22 : 0) : 26);
  const footer = item.durationMs != null || item.status === "running" || timeoutS || factsHeight(item) ? 24 : 0;
  return card + commands + output + footer;
}

/** The strip of a call's own error under its body (`exit code 1`). */
function errorHeight(error: string, m: Metrics): number {
  return ERROR_PAD + ERROR_LINE * outputRows(error, m.codeChars);
}

/**
 * A failed MCP call's body (`McpFailureBody`): its strip and the Raw error fold under it. A tool
 * error: the line and the server's message (at most three lines). A quiet card (`quietCards`:
 * another card carries its group's fixes, or a later call of its server worked): the line alone.
 * Else the line and the class's fixes, which FixStrip shows from the first frame (disabled until the
 * folder's list says which apply): beside the line, or under it two to a row on phones; a timeout
 * adds its hint.
 */
function mcpBodyHeight(f: McpFailure, quiet: boolean, m: Metrics): number {
  return mcpStripHeight(f, quiet, m) + RAW_FOLD;
}

function mcpStripHeight(f: McpFailure, quiet: boolean, m: Metrics): number {
  let strip = STRIP_LINE;
  if (f.kind === "toolError") strip += f.message ? STRIP_GAP + MESSAGE_LINE * Math.min(3, wrappedLines(f.message, m.noteChars)) : 0;
  else if (!quiet) {
    const rows = Math.ceil(fixActions(f.kind, undefined, true).length / 2);
    strip = m.fixesUnder ? STRIP_LINE + STRIP_GAP + rows * FIX_ROW + (rows - 1) * FIX_ROW_GAP : Math.max(STRIP_LINE, FIX_ROW);
    if (f.kind === "timeout") strip += STRIP_GAP + HINT_LINE * wrappedLines(TIMEOUT_HINT, m.noteChars);
  }
  return STRIP_PAD + strip;
}

/** The line of facts under a call's output (FactsLine): what a bash run did, the background jobs a call left. */
function factsHeight(item: ToolItem): number {
  const { access, jobs } = callFacts(item);
  return access || jobs.length > 0 ? FACTS_LINE : 0;
}

/**
 * The cards of the tools a bash call ran as commands (ToolCommandCards): the box, and each command
 * as its own tool's card. A failed MCP call opens on its line and fixes (the call's output, when the
 * command was the whole call, folds under its Raw error); one that was the whole call opens on its
 * arguments or view and the call's output after them; the others open as their view does.
 */
function commandsHeight(call: ToolItem, commands: readonly ToolCommand[], out: string, m: Metrics, quiet: ReadonlySet<string>): number {
  let h = COMMANDS_BOX + COMMANDS_GAP * (commands.length - 1);
  commands.forEach((c, i) => {
    const cmd = commandItem(call, c, i, commands.length);
    if (cmd.mcp && cmd.status === "error") {
      h += m.toolHead + 1 + mcpBodyHeight(cmd.mcp, quiet.has(cmd.id), m);
      return;
    }
    const args = ARGS_KICKER + Math.min(ARGS_MAX, ARGS_BLOCK + lineCount(JSON.stringify(cmd.args, null, 2) ?? "") * m.codeLine);
    const body = toolBody(cmd, m, quiet) ?? (c.sole || cmd.status === "error" ? args : null);
    h += m.toolHead + (body === null ? 0 : 1 + body + (c.sole ? OUTPUT_KICKER + outputHeight(out, m) : 0));
  });
  return h;
}

/**
 * A tool card's body under its header when the card opens at first (ToolCard's defaults: the views
 * that open, a failed call, an eval call), or null when it starts as its one-line header.
 */
function toolBody(item: ToolItem, m: Metrics, quiet: ReadonlySet<string>): number | null {
  const v = item.view;
  // An eval call opens on its cells' code, then its output and a screenshot.
  const cells = shownEvalCells(item);
  if (cells.length > 0) {
    const out = item.output ?? "";
    const code = cells.reduce((h, c) => h + codeCardHeight(c.code, m), 0);
    // An MCP call that failed it says so over the code.
    const strip = item.mcp && item.status === "error" ? mcpStripHeight(item.mcp, quiet.has(item.id), m) : 0;
    return 1 + strip + code + (out ? Math.min(OUTPUT_MAX, lineCount(out) * m.codeLine + 16) + 1 : 0) + (v?.type === "image" ? imageHeight(v) : 0) + factsHeight(item);
  }
  // Views arrive in pieces while a call runs (a bash view before its output, …): every part is optional here.
  switch (v?.type) {
    case "bash": {
      const a = v.output ?? "";
      const b = item.output ?? "";
      const out = b.length > a.length ? b : a;
      const commands = v.toolCommands ?? [];
      // A command that was the whole call shows the call's output in its own card, not the bash card.
      const sole = commands.some((c) => c.sole === true);
      const box = commands.length > 0 ? commandsHeight(item, commands, out, m, quiet) : 0;
      // A failed MCP command says what failed in its card: the call's own error strip goes.
      const error = item.status === "error" && item.error && !commands.some((c) => c.mcp) ? errorHeight(item.error, m) : 0;
      const rows = v.script?.rows ?? [];
      if (rows.length > 0) return 1 + scriptHeight(item, rows, v.script?.message, out, v.timeoutS, box, sole, m) + error;
      // The command shows whole in a code card when the header shows only its first line or cuts it
      // off; else its folder, when it ran elsewhere, on a line of its own.
      const command = v.command ?? "";
      const whole = command.includes("\n") || command.length > m.headChars;
      const lead = whole ? codeCardHeight(command, m) : v.cwd ? CWD_LINE : 0;
      const output = sole ? 0 : (whole ? 1 : 0) + outputHeight(out, m);
      return 1 + lead + box + output + factsHeight(item) + error;
    }
    case "diff": {
      // DiffBody opens up to three files, each showing its first DIFF_LINES lines; a card of many files starts collapsed
      if (!diffOpensAtFirst(v)) return null;
      const files = v.files ?? [];
      return files.reduce((sum, f, i) => {
        if (files.length > 3) return sum + 36;
        const lines = lineCount(f.patch ?? "");
        return sum + 40 + Math.min(lines, DIFF_LINES) * (m.codeLine - 0.6) + (lines > DIFF_LINES ? 32 : 0) + (i > 0 ? 6 : 0);
      }, 8);
    }
    case "todo":
      return 9 + 22 * (v.phases ?? []).reduce((n, p) => n + 1 + (p.tasks?.length ?? 0), 0);
    case "task":
      return 7 + 80 * (v.agents?.length ?? 0);
    case "web":
      // the answer, then one title + snippet per source
      return 69 + 60 * (v.sources?.length ?? 0);
    case "image":
      return imageHeight(v);
    case "ask":
      return 30 + 40 * (v.questions?.length ?? 1) + 22 * (v.questions ?? []).reduce((n, q) => n + (q.notes?.length ?? 0), 0);
    case "markdown":
      return 12 + markdownHeight(v.text ?? "", m);
    default:
      // read, search and plain calls start collapsed; a failed one opens on its error / output
      if (item.status !== "error") return null;
      // a failed MCP call opens on its line and fixes, its raw error folded
      if (item.mcp) return 1 + mcpBodyHeight(item.mcp, quiet.has(item.id), m);
      return 20 + Math.min(OUTPUT_MAX, wrappedLines(item.error ?? item.output ?? "", m.textChars) * m.codeLine);
  }
}

/** A form answer card's field (FormSheet `FieldRow`, dense): padding, name line, gap and divider. */
const ANSWER_FIELD = 35;
/** A line of a value, of a label; the gap between chosen values; "and N more" under a long list. */
const ANSWER_LINE = 17.9;
const ANSWER_LABEL_LINE = 16.5;
const ANSWER_GAP = 6;
const ANSWER_MORE = 20;

/**
 * A form answer's row: its card (FormAnswerCard), not its message. The "You" line, the card's
 * head and foot, and the fields it shows before "Show all" (the ones the page didn't show first):
 * each one's name line, its values (a long one's preview, at most 6 lines of 240 characters as
 * FormSheet's `PREVIEW`, and its length line) and their labels.
 */
function formAnswerHeight(a: FormAnswer, m: Metrics): number {
  const fields = [...a.fields.filter((f) => f.hidden), ...a.fields.filter((f) => !f.hidden)].slice(0, ANSWER_CARD.fields);
  let h = m.answerChrome + (fields.length > 0 ? 1 : 0);
  for (const f of fields) {
    h += ANSWER_FIELD;
    const v = f.value;
    const values = typeof v === "number" ? [String(v)] : typeof v === "string" ? [v] : v.slice(0, ANSWER_CARD.values);
    values.forEach((x, i) => {
      const lines = isLongValue(x) ? Math.min(6, wrappedLines(x.slice(0, 240), m.answerChars)) + 1 : wrappedLines(x, m.answerChars);
      // A field's empty value shows as "empty", without its label.
      const label = v === "" ? undefined : f.labels?.get(x);
      h += (i > 0 ? ANSWER_GAP : 0) + lines * ANSWER_LINE + (label ? 2 + ANSWER_LABEL_LINE * wrappedLines(label, m.answerChars) : 0);
    });
    if (Array.isArray(v) && v.length > ANSWER_CARD.values) h += ANSWER_MORE;
  }
  return h;
}

/** A tool call's card: its header, and when it opens at first omp's intent line and its body. */
function toolHeight(item: ToolItem, m: Metrics, quiet: ReadonlySet<string>): number {
  // Transcript rows draw IRC as chat bubbles, not cards.
  if (item.view?.type === "irc") return 55 + TEXT_LINE * (wrappedLines(item.view.text ?? "", m.textChars) - 1);
  const body = toolBody(item, m, quiet);
  if (body === null) return m.toolHead;
  return m.toolHead + (item.intent ? m.intentChrome + INTENT_LINE * wrappedLines(item.intent, m.intentChars) : 0) + body;
}

function rowHeight(item: TranscriptItem, m: Metrics, quiet: ReadonlySet<string>): number {
  switch (item.kind) {
    case "user": {
      if (item.synthetic && !fromBtw(item)) return 46;
      // A form answer shows as its card, whatever the length of its message.
      const answer = answerOf(item);
      if (answer) return formAnswerHeight(answer, m);
      return m.userChrome + TEXT_LINE * wrappedLines(item.text ?? "", m.userChars) + ((item.images?.length ?? 0) > 0 ? 168 : 0);
    }
    case "assistant":
      return m.assistantChrome + markdownHeight(item.text ?? "", m) + (item.error ? 44 : 0);
    case "thinking":
      // the collapsed pill; while streaming, a tail of the thoughts under it
      return item.streaming ? 90 : 25;
    case "tool":
      return (item.userRun ? m.runChrome : 0) + toolHeight(item, m, quiet);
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
const NONE: ReadonlySet<string> = new Set();

/**
 * Estimated height of one transcript row (px). Cached per item object: the store replaces an item
 * when it changes, so an edited row is estimated again while the rest cost a lookup. `quiet`: the
 * cards of failed MCP calls in the session's own transcript that open on their line alone
 * (`quietCards`), which their place among the session's failures decides, not the item: such a
 * row is estimated without the cache.
 */
export function estimateRowHeight(item: TranscriptItem | undefined, dense: boolean, quiet: ReadonlySet<string> = NONE): number {
  if (!item) return 48;
  const m = dense ? DENSE : WIDE;
  if (quiet.size > 0 && item.kind === "tool" && (quiet.has(item.id) || (item.view?.type === "bash" && (item.view.toolCommands ?? []).some((_, i) => quiet.has(`${item.id}:cmd:${i}`)))))
    return Math.round(rowHeight(item, m, quiet));
  const memo = dense ? cache.dense : cache.wide;
  let h = memo.get(item);
  if (h === undefined) {
    h = Math.round(rowHeight(item, m, NONE));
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
