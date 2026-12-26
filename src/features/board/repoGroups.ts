import type { AgentView } from "@/core";
import { isChat } from "@/core/chats";
import type { LaneKeys } from "./Kanban";
import { LANES } from "./lanes";

/** A column of Repo grouping: a repository by its name, or one of the two for agents without any. */
export type RepoColumnId = string | null;
/** The agents in folders outside any repository. */
export const NO_REPO = "";
export const CHATS = null;

export interface RepoGroup {
  repo: RepoColumnId;
  /** Its agents by status lane, in the lanes' order. */
  lanes: LaneKeys;
}

/** The one column an agent is in, whatever it works on: none waits for you unseen. */
export function repoColumnOf(a: Pick<AgentView, "repo" | "chat"> | undefined): RepoColumnId {
  return isChat(a) ? CHATS : (a?.repo ?? NO_REPO);
}

const place = (repo: RepoColumnId) => (repo === CHATS ? 2 : repo === NO_REPO ? 1 : 0);

/**
 * The board's lanes by repository: the repositories by name, then the agents in no repository, then the chats. A column has
 * at least one agent: a filter that leaves a repository none leaves its column out.
 */
export function groupByRepo(lanes: LaneKeys, columnOf: (key: string) => RepoColumnId): RepoGroup[] {
  const groups = new Map<RepoColumnId, LaneKeys>();
  for (const { column } of LANES)
    for (const key of lanes[column]) {
      const repo = columnOf(key);
      let its = groups.get(repo);
      if (!its) groups.set(repo, (its = { needs: [], running: [], review: [], done: [] }));
      its[column].push(key);
    }
  return [...groups]
    .map(([repo, its]) => ({ repo, lanes: its }))
    .sort((a, b) => place(a.repo) - place(b.repo) || (a.repo ?? "").localeCompare(b.repo ?? ""));
}
