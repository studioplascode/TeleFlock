import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRambler, type Rambler, type RambleResult, type RambleState, prewarmRamble, suggestRamble, useCore, usePrefs } from "@/core";
import { type Dictation, useDictation } from "@/features/session/composer/useDictation";
import { joiner, replaceRange, type SetText, type TextField } from "./edit";
import { MicBlockedCard } from "./MicBlocked";
import { RamblerCard, RamblerDropped, RamblerResult } from "./RamblerCard";
import { type ReplacementMarks, useReplacementMarks } from "./ReplacementMarks";
import { findReplacements, followReplacements, type Replacement, revertAll } from "./replacements";
import { primeVocabulary, rambleContext, rambleTerms, type VocabTarget, vocabularyNow } from "./vocabulary";

export interface RamblerDictationOptions {
  /** The host whose model tidies the dictation: the composer's agent, Dispatch's target. Unset: any online host. */
  hostId?: string;
  /** Where the prompt goes, in a few words (repository, agent title): sent with the call so names are spelled right. */
  about?: string;
  /**
   * What the box writes to (an agent, or Dispatch's repository on its host): its flock vocabulary biases the speech
   * recognizer (desktop hotwords, Android's biasing strings) and goes to Rambler with the agent's work.
   */
  target?: VocabTarget;
  /** The box's current text. */
  text: string;
  setText: SetText;
  field: RefObject<TextField | null>;
  /** Phone: the box is not focused for the fill (that would raise the keyboard), so it is a draft edit; Ctrl+Z then has nothing to undo, the strip's Undo does. */
  mobile: boolean;
  /** `sun`: the panel is drawn for the ask card's sunset background. */
  tone?: "sun";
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
   * The terms Rambler put in for other words, underlined in a text area (`backdrop` next to the box's other mirrors,
   * `pointer` merged into its handlers): a click puts back what was said, and so does Ctrl+Z right after the fill
   * (the fill is two edits: the words as said, then the terms).
   */
  marks: ReplacementMarks;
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
}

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
  /** The words of a session whose tidying was cancelled: in no box unless the person asks. */
  const [dropped, setDropped] = useState<string | null>(null);
  /** The session `onFinal` / `onEnd` talk to (state would lag a render behind a tap). */
  const live = useRef<Rambler | null>(null);
  const ending = useRef<Rambler | null>(null);
  /** The session whose tidying the person cancelled. */
  const discard = useRef<Rambler | null>(null);
  /** The role the live session asked for. */
  const [asked, setAsked] = useState(role);
  const latest = useRef(o);
  latest.current = o;

  const append = (phrase: string) => {
    if (phrase) latest.current.setText((t) => `${t}${joiner(t)}${phrase}`);
  };

  /** `terms`: the vocabulary the rewrite was made with (its replacements are found and underlined). */
  const apply = (res: RambleResult, terms: readonly string[] = []) => {
    const { field, setText, mobile, text } = latest.current;
    if (!res.text) return;
    const before = text;
    const gap = joiner(before);
    const start = before.length + gap.length;
    const reps = res.cleaned && terms.length ? findReplacements(res.text, res.raw, terms) : [];
    if (reps.length) {
      // Two edits, two undo steps: the words as said, then the terms over them (Ctrl+Z puts the words back first).
      const said = revertAll(res.text, reps);
      flushSync(() => replaceRange(field.current, setText, before.length, before.length, gap + said, !mobile));
      replaceRange(field.current, setText, start, start + said.length, res.text, !mobile);
    } else {
      replaceRange(field.current, setText, before.length, before.length, gap + res.text, !mobile);
    }
    setReplaced(reps.map((r) => ({ ...r, start: r.start + start, end: r.end + start })));
    setFill({
      start,
      gap: gap.length,
      cleaned: res.cleaned,
      shown: res.text,
      other: res.cleaned && res.raw !== res.text ? res.raw : null,
      usingRaw: false,
      error: res.error,
      role: res.role ?? asked,
      ...(res.model ? { model: res.model } : {}),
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
        setDropped(res.raw || null);
        return;
      }
      apply(res, termsOf.current.get(s));
    });
  };

  /** While tidying: stop waiting (the call stops on the host); the words go in as dictated (`keep`) or nowhere. */
  const stopTidying = (keep: boolean) => {
    const s = live.current;
    if (!s || ending.current !== s) return;
    if (!keep) discard.current = s;
    s.cancel();
  };

  const targetKey = o.target ? `${o.target.hostId}\u0001${o.target.agentId ?? ""}\u0001${o.target.cwd ?? ""}` : "";
  // The host's words are fetched while the box shows, so a tap on the mic has them at once.
  useEffect(() => {
    const t = latest.current.target;
    if (t) void primeVocabulary(t);
  }, [targetKey]);

  const dictation = useDictation(
    (phrase) => (live.current ? live.current.push(phrase) : append(phrase)),
    () => end(),
    () => (latest.current.target ? vocabularyNow(latest.current.target) : null),
  );

  // The microphone could not start (blocked, no engine): nothing will ever end this session.
  const micBlocked = dictation.blocked !== null;
  useEffect(() => {
    if (!(dictation.error || micBlocked) || dictation.listening || finishing || !live.current) return;
    live.current.cancel();
    live.current = null;
    setSession(null);
  }, [dictation.error, micBlocked, dictation.listening, finishing]);

  // Leaving the screen mid-dictation: what was said still lands in the draft.
  useEffect(() => () => end(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const state = useSyncExternalStore(session ? session.subscribe : noSubscribe, session ? session.state : () => NONE);

  const toggle = () => {
    if (finishing) return;
    if (!dictation.listening && enabled && host && dictation.supported) {
      const id = host;
      const target = latest.current.target;
      const next: Rambler = createRambler({
        rewrite: (input, call) => suggestRamble(id, input, { role, onProgress: call.onProgress, signal: call.signal }),
        // The host starts omp for this role now and keeps it while the person speaks: the call after the stop costs the model's time only.
        warm: () => prewarmRamble(id, { role }),
        ...(latest.current.about ? { about: latest.current.about } : {}),
        ...(target
          ? {
              context: async () => {
                const c = await rambleContext(target);
                termsOf.current.set(next, rambleTerms(c));
                return c;
              },
            }
          : {}),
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
    setFill({ ...shownFill, shown: next, other: shownFill.shown, usingRaw: !shownFill.usingRaw });
  };
  const undo = () => {
    if (!shownFill) return;
    const { field, setText, mobile } = latest.current;
    replaceRange(field.current, setText, shownFill.start - shownFill.gap, shownFill.start + shownFill.shown.length, "", !mobile);
    setFill(null);
  };

  const putDropped = () => {
    if (!dropped) return;
    setDropped(null);
    apply({ text: dropped, raw: dropped, cleaned: false, error: null });
  };

  // The replaced terms still in the box, where they are now: one the person edited, or put back, is gone.
  const shownMarks = useMemo(() => followReplacements(o.text, replaced), [o.text, replaced]);
  const revertMark = (i: number) => {
    const m = shownMarks[i];
    if (!m) return;
    const { field, setText, mobile } = latest.current;
    replaceRange(field.current, setText, m.start, m.end, m.said, !mobile);
  };
  const marks = useReplacementMarks(o.field as RefObject<HTMLTextAreaElement | null>, o.text, shownMarks, revertMark);

  const panel: ReactNode =
    session && (dictation.listening || finishing) ? (
      <RamblerCard
        state={state}
        interim={dictation.interim}
        listening={dictation.listening}
        role={asked}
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

  return { dictation: { ...dictation, toggle, interim: session ? "" : dictation.interim }, panel, marks };
}
