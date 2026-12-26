import { describe, expect, test } from "bun:test";
import { DemoClientSettings } from "@/core/demo/clientSettings";
import { apiError } from "@/core/errors";
import type { ClientSettingsInfo, ClientSettingsKind } from "@/core/gen";
import { seededRandom } from "@/design/lib/hash";
import { SettingsSync, type SyncKind, type SyncView } from "./engine";
import type { Both, Json, SyncSource } from "./source";

const HOUR = 3_600_000;

/** Time that passes only when told to, with the timers that are due. */
class Clock {
  now = 1_790_000_000_000;
  private timers: { at: number; fn: () => void }[] = [];

  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.now + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  }

  async pass(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await settled();
      const next = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.now = Math.max(this.now, next.at);
      this.timers = this.timers.filter((t) => t !== next);
      next.fn();
    }
    this.now = end;
  }
}

/** Everything under way that needs no time is done. */
async function settled(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** A host (tf-hostd's merge, as the demo host plays it) that devices connect to. */
class Host {
  readonly calls: string[] = [];
  kept!: DemoClientSettings;
  info: ClientSettingsInfo | undefined;
  readonly listeners = new Set<() => void>();
  /** Runs before every answer: to fail it, or to do something meanwhile. */
  before: (method: string, p: { kind: ClientSettingsKind; entries?: Record<string, unknown> }) => void | Promise<void> = () => {};
  private file!: ConstructorParameters<typeof DemoClientSettings>[2];

  constructor(
    readonly clock: Clock,
    /** Its TeleFlock is from before 0.10.3. */
    private old = false,
  ) {
    this.lose();
  }

  /** What a host starts with, or is left with when it loses its file. */
  lose(): void {
    this.file = { v: 2, sets: {}, forgotten: {} };
    this.run();
  }

  /** It is updated to 0.10.3. */
  update(): void {
    this.old = false;
    this.run();
    this.tell(this.kept.info());
  }

  private run(): void {
    this.kept = new DemoClientSettings(
      () => this.clock.now,
      (info) => this.tell(info),
      this.file,
      !this.old,
    );
    this.info = this.kept.info();
  }

  tell(info: ClientSettingsInfo | undefined): void {
    this.info = info;
    for (const l of [...this.listeners]) l();
  }

  async call(method: "get" | "put" | "forget" | "leave", by: string, p: { kind: ClientSettingsKind }): Promise<unknown> {
    this.calls.push(`${by} ${method}${p.kind === "shared" ? " shared" : ""}`);
    await this.before(method, p);
    return this.kept.call({ get: "host.clientSettings", put: "host.clientSettingsPut", forget: "host.clientSettingsForget", leave: "host.clientSettingsLeave" }[method], { ...p });
  }

  /** The set's values, by setting; without what the shared one notes about the others. */
  values(kind: ClientSettingsKind = "desktop"): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this.kept.get({ kind }).entries).flatMap(([key, e]) => (key.startsWith("heard:") ? [] : [[key, e.value]])));
  }
}

/**
 * A store with settings: `a`, `b` (null: not set) and items `item:<id>` of a kind of devices, and for all of them `model`,
 * `tidy` (false: nobody turned it on) where it has one, items `word:<w>` with a count, and `text:<t>`. Only one with a
 * `future` can use the value "from the future".
 */
class Store implements SyncSource {
  readonly listeners = new Set<() => void>();
  keys: string[] = ["a", "b", "item:", "model", "tidy", "word:", "text:"];
  shared = ["model", "tidy", "word:", "text:"];
  unset = { tidy: false };
  future = false;
  known: (key: string) => boolean = () => true;
  /** Room for so many words: the smallest counts go first. */
  words = Number.POSITIVE_INFINITY;
  private readonly dropped = new Set<string>();

  constructor(readonly values: Record<string, Json>) {}

  read() {
    return Object.fromEntries(Object.entries(this.values).filter(([key]) => this.known(key)));
  }
  write(values: Readonly<Record<string, Json>>): void | Promise<void> {
    for (const [key, v] of Object.entries(values)) if (this.future || v !== "from the future") this.put(key, v);
    this.changed();
  }
  /** The user changes a setting; an item becomes null when it is deleted. */
  set(key: string, v: Json) {
    this.put(key, v);
    this.changed();
  }
  changed() {
    for (const l of [...this.listeners]) l();
  }
  subscribe(changed: () => void) {
    this.listeners.add(changed);
    return () => void this.listeners.delete(changed);
  }
  knows(key: string) {
    return this.known(key);
  }
  letGo(key: string) {
    return this.dropped.has(key);
  }
  both(key: string, mine: Json, theirs: Json): Both {
    if (key.startsWith("word:")) return { value: Math.max(Number(mine), Number(theirs)) };
    return { value: theirs, beside: [`text:beside, ${String(mine)}`, mine] };
  }
  protected put(key: string, v: Json) {
    if (v === null && key.includes(":")) delete this.values[key];
    else this.values[key] = v;
    this.dropped.delete(key);
    const words = Object.keys(this.values).filter((k) => k.startsWith("word:"));
    if (words.length <= this.words) return;
    const least = words.sort((x, y) => Number(this.values[x]) - Number(this.values[y]))[0] as string;
    delete this.values[least];
    this.dropped.add(least);
  }
}

class Device {
  store: Store;
  sync!: SettingsSync;
  view!: SyncView;
  stored: string | null = null;
  lost: string[] = [];
  joined: string[] = [];
  stayedOff: string[] = [];
  /** Its hosts: `h`, and the same machine once more. */
  readonly hosts: Record<string, Host>;
  private readonly away = new Set<Host>();
  private readonly listeners = new Set<() => void>();
  /** This device's clock is this much ahead. */
  skew = 0;

  constructor(
    readonly host: Host,
    readonly name: string,
    values: Record<string, Json>,
    public kind: SyncKind = "desktop",
    more: Record<string, Host> = {},
    /** Its app is from before 0.10.3: its core passes on nothing it doesn't know, and it kept no word of having been turned off. */
    public old = false,
  ) {
    this.store = new Store(values);
    this.hosts = { h: host, "the same machine": host, ...more };
    for (const h of new Set(Object.values(this.hosts))) h.listeners.add(() => !this.away.has(h) && this.tell());
    this.open();
  }

  private tell() {
    for (const l of [...this.listeners]) l();
  }

  /** The app starts (again: with what the last run left). */
  open(version = "1"): void {
    const { clock } = this.host;
    const at = (id: string) => this.hosts[id] as Host;
    const call = (method: "get" | "put" | "forget" | "leave") => (id: string, p: { kind: ClientSettingsKind }) => this.call(at(id), method, p) as Promise<never>;
    this.sync = new SettingsSync({
      sources: [this.store],
      version,
      hosts: {
        list: () => Object.keys(this.hosts),
        phase: (id) => (!this.hosts[id] ? "removed" : this.away.has(at(id)) ? "away" : "online"),
        name: (id) => (id === "other" ? "Atlas" : "Forge"),
        kept: (id) => {
          const info = this.hosts[id]?.info;
          return this.old && info ? { desktop: info.desktop, mobile: info.mobile } : info;
        },
        get: call("get"),
        put: call("put"),
        forget: call("forget"),
        leave: call("leave"),
        subscribe: (changed) => {
          this.listeners.add(changed);
          return () => void this.listeners.delete(changed);
        },
      },
      storage: {
        read: () => this.stored,
        write: (v) => {
          this.stored = v;
        },
      },
      kind: () => this.kind,
      device: () => this.name,
      newId: () => `id of ${this.name}`,
      now: () => clock.now + this.skew,
      after: (ms, fn) => clock.after(ms, fn),
      show: (view) => {
        this.view = view;
      },
      lost: (why) => this.lost.push(why),
      joined: (id) => this.joined.push(id),
      stayedOff: (id) => this.stayedOff.push(id),
    });
    this.sync.start();
  }

  /** Its app is updated to one of now. */
  update(): void {
    this.sync.stop();
    this.old = false;
    // What an app before 0.10.3 kept.
    const { off, left: _left, heard: _heard, ...kept } = JSON.parse(this.stored ?? "{}") as Record<string, unknown>;
    this.stored = off ? null : JSON.stringify(kept);
    this.open("2");
  }

  private call(host: Host, method: "get" | "put" | "forget" | "leave", p: { kind: ClientSettingsKind }): Promise<unknown> {
    if (this.away.has(host)) return Promise.reject(apiError("not_connected", "offline", { retryable: true }));
    return host.call(method, this.name, p);
  }

  connect(on: boolean, host = this.host): void {
    if (on) this.away.delete(host);
    else this.away.add(host);
    this.tell();
  }

  /** The user removes a host from this device. */
  remove(id: string): void {
    delete this.hosts[id];
    this.tell();
  }

  async join(how?: "use" | "replace"): Promise<void> {
    this.sync.turnOn("h");
    if (how) await this.sync.choose(how);
    await this.host.clock.pass(2_000);
  }
}

function lab(old = false) {
  const clock = new Clock();
  const host = new Host(clock, old);
  return { clock, host };
}

/** Two computers that share their settings, and agree. */
async function pair(old = false) {
  const { clock, host } = lab(old);
  const one = new Device(host, "One", { a: 1, b: null, "item:x": { name: "x" } });
  const two = new Device(host, "Two", { a: 1, b: null });
  await one.join();
  await two.join("use");
  await clock.pass(5_000);
  host.calls.length = 0;
  return { clock, host, one, two };
}

/** The settings of a kind of devices are kept the same way on a host before 0.10.3 and on one that keeps what all devices share, too. */
function onBoth(what: string, tests: (old: boolean) => void): void {
  for (const old of [true, false]) describe(`${what}, on ${old ? "a host before 0.10.3" : "a host of now"}`, () => tests(old));
}

onBoth("turning it on", (old) => {
  test("the first computer's settings are saved; the next one is asked, takes them and adds what only it has", async () => {
    const { clock, host } = lab(old);
    const one = new Device(host, "One", { a: 1, b: "nord", "item:x": { name: "x" } });
    await one.join();
    expect(host.values()).toEqual({ a: 1, b: "nord", "item:x": { name: "x" } });
    expect(one.view).toMatchObject({ on: true, phase: "synced", waiting: 0, hostName: "Forge", question: null });

    const two = new Device(host, "Two", { a: 2, b: null, "item:y": { name: "y" } });
    two.sync.turnOn("h");
    expect(two.view).toMatchObject({ own: false, question: { by: "One" } });
    await clock.pass(60_000);
    expect(two.store.values).toEqual({ a: 2, b: null, "item:y": { name: "y" } });

    await two.join("use");
    await clock.pass(5_000);
    const all = { a: 1, b: "nord", "item:x": { name: "x" }, "item:y": { name: "y" } };
    expect([two.store.values, one.store.values, host.values()]).toEqual([all, all, all]);
  });

  test("replacing the saved settings makes every computer like this one", async () => {
    const { clock, host } = lab(old);
    const one = new Device(host, "One", { a: 1, b: "nord", "item:x": { name: "x" } });
    await one.join();
    const two = new Device(host, "Two", { a: 2, b: null, "item:y": { name: "y" } });
    await two.join("replace");
    await clock.pass(5_000);
    const mine = { a: 2, b: null, "item:y": { name: "y" } };
    expect([two.store.values, one.store.values]).toEqual([mine, mine]);
    expect(host.values()).toEqual({ ...mine, "item:x": null });
  });

  test("a question left open changes nothing; another device that began meanwhile raises it", async () => {
    const { clock, host } = lab(old);
    const one = new Device(host, "One", { a: 1, b: null });
    const two = new Device(host, "Two", { a: 2, b: null });
    // Both at once: the second one's settings find the first one's there.
    one.sync.turnOn("h");
    two.sync.turnOn("h");
    await clock.pass(5_000);
    const [asked, first] = one.view.own ? [two, one] : [one, two];
    expect([first.view.own, asked.view.own, asked.view.question?.by]).toEqual([true, false, first.name]);
    expect([first.lost, asked.lost]).toEqual([[], [`${first.name} saved its settings on Forge first`]]);
    asked.sync.cancel();
    // What all devices share never asks.
    expect(asked.view).toMatchObject({ own: false, shared: !old, question: null });
    expect([one.store.values.a, two.store.values.a]).toEqual([1, 2]);
  });

  test("one machine among the hosts twice is one set: no question when the other one is picked", async () => {
    const { host, one } = await pair(old);
    one.sync.turnOn("the same machine");
    await host.clock.pass(5_000);
    expect(one.view).toMatchObject({ on: true, hostId: "the same machine", phase: "synced", question: null });
    one.store.set("a", 2);
    await host.clock.pass(5_000);
    expect(host.values().a).toBe(2);
  });

  test("computers and phones never meet", async () => {
    const { clock, host } = lab(old);
    const pc = new Device(host, "PC", { a: 1, b: null });
    const phone = new Device(host, "Phone", { a: 9, b: null }, "mobile");
    await pc.join();
    await phone.join();
    expect(phone.view).toMatchObject({ on: true, question: null });
    pc.store.set("b", "nord");
    phone.store.set("a", 8);
    await clock.pass(5_000);
    expect([pc.store.values, phone.store.values]).toEqual([{ a: 1, b: "nord" }, { a: 8, b: null }]);
  });
});

onBoth("a browser that is told it counts as a phone", (old) => {
  test("leaves the computers' settings, at once or at its next start", async () => {
    const { clock, host, one, two } = await pair(old);
    one.kind = "mobile";
    one.sync.refresh();
    two.sync.stop();
    two.kind = "mobile";
    two.open();
    one.store.set("a", 8);
    two.store.set("a", 9);
    await clock.pass(5_000);
    for (const d of [one, two]) {
      expect(d.view).toMatchObject({ own: false, shared: !old, kind: "mobile", problem: { message: "This device counts as a phone now, and phones have settings of their own" } });
      expect(d.lost).toHaveLength(1);
    }
    expect([host.values().a, host.calls.filter((c) => c.endsWith("put"))]).toEqual([1, []]);
  });
});

onBoth("changes", (old) => {
  test("a change shows on the other computer, once, and doesn't come back", async () => {
    const { clock, host, one, two } = await pair(old);
    one.store.set("a", 5);
    one.store.set("item:x", { name: "renamed" });
    one.store.set("b", "nord");
    await clock.pass(5_000);
    expect(two.store.values).toEqual({ a: 5, b: "nord", "item:x": { name: "renamed" } });
    // Sent together, fetched by the other one, and that was all.
    expect(host.calls).toEqual(["One put", "Two get"]);
    await clock.pass(HOUR);
    expect(host.calls).toHaveLength(2);
    one.store.set("item:x", null);
    await clock.pass(5_000);
    expect(two.store.values).toEqual({ a: 5, b: "nord" });
  });

  test("made while the host is away, they go out when it is back and lose only to later ones", async () => {
    const { clock, one, two } = await pair(old);
    two.connect(false);
    two.store.set("a", 2);
    two.store.set("b", "two");
    two.store.set("item:x", { name: "two's" });
    expect(two.view).toMatchObject({ phase: "away", waiting: 3 });
    await clock.pass(HOUR);
    // The app is closed and opened again before the host is back.
    two.sync.stop();
    two.open();
    one.store.set("a", 1.5);
    await clock.pass(HOUR);
    two.store.set("item:y", { name: "new" });
    two.connect(true);
    await clock.pass(5_000);
    const all = { a: 1.5, b: "two", "item:x": { name: "two's" }, "item:y": { name: "new" } };
    expect([one.store.values, two.store.values]).toEqual([all, all]);
    expect(two.view).toMatchObject({ phase: "synced", waiting: 0 });
  });

  test("a wrong clock on a device neither wins nor loses by it", async () => {
    const { clock, one, two } = await pair(old);
    two.skew = -400 * 24 * HOUR;
    one.skew = 90 * 24 * HOUR;
    one.store.set("a", "one");
    await clock.pass(HOUR);
    two.store.set("a", "two");
    await clock.pass(HOUR);
    expect([one.store.values.a, two.store.values.a]).toEqual(["two", "two"]);
    one.store.set("a", "one again");
    await clock.pass(5_000);
    expect(two.store.values.a).toBe("one again");
  });

  test("a setting changed while nothing watched counts as changed since, unless another device changed it", async () => {
    const { clock, one, two } = await pair(old);
    two.sync.stop();
    // As another version of the app would: written without this one's bookkeeping.
    two.store.values.a = "two";
    two.store.values.b = "two";
    await clock.pass(HOUR);
    one.store.set("b", "one");
    await clock.pass(HOUR);
    two.open();
    await clock.pass(5_000);
    const all = { a: "two", b: "one", "item:x": { name: "x" } };
    expect([one.store.values, two.store.values]).toEqual([all, all]);
  });

  test("one changed again while it is on its way goes out again", async () => {
    const { clock, host, one, two } = await pair(old);
    host.before = (method) => {
      if (method !== "put") return;
      host.before = () => {};
      one.store.set("a", "second");
    };
    one.store.set("a", "first");
    await clock.pass(5_000);
    expect([one.store.values.a, two.store.values.a, host.values().a]).toEqual(["second", "second", "second"]);
  });

  test("changed here while the other computer's value arrives, this one's is kept and sent", async () => {
    const { clock, host, one, two } = await pair(old);
    host.before = (method) => {
      if (method !== "get") return;
      host.before = () => {};
      two.store.set("a", "two");
    };
    one.store.set("a", "one");
    await clock.pass(5_000);
    expect([one.store.values.a, two.store.values.a]).toEqual(["two", "two"]);
  });
});

onBoth("apps of different versions", (old) => {
  test("what only a newer app knows stays on the host, and reaches this one once it is updated", async () => {
    const { clock, host, one, two } = await pair(old);
    one.sync.stop();
    one.store.keys.push("newer");
    one.open("2");
    one.store.set("newer", { z: 1 });
    one.store.set("a", "from the future");
    await clock.pass(5_000);
    // Not understood: this computer keeps its own, and doesn't send that back as its choice.
    expect(two.store.values).toEqual({ a: 1, b: null, "item:x": { name: "x" } });
    expect(two.view.phase).toBe("synced");
    two.store.set("b", "two");
    await clock.pass(5_000);
    expect(host.values()).toMatchObject({ newer: { z: 1 }, a: "from the future", b: "two" });

    two.sync.stop();
    two.store.keys.push("newer");
    two.store.values.newer = null;
    two.store.future = true;
    two.open("2");
    await clock.pass(5_000);
    expect(two.store.values).toMatchObject({ newer: { z: 1 }, a: "from the future", b: "two" });
  });
});

onBoth("what a device can't tell yet", (old) => {
  /** `item:muted` stands for a muted agent of a host that `two` knows once it is connected. */
  async function away(muted: boolean) {
    const t = await pair(old);
    if (muted) t.one.store.set("item:muted", true);
    await t.clock.pass(5_000);
    t.two.sync.stop();
    t.two.store.known = (key) => key !== "item:muted";
    t.two.open();
    await t.clock.pass(5_000);
    return {
      ...t,
      /** The host connects. */
      async arrive() {
        t.two.store.known = () => true;
        t.two.store.changed();
        await t.clock.pass(5_000);
      },
    };
  }

  test("unmuted on another computer, it is unmuted here once its host is known", async () => {
    const { clock, one, two, arrive } = await away(true);
    one.store.set("item:muted", null);
    await clock.pass(5_000);
    expect(two.store.values["item:muted"]).toBe(true);
    await arrive();
    expect([one.store.values["item:muted"], two.store.values["item:muted"]]).toEqual([undefined, undefined]);
  });

  test("unmuted here before its host is known, it is unmuted on the others then", async () => {
    const { clock, host, one, two, arrive } = await away(true);
    two.store.set("item:muted", null);
    await clock.pass(5_000);
    expect(host.values()["item:muted"]).toBe(true);
    await arrive();
    expect([host.values()["item:muted"], one.store.values["item:muted"]]).toEqual([null, undefined]);
  });

  test("a muted agent of a host this computer doesn't know is muted once it does, and never unmuted for the others", async () => {
    const { clock, host, one, two } = await pair(old);
    two.store.known = (key) => key !== "item:muted";
    one.store.set("item:muted", true);
    await clock.pass(5_000);
    expect(two.store.values["item:muted"]).toBeUndefined();
    two.sync.stop();
    two.open();
    await clock.pass(5_000);
    expect(host.values()["item:muted"]).toBe(true);
    // The host is there now.
    two.store.known = () => true;
    two.store.changed();
    await clock.pass(5_000);
    expect(two.store.values["item:muted"]).toBe(true);
    // At the next start its hosts load after its settings.
    two.sync.stop();
    two.store.known = (key) => key !== "item:muted";
    two.open();
    await clock.pass(5_000);
    expect([host.values()["item:muted"], one.store.values["item:muted"]]).toEqual([true, true]);
  });
});

onBoth("a host that doesn't take part", (old) => {
  test("too old, or refusing: this computer goes on with its own and says so", async () => {
    const { clock, host, one } = await pair(old);
    const { info } = host;
    host.tell(undefined);
    one.store.set("a", 2);
    await clock.pass(5_000);
    expect(one.view).toMatchObject({ on: true, phase: "old", waiting: 1 });
    expect(host.calls).toEqual([]);

    host.before = (method) => {
      if (method === "put") throw apiError("io_error", "writing client-settings.json: No space left on device");
    };
    host.tell(info);
    await clock.pass(HOUR);
    expect(one.view).toMatchObject({ phase: "refused", waiting: 1, problem: { message: "writing client-settings.json: No space left on device" } });
    // Asked once, not over and over.
    expect(host.calls.filter((c) => c === "One put")).toHaveLength(1);
    host.before = () => {};
    one.sync.retry();
    await clock.pass(5_000);
    expect(one.view).toMatchObject({ phase: "synced", waiting: 0, problem: null });
    expect(host.values().a).toBe(2);
  });

  test("a connection that breaks in the middle is tried again by itself", async () => {
    const { clock, host, one, two } = await pair(old);
    let fails = 2;
    host.before = () => {
      if (fails-- > 0) throw apiError("timeout", "no answer", { retryable: true });
    };
    one.store.set("a", 2);
    await clock.pass(2 * 60_000);
    expect([one.store.values.a, two.store.values.a]).toEqual([2, 2]);
    expect(one.view.problem).toBeNull();
  });

  test("a value this computer can't save is this computer's trouble, and taken once it can", async () => {
    const { clock, one, two } = await pair(old);
    const write = two.store.write.bind(two.store);
    two.store.write = () => Promise.reject(apiError("io_error", "writing settings.json: No space left on device"));
    one.store.set("a", 2);
    await clock.pass(5_000);
    expect(two.view).toMatchObject({ on: true, phase: "refused", problem: { message: "writing settings.json: No space left on device", here: true } });
    two.store.write = write;
    two.sync.retry();
    await clock.pass(5_000);
    expect([two.view.phase, two.store.values.a]).toEqual(["synced", 2]);
  });

  test("a setting too large for it stays here and holds nothing else up", async () => {
    const { clock, host, one, two } = await pair(old);
    one.store.set("item:big", { text: "x".repeat(300 * 1024) });
    one.store.set("a", 3);
    await clock.pass(5_000);
    expect(one.view).toMatchObject({ phase: "synced", waiting: 0, tooLarge: 1 });
    expect([two.store.values.a, "item:big" in host.values()]).toEqual([3, false]);
    one.store.set("item:big", { text: "short" });
    await clock.pass(5_000);
    expect(two.store.values["item:big"]).toEqual({ text: "short" });
  });

  test("the saved settings forgotten on one computer: the others stop, keep theirs and don't bring them back", async () => {
    const { clock, host, one, two } = await pair(old);
    two.connect(false);
    two.store.set("a", "offline");
    await one.sync.forget("h", "desktop");
    expect(one.lost).toEqual([]);
    await clock.pass(HOUR);
    expect(one.view).toMatchObject({ on: !old, own: false, phase: old ? "off" : "synced", problem: null });
    two.connect(true);
    await clock.pass(5_000);
    expect(two.view).toMatchObject({ on: !old, own: false, problem: { message: "One removed the settings saved on Forge" } });
    expect(two.lost).toHaveLength(1);
    expect([two.store.values.a, host.info?.desktop]).toEqual(["offline", undefined]);
    // Still said after a restart, until sync is turned on again.
    two.sync.stop();
    two.open();
    expect(two.view.problem?.message).toBe("One removed the settings saved on Forge");
    await two.join();
    expect(two.view).toMatchObject({ own: true, phase: "synced", problem: null });
    expect(host.values().a).toBe("offline");
  });

  test("a host that lost its file gets the set back, and the computers go on with it", async () => {
    const { clock, host, one, two } = await pair(old);
    const id = host.info?.desktop?.id;
    one.connect(false);
    two.connect(false);
    host.lose();
    one.store.set("a", 7);
    await clock.pass(HOUR);
    two.connect(true);
    await clock.pass(5_000);
    one.connect(true);
    await clock.pass(5_000);
    expect(host.info?.desktop?.id).toBe(id);
    expect([one.view.on, two.view.on, one.store.values.a, two.store.values.a]).toEqual([true, true, 7, 7]);
  });
});

onBoth("turning it off", (old) => {
  test("keeps the settings here and there, and this computer is no longer told", async () => {
    const { clock, host, one, two } = await pair(old);
    two.sync.turnOff();
    one.store.set("a", 4);
    two.store.set("b", "mine");
    await clock.pass(HOUR);
    expect(two.store.values).toEqual({ a: 1, b: "mine", "item:x": { name: "x" } });
    expect(two.view).toMatchObject({ on: false, phase: "off" });
    expect(host.values()).toMatchObject({ a: 4, b: null });
  });

  test("in one window of the app is turning it off, or on, in all of them", async () => {
    const { clock, host, one } = await pair(old);
    const tab = new Device(host, "One", { a: 1, b: null, "item:x": { name: "x" } });
    // Turned on in the other window: this one goes on from what that one keeps.
    tab.stored = one.stored;
    tab.sync.follow();
    await clock.pass(5_000);
    expect(tab.view).toMatchObject({ on: true, phase: "synced", question: null });
    one.sync.turnOff();
    tab.stored = one.stored;
    tab.sync.follow();
    tab.store.set("a", 9);
    await clock.pass(5_000);
    expect([tab.view.on, tab.stored, host.values().a]).toEqual([false, one.stored, 1]);
  });

  test("while an answer is on its way, that answer changes nothing", async () => {
    const { clock, host, one, two } = await pair(old);
    host.before = (method) => {
      if (method === "get") two.sync.turnOff();
    };
    one.store.set("a", 4);
    await clock.pass(5_000);
    expect([host.values().a, two.store.values.a, two.view.on]).toEqual([4, 1, false]);
  });
});

describe("what all devices share", () => {
  /** A computer that syncs, on a host where it began the shared set. */
  async function begun(values: Record<string, Json> = { a: 1, b: null, model: "opus", "word:x": 1 }) {
    const { clock, host } = lab();
    const pc = new Device(host, "PC", values);
    await pc.join();
    await clock.pass(5_000);
    host.calls.length = 0;
    return { clock, host, pc };
  }

  test("a device nobody has decided about joins by itself: lists are put together, the host's word counts for the rest, its kind's settings stay its own", async () => {
    const { clock, host, pc } = await begun();
    const phone = new Device(host, "Phone", { a: 9, b: "phone", model: "luna", "word:y": 2 }, "mobile");
    await clock.pass(5_000);
    const both = { model: "opus", "word:x": 1, "word:y": 2 };
    expect(phone.store.values).toEqual({ a: 9, b: "phone", ...both });
    expect(pc.store.values).toEqual({ a: 1, b: null, ...both });
    expect(phone.view).toMatchObject({ on: true, shared: true, own: false, phase: "synced", hostName: "Forge", question: null });
    expect([host.info?.mobile, host.values()]).toEqual([undefined, { a: 1, b: null }]);
    // Said once, not at every start.
    phone.sync.stop();
    phone.open();
    phone.store.set("model", "terra");
    await clock.pass(5_000);
    expect([phone.joined, pc.joined, pc.store.values.model]).toEqual([["h"], [], "terra"]);
    // The rest is turned on by hand.
    phone.sync.turnOn("h");
    await clock.pass(5_000);
    expect(phone.view).toMatchObject({ shared: true, own: true, phase: "synced" });
    expect(host.values("mobile")).toEqual({ a: 9, b: "phone" });
  });

  test("closed before the first answer came, it goes on joining at its next start, and what was changed in between counts", async () => {
    const { clock, host, pc } = await begun();
    host.before = () => new Promise<void>(() => {});
    const phone = new Device(host, "Phone", { a: 9, b: null, model: "luna", "word:y": 2, "word:z": 3 }, "mobile");
    await clock.pass(5_000);
    phone.sync.stop();
    host.before = () => {};
    expect(phone.store.values.model).toBe("luna");
    phone.store.values.model = "mine, just now";
    delete phone.store.values["word:z"];
    phone.open();
    await clock.pass(5_000);
    const both = { model: "mine, just now", "word:x": 1, "word:y": 2 };
    expect([phone.store.values, pc.store.values]).toEqual([
      { a: 9, b: null, ...both },
      { a: 1, b: null, ...both },
    ]);
    expect(phone.joined).toEqual(["h"]);
  });

  test("turned off there it stays off, and the others go on", async () => {
    const { clock, host, pc } = await begun();
    const phone = new Device(host, "Phone", { a: 9, b: null }, "mobile");
    await clock.pass(5_000);
    expect(host.info?.shared?.devices).toEqual(["PC", "Phone"]);
    phone.sync.turnOff();
    phone.store.set("word:y", 2);
    await clock.pass(5_000);
    phone.sync.stop();
    phone.open("2");
    phone.connect(false);
    phone.connect(true);
    pc.store.set("word:z", 3);
    await clock.pass(5_000);
    expect([phone.view.on, phone.store.values["word:z"], host.values("shared")["word:y"]]).toEqual([false, undefined, undefined]);
    expect(host.info?.shared?.devices).toEqual(["PC"]);
  });

  test("a word deleted on one device is gone on all, and one that was offline doesn't bring it back; a device that joins may", async () => {
    const { clock, host, pc } = await begun();
    const phone = new Device(host, "Phone", { a: 9, b: null }, "mobile");
    await clock.pass(5_000);
    phone.connect(false);
    phone.store.set("word:y", 2);
    phone.sync.stop();
    pc.store.set("word:x", null);
    await clock.pass(HOUR);
    phone.open("2");
    phone.connect(true);
    await clock.pass(5_000);
    expect([phone.store.values, pc.store.values]).toEqual([
      { a: 9, b: null, model: "opus", "word:y": 2 },
      { a: 1, b: null, model: "opus", "word:y": 2 },
    ]);
    // Never told that it was deleted: its own list and the others' are put together.
    const tablet = new Device(host, "Tablet", { a: 5, b: null, "word:x": 1 }, "mobile");
    await clock.pass(5_000);
    expect([tablet, phone, pc].map((d) => d.store.values["word:x"])).toEqual([1, 1, 1]);
  });

  test("a computer that syncs already begins it once its host can keep it, without a question; its own set no longer gets those settings", async () => {
    const { clock, host } = lab(true);
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", "word:x": 1 });
    await pc.join();
    expect(pc.view).toMatchObject({ on: true, own: true, shared: false, phase: "synced" });
    expect(host.values()).toEqual({ a: 1, b: null, model: "opus", "word:x": 1 });
    host.calls.length = 0;
    host.update();
    await clock.pass(5_000);
    expect(pc.view).toMatchObject({ own: true, shared: true, phase: "synced", question: null });
    expect(host.values("shared")).toEqual({ model: "opus", "word:x": 1 });
    expect([pc.joined, pc.lost]).toEqual([[], []]);
    pc.store.set("model", "terra");
    pc.store.set("word:x", null);
    pc.store.set("a", 2);
    await clock.pass(5_000);
    expect([host.values("shared"), host.values()]).toEqual([
      { model: "terra", "word:x": null },
      { a: 2, b: null, model: "opus", "word:x": 1 },
    ]);
    // An app from before goes on writing them there: nobody follows.
    host.kept.put({ kind: "desktop", device: "Old laptop", id: host.info?.desktop?.id ?? "", entries: { model: { value: "gpt", agoMs: 0 }, "word:old": { value: 1, agoMs: 0 }, a: { value: 3, agoMs: 0 } } });
    await clock.pass(5_000);
    expect(pc.store.values).toEqual({ a: 3, b: null, model: "terra" });
  });

  test("what the computers and the phones had saved apart comes together, and the later change of each wins by the host's clock", async () => {
    const { clock, host } = lab(true);
    const one = new Device(host, "One", { a: 1, b: null, model: "m0", "word:x": 1, "word:gone": 1 });
    const two = new Device(host, "Two", { a: 1, b: null });
    const phone = new Device(host, "Phone", { a: 9, b: null, model: "phone's", "word:p": 1, "word:gone": 1 }, "mobile");
    await one.join();
    await two.join("use");
    await phone.join();
    // Wrong clocks: neither a change nor the date of one saved earlier is read from them.
    one.skew = 200 * 24 * HOUR;
    two.skew = -200 * 24 * HOUR;
    for (const d of [one, two]) {
      d.sync.stop();
      d.open();
    }
    await clock.pass(HOUR);
    phone.connect(false);
    two.connect(false);
    two.store.set("model", "two, first");
    two.store.set("word:two", 1);
    two.store.set("word:x", null);
    await clock.pass(HOUR);
    one.store.set("model", "one, later");
    one.store.set("word:gone", null);
    await clock.pass(HOUR);
    two.store.set("a", "two, last");
    host.update();
    await clock.pass(HOUR);
    // One began it while two and the phone were away; the phone still has a word the computers deleted.
    expect(host.values("shared")).toEqual({ model: "one, later", "word:x": 1, "word:p": 1, "word:gone": 1 });
    two.connect(true);
    await clock.pass(5_000);
    phone.connect(true);
    await clock.pass(5_000);
    const all = { model: "one, later", "word:two": 1, "word:p": 1, "word:gone": 1 };
    expect([one, two, phone].map((d) => d.store.values)).toEqual([{ a: "two, last", b: null, ...all }, { a: "two, last", b: null, ...all }, { a: 9, b: null, ...all }]);
  });

  test("two devices that begin it at once end up in one", async () => {
    const { clock, host } = lab();
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", "word:x": 1 });
    const phone = new Device(host, "Phone", { a: 9, b: null, model: "luna", "word:y": 1 }, "mobile");
    pc.sync.turnOn("h");
    phone.sync.turnOn("h");
    await clock.pass(10_000);
    const { a: _a, b: _b, ...shared } = pc.store.values;
    expect(phone.store.values).toEqual({ a: 9, b: null, ...shared });
    expect(shared).toMatchObject({ "word:x": 1, "word:y": 1 });
    for (const d of [pc, phone]) expect(d.view).toMatchObject({ shared: true, own: true, phase: "synced", question: null });
  });

  test("a host that can't keep it is never asked: those settings go with the rest of the kind's", async () => {
    const { clock, host } = lab(true);
    const one = new Device(host, "One", { a: 1, b: null, model: "opus", "word:x": 1 });
    const phone = new Device(host, "Phone", { a: 9, b: null, "word:y": 1 }, "mobile");
    await one.join();
    const two = new Device(host, "Two", { a: 2, b: null, "word:z": 1 });
    await two.join("use");
    await clock.pass(HOUR);
    const all = { a: 1, b: null, model: "opus", "word:x": 1, "word:z": 1 };
    expect([one.store.values, two.store.values, phone.store.values]).toEqual([all, all, { a: 9, b: null, "word:y": 1 }]);
    expect([one.view.shared, phone.view.on, host.calls.filter((c) => c.endsWith("shared"))]).toEqual([false, false, []]);
  });

  test("of several hosts a device joins the first connected one that has it, never a second, and another when the user removes that one", async () => {
    const { clock, host } = lab();
    const atlas = new Host(clock);
    const phone = new Device(host, "Phone", { a: 9, b: null, "word:y": 1 }, "mobile", { other: atlas });
    phone.connect(false);
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus" });
    await pc.join();
    expect(phone.view.on).toBe(false);
    const other = new Device(atlas, "Other", { a: 1, b: null, model: "gpt", "word:atlas": 1 });
    await other.join();
    await clock.pass(5_000);
    expect(phone.view).toMatchObject({ on: true, hostId: "other", hostName: "Atlas" });
    phone.connect(true);
    pc.store.set("model", "terra");
    await clock.pass(5_000);
    expect([phone.store.values.model, host.info?.shared?.devices, host.values("shared")["word:y"]]).toEqual(["gpt", ["PC"], undefined]);
    phone.remove("other");
    await clock.pass(5_000);
    expect(phone.view).toMatchObject({ on: true, hostId: "h" });
    expect([phone.store.values.model, phone.joined]).toEqual(["terra", ["other", "h"]]);
  });

  test("another host picked by hand gets what this device shares, and the first one hears that it left", async () => {
    const { clock, host } = await begun();
    const atlas = new Host(clock);
    const phone = new Device(host, "Phone", { a: 9, b: null, "word:y": 1 }, "mobile", { other: atlas });
    await clock.pass(5_000);
    phone.sync.moveTo("other");
    await clock.pass(5_000);
    expect(phone.view).toMatchObject({ on: true, shared: true, own: false, hostId: "other", phase: "synced" });
    expect([atlas.values("shared"), atlas.info?.mobile, host.info?.shared?.devices]).toEqual([{ model: "opus", "word:x": 1, "word:y": 1 }, undefined, ["PC"]]);
  });

  test("forgotten on one device, sync goes off on all; one that had joined by itself joins the next", async () => {
    const { clock, host, pc } = await begun();
    const phone = new Device(host, "Phone", { a: 9, b: null }, "mobile");
    const laptop = new Device(host, "Laptop", { a: 1, b: null });
    await laptop.join("use");
    await clock.pass(5_000);
    await pc.sync.forget("h", "shared");
    await clock.pass(5_000);
    expect([pc, phone, laptop].map((d) => d.view.on)).toEqual([false, false, false]);
    expect([pc.lost, phone.lost, laptop.lost]).toEqual([[], ["PC removed the settings saved on Forge"], ["PC removed the settings saved on Forge"]]);
    expect(phone.view.problem?.message).toBe("PC removed the settings saved on Forge");
    expect(phone.store.values).toEqual({ a: 9, b: null, model: "opus", "word:x": 1 });
    // Theirs is still there: it asks, as ever.
    pc.sync.turnOn("h");
    await pc.sync.choose("use");
    await clock.pass(5_000);
    expect([phone.view.on, phone.view.problem, laptop.view.on]).toEqual([true, null, false]);
  });

  test("a set forgotten just as a device joins it by itself leaves the device as it was", async () => {
    const { clock, host, pc } = await begun();
    host.before = (method) => {
      if (method !== "get") return;
      host.before = () => {};
      host.kept.forget({ kind: "shared", device: "PC" });
    };
    pc.connect(false);
    const phone = new Device(host, "Phone", { a: 9, b: null, "word:y": 1 }, "mobile");
    await clock.pass(5_000);
    expect(phone.view).toMatchObject({ on: false, problem: null });
    expect([phone.joined, phone.lost, phone.stored, host.info?.shared]).toEqual([[], [], null, undefined]);
  });

  test("what goes along with a shared item's removal is nobody's choice, and isn't sent as one", async () => {
    /** `a` names an item in use: gone, `a` goes back to none, like a theme that is deleted. */
    class Themes extends Store {
      protected override put(key: string, v: Json) {
        super.put(key, v);
        const { a } = this.values;
        if (typeof a === "string" && !(`word:${a}` in this.values)) this.values.a = 0;
      }
    }
    const { clock, host } = lab();
    const themed = (name: string, kind: SyncKind = "desktop") => {
      const d = new Device(host, name, {}, kind);
      d.sync.stop();
      d.store = new Themes({ a: "x", b: null, "word:x": 1 });
      d.open();
      return d;
    };
    const pc = themed("PC");
    await pc.join();
    const phone = themed("Phone", "mobile");
    await clock.pass(5_000);
    host.calls.length = 0;
    phone.store.set("word:x", null);
    await clock.pass(5_000);
    expect([pc.store.values.a, host.values().a, pc.view.phase, pc.view.waiting]).toEqual([0, "x", "synced", 0]);
    expect(host.calls).toEqual(["Phone put shared", "PC get shared"]);
    // The user's own choice does go out.
    pc.store.set("a", 5);
    await clock.pass(5_000);
    expect(host.values().a).toBe(5);
  });

  test("a word that made room for others on one device stays on the rest, and doesn't go back and forth; one that is deleted there goes everywhere", async () => {
    const { clock, host, pc } = await begun({ a: 1, b: null, model: "opus", "word:a": 1, "word:b": 2, "word:c": 3 });
    const phone = new Device(host, "Phone", { a: 9, b: null, "word:p": 4 }, "mobile");
    phone.store.words = 3;
    const words = (d: Device) => Object.keys(d.store.values).flatMap((key) => (key.startsWith("word:") ? [key.slice(5)] : [])).sort().join("");
    await clock.pass(5_000);
    expect([words(phone), words(pc)]).toEqual(["bcp", "abcp"]);
    phone.store.set("word:n", 9);
    await clock.pass(5_000);
    expect([words(phone), words(pc)]).toEqual(["cnp", "abcnp"]);
    // An updated app asks for everything once more.
    phone.sync.stop();
    phone.open("2");
    await clock.pass(5_000);
    host.calls.length = 0;
    await clock.pass(HOUR);
    expect([words(phone), words(pc), host.calls]).toEqual(["cnp", "abcnp", []]);
    phone.store.set("word:c", null);
    await clock.pass(5_000);
    expect([words(phone), words(pc)]).toEqual(["np", "abnp"]);
  });

  test("a host with no room for more gets the changes of what it has; new items stay here, and nothing waits for them", async () => {
    const { clock, host, pc } = await begun({ a: 1, b: null, model: "opus", "text:t": "t0" });
    host.before = (method, p) => {
      if (method === "put" && Object.keys(p.entries ?? {}).some((key) => key.includes(":") && !(key in host.values("shared")))) throw apiError("too_large", "a host keeps at most 4000 app settings");
    };
    pc.store.set("word:new", 1);
    pc.store.set("model", "terra");
    const phone = new Device(host, "Phone", { a: 9, b: null, "text:t": "the phone's" }, "mobile");
    await clock.pass(5_000);
    expect(host.values("shared")).toEqual({ model: "terra", "text:t": "t0" });
    expect(phone.store.values).toEqual({ a: 9, b: null, model: "terra", "text:t": "t0", "text:beside, the phone's": "the phone's" });
    for (const d of [pc, phone]) expect(d.view).toMatchObject({ phase: "synced", waiting: 0, tooLarge: 1 });
  });

  test("a set that was begun here is missed when another device has it forgotten", async () => {
    const { clock, host, pc } = await begun();
    const laptop = new Device(host, "Laptop", { a: 1, b: null });
    await laptop.join("use");
    await laptop.sync.forget("h", "desktop");
    await clock.pass(5_000);
    expect(pc.view).toMatchObject({ on: true, shared: true, own: false });
    await laptop.sync.forget("h", "shared");
    await clock.pass(5_000);
    expect([pc.view.on, pc.lost.length]).toEqual([false, 2]);
  });
});

describe("devices that come together", () => {
  test("what an app before 0.10.3 went on changing counts once it is updated: the later change, a deletion too, whenever it was sent", async () => {
    const { clock, host } = lab(true);
    const old = (name: string, values: Record<string, Json> = {}) => new Device(host, name, { a: 1, b: null, ...values }, "desktop", {}, true);
    const laptop = old("Laptop", { model: "opus", "word:x": 1, "text:t": "t0", "text:u": "u0", "text:v": "v0" });
    const [desk, attic] = [old("Desk"), old("Attic")];
    await laptop.join();
    await desk.join("use");
    await attic.join("use");
    // Offline, before there was a shared set; it reaches the host only afterwards.
    attic.connect(false);
    attic.store.set("text:u", "u1, in the attic");
    await clock.pass(HOUR);
    host.update();
    laptop.update();
    await clock.pass(HOUR);
    desk.store.set("text:t", "t1, at the desk");
    desk.store.set("text:v", "v1, at the desk");
    desk.store.set("model", "luna");
    desk.store.set("word:x", null);
    await clock.pass(HOUR);
    laptop.store.set("text:v", "v2, on the laptop");
    attic.connect(true);
    await clock.pass(HOUR);
    for (const d of [desk, attic]) {
      d.update();
      await clock.pass(5_000);
    }
    const all = { a: 1, b: null, model: "luna", "text:t": "t1, at the desk", "text:u": "u1, in the attic", "text:v": "v2, on the laptop" };
    expect([laptop, desk, attic].map((d) => d.store.values)).toEqual([all, all, all]);
  });

  for (const first of ["computer", "phone"] as const) {
    test(`computers and phones that shared apart have everything in common then, whichever is updated first (the ${first})`, async () => {
      const { clock, host } = lab(true);
      const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", tidy: true, "word:x": 1, "word:both": 3 }, "desktop", {}, true);
      const phone = new Device(host, "Phone", { a: 9, b: null, model: null, tidy: false, "word:p": 1, "word:both": 5 }, "mobile", {}, true);
      await pc.join();
      await clock.pass(HOUR);
      await phone.join();
      host.update();
      for (const d of first === "phone" ? [phone, pc] : [pc, phone]) {
        d.update();
        await clock.pass(HOUR);
      }
      // What the phone's user never chose takes nothing away.
      const all = { model: "opus", tidy: true, "word:x": 1, "word:p": 1, "word:both": 5 };
      expect([pc.store.values, phone.store.values]).toEqual([
        { a: 1, b: null, ...all },
        { a: 9, b: null, ...all },
      ]);
    });
  }

  test("what nobody has chosen on the device that begins isn't set for the others; what is cleared there later is", async () => {
    const { clock, host } = lab();
    const phone = new Device(host, "Phone", { a: 9, b: null, model: null, tidy: false }, "mobile");
    await phone.join();
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", tidy: true });
    await clock.pass(5_000);
    expect([pc, phone].map(({ store: { values } }) => [values.model, values.tidy])).toEqual([
      ["opus", true],
      ["opus", true],
    ]);
    phone.store.set("model", null);
    phone.store.set("tidy", false);
    await clock.pass(5_000);
    expect([pc.store.values.model, pc.store.values.tidy]).toEqual([null, false]);
  });

  test("a version of its own that a device brings stays beside the others', once; one that says the same doesn't", async () => {
    const { clock, host } = lab();
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", "text:t": "t1", "text:same": "s" });
    await pc.join();
    const phone = new Device(host, "Phone", { a: 9, b: null, "text:t": "t0, edited", "text:same": "s" }, "mobile");
    await clock.pass(5_000);
    const tablet = new Device(host, "Tablet", { a: 9, b: null, "text:t": "t0, edited" }, "mobile");
    await clock.pass(5_000);
    const texts = { "text:t": "t1", "text:same": "s", "text:beside, t0, edited": "t0, edited" };
    for (const d of [pc, phone, tablet]) expect(d.store.values).toMatchObject(texts);
    expect(host.values("shared")).toEqual({ model: "opus", ...texts });
  });

  test("turned on again, a device brings what it changed meanwhile and takes what the others did; where both did, both stay", async () => {
    const { clock, host } = lab();
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", "text:t": "t0", "text:u": "u0", "text:v": "v0", "word:x": 1, "word:z": 1 });
    await pc.join();
    const phone = new Device(host, "Phone", { a: 9, b: null }, "mobile");
    await clock.pass(5_000);
    pc.sync.turnOff();
    phone.store.set("text:t", "t1, on the phone");
    phone.store.set("text:v", "v1, on the phone");
    phone.store.set("word:x", null);
    pc.store.set("text:u", "u1, here");
    pc.store.set("text:v", "v2, here");
    // Nobody shared that it was deleted: it isn't, elsewhere.
    pc.store.set("word:z", null);
    pc.sync.stop();
    pc.open("2");
    await clock.pass(HOUR);
    await pc.join("use");
    const all = { model: "opus", "text:t": "t1, on the phone", "text:u": "u1, here", "text:v": "v1, on the phone", "text:beside, v2, here": "v2, here", "word:z": 1 };
    expect([pc.store.values, phone.store.values]).toEqual([
      { a: 1, b: null, ...all },
      { a: 9, b: null, ...all },
    ]);
  });

  test("two that meet the set at the same moment both keep what they wrote", async () => {
    const { clock, host } = lab();
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus" });
    await pc.join();
    await clock.pass(5_000);
    host.calls.length = 0;
    for (const name of ["Phone", "Tablet"]) new Device(host, name, { a: 9, b: null, "text:t": `the ${name}'s` }, "mobile");
    await clock.pass(5_000);
    expect(host.calls.slice(0, 4)).toEqual(["Phone get shared", "Tablet get shared", "Phone get", "Tablet get"]);
    expect(Object.values(host.values("shared")).sort()).toEqual(["opus", "the Phone's", "the Tablet's"]);
  });

  test("a set begun anew takes nothing old from the sets of the kinds", async () => {
    const { clock, host } = lab(true);
    const pc = new Device(host, "PC", { a: 1, b: null, model: "opus", "text:t": "t0", "word:x": 1 });
    await pc.join();
    host.update();
    await clock.pass(5_000);
    pc.store.set("text:t", "t1");
    pc.store.set("word:x", null);
    pc.store.set("model", "terra");
    await clock.pass(5_000);
    await pc.sync.forget("h", "shared");
    await pc.join("use");
    expect(pc.store.values).toEqual({ a: 1, b: null, model: "terra", "text:t": "t1" });
    expect(host.values("shared")).toEqual({ model: "terra", "text:t": "t1" });
  });

  test("one that an app before 0.10.3 turned sync off on stays off, and is told once that the others share", async () => {
    const { clock, host } = lab(true);
    const old = (name: string, values: Record<string, Json>) => new Device(host, name, { a: 1, b: null, ...values }, "desktop", {}, true);
    const [laptop, desk] = [old("Laptop", { model: "opus", "word:x": 1 }), old("Desk", { "word:desk": 1 })];
    await laptop.join();
    await desk.join("use");
    desk.sync.turnOff();
    desk.store.set("model", "luna");
    desk.store.set("word:private", 1);
    host.update();
    laptop.update();
    await clock.pass(5_000);
    desk.update();
    await clock.pass(5_000);
    desk.sync.stop();
    desk.open("2");
    await clock.pass(5_000);
    expect([desk.view.on, desk.stayedOff, desk.joined, desk.store.values.model, "word:private" in laptop.store.values]).toEqual([false, ["h"], [], "luna", false]);
    // One that isn't known there joins.
    const mini = new Device(host, "Mini", { a: 1, b: null });
    await clock.pass(5_000);
    expect([mini.stayedOff, mini.joined, mini.store.values.model]).toEqual([[], ["h"], "opus"]);
  });

  test("whatever is updated first and whoever was offline, the last thing done to each setting holds everywhere", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = seededRandom(seed);
      const int = (n: number) => Math.floor(random() * n);
      const { clock, host } = lab(true);
      const devices = (["desktop", "desktop", "mobile"] as const).map((kind, i) => new Device(host, `Device ${i}`, { a: kind, b: null, model: null }, kind, {}, true));
      const offline = new Set<Device>();
      for (const [i, d] of devices.entries()) await d.join(i === 1 ? "use" : undefined);
      const last = new Map<string, Json>([["model", null]]);
      for (let step = 0; step < 30; step++) {
        await clock.pass(HOUR / 4 + int(5 * HOUR));
        const d = devices[int(devices.length)] as Device;
        const set = (key: string, v: Json) => {
          d.store.set(key, v);
          last.set(key, v);
        };
        const texts = Object.keys(d.store.values).filter((key) => key.startsWith("text:"));
        const text = texts[int(texts.length)] ?? `text:${step}`;
        const what = int(9);
        if (what === 0) set(`text:${step}`, `new, ${step}`);
        else if (what <= 2) set(text, `changed, ${step}`);
        else if (what === 3) set(text, null);
        else if (what === 4) set("model", `model ${step}`);
        else if (what <= 6) {
          d.connect(offline.has(d));
          if (!offline.delete(d)) offline.add(d);
        } else if (what === 7 && d.old) d.update();
        else if (what === 8 && step > 5) host.update();
      }
      host.update();
      for (const d of devices) {
        d.connect(true);
        if (d.old) d.update();
        await clock.pass(int(HOUR));
      }
      await clock.pass(HOUR);
      const all = Object.fromEntries([...last].filter(([key, v]) => v !== null || key === "model"));
      for (const d of devices) expect({ seed, ...d.store.values }).toEqual({ seed, a: d.kind, b: null, ...all });
    }
  });
});
