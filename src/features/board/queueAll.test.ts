import { describe, expect, test } from "bun:test";
import type { AgentView, CoreState } from "@/core";
import type { ApiError, Capabilities, ConnPhase, HerdrHealth } from "@/core/gen";
import { answeredBy, type QueueSends, queueBlock, queueSummary, runningKeys, sendingTo, settleSend, stillOut } from "./queueAll";

function agent(id: string, over: Partial<AgentView> = {}): AgentView {
  const hostId = over.hostId ?? "forge";
  return {
    id,
    hostId,
    key: `${hostId}::${id}`,
    name: id,
    kind: "omp",
    paneId: "p",
    tabId: "t",
    workspaceId: "w",
    state: "working",
    stateSince: 0,
    column: "running",
    archived: false,
    turns: 3,
    title: `${id} task`,
    repo: "teleflock",
    live: { streaming: true, thinking: false },
    omp: { link: "live", bridge: true, fast: false, mode: "normal", queue: { steering: [], followUp: [] } },
    ...over,
  } as unknown as AgentView;
}

const CAPS_OFF = { prompt: false, steer: false, followUp: false } as Capabilities;

function state(agents: AgentView[], opts: { phase?: Record<string, ConnPhase>; herdr?: Record<string, HerdrHealth>; caps?: Record<string, Capabilities> } = {}): CoreState {
  const ids = ["forge", "studio"];
  return {
    profiles: ids.map((id) => ({ id, name: id === "studio" ? "studio-pc" : id })),
    status: Object.fromEntries(ids.map((id) => [id, { phase: opts.phase?.[id] ?? "online" }])),
    hosts: Object.fromEntries(ids.map((id) => [id, { state: { info: { herdrHealth: opts.herdr?.[id] } } }])),
    agents: Object.fromEntries(agents.map((a) => [a.key, a])),
    sessions: Object.fromEntries(Object.entries(opts.caps ?? {}).map(([key, caps]) => [key, { meta: { caps } }])),
  } as unknown as CoreState;
}

describe("who the message goes to", () => {
  test("the running agents of the board's host and repo filters, longest running first", () => {
    const s = state([
      agent("kanban", { stateSince: 300 }),
      agent("pool", { stateSince: 100, repo: "api-gateway" }),
      agent("hero", { column: "review", state: "done" }),
      agent("render", { hostId: "studio", stateSince: 200 }),
    ]);
    expect(runningKeys(s, { hostId: "all", repo: null })).toEqual(["forge::pool", "studio::render", "forge::kanban"]);
    expect(runningKeys(s, { hostId: "forge", repo: null })).toEqual(["forge::pool", "forge::kanban"]);
    expect(runningKeys(s, { hostId: "all", repo: "teleflock" })).toEqual(["studio::render", "forge::kanban"]);
  });
});

describe("why an agent can't take it", () => {
  test("an omp agent linked live takes it; other kinds and links say why", () => {
    const s = state([
      agent("kanban"),
      agent("copy", { kind: "claude", omp: undefined }),
      agent("flaky", { omp: { ...agent("x").omp, link: "notShared" } as AgentView["omp"] }),
      agent("watch", { omp: { ...agent("x").omp, link: "notShared", linkReason: "viewOnly" } as AgentView["omp"] }),
      agent("fresh", { omp: { ...agent("x").omp, link: "connecting" } as AgentView["omp"] }),
    ]);
    expect(queueBlock(s, "forge::kanban")).toBeNull();
    expect(queueBlock(s, "forge::copy")).toBe("claude agent: only its terminal takes input");
    expect(queueBlock(s, "forge::flaky")).toBe("Not connected to TeleFlock: Connect it first");
    expect(queueBlock(s, "forge::watch")).toBe("Shared read-only: Connect it again with control");
    expect(queueBlock(s, "forge::fresh")).toBe("Connecting to its session…");
  });

  test("an open session's capabilities tell a read-only link", () => {
    const s = state([agent("deps"), agent("pool")], { caps: { "forge::deps": CAPS_OFF, "forge::pool": { ...CAPS_OFF, followUp: true } } });
    expect(queueBlock(s, "forge::deps")).toBe("This session can't take messages right now");
    expect(queueBlock(s, "forge::pool")).toBeNull();
  });

  test("a host that isn't online, or whose herdr isn't up, comes first", () => {
    const down = { state: "down", since: 0 } as unknown as HerdrHealth;
    const s = state([agent("render", { hostId: "studio" }), agent("kanban"), agent("copy", { kind: "claude" })], { phase: { studio: "offline" }, herdr: { forge: down, studio: down } });
    expect(queueBlock(s, "studio::render")).toBe("studio-pc is offline");
    expect(queueBlock(s, "forge::kanban")).toBe("herdr isn't running on forge");
    expect(queueBlock(s, "forge::copy")).toBe("herdr isn't running on forge");
  });

  test("an agent whose turn ended meanwhile still takes it; one asking, closed or gone doesn't", () => {
    const s = state([
      agent("hero", { column: "review", state: "done" }),
      agent("push", { column: "needs", state: "blocked" }),
      agent("docs", { column: "done", state: "idle", parked: { at: 0, sessionFile: "/s.jsonl" } as AgentView["parked"] }),
    ]);
    expect(queueBlock(s, "forge::hero")).toBeNull();
    expect(queueBlock(s, "forge::push")).toBe("Answer its question first");
    expect(queueBlock(s, "forge::docs")).toBe("Closed: a message would resume it");
    expect(queueBlock(s, "forge::gone")).toBe("The agent isn't on the board any more");
  });
});

describe("the toast after Send", () => {
  const ok = (name: string) => ({ key: `forge::${name}`, name });
  const failed = (name: string) => ({ key: `forge::${name}`, name, error: "the agent is waiting for an answer" });

  test("counts what went through and keeps who failed", () => {
    expect(queueSummary(["a", "b", "c", "d", "e"].map(ok), "followUp")).toEqual({ title: "Queued for 5 agents", failed: [] });
    expect(queueSummary([ok("kanban")], "followUp").title).toBe("Queued for kanban");
    const partial = queueSummary([ok("a"), failed("b"), ok("c"), failed("d"), ok("e")], "followUp");
    expect(partial.title).toBe("Queued for 3 of 5 agents");
    expect(partial.failed.map((r) => r.name)).toEqual(["b", "d"]);
    expect(queueSummary([failed("a"), failed("b")], "followUp").title).toBe("Couldn't queue the message");
  });

  test("Steer now sends rather than queues", () => {
    expect(queueSummary([ok("a"), ok("b")], "auto").title).toBe("Sent to 2 agents");
    expect(queueSummary([failed("a")], "auto").title).toBe("Couldn't send the message");
  });
});

describe("sends answered one by one", () => {
  const TEXT = "Run the tests";
  const REFUSED = { code: "conflict", message: "the agent is waiting for an answer", hint: "Answer it first", retryable: false };
  const NO_ANSWER = { code: "timeout", message: "no response within 30s", retryable: true };
  let n = 0;
  const newId = () => `send-${++n}`;
  const out = (sends: QueueSends, keys: string[], text = TEXT) => sendingTo(sends, keys, text, "followUp", newId);
  const answer = (sends: QueueSends, key: string, failed?: ApiError) => answeredBy(sends, key, sends[key]?.id ?? "", failed);
  const states = (sends: QueueSends) => Object.fromEntries(Object.entries(sends).map(([k, s]) => [k, s.state]));

  test("each agent's result shows as it comes, whatever the others take", () => {
    let sends = out({}, ["kanban", "pool", "render"]);
    sends = answer(sends, "pool");
    expect(states(sends)).toEqual({ kanban: "sending", pool: "sent", render: "sending" });
    sends = answer(sends, "kanban", REFUSED);
    expect(states(sends)).toEqual({ kanban: "failed", pool: "sent", render: "sending" });
    expect(sends.kanban?.error).toBe("the agent is waiting for an answer — Answer it first");
  });

  test("a host that never answered is asked again under the same id, so the agent gets the message once", () => {
    const first = answer(out({}, ["kanban"]), "kanban", NO_ANSWER);
    expect(out(first, ["kanban"]).kanban?.id).toBe(first.kanban?.id ?? "");
    // another text is another message
    expect(out(first, ["kanban"], "Run the linter").kanban?.id).not.toBe(first.kanban?.id);
    // refused: it surely didn't get it
    const refused = answer(out({}, ["kanban"]), "kanban", REFUSED);
    expect(out(refused, ["kanban"]).kanban?.id).not.toBe(refused.kanban?.id);
  });

  test("a late answer to an earlier message leaves the later one's row alone", () => {
    const first = answer(out({}, ["kanban"]), "kanban", NO_ANSWER);
    const second = out(first, ["kanban"], "Run the linter");
    expect(answeredBy(second, "kanban", first.kanban?.id ?? "")).toBe(second);
  });

  test("a dialog opened again goes on showing what is still out, and only that", () => {
    const sends = answer(answer(out({}, ["kanban", "pool", "render"]), "kanban"), "pool", REFUSED);
    expect(Object.keys(stillOut(sends))).toEqual(["render"]);
  });

  test("the box still holds what was sent: an agent that has it is unticked, and the dialog closes once all have it", () => {
    const sent = { gen: 1, draft: `${TEXT}\n` };
    let sends = answer(out({}, ["kanban", "pool"]), "kanban");
    expect(settleSend(sent, { ...sent, sends })).toBe("untick");
    sends = answer(sends, "pool", REFUSED);
    expect(settleSend(sent, { ...sent, sends })).toBe("untick");
    sends = answer(out(sends, ["pool"]), "pool");
    expect(settleSend(sent, { ...sent, sends })).toBe("close");
  });

  test("text edited meanwhile stays, with its picks; so does a dialog closed and opened again", () => {
    const sent = { gen: 1, draft: TEXT };
    const sends = answer(out({}, ["kanban"]), "kanban");
    expect(settleSend(sent, { gen: 1, draft: `${TEXT}, then commit`, sends })).toBe("leave");
    expect(settleSend(sent, { gen: 2, draft: TEXT, sends })).toBe("leave");
  });
});
