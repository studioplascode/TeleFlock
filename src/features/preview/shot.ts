/**
 * A capture of what the user saw in a preview, as the send sheet holds it: the image as captured
 * (the TeleFlock Browser captures the whole viewport, the Android preview window the part the user
 * marked), what it pictures (the viewport in CSS px, the scroll offset, the part), and the crop the
 * user chose on it. Pure: the sheet and the tests share it.
 */
import type { SeenPage } from "./message";
import { type Box, type Point, type Size, pixelRatio, regionCss } from "./region";

export interface Shot {
  /** Base64 of the image as captured, and its type. */
  data: string;
  mime: string;
  /** The image's pixels. */
  image: Size;
  /** The viewport the user saw, CSS px. */
  viewport: Size;
  /** Where the page was scrolled to, CSS px. */
  scroll?: Point;
  /** The part of the viewport the image is (the Android window crops while capturing), CSS px; absent: all of it. */
  part?: Box;
  /** When it was taken (epoch ms). */
  at: number;
}

/** The pixel size a PNG says it has (its IHDR), from its base64; null for anything else. */
export function pngSize(base64: string): Size | null {
  let head: string;
  try {
    head = atob(base64.slice(0, 32));
  } catch {
    return null;
  }
  if (head.length < 24 || head.slice(1, 4) !== "PNG" || head.slice(12, 16) !== "IHDR") return null;
  const u32 = (at: number) => ((head.charCodeAt(at) << 24) | (head.charCodeAt(at + 1) << 16) | (head.charCodeAt(at + 2) << 8) | head.charCodeAt(at + 3)) >>> 0;
  const width = u32(16);
  const height = u32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** A crop that keeps the whole image is no crop. */
export function effectiveCrop(crop: Box | null, image: Size): Box | null {
  if (!crop) return null;
  return crop.x <= 0 && crop.y <= 0 && crop.width >= image.width && crop.height >= image.height ? null : crop;
}

/** The pixels sent: the crop, else the whole image. */
export function sentSize(shot: Pick<Shot, "image">, crop: Box | null): Size {
  return crop ? { width: crop.width, height: crop.height } : shot.image;
}

/** What the area the image pictures is, CSS px of the viewport: its part, else the whole viewport. */
function area(shot: Pick<Shot, "viewport" | "part">): Box {
  return shot.part ?? { x: 0, y: 0, width: shot.viewport.width, height: shot.viewport.height };
}

/** The part of the viewport the sent image shows, CSS px; absent: all of it. */
export function sentRegion(shot: Pick<Shot, "image" | "viewport" | "part">, crop: Box | null): Box | undefined {
  if (!crop) return shot.part;
  const a = area(shot);
  const css = regionCss(crop, { width: a.width, height: a.height }, shot.image);
  return { x: a.x + css.x, y: a.y + css.y, width: css.width, height: css.height };
}

/** What the message says about the page and the image: the address, the server, the viewport, the region, the ratio. */
export function seenPage(shot: Shot | null, crop: Box | null, url: string, server: string | undefined): SeenPage {
  if (!shot) return { url, ...(server ? { server } : {}), noImage: true };
  const a = area(shot);
  const region = sentRegion(shot, crop);
  return {
    url,
    ...(server ? { server } : {}),
    viewport: shot.viewport,
    ...(shot.scroll ? { scroll: shot.scroll } : {}),
    ratio: pixelRatio({ width: a.width, height: a.height }, shot.image),
    ...(region ? { region } : {}),
  };
}
