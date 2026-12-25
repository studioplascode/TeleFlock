import { describe, expect, test } from "bun:test";
import type { Agent, HostState } from "../gen";
import { reduceEvents } from "./reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "./state";

const KEY = "h::a";
const agent = (over: Partial<Agent> = {}) =>
  ({ id: "a", name: "a", kind: "omp", column: "review", archived: false, live: { streaming: false, thinking: false }, omp: { link: "live", fast: false, mode: "normal", thinking: "low" }, ...over }) as unknown as Agent;
const meta = (over = {}) => ({ fast: false, mode: "normal", thinking: "low", todos: [], ...over }) as never;

const run = (s: CoreState, ...events: CoreEvent[]) => reduceEvents(s, events, 0).state;
const patch = (rev: number, value: Agent): CoreEvent => ({ type: "hostPatch", hostId: "h", rev, ops: [{ op: "agent", id: "a", value }] }) as CoreEvent;
const start = () =>
  run(
    initialCoreState("ws"),
    { type: "hostSnapshot", hostId: "h", rev: 1, state: { info: {}, workspaces: [], agents: [agent()], usage: {} } as unknown as HostState },
    { type: "session", hostId: "h", agentId: "a", ev: { k: "reset", snapshot: { agentId: "a", meta: meta(), items: [], hasMore: false } } } as CoreEvent,
  );

describe("what the user just did, over what the host says", () => {
  test("shows at once on the card and in the session, survives other news, and gives way once the host says it", () => {
    let s = run(start(), { type: "$expect", key: KEY, expected: { id: 1, agent: { archived: true, column: "done", omp: { thinking: "high" } }, meta: { thinking: "high" } } });
    expect(s.agents[KEY]).toMatchObject({ column: "done", archived: true, omp: { thinking: "high", link: "live" } });
    expect(s.sessions[KEY]?.meta?.thinking).toBe("high");
    // The host's own words stay readable, and news about something else doesn't undo the change.
    s = run(s, patch(2, agent({ title: "new title" })));
    expect(s.hosts.h?.state.agents[0]?.column).toBe("review");
    expect(s.agents[KEY]).toMatchObject({ column: "done", title: "new title" });
    // The call went through, the host's state lags: still shown. Then it agrees: nothing is laid over any more.
    s = run(s, { type: "$expectMet", key: KEY, id: 1 });
    expect(s.agents[KEY]?.column).toBe("done");
    s = run(s, patch(3, agent({ column: "done", archived: true, omp: { ...agent().omp!, thinking: "high" } })), { type: "session", hostId: "h", agentId: "a", ev: { k: "meta", meta: meta({ thinking: "high" }) } } as CoreEvent);
    expect(s.expected).toEqual({});
    // From here on the host's word counts again.
    s = run(s, patch(4, agent({ column: "running" })));
    expect(s.agents[KEY]?.column).toBe("running");
  });

  test("a refused change goes back, also under a later one that stands", () => {
    let s = run(
      start(),
      { type: "$expect", key: KEY, expected: { id: 1, agent: { archived: true, column: "done" } } },
      { type: "$expect", key: KEY, expected: { id: 2, agent: { omp: { fast: true } } } },
    );
    s = run(s, { type: "$expectOver", key: KEY, id: 1 });
    expect(s.agents[KEY]).toMatchObject({ column: "review", archived: false, omp: { fast: true } });
    s = run(s, { type: "$expectOver", key: KEY, id: 2 });
    expect(s.agents[KEY]).toEqual({ ...agent(), hostId: "h", key: KEY });
    expect(s.expected).toEqual({});
  });

  test("an agent that leaves takes what was expected of it along", () => {
    let s = run(start(), { type: "$expect", key: KEY, expected: { id: 1, agent: { column: "done" } } });
    s = run(s, { type: "hostPatch", hostId: "h", rev: 2, ops: [{ op: "agent", id: "a", value: null }] } as unknown as CoreEvent);
    expect([s.agents[KEY], s.expected]).toEqual([undefined, {}]);
  });
});
