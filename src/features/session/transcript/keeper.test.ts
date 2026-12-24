import { describe, expect, test } from "bun:test";
import { correction, type KeptView, type Placed, prepended, ScrollKeeper } from "./keeper";

/**
 * A list as the keeper sees it: rows with heights and a gap between them, a view `height` tall at
 * `scrollTop`. `whole` is what the browser keeps of a scroll position (`ENGINES`); the content's
 * floor is recorded, and a content that got shorter than the view's bottom pulls the view up, as a
 * browser does once it lays out.
 */
class Model implements KeptView<string> {
  rows: { id: string; h: number }[];
  top = 0;
  floorPx = 0;
  /**
   * How much of the rows' height the list's own height lacks yet (the virtualiser makes it up later);
   * below zero, how much taller it is (estimates for rows not measured yet).
   */
  lag = 0;
  /** Whether the last row is rendered (its end known). */
  endKnown = true;
  constructor(
    heights: number[],
    readonly height = 600,
    private readonly whole: (v: number) => number = Math.floor,
    private readonly gap = 12,
  ) {
    this.rows = heights.map((h, i) => ({ id: `r${i}`, h }));
  }
  get scrollTop(): number {
    this.top = Math.min(this.top, this.max());
    return this.top;
  }
  set scrollTop(v: number) {
    this.top = Math.max(0, Math.min(this.whole(v), this.max()));
  }
  max(): number {
    return Math.max(0, Math.max(this.rowsEnd() - this.lag, this.floorPx) - this.height);
  }
  /** Below the last row, and the gap after it standing for the footer and padding. */
  rowsEnd(): number {
    return this.rows.reduce((y, r) => y + r.h + this.gap, 0);
  }
  end(): number | null {
    return this.endKnown ? this.rowsEnd() : null;
  }
  start(id: string): number | null {
    let y = 0;
    for (const r of this.rows) {
      if (r.id === id) return y;
      y += r.h + this.gap;
    }
    return null;
  }
  /** Where row `id` is on screen (px from the view's top). */
  screen(id: string): number {
    return (this.start(id) as number) - this.top;
  }
  /** The rows on screen, top first. */
  probes(): string[] {
    return this.rows
      .filter((r) => {
        const y = this.start(r.id) as number;
        return y + r.h > this.top && y < this.top + this.height;
      })
      .map((r) => r.id);
  }
  /** Every row, as rendered rows are. */
  look(): Placed<string>[] {
    return this.rows.map((r) => ({ probe: r.id, y: this.start(r.id) as number, h: Math.round(r.h) }));
  }
  where(ids: readonly string[]): (number | null)[] {
    return ids.map((id) => this.start(id));
  }
  floor(px: number): void {
    this.floorPx = px;
  }
  resize(id: string, h: number): void {
    const r = this.rows.find((x) => x.id === id);
    if (r) r.h = h;
  }
}

const rows = (n: number, h = 100) => Array.from({ length: n }, () => h);

/** What browsers keep of a scroll position, and how far from the one asked for the keeper may leave it. */
const ENGINES: { name: string; keep: (v: number) => number; within: number }[] = [
  // WebKit: whole pixels, the fraction dropped (the keeper writes the nearest one instead)
  { name: "WebKit", keep: Math.trunc, within: 0.5 },
  // Chromium at a device pixel ratio of 1: whole pixels, rounded
  { name: "Chromium", keep: Math.round, within: 0.5 },
  // Chromium at 125 %: device pixels, 0.8 CSS px apart
  { name: "Chromium 125 %", keep: (v) => Math.round(v * 1.25) / 1.25, within: 0.4 },
  // a browser that keeps any position
  { name: "exact", keep: (v) => v, within: 0 },
];

describe("correction", () => {
  // Rows 100 px tall a 12 px gap apart; the view 600 px tall.
  const placed = (n: number): Placed<string>[] => Array.from({ length: n }, (_, i) => ({ probe: `r${i}`, y: i * 112, h: 100 }));
  const moved = (was: Placed<string>[], by: (i: number) => number | null) => was.map((p, i) => (by(i) === null ? null : p.y + (by(i) as number)));

  test("reading: by the first row whose top is in the view's upper half", () => {
    const was = placed(12);
    // the view's top at 150: r1 across it, r2 the first row on it
    expect(correction(was, moved(was, (i) => (i === 2 ? 18 : -5)), 150, 600, false, true)).toBe(18);
    // that row gone: the next one
    expect(correction(was, moved(was, (i) => (i === 2 ? null : i === 3 ? -7.5 : 0)), 150, 600, false, true)).toBe(-7.5);
  });
  test("reading, a row filling the view: by the block at its top, while the view is where it was looked for", () => {
    const was: Placed<string>[] = [{ probe: "tall", y: 0, h: 900 }, { probe: "block", y: 350 }];
    const now = [0, 362];
    expect(correction(was, now, 300, 600, false, true)).toBe(12);
    // the reader has scrolled since: the block was for another view; the row across the top holds
    expect(correction(was, now, 280, 600, false, false)).toBe(0);
  });
  test("reading, after the reader scrolled: what they scrolled to, by where it was", () => {
    const was = placed(30);
    // looked from 2240; the reader is at 1940 now: r18 (2016) is the first row in the upper half
    expect(correction(was, moved(was, (i) => (i >= 20 ? 60 : 0)), 1940, 600, false, false)).toBe(0);
    expect(correction(was, moved(was, (i) => (i >= 18 ? 25 : 0)), 1940, 600, false, false)).toBe(25);
  });
  test("following: by the largest move on screen, so nothing on screen moves down", () => {
    const was = placed(8);
    // the view 112..712: r1..r6; a row in view grew: the rows below it moved down, the ones above did not
    expect(correction(was, moved(was, (i) => (i >= 4 ? 24 : 0)), 112, 600, true, true)).toBe(24);
    // one shrank: the rows below came up, nothing moved down
    expect(correction(was, moved(was, (i) => (i >= 4 ? -24 : 0)), 112, 600, true, true)).toBe(0);
    // a row above the view shrank: everything on screen came up by it
    expect(correction(was, moved(was, (i) => (i >= 1 ? -30 : 0)), 112, 600, true, true)).toBe(-30);
    // a row below the view moving is nothing on screen
    expect(correction(was, moved(was, (i) => (i === 7 ? 50 : 0)), 112, 600, true, true)).toBe(0);
  });
  test("nothing to hold, nothing to scroll", () => {
    expect(correction([], [], 0, 600, false, true)).toBe(0);
    expect(correction([], [], 0, 600, true, true)).toBe(0);
  });
});

describe("prepended", () => {
  test("how many rows an older page put before the former first row", () => {
    expect(prepended("a", ["x", "y", "a", "b"])).toBe(2);
  });
  test("none: the same first row, a first render, rows that are not the same list", () => {
    expect(prepended("a", ["a", "b", "c"])).toBe(0);
    expect(prepended(undefined, ["a", "b"])).toBe(0);
    expect(prepended("gone", ["a", "b"])).toBe(0);
  });
});

describe("ScrollKeeper reading", () => {
  test("rows above changing size leave the top row within half the browser's scroll step, never drifting", () => {
    for (const { name, keep, within } of ENGINES) {
      const m = new Model(rows(40), 600, keep);
      m.scrollTop = 2000;
      const k = new ScrollKeeper(m, () => false);
      k.keep();
      const [anchor] = m.probes() as [string];
      const at = m.screen(anchor);
      // A live card above the view: lines coming and going, fractional heights.
      for (let i = 0; i < 400; i++) {
        const id = `r${i % 12}`;
        const r = m.rows.find((x) => x.id === id) as { h: number };
        m.resize(id, r.h + [18.4, -18.4, 7.25, -3.6, 0.3, 0.55, -0.85][i % 7]!);
        k.keep();
        // (to float error: the heights' fractions add up over the run)
        expect({ name, off: Math.abs(m.screen(anchor) - at) <= within + 1e-6 }).toEqual({ name, off: true });
      }
    }
  });

  test("a fraction owed from before the reader scrolled is not paid on what they scrolled to", () => {
    const m = new Model(rows(40), 600, Math.trunc);
    m.scrollTop = 2000;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    // half a pixel above: WebKit keeps 2000, the keeper owes half a pixel
    m.resize("r0", 100.5);
    k.keep();
    // the reader scrolls up; what they see now stays within half a pixel while a row above grows 0.4
    m.scrollTop = 1500;
    k.keep(true);
    const [anchor] = m.probes() as [string];
    const at = m.screen(anchor);
    m.resize("r1", 100.4);
    k.keep();
    expect(Math.abs(m.screen(anchor) - at)).toBeLessThanOrEqual(0.5);
  });

  test("an older page coming in above keeps the row the reader is on", () => {
    const m = new Model(rows(20), 600, Math.floor);
    m.scrollTop = 450;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    const [anchor] = m.probes() as [string];
    const at = m.screen(anchor);
    m.rows.unshift(...rows(15, 90).map((h, i) => ({ id: `old${i}`, h })));
    k.keep();
    expect(m.screen(anchor)).toBe(at);
  });

  test("the reader's own scroll is never taken back", () => {
    const m = new Model(rows(40), 600, Math.floor);
    m.scrollTop = 1500;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    // the reader scrolls up, and a row above changes before the scroll event comes
    m.scrollTop = 1200;
    m.resize("r2", 160);
    k.keep();
    expect(m.scrollTop).toBe(1260);
    expect(k.own(1260)).toBe(true);
    expect(k.own(1200)).toBe(false);
  });

  test("a wheel step and a row changing in the frame between: the rows scrolled to are where the step put them", () => {
    const m = new Model(rows(40), 600, Math.floor);
    m.scrollTop = 2240;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    const seen = m.screen("r18");
    // the reader scrolls up 300 and, before the scroll event comes, r19 (now on screen) grows
    m.scrollTop = 1940;
    m.resize("r19", 160);
    k.keep(true);
    expect(m.screen("r18")).toBe(seen + 300);
  });

  test("a row on screen growing pushes the rows below it, not the one at the top", () => {
    const m = new Model(rows(40), 600, Math.floor);
    m.scrollTop = 1120;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    m.resize("r11", 300);
    k.keep();
    expect(m.scrollTop).toBe(1120);
  });
});

describe("ScrollKeeper following the bottom", () => {
  const bottom = (m: Model) => {
    m.scrollTop = m.max();
  };

  test("a row on screen growing moves the rows above it up, the rows below it stay", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    const on = m.probes();
    const before = new Map(on.map((id) => [id, m.screen(id)]));
    const grown = on[2] as string;
    m.resize(grown, 160);
    k.keep();
    for (const id of on) {
      const d = m.screen(id) - (before.get(id) as number);
      expect(d).toBeLessThanOrEqual(0);
      if (on.indexOf(id) > on.indexOf(grown)) expect(d).toBe(0);
    }
  });

  test("rows shrinking leave room at the bottom: nothing on screen moves down", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    const top = m.scrollTop;
    const last = m.rows[29] as { id: string };
    const at = m.screen(last.id);
    // the last row loses a line: the content is held down to the view's bottom
    m.resize(last.id, 70);
    k.keep();
    expect(m.scrollTop).toBe(top);
    expect(m.screen(last.id)).toBe(at);
    expect(m.floorPx).toBeGreaterThanOrEqual(m.scrollTop + m.height);
  });

  test("a row growing at the bottom before the list is taller keeps the rows below it", () => {
    // the list not taller at all yet, or short of it by a single pixel
    for (const lag of [40, 1]) {
      const m = new Model(rows(30), 600, Math.floor);
      bottom(m);
      const k = new ScrollKeeper(m, () => true);
      k.keep();
      const on = m.probes();
      const below = on.at(-1) as string;
      const at = m.screen(below);
      // the row above the last one grows, the list is not taller yet: the floor makes the room
      m.lag = lag;
      m.resize(on.at(-2) as string, 140);
      k.keep();
      expect({ lag, at: m.screen(below) }).toEqual({ lag, at });
    }
  });

  test("a view the list's own write took past its rows (heights still estimated) settles on the rows' end as they measure in", () => {
    // the rows at the end rendered when the list goes there, or only after it went (the virtualiser's range moves next)
    for (const rendered of [true, false]) {
      const m = new Model(rows(30), 600, Math.floor);
      // A session opening: the list's height is its rows' estimates, 1000 px more than they measure.
      m.lag = -1000;
      m.endKnown = rendered;
      const k = new ScrollKeeper(m, () => true);
      k.scroll(() => {
        m.scrollTop = m.max();
      });
      // the write's scroll event comes before the rows measure
      k.keep(true);
      m.endKnown = true;
      k.keep();
      expect({ rendered, floor: m.floorPx <= m.rowsEnd() }).toEqual({ rendered, floor: true });
      // the rows measure in: the list is as tall as they are, nothing holds the view in the room below them
      m.lag = 0;
      k.keep();
      expect({ rendered, bottom: m.scrollTop + m.height }).toEqual({ rendered, bottom: m.rowsEnd() });
      expect(m.probes().at(-1)).toBe("r29");
    }
  });

  test("a view the list's estimates left past its rows is not carried there by rows above measuring in; room the floor held is", () => {
    const m = new Model(rows(30), 600, Math.floor);
    // A session opening: the list's height still holds an estimate 53 px over what its row measures,
    // and the list went to its end, past the rows.
    m.lag = -53;
    const k = new ScrollKeeper(m, () => true);
    k.scroll(() => {
      m.scrollTop = m.max();
    });
    // The rows above the view measure in 169 px taller, and that row as it is: the rows on screen move
    // down 169 px, the list's end 116 px. The view goes down with them as far as the rows reach.
    m.resize("r0", 269);
    m.lag = 0;
    k.keep();
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
    // Settled: a row on screen shrinking leaves room the floor holds, and a row above growing carries
    // it along: nothing on screen moves down.
    const at = m.screen("r29");
    m.resize("r28", 60);
    k.keep();
    m.resize("r1", 140);
    k.keep();
    expect(m.screen("r29")).toBe(at - 40);
  });

  test("a view the list's estimates left past its rows, moving up with a row above that shrank, holds none of that room", () => {
    const m = new Model(rows(30), 600, Math.floor);
    // A session opening: the list's height still holds an estimate 15 px over what its row measures,
    // and the list went to its end, past the rows.
    m.lag = -15;
    const k = new ScrollKeeper(m, () => true);
    k.scroll(() => {
      m.scrollTop = m.max();
    });
    // A row above the view comes out 38 px shorter, before the list is: the view moves up with the rows.
    m.resize("r3", 62);
    m.lag = -53;
    k.keep();
    // The rows above measure in 169 px taller, and the row over its estimate as it is: the view goes
    // down with the rows on screen as far as the rows reach.
    m.resize("r0", 269);
    m.lag = 0;
    k.keep();
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
  });

  test("a row above the view shrinking takes the floor down with the view: going to the bottom stays on the rows", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    m.resize("r3", 60);
    k.keep();
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
    // the glide or a jump to the bottom: no room below the rows to go into
    k.scroll(() => {
      m.scrollTop = m.max();
    });
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
  });

  test("room a row shrinking on screen left stays while the list's own scroll event comes in", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    const top = m.scrollTop;
    m.resize("r28", 60);
    k.keep();
    // a glide step's scroll event, landing after the row shrank
    k.keep(true);
    expect(m.scrollTop).toBe(top);
    expect(m.floorPx).toBe(top + m.height);
  });

  test("room a row on screen shrinking left: `room` measures it, a jump to the bottom lands on the rows' end", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    expect(k.room()).toBe(0);
    // a card on screen folds up: the rows below it come up, nothing comes after them
    m.resize("r27", 40);
    k.keep();
    expect(k.room()).toBe(60);
    // the view resized while following (an ask card), Jump to latest, the glide snapping: not into that room
    k.scroll(() => {
      m.scrollTop = m.max();
    }, true);
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
    expect(k.room()).toBe(0);
  });

  test("the list's own writes up out of that room take the floor down with the view, onto the rows' end", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    m.resize("r28", 30);
    k.keep();
    // the glide settling, a fifth of what is left a frame
    for (let i = 0; i < 40 && k.room() > 0; i++)
      k.scroll(() => {
        m.scrollTop -= Math.max(1, k.room() * 0.2);
      });
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
    expect(m.floorPx).toBe(m.rowsEnd());
  });

  test("a row tall for one layout only, then cut to its last lines, leaves the view on the rows' end", () => {
    for (const following of [true, false]) {
      const m = new Model(rows(30), 600, Math.floor);
      bottom(m);
      const k = new ScrollKeeper(m, () => following);
      k.keep();
      // a call finished with 300 lines: its card lays out whole, then clipped, before anything is painted
      m.resize("r28", 5500);
      k.keep();
      m.resize("r28", 230);
      k.keep();
      expect({ following, end: m.scrollTop + m.height <= m.rowsEnd() }).toEqual({ following, end: true });
      if (following) expect(m.scrollTop + m.height).toBe(m.rowsEnd());
      expect(m.floorPx).toBeLessThanOrEqual(m.rowsEnd());
    }
  });

  test("room below the rows is never more than a quarter of the view: a tall card folding up takes the view along at once", () => {
    const m = new Model([...rows(28), 640, 100], 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    // up to a quarter stays, nothing on screen moving
    const top = m.scrollTop;
    m.resize("r28", 490);
    k.keep();
    expect({ top: m.scrollTop, room: k.room() }).toEqual({ top, room: 150 });
    m.resize("r28", 38);
    k.keep();
    expect(k.room()).toBe(0);
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
  });

  test("a reader whose row folded up away from under them is not left with an empty view", () => {
    const m = new Model([...rows(20), 3000], 600, Math.floor);
    m.scrollTop = 4000;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    m.resize("r20", 38);
    k.keep();
    expect(m.probes().length).toBeGreaterThan(0);
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
  });

  test("rows replaced by much shorter ones under the view (the host's rows after the device's cached ones): it goes onto their end at once", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    // the last screenful comes back as other, shorter rows: none of the rows the keeper looked at is there
    m.rows.splice(24, 6, ...rows(6, 40).map((h, i) => ({ id: `new${i}`, h })));
    k.keep();
    expect(k.room()).toBe(0);
    expect(m.scrollTop + m.height).toBe(m.rowsEnd());
  });

  test("no room while reading, nor for rows that don't fill the view", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const reading = new ScrollKeeper(m, () => false);
    reading.keep();
    m.resize("r28", 30);
    reading.keep();
    expect(reading.room()).toBe(0);
    const short = new Model(rows(3), 600, Math.floor);
    const k = new ScrollKeeper(short, () => true);
    k.keep();
    expect(k.room()).toBe(0);
  });

  test("a row above the view changing size moves nothing on screen", () => {
    const m = new Model(rows(30), 600, Math.floor);
    bottom(m);
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    const on = m.probes();
    const before = on.map((id) => m.screen(id));
    for (const h of [140, 82, 100]) {
      m.resize("r3", h);
      k.keep();
      expect(on.map((id) => m.screen(id))).toEqual(before);
    }
  });
});

describe("an older page", () => {
  test("that comes in late, after rows came in below and the reader scrolled, keeps the row they are on then", () => {
    const m = new Model(rows(30), 600, Math.floor);
    m.scrollTop = 300;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    // asked for here; meanwhile a live row comes in at the end: nothing on screen moves
    const asked = m.scrollTop;
    m.rows.push({ id: "live", h: 140 });
    k.keep();
    expect(m.scrollTop).toBe(asked);
    // the reader scrolls on (a scroll event takes the probes where they are now)
    m.scrollTop = 520;
    k.keep(true);
    const [anchor] = m.probes() as [string];
    const at = m.screen(anchor);
    // the page lands: twelve rows above the first one
    m.rows.unshift(...rows(12, 130).map((h, i) => ({ id: `old${i}`, h })));
    k.keep();
    expect(m.screen(anchor)).toBe(at);
    expect(m.scrollTop).toBe(520 + 12 * 142);
  });

  test("that fails or brings nothing moves nothing", () => {
    const m = new Model(rows(30), 600, Math.floor);
    m.scrollTop = 300;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    // no rows came: whatever passes run, the view stays
    for (let i = 0; i < 3; i++) k.keep(i === 1);
    expect(m.scrollTop).toBe(300);
    expect(prepended("r0", m.rows.map((r) => r.id))).toBe(0);
  });
});

describe("the list's own scroll", () => {
  test("holds the rows it brought on screen", () => {
    const m = new Model(rows(30), 600, Math.floor);
    m.scrollTop = 1000;
    const k = new ScrollKeeper(m, () => true);
    k.keep();
    // the glide moves the view down a little; a row that came on screen with it is held from then on
    k.scroll(() => {
      m.scrollTop += 90;
    });
    const last = m.probes().at(-1) as string;
    const at = m.screen(last);
    const above = m.rows[m.rows.findIndex((r) => r.id === last) - 1] as { id: string };
    m.resize(above.id, 130);
    k.keep();
    expect(m.screen(last)).toBe(at);
    expect(k.own(m.scrollTop)).toBe(true);
  });
});

describe("the content's floor", () => {
  test("follows the view's bottom up at once, and down only from a scroll event", () => {
    const m = new Model(rows(30), 600, Math.floor);
    m.scrollTop = 900;
    const k = new ScrollKeeper(m, () => false);
    k.keep();
    expect(m.floorPx).toBe(1500);
    m.scrollTop = 1000;
    k.keep();
    expect(m.floorPx).toBe(1600);
    m.scrollTop = 400;
    k.keep();
    expect(m.floorPx).toBe(1600);
    k.keep(true);
    expect(m.floorPx).toBe(1000);
  });
});
