import { useEffect, useState } from "react";

/** Minimum viewport shrink (px) that counts as the on-screen keyboard rather than browser chrome. */
const KEYBOARD_MIN_PX = 120;

/** Once its field is left the keyboard is gone within this (ms); until then the window is still short. */
export const CLOSES_WITHIN_MS = 500;

function isEditable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly;
  if (el instanceof HTMLInputElement) return !el.readOnly && !["button", "checkbox", "radio", "range", "submit", "reset", "file", "color"].includes(el.type);
  return false;
}

/** The window as it is now (px). */
export interface WindowLook {
  width: number;
  height: number;
  /** The part of it that shows (the visual viewport). */
  view: number;
  /** The screen's height: another one once the phone is turned. */
  screen: number;
  /** An editable field has the focus. */
  editing: boolean;
  now: number;
}

/** What is known of the keyboard from one look at the window to the next. */
export interface Keyboard {
  up: boolean;
  width: number;
  screen: number;
  /** The tallest view seen at this width: the one without a keyboard. */
  tallest: number;
  /** When its field was left, while it slides away. */
  leftAt: number | null;
}

/**
 * The keyboard is up while a field has the focus and the view is clearly shorter than the tallest one seen at this
 * width. It counts as up until the view has its height back, not only until the field is left: what stepped aside for it
 * would come back into a window that is still short, and push the composer out of it for that moment.
 */
export function keyboardNow(k: Keyboard, w: WindowLook): Keyboard {
  let { tallest } = k;
  // Turned around, maybe with the keyboard up: the system's bars take what they took of the screen before. Another width
  // alone (a resized window) can't be measured against the old one.
  if (w.width !== k.width) tallest = w.screen !== k.screen ? Math.max(w.height, w.screen - (k.screen - k.tallest)) : w.height;
  const leftAt = w.editing || !k.up ? null : (k.leftAt ?? w.now);
  const typing = w.editing || (leftAt !== null && w.now - leftAt < CLOSES_WITHIN_MS);
  if (!typing) tallest = Math.max(w.height, w.view);
  const up = typing && tallest - w.view > KEYBOARD_MIN_PX;
  return { up, width: w.width, screen: w.screen, tallest, leftAt: up ? leftAt : null };
}

/**
 * Tracks the phone's soft keyboard through `visualViewport` and publishes it for layout on `<html>`:
 * - `--kb-inset`: how far the keyboard overlaps the layout viewport (0 when the webview resizes the
 *   layout for it, as `interactive-widget=resizes-content` asks; non-zero on webviews that overlay
 *   the keyboard instead), so the shell can pad itself above it;
 * - `data-kb="open"` while it is up, and `data-composing` while it types into the session's composer
 *   (the `kb:` and `composing:` variants, design/styles/tokens.css): attributes, not state, so what
 *   steps aside does so in the frame the window shrinks in;
 * - returns whether it is up, so the shell can hide the bottom nav.
 */
export function useSoftKeyboard(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!vv) return;
    let k: Keyboard = { up: false, width: window.innerWidth, screen: window.screen.height, tallest: window.innerHeight, leftAt: null };
    let raf = 0;
    let gone = 0;
    const update = () => {
      raf = 0;
      const field = document.activeElement;
      const editing = isEditable(field);
      k = keyboardNow(k, { width: window.innerWidth, height: window.innerHeight, view: vv.height, screen: window.screen.height, editing, now: performance.now() });
      const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      root.style.setProperty("--kb-inset", `${k.up ? inset : 0}px`);
      root.dataset.kb = k.up ? "open" : "closed";
      // sliding away it still belongs to the field that was left
      if (editing || !k.up) root.toggleAttribute("data-composing", k.up && editing && field.hasAttribute("data-composer"));
      setOpen(k.up);
      window.clearTimeout(gone);
      if (k.leftAt !== null) gone = window.setTimeout(schedule, CLOSES_WITHIN_MS);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("focusin", schedule);
    window.addEventListener("focusout", schedule);
    schedule();
    return () => {
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("focusin", schedule);
      window.removeEventListener("focusout", schedule);
      cancelAnimationFrame(raf);
      window.clearTimeout(gone);
      root.style.removeProperty("--kb-inset");
      delete root.dataset.kb;
      root.removeAttribute("data-composing");
    };
  }, []);
  return open;
}
