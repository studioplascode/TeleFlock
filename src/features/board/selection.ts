/** The agent multi-selection (`useBoard.picked` / `anchor`): pure transitions shared by the board and the sidebar. */
export interface Picks {
  /** Agent keys, in pick order. */
  picked: string[];
  /** Where a Shift-click range starts: the row last clicked plainly or toggled. */
  anchor: string | null;
}

/** Ctrl/⌘-click: add the row, or drop it when it is in; it becomes the anchor either way. */
export function togglePicked(s: Picks, key: string): Picks {
  return { picked: s.picked.includes(key) ? s.picked.filter((k) => k !== key) : [...s.picked, key], anchor: key };
}

/**
 * Shift-click: select the rows from the anchor to `key` (inclusive) in the visible `order`; the anchor stays put.
 * `additive` (Ctrl/⌘+Shift, the board) keeps the current selection; otherwise the range replaces it, as in a file manager.
 * Without an anchor in `order` the click selects just that row and makes it the anchor.
 */
export function pickRangeTo(s: Picks, key: string, order: readonly string[], additive: boolean): Picks {
  const from = s.anchor ? order.indexOf(s.anchor) : -1;
  const to = order.indexOf(key);
  if (from < 0 || to < 0) return { picked: additive && s.picked.includes(key) ? s.picked : [...(additive ? s.picked : []), key], anchor: key };
  const range = order.slice(Math.min(from, to), Math.max(from, to) + 1);
  return { picked: additive ? [...s.picked, ...range.filter((k) => !s.picked.includes(k))] : range, anchor: s.anchor };
}
