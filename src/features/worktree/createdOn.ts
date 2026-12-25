import type { HostState, WorktreeCreated, WorktreeCreateParams } from "@/core/gen";

/**
 * The worktree `params` asked for as the host's board shows it, when the host's answer to `worktree.create` never came;
 * with an agent asked for, once that runs. `known`: the workspaces there were before, which are none of it.
 */
export function createdOn(host: HostState, params: Pick<WorktreeCreateParams, "branch" | "agent">, known: ReadonlySet<string>): WorktreeCreated | undefined {
  const ws = host.workspaces.find((w) => w.worktree?.branch === params.branch && !known.has(w.id));
  if (!ws) return undefined;
  const agent = host.agents.find((a) => a.workspaceId === ws.id && !a.parked);
  if (params.agent && !agent) return undefined;
  return {
    workspaceId: ws.id,
    path: ws.worktree?.path ?? ws.cwd,
    branch: params.branch,
    ...(agent ? { agent: { agentId: agent.id, paneId: agent.paneId, workspaceId: ws.id } } : {}),
  };
}
