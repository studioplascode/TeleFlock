import { useMemo } from "react";
import { markNotificationsRead, useCore, useNotifications } from "@/core";
import type { PrFeedbackItem, PrFeedbackPull } from "@/core/gen";
import { hostCall } from "@/features/session/api";
import { PR_FEEDBACK_REQUEST } from "./model";

const NO_ITEMS: PrFeedbackItem[] = [];
const NO_PULLS: PrFeedbackPull[] = [];

/** The PR feedback waiting for one agent and the pull requests followed for it (`HostInfo.prFeedback`). */
export function useAgentFeedback(hostId: string, agentId: string): { items: PrFeedbackItem[]; pulls: PrFeedbackPull[] } {
  const info = useCore((s) => s.hosts[hostId]?.state.info.prFeedback);
  return useMemo(() => {
    const items = info?.items.filter((i) => i.agentId === agentId) ?? [];
    const pulls = info?.pulls.filter((p) => p.agentId === agentId) ?? [];
    return { items: items.length ? items : NO_ITEMS, pulls: pulls.length ? pulls : NO_PULLS };
  }, [info, agentId]);
}

/** How many pieces of feedback wait for the agent (the board card's chip). */
export function useFeedbackCount(hostId: string, agentId: string): number {
  return useCore((s) => s.hosts[hostId]?.state.info.prFeedback?.items.filter((i) => i.agentId === agentId).length ?? 0);
}

/** Handled here, its notifications (Updates, the bell, the OS) are read on every device. */
function settleNotices(hostId: string, agentId: string): void {
  const ids = useNotifications
    .getState()
    .items.filter((n) => n.hostId === hostId && n.agentId === agentId && !n.read && n.requestId?.startsWith(PR_FEEDBACK_REQUEST))
    .map((n) => n.id);
  markNotificationsRead(hostId, ids);
}

/** Send: the items (all of the agent's when `ids` is empty) as one message; a parked agent resumes with it. */
export async function sendFeedback(hostId: string, agentId: string, ids: string[], parked: boolean): Promise<boolean> {
  const r = await hostCall(hostId, "prFeedback.send", { agentId, ids }, { success: parked ? "Reviving it with the feedback" : "Sent to the agent", failure: "Couldn't send the PR feedback" });
  if (r.ok) settleNotices(hostId, agentId);
  return r.ok;
}

/** Edit: the items as the message Send would send, for the composer; they leave the waiting list. */
export async function editFeedback(hostId: string, agentId: string, ids: string[]): Promise<string | undefined> {
  const r = await hostCall(hostId, "prFeedback.edit", { agentId, ids }, { failure: "Couldn't take the PR feedback into the composer" });
  if (!r.ok) return undefined;
  settleNotices(hostId, agentId);
  return r.value.text;
}

export async function dismissFeedback(hostId: string, agentId: string, ids: string[]): Promise<boolean> {
  const r = await hostCall(hostId, "prFeedback.dismiss", { agentId, ids }, { failure: "Couldn't dismiss the PR feedback" });
  if (r.ok) settleNotices(hostId, agentId);
  return r.ok;
}

/** Pause or resume auto-send for one pull request. */
export async function pauseAutoSend(hostId: string, pull: PrFeedbackPull, paused: boolean): Promise<boolean> {
  const r = await hostCall(
    hostId,
    "prFeedback.pause",
    { repo: pull.repo, forge: pull.forge, number: pull.number, paused },
    { success: paused ? "Auto-send paused" : "Auto-send resumed", failure: paused ? "Couldn't pause auto-send" : "Couldn't resume auto-send" },
  );
  return r.ok;
}
