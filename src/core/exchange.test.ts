import { describe, expect, test } from "bun:test";
import { exchangeOf, subagentExchange } from "./exchange";
import type { TranscriptItem } from "./gen";

let n = 0;
const base = () => ({ id: `i${++n}`, at: n });
const prompt = (text: string, synthetic = false): TranscriptItem => ({ kind: "user", ...base(), text, images: [], steering: false, synthetic });
const reply = (text: string): TranscriptItem => ({ kind: "assistant", ...base(), text, streaming: false });
const think = (text: string): TranscriptItem => ({ kind: "thinking", ...base(), text, streaming: false, redacted: false });
const tool = (name: string, title: string, over: Partial<Extract<TranscriptItem, { kind: "tool" }>> = {}): TranscriptItem => ({ kind: "tool", ...base(), callId: `c${n}`, tool: name, title, args: {}, status: "ok", ...over }) as TranscriptItem;

// The cases of tf-hostd's `ops/dictation_context.rs`: a host before 0.10.3 is told from the app's rows as if it answered.
describe("the newest exchange of a session", () => {
  test("the person's newest messages, what the agent wrote last in each turn, and what it did since", () => {
    const x = exchangeOf([
      prompt("too old"),
      reply("Too old as well, whatever it said there."),
      prompt("Which stores fit?"),
      reply("Let me look at the readers first."),
      tool("grep", "Cache::get"),
      reply("Three stores would fit: SQLite, Redis, files."),
      prompt("todo reminder", true),
      prompt("The second one"),
      think("Redis then"),
      reply("Redis it is, one client for all workers."),
      prompt("How long do entries live?"),
      tool("read", "src/cache.ts"),
      tool("bash", "bun test", { status: "error", intent: "Running the tests" }),
    ]);
    expect(x.messages).toEqual([
      { by: "user", text: "Which stores fit?" },
      { by: "agent", text: "Three stores would fit: SQLite, Redis, files." },
      { by: "user", text: "The second one" },
      { by: "agent", text: "Redis it is, one client for all workers." },
      { by: "user", text: "How long do entries live?" },
    ]);
    expect(x.tools).toEqual(["read: src/cache.ts", "bash: Running the tests (failed)"]);
  });

  test("only tool calls: the prompt and the newest of them", () => {
    const x = exchangeOf([prompt("Go"), ...Array.from({ length: 9 }, (_, i) => tool("bash", `step ${i}`))]);
    expect(x.messages).toEqual([{ by: "user", text: "Go" }]);
    expect(x.tools).toEqual([4, 5, 6, 7, 8].map((i) => `bash: step ${i}`));
  });

  test("a long answer keeps its end, a long prompt both ends, older ones less, all of it bounded", () => {
    const long = (word: string) => Array.from({ length: 900 }, (_, i) => `${word} ${i}`).join("\n");
    const x = exchangeOf([prompt(long("p1")), reply(long("a1")), prompt(long("p2")), reply(long("a2")), prompt(long("p3")), reply(long("a3"))]);
    const texts = x.messages.map((m) => m.text);
    expect(texts.at(-1)?.startsWith("…\n\na3 ")).toBe(true);
    expect(texts.at(-1)?.endsWith("a3 899")).toBe(true);
    expect(texts.at(-1)?.length).toBeLessThanOrEqual(3_000);
    expect(texts.at(-2)).toMatch(/^p3 0\n[\s\S]* … [\s\S]*p3 899$/);
    expect(texts.at(-2)?.length).toBeLessThanOrEqual(800);
    expect(texts[0]?.length).toBeLessThanOrEqual(400);
    expect(texts.join("").length).toBeLessThanOrEqual(6_200);
  });

  test("what the person answered an ask is theirs, and a question still open is not told here", () => {
    const ask = (answer?: string) => tool("ask", "Which store?", { view: { type: "ask", questions: [{ id: "q", question: "Which store?", options: [], multi: false, ...(answer ? { answer } : {}) }] } as never });
    const x = exchangeOf([prompt("Add a cache"), reply("I compared three stores for it."), ask("Redis"), reply("Redis it is. One more thing to decide."), ask()]);
    expect(x.messages.map((m) => `${m.by}: ${m.text}`)).toEqual(["user: Add a cache", "agent: I compared three stores for it.", "user: Which store?: Redis", "agent: Redis it is. One more thing to decide."]);
    expect(x.tools).toEqual([]);
  });

  test("a secret is told by its name, also where a cut would have left half its placeholder", () => {
    const x = exchangeOf([prompt("The token is $$GITHUBTOKEN_9F3KX2Q7$$"), reply(`${"$$GITHUBTOKEN_9F3KX2Q7$$ ".repeat(400)}`), tool("bash", "curl -H $$SEC1$$")]);
    const all = JSON.stringify(x);
    expect(all).not.toContain("9F3KX");
    expect(all).not.toContain("$$");
    expect(x.messages[0]?.text).toBe("The token is [secret GITHUBTOKEN]");
    expect(x.tools).toEqual(["bash: curl -H [secret 1]"]);
  });

  test("a subagent's starts with its assignment, whoever wrote it", () => {
    const x = subagentExchange([prompt("Map the cache layer", true), tool("grep", "get"), reply("12 callers, 3 of them generated.")]);
    expect(x).toEqual({ task: "Map the cache layer", messages: [{ by: "agent", text: "12 callers, 3 of them generated." }], tools: [] });
    expect(subagentExchange([])).toEqual({ messages: [], tools: [] });
  });
});
