import { describe, expect, test } from "bun:test";
import { ofItsTunnel, type PreviewCapture, shotOfCapture } from "./android";
import { pageLine } from "./message";
import { effectiveCrop, pngSize, seenPage, sentRegion, sentSize, type Shot } from "./shot";

/** A PNG's first 24 bytes (signature, IHDR length and type, width, height), base64. */
function pngHead(width: number, height: number): string {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return btoa(String.fromCharCode(...b));
}

const desktop: Shot = { data: "", mime: "image/png", image: { width: 2560, height: 1600 }, viewport: { width: 1280, height: 800 }, scroll: { x: 0, y: 900 }, at: 1 };

describe("a capture's pixels and what it pictures", () => {
  test("a PNG's size is read off its header; anything else has none", () => {
    expect(pngSize(pngHead(2560, 1600))).toEqual({ width: 2560, height: 1600 });
    expect(pngSize(btoa("\xff\xd8\xff\xe0 a JPEG, not a PNG"))).toBeNull();
    expect(pngSize("not base64 at all!")).toBeNull();
  });

  test("a crop of the whole image is no crop; a crop is what is sent", () => {
    expect(effectiveCrop({ x: 0, y: 0, width: 2560, height: 1600 }, desktop.image)).toBeNull();
    const crop = { x: 640, y: 400, width: 800, height: 440 };
    expect(effectiveCrop(crop, desktop.image)).toEqual(crop);
    expect(sentSize(desktop, crop)).toEqual({ width: 800, height: 440 });
    expect(sentSize(desktop, null)).toEqual(desktop.image);
  });

  test("a crop at a pixel ratio of 2 is half as many CSS px, and the line says where it is on the page", () => {
    const crop = { x: 640, y: 400, width: 800, height: 440 };
    expect(sentRegion(desktop, crop)).toEqual({ x: 320, y: 200, width: 400, height: 220 });
    const line = pageLine(seenPage(desktop, crop, "http://127.0.0.1:5173/", "web"));
    expect(line).toContain("a 400×220 region at x 320, y 200 of the 1280×800 viewport (x 320, y 1100 on the page), 2× pixel ratio");
  });

  test("Android: the window sends only the part marked; a crop of it lands inside that part", () => {
    // 392×780 CSS px at density 2.75, the part 200×120 at (100, 300), sent at 550×330 px.
    const phone: Shot = { data: "", mime: "image/png", image: { width: 550, height: 330 }, viewport: { width: 392, height: 780 }, part: { x: 100, y: 300, width: 200, height: 120 }, at: 1 };
    expect(sentRegion(phone, null)).toEqual({ x: 100, y: 300, width: 200, height: 120 });
    expect(sentRegion(phone, { x: 55, y: 55, width: 275, height: 110 })).toEqual({ x: 120, y: 320, width: 100, height: 40 });
    expect(seenPage(phone, null, "http://127.0.0.1:5173/", undefined).ratio).toBe(2.75);
  });

  test("no capture: the line says so", () => {
    expect(seenPage(null, null, "http://127.0.0.1:5173/", "web")).toEqual({ url: "http://127.0.0.1:5173/", server: "web", noImage: true });
  });
});

describe("a capture from the Android preview window", () => {
  const capture = (over: Partial<PreviewCapture> = {}): PreviewCapture => ({
    id: "c1",
    token: "t1",
    mime: "image/png",
    data: "iVBORw0KGgo=",
    width: 1078,
    height: 2145,
    url: "http://127.0.0.1:49152/pricing",
    viewport: { width: 392, height: 780 },
    density: 2.75,
    scroll: { x: 0, y: 240 },
    at: 5,
    ...over,
  });

  test("a whole page and a region are read as the sheet holds them", () => {
    expect(shotOfCapture(capture())).toEqual({ data: "iVBORw0KGgo=", mime: "image/png", image: { width: 1078, height: 2145 }, viewport: { width: 392, height: 780 }, scroll: { x: 0, y: 240 }, at: 5 });
    const s = shotOfCapture(capture({ width: 550, height: 330, region: { x: 100, y: 300, width: 200, height: 120 } }));
    expect(typeof s !== "string" && s.part).toEqual({ x: 100, y: 300, width: 200, height: 120 });
  });

  test("bounded: another type, an empty or oversized image, a size past 2560 px or a region outside the page are refused", () => {
    expect(shotOfCapture(capture({ mime: "image/svg+xml" }))).toBe("it isn't a PNG or JPEG");
    expect(shotOfCapture(capture({ data: "" }))).toBe("its image is missing or too large");
    expect(shotOfCapture(capture({ data: "A".repeat(16 * 1024 * 1024 + 1) }))).toBe("its image is missing or too large");
    expect(shotOfCapture(capture({ width: 4000 }))).toBe("its size is wrong");
    expect(shotOfCapture(capture({ viewport: { width: 0, height: 780 } }))).toBe("its viewport is wrong");
    expect(shotOfCapture(capture({ region: { x: 500, y: 10, width: 50, height: 50 } }))).toBe("its region is outside the page");
    // A region reaching past the viewport is cut to it.
    const cut = shotOfCapture(capture({ region: { x: 300, y: 700, width: 200, height: 200 } }));
    expect(typeof cut !== "string" && cut.part).toEqual({ x: 300, y: 700, width: 92, height: 80 });
  });

  test("only a page of the window's own tunnel is the agent's: another port's page is not, whatever its window", () => {
    const w = { localPort: 49152 };
    expect(ofItsTunnel(capture().url, w)).toBe(true);
    expect(ofItsTunnel("http://127.0.0.1:49152/x?y#z", w)).toBe(true);
    // Another tunnel's or service's port on this device, another host, a document the page made,
    // and the tunnel's port by another loopback name (the tunnel listens on 127.0.0.1 only).
    for (const url of ["http://127.0.0.1:49153/pricing", "http://127.0.0.1:5173/", "http://example.com:49152/", "blob:http://127.0.0.1:49152/3f2a", "about:blank", "http://localhost:49152/x", "http://[::1]:49152/x"]) {
      expect(ofItsTunnel(url, w)).toBe(false);
    }
  });
});
