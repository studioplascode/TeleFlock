import { StickyNote } from "lucide-react";
import { memo, type MouseEvent } from "react";
import { useCore } from "@/core";
import type { AgentNote as Note } from "@/core/gen";
import { sameNote } from "@/core/notes";
import { cn, formatAge, ownPress, Tooltip, useNow } from "@/design";
import { useBoard } from "@/features/board/boardStore";
import { openNote, useNoteEditing, useNotePlace } from "./editor";
import { NoteField } from "./NoteField";
import { paper, paperCls } from "./paper";

/** Where a note shows: a board card, a phone's card or row, a Wall tile, the hover card. */
export type AgentNoteVariant = "card" | "phone" | "tile" | "peek";

const VARIANT: Record<AgentNoteVariant, { box: string; lines: string }> = {
  card: { box: "px-2.5 py-1.5 text-xs", lines: "line-clamp-2" },
  phone: { box: "min-h-9 px-2.5 py-2 text-[13px]", lines: "line-clamp-2" },
  tile: { box: "px-2.5 py-1 text-xs", lines: "line-clamp-1" },
  peek: { box: "px-3 py-2 text-[12.5px]", lines: "line-clamp-[8]" },
};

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
  useNotePlace(agentKey, here ? "card" : null);
  const editing = useNoteEditing(agentKey, "card");
  if (here && editing) return <NoteField key={editing.id} editing={editing} compact sunset={sunset} className={className} />;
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
      onKeyDown={ownPress}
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
