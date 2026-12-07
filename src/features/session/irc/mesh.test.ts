import { describe, expect, test } from "bun:test";
import type { AgentChatLog, MeshInstance, MeshMessage } from "@/core/gen";
import { agentNamer, mergeChatPage, receiptText, roleText } from "./chat";
import { failureText, focusThread, meshDelivery, meshGraph, meshStateText, meshThreads, parseMeshAddress, type PeerAgent, threadKey, threadUnread, whoIs } from "./mesh";

const agents: PeerAgent[] = [
  { key: "forge::pool", id: "pool", name: "pool", title: "Tune the connection pool", cwd: "/home/demo/code/api", omp: { pid: 43100, sessionId: "S-POOL" } },
  { key: "forge::limits", id: "limits", name: "limits", title: "Per-tenant rate limits", omp: { pid: 41980, sessionId: "S-LIMITS" } },
];

function msg(id: string, from: string, to: string, at: number, outcome = "received", error?: string): MeshMessage {
  return { id, from: { instance: from, agent: "Main" }, to: { instance: to, agent: "Main" }, text: `${id} text`, at, progress: false, wakeRelay: false, receipt: { to: "x", outcome, ...(error ? { error } : {}) }, rev: 1 };
}

describe("addresses of other omp instances", () => {
  test("pids and pid/subagent, as omp writes them; anything else is not one", () => {
    expect(parseMeshAddress("5894")).toEqual({ pid: 5894 });
    expect(parseMeshAddress("5894/Main")).toEqual({ pid: 5894 });
    expect(parseMeshAddress("5894/Scout.Sub")).toEqual({ pid: 5894, agent: "Scout.Sub" });
    for (const not of ["Main", "user", "all", "0", "05894", "5894/", "/Scout", "5894/a/b", "12345678901", "PoolBench.Sweep"]) expect(parseMeshAddress(not)).toBeUndefined();
  });

  test("who an address is: the host's agent first (by the peer table's agent, its session, its live pid), else omp's titles, else the pid", () => {
    // The peer table names the agent.
    expect(whoIs("43100", { peers: [{ address: "43100", pid: 43100, agentId: "pool" }], agents })).toMatchObject({ name: "pool", agentKey: "forge::pool", cwd: "/home/demo/code/api" });
    // A pid reused since: the session decides, not the pid.
    expect(whoIs("43100", { peers: [{ address: "43100", pid: 43100, sessionId: "S-LIMITS" }], agents })).toMatchObject({ name: "limits", agentKey: "forge::limits" });
    // No table (a phone's transcript): the live pid.
    expect(whoIs("41980/Scout", { agents })).toMatchObject({ name: "limits", agent: "Scout", agentKey: "forge::limits" });
    // Not a TeleFlock agent: omp's title, from the table, the mesh view or the row's label.
    expect(whoIs("51234", { peers: [{ address: "51234", pid: 51234, title: "Release checklist" }], agents })).toMatchObject({ name: "Release checklist", agentKey: undefined });
    const inst: MeshInstance = { key: "S-REL", pid: 51234, sessionId: "S-REL", title: "Release checklist", mesh: "joined" };
    expect(whoIs("51234", { agents, instances: [inst] })).toMatchObject({ name: "Release checklist", instance: "S-REL" });
    expect(whoIs("51234", { agents }, "Release checklist")?.name).toBe("Release checklist");
    expect(whoIs("51234", { agents }, "51234")?.name).toBe("omp 51234");
    expect(whoIs("Main", { agents })).toBeUndefined();
  });

  test("the board names them by who they are and marks them as agents on this host", () => {
    const peerOf = (address: string) => whoIs(address, { agents });
    const of = agentNamer([], "limits", peerOf);
    expect(of("43100")).toMatchObject({ kind: "peer", label: "pool", under: [] });
    expect(roleText(of("43100"))).toBe("agent on this host");
    expect(of("43100/Bench")).toMatchObject({ kind: "peer", label: "Bench", under: ["pool"] });
    expect(roleText(of("43100/Bench"))).toBe("subagent of pool · agent on this host");
    expect(agentNamer([], "limits")("99")).toMatchObject({ kind: "peer", label: "omp 99" });
    expect(of("Main")).toMatchObject({ kind: "main", label: "limits" });
  });

  test("a page's peer table is kept until a page names another", () => {
    const page = (over: Partial<AgentChatLog>): AgentChatLog => ({ epoch: "e", rev: 1, messages: [], reset: false, truncated: false, live: true, ...over });
    const first = mergeChatPage(undefined, page({ reset: true, peers: [{ address: "43100", pid: 43100, agentId: "pool" }] }));
    expect(first.peers).toHaveLength(1);
    expect(mergeChatPage(first, page({}))).toBe(first);
    const moved = mergeChatPage(first, page({ peers: [{ address: "43100", pid: 43100, agentId: "pool" }, { address: "51234", pid: 51234 }] }));
    expect(moved.peers.map((p) => p.address)).toEqual(["43100", "51234"]);
    expect(mergeChatPage(first, page({ reset: true, epoch: "e2" })).peers).toEqual([]);
  });
});

describe("delivery in words", () => {
  test("omp's mesh errors read as what happened", () => {
    const budget = failureText("Refused: instance 41980 accepts at most 20 messages per 10 minutes from one peer until its user types.");
    expect(budget.label).toBe("refused: 20 messages per 10 min used up");
    expect(budget.tip).toContain("until someone types in it");
    expect(failureText("No live omp instance with pid 5894.")).toMatchObject({ label: "not delivered: no such instance", tip: "No omp instance with pid 5894 runs on this host any more." });
    expect(failureText("Not connected to the agent mesh.").label).toBe("not delivered: not in the agent mesh");
    expect(failureText("Delivery unconfirmed (timed out).").label).toBe("unconfirmed: no answer");
    expect(failureText("Failed: Sweep is not running.")).toEqual({ label: "not delivered: Failed: Sweep is not running.", tip: "Failed: Sweep is not running." });
    expect(failureText(undefined)).toEqual({ label: "not delivered" });
    expect(receiptText({ to: "41980", outcome: "failed", error: "Refused: instance 41980 accepts at most 20 messages per 10 minutes from one peer until its user types." })).toBe("refused: 20 messages per 10 min used up");
  });

  test("a queued message says what it waits for", () => {
    expect(meshDelivery({ to: "43100", outcome: "injected" }, "pool")).toMatchObject({ tone: "queued", label: "queued: waits until pool finishes its current step" });
    expect(meshDelivery({ to: "43100", outcome: "received" }, "pool")).toMatchObject({ tone: "done", label: "delivered" });
    expect(meshDelivery({ to: "43100", outcome: "pending" }, "pool").tone).toBe("sending");
    expect(meshDelivery({ to: "43100", outcome: "failed", error: "No live omp instance with pid 43100." }, "pool")).toMatchObject({ tone: "failed", label: "not delivered: no such instance" });
  });

  test("an instance out of the mesh says why", () => {
    expect(meshStateText({ mesh: "joined" })).toEqual({ label: "in the mesh" });
    expect(meshStateText({ mesh: "off" }).why).toContain("task.crossInstance");
    expect(meshStateText({ mesh: "unavailable", meshNote: "Not connected to the agent mesh." })).toEqual({ label: "not in the mesh", why: "Not connected to the agent mesh." });
    expect(meshStateText({ mesh: "unsupported" }).why).toBe("omp before 19.3 has no agent mesh.");
  });
});

describe("the host's view", () => {
  const messages = [msg("x1", "A", "B", 100), msg("x2", "B", "A", 200, "injected"), msg("x3", "C", "A", 150), msg("x4", "A", "B", 400, "failed", "Refused")];

  test("one conversation per pair, either way, the newest first; unread after the mark", () => {
    const threads = meshThreads(messages);
    expect(threads.map((t) => [t.a, t.b, t.messages.map((m) => m.id)])).toEqual([
      ["A", "B", ["x1", "x2", "x4"]],
      ["A", "C", ["x3"]],
    ]);
    expect(threads[0]?.key).toBe(threadKey("B", "A"));
    expect(threadUnread(threads[0] as (typeof threads)[number], 150)).toBe(2);
  });

  test("opening on a session's conversation with an instance", () => {
    const threads = meshThreads(messages);
    const instances: MeshInstance[] = [
      { key: "A", pid: 1, agentId: "a", mesh: "joined" },
      { key: "B", pid: 2, mesh: "joined" },
      { key: "C", pid: 3, agentId: "c", mesh: "joined" },
    ];
    expect(focusThread({ pid: 3, withAgent: "a" }, threads, instances)).toBe(threadKey("A", "C"));
    expect(focusThread({ pid: 2 }, threads, instances)).toBe(threadKey("A", "B"));
    expect(focusThread({ withAgent: "c" }, threads, instances)).toBe(threadKey("A", "C"));
    expect(focusThread({ thread: threadKey("A", "C") }, threads, instances)).toBe(threadKey("A", "C"));
    expect(focusThread({ pid: 9 }, threads, instances)).toBeUndefined();
  });

  test("the graph: an arrow per direction with its count, the busiest instance first", () => {
    const { nodes, edges } = meshGraph({ messages });
    expect(nodes.map((n) => [n.key, n.sent, n.got])).toEqual([
      ["A", 2, 2],
      ["B", 1, 2],
      ["C", 1, 0],
    ]);
    expect(edges.find((e) => e.from === "A" && e.to === "B")).toMatchObject({ count: 2, failed: 1, last: 400 });
    expect(edges.find((e) => e.from === "B" && e.to === "A")).toMatchObject({ count: 1, failed: 0 });
    expect(edges).toHaveLength(3);
  });
});
