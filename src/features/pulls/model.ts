import type { HostEntry } from "@/core";
import type { CheckBucket, Forge, MergeMethod, PullApprovals, PullCheck, PullEdge, PullEntry, PullInstructions, PullOverlap, PullRepo, PullRequest, PullSet, PullSetSummary } from "@/core/gen";
import type { Status } from "@/design";

/*
 * Pull request review, the pure parts (architecture §6.29): the sets every host shows, what one
 * pull request's CI and mergeability say, what a merge order breaks and which of the set's pull
 * requests may conflict in it, what can be merged now. GitLab merge requests (hosts ≥ 0.10.0) use
 * the same parts in GitLab's words (`forgeWords`).
 */

/** How a forge names what a set holds. */
export interface ForgeWords {
  /** `GitHub` | `GitLab`. */
  site: string;
  /** `pull request` | `merge request`. */
  noun: string;
  /** `#` | `!`: `#12`, `!12`. */
  sigil: string;
}

const GITHUB_WORDS: ForgeWords = { site: "GitHub", noun: "pull request", sigil: "#" };
const GITLAB_WORDS: ForgeWords = { site: "GitLab", noun: "merge request", sigil: "!" };

/** A set's forge in words: GitHub's pull requests (`#12`), GitLab's merge requests (`!12`). Absent is GitHub (and every host before 0.10.0). */
export function forgeWords(forge: Forge | undefined): ForgeWords {
  return forge === "gitlab" ? GITLAB_WORDS : GITHUB_WORDS;
}

/** `1 pull request`, `3 merge requests`. */
export function countWords(w: ForgeWords, n: number): string {
  return `${n} ${w.noun}${n === 1 ? "" : "s"}`;
}

/** Whether a host reviews GitLab merge requests too (glab is installed there, TeleFlock 0.10.0 or newer). */
export function hostReviewsMergeRequests(host: Pick<HostEntry, "state"> | undefined): boolean {
  return !!host?.state.info.pulls?.forges?.some((f) => f.forge === "gitlab" && f.installed);
}

/** A set as the lists show it: its summary, on its host. */
export interface HostSet extends PullSetSummary {
  hostId: string;
}

/**
 * Every host's sets (`HostInfo.pulls`, hosts ≥ 0.10.0), in the hosts' order: the user's turn first,
 * oldest first (the longest waiting at the top, as the Inbox orders questions), then the rest,
 * newest first.
 */
export function collectSets(hosts: Readonly<Record<string, Pick<HostEntry, "state"> | undefined>>, order: readonly string[]): HostSet[] {
  const all = order.flatMap((hostId) => (hosts[hostId]?.state.info.pulls?.sets ?? []).map((s) => ({ ...s, hostId })));
  const waiting = all.filter((s) => s.status === "review").sort((a, b) => a.updatedAt - b.updatedAt);
  const rest = all.filter((s) => s.status !== "review").sort((a, b) => b.updatedAt - a.updatedAt);
  return [...waiting, ...rest];
}

/** Same sets (ids, statuses, versions, reviews): `useCore` re-renders on a change only. */
export function sameSets(a: readonly HostSet[], b: readonly HostSet[]): boolean {
  return a.length === b.length && a.every((s, i) => {
    const t = b[i];
    return !!t && s.hostId === t.hostId && s.id === t.id && s.status === t.status && s.version === t.version && s.reviewed === t.reviewed && s.updatedAt === t.updatedAt && s.title === t.title;
  });
}

/** Whether a host reviews pull requests (its daemon publishes `HostInfo.pulls`). */
export function hostReviewsPulls(host: Pick<HostEntry, "state"> | undefined): boolean {
  return !!host?.state.info.pulls;
}

export type Ci = "pass" | "fail" | "pending" | "none";

/** One word for a pull request's checks: any failed (or cancelled) → fail, else any running → pending. */
export function ciOf(pr: Pick<PullRequest, "checksSummary">): Ci {
  const s = pr.checksSummary;
  if (!s) return "none";
  if (s.failed > 0) return "fail";
  if (s.pending > 0) return "pending";
  return "pass";
}

export const CI_STATUS: Record<Ci, Status> = { pass: "done", fail: "error", pending: "running", none: "idle" };

export function ciWords(pr: Pick<PullRequest, "checksSummary">): string {
  const s = pr.checksSummary;
  if (!s) return "No checks";
  const parts: string[] = [];
  if (s.failed) parts.push(`${s.failed} failed`);
  if (s.pending) parts.push(`${s.pending} running`);
  if (s.passed) parts.push(`${s.passed} passed`);
  return parts.join(" · ");
}

const BUCKET_ORDER: Record<CheckBucket, number> = { fail: 0, cancel: 1, pending: 2, pass: 3, skipping: 4 };

/** Checks as a reviewer reads them: failed first, then cancelled, running, passed, skipped; by name within. */
export function sortChecks(checks: readonly PullCheck[]): PullCheck[] {
  return [...checks].sort((a, b) => BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] || a.name.localeCompare(b.name));
}

export type MergeKind = "merged" | "closed" | "draft" | "conflicts" | "behind" | "blocked" | "unstable" | "ready" | "unknown";

/** Where a pull request stands for merging, from GitHub's state and `mergeStateStatus`. */
export function mergeKind(pr: Pick<PullRequest, "state" | "draft" | "mergeable" | "mergeState">): MergeKind {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  if (pr.draft) return "draft";
  if (pr.mergeable === false || pr.mergeState === "DIRTY") return "conflicts";
  if (pr.mergeState === "BEHIND") return "behind";
  if (pr.mergeState === "BLOCKED") return "blocked";
  if (pr.mergeState === "UNSTABLE") return "unstable";
  if (pr.mergeState === "CLEAN" || pr.mergeState === "HAS_HOOKS") return "ready";
  return "unknown";
}

export const MERGE_WORDS: Record<MergeKind, string> = {
  merged: "Merged",
  closed: "Closed",
  draft: "Draft",
  conflicts: "Conflicts with its base",
  behind: "Behind its base",
  blocked: "Blocked by branch protection",
  unstable: "Mergeable, checks not all green",
  ready: "Ready to merge",
  unknown: "GitHub is checking mergeability",
};

const GITLAB_MERGE_WORDS: Record<MergeKind, string> = {
  ...MERGE_WORDS,
  conflicts: "Conflicts with its target branch",
  behind: "Needs a rebase onto its target",
  blocked: "Blocked: pipeline, approvals or threads",
  unknown: "GitLab is checking mergeability",
};

/** Where a pull request (merge request) stands for merging, in its forge's words. */
export function mergeWords(kind: MergeKind, forge?: Forge): string {
  return (forge === "gitlab" ? GITLAB_MERGE_WORDS : MERGE_WORDS)[kind];
}

export const MERGE_STATUS: Record<MergeKind, Status> = {
  merged: "done",
  closed: "idle",
  draft: "idle",
  conflicts: "error",
  behind: "needs-you",
  blocked: "needs-you",
  unstable: "review",
  ready: "done",
  unknown: "running",
};

/** What the merge button offers now: merge at once, or auto-merge (GitHub: merge when checks pass; GitLab: when the pipeline succeeds), and why neither. */
export interface MergeOffer {
  now: boolean;
  auto: boolean;
  why?: string;
}

export function mergeOffer(pr: Pick<PullRequest, "state" | "draft" | "mergeable" | "mergeState" | "checksSummary" | "autoMerge">, forge?: Forge): MergeOffer {
  const kind = mergeKind(pr);
  const gitlab = forge === "gitlab";
  if (kind === "merged" || kind === "closed") return { now: false, auto: false, why: mergeWords(kind, forge) };
  if (kind === "draft") return { now: false, auto: false, why: `A draft can't be merged: mark it ready on ${forgeWords(forge).site} first` };
  if (kind === "conflicts") return { now: false, auto: false, why: gitlab ? "It conflicts with its target branch: ask the agent to rebase it" : "It conflicts with its base: ask the agent to rebase it" };
  if (pr.autoMerge) return { now: false, auto: false, why: gitlab ? "It merges when its pipeline succeeds" : "Auto-merge is on: it merges when its checks pass" };
  // GitLab merges no branch that needs a rebase first, not even once its pipeline passed.
  if (gitlab && kind === "behind") return { now: false, auto: false, why: "GitLab needs the branch rebased first: tell the agent" };
  if (kind === "ready" || (kind === "unstable" && ciOf(pr) !== "pending")) return { now: true, auto: false };
  // Waiting for checks, reviews or an update: GitHub (GitLab) can merge it once they are there.
  return { now: false, auto: true, why: kind === "unknown" ? mergeWords("unknown", forge) : undefined };
}

/** The methods a repository allows (GitLab merges or squashes: no rebase merge), in GitHub's order. */
export function mergeMethods(repo: Pick<PullRepo, "methods"> | undefined, forge?: Forge): MergeMethod[] {
  if (repo?.methods.length) return repo.methods;
  return forge === "gitlab" ? ["merge", "squash"] : ["squash", "merge", "rebase"];
}

/** The method the merge menu starts at: the repository's default when it allows it, else its first. */
export function defaultMethod(repo: Pick<PullRepo, "methods" | "defaultMethod"> | undefined, forge?: Forge): MergeMethod {
  const allowed = mergeMethods(repo, forge);
  return repo?.defaultMethod && allowed.includes(repo.defaultMethod) ? repo.defaultMethod : (allowed[0] as MergeMethod);
}

export const METHOD_WORDS: Record<MergeMethod, string> = { squash: "Squash and merge", merge: "Create a merge commit", rebase: "Rebase and merge" };

/** A merge method in its forge's words: GitLab's project merge method (merge commit, semi-linear or fast-forward) decides what "Merge" makes. */
export function methodWords(m: MergeMethod, forge?: Forge): string {
  return forge === "gitlab" && m === "merge" ? "Merge" : METHOD_WORDS[m];
}

/** GitLab's approvals in words: `Approved`, `Approved 1 of 2`, `Needs 2 approvals`; nothing while none are required or given. */
export function approvalWords(a: PullApprovals | undefined): { text: string; approved: boolean } | undefined {
  if (!a) return undefined;
  if (a.left > 0) {
    const given = Math.max(0, a.required - a.left);
    return { text: given > 0 ? `Approved ${given} of ${a.required}` : `Needs ${a.required} approval${a.required === 1 ? "" : "s"}`, approved: false };
  }
  if (a.approved && (a.required > 0 || a.by.length > 0)) return { text: "Approved", approved: true };
  return undefined;
}

/** The edges an order breaks: `after` comes before its `before`. */
export function orderProblems(order: readonly number[], edges: readonly PullEdge[]): PullEdge[] {
  const at = (n: number) => order.indexOf(n);
  return edges.filter((e) => at(e.before) >= 0 && at(e.after) >= 0 && at(e.after) < at(e.before));
}

/** One pull request's possible conflict in an order: it merges after `first`, and both change `files`. */
export interface OrderConflict {
  number: number;
  first: number;
  files: string[];
  more: number;
}

/** For each overlap, whichever of the two merges second in `order` may conflict. */
export function conflictsInOrder(order: readonly number[], overlaps: readonly PullOverlap[]): OrderConflict[] {
  return overlaps.flatMap((o) => {
    const a = order.indexOf(o.a);
    const b = order.indexOf(o.b);
    if (a < 0 || b < 0) return [];
    const [first, second] = a < b ? [o.a, o.b] : [o.b, o.a];
    return [{ number: second, first, files: o.files, more: o.more }];
  });
}

/** A review given at another head than the pull request's now: "changed since you reviewed it". */
export function reviewMoved(entry: Pick<PullEntry, "reviewedHead">, pr: Pick<PullRequest, "headOid"> | undefined): boolean {
  return !!entry.reviewedHead && !!pr?.headOid && entry.reviewedHead !== pr.headOid;
}

/** Approved / changes requested / not reviewed, for the plan's summary line. */
export function verdictCounts(set: Pick<PullSet, "pulls">): { approved: number; changes: number; open: number } {
  const approved = set.pulls.filter((e) => e.verdict === "approved").length;
  const changes = set.pulls.filter((e) => e.verdict === "changes").length;
  return { approved, changes, open: set.pulls.length - approved - changes };
}

/** What "Tell the agent" starts with: merge in order, fix conflicts, wait for CI, the repository's default method. */
export function defaultInstructions(repo: PullRepo | undefined, forge?: Forge): PullInstructions {
  return { merge: true, fixConflicts: true, waitCi: true, deleteBranch: repo?.deleteBranchOnMerge === false, method: defaultMethod(repo, forge) };
}

/** A GitLab pipeline's jobs by stage, in the pipeline's order (each stage where its first job is); `workflow` is a job's stage. */
export function checksByStage(checks: readonly PullCheck[]): { stage: string; checks: PullCheck[] }[] {
  const stages: { stage: string; checks: PullCheck[] }[] = [];
  for (const c of checks) {
    const stage = c.workflow ?? "";
    const at = stages.find((s) => s.stage === stage);
    if (at) at.checks.push(c);
    else stages.push({ stage, checks: [c] });
  }
  return stages.map((s) => ({ stage: s.stage, checks: sortChecks(s.checks) }));
}

/** A description as GitHub shows it: HTML comments (a template's hints) hidden, Windows line ends gone. */
export function bodyText(body: string): string {
  return body.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "").trim();
}

/** The set's numbers moved: `from` to `to` (a drag, or the phone's up / down). */
export function moveInOrder(order: readonly number[], from: number, to: number): number[] {
  const next = [...order];
  const [n] = next.splice(from, 1);
  if (n === undefined) return next;
  next.splice(Math.max(0, Math.min(to, next.length)), 0, n);
  return next;
}

/** The transcript row's set: by its call id, else the newest of the agent's sets naming the same pull requests. */
export function setOfCall(sets: readonly HostSet[], hostId: string, agentId: string, callId: string, pulls: readonly number[]): HostSet | undefined {
  const mine = sets.filter((s) => s.hostId === hostId && s.agentId === agentId);
  return mine.find((s) => s.callId === callId) ?? mine.filter((s) => pulls.length > 0 && pulls.every((n) => s.numbers.includes(n))).sort((a, b) => b.updatedAt - a.updatedAt)[0];
}
