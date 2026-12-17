import { flushCoreEvents, getTranscript, loadOlder } from "@/core";

/**
 * Pages older rows of a session into the store until row `id` is loaded: in one step sized from
 * where the host has the row (`index` of `rows`) when known, else a few pages. Find reaches an older
 * match so, and a presented page its older form answers (`artifacts/formSend.ts`).
 */
export async function loadUntil(key: string, id: string, index: number | undefined, rows: number | undefined): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    flushCoreEvents();
    const t = getTranscript(key);
    if (t.items.some((it) => it.id === id)) return true;
    if (!t.hasMore) return false;
    const want = index != null && rows != null ? rows - t.items.length - index + 20 : 300;
    await loadOlder(key, Math.min(2000, Math.max(100, want)));
    flushCoreEvents();
    // Another page was already on its way (the user scrolled up): wait for it (the lib target predates Promise.withResolvers).
    if (getTranscript(key).items.length === t.items.length) await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }
  return false;
}
