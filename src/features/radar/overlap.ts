import type { RadarFile, RadarHit, RadarKind } from "@/core/gen";
import type { DiffFile, Hunk } from "@/features/review/diff/parse";

/*
 * Where two worktrees' changes meet, pure: tf-hostd's rules (`crates/tf-hostd/src/radar/overlap.rs`)
 * for worktrees of different hosts, which only the app sees together, and the hunks the popover shows.
 */

/** Changed lines as `[start, end)` of the merge base's version, 1-based; an insertion after line n is `[n + 1, n + 1)`. */
export type Range = readonly [number, number];

/** Files listed per pair, as tf-hostd and the pull request plan list them. */
export const HITS = 20;

/**
 * Two changed regions meet when they overlap or touch: git's three-way merge stops at changes on the
 * same or adjacent lines, and at two insertions at one place.
 */
export function meet(a: Range, b: Range): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

/** Whether two sides' changes of one file meet: undefined is the whole file (binary, too large), [] a change without lines. */
export function linesMeet(a: readonly Range[] | undefined, b: readonly Range[] | undefined): boolean {
  if (a?.length === 0 || b?.length === 0) return false;
  if (!a || !b) return true;
  // both sorted by start, apart from each other (git's hunks): walk them together
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] as Range;
    const y = b[j] as Range;
    if (meet(x, y)) return true;
    if (x[1] < y[0]) i++;
    else j++;
  }
  return false;
}

/** The path a file has in the merge base: where a rename came from. */
export function basePath(f: Pick<RadarFile, "path" | "from">): string {
  return f.from ?? f.path;
}

export interface Overlap {
  kind: RadarKind;
  /** Files whose lines meet first, then by path; at most {@link HITS}. */
  files: RadarHit[];
  more: number;
}

/** The files `a` and `b` both change; null when they share none. */
export function overlap(a: readonly RadarFile[], b: readonly RadarFile[]): Overlap | null {
  const theirs = new Map(b.map((f) => [basePath(f), f]));
  const seen = new Set<string>();
  const hits: RadarHit[] = [];
  for (const mine of a) {
    const path = basePath(mine);
    const other = theirs.get(path);
    if (!other || seen.has(path)) continue;
    seen.add(path);
    hits.push({ path, lines: linesMeet(mine.hunks, other.hunks) });
  }
  if (hits.length === 0) return null;
  hits.sort((x, y) => Number(y.lines) - Number(x.lines) || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { kind: hits.some((h) => h.lines) ? "lines" : "files", files: hits.slice(0, HITS), more: Math.max(0, hits.length - HITS) };
}

/** `kind` is at most as strong as `than` (a same-file overlap is weaker than meeting lines). */
export function noStronger(kind: RadarKind, than: RadarKind): boolean {
  return kind === than || than === "lines";
}

/**
 * The changed regions of a hunk as base ranges, one per run of removed and added lines between
 * context lines (a hunk with context can hold several). A run of added lines only is an insertion
 * before the next base line.
 */
export function hunkRuns(h: Pick<Hunk, "oldStart" | "oldLines" | "lines">): Range[] {
  const out: Range[] = [];
  // the base line the next run starts at
  let at = h.oldLines === 0 ? h.oldStart + 1 : h.oldStart;
  let first: number | null = null;
  let last: number | null = null;
  let inRun = false;
  const close = () => {
    if (!inRun) return;
    out.push(first !== null && last !== null ? [first, last + 1] : [at, at]);
    inRun = false;
    first = null;
    last = null;
  };
  for (const l of h.lines) {
    if (l.kind === "note") continue;
    if (l.kind === "ctx") {
      close();
      at = (l.oldNo ?? at) + 1;
      continue;
    }
    inRun = true;
    if (l.kind === "del" && l.oldNo !== undefined) {
      first ??= l.oldNo;
      last = l.oldNo;
      at = l.oldNo + 1;
    }
  }
  close();
  return out;
}

/** The base ranges of a parsed file's hunks; undefined for a binary or new file (it counts whole). */
export function fileRuns(f: Pick<DiffFile, "binary" | "status" | "hunks">): Range[] | undefined {
  if (f.binary || f.status === "added" || f.status === "untracked") return undefined;
  return f.hunks.flatMap(hunkRuns);
}

/**
 * The hunks of `mine` to show beside the other side's change: those whose runs meet `theirs`
 * (the other side's ranges of the file; undefined: its whole file); when none do (a same-file
 * overlap), the first `fallback`.
 */
export function hunksToShow(mine: Pick<DiffFile, "hunks">, theirs: readonly Range[] | undefined, fallback = 2): number[] {
  const meeting = mine.hunks.flatMap((h, i) => (linesMeet(hunkRuns(h), theirs) ? [i] : []));
  if (meeting.length > 0) return meeting;
  return mine.hunks.slice(0, fallback).map((_, i) => i);
}

/** A range for a person: `lines 40–58`, `line 12`, `after line 9` (an insertion). */
export function rangeWords(r: Range): string {
  if (r[1] <= r[0]) return `after line ${r[0] - 1}`;
  return r[1] - r[0] === 1 ? `line ${r[0]}` : `lines ${r[0]}–${r[1] - 1}`;
}

/** A patch with the file's header and only the hunks at `keep`, for the diff view. */
export function patchOf(f: Pick<DiffFile, "path" | "oldPath" | "hunks">, keep: readonly number[]): string {
  const from = f.oldPath ?? f.path;
  const out = [`diff --git a/${from} b/${f.path}`, `--- a/${from}`, `+++ b/${f.path}`];
  for (const i of keep) {
    const h = f.hunks[i];
    if (!h) continue;
    out.push(h.header);
    for (const l of h.lines) out.push(l.kind === "note" ? `\\ ${l.text}` : `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`);
  }
  return out.join("\n");
}
