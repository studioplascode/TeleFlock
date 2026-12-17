/**
 * Pure models of the panel's extensions: which addresses are the Chrome Web Store's and which
 * extension a store page or an extension's own page names, what the store hook reports, which
 * pinned extensions the toolbar shows, and what the Extensions menu says about one.
 */
import type { BrowserExtension } from "@/core/gen";

const EXTENSION_ID = /^[a-p]{32}$/;

/** The Chrome Web Store's pages (`chromewebstore.google.com`, the older `chrome.google.com/webstore`). */
export function isStoreUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "chromewebstore.google.com" || (u.hostname === "chrome.google.com" && u.pathname.startsWith("/webstore")));
  } catch {
    return false;
  }
}

/** The extension a Chrome Web Store detail page shows (`/detail/<name>/<id>`), else null. */
export function storeExtensionId(url: string): string | null {
  if (!isStoreUrl(url)) return null;
  const parts = new URL(url).pathname.split("/").filter(Boolean);
  const at = parts.indexOf("detail");
  return at < 0 ? null : (parts.slice(at + 1).find((p) => EXTENSION_ID.test(p)) ?? null);
}

/** An extension's own page (`chrome-extension://<id>/…`): its id and path, else null. */
export function extensionPage(url: string): { id: string; path: string } | null {
  const m = /^chrome-extension:\/\/([a-p]{32})\/([^?#]*)/.exec(url);
  return m?.[1] != null ? { id: m[1], path: m[2] ?? "" } : null;
}

/** What the store hook reports (`{"id": …}`, `STORE_BINDING`): the extension id, when it is one. */
export function storeInstallId(payload: string): string | null {
  try {
    const v: unknown = JSON.parse(payload);
    const id = v && typeof v === "object" && "id" in v ? v.id : undefined;
    return typeof id === "string" && EXTENSION_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The toolbar's pinned extensions: the pinned ones still listed that have a toolbar button, in pin order, at most `max`. */
export function pinnedButtons(items: readonly BrowserExtension[], pinned: readonly string[], max: number): BrowserExtension[] {
  const out: BrowserExtension[] = [];
  for (const id of pinned) {
    if (out.length >= max) break;
    const e = items.find((x) => x.id === id);
    if (e?.action) out.push(e);
  }
  return out;
}

/** What the menu says under an extension's name about its state, when anything. */
export function extensionNote(e: BrowserExtension): string | null {
  if (e.error) return e.error;
  if (!e.enabled) return "Turned off in the browser's own window";
  if (e.held) return `${e.held.version} wants new permissions`;
  if (e.update) return `${e.update} loads when the browser starts next`;
  return null;
}
