import type { HostEntry } from "@/core";
import type { Agent, CheckBucket, Forge, ForgeRepoRef, MergeMethod, PullApprovals, PullCheck, PullEdge, PullEntry, PullInstructions, PullOverlap, PullRepo, PullRequest, PullSet, PullSetFinished, PullSetStatus, PullSetSummary, PullSetView } from "@/core/gen";
import type { Status } from "@/design";
import { versionBelow } from "@/features/hosts/version";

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

/** Where a set stands: whose turn it is, or that it is over (every pull request merged; closed when none was; a review request the user approved). */
export type SetState = PullSetStatus | "merged" | "closed" | "approved";

export function setState(s: Pick<PullSetSummary, "status" | "finished" | "request">): SetState {
  if (s.finished) return s.finished.merged > 0 ? "merged" : "closed";
  return s.request?.approved ? "approved" : s.status;
}

export const SET_WORDS: Record<SetState, string> = { review: "Waiting for you", sent: "Sent to the agent", dismissed: "Put aside", merged: "Merged", closed: "Closed", approved: "Approved" };
export const SET_TONE: Record<SetState, Status | "neutral" | "merged"> = { review: "needs-you", sent: "done", dismissed: "neutral", merged: "merged", closed: "neutral", approved: "done" };

/** The set waits for the user's review: what the badge, the Inbox and the lists count. */
export const waits = (s: Pick<PullSetSummary, "status" | "finished" | "request">): boolean => setState(s) === "review";

/**
 * Every host's sets (`HostInfo.pulls`, hosts ≥ 0.10.0), in the hosts' order: the user's turn first,
 * oldest first (the longest waiting at the top, as the Inbox orders questions), then those dealt
 * with (sent, merged or closed, put aside), newest first.
 */
export function collectSets(hosts: Readonly<Record<string, Pick<HostEntry, "state"> | undefined>>, order: readonly string[]): HostSet[] {
  const all = order.flatMap((hostId) => (hosts[hostId]?.state.info.pulls?.sets ?? []).map((s) => ({ ...s, hostId })));
  const waiting = all.filter(waits).sort((a, b) => a.updatedAt - b.updatedAt);
  const rest = all.filter((s) => !waits(s)).sort((a, b) => b.updatedAt - a.updatedAt);
  return [...waiting, ...rest];
}

/** Same sets (ids, agents, statuses, versions, reviews): `useCore` re-renders on a change only. */
export function sameSets(a: readonly HostSet[], b: readonly HostSet[]): boolean {
  return a.length === b.length && a.every((s, i) => {
    const t = b[i];
    return (
      !!t &&
      s.hostId === t.hostId &&
      s.id === t.id &&
      s.agentId === t.agentId &&
      s.agentName === t.agentName &&
      s.sessionId === t.sessionId &&
      setState(s) === setState(t) &&
      s.version === t.version &&
      s.reviewed === t.reviewed &&
      s.advice === t.advice &&
      s.findings === t.findings &&
      s.ended === t.ended &&
      s.updatedAt === t.updatedAt &&
      s.title === t.title
    );
  });
}

/** The set to review next: the longest waiting one other than `id` of `hostId`. */
export function nextWaiting(sets: readonly HostSet[], hostId: string, id: string): HostSet | undefined {
  return sets.find((s) => waits(s) && !(s.hostId === hostId && s.id === id));
}

/** What {@link presentedIn} needs of a set. */
export type PresentedSet = Pick<HostSet, "hostId" | "id" | "repo" | "forge" | "numbers" | "status" | "finished" | "request" | "updatedAt">;

/**
 * The set pull (merge) request `number` of `repo` was presented in: one that waits for the user, else the newest.
 * A set names a repository on gitlab.com with its host, a reference without.
 */
export function presentedIn<S extends PresentedSet>(sets: readonly S[], repo: Pick<ForgeRepoRef, "forge" | "name">, number: number): S | undefined {
  const name = repo.name.toLowerCase();
  const mine = (s: S) => {
    const of = s.repo.toLowerCase();
    return forgeWords(s.forge) === forgeWords(repo.forge) && (of === name || (repo.forge === "gitlab" && of === `gitlab.com/${name}`)) && s.numbers.includes(number);
  };
  return sets.filter(mine).sort((a, b) => Number(waits(b)) - Number(waits(a)) || b.updatedAt - a.updatedAt)[0];
}

/** `5 pull requests`, `3 of 5 pull requests open` once some are merged or closed. */
export function openWords(w: ForgeWords, total: number, ended: number): string {
  return ended > 0 && ended < total ? `${total - ended} of ${countWords(w, total)} open` : countWords(w, total);
}

/** `2 merged, 1 closed`. */
export function endedWords(merged: number, closed: number): string {
  return [merged > 0 && `${merged} merged`, closed > 0 && `${closed} closed`].filter(Boolean).join(", ");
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

/**
 * How a pull request of the set ended, if it did: as read now, else as the host last knew it. It is
 * out of the merge order and of what is to review then.
 */
export function endOf(view: Pick<PullSetView, "pulls">, e: Pick<PullEntry, "number" | "state">): "merged" | "closed" | undefined {
  const state = view.pulls.find((p) => p.number === e.number)?.state ?? e.state;
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : undefined;
}

/**
 * The set is over: every pull request of it is merged or closed. The host says so (≥ 0.10.1); of an
 * older host's set its pull requests do, once they are read.
 */
export function finishOf(view: Pick<PullSetView, "set" | "pulls">): PullSetFinished | undefined {
  if (view.set.finished) return view.set.finished;
  const ends = view.set.pulls.map((e) => endOf(view, e));
  if (!ends.length || ends.some((e) => !e)) return undefined;
  return { at: Math.max(0, ...view.pulls.map((p) => p.mergedAt ?? p.closedAt ?? 0)), merged: ends.filter((e) => e === "merged").length };
}

/** Approved / changes requested / not reviewed of the set's open pull requests, for the plan's summary line. */
export function verdictCounts(view: Pick<PullSetView, "set" | "pulls">): { approved: number; changes: number; open: number } {
  const entries = view.set.pulls.filter((e) => !endOf(view, e));
  const approved = entries.filter((e) => e.verdict === "approved").length;
  const changes = entries.filter((e) => e.verdict === "changes").length;
  return { approved, changes, open: entries.length - approved - changes };
}

/**
 * The set's page shows what was sent in place of the form: the agent has the user's review as it
 * stands. A new version makes the set the user's turn again; a verdict, note or order changed since
 * moves `updatedAt` past the send.
 */
export function showsSent(set: Pick<PullSet, "status" | "sent" | "updatedAt">): boolean {
  return set.status === "sent" && !!set.sent && set.updatedAt <= set.sent.at;
}

/** Hosts before this one hand a review over when the agent's turn ends (0.10.0), later ones to the turn that runs. */
const STEERS_FROM = "0.10.1";

/** What becomes of a review sent to the agent now: the toast's and the send button's words. */
export function landingWords(agent: Agent | undefined, hostdVersion: string | undefined): string {
  if (agent?.parked) return "It resumes with it.";
  const working = agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null;
  if (!working) return "It starts a turn with it.";
  return versionBelow(hostdVersion, STEERS_FROM) ? "Queued: it reads it when this turn ends." : "It lands in the current turn.";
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

/** A description's HTML that only places what it holds: comments, a line break, a paragraph's end, wrappers. Code comes first, and stays. */
const LAYOUT_HTML = /(`+|~{3,})[\s\S]*?\1|<!--[\s\S]*?-->|(<br\s*\/?>)|(<\/(?:p|div|center|figure)\s*>)|<\/?(?:p|div|center|figure|picture|source)(?:\s[^<>]*)?>/gi;
/** A picture in an HTML link, after code. */
const LINKED_PICTURE = /(`+|~{3,})[\s\S]*?\1|<a\s[^<>]*?\bhref\s*=\s*["']?([^"'<>\s]+)["']?[^<>]*>\s*(<img\s[^<>]*>)\s*<\/a>/gi;

/**
 * A description as GitHub shows it: HTML comments (a template's hints) hidden, Windows line ends
 * gone; `<p align="center">`, `<picture>` and the like leave what they hold (an `<img>` is the
 * Markdown renderer's own), `<br>` breaks the line, a picture in a link is a linked picture.
 */
export function bodyText(body: string): string {
  return body
    .replace(/\r\n?/g, "\n")
    .replace(LAYOUT_HTML, (all: string, code: string | undefined, br: string | undefined, end: string | undefined, at: number, text: string) => {
      if (code) return all;
      if (!br && !end) return "";
      // A table's row is one line: there a break is a blank.
      if (/^\s*\|/.test(text.slice(text.lastIndexOf("\n", at) + 1, at))) return " ";
      return br ? "\\\n" : "\n\n";
    })
    .replace(LINKED_PICTURE, (all: string, code: string | undefined, href: string, img: string) => (code ? all : `[${img}](${href})`))
    .trim();
}

/** The set's numbers moved: `from` to `to` (a drag, or the phone's up / down). */
export function moveInOrder(order: readonly number[], from: number, to: number): number[] {
  const next = [...order];
  const [n] = next.splice(from, 1);
  if (n === undefined) return next;
  next.splice(Math.max(0, Math.min(to, next.length)), 0, n);
  return next;
}

/**
 * The set's whole order once its open pull requests are ordered `open`: merged and closed ones keep
 * their places (the host takes an order of them all).
 */
export function withOpen(order: readonly number[], open: readonly number[]): number[] {
  const next = [...open];
  return order.map((n) => (open.includes(n) ? (next.shift() as number) : n));
}

/** A `present_pull_requests` call in an agent's transcript. */
export interface PresentCall {
  hostId: string;
  agentId: string;
  /** The omp session the transcript is of. */
  sessionId?: string;
  callId: string;
  /** The pull requests it named. */
  pulls: readonly number[];
}

/**
 * The transcript row's set: by its call id, else the newest of its session's (its agent's) sets
 * naming the same pull requests. A set under another agent is the call's only when both the call id
 * and the pull requests say so: hosts before 0.10.1 kept the card the set was presented from.
 */
export function setOfCall(sets: readonly HostSet[], call: PresentCall): HostSet | undefined {
  const here = sets.filter((s) => s.hostId === call.hostId);
  const names = (s: HostSet) => call.pulls.length > 0 && call.pulls.every((n) => s.numbers.includes(n));
  const mine = here.filter((s) => s.agentId === call.agentId || (!!call.sessionId && s.sessionId === call.sessionId));
  return mine.find((s) => s.callId === call.callId) ?? mine.filter(names).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? here.find((s) => s.callId === call.callId && names(s));
}
