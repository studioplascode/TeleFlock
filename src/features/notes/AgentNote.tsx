import { StickyNote } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, memo, type MouseEvent, type ReactNode, type SyntheticEvent, useEffect, useRef, useState } from "react";
import { drafts, useCore, useDraft } from "@/core";
import type { AgentNote as Note } from "@/core/gen";
import { NOTE_MAX, noteLength, sameNote, tidyNote } from "@/core/notes";
import { cn, formatAge, Tooltip, useNow } from "@/design";
import { useBoard } from "@/features/board/boardStore";
import { cancelNote, type NoteEditing, openNote, saveNote, useNoteEditor, useNotePlace } from "./editor";

/** Where a note shows: a board card, a phone's card or row, a Wall tile, the hover card. */
export type AgentNoteVariant = "card" | "phone" | "tile" | "peek";

const VARIANT: Record<AgentNoteVariant, { box: string; lines: string }> = {
  card: { box: "px-2.5 py-1.5 text-xs", lines: "line-clamp-2" },
  phone: { box: "min-h-9 px-2.5 py-2 text-[13px]", lines: "line-clamp-2" },
  tile: { box: "px-2.5 py-1 text-xs", lines: "line-clamp-1" },
  peek: { box: "px-3 py-2 text-[12.5px]", lines: "line-clamp-[8]" },
};

/**
 * A note's own paper: amber far enough into the text colour that it reads neither as a warning nor as anything the agent
 * says. On the sunset card it is the text colour with a touch of it.
 */
const paper = (sunset: boolean) => ({ "--note": `color-mix(in srgb, var(--color-warn) ${sunset ? 25 : 60}%, var(--color-ink))` }) as CSSProperties;

const paperCls = (sunset: boolean) =>
  cn("flex min-w-0 items-start gap-2 rounded-sm leading-snug font-medium text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--note)_20%,transparent)]", sunset ? "bg-(--note)/22" : "bg-(--note)/11");

/** Where and when a note was written; its host has yet to say while it is being saved. */
function Written({ note }: { note: Note }) {
  const now = useNow(30_000);
  return <>{note.at ? `Your note${note.by ? ` from ${note.by}` : ""}, ${formatAge(now - note.at)}` : "Your note, being saved"}</>;
}

/**
 * The user's note on an agent, in its place on a card: up to two lines, all of it on hover (phones: in the sheet a tap
 * opens). Nothing without one. A click writes it: right here on a board card or a Wall tile, else in the note's dialog
 * (`NoteDialog`). `beforeEdit` runs first (the hover card closes); `readOnly`: the copy of a card under a drag.
 */
export const AgentNote = memo(function AgentNote({
  agentKey,
  variant,
  sunset = false,
  readOnly = false,
  beforeEdit,
  className,
}: {
  agentKey: string;
  variant: AgentNoteVariant;
  sunset?: boolean;
  readOnly?: boolean;
  beforeEdit?: () => void;
  className?: string;
}) {
  const note = useCore((s) => s.agents[agentKey]?.note, sameNote);
  const here = !readOnly && (variant === "card" || variant === "tile");
  useNotePlace(agentKey, here);
  const editing = useNoteEditor((s) => (here && s.open?.place === "card" && s.open.keys[0] === agentKey ? s.open : null));
  if (editing) return <NoteField key={editing.id} editing={editing} box={VARIANT[variant].box} sunset={sunset} className={className} />;
  if (!note) return null;

  const v = VARIANT[variant];
  const body = (
    <>
      <StickyNote className="mt-[0.15em] size-3 shrink-0 text-(--note)" aria-hidden />
      <span className={cn("min-w-0 whitespace-pre-line wrap-break-word", v.lines)}>{note.text}</span>
    </>
  );
  if (readOnly)
    return (
      <div className={cn(paperCls(sunset), v.box, className)} style={paper(sunset)}>
        {body}
      </div>
    );
  const onClick = (e: MouseEvent) => {
    // A click that picks cards is the card's.
    if ((variant === "card" || variant === "phone") && (e.ctrlKey || e.metaKey || e.shiftKey || useBoard.getState().picked.length > 0)) return;
    e.stopPropagation();
    beforeEdit?.();
    openNote([agentKey], here ? "card" : "dialog");
  };
  const strip = (
    <button
      type="button"
      aria-label={`Your note: ${note.text}`}
      onClick={onClick}
      // The board's Enter opens the card under its cursor.
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && e.stopPropagation()}
      className={cn(paperCls(sunset), v.box, "text-left transition-[background-color] focus-ring", sunset ? "hover:bg-(--note)/30" : "hover:bg-(--note)/18", here ? "cursor-text" : "cursor-pointer", className)}
      style={paper(sunset)}
    >
      {body}
    </button>
  );
  if (!here) return strip;
  return (
    <Tooltip
      side="bottom"
      align="start"
      className="max-w-80 flex-col items-start gap-1"
      content={
        <>
          <span className="line-clamp-[16] font-medium whitespace-pre-line wrap-break-word">{note.text}</span>
          <span className="text-2xs text-mute">
            <Written note={note} />
          </span>
        </>
      }
    >
      {strip}
    </Tooltip>
  );
});

const stop = (e: SyntheticEvent) => e.stopPropagation();

/** How a press begins and ends. */
const PRESS = ["pointerdown", "pointerup", "pointercancel"] as const;

/** The editor in the note's place on a card: Enter saves, and so does leaving it; Shift+Enter breaks the line, Esc cancels. */
function NoteField({ editing, box, sunset, className }: { editing: NoteEditing; box: string; sunset: boolean; className?: string }) {
  const [text, setText] = useDraft(editing.draft, editing.before);
  const field = useRef<HTMLTextAreaElement>(null);
  const [first] = useState(text);
  const press = useRef(false);

  useEffect(() => {
    const el = field.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
    const track = (e: Event) => {
      press.current = e.type === "pointerdown";
    };
    for (const k of PRESS) window.addEventListener(k, track, true);
    return () => {
      for (const k of PRESS) window.removeEventListener(k, track, true);
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    // The board's and the card's own keys are not meant here (the app's Ctrl and ⌘ ones are).
    if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void saveNote(editing);
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelNote(editing);
    }
  };
  const onBlur = () => {
    // The window lost the focus, and the field with it.
    if (document.activeElement === field.current) return;
    const leave = () =>
      window.setTimeout(() => {
        // Back in the field already.
        if (field.current && document.activeElement === field.current) return;
        // What the host refused waits to be changed, sent again (Enter) or dropped (Esc).
        if (editing.refused !== undefined && drafts.get(editing.draft, editing.before) === first) return;
        void saveNote(editing);
      });
    if (!press.current) return void leave();
    // Closing the field moves what is below it: not before the press that left it has landed there.
    const landed = new AbortController();
    const land = () => {
      landed.abort();
      leave();
    };
    window.addEventListener("pointerup", land, { signal: landed.signal });
    window.addEventListener("pointercancel", land, { signal: landed.signal });
  };

  return (
    // Presses, clicks and the right-click menu are the field's, not the card's.
    <div
      className={cn(paperCls(sunset), box, "cursor-auto focus-within:shadow-[inset_0_0_0_1.5px_var(--note)]", className)}
      style={paper(sunset)}
      onClick={stop}
      onPointerDown={stop}
      onMouseDown={(e) => {
        stop(e);
        // One beside the text doesn't leave the field.
        if (e.target !== field.current) e.preventDefault();
      }}
      onContextMenu={stop}
    >
      <StickyNote className="mt-[0.15em] size-3 shrink-0 text-(--note)" aria-hidden />
      <div className="min-w-0 flex-1">
        <textarea
          ref={field}
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={onBlur}
          aria-label="Your note"
          placeholder="e.g. waiting for Tom's answer"
          className="block max-h-[12lh] min-h-[2lh] w-full resize-none bg-transparent leading-snug font-medium text-ink outline-none [field-sizing:content] placeholder:text-mute focus-visible:outline-none"
        />
        {editing.refused !== undefined && <p className={cn("mt-1 text-2xs font-semibold wrap-break-word", sunset ? "text-ink" : "text-error-ink")}>Not saved: {editing.refused}</p>}
        <NoteHint text={text} sunset={sunset} className="mt-1 text-2xs">
          Enter saves · Esc cancels
        </NoteHint>
      </div>
    </div>
  );
}

/** The line under a note's field: `children` (what its keys do) with the room left once that runs short, or by how much the text is too long. */
export function NoteHint({ text, sunset = false, children, className }: { text: string; sunset?: boolean; children?: ReactNode; className?: string }) {
  const left = NOTE_MAX - noteLength(tidyNote(text));
  if (left < 0)
    return (
      <p className={cn("font-semibold", sunset ? "text-ink" : "text-error-ink", className)}>
        {-left} character{left === -1 ? "" : "s"} too many
      </p>
    );
  return (
    <p className={cn("flex min-w-0 items-start gap-3 text-mute", className)}>
      <span className="min-w-0 wrap-break-word">{children}</span>
      {left <= 100 && <span className="ml-auto shrink-0 font-semibold tabular">{left} left</span>}
    </p>
  );
}
