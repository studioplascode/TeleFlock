import { useState } from "react";
import { useCore } from "@/core";
import { useWindowActive } from "@/design";
import { useNoteEditor } from "@/features/notes/editor";
import type { LaneKeys } from "./Kanban";
import { LANES } from "./lanes";

/**
 * The lanes as they are `now` with card `key` still where it `was`: in its lane, below the cards that were above it. What
 * came meanwhile goes below it.
 */
export function holdCard(was: LaneKeys, now: LaneKeys, key: string): LaneKeys {
  const lane = LANES.find((l) => was[l.column].includes(key))?.column;
  if (!lane) return now;
  const above = was[lane].slice(0, was[lane].indexOf(key)).filter((k) => now[lane].includes(k));
  const others = Object.fromEntries(LANES.map((l) => [l.column, now[l.column].filter((k) => k !== key)])) as LaneKeys;
  return { ...others, [lane]: [...above, key, ...others[lane].filter((k) => !above.includes(k))] };
}

const sameLanes = (a: LaneKeys, b: LaneKeys) => LANES.every(({ column: c }) => a[c].length === b[c].length && a[c].every((k, i) => k === b[c][i]));

/**
 * The lanes to draw: a card whose note is being written on it stays where it is until that is done, whatever its agent
 * does. With another window in front nobody is typing: then it goes where it belongs, and the field goes along.
 */
export function useHeldLanes(lanes: LaneKeys): LaneKeys {
  const front = useWindowActive();
  const writing = useNoteEditor((s) => (front && s.open?.place === "card" ? s.open.keys[0] : undefined));
  const held = useCore((s) => (writing !== undefined && s.agents[writing] ? writing : undefined));
  const [drawn, setDrawn] = useState(lanes);
  const next = held === undefined ? lanes : holdCard(drawn, lanes, held);
  if (sameLanes(next, drawn)) return drawn;
  setDrawn(next);
  return next;
}
