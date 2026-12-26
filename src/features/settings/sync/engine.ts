import type { ClientSettingsKind } from "@/core/gen";
import { toApiError } from "@/core/errors";
import { DIFFERS, NotSaved, PUSH_AFTER_MS, Replica, type ReplicaDeps, type Saved, type SyncHosts, type Todo } from "./replica";
import { type Digests, type Json, look, type Part, partsOf, type Scope, type SyncSource } from "./source";

/*
 * Settings sync, the part that decides what this device shares and where (docs/architecture.md §6.44): what all of the
 * person's devices have in common goes to one set on a host (`shared`), the rest to the set of this kind of device
 * (`own`), each kept the same by a `Replica`. `registry.ts` says which settings there are and which are whose,
 * `store.ts` runs it on the app's own hosts.
 *
 * - The user turns both on and off at once. The set of this kind asks before it replaces anything; the shared one never
 *   does: it puts together what the devices have, and nobody loses what they wrote (`unite.ts`).
 * - A device nobody has decided about joins a shared set by itself, and only that one.
 * - A host before 0.10.3 can't keep a shared set: there the set of this kind has everything, until the host can
 *   (`split`). What older apps go on changing there gets into the shared one when a device next meets that: at the
 *   latest when they are updated.
 */

/** What this device is, as far as its settings go: a phone never takes a computer's, nor the other way round. */
export type SyncKind = Exclude<ClientSettingsKind, "shared">;

export interface SyncDeps {
  sources: readonly SyncSource[];
  /** The app's version. */
  version: string;
  hosts: SyncHosts;
  storage: { read(): string | null; write(value: string | null): void };
  kind(): SyncKind;
  /** This device's name. */
  device(): string;
  /** An id nothing else has. */
  newId(): string;
  now(): number;
  /** Runs `fn` after `ms`; returns the cancel. */
  after(ms: number, fn: () => void): () => void;
  show(view: SyncView): void;
  /**
   * Sync went off by itself: the saved settings are gone from the host, another device's were there first, or this device
   * counts as the other kind now. `shares`: what all devices have in common goes on.
   */
  lost(why: string, shares: boolean): void;
  /** This device has begun to share with the person's others by itself, through `hostId`. */
  joined(hostId: string): void;
  /** It could, but sync seems to have been turned off here before: it stays off, and the user is told that their others share. */
  stayedOff(hostId: string): void;
}

/**
 * `away`: the host isn't connected. `old`: its TeleFlock can't keep these settings. `removed`: it is no longer among this
 * device's hosts. `refused`: it didn't take the settings, or this device couldn't (`problem`). In all of them this
 * device goes on with its own.
 */
export type SyncPhase = "off" | "synced" | "syncing" | "away" | "old" | "removed" | "refused";

export interface SyncView {
  on: boolean;
  /** What all of the person's devices have in common is shared with all of them. Off while sync is on: the host is too old for it, and it goes with the rest. */
  shared: boolean;
  /** The rest is shared with those of this device's kind. Off while sync is on: this device joined by itself, or that part ended (`problem`). */
  own: boolean;
  kind: SyncKind;
  /** The host the settings are saved on, while sync is on. */
  hostId: string | null;
  hostName: string | null;
  phase: SyncPhase;
  /** Settings changed here that the host doesn't have yet. */
  waiting: number;
  /** Settings the host has no room for, each by itself or all of them: they stay on this device. */
  tooLarge: number;
  /** When this device and the host last agreed. */
  at: number | null;
  /** Why the host refused, or this device couldn't save what it has (`here`), or why sync, or the part of it for this kind, went off by itself. */
  problem: { message: string; hint?: string; here?: true } | null;
  /** The host has settings of another device of this kind already: which ones are to be used? */
  question: { hostId: string; by: string; at: number } | null;
}

/**
 * What this device keeps across restarts: the state of its kind's set at the top, as apps before 0.10.3 wrote it, with
 * the shared one beside it. Nothing at all: nobody has decided about sync here.
 */
interface Stored extends Partial<Saved> {
  shared?: Partial<Saved>;
  /** The id this device goes by among those that share its sets. */
  me?: string;
  /** Sync isn't on, and the user, or something that ended it, has decided that. */
  off?: true;
  /** Why sync, or the part of it for this kind, went off by itself. */
  note?: string;
  /** The shared sets this device has left, the last one first. */
  left?: readonly Left[];
  /** `ReplicaDeps.heard`. */
  heard?: Record<string, number>;
}

/** A shared set this device was in, and what each setting was here when they last agreed: should it join again, that tells who changed what since. */
interface Left {
  id: string;
  seen: Digests;
}

/** After the connection broke or the host was busy: when to try again. */
const RETRY_MS = [5_000, 30_000, 120_000];
/** So many sets it has left are remembered: one per host the user went back and forth between. */
const LEFT_MAX = 3;

function savedOf(v: Partial<Saved> | undefined): Saved | null {
  if (typeof v?.hostId !== "string" || (v.kind !== "desktop" && v.kind !== "mobile" && v.kind !== "shared")) return null;
  return {
    v: 1,
    hostId: v.hostId,
    kind: v.kind,
    id: v.id ?? "",
    rev: v.rev ?? 0,
    seen: v.seen ?? {},
    changed: v.changed ?? {},
    unplaced: v.unplaced ?? {},
    at: v.at ?? 0,
    version: v.version ?? "",
    ...(v.meeting ? { meeting: v.meeting } : {}),
  };
}

/** `undecided`: nobody has turned sync on or off here (an app before 0.10.3 says nothing about the latter). */
function parse(raw: string | null): { own: Saved | null; shared: Saved | null; undecided: boolean } & Pick<Stored, "me" | "note" | "left" | "heard"> {
  let v: Stored = {};
  try {
    const kept = JSON.parse(raw ?? "null") as Stored | null;
    if (kept?.v === 1) v = kept;
  } catch {
    // Damaged: as if there were nothing.
  }
  const { me, off, note, left, heard } = v;
  const [own, shared] = [savedOf(v), savedOf(v.shared)];
  return { own, shared, undecided: !own && !shared && !off && note === undefined, me, note, left, heard };
}

export class SettingsSync {
  /** Both null while sync is off. Every joining makes a new one: what was under way for the last one ends when it sees that. */
  private shared: Replica | null = null;
  private own: Replica | null = null;
  /** Nobody has turned sync on or off here. */
  private undecided = false;
  /** The hosts are being asked whether that is so (`sharedBefore`). */
  private asking = false;
  private me = "";
  private note: string | null = null;
  private left: readonly Left[] = [];
  private question: SyncView["question"] = null;
  /** A shared set that turned out to be gone when this device joined it by itself: the host's own word may not have come yet. */
  private gone: string | null = null;
  private busy = false;
  /** The connection broke: nothing goes out until something changes, or the alarm. */
  private held = false;
  private tries = 0;
  private alarm: (() => void) | null = null;
  private stopStores: (() => void)[] = [];
  private stopHosts: (() => void) | null = null;
  private shown = "";
  private readonly replicas: ReplicaDeps;

  constructor(private readonly deps: SyncDeps) {
    this.replicas = {
      sources: deps.sources,
      hosts: deps.hosts,
      device: () => ({ name: deps.device(), id: this.me }),
      now: deps.now,
      taking: { by: null },
      kinds: () => (deps.kind() === "mobile" ? ["desktop", "mobile"] : ["mobile", "desktop"]),
      heard: {},
    };
  }

  /** Goes on where the last run of the app stopped. */
  start(): void {
    const kept = parse(this.deps.storage.read());
    this.undecided = kept.undecided;
    this.me = kept.me ?? this.deps.newId();
    this.note = kept.note ?? null;
    this.left = kept.left ?? [];
    this.replicas.heard = kept.heard ?? {};
    // Another version of the app may know settings and values the last one passed over: it asks for everything.
    const { version } = this.deps;
    const again = (s: Saved | null): Saved | null => (s && s.version !== version ? { ...s, rev: 0, version } : s);
    const [own, shared] = [again(kept.own), again(kept.shared)];
    if (own && own.kind !== this.deps.kind()) this.otherKind(own, shared);
    else if (own || shared) this.share(own, shared);
    this.listen();
    this.hostChanged();
  }

  /** Ends this run as closing the app does: what isn't sent yet goes out in the next. */
  stop(): void {
    this.leave();
    this.stopHosts?.();
    this.stopHosts = null;
  }

  /** Another window of the app on this device wrote what is kept: sync turned on, off or to another host there is so here too. */
  follow(): void {
    const { own, shared, undecided } = parse(this.deps.storage.read());
    this.undecided = undecided;
    // One that is only beginning a set there has no id yet; the next word brings it.
    if (own?.id === "" || shared?.id === "") return;
    const same = (mine: Replica | null, theirs: Saved | null): boolean => (theirs ? theirs.id === mine?.saved.id && theirs.hostId === mine.saved.hostId : !mine);
    if (same(this.own, own) && same(this.shared, shared)) return;
    this.stop();
    this.start();
  }

  /** What kind of device this is may have changed (a browser can be told that it counts as a phone). */
  refresh(): void {
    if (this.own && this.own.saved.kind !== this.deps.kind()) this.otherKind(this.own.saved, this.shared?.saved ?? null);
    this.publish();
  }

  // ───────────────────────────── what the user asks for ─────────────────────────────

  /**
   * Shares this device's settings through `hostId`: at once, or, where another device of this kind has saved its own
   * there, once the user has said which to use (`choose`).
   */
  turnOn(hostId: string): void {
    const set = this.deps.hosts.kept(hostId)?.[this.deps.kind()];
    if (!this.on().length) this.note = null;
    // The set this device shares, reached another way (one machine, two of the user's hosts): nothing to ask.
    if (this.own && set?.id === this.own.saved.id) this.share({ ...this.own.saved, hostId }, this.sharedOn(hostId));
    else if (set) this.question = { hostId, by: set.by, at: set.at };
    else this.offer(hostId);
    this.publish();
  }

  /** Another host keeps what this device shares from now on. */
  moveTo(hostId: string): void {
    const shared = this.own ? null : this.sharedOn(hostId);
    if (!shared) return this.turnOn(hostId);
    this.share(null, shared);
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
      // What is here counts as synced, so all of the set applies; from `rev` 0 the first answer has all of it.
      this.begun({ ...this.fresh(hostId, kind, id), seen: this.here(hostId) });
    } else {
      const set = await this.deps.hosts.get(hostId, { kind, id });
      if (this.question?.hostId !== hostId) return;
      const next = this.fresh(hostId, kind, id);
      next.rev = set.rev;
      const mine = this.here(hostId);
      for (const key of Object.keys(mine)) next.changed[key] = next.at;
      for (const part of partsOf(this.deps.sources, this.scopeOn(hostId))) {
        for (const [key, e] of Object.entries(set.entries)) {
          if (e.value === null || key in mine || !part.has(key)) continue;
          if (part.source.knows?.(key) === false) {
            next.unplaced[key] = e.value as Json;
            continue;
          }
          next.seen[key] = DIFFERS;
          next.changed[key] = next.at;
        }
      }
      this.begun(next);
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
    this.note = null;
    this.undecided = false;
    this.share(null, null);
    this.publish();
  }

  /**
   * Removes the settings of `kind` saved on `hostId`. Sync goes off here when this device shared them; with only those of
   * its kind gone, what all devices share goes on.
   */
  async forget(hostId: string, kind: ClientSettingsKind): Promise<void> {
    const id = this.deps.hosts.kept(hostId)?.[kind]?.id;
    // The host tells every device before it answers this one, which has nothing to look into.
    this.held = true;
    try {
      await this.deps.hosts.forget(hostId, { kind, device: this.deps.device() });
      const shared = this.shared?.saved ?? null;
      if (id === undefined || (id !== shared?.id && id !== this.own?.saved.id)) return;
      if (!shared || id === shared.id) this.turnOff();
      else this.share(null, shared);
    } finally {
      this.held = false;
      this.pump();
      this.publish();
    }
  }

  /** Tries again what the host refused. */
  retry(): void {
    this.held = false;
    for (const replica of this.on()) {
      replica.held = false;
      replica.problem = null;
    }
    this.pump();
    this.publish();
  }

  // ───────────────────────────── on and off ─────────────────────────────

  private on(): Replica[] {
    return [this.shared, this.own].filter((replica) => replica !== null);
  }

  private fresh(hostId: string, kind: ClientSettingsKind, id: string): Saved {
    return { v: 1, hostId, kind, id, rev: 0, seen: {}, changed: {}, unplaced: {}, at: this.deps.now(), version: this.deps.version };
  }

  /** What the set of this kind has on `hostId`. */
  private scopeOn(hostId: string): Scope {
    return this.deps.hosts.kept(hostId)?.keepsShared ? "kind" : "both";
  }

  /** The settings of this kind's set on `hostId`, as they are here now. */
  private here(hostId: string): Record<string, string> {
    return Object.assign({}, ...partsOf(this.deps.sources, this.scopeOn(hostId)).map((part) => look(part))) as Record<string, string>;
  }

  /** Begins this kind's set on `hostId` with everything here. */
  private offer(hostId: string): void {
    const next = this.fresh(hostId, this.deps.kind(), "");
    for (const key of Object.keys(this.here(hostId))) next.changed[key] = next.at;
    this.begun(next);
  }

  /** This kind's set is shared from now on, and with it what all devices share. */
  private begun(own: Saved): void {
    this.note = null;
    this.share(own, this.sharedOn(own.hostId));
  }

  /** What all devices share, through `hostId`: as this device has it already, else it joins, or begins it. Null: that host can't keep it. */
  private sharedOn(hostId: string): Saved | null {
    const kept = this.deps.hosts.kept(hostId);
    if (!kept?.keepsShared) return null;
    const mine = this.shared?.saved;
    if (mine && (mine.hostId === hostId || mine.id === kept.shared?.id)) return { ...mine, hostId };
    const id = kept.shared?.id ?? "";
    const base = this.left.find((set) => set.id === id)?.seen;
    return { ...this.fresh(hostId, "shared", id), meeting: { ...(base ? { base } : {}) } };
  }

  /**
   * The host can keep what all devices share: those settings leave the set of this kind, as this device and the host left
   * them, so that a change still to be sent keeps its time and what others changed there since counts (`Replica.meet`).
   */
  private split(): void {
    const own = this.own?.saved;
    const kept = own && this.deps.hosts.phase(own.hostId) === "online" ? this.deps.hosts.kept(own.hostId) : undefined;
    if (!own || this.shared || !kept?.keepsShared) return;
    const [shared, kind] = [partsOf(this.deps.sources, "shared"), partsOf(this.deps.sources, "kind")];
    const of = <T>(all: Record<string, T>, parts: readonly Part[]): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([key]) => parts.some((part) => part.has(key))));
    const { seen, changed, unplaced, at } = own;
    this.share(
      { ...own, seen: of(seen, kind), changed: of(changed, kind), unplaced: of(unplaced, kind) },
      { ...this.fresh(own.hostId, "shared", kept.shared?.id ?? ""), seen: of(seen, shared), changed: of(changed, shared), unplaced: of(unplaced, shared), at, meeting: { from: own.id } },
    );
  }

  /**
   * A device nobody has decided about shares what the person's others do, through the first connected host that has it.
   * One that shared its kind's settings before was decided about, though, and turned off by an app that kept no word of
   * it: it stays off, and says what it could do.
   */
  private joinByItself(): void {
    if (this.asking || this.toJoin() === undefined) return;
    this.asking = true;
    const joins = this.sharedBefore().then(
      (before) => {
        const hostId = this.toJoin();
        if (hostId === undefined) return;
        this.note = null;
        if (!before) return this.share(null, this.sharedOn(hostId));
        this.undecided = false;
        this.share(null, null);
        this.deps.stayedOff(hostId);
      },
      // It can't be told now: the next word of a host asks again.
      () => {},
    );
    void joins.finally(() => {
      this.asking = false;
      this.publish();
    });
  }

  /** The host with a set this device would join by itself. */
  private toJoin(): string | undefined {
    if (!this.undecided || !this.stopHosts || this.on().length || this.question) return undefined;
    const { hosts } = this.deps;
    return hosts.list().find((id) => {
      const set = hosts.phase(id) === "online" && hosts.kept(id)?.shared;
      return set && set.id !== this.gone;
    });
  }

  /** Whether a connected host knows this device, by its name, as one that shared the settings of its kind. */
  private async sharedBefore(): Promise<boolean> {
    const { hosts } = this.deps;
    const [kind, me] = [this.deps.kind(), this.deps.device().trim()];
    for (const id of hosts.list()) {
      const set = hosts.phase(id) === "online" ? hosts.kept(id)?.[kind] : undefined;
      if (!set) continue;
      if (set.by === me || set.devices?.includes(me)) return true;
      const { entries } = await hosts.get(id, { kind });
      if (Object.values(entries).some(({ by }) => by === me)) return true;
    }
    return false;
  }

  /** This device shares these sets from now on, and no others. */
  private share(own: Saved | null, shared: Saved | null): void {
    const left = this.on().filter(({ saved: { id } }) => id && id !== own?.id && id !== shared?.id);
    this.leave();
    for (const { saved } of left) {
      this.goodbye(saved);
      this.remember(saved);
    }
    this.question = null;
    this.shared = shared && new Replica(shared, "shared", this.replicas);
    this.own = own && new Replica(own, shared ? "kind" : "both", this.replicas);
    if (this.on().length) {
      this.undecided = false;
      this.stopStores = this.deps.sources.map((source) => source.subscribe(() => this.noticed(source)));
    }
    this.save();
    this.listen();
    this.pump();
  }

  private leave(): void {
    for (const replica of this.on()) replica.over = true;
    this.shared = null;
    this.own = null;
    for (const stop of this.stopStores) stop();
    this.stopStores = [];
    this.alarm?.();
    this.alarm = null;
    this.held = false;
    this.tries = 0;
  }

  /** This device no longer counts among those that share a set. A host that isn't connected notices after a while. */
  private goodbye({ hostId, kind }: Saved): void {
    const { hosts } = this.deps;
    if (hosts.phase(hostId) === "online" && hosts.kept(hostId)?.keepsShared) void hosts.leave(hostId, { kind, deviceId: this.me }).catch(() => {});
  }

  /** A shared set may be joined again (`Left`). One it never met tells nothing about what is here. */
  private remember({ kind, id, seen, meeting }: Saved): void {
    const set = meeting ? meeting.base : seen;
    if (kind === "shared" && set) this.left = [{ id, seen: set }, ...this.left.filter((one) => one.id !== id)].slice(0, LEFT_MAX);
  }

  /** What this device joined by itself is no longer there: as if nothing had been. */
  private unjoin(): void {
    this.leave();
    this.undecided = true;
    this.save();
  }

  /** What this device shared is gone or no longer for it, except for `shared`: it goes on alone with the rest, and says so. */
  private lost(why: string, shared: Saved | null): void {
    // One that joined by itself may do so again, when there is something to join.
    if (this.shared && !this.own) this.unjoin();
    this.leave();
    this.note = why;
    this.share(null, shared);
    this.deps.lost(why, shared !== null);
  }

  /** The set `own` that this device shared is for the other kind of device now. What all devices share is for both. */
  private otherKind(own: Saved, shared: Saved | null): void {
    const kind = this.deps.kind() === "mobile" ? "phone" : "computer";
    this.goodbye(own);
    this.lost(`This device counts as a ${kind} now, and ${kind}s have settings of their own`, shared);
  }

  /** A store changed: both sets look before anything is done about it. */
  private noticed(source: SyncSource): void {
    const values = source.read();
    if (!values) return;
    const news = this.on().filter((replica) => replica.notice(source, values));
    // Else nothing of the user's: a value just taken from the host, or a host is known now, and with it what the set says about its agents.
    if (news.length) {
      this.held = false;
      this.save();
    }
    this.pump();
    if (news.length) this.publish();
  }

  // ───────────────────────────── with the host ─────────────────────────────

  /** Follows the hosts while they matter: sync is on, or may turn on by itself. */
  private listen(): void {
    if (this.undecided || this.on().length) this.stopHosts ??= this.deps.hosts.subscribe(() => this.hostChanged());
    else {
      this.stopHosts?.();
      this.stopHosts = null;
    }
  }

  private hostChanged(): void {
    const hostId = this.on()[0]?.saved.hostId;
    const phase = hostId === undefined ? null : this.deps.hosts.phase(hostId);
    if (hostId !== undefined && phase !== "online") {
      for (const replica of this.on()) replica.offline();
      this.held = false;
      this.tries = 0;
    }
    // One that joined by itself doesn't wait for a host the user removed.
    if (phase === "removed" && !this.own) {
      if (this.shared) this.remember(this.shared.saved);
      this.unjoin();
    }
    this.split();
    this.joinByItself();
    this.pump();
    this.publish();
  }

  /** The next thing to do, for what all devices share first: a theme is there before it is used. Null: nothing, or not yet (then the alarm is set). */
  private next(): [Replica, Todo] | null {
    if (this.held) return null;
    let soon = Number.POSITIVE_INFINITY;
    for (const replica of this.on()) {
      const todo = replica.next();
      if (typeof todo === "string") return [replica, todo];
      if (todo !== null) soon = Math.min(soon, todo);
    }
    if (soon < Number.POSITIVE_INFINITY) this.wakeIn(soon);
    return null;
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
    for (let next = this.next(); next; next = this.next()) {
      const [replica, todo] = next;
      this.publish();
      try {
        await replica.step(todo);
        if (replica.over) continue;
        replica.problem = null;
        this.tries = 0;
        this.save();
        if (todo === "meet" && !replica.saved.meeting && !this.own) this.deps.joined(replica.saved.hostId);
      } catch (e) {
        if (!replica.over) this.failed(replica, e);
      }
    }
  }

  private failed(replica: Replica, e: unknown): void {
    if (e instanceof NotSaved) {
      const { message, hint } = toApiError(e.cause);
      replica.held = true;
      replica.problem = { message, ...(hint ? { hint } : {}), here: true };
      return;
    }
    const err = toApiError(e);
    const { hostId, id, meeting } = replica.saved;
    const host = this.deps.hosts.name(hostId) ?? "this host";
    const rest = replica === this.own && this.shared ? this.shared.saved : null;
    if (err.code === "gone") {
      if (!meeting || this.own) return this.lost(err.message.replace("this host", () => host), rest);
      // Nobody was told that it began: as if it hadn't.
      this.gone = id;
      return this.unjoin();
    }
    if (err.code === "exists") {
      // Another device was first. `HostInfo` says so any moment: then the shared set is joined, and for that of this kind the user is asked.
      const first = replica === this.own ? this.deps.hosts.kept(hostId)?.[this.deps.kind()] : undefined;
      if (first) {
        this.lost(`${first.by} saved its settings on ${host} first`, rest);
        return this.turnOn(hostId);
      }
      this.held = true;
      return this.wakeIn(PUSH_AFTER_MS);
    }
    if (err.retryable || err.code === "timeout" || err.code === "not_connected") {
      this.held = true;
      return this.wakeIn(RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)] as number);
    }
    replica.held = true;
    replica.problem = { message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
  }

  // ───────────────────────────── kept and shown ─────────────────────────────

  /** Writes down all there is to remember; nothing, where nobody has decided about sync and there never was any. */
  private save(): void {
    const on = this.on().length > 0;
    const { heard } = this.replicas;
    if (this.undecided && this.left.length === 0 && Object.keys(heard).length === 0) return this.deps.storage.write(null);
    this.deps.storage.write(
      JSON.stringify({
        v: 1,
        ...this.own?.saved,
        shared: this.shared?.saved,
        me: this.me,
        off: on || this.undecided ? undefined : true,
        // Why one that may join again by itself isn't sharing now is said, and forgotten.
        note: this.undecided ? undefined : (this.note ?? undefined),
        left: this.left,
        heard,
      } satisfies Stored),
    );
  }

  private phase(): SyncPhase {
    const on = this.on();
    const hostId = on[0]?.saved.hostId;
    if (hostId === undefined) return "off";
    const { hosts } = this.deps;
    const host = hosts.phase(hostId);
    if (host === "removed") return "removed";
    if (host !== "online") return "away";
    const kept = hosts.kept(hostId);
    if (!kept || (this.shared && !kept.keepsShared)) return "old";
    if (on.some((replica) => replica.problem)) return "refused";
    return this.busy || on.some((replica) => !replica.agreed) ? "syncing" : "synced";
  }

  private publish(): void {
    const on = this.on();
    const hostId = on[0]?.saved.hostId ?? null;
    const view: SyncView = {
      on: hostId !== null,
      shared: this.shared !== null,
      own: this.own !== null,
      kind: this.deps.kind(),
      hostId,
      hostName: hostId && this.deps.hosts.name(hostId),
      phase: this.phase(),
      waiting: on.reduce((n, replica) => n + replica.outgoing().length, 0),
      tooLarge: on.reduce((n, replica) => n + replica.tooLarge.size, 0),
      at: hostId !== null && on.every(({ saved }) => saved.id) ? Math.min(...on.map(({ saved }) => saved.at)) : null,
      problem: on.find((replica) => replica.problem)?.problem ?? (this.note === null ? null : { message: this.note }),
      question: this.question,
    };
    const shown = JSON.stringify(view);
    if (shown === this.shown) return;
    this.shown = shown;
    this.deps.show(view);
  }
}
