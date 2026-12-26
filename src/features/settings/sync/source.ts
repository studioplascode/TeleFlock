import { hashString } from "@/design/lib/hash";

/*
 * Settings sync, a store's settings as sync sees them: by key and value only (docs/architecture.md §6.44). `registry.ts`
 * has the app's stores.
 */

/** A setting's value: whatever JSON can say. */
export type Json = null | boolean | number | string | object;

/** Two versions of one item put together, where nobody can say which came later. */
export interface Both {
  /** The item from now on. */
  value: Json;
  /** Where one can't speak for both: this side's, as an item of its own. */
  beside?: readonly [key: string, value: Json];
}

/** One store's settings, by key. An item of a list (a template, a theme) is a setting of its own. */
export interface SyncSource {
  /** The names of its settings: `motion`, or `template:` for the items of a list (`template:<id>`). */
  keys: readonly string[];
  /** Those of them that all of the person's devices have in common; the others are the computers' or the phones' own. */
  shared: readonly string[];
  /** What a setting is while nobody has chosen anything, where that isn't null. */
  unset?: Readonly<Record<string, Json>>;
  /** Its settings now: one that isn't set is null, an item that isn't there has no key. Null until the store has loaded. */
  read(): Readonly<Record<string, Json>> | null;
  /**
   * Takes values from the host (null: not set, or the item is gone) the way the user's own change would; one it can't use
   * stays as it is here. `at`: when each was changed, by this device's clock.
   */
  write(values: Readonly<Record<string, Json>>, at: (key: string) => number): void | Promise<void>;
  subscribe(changed: () => void): () => void;
  /** Whether this device can tell about `key` now (not about a muted agent of a host it doesn't know). Absent: always. */
  knows?(key: string): boolean;
  /** Whether an item that is no longer here only made room for others: nobody deleted it. */
  letGo?(key: string): boolean;
  /** `mine`, which `device` has, and `theirs` put together. Absent: theirs counts. */
  both?(key: string, mine: Json, theirs: Json, device: string): Both;
}

/** Which settings a set has: what all devices share, what each kind of them has for itself, or both, on a host that can't keep what all share. */
export type Scope = "shared" | "kind" | "both";

/** A store's settings, as far as they are in a set. */
export interface Part {
  source: SyncSource;
  names: readonly string[];
  has(key: string): boolean;
}

export function partsOf(sources: readonly SyncSource[], scope: Scope): Part[] {
  return sources.flatMap((source) => {
    const names = scope === "both" ? source.keys : source.keys.filter((name) => source.shared.includes(name) === (scope === "shared"));
    if (names.length === 0) return [];
    return [{ source, names, has: (key: string) => names.some((name) => (name.endsWith(":") ? key.startsWith(name) : key === name)) }];
  });
}

/** A value as JSON with its fields in order, so a setting reads the same whoever wrote it down. */
export function canonical(v: Json | undefined): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const fields = Object.entries(v).filter(([, x]) => x !== undefined);
    return `{${fields
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Settings as `digest` puts them. */
export type Digests = Readonly<Record<string, string>>;

/** Not set, or not there. */
export const NONE = "null";

const digested = new WeakMap<object, string>();

/** What stands for a value in what this device keeps: the value while it is short, else its length and hash. */
export function digest(v: Json): string {
  const known = typeof v === "object" && v !== null ? digested.get(v) : undefined;
  if (known) return known;
  const text = canonical(v);
  const d = text.length <= 40 ? text : `#${text.length}.${hashString(text).toString(36)}`;
  if (typeof v === "object" && v !== null) digested.set(v, d);
  return d;
}

/** A store's settings of the set as they are now, of what it has read; null until it has loaded. */
export function look(part: Part, values = part.source.read()): Digests | null {
  if (!values) return null;
  return Object.fromEntries(Object.entries(values).flatMap(([key, v]) => (part.has(key) ? [[key, digest(v)]] : [])));
}
