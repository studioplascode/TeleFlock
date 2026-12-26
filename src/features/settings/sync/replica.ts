import type {
  ClientSettings,
  ClientSettingsForgetParams,
  ClientSettingsInfo,
  ClientSettingsKind,
  ClientSettingsLeaveParams,
  ClientSettingsParams,
  ClientSettingsPutParams,
} from "@/core/gen";
import { toApiError } from "@/core/errors";
import { canonical, digest, type Digests, type Json, look, NONE, type Part, partsOf, type Scope, type SyncSource } from "./source";
import { HEARD, lacking, type OfKind, type Said, type Side, sideOf } from "./unite";

/*
 * Settings sync, one set of it: this device's side of a set of settings on a host, from joining it to leaving it
 * (docs/architecture.md §6.44). It knows settings by key and value only; `engine.ts` has one for what all of the
 * person's devices share and one for what those of this device's kind do, and says which settings each of them has.
 *
 * - A setting changed here is written down with its time at once and goes out a moment later, or when the host is back.
 *   The host decides between two devices' changes of one setting (the later one wins) and answers what holds.
 * - `seen` is each setting as it was here when it last matched the set. Only a setting that differs from it was changed
 *   here, so one taken from the host never goes back as a change of this device.
 * - What only another app version knows is left alone: its keys stay on the host, a value this app can't use leaves the
 *   setting here as it is.
 * - The first exchange of what all devices share is another matter (`meet`): devices come together there that didn't
 *   share it so far.
 */

/** The app's hosts, as sync needs them. */
export interface SyncHosts {
  /** The ids of those that may keep the user's settings, in the user's order. */
  list(): readonly string[];
  /** Null while the app's hosts aren't known yet. */
  phase(hostId: string): "online" | "away" | "removed" | null;
  /** What the user calls it; null when it isn't among them. */
  name(hostId: string): string | null;
  /** What the host keeps now (`HostInfo.clientSettings`); undefined: its TeleFlock can't. */
  kept(hostId: string): ClientSettingsInfo | undefined;
  get(hostId: string, p: ClientSettingsParams): Promise<ClientSettings>;
  put(hostId: string, p: ClientSettingsPutParams): Promise<ClientSettings>;
  forget(hostId: string, p: ClientSettingsForgetParams): Promise<unknown>;
  leave(hostId: string, p: ClientSettingsLeaveParams): Promise<unknown>;
  /** Tells of every change of `list`, `phase`, `name` and `kept`. */
  subscribe(changed: () => void): () => void;
}

/** What this device keeps about a set it shares across restarts. */
export interface Saved {
  v: 1;
  hostId: string;
  kind: ClientSettingsKind;
  /** The set on the host ("" until it took the first settings) and the newest revision taken from it. */
  id: string;
  rev: number;
  /** Each setting as it was here when it last matched the set (`digest`); one never synced has none. */
  seen: Record<string, string>;
  /** Settings changed here that the host doesn't have yet, and when (0: not known). */
  changed: Record<string, number>;
  /** Settings of the set this device can't tell anything about yet (`SyncSource.knows`). */
  unplaced: Record<string, Json>;
  /** When this device and the host last agreed. */
  at: number;
  /** The app version that did: another one may know settings and values this one passed over. */
  version: string;
  /**
   * What all devices share, before the first exchange (`Replica.meet`). `from`: the set of this kind that had it until
   * now, which is what `seen` and `changed` are about. `base`: what each setting was here when this device left the
   * shared set before. Neither: this device was never in it.
   */
  meeting?: { from?: string; base?: Digests };
}

export interface ReplicaDeps {
  sources: readonly SyncSource[];
  hosts: SyncHosts;
  /** This device's name, and the id it gave itself. */
  device(): { name: string; id: string };
  now(): number;
  /** Which replica's values a store is taking right now. */
  taking: { by: Replica | null };
  /** The sets of the two kinds of devices, this device's last. */
  kinds(): readonly ClientSettingsKind[];
  /** Of the kinds' sets, by id: the revision up to which this device has what they say about what all share. */
  heard: Record<string, number>;
}

/** What there is to do for a set. */
export type Todo = "meet" | "place" | "put" | "get";

/** A setting on its way to the host, and when it was changed, by this device's clock (0: not known). */
type Out = readonly [key: string, value: Json, at: number];

/** A row of changes (a slider's steps) goes out as one, this long after the last. */
export const PUSH_AFTER_MS = 1_000;
/** What one request carries at most, in characters; the rest follows in the next. */
const PUT_CHARS = 400_000;
/** What a host takes for one setting (tf-hostd `MAX_VALUE`), in bytes. */
const VALUE_BYTES = 256 * 1024;
/** Stands for something else than whatever is here: this device's side of the setting has to go out. */
export const DIFFERS = "?";

/** What the shared set keeps about itself (`HEARD`), as settings like any other. */
const heardBy = (heard: Record<string, number>): SyncSource => ({
  keys: [HEARD],
  shared: [HEARD],
  read: () => Object.fromEntries(Object.entries(heard).map(([id, rev]) => [HEARD + id, rev])),
  write(values) {
    for (const [key, rev] of Object.entries(values)) if (typeof rev === "number") heard[key.slice(HEARD.length)] = rev;
  },
  subscribe: () => () => {},
  both: (_key, mine, theirs) => ({ value: Math.max(Number(mine), Number(theirs)) }),
});

/** This device couldn't save a value it took from the host. */
export class NotSaved extends Error {
  constructor(cause: unknown) {
    super("not saved on this device", { cause });
  }
}

export class Replica {
  /** It was left: whatever was under way for it ends when it sees that. */
  over = false;
  /** Why the host refused, or this device couldn't save what it has (`here`). */
  problem: { message: string; hint?: string; here?: true } | null = null;
  /** Refused: nothing goes out until something changes. */
  held = false;
  /** Settings the host has no room for: too large, or more than it keeps. */
  readonly tooLarge = new Set<string>();
  private readonly parts: readonly Part[];
  /** Each store as it was looked at last. */
  private readonly local = new Map<Part, Digests>();
  /** Settings being taken from the host right now: what they were here, and what they become. */
  private readonly writing = new Map<string, { from: string; to: string }>();
  /** The host has said what is new since it came online. */
  private greeted = false;
  /** The host's own word (`kept`) that was looked into last. */
  private looked: string | null = null;
  private dueAt = 0;

  constructor(
    readonly saved: Saved,
    scope: Scope,
    private readonly deps: ReplicaDeps,
  ) {
    this.parts = partsOf(scope === "shared" ? [...deps.sources, heardBy(deps.heard)] : deps.sources, scope);
    for (const part of this.parts) {
      const now = look(part);
      if (now) this.compare(part, now);
    }
  }

  /** Whatever happened with the host so far: the next connection begins anew. */
  offline(): void {
    this.greeted = false;
    this.looked = null;
    this.held = false;
  }

  // ───────────────────────────── changes here ─────────────────────────────

  private owner(key: string): Part | undefined {
    return this.parts.find((part) => part.has(key));
  }

  private knows({ source }: Part, key: string): boolean {
    return source.knows?.(key) ?? true;
  }

  /** Whether a setting is here as the set has it; one never synced has to be nowhere. */
  private matches(key: string, now: Digests): boolean {
    const seen = this.saved.seen[key];
    return seen === undefined ? !(key in now) : seen === (now[key] ?? NONE);
  }

  /**
   * Writes down what was changed here since `part` was looked at last; whether anything was. A setting that isn't as the
   * set has it without having moved since then was changed while nothing watched (the app was closed, or its host wasn't
   * known): after this device and the host last agreed.
   */
  private compare(part: Part, now: Digests): boolean {
    const s = this.saved;
    const was = this.local.get(part);
    this.local.set(part, now);
    // A device that joins has changed nothing yet: how it differs from the set comes up when they meet.
    if (s.meeting && s.meeting.from === undefined && !was) s.seen = { ...now, ...s.seen };
    const synced = [...Object.keys(s.seen), ...Object.keys(s.changed)].filter((key) => part.has(key));
    let any = false;
    for (const key of new Set([...Object.keys(was ?? {}), ...Object.keys(now), ...synced])) {
      // What the set says about it is about to be taken.
      if (key in s.unplaced || !this.knows(part, key)) continue;
      const moved = was !== undefined && was[key] !== now[key];
      const w = this.writing.get(key);
      const d = now[key] ?? NONE;
      if (w && (!moved || d === w.to || d === w.from)) continue;
      if (this.matches(key, now)) {
        if (!(key in s.changed)) continue;
        delete s.changed[key];
      } else if (d === NONE && part.source.letGo?.(key)) {
        // Only this device is without it.
        delete s.seen[key];
        delete s.changed[key];
      } else if (moved) s.changed[key] = this.deps.now();
      else if (!(key in s.changed)) s.changed[key] = key in s.seen ? s.at : 0;
      else continue;
      this.tooLarge.delete(key);
      any = true;
    }
    return any;
  }

  /** `source` changed, to `values`; whether that is something to send, or to keep. */
  notice(source: SyncSource, values: Readonly<Record<string, Json>>): boolean {
    const part = this.parts.find((p) => p.source === source);
    const now = part && look(part, values);
    if (!now) return false;
    const { by } = this.deps.taking;
    if (by && by !== this) return this.follow(part, now);
    if (!this.compare(part, now)) return false;
    this.dueAt = this.deps.now() + PUSH_AFTER_MS;
    this.held = false;
    return true;
  }

  /** The other set's values changed settings of this one too (the theme in use was deleted): nobody's choice, so none that goes out. */
  private follow(part: Part, now: Digests): boolean {
    const was = this.local.get(part) ?? {};
    this.local.set(part, now);
    const moved = Object.keys({ ...was, ...now }).filter((key) => was[key] !== now[key]);
    for (const key of moved) this.settle(key, now);
    return moved.length > 0;
  }

  // ───────────────────────────── with the host ─────────────────────────────

  /** The keys that can go out. */
  outgoing(): string[] {
    return Object.keys(this.saved.changed).filter((key) => !this.tooLarge.has(key));
  }

  /** Whether the host and this device agree, as far as this device knows. */
  get agreed(): boolean {
    return this.greeted && this.outgoing().length === 0;
  }

  /** What `HostInfo` says about the set, as a word to compare. */
  private word(): string {
    const set = this.deps.hosts.kept(this.saved.hostId)?.[this.saved.kind];
    return set ? `${set.id}/${set.rev}` : "";
  }

  /** What there is to do now; a number: not before so many ms; null: nothing. */
  next(): Todo | number | null {
    const s = this.saved;
    if (this.held || this.parts.some((part) => !this.local.has(part))) return null;
    if (this.placeable().length > 0) return "place";
    if (this.deps.hosts.phase(s.hostId) !== "online") return null;
    const kept = this.deps.hosts.kept(s.hostId);
    if (!kept || (s.kind === "shared" && !kept.keepsShared)) return null;
    if (s.meeting) return "meet";
    const out = this.outgoing().length > 0;
    // A put's answer has what is new there too.
    if (!this.greeted || !s.id) return out || !s.id ? "put" : "get";
    const wait = this.dueAt - this.deps.now();
    if (out && wait <= 0) return "put";
    const word = this.word();
    if (word !== this.looked) {
      const set = kept[s.kind];
      if (set?.id !== s.id || set.rev > s.rev) return "get";
      // Nothing new, but the next word may be the one from before (none, for a set that was begun here and is forgotten).
      this.looked = word;
    }
    return out ? wait : null;
  }

  step(todo: Todo): Promise<void> {
    if (todo === "meet") return this.meet();
    if (todo === "put") return this.put();
    if (todo === "get") return this.get();
    const { unplaced } = this.saved;
    return this.apply(Object.fromEntries(this.placeable().map((key) => [key, unplaced[key] ?? null])), () => this.deps.now());
  }

  private who(): { device: string; deviceId: string } {
    const { name, id } = this.deps.device();
    return { device: name, deviceId: id };
  }

  /** Null: the host has no such set (it was forgotten this moment, or lost). */
  private ask(p: ClientSettingsParams): Promise<ClientSettings | null> {
    return this.deps.hosts.get(this.saved.hostId, p).catch((e: unknown) => {
      if (toApiError(e).code === "not_found") return null;
      throw e;
    });
  }

  /**
   * The first exchange of what all devices share. What is here comes together with the set, and with what the sets of
   * the kinds of devices say that it hasn't heard (`unite.ts`); what the set lacks of that goes out before anything is
   * taken here. So nothing is lost where it breaks off, where this device or the host has no room for all of it, or
   * where something is changed meanwhile, here or in the set: it is done once more then, and comes to the same.
   */
  private async meet(): Promise<void> {
    const s = this.saved;
    const { hosts, heard } = this.deps;
    const { from, base } = s.meeting ?? {};
    const looked = this.word();
    // Another device may have begun it by now.
    s.id ||= hosts.kept(s.hostId)?.shared?.id ?? "";
    let answer = s.id ? await this.ask({ kind: s.kind, id: s.id, ...this.who() }) : null;
    const set = answer && sideOf(this.parts, answer);
    let now = answer?.now;
    const kinds: OfKind[] = [];
    for (const kind of this.deps.kinds()) {
      const id = hosts.kept(s.hostId)?.[kind]?.id;
      if (id === undefined) continue;
      const mark = set?.get(HEARD + id)?.value;
      const since = Number(mark ?? heard[id] ?? 0);
      const news = await this.ask({ kind, ...(since ? { since } : {}) });
      // A device that joins may still have what the set had before.
      const whole = set && since && from === undefined ? await this.ask({ kind }) : null;
      if (!news) continue;
      const side = sideOf(this.parts, news, true);
      kinds.push({ id: news.id, rev: news.rev, news: side, known: mark !== undefined, old: new Map([...sideOf(this.parts, whole)].filter(([key]) => !side.has(key))) });
      now = news.now ?? now;
    }
    if (this.over) return;
    now ??= this.deps.now();
    const ahead = this.deps.now() - now;
    const before = { ...s.changed };
    const here = this.here(ahead);
    const all: Out[] = lacking({ parts: this.parts, set, kinds, here, from, base, now }).map(([key, { value, at }]) => [key, value, at && at + ahead]);
    try {
      const requests = this.requests(all);
      for (const some of answer ? requests : [requests.shift() ?? [], ...requests]) {
        answer = await this.send(some, (key) => !set?.has(key), { ifRev: answer?.rev });
        s.id = answer.id;
      }
    } catch (e) {
      if (toApiError(e).code === "conflict") return;
      throw e;
    }
    if (this.over || !answer) return;
    if (Object.keys({ ...before, ...s.changed }).some((key) => before[key] !== s.changed[key])) return;
    delete s.meeting;
    s.changed = {};
    s.seen = Object.assign({}, ...this.local.values()) as Record<string, string>;
    // What found no room there has it here.
    const only = all.filter(([key]) => this.tooLarge.has(key) && !here.has(key)).map(([key, value]) => [key, value] as const);
    await this.take(answer, looked, Object.fromEntries(only));
  }

  /** What is here, with the time of what was changed and isn't on the host yet. `ahead`: how much this device's clock is, of the host's. */
  private here(ahead: number): Side {
    const { name: by } = this.deps.device();
    const { changed } = this.saved;
    const here = new Map<string, Said>();
    for (const part of this.parts) {
      const values = part.source.read() ?? {};
      for (const key of new Set([...Object.keys(values), ...Object.keys(changed)])) {
        const at = changed[key];
        if (part.has(key) && this.knows(part, key)) here.set(key, { value: values[key] ?? null, by, ...(at ? { at: at - ahead, made: true } : { at: 0 }) });
      }
    }
    return here;
  }

  /** `all` in requests of a size that gets through; what is too large for any host stays here. */
  private requests(all: readonly Out[]): Out[][] {
    const requests: Out[][] = [];
    let size = Number.POSITIVE_INFINITY;
    for (const one of all) {
      const text = canonical(one[1]);
      if (text.length * 3 > VALUE_BYTES && new TextEncoder().encode(text).length > VALUE_BYTES) {
        this.tooLarge.add(one[0]);
        continue;
      }
      size += text.length;
      if (size > PUT_CHARS) {
        requests.push([]);
        size = text.length;
      }
      requests.at(-1)?.push(one);
    }
    return requests;
  }

  /** Puts settings into the set. A host that is full keeps what it has: items that are new to it (`fresh`) stay here then, and the rest goes on. */
  private async send(some: readonly Out[], fresh: (key: string) => boolean, how: Pick<ClientSettingsPutParams, "since" | "ifRev">): Promise<ClientSettings> {
    const { hostId, kind, id } = this.saved;
    const put = (out: readonly Out[]) => {
      const now = this.deps.now();
      const entries = Object.fromEntries(out.map(([key, value, at]) => [key, { value, agoMs: Math.max(0, now - at) }]));
      return this.deps.hosts.put(hostId, { kind, ...this.who(), entries, ...(id ? { id } : {}), ...how });
    };
    try {
      return await put(some);
    } catch (e) {
      const extra = some.filter(([key]) => fresh(key) && !this.owner(key)?.names.includes(key));
      if (toApiError(e).code !== "too_large" || extra.length === 0) throw e;
      for (const [key] of extra) this.tooLarge.add(key);
      return put(some.filter((one) => !extra.includes(one)));
    }
  }

  /** Sends what was changed here; the answer has what holds, and what other devices changed. */
  private async put(): Promise<void> {
    const s = this.saved;
    const looked = this.word();
    const values = new Map(this.parts.map((part) => [part, part.source.read() ?? {}]));
    const all: Out[] = [];
    for (const key of this.outgoing()) {
      const part = this.owner(key);
      // Else a setting this app no longer has.
      if (part) all.push([key, values.get(part)?.[key] ?? null, s.changed[key] ?? 0]);
      else delete s.changed[key];
    }
    const [some = []] = this.requests(all);
    if (s.id && some.length === 0) return;
    const answer = await this.send(some, (key) => !(key in s.seen), s.rev ? { since: s.rev } : {});
    if (this.over) return;
    // One changed again since it was sent goes out again.
    for (const [key, value] of some) {
      const now = this.local.get(this.owner(key) as Part) ?? {};
      if (!this.tooLarge.has(key) && (now[key] ?? NONE) === digest(value)) this.settle(key, now);
    }
    await this.take(answer, looked);
  }

  private async get(): Promise<void> {
    const s = this.saved;
    const looked = this.word();
    const answer = await this.ask({ kind: s.kind, id: s.id, ...this.who(), ...(s.rev ? { since: s.rev } : {}) });
    if (this.over) return;
    if (answer) return this.take(answer, looked);
    // The host lost what it had: this device has it all, as old as when they last agreed.
    s.rev = 0;
    s.seen = {};
    for (const now of this.local.values()) for (const key of Object.keys(now)) s.changed[key] ??= s.at;
    this.greeted = true;
    this.looked = looked;
    this.dueAt = 0;
  }

  /** Takes an answer of the host, with `more`: its settings into this device's, except those changed here meanwhile. */
  private async take(answer: ClientSettings, looked: string, more: Readonly<Record<string, Json>> = {}): Promise<void> {
    const s = this.saved;
    const everything = s.rev === 0;
    s.id = answer.id;
    const now = this.deps.now();
    const { entries } = answer;
    await this.apply({ ...more, ...Object.fromEntries(Object.entries(entries).map(([key, e]) => [key, e.value as Json])) }, (key) => {
      const at = entries[key]?.at;
      return at === undefined || answer.now === undefined ? now : now - Math.max(0, answer.now - at);
    });
    if (this.over) return;
    if (everything) {
      // Only here: the set gets it, unless another device says otherwise first.
      for (const [part, now] of this.local) {
        for (const key of Object.keys(now)) {
          if (key in entries || key in s.changed || !this.knows(part, key)) continue;
          delete s.seen[key];
          s.changed[key] = 0;
        }
      }
    }
    s.rev = answer.rev;
    s.at = this.deps.now();
    this.greeted = true;
    this.looked = looked;
  }

  private placeable(): string[] {
    return Object.keys(this.saved.unplaced).filter((key) => {
      const part = this.owner(key);
      return part !== undefined && this.knows(part, key);
    });
  }

  private async apply(values: Readonly<Record<string, Json>>, at: (key: string) => number): Promise<void> {
    const s = this.saved;
    const taken = new Map<Part, Record<string, Json>>();
    for (const [key, value] of Object.entries(values)) {
      const part = this.owner(key);
      delete s.unplaced[key];
      if (!part || key in s.changed) continue;
      if (!this.knows(part, key)) {
        s.unplaced[key] = value;
        continue;
      }
      const now = this.local.get(part) ?? {};
      const [from, to] = [now[key] ?? NONE, digest(value)];
      if (from === to) {
        this.settle(key, now);
        continue;
      }
      this.writing.set(key, { from, to });
      taken.set(part, { ...taken.get(part), [key]: value });
    }
    for (const [part, some] of taken) {
      try {
        await this.write(part, some, at);
      } catch (e) {
        // The same answer is asked for again.
        for (const key of Object.keys(some)) this.writing.delete(key);
        throw new NotSaved(e);
      }
      if (this.over) return;
      const now = look(part) ?? {};
      this.local.set(part, now);
      for (const key of Object.keys(some)) {
        const w = this.writing.get(key);
        this.writing.delete(key);
        const d = now[key] ?? NONE;
        // As it was: this app can't use the value, or has no room for it. Anything else but the value: changed here meanwhile.
        if (d === w?.to || d === w?.from) this.settle(key, now);
        else s.changed[key] = this.deps.now();
      }
    }
  }

  private write({ source }: Part, values: Readonly<Record<string, Json>>, at: (key: string) => number): void | Promise<void> {
    const { taking } = this.deps;
    taking.by = this;
    try {
      return source.write(values, at);
    } finally {
      taking.by = null;
    }
  }

  /** The setting is here as the set has it, or as near as this app gets. */
  private settle(key: string, now: Digests): void {
    const s = this.saved;
    delete s.changed[key];
    const d = now[key];
    if (d === undefined) delete s.seen[key];
    else s.seen[key] = d;
  }
}
