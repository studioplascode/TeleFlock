import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { core } from "@/core";
import type { ApiError, HostState } from "@/core/gen";
import { initialCoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { useToastStore } from "@/design";
import { cancelCompaction, compactSession } from "./compaction";

const KEY = "h::a";
const realHost = core.host;
const realDocument = globalThis.document;
/** The session whose view is on the page. */
let open: string | undefined;

/** The host's answer to the one call a test makes, still open. */
let asked: { method: string; params: unknown; answer(result: unknown): void; refuse(err: ApiError): void } | undefined;

function host(hostdVersion: string): void {
  const agent = { id: "a", name: "ana", kind: "omp", column: "review", state: "idle", live: { streaming: false, thinking: false }, omp: { link: "live", queue: { steering: [], followUp: [] } } };
  coreStore.setState({
    ...initialCoreState("ws"),
    status: { h: { phase: "online", since: 0, attempt: 0 } },
    hosts: { h: { rev: 1, state: { info: { hostname: "h", hostdVersion }, workspaces: [], agents: [agent] } as unknown as HostState } },
    agents: { [KEY]: { ...agent, hostId: "h", key: KEY } as never },
  });
  core.host = () =>
    ({
      // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
      call: (method: string, params: unknown) => new Promise((resolve, reject) => (asked = { method, params, answer: resolve, refuse: reject })),
    }) as never;
}

/** What the user is told, newest last. */
const told = () => useToastStore.getState().toasts.map((t) => [t.title, t.description]);
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  asked = undefined;
  open = undefined;
  globalThis.document = { querySelectorAll: () => (open ? [{ getAttribute: () => open }] : []) } as unknown as Document;
});
afterEach(() => {
  useToastStore.setState({ toasts: [] });
  vi.useRealTimers();
});
afterAll(() => {
  core.host = realHost;
  globalThis.document = realDocument;
});

describe("asking omp to compact", () => {
  test("a host that answers once omp is at it: the open session shows the rest, else a toast says so once", async () => {
    host("0.10.2");
    open = KEY;
    const here = compactSession(KEY, { instructions: " the API " });
    await settle();
    expect(asked).toMatchObject({ method: "agent.compact", params: { agentId: "a", instructions: "the API" } });
    asked?.answer({ running: true });
    expect(await here).toBe(true);
    expect(told()).toEqual([]);

    open = "h::other";
    const there = compactSession(KEY, { handoff: true });
    await settle();
    expect(asked).toMatchObject({ method: "agent.handoff", params: { agentId: "a", instructions: undefined } });
    asked?.answer({ running: true });
    expect(await there).toBe(true);
    expect(told()).toEqual([["Handing off…", "ana"]]);

    // omp tells its host nothing of it: the open session has nothing to show.
    useToastStore.setState({ toasts: [] });
    open = KEY;
    const unseen = compactSession(KEY, { handoff: true });
    await settle();
    asked?.answer({ running: true, unseen: true });
    expect(await unseen).toBe(true);
    expect(told()).toEqual([["Handing off…", "ana"]]);
  });

  test("omp's reason not to begin is what the user reads, and the request counts as refused", async () => {
    host("0.10.2");
    const done = compactSession(KEY);
    await settle();
    asked?.refuse({ code: "nothing_to_compact", message: "Nothing to compact (session too small)", retryable: false });
    expect(await done).toBe(false);
    expect(told()).toEqual([["Not compacted", "Nothing to compact (session too small)"]]);
  });

  test("an older host that answers only when omp is done: minutes without a word are no failure", async () => {
    host("0.10.1");
    let taken: boolean | undefined;
    void compactSession(KEY).then((ok) => (taken = ok));
    await settle();
    vi.advanceTimersByTime(3_000);
    await settle();
    expect([taken, told()]).toEqual([undefined, []]);
    vi.advanceTimersByTime(2_000);
    await settle();
    expect(taken).toBe(true);
    expect(told()).toEqual([["Compacting…", "ana"]]);

    vi.advanceTimersByTime(9 * 60_000);
    useToastStore.setState({ toasts: [] });
    asked?.answer({});
    await settle();
    expect(told()).toEqual([["Compacted", "ana"]]);
  });

  test("an answer that never came is not called a failure", async () => {
    host("0.10.1");
    void compactSession(KEY);
    await settle();
    vi.advanceTimersByTime(10 * 60_000);
    useToastStore.setState({ toasts: [] });
    asked?.refuse({ code: "timeout", message: "agent.compact timed out", retryable: true });
    await settle();
    expect(told()).toEqual([["No answer from the host", "The session shows what came of it."]]);
  });
});

test("cancelling a compaction that is over by then is no error; one the host can't cancel is", async () => {
  host("0.10.2");
  const over = cancelCompaction(KEY);
  expect(asked).toMatchObject({ method: "agent.compactCancel", params: { agentId: "a" } });
  asked?.refuse({ code: "not_found", message: "omp is not compacting this session any more", retryable: false });
  expect(await over).toBe(true);
  expect(told()).toEqual([]);

  const refused = cancelCompaction(KEY);
  asked?.refuse({ code: "unsupported", message: "Only stopping the agent stops this one", hint: "Restart the agent", retryable: false });
  expect(await refused).toBe(false);
  expect(told()).toEqual([["Couldn't cancel it", "Only stopping the agent stops this one — Restart the agent"]]);
});
