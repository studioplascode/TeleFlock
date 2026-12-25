import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import type { TermEvent, TermTarget } from "@/core/gen";
import { FIRST_FRAME_NUDGE_MS, HELD_MAX, SILENT_AFTER_MS, type TermDeps, type TermPhase, TermSession } from "./session";

/* A fake core: records host calls, lets tests push termBus events. Injected per session, so no
 * global module mock leaks into other test files of the same bun process. */
const calls: { method: string; params: Record<string, unknown> }[] = [];
const listeners = new Map<string, (ev: TermEvent) => void>();
let nextTerm = 0;
/** What reached the pane, in order. */
let typed = "";
/** Set: `term.open` waits for it (a slow host), and fails when it rejects. */
let opening: Promise<void> | undefined;
/** Set: what the pane does when it is sized. */
let onResize: (() => void) | undefined;

const fakeHost = {
  call: async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "term.resize") onResize?.();
    if (method !== "term.open") return {};
    await opening;
    const target = params.target as TermTarget;
    return { termId: `t${++nextTerm}`, paneId: target.kind === "pane" ? target.paneId : `w1:new${nextTerm}` };
  },
};

const deps = {
  core: {
    host: () => fakeHost,
    termInput: (_host: string, _term: string, data: string) => {
      typed += data;
    },
  },
  termBus: {
    subscribe: (_host: string, termId: string, cb: (ev: TermEvent) => void) => {
      listeners.set(termId, cb);
      return () => {
        listeners.delete(termId);
      };
    },
  },
  toApiError: (e: unknown) => ({ code: "internal", message: String(e), retryable: true }),
} as unknown as TermDeps; // structural fake of the typed core client (method-name generics)

// Browser globals the session touches (`window.setTimeout`), for this file only: test files share
// one process, and the ones after it run without a window.
let realWindow: (Window & typeof globalThis) | undefined;
beforeAll(() => {
  realWindow = globalThis.window;
  globalThis.window ??= globalThis as unknown as Window & typeof globalThis;
});
afterAll(() => {
  if (realWindow === undefined) Reflect.deleteProperty(globalThis, "window");
});

interface FakeTerm {
  cols: number;
  rows: number;
  writes: number;
  disposed: boolean;
}

function fakeTerm(): FakeTerm & Record<string, unknown> {
  const t = {
    cols: 100,
    rows: 30,
    writes: 0,
    disposed: false,
    buffer: { active: { viewportY: 0, baseY: 0 } },
    write(_data: Uint8Array, cb?: () => void) {
      if (t.disposed) throw new Error("write after dispose");
      t.writes++;
      cb?.();
    },
    scrollToBottom() {},
  };
  return t;
}

function session(term: ReturnType<typeof fakeTerm>, target: TermTarget = { kind: "pane", paneId: "w1:p1" }) {
  const phases: string[] = [];
  const unsent: string[] = [];
  const s = new TermSession({
    hostId: "lab",
    target,
    mode: "control",
    term: term as never,
    onPhase: (p) => phases.push(p.k),
    onFrame: () => {},
    onUnsent: (why) => unsent.push(why),
    deps,
  });
  const silent = () => (s.phase as Extract<TermPhase, { k: "live" }>).silent === true;
  return { s, phases, unsent, silent };
}

/** A host that takes its time to open the terminal. */
function slowHost() {
  let answer = () => {};
  let refuse: (why: string) => void = () => {};
  opening = new Promise<void>((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  return { answer: () => answer(), refuse: (why: string) => refuse(why) };
}

const frame = (seq: number): TermEvent => ({ k: "frame", seq, full: seq === 0, cols: 100, rows: 30, data: btoa("x") });

beforeEach(() => {
  calls.length = 0;
  listeners.clear();
  typed = "";
  opening = undefined;
  onResize = undefined;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("TermSession", () => {
  test("an idle pane that sends no frame gets a resize nudge quickly", async () => {
    const { s } = session(fakeTerm());
    await s.open(false);
    expect(calls.map((c) => c.method)).toEqual(["term.open"]);
    vi.advanceTimersByTime(FIRST_FRAME_NUDGE_MS + 1);
    expect(calls.map((c) => c.method)).toEqual(["term.open", "term.resize"]);
    expect(FIRST_FRAME_NUDGE_MS).toBeLessThan(1000);
    s.dispose();
  });

  test("no nudge once a frame arrived", async () => {
    const term = fakeTerm();
    const { s } = session(term);
    await s.open(false);
    listeners.get(s.currentTermId!)?.(frame(0));
    vi.advanceTimersByTime(FIRST_FRAME_NUDGE_MS + 1);
    expect(calls.map((c) => c.method)).toEqual(["term.open"]);
    expect(term.writes).toBe(1);
    s.dispose();
  });

  test("dispose releases the lease, unsubscribes and is idempotent", async () => {
    const term = fakeTerm();
    const { s } = session(term);
    await s.open(false);
    const termId = s.currentTermId!;
    s.dispose();
    s.dispose();
    expect(calls.filter((c) => c.method === "term.close").map((c) => c.params.termId)).toEqual([termId]);
    expect(listeners.has(termId)).toBe(false);
    // A disposed terminal never receives late frames.
    term.disposed = true;
    expect(() => listeners.get(termId)?.(frame(1))).not.toThrow();
  });

  test("reopen moves to a new termId and ignores the old stream", async () => {
    const term = fakeTerm();
    const { s, phases } = session(term);
    await s.open(false);
    const first = s.currentTermId!;
    const oldCb = listeners.get(first);
    await s.open(true);
    const second = s.currentTermId!;
    expect(second).not.toBe(first);
    oldCb?.(frame(5));
    expect(term.writes).toBe(0);
    listeners.get(second)?.(frame(0));
    expect(term.writes).toBe(1);
    expect(phases.filter((p) => p === "live").length).toBe(2);
    s.dispose();
  });

  test("a new shell attached again is the shell it made, not one more; one that exited is made anew", async () => {
    const { s } = session(fakeTerm(), { kind: "shell", workspaceId: "w1", cwd: null, split: "right" });
    await s.open(false);
    await s.open(true);
    const targets = () => calls.filter((c) => c.method === "term.open").map((c) => (c.params.target as TermTarget).kind);
    expect(targets()).toEqual(["shell", "pane"]);
    listeners.get(s.currentTermId!)?.({ k: "closed", reason: "terminal exited" });
    await s.open(false);
    expect(targets()).toEqual(["shell", "pane", "shell"]);
    s.dispose();
  });
});

describe("keys typed before the terminal is attached", () => {
  test("go in once it is, whole and in order, ahead of what is typed after", async () => {
    const host = slowHost();
    const { s, unsent } = session(fakeTerm());
    const open = s.open(false);
    for (const key of ["git ", "status", "\r"]) s.input(key);
    expect(typed).toBe("");
    host.answer();
    await open;
    s.input("ls\r");
    expect(typed).toBe("git status\rls\r");
    expect(unsent).toEqual([]);
    s.dispose();
  });

  test("are dropped with a word when it can't attach, and never reach a later attachment", async () => {
    const host = slowHost();
    const { s, unsent } = session(fakeTerm());
    const open = s.open(false);
    s.input("rm draft.md\r");
    host.refuse("herdr isn't running");
    await open;
    expect(unsent).toEqual(["notAttached"]);
    opening = undefined;
    await s.open(false);
    expect(typed).toBe("");
    s.dispose();
  });

  test("are dropped with a word when the host is lost meanwhile", async () => {
    slowHost();
    const { s, unsent } = session(fakeTerm());
    void s.open(false);
    s.input("make deploy\r");
    s.hostLost();
    expect(unsent).toEqual(["notAttached"]);
    // lost again with nothing typed: nothing to say
    s.hostLost();
    expect(unsent).toEqual(["notAttached"]);
    s.dispose();
  });

  test("too much of it goes in not at all: half a paste could be another command", async () => {
    const host = slowHost();
    const { s, unsent } = session(fakeTerm());
    const open = s.open(false);
    s.input("x".repeat(HELD_MAX));
    s.input("\r");
    s.input("more");
    expect(unsent).toEqual(["tooMuch"]);
    host.answer();
    await open;
    expect(typed).toBe("");
    s.input("ls\r");
    expect(typed).toBe("ls\r");
    s.dispose();
  });
});

describe("a host that stops answering", () => {
  test("shows after a key nothing came back for, and is over with the next frame", async () => {
    const { s, silent } = session(fakeTerm());
    await s.open(false);
    const emit = listeners.get(s.currentTermId!)!;
    emit(frame(0));
    vi.advanceTimersByTime(60_000);
    // nothing typed: a pane that prints nothing is just quiet
    expect(silent()).toBe(false);
    s.input("a");
    vi.advanceTimersByTime(SILENT_AFTER_MS - 1);
    expect(silent()).toBe(false);
    vi.advanceTimersByTime(2);
    expect(silent()).toBe(true);
    emit(frame(1));
    expect(silent()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(silent()).toBe(false);
    s.dispose();
  });

  test("a prompt that echoes nothing isn't one: it answers the repaint", async () => {
    const { s, silent } = session(fakeTerm());
    await s.open(false);
    const emit = listeners.get(s.currentTermId!)!;
    emit(frame(0));
    onResize = () => emit(frame(1));
    s.input("secret");
    vi.advanceTimersByTime(60_000);
    expect(silent()).toBe(false);
    expect(calls.filter((c) => c.method === "term.resize").length).toBe(1);
    s.dispose();
  });
});
