import type { Rect } from "@/features/browser/input";

/**
 * Region maths of Send what you see: a drag over the page the panel shows (or over the capture in
 * the send sheet) → the rectangle it marks, and between a screenshot's pixels and the CSS pixels of
 * the viewport it pictures. A screenshot has the viewport's size × the device pixel ratio (× the
 * panel's zoom: whatever its pixels per CSS px are, they are read off the two sizes), and what the
 * agent is told is in CSS px of the page, its scroll offset added.
 */

/** A rectangle from its top left corner, in the unit its use says. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Where something is drawn on screen (client px) and the size of what it pictures (in its own unit). */
export interface Shown {
  image: Rect;
  page: Size;
}

/** A drag shorter than this either way (client px) is a click: the whole page. */
export const CLICK_SLOP = 5;
/** The smallest side of a region, in the unit of what is marked (CSS px of a page, pixels of an image). */
export const MIN_SIDE = 8;

/** A click (the whole of it), a region, or a drag too small to mark anything. */
export type Marked = { kind: "all" } | { kind: "region"; box: Box } | { kind: "none" };

/** A grip on a marked region: the sides a drag of it moves (north, east, south, west). */
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** Where a grip sits on its region: a share of the region's width and height. */
export function gripSpot(h: Handle): Point {
  return { x: h.includes("w") ? 0 : h.includes("e") ? 1 : 0.5, y: h.includes("n") ? 0 : h.includes("s") ? 1 : 0.5 };
}

/** The grips a region drawn at `rect` (screen px) shows: its corners, and a side's middle where that side is at least `sideMin` long. */
export function gripsOf(rect: Rect, sideMin: number): Handle[] {
  return HANDLES.filter((h) => {
    const s = gripSpot(h);
    return s.x === 0.5 ? rect.width >= sideMin : s.y === 0.5 ? rect.height >= sideMin : true;
  });
}

/**
 * The grip a press at `p` takes on a region drawn at `rect` (screen px): of the grips it shows, the
 * nearest within `radius` of the press (larger for a finger), else none. Worked out from where the
 * grips are drawn rather than from the element pressed, so a grip is a grip in every engine.
 */
export function gripAt(p: Point, rect: Rect, radius: number, sideMin: number): Handle | null {
  let best: Handle | null = null;
  let bestDist = Infinity;
  for (const h of gripsOf(rect, sideMin)) {
    const s = gripSpot(h);
    const d = Math.hypot(p.x - (rect.left + s.x * rect.width), p.y - (rect.top + s.y * rect.height));
    if (d <= radius && d < bestDist) {
      best = h;
      bestDist = d;
    }
  }
  return best;
}

/** The arrow keys that nudge a region. */
export type Arrow = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** A point on screen (client px) over something `shown` → the point of it there, in its own unit, past its edges too. */
export function pointOn(p: Point, shown: Shown): Point {
  const { image, page } = shown;
  return { x: image.width > 0 ? ((p.x - image.left) * page.width) / image.width : 0, y: image.height > 0 ? ((p.y - image.top) * page.height) / image.height : 0 };
}

/**
 * A drag from `from` to `to` (client px) over something `shown` → the rectangle of it the drag
 * marks, in its own unit: any direction, ends past its edges clamped to them (a letterboxed page
 * starts where its image does), rounded outward. A click is the whole of it; a drag that marks less
 * than [`MIN_SIDE`] either way (a sliver, or only the letterbox) marks nothing.
 */
export function markedBy(from: Point, to: Point, shown: Shown): Marked {
  if (Math.abs(to.x - from.x) < CLICK_SLOP && Math.abs(to.y - from.y) < CLICK_SLOP) return { kind: "all" };
  const { image, page } = shown;
  if (image.width <= 0 || image.height <= 0 || page.width <= 0 || page.height <= 0) return { kind: "none" };
  const a = pointOn(from, shown);
  const b = pointOn(to, shown);
  const x0 = Math.floor(clamp(Math.min(a.x, b.x), 0, page.width));
  const y0 = Math.floor(clamp(Math.min(a.y, b.y), 0, page.height));
  const x1 = Math.ceil(clamp(Math.max(a.x, b.x), 0, page.width));
  const y1 = Math.ceil(clamp(Math.max(a.y, b.y), 0, page.height));
  if (x1 - x0 < MIN_SIDE || y1 - y0 < MIN_SIDE) return { kind: "none" };
  return { kind: "region", box: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } };
}

/** Whether a point is on a region, edges included (one unit for both). */
export function within(p: Point, box: Box): boolean {
  return p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;
}

/** A region moved by `dx`, `dy` (its unit, rounded), whole inside `bounds`: at an edge it stops there. */
export function moveBox(box: Box, dx: number, dy: number, bounds: Size): Box {
  return {
    ...box,
    x: clamp(Math.round(box.x + dx), 0, Math.max(0, bounds.width - box.width)),
    y: clamp(Math.round(box.y + dy), 0, Math.max(0, bounds.height - box.height)),
  };
}

/**
 * A region with the sides its grip `handle` holds moved by `dx`, `dy` (its unit, rounded): inside
 * `bounds`, and a side stops [`MIN_SIDE`] short of the one opposite instead of passing it.
 */
export function resizeBox(box: Box, handle: Handle, dx: number, dy: number, bounds: Size): Box {
  let x0 = box.x;
  let y0 = box.y;
  let x1 = box.x + box.width;
  let y1 = box.y + box.height;
  if (handle.includes("w")) x0 = clamp(Math.round(x0 + dx), 0, Math.max(0, x1 - MIN_SIDE));
  if (handle.includes("e")) x1 = clamp(Math.round(x1 + dx), x0 + MIN_SIDE, bounds.width);
  if (handle.includes("n")) y0 = clamp(Math.round(y0 + dy), 0, Math.max(0, y1 - MIN_SIDE));
  if (handle.includes("s")) y1 = clamp(Math.round(y1 + dy), y0 + MIN_SIDE, bounds.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * An arrow key on a region: it moves by `step` (its unit), or with `resize` its right or bottom side
 * does (Right and Down grow it, Left and Up shrink it); inside `bounds` as a drag would be.
 */
export function nudgeBox(box: Box, key: Arrow, step: number, resize: boolean, bounds: Size): Box {
  const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
  const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
  return resize ? resizeBox(box, dx !== 0 ? "e" : "s", dx, dy, bounds) : moveBox(box, dx, dy, bounds);
}

/**
 * The pixels of a screenshot (`image`) of a viewport (`viewport`, CSS px) that a region of that
 * viewport (CSS px) shows: scaled by the screenshot's own pixels per CSS px on each axis, rounded
 * outward, clamped to the screenshot and never empty.
 */
export function regionPixels(region: Box, viewport: Size, image: Size): Box {
  const sx = viewport.width > 0 ? image.width / viewport.width : 1;
  const sy = viewport.height > 0 ? image.height / viewport.height : 1;
  const x0 = clamp(Math.floor(region.x * sx), 0, Math.max(image.width - 1, 0));
  const y0 = clamp(Math.floor(region.y * sy), 0, Math.max(image.height - 1, 0));
  const x1 = clamp(Math.ceil((region.x + region.width) * sx), x0 + 1, Math.max(image.width, x0 + 1));
  const y1 = clamp(Math.ceil((region.y + region.height) * sy), y0 + 1, Math.max(image.height, y0 + 1));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The CSS px of the viewport (`viewport`) that pixels of its screenshot (`image`) show: the inverse of [`regionPixels`], rounded. */
export function regionCss(pixels: Box, viewport: Size, image: Size): Box {
  const sx = image.width > 0 ? viewport.width / image.width : 1;
  const sy = image.height > 0 ? viewport.height / image.height : 1;
  const x = Math.round(pixels.x * sx);
  const y = Math.round(pixels.y * sy);
  return { x, y, width: Math.max(1, Math.round((pixels.x + pixels.width) * sx) - x), height: Math.max(1, Math.round((pixels.y + pixels.height) * sy) - y) };
}

/** A crop of an image that is already a part (`part`) of a larger one → the same pixels in the larger one. */
export function withinPart(crop: Box, part: Box | null): Box {
  return part ? { x: part.x + crop.x, y: part.y + crop.y, width: crop.width, height: crop.height } : crop;
}

/** An arrow key's step on a region of an image: one CSS px of the page it pictures, ten with Shift, in its pixels (`ratio` per CSS px). */
export function nudgeStep(ratio: number, coarse: boolean): number {
  return Math.max(1, Math.round(ratio * (coarse ? 10 : 1)));
}

/** The region the keyboard starts with (an arrow while nothing is marked): the middle half of the image each way. */
export function middleBox(image: Size): Box {
  const width = Math.max(1, Math.round(image.width / 2));
  const height = Math.max(1, Math.round(image.height / 2));
  return { x: Math.round((image.width - width) / 2), y: Math.round((image.height - height) / 2), width, height };
}

/** The screenshot's pixels per CSS px (its device pixel ratio as captured, zoom included), to two decimals. */
export function pixelRatio(viewport: Size, image: Size): number {
  return viewport.width > 0 ? Math.round((image.width / viewport.width) * 100) / 100 : 1;
}

/** A region of the viewport in page (document) coordinates: where the page was scrolled to, added. */
export function onPage(region: Box, scroll: Point | undefined): Box {
  return scroll ? { ...region, x: region.x + Math.round(scroll.x), y: region.y + Math.round(scroll.y) } : region;
}
