/**
 * A tab kept to one origin (an agent's preview, docs/architecture.md §6.37): the panel pauses each
 * document request of the tab before it leaves (`Fetch.enable` with {@link KEPT_PATTERNS} on its
 * session) and lets one go only when it stays: a frame's document, or a top-level navigation within
 * the origin. A redirect, a script setting `location`, a link or a form to anywhere else is refused
 * before a byte goes out, and the panel offers that address in a new tab instead.
 */

/** What a kept tab's session pauses: every document request, before it is sent (redirects too, each hop). */
export const KEPT_PATTERNS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" as const }];

/** The origin a tab is kept to: its opening address's (`http://127.0.0.1:49152`); null for an address without one (`about:blank`, `data:`). */
export function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** How a bar names where a page tried to go: its origin, else its scheme (`data:`), never the page-chosen rest. */
export function shownOrigin(url: string): string {
  try {
    const u = new URL(url);
    return u.origin === "null" ? u.protocol : u.origin;
  } catch {
    return "another address";
  }
}

/**
 * Where a top-level navigation to `url` of a tab kept to `origin` goes when it leaves it, as
 * {@link shownOrigin} names it; null when it stays: the same origin, or `about:blank`, which loads
 * nothing (and is never paused).
 */
export function leavesOrigin(url: string, origin: string): string | null {
  if (url === "about:blank" || originOf(url) === origin) return null;
  return shownOrigin(url);
}

/** A document request the kept tab's session paused (`Fetch.requestPaused`). */
export interface PausedDocument {
  request: { url: string };
  /** The frame it loads in: a tab's main frame has the tab's id. */
  frameId: string;
  resourceType: string;
}

/**
 * Whether a request paused in tab `tabId` (kept to `origin`, if at all) is refused: a top-level
 * document off the origin. Returns the origin it went for, as the bar names it; null lets it go (a
 * frame's document, the same origin, a tab no longer kept).
 */
export function refusedNavigation(p: PausedDocument, tabId: string, origin: string | undefined): string | null {
  if (origin === undefined || p.frameId !== tabId || p.resourceType !== "Document") return null;
  return leavesOrigin(p.request.url, origin);
}
