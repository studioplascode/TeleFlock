import { announce } from "@/design";
import { type Correction, fold, learnCorrections, type Taught, unlearnCorrections, weakenWord, wordsNow } from "./dictionary";
import { type Dictated, type Lesson, lessonOf, type MadeIn, ramblerTeaches, type Terms, termsOf } from "./dictionaryLearn";
import { type VocabTarget, vocabularyNow } from "./vocabulary";

/*
 * What dictation put into each text box (by the box's draft key) until it is sent or emptied: the stretches a send
 * aligns with what it sends to learn the person's corrections and the fixes of Rambler's they sent as written
 * (`lessonFor`, `./dictionaryLearn`; docs/architecture.md §6.16 "Your words"). In memory only, bounded, and nothing at
 * all while learning is off.
 */

/** A replacement the app made in a stretch; `done`: the person put it back by its mark, which counted already. */
export interface LedgerMade extends MadeIn {
  done?: boolean;
}

/** One dictation's text in a box, as it went in: a session's phrases (Rambler off) or one fill (Rambler on). */
export interface Stretch extends Dictated<LedgerMade> {
  made: LedgerMade[];
}

interface Box {
  stretches: Stretch[];
  /** Whose words the box writes (its flock vocabulary says what is a term). */
  target?: VocabTarget;
}

const BOXES_MAX = 32;
const STRETCHES_MAX = 16;
/** The longest dictation Rambler takes is 12 000 characters: two of them. */
const BOX_CHARS_MAX = 24_000;
/** Replacements remembered per stretch (the newest). */
const MADE_MAX = 200;

const boxes = new Map<string, Box>();
const noop = () => {};

/** The box of `key`, as the most recently used (the oldest go past `BOXES_MAX`). */
function boxOf(key: string, target: VocabTarget | undefined): Box {
  const b = boxes.get(key) ?? { stretches: [] };
  boxes.delete(key);
  boxes.set(key, b);
  if (target) b.target = target;
  for (const old of boxes.keys()) {
    if (boxes.size <= BOXES_MAX) break;
    boxes.delete(old);
  }
  return b;
}

/** At most `STRETCHES_MAX` stretches and `BOX_CHARS_MAX` characters in a box: the oldest go first. */
function bound(b: Box): void {
  const last = b.stretches[b.stretches.length - 1];
  if (last && last.text.length > BOX_CHARS_MAX) last.text = last.text.slice(-BOX_CHARS_MAX).replace(/^\S*\s+/, "");
  let chars = b.stretches.reduce((n, s) => n + s.text.length, 0);
  while (b.stretches.length > 1 && (b.stretches.length > STRETCHES_MAX || chars > BOX_CHARS_MAX)) chars -= b.stretches.shift()?.text.length ?? 0;
}

/** A new stretch in `box` holding `text`; null while learning is off. */
export function newStretch(box: string, target: VocabTarget | undefined, text: string, made: LedgerMade[]): Stretch | null {
  if (!wordsNow().learn) return null;
  const b = boxOf(box, target);
  const s: Stretch = { text, made: made.slice(-MADE_MAX) };
  b.stretches.push(s);
  bound(b);
  return s;
}

/**
 * The next phrase of a session's stretch `s` (Rambler off: each one as it is appended to the box); a new stretch when
 * there is none yet, or when `s` was sent meanwhile (what comes after a send is the next message's). Null while learning
 * is off.
 */
export function extendStretch(box: string, target: VocabTarget | undefined, s: Stretch | null, phrase: string, made: LedgerMade[]): Stretch | null {
  const b = boxes.get(box);
  if (!s || !b?.stretches.includes(s)) return newStretch(box, target, phrase, made);
  s.text = s.text ? `${s.text} ${phrase}` : phrase;
  if (made.length) s.made = [...s.made, ...made].slice(-MADE_MAX);
  bound(b);
  return s;
}

/** A fill swapped for its other version ("Use raw transcript" and back). */
export function setStretch(s: Stretch, text: string, made: LedgerMade[]): void {
  s.text = text;
  s.made = made.slice(-MADE_MAX);
}

/** A fill taken out again (the strip's Undo). */
export function dropStretch(box: string, s: Stretch): void {
  const b = boxes.get(box);
  if (b) b.stretches = b.stretches.filter((x) => x !== s);
}

/** The box was emptied or sent: what dictation put in is gone from it. */
export function forgetBox(box: string): void {
  boxes.delete(box);
}

/** The person put back a replacement in `box` by its mark: it counted then, so the send doesn't count it again. */
export function markPutBack(box: string, written: string, heard: string): void {
  for (const s of boxes.get(box)?.stretches ?? []) {
    const m = s.made.find((x) => !x.done && x.written === written && fold(x.heard) === fold(heard));
    if (m) {
      m.done = true;
      return;
    }
  }
}

/** Tests: every box forgotten. */
export function resetLedger(): void {
  boxes.clear();
}

/** What is a term in a box writing to `target`: its flock vocabulary (the person's own words don't vouch for themselves). */
export function termsFor(target: VocabTarget | undefined): Terms {
  return termsOf(target ? vocabularyNow(target).terms.flatMap((t) => (t.kind === "word" ? [] : [t.text])) : []);
}

/**
 * What sending `sent` from `box` teaches, worked out now (the box may change while the send is on its way); the
 * returned function learns it once the send went through: the corrections (`learnCorrections`), Rambler's replacements
 * sent as written (`ramblerLessons`), and the replacements of the person's words that were put back to what was heard
 * (each counts against its word). Those stretches are spent: the lesson is learned only while every one of them is
 * still the box's, so the same words sent twice (a second Enter during the round trip) teach once. A correction that
 * replaces automatically from now on, and a new word from Rambler, is announced, with Undo.
 */
export function lessonFor(box: string | undefined, sent: string): () => void {
  const b = box ? boxes.get(box) : undefined;
  if (!box || !b?.stretches.length || !wordsNow().learn) return noop;
  const terms = termsFor(b.target);
  const spent = [...b.stretches];
  const lesson = lessonOf(spent, sent, terms);
  // A replacement of Rambler's put back by typing (or a Ctrl+Z over the whole fill) is no per-term choice: only its mark makes a keep.
  const reverted = lesson.reverted.filter((m) => m.by === "words" && !m.done);
  return () => {
    if (!spent.every((s) => b.stretches.includes(s))) return;
    b.stretches = b.stretches.filter((s) => !spent.includes(s));
    for (const m of reverted) {
      if (m.done) continue;
      m.done = true;
      weakenWord(m.heard, m.written);
    }
    const { promoted, added } = learnCorrections([...lesson.learn, ...ramblerLessons(spent, lesson, terms)]);
    if (promoted.length || added.length) tell(promoted, added);
  };
}

/**
 * What Rambler's replacements in `spent` teach: each pair the sent text still has as written (`lesson.stayed`), once,
 * that looks like a mishearing (`ramblerTeaches`) and isn't one of the person's corrections in the same send; none of a
 * pair put back anywhere in it (by typing, or by its mark).
 */
function ramblerLessons(spent: readonly Stretch[], lesson: Lesson<LedgerMade>, terms: Terms): Taught[] {
  const key = (c: Correction) => `${fold(c.heard)}\u0001${c.written}`;
  const skip = new Set([...lesson.learn, ...lesson.reverted, ...spent.flatMap((s) => s.made.filter((m) => m.done))].map(key));
  const out = new Map<string, Taught>();
  for (const m of lesson.stayed) {
    const k = key(m);
    if (m.by !== "rambler" || skip.has(k) || out.has(k) || !ramblerTeaches(m.heard, m.written, terms)) continue;
    out.set(k, { heard: m.heard, written: m.written, by: "rambler" });
  }
  return [...out.values()];
}

/**
 * One toast for what a send taught: the corrections that replace automatically from now on and Rambler's new words,
 * with Undo (a promotion goes back to guiding only, a new word goes). Not on phones: Your words in Settings lists them.
 */
function tell(promoted: readonly Taught[], added: readonly Taught[]): void {
  const all = [...promoted, ...added];
  const one = all.length === 1 ? all[0] : undefined;
  const list = (pairs: readonly Taught[]) => pairs.map((p) => `${p.heard} → ${p.written}`).join(" · ");
  const where = "Your words are in Settings → Dictation.";
  let title: string;
  let description: string;
  if (one && promoted.length) {
    title = `“${one.heard}” → “${one.written}” from now on`;
    description = `${one.by ? "Rambler fixed it again and you sent it" : "You corrected it twice"}, so dictation writes it this way as you speak. ${where}`;
  } else if (one) {
    title = `“${one.heard}” → “${one.written}” added to your words`;
    description = `Rambler fixed what dictation heard and you sent it, so it now helps speech recognition and Rambler spell it. ${where}`;
  } else if (!added.length) {
    title = `${promoted.length} of your words from now on`;
    description = `${list(promoted)}: each corrected twice.`;
  } else if (!promoted.length) {
    title = `${added.length} of Rambler's fixes added to your words`;
    description = `${list(added)}: Rambler fixed what dictation heard and you sent them. ${where}`;
  } else {
    title = `${all.length} changes to your words`;
    description = `From now on: ${list(promoted)}. Added from Rambler's fixes: ${list(added)}.`;
  }
  announce({ title, description, status: "done", action: { label: "Undo", onClick: () => unlearnCorrections(all) }, duration: 8_000 });
}
