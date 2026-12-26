import { Check, RotateCcw, SkipForward, X } from "lucide-react";
import { animate, motion, useDragControls, useMotionValue, useTransform } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { AskStep, SwipeCard, UiRequest } from "@/core/gen";
import { Kbd, cn, startsSwipe } from "@/design";
import { AddCardNote, type AnswerFieldProps, type CardNote, CardNoteField } from "@/features/inbox/AnswerFields";
import { SendingSpinner, isTyping, quietButton } from "@/features/inbox/AnswerParts";
import { byOption } from "@/features/inbox/given";
import { Markdown } from "../markdown/Markdown";

type DeckSide = "yes" | "no";

/** Let go this far (px) or this fast (px/s) and the card is thrown to that side. */
const THROW_AT = 110;
const THROW_SPEED = 650;

export interface DeckCardProps {
  request: UiRequest;
  card: SwipeCard;
  step: AskStep;
  /** The ask card's: whose question it is (its headline, the card's), and how a note's words are waited for. */
  field: AnswerFieldProps;
  note: CardNote;
  compact: boolean;
  /**
   * omp's deck keys: Y / → yes, N / ← no, ↑ a note (skip, where the card takes none), S skip, U / ↓ / Backspace undo
   * (taken before the app's own N and D).
   */
  hotkeys: boolean;
  /** The card's answer is given. Off again when it didn't get through: a thrown card comes back. */
  disabled: boolean;
  /** The control whose answer is on its way (`GivenAnswer.by`), or waits for the note's words: the card stays until they are in. */
  pending?: string;
  imageSrc?: (src: string) => string | undefined;
  /** The option of the side the card was thrown to. */
  onSide(id: string): void;
  onSkip(): void;
  onUndo(): void;
}

/**
 * One card of an ask form's `<booldeck>` deck (omp ≥ 19.4, `step.card`): its question and content
 * (Markdown, pictures, Mermaid) on a card that is thrown right (its `yes`) or left (its `no`) by a
 * swipe, a tap on a side or a key; Skip leaves it unanswered, Undo (Back) brings the previous card
 * back with the side it had. A note under it goes along with whatever the card gets.
 */
export function DeckCard({ request, card, step, field, note, compact, hotkeys, disabled, pending, imageSrc, onSide, onSkip, onUndo }: DeckCardProps) {
  const { question, words } = field;
  const x = useMotionValue(0);
  const drag = useDragControls();
  const rotate = useTransform(x, [-260, 260], [-11, 11]);
  const yesShown = useTransform(x, [16, THROW_AT], [0, 1]);
  const noShown = useTransform(x, [-THROW_AT, -16], [1, 0]);
  const [thrown, setThrown] = useState<DeckSide | null>(null);
  const label = (id: string) => request.options.find((o) => o.id === id)?.label ?? id;
  const yes = label(card.yes);
  const no = label(card.no);
  const earlier = step.choices?.[0] === card.yes ? "yes" : step.choices?.[0] === card.no ? "no" : undefined;
  const busy = disabled || thrown !== null;

  const throwTo = (side: DeckSide) => {
    if (busy) return;
    words.take(byOption(card[side]), async () => {
      setThrown(side);
      await animate(x, side === "yes" ? 680 : -680, { duration: 0.26, ease: [0.4, 0, 1, 1] });
      onSide(card[side]);
    });
  };

  const given = useRef(disabled);
  useEffect(() => {
    if (given.current && !disabled) {
      setThrown(null);
      void animate(x, 0, { type: "spring", stiffness: 380, damping: 30 });
    }
    given.current = disabled;
  }, [disabled, x]);

  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (e: KeyboardEvent) => {
      const overlaid = e.target instanceof Element && e.target.closest("[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']") !== null;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || overlaid || isTyping(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === "y" || k === "arrowright") throwTo("yes");
      else if (k === "n" || k === "arrowleft") throwTo("no");
      else if (k === "arrowup" && note.offered) {
        if (note.shown) words.field.current?.focus();
        else if (!busy) note.open();
      } else if ((k === "s" || k === "arrowup") && step.canSkip) {
        if (!busy) onSkip();
      } else if ((k === "u" || k === "arrowdown" || k === "backspace") && step.canBack) {
        if (!busy) onUndo();
      } else return;
      // Ahead of the app's single-key shortcuts (N opens New worktree): the deck has the keys while it shows.
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const behind = Math.min(2, step.total - step.index - 1);
  const side = (which: DeckSide) => {
    const on = earlier === which || thrown === which;
    return (
      <button
        type="button"
        disabled={busy}
        aria-pressed={on}
        onClick={() => throwTo(which)}
        className={cn(
          "pressable focus-ring flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-[13.5px] font-extrabold transition-colors disabled:opacity-70",
          on ? "bg-white text-[#2a0b16] shadow-[0_12px_26px_-8px_rgb(80_0_30/0.55)]" : "bg-sun-well/22 text-on-sun shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_20%,transparent)] hover:bg-sun-well/34",
          which === "no" ? "order-1" : "order-2",
        )}
      >
        {thrown === which || pending === byOption(card[which]) ? <SendingSpinner size={16} /> : which === "yes" ? <Check className="size-4" aria-hidden /> : <X className="size-4" aria-hidden />}
        <span className="min-w-0 truncate">{which === "yes" ? yes : no}</span>
        {hotkeys && !compact && <Kbd className="ml-1 bg-white/15 text-current">{which === "yes" ? "Y" : "N"}</Kbd>}
      </button>
    );
  };

  return (
    <div className="relative mt-3">
      <div className="relative">
        {/* The deck: the cards still to come. */}
        {behind > 1 && <div aria-hidden className="absolute inset-x-6 -bottom-3.5 top-6 rounded-[22px] bg-white/10" />}
        {behind > 0 && <div aria-hidden className="absolute inset-x-3 -bottom-2 top-3 rounded-[22px] bg-white/15" />}
        <motion.div
          // The card's own swipe: the phone's agent pager around the session must not start on it, nor the card's
          // on code or a table that scrolls sideways in it.
          onPointerDown={(e) => {
            e.stopPropagation();
            if (!busy && startsSwipe(e)) drag.start(e);
          }}
          drag={busy ? false : "x"}
          dragControls={drag}
          dragListener={false}
          dragSnapToOrigin={thrown === null}
          dragElastic={0.7}
          onDragEnd={(_, info) => {
            if (info.offset.x > THROW_AT || info.velocity.x > THROW_SPEED) throwTo("yes");
            else if (info.offset.x < -THROW_AT || info.velocity.x < -THROW_SPEED) throwTo("no");
          }}
          style={{ x, rotate }}
          initial={{ opacity: 0, y: 18, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          role="group"
          aria-label={`Card: ${question}`}
          className={cn(
            "relative cursor-grab touch-pan-y rounded-[22px] bg-tile-1 text-ink shadow-[0_18px_40px_-14px_rgb(60_0_30/0.7)] select-none [-webkit-touch-callout:none] active:cursor-grabbing",
            compact ? "px-3.5 py-3" : "px-5 py-4",
          )}
        >
          <motion.span style={{ opacity: yesShown }} className="pointer-events-none absolute top-3 right-3 z-raised rotate-6 rounded-md border-2 border-done bg-tile-1/90 px-2 py-0.5 text-xs font-extrabold tracking-wide text-done uppercase">
            {yes}
          </motion.span>
          <motion.span style={{ opacity: noShown }} className="pointer-events-none absolute top-3 left-3 z-raised -rotate-6 rounded-md border-2 border-error bg-tile-1/90 px-2 py-0.5 text-xs font-extrabold tracking-wide text-error-ink uppercase">
            {no}
          </motion.span>
          <h3 className={cn("font-display font-bold tracking-[-0.02em] text-balance", compact ? "text-lg leading-[1.25]" : "text-[22px] leading-[1.2]")}>{question}</h3>
          {card.content && (
            <div className={cn("mt-2 touch-pan-y overflow-y-auto", compact ? "max-h-[38vh]" : "max-h-[min(44vh,420px)]")}>
              <Markdown text={card.content} imageSrc={imageSrc} className="text-[13px]" />
            </div>
          )}
        </motion.div>
      </div>
      <div className={cn("mt-4 grid grid-cols-2 gap-2", compact && "mt-3.5")} role="group" aria-label="Sides">
        {side("no")}
        {side("yes")}
      </div>
      {note.shown && <CardNoteField {...field} note={note} />}
      {(step.canBack || step.canSkip || note.offered) && (
        <div className="mt-2 flex items-center gap-2 text-xs font-bold">
          {step.canBack && (
            <button type="button" disabled={busy} onClick={onUndo} className={quietButton(true, pending === "back")} title={hotkeys ? "Bring the last card back (U)" : "Bring the last card back"}>
              {pending === "back" ? <SendingSpinner label="Bringing it back" /> : <RotateCcw className="size-3.5" aria-hidden />}
              Undo
            </button>
          )}
          <AddCardNote note={note} sunset disabled={busy} hint={hotkeys ? "↑" : undefined} />
          {step.canSkip && (
            <button type="button" disabled={busy} onClick={onSkip} className={cn(quietButton(true, pending === "skipQuestion"), "ml-auto")} title={hotkeys ? "Leave this card unanswered (S)" : "Leave this card unanswered"}>
              {pending === "skipQuestion" ? <SendingSpinner /> : <SkipForward className="size-3.5" aria-hidden />}
              Skip card
            </button>
          )}
        </div>
      )}
      {hotkeys && !compact && (
        <p className="mt-1.5 text-center text-[11px] font-semibold text-on-sun">
          Swipe or drag the card · ← / → {note.offered && "· ↑ adds a note "}· S skips · U undoes
        </p>
      )}
    </div>
  );
}
