import { StickyNote } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type SyntheticEvent, useLayoutEffect, useRef } from "react";
import type { AgentNote } from "@/core/gen";
import { NOTE_MAX, noteLength, noteLine, tidyNote } from "@/core/notes";
import { Button, cn, useIsMobile } from "@/design";
import { goOn, leaveOff } from "./caret";
import { cancelNote, leftNote, type NoteEditing, noteKey, saveNote, useNoteText } from "./editor";
import { inFading, keepKeyboard, unused } from "./keyboard";
import { paper, paperCls } from "./paper";

const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * The editor in a note's place: on a card, a Wall tile (`compact`) or in the session's sidebar. Enter saves, and so does
 * leaving it, which only the person does (`keyboard.ts`); Shift+Enter breaks the line, Esc cancels. Phones, which have
 * neither key, get buttons.
 */
export function NoteField({ editing, compact = false, sunset = false, className }: { editing: NoteEditing; compact?: boolean; sunset?: boolean; className?: string }) {
  const { text, setText, theirs } = useNoteText(editing);
  const phone = useIsMobile();
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  // A layout effect: a card that moves takes the keyboard along before the next key arrives.
  useLayoutEffect(() => {
    const editor = box.current;
    const el = field.current;
    if (!editor || !el) return;
    const from = goOn(editing.id, el);
    // Why the host refused it is there to be read first on a phone: no keyboard over it.
    if (from ? from.ours && unused(document.activeElement) : !(phone && editing.refused)) el.focus();
    const release = keepKeyboard({ box: editor, field: el, esc: !phone, onLeft: () => leftNote(editing), onKey: (e) => noteKey(editing, phone, e) }, from?.ours);
    return () => {
      leaveOff(editing.id, el, release());
      // The sheet it is in was closed.
      if (inFading(el)) queueMicrotask(() => leftNote(editing));
    };
  }, [editing.id]);

  const onKeyDown = (e: KeyboardEvent) => {
    // The board's and the card's own keys are not meant here (the app's are: Ctrl and ⌘, Alt+R, F5).
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !/^F\d/.test(e.key)) e.stopPropagation();
    noteKey(editing, phone, e.nativeEvent);
  };

  return (
    // Presses, clicks and the right-click menu are the field's, not the card's.
    <div
      ref={box}
      className={cn(paperCls(sunset), compact ? "px-2.5 py-1.5 text-xs" : "px-3 py-2.5 text-[13px]", "cursor-auto focus-within:shadow-[inset_0_0_0_1.5px_var(--note)]", className)}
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
          aria-label="Your note"
          placeholder="e.g. waiting for Tom's answer"
          className={cn(
            "block max-h-[12lh] w-full resize-none bg-transparent leading-snug font-medium text-ink outline-none [field-sizing:content] placeholder:text-mute focus-visible:outline-none",
            compact ? "min-h-[2lh]" : "min-h-[3lh]",
          )}
        />
        {editing.refused && <p className={cn("mt-1 text-2xs font-semibold wrap-break-word", sunset ? "text-ink" : "text-error-ink")}>Not saved: {editing.refused.why}</p>}
        <NoteHint text={text} sunset={sunset} className="mt-1 text-2xs">
          {theirs ? <Theirs note={theirs} /> : phone ? null : compact ? "Enter saves · Esc cancels" : "Enter saves · Shift+Enter new line · Esc cancels"}
        </NoteHint>
        {phone && (
          <div className="mt-1.5 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => cancelNote(editing)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={noteLength(tidyNote(text)) > NOTE_MAX} onClick={() => void saveNote(editing)}>
              Save
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** What another device wrote while this one was typing. */
export function Theirs({ note }: { note: AgentNote }) {
  return (
    <>
      Changed on {note.by || "another device"} meanwhile: “{noteLine(note)}”. Saving replaces it.
    </>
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
