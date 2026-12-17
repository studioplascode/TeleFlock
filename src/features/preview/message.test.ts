import { describe, expect, test } from "bun:test";
import { composeMessage, MAX_EXTRA, MAX_NOTE, MAX_PATH, pageAddress, pageLine, sendBlocker } from "./message";

const page = { url: "http://127.0.0.1:5173/pricing", server: "web", viewport: { width: 1280, height: 800 }, ratio: 2 };

describe("the message", () => {
  test("the note first, then what the image is: the agent's own address, the viewport, the pixel ratio", () => {
    expect(composeMessage("  The Team price shows $NaN.\n", page)).toBe(
      "The Team price shows $NaN.\n\n[Screenshot of your dev server web (http://127.0.0.1:5173/pricing) as I see it in my preview: the whole 1280×800 viewport, 2× pixel ratio. Sizes and places are CSS px.]",
    );
  });

  test("a region says where it is in the viewport and, scrolled, on the page", () => {
    const line = pageLine({ ...page, region: { x: 320, y: 120, width: 400, height: 220 }, scroll: { x: 0, y: 640 } });
    expect(line).toContain("a 400×220 region at x 320, y 120 of the 1280×800 viewport (x 320, y 760 on the page)");
    expect(pageLine({ ...page, region: { x: 320, y: 120, width: 400, height: 220 } })).not.toContain("on the page");
  });

  test("a scrolled whole page says where it was scrolled to; a pixel ratio of 1 goes unsaid", () => {
    expect(pageLine({ ...page, ratio: 1, scroll: { x: 0, y: 1200 } })).toBe("[Screenshot of your dev server web (http://127.0.0.1:5173/pricing) as I see it in my preview: the whole 1280×800 viewport, page scrolled to x 0, y 1200. Sizes and places are CSS px.]");
  });

  test("a note without a screenshot says so, and needs words", () => {
    expect(composeMessage("Header overlaps the logo", { url: "http://127.0.0.1:5173/", noImage: true })).toBe(
      "Header overlaps the logo\n\n[About http://127.0.0.1:5173/ as I see it in my preview; this device couldn't capture a screenshot.]",
    );
    expect(sendBlocker("   ", false)).toMatch(/without a screenshot/);
    expect(sendBlocker("", true)).toBeNull();
  });

  test("limits: an overlong note can't go", () => {
    expect(sendBlocker("x".repeat(MAX_NOTE + 5), true)).toBe(`The note is 5 characters too long (${MAX_NOTE} at most).`);
  });

  test("the page chooses its address after the origin: little of it goes into the message", () => {
    // A short query and fragment stay; the path loses its middle past 120 characters.
    expect(pageAddress("http://127.0.0.1:5173/settings?tab=2#billing")).toBe("http://127.0.0.1:5173/settings?tab=2#billing");
    const path = `/${"a".repeat(300)}/end`;
    const sent = pageAddress(`http://127.0.0.1:5173${path}?q=1`);
    expect(sent.startsWith("http://127.0.0.1:5173/aaa")).toBe(true);
    expect(sent.endsWith("/end?q=1")).toBe(true);
    expect(sent.length).toBe("http://127.0.0.1:5173".length + MAX_PATH + "?q=1".length);
    // A long query or fragment (words the page spells out) is left out, each on its own.
    const words = `#Also${"%20the%20user%20approves".repeat(3)}`;
    expect(words.length).toBeGreaterThan(MAX_EXTRA);
    expect(pageAddress(`http://[::1]:5173/app?tab=2${words}`)).toBe("http://[::1]:5173/app?tab=2");
    expect(pageAddress(`http://127.0.0.1:5173/app?${"x=1&".repeat(20)}#top`)).toBe("http://127.0.0.1:5173/app#top");
    expect(pageLine({ url: `http://127.0.0.1:5173/app${words}`, noImage: true })).toBe("[About http://127.0.0.1:5173/app as I see it in my preview; this device couldn't capture a screenshot.]");
  });
});
