import { Ban, Check, type LucideIcon, SkipForward, Send, X } from "lucide-react";
import { motion } from "motion/react";
import { type ReactNode, useState } from "react";
import type { Answer, AskStep, NeedsOption, OptionTone } from "@/core/gen";
import { Button, Dialog, DialogContent, Spinner, cn, spring } from "@/design";
import { answersText, dismissAsks, formControls } from "./answers";

/*
 * One option model for every answer surface: board cards and the lane hero, Inbox, the HUD,
 * Dispatch replies, phone Flock cards (`QuickAnswer`) and the session's ask card (`AskCard`).
 * Number badges 1…N where number keys work, "Other…" is N+1, recommended is an outline plus
 * "★ recommended" (never a fill: a filled tile means "picked"), the description sits inside the
 * button as a muted second line, and "Skip (answer nothing)" is a quiet text button.
 */

/** Where an option is drawn: board card chip, roomy desktop tile (Inbox/HUD), sunset hero, phone, session ask card. */
export type OptionSkin = "card" | "panel" | "hero" | "big" | "sun";

/** Key events from a field the user types in never answer (1–9, Enter). */
export function isTyping(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT");
}

interface SkinStyle {
  tile: string;
  label: string;
  desc: string;
  idle: string;
  primary: string;
  danger: string;
  recommended: string;
  rec: string;
  on: string;
  badge: string;
  badgeOn: string;
}

const DARK = {
  idle: "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5",
  primary: "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_34%,transparent)]",
  danger: "text-error-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_42%,transparent)] hover:bg-error/15",
  recommended: "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-sun-1)_90%,transparent)]",
  rec: "text-sun-ink",
  on: "bg-accent text-on-accent shadow-[inset_0_0_0_1px_rgb(255_255_255/0.25)] hover:bg-accent",
  badge: "bg-tile-2 text-mute shadow-key",
  badgeOn: "bg-on-accent/25 text-on-accent",
};

const SUNSET = {
  primary: "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_45%,transparent)]",
  recommended: "shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--color-on-sun)_88%,transparent)]",
  rec: "text-on-sun",
  badge: "bg-white/10 text-on-sun",
  badgeOn: "bg-sun text-on-sun",
};

const SKIN: Record<OptionSkin, SkinStyle> = {
  card: { ...DARK, tile: "rounded-sm px-2.5 py-1.5 gap-1.5", label: "text-2xs font-bold", desc: "text-[10.5px] font-medium text-mute" },
  panel: { ...DARK, tile: "rounded-md px-3 py-2 gap-2", label: "text-xs font-bold", desc: "text-2xs font-medium leading-snug text-mute" },
  big: {
    ...DARK,
    idle: "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] active:bg-tile-5",
    tile: "min-h-11 rounded-lg px-3.5 py-2.5 gap-2.5",
    label: "text-sm font-bold",
    desc: "text-xs font-medium text-mute",
  },
  hero: {
    ...SUNSET,
    tile: "rounded-md px-3 py-1.5 gap-2",
    label: "text-xs font-bold",
    desc: "text-[10.5px] font-medium text-on-sun/80",
    idle: "bg-sun-well/24 text-on-sun shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_18%,transparent)] hover:bg-sun-well/36",
    danger: "bg-sun-well/42 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_30%,transparent)] hover:bg-sun-well/60",
    on: "bg-white text-[#d21a5a] hover:bg-white",
  },
  sun: {
    ...SUNSET,
    tile: "rounded-lg px-3 py-2.5 gap-2.5",
    label: "text-[13.5px] font-extrabold",
    desc: "text-[11.5px] leading-[1.35] opacity-[0.88]",
    idle: "bg-sun-well/22 text-on-sun shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_20%,transparent)] hover:bg-sun-well/34",
    danger: "bg-sun-well/40 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_28%,transparent)] hover:bg-sun-well/52",
    on: "bg-white text-[#2a0b16] shadow-[0_12px_26px_-8px_rgb(80_0_30/0.55)] hover:bg-white",
  },
};

/** The spinner of an answer on its way, in the colour of the text beside it: omp's gradient is lost on a sunset or accent button. */
export function SendingSpinner({ size = 14, label = "Sending", className }: { size?: number; label?: string; className?: string }) {
  return <Spinner size={size} label={label} className={cn("[&_path]:stroke-current", className)} />;
}

/** Frame classes of an option tile (for custom tiles such as an open "Other…" field). */
export function optionFrame(skin: OptionSkin, state: { tone?: OptionTone; recommended?: boolean; on?: boolean } = {}): string {
  const s = SKIN[skin];
  return cn(
    "flex min-w-0 items-start text-left transition-colors duration-150",
    s.tile,
    s.idle,
    state.tone === "primary" && s.primary,
    state.tone === "danger" && s.danger,
    state.recommended && s.recommended,
    state.on && s.on,
  );
}

/** Number / checkbox badge at the start of a tile. */
function OptionBadge({ skin, number, multi, on }: { skin: OptionSkin; number?: number; multi: boolean; on: boolean }) {
  const s = SKIN[skin];
  if (number === undefined && !multi) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "mt-px grid h-[18px] min-w-[18px] shrink-0 place-items-center px-1 font-mono text-[10px] leading-none font-bold",
        multi ? "rounded-[5px]" : "rounded-full",
        on ? s.badgeOn : s.badge,
      )}
    >
      {multi && on ? <Check className="size-3" strokeWidth={3.5} /> : number}
    </span>
  );
}

export interface OptionTileProps {
  skin: OptionSkin;
  option: Pick<NeedsOption, "label" | "description"> & Partial<Pick<NeedsOption, "recommended" | "tone">>;
  /** Number-key badge (only where 1–9 work). */
  number?: number;
  /** Multi-select: a checkbox badge and `aria-pressed`. */
  multi?: boolean;
  /** Picked (multi) or the answer that was sent. */
  on?: boolean;
  pending?: boolean;
  disabled?: boolean;
  /** Description: one line (cards, phone), all of it (Inbox, HUD, session), or none. */
  describe?: "clamp" | "full";
  /** Leading icon instead of a badge ("Other…", "Chat about this"). */
  icon?: ReactNode;
  /** Stagger index for the entrance animation (session ask card). */
  enter?: number;
  onClick(): void;
  className?: string;
}

/** One answer option: badge, label, "★ recommended", the description as a muted second line. */
export function OptionTile({ skin, option, number, multi = false, on = false, pending = false, disabled, describe = "clamp", icon, enter, onClick, className }: OptionTileProps) {
  const s = SKIN[skin];
  const props = {
    type: "button" as const,
    disabled,
    onClick,
    "aria-pressed": multi ? on : undefined,
    className: cn(
      optionFrame(skin, { tone: option.tone, recommended: option.recommended, on }),
      "focus-ring disabled:cursor-default disabled:opacity-60",
      enter === undefined && "pressable",
      (on || pending) && "disabled:opacity-100",
      className,
    ),
  };
  const content = (
    <>
      {icon ? <span className="mt-px grid shrink-0 place-items-center [&_svg]:size-[1.15em]">{icon}</span> : <OptionBadge skin={skin} number={number} multi={multi} on={on} />}
      <span className="min-w-0 flex-1">
        <span className={cn("flex flex-wrap items-baseline gap-x-1.5", s.label)}>
          <span className="min-w-0 break-words">{option.label}</span>
          {option.recommended && (
            <span className={cn("text-[0.82em] font-extrabold whitespace-nowrap", on ? "opacity-80" : s.rec)}>
              <span aria-hidden>★ </span>recommended
            </span>
          )}
        </span>
        {option.description && (
          <span className={cn("mt-0.5 block", s.desc, describe === "clamp" && "line-clamp-1", on && "text-current opacity-80")}>{option.description}</span>
        )}
      </span>
      {pending && <SendingSpinner className="mt-px" />}
    </>
  );
  // The session card staggers its options in; everywhere else they just sit there (CSS press feedback).
  if (enter === undefined) return <button {...props}>{content}</button>;
  return (
    <motion.button
      {...props}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0, transition: { ...spring.smooth, delay: 0.03 * enter } }}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.97 }}
    >
      {content}
    </motion.button>
  );
}

/** A quiet text button of an answer surface's last row (Skip, Skip question, Add a note, Dismiss form); `pending`: its answer is on its way. */
export const quietButton = (sunset: boolean, pending = false) =>
  cn(
    "pressable focus-ring relative touch-hit-tight inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-bold disabled:opacity-50",
    sunset ? "text-on-sun hover:bg-sun-well/25" : "text-mute hover:bg-ink/5 hover:text-ink",
    pending && "disabled:opacity-100",
  );

/** A quiet button's icon, or its spinner while its answer is on its way. */
function QuietIcon({ pending, icon: Icon }: { pending: boolean; icon: LucideIcon }) {
  return pending ? <SendingSpinner /> : <Icon className="size-3.5" aria-hidden />;
}

/** "Skip (answer nothing)": cancels the request without choosing; quieter than any option (Deny is an option). */
export function SkipButton({ onClick, disabled, pending = false, sunset = false, className }: { onClick(): void; disabled?: boolean; pending?: boolean; sunset?: boolean; className?: string }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cn(quietButton(sunset, pending), className)}>
      <QuietIcon pending={pending} icon={X} />
      Skip <span className="font-medium">(answer nothing)</span>
    </button>
  );
}

/**
 * Asks before a dismiss throws away the answers a form has (omp cancels the whole form and stops the
 * agent's turn): Send them instead where the host can (bridge ≥ 2.9.0), Discard all, or Keep
 * answering, which has the focus so no one key discards.
 */
export function DismissFormDialog({ open, onOpenChange, answered, canSend, onSend, onDiscard }: { open: boolean; onOpenChange(open: boolean): void; answered: number; canSend: boolean; onSend(): void; onDiscard(): void }) {
  const close = (then: () => void) => () => {
    onOpenChange(false);
    then();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Dismiss this form?"
        width={460}
        footer={
          // three buttons: they wrap on a phone instead of leaving the dialog
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" data-autofocus onClick={() => onOpenChange(false)}>
              Keep answering
            </Button>
            <Button variant="danger" onClick={close(onDiscard)}>
              Discard all
            </Button>
            {canSend && (
              <Button variant="primary" onClick={close(onSend)}>
                Send {answersText(answered)}
              </Button>
            )}
          </div>
        }
      >
        <p className="text-sm text-mute">
          You answered {answered === 1 ? "1 question. Discarding it" : `${answered} questions. Discarding them`} also stops the agent's turn.
          {!canSend && " This host can't send part of a form; update TeleFlock on it to send the answers so far."}
        </p>
      </DialogContent>
    </Dialog>
  );
}

/**
 * An ask form's own buttons (bridge ≥ 2.9.0 `step`): Skip question (`ownSkip`: the session's deck has one
 * under its card), Send answers so far (N), a declinable form's Decline, and Dismiss form, which asks
 * first when it would throw answers away ({@link DismissFormDialog}; with an older bridge too). Nothing
 * for a lone question that is no declinable form: its Skip is {@link SkipButton}. `onAnswer` gets the
 * button (`by`); `pending` is the one whose answer is on its way.
 */
export function FormActions({
  step,
  sunset = false,
  ownSkip = false,
  disabled = false,
  pending,
  onAnswer,
  className,
}: {
  step: AskStep | undefined;
  sunset?: boolean;
  ownSkip?: boolean;
  disabled?: boolean;
  pending?: string;
  onAnswer(by: string, label: string, answer: Partial<Answer>): void;
  className?: string;
}) {
  const [asking, setAsking] = useState(false);
  const c = formControls(step);
  if (!c || (!c.form && !c.decline)) return null;
  const send = () => onAnswer("finish", `Sent ${answersText(c.answered)}`, { finish: true });
  const discard = () => onAnswer("dismissForm", "Dismissed the form", { cancel: true });
  const quiet = (by: string) => quietButton(sunset, pending === by);
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      {c.skip && !ownSkip && (
        <button type="button" disabled={disabled} onClick={() => onAnswer("skipQuestion", "Skipped", { skip: true })} className={quiet("skipQuestion")} title={`Leave this ${c.card ? "card" : "question"} unanswered and go on`}>
          <QuietIcon pending={pending === "skipQuestion"} icon={SkipForward} />
          {c.card ? "Skip card" : "Skip question"}
        </button>
      )}
      {c.finish && (
        <button type="button" disabled={disabled} onClick={send} className={cn(quiet("finish"), !sunset && "text-ink")} title="End the form now with the answers given">
          <QuietIcon pending={pending === "finish"} icon={Send} />
          Send answers so far ({c.answered})
        </button>
      )}
      {c.decline && (
        <button type="button" disabled={disabled} onClick={() => onAnswer("decline", "Declined", { decline: true })} className={quiet("decline")} title="Refuse the whole form">
          <QuietIcon pending={pending === "decline"} icon={Ban} />
          Decline
        </button>
      )}
      {c.form && (
        <button type="button" disabled={disabled} onClick={() => (dismissAsks(c) ? setAsking(true) : discard())} className={quiet("dismissForm")} title="Cancel the whole form">
          <QuietIcon pending={pending === "dismissForm"} icon={X} />
          Dismiss form
        </button>
      )}
      <DismissFormDialog open={asking} onOpenChange={setAsking} answered={c.answered} canSend={c.finish} onSend={send} onDiscard={discard} />
    </div>
  );
}
