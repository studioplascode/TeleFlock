import { Check, ExternalLink, FileDiff, GitBranch, ListChecks, MessageSquareWarning, ScrollText, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { openLink } from "@/core";
import type { Forge, PullRepo, PullRequest } from "@/core/gen";
import { Badge, Button, Chip, CountBadge, StatusOrb, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, cn, formatAge, useNow } from "@/design";
import { Markdown } from "@/features/session/markdown/Markdown";
import { MergeMenu } from "./MergeMenu";
import { approvalWords, bodyText, CI_STATUS, ciOf, ciWords, forgeWords, mergeKind, MERGE_STATUS, mergeWords, reviewMoved } from "./model";
import { PullChanges } from "./PullChanges";
import { PullChecks } from "./PullChecks";
import type { SetReview } from "./useSetReview";

export type PullTab = "description" | "changes" | "checks";

/**
 * Where a pull request stands: open or done, CI, mergeability, GitHub's review decision (GitLab's
 * approvals), auto-merge.
 */
export function PullFacts({ pr, forge }: { pr: PullRequest; forge?: Forge }) {
  const kind = mergeKind(pr);
  const ci = ciOf(pr);
  const gitlab = forge === "gitlab";
  const reviews = gitlab ? undefined : pr.reviewDecision === "APPROVED" ? "Approved on GitHub" : pr.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested on GitHub" : pr.reviewDecision === "REVIEW_REQUIRED" ? "Review required" : undefined;
  const approvals = gitlab ? approvalWords(pr.approvals) : undefined;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Chip tone={MERGE_STATUS[kind]} icon={<StatusOrb status={MERGE_STATUS[kind]} size={6} label={null} />}>
        {mergeWords(kind, forge)}
      </Chip>
      {pr.state === "OPEN" && (
        <Chip tone={CI_STATUS[ci]} icon={<StatusOrb status={CI_STATUS[ci]} size={6} label={null} />}>
          {ciWords(pr)}
        </Chip>
      )}
      {reviews && <Chip tone={pr.reviewDecision === "APPROVED" ? "done" : pr.reviewDecision === "CHANGES_REQUESTED" ? "needs-you" : "neutral"}>{reviews}</Chip>}
      {approvals && (
        <span title={pr.approvals?.by.length ? `Approved by ${pr.approvals.by.join(", ")}` : undefined}>
          <Chip tone={approvals.approved ? "done" : "neutral"}>{approvals.text}</Chip>
        </span>
      )}
      {pr.autoMerge && <Chip tone="accent">{gitlab ? "Merges when the pipeline succeeds" : "Auto-merge on"}</Chip>}
      {pr.labels.slice(0, 4).map((l) => (
        <Chip key={l}>{l}</Chip>
      ))}
    </span>
  );
}

/** What review can't do on this forge that it does on GitHub (`PullRepo.limits`), as the host words it. */
export function ForgeLimits({ repo }: { repo?: PullRepo }) {
  if (!repo?.limits?.length) return null;
  return (
    <p className="text-2xs text-mute-2">
      {forgeWords(repo.forge).site}: {repo.limits.join(" · ")}
    </p>
  );
}

/** The user's verdict on one pull request, and the note that goes to the agent with it. */
export function VerdictBar({ pr, review, compact, forge }: { pr: PullRequest; review: SetReview; compact?: boolean; forge?: Forge }) {
  const entry = review.entry(pr.number);
  const verdict = entry?.verdict;
  const moved = !!entry && reviewMoved(entry, pr);
  const done = pr.state !== "OPEN";
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={verdict === "approved" ? "primary" : "secondary"}
          icon={<Check />}
          aria-pressed={verdict === "approved"}
          disabled={done}
          onClick={() => review.setVerdict(pr.number, verdict === "approved" ? undefined : "approved", pr.headOid)}
        >
          {verdict === "approved" ? "Approved" : "Approve"}
        </Button>
        <Button
          size="sm"
          variant={verdict === "changes" ? "sunset" : "secondary"}
          icon={<MessageSquareWarning />}
          aria-pressed={verdict === "changes"}
          disabled={done}
          onClick={() => review.setVerdict(pr.number, verdict === "changes" ? undefined : "changes", pr.headOid)}
        >
          {verdict === "changes" ? "Changes requested" : "Request changes"}
        </Button>
        {verdict && !compact && (
          <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => review.setVerdict(pr.number, undefined)}>
            Clear
          </Button>
        )}
        {moved && <span className="text-2xs font-semibold text-sun-1">It changed since you reviewed it ({entry?.reviewedHead?.slice(0, 7)} → {pr.headOid.slice(0, 7)})</span>}
      </div>
      <Textarea
        value={review.note(pr.number)}
        onChange={(e) => review.setNote(pr.number, e.target.value)}
        placeholder={verdict === "changes" ? "What should change? The agent gets this with your review." : "A note for the agent (optional)"}
        maxHeight={compact ? 120 : 180}
        aria-label={`Note on ${forgeWords(forge).sigil}${pr.number}`}
      />
    </div>
  );
}

function Meta({ icon, children, title }: { icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-2xs text-mute [&_svg]:size-3 [&_svg]:shrink-0" title={title}>
      {icon}
      {children}
    </span>
  );
}

/** Base ← head, author, size, age. */
export function PullMeta({ pr }: { pr: PullRequest }) {
  const now = useNow(60_000);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <Meta icon={<GitBranch />} title={`${pr.headRef} into ${pr.baseRef}`}>
        <span className="truncate font-mono">
          <span className="text-ink-2">{pr.baseRef}</span> ← <span className="text-ink-2">{pr.headOwner && pr.crossRepo ? `${pr.headOwner}:` : ""}{pr.headRef}</span>
        </span>
      </Meta>
      <Meta icon={<FileDiff />}>
        <span className="tabular">
          <span className="text-add">+{pr.additions}</span> <span className="text-del">−{pr.deletions}</span> · {pr.changedFiles} file{pr.changedFiles === 1 ? "" : "s"}
        </span>
      </Meta>
      {pr.author && <Meta icon={<span className="font-bold">@</span>}>{pr.author}</Meta>}
      {pr.updatedAt && <Meta icon={<ScrollText />}>updated {formatAge(now - pr.updatedAt)}</Meta>}
      <span className="font-mono text-2xs text-mute-2" title={pr.headOid}>
        {pr.headOid.slice(0, 7)}
      </span>
    </span>
  );
}

/**
 * One pull request of a set: what it is (facts, base ← head, size), the user's verdict and note,
 * merging it yourself, then its description (TeleFlock's Markdown), its changes (Review's diff
 * viewer) and its checks with links to their logs.
 */
export function PullDetail({
  hostId,
  setId,
  pr,
  repo,
  forge,
  review,
  tab,
  onTab,
  mobile,
  onChanged,
}: {
  hostId: string;
  setId: string;
  pr: PullRequest;
  repo?: PullRepo;
  forge?: Forge;
  review: SetReview;
  tab: PullTab;
  onTab: (t: PullTab) => void;
  mobile: boolean;
  onChanged: () => void;
}) {
  const body = bodyText(pr.body);
  const failing = pr.checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel").length;
  const w = forgeWords(forge);
  const approvedBy = forge === "gitlab" ? (pr.approvals?.by ?? []) : [];
  return (
    <div className={cn("flex h-full min-h-0 flex-col", mobile ? "gap-2.5" : "gap-3")}>
      {!mobile && (
        <header className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-start gap-3">
            <h2 className="min-w-0 flex-1 font-display text-xl leading-tight font-bold text-ink">
              {pr.title}{" "}
              <span className="font-mono text-lg font-semibold text-mute">
                {w.sigil}
                {pr.number}
              </span>
            </h2>
            <Button size="sm" variant="ghost" icon={<ExternalLink />} onClick={() => openLink(pr.url)}>
              {w.site}
            </Button>
            <MergeMenu hostId={hostId} setId={setId} pr={pr} repo={repo} forge={forge} onDone={onChanged} />
          </div>
          <PullFacts pr={pr} forge={forge} />
          <PullMeta pr={pr} />
          <ForgeLimits repo={repo} />
        </header>
      )}
      {!mobile && <VerdictBar pr={pr} review={review} forge={forge} />}
      <Tabs value={tab} defaultValue="description" onValueChange={(v) => onTab(v as PullTab)} className="flex min-h-0 flex-1 flex-col">
        <TabsList aria-label={`${w.sigil}${pr.number}`}>
          <TabsTrigger value="description">Description</TabsTrigger>
          <TabsTrigger value="changes" badge={pr.changedFiles > 0 ? <Badge>{pr.changedFiles}</Badge> : undefined}>
            Changes
          </TabsTrigger>
          <TabsTrigger value="checks" badge={<CountBadge count={failing} />}>
            Checks
          </TabsTrigger>
        </TabsList>
        <TabsContent value="description" className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3">
          {mobile && (
            <div className="mb-3 flex flex-col gap-2">
              <PullFacts pr={pr} forge={forge} />
              <PullMeta pr={pr} />
              <ForgeLimits repo={repo} />
            </div>
          )}
          {body ? <Markdown text={body} /> : <p className="text-sm text-mute italic">No description.</p>}
          {pr.reviews.length > 0 && (
            <section className="mt-4 flex flex-col gap-1">
              <span className="kicker">Reviews on GitHub</span>
              {pr.reviews.map((r) => (
                <span key={r.author} className="text-xs text-ink-2">
                  <span className="font-semibold">{r.author}</span> · {r.state.toLowerCase().replace(/_/g, " ")}
                </span>
              ))}
            </section>
          )}
          {approvedBy.length > 0 && (
            <section className="mt-4 flex flex-col gap-1">
              <span className="kicker">Approved on GitLab</span>
              {approvedBy.map((a) => (
                <span key={a} className="text-xs font-semibold text-ink-2">
                  {a}
                </span>
              ))}
            </section>
          )}
          {pr.checks.length > 0 && (
            <section className="mt-4 flex flex-col gap-1">
              <span className="kicker flex items-center gap-1.5">
                <ListChecks className="size-3" /> Checks
              </span>
              <PullChecks pr={pr} limit={4} onMore={() => onTab("checks")} />
            </section>
          )}
        </TabsContent>
        <TabsContent value="changes" className="min-h-0 flex-1 pt-3">
          {tab === "changes" && <PullChanges hostId={hostId} setId={setId} pr={pr} forge={forge} mobile={mobile} keys={!mobile} />}
        </TabsContent>
        <TabsContent value="checks" className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2">
          <PullChecks pr={pr} forge={forge} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
