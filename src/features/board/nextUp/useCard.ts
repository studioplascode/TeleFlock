import { type FocusEvent, type MouseEvent, type PointerEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useInView, useWindowActive } from "@/design";
import { isTyping } from "@/features/inbox/AnswerParts";
import { haptic } from "@/features/shell/haptics";
import type { Entry } from "./entries";
import { frontOf, isNew, type Side, sideFor } from "./passOver";
import { letGo, turnTo, useNextUpMarks } from "./store";
import { type NextUp, useNextUp } from "./useNextUp";

/** What came up under the hand takes no click for this long: a double click never presses the next entry's button. */
const SETTLE_MS = 350;
/** A press and the focus it brings are no further apart. */
const PRESS_MS = 1000;
/** A finger leaves the card as it lifts: it counts as on it for this much longer. */
const FINGER_MS = 8000;
/** A pressed button goes dark while its work is on its way and loses the focus: for this long it is still the card's. */
const WORK_MS = 5000;

/** An entry after its agent's latest turn. */
const turnOf = (e: Entry) => `${e.key} ${e.agent.turns}`;

/** The card on the board: what its sides hold, the one that shows, and whether a hand is on it. */
export interface CardState extends NextUp {
  side: Side;
  /** Where the side that shows came from: 1 the right, -1 the left, 0 it has shown since the board opened. */
  from: 1 | -1 | 0;
  /** The entry on top. */
  front?: Entry;
  /** On screen, in the window in front: the card may ask the hosts. */
  watched: boolean;
  /** The keyboard is in the card, in a field or on a button, or in a menu it opened. */
  typing: boolean;
  /** A button's work is on its way. */
  busy: boolean;
  /** The user turns the card; `from`: where the side comes in, when a finger brought it. */
  turn(to: Side, from?: 1 | -1): void;
  /** The user picks the entry on top. */
  pick(key: string): void;
  /** Does a button's work. */
  run(task: () => Promise<unknown>): void;
  root: RefObject<HTMLElement | null>;
  panel: RefObject<HTMLDivElement | null>;
  /** For the root. */
  hand: {
    onPointerEnter(): void;
    onPointerLeave(e: PointerEvent): void;
    onPointerDownCapture(): void;
    onFocus(e: FocusEvent<HTMLElement>): void;
    onBlur(e: FocusEvent<HTMLElement>): void;
  };
  /** For the panel. */
  onClickCapture(e: MouseEvent): void;
}

/**
 * The card turns by itself when `sideFor` says so, and another entry comes to the top when it goes first, but never under
 * a hand: while the pointer or the keyboard is in the card, a menu it opened is open, or a button's work is on its way. The
 * user's own turns and picks take effect at once.
 */
export function useCard(): CardState {
  const next = useNextUp();
  const { entries } = next;
  const marks = useNextUpMarks();
  const root = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const [pointer, setPointer] = useState(false);
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState(false);
  const held = pointer || typing || busy;

  const [side, setSide] = useState<Side>(() => sideFor(entries, marks, "next"));
  const [from, setFrom] = useState<CardState["from"]>(0);
  const [picked, setPicked] = useState<{ key: string; among: ReadonlySet<string> } | null>(null);
  const show = (to: Side, from: 1 | -1 = to === "hours" ? 1 : -1) => {
    setSide(to);
    setFrom(from);
    setPicked(null);
  };
  const wanted = sideFor(entries, marks, side);
  if (!held && wanted !== side) show(wanted);
  // The picked one stays on top until another agent is ready.
  if (!held && picked && entries.some((e) => !picked.among.has(turnOf(e)))) setPicked(null);

  const [drawn, setDrawn] = useState<string | null>(null);
  const front = frontOf(entries, { picked: picked?.key ?? null, drawn, held });
  if ((front?.key ?? null) !== drawn) setDrawn(front?.key ?? null);

  // Next up stays because the user turned to it until something new comes, or its last entry goes.
  const news = entries.some((e) => e.sure && isNew(e, marks));
  const count = useRef(entries.length);
  useEffect(() => {
    const ranOut = count.current > 0 && entries.length === 0;
    count.current = entries.length;
    if (marks.kept && (news || ranOut)) letGo();
  }, [marks.kept, news, entries.length]);

  const pressedAt = useRef(-PRESS_MS);
  const changedAt = useRef(0);
  const shown = `${side} ${front?.key} ${front?.left}`;
  useLayoutEffect(() => {
    changedAt.current = performance.now();
  }, [shown]);

  // The keyboard goes back to the button whose work is done, or on in the panel when it went with its entry: never to the
  // page's start.
  const inside = useRef(false);
  const dark = useRef<{ button: HTMLButtonElement; at: number } | null>(null);
  useLayoutEffect(() => {
    if (busy || document.activeElement !== document.body) return;
    const lost = dark.current && performance.now() - dark.current.at < WORK_MS ? dark.current.button : null;
    if (lost?.isConnected && !lost.disabled) lost.focus({ preventScroll: true });
    else if (lost || inside.current) panel.current?.focus({ preventScroll: true });
  }, [shown, busy]);

  const leaving = useRef(0);
  const lifted = useRef(0);
  useEffect(
    () => () => {
      clearTimeout(leaving.current);
      clearTimeout(lifted.current);
    },
    [],
  );

  const onScreen = useInView(root, "0px");
  const active = useWindowActive();
  return {
    ...next,
    side,
    from,
    front,
    watched: onScreen && active,
    typing,
    busy,
    turn: (to, from) => {
      if (to === side) return;
      haptic("select");
      show(to, from);
      // What waits on an offline host was counted on the card: its host's return is no news either.
      turnTo(to, [...entries, ...next.away]);
    },
    pick: (key) => setPicked({ key, among: new Set(entries.map(turnOf)) }),
    run: (task) => {
      setBusy(true);
      void task().finally(() => {
        if (dark.current) dark.current.at = performance.now();
        setBusy(false);
      });
    },
    root,
    panel,
    hand: {
      onPointerEnter: () => {
        clearTimeout(lifted.current);
        setPointer(true);
      },
      onPointerLeave: (e) => {
        if (e.pointerType === "touch") lifted.current = window.setTimeout(() => setPointer(false), FINGER_MS);
        else setPointer(false);
      },
      onPointerDownCapture: () => {
        pressedAt.current = performance.now();
      },
      onFocus: (e) => {
        clearTimeout(leaving.current);
        inside.current = true;
        // A click leaves the focus on what it pressed, maybe for hours: no hand is on the card for that, but in a field or a
        // menu it opened. (`:focus-visible` alone doesn't tell: Radix focuses a pressed tab itself.)
        const pressed = performance.now() - pressedAt.current < PRESS_MS;
        setTyping(!e.currentTarget.contains(e.target) || isTyping(e.target) || (!pressed && e.target.matches(":focus-visible")));
      },
      onBlur: (e) => {
        const card = e.currentTarget;
        const left = e.target;
        dark.current = left instanceof HTMLButtonElement && left.disabled ? { button: left, at: performance.now() } : null;
        // Asked once the focus is where it goes. When another window comes to the front it stays: the field is still the active one.
        leaving.current = window.setTimeout(() => {
          if (card.contains(document.activeElement)) return;
          inside.current = false;
          setTyping(false);
        }, 0);
      },
    },
    onClickCapture: (e) => {
      if (performance.now() - changedAt.current >= SETTLE_MS) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
