import { describe, expect, test } from "bun:test";
import { gripAt, gripsOf, markedBy, middleBox, moveBox, nudgeBox, nudgeStep, onPage, pixelRatio, pointOn, regionCss, regionPixels, resizeBox, within, withinPart } from "./region";

describe("a region marked by keyboard", () => {
  test("the first arrow marks the middle half of the image each way", () => {
    expect(middleBox({ width: 2560, height: 1600 })).toEqual({ x: 640, y: 400, width: 1280, height: 800 });
    expect(middleBox({ width: 3, height: 1 })).toEqual({ x: 1, y: 0, width: 2, height: 1 });
  });
});

// A 1280×800 page drawn whole in a 1000×800 panel at (100, 50): scaled to 1000×625, letterboxed 87.5 px top and bottom.
const letterboxed = { image: { left: 100, top: 137.5, width: 1000, height: 625 }, page: { width: 1280, height: 800 } };
// A user's tab laid out for the panel: one CSS px per client px.
const exact = { image: { left: 0, top: 0, width: 1280, height: 800 }, page: { width: 1280, height: 800 } };

describe("what a drag marks", () => {
  test("a click is the whole page", () => {
    expect(markedBy({ x: 300, y: 300 }, { x: 303, y: 298 }, exact)).toEqual({ kind: "all" });
  });

  test("a drag in any direction marks the same rectangle, in the page's CSS px", () => {
    const down = markedBy({ x: 100, y: 200 }, { x: 420, y: 380 }, exact);
    expect(down).toEqual({ kind: "region", box: { x: 100, y: 200, width: 320, height: 180 } });
    expect(markedBy({ x: 420, y: 380 }, { x: 100, y: 200 }, exact)).toEqual(down);
    expect(markedBy({ x: 100, y: 380 }, { x: 420, y: 200 }, exact)).toEqual(down);
  });

  test("through a scaled, letterboxed picture of the page", () => {
    // Client (100, 137.5) is the page's top left; the picture is 0.78125× the page.
    const m = markedBy({ x: 100 + 250, y: 137.5 + 125 }, { x: 100 + 500, y: 137.5 + 250 }, letterboxed);
    expect(m).toEqual({ kind: "region", box: { x: 320, y: 160, width: 320, height: 160 } });
  });

  test("ends past the picture clamp to the page; a drag only over the letterbox marks nothing", () => {
    expect(markedBy({ x: 0, y: 0 }, { x: 350, y: 262.5 }, letterboxed)).toEqual({ kind: "region", box: { x: 0, y: 0, width: 320, height: 160 } });
    expect(markedBy({ x: 900, y: 600 }, { x: 5000, y: 5000 }, letterboxed)).toEqual({ kind: "region", box: { x: 1024, y: 592, width: 256, height: 208 } });
    expect(markedBy({ x: 200, y: 60 }, { x: 600, y: 130 }, letterboxed)).toEqual({ kind: "none" });
  });

  test("fractions round outward; a sliver marks nothing", () => {
    expect(markedBy({ x: 10.4, y: 20.6 }, { x: 60.2, y: 70.1 }, exact)).toEqual({ kind: "region", box: { x: 10, y: 20, width: 51, height: 51 } });
    expect(markedBy({ x: 10, y: 20 }, { x: 400, y: 25 }, exact)).toEqual({ kind: "none" });
  });
});

describe("adjusting a marked region", () => {
  // A 2× capture of a 1280×800 viewport; the region is a card at (200, 300) CSS px, 240×120.
  const image = { width: 2560, height: 1600 };
  const card = { x: 400, y: 600, width: 480, height: 240 };

  test("a press on the screen lands on the image's own pixels, letterbox and scale undone", () => {
    expect(pointOn({ x: 100 + 500, y: 137.5 + 250 }, letterboxed)).toEqual({ x: 640, y: 320 });
    expect(within({ x: 400, y: 840 }, card)).toBe(true);
    expect(within({ x: 399, y: 700 }, card)).toBe(false);
  });

  test("a press takes the nearest grip within reach; a small region shows only its corners", () => {
    const rect = { left: 100, top: 100, width: 200, height: 120 };
    expect(gripAt({ x: 300, y: 220 }, rect, 14, 56)).toBe("se");
    expect(gripAt({ x: 290, y: 212 }, rect, 14, 56)).toBe("se");
    expect(gripAt({ x: 200, y: 101 }, rect, 14, 56)).toBe("n");
    expect(gripAt({ x: 280, y: 160 }, rect, 14, 56)).toBeNull();
    // A finger reaches further: 20 px off the corner is still the corner.
    expect(gripAt({ x: 316, y: 232 }, rect, 14, 56)).toBeNull();
    expect(gripAt({ x: 316, y: 232 }, rect, 22, 56)).toBe("se");
    const small = { left: 100, top: 100, width: 40, height: 30 };
    expect(gripsOf(small, 56)).toEqual(["nw", "ne", "se", "sw"]);
    expect(gripAt({ x: 112, y: 100 }, small, 22, 56)).toBe("nw");
    expect(gripsOf({ ...small, width: 60 }, 56)).toEqual(["nw", "n", "ne", "se", "s", "sw"]);
  });

  test("moving keeps its size and stops at the image's edges", () => {
    expect(moveBox(card, -50.4, 20.6, image)).toEqual({ x: 350, y: 621, width: 480, height: 240 });
    expect(moveBox(card, -9999, 9999, image)).toEqual({ x: 0, y: 1360, width: 480, height: 240 });
    expect(moveBox(card, 9999, -9999, image)).toEqual({ x: 2080, y: 0, width: 480, height: 240 });
  });

  test("a corner grip moves its two sides, an edge grip one; the others stay", () => {
    expect(resizeBox(card, "se", 100, 40, image)).toEqual({ x: 400, y: 600, width: 580, height: 280 });
    expect(resizeBox(card, "nw", -100, -40, image)).toEqual({ x: 300, y: 560, width: 580, height: 280 });
    expect(resizeBox(card, "e", 100, 999, image)).toEqual({ x: 400, y: 600, width: 580, height: 240 });
    expect(resizeBox(card, "n", 999, -40, image)).toEqual({ x: 400, y: 560, width: 480, height: 280 });
  });

  test("a side stops short of the one opposite and at the image's edge", () => {
    expect(resizeBox(card, "w", 9999, 0, image)).toEqual({ x: 872, y: 600, width: 8, height: 240 });
    expect(resizeBox(card, "s", 0, -9999, image)).toEqual({ x: 400, y: 600, width: 480, height: 8 });
    expect(resizeBox(card, "ne", 9999, -9999, image)).toEqual({ x: 400, y: 0, width: 2160, height: 840 });
    expect(resizeBox({ x: 2, y: 2, width: 4, height: 4 }, "nw", -10, -10, image)).toEqual({ x: 0, y: 0, width: 6, height: 6 });
  });

  test("arrows nudge by a CSS px of the page (ten with Shift); with Alt they move the right or bottom side", () => {
    expect(nudgeStep(2, false)).toBe(2);
    expect(nudgeStep(2, true)).toBe(20);
    expect(nudgeStep(0.4, false)).toBe(1);
    expect(nudgeBox(card, "ArrowLeft", 2, false, image)).toEqual({ ...card, x: 398 });
    expect(nudgeBox(card, "ArrowDown", 20, false, image)).toEqual({ ...card, y: 620 });
    expect(nudgeBox(card, "ArrowRight", 2, true, image)).toEqual({ ...card, width: 482 });
    expect(nudgeBox(card, "ArrowUp", 20, true, image)).toEqual({ ...card, height: 220 });
    expect(nudgeBox({ ...card, x: 0 }, "ArrowLeft", 20, false, image)).toEqual({ ...card, x: 0 });
  });
});

describe("screenshot pixels and CSS px", () => {
  test("a device pixel ratio of 2: twice the pixels, rounded outward", () => {
    const viewport = { width: 1280, height: 800 };
    const image = { width: 2560, height: 1600 };
    expect(regionPixels({ x: 10.5, y: 20.2, width: 100, height: 50 }, viewport, image)).toEqual({ x: 21, y: 40, width: 200, height: 101 });
    expect(pixelRatio(viewport, image)).toBe(2);
  });

  test("Windows at 125 % and a zoomed panel: whatever the screenshot's pixels per CSS px are", () => {
    const viewport = { width: 1024, height: 640 };
    const image = { width: 1280, height: 800 };
    const px = regionPixels({ x: 100, y: 100, width: 200, height: 120 }, viewport, image);
    expect(px).toEqual({ x: 125, y: 125, width: 250, height: 150 });
    expect(regionCss(px, viewport, image)).toEqual({ x: 100, y: 100, width: 200, height: 120 });
    expect(pixelRatio(viewport, image)).toBe(1.25);
  });

  test("a region reaching past the screenshot is cut to it, and never empty", () => {
    const viewport = { width: 1280, height: 800 };
    const image = { width: 2560, height: 1600 };
    expect(regionPixels({ x: 1200, y: 760, width: 200, height: 200 }, viewport, image)).toEqual({ x: 2400, y: 1520, width: 160, height: 80 });
    expect(regionPixels({ x: 1280, y: 800, width: 0, height: 0 }, viewport, image)).toEqual({ x: 2559, y: 1599, width: 1, height: 1 });
  });

  test("a crop of a region's image is a crop of the whole screenshot", () => {
    const region = { x: 200, y: 100, width: 640, height: 360 };
    expect(withinPart({ x: 40, y: 20, width: 100, height: 50 }, region)).toEqual({ x: 240, y: 120, width: 100, height: 50 });
    expect(withinPart({ x: 40, y: 20, width: 100, height: 50 }, null)).toEqual({ x: 40, y: 20, width: 100, height: 50 });
  });

  test("on the page: the viewport's region plus where it was scrolled to", () => {
    expect(onPage({ x: 40, y: 120, width: 320, height: 180 }, { x: 0, y: 1200.4 })).toEqual({ x: 40, y: 1320, width: 320, height: 180 });
    expect(onPage({ x: 40, y: 120, width: 320, height: 180 }, undefined)).toEqual({ x: 40, y: 120, width: 320, height: 180 });
  });
});
