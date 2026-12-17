/*
 * Hover intent for agent hover cards (pure). A card opens once the pointer has rested on a row for a
 * moment (or keyboard focus has), stays while the pointer crosses into it, swaps to another row's
 * card once the pointer settles there, and closes a moment after the pointer left both. The
 * controller (`store.ts`) feeds it DOM events with their times and arms one timer for `due`.
 */

export const PEEK_TIMING = {
  /** The pointer rests this long on a row before its card opens. */
  openMs: 700,
  /** Keyboard focus rests this long on a row before its card opens. */
  focusMs: 800,
  /** While a card shows, or right after one closed by itself, the next opens as soon as the pointer settles. */
  warmMs: 150,
  /** How long after a card closed by itself the next one still opens warm. */
  warmForMs: 600,
  /** Grace after the pointer left the row and the card: time to cross the gap between them. */
  closeMs: 220,
  /** Drift (px) that counts as moving on: the rest starts over. */
  slopPx: 6,
} as const;

export type PeekTiming = { readonly [K in keyof typeof PEEK_TIMING]: number };

/** How the card on screen opened: the pointer's rest, keyboard focus's rest, or Ctrl/⌘+I (which moves focus into it). */
export type PeekVia = "pointer" | "focus" | "key";

export interface IntentState {
  /** The row under the pointer: where and since when the pointer rests there. */
  hover: { id: string; x: number; y: number; since: number } | null;
  /** The row with keyboard focus, since when. */
  focus: { id: string; since: number } | null;
  /** The pointer is inside the card. */
  inCard: boolean;
  /** Focus is inside the card. */
  cardFocus: boolean;
  /** The row whose card is on screen. */
  shown: string | null;
  via: PeekVia | null;
  /** When the pointer or focus last left a row or the card: the close grace counts from it. */
  leftAt: number;
  /** When the last card closed by itself: the next opens warm for a moment. */
  closedAt: number | null;
  /** A row whose card the user dismissed: it stays closed until the pointer and focus leave the row. */
  muted: string | null;
  /** A button is down (a drag) or Ctrl / Shift / ⌘ is held (a multi-selection): the pointer opens nothing. */
  blocked: boolean;
}

export type IntentEvent =
  | { type: "enter" | "move"; id: string; at: number; x: number; y: number; blocked: boolean }
  | { type: "leave"; id: string; at: number }
  | { type: "focus" | "blur"; id: string; at: number }
  /** The pointer (`pointer`) or focus (`focus`) entered or left the card. */
  | { type: "card"; at: number; pointer?: boolean; focus?: boolean }
  /** Ctrl / Shift / ⌘ pressed (`true`) or all of them released. */
  | { type: "keys"; at: number; held: boolean }
  /** Ctrl/⌘+I on a row: its card at once, or closed when it shows. */
  | { type: "toggle"; id: string; at: number }
  /** Esc, a scroll under the row, a click or right-click on it, a drag, the window losing focus. */
  | { type: "dismiss"; at: number }
  /** The row left the screen (unmounted). */
  | { type: "gone"; id: string; at: number }
  /** The timer armed for `due` fired. */
  | { type: "tick"; at: number };

export const IDLE_INTENT: IntentState = {
  hover: null,
  focus: null,
  inCard: false,
  cardFocus: false,
  shown: null,
  via: null,
  leftAt: 0,
  closedAt: null,
  muted: null,
  blocked: false,
};

/** What happens next and when: the row `open` gets its card, or (`open` null) the card closes. */
export interface Due {
  at: number;
  open: string | null;
}

/** The next change and its time, or null while nothing is pending. */
export function due(s: IntentState, t: PeekTiming = PEEK_TIMING): Due | null {
  if (s.shown !== null && (s.inCard || s.cardFocus)) return null;
  const hovered = s.hover?.id ?? null;
  // the row under the pointer wins over the focused one; a muted row wants nothing
  const candidate = hovered ?? s.focus?.id ?? null;
  const want = candidate === s.muted ? null : candidate;
  if (want !== null && want === s.shown) return null;
  const byPointer = want !== null && want === hovered;
  if (want !== null && !(byPointer && s.blocked)) {
    const rest = (byPointer ? s.hover?.since : s.focus?.since) ?? 0;
    const warm = s.shown !== null || (s.closedAt !== null && rest - s.closedAt < t.warmForMs);
    return { at: rest + (warm ? t.warmMs : byPointer ? t.openMs : t.focusMs), open: want };
  }
  return s.shown !== null ? { at: s.leftAt + t.closeMs, open: null } : null;
}

/** The card gone; `warm` when it closed by itself (the next one opens quickly), not when the user sent it away. */
function closed(s: IntentState, at: number, warm: boolean): IntentState {
  return { ...s, shown: null, via: null, inCard: false, cardFocus: false, closedAt: warm ? at : null };
}

export function reduce(s: IntentState, e: IntentEvent, t: PeekTiming = PEEK_TIMING): IntentState {
  switch (e.type) {
    case "enter":
    case "move": {
      const h = s.hover;
      const arrived = h === null || h.id !== e.id;
      // a new row, the end of a block (Shift let go), or a drift past the slop: the rest starts over
      const restart = arrived || (s.blocked && !e.blocked) || Math.hypot(e.x - h.x, e.y - h.y) > t.slopPx;
      // another row, or this one entered anew (it was muted from elsewhere: Esc in the card, a scroll), ends a mute
      const muted = s.muted !== null && (s.muted !== e.id ? s.focus?.id !== s.muted : arrived) ? null : s.muted;
      if (!restart && e.blocked === s.blocked && muted === s.muted) return s;
      return { ...s, hover: restart ? { id: e.id, x: e.x, y: e.y, since: e.at } : h, blocked: e.blocked, muted };
    }
    case "leave":
      if (s.hover?.id !== e.id) return s;
      return { ...s, hover: null, blocked: false, leftAt: e.at, muted: s.muted === e.id && s.focus?.id !== e.id ? null : s.muted };
    case "focus":
      if (s.focus?.id === e.id) return s;
      return { ...s, focus: { id: e.id, since: e.at }, muted: s.muted !== null && s.muted !== e.id && s.hover?.id !== s.muted ? null : s.muted };
    case "blur":
      if (s.focus?.id !== e.id) return s;
      return { ...s, focus: null, leftAt: e.at, muted: s.muted === e.id && s.hover?.id !== e.id ? null : s.muted };
    case "card": {
      const inCard = e.pointer ?? s.inCard;
      const cardFocus = e.focus ?? s.cardFocus;
      if (inCard === s.inCard && cardFocus === s.cardFocus) return s;
      const left = (s.inCard && !inCard) || (s.cardFocus && !cardFocus);
      return { ...s, inCard, cardFocus, leftAt: left ? e.at : s.leftAt };
    }
    case "keys":
      if (e.held === s.blocked) return s;
      // let go: the pointer's rest starts now, so a row passed over while selecting doesn't pop open at once
      return { ...s, blocked: e.held, hover: s.hover && !e.held ? { ...s.hover, since: e.at } : s.hover };
    case "toggle":
      if (s.shown === e.id) return { ...closed(s, e.at, false), muted: e.id };
      return { ...s, shown: e.id, via: "key", muted: null, focus: { id: e.id, since: e.at } };
    case "dismiss": {
      const muted = s.hover?.id ?? s.focus?.id ?? s.shown;
      if (s.shown === null && muted === s.muted) return s;
      return { ...closed(s, e.at, false), muted };
    }
    case "gone": {
      if (s.hover?.id !== e.id && s.focus?.id !== e.id && s.muted !== e.id && s.shown !== e.id) return s;
      const next: IntentState = {
        ...s,
        hover: s.hover?.id === e.id ? null : s.hover,
        focus: s.focus?.id === e.id ? null : s.focus,
        muted: s.muted === e.id ? null : s.muted,
      };
      return s.shown === e.id ? closed(next, e.at, false) : next;
    }
    case "tick": {
      const d = due(s, t);
      if (!d || e.at < d.at) return s;
      if (d.open === null) return closed(s, e.at, true);
      return { ...s, shown: d.open, via: d.open === s.hover?.id ? "pointer" : "focus" };
    }
  }
}
