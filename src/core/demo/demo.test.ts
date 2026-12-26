import { describe, expect, test } from "bun:test";
import type { Answer, AppEvent, BtwHistory, BtwStarted, Column, PrInfo, PrStatusResult, SessionSnapshot, TermEvent } from "../gen";
import { agentKey } from "../keys";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

/** Engine + manual clock + a store fed through the real reducer. */
function rig(opts: { empty?: boolean; long?: number } = {}) {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock, empty: opts.empty, longTranscript: opts.long });
  const events: AppEvent[] = [];
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    events.push(e);
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async <T = unknown>(hostId: string | null, method: string, params: unknown = {}): Promise<T> => {
    const p = hostId === null ? engine.callApp(method, params) : engine.callHost(hostId, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  return { clock, engine, events, call, get state() { return state; } };
}

function columns(state: CoreState, hostId: string): Record<Column, string[]> {
  const out: Record<Column, string[]> = { running: [], needs: [], review: [], done: [] };
  for (const a of Object.values(state.agents)) if (a.hostId === hostId) out[a.column].push(a.id);
  return out;
}

describe("demo engine", () => {
  test("every column is populated within 5 s", () => {
    const r = rig();
    r.clock.advance(5000);
    expect(r.state.status.forge?.phase).toBe("online");
    const c = columns(r.state, "forge");
    for (const col of ["running", "needs", "review", "done"] as Column[]) expect(c[col].length).toBeGreaterThan(0);
    expect(c.needs.sort()).toEqual(["cfg", "expenses", "flags", "limits", "onboard", "push", "revert", "toolissue", "triage"]);
    expect(Object.values(r.state.agents).some((a) => a.kind !== "omp")).toBe(true);
  });

  test("every lane stays populated as time passes (living board)", () => {
    const r = rig();
    for (let minute = 1; minute <= 12; minute++) {
      r.clock.advance(60_000);
      const c = columns(r.state, "forge");
      expect(c.running.length).toBeGreaterThan(0);
      expect(c.review.length + c.done.length).toBeGreaterThan(0);
    }
    // Within 12 minutes at least one agent finished (notification) and a new question appeared.
    const notes = r.events.filter((e) => e.type === "notify").map((e) => (e.type === "notify" ? e.notification.kind : ""));
    expect(notes).toContain("finished");
    expect(notes).toContain("needs");
  }, 30_000);

  test("an agent presenting a document live posts a presented notification that opens it", async () => {
    const r = rig();
    for (let minute = 1; minute <= 3; minute++) r.clock.advance(60_000);
    const notes = r.events.flatMap((e) => (e.type === "notify" && e.notification.kind === "presented" ? [e.notification] : []));
    expect(notes[0]).toMatchObject({ agentId: "kanban", body: "Markdown", actions: [{ id: "open:presented/board-test-report-v1.md", label: "View" }] });
    expect(notes[0]?.title.endsWith("presented Board test report")).toBe(true);
    // The document it opens is in the session's artifacts, readable whole.
    const doc = await r.call<{ text?: string }>("forge", "session.artifact", { agentId: "kanban", kind: "local", name: "presented/board-test-report-v1.md" });
    expect(doc.text?.startsWith("# Board test report")).toBe(true);
  }, 30_000);

  test("answering an ask moves the agent to running and continues the turn", async () => {
    const r = rig();
    r.clock.advance(2000);
    const push = r.state.agents[agentKey("forge", "push")];
    expect(push?.column).toBe("needs");
    expect(push?.needs?.kind).toBe("ask");
    expect(push?.needs?.options[0]?.recommended).toBe(true);
    const requestId = push?.needs?.requestId as string;
    await r.call("forge", "agent.answer", { agentId: "push", requestId, answer: { choices: ["ntfy on your tailnet"], cancel: false, chat: false } });
    r.clock.advance(300);
    expect(r.state.agents[agentKey("forge", "push")]?.column).toBe("running");
    expect(r.state.agents[agentKey("forge", "push")]?.needs).toBeUndefined();
    // Answering the same request again fails cleanly.
    await expect(r.call("forge", "agent.answer", { agentId: "push", requestId, answer: { choices: [], cancel: false, chat: false } })).rejects.toMatchObject({ code: "not_found" });
    // The turn eventually finishes into review.
    r.clock.advance(120_000);
    expect(["review", "needs", "running"]).toContain(r.state.agents[agentKey("forge", "push")]?.column as string);
  });

  test("approval: allow runs the gated command, deny marks it denied", async () => {
    const r = rig();
    r.clock.advance(2000);
    const limits = r.state.agents[agentKey("forge", "limits")];
    expect(limits?.needs?.kind).toBe("approval");
    expect(limits?.needs?.command).toBe("bun run db:migrate --env staging");
    await r.call("forge", "agent.answer", { agentId: "limits", requestId: limits?.needs?.requestId, answer: { choices: ["Deny"], cancel: false, chat: false } });
    r.clock.advance(300);
    expect(r.state.agents[agentKey("forge", "limits")]?.column).toBe("running");
  });

  test("omp's own dialogs: the cfg approval and the tool-issue consent carry their words, and answer like other approvals", async () => {
    const r = rig();
    r.clock.advance(2000);
    const cfg = r.state.agents[agentKey("forge", "cfg")]?.needs;
    expect(cfg).toMatchObject({
      kind: "approval",
      title: "Change task.perCallModel?",
      question: "⚙️ Your agent wants to change `task.perCallModel` for this session.",
      detail: '"off" → "on"',
      answerable: true,
      context: "",
      options: [
        { label: "Always for this session", tone: "neutral", recommended: false },
        { label: "Allow once", tone: "primary", recommended: true },
        { label: "Deny", tone: "danger", recommended: false },
      ],
    });
    expect(r.state.agents[agentKey("forge", "toolissue")]?.needs).toMatchObject({ kind: "confirm", title: "Confirm", context: "", options: [{ label: "Yes", recommended: false }, { label: "No", recommended: false }] });
    await r.call("forge", "agent.answer", { agentId: "cfg", requestId: cfg?.requestId, answer: { choices: ["Always for this session"], cancel: false, chat: false } });
    r.clock.advance(300);
    expect(r.state.agents[agentKey("forge", "cfg")]?.needs).toBeUndefined();
  });

  test("a prompt only the terminal answers: Needs you with no dialog in the app; Enter in the agent's terminal answers it", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "revert");
    expect(r.state.agents[key]?.column).toBe("needs");
    expect(r.state.agents[key]?.needs).toMatchObject({
      kind: "blocked",
      answerable: false,
      title: "Waiting in the terminal",
      question: "⚙️ Your agent wants to change `task.perCallModel` for this session.",
      options: [],
      context: "",
    });
    expect(r.state.agents[key]?.needs?.requestId).toBeUndefined();
    const snap = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "revert" });
    expect(snap.ui ?? null).toBeNull();
    expect(snap.items.some((i) => i.kind === "tool" && i.tool === "write" && i.status === "running")).toBe(true);
    const opened = await r.call<{ termId: string }>("forge", "term.open", { target: { kind: "agent", agentId: "revert" }, cols: 100, rows: 30, mode: "control", takeover: false });
    const shown = () =>
      r.events
        .filter((e): e is Extract<AppEvent, { type: "term" }> => e.type === "term" && e.termId === opened.termId)
        .map((e) => e.ev)
        .filter((e): e is Extract<TermEvent, { k: "frame" }> => e.k === "frame")
        .map((f) => atob(f.data))
        .join("");
    r.clock.advance(100);
    expect(shown()).toContain("Always for this session");
    expect(shown()).toContain("Allow once");
    // Typing other keys leaves the prompt where it is; Enter takes the highlighted Allow once.
    r.engine.termInput("forge", opened.termId, "x");
    expect(r.state.agents[key]?.needs?.kind).toBe("blocked");
    r.engine.termInput("forge", opened.termId, "\r");
    r.clock.advance(300);
    expect(r.state.agents[key]?.needs).toBeUndefined();
    expect(r.state.agents[key]?.column).toBe("running");
    r.clock.advance(20_000);
    const after = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "revert" });
    expect(after.items.some((i) => i.kind === "tool" && i.tool === "write" && i.status === "ok")).toBe(true);
    expect(after.items.some((i) => i.kind === "assistant" && i.text.includes("off again"))).toBe(true);
  });

  test("session.open snapshot, then streaming appends while subscribed", async () => {
    const r = rig();
    r.clock.advance(2000);
    const snap = await r.call<{ items: { id: string }[]; meta: { caps: { prompt: boolean } }; hasMore: boolean }>("forge", "session.open", { agentId: "kanban" });
    expect(snap.items.length).toBeGreaterThan(5);
    expect(snap.meta.caps.prompt).toBe(true);
    const before = r.events.length;
    r.clock.advance(20_000);
    const sessionEvents = r.events.slice(before).filter((e) => e.type === "session" && e.agentId === "kanban");
    expect(sessionEvents.some((e) => e.type === "session" && e.ev.k === "append")).toBe(true);
    expect(sessionEvents.some((e) => e.type === "session" && e.ev.k === "upsert")).toBe(true);
    // Pool has enough history to page.
    const pool = await r.call<{ hasMore: boolean; cursor: string }>("forge", "session.open", { agentId: "pool", limit: 50 });
    expect(pool.hasMore).toBe(true);
    const page = await r.call<{ items: unknown[] }>("forge", "session.history", { agentId: "pool", cursor: pool.cursor, limit: 30 });
    expect(page.items).toHaveLength(30);
  });

  test("btw: history, streamed answer, follow-up on the same conversation, cancel", async () => {
    const r = rig();
    r.clock.advance(2000);
    const snapshot = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "kanban" });
    const from = r.events.length;
    // The session as a client that opened it sees it (the rig's store tracks no open sessions).
    const btwOf = (id: string) => {
      const open: CoreEvent = { type: "session", hostId: "forge", agentId: "kanban", ev: { k: "reset", snapshot } };
      const s = reduceEvents(initialCoreState("demo"), [open, ...(r.events.slice(from) as CoreEvent[])]).state;
      return s.sessions[agentKey("forge", "kanban")]?.btw[id]?.turns;
    };
    type History = { threads: { btwId: string; turns: { question: string; status: string }[] }[] };
    // Kanban has a long history (the card collapses and dismisses them); the newest was asked earlier in omp's TUI.
    const before = await r.call<History>("forge", "agent.btwHistory", { agentId: "kanban" });
    expect(before.threads.length).toBeGreaterThan(5);
    expect(before.threads.at(-1)?.turns[0]?.question).toBe("Which file does this change start from?");
    const asked = await r.call<{ btwId: string; turn: number }>("forge", "agent.btw", { agentId: "kanban", question: "Where is the store?" });
    expect(asked.turn).toBe(0);
    // One side question at a time, like omp.
    await expect(r.call("forge", "agent.btw", { agentId: "kanban", question: "Another?" })).rejects.toMatchObject({ code: "busy" });
    r.clock.advance(10_000);
    const first = btwOf(asked.btwId)?.[0];
    expect(first).toMatchObject({ question: "Where is the store?", done: true });
    expect(first?.text).toContain("Quick side answer");
    const follow = await r.call<{ btwId: string; turn: number }>("forge", "agent.btw", { agentId: "kanban", question: "And its tests?", btwId: asked.btwId });
    expect(follow).toEqual({ btwId: asked.btwId, turn: 1 });
    await r.call("forge", "agent.btwCancel", { agentId: "kanban", btwId: asked.btwId });
    const second = btwOf(asked.btwId)?.[1];
    expect(second).toMatchObject({ question: "And its tests?", done: true });
    expect(second?.text).toContain("⚠ cancelled");
    const after = await r.call<History>("forge", "agent.btwHistory", { agentId: "kanban" });
    expect(after.threads.slice(-2).map((t) => t.turns.map((x) => x.status))).toEqual([["complete"], ["complete", "cancelled"]]);
  });

  test("btw: what an answer drafted goes to the agent once, an aside's by itself, and the history says so", async () => {
    const r = rig();
    r.clock.advance(2000);
    const turns = async (agentId: string, btwId: string) => {
      const { threads } = await r.call<BtwHistory>("forge", "agent.btwHistory", { agentId });
      return threads.find((t) => t.btwId === btwId)?.turns ?? [];
    };
    const messages = async (agentId: string) => {
      const { items } = await r.call<SessionSnapshot>("forge", "session.open", { agentId });
      return items.flatMap((x) => (x.kind === "user" && x.fromBtw ? [[x.text.split("\n")[0], x.steering]] : []));
    };
    // reconnect rests: the message starts a turn; a second device's tap sends nothing more.
    const replay = { agentId: "reconnect", btwId: "btw-reconnect-replay", turn: 0 };
    expect((await turns("reconnect", replay.btwId)).map((t) => t.sent)).toEqual([false]);
    await r.call("forge", "agent.btwInject", replay);
    await r.call("forge", "agent.btwInject", replay);
    expect(await messages("reconnect")).toEqual([["In `reconnect.rs`, compare the host's **epoch** before replaying:", false]]);
    expect((await turns("reconnect", replay.btwId)).map((t) => t.sent)).toEqual([true]);

    // kanban works: asides share a conversation, one answer at a time; a request in one steers it.
    const first = await r.call<BtwStarted>("forge", "agent.btw", { agentId: "kanban", question: "Where is the store?", aside: true });
    const second = await r.call<BtwStarted>("forge", "agent.btw", { agentId: "kanban", question: "Tell it to keep the lane order", aside: true });
    expect([first.turn, second]).toEqual([0, { btwId: first.btwId, turn: 0, queued: true }]);
    r.clock.advance(20_000);
    expect((await turns("kanban", first.btwId)).map((t) => [t.question, t.status, t.sent])).toEqual([
      ["Where is the store?", "complete", undefined],
      ["Tell it to keep the lane order", "complete", true],
    ]);
    expect((await messages("kanban")).map(([text, steering]) => [String(text).startsWith("Keep the lane order."), steering])).toEqual([[true, true]]);
    // studio-pc plays a tf-hostd before 0.10.3; by now it asks for its host key.
    await r.call(null, "hosts.trustKey", { hostId: "studio-pc", fingerprint: r.state.status["studio-pc"]?.hostKey?.fingerprint });
    r.clock.advance(2000);
    await expect(r.call("studio-pc", "agent.btwInject", { agentId: "render", btwId: "x", turn: 0 })).rejects.toMatchObject({ code: "unknown_method" });
  });

  test("a steer is queued until the next step boundary, then lands as a steering row", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "kanban");
    expect(r.state.agents[key]?.column).toBe("running");
    await r.call("forge", "session.open", { agentId: "kanban" });
    const before = r.events.length;
    await r.call("forge", "agent.prompt", { agentId: "kanban", text: "Keep the lane order stable", images: [], delivery: "auto" });
    const landed = () =>
      r.events
        .slice(before)
        .some((e) => e.type === "session" && e.agentId === "kanban" && e.ev.k === "upsert" && e.ev.item.kind === "user" && e.ev.item.text === "Keep the lane order stable" && e.ev.item.steering);
    expect(r.state.agents[key]?.omp?.queue.steering).toEqual(["Keep the lane order stable"]);
    expect(landed()).toBe(false);
    r.clock.advance(15_000);
    expect(r.state.agents[key]?.omp?.queue.steering).toEqual([]);
    expect(landed()).toBe(true);
  });

  test("pulses beat for running agents, and the prompt path streams a reply", async () => {
    const r = rig();
    r.clock.advance(3000);
    const pulsed = new Set(r.events.flatMap((e) => (e.type === "pulse" ? e.pulses.map((p) => p.agentId) : [])));
    expect(pulsed.has("kanban") || pulsed.has("pool")).toBe(true);
    await r.call("forge", "agent.prompt", { agentId: "reconnect", text: "Why does the lane order reset?", images: [], delivery: "auto" });
    r.clock.advance(400);
    expect(r.state.agents[agentKey("forge", "reconnect")]?.column).toBe("running");
  });

  test("fresh idle agent: zero turns, no repo/diff, stays Ready until prompted", async () => {
    const r = rig();
    r.clock.advance(5 * 60_000);
    const a = r.state.agents[agentKey("forge", "scratch")];
    expect(a).toMatchObject({ column: "review", state: "idle", turns: 0, title: "", cwd: "/home/demo/scratch" });
    expect(a?.repo).toBeUndefined();
    expect(a?.branch).toBeUndefined();
    expect(a?.diff).toBeUndefined();
    expect(a?.omp?.link).toBe("live");
    expect(r.state.hosts.forge?.state.workspaces.find((w) => w.id === a?.workspaceId)?.repo).toBeUndefined();
    const snap = await r.call<{ items: unknown[] }>("forge", "session.open", { agentId: "scratch" });
    expect(snap.items).toHaveLength(0);
    await r.call("forge", "agent.prompt", { agentId: "scratch", text: "Sketch a CLI for tailing herdr events", images: [], delivery: "auto" });
    r.clock.advance(300);
    expect(r.state.agents[agentKey("forge", "scratch")]).toMatchObject({ column: "running", title: "Sketch a CLI for tailing herdr events" });
  });

  test("long-transcript knob adds N rows of every kind to pool, pageable via session.history", async () => {
    const base = rig();
    base.clock.advance(2000);
    const normal = await base.call<{ items: unknown[]; cursor?: string }>("forge", "session.open", { agentId: "pool", limit: 1 });
    const r = rig({ long: 2000 });
    r.clock.advance(2000);
    type Item = { kind: string; view?: { type: string } };
    const first = await r.call<{ items: Item[]; hasMore: boolean; cursor?: string }>("forge", "session.open", { agentId: "pool", limit: 200 });
    expect(first.hasMore).toBe(true);
    expect(Number(first.cursor) + 200).toBe(Number(normal.cursor) + 1 + 2000);
    const all: Item[] = [...first.items];
    let cursor = first.cursor;
    while (cursor) {
      const page = await r.call<{ items: Item[]; cursor?: string }>("forge", "session.history", { agentId: "pool", cursor, limit: 500 });
      all.unshift(...page.items);
      cursor = page.cursor;
    }
    const kinds = new Set(all.map((i) => i.kind));
    for (const k of ["user", "assistant", "thinking", "tool", "notice", "mode", "compaction"]) expect(kinds.has(k)).toBe(true);
    const views = new Set(all.flatMap((i) => (i.kind === "tool" ? [i.view?.type ?? "none"] : [])));
    for (const v of ["bash", "read", "search", "diff", "todo", "task", "web", "image", "ask", "markdown", "none"]) expect(views.has(v)).toBe(true);
  });

  test("commit-message prompts answer with one ```text block and go idle without dialogs", async () => {
    const r = rig();
    r.clock.advance(2000);
    await r.call("forge", "agent.prompt", { agentId: "hero", text: "Write a git commit message for the current uncommitted changes. Reply with only the message.", images: [], delivery: "auto" });
    r.clock.advance(30_000);
    const hero = r.state.agents[agentKey("forge", "hero")];
    expect(hero?.column).toBe("review");
    expect(hero?.title).toBe("New hero with an animated flock illustration");
    const snap = await r.call<{ items: { kind: string; text?: string }[]; ui?: unknown }>("forge", "session.open", { agentId: "hero" });
    expect(snap.ui).toBeUndefined();
    const last = [...snap.items].reverse().find((i) => i.kind === "assistant");
    expect(last?.text).toMatch(/```text\nfeat\(hero\): new hero with an animated flock illustration\n\n- /);
  });

  test("non-omp and unshared agents reject session.open with actionable errors", async () => {
    const r = rig();
    r.clock.advance(2000);
    await expect(r.call("forge", "session.open", { agentId: "copy" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(r.call("forge", "session.open", { agentId: "flaky" })).rejects.toMatchObject({ code: "not_connected" });
    await r.call("forge", "agent.connect", { agentId: "flaky" });
    r.clock.advance(2000);
    const snap = await r.call<{ items: unknown[] }>("forge", "session.open", { agentId: "flaky" });
    expect(snap.items.length).toBeGreaterThan(0);
  });

  test("terminal: full first frame, echo, takeover closes the previous lease", async () => {
    const r = rig();
    r.clock.advance(2000);
    const opened = await r.call<{ termId: string }>("forge", "term.open", { target: { kind: "pane", paneId: "w1:p2" }, cols: 80, rows: 24, mode: "control", takeover: false });
    const termEvents = (id: string) => r.events.filter((e): e is Extract<AppEvent, { type: "term" }> => e.type === "term" && e.termId === id).map((e) => e.ev);
    const frames = termEvents(opened.termId).filter((e): e is Extract<TermEvent, { k: "frame" }> => e.k === "frame");
    expect(frames[0]?.full).toBe(true);
    r.engine.termInput("forge", opened.termId, "pwd\r");
    const text = termEvents(opened.termId)
      .filter((e): e is Extract<TermEvent, { k: "frame" }> => e.k === "frame")
      .map((f) => atob(f.data))
      .join("");
    expect(text).toContain("pwd");
    expect(text).toContain("/home/demo/code/teleflock");
    await expect(r.call("forge", "term.open", { target: { kind: "pane", paneId: "w1:p2" }, cols: 80, rows: 24, mode: "control", takeover: false })).rejects.toMatchObject({ code: "busy" });
    await r.call("forge", "term.open", { target: { kind: "pane", paneId: "w1:p2" }, cols: 80, rows: 24, mode: "control", takeover: true });
    expect(termEvents(opened.termId).some((e) => e.k === "closed" && e.reason === "terminal attach taken over")).toBe(true);
  });

  test("terminal: a bracketed paste (uploaded files' paths) reaches the demo shell as its text", async () => {
    const r = rig();
    r.clock.advance(2000);
    const opened = await r.call<{ termId: string }>("forge", "term.open", { target: { kind: "pane", paneId: "w1:p2" }, cols: 80, rows: 24, mode: "control", takeover: false });
    r.engine.termInput("forge", opened.termId, "\x1b[200~/home/demo/.teleflock/uploads/2026-10-27/image.png\x1b[201~");
    const text = r.events
      .filter((e): e is Extract<AppEvent, { type: "term" }> => e.type === "term" && e.termId === opened.termId)
      .map((e) => e.ev)
      .filter((e): e is Extract<TermEvent, { k: "frame" }> => e.k === "frame")
      .map((f) => atob(f.data))
      .join("");
    expect(text).toContain("/home/demo/.teleflock/uploads/2026-10-27/image.png");
    expect(text).not.toContain("200~");
  });

  test("shells: seeded panes report processes; attaching never creates a pane; Ctrl+C returns to zsh", async () => {
    const r = rig();
    r.clock.advance(2000);
    const panes = () => (r.state.hosts.forge?.state.workspaces ?? []).flatMap((w) => w.tabs.flatMap((t) => t.panes));
    const shells = panes().filter((p) => !p.agentId);
    for (const proc of ["zsh", "bun", "tail", "htop", "python3"]) expect(shells.some((p) => p.process === proc)).toBe(true);
    expect(panes().filter((p) => p.agentId).every((p) => !!p.process)).toBe(true);
    const dev = shells.find((p) => p.process === "bun");
    const before = panes().length;
    const opened = await r.call<{ termId: string; paneId: string }>("forge", "term.open", { target: { kind: "pane", paneId: dev?.id }, cols: 80, rows: 24, mode: "control", takeover: false });
    r.clock.advance(100);
    expect(opened.paneId).toBe(dev?.id as string);
    expect(panes().length).toBe(before);
    const text = () =>
      r.events
        .filter((e): e is Extract<AppEvent, { type: "term" }> => e.type === "term" && e.termId === opened.termId)
        .map((e) => e.ev)
        .filter((e): e is Extract<TermEvent, { k: "frame" }> => e.k === "frame")
        .map((f) => atob(f.data))
        .join("");
    expect(text()).toContain("http://localhost:5173/");
    r.engine.termInput("forge", opened.termId, "\x03");
    r.clock.advance(500);
    expect(text()).toContain("^C");
    expect(panes().find((p) => p.id === dev?.id)?.process).toBe("zsh");
  });

  test("worktree.create adds a workspace and an agent; errors are realistic", async () => {
    const r = rig();
    r.clock.advance(2000);
    const res = await r.call<{ workspaceId: string; agent?: { agentId: string } }>("forge", "worktree.create", {
      cwd: "/home/demo/code/teleflock",
      branch: "feat/offline-cache-2",
      existing: false,
      trust: false,
      agent: { kind: "omp", name: "offline-cache", plan: false, prompt: "Cache the last snapshot" },
    });
    // Fresh until omp is ready and the prompt is submitted (Dispatch shows "Starting agent").
    expect(r.state.agents[agentKey("forge", res.agent?.agentId as string)]).toMatchObject({ name: "offline-cache", state: "idle", turns: 0 });
    r.clock.advance(3000);
    expect(r.state.hosts.forge?.state.workspaces.some((w) => w.id === res.workspaceId && w.worktree?.primaryWorkspaceId === "w1")).toBe(true);
    expect(res.agent?.agentId).toBeDefined();
    expect(r.state.agents[agentKey("forge", res.agent?.agentId as string)]).toMatchObject({ column: "running", title: "Cache the last snapshot" });
    await expect(r.call("forge", "worktree.create", { cwd: "/home/demo/code/untrusted-fork", branch: "x", existing: false, trust: false })).rejects.toMatchObject({ code: "herdr_error" });
    const trusted = await r.call<{ path: string }>("forge", "worktree.create", { cwd: "/home/demo/code/untrusted-fork", branch: "x", existing: false, trust: true });
    expect(trusted.path).toBe("/home/demo/.herdr/worktrees/untrusted-fork/x");
    await expect(r.call("forge", "worktree.create", { cwd: "/home/demo/code/teleflock", branch: "feat/kanban-board", existing: true, trust: false })).rejects.toMatchObject({ message: expect.stringContaining("already used by worktree") });
    // Without `group` the main checkout closes alone; its worktrees stay.
    await r.call("forge", "workspace.close", { workspaceId: "w1", group: false });
    r.clock.advance(300);
    expect(r.state.hosts.forge?.state.workspaces.some((w) => w.id === "w4")).toBe(true);
    await expect(r.call("forge", "worktree.remove", { workspaceId: "w4", force: false, trust: false })).rejects.toMatchObject({ message: expect.stringContaining("dirty_worktree_requires_force") });
  });

  test("a launch's command runs once omp is ready, as agent.slash runs it: /plan <task> plans the task", async () => {
    const r = rig();
    r.clock.advance(2000);
    const res = await r.call<{ agent?: { agentId: string } }>("forge", "worktree.create", {
      cwd: "/home/demo/code/teleflock",
      branch: "settings-page",
      existing: false,
      trust: false,
      agent: { kind: "omp", name: "settings-page", plan: false, command: "/plan add a settings page" },
    });
    const key = agentKey("forge", res.agent?.agentId as string);
    // Titled after the task the command gives, idle until omp is ready.
    expect(r.state.agents[key]).toMatchObject({ state: "idle", turns: 0, title: "add a settings page" });
    r.clock.advance(3000);
    expect(r.state.agents[key]).toMatchObject({ column: "running", omp: { mode: "plan" } });
    // Not a slash command: refused before anything starts.
    await expect(r.call("forge", "agent.start", { target: { kind: "workspace", workspaceId: "w1" }, spec: { kind: "omp", plan: false, command: "plan it" } })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("a parked agent's merged PR: the card keeps its worktree, gh.prStatus says MERGED, worktree.remove {path} deletes it and the card; foreign repos need trust", async () => {
    const r = rig();
    r.clock.advance(2000);
    // Mark done closed gobump's pane and, with it, its worktree workspace: the card remembers the checkout
    const gobump = r.state.agents[agentKey("forge", "gobump")];
    // read before toMatchObject: bun's asymmetric matchers can end up written into the received object
    const path = gobump?.parked?.worktree?.path;
    expect(path).toContain("api-gateway/chore-go-1-25");
    expect(gobump).toMatchObject({ column: "done", workspaceId: "" });
    expect(r.state.hosts.forge?.state.workspaces.some((w) => w.id === "w13")).toBe(false);
    const st = await r.call<{ pr?: { number: number; state: string } }>("forge", "gh.prStatus", { cwd: path });
    expect(st.pr).toMatchObject({ number: 91, state: "MERGED" });
    await r.call("forge", "worktree.remove", { workspaceId: "", path, force: false, trust: false });
    r.clock.advance(1000);
    // the checkout is gone, and with it the card (its session stays in Past sessions)
    expect(r.state.agents[agentKey("forge", "gobump")]).toBeUndefined();
    // the checkout is gone: gh has nothing to look at there any more
    await expect(r.call("forge", "gh.prStatus", { cwd: path })).rejects.toMatchObject({ message: expect.stringContaining("not a git repository") });

    const fork = await r.call<{ workspaceId: string }>("forge", "worktree.create", { cwd: "/home/demo/code/untrusted-fork", branch: "y", existing: false, trust: true });
    await expect(r.call("forge", "worktree.remove", { workspaceId: fork.workspaceId, force: false, trust: false })).rejects.toMatchObject({ message: expect.stringContaining("dubious ownership") });
    await r.call("forge", "worktree.remove", { workspaceId: fork.workspaceId, force: false, trust: true });
  });

  test("Mark done of a worktree agent parks it with its worktree, and the PR follows the path", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "reconnect");
    const ws = r.state.hosts.forge?.state.workspaces.find((w) => w.id === r.state.agents[key]?.workspaceId);
    expect(ws?.worktree).toBeDefined();
    await r.call("forge", "agent.archive", { agentId: "reconnect", archived: true, close: true });
    r.clock.advance(10_500);
    expect(r.state.agents[key]).toMatchObject({ workspaceId: "", parked: { worktree: { path: ws?.worktree?.path } } });
    const st = await r.call<{ pr?: { number: number } }>("forge", "gh.prStatus", { cwd: ws?.worktree?.path });
    expect(st.pr).toMatchObject({ number: 142 });
  });

  test("omp-plugins is on GitLab: linear's merge request !23 runs its pipeline, merges or squashes only, pinned to its head", async () => {
    const r = rig();
    r.clock.advance(2000);
    const ws = r.state.hosts.forge?.state.workspaces.find((w) => w.id === "w18");
    const cwd = ws?.worktree?.path ?? "";
    expect(ws?.repo).toMatchObject({ remoteUrl: "git@gitlab.com:demo/tools/omp-plugins.git", forge: "gitlab", ahead: 0 });
    // forge's host says where its GitHub repositories are too; linear waits in Review
    expect(r.state.hosts.forge?.state.workspaces.find((w) => w.id === "w6")?.repo?.forge).toBe("github");
    expect(r.state.agents[agentKey("forge", "linear")]?.column).toBe("review");
    const st = await r.call<PrStatusResult>("forge", "gh.prStatus", { cwd });
    const head = st.pr?.headSha ?? "";
    expect(st.forge).toBe("gitlab");
    expect(st.pr).toMatchObject({ number: 23, forge: "gitlab", url: "https://gitlab.com/demo/tools/omp-plugins/-/merge_requests/23", state: "OPEN", mergeState: "BLOCKED", checks: { passed: 6, failed: 0, pending: 2 } });
    expect(st.pr?.mergeable).toBeUndefined();
    expect(head).toHaveLength(40);
    // committed and pushed: Ship stands at the merge request
    const status = await r.call<{ files: unknown[]; ahead: number }>("forge", "git.status", { cwd });
    expect([status.files.length, status.ahead]).toEqual([0, 0]);
    await expect(r.call("forge", "gh.prMerge", { cwd, method: "rebase", deleteBranch: true, head })).rejects.toMatchObject({ code: "invalid_params", message: "GitLab merges with a merge commit or a squash" });
    await expect(r.call("forge", "gh.prMerge", { cwd, method: "squash", deleteBranch: true, head: "0".repeat(40) })).rejects.toMatchObject({ code: "glab_error", message: expect.stringContaining("SHA does not match") });
    // the pipeline must succeed first
    await expect(r.call("forge", "gh.prMerge", { cwd, method: "squash", deleteBranch: true, head })).rejects.toMatchObject({ code: "glab_error" });
    // a GitLab repository without a merge request still says so; GitHub's answer is unchanged
    const plain = await r.call<{ workspaceId: string; path: string }>("forge", "worktree.create", { cwd: "/home/demo/code/omp-plugins", branch: "feat/jira-cloud", existing: false });
    expect(await r.call("forge", "gh.prStatus", { cwd: plain.path })).toEqual({ forge: "gitlab" });
    const mr = await r.call<PrInfo>("forge", "gh.prCreate", { cwd: plain.path, title: "Jira Cloud", body: "", draft: false });
    expect(mr).toMatchObject({ forge: "gitlab", url: `https://gitlab.com/demo/tools/omp-plugins/-/merge_requests/${mr.number}` });
    expect(await r.call("forge", "gh.prStatus", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" })).toEqual({});
  });

  test("fs, git and gh answer with plausible data", async () => {
    const r = rig();
    r.clock.advance(2000);
    const home = await r.call<{ path: string }>("forge", "fs.home");
    expect(home.path).toBe("/home/demo");
    const code = await r.call<{ entries: { name: string; git?: { repoRoot: boolean; branch?: string } }[] }>("forge", "fs.list", { path: "~/code", hidden: false });
    expect(code.entries.find((e) => e.name === "teleflock")?.git?.repoRoot).toBe(true);
    expect(code.entries.find((e) => e.name === "dotfiles")?.git).toBeUndefined();
    await expect(r.call("forge", "fs.list", { path: "/nope", hidden: false })).rejects.toMatchObject({ code: "not_found" });
    const diff = await r.call<{ patch: string; files: unknown[] }>("forge", "git.diff", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" });
    expect(diff.files.length).toBeGreaterThan(5);
    expect(diff.patch.split("\n").length).toBeGreaterThan(3000);
    expect(await r.call("forge", "gh.prStatus", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" })).toEqual({});
    const pr = await r.call<{ number: number; checks?: { pending: number } }>("forge", "gh.prCreate", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero", title: "Hero", body: "", draft: false });
    expect(pr.checks?.pending).toBeGreaterThan(0);
    r.clock.advance(11_000);
    const st = await r.call<{ pr?: { checks?: { passed: number; pending: number } } }>("forge", "gh.prStatus", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" });
    expect(st.pr?.checks?.pending).toBe(0);
    const commit = await r.call<{ sha: string }>("forge", "git.commit", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero", message: "hero", all: true });
    expect(commit.sha).toHaveLength(40);
    // Committed work stays in the branch diff; only the working tree is clean.
    const status = await r.call<{ files: unknown[] }>("forge", "git.status", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" });
    expect(status.files).toHaveLength(0);
    const after = await r.call<{ files: unknown[] }>("forge", "git.diff", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero" });
    expect(after.files.length).toBe(diff.files.length);
    await expect(r.call("forge", "git.commit", { cwd: "/home/demo/.herdr/worktrees/marketing-site/redesign-hero", message: "again", all: true })).rejects.toMatchObject({ code: "git_error" });
  });

  test("studio-pc cycles through reconnecting, hostKey and authRequired; opening the link brings it online", async () => {
    const r = rig();
    r.clock.advance(1000);
    expect(r.state.status["studio-pc"]?.phase).toBe("offline");
    expect(r.state.hosts["studio-pc"]).toBeDefined(); // stale cached snapshot
    const phases = new Set<string>();
    let authUrl: string | undefined;
    for (let i = 0; i < 1200 && !authUrl; i++) {
      r.clock.advance(100);
      const s = r.state.status["studio-pc"];
      if (s) phases.add(s.phase);
      if (s?.phase === "authRequired") authUrl = s.authUrl;
    }
    expect(phases.has("reconnecting")).toBe(true);
    expect(phases.has("hostKey")).toBe(true);
    expect(authUrl).toMatch(/^https:\/\/login\.tailscale\.com\//);
    await r.call(null, "app.openExternal", { url: authUrl });
    r.clock.advance(4000);
    expect(r.state.status["studio-pc"]?.phase).toBe("online");
  });

  test("studio-pc asks to verify its host key; trusting the fingerprint brings it online", async () => {
    const r = rig();
    let key: { address: string; algorithm: string; fingerprint: string } | undefined;
    for (let i = 0; i < 400 && !key; i++) {
      r.clock.advance(100);
      key = r.state.status["studio-pc"]?.hostKey;
    }
    expect(r.state.status["studio-pc"]?.phase).toBe("hostKey");
    expect(key?.algorithm).toBe("ssh-ed25519");
    expect(key?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    await expect(r.call(null, "hosts.trustKey", { hostId: "studio-pc", fingerprint: "SHA256:wrong" })).rejects.toMatchObject({ code: "invalid_params" });
    await r.call(null, "hosts.trustKey", { hostId: "studio-pc", fingerprint: key!.fingerprint });
    r.clock.advance(2000);
    expect(r.state.status["studio-pc"]?.phase).toBe("online");
  });

  test("tab.rename / pane.close / tab.close patch the board; last pane closes the workspace", async () => {
    const r = rig();
    r.clock.advance(2000);
    const ws = () => r.state.hosts.forge?.state.workspaces.find((w) => w.id === "w4");
    await r.call("forge", "tab.rename", { tabId: "w4:t1", label: "board work" });
    r.clock.advance(300);
    expect(ws()?.tabs[0]?.label).toBe("board work");
    await r.call("forge", "pane.close", { paneId: "w4:p2" });
    r.clock.advance(300);
    expect(ws()?.tabs[0]?.panes.map((p) => p.id)).toEqual(["w4:p1"]);
    expect(r.state.agents[agentKey("forge", "kanban")]).toBeDefined();
    await r.call("forge", "tab.close", { tabId: "w4:t1" });
    r.clock.advance(300);
    expect(ws()).toBeUndefined();
    expect(r.state.agents[agentKey("forge", "kanban")]).toBeUndefined();
    // A repository's main checkout (w3, its worktrees w9 and w14 grouped under it) closes alone: the
    // one Close asks first naming its agent, then closes; the worktrees stay open, grouped under nothing.
    const linked = () => r.state.hosts.forge?.state.workspaces.filter((w) => w.id === "w9" || w.id === "w14") ?? [];
    expect(linked().every((w) => w.worktree?.primaryWorkspaceId === "w3")).toBe(true);
    await expect(r.call("forge", "pane.closeOrAsk", { id: "w3:p1" })).rejects.toMatchObject({ code: "busy" });
    expect(await r.call("forge", "tab.closeOrAsk", { id: "w3:t1" })).toEqual({ outcome: "confirm", running: [], agents: ["copy"] });
    expect(await r.call("forge", "tab.closeOrAsk", { id: "w3:t1", stop: true })).toEqual({ outcome: "closed" });
    r.clock.advance(300);
    expect(r.state.hosts.forge?.state.workspaces.find((w) => w.id === "w3")).toBeUndefined();
    expect(r.state.agents[agentKey("forge", "copy")]).toBeUndefined();
    expect(linked().map((w) => [w.id, w.worktree?.primaryWorkspaceId])).toEqual([
      ["w9", undefined],
      ["w14", undefined],
    ]);
    expect(await r.call("forge", "tab.closeOrAsk", { id: "w3:t1" })).toEqual({ outcome: "gone" });
    await expect(r.call("forge", "tab.close", { tabId: "nope" })).rejects.toMatchObject({ code: "not_found" });
  });

  test("settings seed three templates and no muted agents; settings.set persists", async () => {
    const r = rig();
    const s = await r.call<{ templates: { name: string }[]; mutedAgents: string[] }>(null, "settings.get");
    expect(s.templates.map((t) => t.name)).toEqual(["Careful reviewer", "Fast fixer", "Explorer"]);
    expect(s.mutedAgents).toEqual([]);
    const saved = await r.call<{ mutedAgents: string[] }>(null, "settings.set", { ...s, mutedAgents: ["forge::push"] });
    expect(saved.mutedAgents).toEqual(["forge::push"]);
  });

  test("empty demo has no profiles; saving a demo host creates one", async () => {
    const r = rig({ empty: true });
    const list = await r.call<{ profiles: unknown[] }>(null, "hosts.list");
    expect(list.profiles).toHaveLength(0);
    await r.call(null, "hosts.save", { id: "", name: "Demo", kind: "demo", herdrSession: "default", autoConnect: true });
    r.clock.advance(3000);
    expect(r.state.profiles).toHaveLength(1);
    expect(Object.keys(r.state.agents).length).toBeGreaterThan(5);
  });

  test("SSH hosts with password / key sign-in: secrets are dropped, only their presence is reported", async () => {
    const r = rig({ empty: true });
    const host = { id: "lan", name: "lan", kind: "tailscaleSsh", address: "10.0.0.5", user: "me", herdrSession: "default", autoConnect: false };
    await expect(r.call(null, "hosts.save", { ...host, auth: "password" })).rejects.toMatchObject({ code: "invalid_params" });
    const saved = await r.call<Record<string, unknown>>(null, "hosts.save", { ...host, auth: "password", secrets: { password: "hunter2" } });
    expect(saved).not.toHaveProperty("secrets");
    expect(JSON.stringify(r.events)).not.toContain("hunter2");
    expect(await r.call(null, "hosts.secretStatus", { hostId: "lan" })).toEqual({ password: true, privateKey: false, passphrase: false });
    // Editing keeps the password; switching to a key file keeps only the passphrase given with it.
    await r.call(null, "hosts.save", { ...host, name: "lan 2", auth: "password" });
    expect(await r.call(null, "hosts.secretStatus", { hostId: "lan" })).toMatchObject({ password: true });
    await r.call(null, "hosts.save", { ...host, auth: "key", keyPath: "~/.ssh/id_ed25519", secrets: { passphrase: "pp" } });
    expect(await r.call(null, "hosts.secretStatus", { hostId: "lan" })).toEqual({ password: false, privateKey: false, passphrase: true });
    await r.call(null, "hosts.remove", { hostId: "lan" });
    await expect(r.call(null, "hosts.secretStatus", { hostId: "lan" })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("demo: omp waits out a provider rate limit", () => {
  test("the agent keeps running with a retry wait, and goes on once it is due", () => {
    const r = rig();
    r.clock.advance(5000);
    const q = r.state.agents[agentKey("forge", "quota")];
    expect(q?.column).toBe("running");
    expect(q?.needs).toBeUndefined();
    const wait = q?.omp?.retry;
    expect(wait).toMatchObject({ kind: "rateLimit", attempt: 1, maxAttempts: 10 });
    // 4:54 from when the demo opened (the clock has run 5 s since)
    expect((wait?.retryAt ?? 0) - r.clock.now()).toBeGreaterThan(280_000);
    expect(r.state.beats[agentKey("forge", "quota")]?.lastEventAt).toBeLessThan(r.clock.now() - 90_000);
    r.clock.advance(300_000);
    expect(r.state.agents[agentKey("forge", "quota")]?.omp?.retry).toBeUndefined();
  });
});

describe("demo: what the agent wrote before asking, and Back between questions", () => {
  const answer = (choices: string[], extra: { text?: string; back?: boolean } = {}): Answer => ({ choices, cancel: false, chat: false, ...extra });

  test("asks carry the agent's latest text this turn as context; approvals carry none", () => {
    const r = rig();
    r.clock.advance(2000);
    expect(r.state.agents[agentKey("forge", "push")]?.needs?.context).toBe(
      "The watcher is in and tested (34/34). Delivery is the open decision. Both options work; they trade setup effort against independence from Google.",
    );
    expect(r.state.agents[agentKey("forge", "push")]?.needs?.step).toBeUndefined();
    expect(r.state.agents[agentKey("forge", "limits")]?.needs?.context).toBeUndefined();
  });

  test("decide for me sends the earlier answer of a question Back reopened, not ★", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "flags");
    const needs = () => r.state.agents[key]?.needs;
    const countdown = () => r.state.agents[key]?.autoAnswer?.countdown;
    const reply = (requestId: string | undefined, a: Answer) => r.call("forge", "agent.answer", { agentId: "flags", requestId, answer: a });
    expect(countdown()).toMatchObject({ requestId: needs()?.requestId, picks: ["Config file in the repo"] });
    expect(countdown()?.earlier).toBeUndefined();
    await reply(needs()?.requestId, answer(["Unleash"]));
    await reply(needs()?.requestId, answer([], { back: true }));
    r.clock.advance(1000);
    expect(countdown()).toMatchObject({ requestId: needs()?.requestId, picks: ["Unleash"], earlier: true });
  });

  test("a three-question ask: one request per question, Back reopens the previous one with its answer, the ask row gets every answer", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "flags");
    const needs = () => r.state.agents[key]?.needs;
    const reply = (requestId: string | undefined, a: Answer) => r.call("forge", "agent.answer", { agentId: "flags", requestId, answer: a });

    const q1 = needs();
    expect(q1?.step).toEqual({ index: 0, total: 3, canBack: false });
    expect(q1?.context).toContain("Three things decide how this rollout behaves");
    const open = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "flags" });
    const row = open.items.find((i) => i.kind === "tool" && i.tool === "ask");
    expect(open.ui).toMatchObject({ id: q1?.requestId, context: q1?.context, step: q1?.step, callId: row?.kind === "tool" ? row.callId : "?" });
    // the first question has nothing to go back to
    await expect(reply(q1?.requestId, answer([], { back: true }))).rejects.toMatchObject({ code: "invalid_params" });

    await reply(q1?.requestId, answer(["Unleash"]));
    const q2 = needs();
    expect(r.state.agents[key]?.column).toBe("needs");
    expect(q2).toMatchObject({ multi: true, question: "Which beta tenants get the new auth path first?", step: { index: 1, total: 3, canBack: true }, context: q1?.context });
    expect(q2?.requestId).not.toBe(q1?.requestId);

    // Back: the first question again, under a new id, with the answer it had
    await reply(q2?.requestId, answer([], { back: true }));
    const q1b = needs();
    expect(q1b?.requestId).not.toBe(q1?.requestId);
    expect(q1b).toMatchObject({ question: q1?.question, step: { index: 0, total: 3, canBack: false, choices: ["Unleash"] } });
    await expect(reply(q2?.requestId, answer(["Globex"]))).rejects.toMatchObject({ code: "not_found" });

    await reply(q1b?.requestId, answer(["Config file in the repo"]));
    const q2b = needs();
    expect(q2b?.step).toEqual({ index: 1, total: 3, canBack: true });
    await reply(q2b?.requestId, answer([], { text: "Acme only" }));
    const q3 = needs();
    expect(q3?.step).toEqual({ index: 2, total: 3, canBack: true });
    // Back from the last question: the second one with its typed answer
    await reply(q3?.requestId, answer([], { back: true }));
    expect(needs()?.step).toEqual({ index: 1, total: 3, canBack: true, text: "Acme only" });
    await reply(needs()?.requestId, answer(["Acme (internal)", "Globex"]));
    expect(needs()?.step).toEqual({ index: 2, total: 3, canBack: true });
    await reply(needs()?.requestId, answer(["I flip each step by hand"]));
    r.clock.advance(300);

    expect(r.state.agents[key]?.column).toBe("running");
    const done = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "flags" });
    const ask = done.items.find((i) => i.kind === "tool" && i.tool === "ask");
    expect(ask).toMatchObject({ status: "ok" });
    expect(ask?.kind === "tool" ? ask.view : undefined).toMatchObject({
      type: "ask",
      questions: [
        { question: "Where should the gateway read its feature flags from?", answer: "Config file in the repo" },
        { question: "Which beta tenants get the new auth path first?", answer: "Acme (internal), Globex" },
        { question: "How fast should the rollout widen after them?", answer: "I flip each step by hand" },
      ],
    });
    expect(done.ui).toBeUndefined();
  });
});

describe("demo: omp's ask forms (bridge 2.9.0)", () => {
  const answer = (choices: string[], extra: Partial<Answer> = {}): Answer => ({ choices, cancel: false, chat: false, ...extra });
  /** The session's open question and its ask row. */
  const askOf = (s: SessionSnapshot) => {
    const row = s.items.find((i) => i.kind === "tool" && i.tool === "ask");
    return { ui: s.ui, view: row?.kind === "tool" ? row.view : undefined, status: row?.kind === "tool" ? row.status : undefined };
  };

  test("a skipped question stays unanswered, Back brings it up empty, Send answers so far ends the form with what was given", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "onboard");
    const needs = () => r.state.agents[key]?.needs;
    const reply = (a: Answer) => r.call("forge", "agent.answer", { agentId: "onboard", requestId: needs()?.requestId, answer: a });
    const open = async () => askOf(await r.call<SessionSnapshot>("forge", "session.open", { agentId: "onboard" }));

    // Nothing answered yet: Skip, but nothing to send so far
    expect(needs()?.step).toEqual({ index: 0, total: 5, canBack: false, canSkip: true, canFinish: false, answered: 0 });
    expect((await open()).ui?.media?.[0]).toMatch(/^data:image\/svg\+xml,/);
    await expect(reply(answer([], { finish: true }))).rejects.toMatchObject({ code: "invalid_params" });
    await reply(answer(["Rust"]));
    // A text question says what its field takes; Back brings its text up again.
    expect(needs()).toMatchObject({ kind: "input", options: [], step: { index: 1, input: { type: "textarea" } } });
    await reply(answer([], { text: "Mail on sign-up" }));
    await reply(answer([], { back: true }));
    expect((await open()).ui).toMatchObject({ kind: "editor", initial: "Mail on sign-up" });
    await reply(answer([], { text: "Mail on sign-up, push can wait" }));
    await reply(answer(["Email", "Push"]));
    expect(needs()?.step).toMatchObject({ index: 3, canFinish: true, answered: 3 });
    await reply(answer([], { skip: true }));
    expect(needs()?.step).toMatchObject({ index: 4, answered: 3, input: { type: "number" } });
    await reply(answer([], { back: true }));
    expect(needs()?.step).toMatchObject({ index: 3, answered: 3 });
    expect(needs()?.step?.choices).toBeUndefined();
    await reply(answer([], { skip: true }));
    await reply(answer([], { finish: true }));
    r.clock.advance(300);

    expect(r.state.agents[key]?.column).toBe("running");
    const done = await open();
    expect(done.status).toBe("ok");
    expect(done.view).toMatchObject({ type: "ask", questions: [{ answer: "Rust" }, { answer: "Mail on sign-up, push can wait" }, { answer: "Email, Push" }, { answer: undefined }, { answer: undefined }] });
    expect(done.ui).toBeUndefined();
  });

  test("a deck's cards carry their sides and content; a skipped card comes back unanswered with Undo", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "triage");
    const needs = () => r.state.agents[key]?.needs;
    const reply = (a: Answer) => r.call("forge", "agent.answer", { agentId: "triage", requestId: needs()?.requestId, answer: a });

    expect(needs()?.step).toMatchObject({ index: 0, total: 5, canSkip: true, card: { yes: "Fix", no: "Ignore" } });
    expect(needs()?.step?.card?.content).toContain("versioning");
    await reply(answer(["Fix"]));
    await reply(answer([], { skip: true }));
    await reply(answer([], { back: true }));
    expect(needs()?.step).toMatchObject({ index: 1, answered: 1, card: { yes: "Fix", no: "Ignore" } });
    expect(needs()?.step?.choices).toBeUndefined();
    await reply(answer(["Ignore"]));
    await reply(answer([], { finish: true }));
    r.clock.advance(300);

    const done = askOf(await r.call<SessionSnapshot>("forge", "session.open", { agentId: "triage" }));
    expect(done.view).toMatchObject({ type: "ask", questions: [{ answer: "Fix" }, { answer: "Ignore" }, { answer: undefined }, { answer: undefined }, { answer: undefined }] });
  });

  test("2.13.0: a card's note goes with whatever it gets, counts like an answer, comes back with Undo and shows in the ask's row", async () => {
    const r = rig();
    r.clock.advance(2000);
    const key = agentKey("forge", "triage");
    const step = () => r.state.agents[key]?.needs?.step;
    const reply = (a: Answer) => r.call("forge", "agent.answer", { agentId: "triage", requestId: r.state.agents[key]?.needs?.requestId, answer: a });

    expect(step()).toMatchObject({ canNote: true, canFinish: false });
    await reply(answer([], { skip: true, note: "ask ana first" }));
    expect(step()).toMatchObject({ index: 1, canFinish: true, answered: 1 });
    await reply(answer([], { back: true, note: "from the 20.04 one" }));
    expect(step()).toMatchObject({ index: 0, note: "ask ana first" });
    await reply(answer(["Fix"]));
    expect(step()).toMatchObject({ index: 1, note: "from the 20.04 one", answered: 2 });
    await reply(answer(["Ignore"], { note: "" }));
    await reply(answer([], { finish: true, note: "renews itself since May" }));
    r.clock.advance(300);

    const { view } = askOf(await r.call<SessionSnapshot>("forge", "session.open", { agentId: "triage" }));
    expect(view?.type === "ask" && view.questions.map((q) => q.notes)).toEqual([[{ option: "Fix", text: "ask ana first" }], undefined, [{ option: "Skip", text: "renews itself since May" }], undefined, undefined]);
  });
});

describe("demo: secrets for agents (§3.38)", () => {
  test("a request_secret answered in the app is stored by its size alone: no event carries the value", async () => {
    const r = rig();
    r.clock.advance(5000);
    const value = "demo-token-7f3a91c2e8";
    await r.call("forge", "session.open", { agentId: "scratch" });
    await r.call("forge", "agent.prompt", { agentId: "scratch", text: "Push the image to the registry", images: [], delivery: "auto" });
    for (let i = 0; i < 40 && !r.state.agents[agentKey("forge", "scratch")]?.needs?.secret; i++) r.clock.advance(1000);
    const needs = r.state.agents[agentKey("forge", "scratch")]?.needs;
    expect(needs).toMatchObject({ kind: "confirm", title: "Secret", question: "The agent asks for the secret REGISTRY_TOKEN", options: [], secret: { name: "REGISTRY_TOKEN" } });
    await r.call("forge", "agent.answer", { agentId: "scratch", requestId: needs?.requestId, answer: { choices: [], text: value, cancel: false, chat: false } });
    r.clock.advance(15_000);
    const list = await r.call<{ secrets: unknown[] }>("forge", "agent.secrets", { agentId: "scratch" });
    expect(list.secrets).toMatchObject([{ name: "REGISTRY_TOKEN", size: value.length, source: "requested" }]);
    expect(JSON.stringify(r.events)).not.toContain(value);
  });
});
