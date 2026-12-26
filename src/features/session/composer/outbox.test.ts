import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { core, drafts, flushCoreEvents, startDrafts } from "@/core";
import { startCoreWith } from "@/core/client";
import type { ApiError, HostState, PromptParams } from "@/core/gen";
import type { CoreTransport } from "@/core/transport/types";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { coreStore } from "@/core/store/store";
import { initialCoreState } from "@/core/store/state";
import { goingOut, inLane, retrySend, sendMessage, withdrawSend } from "./outbox";
import { useOutbox } from "./queue";

memoryLocalStorage();

// The page is only asked whether the agent's session shows on it: it doesn't.
const realDocument = globalThis.document;
globalThis.document = { querySelectorAll: () => [] } as unknown as Document;
const realNow = Date.now;
afterAll(() => {
  globalThis.document = realDocument;
  Date.now = realNow;
});

const KEY = "h::a";
const DOWN: ApiError = { code: "not_connected", message: "connection lost", retryable: true };

/** What the host was asked, oldest first, each with its answer still open. */
interface Ask {
  method: string;
  params: PromptParams;
  answer(result?: unknown): Promise<void>;
  refuse(err: ApiError): Promise<void>;
}

let asks: Ask[] = [];
let clock = 0;
/** Lets the outbox take in what just happened. */
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  flushCoreEvents();
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const host: CoreTransport = {
  kind: "ws",
  call: (hostId, method, params) =>
    new Promise((resolve, reject) => {
      if (hostId === null) return reject({ code: "unknown_method", message: method, retryable: false });
      const done = (f: () => void) => async () => {
        // An answer comes later than what it answers.
        clock += 1;
        f();
        await settle();
      };
      asks.push({ method, params: params as PromptParams, answer: (r) => done(() => resolve(r ?? {}))(), refuse: (e) => done(() => reject(e))() });
    }),
  termInput: () => {},
  subscribe: () => () => {},
};

function show(phase: "online" | "reconnecting", column: "review" | "running" = "review"): void {
  const agent = { id: "a", name: "ana", kind: "omp", column, state: "idle", live: { streaming: false, thinking: false }, omp: { link: "live", queue: { steering: [], followUp: [] } } };
  const state = { info: { hostname: "h" }, workspaces: [], agents: [agent] } as unknown as HostState;
  coreStore.setState({
    ...initialCoreState("ws"),
    status: { h: { phase, since: 0, attempt: 0 } },
    hosts: { h: { rev: 1, state } },
    agents: { [KEY]: { ...agent, hostId: "h", key: KEY } as never },
  });
}

const sends = () => useOutbox.getState().byAgent[KEY] ?? [];
const said = () => asks.map((a) => (a.method === "agent.prompt" ? a.params.text : a.method));

beforeEach(() => {
  clock = 1_000_000;
  Date.now = () => clock;
  startDrafts();
  startCoreWith(host);
  asks = [];
  useOutbox.setState({ byAgent: {} });
  show("online");
});
afterEach(() => {
  for (const p of sends()) withdrawSend(p.id);
  useOutbox.setState({ byAgent: {} });
});

describe("messages on their way", () => {
  test("shown at once, one at a time, in the order they were written", async () => {
    const first = sendMessage(KEY, { text: "one" });
    void sendMessage(KEY, { text: "two" });
    // Nothing was answered yet: both stand there, only the first was asked for.
    expect(sends().map((p) => [p.text, p.state, p.kind])).toEqual([
      ["one", "sending", "turn"],
      ["two", "waiting", "turn"],
    ]);
    expect(said()).toEqual(["one"]);
    await asks[0]!.answer();
    expect(await first).toBe(true);
    expect(said()).toEqual(["one", "two"]);
  });

  test("a lost answer is asked for again under the same id once the host is back, so nothing goes twice", async () => {
    void sendMessage(KEY, { text: "deploy" });
    show("reconnecting");
    await asks[0]!.refuse(DOWN);
    expect(sends()[0]).toMatchObject({ state: "waiting", asked: true });
    expect(asks).toHaveLength(1);
    show("online");
    await settle();
    expect(asks).toHaveLength(2);
    expect(asks[1]!.params.sendId).toBe(asks[0]!.params.sendId);
  });

  test("written while the host is away, it goes out when the host is back", async () => {
    show("reconnecting");
    void sendMessage(KEY, { text: "later" });
    expect([sends()[0]?.state, asks.length]).toEqual(["waiting", 0]);
    show("online");
    await settle();
    expect(said()).toEqual(["later"]);
  });

  /** What holds back an update that installs by itself, so it has to end while the host stays away. */
  test("waits half an hour for a host that is away, then it is the user's, and so is what was written behind it", async () => {
    expect(goingOut()).toBe(false);
    show("reconnecting");
    void sendMessage(KEY, { text: "one" });
    clock += 60_000;
    void sendMessage(KEY, { text: "two" });
    expect(goingOut()).toBe(true);
    clock += 28 * 60_000;
    show("reconnecting");
    await settle();
    expect(goingOut()).toBe(true);
    clock += 2 * 60_000;
    show("reconnecting");
    await settle();
    expect(sends().map((p) => p.state)).toEqual(["failed", "waiting"]);
    expect(goingOut()).toBe(false);
    // The host is back: nothing goes until the user says so.
    show("online");
    await settle();
    expect(asks).toHaveLength(0);
    retrySend(sends()[0]!.id);
    expect(goingOut()).toBe(true);
    expect(said()).toEqual(["one"]);
  });

  test("a refusal is the user's to settle: what was written before it failed waits behind it, what came after goes", async () => {
    void sendMessage(KEY, { text: "bad" });
    void sendMessage(KEY, { text: "and then this" });
    await asks[0]!.refuse({ code: "invalid_params", message: "too large", retryable: false });
    expect(sends()[0]).toMatchObject({ text: "bad", state: "failed", error: { title: "too large" } });
    expect(said()).toEqual(["bad"]);
    clock += 1;
    void sendMessage(KEY, { text: "something else" });
    expect(said()).toEqual(["bad"]);
    withdrawSend(sends()[1]!.id);
    await settle();
    expect(said()).toEqual(["bad", "something else"]);
    // Sent again by hand, the same message keeps its id.
    await asks[1]!.answer();
    const id = sends()[0]!.id;
    retrySend(id);
    await settle();
    expect(asks.at(-1)!.params).toMatchObject({ text: "bad", sendId: id });
  });

  test("a command runs after the messages sent before it and before those sent after it", async () => {
    void sendMessage(KEY, { text: "one" });
    const ran = inLane(KEY, () => core.host("h").call("agent.slash", { agentId: "a", command: "/x" }));
    void sendMessage(KEY, { text: "two" });
    expect(said()).toEqual(["one"]);
    await asks[0]!.answer();
    expect(said()).toEqual(["one", "agent.slash"]);
    await asks[1]!.answer();
    await ran;
    await settle();
    expect(said()).toEqual(["one", "agent.slash", "two"]);
  });

  test("what hasn't gone out is kept on the device, what the host took is not", async () => {
    const kept = () => drafts.keys().filter((k) => k === "outbox").map((k) => drafts.get(k)).join();
    void sendMessage(KEY, { text: "remember me" });
    expect(kept()).toContain("remember me");
    await asks[0]!.answer();
    expect(kept()).not.toContain("remember me");
  });
});
