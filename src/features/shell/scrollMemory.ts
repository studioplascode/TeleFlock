import { type RefObject, useLayoutEffect } from "react";

/*
 * Where lists were left. A page is drawn anew each time it opens (`ViewStage`), so whatever scrolls on it would start at
 * the top. Coming back shows a list where it was, at the same cards, for as long as the app runs.
 */

/** Where a list was left. */
export interface Place {
  top: number;
  left: number;
  /** The rows in sight then, and how far below the list's top edge each stood. */
  rows: readonly { id: string; y: number }[];
}

const places = new Map<string, Place>();

/** Cards and rows: they stay where they are when others come or go above them. */
const ROW = "[data-agent-key], [data-swipe-row]";
/** A list may take this long to fill up (a page that loads, a host that answers). */
const FILLS_MS = 5_000;

/**
 * The offset that shows `place` again. `rowTop`: how far down the list a row is now, if it is still there. A row that moved
 * on its own (its agent works again) doesn't take the list along: of what the rows ask for, the nearest to where it was.
 */
export function offsetFor(place: Place, rowTop: (id: string) => number | undefined): number {
  let to: number | undefined;
  for (const { id, y } of place.rows) {
    const top = rowTop(id);
    if (top !== undefined && (to === undefined || Math.abs(top - y - place.top) < Math.abs(to - place.top))) to = top - y;
  }
  return to ?? place.top;
}

/** How far down the page an element is laid out, wherever its list is scrolled to and whatever is moving. */
function depth(el: HTMLElement): number {
  let y = 0;
  for (let at: Element | null = el; at instanceof HTMLElement; at = at.offsetParent) y += at.offsetTop;
  return y;
}

function rowsOf(list: HTMLElement): Map<string, HTMLElement> {
  return new Map([...list.querySelectorAll<HTMLElement>(ROW)].map((row) => [row.dataset.agentKey ?? row.dataset.swipeRow ?? "", row]));
}

function placeOf(list: HTMLElement): Place {
  const { scrollTop: top, scrollLeft: left, clientHeight } = list;
  // A list left at its top opens at its top: what is new shows.
  if (top === 0) return { top, left, rows: [] };
  const edge = depth(list) + top;
  const rows = [...rowsOf(list)].map(([id, row]) => ({ id, y: depth(row) - edge, height: row.offsetHeight }));
  return { top, left, rows: rows.filter((r) => r.y + r.height > 0 && r.y < clientHeight) };
}

/** Takes `list` back to `place`, again as it fills up, until something else scrolls it. Returns how to stop, which tells whether it was still on its way. */
function bringBack(list: HTMLElement, place: Place): () => boolean {
  let coming = true;
  let at = list.scrollTop;
  const go = () => {
    // The person did, or a link to a row further down.
    if (Math.abs(list.scrollTop - at) > 1) {
      stop();
      return;
    }
    const rows = rowsOf(list);
    const start = depth(list);
    const to = offsetFor(place, (id) => {
      const row = rows.get(id);
      return row && depth(row) - start;
    });
    list.scrollTo(place.left, to);
    at = list.scrollTop;
    coming = Math.abs(at - to) > 1;
  };
  const sizes = new ResizeObserver(go);
  const watch = () => {
    for (const box of [list, ...list.children]) sizes.observe(box);
  };
  const children = new MutationObserver(watch);
  const late = setTimeout(() => stop(), FILLS_MS);
  const stop = () => {
    clearTimeout(late);
    sizes.disconnect();
    children.disconnect();
    list.style.overflowAnchor = "";
    const was = coming;
    coming = false;
    return was;
  };
  // The browser's own anchoring would be somebody else's scroll.
  list.style.overflowAnchor = "none";
  children.observe(list, { childList: true });
  watch();
  go();
  return stop;
}

/** Remembers where `list` was scrolled to when it goes, and starts there when it is back. `key` names the list. */
export function useScrollMemory(list: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const place = places.get(key);
    const stop = place && (place.top > 0 || place.left > 0) ? bringBack(el, place) : undefined;
    return () => {
      // Left again before it was back there: it keeps the place it was on its way to.
      if (!stop?.()) places.set(key, placeOf(el));
    };
  }, [list, key]);
}
