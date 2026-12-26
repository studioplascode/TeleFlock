import { type AgentView, getHostStates, navigate, useCore } from "@/core";
import type { PullSetSummary } from "@/core/gen";
import { waits } from "./model";

type Whose = Pick<AgentView, "hostId" | "id">;

/** Someone else's pull request the agent reviewed for the user, who has yet to decide about it (`PullSet.request`). */
function requestOf(sets: readonly PullSetSummary[] | undefined, agent: Pick<AgentView, "id">): PullSetSummary | undefined {
  return sets?.find((s) => s.agentId === agent.id && s.request && waits(s));
}

/** What the button that opens an agent's work says instead of "Review" while such a pull request waits: "Review #142". */
export function useReviewLabel({ hostId, id }: Whose): string | undefined {
  const n = useCore((s) => requestOf(s.hosts[hostId]?.state.info.pulls?.sets, { id })?.numbers[0]);
  return n === undefined ? undefined : `Review #${n}`;
}

/** Where the user judges the agent's work: the pull request it reviewed for them, else its worktree's Review. */
export function reviewAgent(agent: Whose & Pick<AgentView, "workspaceId">): void {
  const { hostId, workspaceId } = agent;
  const set = requestOf(getHostStates()[hostId]?.info.pulls?.sets, agent);
  navigate(set ? { name: "pulls", hostId, setId: set.id } : { name: "review", hostId, workspaceId });
}
