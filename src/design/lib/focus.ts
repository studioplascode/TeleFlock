import { type RefObject, useEffect, useRef } from "react";

/*
 * Who has the keyboard when a dialog, a menu or a popover opens, and once it closes. The rule is in src/design/README.md
 * ("Focus in dialogs"). Dialog, CommandDialog, BottomSheet and the full-screen viewers follow it with `useDialogFocus`,
 * menus and popovers with `popperFocus`, a panel beside the page with `useFocusReturn`.
 */

/** What had the focus, on the page or in a dialog. */
export interface Focused {
  el: HTMLElement;
  /** It showed it (`:focus-visible`): a text field always, a button only when the keys reached it. */
  shown: boolean;
}

/** Menus, popovers and lists: the focus is theirs while they are open, and never what goes back. */
const POPPER = "[data-radix-popper-content-wrapper]";
/** Closed, and still on the page while it fades out. */
const FADING = "[role='dialog'][data-state='closed'], [role='alertdialog'][data-state='closed'], [role='menu'][data-state='closed'], [role='listbox'][data-state='closed']";
const OPEN_DIALOG = "[role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']";
const TEXT_FIELD = "input, textarea, [contenteditable='true']";

/** The dialogs open over the page, the topmost last. Popovers aren't: they are the page's. */
export function openDialogs(doc: Document): HTMLElement[] {
  return [...doc.querySelectorAll<HTMLElement>(OPEN_DIALOG)].filter((el) => !el.closest(POPPER));
}

/** Remembers what has the focus outside menus and popovers. Never an embedded page: that gets it from the user alone. */
export function watchFocus(doc: Document): { last(): Focused | null } {
  let last: Focused | null = null;
  doc.addEventListener("focusin", (e) => {
    const el = e.target as HTMLElement;
    if (!el.closest(POPPER) && !el.matches("iframe")) last = { el, shown: el.matches(":focus-visible") };
  });
  doc.addEventListener("focusout", (e) => {
    // Nobody has it now (a press on the page itself). A window in the background keeps what had it.
    if (e.relatedTarget === null && doc.hasFocus() && !(e.target as HTMLElement).closest(POPPER)) last = null;
  });
  return { last: () => last };
}

/** Keys that say nothing of what the user does. */
const HELD: Readonly<Record<string, true>> = { Shift: true, Control: true, Alt: true, AltGraph: true, Meta: true, CapsLock: true };
/** Keys in a text field that ask for something, or leave it; every other one writes. */
const ASKS: Readonly<Record<string, true>> = { Enter: true, Escape: true, Tab: true };

/** Whether the last thing the user did was write in a text field: a question that opens then (a host answered) isn't what they look at. */
export function watchWriting(doc: Document): { now(): boolean } {
  let writes = false;
  doc.addEventListener(
    "keydown",
    (e) => {
      if (!(e.key in HELD)) writes = !e.ctrlKey && !e.metaKey && !(e.key in ASKS) && (e.target as HTMLElement).matches(TEXT_FIELD);
    },
    true,
  );
  doc.addEventListener("pointerdown", () => void (writes = false), true);
  return { now: () => writes };
}

const watched = typeof document === "undefined" ? { last: () => null } : watchFocus(document);
const writing = typeof document === "undefined" ? { now: () => false } : watchWriting(document);

/** The user writes in a text field right now: nothing that opens takes the focus for a button. */
export const isWriting = (): boolean => writing.now();

const onTouch = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * Gives a dialog that opens the focus: to what asks for it (`autoFocus`), else to the dialog itself. Never to its first button,
 * which would be Close; nor to any while the user `writes` elsewhere, whose next Space or Enter would press it.
 */
export function focusInto(dialog: HTMLElement, writes = writing.now()): void {
  for (const el of dialog.querySelectorAll<HTMLElement>("[data-autofocus]")) {
    if (writes && !el.matches(TEXT_FIELD)) continue;
    el.focus();
    if (dialog.ownerDocument.activeElement !== el) continue;
    if (el.tagName === "INPUT") (el as HTMLInputElement).select();
    return;
  }
  dialog.focus({ preventScroll: true });
}

/**
 * Who gets the focus back, in the order they are asked (one that is gone or disabled doesn't take it). `from` had it
 * before; `over` is the dialog still open around what closed; `home` is the page's own text field.
 */
export function wayBack({ from, over, home }: { from: Focused | null; over: HTMLElement | null; home: HTMLElement | null }): HTMLElement[] {
  if (over) return from && over.contains(from.el) ? [from.el, over] : [over];
  const own = from ? [from.el] : [];
  const pages = home ? [home] : [];
  return from?.shown ? [...own, ...pages] : [...pages, ...own];
}

/**
 * Gives the focus back once `gone` closed, unless something else has it by then: a dialog that came next, a field the user
 * pressed. Never to a text field on a `touch` screen, which would bring its keyboard up.
 */
export function giveBack(doc: Document, from: Focused | null, touch: boolean, gone?: Element | null): void {
  const at = doc.activeElement;
  if (at && at !== doc.body && !at.closest(FADING) && !gone?.contains(at)) return;
  const over = openDialogs(doc).at(-1) ?? null;
  const home = [...doc.querySelectorAll<HTMLElement>("[data-focus-home]")].at(-1) ?? null;
  for (const el of wayBack({ from, over, home })) {
    if (el.closest(FADING) || (touch && el.matches(TEXT_FIELD))) continue;
    el.focus({ preventScroll: true });
    if (doc.activeElement === el) return;
  }
}

/** A panel beside the page that takes the focus while it is `open` (a terminal): the focus goes back when it closes. */
export function useFocusReturn(open: boolean, panel: RefObject<Element | null>): void {
  useEffect(() => {
    if (!open) return;
    const from = watched.last();
    return () => giveBack(document, from, onTouch(), panel.current);
  }, [open, panel]);
}

/**
 * A dialog's focus while it is `open` and after it: spread on its Radix content. It goes back as the dialog closes, not
 * once it has faded out: what is typed on belongs there. `placed` puts it elsewhere once the dialog is gone (preventDefault).
 */
export function useDialogFocus(open: boolean, placed?: (e: Event) => void) {
  const content = useRef<HTMLDivElement>(null);
  const from = useRef<Focused | null>(null);
  const waits = placed !== undefined;
  useEffect(() => {
    if (!open) return;
    from.current = watched.last();
    // Opened again while it faded out: Radix gives a dialog the focus only as it mounts.
    if (content.current) focusInto(content.current);
    return () => {
      if (!waits) giveBack(document, from.current, onTouch(), content.current);
    };
  }, [open, waits]);
  return {
    ref: content,
    onOpenAutoFocus: (e: Event) => {
      e.preventDefault();
      if (content.current) focusInto(content.current);
    },
    onCloseAutoFocus: (e: Event) => {
      placed?.(e);
      if (waits && !e.defaultPrevented) giveBack(document, from.current, onTouch());
      e.preventDefault();
    },
  };
}

/** The `ref` of a menu's or popover's content. Radix tells only once it has faded out; what is typed until then is not the menu's. */
function closingPopper(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined;
  const back = () => {
    if (el.dataset.state === "closed") giveBack(document, watched.last(), onTouch(), el);
  };
  const closing = new MutationObserver(back);
  closing.observe(el, { attributeFilter: ["data-state"] });
  // A menu takes the focus again when the pointer leaves an item, one that fades out too.
  el.addEventListener("focusin", back);
  return () => {
    closing.disconnect();
    el.removeEventListener("focusin", back);
  };
}

/** The focus after a menu or popover: spread on its Radix content. It goes back as after a dialog; `placed` as there. */
export function popperFocus(placed?: (e: Event) => void) {
  return {
    ref: closingPopper,
    onCloseAutoFocus: (e: Event) => {
      placed?.(e);
      if (e.defaultPrevented) return;
      e.preventDefault();
      // A press beside it on nothing that takes keys has left it with nobody.
      giveBack(document, watched.last(), onTouch());
    },
  };
}
