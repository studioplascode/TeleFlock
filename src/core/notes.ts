import type { AgentNote } from "@/core/gen";

/** The most characters a note holds (the host's `NOTE_MAX`). */
export const NOTE_MAX = 500;

/** A note's text as the host keeps it: trimmed, no control characters but line breaks. */
export function tidyNote(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/(?!\n)\p{Cc}/gu, "")
    .trim();
}

/** A text's length as the host counts it: characters, not UTF-16 units. */
export function noteLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** The same note: every update of an agent brings a new copy of it. */
export function sameNote(a: AgentNote | undefined, b: AgentNote | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.text === b.text && a.at === b.at && a.by === b.by);
}

/** Every word of `query` is in the note, as the board's search reads it. */
export function noteFound(note: AgentNote | undefined, query: string): boolean {
  if (!note) return false;
  const hay = note.text.toLowerCase();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => hay.includes(w));
}

/** A note on one line of at most `max` characters (a menu item's second line, a palette row). */
export function noteLine(note: AgentNote, max = 80): string {
  const line = note.text.replace(/\s+/g, " ");
  return noteLength(line) > max ? `${[...line].slice(0, max - 1).join("").trimEnd()}…` : line;
}
