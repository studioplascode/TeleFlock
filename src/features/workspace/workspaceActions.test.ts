import { describe, expect, test } from "bun:test";
import type { AgentView, HostEntry } from "@/core";
import { coreStore } from "@/core/store/store";
import type { CloseParams, CloseResult, Workspace } from "@/core/gen";
import { type CloseDeps, type CloseTarget, cardsLeaveSentence, cardsLeaving, closeConfirmText, repoActions, rowActions, runClose } from "./workspaceActions";

const CHECKOUT = "/home/demo/.herdr/worktrees/teleflock/fix-reconnect";

function card(id: string, over: Partial<AgentView> = {}, hostId = "h"): AgentView {
  return {
    id,
    hostId,
    key: `${hostId}::${id}`,
    name: id,
    kind: "omp",
    paneId: "",
    tabId: "",
    workspaceId: "",
    state: "idle",
    stateSince: 0,
    column: "done",
    archived: true,
    turns: 1,
    title: id,
    live: { streaming: false, thinking: false },
    parked: { at: 0, sessionFile: `/s/${id}.jsonl` },
    ...over,
  } as unknown as AgentView;
}

/** The board shows `agents`, host `h` runs tf-hostd `version` (undefined: not known yet). */
function withBoard<T>(version: string | undefined, agents: AgentView[], run: () => T): T {
  const before = coreStore.getState();
  const host = { rev: 1, state: { info: version === undefined ? {} : { hostdVersion: version }, agents: [], workspaces: [] } } as unknown as HostEntry;
  coreStore.setState({ hosts: { ...before.hosts, h: host }, agents: Object.fromEntries(agents.map((a) => [a.key, a])) });
  try {
    return run();
  } finally {
    coreStore.setState({ hosts: before.hosts, agents: before.agents });
  }
}

/** A host answering `answers` in turn (an Error rejects), recording calls; the user says `yes` to a confirm. */
function closeRig(answers: (CloseResult | Error)[], yes = true) {
  const log: string[] = [];
  const deps: CloseDeps = {
    call: async (method: string, params: CloseParams) => {
      log.push(`${method} ${params.id}${params.stop ? " stop" : ""}`);
      const a = answers.shift();
      if (!a || a instanceof Error) throw a ?? new Error("no answer");
      return a;
    },
    confirm: async (o) => {
      log.push(`confirm: ${o.title} / ${o.body} [${o.confirmLabel}]`);
      return yes;
    },
    closed: (title, description) => void log.push(`toast: ${title}${description ? ` (${description})` : ""}`),
    failed: (title, e) => void log.push(`failed: ${title}: ${e instanceof Error ? e.message : String(e)}`),
    legacy: async () => {
      log.push("legacy");
      return true;
    },
  };
  return { deps, log };
}

const apiErr = (code: string, message: string) => Object.assign(new Error(message), { code, message });
const BASH: CloseTarget = { kind: "pane", id: "w1:p1", name: "bash" };

describe("one Close", () => {
  test("an idle shell closes at once, no confirm", async () => {
    const { deps, log } = closeRig([{ outcome: "closed" }]);
    expect(await runClose(BASH, deps)).toBe(true);
    expect(log).toEqual(["pane.closeOrAsk w1:p1", "toast: Closed bash"]);
  });

  test("main · bash: the host closes the main checkout alone; the app says its worktrees stay", async () => {
    const { deps, log } = closeRig([{ outcome: "closed" }]);
    await runClose({ kind: "workspace", id: "w1", name: "ordista", worktrees: 2 }, deps);
    expect(log).toEqual(["workspace.closeOrAsk w1", "toast: Closed ordista (Its worktrees stay open.)"]);
  });

  test("a running command: one plain confirm naming it, then stop and close", async () => {
    const { deps, log } = closeRig([{ outcome: "confirm", running: ["npm run dev"] }, { outcome: "closed" }]);
    expect(await runClose(BASH, deps)).toBe(true);
    expect(log).toEqual(["pane.closeOrAsk w1:p1", "confirm: npm run dev is running here / Stop it and close bash? [Stop and close]", "pane.closeOrAsk w1:p1 stop", "toast: Closed bash"]);
  });

  test("declining the confirm stops nothing", async () => {
    const { deps, log } = closeRig([{ outcome: "confirm", running: ["vim notes.md"] }], false);
    expect(await runClose(BASH, deps)).toBe(false);
    expect(log.filter((l) => l.startsWith("pane."))).toEqual(["pane.closeOrAsk w1:p1"]);
  });

  test("an agent's pane is refused in plain words, never killed", async () => {
    const { deps, log } = closeRig([apiErr("busy", "fix is working in this pane.")]);
    expect(await runClose(BASH, deps)).toBe(false);
    expect(log).toEqual(["pane.closeOrAsk w1:p1", "failed: Couldn't close bash: fix is working in this pane."]);
  });

  test("a host before 0.10.0 closes the way apps did then", async () => {
    const { deps, log } = closeRig([apiErr("unknown_method", "unknown method `pane.closeOrAsk`")]);
    expect(await runClose(BASH, deps)).toBe(true);
    expect(log).toEqual(["pane.closeOrAsk w1:p1", "legacy"]);
  });

  test("gone already", async () => {
    const { deps, log } = closeRig([{ outcome: "gone" }]);
    expect(await runClose({ kind: "tab", id: "w1:t2", name: "tab dev" }, deps)).toBe(true);
    expect(log).toEqual(["tab.closeOrAsk w1:t2", "toast: Tab dev was closed already"]);
  });

  test("the confirm's words: agents, programs, both, and nothing that can be told", () => {
    const ws: CloseTarget = { kind: "workspace", id: "w1", name: "ordista", worktrees: 1 };
    expect(closeConfirmText(ws, { agents: ["fix-login"] })).toEqual({ title: "fix-login is working here", body: "Stop it and close ordista? Its worktree stays open.", confirmLabel: "Stop and close" });
    expect(closeConfirmText({ kind: "tab", id: "t", name: "tab dev" }, { agents: ["a", "b"], running: ["npm run dev"] }).title).toBe("a and b are working here, and npm run dev is running");
    expect(closeConfirmText(BASH, { running: ["sleep 1000", "npm run dev"] })).toMatchObject({ title: "sleep 1000 and npm run dev are running here", body: "Stop them and close bash?" });
    expect(closeConfirmText(BASH, { unsure: true })).toEqual({ title: "Something may be running in bash", body: "What runs there can't be told on this host. Close bash anyway?", confirmLabel: "Close anyway" });
    expect(closeConfirmText(BASH, { running: ["x".repeat(80)] }).title).toBe(`${"x".repeat(47)}… is running here`);
    // a shell named after the command it runs isn't named twice
    expect(closeConfirmText({ kind: "pane", id: "w1:p2", name: "npm run dev" }, { running: ["npm run dev"] })).toMatchObject({ title: "npm run dev is running here", body: "Stop it and close?" });
  });
});

describe("the sidebar's right-click menus", () => {
  const pane = (id: string) => ({ id, focused: false, agent: "omp" });
  const tree = (tabs: [string, string[]][]): Workspace =>
    ({
      id: "w2",
      label: "fix/reconnect",
      cwd: CHECKOUT,
      order: 1,
      repo: { name: "teleflock", root: "/home/demo/teleflock" },
      worktree: { path: CHECKOUT, branch: "fix/reconnect", isLinked: true },
      tabs: tabs.map(([id, panes]) => ({ id, label: id, panes: panes.map(pane) })),
    }) as unknown as Workspace;
  const ids = (actions: readonly { id: string }[]) => actions.map((a) => a.id);

  const own = ["newAgent", "newShell", "review", "pastSessions", "rename", "removeWorktree", "close"];

  test("a repository's options are on its folder; a worktree's row has its own, none of the folder's or its panes'", () => {
    expect(ids(repoActions("h", { root: "/home/demo/teleflock" }))).toEqual(["newTask", "newWorktree", "newAgent", "newShell", "pastSessions"]);
    expect(ids(rowActions("h", tree([["t1", ["p1", "p2"]]])))).toEqual(own);
  });

  test("tabs have no row, so from two on the worktree's row can name and close each", () => {
    const tabs = ids(rowActions("h", tree([["t1", ["p1"]], ["t2", ["p2"]]]))).filter((id) => !own.includes(id));
    expect(tabs).toEqual(["renameTab:t1", "closeTab:t1", "renameTab:t2", "closeTab:t2"]);
  });

  test("what the pane sharing the row offers is not offered twice", () => {
    expect(ids(rowActions("h", tree([["t1", ["p1"]]]), ["review"]))).toEqual(own.filter((id) => id !== "review"));
  });
});

describe("the cards a removed worktree takes off the board", () => {
  const board = [
    card("gobump", { parked: { at: 0, sessionFile: "/s/g.jsonl", worktree: { path: CHECKOUT, repoRoot: "/home/demo/code/teleflock" } } }),
    // no worktree recorded: its folder is inside the checkout (Linux reports a deleted cwd with a suffix)
    card("inside", { cwd: `${CHECKOUT}/src (deleted)` }),
    card("sibling", { cwd: `${CHECKOUT}-2` }),
    card("moving", { cwd: CHECKOUT, parked: { at: 0, sessionFile: "/s/m.jsonl", moved: { state: "moving", moveId: "mv", to: "b", at: 1 } } }),
    card("moved", { cwd: CHECKOUT, parked: { at: 0, sessionFile: "/s/d.jsonl", moved: { state: "moved", moveId: "mv", to: "b", at: 1 } } }),
    card("ended", { cwd: CHECKOUT, column: "review", archived: false, parked: { at: 0, sessionFile: "/s/e.jsonl", ended: { at: 1, cause: "herdrStopped", reason: "herdr stopped", turn: "idle" } } }),
    card("fixer", { parked: undefined, workspaceId: "w9", column: "review", archived: false, cwd: CHECKOUT }),
    card("elsewhere", { cwd: CHECKOUT }, "other"),
  ];
  const names = (t: { workspaceId?: string; path: string }) => cardsLeaving("h", t).map((a) => a.name);

  test("tf-hostd 0.9.6 drops the parked Done cards that ran in it, and the agents in the workspace that closes", () => {
    withBoard("0.9.6", board, () => {
      expect(names({ path: CHECKOUT })).toEqual(["gobump", "inside", "moved"]);
      expect(names({ workspaceId: "w9", path: CHECKOUT }).sort()).toEqual(["fixer", "gobump", "inside", "moved"]);
    });
    withBoard("1.0.0", board, () => expect(names({ path: CHECKOUT })).toHaveLength(3));
  });

  test("an older tf-hostd, or one whose version is not known yet, keeps every card", () => {
    withBoard("0.9.5", board, () => expect(names({ workspaceId: "w9", path: CHECKOUT })).toEqual([]));
    withBoard(undefined, board, () => expect(names({ workspaceId: "w9", path: CHECKOUT })).toEqual([]));
  });

  test("the confirm names them, and Past sessions only for omp agents", () => {
    expect(cardsLeaveSentence([])).toBeNull();
    expect(cardsLeaveSentence([card("gobump")])).toBe("gobump's card leaves the board; the conversation stays in Past sessions.");
    expect(cardsLeaveSentence([card("gobump"), card("fixer")])).toBe("The cards of gobump and fixer leave the board; their conversations stay in Past sessions.");
    expect(cardsLeaveSentence([card("gobump"), card("cc", { kind: "claude" })])).toBe("The cards of gobump and cc leave the board.");
  });
});
