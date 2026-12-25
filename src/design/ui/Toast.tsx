import { DismissableLayerBranch } from "@radix-ui/react-dismissable-layer";
import { X } from "lucide-react";
import { type CSSProperties, type HTMLAttributes, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useIsMobile } from "../lib/hooks";
import { cn } from "../lib/cn";
import { onPhone } from "../lib/platform";
import { useWindowActive } from "../lib/windowActive";
import { StatusOrb } from "../motion/StatusOrb";
import type { Status } from "../tokens";

export interface ToastInput {
  title: ReactNode;
  description?: ReactNode;
  /** Status tint + orb. needs-you toasts get the sunset glow and stay until dismissed. */
  status?: Status;
  /** One action button, e.g. { label: "Open", onClick }. */
  action?: { label: string; onClick: () => void };
  /** A quieter second button beside it, e.g. Mark done's "Keep 3 as drafts" next to Undo. */
  secondary?: { label: string; onClick: () => void };
  /** ms; default 5000, needs-you default Infinity. */
  duration?: number;
}

interface ToastItem extends ToastInput {
  id: number;
  open: boolean;
}

interface ToastStore {
  toasts: ToastItem[];
  push: (t: ToastInput) => number;
  dismiss: (id: number) => void;
  remove: (id: number) => void;
}

let nextId = 1;

export const useToastStore = create<ToastStore>()((set) => ({
  toasts: [],
  push: (t) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id, open: true }] }));
    return id;
  },
  // closed toasts leave the list once their close animation has played (or, without one, soon), so a phone's queue moves on
  dismiss: (id) => {
    set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, open: false } : t)) }));
    setTimeout(() => useToastStore.getState().remove(id), 400);
  },
  remove: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

/** Show a toast from anywhere (no hook needed). Returns its id for `dismissToast`. */
export function toast(input: ToastInput): number {
  return useToastStore.getState().push(input);
}

export function dismissToast(id: number): void {
  useToastStore.getState().dismiss(id);
}

/**
 * A toast nobody asked for: the app's own news (an update, a tip, what happened meanwhile), as opposed to an answer to
 * something the user just did. On a phone it shows nothing (null): there only an agent that needs the user pops up. So
 * what it says must also be found where it belongs.
 */
export function announce(input: ToastInput): number | null {
  return onPhone() ? null : toast(input);
}

/** How long an action may take before `toastWhile` says it is under way. */
const SAY_AFTER_MS = 300;

/**
 * Says `title` while `work` runs, once it takes longer than a moment: the host may be slow, and an action that shows
 * nothing until the host answered reads as a click that went nowhere. The toast goes when the work ends, whatever came
 * of it (its outcome is the caller's to tell). For actions without a place of their own to show it; a button that
 * spins, or a value shown as changed at once, needs none. Returns `work`.
 */
export function toastWhile<T>(title: ReactNode, work: Promise<T>): Promise<T> {
  let id: number | undefined;
  const timer = setTimeout(() => {
    id = toast({ title, status: "running", duration: Number.POSITIVE_INFINITY });
  }, SAY_AFTER_MS);
  const over = () => {
    clearTimeout(timer);
    if (id !== undefined) dismissToast(id);
  };
  work.then(over, over);
  return work;
}

/** Calls `close` after `ms`; while `held` the time stands still. */
function useCloseTimer(ms: number, held: boolean, close: () => void): void {
  const left = useRef(ms);
  const onTime = useEffectEvent(close);
  useEffect(() => {
    if (held || ms === Number.POSITIVE_INFINITY) return;
    const from = performance.now();
    const timer = setTimeout(onTime, left.current);
    return () => {
      clearTimeout(timer);
      left.current -= performance.now() - from;
    };
  }, [ms, held]);
}

/** Dragged this far, a toast goes; less, and it slides back. */
const SWIPE_PX = 50;

/** Dragging a toast away: down on a phone, to the right on a computer. The drag is drawn by `.tf-toast[data-swipe]` (motion.css). */
function useSwipeAway(down: boolean, away: () => void): Pick<HTMLAttributes<HTMLElement>, "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel" | "onClickCapture"> {
  const from = useRef<{ x: number; y: number } | null>(null);
  /** How far it is dragged; null: not a drag (yet). */
  const by = useRef<number | null>(null);
  const dragged = useRef(false);
  const end = (e: PointerEvent<HTMLElement>, gone: boolean) => {
    if (by.current !== null) e.currentTarget.dataset.swipe = gone ? "end" : "cancel";
    if (by.current !== null && gone) away();
    from.current = by.current = null;
  };
  return {
    onPointerDown: (e) => {
      dragged.current = false;
      if (e.button === 0) from.current = { x: e.clientX, y: e.clientY };
    },
    onPointerMove: (e) => {
      if (!from.current) return;
      const x = e.clientX - from.current.x;
      const y = e.clientY - from.current.y;
      const along = down ? y : x;
      if (by.current === null) {
        // A finger wobbles more than a mouse before it goes anywhere.
        const start = e.pointerType === "touch" ? 10 : 2;
        if (Math.max(Math.abs(x), Math.abs(y)) <= start) return;
        if (along < Math.abs(down ? x : y)) {
          from.current = null;
          return;
        }
        dragged.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      by.current = Math.max(0, along);
      e.currentTarget.dataset.swipe = "move";
      e.currentTarget.style.setProperty("--tf-swipe", down ? `0 ${by.current}px` : `${by.current}px 0`);
    },
    onPointerUp: (e) => end(e, (by.current ?? 0) > SWIPE_PX),
    onPointerCancel: (e) => end(e, false),
    // The drag may end over a button: that was no click on it. (A key's click has no `detail`.)
    onClickCapture: (e: MouseEvent) => {
      if (!dragged.current || e.detail === 0) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

/** Desktop stack: `right-5`, 380 px wide (the list's classes below). */
const DESKTOP_EDGE = 20;
const DESKTOP_WIDTH = 380;

/**
 * The stack sits just above the highest `[data-toast-anchor]` element along the bottom edge that it would
 * otherwise cover. Phones: any anchor in the lower half (tab bar, Flock "+" button, a session's composer
 * dock, Dispatch's composer). Desktop: only anchors under the stack's column (a session's composer and
 * its open question, Dispatch's composer), so the stack stays down in the corner everywhere else; one
 * that starts in the top 30% (a very tall question) is left alone rather than pushing the stack off
 * screen. Re-measured when a toast shows, when an anchor resizes (a composer growing with its text),
 * on resize and on navigation.
 */
function useBottomAnchor(active: boolean, toasts: readonly unknown[], mobile: boolean): number | null {
  const [bottom, setBottom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const measure = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const right = vw - DESKTOP_EDGE;
      const left = right - Math.min(DESKTOP_WIDTH, vw - 2 * DESKTOP_EDGE);
      let top: number | null = null;
      for (const el of document.querySelectorAll<HTMLElement>("[data-toast-anchor]")) {
        resized.observe(el);
        const r = el.getBoundingClientRect();
        // only visible anchors low on the screen count (desktop: only under the stack)
        if (r.height <= 0 || r.top <= vh * (mobile ? 0.5 : 0.3) || (!mobile && (r.right <= left || r.left >= right))) continue;
        top = Math.min(top ?? r.top, r.top);
      }
      setBottom(top === null ? null : vh - top + (mobile ? 8 : 12));
    };
    const resized = new ResizeObserver(() => measure());
    measure();
    // a route change swaps the anchors once the new screen has slid in
    let timer = 0;
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(measure, 380);
    };
    window.addEventListener("resize", measure);
    window.addEventListener("hashchange", later);
    window.addEventListener(ANCHORS_CHANGED, measure);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      clearTimeout(timer);
      resized.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("hashchange", later);
      window.removeEventListener(ANCHORS_CHANGED, measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [active, toasts, mobile]);
  return active ? bottom : null;
}

/** What is open over the page, as far as the toasts make room for it: anything at all, a modal dialog, a bottom sheet. */
interface Overlays {
  any: boolean;
  dialog: boolean;
  sheet: boolean;
}

const lookForOverlays = (): Overlays => ({
  any: document.querySelector(":is([role=dialog],[role=menu],[role=listbox])[data-state=open]:not([data-toasts])") !== null,
  dialog: document.querySelector("[role=dialog][data-state=open]:not([data-toasts],[data-radix-popper-content-wrapper]>*)") !== null,
  sheet: document.querySelector("[data-toasts=top][data-state=open]") !== null,
});

/**
 * What is open over the page while a toast is on screen. Never as `body:has(…)` in the toasts' classes: the browser
 * tests such a rule again on every change anywhere in the page, and restyles all of it (on a board of 46 agents every
 * agent update then took longer than three frames). Overlays are portaled, so they come and go as children of <body>
 * and tell their state in `data-state`.
 */
function useOverlays(active: boolean): Overlays {
  const [overlays, setOverlays] = useState<Overlays>({ any: false, dialog: false, sheet: false });
  useLayoutEffect(() => {
    if (!active) return;
    const look = () => {
      const now = lookForOverlays();
      setOverlays((was) => (was.any === now.any && was.dialog === now.dialog && was.sheet === now.sheet ? was : now));
    };
    look();
    const portals = new MutationObserver(look);
    portals.observe(document.body, { childList: true });
    const states = new MutationObserver(look);
    states.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-state"] });
    return () => {
      portals.disconnect();
      states.disconnect();
    };
  }, [active]);
  return overlays;
}

const ANCHORS_CHANGED = "tf:toast-anchors";

/**
 * A `[data-toast-anchor]` element appeared, moved into place or went away without a resize or a route
 * change (an ask card landing over the composer): toasts on screen re-measure where they sit.
 */
export function toastAnchorsChanged(): void {
  window.dispatchEvent(new Event(ANCHORS_CHANGED));
}

/** One toast. `waiting`: how many more a phone shows after it. `held`: its time stands still. */
function ToastCard({ t, mobile, waiting, held, onClose }: { t: ToastItem; mobile: boolean; waiting: number; held: boolean; onClose: () => void }) {
  const remove = useToastStore((s) => s.remove);
  const loud = t.status === "needs-you";
  useCloseTimer(t.duration ?? (loud ? Number.POSITIVE_INFINITY : 5000), held || !t.open, onClose);
  const swipe = useSwipeAway(mobile, onClose);
  const act = (run: () => void) => () => {
    run();
    onClose();
  };
  const action = t.action && (
    <button
      type="button"
      onClick={act(t.action.onClick)}
      className={cn(
        "relative inline-flex items-center font-extrabold pressable touch-hit focus-ring",
        mobile ? "h-9 max-w-[42%] shrink-0 truncate rounded-md px-3.5 text-[13px]" : "mt-2.5 h-8 rounded-sm px-3 text-xs",
        loud ? "bg-sun text-on-sun" : "bg-tile-4 text-ink hover:bg-tile-5",
      )}
    >
      <span className="truncate">{t.action.label}</span>
    </button>
  );
  // Desktop: beside the action; phones: under the text, the action keeps the thumb's corner.
  const secondary = t.secondary && (
    <button
      type="button"
      onClick={act(t.secondary.onClick)}
      className={cn(
        "relative inline-flex max-w-full items-center font-bold text-ink-2 pressable touch-hit focus-ring hover:text-ink",
        mobile ? "mt-1 h-7 rounded-md px-0 text-[12.5px] underline decoration-ink/30 underline-offset-2" : "mt-2.5 h-8 rounded-sm px-3 text-xs hover:bg-ink/6",
      )}
    >
      <span className="truncate">{t.secondary.label}</span>
    </button>
  );
  return (
    <li
      {...swipe}
      tabIndex={0}
      data-state={t.open ? "open" : "closed"}
      data-status={t.status}
      onAnimationEnd={(e) => {
        if (!t.open && e.target === e.currentTarget) remove(t.id);
      }}
      onKeyDown={(e) => {
        // Escape is the toast's only while the focus is in it; anywhere else it belongs to what is under it.
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      className={cn(
        "tf-toast pointer-events-auto relative flex w-full touch-none gap-3 rounded-xl shadow-[var(--shadow-d3),inset_0_0_0_1px_var(--color-line-2)] outline-none select-none focus-visible:shadow-[var(--shadow-d3),0_0_0_2px_var(--color-accent)]",
        // Phones: opaque instead of a backdrop blur (cheaper to composite over a live screen).
        mobile ? "items-center bg-float/98 py-2.5 pr-2.5 pl-3.5" : "items-start bg-float/94 p-3.5 pr-10 backdrop-blur-xl",
        loud && "shadow-[var(--shadow-d3),0_0_0_1px_color-mix(in_srgb,var(--color-sun-2)_40%,transparent),0_16px_40px_-10px_color-mix(in_srgb,var(--color-sun-2)_50%,transparent)]",
      )}
    >
      {t.status && <StatusOrb status={t.status} size={9} className={mobile ? undefined : "mt-1.5"} label={null} />}
      {waiting > 0 && (
        <span
          className="absolute -top-2 left-3 rounded-full bg-tile-5 px-1.5 py-px text-[10px] leading-none font-extrabold text-ink shadow-[0_0_0_1.5px_var(--color-float)] tabular"
          aria-label={`${waiting} more`}
        >
          +{waiting}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className={cn("font-extrabold text-ink", mobile ? "line-clamp-2 text-[13.5px] leading-snug" : "text-sm")}>{t.title}</div>
        {t.description && <div className={cn("mt-0.5 text-xs text-mute", mobile && "line-clamp-2")}>{t.description}</div>}
        {!mobile && (secondary ? <div className="flex flex-wrap gap-1.5">{action}{secondary}</div> : action)}
        {mobile && secondary}
      </div>
      {mobile && action}
      {(!mobile || !t.action) && (
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onClose}
          className={cn(
            "grid place-items-center rounded-xs text-mute-2 hover:bg-ink/8 hover:text-ink touch-hit focus-ring",
            mobile ? "relative size-8 shrink-0" : "absolute top-2.5 right-2.5 size-6",
          )}
        >
          <X className="size-3.5" />
        </button>
      )}
    </li>
  );
}

/**
 * Toast host; mount once (DesignProvider does). Desktop: bottom-right, above a `[data-toast-anchor]` under
 * the stack and floating bars that publish `--tf-toast-lift`; swipe right.
 * Phone: one compact banner in the thumb zone, just above the tab bar / bottom controls (title and text up to two
 * lines each, action on the right), with a "+N" mark when more are waiting (they show as it goes); at the top
 * edge while a bottom sheet is open (the sheet owns the bottom; its top is only a grab handle and a title).
 * Swipe down to dismiss. F8 moves the focus to the toasts. Their time stands still under the pointer, with the focus in
 * them and while another window is in front.
 *
 * Toasts are no layer of their own: Escape closes the dialog or menu under them, never a toast the focus isn't in, and a
 * press on a toast doesn't count as one outside what is open (`DismissableLayerBranch`).
 *
 * Toasts never cover what the user opened: while a dialog, popover, menu or select is open, they drop from the
 * top layer to just above the dimmed page, so the open surface, its title bar and its actions stay in front and
 * the toasts stay readable and usable beside it. On a computer a modal dialog also sends the stack back down to
 * the corner: the composer it otherwise clears is inert under the scrim, and a centered dialog leaves the corner
 * free. An overlay opts out with `data-toasts`: `top` for the phone's bottom sheet (the banner moves above it,
 * see above), `front` for a frame that fills the screen (behind it toasts would be gone; its controls are in its
 * title row, away from the toasts).
 */
export function Toaster() {
  const toasts = useToastStore((s) => s.toasts);
  const dismiss = useToastStore((s) => s.dismiss);
  const mobile = useIsMobile();
  const any = toasts.length > 0;
  const bottom = useBottomAnchor(any, toasts, mobile);
  const over = useOverlays(any);
  const list = useRef<HTMLOListElement>(null);
  const [touched, setTouched] = useState({ pointer: false, focus: false });
  const active = useWindowActive();
  useEffect(() => {
    if (!any) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F8") list.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      // The last toast went away under the pointer or with the focus in it: nothing tells of either any more.
      setTouched({ pointer: false, focus: false });
    };
  }, [any]);
  // Phones show one toast: the newest open one (else the one closing, so its exit plays); the rest wait.
  const shown = mobile ? (toasts.findLast((t) => t.open) ?? toasts.at(-1)) : undefined;
  const waiting = mobile ? toasts.filter((t) => t.open && t !== shown).length : 0;
  const close = (id: number) => {
    // The focus stays with the toasts instead of falling back to the page's start.
    if (list.current?.contains(document.activeElement)) list.current.focus();
    dismiss(id);
  };
  return (
    <DismissableLayerBranch role="region" aria-label="Notifications (F8)">
      <ol
        ref={list}
        tabIndex={-1}
        aria-live="polite"
        aria-relevant="additions"
        onPointerEnter={() => setTouched((s) => ({ ...s, pointer: true }))}
        onPointerLeave={() => setTouched((s) => ({ ...s, pointer: false }))}
        onFocus={() => setTouched((s) => ({ ...s, focus: true }))}
        onBlur={(e) => {
          const inside = e.currentTarget.contains(e.relatedTarget);
          setTouched((s) => (inside ? s : { ...s, focus: false }));
        }}
        style={bottom !== null ? ({ "--tf-toast-bottom": `${bottom}px` } as CSSProperties) : undefined}
        className={cn(
          "pointer-events-none fixed flex flex-col gap-2 outline-none",
          // Under an open dialog, popover, menu or select (z-overlay is its scrim), unless it opts out (see above).
          over.any ? "z-[calc(var(--z-overlay)+1)]" : "z-toast",
          // Phone: above the bottom controls (--tf-toast-bottom, measured from the screen top so it already clears the
          // safe area), else above the safe-area edge. While a bottom sheet is open it owns the bottom, so the banner
          // moves to the safe-area top edge, in front of the sheet's grab handle and title.
          // Desktop: above a composer under the stack (--tf-toast-bottom) or a floating bar along the bottom edge that
          // publishes --tf-toast-lift (board selection bar), whichever is higher; in the corner under a modal dialog (not
          // a popover, which leaves the page usable).
          mobile
            ? cn("inset-x-2.5 transition-[bottom] duration-200", over.sheet ? "top-[max(8px,env(safe-area-inset-top))] bottom-auto" : "bottom-[var(--tf-toast-bottom,calc(12px+env(safe-area-inset-bottom)))]")
            : cn("right-5 w-[380px] max-w-[calc(100vw-40px)] transition-[bottom] duration-300", over.dialog ? "bottom-5" : "bottom-[max(calc(20px+var(--tf-toast-lift,0px)),var(--tf-toast-bottom,0px))]"),
        )}
      >
        {(mobile ? (shown ? [shown] : []) : toasts).map((t) => (
          <ToastCard key={t.id} t={t} mobile={mobile} waiting={waiting} held={touched.pointer || touched.focus || !active} onClose={() => close(t.id)} />
        ))}
      </ol>
    </DismissableLayerBranch>
  );
}
