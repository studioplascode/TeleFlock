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
 * the rows below it at once, not a frame later when the virtualiser has measured it. In content
 * pixels: a scaled view (its entrance animation) scales its boxes on screen, not the virtualiser's
 * sizes or the scroll position, so a view scaling in moves no probe. Content positions don't change
 * when the list scrolls, only when something above them changes size, so a probe's move is a layout
 * change and never the reader's scroll. After every change (a row measured, a render, the content
 * resized, a scroll event, the glide) it scrolls by what the probes moved, in the same frame, before
 * the browser paints:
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
 * pulling the view up to the new end. Following the bottom, that floor reaches no further than the
 * rows do as they are (`end`): a view a write took past them (the list's height still on its
 * estimates, a session opening) is not held in empty room but settles on the rows' end as they
 * measure in. Nor does a correction carry it along there: rows above it measuring in move it with
 * them, down or up, and for a view past the floor the floor follows only as far as the rows reach
 * (room it holds, a row on screen having shrunk, it carries along). And the floor comes down with a
 * view that moved up (a row above it shrank), so the glide never follows into room below the rows.
 * Room it holds below the last row while following (`room`: a row on screen shrank, the footer went,
 * the rows on screen were replaced by shorter ones, as a session's cached rows are by the host's) is
 * the list's to let go: it stays while rows keep changing, so what comes next fills it with nothing on
 * screen moving, and once they have held still the list glides up onto the rows' end; a write to the
 * bottom (`scroll` with `bottom`: Jump to latest, the first rows, the view resized while following)
 * lets go of it first and lands on the rows' end, not in that room. And it is never much (`ROOM_MAX`):
 * a row that shrank by more, or that was tall for one layout only (its whole output before it was cut
 * to its last lines) and carried the view down with it, brings the view up onto the rows' end in the
 * same look, before the browser paints; a reader is never left with nothing but room either
 * (`release`).
 */

/**
 * Following the bottom, the most room the keeper leaves in view below the rows: this many px, and no
 * more than this share of the view. More of it is an empty screen, not a fold the next rows fill.
 */
const ROOM_MAX = 200;
const ROOM_SHARE = 0.25;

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
  /**
   * Where the content ends with its rows as they are (px, where the probes sit): below the last row
   * and what follows the rows, not the list's own height, which holds estimates for rows not
   * measured yet. Null while the last row isn't rendered.
   */
  end(): number | null;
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
    const following = this.following();
    // Following with the view's bottom past the floor: in room only the list's estimates made (the list
    // went to its end, past the rows, as a session opened), not room the floor holds.
    const past = following && before + this.view.height > this.floored;
    const want = correction(this.probes, now, before, this.view.height, following, still) + (still ? this.rest : 0);
    if (Math.abs(want) >= 0.01) {
      this.wrote = this.put(before, want, past);
      const done = this.wrote - before;
      // What the browser's scroll step left out carries over; what the list's top refused does not, nor
      // anything of a correction past the floor (the view settles on the rows' end).
      this.rest = !past && Math.abs(want - done) < 1 ? want - done : 0;
    } else this.rest = want;
    this.look(scrolled, past);
    this.release();
  }

  /**
   * Up onto the rows' end when the view shows too much room below them: following, more than
   * `ROOM_MAX`; reading, nothing else (what the reader was in folded up).
   */
  private release(): void {
    const { scrollTop: top, height } = this.view;
    const bottom = Math.ceil(top + height);
    const most = this.following() ? Math.min(ROOM_MAX, height * ROOM_SHARE) : height - 1;
    // The last row rendered comes down far enough: the rows' end needs no measuring.
    const last = this.probes.findLast((p) => p.h !== undefined);
    if (!last || last.y + (last.h ?? 0) + most >= bottom) return;
    const end = this.view.end();
    if (end === null || bottom - Math.ceil(end) <= most) return;
    const to = Math.max(0, Math.ceil(end) - height);
    if (to >= top) return;
    this.setFloor(Math.ceil(end));
    this.view.scrollTop = to;
    this.wrote = this.view.scrollTop;
    this.rest = 0;
    this.look(false);
  }

  /** Scrolls by `by` from `from`, where the view is (`past` the floor: `keep`); where the view is then. */
  private put(from: number, by: number, past: boolean): number {
    const to = from + by;
    this.view.scrollTop = to;
    let at = this.view.scrollTop;
    if (Math.abs(at - to) > 0.5) {
      const near = Math.round(to);
      // Short of the nearest whole pixel going down: the list is not tall enough for it yet (rows grew
      // at the bottom before the virtualiser makes it taller, later in the frame, or into the room the
      // floor holds), by as little as a pixel, or the browser dropped the fraction (WebKit). The floor
      // makes the room, the nearest whole pixel goes in. Past the floor, no further than the rows reach:
      // rows above measuring in carry the view down with them, and holding it where they put it would
      // keep the room the estimates made in view for good; it settles on the rows' end instead.
      if (by > 0 && at < near) {
        let px = Math.ceil(to + this.view.height);
        if (past) px = Math.min(px, Math.max(this.floored, Math.ceil(this.view.end() ?? this.floored)));
        this.setFloor(px);
      }
      this.view.scrollTop = near;
      at = this.view.scrollTop;
    }
    return at;
  }

  /**
   * The list scrolls itself (`write`: the glide, a jump): the corrections up to now, the write, the
   * probes where it put the view. `bottom`: the write goes to the bottom (Jump to latest, the first
   * rows, the view resized while following), so the floor lets go of room below the rows first and the
   * view lands on the rows' end, not in that room.
   */
  scroll(write: () => void, bottom = false): void {
    this.keep();
    const end = bottom ? this.view.end() : null;
    if (end !== null && this.floored > Math.ceil(end)) this.setFloor(Math.ceil(end));
    write();
    this.wrote = this.view.scrollTop;
    this.look(false);
  }

  /**
   * Following the bottom, how far the view could come up onto the rows' end (whole px, rounded as
   * the floor is): room the floor holds below the last row, a row on screen having shrunk (or what
   * follows the rows) with nothing come after it. 0 while reading, while the last row isn't rendered,
   * and for rows that don't fill the view.
   */
  room(): number {
    const end = this.following() ? this.view.end() : null;
    if (end === null) return 0;
    const top = this.view.scrollTop;
    return Math.max(0, Math.min(Math.floor(top), Math.ceil(top + this.view.height) - Math.ceil(end)));
  }

  /** Looks at the probes from where the view is now; `past`: the view was past the floor before (`keep`). */
  private look(lower: boolean, past = false): void {
    const was = this.looked;
    this.probes = this.view.look();
    this.looked = this.view.scrollTop;
    const bottom = Math.ceil(this.view.scrollTop + this.view.height);
    const following = this.following();
    if (bottom > this.floored) {
      // Following, the floor reaches only as far as the rows do: past them it would hold room in view
      // that no row ever fills (rows measuring shorter than the list's estimates). None while the last
      // row isn't rendered: the view went to the end on the list's estimates, its rows are on their way.
      const end = following ? this.view.end() : null;
      const to = !following ? bottom : end === null ? this.floored : Math.min(bottom, Math.ceil(end));
      if (to > this.floored) this.setFloor(to);
    } else if (bottom < this.floored && (lower || (following && this.looked < was - 0.5))) {
      // Down from a scroll event, or with a following view that moved up: room left below the view
      // would only draw the glide into it. A view that was past the floor (rows above it shrank and it
      // moved up with them) holds none of the room the estimates made: no further than the rows reach.
      const end = past ? this.view.end() : null;
      this.setFloor(end === null ? bottom : Math.min(bottom, Math.ceil(end)));
    }
  }

  private setFloor(px: number): void {
    this.floored = px;
    this.view.floor(px);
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
 * when a row crosses the view's top edge (a subagent's card in a tall task card, a paragraph). A
 * `<pre>` (code, a command's output) counts as one block: it holds a span per token, thousands in a
 * long one, asked for their boxes on every frame of a scroll, and output scrolls in its own box.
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
    if (across.tagName === "PRE") return across;
    deepest = across;
    node = across;
  }
  return deepest;
}

/**
 * `px` on the nearest layout unit (1/64 px in both engines): where things sit in the content is whole
 * layout units, what a scaled view's boxes give for it only nearly (a whole pixel more where it is
 * rounded up).
 */
const unit = (px: number): number => Math.round(px * 64) / 64;

/**
 * Each rendered row (`at`): where it sits in the list's content (px) and its box; and the client px
 * a content px takes (`s`: below 1 while the view is scaled, as its entrance animation does).
 */
interface Layout {
  at: Map<Element, { y: number; box: DOMRect }>;
  s: number;
}

/**
 * The keeper's view of a transcript list: the scroller, its content (floored), the virtual rows'
 * container and the gap the virtualiser leaves between rows.
 */
export function domView(scroller: HTMLElement, content: HTMLElement, rows: () => HTMLElement | null, gap: () => number, count: () => number): KeptView<Element> {
  /**
   * Where each rendered row sits once the virtualiser has measured the rows above it: the first one
   * where it is, the next ones a gap below the one before (heights in whole pixels, as the
   * virtualiser measures them). In content px: client boxes are scaled with the view (its entrance
   * animation), the virtualiser's sizes and the scroll position are not, and the list's height is
   * whole content px.
   */
  const layout = (): Layout => {
    const at: Layout["at"] = new Map();
    const list = rows();
    if (!list) return { at, s: 1 };
    const s = list.offsetHeight > 0 ? list.getBoundingClientRect().height / list.offsetHeight : 1;
    const top = scroller.getBoundingClientRect().top;
    const space = gap();
    let y: number | null = null;
    for (const row of list.children) {
      const box = row.getBoundingClientRect();
      y ??= unit((box.top - top) / s + scroller.scrollTop);
      at.set(row, { y, box });
      y += Math.round(box.height / s) + space;
    }
    return { at, s };
  };
  /** Where `probe` sits by the layout: a row, or a block in one (its place in its row's box). */
  const place = ({ at, s }: Layout, probe: Element): number | null => {
    const row = at.get(probe) ?? (probe.isConnected ? at.get(probe.closest("[data-row-id]") as Element) : undefined);
    if (!row) return null;
    return at.has(probe) ? row.y : row.y + unit((probe.getBoundingClientRect().top - row.box.top) / s);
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
      const { at, s } = layout();
      const top = scroller.scrollTop;
      const out: Placed<Element>[] = [];
      for (const [row, { y, box }] of at) {
        if (box.height === 0) continue;
        const h = Math.round(box.height / s);
        out.push({ probe: row, y, h });
        // The row across the view's top edge: the block in it the reader's eye is on when no row's
        // top is in the view's upper half (a row filling most of the view).
        if (y < top && y + h > top) {
          const b = blockBelow(row, box.top + (top - y) * s);
          if (b) out.push({ probe: b, y: y + unit((b.getBoundingClientRect().top - box.top) / s) });
        }
      }
      return out;
    },
    where(probes) {
      const l = layout();
      return probes.map((p) => place(l, p));
    },
    end() {
      const list = rows();
      const last = list?.lastElementChild;
      if (!list || !(last instanceof HTMLElement) || Number(last.dataset.index) !== count() - 1) return null;
      const { at, s } = layout();
      const row = at.get(last);
      if (!row) return null;
      // What follows the rows in the content (the footer) and the content's padding below it.
      const after = content.lastElementChild;
      const below = after && after !== list ? unit((after.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom) / s) : 0;
      return row.y + Math.round(row.box.height / s) + below + (Number.parseFloat(getComputedStyle(content).paddingBottom) || 0);
    },
    floor(px) {
      content.style.minHeight = `${px}px`;
    },
  };
}
