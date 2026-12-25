import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { apiError, drafts, useUi } from "@/core";
import type { Agent, HostState, Started } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { useToastStore } from "@/design";
import { dropLaunch, freeForm, type LaunchSpec, namesTaken, nth, startLaunch, useLaunches, watchLaunch } from "./launches";

const PLACE = "newAgent\u0000h\u0000";
const PROMPT = "newAgent.agent\u0000h\u0000";
const STARTED: Started = { agentId: "a1", paneId: "w1:p2", workspaceId: "w1" };

const agent = (id: string, name: string): Agent => ({ id, name, paneId: `pane-${id}`, workspaceId: "w1" }) as Agent;

/** The host's board as the app has it now. */
function board(...agents: Agent[]): void {
  coreStore.setState((s) => ({ hosts: { ...s.hosts, h: { rev: 1, state: { info: {}, agents, workspaces: [] } as unknown as HostState } } }));
}

/** A New agent launch whose host answers when the test says so; `asked` counts what reached the host. */
function launch(over: Partial<LaunchSpec<{ prompt: string }, Started>> = {}) {
  const host = { asked: 0, answer: (_: Started) => {}, refuse: (_: unknown) => {} };
  const spec: LaunchSpec<{ prompt: string }, Started> = {
    place: PLACE,
    n: 0,
    dialog: { kind: "newAgent", hostId: "h" },
    hostId: "h",
    label: "Starting push",
    what: "push",
    failed: "Couldn't start push",
    names: ["push"],
    form: { prompt: "Fix the login" },
    drafts: [PROMPT],
    run: () => {
      host.asked++;
      // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
      return new Promise((answer, refuse) => {
        host.answer = answer;
        host.refuse = refuse;
      });
    },
    agentOf: (r) => r,
    up: (_, a) => ({ title: `${a?.name} started` }),
    find: (h) => {
      const a = h.agents.find((x) => x.name === "push");
      return a && { agentId: a.id, paneId: a.paneId, workspaceId: a.workspaceId };
    },
    ...over,
  };
  return { host, start: () => startLaunch(spec) };
}

/** Lets answers settle, then the moment pass after which toasts tell. */
async function moment(ms = 400): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  vi.advanceTimersByTime(ms);
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const toasts = () => useToastStore.getState().toasts.filter((t) => t.open);
const phase = (n = 0) => useLaunches.getState().launches[nth(PLACE, n)]?.phase;

const g = globalThis as { window?: unknown };
const realWindow = g.window;
let kept: Pick<CoreState, "hosts" | "status">;
beforeEach(() => {
  vi.useFakeTimers();
  const s = coreStore.getState();
  kept = { hosts: s.hosts, status: s.status };
  coreStore.setState({ status: { ...s.status, h: { phase: "online", since: 0, attempt: 0 } } });
  board();
  drafts.set(PROMPT, "Fix the login");
  g.window = { location: { hash: "#/board" } };
});
afterEach(() => {
  for (const slot of Object.keys(useLaunches.getState().launches)) dropLaunch(slot);
  vi.advanceTimersByTime(20 * 60_000);
  vi.useRealTimers();
  coreStore.setState(kept);
  useToastStore.setState({ toasts: [] });
  useUi.setState({ dialog: null });
  drafts.clear(PROMPT);
  drafts.clear(nth(PROMPT, 1));
  if (realWindow === undefined) delete g.window;
  else g.window = realWindow;
});

describe("a launch whose dialog was left", () => {
  test("says it goes on, then that it is up, with its agent to open; only then the drafts are gone", async () => {
    const { host, start } = launch();
    start();
    const leave = watchLaunch(PLACE);
    await moment();
    // The dialog shows it: no toast beside it.
    expect(toasts()).toEqual([]);
    leave();
    await moment();
    expect(toasts()).toMatchObject([{ title: "Starting push…", action: { label: "Show" } }]);

    // Answered before the board has the agent: not up yet, there is no session to open.
    host.answer(STARTED);
    await moment();
    expect(toasts().map((t) => t.title)).toEqual(["Starting push…"]);
    expect(drafts.get(PROMPT)).toBe("");
    board(agent("a1", "push"));
    await moment();
    expect(toasts()).toMatchObject([{ title: "push started", action: { label: "Open session" } }]);
    toasts()[0]!.action!.onClick();
    expect((g.window as Window).location.hash).toBe("#/agent/h/a1");
    expect(phase()).toBeUndefined();
  });

  test("failed: the reason and hint, the text kept, and the way back into its dialog", async () => {
    const { host, start } = launch();
    start();
    watchLaunch(PLACE)();
    host.refuse(apiError("busy", "the pane never reached its prompt", { hint: "Try again in a moment" }));
    await moment();
    expect(toasts()).toMatchObject([{ title: "Couldn't start push", description: "the pane never reached its prompt — Try again in a moment", status: "error" }]);
    expect(drafts.get(PROMPT)).toBe("Fix the login");
    toasts()[0]!.action!.onClick();
    expect(useUi.getState().dialog).toEqual({ kind: "newAgent", hostId: "h" });
    // The dialog reads what it was sent with from here.
    expect(useLaunches.getState().launches[PLACE]).toMatchObject({ phase: "failed", form: { prompt: "Fix the login" } });
  });

  test("a failure read in its dialog isn't told again once that is closed", async () => {
    const { host, start } = launch();
    start();
    const leave = watchLaunch(PLACE);
    host.refuse(apiError("busy", "no"));
    await moment(5_000);
    leave();
    await moment();
    expect(toasts()).toEqual([]);
    expect(phase()).toBeUndefined();
    expect(drafts.get(PROMPT)).toBe("Fix the login");
  });

  test("text typed over since it was sent is kept when it works", async () => {
    const { host, start } = launch();
    start();
    drafts.set(PROMPT, "Another task");
    host.answer(STARTED);
    await moment();
    expect(drafts.get(PROMPT)).toBe("Another task");
  });
});

describe("nothing starts twice", () => {
  test("a form on its way can't be sent again, and the next one there is another form", async () => {
    const { host, start } = launch();
    start();
    start();
    expect(host.asked).toBe(1);
    // Its own text isn't offered again: a blank form, or one with other text in it.
    expect(freeForm(PLACE, (n) => drafts.get(nth(PROMPT, n)) !== "")).toBe(1);
    // Its name is taken for the other form until it failed.
    expect(namesTaken("h", nth(PLACE, 1))).toEqual(["push"]);
    host.refuse(apiError("busy", "no"));
    await moment();
    expect(freeForm(PLACE, (n) => drafts.get(nth(PROMPT, n)) !== "")).toBe(0);
    expect(namesTaken("h", nth(PLACE, 1))).toEqual([]);
    start();
    expect(host.asked).toBe(2);
  });

  test("an answer that never came: looked for on the board, and up once it is there", async () => {
    const { host, start } = launch();
    start();
    host.refuse(apiError("timeout", "agent.start: no response from tf-hostd within 180s"));
    await moment();
    expect(toasts()).toMatchObject([{ title: "No answer from h", description: "Look on the board before you try again: push may have come up there all the same." }]);
    expect(drafts.get(PROMPT)).toBe("Fix the login");
    board(agent("a7", "push"));
    await moment();
    expect(toasts()).toMatchObject([{ title: "push started", action: { label: "Open session" } }]);
    expect(drafts.get(PROMPT)).toBe("");
  });

  test("a retry the host refuses because the first try came up after all is up", async () => {
    const { host, start } = launch();
    start();
    host.refuse(apiError("timeout", "no response"));
    await moment();
    start();
    board(agent("a7", "push"));
    host.refuse(apiError("herdr_error", "agent name push is already used"));
    await moment();
    expect(host.asked).toBe(2);
    expect(toasts().map((t) => t.title)).toEqual(["push started"]);
  });

  test("a host that was offline when asked never got it: it says so, and looks for nothing", async () => {
    coreStore.setState((s) => ({ status: { ...s.status, h: { phase: "reconnecting", since: 0, attempt: 1 } } }));
    const { host, start } = launch();
    start();
    host.refuse(apiError("not_connected", "h is not connected (reconnecting)"));
    await moment();
    expect(toasts()).toMatchObject([{ title: "Couldn't start push", description: "h is not connected (reconnecting)" }]);
    board(agent("a7", "push"));
    await moment();
    expect(phase()).toBe("failed");
  });
});
