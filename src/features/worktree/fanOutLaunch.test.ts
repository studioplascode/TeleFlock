import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { apiError, core, drafts, useUi } from "@/core";
import type { Agent, BestOf, BestOfParams, HostState, Workspace, WorktreeCreated, WorktreeCreateParams } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { useToastStore } from "@/design";
import { useBoard } from "@/features/board/boardStore";
import { dropLaunch, useLaunches, watchLaunch } from "../workspace/shared/launches";
import { type FanOutSent, launchFanOut, retryFanOut } from "./fanOutLaunch";

const PLACE = "fanOut\u0000h\u0000/repo";
const PROMPT = "fanOut.prompt\u0000h\u0000/repo";
const DISPATCH = "dispatch.draft\u0000h";

/** What reached the host, and how it answers: a variant's key in `refuse` gets that error once. */
let created: string[];
let compared: string[][];
let refuse: Record<string, unknown>;

const keyOf = (branch: string) => branch.split("/").at(-1)!;

/** The variant's worktree and agent, as the host's board shows them. */
function onBoard(key: string): void {
  coreStore.setState((s) => {
    const { state } = s.hosts.h!;
    const ws = { id: `w-${key}`, cwd: `/wt/${key}`, tabs: [], worktree: { branch: `fanout/dark-mode/${key}`, path: `/wt/${key}` } } as unknown as Workspace;
    const agent = { id: `a-${key}`, name: `dark-mode-${key}`, paneId: `p-${key}`, workspaceId: ws.id } as Agent;
    return { hosts: { ...s.hosts, h: { rev: 1, state: { ...state, workspaces: [...state.workspaces, ws], agents: [...state.agents, agent] } } } };
  });
}

function create(p: WorktreeCreateParams): WorktreeCreated {
  const key = keyOf(p.branch);
  created.push(key);
  const error = refuse[key];
  delete refuse[key];
  if (error) throw error;
  onBoard(key);
  return { workspaceId: `w-${key}`, path: `/wt/${key}`, branch: p.branch, agent: { agentId: `a-${key}`, paneId: `p-${key}`, workspaceId: `w-${key}` } };
}

function compare(p: BestOfParams): BestOf {
  compared.push(p.variants.map((v) => v.key));
  return { id: "bo-1", cwd: p.cwd, slug: p.slug, task: p.task, variants: p.variants, status: "waiting", done: 0, createdAt: 1 };
}

function start(over: Partial<FanOutSent> = {}): void {
  launchFanOut(
    { hostId: "h", place: PLACE, n: 0, dialog: { kind: "fanOut", hostId: "h", cwd: "/repo" }, drafts: [PROMPT] },
    {
      repo: { path: "/repo" },
      slug: "dark-mode",
      task: "Add dark mode",
      picked: "",
      trust: false,
      rows: ["opus", "luna", "kimi"].map((key) => ({
        key,
        phase: "queued",
        params: { cwd: "/repo", branch: `fanout/dark-mode/${key}`, existing: false, trust: false, agent: { kind: "omp", name: `dark-mode-${key}`, plan: false } },
      })),
      best: null,
      known: new Set(),
      ...over,
    },
  );
}

async function moment(ms = 1_000): Promise<void> {
  for (let spent = 0; spent < ms; spent += 100) {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    vi.advanceTimersByTime(100);
  }
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const toasts = () => useToastStore.getState().toasts.filter((t) => t.open);
const now = () => useLaunches.getState().launches[PLACE] as unknown as { phase: string; form: FanOutSent } | undefined;
const phases = () => now()?.form.rows.map((r) => r.phase);

const g = globalThis as { window?: unknown };
const realWindow = g.window;
const realHost = core.host;
let kept: Pick<CoreState, "hosts" | "status">;
beforeEach(() => {
  vi.useFakeTimers();
  created = [];
  compared = [];
  refuse = {};
  const s = coreStore.getState();
  kept = { hosts: s.hosts, status: s.status };
  coreStore.setState({
    status: { ...s.status, h: { phase: "online", since: 0, attempt: 0 } },
    hosts: { ...s.hosts, h: { rev: 1, state: { info: {}, agents: [], workspaces: [] } as unknown as HostState } },
  });
  core.host = (() => ({
    call: async (method: string, params: unknown) => (method === "worktree.create" ? create(params as WorktreeCreateParams) : compare(params as BestOfParams)),
  })) as unknown as typeof core.host;
  drafts.set(PROMPT, "Add dark mode");
  g.window = { location: { hash: "#/board" } };
});
afterEach(() => {
  for (const slot of Object.keys(useLaunches.getState().launches)) dropLaunch(slot);
  vi.advanceTimersByTime(20 * 60_000);
  vi.useRealTimers();
  core.host = realHost;
  coreStore.setState(kept);
  useToastStore.setState({ toasts: [] });
  useUi.setState({ dialog: null });
  useBoard.getState().setQ("");
  drafts.clear(PROMPT);
  drafts.clear(DISPATCH);
  if (realWindow === undefined) delete g.window;
  else g.window = realWindow;
});

describe("a fan-out whose dialog was left", () => {
  test("goes on; the toast opens the board on its agents, and its text is gone", async () => {
    start();
    watchLaunch(PLACE)();
    await moment();
    expect(created).toEqual(["opus", "luna", "kimi"]);
    expect(toasts()).toMatchObject([{ title: "All 3 agents of dark-mode are running", action: { label: "Open the board" } }]);
    expect(drafts.get(PROMPT)).toBe("");
    toasts()[0]!.action!.onClick();
    expect(useBoard.getState().q).toBe("dark-mode");
    expect((g.window as Window).location.hash).toBe("#/board");
  });

  test("with one failed: says so with the reason, and Retry starts only that one", async () => {
    refuse.luna = apiError("git_error", "fatal: could not create work tree dir");
    drafts.set(DISPATCH, "Add dark mode");
    start({ handoff: { draftKey: DISPATCH, text: "Add dark mode" } });
    watchLaunch(PLACE)();
    await moment();
    expect(toasts()).toMatchObject([{ title: "1 of 3 agents of dark-mode didn't start", description: "could not create work tree dir", status: "error" }]);
    // The task is out with the two that run, so Dispatch no longer holds it; the fan-out does until all run.
    expect([drafts.get(DISPATCH), drafts.get(PROMPT)]).toEqual(["", "Add dark mode"]);
    toasts()[0]!.action!.onClick();
    expect(useUi.getState().dialog).toEqual({ kind: "fanOut", hostId: "h", cwd: "/repo" });
    expect(phases()).toEqual(["running", "failed", "running"]);

    const leave = watchLaunch(PLACE);
    created = [];
    retryFanOut(PLACE, false);
    retryFanOut(PLACE, false);
    await moment();
    expect(created).toEqual(["luna"]);
    expect(now()?.phase).toBe("started");
    expect(drafts.get(PROMPT)).toBe("");
    leave();
  });

  test("a variant whose answer never came runs once the board shows it, without a second one", async () => {
    refuse.kimi = apiError("timeout", "worktree.create: no response from tf-hostd within 180s");
    start();
    await moment();
    expect(toasts()).toMatchObject([{ title: "No answer from h" }]);
    onBoard("kimi");
    await moment();
    expect(created).toEqual(["opus", "luna", "kimi"]);
    expect(toasts()).toMatchObject([{ title: "All 3 agents of dark-mode are running" }]);
  });
});

describe("the best of", () => {
  const best: FanOutSent["best"] = { judge: { kind: "omp", plan: false }, phase: "waiting", sent: [] };

  test("registers by itself once all run, dialog or not", async () => {
    start({ best });
    await moment();
    expect(compared).toEqual([["opus", "luna", "kimi"]]);
  });

  test("with one failed: waits while the dialog shows it, compares the ones running once it was left, and the retried one joins", async () => {
    refuse.luna = apiError("busy", "no");
    start({ best });
    const leave = watchLaunch(PLACE);
    await moment();
    expect(compared).toEqual([]);
    leave();
    await moment(400);
    expect(compared).toEqual([["opus", "kimi"]]);
    const back = watchLaunch(PLACE);
    retryFanOut(PLACE, false);
    await moment();
    expect(compared).toEqual([
      ["opus", "kimi"],
      ["opus", "luna", "kimi"],
    ]);
    back();
  });
});
