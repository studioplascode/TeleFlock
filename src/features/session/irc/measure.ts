import { type RefObject, useLayoutEffect, useState } from "react";

/**
 * Measuring for the graphs drawn over a canvas (the message board's Graph tab, the agent mesh's):
 * a name's width in a font, the canvas's size and its font.
 */

let measure: CanvasRenderingContext2D | null | undefined;

/** A name's width in `font` (a canvas measures it; an estimate without one). */
export function textWidth(text: string, font: string): number {
  if (measure === undefined) measure = document.createElement("canvas").getContext("2d");
  if (!measure) return text.length * 7.2;
  measure.font = font;
  return measure.measureText(text).width;
}

/** An element's inner size, kept current. */
export function useBoxSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** The element's font family, read once it is on screen; a new value once the web fonts loaded, so names are measured again. */
export function useFontFamily(ref: RefObject<HTMLElement | null>): { family: string; loaded: boolean } | undefined {
  const [font, setFont] = useState<{ family: string; loaded: boolean }>();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const family = getComputedStyle(el).fontFamily;
    setFont({ family, loaded: false });
    let alive = true;
    void document.fonts?.ready.then(() => alive && setFont({ family, loaded: true }));
    return () => {
      alive = false;
    };
  }, [ref]);
  return font;
}
