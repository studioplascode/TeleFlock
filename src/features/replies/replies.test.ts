import { describe, expect, test } from "bun:test";
import { selectAgentKeys } from "@/core/hooks";
import { agentKey } from "@/core/keys";
import { reduceEvents } from "@/core/store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "@/core/store/state";
import { ManualClock } from "@/core/demo/clock";
import { DemoEngine } from "@/core/demo/engine";
import { CHAT_REPO } from "@/core/chats";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { threadKey, useDispatch } from "@/features/dispatch/store";
import { draftText, draftThread, offeredReplies, replyForKey } from "./replies";

// Dispatch's drafts persist to localStorage, which bun doesn't provide: an in-memory stand-in.
memoryLocalStorage();

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async <T = unknown>(method: string, params: unknown = {}, host = "forge"): Promise<T> => {
    const p = engine.callHost(host, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  clock.advance(3000);
  return { clock, call, get state() { return state; } };
}

const key = (id: string) => agentKey("forge", id);

describe("suggested replies", () => {
  test("1–9 pick a reply by its place, nothing else does", () => {
    const ask = { options: [{ id: "r1", label: "Yes, go ahead", recommended: false, tone: "primary" as const }, { id: "r2", label: "No, stop here", recommended: false, tone: "neutral" as const }] };
    expect(replyForKey(ask, "2")?.label).toBe("No, stop here");
    expect(replyForKey(ask, "3")).toBeUndefined();
    expect(replyForKey(ask, "0")).toBeUndefined();
    expect(replyForKey(ask, "a")).toBeUndefined();
    expect(replyForKey(undefined, "1")).toBeUndefined();
  });

  test("demo: an agent whose turn ends on a question rests in Review: not in Needs you, not in the Inbox, not counted in the badge", () => {
    const r = rig();
    for (const id of ["retries", "purge"]) {
      const a = r.state.agents[key(id)];
      expect(a?.column).toBe("review");
      expect(a?.needs).toBeUndefined();
      expect(offeredReplies(a)?.requestId).toBe(`reply:${id}-1`);
    }
    // What the Inbox lists, Answer next goes through and the badges count.
    const waiting = selectAgentKeys(r.state, { column: "needs" });
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting).not.toContain(key("retries"));
    expect(waiting).not.toContain(key("purge"));
  });

  test("a question that offers no replies has none to tap", () => {
    const agent = { replies: { kind: "info" as const, sure: false, ask: { kind: "ask" as const, since: 1, title: "Question", question: "Which port?", options: [], multi: false, allowOther: true, allowChat: false, answerable: true } } };
    expect(offeredReplies(agent)).toBeUndefined();
    expect(offeredReplies({})).toBeUndefined();
  });

  test("follow-ups are drafted in the repository's main checkout thread, a chat's in the chat thread", () => {
    const workspaces = [
      { id: "w1", repo: { root: "/r/app", name: "app" } },
      { id: "w4", repo: { root: "/wt/app/fix", name: "app" }, worktree: { path: "/wt/app/fix", primaryWorkspaceId: "w1" } },
    ] as Parameters<typeof draftThread>[1];
    expect(draftThread({ hostId: "h", workspaceId: "w4", cwd: "/wt/app/fix" }, workspaces)).toEqual({ hostId: "h", repo: "/r/app" });
    // A parked agent's workspace is gone: its remembered worktree names the main checkout.
    const parked = { at: 1, sessionFile: "/s.jsonl", worktree: { path: "/wt/app/old", repoRoot: "/r/app" } };
    expect(draftThread({ hostId: "h", workspaceId: "", cwd: "/wt/app/old", parked }, workspaces)).toEqual({ hostId: "h", repo: "/r/app" });
    expect(draftThread({ hostId: "h", workspaceId: "", chat: true }, workspaces)).toEqual({ hostId: "h", repo: CHAT_REPO });
    expect(draftText({ text: "Add a Grafana panel" }, { name: "retries", branch: "main", title: "Retry upstream calls" })).toBe(
      "Add a Grafana panel\n\nLeft for later by retries (branch main, “Retry upstream calls”).",
    );
  });

  test("Dispatch keeps drafts per thread until sent, edited or deleted", () => {
    const k = threadKey("h", "/r/app");
    useDispatch.getState().addDrafts(k, [
      { id: "d1", text: "one", createdAt: 1 },
      { id: "d2", text: "two", createdAt: 2 },
    ]);
    useDispatch.getState().removeDraft(k, "d1");
    expect(useDispatch.getState().drafts[k]?.map((d) => d.text)).toEqual(["two"]);
    useDispatch.getState().removeDraft(k, "d2");
    expect(useDispatch.getState().drafts[k]).toBeUndefined();
  });

  test("demo: a reply is sent as a message, once per turn; follow-ups go when done, everything when switched off", async () => {
    const r = rig();
    const retries = r.state.agents[key("retries")];
    expect(retries?.followUps?.map((f) => f.text)).toEqual(["Expose the retry budget in the admin API", "Add a Grafana panel for retried requests"]);

    await r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: ["r1"], cancel: false, chat: false } });
    expect(r.state.agents[key("retries")]?.replies).toBeUndefined();
    // A reply to a turn the agent has moved on from is refused, not sent.
    await expect(r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: ["r2"], cancel: false, chat: false } })).rejects.toMatchObject({ code: "stale" });

    await r.call("agent.followUpsDone", { agentId: "purge", ids: ["fu-purge-1"] });
    expect(r.state.agents[key("purge")]?.followUps?.map((f) => f.id)).toEqual(["fu-purge-2"]);
    await r.call("host.repliesSet", { enabled: false });
    expect(r.state.agents[key("purge")]?.replies).toBeUndefined();
    expect(r.state.hosts.forge?.state.info.replies).toEqual({ enabled: false });
  });

  test("demo: replies stay on offer in Review while the agent rests; decide for me and other devices leave them alone", async () => {
    const r = rig();
    // Decide for me on at its shortest wait: a ★ question would be answered within the minute.
    await r.call("host.autoAnswerSet", { enabled: true, afterSecs: 60, onlyWhenNoApp: false });
    const before = r.state.agents[key("retries")];
    expect(before?.autoAnswer?.policy.enabled).toBe(true);
    r.clock.advance(3 * 60_000);
    const after = r.state.agents[key("retries")];
    expect(after).toMatchObject({ column: "review", replies: { ask: { requestId: "reply:retries-1" } } });
    expect(after?.needs).toBeUndefined();
    expect(after?.turns).toBe(before?.turns);
  }, 30_000);
});
