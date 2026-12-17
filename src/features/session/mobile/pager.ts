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
