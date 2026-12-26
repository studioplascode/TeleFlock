/*
 * Who has the keyboard while a note is written. Only the person leaves the field: with Enter or Esc (its own keys), with
 * Tab, with a press beside it, or for another page (`leftPage`). The focus going away by itself is no reason: a menu that
 * fades out and takes it as the pointer crosses it, a card that moves or is drawn anew, a palette over the page, another
 * window in front. The field stays open then and has the focus back as soon as nobody else uses it.
 */

/** The page as this module sees it (tests pass a stand-in). */
export interface Page {
  win: Pick<Window, "addEventListener" | "removeEventListener">;
  doc: Pick<Document, "addEventListener" | "removeEventListener" | "activeElement" | "body" | "hasFocus" | "querySelectorAll">;
}

export interface Writing {
  /** The whole editor: the text, its hint, its buttons. */
  box: HTMLElement;
  field: HTMLElement;
  /** Esc is the field's alone, not the dialog's around it (on a phone it is the back button, which closes the sheet). */
  esc: boolean;
  /** The person left it. */
  onLeft(): void;
  /** A key that is the field's though the page would not give it: Esc, or one that found the focus nowhere (the field has just got it back). */
  onKey(e: KeyboardEvent): void;
}

const LAYER = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']";
/** What keeps the page behind it out of reach (a hover card doesn't). */
const MODAL = "[role='dialog'][data-state='open']:not([data-radix-popper-content-wrapper] > *), [role='alertdialog'][data-state='open'], [role='menu'][data-state='open']";
const TYPES = "input, textarea, select, [contenteditable], iframe";
const TOAST = ".tf-toast";
/** A press this soon after the window came to the front is the one that brought it there. */
const RAISED_MS = 250;

/** `el` is in a menu or dialog on its way out. */
export function inFading(el: Element): boolean {
  return el.closest(LAYER)?.getAttribute("data-state") === "closed";
}

/** The focus is where nobody uses it: on the page itself, or in something on its way out. */
export function unused(el: Element | null, body: Element = document.body): boolean {
  return el === null || el === body || inFading(el);
}

/**
 * Keeps the keyboard in `field` until the person takes it elsewhere (`ours` false: they have already, and the field is
 * still open because its text can't be saved). Returns how to stop, which tells whether the keyboard was still its own.
 */
export function keepKeyboard({ box, field, esc, onLeft, onKey }: Writing, ours = true, { win, doc }: Page = { win: window, doc: document }): () => boolean {
  /** Where the press under way began: in the editor, beside it on the page, in something over the page; `raise`: on a window that wasn't in front. */
  let began: "in" | "beside" | "over" | "raise" | null = null;
  let down = false;
  let raisedAt = Number.NEGATIVE_INFINITY;
  let over = false;

  // The page, or the sheet, the editor is in. Every menu, dialog and hover card is one of its own beside it in the body.
  let layer: Element = box;
  while (layer.parentElement && layer.parentElement !== doc.body) layer = layer.parentElement;

  const has = () => box.contains(doc.activeElement);
  const take = () => field.focus({ preventScroll: true });
  const covered = () => Array.from(doc.querySelectorAll(MODAL)).some((el) => !el.contains(box));
  const later = (run: () => void) => setTimeout(() => !over && run());

  /** The person went on to something that takes keys: a text field, or a menu or dialog that is open over the page. */
  const usesOther = () => {
    const el = doc.activeElement;
    if (!el || inFading(el)) return false;
    const into = el.closest(LAYER);
    return (into !== null && !into.contains(box)) || el.matches(TYPES);
  };
  const left = () => {
    ours = false;
    onLeft();
  };
  const settle = () => {
    if (ours && !down && !has() && unused(doc.activeElement, doc.body) && !covered()) take();
  };

  const onPress = (e: Event) => {
    const at = e.target as Element;
    down = true;
    if (box.contains(at)) {
      began = "in";
      ours = true;
    } else if (!layer.contains(at) || at.closest(TOAST)) began = "over";
    else began = !doc.hasFocus() || performance.now() - raisedAt < RAISED_MS ? "raise" : "beside";
  };
  // Once the click has landed: closing the field moves what is below it. A finger's press moves the focus only with the
  // mouse events that follow it, a scroll not at all, and some buttons leave it where it is: the focus says it.
  const onRelease = () => {
    down = false;
    later(() => {
      if (down) return;
      const from = began;
      began = null;
      if (!from || has()) return;
      if (from === "beside") left();
      else if (ours && !usesOther()) take();
    });
  };
  // A selection drawn past the field's edge ends in a click on what holds both: the card, which would open.
  const onClick = (e: Event) => {
    if (began === "in" && !box.contains(e.target as Element)) e.stopPropagation();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const own = () => {
      e.stopImmediatePropagation();
      onKey(e);
    };
    if (has()) {
      if (e.key === "Tab" && plain && !e.isComposing) later(() => !has() && left());
      else if (e.key === "Escape" && esc) own();
    } else if (ours && plain && !e.defaultPrevented && unused(doc.activeElement, doc.body) && !covered()) {
      // Never the page's own keys (N, D, J…): what is typed goes on in the field.
      take();
      own();
    }
  };
  // What a press does to the focus is told when it ends (a tap's begins and ends in one go, before any timer).
  const onFocusOut = () => {
    if (!down) later(settle);
  };
  const onRaised = () => {
    raisedAt = performance.now();
  };
  const onLowered = () => {
    down = false;
  };

  // Captured, ahead of whoever keeps an event to itself; but the window's own focus and blur, which every element's would
  // be captured with.
  const listeners: [Page["win"] | Page["doc"], string, (e: never) => void, boolean][] = [
    [win, "pointerdown", onPress, true],
    [win, "mousedown", onPress, true],
    [win, "pointerup", onRelease, true],
    [win, "pointercancel", onRelease, true],
    [win, "mouseup", onRelease, true],
    [win, "click", onClick, true],
    [win, "keydown", onKeyDown, true],
    [win, "focus", onRaised, false],
    [win, "blur", onLowered, false],
    [doc, "focusout", onFocusOut, true],
  ];
  for (const [on, type, l, capture] of listeners) on.addEventListener(type, l as EventListener, capture);
  return () => {
    over = true;
    for (const [on, type, l, capture] of listeners) on.removeEventListener(type, l as EventListener, capture);
    return ours;
  };
}
