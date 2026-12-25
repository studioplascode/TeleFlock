import { type F5Facts, f5Offer } from "@/features/session/resume/words";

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

/** What a bulk action needs to know of a selected agent (`Agent` fits). */
export type BulkAgent = F5Facts & { key: string };

export type BulkId = "markDone" | "reopen" | "resume" | "stop" | "note" | "mute" | "unmute";

export interface BulkAction {
  id: BulkId;
  /** The count inside the phrase: "Mark 2 done", "Stop 1". */
  label: string;
  /** The agents it acts on, in selection order. */
  keys: string[];
}

/**
 * The bulk actions over a multi-selection, the same on the board's SelectionBar and the sidebar's right-click menu, each
 * only while some selected agent takes it: Mark done the agents in Review, Reopen those in Done, Resume those whose failed
 * or stopped turn omp can resume (`f5Offer`), Stop the running ones' turns; one note for those in `notable` (their hosts
 * keep notes); Mute takes them all (Unmute once all are muted). No bulk action ends an agent that runs or waits on the user.
 */
export function bulkActions(agents: readonly BulkAgent[], muted: readonly string[], now: number, notable: readonly string[]): BulkAction[] {
  const out: BulkAction[] = [];
  const add = (id: BulkId, keys: string[], label: (n: number) => string) => {
    if (keys.length > 0) out.push({ id, label: label(keys.length), keys });
  };
  const where = (ok: (a: BulkAgent) => boolean) => agents.filter(ok).map((a) => a.key);
  add("markDone", where((a) => a.column === "review"), (n) => `Mark ${n} done`);
  add("reopen", where((a) => a.column === "done"), (n) => `Reopen ${n}`);
  add("resume", where((a) => f5Offer(a, now) === "resume"), (n) => `Resume ${n}`);
  add("stop", where((a) => a.column === "running"), (n) => `Stop ${n}`);
  add("note", where((a) => notable.includes(a.key)), (n) => `Note for ${n}`);
  const all = agents.map((a) => a.key);
  const allMuted = all.length > 0 && all.every((k) => muted.includes(k));
  add(allMuted ? "unmute" : "mute", all, (n) => `${allMuted ? "Unmute" : "Mute"} ${n}`);
  return out;
}
