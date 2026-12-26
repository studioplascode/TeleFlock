import type { KeyboardEvent } from "react";

/**
 * `onKeyDown` of a button inside something with keys of its own (the board opens its selected card on Enter): Enter and
 * Space press the button and go no further. Every other key is still the page's and the app's (J/K, Ctrl+K).
 */
export function ownPress(e: KeyboardEvent): void {
  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
}
