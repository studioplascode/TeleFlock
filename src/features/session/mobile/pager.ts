/**
 * The pager's order: the lanes one after the other (who needs you, running, to review), and the open agent always
 * somewhere in it. One that left them (marked done) keeps the place it had in `before`, so what comes next is still what
 * came after it; one that was in none of them stands first.
 */
export function pagerKeys(lanes: readonly (readonly string[])[], current: string, before: readonly string[]): string[] {
  const keys = [...new Set(lanes.flat())];
  if (keys.includes(current)) return keys;
  const ahead = before.slice(0, Math.max(0, before.indexOf(current))).findLast((k) => keys.includes(k));
  keys.splice(ahead === undefined ? 0 : keys.indexOf(ahead) + 1, 0, current);
  return keys;
}

/** The pager's agents from the one after `current` on, around to the one before it. */
export function comingUp(keys: readonly string[], current: string): string[] {
  const at = keys.indexOf(current);
  return [...keys.slice(at + 1), ...keys.slice(0, at)];
}

/** A pager dot's tap target (px): every dot is a 32 px button, the dot drawn in its middle. */
export const DOT_PX = 32;

/** The most dots the row shows however wide it is; holding the dots lists every agent. */
export const MAX_DOTS = 12;

/** How many dots a row `width` px wide holds (at least 3: the open agent and one on each side). */
export function dotsFor(width: number): number {
  return Math.max(3, Math.min(MAX_DOTS, Math.floor(width / DOT_PX)));
}

/**
 * The agents the pager's dots stand for: all of them when they fit, else `max` of them around the
 * open one (centred where it can be), so the open agent always has its dot. `before` and `after`:
 * agents left out on that side, drawn as a smaller end dot.
 */
export function pagerWindow(keys: readonly string[], current: string, max: number): { keys: string[]; before: boolean; after: boolean } {
  if (keys.length <= max) return { keys: keys.slice(), before: false, after: false };
  const at = Math.max(0, keys.indexOf(current));
  const start = Math.min(Math.max(0, at - Math.floor((max - 1) / 2)), keys.length - max);
  return { keys: keys.slice(start, start + max), before: start > 0, after: start + max < keys.length };
}
