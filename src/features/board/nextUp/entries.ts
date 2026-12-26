import type { AgentView } from "@/core";
import type { PullSetSummary } from "@/core/gen";
import type { WaitingGroup } from "@/features/prFeedback/model";
import { mergeKind } from "@/features/pulls/model";
import { fixOffer } from "@/features/review/fix";
import { isFresh } from "@/features/shell/vocab";
import type { AgentPr } from "../worktreePr";

/*
 * Next up, the pure part (tested in `entries.test.ts`): which agents wait for the user's next step without having asked
 * for it, the one thing left to do on each, and their order. What Needs you shows never appears here, nor what only
 * waits for a time or another agent.
 */

/** What is left to do on an agent. */
export type Left =
  /** Its pull request is green and merges cleanly. */
  | "merge"
  /** It ended its turn on a question. */
  | "question"
  /** Its turn was cut off, or its omp ended, and it won't go on by itself. */
  | "cutOff"
  /** Checks failed on its pull request. */
  | "checks"
  /** Comments on its pull requests, or on the issue it came from, wait to be sent to it. */
  | "comments"
  /** Its pull request conflicts with its base, or is behind it. */
  | "conflicts"
  /** It presented pull requests for review. */
  | "pulls"
  | "commit"
  | "push"
  /** Its pull request is merged or closed. */
  | "shipped"
  /** It changed files. */
  | "review"
  /** It changed none: what it says is the result. */
  | "read";

/** One tap finishes it (0), one tap sets it going again (1), it needs a look (2). */
export type Rank = 0 | 1 | 2;

const RANK: Record<Left, Rank> = {
  merge: 0,
  question: 1,
  cutOff: 1,
  checks: 1,
  comments: 1,
  conflicts: 1,
  pulls: 2,
  commit: 2,
  push: 2,
  shipped: 2,
  review: 2,
  read: 2,
};

/** What the board knows of an agent in Review, as far as Next up reads it. */
export interface Facts extends AgentPr {
  agent: AgentView;
  /** Its checkout: its linked worktree, else its workspace's folder. */
  cwd?: string;
  /** Changed files in its checkout that aren't committed. */
  dirty: number;
  /** Its commits that aren't pushed. */
  ahead: number;
  /** Comments that wait to be sent to it. */
  comments?: WaitingGroup;
  /** The sets of pull requests it presented that wait for a review, the longest waiting first. */
  sets: readonly PullSetSummary[];
}

/** An agent in Next up. */
export interface Entry extends Facts {
  key: string;
  left: Left;
  rank: Rank;
  /** Since when it waits (host clock). */
  since: number;
}

/** What is left to do on an agent; null when nothing is that Next up shows. */
export function leftOn({ agent: a, dirty, ahead, pr, shipped, comments, sets }: Facts): Left | null {
  if (a.column !== "review" || isFresh(a)) return null;
  // A ticket that isn't by hand goes on by itself. An ended agent has none while herdr is down: it comes back once that runs.
  if (a.autoResume) return a.autoResume.status === "manual" ? "cutOff" : null;
  if (a.parked) return null;
  if (a.replies) return "question";
  if (a.omp?.retryable) return "cutOff";
  // Its own subagents and background jobs wake it when they are done: only what others ask of it is for the user now.
  const atWork = !!a.omp?.subagents?.live || !!a.omp?.jobs?.running;
  const fix = atWork ? undefined : fixOffer(pr);
  if (fix?.green) return "checks";
  if (comments) return "comments";
  if (fix?.rebase) return "conflicts";
  if (sets.length > 0) return "pulls";
  if (atWork) return null;
  // As on its card: uncommitted and unpushed work comes before the pull request.
  if (dirty > 0) return "commit";
  if (ahead > 0) return "push";
  if (shipped) return "shipped";
  if (pr?.checks?.pending) return null;
  if (pr && mergeKind(pr) === "ready") return "merge";
  return a.repo && (a.diff?.files ?? 0) > 0 ? "review" : "read";
}

/**
 * The entries of Next up, in its order: what one tap finishes, then what one tap sets going again, then what needs a
 * look. In each the longest wait first.
 */
export function entriesOf(facts: readonly Facts[]): Entry[] {
  const entries = facts.flatMap((f): Entry[] => {
    const left = leftOn(f);
    const { agent: a } = f;
    return left ? [{ ...f, key: a.key, left, rank: RANK[left], since: a.parked?.ended?.at ?? a.autoResume?.since ?? a.stateSince }] : [];
  });
  return entries.sort((a, b) => a.rank - b.rank || a.since - b.since || a.agent.name.localeCompare(b.agent.name) || a.key.localeCompare(b.key));
}
