import { type RefObject, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { PHONE_LAYOUT, PHONE_SIDEWAYS } from "../tokens";
import { FIT_START, type FitState, fitStep } from "./fit";
import { watchNear } from "./inView";

/** One MediaQueryList per query: `matchMedia` is a native call worth avoiding on every snapshot read. */
const queries = new Map<string, MediaQueryList>();

function mediaQuery(query: string): MediaQueryList {
  let mql = queries.get(query);
  if (!mql) {
    mql = window.matchMedia(query);
    queries.set(query, mql);
  }
  return mql;
}

/** Live `window.matchMedia(query).matches`. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mql = mediaQuery(query);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    () => mediaQuery(query).matches,
    () => false,
  );
}

/** Phone layout (`PHONE_LAYOUT`). Use for layout decisions; use `useFinePointer` for hover/tilt affordances. */
export function useIsMobile(): boolean {
  return useMediaQuery(PHONE_LAYOUT);
}

/** A phone turned sideways (`PHONE_SIDEWAYS`), for what stands elsewhere then; what only leaves has `sideways:`. */
export function useSideways(): boolean {
  return useMediaQuery(PHONE_SIDEWAYS);
}

/**
 * Listens on the window while the component is mounted and `on`; `handler` is always the newest render's. The listener
 * is this component's own function, never `handler` itself: the React Compiler moves a handler that uses nothing of its
 * component out of it, so a page leaving and the page coming in would add one and the same function. The browser takes
 * that as a duplicate, and the page that leaves removes the only listener there is.
 */
export function useWindowEvent<K extends keyof WindowEventMap>(type: K, handler: (e: WindowEventMap[K]) => void, { on = true, capture = false }: { on?: boolean; capture?: boolean } = {}): void {
  const onEvent = useEffectEvent(handler);
  useEffect(() => {
    if (!on) return;
    const listener = (e: WindowEventMap[K]) => onEvent(e);
    window.addEventListener(type, listener, capture);
    return () => window.removeEventListener(type, listener, capture);
  }, [type, on, capture]);
}

/** Mouse/trackpad-class pointer with hover (desktop). False on touch devices. */
export function useFinePointer(): boolean {
  return useMediaQuery("(hover: hover) and (pointer: fine)");
}

/** Whether the element is (nearly) on screen. Used to pause canvas/rAF work for off-screen rows. */
export function useInView(ref: RefObject<Element | null>, rootMargin = "64px"): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (el) return watchNear(el, rootMargin, setInView);
  }, [ref, rootMargin]);
  return inView;
}

/**
 * Whether the element is at least `px` wide (ResizeObserver; re-renders only when the answer
 * flips). For layout decisions that must also unmount work, where a CSS container query can't.
 */
export function useMinWidth(ref: RefObject<Element | null>, px: number): boolean {
  const [wide, setWide] = useState(true);
  // Layout effect + an immediate measurement: a narrow mount (e.g. beside an open split) must not paint the
  // wide layout for a frame before the observer's first callback.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // content-box width, matching ResizeObserver's contentRect (and unaffected by enter-animation transforms)
    const cs = getComputedStyle(el);
    setWide(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) >= px);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setWide(entry.contentRect.width >= px);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, px]);
  return wide;
}

/** The room a row has and the width its content takes now (px). */
export type FitMeasure = (el: HTMLElement) => { room: number; need: number };

/** A row as wide as its container that clips or scrolls what doesn't fit: its box is the room, its scroll width the need. */
const ownWidth: FitMeasure = (el) => ({ room: el.clientWidth, need: el.scrollWidth });

/**
 * How wide `text`'s first `chars` characters are drawn, with two of them more for an ellipsis: the least of a
 * truncated label that still reads. A range measures them as drawn, under an ellipsis too.
 */
export function readableWidth(text: Text, chars: number): number {
  const cut = Math.min(chars, text.length);
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, cut);
  return range.getBoundingClientRect().width * (1 + 2 / Math.max(1, cut));
}

/**
 * A truncating text that is no use cut to less than its first `chars` characters (a branch cut to "f"): step 1 of
 * `useStepFit(ref, 1, readableText(chars))` once its box is narrower than that, and narrower than the whole text.
 * Hide it there with `invisible`, which keeps its box: nothing around it moves, so the step holds.
 */
export function readableText(chars: number): FitMeasure {
  return (el) => {
    const text = el.firstChild;
    return { room: el.clientWidth, need: text instanceof Text ? Math.min(el.scrollWidth, readableWidth(text, chars)) : 0 };
  };
}

/**
 * The step a row has to take back to fit (`fitStep`): 0 shows everything, `last` the least. Measured
 * after every render, re-rendered before the frame paints, and whenever the row or anything in it
 * changes size (Android's text zoom and a web font arriving resize the text, not the box), fitted in
 * the next frame. `content`, for a row whose parts or words change: what it holds. Other content fits
 * afresh from step 0, since the widths it stepped back at were another content's (a part that became
 * shorter while it was gone would otherwise stay gone). So does a web font that arrives (fonts swap in):
 * the widths before it were the fallback's.
 */
export function useStepFit(ref: RefObject<HTMLElement | null>, last: number, measure: FitMeasure = ownWidth, content?: string): number {
  const [state, setState] = useState<FitState>(FIT_START);
  const [held, setHeld] = useState(content);
  if (held !== content) {
    setHeld(content);
    setState(FIT_START);
  }
  const how = useRef(measure);
  const observer = useRef<ResizeObserver | null>(null);
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { room, need } = how.current(el);
    setState((s) => fitStep(s, room, need, last));
  }, [ref, last]);
  useLayoutEffect(() => {
    how.current = measure;
    update();
    // what this render put in the row is watched too
    const el = ref.current;
    if (el && observer.current) for (const node of [el, ...el.querySelectorAll("*")]) observer.current.observe(node);
  });
  useEffect(() => {
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    if (!fonts) return;
    const refit = () => setState(FIT_START);
    fonts.addEventListener("loadingdone", refit);
    return () => fonts.removeEventListener("loadingdone", refit);
  }, []);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    // In the next frame, before it paints: a step taken inside the observer's callback resizes what it watches, whose
    // notifications the browser then holds to the frame after ("ResizeObserver loop completed with undelivered notifications").
    let frame = 0;
    const ro = new ResizeObserver(() => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        flushSync(update);
      });
    });
    observer.current = ro;
    const el = ref.current;
    if (el) for (const node of [el, ...el.querySelectorAll("*")]) ro.observe(node);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      observer.current = null;
    };
  }, [ref, update]);
  return Math.min(state.step, last);
}

/**
 * False on mount; true once `afterMs` have passed and the main thread is idle. The flip renders
 * in a transition (time-sliced), so a heavy subtree gated on it mounts after an enter animation
 * instead of stalling it. Pass 0 under reduced motion.
 */
export function useIdleReady(afterMs: number): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let idle = 0;
    const flip = () => startTransition(() => setReady(true));
    const timer = window.setTimeout(() => {
      if (typeof requestIdleCallback === "function") idle = requestIdleCallback(flip, { timeout: 200 });
      else flip();
    }, afterMs);
    return () => {
      clearTimeout(timer);
      if (idle) cancelIdleCallback(idle);
    };
  }, [afterMs]);
  return ready;
}
