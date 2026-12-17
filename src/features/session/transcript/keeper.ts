/*
 * The transcript's scroll keeper (`TranscriptLog`): what the reader looks at stays where it is on
 * screen while rows change size, however and wherever they do (live cards above, older pages coming
 * in, images, folds, Markdown rendering late). It is the list's only scroll correction: the browser's
 * own scroll anchoring is off for the list (`overflow-anchor: none`; Chromium has it, WebKit does not,
 * and both correcting the same change scrolled it twice) and the virtualiser corrects nothing itself.
 *
 * It holds probes: every rendered row, and when a row crosses the view's top edge the first block
 * inside it below that edge, each with where it sits in the list's content. A row sits where the
 * virtualiser puts it once it has measured the rows above it: the first rendered row's place, then
 * each one a gap below the one before, whole pixels (`layout`), so a row's content changing moves
 * the rows below it at once, not a frame later when the virtualiser has measured it. Content
 * positions don't change when the list scrolls, only when something above them changes size, so a
 * probe's move is a layout change and never the reader's scroll. After every change (a row measured,
 * a render, the content resized, a scroll event, the glide) it scrolls by what the probes moved, in
 * the same frame, before the browser paints:
 * - reading (scrolled up): by the move of what the reader's eye is on, so it stays put: the first row
 *   whose top is in the view's upper half (on whole pixels, it holds exactly), else the block at the
 *   view's top in the row that fills it;
 * - following the bottom: by the largest move on screen, so nothing on screen moves down: what grew
 *   pushes the rows above it up, what shrank pulls the rows below it up.
 * Which probes those are it works out from where they sat when it last looked, for the view as it is
 * now: when the reader scrolled meanwhile (a wheel step in the frame a live row changed), what they
 * look at is what they scrolled to, where the frame they saw had it, moved by their scroll.
 * It writes the exact position and reads back what the browser kept: WebKit keeps whole pixels and
 * drops the fraction (WebCore's `Element::setScrollTop` takes an int, on every platform), Chromium
 * rounds to its device pixels (whole CSS pixels at a device pixel ratio of 1). Where the browser
 * dropped more than half a pixel it writes the nearest whole pixel instead, and what was left out
 * carries into the next correction, so what the reader looks at stays within half a scroll step of
 * where they left it and never drifts. Until they scroll: what they see then is the reference, and a
 * fraction owed from before is dropped. And it holds the content at least as tall as the bottom of
 * the view (`min-height`): rows shrinking under the view leave room there instead of the browser
 * pulling the view up to the new end.
 */

/**
 * How far to scroll (px) for the probes `was` (where they sat when the keeper last looked, in list
 * order) that sit at `now` (null: gone), with the view at `top`, `height` tall. Reading: by the move
 * of the first row whose top was in the view's upper half, else of the block (`block`: the view is
 * where the keeper looked for it), else of the first row that was on screen. Following the bottom:
 * by the largest move of the rows that were on screen.
 */
export function correction<P>(was: readonly Placed<P>[], now: readonly (number | null)[], top: number, height: number, following: boolean, block: boolean): number {
  let lead = -1;
  let inside = -1;
  let first = -1;
  let largest = Number.NEGATIVE_INFINITY;
  was.forEach((p, i) => {
    if (now[i] === null) return;
    if (p.h === undefined) {
      if (block) inside = i;
      return;
    }
    if (p.y + p.h <= top || p.y >= top + height) return;
    largest = Math.max(largest, (now[i] as number) - p.y);
    if (first < 0) first = i;
    if (lead < 0 && p.y >= top && p.y < top + height / 2) lead = i;
  });
  if (following) return largest === Number.NEGATIVE_INFINITY ? 0 : largest;
  const i = lead >= 0 ? lead : inside >= 0 ? inside : first;
  return i < 0 ? 0 : (now[i] as number) - (was[i] as Placed<P>).y;
}

/** How many rows an older page put before the list's former first row `first` (0: none came). */
export function prepended(first: string | undefined, ids: readonly string[]): number {
  return first === undefined || ids[0] === first ? 0 : Math.max(0, ids.indexOf(first));
}

/** A probe and where it sits in the list's content (px): a row with its height, or a block in one. */
export interface Placed<P> {
  probe: P;
  y: number;
  /** A row's height (whole px); none for the block at the view's top. */
  h?: number;
}

/** What the keeper reads and writes (the DOM in `TranscriptLog`, a model in the tests). */
export interface KeptView<P> {
  /** The scroll position (px; the browser may keep only whole pixels). */
  scrollTop: number;
  /** The view's height (px). */
  readonly height: number;
  /**
   * Every rendered row in list order with where it sits and its height, and with them, when a row
   * crosses the view's top edge, the first block in it below that edge.
   */
  look(): Placed<P>[];
  /** Where each of `probes` sits now, null for one that is gone. */
  where(probes: readonly P[]): (number | null)[];
  /** Holds the content at least `px` tall. */
  floor(px: number): void;
}

export class ScrollKeeper<P> {
  private probes: Placed<P>[] = [];
  /** The scroll position the probes were looked at from. */
  private looked = Number.NaN;
  /** The fraction of a correction a whole-pixel scroll left out (px). */
  private rest = 0;
  private floored = -1;
  /** The scroll position the list itself wrote last (a correction, the glide): its scroll event is not the reader's. */
  private wrote = Number.NaN;

  constructor(
    private readonly view: KeptView<P>,
    private readonly following: () => boolean,
  ) {}

  /**
   * Scrolls by what the probes moved since the last look (nothing when they didn't), then looks
   * again. `scrolled`: from a scroll event, where the content's floor may come down with the view
   * (elsewhere it only goes up, so a correction made while the browser measures sizes never resizes
   * the content in the middle of it).
   */
  keep(scrolled = false): void {
    const now = this.view.where(this.probes.map((p) => p.probe));
    const before = this.view.scrollTop;
    // The view where the keeper left it: nobody else scrolled (the reader, the browser at an edge).
    const still = Math.abs(before - this.looked) < 0.5;
    const want = correction(this.probes, now, before, this.view.height, this.following(), still) + (still ? this.rest : 0);
    if (Math.abs(want) >= 0.01) {
      this.wrote = this.put(before + want, want > 0);
      const done = this.wrote - before;
      // What the browser's scroll step left out carries over; what the list's top refused does not.
      this.rest = Math.abs(want - done) < 1 ? want - done : 0;
    } else this.rest = want;
    this.look(scrolled);
  }

  /** Scrolls to `to` (`down`: further down the list); where the view is then. */
  private put(to: number, down: boolean): number {
    this.view.scrollTop = to;
    let at = this.view.scrollTop;
    if (Math.abs(at - to) > 0.5) {
      const near = Math.round(to);
      // Short of the nearest whole pixel going down: the list is not tall enough for it yet (rows grew
      // at the bottom before the virtualiser makes it taller, later in the frame, or into the room the
      // floor holds), by as little as a pixel, or the browser dropped the fraction (WebKit). The floor
      // makes the room, the nearest whole pixel goes in.
      if (down && at < near) {
        this.floored = Math.ceil(to + this.view.height);
        this.view.floor(this.floored);
      }
      this.view.scrollTop = near;
      at = this.view.scrollTop;
    }
    return at;
  }

  /** The list scrolls itself (`write`: the glide, a jump): the corrections up to now, the write, the probes where it put the view. */
  scroll(write: () => void): void {
    this.keep();
    write();
    this.wrote = this.view.scrollTop;
    this.look(false);
  }

  private look(lower: boolean): void {
    this.probes = this.view.look();
    this.looked = this.view.scrollTop;
    const bottom = Math.ceil(this.view.scrollTop + this.view.height);
    if (bottom > this.floored || (lower && bottom !== this.floored)) {
      this.floored = bottom;
      this.view.floor(bottom);
    }
  }

  /** Whether a scroll event at `top` is the list's own write rather than the reader's. */
  own(top: number): boolean {
    return Math.abs(top - this.wrote) < 1;
  }
}

/** Something that moves on its own (an animation, a transform): no probe, it would drag the list along. */
function moves(el: Element): boolean {
  const s = getComputedStyle(el);
  return s.transform !== "none" || s.position === "fixed" || s.position === "sticky";
}

/**
 * The first block inside `row` whose top is at or below `top` (client px): where the reader's eye is
 * when a row crosses the view's top edge (a subagent's card in a tall task card, a paragraph).
 */
function blockBelow(row: Element, top: number): Element | null {
  let node = row;
  // The innermost block across the edge, when none below it can be had (a tall picture, a paragraph):
  // its top still moves with whatever changes above it in the row.
  let deepest: Element | null = null;
  for (let depth = 0; depth < 16; depth++) {
    let across: Element | null = null;
    for (const child of node.children) {
      const r = child.getBoundingClientRect();
      if (r.height === 0 || r.bottom <= top || moves(child)) continue;
      if (r.top >= top) return child;
      across = child;
      break;
    }
    if (across === null) return deepest;
    deepest = across;
    node = across;
  }
  return deepest;
}

/** Each rendered row: where it sits in the list's content (px) and its box. */
type Layout = Map<Element, { y: number; box: DOMRect }>;

/**
 * The keeper's view of a transcript list: the scroller, its content (floored), the virtual rows'
 * container and the gap the virtualiser leaves between rows.
 */
export function domView(scroller: HTMLElement, content: HTMLElement, rows: () => HTMLElement | null, gap: () => number): KeptView<Element> {
  /**
   * Where each rendered row sits once the virtualiser has measured the rows above it: the first one
   * where it is, the next ones a gap below the one before (heights in whole pixels, as the
   * virtualiser measures them).
   */
  const layout = (): Layout => {
    const at: Layout = new Map();
    const list = rows();
    if (!list) return at;
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
    const space = gap();
    let y: number | null = null;
    for (const row of list.children) {
      const box = row.getBoundingClientRect();
      y ??= box.top - origin;
      at.set(row, { y, box });
      y += Math.round(box.height) + space;
    }
    return at;
  };
  /** Where `probe` sits by `at`: a row, or a block in one (its place in its row's box). */
  const place = (at: Layout, probe: Element): number | null => {
    const row = at.get(probe) ?? (probe.isConnected ? at.get(probe.closest("[data-row-id]") as Element) : undefined);
    if (!row) return null;
    return at.has(probe) ? row.y : row.y + probe.getBoundingClientRect().top - row.box.top;
  };
  return {
    get scrollTop() {
      return scroller.scrollTop;
    },
    set scrollTop(v: number) {
      scroller.scrollTop = v;
    },
    get height() {
      return scroller.clientHeight;
    },
    look() {
      const at = layout();
      const top = scroller.scrollTop;
      const out: Placed<Element>[] = [];
      for (const [row, { y, box }] of at) {
        if (box.height === 0) continue;
        const h = Math.round(box.height);
        out.push({ probe: row, y, h });
        // The row across the view's top edge: the block in it the reader's eye is on when no row's
        // top is in the view's upper half (a row filling most of the view).
        if (y < top && y + h > top) {
          const b = blockBelow(row, box.top + top - y);
          if (b) out.push({ probe: b, y: y + b.getBoundingClientRect().top - box.top });
        }
      }
      return out;
    },
    where(probes) {
      const at = layout();
      return probes.map((p) => place(at, p));
    },
    floor(px) {
      content.style.minHeight = `${px}px`;
    },
  };
}
