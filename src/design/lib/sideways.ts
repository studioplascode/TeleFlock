import type { MotionValue } from "motion/react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";

/*
 * Sideways swipes (the session pager, swipe rows, cards to throw, back from the edge) and what scrolls sideways under
 * them (code, tables, diffs, formulas, rows of chips and tabs): a pan that starts on such a block is the block's, to its
 * end and past it, and no swipe starts.
 */

/** Which way a finger goes is clear once it has gone this far. */
const CLEAR_PX = 10;
/** The last stretch of a drag, which its speed is taken from. */
const SPEED_MS = 100;

/** A finger that went sideways, as it lifts. */
export interface SideDrag {
  /** How far it went, in px; to the right is positive. */
  offset: number;
  /** How fast it was at the end, in px/s: 0 once it rested. */
  velocity: number;
}

export interface SideDragOptions {
  /** Where the element may go, in px. Absent: wherever the finger goes. */
  bounds?: { left: number; right: number };
  /** The share of a pull past `bounds` that it gives way by. */
  give?: { left: number; right: number };
  /** The finger goes sideways: the element follows it from here. */
  onStart?(): void;
  /** The finger lifted; `null`: the system took it over (its back gesture), and nothing was meant by it. */
  onEnd(drag: SideDrag | null): void;
}

/**
 * Drags an element sideways: call the result with the press that may start it. Once it is clear that the finger goes
 * sideways, `x` follows it; one that goes up or down is a scroll (the element needs `touch-action: pan-y`). Where `x`
 * goes afterwards is `onEnd`'s to say.
 *
 * Not motion's `drag="x"`: it holds the dragged element under the finger on both axes while the page moves, against a
 * place it measured at some earlier refresh, and only ever lets go of x. A scroll that began on a card while another card
 * refreshed left it a line, or all that had been scrolled since, off its place until the page was left. It also measures
 * every such element each time one of them renders.
 */
export function useSideDrag(x: MotionValue<number>, options: SideDragOptions): (press: ReactPointerEvent) => void {
  const live = useRef(options);
  const dragging = useRef<AbortController | null>(null);
  useEffect(() => {
    live.current = options;
  });
  useEffect(() => () => dragging.current?.abort(), []);

  return (press) => {
    if (!press.isPrimary || press.button !== 0) return;
    dragging.current?.abort();
    const over = new AbortController();
    dragging.current = over;
    const { pointerId, clientX: startX, clientY: startY } = press;
    let from: number | undefined;
    let trail = [{ x: startX, at: press.timeStamp }];

    const on = (type: "pointermove" | "pointerup" | "pointercancel", run: (e: PointerEvent) => void) =>
      window.addEventListener(type, (e) => e.pointerId === pointerId && run(e), { capture: true, passive: true, signal: over.signal });
    const end = (drag: SideDrag | null) => {
      over.abort();
      if (from !== undefined) live.current.onEnd(drag);
    };

    on("pointermove", (e) => {
      const dx = e.clientX - startX;
      if (from === undefined) {
        const dy = Math.abs(e.clientY - startY);
        if (Math.max(Math.abs(dx), dy) < CLEAR_PX) return;
        if (dy > Math.abs(dx)) return end(null);
        x.stop();
        from = x.get();
        live.current.onStart?.();
      }
      trail = [...trail.filter((p) => e.timeStamp - p.at <= SPEED_MS), { x: e.clientX, at: e.timeStamp }];
      const { bounds, give } = live.current;
      const to = from + dx;
      const held = bounds ? Math.min(bounds.right, Math.max(bounds.left, to)) : to;
      x.set(held + (to - held) * ((to < held ? give?.left : give?.right) ?? 0));
    });
    on("pointerup", (e) => {
      const first = trail.find((p) => e.timeStamp - p.at <= SPEED_MS);
      const ms = first ? e.timeStamp - first.at : 0;
      end({ offset: e.clientX - startX, velocity: first && ms > 0 ? ((e.clientX - first.x) / ms) * 1000 : 0 });
    });
    on("pointercancel", () => end(null));
  };
}

/**
 * Whether a press may start the sideways swipe of the element that handles it. Not where the browser takes the pan, by
 * its own rule: the nearest scroller has it when `touch-action` allows it from the pressed element up to that scroller.
 * That holds whether or not there is more to scroll to: the browser cancels the pointer once it takes the pan, and the
 * few px the swipe saw by then read as a flick. Nor for a press that React brings from what the element's content opened
 * over the page (a sheet, the image viewer).
 */
export function startsSwipe({ target, currentTarget }: { target: EventTarget | null; currentTarget: Element }): boolean {
  if (!(target instanceof Element) || !currentTarget.contains(target)) return false;
  for (let el: Element | null = target; el && el !== currentTarget; el = el.parentElement) {
    const { touchAction, overflowX } = getComputedStyle(el);
    if (touchAction !== "auto" && !/pan-x|manipulation/.test(touchAction)) return true;
    if (overflowX === "auto" || overflowX === "scroll") return false;
  }
  return true;
}

/** Whether something around `target` is scrolled to the right: a drag to the right brings its start back. */
export function scrolledSideways(target: EventTarget | null): boolean {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) if (el.scrollLeft > 0) return true;
  return false;
}
