import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import { type CoreState, core, draftKey, draftKeyParts, drafts, getAgentViews, agentKey as makeKey, onAgentMoved, parseAgentKey, type Route, routeToHash, showAtOnce, useCore, useDraft } from "@/core";
import type { AgentNote } from "@/core/gen";
import { NOTE_MAX, noteLength, sameNote, tidyNote } from "@/core/notes";
import { dismissToast, toast } from "@/design";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { inFading } from "./keyboard";

/**
 * Where a note is written: in its place on the agent's card (a Wall tile's too), in the session's sidebar (a phone's
 * details sheet), or in a dialog of its own (a sheet on phones).
 */
export type NotePlace = "card" | "panel" | "dialog";

/** An open note editor. What is typed is a draft, so it outlives the card or dialog that shows the editor. */
export interface NoteEditing {
  id: number;
  /** The agents the note is for: one, or the board's selection. */
  keys: string[];
  place: NotePlace;
  /** The text it started with; the draft holds what differs from it. */
  before: string;
  draft: string;
  /** The text the host didn't take, and why. */
  refused?: { text: string; why: string };
}

/** The one note being written. */
export const useNoteEditor = create<{ open: NoteEditing | null }>()(() => ({ open: null }));

let nextId = 1;

/** How many places on screen show each agent's note and can turn into its editor (board cards, Wall tiles, the sidebar). */
const places = new Map<string, number>();

const placeKey = (place: NotePlace, agentKey: string) => `${place}\u0000${agentKey}`;

/** The agent's note can be edited right here (null: it can't). */
export function useNotePlace(agentKey: string, place: NotePlace | null): void {
  useEffect(() => {
    if (!place) return;
    const key = placeKey(place, agentKey);
    places.set(key, (places.get(key) ?? 0) + 1);
    return () => {
      const left = (places.get(key) ?? 1) - 1;
      if (left > 0) places.set(key, left);
      else places.delete(key);
    };
  }, [agentKey, place]);
}

/** The editor of the agent's note while it is open in this place. */
export function useNoteEditing(agentKey: string, place: NotePlace): NoteEditing | null {
  return useNoteEditor((s) => (s.open?.place === place && s.open.keys[0] === agentKey ? s.open : null));
}

/** Its host keeps notes (hosts ≥ 0.10.2). */
export function takesNote(s: Pick<CoreState, "hosts">, agentKey: string): boolean {
  return s.hosts[parseAgentKey(agentKey).hostId]?.state.info.agentNotes === true;
}

/** `takesNote` for the entries that offer to write one. */
export function useTakesNote(agentKey: string): boolean {
  return useCore((s) => takesNote(s, agentKey));
}

const agentOf = (agentKey: string) => getAgentViews().find((a) => a.key === agentKey);

const nameOf = (agentKey: string) => agentOf(agentKey)?.name ?? parseAgentKey(agentKey).agentId;

const reasonOf = (err: unknown) => [errorMessage(err), errorHint(err)].filter(Boolean).join(" — ");

/** What an editor of these agents' note starts with: the one text they all have, else nothing. */
function startOf(keys: readonly string[]): Pick<NoteEditing, "before" | "draft"> {
  const notes = keys.map((k) => agentOf(k)?.note);
  const texts = new Set(notes.map((n) => n?.text ?? ""));
  return {
    before: texts.size === 1 ? ([...texts][0] ?? "") : "",
    // A draft belongs to the note it changes: one typed over a note that is another by now stays out of the way.
    draft: keys.length === 1 ? draftKey("note", keys[0] ?? "", notes[0]?.at ?? 0) : draftKey("note", "several"),
  };
}

/**
 * Opens the editor of an agent's note, or of one note for several, where `place` says if that is on screen; else in the
 * dialog. Going on to another note leaves the one that is open.
 */
export function openNote(keys: readonly string[], place: NotePlace = "dialog"): void {
  const [first] = keys;
  if (first === undefined) return;
  const { open } = useNoteEditor.getState();
  if (open) leftNote(open);
  const here = keys.length === 1 && places.has(placeKey(place, first));
  useNoteEditor.setState({ open: { id: nextId++, keys: [...keys], place: here ? place : "dialog", ...startOf(keys) } });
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

/** The editor as it is by now (it goes with its note and its agent); null once it is closed or another one is open. */
function still({ id }: Pick<NoteEditing, "id">): NoteEditing | null {
  const { open } = useNoteEditor.getState();
  return open?.id === id ? open : null;
}

/** Closes the editor and keeps what was typed for the next time it opens. */
export function leaveNote(editing: NoteEditing): void {
  if (still(editing)) useNoteEditor.setState({ open: null });
}

/** Esc, Cancel: closes the editor and forgets what was typed. */
export function cancelNote(editing: NoteEditing): void {
  const open = still(editing);
  if (!open) return;
  leaveNote(open);
  drafts.clear(open.draft);
}

/**
 * The person went on to something else: a press beside the field, Tab, another page, another note. What they typed is
 * saved, as Enter would. What can't be saved stays in the field: a text that is too long, or the one the host just
 * refused (Enter sends it again, Esc drops it). A note for several agents is only ever written by Save.
 */
export function leftNote(editing: NoteEditing): void {
  const open = still(editing);
  if (!open) return;
  const text = drafts.get(open.draft, open.before);
  if (text === open.before || open.keys.length > 1 || !agentOf(open.keys[0] ?? "")) leaveNote(open);
  else if (text !== open.refused?.text) void saveNote(open);
}

/** The dialog was closed (a press beside it, its ×, a phone's back button): left, and what can't be saved is there again the next time it opens. */
export function dismissNote(editing: NoteEditing): void {
  leftNote(editing);
  leaveNote(editing);
}

/** The keys of the field in a note's place: Enter saves (a phone's keyboard has no Shift+Enter: there it breaks the line), Esc cancels. */
export function noteKey(editing: NoteEditing, phone: boolean, e: Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing" | "preventDefault">): void {
  if (e.isComposing) return;
  if (e.key === "Enter" && !e.shiftKey && !phone) {
    e.preventDefault();
    void saveNote(editing);
  } else if (e.key === "Escape") {
    e.preventDefault();
    // A phone has no Esc: its back button comes as one (`shell/backButton.ts`), and closes the sheet around the field.
    if (phone) leftNote(editing);
    else cancelNote(editing);
  }
}

/** The page went from `was` to `now`: a note being written in its place on the old one is left. */
export function leftPage(was: Route, now: Route): void {
  const { open } = useNoteEditor.getState();
  if (!open || open.place === "dialog" || routeToHash(was) === routeToHash(now)) return;
  // The same agent, resumed under a new key: its page follows it, and so does the editor.
  if (open.place === "panel" && now.name === "agent" && open.keys[0] === makeKey(now.hostId, now.agentId)) return;
  leftNote(open);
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
 * Saves what the editor holds (or `text`) and closes it; an empty text takes the note away. The cards show it at once. A
 * host that refuses brings the text back into the editor, with its reason. A text that is too long stays there.
 */
export async function saveNote(editing: NoteEditing, text?: string): Promise<void> {
  const open = still(editing);
  if (!open) return;
  const typed = drafts.get(open.draft, open.before);
  const note = tidyNote(text ?? typed);
  if (noteLength(note) > NOTE_MAX) return;
  leaveNote(open);
  const keys = open.keys.filter((k) => (agentOf(k)?.note?.text ?? "") !== note);
  if (keys.length > 0) haptic("success");
  const results = await Promise.allSettled(keys.map((k) => setNote(k, note)));
  const refused = keys.filter((_, i) => results[i]?.status === "rejected");
  if (refused.length > 0) {
    drafts.set(open.draft, note, open.before);
    comeBack(open, refused, { text: note, why: reasonOf(results.find((r) => r.status === "rejected")?.reason) });
  } else if (drafts.get(open.draft, open.before) === typed) drafts.clear(open.draft);
}

/** Takes an agent's note away, with Undo. */
export function removeNote(agentKey: string): void {
  const text = agentOf(agentKey)?.note?.text;
  if (!text) return;
  haptic("success");
  const failed = (title: string) => (err: unknown) => {
    haptic("warning");
    toast({ title, description: reasonOf(err), status: "error" });
  };
  const who = nameOf(agentKey);
  const undo = () => {
    // Not over one written since.
    if (!agentOf(agentKey)?.note) setNote(agentKey, text).catch(failed(`The note on ${who} isn't back`));
  };
  const removed = setNote(agentKey, "");
  const said = toast({ title: `Removed the note on ${who}`, status: "done", action: { label: "Undo", onClick: undo } });
  removed.catch((err) => {
    dismissToast(said);
    failed(`The note on ${who} isn't removed`)(err);
  });
}

/** Something else has the user's hands: a field, a menu, a dialog, another note (not what is closing just now). */
function busyElsewhere(): boolean {
  const el = document.activeElement;
  const inField = el?.matches("input, textarea, select, [contenteditable]") && !inFading(el);
  return inField || useNoteEditor.getState().open !== null || document.querySelector("[role='dialog'][data-state='open'], [role='menu']") !== null;
}

/** The host didn't take the note of `keys`: the editor again, where it was; a toast that opens it when that would be in the way. */
function comeBack(editing: NoteEditing, keys: string[], refused: NonNullable<NoteEditing["refused"]>): void {
  haptic("warning");
  const [first = ""] = keys;
  const reopen = (place: NotePlace) => {
    const { open } = useNoteEditor.getState();
    if (open) leftNote(open);
    useNoteEditor.setState({ open: { ...editing, id: nextId++, keys, place, refused } });
  };
  if (!busyElsewhere() && (editing.place === "dialog" || places.has(placeKey(editing.place, first)))) {
    reopen(editing.place);
    return;
  }
  const who = keys.length === 1 ? nameOf(first) : `${keys.length} agents`;
  toast({ title: `The note on ${who} isn't saved`, description: refused.why, status: "error", duration: 10_000, action: { label: "Edit note", onClick: () => reopen("dialog") } });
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

/** Another device changed the note while its editor is open: one nobody typed in shows the new one, a text typed stays. */
export function followNote(): void {
  const { open } = useNoteEditor.getState();
  if (!open || open.keys.length > 1 || drafts.get(open.draft, open.before) !== open.before) return;
  const { before, draft } = startOf(open.keys);
  if (before !== open.before || draft !== open.draft) useNoteEditor.setState({ open: { ...open, before, draft } });
}

/** The open editor's text and how to change it; `theirs`: the note another device wrote while this one was typing. */
export function useNoteText(editing: NoteEditing): { text: string; setText(text: string): void; theirs?: AgentNote } {
  const [text, setText] = useDraft(editing.draft, editing.before);
  const note = useCore((s) => (editing.keys.length === 1 ? s.agents[editing.keys[0] ?? ""]?.note : undefined), sameNote);
  useLayoutEffect(followNote, [note, editing.id]);
  const changed = note && text !== editing.before && note.text !== editing.before && note.text !== tidyNote(text);
  return { text, setText, theirs: changed ? note : undefined };
}
