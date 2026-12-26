import { useSyncExternalStore } from "react";
import { core } from "@/core";
import type { RambleWords } from "@/core/ramblePrompt";
import { deviceStorage } from "@/core/deviceStorage";
import { commonWordsOnly } from "./dictionaryCommon";

/*
 * Your words: the person's own dictionary for dictation, on this device (Settings → Dictation → Your words;
 * docs/architecture.md §6.16 "Your words"). Two kinds of entries:
 * - a word: how something is written (`Rambler`, `tf-hostd`, `fetchUserById`), with what speech recognition wrote for
 *   it when that is known (`Rambla`, `tea of host`). Learned from the person's corrections of dictated text and from
 *   Rambler's fixes they sent as written (`./dictionaryLearn`, `./dictionaryLedger`), or added by hand. Every word
 *   goes first into the vocabulary (Parakeet's hotwords, Android's biasing strings, Rambler's names) and, with what was
 *   heard, into Rambler's corrections; once it is sure (added by hand, or the same correction learned twice)
 *   recognised text gets it in place of what was heard (`replaceWords`), whatever the engine.
 * - a keep: words the person put back after a rewrite had written a term for them ("draft slots dot ts" stays, not
 *   `@src/core/draftSlots.ts`). Rambler is told so, a fill that does it anyway is put back, and a word that would make
 *   the same replacement goes.
 * In localStorage (`tf.dictation.words`, version 1, checked on every read; the demo keeps its own key), at most
 * `WORDS_MAX` entries. It leaves the device only inside the hotwords and Rambler's context, and, where the person turned
 * settings sync on, to their own host and other devices (`mergeShared`), which may have more of them than one device.
 */

/** Room for the words of several devices; each recognised text is looked through for all of them (0.5 ms at this many). */
export const WORDS_MAX = 1_000;
/** The best this many written words lead the vocabulary (hotwords, biasing strings, Rambler's names). */
export const WORDS_IN_VOCABULARY = 50;

export interface SideBounds {
  chars: number;
  words: number;
}
/** A written word is a hotword: as short as the engine takes them. */
export const WRITTEN_MAX: SideBounds = { chars: 40, words: 3 };
/** What was heard may be longer: an identifier spoken word by word ("fetch user by I D"). */
export const HEARD_MAX: SideBounds = { chars: 60, words: 6 };
/** A keep's words as said (a stretch of the transcript, as Rambler's replacements take it) and the term not to write. */
const KEEP_SAID_MAX: SideBounds = { chars: 80, words: 8 };
const KEEP_NOT_MAX: SideBounds = { chars: 120, words: 3 };

export interface WordEntry {
  kind: "word";
  /** As the text should have it: `Rambler`, `tf-hostd`, `fetchUserById`. */
  written: string;
  /** What speech recognition wrote instead: `Rambla`, `tea of host`. Absent: a word that only guides the recognition and Rambler. */
  heard?: string;
  /** Added or edited by hand in Settings. */
  manual?: true;
  /**
   * Taught by Rambler alone: learned only from its fixes the person sent as written (their own correction of it, or
   * saving it by hand, makes it theirs).
   */
  rambler?: true;
  /** How often the same correction was learned (once per send). */
  learned: number;
  /** How often the person put back what was heard after it was replaced. */
  reverted: number;
  /** How often it was written in place of what was heard. */
  used: number;
  /** Last learned, used or added, ms since the epoch: the least recently used learned entries go first. */
  at: number;
}

export interface KeepEntry {
  kind: "keep";
  /** The words as said, which the person put back: `draft slots dot ts`. */
  said: string;
  /** The term that had been written for them: `@src/core/draftSlots.ts`. */
  not: string;
  at: number;
}

export type WordsEntry = WordEntry | KeepEntry;

export interface Words {
  /** Settings' "Learn from corrections" (on by default; the person's and Rambler's): off, only the person's own changes in Settings change the list. */
  learn: boolean;
  entries: readonly WordsEntry[];
  /** Entries that made room for others here (`sharedKey`, the last ones first): nobody deleted them, and the person's other devices may have them. */
  letGo?: readonly string[];
}

export interface Correction {
  heard: string;
  written: string;
}

/** A correction a send teaches: the person's own, or (`by`) one of Rambler's replacements they sent as written. */
export interface Taught extends Correction {
  by?: "rambler";
}

const EMPTY: Words = { learn: true, entries: [] };

// ───────────────────────────── text ─────────────────────────────

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * How many UTF-16 units at the end of `s` are no letters or digits, counted backwards one code point at a time: linear
 * on any input (a `[^\p{L}\p{N}]+$` regex is quadratic on a long run of punctuation or combining marks before a letter).
 */
export function trailingNonWord(s: string): number {
  let i = s.length;
  while (i > 0) {
    const pair = i >= 2 && (s.charCodeAt(i - 1) & 0xfc00) === 0xdc00 && (s.charCodeAt(i - 2) & 0xfc00) === 0xd800 ? 2 : 1;
    if (WORD_CHAR.test(s.slice(i - pair, i))) break;
    i -= pair;
  }
  return s.length - i;
}

/** `w` without the punctuation around it (a leading `@` stays): `"ID,"` → `ID`. Linear on any input. */
export function trimWord(w: string): string {
  const lead = /^[^\p{L}\p{N}@]*/u.exec(w)?.[0].length ?? 0;
  const body = w.slice(lead);
  return body.slice(0, body.length - trailingNonWord(body));
}

/** How sides are compared: NFC, lower case, words without the punctuation around them, single spaces. */
export function fold(s: string): string {
  return s.normalize("NFC").toLowerCase().replace(/’/g, "'").split(/\s+/).map(trimWord).filter(Boolean).join(" ");
}

/** A side as it is kept: NFC, one line without controls or arrows, single spaces; null when empty or past `max`. */
export function cleanSide(s: string, max: SideBounds): string | null {
  const t = s
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029→←⇒]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || t.length > max.chars || t.split(" ").length > max.words) return null;
  return t;
}

/** The same term, with or without a file reference's `@`. */
function sameTerm(a: string, b: string): boolean {
  return a.replace(/^@/, "") === b.replace(/^@/, "");
}

// ───────────────────────────── entries ─────────────────────────────

const isWord = (e: WordsEntry): e is WordEntry => e.kind === "word";

/** How sure a word is: added by hand counts as two learns; each time its replacement was put back takes one away. */
function score(e: WordEntry): number {
  return (e.manual ? 2 : 0) + e.learned - e.reverted;
}

/**
 * Recognised text gets it in place of what was heard: added by hand and never put back since, or learned from the same
 * correction twice (two sends) more often than put back. A learned phrase of everyday words alone ("to do" → TODO) is
 * never replaced: it would change ordinary sentences; it still guides the recognition and Rambler.
 */
export function isAuto(e: WordsEntry): boolean {
  if (!isWord(e) || !e.heard) return false;
  return e.manual ? e.reverted === 0 : score(e) >= 2 && !commonWordsOnly(e.heard);
}

/** Stable identity of an entry (Settings' rows, deletes). */
export function entryKey(e: WordsEntry): string {
  return isWord(e) ? `w\u0001${e.written}\u0001${fold(e.heard ?? "")}` : `k\u0001${fold(e.said)}\u0001${e.not.replace(/^@/, "")}`;
}

const wordKey = (written: string, heard: string | undefined) => `w\u0001${written}\u0001${fold(heard ?? "")}`;

/** `entries` with the one of `key` changed by `f` (null drops it). */
function change(entries: readonly WordsEntry[], key: string, f: (e: WordsEntry) => WordsEntry | null): WordsEntry[] {
  const out: WordsEntry[] = [];
  for (const e of entries) {
    if (entryKey(e) !== key) out.push(e);
    else {
      const next = f(e);
      if (next) out.push(next);
    }
  }
  return out;
}

/** Without keeps that say the opposite of "`heard` is written `written`". */
function withoutKeepsAgainst(entries: readonly WordsEntry[], heard: string, written: string): WordsEntry[] {
  const said = fold(heard);
  return entries.filter((e) => isWord(e) || fold(e.said) !== said || !sameTerm(e.not, written));
}

/**
 * One correction learned from a send (`heard` → `written`): counted again when it is known, else a new word (`added`);
 * a keep that said the opposite goes (the newest signal wins). `by` `rambler`: one of Rambler's fixes the person sent
 * as written, which never overrules them: against one of their keeps it teaches nothing, and a new word is marked as
 * Rambler's until their own correction teaches it too. `promoted`: it replaces automatically from now on.
 */
export function learnPair(entries: readonly WordsEntry[], heard: string, written: string, now: number, by?: "rambler"): { entries: WordsEntry[]; promoted: boolean; added: boolean } {
  const h = cleanSide(heard, HEARD_MAX);
  const w = cleanSide(written, WRITTEN_MAX);
  if (!h || !w || h === w || (by && keptOf(entries)(h, w))) return { entries: [...entries], promoted: false, added: false };
  const rest = withoutKeepsAgainst(entries, h, w);
  const key = wordKey(w, h);
  const known = rest.find((e): e is WordEntry => isWord(e) && entryKey(e) === key);
  if (!known) return { entries: [{ kind: "word", written: w, heard: h, ...(by ? { rambler: true as const } : {}), learned: 1, reverted: 0, used: 0, at: now }, ...rest], promoted: false, added: true };
  // Their own correction makes it theirs: no longer Rambler's alone.
  const { rambler: _rambler, ...theirs } = known;
  const next: WordEntry = { ...(by ? known : theirs), learned: known.learned + 1, at: now };
  return { entries: change(rest, key, () => next), promoted: !isAuto(known) && isAuto(next), added: false };
}

/** The last learn of a correction taken back (a promotion's Undo): it guides again without replacing. */
export function unlearnPair(entries: readonly WordsEntry[], heard: string, written: string): WordsEntry[] {
  return change(entries, wordKey(written, heard), (e) => {
    if (!isWord(e)) return e;
    const next = { ...e, learned: Math.max(0, e.learned - 1) };
    return next.manual || score(next) > 0 ? next : null;
  });
}

/**
 * The person put back what was heard where `written` had replaced it: one learn less; a learned word that has nothing
 * left goes, one added by hand stops replacing until it is saved again.
 */
export function weakenPair(entries: readonly WordsEntry[], heard: string, written: string): WordsEntry[] {
  return change(entries, wordKey(written, heard), (e) => {
    if (!isWord(e)) return e;
    const next = { ...e, reverted: e.reverted + 1 };
    return next.manual || score(next) > 0 ? next : null;
  });
}

/**
 * A keep: `said` stays as said, `not` is not written for it. A learned word that would write `not` for `said` goes; one
 * added by hand stops replacing.
 */
export function keepPair(entries: readonly WordsEntry[], said: string, not: string, now: number): WordsEntry[] {
  const s = cleanSide(said, KEEP_SAID_MAX);
  const n = cleanSide(not, KEEP_NOT_MAX);
  if (!s || !n) return [...entries];
  const heard = fold(s);
  const keep: KeepEntry = { kind: "keep", said: s, not: n, at: now };
  const key = entryKey(keep);
  const out: WordsEntry[] = [keep];
  for (const e of entries) {
    if (entryKey(e) === key) continue;
    if (isWord(e) && e.heard && fold(e.heard) === heard && sameTerm(e.written, n)) {
      if (e.manual) out.push({ ...e, reverted: Math.max(1, e.reverted) });
      continue;
    }
    out.push(e);
  }
  return out;
}

/** A word added (or saved again) by hand: it replaces from now on when it has what was heard. Keeps against it go. */
export function addPair(entries: readonly WordsEntry[], written: string, heard: string | undefined, now: number): WordsEntry[] {
  const key = wordKey(written, heard);
  const known = entries.find((e): e is WordEntry => isWord(e) && entryKey(e) === key);
  const rest = withoutKeepsAgainst(
    entries.filter((e) => e !== known),
    heard ?? "",
    written,
  );
  if (!known) return [{ kind: "word", written, ...(heard ? { heard } : {}), manual: true, learned: 0, reverted: 0, used: 0, at: now }, ...rest];
  // Saved by hand: the person's own, no longer Rambler's alone.
  const { rambler: _rambler, ...theirs } = known;
  return [{ ...theirs, manual: true, reverted: 0, at: now }, ...rest];
}

/** Each word of `made` (replacements in one final) was used once more. */
export function usePairs(entries: readonly WordsEntry[], made: readonly Correction[], now: number): WordsEntry[] {
  const keys = new Set(made.map((m) => wordKey(m.written, m.heard)));
  return entries.map((e) => (isWord(e) && keys.has(entryKey(e)) ? { ...e, used: e.used + 1, at: now } : e));
}

/** At most `WORDS_MAX`: the least recently used learned entries (words and keeps) go first, hand-added ones last. */
export function capWords(entries: readonly WordsEntry[]): WordsEntry[] {
  const over = entries.length - WORDS_MAX;
  if (over <= 0) return [...entries];
  const manual = (e: WordsEntry) => (isWord(e) && e.manual ? 1 : 0);
  const order = entries.map((e, i) => ({ e, i })).sort((x, y) => manual(x.e) - manual(y.e) || x.e.at - y.e.at || y.i - x.i);
  const drop = new Set(order.slice(0, over).map((x) => x.i));
  return entries.filter((_, i) => !drop.has(i));
}

/** `entries` within the cap, and what isn't here for that reason, `before` or now. */
function capped(entries: readonly WordsEntry[], before: readonly string[] = []): Pick<Words, "entries" | "letGo"> {
  const kept = capWords(entries);
  if (kept.length === entries.length && before.length === 0) return { entries: kept };
  const here = new Set(kept.map(sharedKey));
  const letGo = [...new Set([...entries.map(sharedKey), ...before])].filter((key) => !here.has(key)).slice(0, WORDS_MAX);
  return { entries: kept, ...(letGo.length > 0 ? { letGo } : {}) };
}

// ───────────────────────────── stored form ─────────────────────────────

/** An entry as stored: every field is checked before it is used. */
interface StoredEntry {
  kind?: unknown;
  written?: unknown;
  heard?: unknown;
  manual?: unknown;
  rambler?: unknown;
  learned?: unknown;
  reverted?: unknown;
  used?: unknown;
  at?: unknown;
  said?: unknown;
  not?: unknown;
}

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(1_000_000, Math.floor(v)) : 0);

function entryOf(x: StoredEntry): WordsEntry | null {
  const at = typeof x.at === "number" && Number.isFinite(x.at) && x.at > 0 ? x.at : 0;
  if (x.kind === "keep") {
    const said = typeof x.said === "string" ? cleanSide(x.said, KEEP_SAID_MAX) : null;
    const not = typeof x.not === "string" ? cleanSide(x.not, KEEP_NOT_MAX) : null;
    return said && not ? { kind: "keep", said, not, at } : null;
  }
  if (x.kind !== "word" || typeof x.written !== "string") return null;
  const written = cleanSide(x.written, WRITTEN_MAX);
  if (!written) return null;
  const heard = typeof x.heard === "string" ? cleanSide(x.heard, HEARD_MAX) : null;
  const by = x.manual === true ? { manual: true as const } : x.rambler === true ? { rambler: true as const } : {};
  const e: WordEntry = { kind: "word", written, ...(heard && heard !== written ? { heard } : {}), ...by, learned: count(x.learned), reverted: count(x.reverted), used: count(x.used), at };
  // A learned word with nothing left of it (or no heard side, which learning always has) is no entry.
  return e.manual || (e.heard && score(e) > 0) ? e : null;
}

/** The list as stored, checked: anything else (another version, a broken entry, a corrupt string) is left out. */
export function parseWords(raw: string | null): Words {
  if (!raw) return EMPTY;
  let data: { v?: unknown; learn?: unknown; entries?: unknown; letGo?: unknown } | null;
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return EMPTY;
  }
  if (typeof data !== "object" || data === null || data.v !== 1) return EMPTY;
  const seen = new Set<string>();
  const entries: WordsEntry[] = [];
  for (const x of Array.isArray(data.entries) ? (data.entries as unknown[]).slice(0, WORDS_MAX * 2) : []) {
    const e = typeof x === "object" && x !== null ? entryOf(x as StoredEntry) : null;
    if (!e || seen.has(entryKey(e))) continue;
    seen.add(entryKey(e));
    entries.push(e);
  }
  const letGo = Array.isArray(data.letGo) ? data.letGo.filter((key) => typeof key === "string") : [];
  return { learn: typeof data.learn === "boolean" ? data.learn : true, ...capped(entries, letGo) };
}

export function serializeWords({ learn, entries, letGo }: Words): string {
  return JSON.stringify({ v: 1, learn, entries, letGo });
}

// ───────────────────────────── the replacement step ─────────────────────────────

/** A replacement made in recognised text: what was heard there and the word written instead, at `[start, end)` of the result. */
export interface MadeWord extends Correction {
  start: number;
  end: number;
}

export type WordsReplacer = (text: string) => { text: string; made: MadeWord[] };

/** Words of letters and digits (inner `'`, `.`, `-` allowed): only such heard sides are matched in text. */
const PLAIN_PHRASE = /^[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*(?: [\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*)*$/u;

/**
 * The replacement step of `entries` (its automatic words, `isAuto`): what was heard, as whole words (Unicode, any case,
 * the words of a phrase across any spacing; never part of a word, an identifier, a path or a file name), becomes the
 * written word exactly as written. One pass: a written word is never replaced again. Of two words heard alike, the
 * surer one wins, then the newer.
 */
export function replacerOf(entries: readonly WordsEntry[]): WordsReplacer {
  const best = new Map<string, WordEntry>();
  for (const e of entries) {
    if (!isWord(e) || !e.heard || !isAuto(e)) continue;
    const key = fold(e.heard);
    if (!PLAIN_PHRASE.test(key)) continue;
    const cur = best.get(key);
    if (!cur || score(e) > score(cur) || (score(e) === score(cur) && e.at > cur.at)) best.set(key, e);
  }
  if (best.size === 0) return (text) => ({ text, made: [] });
  const alternatives = [...best.keys()]
    .sort((a, b) => b.length - a.length)
    .map((k) =>
      k
        .split(" ")
        .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "['’]"))
        .join("\\s+"),
    );
  const re = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_@])(?<![\\p{L}\\p{N}][-./\\\\])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}\\p{M}_])(?![-./\\\\][\\p{L}\\p{N}])`, "giu");
  return (text) => {
    const src = text.normalize("NFC");
    const made: MadeWord[] = [];
    let out = "";
    let at = 0;
    for (const m of src.matchAll(re)) {
      const e = best.get(fold(m[0]));
      // Already written so (a case-only word, "ios" → iOS, met as "iOS"): nothing to replace, use or underline.
      if (!e || m[0] === e.written) continue;
      out += src.slice(at, m.index);
      made.push({ heard: m[0], written: e.written, start: out.length, end: out.length + e.written.length });
      out += e.written;
      at = m.index + m[0].length;
    }
    return made.length ? { text: out + src.slice(at), made } : { text, made };
  };
}

// ───────────────────────────── what the vocabulary and Rambler get ─────────────────────────────

/** The words, the most used and surest first (`score` plus uses), then the newest. */
const bestWords = (entries: readonly WordsEntry[]) => entries.filter(isWord).sort((a, b) => score(b) + b.used - (score(a) + a.used) || b.at - a.at);

/** The written words, the most used and surest first, then the newest; each once, at most `max`. */
export function vocabularyWordsOf(entries: readonly WordsEntry[], max = WORDS_IN_VOCABULARY): string[] {
  const out: string[] = [];
  for (const e of bestWords(entries)) {
    if (!out.includes(e.written)) out.push(e.written);
    if (out.length === max) break;
  }
  return out;
}

/** Written like a term (an identifier, a path or file name, letters with digits, an acronym), not like a word of prose. */
const TERM_SHAPE = /\p{Ll}\p{Lu}|[_./@\\-]|\p{N}|^\p{Lu}[\p{Lu}\p{N}]+$/u;

/**
 * Rambler's part (`<corrections>`, bounded again by the prompt): the corrections, the surest first, at most 40, and the
 * keeps, the newest first, at most 20; null without either. A correction into a term goes at once (unless it was put
 * back since, or what was heard is everyday words); one into an ordinary word only once it replaces automatically
 * (`isAuto`): learned once, it may be a rewording, and Rambler would write it wherever the transcript says something
 * like it.
 */
export function rambleWordsOf(entries: readonly WordsEntry[]): RambleWords | null {
  const corrections = bestWords(entries)
    .flatMap((e) => (e.heard && (isAuto(e) || (e.reverted === 0 && TERM_SHAPE.test(e.written) && !commonWordsOnly(e.heard))) ? [{ heard: e.heard, written: e.written }] : []))
    .slice(0, 40);
  const keeps = entries
    .filter((e): e is KeepEntry => e.kind === "keep")
    .sort((a, b) => b.at - a.at)
    .slice(0, 20)
    .map((k) => ({ said: k.said, not: k.not }));
  return corrections.length || keeps.length ? { corrections, keeps } : null;
}

/** Whether a keep says `said` stays as said rather than `term`. */
export function keptOf(entries: readonly WordsEntry[]): (said: string, term: string) => boolean {
  const keys = new Set(entries.flatMap((e) => (e.kind === "keep" ? [`${fold(e.said)}\u0001${e.not.replace(/^@/, "")}`] : [])));
  return (said, term) => keys.size > 0 && keys.has(`${fold(said)}\u0001${term.replace(/^@/, "")}`);
}

// ───────────────────────────── on this device ─────────────────────────────

const KEY = "tf.dictation.words";
/** The demo (`?demo`) never writes a real user's list. */
const DEMO_KEY = "tf.demo.dictation.words";

export interface WordsIo {
  read(key: string): string | null;
  write(key: string, value: string): void;
  now(): number;
  demo(): boolean;
}

const realIo: WordsIo = {
  read(key) {
    try {
      const v = deviceStorage.getItem(key);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  },
  write(key, value) {
    try {
      void deviceStorage.setItem(key, value);
    } catch {
      // A full or missing storage: kept for this page only.
    }
  },
  now: () => Date.now(),
  demo: () => core.backend === "demo",
};
let io: WordsIo = realIo;
let cache: { key: string; words: Words } | null = null;
const listeners = new Set<() => void>();
const replacers = new WeakMap<Words, WordsReplacer>();

const notify = () => {
  for (const l of [...listeners]) l();
};

/** Tests: another storage, clock and mode; none puts the real ones back. */
export function setWordsIo(next: WordsIo | null): void {
  io = next ?? realIo;
  cache = null;
  notify();
}

if (typeof window !== "undefined") {
  // Another tab of this page changed the list.
  window.addEventListener("storage", (e) => {
    if (e.key !== null && e.key !== KEY && e.key !== DEMO_KEY) return;
    cache = null;
    notify();
  });
}

const keyNow = () => (io.demo() ? DEMO_KEY : KEY);

/** The list now (the same object until it changes). */
export function wordsNow(): Words {
  const key = keyNow();
  if (!cache || cache.key !== key) cache = { key, words: parseWords(io.read(key)) };
  return cache.words;
}

export function subscribeWords(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** The list, following every change (this tab's and other tabs'). */
export function useWords(): Words {
  return useSyncExternalStore(subscribeWords, wordsNow, wordsNow);
}

/** Changes the list as stored now (another tab may have written since), capped, and tells whoever follows it. */
function update(f: (w: Words, now: number) => Words): Words {
  const key = keyNow();
  const stored = io.read(key);
  const cur = stored === null && cache?.key === key ? cache.words : parseWords(stored);
  const next = f(cur, io.now());
  const words: Words = { learn: next.learn, ...capped(next.entries, cur.letGo) };
  io.write(key, serializeWords(words));
  cache = { key, words };
  notify();
  return words;
}

/** Recognised text with the automatic words of `w` (the list now) written in (`replacerOf`, compiled once per list). */
export function replaceWords(text: string, w: Words = wordsNow()): { text: string; made: MadeWord[] } {
  if (!text) return { text, made: [] };
  let r = replacers.get(w);
  if (!r) {
    r = replacerOf(w.entries);
    replacers.set(w, r);
  }
  return r(text);
}

/** The words in the vocabulary's lead (`buildVocabulary`'s `words`). */
export function wordsForVocabulary(): string[] {
  return vocabularyWordsOf(wordsNow().entries);
}

/** Rambler's corrections and keeps (`rambleContext`). */
export function wordsForRambler(): RambleWords | null {
  return rambleWordsOf(wordsNow().entries);
}

export function setLearning(on: boolean): void {
  update((w) => ({ ...w, learn: on }));
}

/** Counts the replacements of one final (`replaceWords`'s `made`). */
export function countUse(made: readonly Correction[]): void {
  if (made.length) update((w, now) => ({ ...w, entries: usePairs(w.entries, made, now) }));
}

/**
 * Corrections learned from one send (the person's and Rambler's, each once); `promoted`: the ones that replace
 * automatically from now on, `added`: Rambler's that are new words. Nothing while learning is off.
 */
export function learnCorrections(pairs: readonly Taught[]): { promoted: Taught[]; added: Taught[] } {
  const promoted: Taught[] = [];
  const added: Taught[] = [];
  if (!pairs.length || !wordsNow().learn) return { promoted, added };
  update((w, now) => {
    let entries: WordsEntry[] = [...w.entries];
    for (const p of pairs) {
      const r = learnPair(entries, p.heard, p.written, now, p.by);
      entries = r.entries;
      if (r.promoted) promoted.push(p);
      if (r.added && p.by) added.push(p);
    }
    return { ...w, entries };
  });
  return { promoted, added };
}

/** The Undo of what a send taught (a promotion, Rambler's new words): each correction learned once less; a word with no learn left goes. */
export function unlearnCorrections(pairs: readonly Correction[]): void {
  update((w) => ({ ...w, entries: pairs.reduce<WordsEntry[]>((e, p) => unlearnPair(e, p.heard, p.written), [...w.entries]) }));
}

/** The person put back what was heard where the list had written `written`. Nothing while learning is off. */
export function weakenWord(heard: string, written: string): void {
  if (wordsNow().learn) update((w) => ({ ...w, entries: weakenPair(w.entries, heard, written) }));
}

/** The person put back `said` where Rambler had written `not`. Nothing while learning is off. */
export function keepAsSaid(said: string, not: string): void {
  if (wordsNow().learn) update((w, now) => ({ ...w, entries: keepPair(w.entries, said, not, now) }));
}

/** Why a word typed in Settings can't be added, else null. */
export function wordProblem(written: string, heard: string): string | null {
  if (!written.trim()) return "Write the word as it should be written.";
  if (!cleanSide(written, WRITTEN_MAX)) return `At most ${WRITTEN_MAX.words} words and ${WRITTEN_MAX.chars} characters, as speech recognition takes them.`;
  if (heard.trim() && !cleanSide(heard, HEARD_MAX)) return `What it is heard as has at most ${HEARD_MAX.words} words and ${HEARD_MAX.chars} characters.`;
  if (heard.trim() && cleanSide(heard, HEARD_MAX) === cleanSide(written, WRITTEN_MAX)) return "That is how it is written already.";
  return null;
}

/** Adds a word by hand, or saves `replacing` (an entry's key) as this one. False when `wordProblem` has something. */
export function saveWord(written: string, heard: string, replacing?: string): boolean {
  const w = cleanSide(written, WRITTEN_MAX);
  const h = heard.trim() ? cleanSide(heard, HEARD_MAX) : null;
  if (!w || wordProblem(written, heard)) return false;
  update((cur, now) => {
    const old = replacing ? cur.entries.find((e) => entryKey(e) === replacing) : undefined;
    let entries = cur.entries.filter((e) => e !== old);
    entries = addPair(entries, w, h ?? undefined, now);
    // Saved over an entry: it keeps what it was used for.
    if (old && isWord(old) && entries[0] && isWord(entries[0])) entries[0] = { ...entries[0], learned: Math.max(entries[0].learned, old.learned), used: Math.max(entries[0].used, old.used) };
    return { ...cur, entries };
  });
  return true;
}

export function forgetEntry(key: string): void {
  update((w) => ({ ...w, entries: w.entries.filter((e) => entryKey(e) !== key) }));
}

/** A deleted entry back as it was (the delete's Undo), unless the same one came back meanwhile. */
export function restoreEntry(e: WordsEntry): void {
  update((w) => (w.entries.some((x) => entryKey(x) === entryKey(e)) ? w : { ...w, entries: [e, ...w.entries] }));
}

/** What an entry says, without what this device alone counts (`used`, `at`): what the person's other devices get of it (settings sync). */
export type SharedEntry = Omit<WordEntry, "used" | "at"> | Omit<KeepEntry, "at">;

/** An entry's name among the person's devices, its `entryKey` spelled out: `word:Rambler→rambla`. The arrow is in no entry (`cleanSide`). */
export function sharedKey(e: WordsEntry): string {
  return `${e.kind}:${entryKey(e).slice(2).replaceAll("\u0001", "→")}`;
}

/**
 * Takes entries as another device has them (checked like stored ones; how often they were used here stays), with when
 * they were changed last, and drops the ones named `gone` (`sharedKey`). A full list keeps what was used or changed last,
 * wherever that was.
 */
export function mergeShared(shared: readonly { entry: unknown; at: number }[], gone: readonly string[]): void {
  update((w, now) => {
    const removed = new Set(gone);
    const known = new Map(w.entries.flatMap((e) => (removed.size > 0 && removed.has(sharedKey(e)) ? [] : [[entryKey(e), e] as const])));
    const added: WordsEntry[] = [];
    for (const { entry, at } of shared) {
      const e = typeof entry === "object" && entry !== null ? entryOf({ ...entry, at: Math.min(at, now) }) : null;
      if (!e) continue;
      const mine = known.get(entryKey(e));
      if (mine) known.set(entryKey(e), { ...e, at: Math.max(e.at, mine.at), ...(isWord(mine) ? { used: mine.used } : {}) });
      else added.push(e);
    }
    return { ...w, entries: [...added, ...known.values()] };
  });
}

/**
 * A word that two devices learned apart from each other (`SharedEntry`): as sure as the surer of the two, put back as
 * often as on either, and the person's own if it is on one. Null when one of them is no word.
 */
export function surerWord(a: unknown, b: unknown): SharedEntry | null {
  const [x, y] = [a, b].map((e) => (typeof e === "object" && e !== null ? entryOf(e) : null));
  if (x?.kind !== "word" || y?.kind !== "word") return null;
  const by = x.manual || y.manual ? { manual: true as const } : x.rambler && y.rambler ? { rambler: true as const } : {};
  return { kind: "word", written: y.written, ...(y.heard ? { heard: y.heard } : {}), ...by, learned: Math.max(x.learned, y.learned), reverted: Math.max(x.reverted, y.reverted) };
}

/** Clear all: every entry goes; the switch stays as it is. */
export function forgetAllWords(): void {
  update((w) => ({ ...w, entries: [] }));
}
