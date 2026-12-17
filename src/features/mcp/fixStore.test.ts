import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { apiError, type AgentView, core } from "@/core";
import type { McpFailure, McpList, McpServer, McpSignIn, SessionMeta, TranscriptItem } from "@/core/gen";
import { type CoreState, emptySession } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { fixActions, serverFacts } from "./fix";
import { ensureList, fixKey, heldRetry, listKey, openServer, recordFix, tellRetry, useMcpFixes } from "./fixStore";

const USER_FILE = "/home/u/.omp/agent/mcp.json";
const failure = (server: string, kind: McpFailure["kind"] = "signedOut"): McpFailure => ({ server, tool: "search_issues", kind, retryable: false, message: "HTTP 401" });

// The sessions, agents and hosts these tests add to the core store go again after each test.
const realHost = core.host;
let kept: Pick<CoreState, "sessions" | "agents" | "hosts">;
beforeEach(() => {
  const s = coreStore.getState();
  kept = { sessions: s.sessions, agents: s.agents, hosts: s.hosts };
  useMcpFixes.setState({ fixes: {}, busy: {}, tests: {}, lists: {} });
});
afterEach(() => {
  coreStore.setState(kept);
  core.host = realHost;
});

/** A loaded session in folder `cwd` whose transcript has failed calls of `server` at `ats` (host time); its omp runs as `pid`. */
function session(key: string, cwd: string, server: string, ats: number[], kind: McpFailure["kind"] = "signedOut", pid = 7): void {
  const rows: TranscriptItem[] = ats.map((at, i) => ({ kind: "tool", id: `t${i}`, at, callId: `c${i}`, tool: `mcp__${server}_search_issues`, title: "", args: {}, status: "error", truncated: false, mcp: failure(server, kind) }));
  const s = coreStore.getState();
  coreStore.setState({
    sessions: { ...s.sessions, [key]: { ...emptySession("live"), itemIds: rows.map((r) => r.id), items: Object.fromEntries(rows.map((r) => [r.id, r])) } },
    agents: { ...s.agents, [key]: { cwd, column: "review", omp: { pid } } as unknown as AgentView },
  });
}

/** A `github` server defined in `path`; `shadowed`: another of its name wins in that folder. */
const github = (origin: McpServer["origin"], path: string, shadowed = false, signedIn = false): McpServer => ({
  name: "github",
  origin,
  path,
  server: { transport: "http", url: "https://api.githubcopilot.com/mcp/", args: [], env: [], headers: [] },
  enabled: true,
  signedIn,
  shadowed,
  status: "needsAuth",
  tools: [],
  extra: [],
});

const listOf = (cwd: string, servers: McpServer[]): McpList => ({ cwd, userPath: USER_FILE, projectPath: `${cwd}/.omp/mcp.json`, servers, check: { running: false }, liveSessions: 1, fileErrors: [] });

/** Folder `cwd` of host `h` lists `servers` (its `mcp.list`, as the cards read it). */
function folder(h: string, cwd: string, servers: McpServer[]): McpList {
  const list = listOf(cwd, servers);
  useMcpFixes.setState((s) => ({ lists: { ...s.lists, [listKey(h, cwd)]: { list, at: Date.now(), loading: false } } }));
  return list;
}

/** Host `h` announces the MCP sign-ins TeleFlock completed on it (`HostInfo.mcpSignIns`, on every device). */
function signIns(h: string, list: McpSignIn[]): void {
  const s = coreStore.getState();
  const host = s.hosts[h] ?? ({ state: { info: {} } } as unknown as CoreState["hosts"][string]);
  coreStore.setState({ hosts: { ...s.hosts, [h]: { ...host, state: { ...host.state, info: { ...host.state.info, mcpSignIns: list } } } } });
}

const target = (h: string, agent: string, cwd: string) => ({ hostId: h, agentId: agent, sessionKey: `${h}::${agent}`, cwd, server: "github" });
const fixed = (h: string, agent: string) => useMcpFixes.getState().fixes[fixKey(`${h}::${agent}`, "github")];

/** A host whose `mcp.list` answers come back as the test releases them; the calls it got. */
function slowHost() {
  const calls: { method: string; params: unknown; answer: (v: unknown) => void; fail: (e: unknown) => void }[] = [];
  // The app's lib target (ES2023) has no `Promise.withResolvers`.
  core.host = (() => ({
    call: (method: string, params: unknown) =>
      new Promise((answer, fail) => {
        calls.push({ method, params, answer, fail });
      }),
  })) as unknown as typeof core.host;
  return calls;
}

describe("a fix reaches the sessions that load the same definition", () => {
  test("two projects with their own github: signing in in one leaves the other's fixes offered", () => {
    session("h1::a", "/repo/a", "github", [10]);
    session("h1::b", "/repo/b", "github", [20]);
    folder("h1", "/repo/a", [github("project", "/repo/a/.omp/mcp.json"), github("user", USER_FILE, true)]);
    const listB = folder("h1", "/repo/b", [github("project", "/repo/b/.omp/mcp.json"), github("user", USER_FILE, true)]);
    recordFix(target("h1", "a", "/repo/a"), "signedIn", 10);
    expect(fixed("h1", "a")).toEqual({ how: "signedIn", through: 10, retried: false, pid: 7 });
    expect(fixed("h1", "b")).toBeUndefined();
    expect(fixActions("signedOut", serverFacts(listB, "github") ?? null, true)).toEqual(["signIn", "open"]);
  });

  test("a fix of the user's github reaches the sessions that load it, not a project that shadows it", () => {
    session("h2::c", "/repo/c", "github", [30]);
    session("h2::d", "/repo/d", "github", [40]);
    session("h2::e", "/repo/e", "github", [50]);
    folder("h2", "/repo/c", [github("project", "/repo/c/.omp/mcp.json"), github("user", USER_FILE, true)]);
    folder("h2", "/repo/d", [github("user", USER_FILE)]);
    folder("h2", "/repo/e", [github("user", USER_FILE)]);
    recordFix(target("h2", "d", "/repo/d"), "connected", 40);
    expect(fixed("h2", "d")).toMatchObject({ how: "connected", through: 40 });
    // Another session of the same definition: up to its own newest failure.
    expect(fixed("h2", "e")).toMatchObject({ how: "connected", through: 50 });
    expect(fixed("h2", "c")).toBeUndefined();
  });

  test("the same user-scope server in two sessions: a sign-in in either fixes both", () => {
    session("h3::f", "/repo/f", "github", [60]);
    session("h3::g", "/repo/g", "github", [70, 75]);
    folder("h3", "/repo/f", [github("user", USER_FILE)]);
    folder("h3", "/repo/g", [github("user", USER_FILE)]);
    recordFix(target("h3", "g", "/repo/g"), "signedIn", 75);
    expect([fixed("h3", "f")?.through, fixed("h3", "g")?.through]).toEqual([60, 75]);
  });

  test("an effective definition the device doesn't know: no propagation; a reload stays the session's own", () => {
    session("h4::i", "/repo/i", "github", [80]);
    session("h4::j", "/repo/j", "github", [90]);
    // j's folder was never listed here.
    folder("h4", "/repo/i", [github("user", USER_FILE)]);
    recordFix(target("h4", "i", "/repo/i"), "signedIn", 80);
    expect([fixed("h4", "i")?.how, fixed("h4", "j")]).toEqual(["signedIn", undefined]);
    // The fixing session's own folder unknown: only it.
    useMcpFixes.setState({ fixes: {}, lists: {} });
    folder("h4", "/repo/j", [github("user", USER_FILE)]);
    recordFix(target("h4", "i", "/repo/i"), "signedIn", 80);
    expect([fixed("h4", "i")?.how, fixed("h4", "j")]).toEqual(["signedIn", undefined]);
    // A reload is the session's own, whatever the lists say.
    useMcpFixes.setState({ fixes: {} });
    folder("h4", "/repo/i", [github("user", USER_FILE)]);
    recordFix(target("h4", "i", "/repo/i"), "reloaded", 80);
    expect([fixed("h4", "i")?.how, fixed("h4", "j")]).toEqual(["reloaded", undefined]);
  });

  test("another fix of what was already fixed keeps 'asked the agent to retry' and the process it was signed in from", () => {
    session("h5::k", "/repo/k", "github", [10]);
    folder("h5", "/repo/k", [github("user", USER_FILE)]);
    recordFix(target("h5", "k", "/repo/k"), "signedIn", 10);
    useMcpFixes.setState((s) => ({ fixes: { ...s.fixes, [fixKey("h5::k", "github")]: { ...s.fixes[fixKey("h5::k", "github")]!, retried: true } } }));
    session("h5::k", "/repo/k", "github", [10], "signedOut", 8);
    recordFix(target("h5", "k", "/repo/k"), "connected", 10);
    expect(fixed("h5", "k")).toEqual({ how: "connected", through: 10, retried: true, pid: 7 });
    // A new failure is a new fix.
    session("h5::k", "/repo/k", "github", [10, 20], "signedOut", 8);
    recordFix(target("h5", "k", "/repo/k"), "connected", 20);
    expect(fixed("h5", "k")).toEqual({ how: "connected", through: 20, retried: false, pid: 8 });
  });
});

describe("the folder's list", () => {
  test("an older answer that comes late never replaces a newer read", async () => {
    const calls = slowHost();
    const first = ensureList("h6", "/repo/x");
    const again = ensureList("h6", "/repo/x", true);
    expect(calls).toHaveLength(2);
    const newer = listOf("/repo/x", [github("user", USER_FILE, false, true)]);
    calls[1]!.answer(newer);
    await again;
    calls[0]!.answer(listOf("/repo/x", [github("user", USER_FILE)]));
    await first;
    expect(useMcpFixes.getState().lists[listKey("h6", "/repo/x")]).toMatchObject({ list: newer, loading: false });
    // Nothing still counts as asking: a fresh list answers the next card without a read.
    await ensureList("h6", "/repo/x");
    expect(calls).toHaveLength(2);
  });

  test("a read that fails keeps the list the cards had, and says why", async () => {
    const calls = slowHost();
    const had = folder("h7", "/repo/y", [github("user", USER_FILE)]);
    const read = ensureList("h7", "/repo/y", true);
    calls[0]!.fail(apiError("busy", "the host is busy"));
    await read;
    expect(useMcpFixes.getState().lists[listKey("h7", "/repo/y")]).toMatchObject({ list: had, error: { code: "busy" }, loading: false });
  });

  test("only a sign-in TeleFlock completed fixes calls made before it, in the sessions that load its definition", async () => {
    session("h8::m", "/repo/m", "github", [10]);
    session("h8::n", "/repo/n", "github", [20], "timeout");
    session("h8::o", "/repo/o", "github", [30, 50]);
    session("h8::p", "/repo/p", "github", [15]);
    folder("h8", "/repo/n", [github("user", USER_FILE)]);
    folder("h8", "/repo/m", [github("user", USER_FILE)]);
    folder("h8", "/repo/o", [github("user", USER_FILE)]);
    folder("h8", "/repo/p", [github("project", "/repo/p/.omp/mcp.json"), github("user", USER_FILE, true)]);
    // A newer list says signed in (someone wrote an `auth` block into the config): that signs nothing in.
    const calls = slowHost();
    const read = ensureList("h8", "/repo/m", true);
    calls[0]!.answer(listOf("/repo/m", [github("user", USER_FILE, false, true)]));
    await read;
    expect(fixed("h8", "m")).toBeUndefined();
    // The host announces a sign-in it completed (the MCP page, another device).
    signIns("h8", [{ name: "github", scope: "user", path: USER_FILE, at: 40 }]);
    expect(fixed("h8", "m")).toMatchObject({ how: "signedIn", through: 10 });
    // A timeout is no sign-in's to fix; a failure after the sign-in is a new one; a project's own github is another definition.
    expect(fixed("h8", "n")).toBeUndefined();
    expect(fixed("h8", "o")).toMatchObject({ how: "signedIn", through: 30 });
    expect(fixed("h8", "p")).toBeUndefined();
    // A session this device loads later gets it as its card reads its folder's list.
    session("h8::q", "/repo/q", "github", [35]);
    folder("h8", "/repo/q", [github("user", USER_FILE)]);
    await ensureList("h8", "/repo/q");
    expect(fixed("h8", "q")).toMatchObject({ how: "signedIn", through: 35 });
  });

  test("Open server reads the folder's list again when the cards come back", async () => {
    const calls = slowHost();
    folder("h9", "/repo/z", [github("user", USER_FILE)]);
    await ensureList("h9", "/repo/z");
    expect(calls).toHaveLength(0);
    const g = globalThis as { window?: unknown };
    const hadWindow = "window" in g;
    const realWindow = g.window;
    g.window = { location: { hash: "" } };
    try {
      openServer(target("h9", "a", "/repo/z"));
    } finally {
      if (hadWindow) g.window = realWindow;
      else delete g.window;
    }
    void ensureList("h9", "/repo/z");
    expect(calls.map((c) => [c.method, c.params])).toEqual([["mcp.list", { cwd: "/repo/z" }]]);
  });
});

test("the retry while the reload waits for the turn goes to tf-hostd with the reload, never as a prompt", async () => {
  session("h10::r", "/repo/r", "github", [10], "unreachable");
  folder("h10", "/repo/r", [github("user", USER_FILE)]);
  recordFix(target("h10", "r", "/repo/r"), "reloadQueued", 10);
  const calls = slowHost();
  const sent = tellRetry(target("h10", "r", "/repo/r"), "retry it", true);
  expect(calls.map((c) => [c.method, c.params])).toEqual([["mcp.reloadSession", { agentId: "r", followUp: "retry it" }]]);
  calls[0]!.answer({ now: false });
  await sent;
  // tf-hostd holds it until the reload ran.
  expect(useMcpFixes.getState().fixes[fixKey("h10::r", "github")]).toMatchObject({ how: "reloadQueued", retried: true, held: "retry it" });
  // The session went idle meanwhile: reloaded and sent at once, nothing held.
  const now = tellRetry(target("h10", "r", "/repo/r"), "retry it", true);
  calls[1]!.answer({ now: true });
  await now;
  expect(useMcpFixes.getState().fixes[fixKey("h10::r", "github")]).toMatchObject({ how: "reloaded", retried: true, held: undefined });
});

test("a retry held for the reload waits in the session's queue, then reached the agent, or is gone", () => {
  session("h11::s", "/repo/s", "github", [10], "unreachable");
  const text = "I reloaded the `github` MCP server in this session. Please retry the `search_issues` call that failed.";
  const entry = () => coreStore.getState().sessions["h11::s"];
  const set = (over: { afterReload?: string[]; rows?: TranscriptItem[] }) => {
    const e = entry()!;
    const rows = over.rows ?? [];
    coreStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        "h11::s": {
          ...e,
          meta: { queue: { steering: [], followUp: [], ...(over.afterReload ? { afterReload: over.afterReload } : {}) } } as unknown as SessionMeta,
          itemIds: [...e.itemIds.filter((id) => !id.startsWith("u")), ...rows.map((r) => r.id)],
          items: { ...e.items, ...Object.fromEntries(rows.map((r) => [r.id, r])) },
        },
      },
    }));
  };
  const user = (id: string, at: number, t: string): TranscriptItem => ({ kind: "user", id, at, text: t, images: [], steering: false, synthetic: false });
  expect(heldRetry(entry(), text, 10)).toBe("none");
  // Listed after the reload in the session's queue (omp's chips flatten line breaks).
  set({ afterReload: [text.replace(" Please", "\nPlease")] });
  expect(heldRetry(entry(), text, 10)).toBe("waiting");
  // It reached the agent: its row, after the failures it retries.
  set({ rows: [user("u1", 20, text)] });
  expect(heldRetry(entry(), text, 10)).toBe("sent");
  // Dropped (Stop, Mark done, a cancel, another message, 15 minutes): neither listed nor in the transcript since.
  set({ rows: [user("u0", 5, text)] });
  expect(heldRetry(entry(), text, 10)).toBe("none");
});
