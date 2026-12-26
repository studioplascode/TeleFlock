import { StickyNote, Trash2 } from "lucide-react";
import { type RefCallback, useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { parseAgentKey, useCore, useRoute } from "@/core";
import { NOTE_MAX, noteLength, tidyNote } from "@/core/notes";
import { Button, Textarea, useIsMobile } from "@/design";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { goOn, leaveOff } from "./caret";
import { cancelNote, dismissNote, followMoved, leftPage, type NoteEditing, saveNote, useNoteEditor, useNoteText } from "./editor";
import { NoteHint, Theirs } from "./NoteField";

/** "pool, kanban and ci", at most four names. */
function listed(names: string[]): string {
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/**
 * Where a note is written off the board: a dialog, a sheet on phones; one note for several agents too. Mounted once by
 * the shell (`app/App.tsx`), so it also keeps the open editor, wherever it is, with its agent and its page.
 */
export function NoteDialog() {
  const editing = useNoteEditor((s) => (s.open?.place === "dialog" ? s.open : null));
  useEffect(followMoved, []);
  const route = useRoute();
  const page = useRef(route);
  useEffect(() => {
    leftPage(page.current, route);
    page.current = route;
  }, [route]);
  // the last one stays while the dialog animates out
  const [shown, setShown] = useState<NoteEditing | null>(null);
  if (editing && editing !== shown) setShown(editing);
  if (!shown) return null;
  return <NoteBody key={shown.id} editing={shown} open={editing !== null} />;
}

function NoteBody({ editing, open }: { editing: NoteEditing; open: boolean }) {
  const mobile = useIsMobile();
  const { keys } = editing;
  const several = keys.length > 1;
  const names = useCore(useShallow((s) => keys.map((k) => s.agents[k]?.name ?? parseAgentKey(k).agentId)));
  const notes = useCore(useShallow((s) => keys.map((k) => s.agents[k]?.note?.text ?? "")));
  const { text, setText, theirs } = useNoteText(editing);
  const note = tidyNote(text);
  const tooLong = noteLength(note) > NOTE_MAX;
  const have = notes.filter(Boolean).length;
  const replaced = notes.filter((n) => n && n !== note).length;
  // An emptied note is removed; for several agents that is Remove's to say.
  const canSave = !tooLong && (note !== "" || (have > 0 && !several));
  // Several agents have a note already and this one is not the text they share: say so before it goes.
  const warn = several && note !== "" && replaced > 0 && editing.before === "";
  // On a phone a note, or why its host refused it, is there to be read first: no keyboard over it.
  const write = !mobile || (editing.before === "" && editing.refused === undefined);
  // One goes on writing where a note ends, or where one was when the window turned from a dialog's into a sheet's.
  const { id } = editing;
  const caret = useCallback<RefCallback<HTMLTextAreaElement>>(
    (el) => {
      if (!el) return;
      goOn(id, el);
      return () => leaveOff(id, el);
    },
    [id],
  );

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && dismissNote(editing)}
      onEscape={() => cancelNote(editing)}
      title={several ? `One note for ${keys.length} agents` : `Note on ${names[0]}`}
      description={several ? `For ${listed(names)}. Your agents can read it.` : "On its card, on all your devices. Your agents can read it."}
      icon={<StickyNote />}
      width={480}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {have > 0 && note !== "" && (
            <Button variant="ghost" icon={<Trash2 />} className="mr-auto" onClick={() => void saveNote(editing, "")}>
              {several && have > 1 ? `Remove ${have} notes` : "Remove"}
            </Button>
          )}
          <Button variant="ghost" onClick={() => cancelNote(editing)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!canSave} onClick={() => void saveNote(editing)} className={mobile ? "flex-1" : undefined}>
            Save
          </Button>
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-2 pb-1">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // A phone's keyboard has no Shift+Enter: there Enter breaks the line and Save saves.
            if (e.key !== "Enter" || e.shiftKey || mobile || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (canSave) void saveNote(editing);
          }}
          aria-label="Your note"
          placeholder="e.g. waiting for Tom's answer, merge after Friday"
          invalid={tooLong}
          autoFocus={write}
          ref={caret}
          maxHeight={mobile ? 220 : 300}
          style={{ minHeight: "3.5lh" }}
        />
        <NoteHint text={text} className="px-1 text-xs">
          {editing.refused ? (
            <span className="font-semibold text-error-ink">Not saved: {editing.refused.why}</span>
          ) : theirs ? (
            <Theirs note={theirs} />
          ) : warn ? (
            replaced === 1 ? "One of them has a note already: this one replaces it." : `${replaced} of them have a note already: this one replaces theirs.`
          ) : (
            !mobile && "Enter saves · Shift+Enter starts a new line"
          )}
        </NoteHint>
      </div>
    </ResponsiveDialog>
  );
}
