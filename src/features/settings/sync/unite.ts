import type { ClientSettings } from "@/core/gen";
import { digest, type Digests, type Json, type Part } from "./source";

/*
 * Settings sync, how the settings of devices that didn't share them so far become one set (docs/architecture.md §6.44
 * "Putting together"). Among devices that share a set the later change of a setting counts, and the host sees to that.
 * Here nobody may know which came later, so nothing that anyone wrote may go without a trace.
 */

/** A host dates what a device can't date over a year back (tf-hostd `MAX_AGO_MS`). */
const YEAR_MS = 365 * 24 * 3_600_000;

/** A setting as one side has it. */
export interface Said {
  value: Json;
  /** When it was changed, by the host's clock; 0: not known. What the set of a kind began with is dated by when that was. */
  at: number;
  /** The device that has it so. */
  by: string;
  /** The user changed it at that very time, and no set has it yet. */
  made?: true;
}

export type Side = ReadonlyMap<string, Said>;

/**
 * What the shared set keeps about itself: how much it has heard of what the set of a kind of devices says about its
 * settings, by that set's revision (`heard:<its id>`). They were in there until the host could keep them apart, and apps
 * before 0.10.3 go on changing them there.
 */
export const HEARD = "heard:";

/** What the set of a kind of devices says about the settings that all of them share. */
export interface OfKind {
  id: string;
  rev: number;
  /** What the shared set hasn't heard of it. */
  news: Side;
  /** It has heard the rest. */
  known: boolean;
  /** The rest, as far as it was asked for. */
  old: Side;
}

/** What a set says about `parts`. What the set of a kind (`ofKind`) has without a date was there before anything that was changed in it since, and counts as old. */
export function sideOf(parts: readonly Part[], set: ClientSettings | null, ofKind = false): Side {
  const now = set?.now ?? 0;
  const undated = ofKind ? now - YEAR_MS / 2 : 0;
  return new Map(
    Object.entries(set?.entries ?? {}).flatMap(([key, { value, at, by }]) =>
      parts.some((part) => part.has(key)) ? [[key, { value: value as Json, at: now - at < YEAR_MS ? at : undated, by }] as const] : [],
    ),
  );
}

interface How {
  /** By the host's clock. */
  now: number;
  /** Theirs has heard of mine before: what mine has a date for is news since. */
  known?: boolean;
  /** Each setting as it was when the two last had it in common. */
  base?: Digests;
  /** Each as theirs had it once, before it was changed there. */
  old?: Digests;
  /** Theirs isn't what all devices share yet, only another side. */
  even?: boolean;
}

/**
 * `theirs`, with what `mine` adds or knows better.
 *
 * Where theirs has heard of mine before, the later change of a setting counts, a removal too. Where the two had it in
 * common once, the side that changed it since counts. Else, and where an item has no date, nobody can say what is later:
 * a value somebody chose beats one nobody did, and theirs any other; an item that one side removed stays as long as the
 * other has it; and where both have an item in a version of their own, neither goes (`SyncSource.both`).
 */
export function unite(parts: readonly Part[], theirs: Side, mine: Side, { now, known, base, old, even }: How): Map<string, Said> {
  const all = new Map(theirs);
  for (const [key, m] of mine) {
    const t = theirs.get(key);
    const part = parts.find((p) => p.has(key));
    if (!t || !part) {
      all.set(key, m);
      continue;
    }
    const single = part.names.includes(key);
    if (known && (single || !m.at || t.at)) {
      if (m.at > t.at) all.set(key, m);
      continue;
    }
    const [is, was] = [digest(m.value), digest(t.value)];
    if (is === was) continue;
    if (is === base?.[key] || (is === old?.[key] && t.value !== null)) continue;
    if (was === base?.[key]) {
      // Changed here while it wasn't shared, nobody knows when: it is what the user has as they share it again.
      all.set(key, { ...m, at: now });
      continue;
    }
    // One that counts without being the later change goes in just after what is there: a third device may have changed it since.
    const counts = even ? m : { ...m, at: Math.max(m.at, t.at + 1) };
    if (single) {
      const chosen = ({ value }: Said) => value !== null && digest(value) !== digest(part.source.unset?.[key] ?? null);
      const later = m.at > t.at && (m.made || (even && chosen(m)));
      if (later || (chosen(m) && !chosen(t))) all.set(key, counts);
    } else if (t.value === null) all.set(key, counts);
    else if (m.value !== null) {
      const { value, beside } = part.source.both?.(key, m.value, t.value, m.by) ?? { value: t.value };
      if (digest(value) !== was) all.set(key, { ...m, value, at: now });
      if (beside && !all.has(beside[0])) all.set(beside[0], { ...m, value: beside[1], at: now });
    }
  }
  return all;
}

export interface Meeting {
  /** The settings that all devices share. */
  parts: readonly Part[];
  /** What the set says that has them; null: nobody has begun it. */
  set: Side | null;
  /** The sets of the kinds of devices on the same host, this device's last. */
  kinds: readonly OfKind[];
  /** What is here. */
  here: Side;
  /** The one of them this device had these settings in until now. */
  from?: string;
  /** Each as it was here when this device left the shared set before. */
  base?: Digests;
  /** By the host's clock. */
  now: number;
}

/** What the shared set lacks when a device meets it, so that it has everyone's last word. */
export function lacking({ parts, set, kinds, here, from, base, now }: Meeting): [key: string, said: Said][] {
  const theirs: Side = set ?? new Map();
  const even = set === null;
  const old: Record<string, string> = {};
  let all = theirs;
  let mine = here;
  let known = false;
  for (const kind of kinds) {
    for (const [key, { value }] of kind.old) old[key] = digest(value);
    if (kind.id === from) {
      // It speaks for this device too, except for what was changed here later.
      mine = new Map([...kind.news, ...[...here].filter(([key, { at }]) => at > (kind.news.get(key)?.at ?? -1))]);
      known = kind.known;
    } else all = unite(parts, all, kind.news, { now, known: kind.known, even });
  }
  const united = unite(parts, all, mine, { now, known, base, old, even });
  for (const { id, rev, news } of kinds) if (news.size > 0) united.set(HEARD + id, { value: rev, at: now, by: "" });
  return [...united].filter(([key, { value, at }]) => {
    const has = theirs.get(key);
    // The same value, chosen again later: it outlasts a change made in between that is still to come.
    return !has || digest(has.value) !== digest(value) || at > has.at;
  });
}
