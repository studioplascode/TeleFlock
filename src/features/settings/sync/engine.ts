import type { ClientSettings, ClientSettingsForgetParams, ClientSettingsInfo, ClientSettingsKind, ClientSettingsParams, ClientSettingsPutParams } from "@/core/gen";
import { toApiError } from "@/core/errors";
import { hashString } from "@/design/lib/hash";

/*
 * Settings sync, the part that keeps this device and the set on a host the same (docs/architecture.md §6.44). It knows
 * settings by key and value only; `registry.ts` says which there are, `store.ts` runs it on the app's own hosts.
 *
 * - A setting changed here is written down with its time at once and goes out a moment later, or when the host is back.
 *   The host decides between two devices' changes of one setting (the later one wins) and answers what holds.
 * - `seen` is each setting as it was here when it last matched the set. Only a setting that differs from it was changed
 *   here, so one taken from the host never goes back as a change of this device.
 * - What only another app version knows is left alone: its keys stay on the host, a value this app can't use leaves the
 *   setting here as it is.
 */

/** A setting's value: whatever JSON can say. */
export type Json = null | boolean | number | string | object;

export type SyncKind = ClientSettingsKind;

/** One store's settings, by key. An item of a list (a template, a theme) is a setting of its own. */
export interface SyncSource {
  /** The names of its settings: `motion`, or `template:` for the items of a list (`template:<id>`). */
  keys: readonly string[];
  /** Its settings now: one that isn't set is null, an item that isn't there has no key. Null until the store has loaded. */
  read(): Readonly<Record<string, Json>> | null;
  /** Takes values from the host (null: not set, or the item is gone) the way the user's own change would; one it can't use stays as it is here. */
  write(values: Readonly<Record<string, Json>>): void | Promise<void>;
  subscribe(changed: () => void): () => void;
  /** Whether this device can tell about `key` now (not about a muted agent of a host it doesn't know). Absent: always. */
  knows?(key: string): boolean;
}

/** The app's hosts, as sync needs them. */
export interface SyncHosts {
  /** Null while the app's hosts aren't known yet. */
  phase(hostId: string): "online" | "away" | "removed" | null;
  /** What the user calls it; null when it isn't among them. */
  name(hostId: string): string | null;
  /** What the host keeps now (`HostInfo.clientSettings`); undefined: its TeleFlock can't. */
  kept(hostId: string): ClientSettingsInfo | undefined;
  get(hostId: string, p: ClientSettingsParams): Promise<ClientSettings>;
  put(hostId: string, p: ClientSettingsPutParams): Promise<ClientSettings>;
  forget(hostId: string, p: ClientSettingsForgetParams): Promise<unknown>;
  /** Tells of every change of `phase`, `name` and `kept`. */
  subscribe(changed: () => void): () => void;
}

export interface SyncDeps {
  sources: readonly SyncSource[];
  /** The app's version. */
  version: string;
  hosts: SyncHosts;
  storage: { read(): string | null; write(value: string | null): void };
  kind(): SyncKind;
  /** This device's name. */
  device(): string;
  now(): number;
  /** Runs `fn` after `ms`; returns the cancel. */
  after(ms: number, fn: () => void): () => void;
  show(view: SyncView): void;
  /** Sync went off by itself: the saved settings are gone from the host, or another device's were there first. */
  lost(why: string): void;
}

/**
 * `away`: the host isn't connected. `old`: its TeleFlock can't keep settings. `removed`: it is no longer among this
 * device's hosts. `refused`: it didn't take the settings, or this device couldn't (`problem`). In all of them this
 * device goes on with its own.
 */
export type SyncPhase = "off" | "synced" | "syncing" | "away" | "old" | "removed" | "refused";

export interface SyncView {
  on: boolean;
  kind: SyncKind;
  /** The host the settings are saved on, while sync is on. */
  hostId: string | null;
  hostName: string | null;
  phase: SyncPhase;
  /** Settings changed here that the host doesn't have yet. */
  waiting: number;
  /** Settings too large for a host: they stay on this device. */
  tooLarge: number;
  /** When this device and the host last agreed. */
  at: number | null;
  /** Why the host refused, or this device couldn't save what it has (`here`), or why sync went off by itself. */
  problem: { message: string; hint?: string; here?: true } | null;
  /** The host has settings of another device already: which ones are to be used? */
  question: { hostId: string; by: string; at: number } | null;
}

/** What this device keeps about its sync across restarts. */
interface Saved {
  v: 1;
  hostId: string;
  kind: SyncKind;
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
}

type Digests = Readonly<Record<string, string>>;

/** A row of changes (a slider's steps) goes out as one, this long after the last. */
const PUSH_AFTER_MS = 1_000;
/** After the connection broke or the host was busy: when to try again. */
const RETRY_MS = [5_000, 30_000, 120_000];
/** What one request carries at most, in characters; the rest follows in the next. */
const PUT_CHARS = 400_000;
/** What a host takes for one setting (tf-hostd `MAX_VALUE`), in bytes. */
const VALUE_BYTES = 256 * 1024;
/** Not set, or not there. */
const NONE = "null";
/** Stands for something else than whatever is here: this device's side of the setting has to go out. */
const DIFFERS = "?";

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

const digested = new WeakMap<object, string>();

/** What stands for a value in what this device keeps: the value while it is short, else its length and hash. */
function digest(v: Json): string {
  const known = typeof v === "object" && v !== null ? digested.get(v) : undefined;
  if (known) return known;
  const text = canonical(v);
  const d = text.length <= 40 ? text : `#${text.length}.${hashString(text).toString(36)}`;
  if (typeof v === "object" && v !== null) digested.set(v, d);
  return d;
}

function digests(values: Readonly<Record<string, Json>>): Digests {
  return Object.fromEntries(Object.entries(values).map(([key, v]) => [key, digest(v)]));
}

function parse(raw: string | null): Saved | { note: string } | null {
  try {
    const v = JSON.parse(raw ?? "null") as (Partial<Saved> & { note?: unknown }) | null;
    if (typeof v?.note === "string") return { note: v.note };
    if (v?.v !== 1 || typeof v.hostId !== "string" || (v.kind !== "desktop" && v.kind !== "mobile")) return null;
    return { v: 1, hostId: v.hostId, kind: v.kind, id: v.id ?? "", rev: v.rev ?? 0, seen: v.seen ?? {}, changed: v.changed ?? {}, unplaced: v.unplaced ?? {}, at: v.at ?? 0, version: v.version ?? "" };
  } catch {
    return null;
  }
}

/** This device couldn't save a value it took from the host. */
class NotSaved extends Error {
  constructor(cause: unknown) {
    super("not saved on this device", { cause });
  }
}

export class SettingsSync {
  /** Null while sync is off. Every turning on makes a new one: what was under way for the last one ends when it sees that. */
  private saved: Saved | null = null;
  /** Each source as it was looked at last. */
  private readonly local = new Map<SyncSource, Digests>();
  /** Settings being taken from the host right now: what they were here, and what they become. */
  private readonly writing = new Map<string, { from: string; to: string }>();
  private readonly tooLarge = new Set<string>();
  private question: SyncView["question"] = null;
  private problem: SyncView["problem"] = null;
  private busy = false;
  /** Refused, or the connection broke: nothing goes out until something changes, or the alarm. */
  private held = false;
  private tries = 0;
  /** The host has said what is new since it came online. */
  private greeted = false;
  /** The host's own word (`kept`) that was looked into last. */
  private looked: string | null = null;
  private dueAt = 0;
  private alarm: (() => void) | null = null;
  private stops: (() => void)[] = [];
  private shown = "";

  constructor(private readonly deps: SyncDeps) {}

  /** Goes on where the last run of the app stopped. */
  start(): void {
    const kept = parse(this.deps.storage.read());
    if (kept && "note" in kept) this.problem = { message: kept.note };
    else if (kept && kept.kind !== this.deps.kind()) this.otherKind();
    else if (kept) this.join(kept.version === this.deps.version ? kept : { ...kept, rev: 0, version: this.deps.version });
    this.publish();
  }

  /** Ends this run as closing the app does: what isn't sent yet goes out in the next. */
  stop(): void {
    this.leave();
  }

  /** Another window of the app on this device wrote what is kept: sync turned on, off or to another host there is so here too. */
  follow(): void {
    const kept = parse(this.deps.storage.read());
    const other = kept && "hostId" in kept ? kept : null;
    // One that is only beginning a set there has no id yet; the next word brings it.
    if (other ? !other.id || (other.id === this.saved?.id && other.hostId === this.saved.hostId) : !this.saved) return;
    this.leave();
    this.start();
  }

  /** What kind of device this is may have changed (a browser can be told that it counts as a phone). */
  refresh(): void {
    if (this.saved && this.saved.kind !== this.deps.kind()) this.otherKind();
    this.publish();
  }

  // ───────────────────────────── what the user asks for ─────────────────────────────

  /** Shares this device's settings through `hostId`. A host that keeps some already: the user is asked which to use (`choose`). */
  turnOn(hostId: string): void {
    const set = this.deps.hosts.kept(hostId)?.[this.deps.kind()];
    if (!this.saved) this.deps.storage.write(null);
    this.problem = null;
    // The set this device shares, reached another way (one machine, two of the user's hosts): nothing to ask.
    if (this.saved && set?.id === this.saved.id) this.join({ ...this.saved, hostId });
    else if (set) this.question = { hostId, by: set.by, at: set.at };
    else this.offer(hostId);
    this.publish();
  }

  /** `use`: the saved settings replace this device's, and get what they don't have yet. `replace`: the other way round. */
  async choose(how: "use" | "replace"): Promise<void> {
    const hostId = this.question?.hostId;
    if (hostId === undefined) return;
    const kind = this.deps.kind();
    const id = this.deps.hosts.kept(hostId)?.[kind]?.id;
    if (id === undefined) this.offer(hostId); // Forgotten while the question stood.
    else if (how === "use") {
      const next = this.fresh(hostId, kind, id);
      // What is here counts as synced, so all of the set applies; from `rev` 0 the first answer has all of it.
      for (const now of this.look().values()) Object.assign(next.seen, now);
      this.join(next);
    } else {
      const set = await this.deps.hosts.get(hostId, { kind, id });
      if (this.question?.hostId !== hostId) return;
      const next = this.fresh(hostId, kind, id);
      next.rev = set.rev;
      for (const [source, mine] of this.look()) {
        for (const key of Object.keys(mine)) next.changed[key] = next.at;
        for (const [key, e] of Object.entries(set.entries)) {
          if (e.value === null || key in mine || this.owner(key) !== source) continue;
          if (!this.knows(source, key)) {
            next.unplaced[key] = e.value as Json;
            continue;
          }
          next.seen[key] = DIFFERS;
          next.changed[key] = next.at;
        }
      }
      this.join(next);
    }
    this.publish();
  }

  /** The question goes away; sync stays as it was. */
  cancel(): void {
    this.question = null;
    this.publish();
  }

  /** This device keeps its settings as they are, and the host the saved ones. */
  turnOff(): void {
    this.leave();
    this.problem = null;
    this.deps.storage.write(null);
    this.publish();
  }

  /** Removes the settings saved on `hostId`; sync through it goes off. */
  async forget(hostId: string): Promise<void> {
    // The host tells every device before it answers this one, which has nothing to look into.
    this.held = true;
    try {
      await this.deps.hosts.forget(hostId, { kind: this.saved?.kind ?? this.deps.kind(), device: this.deps.device() });
      if (this.saved?.hostId === hostId) this.turnOff();
    } finally {
      this.held = false;
      this.pump();
    }
  }

  /** Tries again what the host refused. */
  retry(): void {
    this.held = false;
    this.problem = null;
    this.pump();
    this.publish();
  }

  // ───────────────────────────── on and off ─────────────────────────────

  private fresh(hostId: string, kind: SyncKind, id: string): Saved {
    return { v: 1, hostId, kind, id, rev: 0, seen: {}, changed: {}, unplaced: {}, at: this.deps.now(), version: this.deps.version };
  }

  /** Begins a set on `hostId` with everything here. */
  private offer(hostId: string): void {
    const next = this.fresh(hostId, this.deps.kind(), "");
    for (const now of this.look().values()) for (const key of Object.keys(now)) next.changed[key] = next.at;
    this.join(next);
  }

  private join(saved: Saved): void {
    this.leave();
    this.saved = saved;
    this.question = null;
    this.problem = null;
    for (const source of this.deps.sources) {
      const values = source.read();
      if (values) this.compare(source, digests(values));
      this.stops.push(source.subscribe(() => this.noticed(source)));
    }
    this.stops.push(this.deps.hosts.subscribe(() => this.hostChanged()));
    this.save();
    this.pump();
  }

  private leave(): void {
    for (const stop of this.stops) stop();
    this.stops = [];
    this.saved = null;
    this.local.clear();
    this.writing.clear();
    this.tooLarge.clear();
    this.alarm?.();
    this.alarm = null;
    this.dueAt = 0;
    this.offline();
  }

  /** Whatever happened with the host so far: the next connection begins anew. */
  private offline(): void {
    this.greeted = false;
    this.looked = null;
    this.held = false;
    this.tries = 0;
  }

  /** The saved settings are gone from the host: this device goes on alone, and says so. */
  private lost(why: string): void {
    this.leave();
    this.problem = { message: why };
    this.deps.storage.write(JSON.stringify({ v: 1, note: why }));
    this.deps.lost(why);
  }

  /** The set this device shared is for the other kind of device now. */
  private otherKind(): void {
    const kind = this.deps.kind() === "mobile" ? "phone" : "computer";
    this.lost(`This device counts as a ${kind} now, and ${kind}s have settings of their own`);
  }

  // ───────────────────────────── changes here ─────────────────────────────

  /** Every source that has loaded, as it is now. */
  private look(): Map<SyncSource, Digests> {
    return new Map(
      this.deps.sources.flatMap((source) => {
        const values = source.read();
        return values ? [[source, digests(values)] as const] : [];
      }),
    );
  }

  private owner(key: string): SyncSource | undefined {
    return this.deps.sources.find((source) => source.keys.some((k) => (k.endsWith(":") ? key.startsWith(k) : key === k)));
  }

  private knows(source: SyncSource, key: string): boolean {
    return source.knows?.(key) ?? true;
  }

  /** Whether a setting is here as the set has it; one never synced has to be nowhere. */
  private matches(key: string, now: Digests): boolean {
    const seen = this.saved?.seen[key];
    return seen === undefined ? !(key in now) : seen === (now[key] ?? NONE);
  }

  /**
   * Writes down what was changed here since `source` was looked at last; whether anything was. A setting that isn't as
   * the set has it without having moved since then was changed while nothing watched (the app was closed, or its host
   * wasn't known): after this device and the host last agreed.
   */
  private compare(source: SyncSource, now: Digests): boolean {
    const s = this.saved;
    if (!s) return false;
    const was = this.local.get(source);
    this.local.set(source, now);
    const synced = [...Object.keys(s.seen), ...Object.keys(s.changed)].filter((key) => this.owner(key) === source);
    let any = false;
    for (const key of new Set([...Object.keys(was ?? {}), ...Object.keys(now), ...synced])) {
      // What the set says about it is about to be taken.
      if (key in s.unplaced || !this.knows(source, key)) continue;
      const moved = was !== undefined && was[key] !== now[key];
      const w = this.writing.get(key);
      const d = now[key] ?? NONE;
      if (w && (!moved || d === w.to || d === w.from)) continue;
      if (this.matches(key, now)) {
        if (!(key in s.changed)) continue;
        delete s.changed[key];
      } else if (moved) s.changed[key] = this.deps.now();
      else if (!(key in s.changed)) s.changed[key] = key in s.seen ? s.at : 0;
      else continue;
      this.tooLarge.delete(key);
      any = true;
    }
    return any;
  }

  /** A store changed. */
  private noticed(source: SyncSource): void {
    const values = this.saved && source.read();
    if (!values) return;
    // Nothing of the user's: a value just taken from the host, or a host is known now, and with it what the set says about its agents.
    if (!this.compare(source, digests(values))) return this.pump();
    this.dueAt = this.deps.now() + PUSH_AFTER_MS;
    this.held = false;
    this.save();
    this.pump();
    this.publish();
  }

  // ───────────────────────────── with the host ─────────────────────────────

  private hostChanged(): void {
    const s = this.saved;
    if (!s) return;
    if (this.deps.hosts.phase(s.hostId) !== "online") this.offline();
    this.pump();
    this.publish();
  }

  /** The keys that can go out. */
  private outgoing(): string[] {
    return Object.keys(this.saved?.changed ?? {}).filter((key) => !this.tooLarge.has(key));
  }

  /** What `HostInfo` says about the set, as a word to compare. */
  private word(): string {
    const s = this.saved;
    const set = s && this.deps.hosts.kept(s.hostId)?.[s.kind];
    return set ? `${set.id}/${set.rev}` : "";
  }

  /** What there is to do now; null: nothing, or not yet (then the alarm is set). */
  private next(): "place" | "put" | "get" | null {
    const s = this.saved;
    if (!s || this.held || this.deps.sources.some((source) => !this.local.has(source))) return null;
    if (this.placeable().length > 0) return "place";
    if (this.deps.hosts.phase(s.hostId) !== "online") return null;
    const kept = this.deps.hosts.kept(s.hostId);
    if (!kept) return null;
    const out = this.outgoing().length > 0;
    // A put's answer has what is new there too.
    if (!this.greeted || !s.id) return out || !s.id ? "put" : "get";
    if (out) {
      const wait = this.dueAt - this.deps.now();
      if (wait <= 0) return "put";
      this.wakeIn(wait);
    }
    const set = kept[s.kind];
    return this.word() !== this.looked && (set?.id !== s.id || set.rev > s.rev) ? "get" : null;
  }

  private wakeIn(ms: number): void {
    this.alarm?.();
    this.alarm = this.deps.after(ms, () => {
      this.alarm = null;
      this.held = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.busy || !this.next()) return;
    this.busy = true;
    void this.run().finally(() => {
      this.busy = false;
      this.publish();
      this.pump();
    });
  }

  private async run(): Promise<void> {
    for (let todo = this.next(); todo; todo = this.next()) {
      const s = this.saved;
      if (!s) return;
      this.publish();
      try {
        if (todo === "place") await this.apply(s, Object.fromEntries(this.placeable().map((key) => [key, s.unplaced[key] ?? null])));
        else await (todo === "put" ? this.put(s) : this.get(s));
        if (this.saved !== s) continue;
        this.problem = null;
        this.tries = 0;
        this.save();
      } catch (e) {
        if (this.saved === s) this.failed(e);
      }
    }
  }

  private failed(e: unknown): void {
    if (e instanceof NotSaved) {
      const { message, hint } = toApiError(e.cause);
      this.held = true;
      this.problem = { message, ...(hint ? { hint } : {}), here: true };
      return;
    }
    const err = toApiError(e);
    const s = this.saved;
    const host = (s && this.deps.hosts.name(s.hostId)) ?? "this host";
    if (err.code === "gone") return this.lost(err.message.replace("this host", () => host));
    if (err.code === "exists") {
      // Another device was first. `HostInfo` says so any moment, and then the user is asked.
      const first = s && this.deps.hosts.kept(s.hostId)?.[s.kind];
      if (first) {
        this.turnOff();
        this.turnOn(s.hostId);
        return this.deps.lost(`${first.by} saved its settings on ${host} first`);
      }
      this.held = true;
      return this.wakeIn(PUSH_AFTER_MS);
    }
    this.held = true;
    const broke = err.retryable || err.code === "timeout" || err.code === "not_connected";
    if (broke) this.wakeIn(RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)] as number);
    else this.problem = { message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
  }

  /** Sends what was changed here; the answer has what holds, and what other devices changed. */
  private async put(s: Saved): Promise<void> {
    const looked = this.word();
    const at = this.deps.now();
    const entries: ClientSettingsPutParams["entries"] = {};
    const sent: [source: SyncSource, key: string, as: string][] = [];
    const values = new Map(this.deps.sources.map((source) => [source, source.read() ?? {}]));
    let size = 0;
    for (const key of this.outgoing()) {
      const source = this.owner(key);
      if (!source) {
        // A setting this app no longer has.
        delete s.changed[key];
        continue;
      }
      const value = values.get(source)?.[key] ?? null;
      const text = canonical(value);
      if (text.length * 3 > VALUE_BYTES && new TextEncoder().encode(text).length > VALUE_BYTES) {
        this.tooLarge.add(key);
        continue;
      }
      if (size > 0 && size + text.length > PUT_CHARS) continue;
      size += text.length;
      entries[key] = { value, agoMs: Math.max(0, at - (s.changed[key] ?? 0)) };
      sent.push([source, key, digest(value)]);
    }
    if (s.id && sent.length === 0) return;
    const answer = await this.deps.hosts.put(s.hostId, { kind: s.kind, device: this.deps.device(), entries, ...(s.id ? { id: s.id } : {}), ...(s.rev ? { since: s.rev } : {}) });
    if (this.saved !== s) return;
    // One changed again since it was sent goes out again.
    for (const [source, key, as] of sent) {
      const now = this.local.get(source) ?? {};
      if ((now[key] ?? NONE) === as) this.settle(key, now);
    }
    await this.take(s, answer, looked);
  }

  private async get(s: Saved): Promise<void> {
    const looked = this.word();
    let answer: ClientSettings;
    try {
      answer = await this.deps.hosts.get(s.hostId, { kind: s.kind, id: s.id, ...(s.rev ? { since: s.rev } : {}) });
    } catch (e) {
      if (toApiError(e).code !== "not_found" || this.saved !== s) throw e;
      // The host lost what it had: this device has it all, as old as when they last agreed.
      s.rev = 0;
      s.seen = {};
      for (const now of this.local.values()) for (const key of Object.keys(now)) s.changed[key] ??= s.at;
      this.greeted = true;
      this.looked = looked;
      this.dueAt = 0;
      return;
    }
    if (this.saved === s) await this.take(s, answer, looked);
  }

  /** Takes an answer of the host: its settings into this device's, except those changed here meanwhile. */
  private async take(s: Saved, answer: ClientSettings, looked: string): Promise<void> {
    const everything = s.rev === 0;
    s.id = answer.id;
    await this.apply(s, Object.fromEntries(Object.entries(answer.entries).map(([key, e]) => [key, e.value as Json])));
    if (this.saved !== s) return;
    if (everything) {
      // Only here: the set gets it, unless another device says otherwise first.
      for (const [source, now] of this.local) {
        for (const key of Object.keys(now)) {
          if (key in answer.entries || key in s.changed || !this.knows(source, key)) continue;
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
    const s = this.saved;
    return Object.keys(s?.unplaced ?? {}).filter((key) => {
      const source = this.owner(key);
      return source !== undefined && this.knows(source, key);
    });
  }

  private async apply(s: Saved, values: Readonly<Record<string, Json>>): Promise<void> {
    const taken = new Map<SyncSource, Record<string, Json>>();
    for (const [key, value] of Object.entries(values)) {
      const source = this.owner(key);
      delete s.unplaced[key];
      if (!source || key in s.changed) continue;
      if (!this.knows(source, key)) {
        s.unplaced[key] = value;
        continue;
      }
      const now = this.local.get(source) ?? {};
      const [from, to] = [now[key] ?? NONE, digest(value)];
      if (from === to) {
        this.settle(key, now);
        continue;
      }
      this.writing.set(key, { from, to });
      taken.set(source, { ...taken.get(source), [key]: value });
    }
    for (const [source, some] of taken) {
      try {
        await source.write(some);
      } catch (e) {
        // The same answer is asked for again.
        for (const key of Object.keys(some)) this.writing.delete(key);
        throw new NotSaved(e);
      }
      if (this.saved !== s) return;
      const now = digests(source.read() ?? {});
      this.local.set(source, now);
      for (const key of Object.keys(some)) {
        const w = this.writing.get(key);
        this.writing.delete(key);
        const d = now[key] ?? NONE;
        // As it was: this app can't use the value. Anything else but the value: changed here meanwhile.
        if (d === w?.to || d === w?.from) this.settle(key, now);
        else s.changed[key] = this.deps.now();
      }
    }
  }

  /** The setting is here as the set has it, or as near as this app gets. */
  private settle(key: string, now: Digests): void {
    const s = this.saved;
    if (!s) return;
    delete s.changed[key];
    const d = now[key];
    if (d === undefined) delete s.seen[key];
    else s.seen[key] = d;
  }

  // ───────────────────────────── kept and shown ─────────────────────────────

  private save(): void {
    if (this.saved) this.deps.storage.write(JSON.stringify(this.saved));
  }

  private phase(): SyncPhase {
    const s = this.saved;
    if (!s) return "off";
    const host = this.deps.hosts.phase(s.hostId);
    if (host === "removed") return "removed";
    if (host !== "online") return "away";
    if (!this.deps.hosts.kept(s.hostId)) return "old";
    if (this.problem) return "refused";
    return this.busy || !this.greeted || this.outgoing().length > 0 ? "syncing" : "synced";
  }

  private publish(): void {
    const s = this.saved;
    const view: SyncView = {
      on: s !== null,
      kind: s?.kind ?? this.deps.kind(),
      hostId: s?.hostId ?? null,
      hostName: s && this.deps.hosts.name(s.hostId),
      phase: this.phase(),
      waiting: this.outgoing().length,
      tooLarge: this.tooLarge.size,
      at: s?.id ? s.at : null,
      problem: this.problem,
      question: this.question,
    };
    const shown = JSON.stringify(view);
    if (shown === this.shown) return;
    this.shown = shown;
    this.deps.show(view);
  }
}
