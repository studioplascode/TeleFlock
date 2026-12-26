import type { HostEntry } from "@/core";
import type { FindingSeverity, PullAdvice, PullAgentReview, PullFinding, PullSet, PullSetRequest, PullSetSummary, ReviewRequest } from "@/core/gen";
import type { Status } from "@/design";

/*
 * Review requests, the pure parts (architecture §6.48; hosts ≥ 0.10.4): someone else's pull request
 * the user was asked to review, which an agent of theirs reviewed first. What the agent advises and
 * found, what the lists say while it is at it, what comes after the approval.
 */

export const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "nit"];

export const SEVERITY: Record<FindingSeverity, { label: string; many: string; tone: Status | "neutral" }> = {
  blocker: { label: "Blocker", many: "blockers", tone: "error" },
  major: { label: "Major", many: "major", tone: "needs-you" },
  minor: { label: "Minor", many: "minor", tone: "review" },
  nit: { label: "Nit", many: "nits", tone: "neutral" },
};

/** `1 blocker, 2 minor`; `nothing found`. */
export function findingsWords(findings: readonly Pick<PullFinding, "severity">[]): string {
  const parts = SEVERITIES.flatMap((s) => {
    const n = findings.filter((f) => f.severity === s).length;
    return n ? [`${n} ${n === 1 ? SEVERITY[s].label.toLowerCase() : SEVERITY[s].many}`] : [];
  });
  return parts.join(", ") || "nothing found";
}

/** What the agent says to the pull request, after its name: `review-142` + `would approve it`. */
export const ADVICE_WORDS: Record<PullAdvice, string> = { approve: "would approve it", changes: "wants changes", comment: "leaves it to you" };
export const ADVICE_TONE: Record<PullAdvice, Status> = { approve: "done", changes: "needs-you", comment: "review" };

/** A request's set in a list, in place of how much of it is reviewed: `would approve it · 2 findings`. */
export function adviceLine(s: Pick<PullSetSummary, "advice" | "findings">): string | undefined {
  if (!s.advice) return undefined;
  const n = s.findings ?? 0;
  return `${ADVICE_WORDS[s.advice]} · ${n === 0 ? "nothing found" : `${n} finding${n === 1 ? "" : "s"}`}`;
}

/** The one pull request of a request's set with its agent's review. */
export function reviewOf(set: Pick<PullSet, "pulls">): PullAgentReview | undefined {
  return set.pulls[0]?.review;
}

/** The pull request got commits its agent has not looked at. */
export function newSince(review: Pick<PullAgentReview, "head"> | undefined, headOid: string | undefined): boolean {
  return !!review?.head && !!headOid && review.head !== headOid;
}

/** The findings of `path`'s lines, for the diff: those on it, in the review's order. */
export function findingsOf(findings: readonly PullFinding[], path: string): PullFinding[] {
  return findings.filter((f) => f.path === path);
}

/** `src/upload/retry.ts:42`. */
export function placeOf(f: Pick<PullFinding, "path" | "line">): string | undefined {
  return f.path && `${f.path}${f.line ? `:${f.line}` : ""}`;
}

/** What became of the agent and its worktree after the approval (the merge, the close). */
export interface ClosingLine {
  text: string;
  /** Under way, over, or the worktree stays. */
  state: "running" | "done" | "kept";
}

export function closingLine(request: Pick<PullSetRequest, "closing">, agentName: string): ClosingLine | undefined {
  const c = request.closing;
  if (!c) return undefined;
  if (!c.done) return { state: "running", text: `${agentName} is marked done, then its worktree goes.` };
  if (c.kept) return { state: "kept", text: c.kept };
  return { state: "done", text: `${agentName} is done, its worktree is gone.` };
}

/** A review request on its host. */
export interface HostRequest extends ReviewRequest {
  hostId: string;
}

/** Those that need the user's word first, then the ones under way; the longest waiting first within each. */
const REQUEST_ORDER: Record<ReviewRequest["state"], number> = { failed: 0, waiting: 0, reviewing: 1, starting: 2, queued: 3 };

/** Every host's review requests no agent has presented yet (`HostInfo.pulls.requests`). */
export function collectRequests(hosts: Readonly<Record<string, Pick<HostEntry, "state"> | undefined>>, order: readonly string[]): HostRequest[] {
  return order
    .flatMap((hostId) => (hosts[hostId]?.state.info.pulls?.requests ?? []).map((r) => ({ ...r, hostId })))
    .sort((a, b) => REQUEST_ORDER[a.state] - REQUEST_ORDER[b.state] || a.at - b.at);
}

/** Same requests: `useCore` re-renders on a change only. */
export function sameRequests(a: readonly HostRequest[], b: readonly HostRequest[]): boolean {
  return (
    a.length === b.length &&
    a.every((r, i) => {
      const t = b[i];
      return !!t && r.hostId === t.hostId && r.repo === t.repo && r.number === t.number && r.state === t.state && r.wait === t.wait && r.error === t.error && r.agentId === t.agentId && r.title === t.title;
    })
  );
}

/** Where a request stands, in one line, and what its button does. */
export interface RequestLine {
  text: string;
  tone: Status | "neutral";
  /** The button that starts its agent. */
  start?: string;
}

export function requestLine(r: Pick<ReviewRequest, "state" | "wait" | "error" | "author" | "agentName">): RequestLine {
  switch (r.state) {
    case "reviewing":
      return { text: `${r.agentName ?? "An agent"} reviews it`, tone: "running" };
    case "starting":
      return { text: "Its agent starts", tone: "running" };
    case "queued":
      return { text: "Next, once another review is through", tone: "neutral" };
    case "failed":
      return { text: r.error ?? "Its agent didn't start", tone: "error", start: "Try again" };
    case "waiting":
      switch (r.wait) {
        case "draft":
          return { text: "A draft: an agent starts once it is ready for review", tone: "neutral", start: "Start now" };
        case "outside":
          return { text: "Its code comes from outside: an agent would only read it and run none of it", tone: "needs-you", start: "Start review" };
        default:
          return { text: "It was open before you switched reviews on", tone: "neutral", start: "Start review" };
      }
  }
}

/**
 * In how many repositories agents review what the user is asked to review; undefined while no
 * connected host can (TeleFlock before 0.10.4).
 */
export function reviewRepos(hosts: Readonly<Record<string, Pick<HostEntry, "state"> | undefined>>, order: readonly string[]): number | undefined {
  const known = order.flatMap((id) => {
    const n = hosts[id]?.state.info.pulls?.reviewRepos;
    return n === undefined ? [] : [n];
  });
  return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}
