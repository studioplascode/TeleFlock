import { create } from "zustand";
import { core, getAgentViews, getWorkspacesSnapshot, navigate, parseAgentKey } from "@/core";
import type { Answer, FollowUp, NeedsOption, NeedsYou } from "@/core/gen";
import { toast } from "@/design";
import { answerAgent, reportError } from "@/features/board/agentActions";
import { type DispatchDraft, threadKey, useDispatch } from "@/features/dispatch/store";
import { optionAnswer } from "@/features/inbox/answers";
import { haptic } from "@/features/shell/haptics";
import { ACTIONS } from "@/features/shell/vocab";
import { draftText, draftThread, followUpsOf } from "./replies";

/** A reply on its way from the composer's strip (a tap or a key), per agent: one per turn. */
interface ReplySend {
  requestId: string;
  label: string;
  done: boolean;
  /** Dismiss, not a reply: the card goes back to Review and nothing is sent. */
  dismissed: boolean;
}

export const useReplySends = create<{ sends: Record<string, ReplySend>; put(key: string, s: ReplySend | null): void }>()((set) => ({
  sends: {},
  put: (key, s) =>
    set((st) => {
      const sends = { ...st.sends };
      if (s) sends[key] = s;
      else delete sends[key];
      return { sends };
    }),
}));

/**
 * Sends a suggested reply (`agent.answer` of its `reply:<turn>` request: the host sends its words
 * as the user's message). Once per turn: a second tap or key while it goes is ignored.
 */
export function sendReply(agentKey: string, ask: Pick<NeedsYou, "requestId">, option: Pick<NeedsOption, "id" | "label">): Promise<void> {
  return answerOnce(agentKey, ask.requestId, option.label, { ...optionAnswer(option.id), chat: false }, false);
}

/**
 * Dismiss: the question leaves Needs you and the card goes back to Review (`agent.answer` cancel of
 * its `reply:<turn>` request: the host drops the replies, nothing reaches the agent). It takes the
 * turn's one answer, as a reply does.
 */
export function dismissReply(agentKey: string, ask: Pick<NeedsYou, "requestId">): Promise<void> {
  return answerOnce(agentKey, ask.requestId, ACTIONS.dismissReply.label, { choices: [], cancel: true, chat: false }, true);
}

async function answerOnce(agentKey: string, requestId: string | undefined, label: string, answer: Answer, dismissed: boolean): Promise<void> {
  if (!requestId) return;
  const { sends, put } = useReplySends.getState();
  if (sends[agentKey]?.requestId === requestId) return;
  put(agentKey, { requestId, label, done: false, dismissed });
  try {
    await answerAgent(agentKey, requestId, answer);
    put(agentKey, { requestId, label, done: true, dismissed });
  } catch {
    // answerAgent toasted why; the chips come back for another try.
    put(agentKey, null);
  }
}

/** `agent.followUpsDone`: the follow-ups leave the agent on every device. False (after a toast) when the host refused. */
export async function followUpsDone(agentKey: string, ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const { hostId, agentId } = parseAgentKey(agentKey);
  try {
    await core.host(hostId).call("agent.followUpsDone", { agentId, ids: [...ids] });
    return true;
  } catch (err) {
    reportError("Couldn't update the follow-ups", err);
    return false;
  }
}

/**
 * Do now: the follow-up goes to this agent as a message, queued as a follow-up while it works; a
 * parked agent resumes with it (its follow-up is settled first, while the agent is still the one
 * on the board).
 */
export async function doNow(agentKey: string, f: Pick<FollowUp, "id" | "text">): Promise<boolean> {
  const agent = getAgentViews().find((a) => a.key === agentKey);
  const { hostId, agentId } = parseAgentKey(agentKey);
  const parked = !!agent?.parked;
  if (parked && !(await followUpsDone(agentKey, [f.id]))) return false;
  try {
    await core.host(hostId).call("agent.prompt", { agentId, text: f.text, images: [], delivery: agent?.column === "running" ? "followUp" : "auto" });
  } catch (err) {
    reportError(`Couldn't send it to ${agent?.name ?? "the agent"}`, err);
    return false;
  }
  haptic("success");
  if (!parked) void followUpsDone(agentKey, [f.id]);
  return true;
}

/** Dispatch, on the thread `thread` (its host and repository). */
export function openDrafts(thread: { hostId: string; repo: string }): void {
  useDispatch.getState().select(thread.hostId, thread.repo);
  navigate({ name: "dispatch" });
}

/**
 * Draft in Dispatch: each follow-up becomes an unsent draft in the agent's repository thread (a
 * chat's: the host's chat thread), and leaves the agent. Returns how many were drafted.
 */
export async function draftInDispatch(agentKey: string, items: readonly Pick<FollowUp, "id" | "text">[], opts: { toast?: boolean } = {}): Promise<number> {
  const agent = getAgentViews().find((a) => a.key === agentKey);
  if (!agent || items.length === 0) return 0;
  const workspaces = getWorkspacesSnapshot()
    .filter((w) => w.hostId === agent.hostId)
    .map((w) => w.ws);
  const thread = draftThread(agent, workspaces);
  if (!thread) {
    toast({ title: "Nowhere to draft it", description: `${agent.name} has no folder TeleFlock knows.`, status: "error" });
    return 0;
  }
  const now = Date.now();
  const drafts: DispatchDraft[] = items.map((f, i) => ({
    id: `draft-${f.id}-${now}`,
    text: draftText(f, { name: agent.name, branch: agent.branch, title: agent.title }),
    from: agent.name,
    createdAt: now + i,
  }));
  useDispatch.getState().addDrafts(threadKey(thread.hostId, thread.repo), drafts);
  haptic("success");
  void followUpsDone(
    agentKey,
    items.map((f) => f.id),
  );
  if (opts.toast !== false) {
    toast({ title: `${drafts.length === 1 ? "1 draft" : `${drafts.length} drafts`} in Dispatch`, status: "done", action: { label: "Open", onClick: () => openDrafts(thread) } });
  }
  return drafts.length;
}

/**
 * Mark done's "Keep N as drafts": the open follow-ups of every agent just marked done become
 * Dispatch drafts. `null` when none of them has any.
 */
export function keepAsDrafts(keys: readonly string[]): { label: string; onClick: () => void } | null {
  const agents = getAgentViews().filter((a) => keys.includes(a.key) && followUpsOf(a).length > 0);
  const n = agents.reduce((sum, a) => sum + followUpsOf(a).length, 0);
  if (n === 0) return null;
  return {
    label: `Keep ${n} as draft${n === 1 ? "" : "s"}`,
    onClick: () => {
      void Promise.all(agents.map((a) => draftInDispatch(a.key, followUpsOf(a), { toast: false }))).then((counts) => {
        const drafted = counts.reduce((s, c) => s + c, 0);
        if (drafted === 0) return;
        const first = agents[0];
        const thread = first && draftThread(first, getWorkspacesSnapshot().filter((w) => w.hostId === first.hostId).map((w) => w.ws));
        toast({
          title: `${drafted === 1 ? "1 draft" : `${drafted} drafts`} in Dispatch`,
          status: "done",
          ...(thread ? { action: { label: "Open", onClick: () => openDrafts(thread) } } : {}),
        });
      });
    },
  };
}
