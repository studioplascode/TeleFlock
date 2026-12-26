import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRambler, type Rambler, type RambleResult, type RambleState, prewarmRamble, suggestRamble, useCore, usePrefs } from "@/core";
import { type Dictation, useDictation } from "@/features/session/composer/useDictation";
import { type Correction, countUse, keepAsSaid, keptOf, type MadeWord, replaceWords, useWords, weakenWord, wordsNow } from "./dictionary";
import { ramblerTeaches } from "./dictionaryLearn";
import { dropStretch, extendStretch, forgetBox, type LedgerMade, markPutBack, newStretch, setStretch, type Stretch, termsFor } from "./dictionaryLedger";
import { joiner, replaceRange, type SetText, type TextField } from "./edit";
import { MicBlockedCard } from "./MicBlocked";
import { RamblerCard, RamblerDropped, RamblerResult } from "./RamblerCard";
import { type ReplacementMarks, useReplacementMarks } from "./ReplacementMarks";
import { findYours, followReplacements, rambleReplacements, type Replacement, revertAll } from "./replacements";
import { primeContext, rambleContext, rambleTerms, wordsContext } from "./rambleContext";
import { primeVocabulary, type VocabTarget, vocabularyNow, wordsVocabulary } from "./vocabulary";
import { createVoiceGate, type Voice } from "./voice";

export interface RamblerDictationOptions {
  /** The host whose model tidies the dictation: the composer's agent, Dispatch's target. Unset: any online host. */
  hostId?: string;
  /** What the box says of itself, where its `target` doesn't (`Answers the agent's question: …`): sent with the call. */
  about?: string;
  /**
   * What the box writes to (an agent, one of its subagents or side questions, a question it asks, or Dispatch's
   * repository on its host): its flock vocabulary biases the speech recognizer (desktop hotwords, Android's biasing
   * strings) and goes to Rambler with the conversation the words belong to (`./rambleContext`).
   */
  target?: VocabTarget;
  /** The box's current text. */
  text: string;
  setText: SetText;
  field: RefObject<TextField | null>;
  /** Phone: the box is not focused for the fill (that would raise the keyboard), so it is a draft edit; Ctrl+Z then has nothing to undo, the strip's Undo does. */
  mobile: boolean;
  /** `sun`: the panel and the underlines are drawn for the ask card's sunset background. */
  tone?: "sun";
  /** Rambler's card before the first word; "Say what you want done…" unless given. */
  say?: string;
  /**
   * The box's draft key: what dictation puts in is remembered under it (in memory, `./dictionaryLedger`), so the send
   * learns the person's corrections and Rambler's fixes sent as written (`lessonFor`, Your words). Unset: this box
   * teaches nothing.
   */
  box?: string;
}

export interface RamblerDictation {
  /** Use in place of `useDictation`: with Rambler on, `interim` stays empty (the card shows it) and nothing is written until the user stops. */
  dictation: Dictation;
  /**
   * The Rambler card while dictating and tidying (with "Use as dictated" and "Cancel"), the notice when the microphone
   * is blocked, the "Use raw transcript / Undo" strip after the fill (or "Use as dictated" after a cancel), else null:
   * render it above the box.
   */
  panel: ReactNode;
  /**
   * The terms Rambler and the person's own words put in for other words, underlined in a text area (`backdrop` next to
   * the box's other mirrors, `pointer` merged into its handlers): a click puts back what was said (Rambler's then stays
   * as said next time, one of the person's words counts it against itself), and so does Ctrl+Z right after a fill for
   * Rambler's (the fill is two edits: the words as said, then the terms).
   */
  marks: ReplacementMarks;
  /** The microphone listens, or what was said is being tidied; null once every word is in the box. */
  voice: Voice;
  /** For a send that takes the spoken words along: stops the microphone and waits until they are in the box; false: they won't come (`VoiceGate.settled`). */
  settled(): Promise<boolean>;
}

/** What the last fill put in the box, so the strip can swap it for the other version or take it out again. */
interface Fill {
  /** Where the filled text starts (after the joining space) and the space before it. */
  start: number;
  gap: number;
  /** The model's rewrite was used (not the raw fallback after a failure). */
  cleaned: boolean;
  /** In the box now, and the other version (`null`: none, they are the same or there is no rewrite). */
  shown: string;
  other: string | null;
  usingRaw: boolean;
  error: string | null;
  role: string;
  model?: string;
  /** What the box remembers of this fill for learning, and the replacements in each version. */
  stretch: Stretch | null;
  made: { rewrite: LedgerMade[]; raw: LedgerMade[] };
}

const madeOf = (reps: readonly Replacement[]): LedgerMade[] => reps.map((r) => ({ heard: r.said, written: r.term, by: r.yours ? "words" : "rambler" }));

const NONE: RambleState = { raw: "", thinking: false, error: null, since: null, progress: null };
const noSubscribe = () => () => {};

/** The first online host, for a composer without a host of its own. */
function useAnyOnlineHost(): string | undefined {
  return useCore((s) => s.profiles.find((p) => s.status[p.id]?.phase === "online")?.id);
}

/**
 * Dictation for a text box, with Rambler (Settings → Dictation) when it is on: the finished utterances go to a
 * `Rambler` session instead of the box and the card above shows them as they are heard, with no model call. When the
 * dictation ends (Stop, the engine ending it, the field closing), one call tidies the whole transcript, as long as the
 * model works on it (the card names the role and model, what it does and for how long), and the result is filled in
 * as one edit (Ctrl+Z undoes it) with "Use raw transcript" and Undo. Meanwhile "Use as dictated" puts the words in now
 * and "Cancel" puts nothing in; either way the late rewrite is dropped, so it never lands on what the person did since.
 * Rambler off, or no host to ask: the plain behaviour, each phrase appended as it is recognised.
 */
export function useRamblerDictation(o: RamblerDictationOptions): RamblerDictation {
  const enabled = usePrefs((s) => s.rambler);
  const role = usePrefs((s) => s.ramblerRole);
  const online = useAnyOnlineHost();
  const host = o.hostId ?? online;

  const [session, setSession] = useState<Rambler | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [fill, setFill] = useState<Fill | null>(null);
  /** The terms the last fill put in for other words, where they were then (followed through later edits below). */
  const [replaced, setReplaced] = useState<Replacement[]>([]);
  /** Each session's vocabulary, as its call was given it. */
  const termsOf = useRef(new WeakMap<Rambler, string[]>());
  /** The words of a session whose tidying was cancelled (with what the person's words replaced in them): in no box unless the person asks. */
  const [dropped, setDropped] = useState<{ text: string; yours: Correction[] } | null>(null);
  /** The session `onFinal` / `onEnd` talk to (state would lag a render behind a tap). */
  const live = useRef<Rambler | null>(null);
  const ending = useRef<Rambler | null>(null);
  /** The session whose tidying the person cancelled. */
  const discard = useRef<Rambler | null>(null);
  /** The role the live session asked for. */
  const [asked, setAsked] = useState(role);
  const latest = useRef(o);
  latest.current = o;
  /** What this box remembers of the running dictation's phrases (Rambler off), for learning from the send. */
  const stretch = useRef<Stretch | null>(null);
  /** A send waits here for the words still on their way (`settled`). */
  const [gate] = useState(createVoiceGate);
  /** The box went away: no render tells the gate any more. */
  const gone = useRef(false);
  /** The replacements the person's words made in each Rambler session's transcript. */
  const yoursOf = useRef(new WeakMap<Rambler, Correction[]>());

  const append = (phrase: string, made: readonly MadeWord[] = []) => {
    if (!phrase) return;
    const { setText, text, box, target } = latest.current;
    const at = text.length + joiner(text).length;
    setText((t) => `${t}${joiner(t)}${phrase}`);
    if (made.length) setReplaced((cur) => [...followReplacements(text, cur), ...made.map((m) => ({ start: at + m.start, end: at + m.end, term: m.written, said: m.heard, yours: true as const }))]);
    if (!box) return;
    stretch.current = extendStretch(
      box,
      target,
      stretch.current,
      phrase,
      made.map((m): LedgerMade => ({ heard: m.heard, written: m.written, by: "words" })),
    );
  };

  /** A recognised utterance: the person's words written in, then to Rambler's transcript or the box. */
  const heard = (phrase: string) => {
    const r = replaceWords(phrase);
    countUse(r.made);
    const s = live.current;
    if (!s) {
      append(r.text, r.made);
      return;
    }
    s.push(r.text);
    if (r.made.length) yoursOf.current.set(s, [...(yoursOf.current.get(s) ?? []), ...r.made.map(({ heard: h, written }) => ({ heard: h, written }))]);
  };

  /**
   * `terms`: the vocabulary the rewrite was made with (its replacements are found and underlined, and so are the slips
   * it says it fixed that check out); `yours`: what the person's words replaced in the transcript (underlined where the
   * fill still has them). A replacement the person kept as said before is put back at once: Rambler was told, this
   * makes sure.
   */
  const apply = (res: RambleResult, terms: readonly string[] = [], yours: readonly Correction[] = []) => {
    const { field, setText, mobile, text, box, target } = latest.current;
    if (!res.text) return;
    const before = text;
    const gap = joiner(before);
    const start = before.length + gap.length;
    let shown = res.text;
    // A slip the rewrite says it fixed is judged as the person's corrections are, against the target's words.
    const fixes = (res.cleaned && res.fixes) || [];
    const judged = fixes.length ? termsFor(target) : undefined;
    const find = (t: string) => (res.cleaned ? rambleReplacements(t, res.raw, terms, fixes, (h, w) => judged !== undefined && ramblerTeaches(h, w, judged)) : []);
    let reps = find(shown);
    const kept = keptOf(wordsNow().entries);
    const putBack = reps.filter((r) => kept(r.said, r.term));
    if (putBack.length) {
      shown = revertAll(shown, putBack);
      reps = find(shown);
    }
    const mine = findYours(shown, yours, reps);
    if (reps.length) {
      // Two edits, two undo steps: the words as said, then the terms over them (Ctrl+Z puts the words back first).
      const said = revertAll(shown, reps);
      flushSync(() => replaceRange(field.current, setText, before.length, before.length, gap + said, !mobile));
      replaceRange(field.current, setText, start, start + said.length, shown, !mobile);
    } else {
      replaceRange(field.current, setText, before.length, before.length, gap + shown, !mobile);
    }
    setReplaced([...reps, ...mine].sort((a, b) => a.start - b.start).map((r) => ({ ...r, start: r.start + start, end: r.end + start })));
    const other = res.cleaned && res.raw !== shown ? res.raw : null;
    const made = { rewrite: madeOf([...reps, ...mine]), raw: other === null ? [] : madeOf(findYours(other, yours, [])) };
    setFill({
      start,
      gap: gap.length,
      cleaned: res.cleaned,
      shown,
      other,
      usingRaw: false,
      error: res.error,
      role: res.role ?? asked,
      ...(res.model ? { model: res.model } : {}),
      stretch: box ? newStretch(box, target, shown, made.rewrite) : null,
      made,
    });
  };

  const end = () => {
    const s = live.current;
    if (!s || ending.current === s) return;
    ending.current = s;
    setFinishing(true);
    void s.finish().then((res) => {
      if (live.current !== s) return;
      live.current = null;
      ending.current = null;
      setSession(null);
      setFinishing(false);
      if (discard.current === s) {
        discard.current = null;
        setDropped(res.raw ? { text: res.raw, yours: yoursOf.current.get(s) ?? [] } : null);
      } else apply(res, termsOf.current.get(s), yoursOf.current.get(s));
      if (gone.current) gate.update(null);
    });
  };

  /** While tidying: stop waiting (the call stops on the host); the words go in as dictated (`keep`) or nowhere. */
  const stopTidying = (keep: boolean) => {
    const s = live.current;
    if (!s || ending.current !== s) return;
    if (!keep) {
      discard.current = s;
      gate.drop();
    }
    s.cancel();
  };

  const targetKey = o.target ? `${o.target.hostId}\u0001${o.target.agentId ?? ""}\u0001${o.target.cwd ?? ""}` : "";
  // The host's words are fetched while the box shows, so a tap on the mic has them at once.
  useEffect(() => {
    const t = latest.current.target;
    if (t) void primeVocabulary(t);
  }, [targetKey]);

  const dictation = useDictation(
    (phrase) => heard(phrase),
    () => end(),
    () => (latest.current.target ? vocabularyNow(latest.current.target) : wordsVocabulary()),
  );
  // The words still being recognised get the person's words too (the list is followed, so a change shows at once).
  const words = useWords();
  const interim = useMemo(() => replaceWords(dictation.interim, words).text, [dictation.interim, words]);

  // The box was emptied (sent, or the person deleted everything): what dictation put in is gone from it.
  const empty = !o.text.trim();
  const busy = dictation.listening || finishing;
  useEffect(() => {
    if (!empty || busy) return;
    stretch.current = null;
    if (latest.current.box) forgetBox(latest.current.box);
  }, [empty, busy, o.box]);

  // The microphone could not start (blocked, no engine): nothing will ever end this session.
  const micBlocked = dictation.blocked !== null;
  useEffect(() => {
    if (!(dictation.error || micBlocked) || dictation.listening || finishing || !live.current) return;
    live.current.cancel();
    live.current = null;
    setSession(null);
  }, [dictation.error, micBlocked, dictation.listening, finishing]);

  const voice: Voice = dictation.listening ? "listening" : finishing ? "tidying" : null;
  const failed = dictation.error !== null || micBlocked;
  useEffect(() => gate.update(voice, failed), [gate, voice, failed]);

  // Leaving the screen mid-dictation: what was said still lands in the draft. A send that waits for the tidying waits on
  // and goes; one that waits for the recognizer, which stops here in the middle of a word, doesn't.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (!ending.current) gate.close();
      end();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const state = useSyncExternalStore(session ? session.subscribe : noSubscribe, session ? session.state : () => NONE);

  const toggle = () => {
    if (finishing) return;
    // What the words are about, read again as the microphone goes off: it is there once the last words are.
    if (dictation.listening && live.current && latest.current.target) void primeContext(latest.current.target, 0);
    // Each dictation is a stretch of its own.
    if (!dictation.listening) stretch.current = null;
    if (!dictation.listening && enabled && host && dictation.supported && !dictation.needsModel) {
      const id = host;
      const target = latest.current.target;
      if (target) void primeContext(target);
      const next: Rambler = createRambler({
        rewrite: (input, call) => suggestRamble(id, input, { role, onProgress: call.onProgress, signal: call.signal }),
        // The host starts omp for this role now and keeps it while the person speaks: the call after the stop costs the model's time only.
        warm: () => prewarmRamble(id, { role }),
        ...(latest.current.about ? { about: latest.current.about } : {}),
        // The target's words, work and conversation, and what the box holds; without a target, the person's own words still go.
        context: async () => {
          const c = target ? await rambleContext(target, latest.current.text) : wordsContext(latest.current.text);
          termsOf.current.set(next, rambleTerms(c));
          return c;
        },
      });
      live.current?.cancel();
      live.current = next;
      setAsked(role);
      setSession(next);
      setFill(null);
      setReplaced([]);
      setDropped(null);
    }
    dictation.toggle();
  };

  const shownFill = fill && o.text.slice(fill.start, fill.start + fill.shown.length) === fill.shown ? fill : null;

  const swap = () => {
    if (!shownFill?.other) return;
    const { field, setText, mobile } = latest.current;
    const next = shownFill.other;
    replaceRange(field.current, setText, shownFill.start, shownFill.start + shownFill.shown.length, next, !mobile);
    // The whole version is swapped: that teaches nothing about any one word, the box just holds the other one now.
    if (shownFill.stretch) setStretch(shownFill.stretch, next, shownFill.usingRaw ? shownFill.made.rewrite : shownFill.made.raw);
    setFill({ ...shownFill, shown: next, other: shownFill.shown, usingRaw: !shownFill.usingRaw });
  };
  const undo = () => {
    if (!shownFill) return;
    const { field, setText, mobile, box } = latest.current;
    replaceRange(field.current, setText, shownFill.start - shownFill.gap, shownFill.start + shownFill.shown.length, "", !mobile);
    if (box && shownFill.stretch) dropStretch(box, shownFill.stretch);
    setFill(null);
  };

  const putDropped = () => {
    if (!dropped) return;
    setDropped(null);
    apply({ text: dropped.text, raw: dropped.text, cleaned: false, error: null }, [], dropped.yours);
  };

  // The replaced terms still in the box, where they are now: one the person edited, or put back, is gone.
  const shownMarks = useMemo(() => followReplacements(o.text, replaced), [o.text, replaced]);
  const revertMark = (i: number) => {
    const m = shownMarks[i];
    if (!m) return;
    const { field, setText, mobile, box } = latest.current;
    replaceRange(field.current, setText, m.start, m.end, m.said, !mobile);
    // One word put back by hand: Rambler's term stays as said next time; one of the person's words counts it against itself.
    if (m.yours) weakenWord(m.said, m.term);
    else keepAsSaid(m.said, m.term);
    if (box) markPutBack(box, m.term, m.said);
  };
  const marks = useReplacementMarks(o.field as RefObject<HTMLTextAreaElement | null>, o.text, shownMarks, revertMark, words.learn, o.tone);

  const panel: ReactNode =
    session && (dictation.listening || finishing) ? (
      <RamblerCard
        state={state}
        interim={interim}
        listening={dictation.listening}
        role={asked}
        say={o.say}
        onUseRaw={() => stopTidying(true)}
        onCancel={() => stopTidying(false)}
        mobile={o.mobile}
        tone={o.tone}
      />
    ) : dictation.blocked ? (
      <MicBlockedCard blocked={dictation.blocked} mobile={o.mobile} tone={o.tone} />
    ) : shownFill ? (
      <RamblerResult
        cleaned={shownFill.cleaned}
        usingRaw={shownFill.usingRaw}
        canSwap={shownFill.other !== null}
        error={shownFill.error}
        role={shownFill.role}
        {...(shownFill.model ? { model: shownFill.model } : {})}
        onSwap={swap}
        onUndo={undo}
        onDismiss={() => setFill(null)}
        mobile={o.mobile}
        tone={o.tone}
      />
    ) : dropped ? (
      <RamblerDropped onUseRaw={putDropped} onDismiss={() => setDropped(null)} mobile={o.mobile} tone={o.tone} />
    ) : null;

  return { dictation: { ...dictation, toggle, interim: session ? "" : interim }, panel, marks, voice, settled: () => gate.settled(toggle) };
}
