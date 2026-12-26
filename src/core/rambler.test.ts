import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { RambleOutcome } from "./ai";
import { aiTesting, RAMBLE_MAX_CHARS, suggestRamble } from "./ai";
import { apiError } from "./errors";
import type { AiCompleteParams, AiCompleteResult, AiProgress } from "./gen";
import type { RambleInput } from "./ramblePrompt";
import { createRambler, type RambleCall } from "./rambler";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  aiTesting.setComplete(null);
  aiTesting.setWait(null);
  aiTesting.setCancel(null);
  aiTesting.reset();
});

/** A rewrite the test answers by hand: `calls` are the inputs seen (`ctl` what came with each), `answer(i, …)` resolves call i. */
function manual() {
  const calls: RambleInput[] = [];
  const ctl: RambleCall[] = [];
  const answers: ((o: RambleOutcome) => void)[] = [];
  const rewrite = (input: RambleInput, call: RambleCall) => {
    calls.push(input);
    ctl.push(call);
    return new Promise<RambleOutcome>((resolve) => answers.push(resolve));
  };
  const ok = (value: string): RambleOutcome => ({ ok: true, value });
  return { calls, ctl, rewrite, answer: (i: number, o: RambleOutcome) => answers[i]?.(o), ok };
}

const THINKING: AiProgress = { phase: "thinking", role: "smol", model: "openai-codex/gpt-6-luna", thinking: "max", elapsedMs: 42_000, idleMs: 300 };

/** The rewrite the app uses (`suggestRamble`), down to the host's `ai.complete`: every call reaching the host is recorded. */
function host(reply: () => Promise<Omit<AiCompleteResult, "model">>) {
  const calls: AiCompleteParams[] = [];
  aiTesting.setComplete(async (_h, p) => {
    calls.push(p);
    return reply();
  });
  return { calls, rewrite: (input: RambleInput) => suggestRamble("h", input, { role: "tiny" }) };
}

describe("one call, once the dictation ends", () => {
  test("no ai.complete while dictating; exactly one after the stop, over the whole transcript", async () => {
    const h = host(async () => ({ text: "Fix the login bug in auth.ts and add a test.", ms: 5 }));
    const r = createRambler({ rewrite: h.rewrite, about: "Repository: teleflock" });
    r.push("fix the login");
    vi.advanceTimersByTime(60_000);
    r.push("bug in auth dot ts");
    r.push("and add a test");
    vi.advanceTimersByTime(10 * 60_000);
    expect(h.calls).toHaveLength(0);
    expect(r.state()).toEqual({ raw: "fix the login bug in auth dot ts and add a test", thinking: false, error: null, since: null, progress: null });

    const done = r.finish();
    expect(r.state().thinking).toBe(true);
    expect(await done).toEqual({ text: "Fix the login bug in auth.ts and add a test.", raw: "fix the login bug in auth dot ts and add a test", cleaned: true, error: null, role: "tiny" });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.prompt).toContain("<transcript>\nfix the login bug in auth dot ts and add a test\n</transcript>");
    expect(h.calls[0]?.prompt).toContain("<context>\nRepository: teleflock\n</context>");
    expect(r.state().thinking).toBe(false);
  });

  test("the call carries the transcript and the context, nothing else", () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite, about: "repo teleflock" });
    r.push(" hello ");
    r.push("");
    r.push("world");
    void r.finish();
    expect(m.calls).toEqual([{ transcript: "hello world", about: "repo teleflock" }]);
    const bare = manual();
    const s = createRambler({ rewrite: bare.rewrite });
    s.push("hi");
    void s.finish();
    expect(bare.calls).toEqual([{ transcript: "hi" }]);
  });

  test("a second finish() is the same answer, not a second call; words after the stop are not added", async () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite });
    r.push("rename foo to bar");
    const first = r.finish();
    r.push("and baz");
    expect(r.finish()).toBe(first);
    m.answer(0, m.ok("Rename foo to bar."));
    expect(await first).toMatchObject({ text: "Rename foo to bar.", raw: "rename foo to bar" });
    expect(m.calls).toHaveLength(1);
  });

  test("the slips the rewrite says it fixed come with it, unchecked; the raw fallback has none", async () => {
    const h = host(async () => ({ text: "Ask Rambler to fix the login bug.\n<fixes>\nRambla → Rambler\n</fixes>", ms: 5 }));
    const r = createRambler({ rewrite: h.rewrite });
    r.push("ask Rambla to fix the login bug");
    expect(await r.finish()).toEqual({ text: "Ask Rambler to fix the login bug.", raw: "ask Rambla to fix the login bug", cleaned: true, error: null, fixes: [{ heard: "Rambla", written: "Rambler" }], role: "tiny" });
    const failed = createRambler({ rewrite: () => Promise.resolve<RambleOutcome>({ ok: false, failure: { why: "failed", message: "omp exited" } }) });
    failed.push("ask Rambla");
    expect((await failed.finish()).fixes).toBeUndefined();
  });

  test("nothing said: no call, an empty result", async () => {
    const h = host(async () => ({ text: "x", ms: 1 }));
    const r = createRambler({ rewrite: h.rewrite });
    expect(await r.finish()).toEqual({ text: "", raw: "", cleaned: false, error: null });
    expect(h.calls).toHaveLength(0);
  });
});

describe("cancel", () => {
  test("cancelled before the stop: no call, ever", async () => {
    const h = host(async () => ({ text: "Hello.", ms: 1 }));
    const r = createRambler({ rewrite: h.rewrite });
    r.push("hello");
    r.cancel();
    r.push("more");
    expect(await r.finish()).toEqual({ text: "hello", raw: "hello", cleaned: false, error: null });
    vi.advanceTimersByTime(60_000);
    expect(h.calls).toHaveLength(0);
  });

  test("cancelled while tidying: the pending finish gets the raw words and the late answer is dropped", async () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite });
    r.push("hello");
    const done = r.finish();
    r.cancel();
    expect(await done).toEqual({ text: "hello", raw: "hello", cleaned: false, error: null });
    m.answer(0, m.ok("Hello."));
    expect(await r.finish()).toMatchObject({ text: "hello", cleaned: false });
    expect(r.state().thinking).toBe(false);
  });
});

describe("failures fall back to the raw words", () => {
  test("a failed call: the raw transcript and the host's reason, no retry", async () => {
    const h = host(async () => {
      throw apiError("ai_failed", "omp exited with status 1");
    });
    const r = createRambler({ rewrite: h.rewrite });
    r.push("do the thing");
    expect(await r.finish()).toEqual({ text: "do the thing", raw: "do the thing", cleaned: false, error: "omp exited with status 1" });
    expect(h.calls).toHaveLength(1);
  });

  test("an unusable answer: the raw transcript and why", async () => {
    const h = host(async () => ({ text: "Let me look at the repository structure first.", ms: 1 }));
    const r = createRambler({ rewrite: h.rewrite });
    r.push("um add a retry to the uploader");
    expect(await r.finish()).toEqual({ text: "um add a retry to the uploader", raw: "um add a retry to the uploader", cleaned: false, error: "The model's answer wasn't a usable rewrite" });
  });

  test("a rejected call is a failure, not an unhandled error", async () => {
    const r = createRambler({ rewrite: () => Promise.reject(new Error("link down")) });
    r.push("x");
    expect(await r.finish()).toMatchObject({ text: "x", cleaned: false, error: "link down" });
  });

  test("past the controller's own limit: the raw transcript, the call stopped, named as far as the host said; its late answer changes nothing", async () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite, timeoutMs: 2_000 });
    r.push("slow one");
    const done = r.finish();
    m.ctl[0]!.onProgress(THINKING);
    vi.advanceTimersByTime(2_000);
    expect(await done).toEqual({ text: "slow one", raw: "slow one", cleaned: false, error: "smol (gpt-6-luna:max) took longer than 2 s" });
    expect(m.ctl[0]!.signal.aborted).toBe(true);
    expect(r.state().thinking).toBe(false);
    m.answer(0, m.ok("late"));
    expect(await r.finish()).toMatchObject({ text: "slow one", cleaned: false });
  });

  test("a transcript beyond the limit says so while dictating and is never sent", async () => {
    const h = host(async () => ({ text: "x", ms: 1 }));
    const r = createRambler({ rewrite: h.rewrite });
    r.push("x".repeat(RAMBLE_MAX_CHARS + 1));
    expect(r.state().error).toContain("Too long");
    const res = await r.finish();
    expect(res).toMatchObject({ cleaned: false, error: expect.stringContaining("Too long") });
    expect(res.text).toHaveLength(RAMBLE_MAX_CHARS + 1);
    expect(h.calls).toHaveLength(0);
  });
});

describe("a model that takes its time", () => {
  test("is waited for well past a minute, the state saying since when and where the call is", async () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite });
    r.push("tidy this up please");
    const done = r.finish();
    expect(r.state()).toMatchObject({ thinking: true, since: expect.any(Number), progress: null });
    m.ctl[0]!.onProgress(THINKING);
    expect(r.state().progress).toEqual(THINKING);
    vi.advanceTimersByTime(5 * 60_000);
    expect(r.state().thinking).toBe(true);
    m.answer(0, { ok: true, value: "Tidy this up.", role: "smol", model: "openai-codex/gpt-6-luna" });
    expect(await done).toEqual({ text: "Tidy this up.", raw: "tidy this up please", cleaned: true, error: null, role: "smol", model: "openai-codex/gpt-6-luna" });
    expect(r.state()).toMatchObject({ thinking: false, since: null, progress: null });
    // Progress after the answer changes nothing.
    m.ctl[0]!.onProgress({ ...THINKING, phase: "writing" });
    expect(r.state().progress).toBeNull();
  });

  test("a cancel while it works stops the call on the host and gives the raw words back at once", async () => {
    const m = manual();
    const r = createRambler({ rewrite: m.rewrite });
    r.push("never mind");
    const done = r.finish();
    m.ctl[0]!.onProgress(THINKING);
    r.cancel();
    expect(m.ctl[0]!.signal.aborted).toBe(true);
    expect(await done).toEqual({ text: "never mind", raw: "never mind", cleaned: false, error: null });
    m.answer(0, m.ok("Never mind."));
    expect(await r.finish()).toMatchObject({ text: "never mind", cleaned: false });
  });

  test("through suggestRamble: each pending answer from the host is the state's progress, then the rewrite lands", async () => {
    const answers: AiCompleteResult[] = [
      { text: "", ms: 2_000, role: "smol", pending: true, progress: { ...THINKING, phase: "waiting", elapsedMs: 2_000 } },
      { text: "", ms: 42_000, role: "smol", pending: true, progress: THINKING },
      { text: "Add a retry to the uploader.", ms: 70_000, role: "smol", model: "openai-codex/gpt-6-luna" },
    ];
    const seen: (AiProgress | null)[] = [];
    aiTesting.setComplete(async () => answers.shift()!);
    aiTesting.setWait(async () => {
      seen.push(r.state().progress);
      return answers.shift()!;
    });
    const r = createRambler({ rewrite: (input, call) => suggestRamble("h", input, { role: "smol", onProgress: call.onProgress, signal: call.signal }) });
    r.push("um add a retry to the uploader");
    expect(await r.finish()).toMatchObject({ text: "Add a retry to the uploader.", cleaned: true, role: "smol", model: "openai-codex/gpt-6-luna" });
    expect(seen.map((p) => p?.phase)).toEqual(["waiting", "thinking"]);
  });
});

test("the host's worker is warmed when the session starts and while it lasts; never after the stop or a cancel", () => {
  const m = manual();
  let warmed = 0;
  const r = createRambler({ rewrite: m.rewrite, warm: () => warmed++, warmEveryMs: 10 });
  expect(warmed).toBe(1);
  r.push("a");
  vi.advanceTimersByTime(35);
  expect(warmed).toBe(4);
  expect(m.calls).toHaveLength(0);
  void r.finish();
  vi.advanceTimersByTime(100);
  expect(warmed).toBe(4);

  let again = 0;
  const s = createRambler({ rewrite: m.rewrite, warm: () => again++, warmEveryMs: 10 });
  s.cancel();
  vi.advanceTimersByTime(100);
  expect(again).toBe(1);
});

test("subscribers hear every change until they unsubscribe", () => {
  const m = manual();
  const r = createRambler({ rewrite: m.rewrite });
  let n = 0;
  const off = r.subscribe(() => n++);
  r.push("a");
  const seen = n;
  expect(seen).toBeGreaterThan(0);
  off();
  r.push("b");
  expect(n).toBe(seen);
});
