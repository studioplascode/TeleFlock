import { describe, expect, test } from "bun:test";
import type { AgentView } from "@/core";
import type { Entry, Left, Rank } from "./entries";
import { frontOf, LATER_MS, listed, type Marks, moved, NO_MARKS, pruned, putOff, type Side, sideFor, takenBack, turnedTo } from "./passOver";

const NOW = 1_800_000_000_000;

function entry(name: string, p: { turns?: number; left?: Left; rank?: Rank; sure?: boolean } = {}): Entry {
  const { turns = 3, left = "read", rank = 2, sure = true } = p;
  return { key: `forge::${name}`, agent: { name, turns } as AgentView, left, rank, sure, since: NOW, dirty: 0, ahead: 0, sets: [] };
}
const names = (list: readonly Entry[]) => list.map((e) => e.agent.name);

/** The card without a hand on it, as `useCard` turns it: what the side that shows becomes with each state of the board. */
function card(marks: Marks, side: Side = "next") {
  return {
    marks,
    side,
    see(entries: Entry[], now = NOW) {
      const seen = listed(entries, this.marks, now).entries;
      this.side = sideFor(seen, this.marks, this.side);
      return this.side;
    },
    turn(to: Side, entries: Entry[]) {
      this.marks = turnedTo(to, listed(entries, this.marks, NOW).entries, this.marks);
      this.side = to;
    },
  };
}

describe("which side shows", () => {
  test("Next up while it holds something, else the next two hours", () => {
    expect(card(NO_MARKS).see([])).toBe("hours");
    expect(card(NO_MARKS).see([entry("a")])).toBe("next");
  });

  test("agents parked in Review don't hold the card: turned away once, they stay passed over", () => {
    const parked = [entry("a"), entry("b"), entry("c")];
    const c = card(NO_MARKS);
    c.see(parked);
    c.turn("hours", parked);
    expect(c.see(parked)).toBe("hours");
    // one of them is dealt with, the others wait on
    expect(c.see(parked.slice(1))).toBe("hours");
    // another device, or the app opened again: the marks are all it needs
    expect(card(c.marks).see(parked)).toBe("hours");
  });

  test("a new entry, or one whose agent worked since, brings it back, on top of the parked ones", () => {
    const parked = [entry("a"), entry("b")];
    const c = card(NO_MARKS);
    c.turn("hours", parked);
    const fresh = [...parked, entry("new")];
    expect(c.see(fresh)).toBe("next");
    expect(names(listed(fresh, c.marks, NOW).entries)).toEqual(["new", "a", "b"]);
    c.turn("hours", fresh);
    expect(c.see(fresh)).toBe("hours");
    expect(c.see([entry("a"), entry("b", { turns: 4 }), entry("new")])).toBe("next");
  });

  test("so does one that became more pressing, not one that became less", () => {
    const c = card(NO_MARKS);
    c.turn("hours", [entry("a", { left: "review" }), entry("b", { left: "comments", rank: 1 })]);
    expect(c.see([entry("a", { left: "review" }), entry("b", { left: "commit" })])).toBe("hours");
    expect(c.see([entry("a", { left: "merge", rank: 0 }), entry("b", { left: "commit" })])).toBe("next");
  });

  test("an entry whose pull request isn't known yet turns nothing, and is no news once it is known", () => {
    const c = card(NO_MARKS, "hours");
    const asking = entry("a", { sure: false });
    expect(c.see([asking])).toBe("hours");
    expect(c.see([entry("a", { left: "merge", rank: 0 })])).toBe("next");
    // passed over while it was unknown: green after all
    const d = card(NO_MARKS);
    expect(d.see([asking])).toBe("next");
    d.turn("hours", [asking]);
    expect(d.see([entry("a", { left: "merge", rank: 0 })])).toBe("hours");
  });

  test("turned back to Next up by hand it stays there although nothing in it is new", () => {
    const parked = [entry("a"), entry("b")];
    const c = card(NO_MARKS);
    c.turn("hours", parked);
    c.turn("next", parked);
    expect(c.see(parked)).toBe("next");
    c.turn("hours", parked);
    expect(c.see(parked)).toBe("hours");
  });
});

describe("the entry on top", () => {
  const list = [entry("new"), entry("a"), entry("b")];
  const at = (p: Partial<Parameters<typeof frontOf>[1]>) => frontOf(list, { picked: null, drawn: null, held: false, ...p })?.agent.name;

  test("the first; under a hand the one that is drawn; the one picked before both", () => {
    expect(at({ drawn: "forge::a" })).toBe("new");
    expect(at({ drawn: "forge::a", held: true })).toBe("a");
    expect(at({ drawn: "forge::a", held: true, picked: "forge::b" })).toBe("b");
    // the drawn one is gone (merged, done): the next one
    expect(at({ drawn: "forge::gone", held: true })).toBe("new");
  });
});

describe("Later", () => {
  test("hides an entry for three hours, or until its agent worked again; then it is new", () => {
    const list = [entry("a"), entry("b")];
    const marks = putOff(entry("a"), turnedTo("hours", list, NO_MARKS), NOW);
    expect(names(listed(list, marks, NOW + LATER_MS - 1).entries)).toEqual(["b"]);
    expect(names(listed(list, marks, NOW).hidden)).toEqual(["a"]);
    // b was passed over, a comes back as a new one
    const back = listed(list, marks, NOW + LATER_MS).entries;
    expect(names(back)).toEqual(["a", "b"]);
    expect(sideFor(back, marks, "hours")).toBe("next");
    expect(names(listed([entry("a", { turns: 4 }), entry("b")], marks, NOW).entries)).toEqual(["a", "b"]);
  });

  test("Undo shows it again at once", () => {
    const marks = putOff(entry("a"), NO_MARKS, NOW);
    expect(listed([entry("a")], takenBack(["forge::a"], marks), NOW).hidden).toEqual([]);
  });
});

describe("what is kept", () => {
  test("an agent resumed under a new id keeps its marks; marks of agents that are gone and past Laters go", () => {
    const list = [entry("a"), entry("b")];
    const marks = putOff(entry("b"), turnedTo("hours", list, NO_MARKS), NOW);
    const after = moved("forge::a", "forge::a2", 0, marks);
    expect(sideFor([entry("a2", { turns: 0 })], after, "hours")).toBe("hours");
    expect(sideFor([entry("a2", { turns: 1 })], after, "hours")).toBe("next");
    const later = moved("forge::b", "forge::b2", 0, marks);
    expect(names(listed([entry("b2", { turns: 0 })], later, NOW).hidden)).toEqual(["b2"]);
    expect(moved("forge::x", "forge::y", 0, marks)).toBe(marks);
    expect(Object.keys(pruned(marks, (k) => k === "forge::a", NOW).passed)).toEqual([]);
    expect(Object.keys(pruned(marks, () => false, NOW + LATER_MS).later)).toEqual([]);
  });
});
