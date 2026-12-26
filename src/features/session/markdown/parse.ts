/**
 * Streaming-tolerant markdown block parser. Unclosed fences, half-typed tables and lists
 * parse to something sensible, so a growing assistant message never flickers between layouts.
 * Each block keeps its raw source; the renderer memoises blocks by source so only the block
 * that is still growing re-renders per token.
 *
 * omp's rich blocks (omp 19.7, pi-tui `text/markdown/directives.ts`) are blocks too: `:::name Title`
 * … `:::` directives (callouts, folds, tabs, columns, cards, steps, stats, trees), `> [!NOTE] Title`
 * alerts and `<details>` folds; `[INFERENCE]` is an inline tag.
 */
import { REF_PATTERN, SECRET_PATTERN } from "@/core/ompRefs";

export type Block =
  | { t: "p"; src: string; text: string }
  | { t: "h"; src: string; level: number; text: string }
  | { t: "code"; src: string; lang?: string; code: string; open: boolean }
  /** Display math: `$$…$$` / `\[…\]` on their own lines. `open`: the closing delimiter hasn't streamed in yet. */
  | { t: "math"; src: string; tex: string; open: boolean }
  | { t: "hr"; src: string }
  | { t: "quote"; src: string; blocks: Block[] }
  | { t: "list"; src: string; ordered: boolean; start: number; items: ListItem[] }
  | { t: "table"; src: string; head: string[]; align: ("left" | "center" | "right" | undefined)[]; rows: string[][] }
  /**
   * A callout: `:::note Title` … `:::` (also `tip`, `important`, `warning`, `caution`, `insight` and their
   * aliases) or a `> [!NOTE] Title` alert. `title` "" shows the kind's label. `closed`: a closer ended
   * it; an unclosed block runs to the end of its container (an alert to the end of its quote).
   */
  | { t: "callout"; src: string; kind: CalloutKind; title: string; blocks: Block[]; closed: boolean }
  /**
   * `:::details Summary` … `:::` or `<details><summary>Summary</summary>…</details>`: folded under its
   * summary ("" for none). `expanded`: `<details open>`, shown open until the reader folds it.
   */
  | { t: "fold"; src: string; title: string; blocks: Block[]; closed: boolean; expanded: boolean }
  /**
   * `:::tabs`, `:::columns` or `:::cards` with its `:::tab Label`, `:::column Title` or `:::card Title`
   * members as panels: a block before the first member joins it, a block after a member joins that
   * member. Consecutive sibling members outside such a group form one too (`title` "").
   */
  | { t: "group"; src: string; kind: GroupKind; title: string; panels: Panel[]; closed: boolean }
  /**
   * Any other `:::name Title` block, shown as its body under its title: `steps`, `stats` and `tree`
   * (their lists are `steps`, `stats` and `tree` blocks), a group without members, and a name outside
   * omp's vocabulary (`name` as written).
   */
  | { t: "div"; src: string; name: string; title: string; blocks: Block[]; closed: boolean }
  /** A list in a `:::steps` block. `start`: its first step's number, counted through the whole block. */
  | { t: "steps"; src: string; start: number; items: Step[] }
  /** A list in a `:::stats` block: a tile per item. */
  | { t: "stats"; src: string; tiles: Stat[] }
  /** A list in a `:::tree` block: its items as nodes, their nested lists as children. */
  | { t: "tree"; src: string; nodes: TreeNode[] };

export interface ListItem {
  task?: boolean;
  checked?: boolean;
  blocks: Block[];
}

/** omp's callouts. Aliases: `info` is a note, `hint` a tip, `warn` a warning, `danger` and `error` a caution. */
export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution" | "insight";
/** A group of panels (`grid` is cards); its members are `tab`, `column` and `card` blocks. */
export type GroupKind = "tabs" | "columns" | "cards";

export interface Panel {
  /** The member's title ("" for none). */
  title: string;
  /** The member's source, opener to closer. */
  src: string;
  blocks: Block[];
}

/** A step's status: `✓` (`✔`, `[x]`) done, `✗` (`✘`, `[!]`) failed, `○` (`[ ]`) pending; a task box counts, no mark is pending. */
export type StepStatus = "done" | "failed" | "pending";

export interface Step {
  status: StepStatus;
  /** The item's blocks without its status mark. */
  blocks: Block[];
}

/** A stat tile: `value · label`, or `before → after · label` (`->` too). Values and label are inline Markdown. */
export interface Stat {
  /** The value; after a change, the new one ("" while it streams in). */
  value: string;
  /** The value before a change. */
  before?: string;
  /** What is measured ("" for none). */
  label: string;
  /** The change in percent, rounded: when both values start with a number in the same units, the first not 0, and it rounds to something. */
  delta?: number;
}

export interface TreeNode {
  /** The item's first paragraph, inline Markdown ("" for none). */
  label: string;
  /** A folder: its label ends in `/`, or it has children. */
  dir: boolean;
  /** The item's other blocks. */
  blocks: Block[];
  children: TreeNode[];
}

// `s` on the two that capture what follows a marker: `.` would refuse U+2028/U+2029, so such a line failed to match after
// the marker and the engine tried every way to split the blanks and the text before giving up (quadratic).
const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^\s`]*)?.*$/s;
/** An ATX heading's opening: up to three spaces, one to six `#` and a blank. Its text is cut by `headingText`. */
const HEADING_OPEN = /^ {0,3}(#{1,6})\s+/;
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])\s+(.*)$/s;
const MATH_OPEN = /^ {0,3}(\$\$|\\\[)(.*)$/;
/** A line that is nothing but a display-math delimiter: it also ends a paragraph. */
const MATH_DELIM = /^ {0,3}(\$\$|\\\[)\s*$/;
/** What follows the `$$` of a line opening with omp's reference to an image (`$$IMG1$$ …`) or its
 *  placeholder of a secret (`$$NAME_K3J9…:M$$ …`): prose, not math. */
const REF_HEAD = /^(?:(?:IMG|VID|ATT|MDL|SEC)[1-9][0-9]{0,8}|(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?)\$\$/;

/** JS's `\s` for a UTF-16 unit (a NaN, past the end of the text, is none). */
const isSpace = (c: number): boolean => (c < 128 ? c === 32 || (c >= 9 && c <= 13) : /\s/.test(String.fromCharCode(c)));

/**
 * A thematic break: after at most three spaces, three or more `-`, `*` or `_` (one kind) with blanks
 * anywhere between. Read as a scan: `(?:\s*\1){2,}` cost ~200 ns a character on a long line of markers.
 */
function isRule(line: string): boolean {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  const mark = line.charCodeAt(i);
  if (mark !== 45 && mark !== 42 && mark !== 95) return false;
  let marks = 0;
  for (; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === mark) marks++;
    else if (!isSpace(c)) return false;
  }
  return marks >= 3;
}

const skipBlanks = (s: string, i: number): number => {
  while (isSpace(s.charCodeAt(i))) i++;
  return i;
};

/**
 * A table's separator row, `|---|:-:|`: dash cells (`:` may touch either end of the dashes) split by pipes,
 * and a pipe may open and close the row. Read as a scan: `\s*\|?\s*` as a regex splits a run of blanks every
 * way it can (quadratic), and a long row costs ~0.5 µs a cell.
 */
function isSeparator(line: string): boolean {
  let i = skipBlanks(line, 0);
  if (line.charCodeAt(i) === 124) i = skipBlanks(line, i + 1);
  for (;;) {
    if (line.charCodeAt(i) === 58) i++;
    const dashes = i;
    while (line.charCodeAt(i) === 45) i++;
    if (i === dashes) return false;
    if (line.charCodeAt(i) === 58) i++;
    i = skipBlanks(line, i);
    if (i >= line.length) return true;
    if (line.charCodeAt(i) !== 124) return false;
    i = skipBlanks(line, i + 1);
    if (i >= line.length) return true;
  }
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "`") {
      inCode = !inCode;
      cur += c;
    } else if (c === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * The text of an ATX heading, `rest` being what follows its opening: the blanks at the end go, then
 * the closing `#`s (`## Title ##`), then the blanks before them. Cut from the end, not matched with
 * `(.*?)\s*#*\s*$`: that regex retries its tail at every position, which is cubic in a run of blanks.
 */
function headingText(rest: string): string {
  const s = rest.trimEnd();
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 35) end--;
  return s.slice(0, end).trimEnd();
}

/** A line that ends the paragraph or list item above it. A `:::` line (an opener, or a closer that closes nothing there) does too. */
function isBlockStart(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING_OPEN.test(line) ||
    isRule(line) ||
    /^ {0,3}>/.test(line) ||
    LIST_ITEM.test(line) ||
    MATH_DELIM.test(line) ||
    colonKind(line) !== 0 ||
    DETAILS_OPEN.test(line)
  );
}

/**
 * Whether `line` closes the fence opened with `marker`: after blanks, a run of fence characters
 * starting with the marker's character at least as many times, then blanks only.
 */
function closesFence(line: string, marker: string): boolean {
  const mark = marker.charCodeAt(0);
  const start = skipBlanks(line, 0);
  let i = start;
  while (line.charCodeAt(i) === 96 || line.charCodeAt(i) === 126) i++;
  if (i - start < marker.length) return false;
  for (let k = start; k < start + marker.length; k++) if (line.charCodeAt(k) !== mark) return false;
  return skipBlanks(line, i) >= line.length;
}

/**
 * A display-math block starting at `lines[start]` (`open` is the delimiter and what follows it on
 * that line), or null when the text is ordinary prose that merely begins with `$$` (a shell's PID,
 * a price list): a closing delimiter must come before the next blank line. A delimiter alone on
 * its line that is never closed is the streaming case (`open`) until a blank line shows it isn't.
 * `noCloser`: per closing delimiter, the line (a blank one, or the end) up to which a scan met none:
 * an opener before it would meet none either, so it doesn't scan again (a blank-free stretch of
 * `\[` lines took quadratic time).
 */
function parseMath(doc: Doc, start: number, to: number, open: string, rest: string, noCloser: Record<string, number>): { block: Block; next: number } | null {
  const { lines } = doc;
  const close = open === "$$" ? "$$" : "\\]";
  if (open === "$$" && REF_HEAD.test(rest)) return null;
  const tail = rest.trimEnd();
  if (tail.endsWith(close)) {
    // `$$ x $$` on one line
    const tex = tail.slice(0, -close.length).trim();
    if (tex) return { block: { t: "math", src: lines[start] ?? "", tex, open: false }, next: start + 1 };
  }
  const bare = tail.trim() === "";
  // Running into the end unclosed is only a failure for an opener with text after it (a bare one is still waiting for its math).
  const dead = noCloser[close] ?? 0;
  if (start < dead && (dead < to || !bare)) return null;
  const body: string[] = [];
  if (!bare) body.push(tail);
  for (let i = start + 1; i < to; i++) {
    const l = lines[i] ?? "";
    if (l.trim() === "") {
      noCloser[close] = i;
      return null;
    }
    const t = l.trimEnd();
    if (t.endsWith(close)) {
      const last = t.slice(0, -close.length);
      if (last.trim()) body.push(last);
      const tex = body.join("\n").trim();
      return tex ? { block: { t: "math", src: srcOf(doc, start, i + 1), tex, open: false }, next: i + 1 } : null;
    }
    body.push(l);
  }
  // Unclosed: only a bare delimiter can still be waiting for its math.
  if (bare) return { block: { t: "math", src: srcOf(doc, start, to), tex: body.join("\n"), open: true }, next: to };
  noCloser[close] = to;
  return null;
}

/**
 * Quotes and list items inside one another are read as such this many levels deep; past that a line
 * is plain text. Documents stop at a handful of levels, while `> > > …` or `- - - …` would otherwise
 * recurse once per marker (a stack overflow, and every level re-reads the rest of the line).
 */
const MAX_BLOCK_DEPTH = 16;

/** The blocks of a Markdown text; its unfinished tail (an open fence, a half-typed table) reads as what it is becoming. */
export function parseBlocks(text: string): Block[] {
  const doc = docOf(text.replace(/\r\n?/g, "\n"));
  return blocksIn(doc, 0, doc.lines.length, 0, TOP);
}

/** The blocks of a container's own text (a quote's, a list item's). */
function blocksAt(text: string, depth: number): Block[] {
  const doc = docOf(text);
  return blocksIn(doc, 0, doc.lines.length, depth, TOP);
}

/**
 * A text read as lines: its lines, the text, and where each line starts in it (once a block's source needs it),
 * so a block's source is cut out of the text (`srcOf`) rather than joined from its lines, which a block nested in
 * others would do once per level. `details`: where its `<details>` blocks close (`detailsCloses`), once one asks.
 */
interface Doc {
  lines: string[];
  text: string;
  starts?: number[];
  details?: Map<number, DetailsEnd | null>;
}

function docOf(text: string): Doc {
  // Most list items are one line.
  return { lines: text.includes("\n") ? text.split("\n") : [text], text };
}

/** The source of the lines from `from` up to `to`. */
function srcOf(doc: Doc, from: number, to: number): string {
  const { lines, text } = doc;
  if (to <= from) return "";
  if (from === 0 && to === lines.length) return text;
  if (!doc.starts) {
    doc.starts = [];
    let at = 0;
    for (const line of lines) {
      doc.starts.push(at);
      at += line.length + 1;
    }
  }
  return text.slice(doc.starts[from], to < lines.length ? doc.starts[to]! - 1 : text.length);
}

/**
 * Where blocks are read: `parent`, the line of the `:::` block whose body they are in (-1 at the top of a text);
 * `inner`, what that block's scan, or an enclosing one's, learned about the openers in it (`scanBlock`).
 */
interface Scope {
  parent: number;
  inner?: Map<number, Inner>;
}

const TOP: Scope = { parent: -1 };

/** A group's body being read: its members' panels, which the blocks after each member join. */
interface GroupBody {
  member: MemberName;
  panels: Panel[];
}

/** The blocks of the lines from `from` up to `to`: a text, or the body of a rich block in it (read in place, never copied). */
function blocksIn(doc: Doc, from: number, to: number, depth: number, scope: Scope, group?: GroupBody): Block[] {
  const { lines } = doc;
  const blocks: Block[] = [];
  // Where blocks go: in a group's body, the panel of the member before them.
  let sink = blocks;
  let noCloser: Record<string, number> | undefined;
  let i = from;
  while (i < to) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i++;
      continue;
    }
    const lead = leadAt(line);
    const colons = lead === 58 && depth < MAX_BLOCK_DEPTH ? colonKind(line) : 0;
    if (colons < 0) {
      // A closer that closes nothing here: its block ended before it, or it never had one.
      i++;
      continue;
    }
    if (colons > 0) {
      const opener = openerOf(line);
      const name = directiveName(opener.name);
      const title = titleOf(opener.rest);
      const { extent, body } = blockAt(doc, scope, i, to, colons);
      if (name !== undefined && isMember(name)) {
        if (group?.member === name) {
          const panel: Panel = { title, src: srcOf(doc, i, extent.end), blocks: blocksIn(doc, i + 1, extent.bodyEnd, depth + 1, body) };
          group.panels.push(panel);
          sink = panel.blocks;
          i = extent.end;
        } else {
          const implicit = implicitGroup(doc, scope, i, to, depth, name, { title, extent, body });
          sink.push(implicit.block);
          i = implicit.next;
        }
        continue;
      }
      sink.push(directiveBlock(doc, i, { title, extent, body }, depth, name, opener.name));
      i = extent.end;
      continue;
    }
    if (lead === 60 && depth < MAX_BLOCK_DEPTH && DETAILS_OPEN.test(line)) {
      const fold = detailsBlock(doc, i, to, depth, scope);
      sink.push(fold.block);
      i = fold.next;
      continue;
    }
    const math = MATH_OPEN.exec(line);
    if (math) {
      const block = parseMath(doc, i, to, math[1]!, math[2] ?? "", (noCloser ??= {}));
      if (block) {
        sink.push(block.block);
        i = block.next;
        continue;
      }
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[2] ?? "```";
      const start = i;
      const body: string[] = [];
      i++;
      let open = true;
      while (i < to) {
        const l = lines[i] ?? "";
        if (closesFence(l, marker)) {
          open = false;
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      sink.push({ t: "code", src: srcOf(doc, start, i), lang: fence[3] || undefined, code: body.join("\n"), open });
      continue;
    }
    const h = HEADING_OPEN.exec(line);
    if (h) {
      sink.push({ t: "h", src: line, level: h[1]!.length, text: headingText(line.slice(h[0].length)) });
      i++;
      continue;
    }
    if (isRule(line)) {
      sink.push({ t: "hr", src: line });
      i++;
      continue;
    }
    if (depth < MAX_BLOCK_DEPTH && /^ {0,3}>/.test(line)) {
      const start = i;
      const inner: string[] = [];
      while (i < to && /^ {0,3}>/.test(lines[i] ?? "")) {
        inner.push((lines[i] ?? "").replace(/^ {0,3}> ?/, ""));
        i++;
      }
      const src = srcOf(doc, start, i);
      // `> [!NOTE] Title`: a callout, the rest of the quote its body.
      const alert = ALERT.exec(inner[0] ?? "");
      const kind = alert ? directiveName(alert[1]!) : undefined;
      if (alert && kind !== undefined && isCallout(kind)) {
        sink.push({ t: "callout", src, kind, title: alert[2]!.trim(), blocks: blocksAt(inner.slice(1).join("\n"), depth + 1), closed: false });
      } else sink.push({ t: "quote", src, blocks: blocksAt(inner.join("\n"), depth + 1) });
      continue;
    }
    const li = depth < MAX_BLOCK_DEPTH ? LIST_ITEM.exec(line) : null;
    if (li) {
      const start = i;
      const ordered = /\d/.test(li[2] ?? "");
      const baseIndent = li[1]!.length;
      const items: ListItem[] = [];
      let cur: string[] | null = null;
      // The current item's content column: its continuation lines lose up to this many leading blanks, so a list
      // nested in it keeps its own indentation (`- a` / `  - b` / `    - c` nests three deep).
      let column = 0;
      const flush = () => {
        if (!cur) return;
        let first = cur[0] ?? "";
        let task: boolean | undefined;
        let checked: boolean | undefined;
        const tm = /^\[([ xX])\]\s+/.exec(first);
        if (tm) {
          task = true;
          checked = tm[1] !== " ";
          first = first.slice(tm[0].length);
        }
        items.push({ task, checked, blocks: blocksAt([first, ...cur.slice(1)].join("\n"), depth + 1) });
      };
      while (i < to) {
        const l = lines[i] ?? "";
        const m = LIST_ITEM.exec(l);
        if (m && m[1]!.length <= baseIndent + 1 && /\d/.test(m[2] ?? "") === ordered) {
          flush();
          cur = [m[3] ?? ""];
          // After the marker, one to four blanks lead to the text (more: the text starts after one).
          const blanks = l.length - m[1]!.length - m[2]!.length - (m[3] ?? "").length;
          column = m[1]!.length + m[2]!.length + (blanks > 4 || !m[3] ? 1 : blanks);
          i++;
          continue;
        }
        if (l.trim() === "") {
          // Blank line: continue the list only if the next line is indented or another item.
          const next = i + 1 < to ? (lines[i + 1] ?? "") : "";
          const nm = LIST_ITEM.exec(next);
          if ((nm && nm[1]!.length <= baseIndent + 1) || /^\s{2,}\S/.test(next)) {
            cur?.push("");
            i++;
            continue;
          }
          break;
        }
        if (/^\s{2,}/.test(l) || (cur && !isBlockStart(l))) {
          let k = 0;
          while (k < column && (l.charCodeAt(k) === 32 || l.charCodeAt(k) === 9)) k++;
          cur?.push(l.slice(k));
          i++;
          continue;
        }
        break;
      }
      flush();
      sink.push({ t: "list", src: srcOf(doc, start, i), ordered, start: ordered ? Number.parseInt(li[2] ?? "1", 10) || 1 : 1, items });
      continue;
    }
    // table: header row followed by a separator row
    const below = i + 1 < to ? (lines[i + 1] ?? "") : "";
    if (line.includes("|") && isSeparator(below) && below.includes("-")) {
      const start = i;
      const head = splitRow(line);
      const align = splitRow(below).map((c) => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : undefined;
      });
      i += 2;
      const rows: string[][] = [];
      while (i < to && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitRow(lines[i] ?? ""));
        i++;
      }
      sink.push({ t: "table", src: srcOf(doc, start, i), head, align, rows });
      continue;
    }
    // paragraph
    const start = i;
    const para: string[] = [];
    while (i < to) {
      const l = lines[i] ?? "";
      if (l.trim() === "" || (para.length > 0 && isBlockStart(l))) break;
      para.push(l);
      i++;
    }
    sink.push({ t: "p", src: srcOf(doc, start, i), text: para.join("\n") });
  }
  return blocks;
}

// ---------- omp's rich blocks ----------

type MemberName = "tab" | "column" | "card";
/** A directive's name in omp's vocabulary, aliases resolved. */
type DirectiveName = CalloutKind | GroupKind | MemberName | "details" | "steps" | "stats" | "tree";

const CALLOUTS: Readonly<Partial<Record<DirectiveName, true>>> = { note: true, tip: true, important: true, warning: true, caution: true, insight: true };
const isCallout = (name: DirectiveName): name is CalloutKind => CALLOUTS[name] === true;
const isMember = (name: DirectiveName): name is MemberName => name === "tab" || name === "column" || name === "card";
const MEMBER_OF: Readonly<Record<GroupKind, MemberName>> = { tabs: "tab", columns: "column", cards: "card" };
const GROUP_OF: Readonly<Record<MemberName, GroupKind>> = { tab: "tabs", column: "columns", card: "cards" };

/** Lowercase names and aliases → name (omp's `NAMES`). */
const DIRECTIVE_NAMES: Readonly<Record<string, DirectiveName>> = {
  note: "note",
  tip: "tip",
  important: "important",
  warning: "warning",
  caution: "caution",
  insight: "insight",
  details: "details",
  tabs: "tabs",
  tab: "tab",
  columns: "columns",
  column: "column",
  steps: "steps",
  stats: "stats",
  tree: "tree",
  cards: "cards",
  card: "card",
  info: "note",
  hint: "tip",
  warn: "warning",
  danger: "caution",
  error: "caution",
  fold: "details",
  timeline: "steps",
  metrics: "stats",
  grid: "cards",
};

/** A directive's or alert's name resolved (ASCII case-insensitive); undefined outside omp's vocabulary. */
function directiveName(word: string): DirectiveName | undefined {
  const key = word.toLowerCase();
  return Object.hasOwn(DIRECTIVE_NAMES, key) ? DIRECTIVE_NAMES[key] : undefined;
}

const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = (c: number): boolean => isLetter(c) || (c >= 48 && c <= 57) || c === 45;

/**
 * The `:::` line `line` is, as omp reads one: three or more colons after at most three spaces, then blanks, then
 * a name (a letter, then letters, digits and `-`) ending at a blank, a `[` or the line's end: an opener of that
 * many colons; or nothing: a closer, its count negated. 0 for any other line (`::: {.note}`, `:::5`).
 */
function colonKind(line: string): number {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  const start = i;
  while (line.charCodeAt(i) === 58) i++;
  const colons = i - start;
  if (colons < 3) return 0;
  while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) i++;
  if (i === line.length) return -colons;
  if (!isLetter(line.charCodeAt(i))) return 0;
  do i++;
  while (isNameChar(line.charCodeAt(i)));
  const after = line.charCodeAt(i);
  return i === line.length || after === 32 || after === 9 || after === 91 ? colons : 0;
}

/** The name an opener line (`colonKind` above 0) gives, as written, and what follows it. */
function openerOf(line: string): { name: string; rest: string } {
  let i = 0;
  // Spaces, the colons and blanks: the name starts at the first letter.
  while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 58 || line.charCodeAt(i) === 9) i++;
  const start = i;
  while (isNameChar(line.charCodeAt(i))) i++;
  return { name: line.slice(start, i), rest: line.slice(i) };
}

/** A directive's title: what follows its name, trimmed, a `[…]` around it taken off. */
function titleOf(rest: string): string {
  const title = rest.trim();
  return title.startsWith("[") && title.endsWith("]") ? title.slice(1, -1).trim() : title;
}

/** The code of a line's first character within its first three columns; 0 for a line blank there (indented four or more). */
function leadAt(line: string): number {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  const c = line.charCodeAt(i);
  return c === 32 || Number.isNaN(c) ? 0 : c;
}

/**
 * The colon counts of the blocks open in a body, the body's own block outermost (level 0), and which one
 * a closer closes (omp's `closedIndex`), answered without scanning all of them: the innermost level of
 * each count is at hand, and the fewest colons up to each level tells at once whether one opened with
 * fewer is open; the scan for it stops there, and every level it passed closes with it.
 */
class OpenBlocks {
  private readonly colons: number[] = [];
  /** Per level: the fewest colons up to it. */
  private readonly fewest: number[] = [];
  /** Per level: the next level out opened with as many colons, -1 for none. */
  private readonly outer: number[] = [];
  /** Colons → the innermost level opened with as many. */
  private readonly innermost = new Map<number, number>();

  constructor(colons: number) {
    this.push(colons);
  }

  push(colons: number): void {
    const level = this.colons.length;
    this.colons.push(colons);
    this.fewest.push(level === 0 ? colons : Math.min(colons, this.fewest[level - 1]!));
    this.outer.push(this.innermost.get(colons) ?? -1);
    this.innermost.set(colons, level);
  }

  /** The level a closer of `colons` colons closes: the innermost opened with as many, else the innermost opened with fewer; -1 for none. */
  closedBy(colons: number): number {
    const same = this.innermost.get(colons);
    if (same !== undefined) return same;
    let level = this.colons.length - 1;
    if (this.fewest[level]! >= colons) return -1;
    while (this.colons[level]! >= colons) level--;
    return level;
  }

  /** Closes `level` and every level inside it. */
  close(level: number): void {
    while (this.colons.length > level) {
      const colons = this.colons.pop()!;
      const outer = this.outer.pop()!;
      this.fewest.pop();
      if (outer < 0) this.innermost.delete(colons);
      else this.innermost.set(colons, outer);
    }
  }
}

/** Where a `:::` block ends: its body's end and the line after the block (indices into its lines), and whether a closer ended it. */
interface Extent {
  bodyEnd: number;
  end: number;
  closed: boolean;
}

/** What a `:::` block's scan learned about an opener in its body: the line of the opener it sat on, and the line of its closer (-1: none closed it). */
interface Inner {
  parent: number;
  close: number;
}

/**
 * Where the block opened with `colons` colons at `lines[at]` ends: omp's closer rules over the lines of its
 * container (up to `to`). An opener inside nests, a name outside the vocabulary too (so its closer stays its own);
 * a closer closes the innermost block open opened with exactly as many colons, else the innermost opened with
 * fewer, else nothing; colon lines inside fenced code are code. Unclosed, the block runs to the end of its
 * container, as it does while it streams. On the way it notes each opener inside, with the one it sat on and the
 * closer that closed it (`inner`): the blocks nested in this one end there, without a scan of their own (`blockAt`).
 */
function scanBlock(lines: string[], at: number, to: number, colons: number): { extent: Extent; inner?: Map<number, Inner> } {
  // Made at the first opener inside: until then the block alone is open.
  let open: OpenBlocks | undefined;
  let inner: Map<number, Inner> | undefined;
  /** Per open level: the line of its opener. */
  const openers = [at];
  let fence: string | undefined;
  for (let i = at + 1; i < to; i++) {
    const line = lines[i] ?? "";
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    const lead = leadAt(line);
    if (lead === 58) {
      const kind = colonKind(line);
      if (kind > 0) {
        (inner ??= new Map()).set(i, { parent: openers[openers.length - 1]!, close: -1 });
        (open ??= new OpenBlocks(colons)).push(kind);
        openers.push(i);
      } else if (kind < 0) {
        const level = open ? open.closedBy(-kind) : colons <= -kind ? 0 : -1;
        if (level === 0) return { extent: { bodyEnd: i, end: i + 1, closed: true }, inner };
        if (level > 0) {
          // Closed here; the ones inside it end with it, unclosed.
          inner!.get(openers[level]!)!.close = i;
          open!.close(level);
          openers.length = level;
        }
      }
    } else if (lead === 96 || lead === 126) fence = FENCE.exec(line)?.[2];
  }
  return { extent: { bodyEnd: to, end: to, closed: false }, inner };
}

/**
 * Where the `:::` block at `lines[at]` ends within its container (up to `to`), and the scope its body is read in.
 * When the scan of an enclosing block noted its opener as sitting on the block it is read in, that scan already
 * ran this block's own scan's course and its notes tell where it ends: the scans differ only once an outer block
 * closes, which ends this block's container there too. So nested blocks are read with one scan, not one per level.
 * Otherwise it scans: an opener-looking line that is no block here sat in between (in a list item, a table), or
 * that scan took its line for fenced code.
 */
function blockAt(doc: Doc, scope: Scope, at: number, to: number, colons: number): { extent: Extent; body: Scope } {
  const noted = scope.inner?.get(at);
  if (noted && noted.parent === scope.parent) {
    const closed = noted.close >= 0 && noted.close < to;
    const extent = closed ? { bodyEnd: noted.close, end: noted.close + 1, closed } : { bodyEnd: to, end: to, closed };
    return { extent, body: { parent: at, inner: scope.inner } };
  }
  const scan = scanBlock(doc.lines, at, to, colons);
  return { extent: scan.extent, body: { parent: at, inner: scan.inner } };
}

/** A `:::` block found: its title, where it ends, and the scope its body is read in. */
interface Found {
  title: string;
  extent: Extent;
  body: Scope;
}

/** The block a `:::name Title` opener at `lines[at]` makes (a group member's aside); `written` is the name as written. */
function directiveBlock(doc: Doc, at: number, found: Found, depth: number, name: Exclude<DirectiveName, MemberName> | undefined, written: string): Block {
  const { title, extent, body } = found;
  const src = srcOf(doc, at, extent.end);
  const { bodyEnd, closed } = extent;
  if (name === "tabs" || name === "columns" || name === "cards") {
    const group: GroupBody = { member: MEMBER_OF[name], panels: [] };
    const leading = blocksIn(doc, at + 1, bodyEnd, depth + 1, body, group);
    const first = group.panels[0];
    // Without a member, its body shows as it is.
    if (!first) return { t: "div", src, name, title, blocks: leading, closed };
    first.blocks.unshift(...leading);
    return { t: "group", src, kind: name, title, panels: group.panels, closed };
  }
  const blocks = blocksIn(doc, at + 1, bodyEnd, depth + 1, body);
  // A name omp doesn't know: the body shows as it is, never lost.
  if (name === undefined) return { t: "div", src, name: written, title, blocks, closed };
  if (name === "details") return { t: "fold", src, title, blocks, closed, expanded: false };
  if (name === "steps" || name === "stats" || name === "tree") return { t: "div", src, name, title, blocks: listsAs(name, blocks), closed };
  return { t: "callout", src, kind: name, title, blocks, closed };
}

/**
 * A `tab` (`column`, `card`) block outside a body of its group's, with the sibling blocks of its name
 * after it that only blank lines separate from it, while each before was closed: an implicit group (of
 * one for a lone block), as omp forms it.
 */
function implicitGroup(doc: Doc, scope: Scope, at: number, to: number, depth: number, name: MemberName, first: Found): { block: Block; next: number } {
  const { lines } = doc;
  const panels: Panel[] = [{ title: first.title, src: srcOf(doc, at, first.extent.end), blocks: blocksIn(doc, at + 1, first.extent.bodyEnd, depth + 1, first.body) }];
  let { end, closed } = first.extent;
  while (closed) {
    let next = end;
    while (next < to && (lines[next] ?? "").trim() === "") next++;
    const line = next < to ? (lines[next] ?? "") : "";
    const colons = colonKind(line);
    if (colons <= 0) break;
    const opener = openerOf(line);
    if (directiveName(opener.name) !== name) break;
    const { extent, body } = blockAt(doc, scope, next, to, colons);
    panels.push({ title: titleOf(opener.rest), src: srcOf(doc, next, extent.end), blocks: blocksIn(doc, next + 1, extent.bodyEnd, depth + 1, body) });
    end = extent.end;
    closed = extent.closed;
  }
  return { block: { t: "group", src: srcOf(doc, at, end), kind: GROUP_OF[name], title: "", panels, closed }, next: end };
}

/** A `:::steps`, `:::stats` or `:::tree` body with each list in it as steps (numbered through the body), tiles or nodes; its other blocks stay. */
function listsAs(name: "steps" | "stats" | "tree", blocks: Block[]): Block[] {
  let steps = 0;
  return blocks.map((b): Block => {
    if (b.t !== "list") return b;
    if (name === "stats") return { t: "stats", src: b.src, tiles: b.items.map(statOf) };
    if (name === "tree") return { t: "tree", src: b.src, nodes: b.items.map(nodeOf) };
    const start = steps + 1;
    steps += b.items.length;
    return { t: "steps", src: b.src, start, items: b.items.map(stepOf) };
  });
}

/** A step's status mark (omp's `STEP_MARKER`); a mark alone counts while the rest of its item streams in. */
const STEP_MARK = /^(✓|✔|\[[xX]\]|✗|✘|\[!\]|○|\[ \])(?:\s+|$)/;
const STEP_STATUS: Readonly<Record<string, StepStatus>> = {
  "✓": "done",
  "✔": "done",
  "[x]": "done",
  "[X]": "done",
  "✗": "failed",
  "✘": "failed",
  "[!]": "failed",
  "○": "pending",
  "[ ]": "pending",
};

/** A step from a list item: its status from its task box or its leading mark (none: pending), the mark taken off its text. */
function stepOf(item: ListItem): Step {
  if (item.task) return { status: item.checked ? "done" : "pending", blocks: item.blocks };
  const first = item.blocks[0];
  const mark = first?.t === "p" ? STEP_MARK.exec(first.text) : null;
  if (first?.t !== "p" || !mark) return { status: "pending", blocks: item.blocks };
  const blocks = item.blocks.slice(1);
  const text = first.text.slice(mark[0].length);
  if (text) blocks.unshift({ ...first, text });
  return { status: STEP_STATUS[mark[1]!] ?? "pending", blocks };
}

/** Where `before → after` turns: an arrow (`->` too) after a blank, before a blank or the end (the value after it still streaming in). */
const STAT_ARROW = /\s(?:→|->)(?:\s|$)/;
/** A value read as a number and its units. */
const STAT_NUMBER = /^([-+]?\d+(?:\.\d+)?)(.*)$/s;

/** A stat tile from a list item's paragraphs, on one line: `value · label` (the last ` · ` cuts), the value `before → after`. */
function statOf(item: ListItem): Stat {
  let source = "";
  for (const b of item.blocks) {
    if (b.t !== "p") continue;
    for (const line of b.text.split("\n")) {
      const part = line.trim();
      if (part) source = source ? `${source} ${part}` : part;
    }
  }
  let value = source;
  let label = "";
  const cut = source.lastIndexOf(" · ");
  if (cut >= 0) {
    value = source.slice(0, cut);
    label = source.slice(cut + 3).trim();
  } else if (source.endsWith(" ·")) value = source.slice(0, -2);
  const arrow = STAT_ARROW.exec(value);
  if (!arrow) return { value: value.trim(), label };
  const before = value.slice(0, arrow.index).trim();
  const after = value.slice(arrow.index + arrow[0].length).trim();
  const delta = statDelta(inlineText(before), inlineText(after));
  return delta === undefined ? { value: after, before, label } : { value: after, before, label, delta };
}

/**
 * The change from `before` to `after` in percent, rounded (omp's `statDelta`): only when both start with
 * a number, their units (the rest) match and `before`'s number isn't 0; undefined when it rounds to 0.
 */
function statDelta(before: string, after: string): number | undefined {
  const from = STAT_NUMBER.exec(before.trim());
  const to = STAT_NUMBER.exec(after.trim());
  if (!from || !to || from[2]!.trim() !== to[2]!.trim()) return undefined;
  const base = Number(from[1]);
  if (base === 0) return undefined;
  const pct = Math.round(((Number(to[1]) - base) / base) * 100);
  return pct === 0 ? undefined : pct;
}

/** The plain text of inline Markdown: what a stat's numbers and a tree node's `/` are read from. */
function inlineText(src: string): string {
  let out = "";
  const walk = (nodes: Inline[]) => {
    for (const n of nodes) {
      if (n.t === "strong" || n.t === "em" || n.t === "del" || n.t === "mark" || n.t === "link") walk(n.c);
      else if (n.t === "text" || n.t === "code" || n.t === "fresh") out += n.v;
      else if (n.t === "math") out += n.tex;
      else if (n.t === "image") out += n.alt;
      else if (n.t === "tag") out += n.raw;
      else if (n.t === "secret") out += n.token;
      else if (n.t === "ref") out += `$$${n.kind}${n.n}$$`;
      else out += " ";
    }
  };
  walk(parseInline(src));
  return out;
}

/** A tree node from a list item: its first paragraph is the label, its lists' items the children, the rest its blocks. */
function nodeOf(item: ListItem): TreeNode {
  let label: string | undefined;
  const blocks: Block[] = [];
  const children: TreeNode[] = [];
  for (const b of item.blocks) {
    if (b.t === "list") for (const child of b.items) children.push(nodeOf(child));
    else if (label === undefined && b.t === "p") label = b.text;
    else blocks.push(b);
  }
  const text = label ?? "";
  return { label: text, dir: children.length > 0 || inlineText(text).trimEnd().endsWith("/"), blocks, children };
}

/** `> [!NOTE] Title`, as a quote's first line reads once its `>` is off. */
const ALERT = /^[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\](.*)$/s;
const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>/i;
const SUMMARY = /^[ \t]*<summary(?:\s[^>]*)?>(.*?)<\/summary>/i;
/** A `<details …>` or `</details>` tag's start; its `>` is looked up separately (`eachDetailsTag`). */
const DETAILS_TAG = /<(\/?)details(?=[\s>])/gi;
/** A tag's start in a `<summary>` (what only its own block's scan skips). */
const HAS_DETAILS_TAG = /<\/?details(?=[\s>])/i;
/** An HTML tag's start and name, where it starts (sticky). */
const TAG_NAME = /<\/?([A-Za-z][A-Za-z0-9-]*)/y;

/** Where a `<details>` block closes: the line of the `</details>` closing it, and the column that tag starts at. */
interface DetailsEnd {
  line: number;
  col: number;
}

/**
 * `<details>` at `lines[at]`, as omp reads it: its `<summary>` on the opener's line or the next is the
 * title, the body runs to the `</details>` closing it (nested ones counted, fenced code skipped; the
 * rest of the opener's or summary's line is body text), or unclosed to the end of its container.
 * Where it closes comes from one pass over its whole text (`detailsCloses`), so folds nested in folds
 * are not each scanned to the end, unless that pass read the block otherwise than its own scan does: a tag
 * in its summary, which only its own scan skips, or its line in what the pass took for fenced code.
 */
function detailsBlock(doc: Doc, at: number, to: number, depth: number, scope: Scope): { block: Block; next: number } {
  const { lines } = doc;
  const opener = lines[at] ?? "";
  const tag = DETAILS_OPEN.exec(opener)?.[0] ?? "";
  const expanded = /\sopen(?:[\s=>]|$)/i.test(tag);
  let row = at;
  let col = tag.length;
  let summary = SUMMARY.exec(opener.slice(col));
  if (!summary && opener.slice(col).trim() === "" && at + 1 < to) {
    summary = SUMMARY.exec(lines[at + 1] ?? "");
    if (summary) {
      row = at + 1;
      col = 0;
    }
  }
  let title = "";
  if (summary) {
    title = summaryText(summary[1] ?? "");
    col += summary[0].length;
  }
  const passed = summary && HAS_DETAILS_TAG.test(summary[0]) ? undefined : (doc.details ??= detailsCloses(lines)).get(at);
  const end = passed === undefined ? detailsEnd(lines, row, col, to) : passed && passed.line < to ? passed : null;
  if (end) {
    const blocks = detailsBody(doc, row, col, end.line, end.col, depth, scope);
    return { block: { t: "fold", src: srcOf(doc, at, end.line + 1), title, blocks, closed: true, expanded }, next: end.line + 1 };
  }
  return { block: { t: "fold", src: srcOf(doc, at, to), title, blocks: detailsBody(doc, row, col, to, -1, depth, scope), closed: false, expanded }, next: to };
}

/**
 * Where the `<details>` whose body starts at column `col` of line `row` closes, scanning its lines up to `to`:
 * the tag that brings the count of open ones (its own first) to 0; null when none does. Fenced code is skipped;
 * the rest of the opener's (or summary's) line is body text, never a fence.
 */
function detailsEnd(lines: string[], row: number, col: number, to: number): DetailsEnd | null {
  let open = 1;
  let fence: string | undefined;
  for (let j = row; j < to; j++) {
    const line = lines[j] ?? "";
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    if (j > row) {
      const lead = leadAt(line);
      fence = lead === 96 || lead === 126 ? FENCE.exec(line)?.[2] : undefined;
      if (fence !== undefined) continue;
    }
    let close = -1;
    eachDetailsTag(line, j === row ? col : 0, (at, closing) => {
      open += closing ? -1 : 1;
      if (open === 0) close = at;
      return open === 0;
    });
    if (close >= 0) return { line: j, col: close };
  }
  return null;
}

/**
 * Where the `<details>` block of each line opening one closes, for a whole text in one pass: `null` when
 * nothing closes it. A line in fenced code opens none. Tags pair up by counting, so the tag closing a block
 * is the one its own scan finds (`detailsEnd`), but for tags in its own summary, which only that scan skips.
 */
function detailsCloses(lines: string[]): Map<number, DetailsEnd | null> {
  const closes = new Map<number, DetailsEnd | null>();
  /** Per open tag: the line of the block it opens, -1 for one that opens none (not first on its line). */
  const open: number[] = [];
  let fence: string | undefined;
  lines.forEach((line, j) => {
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined;
      return;
    }
    const lead = leadAt(line);
    fence = lead === 96 || lead === 126 ? FENCE.exec(line)?.[2] : undefined;
    if (fence !== undefined) return;
    let opens = lead === 60 && DETAILS_OPEN.test(line);
    if (opens) closes.set(j, null);
    eachDetailsTag(line, 0, (at, closing) => {
      if (!closing) open.push(opens ? j : -1);
      else {
        const block = open.pop();
        if (block !== undefined && block >= 0) closes.set(block, { line: j, col: at });
      }
      opens = false;
      return false;
    });
  });
  return closes;
}

/**
 * Each `<details …>` and `</details>` tag of `line` from `from` on, in order, to `tag` (the column it starts
 * at, and whether it closes), until `tag` returns true. A tag counts once its `>` is found; that `>` is looked
 * up once for every tag before it, so a line of unfinished tags is read once.
 */
function eachDetailsTag(line: string, from: number, tag: (at: number, closing: boolean) => boolean): void {
  let gt = -1;
  DETAILS_TAG.lastIndex = from;
  for (let m = DETAILS_TAG.exec(line); m; m = DETAILS_TAG.exec(line)) {
    let end = m.index + m[0].length;
    if (line.charCodeAt(end) !== 62) {
      if (gt < end) gt = line.indexOf(">", end);
      if (gt < 0) return;
      end = gt;
    }
    if (tag(m.index, m[1] === "/")) return;
    DETAILS_TAG.lastIndex = end + 1;
  }
}

/** The blocks of a `<details>` body: from column `col` of line `row` to column `endCol` of line `end` (-1: up to line `end`). */
function detailsBody(doc: Doc, row: number, col: number, end: number, endCol: number, depth: number, scope: Scope): Block[] {
  const first = doc.lines[row] ?? "";
  if (end === row) return blocksAt(first.slice(col, endCol), depth + 1);
  const head = first.slice(col);
  const tail = endCol >= 0 ? (doc.lines[end] ?? "").slice(0, endCol) : "";
  // A fold is no `:::` block: what is noted about the openers of the block it is in holds in it (`blockAt`).
  if (head.trim() === "" && tail.trim() === "") return blocksIn(doc, row + 1, end, depth + 1, scope);
  return blocksAt(end > row + 1 ? `${head}\n${srcOf(doc, row + 1, end)}\n${tail}` : `${head}\n${tail}`, depth + 1);
}

/** A `<summary>`'s HTML as a fold's title: `<code>` becomes a code span, other tags go (omp draws formatting tags as such). */
function summaryText(html: string): string {
  let out = "";
  let from = 0;
  let gt = -1;
  for (let lt = html.indexOf("<"); lt >= 0; lt = html.indexOf("<", lt + 1)) {
    TAG_NAME.lastIndex = lt;
    const tag = TAG_NAME.exec(html);
    if (!tag) continue;
    if (gt < lt) gt = html.indexOf(">", lt);
    if (gt < 0) break;
    out += html.slice(from, lt) + (tag[1]!.toLowerCase() === "code" ? "`" : "");
    from = gt + 1;
    lt = gt;
  }
  return (out + html.slice(from)).trim();
}

/** A `<details>` or `<summary>` line, whose summary is cut off until its `</summary>` arrives. */
const SUMMARY_LINE = /^[ \t]*<(?:details|summary)\b/i;

/** Where the quote markers (`>` and the blanks after each) that `text` has at `i` end. */
function quoteMarkersEnd(text: string, i: number): number {
  while (text.charCodeAt(i) === 62) {
    i++;
    while (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9) i++;
  }
  return i;
}

/**
 * Whether the last line of a streaming text may still become a `:::` line, an alert's head (quote markers,
 * then `[`, `[!`, `[!NO`), a tag (`<det`, `</details`), a `<details>` or `<summary>` line whose `</summary>`
 * is still to come, or a list item (a marker alone is a paragraph until its blank arrives). Read as a scan:
 * the pattern `(?:>[ \t]*)+` took 70 ms on a line of 200 000 `> ` (each repeat of a group is a step the
 * engine keeps to backtrack to).
 */
function heldLine(line: string): boolean {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  const c = line.charCodeAt(i);
  if (c === 58) return true;
  if (c === 62) {
    i = quoteMarkersEnd(line, i);
    if (line.charCodeAt(i) === 91) {
      i++;
      if (line.charCodeAt(i) === 33) {
        i++;
        while (isNameChar(line.charCodeAt(i))) i++;
      }
    }
    return i === line.length;
  }
  if (c === 60) {
    let j = i + 1;
    if (line.charCodeAt(j) === 47) j++;
    while (isLetter(line.charCodeAt(j))) j++;
    if (j === line.length) return true;
  }
  if (SUMMARY_LINE.test(line)) return !/<\/summary>/i.test(line);
  // A list marker alone: `-`, `*`, `+`, or up to nine digits and `.` or `)`.
  i = 0;
  while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) i++;
  const m = line.charCodeAt(i);
  if (m === 45 || m === 42 || m === 43) return i + 1 === line.length;
  const digits = i;
  while (line.charCodeAt(i) >= 48 && line.charCodeAt(i) <= 57) i++;
  const end = line.charCodeAt(i);
  return i > digits && i - digits <= 9 && (end === 46 || end === 41) && i + 1 === line.length;
}

/**
 * What a streaming text shows: all of it, but for a last line that may still turn into a rich block's
 * opener or closer (`:::not` becoming `:::note`, `:::` becoming `:::tab B`, `> [!NO` an alert, `<det`
 * a `<details>`, a `<summary>` before its `</summary>`) or a list item (`-`, `2.`). That line is held
 * back until it ends, so no block shows as one thing and a token later as another.
 */
export function streamingShown(text: string): string {
  const start = text.lastIndexOf("\n") + 1;
  return heldLine(text.slice(start)) ? text.slice(0, start) : text;
}

// ---------- inline ----------

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  /** `==text==`: a highlight (an ask form's `<mark>`). */
  | { t: "mark"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "br" }
  /**
   * `![alt](src)` or an HTML `<img>` (`raw`: the tag as written): the renderer decides which sources it will
   * show. The size is the one the text asks for: a tag's `width` and `height`, GitLab's `{width=600 height=400}`.
   */
  | { t: "image"; alt: string; src: string; width?: number | `${number}%`; height?: number; raw?: string }
  /** `$x$`, `\(x\)` (inline) or `$$x$$` mid-paragraph (display). */
  | { t: "math"; tex: string; display: boolean }
  /** `$$IMG1$$`, `$$VID1$$`, `$$ATT1$$`, `$$MDL1$$`, `$$SEC1$$`: omp's typed reference to an image, video, attachment, model or secret of the session (omp's `WireReference`). */
  | { t: "ref"; kind: RefKind; n: number }
  /** `$$GITHUBTOKEN_K3J9…:M$$`: omp's keyed placeholder of a secret (`secrets/placeholder.ts`), drawn as a chip as omp draws it;
   *  `name` is the friendly name it carries, if any, `token` the placeholder as written (never the value). */
  | { t: "secret"; token: string; name?: string }
  /** `[INFERENCE]`: omp's inline tag (a claim the agent inferred, not observed), drawn as a pill; `raw` as written. */
  | { t: "tag"; name: InlineTag; raw: string }
  /** Streaming only: a just-arrived chunk of text that fades in (never produced by the parser). */
  | { t: "fresh"; key: number; v: string };

/** A picture of the text, as `parseInline` reads it. */
export type ImageNode = Extract<Inline, { t: "image" }>;

/** An `<img`, and nothing longer (`<imgs`). */
const IMG_OPEN = /<img(?=[\s/>])/iy;
/** One attribute of a tag. No value holds a `<`: a tag never closed is read up to the next one, not to the text's end. */
const TAG_ATTR = /\s*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"<]*)"|'([^'<]*)'|([^\s"'=<>`]+)))?/y;
const TAG_END = /\s*\/?>/y;
/** GitLab's size right after a picture. */
const IMAGE_SIZE = /\{\s*((?:(?:width|height)=[\w%"]{1,8}\s*){1,2})\}/y;

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'", nbsp: " " };

/** An HTML attribute's text: its common entities resolved (`&amp;` in an address). */
export const unescapeHtml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos|#39|#x27|nbsp);/gi, (_, name: string) => ENTITIES[name.toLowerCase()]!);

/** `600`, `600px` or `50%` (a width) as a picture's size; anything else is none. */
function sizeOf(value: string | undefined): number | `${number}%` | undefined {
  const m = /^\s*"?(\d{1,5})(px|%)?"?\s*$/.exec(value ?? "");
  const n = Number(m?.[1]);
  if (!(n > 0)) return undefined;
  return m?.[2] === "%" ? `${Math.min(n, 100)}%` : n;
}

/** What a picture's attributes say of its size. */
function sizes(at: Readonly<Record<string, string | undefined>>): Pick<ImageNode, "width" | "height"> {
  const width = sizeOf(at.width);
  const height = sizeOf(at.height);
  return { ...(width !== undefined && { width }), ...(typeof height === "number" && { height }) };
}

/** omp's inline tags (`INLINE_TAGS`), lowercase. */
export type InlineTag = "inference";
const INLINE_TAGS: readonly InlineTag[] = ["inference"];

/**
 * `[NAME]` of an inline tag at `src[i]` (ASCII case-insensitive), unless a `(` or `[` after it makes it
 * a link's text (omp's `inlineTagExtension`; a link's text is matched before this).
 */
function tagAt(src: string, i: number): InlineTag | undefined {
  for (const name of INLINE_TAGS) {
    const close = i + 1 + name.length;
    if (src.charCodeAt(close) !== 93) continue;
    let k = 0;
    while (k < name.length && (src.charCodeAt(i + 1 + k) | 32) === name.charCodeAt(k)) k++;
    const after = src.charCodeAt(close + 1);
    if (k === name.length) return after === 40 || after === 91 ? undefined : name;
  }
  return undefined;
}

/**
 * The inline tags `text` defines as link references (`[inference]: https://…` at a line's start, in a quote
 * too), space-separated ("" for none): there omp reads `[INFERENCE]` as a reference to that link, not as a
 * tag. Read line by line as a scan (a pattern repeating `(?:>[ \t]*)` backtracks through every `>`).
 */
export function definedTags(text: string): string {
  if (!text.includes("]:")) return "";
  let out = "";
  for (let start = 0; start >= 0; ) {
    let i = start;
    while (i < start + 3 && text.charCodeAt(i) === 32) i++;
    i = quoteMarkersEnd(text, i);
    if (text.charCodeAt(i) === 91) {
      const name = INLINE_TAGS.find((tag) => text.charCodeAt(i + 1 + tag.length) === 93 && text.charCodeAt(i + 2 + tag.length) === 58 && text.slice(i + 1, i + 1 + tag.length).toLowerCase() === tag);
      if (name && !out.split(" ").includes(name)) out = out ? `${out} ${name}` : name;
    }
    const next = text.indexOf("\n", i);
    start = next < 0 ? -1 : next + 1;
  }
  return out;
}

/** What an omp reference (`$$IMG1$$`) names. */
export type RefKind = "IMG" | "VID" | "ATT" | "MDL" | "SEC";
/** An omp reference, matched where it starts (omp's `REFERENCE_RE`, sticky). */
const REF_RE = new RegExp(REF_PATTERN, "y");
/** omp's keyed secret placeholder (`PLACEHOLDER_RE`: an optional friendly name, a key of 4+ characters, a case hint), sticky. */
const SECRET_RE = new RegExp(SECRET_PATTERN, "y");

/*
 * Inline parsing takes time linear in the text, whatever it holds. An opener that never closes
 * (`[`, `*`, `$`, `<http://` …) must not send every later opener of its kind scanning to the end
 * again, and nothing is copied off the front of the text per character: `[` × 400 000 took 89 s.
 * Where an opener looks for its closer, the search remembers its answer (`Ahead`), so each
 * stretch of text is searched once per kind of closer.
 */

/** A bare URL, matched where it starts (sticky: no copy of the rest of the text). */
const URL_RE = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]]/y;
/** Two words with blanks between them, as in `$5 and got 5$`. Two letters on each side tell as well as more, and don't backtrack over a long run of them. */
const PROSE_RE = /[A-Za-z]{2}\s+[A-Za-z]{2}/;

const table = (chars: string): Uint8Array => {
  const t = new Uint8Array(128);
  for (const ch of chars) t[ch.charCodeAt(0)] = 1;
  return t;
};
/** The ASCII characters `parseInline` has to look at; the rest of a text is passed over unread. */
const MARKS = table("\\`*_~$[!<\nh=");
/** What a backslash escapes. */
const ESCAPABLE = table("\\`*_{}[]()#+-.!|~<>$=");

/** JS's `\w`. */
const isWord = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

type Find = (src: string, p: number) => number;

/** The first match of the global `re` at or after `p`, or -1. */
const matching =
  (re: RegExp): Find =>
  (src, p) => {
    re.lastIndex = p;
    return re.exec(src)?.index ?? -1;
  };

/** The first `*` or `_` (`code`) at or after `p` that can close emphasis: after no space, before no second one, and for `_` before no word character. */
function emCloser(src: string, p: number, code: number): number {
  const ch = code === 42 ? "*" : "_";
  for (let e = src.indexOf(ch, p); e >= 0; e = src.indexOf(ch, e + 1)) {
    // An escaped one (an odd run of backslashes before it) is text.
    let slashes = 0;
    while (e - 1 - slashes >= p && src.charCodeAt(e - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 1) continue;
    const next = src.charCodeAt(e + 1);
    if (src.charCodeAt(e - 1) !== 32 && next !== code && (code === 42 || !isWord(next))) return e;
  }
  return -1;
}

/** The first place at or after `from` where `k` backticks in a row begin, or -1. A shorter run is passed over whole. */
function findTicks(src: string, from: number, k: number): number {
  for (let p = src.indexOf("`", from); p >= 0; ) {
    let q = p + 1;
    while (src.charCodeAt(q) === 96) q++;
    if (q - p >= k) return p;
    p = src.indexOf("`", q);
  }
  return -1;
}

/** What an opener looks for, each as "the first … at or after `p`". */
const SEARCHES = {
  /** The `\)` closing `\(`. */
  closeParen: (src, p) => src.indexOf("\\)", p),
  /** The `$$` closing `$$`. */
  dollars: (src, p) => src.indexOf("$$", p),
  /** The `]` closing a link's text or an image's alt. */
  closeBracket: (src, p) => src.indexOf("]", p),
  /** What ends a link's url: a `)` or any blank. */
  urlEnd: matching(/[)\s]/g),
  nonSpace: matching(/\S/g),
  quote: (src, p) => src.indexOf('"', p),
  /** What ends an autolink's url: a `>` or any blank. */
  angleEnd: matching(/[>\s]/g),
  emStar: (src, p) => emCloser(src, p, 42),
  emUnderscore: (src, p) => emCloser(src, p, 95),
} satisfies Record<string, Find>;

/**
 * A forward search through one text that remembers its last answer. Openers of a kind ask "where
 * do I close?" one after another, each from further along. A closer found ahead of the new start
 * still answers it, and "nothing from an earlier start on" answers every later one, so none of
 * them scans what the one before scanned.
 */
class Ahead {
  private from = -1;
  private at = -1;

  next(src: string, p: number, find: Find): number {
    if (this.from < 0 || p < this.from || (this.at >= 0 && p > this.at)) {
      this.at = find(src, p);
      this.from = p;
    }
    return this.at;
  }
}

/** What `parseInline`'s openers look for in one text. */
class Scan {
  private readonly memo: { [K in keyof typeof SEARCHES]?: Ahead } = {};

  constructor(private readonly src: string) {}

  private find(kind: keyof typeof SEARCHES, p: number): number {
    return (this.memo[kind] ??= new Ahead()).next(this.src, p, SEARCHES[kind]);
  }

  /**
   * Inline math starting at `src[i]`: `$x$`, `$$x$$` or `\(x\)`. A single `$` follows pandoc's rules so
   * prices and shell variables stay text: the opener has a non-space right after it and no letter or
   * digit right before it, the closer has a non-space right before it and no digit right after it
   * (`$5 and $10`, `$5-$10`, `$5.00/$10.00`), and the first `$` that can't close ends the attempt.
   * Prose between the dollars (`5 and got 5`) and `$HOME/$USER` are refused too.
   */
  math(i: number): { tex: string; display: boolean; end: number } | null {
    const { src } = this;
    if (src[i] === "\\") {
      if (src[i + 1] !== "(") return null;
      const end = this.find("closeParen", i + 2);
      const tex = end > 0 ? src.slice(i + 2, end).trim() : "";
      return tex ? { tex, display: false, end: end + 2 } : null;
    }
    if (src[i] !== "$") return null;
    if (src[i + 1] === "$") {
      const end = this.find("dollars", i + 2);
      const tex = end > i + 2 ? src.slice(i + 2, end).trim() : "";
      return tex ? { tex, display: true, end: end + 2 } : null;
    }
    const before = src.charCodeAt(i - 1);
    if (before < 128 ? isWord(before) && before !== 95 : i > 0 && /[\p{L}\p{N}]/u.test(src[i - 1]!)) return null;
    if (i + 1 >= src.length || isSpace(src.charCodeAt(i + 1))) return null;
    for (let j = i + 1; j < src.length; j++) {
      const c = src.charCodeAt(j);
      if (c === 92) j++;
      else if (c === 36) {
        const after = src.charCodeAt(j + 1);
        if (isSpace(src.charCodeAt(j - 1)) || (after >= 48 && after <= 57)) return null;
        const tex = src.slice(i + 1, j);
        if (!tex.includes("\\") && PROSE_RE.test(tex)) return null;
        if (/^[A-Za-z_]\w{2,}\//.test(tex)) return null;
        return { tex, display: false, end: j + 1 };
      }
    }
    return null;
  }

  /** `[text](url)` or `[text](url "title")` whose `[` is at `open`: the text, the url and where it all ends. */
  bracket(open: number): { text: string; href: string; end: number } | null {
    const close = this.find("closeBracket", open + 1);
    const to = close < 0 ? null : this.target(close + 1);
    return to && { text: this.src.slice(open + 1, close), ...to };
  }

  /** `(url)` or `(url "title")` at `open`: the url and where it ends. */
  private target(open: number): { href: string; end: number } | null {
    const { src } = this;
    if (src.charCodeAt(open) !== 40) return null;
    const url = open + 1;
    const stop = this.find("urlEnd", url);
    if (stop <= url) return null; // no end to the url, or an empty one
    let end = stop + 1;
    if (src.charCodeAt(stop) !== 41) {
      // blanks, a quoted title, then the parenthesis
      const quote = this.find("nonSpace", stop);
      const last = src.charCodeAt(quote) === 34 ? this.find("quote", quote + 1) : -1;
      if (last < 0 || src.charCodeAt(last + 1) !== 41) return null;
      end = last + 2;
    }
    return { href: src.slice(url, stop), end };
  }

  /**
   * `[![alt](src)](url)` whose first `[` is at `open`: the picture, what it links to and where it all ends;
   * `"image"` when the picture is there and its link isn't (that `[` is text), null for no picture.
   */
  linkedImage(open: number): { image: ImageNode; href: string; end: number } | "image" | null {
    const { src } = this;
    // Asked from the outer `[` first: the inner one asks from further along, and neither search repeats the other's.
    if (src.charCodeAt(open + 1) !== 33 || src.charCodeAt(open + 2) !== 91 || this.find("closeBracket", open + 1) < 0) return null;
    const image = this.bracket(open + 2);
    if (!image) return null;
    const to = src.charCodeAt(image.end) === 93 ? this.target(image.end + 1) : null;
    return to ? { image: { t: "image", alt: image.text, src: image.href }, ...to } : "image";
  }

  /** The `<img …>` at `open` and where it ends; null for a tag that never closes or names no source. */
  img(open: number): { image: ImageNode; end: number } | null {
    const { src } = this;
    IMG_OPEN.lastIndex = open;
    if (!IMG_OPEN.test(src)) return null;
    const at: Record<string, string | undefined> = {};
    let i = open + 4;
    for (;;) {
      TAG_ATTR.lastIndex = i;
      const m = TAG_ATTR.exec(src);
      if (!m) break;
      i = TAG_ATTR.lastIndex;
      at[m[1]!.toLowerCase()] ??= m[2] ?? m[3] ?? m[4] ?? "";
    }
    TAG_END.lastIndex = i;
    if (!TAG_END.test(src)) return null;
    const url = unescapeHtml(at.src ?? "").trim();
    const end = TAG_END.lastIndex;
    return url ? { image: { t: "image", alt: unescapeHtml(at.alt ?? "").trim(), src: url, ...sizes(at), raw: src.slice(open, end) }, end } : null;
  }

  /** GitLab's `{width=600 height=400}` right after a picture, at `at`. */
  size(at: number): { size: Pick<ImageNode, "width" | "height">; end: number } {
    IMAGE_SIZE.lastIndex = at;
    const m = this.src.charCodeAt(at) === 123 ? IMAGE_SIZE.exec(this.src) : null;
    if (!m) return { size: {}, end: at };
    const { width, height } = Object.fromEntries(m[1]!.trim().split(/\s+/).map((s) => s.split("=", 2) as [string, string]));
    return { size: sizes({ width, height }), end: IMAGE_SIZE.lastIndex };
  }

  /** Where the `<https://…>` at `open` ends, or -1. */
  autolink(open: number): number {
    const { src } = this;
    const url = src.startsWith("https://", open + 1) ? open + 9 : src.startsWith("http://", open + 1) ? open + 8 : -1;
    if (url < 0) return -1;
    const stop = this.find("angleEnd", url);
    return stop > url && src.charCodeAt(stop) === 62 ? stop + 1 : -1;
  }

  /** Where the emphasis opened with `code` (`*` or `_`) just before `p` ends, or -1. */
  emEnd(code: number, p: number): number {
    return this.find(code === 42 ? "emStar" : "emUnderscore", p);
  }
}

/**
 * Emphasis, links and the like nest this deep, no deeper. A text can chain openers whose closers are only
 * valid at the end of what they enclose (`_a _a _a ___`), which nests once per opener: every level would
 * read the rest again, and the recursion could overflow the stack. Written Markdown nests at most one of
 * each kind (bold in italic in a link …), a handful of levels.
 */
const MAX_INLINE_DEPTH = 8;

/** Where the first character that needs a look is (an `h` counts only if `http` follows), or -1: what has none is a single text. */
function firstMark(src: string): number {
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c < 128 && MARKS[c] && (c !== 104 || src.startsWith("http", i))) return i;
  }
  return -1;
}

/** The inline nodes of one paragraph, heading or table cell. */
export function parseInline(src: string): Inline[] {
  return inline(src, 0);
}

function inline(src: string, depth: number): Inline[] {
  const first = firstMark(src);
  if (first < 0) return src ? [{ t: "text", v: src }] : [];
  const out: Inline[] = [];
  const n = src.length;
  let scan: Scan | undefined;
  const nested = (s: string): Inline[] => (depth < MAX_INLINE_DEPTH ? inline(s, depth + 1) : [{ t: "text", v: s }]);
  // Text waits as `buf` and the run src[start, i): a character that opens nothing just stays in the run.
  let buf = "";
  // The last two characters of `buf`, so a hard break is read without flattening `buf` (a rope, with a piece added per line).
  let c1 = 0;
  let c2 = 0;
  let start = 0;
  let i = first;
  const add = (s: string) => {
    const last = s.length - 1;
    c2 = last > 0 ? s.charCodeAt(last - 1) : c1;
    c1 = s.charCodeAt(last);
    buf += s;
  };
  const cut = (end: number) => {
    if (end > start) add(src.slice(start, end));
  };
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
    c1 = c2 = 0;
  };
  /** `node` stands for src[i, end): the text before it is done and reading goes on at `end`. */
  const emit = (node: Inline, end: number) => {
    cut(i);
    flush();
    out.push(node);
    i = start = end;
  };
  while (i < n) {
    const code = src.charCodeAt(i);
    if (code >= 128 || !MARKS[code]) {
      i++;
      continue;
    }
    // Four or more of one delimiter in a row (`****`, `$$$$`): each but the last three meets another pair at once, and fails.
    if ((code === 36 || code === 42 || code === 95 || code === 126) && src.charCodeAt(i + 1) === code && src.charCodeAt(i + 2) === code && src.charCodeAt(i + 3) === code) {
      let j = i + 4;
      while (src.charCodeAt(j) === code) j++;
      i = j - 3;
      continue;
    }
    switch (code) {
      case 36: // $
      case 92: {
        // `$…$` and `\(…\)` are math; a backslash before punctuation escapes it
        if (code === 36) {
          // `$$IMG1$$` is omp's reference to an image of the session, `$$NAME_K3J9…:M$$` its placeholder
          // of a secret: neither is display math
          REF_RE.lastIndex = i;
          const ref = REF_RE.exec(src);
          if (ref) {
            emit({ t: "ref", kind: ref[1] as RefKind, n: Number(ref[2]) }, REF_RE.lastIndex);
            continue;
          }
          SECRET_RE.lastIndex = i;
          const secret = SECRET_RE.exec(src);
          if (secret) {
            emit(secret[1] ? { t: "secret", token: secret[0], name: secret[1] } : { t: "secret", token: secret[0] }, SECRET_RE.lastIndex);
            continue;
          }
        }
        if (code === 36 || src.charCodeAt(i + 1) === 40) {
          const m = (scan ??= new Scan(src)).math(i);
          if (m) {
            emit({ t: "math", tex: m.tex, display: m.display }, m.end);
            continue;
          }
        }
        const next = src.charCodeAt(i + 1);
        if (code === 92 && next < 128 && ESCAPABLE[next]) {
          // the escaped character is text, the first of the next run
          cut(i);
          start = i + 1;
          i += 2;
          continue;
        }
        break;
      }
      case 96: {
        let k = 1;
        while (src.charCodeAt(i + k) === 96) k++;
        const end = findTicks(src, i + k, k);
        if (end < 0) {
          // unclosed while streaming: render the rest as code
          cut(i);
          flush();
          out.push({ t: "code", v: src.slice(i + k) });
          return out;
        }
        let v = src.slice(i + k, end);
        // one space on each side is padding (a span may begin or end with a backtick)
        if (v.length > 1 && v.charCodeAt(0) === 32 && v.charCodeAt(v.length - 1) === 32) v = v.replace(/^ (.*) $/, "$1");
        emit({ t: "code", v }, end + k);
        continue;
      }
      case 10: {
        cut(i);
        if ((c1 === 32 && c2 === 32) || c1 === 92) {
          // a hard break: two spaces or a backslash before the newline, which are not part of the text
          let end = buf.length;
          if (c1 === 92) end--;
          else while (buf.charCodeAt(end - 1) === 32) end--;
          buf = buf.slice(0, end);
          flush();
          out.push({ t: "br" });
        } else add(" ");
        start = i + 1;
        break;
      }
      case 42: // *
      case 95: {
        // `_`: `**`/`__` is strong, a single one emphasis
        const next = src.charCodeAt(i + 1);
        if (next === code) {
          const end = src.indexOf(code === 42 ? "**" : "__", i + 2);
          if (end > i + 2) {
            emit({ t: "strong", c: nested(src.slice(i + 2, end)) }, end + 2);
            continue;
          }
        } else if (next !== 32 && (code === 42 || !isWord(src.charCodeAt(i - 1)))) {
          // `_` only at word boundaries (snake_case stays plain)
          const end = (scan ??= new Scan(src)).emEnd(code, i + 1);
          if (end >= 0) {
            emit({ t: "em", c: nested(src.slice(i + 1, end)) }, end + 1);
            continue;
          }
        }
        break;
      }
      case 126: {
        // `~~` is strike
        if (src.charCodeAt(i + 1) === 126) {
          const end = src.indexOf("~~", i + 2);
          if (end > i + 2) {
            emit({ t: "del", c: nested(src.slice(i + 2, end)) }, end + 2);
            continue;
          }
        }
        break;
      }
      case 61: {
        // `==` is a highlight: opened before a non-blank (not a third `=`), closed after one
        const after = src.charCodeAt(i + 2);
        if (src.charCodeAt(i + 1) === 61 && i + 2 < n && after !== 61 && !isSpace(after)) {
          const end = src.indexOf("==", i + 2);
          if (end > i + 2 && !isSpace(src.charCodeAt(end - 1))) {
            emit({ t: "mark", c: nested(src.slice(i + 2, end)) }, end + 2);
            continue;
          }
        }
        break;
      }
      case 33: {
        // !
        const m = src.charCodeAt(i + 1) === 91 ? (scan ??= new Scan(src)).bracket(i + 1) : null;
        if (m && scan) {
          const { size, end } = scan.size(m.end);
          emit({ t: "image", alt: m.text, src: m.href, ...size }, end);
          continue;
        }
        break;
      }
      case 91: {
        // [
        const picture = (scan ??= new Scan(src)).linkedImage(i);
        if (picture === "image") break;
        if (picture) {
          emit({ t: "link", href: picture.href, c: [picture.image] }, picture.end);
          continue;
        }
        const m = scan.bracket(i);
        if (m) {
          emit({ t: "link", href: m.href, c: nested(m.text) }, m.end);
          continue;
        }
        const tag = tagAt(src, i);
        if (tag) {
          emit({ t: "tag", name: tag, raw: src.slice(i, i + tag.length + 2) }, i + tag.length + 2);
          continue;
        }
        break;
      }
      case 60: {
        // <
        const end = src.charCodeAt(i + 1) === 104 ? (scan ??= new Scan(src)).autolink(i) : -1;
        if (end >= 0) {
          const href = src.slice(i + 1, end - 1);
          emit({ t: "link", href, c: [{ t: "text", v: href }] }, end);
          continue;
        }
        const tag = (src.charCodeAt(i + 1) | 32) === 105 ? (scan ??= new Scan(src)).img(i) : null;
        if (tag) {
          emit(tag.image, tag.end);
          continue;
        }
        break;
      }
      case 104: {
        // h: a bare URL, after a blank, a `(` or the start
        if (src.charCodeAt(i + 1) === 116 && (src.startsWith("http://", i) || src.startsWith("https://", i))) {
          const prev = src.charCodeAt(i - 1);
          if (i === 0 || prev === 40 || isSpace(prev)) {
            URL_RE.lastIndex = i;
            const m = URL_RE.exec(src);
            if (m) {
              emit({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] }, i + m[0].length);
              continue;
            }
          }
        }
        break;
      }
    }
    i++;
  }
  cut(n);
  flush();
  return out;
}

/** `http://localhost:5173`, `127.0.0.1:3000` … → port, for preview tunnels. */
export function localhostPort(href: string): number | undefined {
  const m = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/.exec(href);
  if (!m) return undefined;
  const port = Number.parseInt(m[1]!, 10);
  return port > 0 && port < 65536 ? port : undefined;
}
