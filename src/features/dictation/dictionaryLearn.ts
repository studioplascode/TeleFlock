import { cleanSide, type Correction, fold, HEARD_MAX, WRITTEN_MAX } from "./dictionary";
import { commonWordsOnly, isCommonWord } from "./dictionaryCommon";
import { distance, SPOKEN_SEPARATORS, squash, type WordSpan, wordSpans } from "./replacements";
import { identifiers, spokenWords } from "./vocabulary";

/*
 * Learning from corrections (docs/architecture.md §6.16 "Your words"): what the person changed in text dictation put
 * into a box before they sent it. Each dictated stretch is aligned with the sent text word by word (all of the
 * stretch, anywhere in the text, words compared without case), so nothing follows positions through typing. Where
 * both have words in common around a difference, what the stretch had there (heard) and what was sent instead
 * (written) is a candidate; at the stretch's ends the sent words next to the last common one are tried. A candidate
 * is learned only when it looks like a mishearing, not a rewording (`judge`), and never when it puts back a
 * replacement the app made (that counts against the replacement instead). A replacement of Rambler's the sent text
 * still has as written, where the alignment puts it, teaches by the same judgement (`ramblerTeaches`).
 */

/** A replacement the app made in a dictated stretch: by the person's words (`./dictionary`) or by Rambler. */
export interface MadeIn extends Correction {
  by: "words" | "rambler";
}

/** What dictation put into a box, as it went in, with the replacements the app made in it. */
export interface Dictated<M extends MadeIn = MadeIn> {
  text: string;
  made: readonly M[];
}

export interface Lesson<M extends MadeIn = MadeIn> {
  /** Corrections to learn (each once). */
  learn: Correction[];
  /** Replacements the person put back to what was heard. */
  reverted: M[];
  /** Rambler's replacements the sent text still has as written, at the place the stretch had them (none of `reverted`). */
  stayed: M[];
}

/** The flock's words, for judging what is a term: as written (files also by their name), and the parts of names (`Rambler` of `RamblerFix`). */
export interface Terms {
  exact: ReadonlySet<string>;
  parts: ReadonlySet<string>;
}

export function termsOf(list: readonly string[]): Terms {
  const exact = new Set<string>();
  const parts = new Set<string>();
  for (const t of list) {
    const name = t.split("/").pop() ?? t;
    exact.add(t);
    exact.add(name);
    for (const p of spokenWords(name.replace(/\.[A-Za-z0-9]+$/, "")).toLowerCase().split(" ")) if (p.length >= 4 && !isCommonWord(p)) parts.add(p);
  }
  return { exact, parts };
}

/**
 * A term speech recognition can't know: an identifier (camelCase, snake_case, kebab-case, dotted, letters with digits),
 * a file name or path, an acronym, a flock vocabulary term, or a part of one's name that is no everyday word.
 * A capitalised word alone is none: German capitalises every noun.
 */
function isTerm(written: string, terms: Terms): boolean {
  const w = written.replace(/^@/, "");
  if (terms.exact.has(written) || terms.exact.has(w)) return true;
  if (w.includes(" ")) return false;
  if (identifiers(w)[0] === w || /^\p{Lu}[\p{Lu}\p{N}]+$/u.test(w)) return true;
  return w.length >= 4 && !isCommonWord(w) && terms.parts.has(w.toLowerCase());
}

/** Endings that make a word another form of itself (German and English): `Problem` / `Probleme`, `fix` / `fixed`, `machen` / `macht`. */
const ENDINGS: Record<string, true> = { "": true, e: true, en: true, er: true, es: true, em: true, n: true, s: true, t: true, st: true, et: true, te: true, ten: true, ed: true, d: true, ing: true };

function inflected(a: string, b: string): boolean {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  // The same word throughout is no other form of it (the sound keys of Meier and Meyer).
  if (a.slice(p) === b.slice(p)) return false;
  return p >= 3 && ENDINGS[a.slice(p)] === true && ENDINGS[b.slice(p)] === true;
}

/**
 * How a side sounds, roughly, for German and English speech: its letters and digits in lower case, umlauts as their
 * vowel, `c`/`ck`/`q` as `k`, `ph` as `f`, `y` as `i`, `z` as `s`, doubled letters once ("Komet" and "commit" are
 * `komet` and `komit`).
 */
function sound(s: string): string {
  return squash(s)
    .replace(/ä/g, "a")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ß/g, "s")
    .replace(/ph/g, "f")
    .replace(/ck|c|q/g, "k")
    .replace(/y/g, "i")
    .replace(/z/g, "s")
    .replace(/(.)\1+/g, "$1");
}

/** How `heard` sounds without its spoken separators ("draft slots dot ts" → `draftslotsts`). */
function bareSound(heard: string): string {
  return sound(
    heard
      .split(/\s+/)
      .filter((x) => !SPOKEN_SEPARATORS[x.toLowerCase()])
      .join(" "),
  );
}

/** How far apart the two sides sound, 0–1: the sounds that differ over the longer side's; spoken separators ("dot", "punkt") may count as nothing. */
function apart(heard: string, written: string): number {
  const w = sound(written);
  const rel = (h: string) => distance(h, w) / Math.max(h.length, w.length, 1);
  const bare = bareSound(heard);
  return Math.min(rel(sound(heard)), bare ? rel(bare) : 1);
}

/**
 * Whether `heard` → `written` (one difference between a stretch and the sent text) is a mishearing worth learning,
 * as how far apart they sound (lower is closer), else null:
 * - each side is short: the written one a hotword (3 words, 40 characters), the heard one up to 6 words and 60
 *   characters, beyond 3 words only when it sounds like the written one (an identifier said word by word);
 * - the same numbers on both sides; letters on both; not only spacing, punctuation or case, unless that joins or
 *   cases words into a term ("dispatch composer" → `DispatchComposer`);
 * - not everyday words on both sides, not one side inside the other with more letters around ("composer" →
 *   `DispatchComposer`, "user" → `userId` add, they don't correct; one letter more or less may be a mishearing:
 *   "Ramble" → "Rambler"), not another form of the same word ("Problem" → "Probleme", "kurz" → "kürzer");
 * - they sound the same (Meier → Meyer, Stefan → Stephan, Mark → Marc), or alike (`apart`): at most 40 % differs
 *   ("Brunch" → "Branch", "Komet" → "Commit", not "update" → "upgrade"), an ordinary word keeping its first sound and
 *   at least 4 of them ("bar" → "baz", "affect" → "effect" are choices); a term may differ in up to two thirds ("tea
 *   of host" → `tf-hostd`). `strict` (a stretch's end, where the sent side was guessed) takes less than half for terms.
 */
export function judge(heard: string, written: string, terms: Terms, strict = false): number | null {
  const hw = heard.split(/\s+/).filter(Boolean);
  const ww = written.split(/\s+/).filter(Boolean);
  if (!hw.length || !ww.length || ww.length > WRITTEN_MAX.words || written.length > WRITTEN_MAX.chars || hw.length > HEARD_MAX.words || heard.length > HEARD_MAX.chars) return null;
  // A changed number is an edit of what was meant.
  const numbers = (s: string) => (s.match(/\p{N}+/gu) ?? []).join(" ");
  if (numbers(heard) !== numbers(written)) return null;
  const h = squash(heard);
  const w = squash(written);
  if (h.length < 2 || w.length < 2 || /^\p{N}+$/u.test(w)) return null;
  const term = isTerm(written, terms);
  if (h === w) return term ? 0 : null;
  if (commonWordsOnly(heard) && commonWordsOnly(written)) return null;
  if ((w.includes(h) || h.includes(w)) && Math.abs(w.length - h.length) >= 2) return null;
  const hs = sound(heard);
  const ws = sound(written);
  if (inflected(h, w) || inflected(hs, ws)) return null;
  // Word by word the same, another form of it, or another everyday word ("das Problem bleibt" → "die Probleme bleiben").
  const formOf = (x: string, y: string) => squash(x) === squash(y) || inflected(squash(x), squash(y)) || inflected(sound(x), sound(y)) || (isCommonWord(x) && isCommonWord(y));
  if (hw.length === ww.length && hw.every((x, i) => formOf(x, ww[i] ?? ""))) return null;
  // An ordinary word kept (or in another form) with words dropped or added around it: an edit ("Problem bleibt" → "Probleme").
  if (!term && hw.length !== ww.length && hw.some((x) => ww.some((y) => formOf(x, y)))) return null;
  // Spelled otherwise, sounding the same (Meier → Meyer, Stefan → Stephan, Kai → Kay, Philipp → Filip): misheard.
  if (hs === ws) return 0;
  // An ordinary word misheard keeps its first sound and is no short word: "bar" → "baz" or "affect" → "effect" is a choice.
  if (!term && (ws.length < 4 || (hs[0] !== ws[0] && bareSound(heard)[0] !== ws[0]))) return null;
  const rel = apart(heard, written);
  if (hw.length > WRITTEN_MAX.words && rel > 1 / 3) return null;
  return (!term ? rel <= 0.4 : strict ? rel < 1 / 2 : rel <= 2 / 3) ? rel : null;
}

/**
 * Whether one of Rambler's replacements (a slip it says it fixed, or a vocabulary term it wrote for other words) may
 * teach Your words: both sides within the dictionary's bounds, other words than were heard (a change of case alone is
 * Rambler's style, not a slip), no file reference with a path (`@src/x.ts`, `src/x.ts`: the repository's own, which
 * its vocabulary brings back there, and wrong in every other one), and a mishearing by the `judge` the person's
 * corrections get.
 */
export function ramblerTeaches(heard: string, written: string, terms: Terms): boolean {
  const h = cleanSide(heard, HEARD_MAX);
  const w = cleanSide(written, WRITTEN_MAX);
  if (!h || !w || fold(h) === fold(w) || w.startsWith("@") || /[/\\]/.test(w)) return false;
  return judge(h, w, terms) !== null;
}

// ───────────────────────────── alignment ─────────────────────────────

interface Tok extends WordSpan {
  /** Compared: NFC, lower case. */
  key: string;
}

const tokens = (s: string): Tok[] => wordSpans(s).map((w) => ({ ...w, key: w.text.normalize("NFC").toLowerCase() }));

/** A word both have scores this; a changed word, or one only one side has, costs one. */
const SAME = 3;
const OTHER = -1;

/**
 * The words of `a` that `b[from, to)` has at the same place, as index pairs (into `a` and `b`) in order: the best
 * alignment of all of `a` with any stretch of that window (its words before and after the stretch are free), changed
 * words preferred to words only one side has. Words are compared as ids. Null when another place, at least `a`'s
 * length away, aligns as well.
 */
function anchors(a: ArrayLike<number>, b: ArrayLike<number>, from = 0, to = b.length): [number, number][] | null {
  const n = a.length;
  const m = to - from;
  const w = m + 1;
  const dir = new Uint8Array((n + 1) * w);
  let prev = new Int32Array(w);
  let cur = new Int32Array(w);
  for (let i = 1; i <= n; i++) {
    const word = a[i - 1];
    cur[0] = (prev[0] ?? 0) + OTHER;
    dir[i * w] = 2;
    for (let j = 1; j <= m; j++) {
      const diag = (prev[j - 1] ?? 0) + (word === b[from + j - 1] ? SAME : OTHER);
      const up = (prev[j] ?? 0) + OTHER;
      const left = (cur[j - 1] ?? 0) + OTHER;
      const at = i * w + j;
      if (diag >= up && diag >= left) {
        cur[j] = diag;
        dir[at] = 1;
      } else if (up >= left) {
        cur[j] = up;
        dir[at] = 2;
      } else {
        cur[j] = left;
        dir[at] = 3;
      }
    }
    [prev, cur] = [cur, prev];
  }
  let end = 0;
  for (let j = 1; j <= m; j++) if ((prev[j] ?? 0) > (prev[end] ?? 0)) end = j;
  const out: [number, number][] = [];
  for (let i = n, j = end; i > 0; ) {
    const d = dir[i * w + j];
    if (d === 1) {
      if (a[i - 1] === b[from + j - 1]) out.push([i - 1, from + j - 1]);
      i--;
      j--;
    } else if (d === 2) i--;
    else j--;
  }
  // As good at another place of the text (pasted or typed twice): which one holds the dictated words is unknown. (With
  // nothing in common every place is as good: no anchors, which is not ambiguous.)
  if (out.length) for (let j = 0; j <= m; j++) if (prev[j] === prev[end] && Math.abs(j - end) >= Math.max(1, n)) return null;
  return out.reverse();
}

/**
 * `anchors` of `part` in `b`: in a window around where its words that `b` has only once are (so the cost follows the
 * stretch, not the whole text), else, or when too little of it is there, in all of `b`.
 */
function align(part: Int32Array, b: Int32Array, once: ReadonlyMap<number, number>): [number, number][] | null {
  const offsets: number[] = [];
  part.forEach((id, i) => {
    const j = once.get(id);
    if (j !== undefined && j >= 0) offsets.push(j - i);
  });
  if (offsets.length) {
    offsets.sort((x, y) => x - y);
    const diagonal = offsets[offsets.length >> 1] ?? 0;
    const slack = Math.max(WINDOW_SLACK, part.length);
    const pairs = anchors(part, b, Math.max(0, diagonal - slack), Math.min(b.length, Math.max(0, diagonal + part.length + slack)));
    if (pairs && pairs.length >= part.length * KEPT_MIN) return pairs;
  }
  return anchors(part, b);
}

interface Span {
  from: number;
  to: number;
}

/** `[from, to)` and the spans left without everyday words at its ends (one word at least stays). */
function trims(t: readonly Tok[], from: number, to: number): Span[] {
  const out: Span[] = [];
  for (let f = from; f < to; f++) {
    for (let e = to; e > f; e--) {
      out.push({ from: f, to: e });
      if (!isCommonWord(t[e - 1]?.text ?? "")) break;
    }
    if (!isCommonWord(t[f]?.text ?? "")) break;
  }
  return out;
}

const textOf = (s: string, t: readonly Tok[], { from, to }: Span) => {
  const first = t[from];
  const last = t[to - 1];
  return first && last ? s.slice(first.start, last.end).replace(/\s+/g, " ") : "";
};

/**
 * Stretches are aligned this many words at a time, overlapping by more than a difference can be long (so one at a
 * piece's edge is inside the next), against at most so many words of the sent text.
 */
const CHUNK = 300;
const OVERLAP = 20;
const SENT_WORDS_MAX = 5_000;
/** The sent text is cut here before it is read into words (5 000 words of 40 characters): a huge paste costs nothing. */
const SENT_CHARS_MAX = 200_000;
/** How far from where its words point a piece may have moved in the sent text (words typed inside it), at least. */
const WINDOW_SLACK = 60;
/** A stretch teaches only while at least half its words are still in the sent text: else it was rewritten or deleted. */
const KEPT_MIN = 0.5;
/** Differences of more words than this on a side are rewrites. */
const RUN_MAX = 6;

/** What the sent text `sent` teaches about the dictated stretches `ds` of its box (`terms`: the target's flock vocabulary). */
export function lessonOf<M extends MadeIn>(ds: readonly Dictated<M>[], sent: string, terms: Terms): Lesson<M> {
  const learn = new Map<string, Correction>();
  const reverted = new Set<M>();
  const stayed = new Set<M>();
  const b = tokens(sent.slice(0, SENT_CHARS_MAX)).slice(0, SENT_WORDS_MAX);
  // Words as ids, and where each word the sent text has only once is (-1: more than once).
  const ids = new Map<string, number>();
  const idOf = (t: Tok) => {
    let id = ids.get(t.key);
    if (id === undefined) {
      id = ids.size;
      ids.set(t.key, id);
    }
    return id;
  };
  const bi = Int32Array.from(b, idOf);
  const once = new Map<number, number>();
  bi.forEach((id, j) => once.set(id, once.has(id) ? -1 : j));
  for (const d of b.length ? ds : []) {
    const a = tokens(d.text);
    const ai = Int32Array.from(a, idOf);
    // Rambler's replacements, each as the words of what it wrote.
    const rambler = d.made.flatMap((m) => (m.by === "rambler" ? [{ m, words: wordSpans(m.written).map((w) => w.text) }] : [])).filter((x) => x.words.length > 0);
    for (let c = 0; c < a.length; c += CHUNK - OVERLAP) {
      const part = ai.subarray(c, c + CHUNK);
      const last = c + CHUNK >= a.length;
      const pairs = align(part, bi, once);
      // Nothing in common between a short dictation and a short text (a word into a short answer): one difference.
      const runs = pairs === null ? [] : pairs.length ? runsOf(part.length, pairs, b.length, c === 0, last) : part.length <= RUN_MAX && b.length <= RUN_MAX ? [wholeRun(part.length, b.length)] : [];
      // The words of a difference that teaches count as kept: "check tea of host logs" → "check tf-hostd logs" teaches.
      let kept = pairs?.length ?? 0;
      const found: (Correction | { made: M })[] = [];
      for (const run of runs) {
        const f = judgeRun(d, a, { ...run, heard: { from: run.heard.from + c, to: run.heard.to + c } }, sent, b, terms);
        if (f === null) continue;
        kept += run.heard.to - run.heard.from;
        found.push(f);
      }
      if (kept > 0 && kept >= part.length * KEPT_MIN) {
        for (const f of found) {
          if ("made" in f) reverted.add(f.made);
          else learn.set(`${fold(f.heard)}\u0001${f.written}`, f);
        }
        if (pairs) for (const m of stayedAt(rambler, a, b, pairs, c)) stayed.add(m);
      }
      if (last) break;
    }
  }
  return { learn: [...learn.values()], reverted: [...reverted], stayed: [...stayed].filter((m) => !reverted.has(m)) };
}

/**
 * Of Rambler's replacements in a stretch `a` (as the words each wrote), those whose words the sent text `b` has as
 * written, one after another, where the alignment of the piece at `c` (`pairs`) puts the stretch's own.
 */
function stayedAt<M>(rambler: readonly { m: M; words: readonly string[] }[], a: readonly Tok[], b: readonly Tok[], pairs: readonly [number, number][], c: number): M[] {
  if (!rambler.length) return [];
  const to = new Map<number, number>();
  for (const [i, j] of pairs) to.set(i + c, j);
  return rambler.flatMap(({ m, words }) =>
    pairs.some(([i, j]) => words.every((w, k) => a[i + c + k]?.text === w && to.get(i + c + k) === j + k && b[j + k]?.text === w)) ? [m] : [],
  );
}

interface Run {
  heard: Span;
  /** The sent words there; for a stretch's end, the choices next to the last common word. */
  written: Span[];
  end: boolean;
}

/** All of `n` dictated words against every 1–3 of the `m` sent ones, as a stretch's end is judged (strictly). */
function wholeRun(n: number, m: number): Run {
  const written: Span[] = [];
  for (let from = 0; from < m; from++) for (let to = from + 1; to <= Math.min(m, from + WRITTEN_MAX.words); to++) written.push({ from, to });
  return { heard: { from: 0, to: n }, written, end: true };
}

/**
 * The differences of a piece of `n` words aligned by `pairs` with `m` sent words: between common words, and at the
 * stretch's own start (`head`) and end (`tail`); a piece's other edges are inside its neighbours.
 */
function runsOf(n: number, pairs: readonly [number, number][], m: number, head: boolean, tail: boolean): Run[] {
  const runs: Run[] = [];
  const first = pairs[0];
  const last = pairs[pairs.length - 1];
  if (!first || !last) return runs;
  const near = (from: number, to: number, before: boolean): Span[] =>
    Array.from({ length: Math.min(3, Math.max(0, to - from)) }, (_, k) => (before ? { from: to - k - 1, to } : { from, to: from + k + 1 }));
  if (head && first[0] > 0) runs.push({ heard: { from: 0, to: first[0] }, written: near(0, first[1], true), end: true });
  for (let k = 1; k < pairs.length; k++) {
    const [i0, j0] = pairs[k - 1] ?? [0, 0];
    const [i1, j1] = pairs[k] ?? [0, 0];
    if (i1 > i0 + 1 && j1 > j0 + 1) runs.push({ heard: { from: i0 + 1, to: i1 }, written: [{ from: j0 + 1, to: j1 }], end: false });
  }
  if (tail && last[0] < n - 1) runs.push({ heard: { from: last[0] + 1, to: n }, written: near(last[1] + 1, m, false), end: true });
  return runs.filter((r) => r.heard.to - r.heard.from <= RUN_MAX && r.written.length > 0 && r.written.every((s) => s.to - s.from <= RUN_MAX));
}

/** One difference: a replacement put back (`made`), the best correction it teaches, or null. */
function judgeRun<M extends MadeIn>(d: Dictated<M>, a: readonly Tok[], run: Run, sent: string, b: readonly Tok[], terms: Terms): Correction | { made: M } | null {
  const heard = textOf(d.text, a, run.heard);
  const folded = ` ${fold(heard)} `;
  for (const span of run.written) {
    const written = textOf(sent, b, span);
    const made = d.made.find((x) => fold(x.written) === fold(heard) && squash(x.heard) === squash(written));
    if (made) return { made };
  }
  // A difference over a replacement the app made is no mishearing of the engine's.
  if (d.made.some((x) => folded.includes(` ${fold(x.written)} `))) return null;
  let best: { pair: Correction; rel: number; size: number } | null = null;
  for (const hs of trims(a, run.heard.from, run.heard.to)) {
    for (const ws of run.end ? run.written : trims(b, run.written[0]?.from ?? 0, run.written[0]?.to ?? 0)) {
      const pair = { heard: textOf(d.text, a, hs), written: textOf(sent, b, ws) };
      const rel = judge(pair.heard, pair.written, terms, run.end);
      const size = hs.to - hs.from + ws.to - ws.from;
      if (rel !== null && (!best || rel < best.rel || (rel === best.rel && size > best.size))) best = { pair, rel, size };
    }
  }
  return best?.pair ?? null;
}
