import type { RadarKind } from "@/core/gen";
import { type Range, rangeWords } from "./overlap";

/*
 * "Tell both": one factual steer to each agent of a pair, saying what the other one changes where
 * they meet, in a short template (no model call): who, which branch and host, the file, its lines
 * there and the function around them, the other files both change.
 */

/** The other agent of the pair, as the message names it. */
export interface TellAbout {
  name: string;
  branch?: string;
  /** Its host's name, when it is not the recipient's host. */
  host?: string;
}

export interface TellInput {
  about: TellAbout;
  kind: RadarKind;
  /** The file the popover shows (base path), where they meet. */
  file: string;
  /** The other agent's changed lines of `file`, as base ranges; absent when not read. */
  ranges?: readonly Range[];
  /** The function or section around its change there (git's hunk header context). */
  section?: string;
  /** The other files both change, and how many more past them. */
  others: readonly string[];
  more: number;
}

/** Up to this many line ranges are named. */
const RANGES = 3;
/** A section is cut to this many characters. */
const SECTION = 60;

function list(items: readonly string[], more: number): string {
  const all = more > 0 ? [...items, `${more} more file${more === 1 ? "" : "s"}`] : [...items];
  if (all.length <= 1) return all.join("");
  return `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** The steer for one agent about the other's change. */
export function tellText(t: TellInput): string {
  const where = [t.about.branch && `branch ${t.about.branch}`, t.about.host ? `on ${t.about.host}` : "in another worktree of this repository"].filter(Boolean).join(" ");
  const lines = t.ranges?.length
    ? ` (its change${t.ranges.length === 1 ? "" : "s"} at ${t.ranges.slice(0, RANGES).map(rangeWords).join(", ")}${t.ranges.length > RANGES ? ", …" : ""}${sectionWords(t.section)})`
    : "";
  const also = t.others.length + t.more > 0 ? ` It also changes ${list(t.others.map((f) => `\`${f}\``), t.more)}, which you change too.` : "";
  const head = `Heads-up from TeleFlock's collision radar: ${t.about.name} (${where}) is`;
  return t.kind === "lines"
    ? `${head} changing the same lines as you in \`${t.file}\`${lines}.${also} Merging both will conflict there: keep that in mind before you change them further.`
    : `${head} also changing \`${t.file}\`${lines}, apart from the lines you change.${also} Both changes have to fit together when they merge.`;
}

function sectionWords(section: string | undefined): string {
  const s = section?.trim().replace(/\s+/g, " ");
  if (!s) return "";
  return `, in \`${s.length > SECTION ? `${s.slice(0, SECTION - 1)}…` : s}\``;
}
