import { Plus, StickyNote, Trash2 } from "lucide-react";
import { useCore } from "@/core";
import type { AgentNote } from "@/core/gen";
import { noteLine, sameNote } from "@/core/notes";
import { Button, cn, formatAge, useNow } from "@/design";
import { InspectorCard } from "@/features/session/inspector/InspectorCard";
import { useCardCollapsed } from "@/features/session/inspector/cards";
import { ACTIONS } from "@/features/shell/vocab";
import { openNote, removeNote, useNoteEditing, useNotePlace, useTakesNote } from "./editor";
import { NoteField } from "./NoteField";
import { paper, paperCls } from "./paper";

/** Where and when the note was written; its host has yet to say while it is being saved. */
function Written({ note }: { note: AgentNote }) {
  const now = useNow(30_000);
  return <>{note.at ? `${note.by ? `On ${note.by}, ` : ""}${formatAge(now - note.at)}` : "Being saved…"}</>;
}

/**
 * The user's note on the session's agent, in its sidebar and a phone's details sheet: the one its card shows, all of it.
 * A click writes it right here. Without one, a way to add it; nothing for an agent whose host keeps no notes.
 */
export function NotePanel({ agentKey }: { agentKey: string }) {
  const takes = useTakesNote(agentKey);
  const note = useCore((s) => s.agents[agentKey]?.note, sameNote);
  const [collapsed] = useCardCollapsed("note");
  useNotePlace(agentKey, takes && !collapsed ? "panel" : null);
  const editing = useNoteEditing(agentKey, "panel");
  if (!takes) return null;
  const write = () => openNote([agentKey], "panel");
  return (
    <InspectorCard id="note" title="Note" summary={note ? noteLine(note) : "none"}>
      {editing ? (
        <NoteField key={editing.id} editing={editing} />
      ) : note ? (
        <>
          <button
            type="button"
            aria-label={`Your note: ${note.text}`}
            onClick={write}
            className={cn(paperCls(), "w-full cursor-text px-3 py-2.5 text-left text-[13px] transition-[background-color] focus-ring hover:bg-(--note)/18")}
            style={paper()}
          >
            <StickyNote className="mt-[0.15em] size-3 shrink-0 text-(--note)" aria-hidden />
            <span className="min-w-0 whitespace-pre-line wrap-break-word">{note.text}</span>
          </button>
          <div className="mt-1 -mb-1.5 flex items-center justify-between gap-2 pl-1 text-2xs font-semibold text-mute">
            <span className="min-w-0 truncate">
              <Written note={note} />
            </span>
            <Button size="sm" variant="ghost" icon={<Trash2 />} className="-mr-1.5" onClick={() => removeNote(agentKey)}>
              Remove
            </Button>
          </div>
        </>
      ) : (
        <button
          type="button"
          onClick={write}
          className="group/add flex w-full items-start gap-2 rounded-sm px-3 py-2.5 text-left text-[13px] leading-snug shadow-hairline transition-[background-color] focus-ring hover:bg-(--note)/8"
          style={paper()}
        >
          <Plus className="mt-[0.15em] size-3.5 shrink-0 text-(--note)" aria-hidden />
          <span className="min-w-0">
            <span className="block font-bold text-ink-2 group-hover/add:text-ink">Add a note</span>
            <span className="block text-2xs font-semibold text-mute">{ACTIONS.addNote.description}</span>
          </span>
        </button>
      )}
    </InspectorCard>
  );
}
