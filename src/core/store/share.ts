type Parts = Record<string, unknown>;

/** Both objects, or both arrays. */
const alike = (a: unknown, b: unknown): boolean => typeof a === "object" && typeof b === "object" && a !== null && b !== null && Array.isArray(a) === Array.isArray(b);

/** Whether two values of plain data (what JSON carries) say the same. */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!alike(a, b)) return false;
  let more = 0;
  for (const k in b as Parts) {
    const part = (b as Parts)[k];
    if (!equal((a as Parts)[k], part) || (part === undefined && !(k in (a as Parts)))) return false;
    more++;
  }
  for (const _ in a as Parts) more--;
  return more === 0;
}

/**
 * `next`, with every part that equals `prev`'s being `prev`'s own object: `prev` itself when nothing differs. For what
 * a host sends whole at each change, so that only what follows a changed part re-renders.
 */
export function share<T>(prev: unknown, next: T): T {
  if (equal(prev, next)) return prev as T;
  if (!alike(prev, next)) return next;
  const out = (Array.isArray(next) ? [] : {}) as Parts;
  for (const k in next) out[k] = share((prev as Parts)[k], next[k]);
  return out as T;
}
