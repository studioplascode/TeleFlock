import { PenLine, X } from "lucide-react";
import { useState } from "react";
import { answerDraftKey, parseAgentKey, useDraft } from "@/core";
import type { AskStep } from "@/core/gen";
import { cn, IconButton } from "@/design";
import { DictatedField, type DictatedFieldProps, type FieldText } from "@/features/dictation/DictatedField";
import type { SetText } from "@/features/dictation/edit";
import { SecretField } from "@/features/session/secrets/SecretField";
import { quietButton } from "./AnswerParts";
import type { TextEntry } from "./answers";

/*
 * What a question is answered with in the person's own words, on every surface that takes them (the session's ask card,
 * Inbox, Answer next, the board's and the phone's cards): "Other…", the answer to a text question, the note on a deck's
 * card. Each is a `DictatedField`, a draft of its question, and its card sends it through `useFieldText`.
 */

/** What a question's field tells dictation (whose words, answering what), and the draft it is. */
export function answerField(agentKey: string, requestId: string, question: string, field: "other" | "text" | "note"): Pick<DictatedFieldProps, "target" | "about" | "say" | "draftKey"> {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const note = field === "note";
  return {
    target: { hostId, agentId, requestId },
    about: `${note ? "A note on the question" : "Answers the agent's question"}: ${question}`,
    say: note ? "Say your note…" : "Say your answer…",
    draftKey: answerDraftKey(agentKey, requestId, field),
  };
}

export interface AnswerFieldProps {
  agentKey: string;
  requestId: string;
  question: string;
  /** Its card's `useFieldText`. */
  words: FieldText;
  mobile: boolean;
  /** `sun`: on the ask card's sunset background. */
  tone?: "sun";
  /** An answer is on its way. */
  sent: boolean;
}

/** A field's box and microphone on the sunset. */
const SUN = {
  box: "rounded-[16px] bg-sun-well/25 text-on-sun shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-on-sun)_25%,transparent)] focus-within:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--color-on-sun)_70%,transparent)]",
  mic: "rounded-full bg-white/15 text-on-sun hover:bg-white/25 hover:text-on-sun",
};

/** The answer to a text question: its draft over the text it came with (`initial`). A password stays in memory, for its question alone. */
export function useAnswerText(agentKey: string, requestId: string, entry: TextEntry, initial: string): [string, SetText] {
  const [draft, setDraft] = useDraft(answerDraftKey(agentKey, requestId, "text"), initial);
  const [hidden, setHidden] = useState<{ requestId: string; text: string } | null>(null);
  if (!entry.secret) return [draft, setDraft];
  const of = (h: typeof hidden) => (h?.requestId === requestId ? h.text : initial);
  return [of(hidden), (update) => setHidden((h) => ({ requestId, text: update(of(h)) }))];
}

/**
 * The field of a text question, by what it takes (`textEntry`): several lines or one with a microphone; a number, a
 * date, an address without one; a password hidden. Enter submits the one-line ones, Ctrl/Cmd+Enter the others.
 */
export function AnswerText({ agentKey, requestId, question, words, mobile, tone, sent, entry, value, setValue, onSubmit }: AnswerFieldProps & { entry: TextEntry; value: string; setValue: SetText; onSubmit(): void }) {
  if (entry.secret) return <SecretField value={value} onChange={(v) => setValue(() => v)} tone={tone} placeholder={entry.placeholder} onSubmit={onSubmit} />;
  const its = answerField(agentKey, requestId, question, "text");
  const sun = tone === "sun";
  // It grows with the text: small enough for the send button under it to show on a phone.
  const rows = mobile ? 2 : 4;
  const shared = {
    ...its,
    ref: words.field,
    onVoice: words.onVoice,
    value,
    setValue,
    mobile,
    tone,
    sent,
    mute: !entry.spoken,
    bare: sun,
    ...(sun ? { micClassName: SUN.mic } : {}),
    placeholder: entry.placeholder,
    "aria-label": "Your answer",
  };
  const look = cn(sun && "placeholder:text-on-sun/75", entry.mono ? ["font-mono", sun ? "text-[12.5px]" : !mobile && "text-xs"] : sun && "text-[13.5px]");
  return entry.multiline ? (
    <DictatedField
      key={its.draftKey}
      {...shared}
      multiline
      rows={rows}
      style={{ minHeight: `${rows}lh` }}
      maxHeight={mobile ? 220 : 320}
      boxClassName={sun ? SUN.box : undefined}
      className={cn(look, "leading-relaxed")}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        onSubmit();
      }}
    />
  ) : (
    <DictatedField
      key={its.draftKey}
      {...shared}
      inputMode={entry.inputMode}
      autoCorrect={entry.spoken ? undefined : "off"}
      autoCapitalize={entry.spoken ? undefined : "off"}
      spellCheck={entry.spoken}
      boxClassName={sun ? cn(SUN.box, "h-11 items-center gap-2 px-3") : cn(mobile && "h-11")}
      className={cn(look, sun && "h-full bg-transparent outline-none")}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        onSubmit();
      }}
    />
  );
}

/** The note on a deck's card, for the card that draws its field ({@link CardNoteField}) and its button ({@link AddCardNote}). */
export interface CardNote {
  /** The card takes one (`step.canNote`, hosts ≥ 0.10.3 with bridge 2.13.0). */
  offered: boolean;
  /** The field shows: the person opened it, or there is a note. */
  shown: boolean;
  /** Opened by hand: the field takes the keys. */
  opened: boolean;
  text: string;
  setText: SetText;
  open(): void;
  /** Takes the note back and closes the field. */
  remove(): void;
}

/** A draft per card; one the card already has (Undo brought it back) fills it. Whatever answers the card takes it along (`giveAnswer`). */
export function useCardNote(agentKey: string, requestId: string, step: AskStep | undefined): CardNote {
  const [text, setText] = useDraft(answerDraftKey(agentKey, requestId, "note"), step?.note ?? "");
  const [openFor, setOpenFor] = useState<string | null>(null);
  const offered = !!step?.canNote;
  const opened = openFor === requestId;
  return {
    offered,
    shown: offered && (opened || text !== ""),
    opened,
    text,
    setText,
    open: () => setOpenFor(requestId),
    remove: () => {
      setOpenFor(null);
      setText("");
    },
  };
}

export function AddCardNote({ note, sunset = false, disabled = false, hint }: { note: CardNote; sunset?: boolean; disabled?: boolean; hint?: string }) {
  if (!note.offered || note.shown) return null;
  return (
    <button type="button" disabled={disabled} onClick={note.open} className={quietButton(sunset)} title={`The agent reads it with your answer${hint ? ` (${hint})` : ""}`}>
      <PenLine className="size-3.5" aria-hidden />
      Add a note
    </button>
  );
}

/** The note's field: it grows with the text. Enter (and Esc) leaves it, `onLeave` for the card's own keys; Shift+Enter is a new line. */
export function CardNoteField({ agentKey, requestId, question, words, mobile, tone, sent, note, onLeave }: AnswerFieldProps & { note: CardNote; onLeave?(): void }) {
  const its = answerField(agentKey, requestId, question, "note");
  const sun = tone === "sun";
  return (
    <DictatedField
      key={its.draftKey}
      {...its}
      ref={words.field}
      onVoice={words.onVoice}
      value={note.text}
      setValue={note.setText}
      // Emptied by hand, the field stays until it is closed.
      onType={(text) => {
        note.open();
        note.setText(() => text);
      }}
      mobile={mobile}
      tone={tone}
      sent={sent}
      multiline
      bare={sun}
      autoFocus={note.opened}
      maxHeight={mobile ? 96 : 140}
      enterKeyHint="done"
      placeholder="Note on this card…"
      aria-label="Note on this card"
      rootClassName={sun ? "mt-2" : undefined}
      boxClassName={cn("flex-row items-end gap-1.5 py-1 pr-1.5 [&>div]:my-0.5", sun && SUN.box)}
      className={cn("min-h-[1lh] py-1.5 text-[13px] leading-normal", sun && "placeholder:text-on-sun/75")}
      {...(sun ? { micClassName: SUN.mic } : {})}
      onKeyDown={(e) => {
        const done = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
        if (!done && e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.blur();
        if (!note.text.trim() && words.voice === null) note.remove();
        onLeave?.();
      }}
      footer={
        <IconButton
          label="Remove the note"
          size={mobile ? "md" : "sm"}
          disabled={sent}
          onClick={() => {
            words.drop();
            note.remove();
          }}
          className={sun ? "rounded-full text-on-sun/85 hover:bg-sun-well/25 hover:text-on-sun" : undefined}
        >
          <X />
        </IconButton>
      }
    />
  );
}
