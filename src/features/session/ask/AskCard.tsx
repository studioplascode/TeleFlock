import { ArrowLeft, Check, MessageCircle, PenLine, Send, SquareTerminal } from "lucide-react";
import { motion, useIsPresent } from "motion/react";
import { useEffect, useState } from "react";
import { answerDraftKey, parseAgentKey, useAgent, useCore, useDraft } from "@/core";
import type { Answer, NeedsKind, NeedsOption, UiRequest } from "@/core/gen";
import { cn, Elapsed } from "@/design";
import { DictatedField, useFieldText } from "@/features/dictation/DictatedField";
import { AskCountdown } from "@/features/autoAnswer/AskCountdown";
import { AnswerText, answerField, useAnswerText, useCardNote } from "@/features/inbox/AnswerFields";
import { FormActions, OptionTile, SendingSpinner, SkipButton, isTyping, optionFrame } from "@/features/inbox/AnswerParts";
import { CONFIRM_OPTIONS, formControls, optionAnswer, otherAnswer, skipOffered, stepLabel, textEntry } from "@/features/inbox/answers";
import { askText } from "@/features/inbox/askText";
import { byOption, giveAnswer, useGiven } from "@/features/inbox/given";
import { earlierChoices, useTicks } from "@/features/inbox/ticks";
import { haptic } from "@/features/shell/haptics";
import { NEEDS_WORD } from "@/features/shell/vocab";
import { hostCall } from "../api";
import { Markdown } from "../markdown/Markdown";
import { AgentSaid } from "./AgentSaid";
import { contextFromRows, withoutQuestion } from "./askContext";
import { DeckCard } from "./DeckCard";
import { Ticks } from "@/features/shell/Ticks";

/** `inline code` on the sunset card: monospace on a darker wash of the card, in its own text colour, sized to the line. */
const SUNSET_CODE = "bg-sun-well/25 text-[0.88em] text-on-sun";

export interface AskCardProps {
  agentKey: string;
  request: UiRequest;
  /** Single-column, tighter layout (mobile, inbox). */
  compact?: boolean;
  /** Listen for 1–9 / Enter globally (only the focused session's card should). */
  hotkeys?: boolean;
  onAnswered?: () => void;
}

/**
 * The sunset ask / approval / plan-review card. Single-select answers in one tap (or key 1–9);
 * multi-select toggles then sends; "Other…" takes free text; a text question gets the field its
 * answer needs. Whatever is said as well as typed has a microphone, and a send waits for the words
 * still on their way. Above the question, what the agent wrote before asking; a multi-question ask
 * shows its progress and Back.
 */
export function AskCard({ agentKey, request, compact = false, hotkeys: focused = false, onAnswered }: AskCardProps) {
  // An answered card on its way out leaves the keys to the next question's.
  const present = useIsPresent();
  const hotkeys = focused && present;
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const needs = agent?.needs;
  const step = request.step;
  // The answer this question already has (Back brought it up again): its options show picked, else
  // its typed text fills Other.
  const earlier = earlierChoices(request);
  const [picked, setPicked] = useTicks(agentKey, request.id, request.kind === "multiSelect" ? earlier : []);
  // Free-text answers persist per request (shared with the board and the answer HUD); the Other
  // field shows while open or holding a draft.
  const [otherText, setOtherText] = useDraft(answerDraftKey(agentKey, request.id, "other"), earlier.length === 0 ? (step?.text ?? "") : "");
  const [otherOpen, setOtherOpen] = useState(false);
  const other = otherOpen || otherText !== "" ? otherText : null;
  // On a multi-select a typed answer replaces the ticks: the host takes text only without choices.
  const setOther = (v: string | null) => {
    setOtherOpen(v != null);
    setOtherText(v ?? "");
    if (v != null) setPicked([]);
  };
  // A text question's answer, by what it takes; and the note a deck's card takes.
  const entry = textEntry(step?.input);
  const [text, setText] = useAnswerText(agentKey, request.id, entry, request.initial ?? "");
  const note = useCardNote(agentKey, request.id, step);
  // Whichever of the three fields shows: a send waits for the words still on their way into it.
  const words = useFieldText(request.id);
  const given = useGiven(agentKey, request.id);
  const done = given?.taken === true;
  // the control whose answer is on its way, or waits for its words
  const pending = words.held ?? (given && !given.taken ? given.by : undefined);
  const multi = request.kind === "multiSelect";
  const editor = request.kind === "editor" || request.kind === "input";
  const options: readonly NeedsOption[] = request.options.length > 0 || editor ? request.options : CONFIRM_OPTIONS;
  const kindKey: NeedsKind = request.kind === "planReview" ? "planReview" : (needs?.kind ?? (request.kind === "confirm" ? "confirm" : editor ? "input" : "ask"));
  const canBack = !!step?.canBack;
  // An ask form's question (bridge ≥ 2.9.0): a `<booldeck>` card, Skip question, Send answers so far, Dismiss form.
  const card = step?.card;
  const controls = formControls(step);
  // The pictures of the form's text: `![alt](media:<n>)` is the dialog's `media[n]`.
  const media = request.media;
  const imageSrc = media && media.length > 0 ? (src: string) => (src.startsWith("media:") ? media[Number(src.slice(6))] : src) : undefined;
  // A single-select's earlier answer shows picked; Enter / Send answer sends it again.
  const chosen = !multi && !editor && other == null ? options.find((o) => o.id === earlier[0]) : undefined;
  // What the agent wrote before asking: the host's (asks, hosts ≥ 0.8.0), else read from the rows held here.
  const fromRows = useCore((s) => {
    const se = request.context === undefined && kindKey === "ask" ? s.sessions[agentKey] : undefined;
    return se ? contextFromRows(se.itemIds, se.items, request.callId) : "";
  });
  // omp often titles dialogs generically ("Question", "Continue?") and puts the real question in
  // the message; an approval's command shows once, in its code block.
  const { headline, body } = askText({ title: request.title, message: request.message, command: needs?.command, approval: kindKey === "approval" });

  // Answers with the control `by`. Back ends this request; the previous question comes as a new one (a new card).
  const answer = async (by: string, label: string, a: Partial<Answer>) => {
    words.drop();
    const delivered = await giveAnswer(agentKey, { requestId: request.id, step, by, label, answer: a }, async (full) => {
      const { ok } = await hostCall(hostId, "agent.answer", { agentId, requestId: request.id, answer: full }, { failure: a.back ? "Couldn't go back" : "Answer not delivered" });
      haptic(ok ? "success" : "warning");
      return ok;
    });
    if (delivered && !a.back) onAnswered?.();
  };
  /** `answer` for what a deck's card is left with: its note goes along, once the words on their way into it are in. */
  const answerCard = (by: string, label: string, a: Partial<Answer>) => {
    if (card && !a.cancel && !a.decline) words.take(by, () => void answer(by, label, a));
    else void answer(by, label, a);
  };

  const goBack = () => {
    if (canBack) answerCard("back", "Back", { back: true });
  };

  const choose = (o: NeedsOption) => {
    if (multi) {
      if (given || other != null) return;
      haptic("select");
      setPicked(picked.includes(o.id) ? picked.filter((x) => x !== o.id) : [...picked, o.id]);
      return;
    }
    void answer(byOption(o.id), o.label, optionAnswer(o.id));
  };

  const submit = () => {
    if (editor) {
      const spoken = words.voice !== null;
      words.take("submit", (said = text) => {
        // An empty answer is one the person leaves empty, not one the microphone missed.
        if (!spoken || said.trim()) void answer("submit", "Submitted", { text: said });
      });
    } else if (other != null) {
      words.take("submit", (said = "") => {
        if (said.trim()) void answer("submit", said.trim(), otherAnswer(said));
      });
    } else if (multi && picked.length > 0) void answer("submit", `${picked.length} selected`, { choices: picked });
    else if (chosen) void answer("submit", chosen.label, optionAnswer(chosen.id));
  };

  const canSubmit = editor ? true : (other != null && (other.trim() !== "" || words.voice !== null)) || (multi && picked.length > 0) || chosen !== undefined;

  const openOther = () => {
    setOther("");
    window.setTimeout(() => words.field.current?.focus(), 0);
  };

  // 1–9 pick, Enter sends (multi/other/an earlier pick), ← back, S skips a form's question, Esc in Other closes it.
  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (e: KeyboardEvent) => {
      // Digits pass through from an empty composer so the card answers without leaving the keyboard.
      const fromEmptyComposer = e.target instanceof HTMLTextAreaElement && e.target.hasAttribute("data-composer") && e.target.value === "";
      // A dialog or menu over the session keeps its keys: the Answer-next HUD showing another agent
      // must not answer this card, nor take it back.
      const overlaid = e.target instanceof Element && e.target.closest("[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']") !== null;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || overlaid || (isTyping(e.target) && !fromEmptyComposer)) return;
      // A deck card answers its own keys (omp's: arrows, Y / N / S / U), with its throw.
      if (card) return;
      if (e.key === "ArrowLeft" && !e.shiftKey && canBack) {
        e.preventDefault();
        goBack();
        return;
      }
      if ((e.key === "s" || e.key === "S") && controls?.skip && !fromEmptyComposer && !given) {
        e.preventDefault();
        void answer("skipQuestion", "Skipped", { skip: true });
        return;
      }
      if (fromEmptyComposer && e.key === "Enter") {
        e.preventDefault();
        if (canSubmit && !editor) submit();
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const o = options[Number(e.key) - 1];
        if (o) {
          e.preventDefault();
          choose(o);
        } else if (!given && request.allowOther && Number(e.key) === options.length + 1) {
          e.preventDefault();
          openOther();
        }
      } else if (e.key === "Enter" && canSubmit && !editor) {
        e.preventDefault();
        submit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const n = options.length + (request.allowOther ? 1 : 0);
  const said = withoutQuestion(request.context ?? fromRows, headline);
  const field = { agentKey, requestId: request.id, question: headline, words, mobile: compact, tone: "sun", sent: given !== undefined } as const;
  return (
    <motion.section
      // Re-renders with its agent (5 Hz while streaming elsewhere): measure only when the card's shape changes.
      layout
      layoutDependency={`${request.id}/${other != null}/${done}/${picked.length}`}
      aria-label={request.title}
      data-status="needs-you"
      className={cn(
        "surface-sun relative isolate overflow-hidden text-on-sun",
        compact ? "rounded-[24px] px-3.5 pt-3 pb-3.5" : "rounded-tile px-5 pt-4 pb-5",
        "shadow-[0_30px_70px_-18px_color-mix(in_srgb,var(--color-sun-2)_75%,transparent),0_10px_30px_-10px_color-mix(in_srgb,var(--color-sun-1)_60%,transparent),inset_0_1px_0_rgb(255_255_255/0.35)]",
      )}
    >
      <span className="pointer-events-none absolute -bottom-[120px] -left-[60px] -z-10 size-[300px] rounded-full border-[44px] border-white/[0.07]" aria-hidden />
      <span className="tf-loop pointer-events-none absolute inset-0 -z-10 animate-sun-pulse bg-[radial-gradient(60%_80%_at_0%_100%,rgb(255_255_255/0.16),transparent_70%)]" aria-hidden />

      <div className="flex flex-wrap items-center gap-2.5">
        <span className="inline-flex items-center gap-2 rounded-full bg-sun-well/25 px-2.5 py-1 text-[11px] font-extrabold tracking-wide">
          <span className="relative flex size-2">
            <span className="tf-loop absolute inset-0 animate-ping-soft rounded-full bg-on-sun" />
            <span className="relative size-2 rounded-full bg-on-sun" />
          </span>
          {stepLabel(step) ? <span className="tabular">{stepLabel(step)}</span> : NEEDS_WORD[kindKey]}
          {needs?.since != null && (
            <span className="font-semibold opacity-80">
              · <Elapsed since={needs.since} />
            </span>
          )}
        </span>
        {canBack && !card && (
          <button
            type="button"
            onClick={goBack}
            disabled={given !== undefined}
            title={hotkeys ? "Previous question (←)" : "Previous question"}
            className={cn("pressable focus-ring inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-extrabold hover:bg-sun-well/22", pending !== "back" && "disabled:opacity-60")}
          >
            {pending === "back" ? <SendingSpinner label="Going back" /> : <ArrowLeft className="size-3.5" aria-hidden />}
            Back
          </button>
        )}
        {!editor && !compact && !card && (
          <span className="ml-auto text-[11.5px] font-bold">
            {multi ? "Pick any" : "Pick one"} · <span className="font-mono">1–{Math.min(n, 9)}</span>
          </span>
        )}
        {(canSubmit || editor) && !compact && !card && (
          <button
            type="button"
            onClick={submit}
            disabled={given !== undefined || !canSubmit}
            className={cn("pressable focus-ring flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-extrabold text-[#d21a5a]", editor && "ml-auto", pending !== "submit" && "disabled:opacity-60")}
          >
            {editor ? "Submit" : "Send answer"}
            {pending === "submit" ? <SendingSpinner /> : <Send className="size-3.5" aria-hidden />}
          </button>
        )}
      </div>

      {said && <AgentSaid text={said} variant="ask" lines={compact ? 3 : 4} imageSrc={imageSrc} className={compact ? "mt-2.5" : "mt-3"} />}
      {!card && (
        <h3 className={cn("relative mb-1 font-display font-bold tracking-[-0.03em] text-balance", compact ? "mt-2 text-lg leading-[1.2]" : "mt-2.5 text-[25px] leading-[1.15] short:text-[21px]")}>
          <Ticks text={headline} className={SUNSET_CODE} />
        </h3>
      )}
      {body && (
        <div className="relative mb-2 text-[13px] leading-[1.5] whitespace-pre-wrap">
          <Ticks text={body} className={SUNSET_CODE} />
        </div>
      )}
      {needs?.command && (
        <div className={cn("relative overflow-hidden rounded-md bg-sun-well/42 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_18%,transparent)]", compact ? "my-2" : "my-2.5")}>
          <div className="flex items-center gap-1.5 border-b border-on-sun/10 px-3 py-1 text-[10px] font-extrabold tracking-[0.08em] uppercase opacity-75">
            <SquareTerminal className="size-3" /> Wants to run
          </div>
          <pre className="overflow-x-auto px-3 py-2 font-mono text-[12.5px] leading-[1.5] whitespace-pre-wrap">
            <span className="select-none opacity-75">$ </span>
            {needs.command}
          </pre>
        </div>
      )}

      {request.plan && (
        <div className="relative my-3 max-h-[min(44vh,420px)] overflow-y-auto rounded-[18px] bg-tile-1/90 px-4 py-3 text-ink shadow-[0_12px_30px_-12px_rgb(60_0_30/0.6)]">
          {(request.plan.title || request.plan.path) && (
            <div className="mb-2 flex items-center gap-2 border-b border-line pb-2">
              <span className="font-display text-md font-bold">{request.plan.title ?? "Plan"}</span>
              {request.plan.path && <span className="ml-auto truncate font-mono text-2xs text-mute-2">{request.plan.path}</span>}
            </div>
          )}
          <Markdown text={request.plan.content} className="text-[13px]" />
        </div>
      )}

      {editor && (
        <div className="relative mt-2">
          <AnswerText {...field} entry={entry} value={text} setValue={setText} onSubmit={submit} />
        </div>
      )}

      {card && step && (
        <DeckCard
          request={request}
          card={card}
          step={step}
          field={field}
          note={note}
          compact={compact}
          hotkeys={hotkeys}
          disabled={given !== undefined}
          pending={pending}
          imageSrc={imageSrc}
          onSide={(id) => void answer(byOption(id), options.find((o) => o.id === id)?.label ?? id, optionAnswer(id))}
          onSkip={() => answerCard("skipQuestion", "Skipped", { skip: true })}
          onUndo={goBack}
        />
      )}

      {options.length > 0 && !card && (
        <div className={cn("relative mt-2 grid", compact ? "grid-cols-1 gap-1.5" : "grid-cols-1 gap-2 sm:grid-cols-2")} role="group" aria-label="Options">
          {options.map((o, i) => (
            <OptionTile
              key={o.id}
              skin="sun"
              option={o}
              number={!compact && i < 9 ? i + 1 : undefined}
              multi={multi}
              on={picked.includes(o.id) || (given && given.by !== "submit" ? given.by === byOption(o.id) : chosen?.id === o.id)}
              pending={pending === byOption(o.id)}
              describe="full"
              disabled={given !== undefined || (multi && other != null)}
              enter={i}
              onClick={() => choose(o)}
            />
          ))}
          {request.allowOther &&
            (other == null ? (
              <OptionTile
                skin="sun"
                option={{ label: "Other…", description: "Type your own answer" }}
                number={!compact && options.length < 9 ? options.length + 1 : undefined}
                icon={compact ? <PenLine /> : undefined}
                describe="full"
                disabled={given !== undefined}
                enter={options.length}
                onClick={openOther}
              />
            ) : (
              <DictatedField
                {...answerField(agentKey, request.id, headline, "other")}
                ref={words.field}
                onVoice={words.onVoice}
                value={other}
                setValue={setOtherText}
                onType={setOther}
                mobile={compact}
                tone="sun"
                sent={given !== undefined}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    submit();
                  } else if (e.key === "Escape") {
                    e.stopPropagation();
                    words.drop();
                    setOther(null);
                  }
                }}
                aria-label="Other answer"
                placeholder={multi ? "Your own answer (replaces the ticks)" : "Type your own answer"}
                bare
                leading={<PenLine className="mt-0.5 size-4 shrink-0" />}
                rootClassName="data-panel:col-span-full"
                boxClassName={optionFrame("sun", { on: true })}
                className="w-full border-0 border-b border-dashed border-[#8a5a6a] bg-transparent py-0.5 text-[13px] font-semibold outline-none placeholder:text-[#8a5a6a]"
                micClassName={cn("rounded-full bg-black/15 text-current hover:bg-black/25 hover:text-current [&_svg]:size-3.5", compact ? "size-8" : "size-6")}
              />
            ))}
        </div>
      )}

      {/* Phones: the send action sits under the options, full width, in the thumb zone. */}
      {compact && (canSubmit || editor) && !card && (
        <button
          type="button"
          onClick={submit}
          disabled={given !== undefined || !canSubmit}
          className={cn(
            "pressable focus-ring relative mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-white text-sm font-extrabold text-[#d21a5a] shadow-[0_12px_26px_-8px_rgb(80_0_30/0.55)]",
            pending !== "submit" && "disabled:opacity-60",
          )}
        >
          {pending === "submit" ? <SendingSpinner size={16} /> : <Send className="size-4" aria-hidden />}
          {editor ? "Submit" : multi && picked.length > 0 ? `Send ${picked.length} selected` : "Send answer"}
        </button>
      )}
      {!done && <AskCountdown agentKey={agentKey} requestId={request.id} compact={compact} />}

      {(request.allowChat || request.kind !== "planReview") && (
        <div className={cn("relative flex flex-wrap items-center gap-2 text-xs font-bold", compact ? "mt-2" : "mt-3")}>
          {request.allowChat && (
            <button
              type="button"
              disabled={given !== undefined}
              onClick={() => void answer("chat", "Chat about this", { chat: true })}
              className={cn("pressable focus-ring flex items-center gap-1.5 rounded-full bg-sun-well/25 px-3 py-1.5 hover:bg-sun-well/35", pending !== "chat" && "disabled:opacity-60")}
            >
              {pending === "chat" ? <SendingSpinner /> : <MessageCircle className="size-3.5" aria-hidden />}
              Chat about this
            </button>
          )}
          {controls?.form || controls?.decline ? (
            <FormActions step={step} sunset ownSkip={card !== undefined} className="ml-auto justify-end" disabled={given !== undefined} pending={pending} onAnswer={answerCard} />
          ) : null}
          {!controls?.form && skipOffered(kindKey) && (request.options.length > 0 || editor) ? (
            <SkipButton sunset className={controls?.decline ? undefined : "ml-auto"} disabled={given !== undefined} pending={pending === "skip"} onClick={() => void answer("skip", "Skipped", { cancel: true })} />
          ) : null}
          {done && (
            <motion.span initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} className="flex items-center gap-1 rounded-full bg-sun-well/25 px-2.5 py-1">
              {given.by === "back" ? <ArrowLeft className="size-3.5" /> : <Check className="size-3.5" />} {given.by === "back" ? "Back" : "Sent"} · waiting for omp
            </motion.span>
          )}
        </div>
      )}
    </motion.section>
  );
}
