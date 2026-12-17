import { useSyncExternalStore } from "react";

/*
 * Android's text zoom as this page reads it. A WebView takes the system font scale as its text zoom, and Blink
 * multiplies every computed font size, and every line height given as a length, by it; getComputedStyle reports
 * the product. A size read there and written back inline (a mirror of a text box, the copy of a name a morph
 * flies) is zoomed a second time, and text measured on a canvas at the size its CSS gives is narrower than the
 * page draws it. WebKitGTK's text-only zoom reports the size CSS gave, so there the factor is 1 and a copy
 * comes out zoomed once, as it should.
 */

const PROBE_PX = 100;
let probe: HTMLElement | null = null;
let current: number | null = null;
const listeners = new Set<() => void>();
let watcher: ResizeObserver | null = null;

/** A hidden "0" at 100 px, kept in the document: its computed size gives the zoom, its box changes with it. */
function probeEl(): HTMLElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (probe?.isConnected) return probe;
  probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = `position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;white-space:nowrap;line-height:1;font-size:${PROBE_PX}px`;
  probe.textContent = "0";
  document.body.append(probe);
  return probe;
}

/** The factor computed font sizes carry over what CSS gave them: 1 without text zoom (or where the engine leaves it out). */
export function textZoom(): number {
  const el = probeEl();
  if (!el) return 1;
  const px = Number.parseFloat(getComputedStyle(el).fontSize);
  return px > 0 ? px / PROBE_PX : 1;
}

/** A computed font size or line height (`19.5px`, `normal`) as the inline value that renders at it: px over the zoom. */
export function unzoomed(value: string, zoom: number): string {
  if (zoom === 1 || !value.endsWith("px")) return value;
  return `${Math.round((Number.parseFloat(value) / zoom) * 1000) / 1000}px`;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const el = probeEl();
  if (!watcher && el && typeof ResizeObserver !== "undefined") {
    // The system font size changed (Android zooms the page's text again): the probe's "0" changes size.
    watcher = new ResizeObserver(() => {
      const z = textZoom();
      if (z === current) return;
      current = z;
      for (const l of listeners) l();
    });
    watcher.observe(el);
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size > 0) return;
    watcher?.disconnect();
    watcher = null;
    current = null;
  };
}

const snapshot = () => (current ??= textZoom());

/** `textZoom()` for rendering: re-renders when it changes. */
export function useTextZoom(): number {
  return useSyncExternalStore(subscribe, snapshot, () => 1);
}
