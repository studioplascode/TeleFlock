import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import type { AppEvent } from "@/core/gen";
import { FrameBatcher } from "../store/batcher";
import { createTauriTransport } from "./tauri";

type Raw = (raw: { index: number; message: unknown }) => void;
type Args = { channel: { id: number } | number; overdue?: { id: number }; taken?: number };

const g = globalThis as { window?: unknown; requestAnimationFrame?: unknown };
const before = { window: g.window, requestAnimationFrame: g.requestAnimationFrame };
/** What the page called on the shell, in order. */
let calls: { cmd: string; args: Args }[] = [];
let channels = new Map<number, Raw>();
/** Per channel: how many messages went out on it. */
let sent = new Map<number, number>();
let frames: (() => void)[] = [];

/** Runs the frame the page asked for. */
function frame(): void {
  for (const cb of frames.splice(0)) cb();
}

/** The shell's side of the page's `n`th subscription. */
function subscription(n: number) {
  const { channel, overdue } = calls.filter((c) => c.cmd === "core_events")[n]?.args ?? {};
  if (typeof channel !== "object" || !overdue) throw new Error(`the page has not subscribed ${n + 1} times`);
  const send = (id: number, message: unknown, arrives = true) => {
    const index = sent.get(id) ?? 0;
    sent.set(id, index + 1);
    if (arrives) channels.get(id)?.({ index, message });
  };
  return {
    send: (...agents: string[]) => send(channel.id, agents.map(open)),
    lose: () => send(channel.id, [], false),
    ask: (n: number) => send(overdue.id, n),
    /** What the page said it has taken of it. */
    taken: () => calls.filter((c) => c.cmd === "core_events_taken" && c.args.channel === channel.id).map((c) => c.args.taken),
  };
}

const open = (agentId: string): AppEvent => ({ type: "openAgent", hostId: "h", agentId });

beforeEach(() => {
  calls = [];
  channels = new Map();
  sent = new Map();
  frames = [];
  vi.useFakeTimers();
  g.requestAnimationFrame = (cb: () => void) => frames.push(cb);
  g.window = {
    __TAURI_INTERNALS__: {
      transformCallback(cb: Raw) {
        channels.set(channels.size + 1, cb);
        return channels.size;
      },
      async invoke(cmd: string, args: Args) {
        calls.push({ cmd, args });
      },
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(g, before);
});

/** A page as the app makes it: the store applies events once per frame. */
function page(): AppEvent[] {
  const applied: AppEvent[] = [];
  const store = new FrameBatcher<AppEvent>((events) => {
    // Applied before the page says so.
    expect(subscription(0).taken()).toEqual([]);
    applied.push(...events);
  });
  createTauriTransport().subscribe((e) => store.push(e));
  return applied;
}

test("batches count as taken after the frame that applied them", () => {
  const applied = page();
  const shell = subscription(0);
  shell.send("a", "b");
  shell.send("c");
  expect(shell.taken()).toEqual([]);
  frame();
  expect(applied).toEqual([open("a"), open("b"), open("c")]);
  expect(shell.taken()).toEqual([2]);
});

test("a hidden page, which gets no frames, says it all the same", () => {
  page();
  subscription(0).send("a");
  vi.advanceTimersByTime(100);
  expect(subscription(0).taken()).toEqual([1]);
});

test("asked about a batch that never came, the page subscribes again and is done with the old channel", () => {
  const got: AppEvent[] = [];
  createTauriTransport().subscribe((e) => got.push(e));
  const old = subscription(0);
  old.send("a");
  old.lose();
  old.send("held up behind the lost one");
  old.ask(3);
  vi.advanceTimersByTime(999);
  expect(() => subscription(1)).toThrow();
  vi.advanceTimersByTime(1);
  subscription(1).send("a", "b");
  old.send("late");
  frame();
  expect(got).toEqual([open("a"), open("a"), open("b")]);
  expect(subscription(1).taken()).toEqual([1]);
});

test("asked about batches it has, the page says so again", () => {
  page();
  const shell = subscription(0);
  shell.send("a");
  frame();
  shell.ask(1);
  vi.advanceTimersByTime(1000);
  expect(shell.taken()).toEqual([1, 1]);
  expect(() => subscription(1)).toThrow();
});
