/*
 * Where one writes in the note being written. Its field is drawn anew when its card changes lanes or agents, or when the
 * window turns from a phone's layout into a desktop's: the new field goes on where the old one left off.
 */

type TextField = Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd" | "selectionDirection" | "scrollTop" | "setSelectionRange">;

/** How an editor's last field left off. */
interface Left {
  id: number;
  start: number;
  end: number;
  direction: TextField["selectionDirection"];
  top: number;
  /** The keyboard was still the field's (`keepKeyboard`). */
  ours: boolean;
}

let last: Left | null = null;

/** The field of editor `id` goes. */
export function leaveOff(id: number, el: TextField, ours = true): void {
  last = { id, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, top: el.scrollTop, ours };
}

/** A new field of editor `id`: the caret goes where its last one had it (returned), in its first one to the end of the text. */
export function goOn(id: number, el: TextField): Left | null {
  const from = last?.id === id ? last : null;
  const end = el.value.length;
  el.setSelectionRange(Math.min(from?.start ?? end, end), Math.min(from?.end ?? end, end), from?.direction);
  if (from) el.scrollTop = from.top;
  return from;
}
