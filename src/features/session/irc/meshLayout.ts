import { curveAt, type EdgeShape, edgeShape, edgeWidth, type Pill } from "./graph";
import type { MeshEdge } from "./mesh";

/**
 * The agent mesh's graph (architecture §6.17): where its instances go and how its arrows run. Pure.
 * A wide canvas gets a ring: the instances on an ellipse, an arrow per direction between two of them
 * (A → B and B → A bowed apart), each bowed round every other box. A narrow one (a phone) gets a
 * column: the instances one under another, arrows running down on the right and up on the left,
 * nested so none crosses a box or another where it meets one. Every arrow carries its count in a
 * badge set clear of the boxes, the other badges and the other arrows. Instances that talk sit next
 * to each other.
 */

/** An instance's box to place. */
export interface MeshBox {
  key: string;
  w: number;
  h: number;
}

/** An arrow as drawn: its stroke, its head, its count's badge (centre and size) and its stroke's width. */
export interface MeshArrow {
  edge: MeshEdge;
  d: string;
  head: string;
  badge: Pill;
  width: number;
}

export interface MeshLayout {
  kind: "ring" | "column";
  /** Each instance's box: its centre and size. */
  boxes: Map<string, Pill>;
  arrows: MeshArrow[];
  /** The drawing's size: the canvas's, or more (the canvas scrolls): taller with many instances, wider when a phone can't fit the column's lanes. */
  width: number;
  height: number;
}

/** A canvas narrower than this stacks the instances in a column. */
export const RING_MIN_WIDTH = 560;
/** Canvas edge to a box. */
const MARGIN = 16;
/** Neighbours on the ring this far apart, as far as the canvas allows. */
const SPACING = 270;
/** Least room between two boxes on the ring. */
const BOX_GAP = 14;
/** Bows tried for an arrow whose pair also writes back (its own side first, so the two stay apart), and for one alone. */
const BOTH_BENDS = [1, 1.6, 2.3, 3.1, 4, -2.4, -3.2, -4];
const ONE_BENDS = [0.5, -0.5, 1, -1, 1.6, -1.6, 2.4, -2.4, 3.2, -3.2];
/** Where along its arrow a count may go, the middle first. */
const BADGE_AT = [0.5, 0.42, 0.58, 0.34, 0.66, 0.27, 0.73];
export const BADGE_H = 18;
/** The column: between two boxes (more while the canvas has room, up to the most), the first lane from them, between lanes (less when many must fit), a corner's radius, the narrowest box, a port's inset from a box's top and bottom, the thickest stroke. */
const ROW_GAP = 18;
const MAX_ROW_GAP = 34;
const FIRST_LANE = 18;
const LANE_GAP = 16;
const MIN_LANE_GAP = 9;
const CORNER = 6;
const MIN_BOX_W = 132;
const PORT_INSET = 9;
const COLUMN_STROKE = 5;
/** The orders tried exhaustively up to this many instances (a ring turned is the same ring: one more). */
const EXHAUSTIVE = 8;

type Pt = { x: number; y: number };
/** Evenly spaced points of a straight stroke: `n + 1` of them from (`x`, `y`), `dx`, `dy` apart. */
type Run = { x: number; y: number; dx: number; dy: number; n: number };
/** What a count must keep off: an arrow's points (a curve, sampled) or its straight runs. */
type Stroke = { width: number; pts?: readonly Pt[]; runs?: readonly Run[] };

/** How many of `start + step·i` (i = 0…n) lie within [lo, hi]. */
function within(start: number, step: number, n: number, lo: number, hi: number): number {
  if (step === 0) return start >= lo && start <= hi ? n + 1 : 0;
  const a = (lo - start) / step;
  const b = (hi - start) / step;
  const first = Math.max(0, Math.ceil(Math.min(a, b)));
  const last = Math.min(n, Math.floor(Math.max(a, b)));
  return Math.max(0, last - first + 1);
}

/** A count's badge width: its digits (11.5 px, bold, tabular) and padding. */
export function badgeWidth(count: number): number {
  return 12 + String(count).length * 7;
}

/** Where `boxes` (busiest first, as `meshGraph` ranks them) go and how `edges` run between them on a `width` × `height` canvas. */
export function meshLayout(boxes: readonly MeshBox[], edges: readonly MeshEdge[], width: number, height: number): MeshLayout {
  const drawn = edges.filter((e) => e.from !== e.to);
  const ring = width >= RING_MIN_WIDTH ? ringLayout(meshOrder(boxes, drawn, true), drawn, width, height) : undefined;
  return ring ?? columnLayout(meshOrder(boxes, drawn, false), drawn, width, height);
}

/**
 * The boxes in the order that keeps instances that talk together: the fewest messages times the
 * distance between their two ends (around the ring when `ring`). Exhaustive for a few instances,
 * greedy beyond; of equal orders, the one that keeps the busiest first (`items` come busiest first).
 */
export function meshOrder<T extends { key: string }>(items: readonly T[], edges: readonly MeshEdge[], ring: boolean): T[] {
  const n = items.length;
  if (n <= 2) return [...items];
  const index = new Map(items.map((it, i) => [it.key, i]));
  const w = new Float64Array(n * n);
  for (const e of edges) {
    const i = index.get(e.from);
    const j = index.get(e.to);
    if (i === undefined || j === undefined || i === j) continue;
    w[i * n + j] = (w[i * n + j] ?? 0) + e.count;
    w[j * n + i] = (w[j * n + i] ?? 0) + e.count;
  }
  const weight = (i: number, j: number) => w[i * n + j] ?? 0;
  const span = (p: number, q: number, size: number) => (ring ? Math.min(Math.abs(p - q), size - Math.abs(p - q)) : Math.abs(p - q));
  let best: number[] = [];
  if (n <= EXHAUSTIVE + (ring ? 1 : 0)) {
    // Depth first in the given order, so the first of equal orders wins; a partial order that already costs as much is dropped.
    let least = Number.POSITIVE_INFINITY;
    const order: number[] = [];
    const used = new Array<boolean>(n).fill(false);
    const go = (cost: number) => {
      if (cost >= least) return;
      if (order.length === n) {
        least = cost;
        best = [...order];
        return;
      }
      const p = order.length;
      for (let i = 0; i < n; i++) {
        if (used[i] || (ring && p === 0 && i > 0)) continue;
        let add = 0;
        for (let q = 0; q < p; q++) add += weight(i, order[q] as number) * span(p, q, n);
        used[i] = true;
        order.push(i);
        go(cost + add);
        order.pop();
        used[i] = false;
      }
    };
    go(0);
  } else {
    // Each next the one most tied to those placed (the busiest of equals), where it costs least.
    const cost = (order: readonly number[]) => {
      let c = 0;
      for (let p = 0; p < order.length; p++) for (let q = p + 1; q < order.length; q++) c += weight(order[p] as number, order[q] as number) * span(p, q, order.length);
      return c;
    };
    best = [0];
    const left = new Set(items.map((_, i) => i).slice(1));
    while (left.size > 0) {
      let pick = -1;
      let tie = -1;
      for (const i of left) {
        let t = 0;
        for (const q of best) t += weight(i, q);
        if (t > tie) {
          tie = t;
          pick = i;
        }
      }
      left.delete(pick);
      let at = best.length;
      let least = Number.POSITIVE_INFINITY;
      for (let p = 0; p <= best.length; p++) {
        const c = cost([...best.slice(0, p), pick, ...best.slice(p)]);
        if (c < least) {
          least = c;
          at = p;
        }
      }
      best.splice(at, 0, pick);
    }
  }
  return best.map((i) => items[i] as T);
}

function overlap(a: Pill, b: Pill, gap: number): boolean {
  return Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap;
}

function inside(p: Pt, box: Pill, margin: number): boolean {
  return Math.abs(p.x - box.x) <= box.w / 2 + margin && Math.abs(p.y - box.y) <= box.h / 2 + margin;
}

/** How badly a badge sits: on a box or another badge (100 each), on another arrow (one for each point of its stroke it covers). */
function clash(badge: Pill, boxes: readonly Pill[], badges: readonly Pill[], strokes: readonly Stroke[]): number {
  let score = 0;
  for (const o of boxes) if (overlap(badge, o, 4)) score += 100;
  for (const o of badges) if (overlap(badge, o, 3)) score += 100;
  for (const s of strokes) {
    const m = s.width / 2 + 1;
    if (s.pts) for (const p of s.pts) if (inside(p, badge, m)) score++;
    if (!s.runs) continue;
    // A straight run's points within the badge, counted rather than walked: a dense column has thousands.
    const x0 = badge.x - badge.w / 2 - m;
    const x1 = badge.x + badge.w / 2 + m;
    const y0 = badge.y - badge.h / 2 - m;
    const y1 = badge.y + badge.h / 2 + m;
    for (const r of s.runs) {
      if (r.dy === 0) score += r.y >= y0 && r.y <= y1 ? within(r.x, r.dx, r.n, x0, x1) : 0;
      else if (r.dx === 0) score += r.x >= x0 && r.x <= x1 ? within(r.y, r.dy, r.n, y0, y1) : 0;
    }
  }
  return score;
}

/**
 * The boxes on an ellipse round the canvas's centre (two side by side), the busiest at the top. None
 * when they don't fit apart, an arrow can't get round the boxes or a count finds no place of its own:
 * the column draws those.
 */
function ringLayout(order: readonly MeshBox[], edges: readonly MeshEdge[], width: number, height: number): MeshLayout | undefined {
  const n = order.length;
  const maxW = Math.max(0, ...order.map((b) => b.w));
  const maxH = Math.max(0, ...order.map((b) => b.h));
  const r = n < 2 ? 0 : SPACING / (2 * Math.sin(Math.PI / n));
  // Wider than tall, as the boxes are.
  const rx = Math.min(width / 2 - MARGIN - maxW / 2, r * 1.3);
  const ry = n === 2 ? 0 : Math.min(height / 2 - MARGIN - maxH / 2, r * 0.9);
  if (rx < 0 || ry < 0) return undefined;
  const start = n === 2 ? Math.PI : -Math.PI / 2;
  const boxes = new Map<string, Pill>();
  order.forEach((b, i) => {
    const a = start + (2 * Math.PI * i) / n;
    boxes.set(b.key, { x: width / 2 + rx * Math.cos(a), y: height / 2 + ry * Math.sin(a), w: b.w, h: b.h });
  });
  const all = [...boxes.values()];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (overlap(all[i] as Pill, all[j] as Pill, BOX_GAP)) return undefined;

  // Each arrow bowed round the boxes it would cross: the first bow that clears them all.
  const pairs = new Set(edges.map((e) => `${e.from}\n${e.to}`));
  const routed: { edge: MeshEdge; a: Pill; b: Pill; shape: EdgeShape; width: number; pts: Pt[] }[] = [];
  for (const edge of edges) {
    const a = boxes.get(edge.from);
    const b = boxes.get(edge.to);
    if (!a || !b) continue;
    const width = edgeWidth(edge.count);
    const others = all.filter((p) => p !== a && p !== b);
    const steps = Math.max(16, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 5));
    let best: { shape: EdgeShape; pts: Pt[]; hits: number } | undefined;
    for (const bend of pairs.has(`${edge.to}\n${edge.from}`) ? BOTH_BENDS : ONE_BENDS) {
      const shape = edgeShape(a, b, width, bend);
      if (!shape) continue;
      const pts = Array.from({ length: steps + 1 }, (_, i) => curveAt(a, b, shape.c, shape.t0 + ((shape.t1 - shape.t0) * i) / steps));
      const hits = pts.filter((p) => others.some((o) => inside(p, o, width / 2 + 5))).length;
      if (!best || hits < best.hits) best = { shape, pts, hits };
      if (hits === 0) break;
    }
    if (!best || best.hits > 0) return undefined;
    routed.push({ edge, a, b, shape: best.shape, width, pts: best.pts });
  }

  // The counts, the shortest arrows first: they have the least room.
  const badges = new Map<(typeof routed)[number], Pill>();
  const placed: Pill[] = [];
  for (const r of [...routed].sort((x, y) => Math.hypot(x.b.x - x.a.x, x.b.y - x.a.y) - Math.hypot(y.b.x - y.a.x, y.b.y - y.a.y))) {
    const w = badgeWidth(r.edge.count);
    const strokes = routed.filter((o) => o !== r);
    let pick: { badge: Pill; score: number } | undefined;
    for (const f of BADGE_AT) {
      const p = curveAt(r.a, r.b, r.shape.c, r.shape.t0 + (r.shape.t1 - r.shape.t0) * f);
      const badge = { x: p.x, y: p.y, w, h: BADGE_H };
      const score = clash(badge, all, placed, strokes);
      if (!pick || score < pick.score) pick = { badge, score };
      if (score === 0) break;
    }
    if (!pick || pick.score >= 100) return undefined;
    placed.push(pick.badge);
    badges.set(r, pick.badge);
  }
  const arrows = routed.map((r): MeshArrow => ({ edge: r.edge, d: r.shape.d, head: r.shape.arrow, badge: badges.get(r) as Pill, width: r.width }));
  return { kind: "ring", boxes, arrows, width, height };
}

/** An arrow of the column: its side (1: right, down; -1: left, up), its two boxes' rows and its lane (1: nearest the boxes). */
interface Arc {
  edge: MeshEdge;
  side: 1 | -1;
  from: number;
  to: number;
  lo: number;
  hi: number;
  lane: number;
}

/** The boxes one under another, as wide as the widest as far as the lanes leave room; arrows down on the right, up on the left. */
function columnLayout(order: readonly MeshBox[], edges: readonly MeshEdge[], width: number, height: number): MeshLayout {
  const n = order.length;
  const rowOf = new Map(order.map((b, i) => [b.key, i]));
  const arcs: Arc[] = [];
  for (const edge of edges) {
    const from = rowOf.get(edge.from);
    const to = rowOf.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    arcs.push({ edge, side: to > from ? 1 : -1, from, to, lo: Math.min(from, to), hi: Math.max(from, to), lane: 0 });
  }
  // Lanes: the shortest arrows nearest the boxes; one that spans part of another runs outside it.
  // Two that only meet at a box share a lane: there the one from above meets it higher.
  let lanes = 0;
  for (const side of [1, -1]) {
    const done: Arc[] = [];
    for (const a of arcs.filter((x) => x.side === side).sort((x, y) => x.hi - x.lo - (y.hi - y.lo) || x.lo - y.lo)) {
      for (const b of done) if (b.lo < a.hi && a.lo < b.hi) a.lane = Math.max(a.lane, b.lane);
      a.lane++;
      done.push(a);
      lanes = Math.max(lanes, a.lane);
    }
  }

  const widest = Math.max(0, ...arcs.map((a) => badgeWidth(a.edge.count)));
  const maxW = Math.max(0, ...order.map((b) => b.w));
  const narrowest = Math.min(maxW, MIN_BOX_W);
  const room = (gap: number) => FIRST_LANE + Math.max(0, lanes - 1) * gap + widest / 2 + 4;
  const gap = lanes > 1 && width - 2 * room(LANE_GAP) < narrowest ? Math.max(MIN_LANE_GAP, ((width - narrowest) / 2 - FIRST_LANE - widest / 2 - 4) / (lanes - 1)) : LANE_GAP;
  const boxW = Math.max(narrowest, Math.min(maxW, width - 2 * room(gap)));
  const boxH = Math.max(0, ...order.map((b) => b.h));
  const drawnWidth = Math.max(width, boxW + 2 * room(gap));
  const cx = drawnWidth / 2;
  const rowGap = Math.min(MAX_ROW_GAP, Math.max(ROW_GAP, (height - 2 * MARGIN - n * boxH) / Math.max(1, n - 1)));
  const top = (row: number) => MARGIN + row * (boxH + rowGap);
  const boxes = new Map<string, Pill>(order.map((b, i) => [b.key, { x: cx, y: top(i) + boxH / 2, w: boxW, h: boxH }]));

  // Where the arrows meet a box, on each side: those from or to boxes above first (inner lanes
  // higher), then those from or to boxes below (outer lanes higher), so none crosses another there.
  const ends = new Map<string, { arc: Arc; end: "from" | "to"; up: boolean }[]>();
  for (const arc of arcs) {
    for (const end of ["from", "to"] as const) {
      const key = `${arc[end]} ${arc.side}`;
      const list = ends.get(key) ?? [];
      list.push({ arc, end, up: arc[end === "from" ? "to" : "from"] < arc[end] });
      ends.set(key, list);
    }
  }
  const ports = new Map<Arc, { from: number; to: number }>();
  for (const [key, list] of ends) {
    const y0 = top(Number(key.split(" ")[0]));
    list.sort((x, y) => Number(y.up) - Number(x.up) || (x.up ? x.arc.lane - y.arc.lane : y.arc.lane - x.arc.lane));
    list.forEach((p, i) => {
      const at = ports.get(p.arc) ?? { from: 0, to: 0 };
      at[p.end] = list.length === 1 ? y0 + boxH / 2 : y0 + PORT_INSET + ((boxH - 2 * PORT_INSET) * i) / (list.length - 1);
      ports.set(p.arc, at);
    });
  }

  const r = (v: number) => Math.round(v * 10) / 10;
  const routed = arcs.map((arc) => {
    const { from: y1, to: y2 } = ports.get(arc) ?? { from: 0, to: 0 };
    const s = arc.side;
    const edgeX = cx + (s * boxW) / 2;
    const laneX = edgeX + s * (FIRST_LANE + (arc.lane - 1) * gap);
    const dir = y2 > y1 ? 1 : -1;
    const width = Math.min(COLUMN_STROKE, edgeWidth(arc.edge.count));
    const rad = Math.min(CORNER, Math.abs(y2 - y1) / 2);
    const head = 6 + width * 1.15;
    const half = 3.2 + width * 0.85;
    const tip = edgeX + s;
    const base = tip + s * head;
    // Out of the box, round its lane, back into the other box under the arrowhead (the stroke ends beneath it).
    const d = `M${r(edgeX + s)},${r(y1)} H${r(laneX - s * rad)} Q${r(laneX)},${r(y1)} ${r(laneX)},${r(y1 + dir * rad)} V${r(y2 - dir * rad)} Q${r(laneX)},${r(y2)} ${r(laneX - s * rad)},${r(y2)} H${r(tip + s * head * 0.6)}`;
    // The stroke a count keeps off: both rows out to the lane and the lane itself, a point every 3 px.
    const across = Math.floor(Math.abs(laneX - edgeX) / 3);
    const runs: Run[] = [
      { x: edgeX, y: y1, dx: s * 3, dy: 0, n: across },
      { x: edgeX, y: y2, dx: s * 3, dy: 0, n: across },
      { x: laneX, y: Math.min(y1, y2), dx: 0, dy: 3, n: Math.floor(Math.abs(y2 - y1) / 3) },
    ];
    return { arc, d, head: `M${r(tip)},${r(y2)} L${r(base)},${r(y2 - half)} L${r(base)},${r(y2 + half)} Z`, width, runs, laneX, y1, y2, rad };
  });

  // Each count on its arrow's lane, as near the middle as the other badges and arrows leave room;
  // the shortest lanes first, as they have the least room.
  const all = [...boxes.values()];
  const badges = new Map<(typeof routed)[number], Pill>();
  const placed: Pill[] = [];
  for (const a of [...routed].sort((x, y) => Math.abs(x.y2 - x.y1) - Math.abs(y.y2 - y.y1))) {
    const w = badgeWidth(a.arc.edge.count);
    const lo = Math.min(a.y1, a.y2) + a.rad + BADGE_H / 2 + 1;
    const hi = Math.max(a.y1, a.y2) - a.rad - BADGE_H / 2 - 1;
    const mid = (lo + hi) / 2;
    const strokes = routed.filter((o) => o !== a);
    let pick: { badge: Pill; score: number } | undefined;
    for (let k = 0; Math.ceil(k / 2) * 3 <= (hi - lo) / 2; k++) {
      const badge = { x: a.laneX, y: mid + Math.ceil(k / 2) * 3 * (k % 2 ? -1 : 1), w, h: BADGE_H };
      const score = clash(badge, all, placed, strokes);
      if (!pick || score < pick.score) pick = { badge, score };
      if (score === 0) break;
    }
    const badge = pick?.badge ?? { x: a.laneX, y: mid, w, h: BADGE_H };
    placed.push(badge);
    badges.set(a, badge);
  }
  const arrows = routed.map((a): MeshArrow => ({ edge: a.arc.edge, d: a.d, head: a.head, badge: badges.get(a) as Pill, width: a.width }));
  return { kind: "column", boxes, arrows, width: drawnWidth, height: Math.max(height, 2 * MARGIN + n * boxH + Math.max(0, n - 1) * rowGap) };
}
