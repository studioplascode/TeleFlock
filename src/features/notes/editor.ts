import { useEffect, useRef } from "react";
import { create } from "zustand";
import { type CoreState, core, draftKey, draftKeyParts, drafts, getAgentViews, onAgentMoved, parseAgentKey, showAtOnce, useCore } from "@/core";
import type { AgentNote } from "@/core/gen";
import { NOTE_MAX, noteLength, tidyNote } from "@/core/notes";
import { toast } from "@/design";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";

/** An open note editor. What is typed is a draft, so it outlives the card or dialog that shows the editor. */
export interface NoteEditing {
  id: number;
  /** The agents the note is for: one, or the board's selection. */
  keys: string[];
  /** In the note's place on the agent's card, or in a dialog (a sheet on phones). */
  place: "card" | "dialog";
  /** The text it started with; the draft holds what differs from it. */
  before: string;
  draft: string;
  /** Why the host didn't take the text it holds. */
  refused?: string;
}

/** The one note being written. */
export const useNoteEditor = create<{ open: NoteEditing | null }>()(() => ({ open: null }));

let nextId = 1;

/** How many places on screen show each agent's note and can turn into its editor (board cards, Wall tiles). */
const places = new Map<string, number>();

/** This card or tile can edit the agent's note where it is. */
export function useNotePlace(agentKey: string, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    places.set(agentKey, (places.get(agentKey) ?? 0) + 1);
    return () => {
      const left = (places.get(agentKey) ?? 1) - 1;
      if (left > 0) places.set(agentKey, left);
      else places.delete(agentKey);
    };
  }, [agentKey, on]);
}

/** Its host keeps notes (hosts ≥ 0.10.2). */
export function takesNote(s: Pick<CoreState, "hosts">, agentKey: string): boolean {
  return s.hosts[parseAgentKey(agentKey).hostId]?.state.info.agentNotes === true;
}

/** `takesNote` for the entries that offer to write one. */
export function useTakesNote(agentKey: string): boolean {
  return useCore((s) => takesNote(s, agentKey));
}

function noteOf(agentKey: string): AgentNote | undefined {
  return getAgentViews().find((a) => a.key === agentKey)?.note;
}

/** What the agents' notes have in common to start from: the one text they all have, else nothing. */
function sharedText(keys: readonly string[]): string {
  const texts = new Set(keys.map((k) => noteOf(k)?.text ?? ""));
  return texts.size === 1 ? ([...texts][0] ?? "") : "";
}

/**
 * Opens the editor of an agent's note, or of one note for several. `card`: in its place on the card, where that is on
 * screen; the dialog otherwise.
 */
export function openNote(keys: readonly string[], place: NoteEditing["place"] = "dialog"): void {
  const [first] = keys;
  if (first === undefined) return;
  // A draft belongs to the note it changes: one typed over a note that is another by now stays out of the way.
  const draft = keys.length === 1 ? draftKey("note", first, noteOf(first)?.at ?? 0) : draftKey("note", "several");
  const here = place === "card" && keys.length === 1 && places.has(first);
  useNoteEditor.setState({ open: { id: nextId++, keys: [...keys], place: here ? "card" : "dialog", before: sharedText(keys), draft } });
}

/**
 * "Add note…" in an agent's card or tile menu opens the field right there, as the menu closes: an open menu holds the
 * focus, and one that has faded out must not take it back to its button. `pick` is the item's, `onCloseAutoFocus` the
 * menu's content's.
 */
export function useNoteFromMenu(agentKey: string): { pick(): void; onCloseAutoFocus(e: Event): void } {
  const picked = useRef(false);
  return {
    pick: () => {
      picked.current = true;
      queueMicrotask(() => openNote([agentKey], "card"));
    },
    onCloseAutoFocus: (e) => {
      if (picked.current) e.preventDefault();
      picked.current = false;
    },
  };
}

/** Editors that are done with. Their draft is gone or waits for the next one, so the second click on a Save that fades out would bring the old text back. */
const closed = new WeakSet<NoteEditing>();

/** Closes the editor and keeps what was typed for the next time it opens. */
export function leaveNote(editing: NoteEditing): void {
  closed.add(editing);
  if (useNoteEditor.getState().open === editing) useNoteEditor.setState({ open: null });
}

/** Esc, Cancel: closes the editor and forgets what was typed. */
export function cancelNote(editing: NoteEditing): void {
  leaveNote(editing);
  drafts.clear(editing.draft);
}

/** The last note sent for each agent: the next one waits for it, so the host has them in the order they were written. */
const sending = new Map<string, Promise<unknown>>();

/** Sets one agent's note (empty: takes it away), shown at once. Rejects when the host refuses. */
function setNote(agentKey: string, text: string): Promise<unknown> {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const call = async () => {
    await sending.get(agentKey)?.catch(() => {});
    return core.host(hostId).call("agent.setNote", { agentId, text });
  };
  // When and where it was written is the host's to say.
  const note = text ? ({ text } as AgentNote) : undefined;
  const sent = showAtOnce(agentKey, { agent: { note } }, call());
  sending.set(agentKey, sent);
  const over = () => {
    if (sending.get(agentKey) === sent) sending.delete(agentKey);
  };
  sent.then(over, over);
  return sent;
}

/**
 * Saves what the editor holds and closes it; an empty text takes the note away. The cards show it at once. A host that
 * refuses brings the text back into the editor, with its reason. A text that is too long stays there.
 */
export async function saveNote(editing: NoteEditing, text: string = drafts.get(editing.draft, editing.before)): Promise<void> {
  const note = tidyNote(text);
  if (closed.has(editing) || noteLength(note) > NOTE_MAX) return;
  const typed = drafts.get(editing.draft, editing.before);
  leaveNote(editing);
  const keys = editing.keys.filter((k) => (noteOf(k)?.text ?? "") !== note);
  if (keys.length > 0) haptic("success");
  const results = await Promise.allSettled(keys.map((k) => setNote(k, note)));
  const refused = keys.filter((_, i) => results[i]?.status === "rejected");
  if (refused.length > 0) {
    drafts.set(editing.draft, note, editing.before);
    comeBack(editing, refused, results.find((r) => r.status === "rejected")?.reason);
  } else if (drafts.get(editing.draft, editing.before) === typed) drafts.clear(editing.draft);
}

/** Something else has the user's hands: a field, a menu, a dialog, another note (not what is closing just now). */
function busyElsewhere(): boolean {
  const el = document.activeElement;
  const inField = el?.matches("input, textarea, select, [contenteditable]") && !el.closest("[data-state='closed']");
  return inField || useNoteEditor.getState().open !== null || document.querySelector("[role='dialog'][data-state='open'], [role='menu']") !== null;
}

/** The host didn't take the note of `keys`: the editor again, where it was; a toast that opens it when that would be in the way. */
function comeBack(editing: NoteEditing, keys: string[], err: unknown): void {
  haptic("warning");
  const reason = [errorMessage(err), errorHint(err)].filter(Boolean).join(" — ");
  const [first = ""] = keys;
  const reopen = (place: NoteEditing["place"]) => useNoteEditor.setState({ open: { ...editing, id: nextId++, keys, place, refused: reason } });
  if (!busyElsewhere() && (editing.place === "dialog" || places.has(first))) {
    reopen(editing.place);
    return;
  }
  const who = keys.length === 1 ? (getAgentViews().find((a) => a.key === first)?.name ?? parseAgentKey(first).agentId) : `${keys.length} agents`;
  toast({ title: `The note on ${who} isn't saved`, description: reason, status: "error", duration: 10_000, action: { label: "Edit note", onClick: () => reopen("dialog") } });
}

/** An agent resumed under a new key while its note is written: the editor goes with it (as its drafts do). */
export function followMoved(): () => void {
  return onAgentMoved((from, to) =>
    useNoteEditor.setState(({ open }) => {
      if (!open?.keys.includes(from)) return { open };
      const swap = (part: string) => (part === from ? to : part);
      const [scope = "", ...parts] = draftKeyParts(open.draft);
      return { open: { ...open, keys: open.keys.map(swap), draft: draftKey(scope, ...parts.map(swap)) } };
    }),
  );
}
