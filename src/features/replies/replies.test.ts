import { describe, expect, test } from "bun:test";
import { agentKey } from "@/core/keys";
import { reduceEvents } from "@/core/store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "@/core/store/state";
import { ManualClock } from "@/core/demo/clock";
import { DemoEngine } from "@/core/demo/engine";
import { CHAT_REPO } from "@/core/chats";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { threadKey, useDispatch } from "@/features/dispatch/store";
import { draftText, draftThread, replyForKey } from "./replies";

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

  test("demo: a sure prose question waits in Needs you, options stay in Review; a reply is sent as a message", async () => {
    const r = rig();
    const retries = r.state.agents[key("retries")];
    expect(retries).toMatchObject({ column: "needs", replies: { kind: "continue", sure: true }, needs: { requestId: "reply:retries-1" } });
    expect(retries?.followUps?.map((f) => f.text)).toEqual(["Expose the retry budget in the admin API", "Add a Grafana panel for retried requests"]);
    const purge = r.state.agents[key("purge")];
    expect(purge).toMatchObject({ column: "review", replies: { kind: "options", sure: false } });
    expect(purge?.needs).toBeUndefined();
    // Decide for me neither answers nor declines them: the agent is not waiting on a reply.
    expect(retries?.autoAnswer?.countdown).toBeUndefined();
    expect(retries?.autoAnswer?.decline).toBeUndefined();

    await r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: ["r1"], cancel: false, chat: false } });
    const after = r.state.agents[key("retries")];
    expect(after?.replies).toBeUndefined();
    expect(after?.needs).toBeUndefined();
    // A reply to a turn the agent has moved on from is refused, not sent.
    await expect(r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: ["r2"], cancel: false, chat: false } })).rejects.toMatchObject({ code: "stale" });

    await r.call("agent.followUpsDone", { agentId: "purge", ids: ["fu-purge-1"] });
    expect(r.state.agents[key("purge")]?.followUps?.map((f) => f.id)).toEqual(["fu-purge-2"]);
    await r.call("host.repliesSet", { enabled: false });
    expect(r.state.agents[key("purge")]?.replies).toBeUndefined();
    expect(r.state.hosts.forge?.state.info.replies).toEqual({ enabled: false });
  });

  test("demo: a sure question waits until you act, whatever decide for me's wait; Dismiss puts it back in Review and sends nothing", async () => {
    const r = rig();
    // Decide for me on at its shortest wait: a ★ question would be answered within the minute.
    await r.call("host.autoAnswerSet", { enabled: true, afterSecs: 60, onlyWhenNoApp: false });
    const before = r.state.agents[key("retries")];
    expect(before?.autoAnswer?.policy.enabled).toBe(true);
    r.clock.advance(10 * 60_000);
    const waiting = r.state.agents[key("retries")];
    expect(waiting).toMatchObject({ column: "needs", needs: { requestId: "reply:retries-1" }, replies: { sure: true } });
    expect(waiting?.autoAnswer?.countdown).toBeUndefined();
    expect(waiting?.autoAnswer?.decline).toBeUndefined();
    expect(waiting?.turns).toBe(before?.turns);

    await r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: [], cancel: true, chat: false } });
    r.clock.advance(30_000);
    const dismissed = r.state.agents[key("retries")];
    expect(dismissed?.column).toBe("review");
    expect(dismissed?.needs).toBeUndefined();
    expect(dismissed?.replies).toBeUndefined();
    // Nothing reached the agent (no turn ran), and its follow-ups stay.
    expect(dismissed?.turns).toBe(before?.turns);
    expect(dismissed?.followUps).toHaveLength(2);
    // The turn's one answer is taken: a reply after Dismiss is refused, not sent.
    await expect(r.call("agent.answer", { agentId: "retries", requestId: "reply:retries-1", answer: { choices: ["r1"], cancel: false, chat: false } })).rejects.toMatchObject({ code: "stale" });
  });
});
