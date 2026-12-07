import { describe, expect, test } from "bun:test";
import type { Pill } from "./graph";
import type { MeshEdge } from "./mesh";
import { type MeshBox, type MeshLayout, meshLayout, meshOrder } from "./meshLayout";

type Pt = { x: number; y: number };

/** A stroke's points: its commands (absolute M, L, H, V, Q, as the layout writes them) every couple of pixels. */
function strokePoints(d: string): Pt[] {
  const tokens = d.match(/[MLHVQZ]|-?\d+(?:\.\d+)?/g) ?? [];
  const pts: Pt[] = [];
  let cur = { x: 0, y: 0 };
  let i = 0;
  const num = () => Number(tokens[i++]);
  const line = (to: Pt) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - cur.x, to.y - cur.y) / 2));
    for (let k = 1; k <= steps; k++) pts.push({ x: cur.x + ((to.x - cur.x) * k) / steps, y: cur.y + ((to.y - cur.y) * k) / steps });
    cur = to;
  };
  while (i < tokens.length) {
    const c = tokens[i++];
    if (c === "M") {
      cur = { x: num(), y: num() };
      pts.push(cur);
    } else if (c === "L") line({ x: num(), y: num() });
    else if (c === "H") line({ x: num(), y: cur.y });
    else if (c === "V") line({ x: cur.x, y: num() });
    else if (c === "Q") {
      const q = { x: num(), y: num() };
      const to = { x: num(), y: num() };
      for (let k = 1; k <= 60; k++) {
        const t = k / 60;
        const u = 1 - t;
        pts.push({ x: u * u * cur.x + 2 * u * t * q.x + t * t * to.x, y: u * u * cur.y + 2 * u * t * q.y + t * t * to.y });
      }
      cur = to;
    }
  }
  return pts;
}

const inBox = (p: Pt, b: Pill) => Math.abs(p.x - b.x) < b.w / 2 - 0.5 && Math.abs(p.y - b.y) < b.h / 2 - 0.5;
const overlaps = (a: Pill, b: Pill) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
/** How far `p` is from box `b` (0 on or in it). */
const gap = (p: Pt, b: Pill) => Math.hypot(Math.max(0, Math.abs(p.x - b.x) - b.w / 2), Math.max(0, Math.abs(p.y - b.y) - b.h / 2));

/** What makes the graph hard to read, in words: an arrow through a box (its own or another's), an arrowhead off its box, a count on a box or another count, anything past the canvas's sides. */
function unreadable(layout: MeshLayout, width: number): string[] {
  const out: string[] = [];
  const boxes = [...layout.boxes];
  for (const [key, b] of boxes) if (b.x - b.w / 2 < 0 || b.x + b.w / 2 > width) out.push(`${key} past the sides`);
  for (const a of layout.arrows) {
    const name = `${a.edge.from}→${a.edge.to}`;
    for (const [key, b] of boxes) if (strokePoints(a.d).some((p) => inBox(p, b))) out.push(`${name} runs through ${key}`);
    const [tx = Number.NaN, ty = Number.NaN] = (a.head.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
    const target = layout.boxes.get(a.edge.to);
    if (!target || gap({ x: tx, y: ty }, target) > 6) out.push(`${name}'s head is off ${a.edge.to}`);
    for (const [key, b] of boxes) if (overlaps(a.badge, b)) out.push(`${name}'s count on ${key}`);
    for (const o of layout.arrows) if (o !== a && overlaps(a.badge, o.badge)) out.push(`${name}'s count on ${o.edge.from}→${o.edge.to}'s`);
    if (a.badge.x - a.badge.w / 2 < 0 || a.badge.x + a.badge.w / 2 > width) out.push(`${name}'s count past the sides`);
  }
  return out;
}

const edge = (from: string, to: string, count = 1, failed = 0): MeshEdge => ({ from, to, count, last: 0, failed });

// The demo's mesh: busiest first, as meshGraph ranks them; "Release checklist" is the long name.
const demo: MeshBox[] = [
  { key: "limits", w: 128, h: 46 },
  { key: "quota", w: 126, h: 46 },
  { key: "pool", w: 122, h: 46 },
  { key: "rc", w: 196, h: 46 },
  { key: "ci", w: 120, h: 46 },
];
const demoEdges = [edge("limits", "quota", 2), edge("quota", "limits"), edge("limits", "pool"), edge("pool", "limits", 1, 1), edge("rc", "ci"), edge("ci", "rc")];

describe("the agent mesh's graph", () => {
  test("instances that talk sit next to each other, round the ring and down the column; the busiest tops the ring", () => {
    const ring = meshOrder(demo, demoEdges, true).map((b) => b.key);
    const column = meshOrder(demo, demoEdges, false).map((b) => b.key);
    const apart = (order: string[], a: string, b: string) => Math.abs(order.indexOf(a) - order.indexOf(b));
    for (const [a, b] of [
      ["limits", "quota"],
      ["limits", "pool"],
      ["rc", "ci"],
    ] as const) {
      expect([1, demo.length - 1]).toContain(apart(ring, a, b));
      expect(apart(column, a, b)).toBe(1);
    }
    expect(ring[0]).toBe("limits");
  });

  test("a wide canvas: a ring, every arrow clear of every box, each count on its own", () => {
    const layout = meshLayout(demo, demoEdges, 1376, 640);
    expect(layout.kind).toBe("ring");
    expect(layout.arrows).toHaveLength(demoEdges.length);
    expect(unreadable(layout, 1376)).toEqual([]);
  });

  test("a phone: a column within the width, arrows down on the right and up on the left, clear of every box", () => {
    const layout = meshLayout(demo, demoEdges, 366, 560);
    expect(layout.kind).toBe("column");
    expect(unreadable(layout, 366)).toEqual([]);
    const boxes = [...layout.boxes.values()];
    expect(new Set(boxes.map((b) => b.w)).size).toBe(1);
    for (const a of layout.arrows) {
      const from = layout.boxes.get(a.edge.from) as Pill;
      const to = layout.boxes.get(a.edge.to) as Pill;
      const right = strokePoints(a.d).every((p) => p.x >= from.x + from.w / 2);
      expect(right).toBe(to.y > from.y);
    }
  });

  test("a hub that writes to everyone and hears back, on a phone, a short canvas and a wide one", () => {
    const keys = ["hub", "a", "b", "c", "d", "e", "f", "g"];
    const boxes = keys.map((key) => ({ key, w: key === "hub" ? 150 : 170, h: 46 }));
    const edges = keys.slice(1).flatMap((k, i) => [edge("hub", k, i + 1), edge(k, "hub", 12)]);
    const phone = meshLayout(boxes, edges, 366, 560);
    expect(phone.kind).toBe("column");
    expect(unreadable(phone, 366)).toEqual([]);
    // Too tight for the ring's boxes: the column, scrolling.
    const short = meshLayout(boxes, edges, 600, 260);
    expect(short.kind).toBe("column");
    expect(short.height).toBeGreaterThan(260);
    expect(unreadable(short, 600)).toEqual([]);
    const low = meshLayout(boxes, edges, 760, 300);
    expect(unreadable(low, 760)).toEqual([]);
    const wide = meshLayout(boxes, edges, 1376, 760);
    expect(wide.kind).toBe("ring");
    expect(unreadable(wide, 1376)).toEqual([]);
  });

  test("two instances side by side, both ways", () => {
    const layout = meshLayout(demo.slice(0, 2), [edge("limits", "quota", 3), edge("quota", "limits", 2)], 900, 500);
    const [a, b] = [...layout.boxes.values()] as [Pill, Pill];
    expect(a.y).toBe(b.y);
    expect(unreadable(layout, 900)).toEqual([]);
  });

  test("more lanes than a phone has room for: the column scrolls sideways instead of cutting counts off", () => {
    const keys = Array.from({ length: 12 }, (_, i) => `agent${i}`);
    const boxes = keys.map((key) => ({ key, w: 150, h: 46 }));
    const edges = keys.flatMap((a, i) => keys.flatMap((b, j) => (i === j ? [] : [edge(a, b, 10 + i + j)])));
    const layout = meshLayout(boxes, edges, 366, 560);
    expect(layout.kind).toBe("column");
    expect(layout.width).toBeGreaterThan(366);
    expect(unreadable(layout, layout.width)).toEqual([]);
    expect(meshLayout(demo, demoEdges, 366, 560).width).toBe(366);
  });
});
