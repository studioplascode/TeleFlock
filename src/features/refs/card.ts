import { create } from "zustand";
import type { RefScope } from "./store";

/*
 * The one hover card for references (`RefCardLayer` draws it): resting the pointer on a chip opens its
 * card after a moment (another chip's card swaps in sooner), the card stays while the pointer crosses
 * into it and goes a moment after the pointer left both. A tap, a click or a key opens it pinned: it
 * stays until the same chip, Esc or a press elsewhere closes it. A composer's chips are no elements
 * the pointer can rest on (they are drawn under the text box), so it reports its own hover and taps
 * with the mirror element of the chip as the anchor.
 */

export interface CardTarget {
  scope: RefScope;
  /** `#12`, `!7`. */
  id: string;
}

export interface ShownCard extends CardTarget {
  /** What the card is anchored to: a chip, or a composer's mirror of one. */
  el: Element;
  /** Opened by a tap, a click or a key: it stays until dismissed. */
  pinned: boolean;
  /** Counts openings: a card shown again reads again. */
  n: number;
}

export const useRefCard = create<{ shown: ShownCard | null }>()(() => ({ shown: null }));

export const CARD_TIMING = { open: 350, swap: 120, close: 220 } as const;

let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let opened = 0;

function show(el: Element, t: CardTarget, pinned: boolean): void {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
  useRefCard.setState({ shown: { scope: t.scope, id: t.id, el, pinned, n: ++opened } });
}

/** The pointer rests on a chip: its card opens after a moment, sooner while another one shows; a pinned card stays. */
export function hoverChip(el: Element, t: CardTarget): void {
  clearTimeout(closeTimer);
  const shown = useRefCard.getState().shown;
  if (shown?.el === el || shown?.pinned) return;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => show(el, t, false), shown ? CARD_TIMING.swap : CARD_TIMING.open);
}

/** The pointer left a chip or the card: an unpinned card goes a moment later unless the pointer comes back. */
export function leaveChip(): void {
  clearTimeout(openTimer);
  const shown = useRefCard.getState().shown;
  if (!shown || shown.pinned) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(closeCard, CARD_TIMING.close);
}

/** The pointer is on the card: it stays. */
export function enterCard(): void {
  clearTimeout(closeTimer);
}

/** A tap, a click or a key on a chip: its card, pinned; on the chip whose pinned card shows, the card closes. */
export function toggleCard(el: Element, t: CardTarget): void {
  const shown = useRefCard.getState().shown;
  if (shown?.el === el && shown.pinned) closeCard();
  else show(el, t, true);
}

/** Keyboard focus on a chip: its card at once, unpinned (it goes with the focus). */
export function focusChip(el: Element, t: CardTarget): void {
  if (useRefCard.getState().shown?.el !== el) show(el, t, false);
}

export function closeCard(): void {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
  if (useRefCard.getState().shown) useRefCard.setState({ shown: null });
}

/** A chip went away: its card with it. */
export function releaseChip(el: Element): void {
  if (useRefCard.getState().shown?.el === el) closeCard();
}
