/**
 * What Send what you see sends: the user's note, then one line that tells the agent what the image
 * is (its own dev server's page, the address it knows it by, the viewport and the region shown), or
 * that no image came. The sheet shows exactly this text above the Send button.
 */
import { type Box, type Point, type Size, onPage } from "./region";

/** Characters of a note at most (a dictated note stays far below). */
export const MAX_NOTE = 8000;
/** Characters of the page's path kept (its middle goes): the page chooses it, so little of it is sent. */
export const MAX_PATH = 120;
/** A query or fragment is sent only up to this long (the page chooses them too). */
export const MAX_EXTRA = 40;

/** What the line says about the page the user saw. */
export interface SeenPage {
  /** The page's address as the agent knows it (`http://127.0.0.1:5173/settings`). */
  url: string;
  /** omp's name for the dev server (`web`), when it says something. */
  server?: string;
  /** The viewport the user saw, CSS px. */
  viewport?: Size;
  /** Where the page was scrolled to, CSS px. */
  scroll?: Point;
  /** The capture's pixels per CSS px (its device pixel ratio). */
  ratio?: number;
  /** The part of the viewport the image shows, CSS px; absent: all of it. */
  region?: Box;
  /** No image: the device couldn't capture the preview. */
  noImage?: boolean;
}

/** A text cut in its middle to `max` characters. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.6);
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`;
}

/**
 * The page's address as the message gives it: its origin and path, the path cut in its middle to
 * [`MAX_PATH`]; its query and its fragment only when each is at most [`MAX_EXTRA`] characters. The
 * page chooses everything after the origin, and it lands in the user's own message.
 */
export function pageAddress(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return clipMiddle(url.trim(), MAX_PATH);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return clipMiddle(url.trim(), MAX_PATH);
  const short = (part: string) => (part.length <= MAX_EXTRA ? part : "");
  return `${u.origin}${clipMiddle(u.pathname, MAX_PATH)}${short(u.search)}${short(u.hash)}`;
}

const px = (s: Size) => `${Math.round(s.width)}×${Math.round(s.height)}`;

/** The line about the page: what the image is, or that there is none. */
export function pageLine(p: SeenPage): string {
  const url = pageAddress(p.url);
  const of = p.server ? `your dev server ${p.server} (${url})` : url;
  if (p.noImage) return `[About ${of} as I see it in my preview; this device couldn't capture a screenshot.]`;
  const parts: string[] = [];
  if (p.region && p.viewport) {
    const page = onPage(p.region, p.scroll);
    const scrolled = page.x !== p.region.x || page.y !== p.region.y;
    parts.push(`a ${px(p.region)} region at x ${p.region.x}, y ${p.region.y} of the ${px(p.viewport)} viewport${scrolled ? ` (x ${page.x}, y ${page.y} on the page)` : ""}`);
  } else if (p.viewport) {
    const sy = Math.round(p.scroll?.y ?? 0);
    const sx = Math.round(p.scroll?.x ?? 0);
    parts.push(`the whole ${px(p.viewport)} viewport${sx || sy ? `, page scrolled to x ${sx}, y ${sy}` : ""}`);
  }
  if (p.ratio && p.ratio !== 1) parts.push(`${p.ratio}× pixel ratio`);
  return `[Screenshot of ${of} as I see it in my preview${parts.length ? `: ${parts.join(", ")}` : ""}. Sizes and places are CSS px.]`;
}

/** The message: the note (trimmed), a blank line, then the page line. */
export function composeMessage(note: string, page: SeenPage): string {
  const n = note.trim();
  return n ? `${n}\n\n${pageLine(page)}` : pageLine(page);
}

/** Why it can't be sent yet, if it can't: an empty note-only message, or a note past [`MAX_NOTE`]. */
export function sendBlocker(note: string, hasImage: boolean): string | null {
  if (note.length > MAX_NOTE) return `The note is ${note.length - MAX_NOTE} characters too long (${MAX_NOTE} at most).`;
  if (!hasImage && !note.trim()) return "Write what you see: without a screenshot the note is the message.";
  return null;
}
