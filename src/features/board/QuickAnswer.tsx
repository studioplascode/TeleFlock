import { ArrowLeft, MessageCircle, Mic, MicOff, PenLine, Send } from "lucide-react";
import { motion, useIsPresent } from "motion/react";
import { type FormEvent, type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { answerDraftKey, openSession, parseAgentKey, useAgent, useCore, useDraft } from "@/core";
import type { Answer, NeedsOption } from "@/core/gen";
import { AnimatePresence, Kbd, cn, popIn, spring } from "@/design";
import { useRamblerDictation } from "@/features/dictation/useRamblerDictation";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import { FormActions, type OptionSkin, OptionTile, SendingSpinner, SkipButton, isTyping } from "@/features/inbox/AnswerParts";
import { askGoesOn, formControls, needsOptions, optionAnswer, otherAnswer, skipOffered, stepLabel } from "@/features/inbox/answers";
import { byOption, give, useGiven } from "@/features/inbox/given";
import { useHostsBrowser } from "@/features/browser/RequestCard";
import { SecretQuickAnswer } from "@/features/session/secrets/SecretAnswer";
import { answerAgent, openAgent, openAnswerHud, openTerminal } from "./agentActions";

export type QuickAnswerAppearance = "card" | "hero" | "big";

/** Buttons that act (Submit, Send, Answer…), and plain chips (+N more, Other… on cards). */
const CHIP: Record<QuickAnswerAppearance, { base: string; action: string; neutral: string }> = {
  card: {
    base: "min-h-7 rounded-sm px-2.5 text-2xs font-bold",
    action: "bg-sun text-on-sun shadow-[inset_0_1px_0_rgb(255_255_255/0.3),0_6px_16px_-6px_color-mix(in_srgb,var(--color-sun-2)_70%,transparent)] hover:brightness-110",
    neutral: "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5",
  },
  hero: {
    base: "min-h-8 rounded-md px-3 py-1.5 text-xs font-bold text-left",
    action: "bg-white text-[#d21a5a] shadow-[0_8px_20px_-6px_rgb(80_0_30/0.5)] hover:bg-white/90",
    neutral: "bg-[rgb(40_0_20/0.24)] text-white shadow-[inset_0_0_0_1px_rgb(255_255_255/0.18)] hover:bg-[rgb(40_0_20/0.36)]",
  },
  big: {
    base: "min-h-11 rounded-lg px-3.5 py-2.5 text-sm font-bold text-left",
    action: "bg-sun text-on-sun shadow-[inset_0_1px_0_rgb(255_255_255/0.3),var(--shadow-glow-sun)]",
    neutral: "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] active:bg-tile-5",
  },
};

/** What is ticked on a multi-select, by agent: its question leaves the HUD as it is answered, and is back with its ticks when the answer didn't get through. */
const useTicks = create<Readonly<Record<string, { requestId: string; ids: string[] }>>>()(() => ({}));

export interface QuickAnswerProps {
  agentKey: string;
  appearance?: QuickAnswerAppearance;
  /** Show at most this many options; a "+N more" chip opens the HUD on this agent. */
  max?: number;
  /** Roomy surface (Inbox, HUD): full descriptions, a textarea for input requests, Skip. */
  full?: boolean;
  /** 1…N badges, Other = N+1; the keys work while focus is inside the controls. */
  numbered?: boolean;
  /** 1–9 answer from anywhere (the HUD: one question on screen). */
  hotkeys?: boolean;
  /** Keys answer nothing yet: the question took another one's place a moment ago (the HUD). */
  paused?: boolean;
  mobile?: boolean;
  /** Offer "Chat about this" when the ask allows it (off on dense surfaces; the session has it). */
  chat?: boolean;
  /** The replies its last message offers (`Agent.replies`, §6.31), a Review card's chips, instead of its pending request. */
  replies?: boolean;
  onAnswered?: () => void;
  className?: string;
}

/**
 * Inline answer controls for an agent's pending request (spec §1.2 "unblock in one gesture"),
 * drawn with the shared option model (`features/inbox/AnswerParts`): options with their
 * descriptions, multi-select, "Other…" free text, "Chat about this", Confirm / Cancel for bare
 * confirms, a textarea for input requests on roomy surfaces ("Answer…" → HUD on cards), or the
 * terminal when the dialog isn't answerable in-app. A multi-question ask shows "Question 2 of 3" and
 * Back (`needs.step`); a question Back brought up again shows the answer it had. A secret request
 * (`needs.secret`) gets the hidden field instead: the host refuses a Confirm without the secret.
 */
export function QuickAnswer(props: QuickAnswerProps) {
  const secret = useAgent(props.agentKey)?.needs?.secret;
  return secret && !props.replies ? <SecretQuickAnswer agentKey={props.agentKey} mobile={props.mobile} onAnswered={props.onAnswered} /> : <QuickAnswerControls {...props} />;
}

function QuickAnswerControls({
  agentKey,
  appearance = "card",
  max,
  full = false,
  numbered = false,
  hotkeys = false,
  paused = false,
  mobile = false,
  chat = true,
  replies = false,
  onAnswered,
  className,
}: QuickAnswerProps) {
  const agent = useAgent(agentKey);
  const needs = replies ? agent?.replies?.ask : agent?.needs;
  const requestId = needs?.requestId ?? "";
  const live = !!needs?.answerable && requestId !== "";
  const step = needs?.step;
  const canBack = !!step?.canBack;
  // An ask form's question (bridge ≥ 2.9.0): Skip question, Send answers so far, Dismiss form (asks first).
  const controls = formControls(step);
  // The answer this question already has (Back brought it up again): its options show picked, else
  // its typed text fills Other.
  const earlier = step?.choices?.filter((id) => needs?.options.some((o) => o.id === id)) ?? [];
  const given = useGiven(agentKey, requestId || undefined);
  const busy = given !== undefined && !given.taken;
  const answered = given?.taken === true;
  // the control whose answer is on its way
  const pending = busy ? given.by : undefined;
  // Per request (cards outlive their questions); null = untouched: the "Other…" field shows on its own when a typed answer is waiting
  const [otherState, setOtherState] = useState<{ requestId: string; open: boolean } | null>(null);
  const otherOpen = otherState?.requestId === requestId ? otherState.open : null;
  const otherKey = answerDraftKey(agentKey, requestId, "other");
  const [otherText, setOtherText, clearOther] = useDraft(otherKey, earlier.length === 0 ? (step?.text ?? "") : "");
  const ticks = useTicks((s) => s[agentKey]);
  const setPicked = (ids: string[]) => useTicks.setState({ [agentKey]: { requestId, ids } });
  const picked = ticks?.requestId === requestId ? ticks.ids : needs?.multi ? earlier : [];
  const otherRef = useRef<HTMLInputElement>(null);
  // Dictation into "Other…", tidied by Rambler when it is on (Settings → Dictation).
  const ramble = useRamblerDictation({
    hostId: parseAgentKey(agentKey).hostId,
    // The asking agent's flock vocabulary biases the speech recognizer and goes to Rambler.
    target: parseAgentKey(agentKey),
    ...(needs?.title ? { about: `Agent question: ${needs.title}` } : {}),
    text: otherText,
    setText: setOtherText,
    field: otherRef,
    mobile,
    ...(appearance === "hero" ? { tone: "sun" as const } : {}),
    // What dictation puts in is remembered with the draft, so the answer learns the person's corrections (Your words).
    box: otherKey,
  });
  const dictation = ramble.dictation;
  // a HUD card sliding out keeps its props; only the one on screen takes number keys
  const present = useIsPresent();
  const editor = !!needs && needs.kind === "input" && needs.options.length === 0;
  const textarea = full && editor && live;
  // Input requests prefill with the dialog's default text, which only the session carries.
  const ui = useCore((s) => s.sessions[agentKey]?.ui);
  const [text, setText, clearText] = useDraft(answerDraftKey(agentKey, requestId, "text"), ui && ui.id === requestId ? (ui.initial ?? "") : "");
  useEffect(() => {
    if (textarea) return openSession(agentKey);
  }, [textarea, agentKey]);

  // An agent's request for the user's browser: Deny only where this device can't allow it.
  const hostsBrowser = useHostsBrowser();
  const options: readonly NeedsOption[] = needs ? needsOptions(needs, hostsBrowser) : [];

  /** Answers the request with the control `by`; true once it was delivered. */
  const send = async (by: string, label: string, answer: Partial<Answer>): Promise<boolean> => {
    if (!live || given) return false;
    const sent = answerAgent(agentKey, requestId, { choices: [], cancel: false, chat: false, ...answer }).then(
      () => true,
      // answerAgent told why; the controls are open again
      () => false,
    );
    if (!(await give(agentKey, { requestId, by, label, goesOn: askGoesOn(step, answer) }, sent))) return false;
    clearOther();
    clearText();
    if (!answer.back) onAnswered?.();
    return true;
  };
  // On a multi-select, a typed answer replaces the ticks (the host takes text only without choices).
  const showOther = !!needs?.allowOther && (otherOpen ?? otherText !== "");
  // Closing "Other…" (Esc, an answer, the question going) takes the mic's only stop button with it: listening stops
  // too (once), and what was said lands in the field's draft, as typed text stays there.
  const otherShown = showOther && live && !answered && !editor;
  const stopAsked = useRef(false);
  useEffect(() => {
    if (!dictation.listening) stopAsked.current = false;
    else if (!otherShown && !stopAsked.current) {
      stopAsked.current = true;
      dictation.toggle();
    }
  }, [otherShown, dictation]);
  // A single-select's earlier answer shows picked (a tap on any option answers, that one included).
  const chosen = !needs?.multi && !showOther ? earlier[0] : undefined;
  const onOption = (o: NeedsOption) => {
    if (!needs?.multi) void send(byOption(o.id), o.label, optionAnswer(o.id));
    else if (!showOther) setPicked(picked.includes(o.id) ? picked.filter((x) => x !== o.id) : [...picked, o.id]);
  };
  const openOther = () => {
    setOtherState({ requestId, open: true });
    setPicked([]);
    window.setTimeout(() => otherRef.current?.focus(), 0);
  };
  /** 1…N picks an option, N+1 opens Other, ← goes back (Back ends this request; the previous question arrives as a new one). */
  const pickByKey = (key: string): boolean => {
    if (!live || given || paused) return false;
    if ((key === "s" || key === "S") && controls?.skip) {
      void send("skipQuestion", "Skipped", { skip: true });
      return true;
    }
    if (key === "ArrowLeft" && canBack) {
      void send("back", "Back", { back: true });
      return true;
    }
    if (!/^[1-9]$/.test(key)) return false;
    const i = Number(key) - 1;
    const o = options[i];
    if (o) onOption(o);
    else if (needs?.allowOther && i === options.length) openOther();
    else return false;
    return true;
  };

  useEffect(() => {
    if (!hotkeys || !present) return;
    // Capture phase: the HUD's question wins over a session ask card underneath.
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (pickByKey(e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  if (!needs) return null;
  const chip = CHIP[appearance];
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation();

  if (!live) {
    return (
      <div className={cn("flex flex-wrap gap-1.5", className)} onClick={stop} onPointerDown={stop}>
        <button type="button" className={cn(chip.base, chip.action, "pressable focus-ring")} onClick={() => openTerminal(agentKey, mobile)}>
          Answer in terminal
        </button>
        {needs.kind === "planReview" && (
          <button type="button" className={cn(chip.base, chip.neutral, "pressable focus-ring")} onClick={() => openAgent(agentKey)}>
            Review plan
          </button>
        )}
      </div>
    );
  }

  if (answered) {
    if (given.by === "back") {
      return (
        <div className={cn("flex items-center gap-2 text-xs font-bold", appearance === "hero" ? "text-white" : "text-mute", className)}>
          <SendingSpinner size={12} label="Going back" />
          Back to the previous question…
        </div>
      );
    }
    return (
      <motion.div {...popIn} className={cn("flex items-center gap-2 text-xs font-bold", appearance === "hero" ? "text-white" : "text-ink", className)}>
        <motion.span
          className="grid size-5 place-items-center rounded-full bg-done text-on-done"
          initial={{ scale: 0, rotate: -90 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={spring.bouncy}
        >
          <svg viewBox="0 0 12 12" className="size-3" aria-hidden>
            <path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </motion.span>
        <span className="truncate">Sent · {given.label}</span>
      </motion.div>
    );
  }

  const onRootKey = (e: ReactKeyboardEvent) => {
    e.stopPropagation();
    if (numbered && !hotkeys && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target) && pickByKey(e.key)) e.preventDefault();
  };
  const skin: OptionSkin = appearance === "card" ? (full ? "panel" : "card") : appearance;
  const describe = full ? "full" : "clamp";
  const shown = max !== undefined && options.length > max ? options.slice(0, max) : options;
  const more = options.length - shown.length;
  const offerChat = chat && needs.allowChat;
  // A phone's Review row: its replies are as tall as its buttons.
  const tall = replies && mobile && "min-h-9 items-center";
  // Roomy and phone layouts give Other / Chat their own row (half width each); cards keep chips.
  const rowed = full || appearance === "big";
  // Skip cancels, which omp reads as Deny / No: approvals and confirms have those as options, and omp refuses to dismiss a plan review remotely.
  const skip = full && skipOffered(needs.kind) && (needs.options.length > 0 || editor) && !controls?.form;
  // A form's own row: roomy and phone surfaces (the board's cards keep their chips).
  const formRow = rowed && (controls?.form || controls?.decline) ? <FormActions step={step} disabled={busy} pending={pending} className="justify-end" onAnswer={(by, label, a) => void send(by, label, a)} /> : null;

  const submitOther = (e: FormEvent) => {
    e.preventDefault();
    const answer = otherAnswer(otherText);
    if (!answer.text) return;
    // What the person corrected in dictated words joins their words (Your words) once the answer is delivered.
    const lesson = lessonFor(otherKey, otherText);
    void send("other", answer.text, answer).then((ok) => {
      if (ok) lesson();
    });
  };

  const otherTile = needs.allowOther && !showOther && (
    <OptionTile
      skin={skin}
      option={{ label: "Other…", description: full && appearance !== "big" ? "Type your own answer" : undefined }}
      icon={numbered && options.length < 9 ? undefined : <PenLine />}
      number={numbered && options.length < 9 ? options.length + 1 : undefined}
      describe={describe}
      disabled={busy}
      onClick={openOther}
      className={cn(tall)}
    />
  );
  const chatTile = offerChat && (
    <OptionTile skin={skin} option={{ label: "Chat about this" }} icon={<MessageCircle />} disabled={busy} pending={pending === "chat"} onClick={() => void send("chat", "Chat about this", { chat: true })} />
  );

  return (
    <div className={cn("flex flex-col gap-1.5", className)} onClick={stop} onPointerDown={stop} onKeyDown={onRootKey}>
      {step && (stepLabel(step) || canBack) && (
        <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 font-bold", rowed ? "text-xs" : "text-2xs")}>
          {stepLabel(step) && <span className="text-mute tabular">{stepLabel(step)}</span>}
          {canBack && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send("back", "Back", { back: true })}
              title={hotkeys || numbered ? "Previous question (←)" : "Previous question"}
              className={cn(chip.base, chip.neutral, "pressable focus-ring inline-flex items-center gap-1.5", pending !== "back" && "disabled:opacity-50", appearance === "big" && "min-h-9 py-1.5")}
            >
              {pending === "back" ? <SendingSpinner label="Going back" /> : <ArrowLeft className="size-3.5" aria-hidden />}
              Back
            </button>
          )}
        </div>
      )}
      {textarea ? (
        <div className="flex flex-col gap-1.5">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send("submit", "Submitted", { text });
              }
            }}
            rows={mobile ? 4 : 5}
            aria-label="Your answer"
            placeholder="Type your answer…"
            className={cn("well w-full resize-y rounded-md px-3 py-2.5 font-mono text-xs leading-relaxed text-ink outline-none placeholder:text-mute-2 focus-ring", mobile && "text-sm")}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void send("submit", "Submitted", { text })}
              className={cn(chip.base, chip.action, "pressable focus-ring flex items-center gap-1.5", pending !== "submit" && "disabled:opacity-60")}
            >
              {pending === "submit" ? <SendingSpinner /> : <Send className="size-3.5" aria-hidden />}
              Submit
            </button>
            {!mobile && (
              <span className="text-2xs font-semibold text-mute-2">
                <Kbd>Ctrl</Kbd> <Kbd>Enter</Kbd>
              </span>
            )}
            {skip && <SkipButton className="ml-auto" disabled={busy} pending={pending === "skip"} onClick={() => void send("skip", "Skipped", { cancel: true })} />}
            {formRow}
          </div>
        </div>
      ) : editor ? (
        <div className="flex flex-wrap gap-1.5">
          <button type="button" onClick={() => openAnswerHud(agentKey)} className={cn(chip.base, chip.action, "pressable focus-ring")}>
            Answer…
          </button>
        </div>
      ) : (
        <>
          <div
            role="group"
            aria-label="Options"
            className={cn(
              "gap-1.5",
              full && appearance === "card"
                ? "grid grid-cols-1 sm:grid-cols-2"
                : appearance === "big"
                  ? "grid grid-cols-1"
                  : appearance === "hero" && shown.length + (needs.allowOther ? 1 : 0) + (more > 0 ? 1 : 0) <= 4 && !needs.multi
                    ? "grid grid-cols-2"
                    : "flex flex-wrap",
            )}
          >
            {shown.map((o, i) => (
              <OptionTile
                key={o.id}
                skin={skin}
                option={o}
                number={numbered && i < 9 ? i + 1 : undefined}
                multi={needs.multi}
                on={needs.multi ? picked.includes(o.id) : given ? given.by === byOption(o.id) : o.id === chosen}
                pending={pending === byOption(o.id)}
                describe={describe}
                disabled={busy || (needs.multi && showOther)}
                onClick={() => onOption(o)}
                className={cn(appearance === "card" && !full && "max-w-full", tall)}
              />
            ))}
            {more > 0 && (
              <button
                type="button"
                onClick={() => (replies ? openAgent(agentKey) : openAnswerHud(agentKey))}
                title={replies ? "See every reply in its session" : "See every option in Answer next"}
                className={cn(chip.base, chip.neutral, "pressable focus-ring", tall)}
              >
                +{more} more
              </button>
            )}
            {!rowed && otherTile}
            {!rowed && chatTile}
          </div>
          {rowed && (otherTile || chatTile) && <div className={cn("grid gap-1.5", otherTile && chatTile ? "grid-cols-2" : "grid-cols-1")}>{otherTile}{chatTile}</div>}
          {needs.multi && (
            <div className="flex">
              <button
                type="button"
                disabled={busy || picked.length === 0 || showOther}
                onClick={() => void send("submit", `${picked.length} selected`, { choices: picked })}
                className={cn(chip.base, chip.action, "pressable focus-ring inline-flex items-center gap-1.5", pending !== "submit" && "disabled:opacity-50")}
              >
                {pending === "submit" && <SendingSpinner />}
                Submit {picked.length > 0 && `(${picked.length})`}
              </button>
            </div>
          )}
          <AnimatePresence initial={false}>
            {showOther && (
              <motion.form
                key="other"
                onSubmit={submitOther}
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={spring.snappy}
                className="flex flex-wrap gap-1.5 overflow-hidden"
              >
                {ramble.panel && <div className="basis-full">{ramble.panel}</div>}
                <input
                  ref={otherRef}
                  autoFocus={otherOpen === true}
                  value={dictation.listening && dictation.interim ? `${otherText}${otherText && !otherText.endsWith(" ") ? " " : ""}${dictation.interim}` : otherText}
                  onChange={(e) => setOtherText(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Escape") setOtherState({ requestId, open: false });
                  }}
                  placeholder={needs.multi ? "Your own answer (replaces the ticks)…" : "Type your own answer…"}
                  aria-label="Your answer"
                  className={cn(
                    "min-w-0 flex-1 rounded-sm px-2.5 text-xs font-semibold outline-none focus-ring",
                    appearance === "hero" ? "bg-white/90 text-[#3a0a1c] placeholder:text-[#3a0a1c]/50" : "well text-ink placeholder:text-mute-2",
                    appearance === "big" ? "min-h-11 text-sm" : "h-8",
                  )}
                />
                {dictation.supported && (
                  <button
                    type="button"
                    aria-label={dictation.listening ? "Stop dictation" : "Dictate"}
                    onClick={dictation.toggle}
                    className={cn(chip.base, chip.neutral, "pressable focus-ring grid shrink-0 place-items-center px-2", dictation.listening && "tf-loop animate-breathe [--tf-breath:1.1s]")}
                  >
                    {dictation.listening ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
                  </button>
                )}
                <button type="submit" disabled={busy || !otherText.trim()} className={cn(chip.base, chip.action, "pressable focus-ring", pending !== "other" && "disabled:opacity-50")}>
                  {pending === "other" ? <SendingSpinner /> : "Send"}
                </button>
              </motion.form>
            )}
          </AnimatePresence>
          {skip && (
            <div className="flex justify-end">
              <SkipButton disabled={busy} pending={pending === "skip"} onClick={() => void send("skip", "Skipped", { cancel: true })} />
            </div>
          )}
          {formRow}
        </>
      )}
    </div>
  );
}
