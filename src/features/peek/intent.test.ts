import { describe, expect, test } from "bun:test";
import { due, IDLE_INTENT, type IntentEvent, type IntentState, PEEK_TIMING, reduce } from "./intent";

const { openMs, focusMs, warmMs, closeMs } = PEEK_TIMING;

/**
 * Plays `events` in time order as the controller does: before each event (and up to `until`) the timer fires at every
 * `due` time. Returns the end state and when which card showed (`"700 A"`) or closed (`"1220 -"`).
 */
function play(events: readonly IntentEvent[], until: number, start: IntentState = IDLE_INTENT): { state: IntentState; log: string[] } {
  let s = start;
  const log: string[] = [];
  const apply = (e: IntentEvent) => {
    const before = s.shown;
    s = reduce(s, e);
    if (s.shown !== before) log.push(`${e.at} ${s.shown ?? "-"}`);
  };
  const advance = (to: number) => {
    for (let d = due(s), n = 0; d && d.at <= to && n < 50; d = due(s), n++) apply({ type: "tick", at: d.at });
  };
  for (const e of events) {
    advance(e.at);
    apply(e);
  }
  advance(until);
  return { state: s, log };
}

const enter = (id: string, at: number, o: { x?: number; blocked?: boolean } = {}): IntentEvent => ({ type: "enter", id, at, x: o.x ?? 10, y: 10, blocked: o.blocked ?? false });
const move = (id: string, at: number, x: number): IntentEvent => ({ type: "move", id, at, x, y: 10, blocked: false });
const leave = (id: string, at: number): IntentEvent => ({ type: "leave", id, at });

describe("hover intent", () => {
  test("a card opens once the pointer has rested on its row, not before", () => {
    expect(play([enter("A", 0)], openMs - 1).log).toEqual([]);
    const { state, log } = play([enter("A", 0)], openMs);
    expect(log).toEqual([`${openMs} A`]);
    expect(state.via).toBe("pointer");
  });

  test("passing over rows opens nothing", () => {
    expect(play([enter("A", 0), leave("A", 400), enter("B", 400), leave("B", 900), enter("C", 900), leave("C", 1500)], 5000).log).toEqual([]);
  });

  test("a jiggle keeps the rest, a drift starts it over", () => {
    expect(play([enter("A", 0), move("A", 300, 14)], 5000).log).toEqual([`${openMs} A`]);
    expect(play([enter("A", 0), move("A", 500, 40)], 5000).log).toEqual([`${500 + openMs} A`]);
  });

  test("the card stays while the pointer crosses into it, and closes a moment after it left both", () => {
    const { log } = play([enter("A", 0), leave("A", 1000), { type: "card", at: 1000 + closeMs - 20, pointer: true }, { type: "card", at: 3000, pointer: false }], 5000);
    expect(log).toEqual([`${openMs} A`, `${3000 + closeMs} -`]);
    expect(play([enter("A", 0), leave("A", 1000)], 5000).log).toEqual([`${openMs} A`, `${1000 + closeMs} -`]);
  });

  test("another row takes over once the pointer settles there; the card shows until then", () => {
    const { log } = play([enter("A", 0), leave("A", 1000), enter("B", 1000)], 5000);
    expect(log).toEqual([`${openMs} A`, `${1000 + warmMs} B`]);
  });

  test("right after a card closed by itself the next opens quickly; after the user sent one away it waits the full rest", () => {
    const closedAt = 1000 + closeMs;
    expect(play([enter("A", 0), leave("A", 1000), enter("B", closedAt + 300)], 5000).log).toEqual([`${openMs} A`, `${closedAt} -`, `${closedAt + 300 + warmMs} B`]);
    expect(play([enter("A", 0), { type: "dismiss", at: 1000 }, leave("A", 1100), enter("B", 1200)], 5000).log).toEqual([`${openMs} A`, "1000 -", `${1200 + openMs} B`]);
  });

  test("a held Ctrl / Shift / ⌘ or a pressed button opens nothing; letting go starts the rest over", () => {
    expect(play([enter("A", 0, { blocked: true })], 5000).log).toEqual([]);
    expect(play([enter("A", 0, { blocked: true }), { type: "keys", at: 2000, held: false }], 5000).log).toEqual([`${2000 + openMs} A`]);
    // a selection modifier pressed over the row of the card on screen leaves it be
    expect(play([enter("A", 0), { type: "keys", at: 900, held: true }], 5000).log).toEqual([`${openMs} A`]);
  });

  test("a row whose card was sent away stays closed until the pointer leaves it", () => {
    const { log } = play([enter("A", 0), { type: "dismiss", at: 800 }, move("A", 900, 12), leave("A", 3000), enter("A", 3100)], 6000);
    expect(log).toEqual([`${openMs} A`, "800 -", `${3100 + openMs} A`]);
  });

  test("Esc in the card leaves its row closed only until the pointer comes back to it", () => {
    const { log } = play([enter("A", 0), leave("A", 900), { type: "card", at: 1000, pointer: true }, { type: "dismiss", at: 1200 }, { type: "card", at: 1300, pointer: false }, enter("A", 2000)], 6000);
    expect(log).toEqual([`${openMs} A`, "1200 -", `${2000 + openMs} A`]);
  });

  test("keyboard focus opens a card after its own rest; Ctrl/⌘+I at once, and again closes it", () => {
    expect(play([{ type: "focus", id: "A", at: 0 }], 5000)).toMatchObject({ log: [`${focusMs} A`], state: { via: "focus" } });
    const { state, log } = play([{ type: "toggle", id: "B", at: 100 }], 400);
    expect(log).toEqual(["100 B"]);
    expect(state.via).toBe("key");
    const again = play([{ type: "toggle", id: "B", at: 100 }, { type: "toggle", id: "B", at: 300 }], 5000);
    expect(again.log).toEqual(["100 B", "300 -"]);
    // focus still on B: it stays closed until focus moves on
    expect(play([{ type: "blur", id: "B", at: 5000 }, { type: "focus", id: "C", at: 5000 }], 9000, again.state).log).toEqual([`${5000 + focusMs} C`]);
  });

  test("focus inside the card keeps it; focus leaving it closes it after the grace", () => {
    const { log } = play([{ type: "toggle", id: "A", at: 0 }, { type: "blur", id: "A", at: 10 }, { type: "card", at: 10, focus: true }, { type: "card", at: 4000, focus: false }], 9000);
    expect(log).toEqual(["0 A", `${4000 + closeMs} -`]);
  });

  test("the row under the pointer wins over the focused one", () => {
    expect(play([{ type: "focus", id: "A", at: 0 }, enter("B", 100)], 5000).log).toEqual([`${100 + openMs} B`]);
  });

  test("a row that leaves the screen takes its card and its pending open with it", () => {
    expect(play([enter("A", 0), { type: "gone", id: "A", at: 900 }], 5000)).toMatchObject({ log: [`${openMs} A`, "900 -"], state: { hover: null } });
    expect(play([enter("A", 0), { type: "gone", id: "A", at: 300 }], 5000).log).toEqual([]);
  });

  test("events that change nothing return the same state (a pointer move costs no timer)", () => {
    const s = reduce(IDLE_INTENT, enter("A", 0));
    expect(reduce(s, move("A", 50, 12))).toBe(s);
    expect(reduce(s, leave("B", 60))).toBe(s);
    expect(reduce(s, { type: "keys", at: 70, held: false })).toBe(s);
    expect(reduce(IDLE_INTENT, { type: "dismiss", at: 0 })).toBe(IDLE_INTENT);
  });
});
