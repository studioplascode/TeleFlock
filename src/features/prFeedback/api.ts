import { useMemo } from "react";
import { markNotificationsRead, useCore, useNotifications } from "@/core";
import type { PrFeedbackAside, PrFeedbackItem, PrFeedbackPull } from "@/core/gen";
import { hostCall } from "@/features/session/api";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { PR_FEEDBACK_REQUEST, untrustedConfirm } from "./model";

const NO_ITEMS: PrFeedbackItem[] = [];
const NO_PULLS: PrFeedbackPull[] = [];

/**
 * The PR feedback waiting for one agent, the pull requests (issues) followed for it, and how much was put
 * aside for it because too many waited (`HostInfo.prFeedback`).
 */
export function useAgentFeedback(hostId: string, agentId: string): { items: PrFeedbackItem[]; pulls: PrFeedbackPull[]; aside?: PrFeedbackAside } {
  const info = useCore((s) => s.hosts[hostId]?.state.info.prFeedback);
  return useMemo(() => {
    const items = info?.items.filter((i) => i.agentId === agentId) ?? [];
    const pulls = info?.pulls.filter((p) => p.agentId === agentId) ?? [];
    const aside = info?.aside?.find((a) => a.agentId === agentId);
    return { items: items.length ? items : NO_ITEMS, pulls: pulls.length ? pulls : NO_PULLS, ...(aside ? { aside } : {}) };
  }, [info, agentId]);
}

/** Handled here, its notifications (Updates, the bell, the OS) are read on every device. */
function settleNotices(hostId: string, agentId: string): void {
  const ids = useNotifications
    .getState()
    .items.filter((n) => n.hostId === hostId && n.agentId === agentId && !n.read && n.requestId?.startsWith(PR_FEEDBACK_REQUEST))
    .map((n) => n.id);
  markNotificationsRead(hostId, ids);
}

/** Asks before comments that need the user's check go to the agent (`untrustedConfirm`); true when they may. */
export async function maySend(items: readonly PrFeedbackItem[], agentName: string): Promise<boolean> {
  const ask = untrustedConfirm(items, agentName);
  return !ask || confirmAction({ ...ask, confirmLabel: "Send" });
}

/**
 * Send: exactly the items `ids` (the ones shown; what arrived since keeps waiting) as one message; a
 * parked agent resumes with it.
 */
export async function sendFeedback(hostId: string, agentId: string, ids: string[], parked: boolean): Promise<boolean> {
  const r = await hostCall(hostId, "prFeedback.send", { agentId, ids }, { success: parked ? "Reviving it with the feedback" : "Sent to the agent", failure: "Couldn't send the feedback" });
  if (r.ok) settleNotices(hostId, agentId);
  return r.ok;
}

/**
 * Full text: exactly the message Send would hand to the agent for `ids` (`prFeedback.send` as a dry run),
 * nothing sent; undefined when the host couldn't say (a toast says why).
 */
export async function fullText(hostId: string, agentId: string, ids: string[]): Promise<string | undefined> {
  const r = await hostCall(hostId, "prFeedback.send", { agentId, ids, dryRun: true }, { failure: "Couldn't read the full text" });
  return r.ok ? r.value.text : undefined;
}

/** Edit: the items as the message Send would send, for the composer; they leave the waiting list. */
export async function editFeedback(hostId: string, agentId: string, ids: string[]): Promise<string | undefined> {
  const r = await hostCall(hostId, "prFeedback.edit", { agentId, ids }, { failure: "Couldn't take the feedback into the composer" });
  if (!r.ok) return undefined;
  settleNotices(hostId, agentId);
  return r.value.text;
}

export async function dismissFeedback(hostId: string, agentId: string, ids: string[]): Promise<boolean> {
  const r = await hostCall(hostId, "prFeedback.dismiss", { agentId, ids }, { failure: "Couldn't dismiss the feedback" });
  if (r.ok) settleNotices(hostId, agentId);
  return r.ok;
}

/** Pause or resume auto-send for one pull request, or for an issue's comments to the agent started from it. */
export async function pauseAutoSend(hostId: string, pull: PrFeedbackPull, paused: boolean): Promise<boolean> {
  const r = await hostCall(
    hostId,
    "prFeedback.pause",
    { repo: pull.repo, forge: pull.forge, number: pull.number, paused, ...(pull.issue ? { issue: true, agentId: pull.agentId } : {}) },
    { success: paused ? "Auto-send paused" : "Auto-send resumed", failure: paused ? "Couldn't pause auto-send" : "Couldn't resume auto-send" },
  );
  return r.ok;
}
