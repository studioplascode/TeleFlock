/**
 * Issue and pull request references in text: `#12` (GitHub: an issue or a pull request, they share
 * numbers; GitLab: an issue) and `!7` (a GitLab merge request). What counts is decided here, before
 * the host is asked: a reference starts at a word boundary and is a number from 1 up, without a
 * leading zero; never inside code (spans and fences), a URL, a link's destination or a paste token
 * (`[Paste #2, +240 lines]`). `!7` counts only where the repository may be on GitLab, and never as
 * the first thing of a message, where `!` is omp's shell prefix (`!ls`, `!!git status`).
 */

export interface RefToken {
  /** Where it starts and ends (exclusive) in the text. */
  start: number;
  end: number;
  /** As written and as the host resolves it: `#12`, `!7`. */
  id: string;
  sigil: "#" | "!";
  n: number;
}

export interface ScanOptions {
  /** `!7` names a merge request: the repository is on GitLab, or its forge isn't known yet. */
  bang: boolean;
  /** The text is a whole message as typed: a `!` at its start is omp's shell prefix. */
  message?: boolean;
}

/** Before a reference: the text's start, a blank, or opening punctuation. */
const BEFORE = new Set([..."([{\"'“‘«„,;:*_~|"]);
/** After a reference's digits: the end, a blank, or closing punctuation (a `.` or `,` before a digit is a number: `#1.5`). */
const AFTER = new Set([...".,;:!?)]}\"'”’»*_~|–—"]);
/** Digits of a reference: at most 9, as the host takes them. */
const MAX_DIGITS = 9;

const isBlank = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** A URL, an autolink, a Markdown link's destination, a paste token: no reference inside. */
const SKIP = /(?:https?|ftp):\/\/[^\s<>]+|www\.[^\s<>]+|\]\([^)\s]*\)|\[Paste #\d+[^\]\n]*\]/g;

/** `[start, end)` ranges of `text` that hold code: fenced blocks (``` or ~~~) and inline code spans. */
function codeRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  // Fenced blocks first: a fence opens on a line of its own (up to 3 spaces before it) and closes on a
  // line of the same character, at least as long; unclosed, it runs to the end.
  const fence = /^ {0,3}(`{3,}|~{3,})/gm;
  let m: RegExpExecArray | null;
  let from = 0;
  const fenced: [number, number][] = [];
  fence.lastIndex = 0;
  while ((m = fence.exec(text))) {
    if (m.index < from) continue;
    const marker = m[1] as string;
    const lineEnd = text.indexOf("\n", m.index);
    if (lineEnd < 0) {
      fenced.push([m.index, text.length]);
      break;
    }
    const closer = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`, "gm");
    closer.lastIndex = lineEnd + 1;
    const c = closer.exec(text);
    const end = c ? c.index + c[0].length : text.length;
    fenced.push([m.index, end]);
    from = end;
    fence.lastIndex = end;
  }
  out.push(...fenced);
  // Code spans outside the fences: a run of backticks closed by a run of the same length.
  let i = 0;
  let f = 0;
  while (i < text.length) {
    while (f < fenced.length && (fenced[f] as [number, number])[1] <= i) f++;
    const block = fenced[f];
    if (block && i >= block[0]) {
      i = block[1];
      continue;
    }
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let k = i;
    while (text[k] === "`") k++;
    const run = k - i;
    let j = k;
    let closed = -1;
    while (j < text.length) {
      const at = text.indexOf("`", j);
      if (at < 0 || (block && at >= block[0])) break;
      let e = at;
      while (text[e] === "`") e++;
      if (e - at === run) {
        closed = e;
        break;
      }
      j = e;
    }
    if (closed < 0) {
      i = k;
      continue;
    }
    out.push([i, closed]);
    i = closed;
  }
  return out;
}

/** Every reference in `text`, in order. */
export function scanRefs(text: string, o: ScanOptions): RefToken[] {
  if (!/[#!]\d/.test(text)) return [];
  const skip = codeRanges(text);
  SKIP.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SKIP.exec(text))) skip.push([m.index, m.index + m[0].length]);
  skip.sort((a, b) => a[0] - b[0]);
  const first = text.search(/\S/);
  const out: RefToken[] = [];
  let s = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c !== "#" && c !== "!") continue;
    if (c === "!" && (!o.bang || (o.message && i === first))) continue;
    if (!isDigit(text[i + 1]) || text[i + 1] === "0") continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (prev !== undefined && !isBlank(prev) && !BEFORE.has(prev)) continue;
    let end = i + 1;
    while (isDigit(text[end])) end++;
    if (end - i - 1 > MAX_DIGITS) continue;
    const next = text[end];
    if (next !== undefined && !isBlank(next) && !(AFTER.has(next) && !((next === "." || next === ",") && isDigit(text[end + 1])))) continue;
    while (s < skip.length && (skip[s] as [number, number])[1] <= i) s++;
    if (skip.slice(s).some(([a, b]) => a <= i && i < b)) continue;
    const id = text.slice(i, end);
    out.push({ start: i, end, id, sigil: c, n: Number(id.slice(1)) });
    i = end - 1;
  }
  return out;
}

/** The `#` picker's query at the caret: the text after a `#` that starts a reference there (`#`, `#12`, `#login`), and where that `#` is. */
export function pickerQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|[\s([{"'“‘«„,;:*_~|])#([^\s#]*)$/u.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  const start = caret - query.length - 1;
  // Not in code, a URL or a paste token.
  const skip = codeRanges(text);
  SKIP.lastIndex = 0;
  let s: RegExpExecArray | null;
  while ((s = SKIP.exec(text))) skip.push([s.index, s.index + s[0].length]);
  if (skip.some(([a, b]) => a <= start && start < b)) return null;
  return { start, query };
}
