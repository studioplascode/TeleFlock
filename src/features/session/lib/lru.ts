/** Characters of text one memo keeps at most: what it keeps for them (blocks, tokens) weighs several times as much. */
export const MEMO_CHARS = 1_000_000;

/**
 * Bounded memo for pure, string-keyed parsers (markdown, ANSI, diff, syntax tokens). Rows that
 * scroll back into the virtualised transcript re-mount; with this they skip re-parsing. Results are
 * shared, so callers must treat them as immutable. It keeps `max` texts and `MEMO_CHARS` characters
 * at most, whichever is reached first: text that streams in is a new key per chunk, each as long as
 * all that came before it.
 */
export function lruMemo<V>(max: number, compute: (key: string) => V): (key: string) => V {
  const cache = new Map<string, V>();
  let chars = 0;
  return (key) => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      // Refresh recency.
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const value = compute(key);
    cache.set(key, value);
    chars += key.length;
    // The newest stays, however long it is.
    for (const oldest of cache.keys()) {
      if (cache.size === 1 || (cache.size <= max && chars <= MEMO_CHARS)) break;
      cache.delete(oldest);
      chars -= oldest.length;
    }
    return value;
  };
}
