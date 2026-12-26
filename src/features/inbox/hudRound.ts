import type { GivenAnswer } from "./given";

/*
 * The Answer-next HUD's way through the waiting questions. Pure (hudRound.test.ts).
 *
 * An answer moves on at once: its question leaves the queue as it is given, not when the host has it. One that didn't get
 * through is in the queue again and comes next, after the question on screen.
 */

/** After an answer moved on, a press this soon was meant for the question that left: the next one doesn't take it. */
export const SETTLE_MS = 300;

export interface HudRound {
  /** The agent on screen. */
  picked: string | null;
  /** Its place in the queue: whoever stands there once it leaves comes next. */
  at: number;
  /** Questions that left from the screen, by agent: their request. One in the queue again with the same request wasn't answered. */
  left: Readonly<Record<string, string>>;
  /** Agents whose answer didn't get through: they come next, before the queue's order. */
  again: readonly string[];
  /** How many questions left from the screen, and how many of them came back unanswered. */
  gone: number;
  back: number;
}

/** The agents to go through: the inbox (oldest question first) less those answered here. A form that goes on stays. */
export function hudQueue(inbox: readonly string[], request: (key: string) => string | undefined, given: Readonly<Record<string, GivenAnswer>>): string[] {
  return inbox.filter((key) => {
    const g = given[key];
    return !g || g.goesOn || g.requestId !== request(key);
  });
}

/** A new round, at the selected agent when it waits, else the oldest question. */
export function startRound(queue: readonly string[], selected: string | null): HudRound {
  const at = Math.max(0, selected === null ? 0 : queue.indexOf(selected));
  return { picked: queue[at] ?? null, at, left: {}, again: [], gone: 0, back: 0 };
}

/** Who is on screen: the picked agent while it waits, else who comes next. */
export function onScreen(r: HudRound, queue: readonly string[]): string | null {
  if (r.picked !== null && queue.includes(r.picked)) return r.picked;
  return r.again.find((k) => queue.includes(k)) ?? queue[Math.min(r.at, queue.length - 1)] ?? null;
}

/** The round with the question `d` places on (it wraps around) on screen. */
export function moved(r: HudRound, queue: readonly string[], d: 1 | -1): HudRound {
  const cur = onScreen(r, queue);
  if (cur === null || queue.length < 2) return r;
  const at = (queue.indexOf(cur) + d + queue.length) % queue.length;
  return { ...r, picked: queue[at] ?? null, at };
}

/** The round after a change of the queue: the same object when it changes nothing. */
export function follow(r: HudRound, queue: readonly string[], request: (key: string) => string | undefined): HudRound {
  const returned = Object.keys(r.left).filter((k) => queue.includes(k));
  const failed = returned.filter((k) => request(k) === r.left[k]);
  const waiting = { ...r, again: [...r.again, ...failed] };
  const picked = onScreen(waiting, queue);
  const at = picked === null ? r.at : queue.indexOf(picked);
  const again = waiting.again.filter((k) => k !== picked && queue.includes(k));
  if (picked === r.picked && at === r.at && returned.length === 0 && again.length === r.again.length) return r;
  const left = Object.fromEntries(Object.entries(r.left).filter(([k]) => !returned.includes(k)));
  const from = r.picked;
  const leaves = from !== null && from !== picked;
  if (leaves) {
    const asked = request(from);
    if (asked !== undefined) left[from] = asked;
  }
  return { picked, at, left, again, gone: r.gone + (leaves ? 1 : 0), back: r.back + failed.length };
}
