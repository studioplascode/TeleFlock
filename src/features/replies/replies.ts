import { CHAT_REPO, isChat } from "@/core/chats";
import type { Agent, FollowUp, NeedsOption, NeedsYou, Workspace } from "@/core/gen";

/**
 * Suggested replies and follow-ups (architecture §6.31, host side §3.42): the pure part. The host
 * sorts the message an agent ended its turn with and offers replies for it as an ask whose request
 * is `reply:<turn>` (`Agent.replies.ask`), answered through `agent.answer`: the host sends the reply
 * as the user's message. They are an offer: the agent rests in Review whatever its message asks, and
 * is never in Needs you for it.
 */

/** The replies to tap for the agent's last message (hosts ≥ 0.10.0); none for a question that offers none. */
export function offeredReplies(agent: Pick<Agent, "replies"> | null | undefined): NeedsYou | undefined {
  const ask = agent?.replies?.ask;
  return ask?.options.length ? ask : undefined;
}

/** The reply a digit picks above an empty composer: 1–9 by place; anything else picks none. */
export function replyForKey(ask: Pick<NeedsYou, "options"> | undefined, key: string): NeedsOption | undefined {
  if (!ask || !/^[1-9]$/.test(key)) return undefined;
  return ask.options[Number(key) - 1];
}

/** `1 follow-up`, `3 follow-ups`. */
export function followUpsLabel(n: number): string {
  return `${n} follow-up${n === 1 ? "" : "s"}`;
}

/** The agent's open follow-ups (none from hosts before 0.10.0). */
export function followUpsOf(agent: Pick<Agent, "followUps"> | null | undefined): readonly FollowUp[] {
  return agent?.followUps ?? [];
}

/**
 * The Dispatch thread an agent's follow-ups are drafted in: its host and its repository's main
 * checkout (a linked worktree's primary workspace; a parked agent's remembered worktree), else the
 * folder it ran in; a chat's go to the host's chat thread.
 */
export function draftThread(
  agent: Pick<Agent, "workspaceId" | "cwd" | "chat" | "parked"> & { hostId: string },
  workspaces: readonly Pick<Workspace, "id" | "repo" | "worktree">[],
): { hostId: string; repo: string } | null {
  if (isChat(agent)) return { hostId: agent.hostId, repo: CHAT_REPO };
  const ws = workspaces.find((w) => w.id === agent.workspaceId);
  const primaryId = ws?.worktree?.primaryWorkspaceId;
  const primary = primaryId ? workspaces.find((w) => w.id === primaryId) : undefined;
  const repo = agent.parked?.worktree?.repoRoot ?? primary?.repo?.root ?? ws?.repo?.root ?? agent.cwd;
  return repo ? { hostId: agent.hostId, repo } : null;
}

/**
 * A follow-up as a Dispatch draft: its words, then where they come from, which the new agent reads
 * too (the draft is edited or sent as it stands).
 */
export function draftText(f: Pick<FollowUp, "text">, from: { name: string; branch?: string; title?: string }): string {
  const where = [from.branch && `branch ${from.branch}`, from.title && `“${from.title}”`].filter(Boolean).join(", ");
  return `${f.text}\n\nLeft for later by ${from.name}${where ? ` (${where})` : ""}.`;
}
