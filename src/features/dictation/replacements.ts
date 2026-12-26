import type { RambleFix } from "@/core/ramblePrompt";
import { fold, trailingNonWord } from "./dictionary";
import { spokenWords } from "./vocabulary";

/*
 * Rambler's replacements: the vocabulary terms its rewrite holds where the transcript had other words ("fetch user
 * by ID" → `fetchUserById`, "Rambla fix" → `RamblerFix`, "middleware punkt ts" → `@src/auth/middleware.ts`), and the
 * speech-recognition slips it says it fixed ("Rambla" → `Rambler`, its `<fixes>`). The composer underlines them
 * faintly; a click on one, or Ctrl+Z once right after the fill, puts back what was said. Not trusted from the model:
 * terms are found by comparing letters (a term the transcript holds as written is no replacement, and a term nothing in
 * the transcript sounds like is none either), and a fix counts only where the transcript and the rewrite have it and
 * Your words would take it as a mishearing.
 */

export interface Replacement {
  /** The term's place in the rewrite. */
  start: number;
  end: number;
  /** The term as the rewrite has it (`fetchUserById`, `@src/x.ts`). */
  term: string;
  /** What the transcript had there. */
  said: string;
  /** Written by the person's own words (Your words, `./dictionary`) rather than by Rambler: putting it back counts against that word. */
  yours?: true;
}

/** Words that stand for a separator when an identifier or a path is spoken. */
export const SPOKEN_SEPARATORS: Record<string, true> = { dot: true, punkt: true, slash: true, underscore: true, unterstrich: true, dash: true, minus: true, bindestrich: true, hyphen: true };

/** `term` written whole in a text: not inside a word, an identifier, a path or a file name. */
function termRe(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_@/.-])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "gu");
}

/** Letters and digits only, lower case: what is compared. */
export function squash(s: string): string {
  return s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Levenshtein distance of two short strings. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min((row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1), (next[j - 1] ?? 0) + 1, (row[j] ?? 0) + 1);
    row = next;
  }
  return row[b.length] ?? 0;
}

export interface WordSpan {
  text: string;
  start: number;
  end: number;
}

/** The words of `s` with their places, the punctuation around each left out ("ID," → "ID"; a leading `@` stays). */
export function wordSpans(s: string): WordSpan[] {
  const out: WordSpan[] = [];
  for (const m of s.matchAll(/[^\s]+/g)) {
    // Punctuation around a word is no part of it ("ID," → "ID"); trimmed in linear time, whatever was pasted.
    const lead = /^[^\p{L}\p{N}@]*/u.exec(m[0])?.[0].length ?? 0;
    const trail = trailingNonWord(m[0].slice(lead));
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
  const heard = wordSpans(raw);
  const used = new Set<number>();
  const found: Replacement[] = [];
  const candidates = [...new Set(terms.filter((t) => t.length >= 3))].sort((a, b) => b.length - a.length);
  const taken: [number, number][] = [];
  for (const term of candidates) {
    if (raw.includes(term.replace(/^@/, ""))) continue;
    for (const m of rewrite.matchAll(termRe(term))) {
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
function closest(heard: readonly WordSpan[], used: ReadonlySet<number>, wanted: readonly string[], at: number, rawLength: number): { from: number; to: number } | null {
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

/**
 * Where the replacements the person's own words made in a transcript (`made`, in order: heard → written) are in a
 * rewrite of it, `text`: each written word whole, its first occurrence that no earlier one and none of `taken`
 * (Rambler's) holds. A word the rewrite left out has none.
 */
export function findYours(text: string, made: readonly { heard: string; written: string }[], taken: readonly Replacement[]): Replacement[] {
  const out: Replacement[] = [];
  const busy = (s: number, e: number) => [...taken, ...out].some((r) => s < r.end && r.start < e);
  for (const m of made) {
    for (const x of text.matchAll(termRe(m.written))) {
      if (busy(x.index, x.index + m.written.length)) continue;
      out.push({ start: x.index, end: x.index + m.written.length, term: m.written, said: m.heard, yours: true });
      break;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Where the slips Rambler says it fixed (`fixes`, its `<fixes>`) are in its rewrite, as far as they check out: the
 * transcript `raw` has the heard words (whole words, compared as Your words compare them, `fold`), the rewrite has the
 * written term outside `taken` (the vocabulary's replacements) and the fixes before it, and `teaches` takes the pair
 * (`dictionaryLearn`'s `ramblerTeaches`: bounds, other words, no file path, a mishearing). Each place the transcript
 * says it marks the nearest free place of the term, past as many as the transcript said as written already; what was
 * said is the transcript's own words.
 */
export function findFixes(rewrite: string, raw: string, fixes: readonly RambleFix[], taken: readonly Replacement[], teaches: (heard: string, written: string) => boolean): Replacement[] {
  const spans = wordSpans(raw);
  const keys = spans.map((w) => fold(w.text));
  const out: Replacement[] = [];
  const free = (s: number, e: number) => ![...taken, ...out].some((r) => s < r.end && r.start < e);
  for (const fix of fixes) {
    const term = fix.written;
    const words = fold(fix.heard).split(" ").filter(Boolean);
    // Where the transcript says it, as its own words.
    const places: [number, number][] = [];
    for (let i = 0; words.length && i + words.length <= keys.length; i++) {
      const first = spans[i];
      const last = spans[i + words.length - 1];
      if (first && last && words.every((k, j) => keys[i + j] === k)) places.push([first.start, last.end]);
    }
    const [one] = places;
    if (!one || !teaches(raw.slice(one[0], one[1]), term)) continue;
    const spots = Array.from(rewrite.matchAll(termRe(term)), (m) => m.index).filter((s) => free(s, s + term.length));
    let left = spots.length - Array.from(raw.matchAll(termRe(term))).length;
    for (const [from, to] of places) {
      if (left-- <= 0) break;
      const at = from / Math.max(1, raw.length);
      const away = (s: number) => Math.abs(s / Math.max(1, rewrite.length) - at);
      const best = spots.filter((s) => free(s, s + term.length)).reduce<number | undefined>((b, s) => (b === undefined || away(s) < away(b) ? s : b), undefined);
      if (best === undefined) break;
      out.push({ start: best, end: best + term.length, term, said: raw.slice(from, to) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Rambler's replacements in its rewrite of `raw`, in order: the vocabulary terms it wrote for other words
 * (`findReplacements` with the call's `terms`) and the slips it says it fixed that check out (`findFixes`); a fix where
 * a vocabulary term is marked already is that one.
 */
export function rambleReplacements(rewrite: string, raw: string, terms: readonly string[], fixes: readonly RambleFix[], teaches: (heard: string, written: string) => boolean): Replacement[] {
  const vocabulary = terms.length ? findReplacements(rewrite, raw, terms) : [];
  return fixes.length ? [...vocabulary, ...findFixes(rewrite, raw, fixes, vocabulary, teaches)].sort((a, b) => a.start - b.start) : vocabulary;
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
