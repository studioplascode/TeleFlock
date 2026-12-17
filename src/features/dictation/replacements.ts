import { spokenWords } from "./vocabulary";

/*
 * Rambler's replacements: the vocabulary terms its rewrite holds where the transcript had other words ("fetch user
 * by ID" → `fetchUserById`, "Rambla fix" → `RamblerFix`, "middleware punkt ts" → `@src/auth/middleware.ts`). The
 * composer underlines them faintly; a click on one, or Ctrl+Z once right after the fill, puts back what was said.
 * Found by comparing letters, not trusted from the model: a term the transcript holds as written is no replacement,
 * and a term nothing in the transcript sounds like is none either.
 */

export interface Replacement {
  /** The term's place in the rewrite. */
  start: number;
  end: number;
  /** The term as the rewrite has it (`fetchUserById`, `@src/x.ts`). */
  term: string;
  /** What the transcript had there. */
  said: string;
}

/** Words that stand for a separator when an identifier or a path is spoken. */
const SPOKEN_SEPARATORS: Record<string, true> = { dot: true, punkt: true, slash: true, underscore: true, unterstrich: true, dash: true, minus: true, bindestrich: true, hyphen: true };

/** Letters and digits only, lower case: what is compared. */
function squash(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Levenshtein distance of two short strings. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min((row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1), (next[j - 1] ?? 0) + 1, (row[j] ?? 0) + 1);
    row = next;
  }
  return row[b.length] ?? 0;
}

interface Word {
  text: string;
  start: number;
  end: number;
}

function words(s: string): Word[] {
  const out: Word[] = [];
  for (const m of s.matchAll(/[^\s]+/g)) {
    // Punctuation around a word is no part of it ("ID," → "ID").
    const lead = /^[^\p{L}\p{N}@]*/u.exec(m[0])?.[0].length ?? 0;
    const trail = /[^\p{L}\p{N}]*$/u.exec(m[0].slice(lead))?.[0].length ?? 0;
    const text = m[0].slice(lead, m[0].length - trail);
    if (text) out.push({ text, start: m.index + lead, end: m.index + lead + text.length });
  }
  return out;
}

/** What a spoken term sounds like, squashed: an identifier's words, a path's file name without and with its folders. */
function targets(term: string): string[] {
  const bare = term.replace(/^@/, "");
  const file = bare.split("/").pop() ?? bare;
  return [...new Set([squash(spokenWords(bare)), squash(spokenWords(file)), squash(spokenWords(file.replace(/\.[A-Za-z0-9]+$/, "")))])].filter(Boolean);
}

/**
 * The replacements in `rewrite` of the transcript `raw`, in order: each vocabulary term (`terms`, as written; files may
 * come as `@path`) the rewrite holds that the transcript doesn't, with the transcript's words that sound like it (at
 * most a third of its letters differ). Each stretch of the transcript stands for one term at most.
 */
export function findReplacements(rewrite: string, raw: string, terms: readonly string[]): Replacement[] {
  const heard = words(raw);
  const used = new Set<number>();
  const found: Replacement[] = [];
  const candidates = [...new Set(terms.filter((t) => t.length >= 3))].sort((a, b) => b.length - a.length);
  const taken: [number, number][] = [];
  for (const term of candidates) {
    if (raw.includes(term.replace(/^@/, ""))) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const m of rewrite.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_@/.-])${escaped}(?![\\p{L}\\p{N}_])`, "gu"))) {
      const start = m.index;
      const end = start + term.length;
      if (taken.some(([s, e]) => start < e && s < end)) continue;
      const span = closest(heard, used, targets(term), start / Math.max(1, rewrite.length), raw.length);
      if (!span) continue;
      for (let i = span.from; i < span.to; i++) used.add(i);
      taken.push([start, end]);
      const first = heard[span.from];
      const last = heard[span.to - 1];
      if (first && last) found.push({ start, end, term, said: raw.slice(first.start, last.end) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * The run of unused transcript words that sounds most like one of `wanted` (a spoken separator inside it, "dot",
 * "punkt", counts as none of its letters): the fewest differing letters, then the most words, then nearest to `at`
 * (where the term sits in the rewrite, 0–1).
 */
function closest(heard: readonly Word[], used: ReadonlySet<number>, wanted: readonly string[], at: number, rawLength: number): { from: number; to: number } | null {
  let best: { from: number; to: number; score: number } | null = null;
  const longest = Math.max(...wanted.map((w) => w.length));
  const separator = (i: number) => SPOKEN_SEPARATORS[(heard[i]?.text ?? "").toLowerCase()] === true;
  for (let from = 0; from < heard.length; from++) {
    if (used.has(from) || separator(from)) continue;
    let letters = "";
    for (let to = from + 1; to <= heard.length && to - from <= 8 && !used.has(to - 1); to++) {
      if (separator(to - 1)) continue;
      letters += squash(heard[to - 1]?.text ?? "");
      if (letters.length > longest * 1.6 + 2) break;
      const where = Math.abs((heard[from]?.start ?? 0) / Math.max(1, rawLength) - at);
      for (const target of wanted) {
        const d = distance(letters, target);
        if (d > Math.max(1, Math.floor(target.length / 3))) continue;
        const score = d / target.length - (to - from) * 0.001 + where * 0.05;
        if (!best || score < best.score) best = { from, to, score };
      }
    }
  }
  return best && { from: best.from, to: best.to };
}

/** `text` with every replacement put back to what was said. */
export function revertAll(text: string, reps: readonly Replacement[]): string {
  let out = text;
  for (const r of [...reps].sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + r.said + out.slice(r.end);
  return out;
}

/**
 * The replacements once the box's text changed from what they were found in (the person typed, another one was
 * reverted): each one still there where it was or nearest to it, shifted; the ones gone are dropped.
 */
export function followReplacements(text: string, reps: readonly Replacement[]): Replacement[] {
  const out: Replacement[] = [];
  let floor = 0;
  for (const r of reps) {
    let best = -1;
    for (let i = text.indexOf(r.term, floor); i >= 0; i = text.indexOf(r.term, i + 1)) {
      if (best < 0 || Math.abs(i - r.start) < Math.abs(best - r.start)) best = i;
      if (i > r.start) break;
    }
    if (best < 0) continue;
    out.push({ ...r, start: best, end: best + r.term.length });
    floor = best + r.term.length;
  }
  return out;
}
