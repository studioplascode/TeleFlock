import { isWindowVisible } from "./windowActive";

/*
 * Which elements are near the viewport, without an IntersectionObserver that stays on. While one
 * observes anything, Chromium draws a main-thread frame at every refresh as long as a transform loop
 * runs anywhere on the page (a spinner, a tool's ring), since what moves could change what it
 * observes: 60 frames a second where the compositor needs none. So an observer is made for one look,
 * takes its answers and is gone. It looks when an element comes in, after a scroll or a resize, and
 * every LOOK_MS (a lane that folds moves things without either).
 */

type Told = (near: boolean) => void;

/** How late it can be noticed that something came into view without a scroll or a resize. */
const LOOK_MS = 2000;
/** While something scrolls, a look at most this often. */
const SCROLL_MS = 150;

/** Per root margin, the elements watched and who asks about each. */
const watched = new Map<string, Map<Element, Set<Told>>>();
let next: number | undefined;
let clock: number | undefined;

function look(): void {
  next = undefined;
  for (const [rootMargin, elements] of watched) {
    // The first answer has every element in it.
    const io = new IntersectionObserver(
      (entries) => {
        io.disconnect();
        for (const e of entries) for (const told of elements.get(e.target) ?? []) told(e.isIntersecting);
      },
      { rootMargin },
    );
    for (const el of elements.keys()) io.observe(el);
  }
}

function lookIn(ms: number): void {
  next ??= window.setTimeout(look, ms);
}
const moved = () => lookIn(SCROLL_MS);

function start(): void {
  document.addEventListener("scroll", moved, { capture: true, passive: true });
  window.addEventListener("resize", moved);
  clock = window.setInterval(() => isWindowVisible() && lookIn(0), LOOK_MS);
}

function stop(): void {
  document.removeEventListener("scroll", moved, { capture: true });
  window.removeEventListener("resize", moved);
  window.clearInterval(clock);
  window.clearTimeout(next);
  next = undefined;
}

/**
 * Tells whether `el` is within `rootMargin` of the viewport: soon, then after whatever may have
 * changed it. For what can wait a moment (drawing, reading ahead, polling); what has to know at once
 * needs an observer of its own.
 */
export function watchNear(el: Element, rootMargin: string, told: Told): () => void {
  if (typeof IntersectionObserver === "undefined") {
    told(true);
    return () => {};
  }
  if (watched.size === 0) start();
  const elements = watched.get(rootMargin) ?? new Map<Element, Set<Told>>();
  watched.set(rootMargin, elements);
  const asking = elements.get(el) ?? new Set<Told>();
  elements.set(el, asking);
  asking.add(told);
  lookIn(0);
  return () => {
    asking.delete(told);
    if (asking.size > 0) return;
    elements.delete(el);
    if (elements.size > 0) return;
    watched.delete(rootMargin);
    if (watched.size === 0) stop();
  };
}
