import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AgentView, apiError, type CoreState } from "@/core";
import type { BtwThread, DictationContext, DictationContextParams, NeedsYou, TranscriptItem, Vocabulary } from "@/core/gen";
import { RAMBLE_CONTEXT_MAX, ramblePrompt } from "@/core/ramblePrompt";
import { keepAsSaid, learnCorrections, saveWord, setWordsIo } from "./dictionary";
import { type ContextIo, primeContext, rambleContext, rambleTerms, setContextIo, wordsContext } from "./rambleContext";
import { setVocabIo } from "./vocabulary";

const words: Vocabulary = { files: [{ path: "src/cache/store.ts", ambiguous: false }], symbols: ["fetchUserById", "loadUser"] };
const BEFORE = "I compared three stores for the product pages.";
const QUESTION = "Which store should it use?";

const needs = (over: Partial<NeedsYou> = {}): NeedsYou => ({
  kind: "ask",
  requestId: "r1",
  since: 1,
  title: "Question",
  question: QUESTION,
  options: [
    { id: "0", label: "SQLite", description: "one file", recommended: true, tone: "neutral" },
    { id: "1", label: "Redis", recommended: false, tone: "neutral" },
  ],
  multi: false,
  allowOther: true,
  allowChat: false,
  answerable: true,
  context: `${BEFORE}\n\n${QUESTION}`,
  ...over,
});

const agent = (over: Record<string, unknown> = {}) =>
  ({ hostId: "h", key: "h::a", id: "a", name: "cache-fix", title: "Add a cache", repo: "shop", branch: "feat/cache", live: { line: "edit src/cache/store.ts" }, omp: { goal: { objective: "Cache pages" } }, ...over }) as unknown as AgentView;

/** The app's state: the agent, and its session when it is open. */
const state = (a: AgentView, session?: Record<string, unknown>, hostdVersion = "0.10.2") =>
  ({ hosts: { h: { state: { info: { hostdVersion } } } }, agents: { "h::a": a }, sessions: session ? { "h::a": { itemIds: [], items: {}, btw: {}, ...session } } : {} }) as unknown as CoreState;
const rows = (...list: (Pick<TranscriptItem, "kind"> & Record<string, unknown>)[]) => {
  const items = list.map((r, i) => ({ id: `i${i}`, at: i, ...r }) as unknown as TranscriptItem);
  return { itemIds: items.map((i) => i.id), items: Object.fromEntries(items.map((i) => [i.id, i])) };
};

const exchange: DictationContext = {
  exchange: { messages: [{ by: "user", text: "How long do entries live?" }, { by: "agent", text: "One hour. Should I make that a setting?" }], tools: ["read: src/cache/store.ts"] },
};
const old = () => Promise.reject(apiError("unknown_method", "unknown method `session.dictationContext`"));

let asked: DictationContextParams[] = [];
/** A host answering `about`, with the app's `st`. */
const host = (about: () => Promise<DictationContext>, st: CoreState, over: Partial<ContextIo> = {}) => {
  asked = [];
  setContextIo({
    about: (_h, p) => {
      asked.push(p);
      return about();
    },
    subagent: () => Promise.reject(apiError("unknown_method", "")),
    btw: async () => [],
    state: () => st,
    now: () => 1_000,
    ...over,
  });
};

const BOX = { hostId: "h", agentId: "a" };
const times = (text: string, of: string) => text.split(of).length - 1;

beforeEach(() => {
  const stored = new Map<string, string>();
  let now = 1_000;
  setWordsIo({ read: (k) => stored.get(k) ?? null, write: (k, v) => void stored.set(k, v), now: () => now++, demo: () => false });
  setVocabIo({ words: async () => words, commands: async () => [], now: () => 1_000 });
});
afterEach(() => {
  setWordsIo(null);
  setVocabIo(null);
  setContextIo(null);
});

describe("a message to an agent", () => {
  test("Rambler is told the newest exchange from the host, wherever the box is, what the agent does and offers, and the draft", async () => {
    host(async () => exchange, state(agent({ followUps: [{ id: "f", text: "The image CDN" }], replies: { ask: needs({ requestId: "reply:1" }) } })));
    const c = await rambleContext(BOX, "Merge it first.");
    expect(asked).toEqual([{ agentId: "a" }]);
    expect(c.conversation).toEqual({ ...exchange.exchange!, tools: ["read: src/cache/store.ts"] });
    expect(c.target).toEqual({ repo: "shop", branch: "feat/cache", agent: "cache-fix", task: "Add a cache" });
    expect(c.work).toBe("Goal: Cache pages\nLive: edit src/cache/store.ts");
    expect(c.offers).toEqual({ replies: ["SQLite", "Redis"], later: ["The image CDN"] });
    expect(c.draft).toBe("Merge it first.");
    expect(c.question).toBeUndefined();
    expect(rambleTerms(c)).toContain("@src/cache/store.ts");
  });

  test("a question that waits is told with it, as one the words may not be about; one only the terminal answers is not", async () => {
    host(async () => exchange, state(agent({ needs: needs() })));
    const c = await rambleContext(BOX);
    expect(c.question).toMatchObject({ text: QUESTION, answers: false });
    expect(c.offers).toBeUndefined();
    host(async () => exchange, state(agent({ needs: needs({ kind: "blocked", answerable: false, title: "Waiting in the terminal" }) })));
    expect((await rambleContext(BOX)).question).toBeUndefined();
  });

  test("with a host before 0.10.3 it is read from the rows the app holds, and the host isn't asked again for a while", async () => {
    const open = rows({ kind: "user", text: "The second one", synthetic: false }, { kind: "assistant", text: "Redis it is." }, { kind: "tool", tool: "bash", title: "bun test", status: "ok" });
    let st = state(agent(), open);
    host(old, st, { state: () => st });
    const c = await rambleContext(BOX);
    expect(c.conversation).toEqual({ messages: [{ by: "user", text: "The second one" }, { by: "agent", text: "Redis it is." }], tools: ["bash: bun test"] });
    await primeContext(BOX, 0);
    expect(asked).toHaveLength(1);
    // Its new tf-hostd has arrived: it is asked at once.
    st = state(agent(), open, "0.10.4");
    await primeContext(BOX, 0);
    expect(asked).toHaveLength(2);
    // From the board, with no session open: what was told before there was any of this.
    host(old, state(agent()));
    expect(Object.keys(await rambleContext(BOX)).sort()).toEqual(["target", "vocabulary", "work"]);
  });
});

describe("an answer in the person's own words", () => {
  const field = { ...BOX, requestId: "r1" };
  const about = `Answers the agent's question: ${QUESTION}`;

  for (const [from, answer, session] of [
    ["the host", async () => ({ exchange: { messages: [{ by: "user", text: "Add a cache" }, { by: "agent", text: `${BEFORE}\n\n${QUESTION}` }], tools: [] } }) as DictationContext, undefined],
    ["an older host, from the card on the board", old, undefined],
    ["an older host, from the open session", old, rows({ kind: "user", text: "Add a cache", synthetic: false }, { kind: "assistant", text: `${BEFORE}\n\n${QUESTION}` }, { kind: "tool", tool: "ask", title: QUESTION, status: "running" })],
  ] as const)
    test(`the question, its options and what the agent wrote before it are told exactly once (${from})`, async () => {
      // The board's line of an agent that waits is its question.
      host(answer, state(agent({ needs: needs(), live: { line: QUESTION } }), session));
      const prompt = ramblePrompt({ transcript: "the second one", about, ...(await rambleContext(field)) });
      for (const once of [BEFORE, QUESTION, "2. Redis"]) expect([once, times(prompt, once)]).toEqual([once, 1]);
      expect(prompt).toContain(`Agent: ${BEFORE}\n`);
      expect(prompt).toContain(`<question>\nAnswers the agent's question:\n${QUESTION}\nIts options:\n1. SQLite (recommended): one file\n2. Redis\n</question>`);
      expect(prompt.endsWith("Rewritten answer for the whole transcript above:")).toBe(true);
    });

  test("a plan to review is the host's whole one, else the open session's, else what its card shows", async () => {
    const review = needs({ kind: "planReview", title: "Review plan", question: "Cache pages", detail: "# Cache pages", options: [], context: "" });
    const whole = "# Cache pages\n1. Client\n2. Reads";
    host(async () => ({ exchange: { messages: [], tools: [], plan: whole } }), state(agent({ needs: review })));
    expect((await rambleContext(field)).question).toEqual({ text: "Review plan", detail: "Cache pages", options: [], plan: whole, answers: true });
    host(old, state(agent({ needs: review }), { ui: { id: "r1", plan: { content: whole } } }));
    expect((await rambleContext(field)).question?.plan).toBe(whole);
    host(old, state(agent({ needs: review })));
    expect((await rambleContext(field)).question?.plan).toBe("# Cache pages");
  });

  test("the question under a reply bar is told as the one the words answer, and a request that is gone is not", async () => {
    host(async () => exchange, state(agent({ replies: { ask: needs({ requestId: "reply:7", question: "Go on?", context: undefined }) } })));
    const c = await rambleContext({ ...BOX, requestId: "reply:7" });
    expect(c.question).toMatchObject({ text: "Go on?", answers: true });
    expect(c.offers).toBeUndefined();
    expect((await rambleContext({ ...BOX, requestId: "gone" })).question).toBeUndefined();
  });

  test("a command to allow is told with its question, once", async () => {
    host(async () => ({ exchange: { messages: [], tools: [] } }), state(agent({ needs: needs({ kind: "approval", title: "Allow bash", question: "Allow tool: bash\nrm -r dist", command: "rm -r dist", detail: "rm -r dist", options: [], context: "" }) })));
    const prompt = ramblePrompt({ transcript: "no keep it", ...(await rambleContext(field)) });
    expect(times(prompt, "rm -r dist")).toBe(1);
  });
});

describe("a box about something else", () => {
  test("Dispatch: the repository in short, and a chat without one nothing but the words", async () => {
    const repo = { name: "shop", about: "A web shop.", branch: "main", layout: ["src/"], commits: ["Cart"], changed: [], changedCount: 0, agents: ["cache-fix: Add a cache"], pulls: [], issues: ["#61 Upload fails"] };
    host(async () => ({ repo }), state(agent()));
    const c = await rambleContext({ hostId: "h", cwd: "/w/shop" });
    expect(asked).toEqual([{ cwd: "/w/shop" }]);
    expect(c.repo).toEqual(repo);
    expect([c.target, c.work, c.conversation]).toEqual([{ repo: "shop" }, undefined, undefined]);
    expect(await rambleContext({ hostId: "h" })).toMatchObject({ target: {} });
    expect(asked).toHaveLength(1);
  });

  test("a subagent: its own exchange, not what the agent asks or offers; older hosts tell its digest, else the roster does", async () => {
    const st = state(agent({ needs: needs(), followUps: [{ id: "f", text: "The image CDN" }] }), { meta: { subagents: [{ id: "s1", name: "CacheScout", description: "Map the cache layer", line: "grep get", status: "running" }] } });
    const box = { ...BOX, subagentId: "s1" };
    const own = { task: "Map the cache layer. List every caller.", messages: [{ by: "agent" as const, text: "12 callers." }], tools: [] };
    host(async () => ({ exchange: own }), st);
    const c = await rambleContext(box);
    expect(asked).toEqual([{ agentId: "a", subagentId: "s1" }]);
    expect(c.conversation).toEqual({ ...own, of: "With this subagent" });
    expect([c.target?.subagent, c.work, c.question, c.offers]).toEqual(["CacheScout", "Live: grep get", undefined, undefined]);

    host(old, st, { subagent: async () => ({ assignment: "Map the cache layer.", steers: [], notes: ["12 callers."], tools: ["grep: get"], toolCount: 1 }) });
    expect((await rambleContext(box)).conversation).toEqual({ task: "Map the cache layer.", messages: [{ by: "agent", text: "12 callers." }], tools: ["grep: get"], of: "With this subagent" });
    host(old, st);
    expect((await rambleContext(box)).conversation).toEqual({ task: "Map the cache layer", messages: [], tools: [], of: "With this subagent" });
  });

  test("a side conversation: its own newest turns", async () => {
    const turn = (question: string, answer: string) => ({ question, answer, status: "complete" as const, at: 1 });
    const threads: BtwThread[] = [{ btwId: "b0", at: 1, turns: [turn("Other?", "No.")] }, { btwId: "b1", at: 2, turns: [turn("One?", "1."), turn("Two?", "2."), turn("Three?", "3."), turn("Why Redis?", "All workers share it.")] }];
    host(async () => exchange, state(agent({ needs: needs() })), { btw: async () => threads });
    const c = await rambleContext({ ...BOX, btwId: "b1" });
    expect(asked).toEqual([]);
    expect(c.conversation?.messages.map((m) => m.text)).toEqual(["Two?", "2.", "Three?", "3.", "Why Redis?", "All workers share it."]);
    expect(c.question).toBeUndefined();
    expect(ramblePrompt({ transcript: "and when it is down", ...c })).toContain("<conversation>\nA side conversation about the agent's session (/btw), which the agent doesn't read:\nPerson: Two?");
  });
});

describe("when it is read", () => {
  test("ahead while the person speaks, again when the microphone goes off, and not once more for the call", async () => {
    let now = 1_000;
    let text = "Not yet.";
    host(async () => ({ exchange: { messages: [{ by: "agent", text }], tools: [] } }), state(agent()), { now: () => now });
    await primeContext(BOX);
    now += 60_000;
    text = "Done.";
    await primeContext(BOX, 0);
    expect((await rambleContext(BOX)).conversation?.messages[0]?.text).toBe("Done.");
    expect(asked).toHaveLength(2);
  });

  test("a host that is silent is waited for a moment, then what it told before goes; one that fails keeps it as well", async () => {
    let now = 1_000;
    let answer: () => Promise<DictationContext> = async () => exchange;
    host(() => answer(), state(agent()), { now: () => now, waitMs: 20 });
    await primeContext(BOX);
    now += 60_000;
    answer = () => new Promise(() => {});
    expect((await rambleContext(BOX)).conversation).toEqual(exchange.exchange!);
    // What it told long ago is about something else by now.
    now += 10 * 60_000;
    expect((await rambleContext(BOX)).conversation).toBeUndefined();

    host(() => answer(), state(agent()), { now: () => now });
    answer = async () => exchange;
    await primeContext(BOX);
    now += 60_000;
    answer = () => Promise.reject(apiError("offline", "gone"));
    expect((await rambleContext(BOX)).conversation).toEqual(exchange.exchange!);
  });

  test("however much there is, the message stays within its bound", async () => {
    const long = "a line of the answer\n".repeat(150);
    const messages = [0, 1, 2, 3, 4, 5].map((i) => ({ by: i % 2 ? ("agent" as const) : ("user" as const), text: long }));
    host(async () => ({ exchange: { messages, tools: ["bash: x"] } }), state(agent({ needs: needs({ context: long, detail: long }), title: long, followUps: [{ id: "f", text: long }] })));
    const prompt = ramblePrompt({ transcript: "go", ...(await rambleContext(BOX, long)) });
    expect(prompt.indexOf("<transcript>\ngo")).toBeLessThanOrEqual(RAMBLE_CONTEXT_MAX);
  });
});

describe("the person's own words", () => {
  test("they lead the names and tell their corrections and keeps, in a box with a target or without", async () => {
    host(async () => ({}), state(agent()));
    saveWord("Rambler", "Rambla");
    saveWord("TeleFlock", "");
    learnCorrections([{ heard: "tea of host", written: "tf-hostd" }]);
    keepAsSaid("draft slots dot ts", "@src/core/draftSlots.ts");
    const c = await rambleContext({ hostId: "h", cwd: "/w/TeleFlock" });
    // The surest first (added by hand), the newest first among equals; the repository named the same is no second term.
    expect(c.vocabulary?.terms?.slice(0, 4)).toEqual(["TeleFlock", "Rambler", "tf-hostd", "fetchUserById"]);
    expect(c.words).toEqual({
      corrections: [
        { heard: "Rambla", written: "Rambler" },
        { heard: "tea of host", written: "tf-hostd" },
      ],
      keeps: [{ said: "draft slots dot ts", not: "@src/core/draftSlots.ts" }],
    });
    expect(wordsContext()).toEqual({ vocabulary: { terms: ["TeleFlock", "Rambler", "tf-hostd"] }, words: c.words ?? {} });
    expect(wordsContext("Say hi")).toMatchObject({ draft: "Say hi" });
    const prompt = ramblePrompt({ ...c, transcript: "ask Rambla" });
    expect(prompt).toContain("<corrections>\nRambla → Rambler\ntea of host → tf-hostd\ndraft slots dot ts: keep as said, not @src/core/draftSlots.ts\n</corrections>\n\n<transcript>");
  });
});
