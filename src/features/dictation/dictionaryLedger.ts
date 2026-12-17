import { toast } from "@/design";
import { type Correction, fold, learnCorrections, unlearnCorrections, weakenWord, wordsNow } from "./dictionary";
import { type Dictated, lessonOf, type MadeIn, termsOf } from "./dictionaryLearn";
import { type VocabTarget, vocabularyNow } from "./vocabulary";

/*
 * What dictation put into each text box (by the box's draft key) until it is sent or emptied: the stretches a send
 * aligns with what it sends to learn the person's corrections (`lessonFor`, `./dictionaryLearn`; docs/architecture.md
 * §6.16 "Your words"). In memory only, bounded, and nothing at all while learning is off.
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

/**
 * What sending `sent` from `box` teaches, worked out now (the box may change while the send is on its way); the
 * returned function learns it once the send went through: the corrections (`learnCorrections`), and the replacements
 * of the person's words that were put back to what was heard (each counts against its word). Those stretches are spent:
 * the lesson is learned only while every one of them is still the box's, so the same words sent twice (a second
 * Enter during the round trip) teach once. A correction that replaces automatically from now on is announced, with Undo.
 */
export function lessonFor(box: string | undefined, sent: string): () => void {
  const b = box ? boxes.get(box) : undefined;
  if (!box || !b?.stretches.length || !wordsNow().learn) return noop;
  // The flock's words say what is a term; the person's own words don't vouch for themselves.
  const vocabulary = b.target ? vocabularyNow(b.target).terms.filter((t) => t.kind !== "word") : [];
  const terms = termsOf(vocabulary.map((t) => t.text));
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
    const promoted = learnCorrections(lesson.learn);
    if (promoted.length) announce(promoted);
  };
}

/** The corrections that replace automatically from now on, with Undo (they go back to guiding only). */
function announce(pairs: readonly Correction[]): void {
  const one = pairs.length === 1 ? pairs[0] : undefined;
  toast({
    title: one ? `“${one.heard}” → “${one.written}” from now on` : `${pairs.length} of your words from now on`,
    description: one ? "You corrected it twice, so dictation writes it this way as you speak. Your words are in Settings → Dictation." : `${pairs.map((p) => `${p.heard} → ${p.written}`).join(" · ")}: you corrected each twice.`,
    status: "done",
    action: { label: "Undo", onClick: () => unlearnCorrections(pairs) },
    duration: 8_000,
  });
}
