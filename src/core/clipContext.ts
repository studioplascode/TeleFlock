/** Hosts send at most about this much of what an agent wrote before asking (`UiRequest.context`); what the app reads from rows keeps to the same. */
export const CONTEXT_MAX = 4096;
/** Leads a text cut to its end. */
const CUT_MARK = "…\n\n";

/**
 * A longer text keeps its end, led by a `…` paragraph, cut as hosts cut `context`
 * (`replica/ask_context.rs` `end_within`): from the first paragraph start that fits (outside code
 * blocks), unless that drops more than half the room; then from the first line start that fits,
 * where one inside a code block reopens its fence; a single overlong line is cut at a word. Shorter
 * ones come back trimmed.
 */
export function clipContext(text: string, max = CONTEXT_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const room = max - CUT_MARK.length;
  const min = t.length - room;
  // The first paragraph start, line start outside a code block, and line start inside one (with
  // the line that opened it) at or after `min`.
  let paragraph: number | undefined;
  let line: number | undefined;
  let fenced: { at: number; open: string } | undefined;
  let fence: string | undefined;
  let blankBefore = false;
  let at = 0;
  for (const l of t.split(/(?<=\n)/)) {
    if (at >= min) {
      if (fence !== undefined) fenced ??= { at, open: fence };
      else {
        line ??= at;
        if (blankBefore) {
          paragraph = at;
          break;
        }
      }
    }
    const s = l.trim();
    if (s.startsWith("```") || s.startsWith("~~~")) fence = fence === undefined ? l.trimEnd() : undefined;
    blankBefore = s === "";
    at += l.length;
  }
  let start: number;
  let reopen: string | undefined;
  if (paragraph !== undefined && paragraph - min <= room / 2) {
    start = paragraph;
  } else if (fenced !== undefined && (line === undefined || fenced.at < line)) {
    start = fenced.at;
    reopen = fenced.open;
  } else if (line !== undefined) {
    start = line;
  } else {
    const space = t.indexOf(" ", min);
    start = space >= 0 ? space + 1 : min;
    // never half a surrogate pair
    if (start < t.length && t.charCodeAt(start) >= 0xdc00 && t.charCodeAt(start) <= 0xdfff) start += 1;
  }
  return `${CUT_MARK}${reopen !== undefined ? `${reopen}\n` : ""}${t.slice(start).replace(/^\n+/, "")}`;
}
