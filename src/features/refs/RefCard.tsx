import { Bot, CircleCheck, CircleDot, CircleSlash, ExternalLink, GitBranch, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";
import { navigate, openLink, useCore } from "@/core";
import { forgeWords } from "@/core/forge";
import type { ChecksSummary, ForgeItem, ForgeRepoRef, ForgeReview } from "@/core/gen";
import { Button, cn, formatAge, useNow } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { canonicalRemote } from "@/features/dispatch/auto";
import { usePresentedSet } from "@/features/pulls/api";
import { closeCard } from "./card";
import { type RefScope, readDetail, useForgeRef, useScopeRepo } from "./store";

/** The card's title element: what its dialog is labelled by. */
export const REF_CARD_TITLE_ID = "tf-ref-card-title";

export type RefTone = "open" | "draft" | "merged" | "closed" | "done" | "muted";

/** How a state reads: open, draft, merged, closed (an issue's: done or not planned). */
export function stateLook(item: Pick<ForgeItem, "kind" | "state" | "draft" | "stateReason">): { word: string; tone: RefTone; Icon: typeof CircleDot } {
  const pull = item.kind === "pull";
  if (item.state === "merged") return { word: "Merged", tone: "merged", Icon: GitMerge };
  if (item.state === "closed") {
    if (pull) return { word: "Closed", tone: "closed", Icon: GitPullRequestClosed };
    if (item.stateReason === "notPlanned" || item.stateReason === "duplicate") return { word: item.stateReason === "duplicate" ? "Duplicate" : "Not planned", tone: "muted", Icon: CircleSlash };
    return { word: "Closed", tone: "done", Icon: CircleCheck };
  }
  if (pull && item.draft) return { word: "Draft", tone: "draft", Icon: GitPullRequestDraft };
  return { word: "Open", tone: "open", Icon: pull ? GitPullRequest : CircleDot };
}

/** Text color of a tone (icons, the state pill). */
export const TONE_TEXT: Record<RefTone, string> = {
  open: "text-done",
  draft: "text-mute",
  merged: "text-omp-purple",
  closed: "text-error",
  done: "text-omp-purple",
  muted: "text-mute",
};

const TONE_PILL: Record<RefTone, string> = {
  open: "bg-done/14 text-done",
  draft: "bg-ink/8 text-mute",
  merged: "bg-omp-purple/16 text-omp-purple",
  closed: "bg-error/14 text-error",
  done: "bg-omp-purple/16 text-omp-purple",
  muted: "bg-ink/8 text-mute",
};

const REVIEW_WORDS: Record<ForgeReview, { word: string; className: string }> = {
  approved: { word: "Approved", className: "text-done" },
  changesRequested: { word: "Changes requested", className: "text-error" },
  required: { word: "Review required", className: "text-warn" },
};

/** "3d ago", then months and years: issues get old. */
export function ageWords(at: number | undefined, now: number): string | null {
  if (at === undefined) return null;
  const days = (now - at) / 86_400_000;
  if (days < 60) return formatAge(now - at);
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

function ChecksLine({ checks }: { checks: ChecksSummary }) {
  return (
    <span className="flex items-center gap-2 font-semibold tabular">
      {checks.failed > 0 && <span className="text-error">✗ {checks.failed} failing</span>}
      {checks.pending > 0 && <span className="text-warn">● {checks.pending} running</span>}
      {checks.passed > 0 && <span className="text-done">✓ {checks.passed} passed</span>}
    </span>
  );
}

/** The live TeleFlock agent on a pull or merge request's branch, in its repository (by remote), on any host. */
function useBranchOwner(item: ForgeItem, repo: ForgeRepoRef | undefined): { key: string; name: string } | null {
  const want = item.kind === "pull" && !item.crossRepo && item.headRef && repo ? canonicalRemote(repo.url) : null;
  const key = useCore((s) => {
    if (!want) return null;
    for (const [k, a] of Object.entries(s.agents)) {
      if (a.branch !== item.headRef) continue;
      const ws = s.hosts[a.hostId]?.state.workspaces.find((w) => w.id === a.workspaceId);
      if (canonicalRemote(ws?.repo?.remoteUrl) === want) return k;
    }
    return null;
  });
  const name = useCore((s) => (key ? s.agents[key]?.name : undefined));
  return key && name ? { key, name } : null;
}

/**
 * What a reference names: kind, number and state, title, author, labels, assignees, times, the start of its
 * description; a pull or merge request's branches, checks and review, and the TeleFlock agent working on
 * its branch; one an agent presented opens in TeleFlock's own view. Read again with its checks and review when
 * it opens.
 */
export function RefCard({ scope, id }: { scope: RefScope; id: string }) {
  const item = useForgeRef(scope, id);
  const repo = useScopeRepo(scope);
  const now = useNow(30_000);
  const [reading, setReading] = useState(true);
  useEffect(() => {
    let alive = true;
    void readDetail(scope, id).then(() => alive && setReading(false));
    return () => {
      alive = false;
    };
  }, [scope, id]);
  if (!item) {
    return <p className="p-3 text-xs text-mute">{item === null ? `${id} names nothing in ${repo?.name ?? "this repository"} any more.` : `Reading ${id}…`}</p>;
  }
  return <ItemCard item={item} repo={repo} reading={reading && !item.detailed} now={now} />;
}

/** `reading`: `item` is a plain answer (a picker's row), the rest of what the card shows is on its way. */
function ItemCard({ item, repo, reading, now }: { item: ForgeItem; repo: ForgeRepoRef | undefined; reading: boolean; now: number }) {
  const look = stateLook(item);
  const words = forgeWords(repo?.forge);
  const owner = useBranchOwner(item, repo);
  const pull = item.kind === "pull";
  const presented = usePresentedSet(pull ? repo : undefined, item.number);
  const opened = ageWords(item.createdAt, now);
  const updated = ageWords(item.updatedAt, now);
  const ended = item.state !== "open" ? ageWords(item.closedAt, now) : null;
  const review = item.review ? REVIEW_WORDS[item.review] : null;
  return (
    <div className="flex flex-col gap-2 p-3 text-xs">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs font-bold text-mute-2">
        <look.Icon className={cn("size-3.5 shrink-0", TONE_TEXT[look.tone])} aria-hidden />
        <span className="shrink-0 text-ink-2">
          {item.kind === "issue" ? "Issue" : words.label} <span className="font-mono">{item.id}</span>
        </span>
        <span className={cn("shrink-0 rounded-full px-1.5 py-px text-[10px] font-extrabold tracking-wide uppercase", TONE_PILL[look.tone])}>{look.word}</span>
        {repo && <span className="ml-auto min-w-0 truncate font-semibold">{repo.name}</span>}
      </div>
      <h3 id={REF_CARD_TITLE_ID} className="line-clamp-3 text-[13.5px] leading-snug font-bold text-ink">
        {item.title}
      </h3>
      <p className="text-2xs text-mute">
        {[
          opened && `opened ${opened}${item.author ? ` by @${item.author}` : ""}`,
          ended ? `${item.state === "merged" ? "merged" : "closed"} ${ended}` : updated && `updated ${updated}`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {item.labels.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {item.labels.map((l) => (
            <span key={l.name} className="inline-flex max-w-full items-center gap-1 rounded-full bg-ink/6 px-1.5 py-px text-[10.5px] font-semibold text-ink-2">
              <span className="size-2 shrink-0 rounded-full shadow-hairline" style={{ background: l.color ? `#${l.color}` : "var(--color-mute-2)" }} aria-hidden />
              <span className="truncate">{l.name}</span>
            </span>
          ))}
        </div>
      )}
      {item.assignees.length > 0 && <p className="truncate text-2xs text-mute">Assigned to {item.assignees.map((a) => `@${a}`).join(", ")}</p>}
      {item.excerpt ? (
        <p className="line-clamp-3 text-[12px] leading-relaxed text-ink-2">{item.excerpt}</p>
      ) : (
        reading && !pull && <p className="text-[12px] leading-relaxed text-mute-2">Reading the description…</p>
      )}
      {pull && (
        <div className="flex flex-col gap-1 rounded-md bg-ink/[0.04] px-2 py-1.5 text-2xs shadow-hairline">
          {item.headRef && (
            <span className="flex min-w-0 items-center gap-1 font-mono text-[10.5px] text-ink-2">
              <GitBranch className="size-3 shrink-0 text-mute" aria-hidden />
              <span className="truncate">{item.headRef}</span>
              {item.baseRef && <span className="shrink-0 text-mute">→ {item.baseRef}</span>}
              {item.crossRepo && <span className="shrink-0 font-sans text-mute">(a fork)</span>}
            </span>
          )}
          {(item.checks || review) && (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              {item.checks && <ChecksLine checks={item.checks} />}
              {review && <span className={cn("font-semibold", review.className)}>{review.word}</span>}
            </span>
          )}
          {reading && <span className="text-mute-2">Reading checks and review…</span>}
          {owner && (
            <button
              type="button"
              onClick={() => {
                closeCard();
                openAgent(owner.key);
              }}
              className="pressable focus-ring flex min-w-0 items-center gap-1 rounded-xs text-left font-semibold text-accent-hi hover:underline"
            >
              <Bot className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{owner.name} works on this branch · open it</span>
            </button>
          )}
        </div>
      )}
      <div className="flex items-center gap-1.5 pt-0.5">
        {item.comments ? (
          <span className="flex items-center gap-1 text-2xs font-semibold text-mute">
            <MessageSquare className="size-3" aria-hidden />
            {item.comments}
          </span>
        ) : null}
        <span className="flex-1" />
        {presented && (
          <Button
            size="sm"
            variant="primary"
            icon={<GitPullRequest />}
            className="h-7 rounded-full px-2.5 text-2xs"
            onClick={() => {
              closeCard();
              navigate({ name: "pulls", ...presented, pr: item.number });
            }}
          >
            Open in {words.short} view
          </Button>
        )}
        <Button size="sm" variant="secondary" icon={<ExternalLink />} className="h-7 rounded-full px-2.5 text-2xs" onClick={() => openLink(item.url)}>
          Open on {words.name}
        </Button>
      </div>
    </div>
  );
}
