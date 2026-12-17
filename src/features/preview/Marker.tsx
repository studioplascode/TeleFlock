import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/design";
import { containRect } from "@/features/browser/input";
import { type Box, CLICK_SLOP, gripAt, gripSpot, gripsOf, type Handle, markedBy, middleBox, moveBox, nudgeBox, nudgeStep, type Point, pointOn, resizeBox, type Size, within } from "./region";

export interface MarkerProps {
  /** The image (a `data:` URL) and its pixel size. */
  src: string;
  image: Size;
  /** Image pixels per CSS px of the page it pictures: the size label and the arrows' steps are in CSS px. */
  ratio: number;
  /** The marked region (image px); null: none. */
  value: Box | null;
  /** The user drew, moved, resized, nudged or cleared the region (image px). */
  onChange(box: Box | null): void;
  /** A click while nothing is marked (the capture's freeze takes the whole page). */
  onPick?(): void;
  /** Enter, or a double click on the region: take what is marked. */
  onConfirm?(): void;
  /** Dim the whole image while nothing is marked (the capture's freeze). */
  dimIdle?: boolean;
  /** Room around the image (px) for the grips of a region at its edge (the sheet's crop). */
  inset?: number;
  /** Take the keyboard on mount: the arrows, Enter. */
  autoFocus?: boolean;
  /** Alt text of the image. */
  label: string;
  className?: string;
  children?: ReactNode;
}

/** A press in progress, in px of the marker's box: drawing a region, moving it, or dragging one of its grips. */
type Drag =
  | { kind: "draw"; pointer: number; from: Point; to: Point }
  | { kind: "move"; pointer: number; from: Point; to: Point; origin: Box }
  | { kind: "resize"; pointer: number; from: Point; to: Point; origin: Box; handle: Handle };

/** Each grip's cursor. */
const CURSOR: Record<Handle, string> = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize" };

/** A side shorter than this (px on screen) shows only its corners' grips: its middle one would crowd them. */
const EDGE_GRIP_MIN = 56;
/** How far from a grip's middle a press still takes it (px): a finger gets a 44 px target, a mouse or pen 28 px. */
const GRIP_REACH = { touch: 22, fine: 14 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * An image fitted into its box, letterboxed, on which the user marks a region: a drag draws it (the
 * outside dims, the region gets the accent edge and its size in CSS px), a drag inside moves it, its
 * eight grips resize it; the arrows move it (Shift: ten CSS px, Alt: its right or bottom side), Delete
 * clears it, Enter or a double click on it takes it; a click outside clears it, a click with nothing
 * marked picks the whole image. Mouse, pen and touch alike (larger grips for a finger). Shared by
 * the capture's freeze over the page and the send sheet's crop.
 */
export function Marker({ src, image, ratio, value, onChange, onPick, onConfirm, dimIdle = false, inset = 0, autoFocus = false, label, className, children }: MarkerProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Size>({ width: 0, height: 0 });
  const [drag, setDrag] = useState<Drag | null>(null);
  /** What a press would do where the mouse rests: its cursor. */
  const [hover, setHover] = useState("crosshair");

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (autoFocus) boxRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // Where the image is drawn in the box (box px), and the pixels of the image per box px.
  const fit = containRect({ left: inset, top: inset, width: Math.max(0, box.width - 2 * inset), height: Math.max(0, box.height - 2 * inset) }, image.width, image.height);
  const scale = image.width > 0 && fit.width > 0 ? fit.width / image.width : 1;
  const shown = { image: fit, page: image };

  /** The region a press gives so far (a draw within a click's slop marks nothing yet). */
  const dragged = (d: Drag): Box | null => {
    if (d.kind === "draw") {
      const m = markedBy(d.from, d.to, shown);
      return m.kind === "region" ? m.box : null;
    }
    const dx = (d.to.x - d.from.x) / scale;
    const dy = (d.to.y - d.from.y) / scale;
    return d.kind === "move" ? moveBox(d.origin, dx, dy, image) : resizeBox(d.origin, d.handle, dx, dy, image);
  };
  const drawing = drag?.kind === "draw" && (Math.abs(drag.to.x - drag.from.x) >= CLICK_SLOP || Math.abs(drag.to.y - drag.from.y) >= CLICK_SLOP);
  // What shows: the press in progress (a draw once it left a click's slop), else the marked region.
  const shownBox = drag && (drag.kind !== "draw" || drawing) ? dragged(drag) : value;
  /** A region (image px) where it is drawn in the box. */
  const onBox = (b: Box) => ({ left: fit.left + b.x * scale, top: fit.top + b.y * scale, width: b.width * scale, height: b.height * scale });
  /** What a press at `p` does: take a grip of the marked region, move it, or draw a new one. */
  const pressAt = (p: Point, pointerType: string): Handle | "move" | "draw" => {
    if (!value) return "draw";
    const grip = gripAt(p, onBox(value), pointerType === "touch" ? GRIP_REACH.touch : GRIP_REACH.fine, EDGE_GRIP_MIN);
    return grip ?? (within(pointOn(p, shown), value) ? "move" : "draw");
  };

  /** A pointer's place in the box. */
  const at = (e: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>): Point => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag || e.button !== 0) return;
    e.preventDefault();
    // The arrows and Enter work after a press too; the keyboard's ring shows only once they are used.
    e.currentTarget.focus({ preventScroll: true, focusVisible: false });
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = at(e);
    const what = pressAt(p, e.pointerType);
    if (what === "draw" || !value) setDrag({ kind: "draw", pointer: e.pointerId, from: p, to: p });
    else if (what === "move") setDrag({ kind: "move", pointer: e.pointerId, from: p, to: p, origin: value });
    else setDrag({ kind: "resize", pointer: e.pointerId, from: p, to: p, origin: value, handle: what });
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag?.pointer === e.pointerId) setDrag({ ...drag, to: at(e) });
    else if (!drag && e.pointerType === "mouse") {
      const what = pressAt(at(e), e.pointerType);
      setHover(what === "draw" ? "crosshair" : what === "move" ? "move" : CURSOR[what]);
    }
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag?.pointer !== e.pointerId) return;
    const d = { ...drag, to: at(e) };
    setDrag(null);
    if (d.kind === "draw") {
      const m = markedBy(d.from, d.to, shown);
      if (m.kind === "region") onChange(m.box);
      else if (m.kind === "all" && value) onChange(null);
      else if (m.kind === "all") onPick?.();
      return;
    }
    const b = dragged(d);
    if (b && (b.x !== d.origin.x || b.y !== d.origin.y || b.width !== d.origin.width || b.height !== d.origin.height)) onChange(b);
  };
  const key = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // The keys of a control inside (the freeze's buttons) are that control's.
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (k === "ArrowLeft" || k === "ArrowRight" || k === "ArrowUp" || k === "ArrowDown") {
      e.preventDefault();
      // With nothing marked, the first arrow marks the middle of the image; the next ones move it.
      onChange(value ? nudgeBox(value, k, nudgeStep(ratio, e.shiftKey), e.altKey, image) : middleBox(image));
    } else if (value && (k === "Delete" || k === "Backspace")) {
      e.preventDefault();
      onChange(null);
    } else if (k === "Enter" && onConfirm) {
      e.preventDefault();
      onConfirm();
    }
  };
  const double = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (value && onConfirm && within(pointOn(at(e), shown), value)) onConfirm();
  };

  const sel = shownBox ? onBox(shownBox) : null;
  const css = shownBox ? { width: Math.round(shownBox.width / ratio), height: Math.round(shownBox.height / ratio) } : null;
  // The size label sits under the region, or inside its bottom edge where there is no room below.
  const labelBelow = sel ? sel.top + sel.height + 30 <= box.height : true;
  const keys = shownBox ? "Drag inside to move it, its grips resize it; arrows move it, Alt with arrows resizes it, Delete clears it." : "Drag to mark a part, or press an arrow key to mark its middle.";

  return (
    <div
      ref={boxRef}
      role="group"
      tabIndex={0}
      aria-label={`${label}${css ? `, ${css.width} × ${css.height} marked` : ""}. ${keys}`}
      // A finger's drag here crops: it never drags the bottom sheet it sits in.
      data-no-sheet-drag=""
      className={cn("relative size-full touch-none overflow-hidden outline-none select-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-accent)]", className)}
      style={{ cursor: drag?.kind === "resize" ? CURSOR[drag.handle] : drag?.kind === "move" ? "move" : drag ? "crosshair" : hover }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={() => setDrag(null)}
      // A press the window lost (another window took the mouse) ends without a pointerup.
      onLostPointerCapture={(e) => {
        if (drag?.pointer === e.pointerId) setDrag(null);
      }}
      onKeyDown={key}
      onDoubleClick={double}
    >
      {fit.width > 0 && (
        <img src={src} alt={label} draggable={false} className="pointer-events-none absolute max-w-none" style={{ left: fit.left, top: fit.top, width: fit.width, height: fit.height }} />
      )}
      {sel ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute rounded-[3px] shadow-[0_0_0_9999px_rgb(5_4_12/0.55),inset_0_0_0_2px_var(--color-accent)]"
            style={{ left: sel.left, top: sel.top, width: sel.width, height: sel.height }}
          />
          {/* Drawn only: a press finds its grip by where it lands (`gripAt`), with a larger reach for a finger. */}
          {drag?.kind !== "draw" &&
            gripsOf(sel, EDGE_GRIP_MIN).map((h) => {
              const s = gripSpot(h);
              return (
                <span
                  key={h}
                  data-grip={h}
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 bg-white shadow-[0_0_0_2px_var(--color-accent),0_1px_4px_rgb(0_0_0/0.5)]",
                    s.x !== 0.5 && s.y !== 0.5 ? "size-[11px] rounded-full pointer-coarse:size-3" : s.x === 0.5 ? "h-1.5 w-[18px] rounded-full" : "h-[18px] w-1.5 rounded-full",
                  )}
                  style={{ left: sel.left + s.x * sel.width, top: sel.top + s.y * sel.height }}
                />
              );
            })}
          {css && (
            <span
              className="pointer-events-none absolute rounded-full bg-[rgb(11_11_16/0.86)] px-2 py-0.5 font-mono text-[11px] font-bold text-white tabular-nums shadow-d2"
              style={{ left: clamp(sel.left, 4, Math.max(4, box.width - 96)), top: labelBelow ? sel.top + sel.height + 10 : sel.top + sel.height - 28 }}
            >
              {css.width} × {css.height}
            </span>
          )}
        </>
      ) : (
        dimIdle && <div aria-hidden className="pointer-events-none absolute bg-[rgb(5_4_12/0.32)]" style={{ left: fit.left, top: fit.top, width: fit.width, height: fit.height }} />
      )}
      {children}
    </div>
  );
}
