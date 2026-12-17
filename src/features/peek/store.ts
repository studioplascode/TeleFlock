import { type FocusEvent, type KeyboardEvent, type PointerEvent, useEffect } from "react";
import { create } from "zustand";
import { useFinePointer, useIsMobile } from "@/design";
import { due, IDLE_INTENT, type IntentEvent, type IntentState, type PeekVia, reduce } from "./intent";

/*
 * The hover card controller: rows report pointer and focus events (`usePeekRow`), the pure intent
 * (`intent.ts`) says what shows when, one timer waits for its next change, and `usePeek` tells the
 * layer (`PeekLayer`) which card to draw beside which row. Desktop only: rows of a touch screen or the
 * phone layout attach nothing.
 */

/** What a hover card shows: a board agent, or one subagent of an agent's session. */
export type PeekTarget = { kind: "agent"; key: string } | { kind: "subagent"; key: string; subId: string };

/** Which side of its row the card opens on: right of the sidebar, left of the inspector rail (Radix flips it when there is no room). */
export type PeekSide = "right" | "left";

/** One id per card: the intent and the summaries key on it. */
export function peekId(t: PeekTarget): string {
  return t.kind === "agent" ? `agent\u0000${t.key}` : `sub\u0000${t.key}\u0000${t.subId}`;
}

interface Row {
  el: HTMLElement;
  target: PeekTarget;
  side: PeekSide;
}

/** The card on screen: what it shows, the row it sits beside, how it opened. */
export interface PeekShown extends Row {
  id: string;
  via: PeekVia;
}

export const usePeek = create<{ shown: PeekShown | null }>(() => ({ shown: null }));

let state: IntentState = IDLE_INTENT;
let timer: number | undefined;
let armedAt: number | null = null;
/** The element and target each row last reported (the card's anchor). */
const rows = new Map<string, Row>();
const clock = () => performance.now();

function dispatch(e: IntentEvent): void {
  let next = reduce(state, e);
  // a tick that changed nothing (it fired a hair early) still has to arm the next one
  if (next === state && e.type !== "tick") return;
  // a card opens only beside a row on screen, and never over an open menu (a context menu, a dropdown)
  if (next.shown !== null && next.shown !== state.shown && (!rows.get(next.shown)?.el.isConnected || document.querySelector('[role="menu"][data-state="open"]'))) {
    next = reduce(next, { type: "dismiss", at: e.at });
  }
  state = next;
  const row = state.shown === null ? undefined : rows.get(state.shown);
  const cur = usePeek.getState().shown;
  if (!row || state.shown === null) {
    if (cur) usePeek.setState({ shown: null });
  } else if (cur?.id !== state.shown || cur.el !== row.el || cur.via !== state.via) {
    usePeek.setState({ shown: { ...row, id: state.shown, via: state.via ?? "pointer" } });
  }
  const d = due(state);
  if (d?.at === armedAt) return;
  window.clearTimeout(timer);
  armedAt = d?.at ?? null;
  if (d) timer = window.setTimeout(() => ((armedAt = null), dispatch({ type: "tick", at: clock() })), Math.max(0, d.at - clock()));
}

/** Closes the card (or cancels the one about to open); the row stays closed until the pointer leaves it. */
export function peekDismiss(): void {
  dispatch({ type: "dismiss", at: clock() });
}

/** The pointer or focus entered (`true`) or left (`false`) the card. */
export function peekCard(change: { pointer?: boolean; focus?: boolean }): void {
  dispatch({ type: "card", at: clock(), ...change });
}

/** The element of the row a card shows beside (or is about to), for its listeners. */
function activeRow(): HTMLElement | undefined {
  const id = state.shown ?? state.hover?.id ?? state.focus?.id;
  return id == null ? undefined : rows.get(id)?.el;
}

/**
 * Page-wide reasons to close: Esc before a card shows (a shown card's Esc is Radix's), a scroll that moves the row
 * (anything around it; not the card's own, nor a transcript streaming elsewhere), the window losing focus; and the
 * modifier keys of a multi-selection. Mounted by the serving layer; returns its cleanup.
 */
export function watchPeekPage(): () => void {
  const keys = (e: globalThis.KeyboardEvent) => {
    if (e.key === "Control" || e.key === "Shift" || e.key === "Meta") dispatch({ type: "keys", at: clock(), held: e.type === "keydown" || e.ctrlKey || e.shiftKey || e.metaKey });
    else if (e.key === "Escape" && e.type === "keydown" && state.shown === null && due(state)) peekDismiss();
  };
  const scroll = (e: Event) => {
    const row = activeRow();
    if (row && e.target instanceof Node && e.target.contains(row)) peekDismiss();
  };
  const away = () => {
    if (!document.hasFocus() || document.visibilityState === "hidden") peekDismiss();
  };
  window.addEventListener("keydown", keys, true);
  window.addEventListener("keyup", keys, true);
  document.addEventListener("scroll", scroll, { capture: true, passive: true });
  window.addEventListener("blur", away);
  document.addEventListener("visibilitychange", away);
  return () => {
    window.removeEventListener("keydown", keys, true);
    window.removeEventListener("keyup", keys, true);
    document.removeEventListener("scroll", scroll, { capture: true });
    window.removeEventListener("blur", away);
    document.removeEventListener("visibilitychange", away);
  };
}

/** Ctrl/⌘+I: on a row it opens or closes its card at once, in the card it closes it. */
export function isPeekShortcut(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): boolean {
  return e.key.toLowerCase() === "i" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
}

/** Props a row spreads onto its element (a button, or a wrapper around one): they compose with its own handlers. */
export interface PeekRowProps {
  onPointerEnter: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave: (e: PointerEvent<HTMLElement>) => void;
  onPointerDown: () => void;
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  onBlur: (e: FocusEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onClickCapture: () => void;
  onContextMenuCapture: () => void;
  "aria-keyshortcuts": string;
}

/**
 * Makes a row open `target`'s hover card on `side`: after the pointer rests on it (`PEEK_TIMING.openMs`), after
 * keyboard focus rests on it (`focusMs`), or at once with Ctrl/⌘+I (again closes it). A click, a right-click or a
 * press on the row sends the card away. Undefined on touch screens and the phone layout: no hover there.
 */
export function usePeekRow(target: PeekTarget, side: PeekSide): PeekRowProps | undefined {
  const fine = useFinePointer();
  const mobile = useIsMobile();
  const id = peekId(target);
  useEffect(
    () => () => {
      dispatch({ type: "gone", id, at: clock() });
      rows.delete(id);
    },
    [id],
  );
  if (!fine || mobile) return undefined;
  const pointer = (type: "enter" | "move") => (e: PointerEvent<HTMLElement>) => {
    if (e.pointerType !== "mouse") return;
    rows.set(id, { el: e.currentTarget, target, side });
    dispatch({ type, id, at: clock(), x: e.clientX, y: e.clientY, blocked: e.buttons !== 0 || e.ctrlKey || e.shiftKey || e.metaKey });
  };
  return {
    onPointerEnter: pointer("enter"),
    onPointerMove: pointer("move"),
    onPointerLeave: (e) => {
      if (e.pointerType === "mouse") dispatch({ type: "leave", id, at: clock() });
    },
    onPointerDown: peekDismiss,
    onFocus: (e) => {
      // keyboard focus only: a click focuses the row too, and the click itself sends the card away
      if (!(e.target instanceof HTMLElement) || !e.target.matches(":focus-visible")) return;
      rows.set(id, { el: e.currentTarget, target, side });
      dispatch({ type: "focus", id, at: clock() });
    },
    onBlur: (e) => {
      // focus moving inside the row (a wrapper's button) is not leaving it
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
      dispatch({ type: "blur", id, at: clock() });
    },
    onKeyDown: (e) => {
      if (!isPeekShortcut(e)) return;
      e.preventDefault();
      rows.set(id, { el: e.currentTarget, target, side });
      dispatch({ type: "toggle", id, at: clock() });
    },
    onClickCapture: peekDismiss,
    onContextMenuCapture: peekDismiss,
    "aria-keyshortcuts": "Control+I Meta+I",
  };
}
