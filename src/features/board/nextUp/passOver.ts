import type { Entry, Rank } from "./entries";

/*
 * Which side of the card shows, and which entries the user doesn't want to see now (pure, tested in `passOver.test.ts`).
 * An agent parked in Review never holds the card: turning away from Next up passes over what is in it, and only an entry
 * that is new, or whose agent worked since, turns the card back by itself.
 */

export type Side = "next" | "hours";

/** An entry as it was when the user turned away from it. */
interface Passed {
  turns: number;
  rank: Rank;
}

/** An entry the user put off (Later). */
interface PutOff {
  turns: number;
  until: number;
}

/** What this device remembers, by agent key. */
export interface Marks {
  passed: Readonly<Record<string, Passed>>;
  later: Readonly<Record<string, PutOff>>;
  /** The user turned to Next up although nothing in it is new. */
  kept: boolean;
}

export const NO_MARKS: Marks = { passed: {}, later: {}, kept: false };

/** How long Later hides an entry. */
export const LATER_MS = 3 * 3_600_000;

/** The user hasn't turned away from it as it is now: its agent worked since, or what is left on it became more pressing. */
export function isNew(e: Entry, { passed }: Pick<Marks, "passed">): boolean {
  const was = passed[e.key];
  return !was || was.turns !== e.agent.turns || e.rank < was.rank;
}

/** The entries Later doesn't hide, the new ones first (else what turned the card back could be far down), and the hidden ones. */
export function listed(entries: readonly Entry[], marks: Marks, now: number): { entries: Entry[]; hidden: Entry[] } {
  const fresh: Entry[] = [];
  const seen: Entry[] = [];
  const hidden: Entry[] = [];
  for (const e of entries) {
    const off = marks.later[e.key];
    if (off && off.turns === e.agent.turns && now < off.until) hidden.push(e);
    else (isNew(e, marks) ? fresh : seen).push(e);
  }
  return { entries: [...fresh, ...seen], hidden };
}

/**
 * The side the card shows by itself. An entry whose pull request isn't known yet turns nothing (its checks may still run):
 * the card stays on `shown` for it.
 */
export function sideFor(entries: readonly Entry[], marks: Marks, shown: Side): Side {
  const fresh = entries.filter((e) => isNew(e, marks));
  if (fresh.some((e) => e.sure)) return "next";
  if (fresh.length > 0) return shown;
  return marks.kept ? "next" : "hours";
}

/** The entry on top: the one the user picked, else under their hand (`held`) the one that is `drawn`, else the first. */
export function frontOf(entries: readonly Entry[], { picked, drawn, held }: { picked: string | null; drawn: string | null; held: boolean }): Entry | undefined {
  return entries.find((e) => e.key === picked) ?? (held ? entries.find((e) => e.key === drawn) : undefined) ?? entries[0];
}

/** Turned to a side by hand: away from Next up passes over every entry in it. */
export function turnedTo(side: Side, entries: readonly Entry[], marks: Marks): Marks {
  if (side === "next") return { ...marks, kept: true };
  const passed = { ...marks.passed };
  // Not known yet, its pull request may turn out to be green: that is no news either then.
  for (const e of entries) passed[e.key] = { turns: e.agent.turns, rank: e.sure ? e.rank : 0 };
  return { ...marks, passed, kept: false };
}

function without<T>(rec: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(rec).filter(([k]) => !keys.includes(k)));
}

/** Later: hidden until then, or until its agent worked again. It comes back as a new entry. */
export function putOff(e: Entry, marks: Marks, now: number): Marks {
  return { ...marks, passed: without(marks.passed, [e.key]), later: { ...marks.later, [e.key]: { turns: e.agent.turns, until: now + LATER_MS } } };
}

/** Undoes Later. */
export function takenBack(keys: readonly string[], marks: Marks): Marks {
  return { ...marks, later: without(marks.later, keys) };
}

/** An agent resumed under a new id is the same one; `turns`: how many it counts there. */
export function moved(from: string, to: string, turns: number, marks: Marks): Marks {
  const passed = marks.passed[from];
  const later = marks.later[from];
  if (!passed && !later) return marks;
  return {
    ...marks,
    passed: { ...without(marks.passed, [from]), ...(passed && { [to]: { ...passed, turns } }) },
    later: { ...without(marks.later, [from]), ...(later && { [to]: { ...later, turns } }) },
  };
}

/** Without the marks of agents that are `gone`, and Later's once their time is over. */
export function pruned(marks: Marks, gone: (key: string) => boolean, now: number): Marks {
  return {
    ...marks,
    passed: Object.fromEntries(Object.entries(marks.passed).filter(([k]) => !gone(k))),
    later: Object.fromEntries(Object.entries(marks.later).filter(([k, l]) => !gone(k) && now < l.until)),
  };
}
