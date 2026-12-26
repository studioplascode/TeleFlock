import type { AgentView } from "@/core";
import { toastWhile } from "@/design";
import { archiveWithUndo, canReview, setArchived } from "@/features/board/agentActions";
import { reviewAgent } from "@/features/pulls/reviewAgent";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { hostCall } from "../api";

/**
 * What a session offers once its agent finished, as the agent's card on the board does: Review while there is something
 * to look at (a parked agent's workspace may be gone with its pane; an agent that reviewed someone else's pull request
 * for the user has that one), Mark done (its toast has Undo), and Reopen once it is done. Nothing while it works or
 * waits for an answer.
 */
export function finishActions(agent: AgentView | undefined): { review?: () => void; markDone?: () => void; reopen?: () => void } {
  if (agent?.column !== "review" && agent?.column !== "done") return {};
  const { key } = agent;
  return {
    review: canReview(agent) && !agent.parked ? () => reviewAgent(agent) : undefined,
    markDone: agent.column === "review" ? () => void archiveWithUndo([key]) : undefined,
    reopen: agent.column === "done" ? () => void setArchived(key, false).catch(() => {}) : undefined,
  };
}

/** What quitting omp cuts short right now, if anything. */
function cutShort(agent: AgentView): string {
  if (agent.column === "running") return `${agent.name} is working: its turn ends here. `;
  return agent.column === "needs" ? `${agent.name} waits for your answer: its turn ends here. ` : "";
}

/** "Exit omp (keep pane)…": asks first, as `/exit` in the composer does. The page then offers Resume and the pane's terminal. */
export async function exitOmp(agent: AgentView): Promise<void> {
  const ok = await confirmAction({
    title: "Quit omp in this pane?",
    body: `${cutShort(agent)}The herdr pane stays open with its shell. The session stays saved on the host, and Resume goes on with it.`,
    confirmLabel: "Quit omp",
    danger: agent.column === "running" || agent.column === "needs",
  });
  if (ok) await toastWhile("Ending omp…", hostCall(agent.hostId, "agent.stop", { agentId: agent.id, mode: "exit" }, { success: "omp exited" }));
}

/** "Close pane…": asks first. */
export async function closeAgentPane(agent: AgentView): Promise<void> {
  const ok = await confirmAction({
    title: "Close this pane?",
    body: `${cutShort(agent)}omp quits and ${agent.name}'s herdr pane closes. The session stays saved on the host, and Resume goes on with it.`,
    confirmLabel: "Close pane",
    danger: true,
  });
  if (ok) await toastWhile("Closing the pane…", hostCall(agent.hostId, "agent.stop", { agentId: agent.id, mode: "closePane" }, { success: "Pane closed" }));
}
