import { describe, expect, test } from "bun:test";
import { DemoClientSettings } from "@/core/demo/clientSettings";
import { apiError } from "@/core/errors";
import type { ClientSettingsInfo } from "@/core/gen";
import { type Json, SettingsSync, type SyncKind, type SyncSource, type SyncView } from "./engine";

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
  kept: DemoClientSettings;
  info: ClientSettingsInfo | undefined;
  readonly listeners = new Set<() => void>();
  /** Runs before every answer: to fail it, or to do something meanwhile. */
  before: (method: string) => void | Promise<void> = () => {};

  constructor(readonly clock: Clock) {
    this.kept = this.empty();
  }

  /** What a host starts with, or is left with when it loses its file. */
  empty(): DemoClientSettings {
    const kept = new DemoClientSettings(
      () => this.clock.now,
      (info) => this.tell(info),
    );
    this.info = kept.info();
    return kept;
  }

  tell(info: ClientSettingsInfo | undefined): void {
    this.info = info;
    for (const l of [...this.listeners]) l();
  }

  async call<T>(method: "get" | "put" | "forget", by: string, run: () => T): Promise<T> {
    this.calls.push(`${by} ${method}`);
    await this.before(method);
    return structuredClone(run());
  }

  /** The set's values, by setting. */
  values(kind: SyncKind = "desktop"): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this.kept.get({ kind }).entries).map(([key, e]) => [key, e.value]));
  }
}

/** A store with settings: `a`, `b` (null: not set) and items `item:<id>`. Only one with a `future` can use the value "from the future". */
class Store implements SyncSource {
  readonly listeners = new Set<() => void>();
  keys: string[] = ["a", "b", "item:"];
  future = false;
  known: (key: string) => boolean = () => true;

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
  private put(key: string, v: Json) {
    if (v === null && key.includes(":")) delete this.values[key];
    else this.values[key] = v;
  }
}

class Device {
  readonly store: Store;
  sync!: SettingsSync;
  view!: SyncView;
  stored: string | null = null;
  lost: string[] = [];
  private online = true;
  private readonly listeners = new Set<() => void>();
  /** This device's clock is this much ahead. */
  skew = 0;

  constructor(
    readonly host: Host,
    readonly name: string,
    values: Record<string, Json>,
    public kind: SyncKind = "desktop",
  ) {
    this.store = new Store(values);
    host.listeners.add(() => this.online && this.tell());
    this.open();
  }

  private tell() {
    for (const l of [...this.listeners]) l();
  }

  /** The app starts (again: with what the last run left). */
  open(version = "1"): void {
    const { host } = this;
    this.sync = new SettingsSync({
      sources: [this.store],
      version,
      hosts: {
        phase: () => (this.online ? "online" : "away"),
        name: () => "AronDEV",
        kept: () => host.info,
        get: (_id, p) => this.call("get", () => host.kept.get(p)),
        put: (_id, p) => this.call("put", () => host.kept.put(p)),
        forget: (_id, p) => this.call("forget", () => host.kept.forget(p)),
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
      now: () => host.clock.now + this.skew,
      after: (ms, fn) => host.clock.after(ms, fn),
      show: (view) => {
        this.view = view;
      },
      lost: (why) => this.lost.push(why),
    });
    this.sync.start();
  }

  private call<T>(method: "get" | "put" | "forget", run: () => T): Promise<T> {
    if (!this.online) return Promise.reject(apiError("not_connected", "offline", { retryable: true }));
    return this.host.call(method, this.name, run);
  }

  connect(on: boolean): void {
    this.online = on;
    this.tell();
  }

  async join(how?: "use" | "replace"): Promise<void> {
    this.sync.turnOn("h");
    if (how) await this.sync.choose(how);
    await this.host.clock.pass(2_000);
  }
}

function lab() {
  const clock = new Clock();
  const host = new Host(clock);
  return { clock, host };
}

/** Two computers that share their settings, and agree. */
async function pair() {
  const { clock, host } = lab();
  const one = new Device(host, "One", { a: 1, b: null, "item:x": { name: "x" } });
  const two = new Device(host, "Two", { a: 1, b: null });
  await one.join();
  await two.join("use");
  await clock.pass(5_000);
  host.calls.length = 0;
  return { clock, host, one, two };
}

describe("turning it on", () => {
  test("the first computer's settings are saved; the next one is asked, takes them and adds what only it has", async () => {
    const { clock, host } = lab();
    const one = new Device(host, "One", { a: 1, b: "nord", "item:x": { name: "x" } });
    await one.join();
    expect(host.values()).toEqual({ a: 1, b: "nord", "item:x": { name: "x" } });
    expect(one.view).toMatchObject({ on: true, phase: "synced", waiting: 0, hostName: "AronDEV", question: null });

    const two = new Device(host, "Two", { a: 2, b: null, "item:y": { name: "y" } });
    two.sync.turnOn("h");
    expect(two.view).toMatchObject({ on: false, question: { by: "One" } });
    await clock.pass(60_000);
    expect(two.store.values).toEqual({ a: 2, b: null, "item:y": { name: "y" } });

    await two.join("use");
    await clock.pass(5_000);
    const all = { a: 1, b: "nord", "item:x": { name: "x" }, "item:y": { name: "y" } };
    expect([two.store.values, one.store.values, host.values()]).toEqual([all, all, all]);
  });

  test("replacing the saved settings makes every computer like this one", async () => {
    const { clock, host } = lab();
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
    const { clock, host } = lab();
    const one = new Device(host, "One", { a: 1, b: null });
    const two = new Device(host, "Two", { a: 2, b: null });
    // Both at once: the second one's settings find the first one's there.
    one.sync.turnOn("h");
    two.sync.turnOn("h");
    await clock.pass(5_000);
    const [asked, first] = one.view.on ? [two, one] : [one, two];
    expect([first.view.on, asked.view.on, asked.view.question?.by]).toEqual([true, false, first.name]);
    expect([first.lost, asked.lost]).toEqual([[], [`${first.name} saved its settings on AronDEV first`]]);
    asked.sync.cancel();
    expect(asked.view).toMatchObject({ on: false, question: null });
    expect([one.store.values.a, two.store.values.a]).toEqual([1, 2]);
  });

  test("one machine among the hosts twice is one set: no question when the other one is picked", async () => {
    const { host, one } = await pair();
    one.sync.turnOn("the same machine");
    await host.clock.pass(5_000);
    expect(one.view).toMatchObject({ on: true, hostId: "the same machine", phase: "synced", question: null });
    one.store.set("a", 2);
    await host.clock.pass(5_000);
    expect(host.values().a).toBe(2);
  });

  test("computers and phones never meet", async () => {
    const { clock, host } = lab();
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

test("a browser that is told it counts as a phone leaves the computers' settings, at once or at its next start", async () => {
  const { clock, host, one, two } = await pair();
  one.kind = "mobile";
  one.sync.refresh();
  two.sync.stop();
  two.kind = "mobile";
  two.open();
  one.store.set("a", 8);
  two.store.set("a", 9);
  await clock.pass(5_000);
  for (const d of [one, two]) expect(d.view).toMatchObject({ on: false, kind: "mobile", problem: { message: "This device counts as a phone now, and phones have settings of their own" } });
  expect([host.values().a, host.calls]).toEqual([1, []]);
});

describe("changes", () => {
  test("a change shows on the other computer, once, and doesn't come back", async () => {
    const { clock, host, one, two } = await pair();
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
    const { clock, one, two } = await pair();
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
    const { clock, one, two } = await pair();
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
    const { clock, one, two } = await pair();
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
    const { clock, host, one, two } = await pair();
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
    const { clock, host, one, two } = await pair();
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

describe("apps of different versions", () => {
  test("what only a newer app knows stays on the host, and reaches this one once it is updated", async () => {
    const { clock, host, one, two } = await pair();
    one.store.keys.push("newer");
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

describe("what a device can't tell yet", () => {
  /** `item:muted` stands for a muted agent of a host that `two` knows once it is connected. */
  async function away(muted: boolean) {
    const t = await pair();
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
    const { clock, host, one, two } = await pair();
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

describe("a host that doesn't take part", () => {
  test("too old, or refusing: this computer goes on with its own and says so", async () => {
    const { clock, host, one } = await pair();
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
    const { clock, host, one, two } = await pair();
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
    const { clock, one, two } = await pair();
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
    const { clock, host, one, two } = await pair();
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
    const { clock, host, one, two } = await pair();
    two.connect(false);
    two.store.set("a", "offline");
    await one.sync.forget("h");
    expect(one.view).toMatchObject({ on: false, phase: "off", problem: null });
    expect(one.lost).toEqual([]);
    await clock.pass(HOUR);
    two.connect(true);
    await clock.pass(5_000);
    expect(two.view).toMatchObject({ on: false, problem: { message: "One removed the settings saved on AronDEV" } });
    expect(two.lost).toHaveLength(1);
    expect([two.store.values.a, host.info?.desktop]).toEqual(["offline", undefined]);
    // Still said after a restart, until sync is turned on again.
    two.sync.stop();
    two.open();
    expect(two.view.problem?.message).toBe("One removed the settings saved on AronDEV");
    await two.join();
    expect(two.view).toMatchObject({ on: true, phase: "synced", problem: null });
    expect(host.values().a).toBe("offline");
  });

  test("a host that lost its file gets the set back, and the computers go on with it", async () => {
    const { clock, host, one, two } = await pair();
    const id = host.info?.desktop?.id;
    one.connect(false);
    two.connect(false);
    host.kept = host.empty();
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

describe("turning it off", () => {
  test("keeps the settings here and there, and this computer is no longer told", async () => {
    const { clock, host, one, two } = await pair();
    two.sync.turnOff();
    one.store.set("a", 4);
    two.store.set("b", "mine");
    await clock.pass(HOUR);
    expect(two.store.values).toEqual({ a: 1, b: "mine", "item:x": { name: "x" } });
    expect(two.view).toMatchObject({ on: false, phase: "off" });
    expect(two.stored).toBeNull();
    expect(host.values()).toMatchObject({ a: 4, b: null });
  });

  test("in one window of the app is turning it off, or on, in all of them", async () => {
    const { clock, host, one } = await pair();
    const tab = new Device(host, "One", { a: 1, b: null, "item:x": { name: "x" } });
    // Turned on in the other window: this one goes on from what that one keeps.
    tab.stored = one.stored;
    tab.sync.follow();
    await clock.pass(5_000);
    expect(tab.view).toMatchObject({ on: true, phase: "synced", question: null });
    tab.stored = null;
    tab.sync.follow();
    tab.store.set("a", 9);
    await clock.pass(5_000);
    expect([tab.view.on, tab.stored, host.values().a]).toEqual([false, null, 1]);
  });

  test("while an answer is on its way, that answer changes nothing", async () => {
    const { clock, host, one, two } = await pair();
    host.before = (method) => {
      if (method === "get") two.sync.turnOff();
    };
    one.store.set("a", 4);
    await clock.pass(5_000);
    expect([host.values().a, two.store.values.a, two.view.on]).toEqual([4, 1, false]);
  });
});
