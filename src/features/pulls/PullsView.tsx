import { motion } from "motion/react";
import { Archive, ArchiveRestore, ChevronDown, ChevronUp, ExternalLink, GitPullRequest, RefreshCw, Send, TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { agentKey, navigate, openLink, useCore, useHosts } from "@/core";
import { BottomSheet, Button, Chip, EmptyState, IconButton, PageHeader, Skeleton, StatusOrb, Tooltip, cn, fadeRise, formatAge, useIsMobile, useNow } from "@/design";
import { Markdown } from "@/features/session/markdown/Markdown";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { usePullSet } from "./api";
import { MergeMenu } from "./MergeMenu";
import { endOf, finishOf, forgeWords, type HostSet, hostReviewsMergeRequests, landingWords, openWords, SET_TONE, SET_WORDS, setState, showsSent, waits } from "./model";
import { EndedPulls, MergeOrder, TellAgent } from "./PlanPanel";
import { PullDetail, type PullTab, VerdictBar } from "./PullDetail";
import { RequestSet } from "./RequestSet";
import { RequestsSection, ReviewsHint, useRequests } from "./RequestsSection";
import { FinishedSet, SentReview } from "./SetOutcome";
import { SetRow, useAllSets } from "./SetRow";
import { useSetReview } from "./useSetReview";

/** The sets that wait for nobody (sent, merged or closed, put aside), folded until the user looks; hosts leave them out a day after. */
function DealtWith({ sets, children }: { sets: readonly HostSet[]; children: (s: HostSet) => ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!sets.length) return null;
  return (
    <section aria-label="Dealt with" className="flex flex-col gap-2.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-ring flex min-h-8 items-center gap-1.5 self-start rounded-xs px-1 text-xs font-bold text-mute hover:text-ink">
        Dealt with · {sets.length}
        <ChevronDown className={cn("size-3.5 transition-transform duration-200", open && "rotate-180")} />
      </button>
      {open && sets.map(children)}
    </section>
  );
}

/**
 * `#/pulls`: the sets that wait for the user on every host, longest waiting first, below them the
 * review requests no agent has presented yet, and folded what is dealt with; hosts whose TeleFlock
 * predates the feature say so.
 */
function SetsList() {
  const mobile = useIsMobile();
  const sets = useAllSets();
  const requests = useRequests();
  const profiles = useHosts((h) => h.profiles);
  // A string, not a new array per store read: `useCore` would render forever.
  const older = useCore((s) =>
    s.profiles
      .filter((p) => s.hosts[p.id]?.state.info.hostname && !s.hosts[p.id]?.state.info.pulls)
      .map((p) => p.name)
      .join(", "),
  );
  const gitlab = useCore((s) => s.profiles.some((p) => hostReviewsMergeRequests(s.hosts[p.id])));
  const waiting = sets.filter(waits);
  const dealt = sets.filter((s) => !waits(s));
  const name = (id: string) => (profiles.length > 1 ? profiles.find((p) => p.id === id)?.name : undefined);
  const row = (s: HostSet) => (
    <motion.div key={`${s.hostId}:${s.id}`} {...fadeRise}>
      <SetRow s={s} hostName={name(s.hostId)} compact={mobile} />
    </motion.div>
  );
  const body = (
    <div className="flex flex-col gap-2.5">
      {waiting.map(row)}
      {waiting.length === 0 && requests.length === 0 && (
        <div className="card-surface rounded-xl">
          <EmptyState
            icon={<GitPullRequest />}
            title={dealt.length ? "Nothing waits for you" : "No pull requests to review"}
            description={
              dealt.length
                ? "What you sent back to an agent, what is merged or closed and what you put aside stays below for a day."
                : `When an agent opens pull requests${gitlab ? " (or GitLab merge requests)" : ""}, it presents them here (its present_pull_requests tool): their descriptions, changes, CI and conflicts, a merge order, and one message back to it.`
            }
          />
        </div>
      )}
      <RequestsSection requests={requests} compact={mobile} hostName={name} />
      <DealtWith sets={dealt}>{row}</DealtWith>
      <ReviewsHint />
      {older && <p className="px-1 text-2xs text-mute">{older}: update TeleFlock on the host (0.10.0) to review pull requests there.</p>}
    </div>
  );
  const subtitle = waiting.length ? `${waiting.length} waiting for you` : "Nothing waiting";
  if (mobile)
    return (
      <div className="flex min-h-full flex-col">
        <MobileHeader title="Pull requests" subtitle={subtitle} />
        <div className="px-3 pt-1 pb-5">{body}</div>
      </div>
    );
  return (
    <div className="mx-auto flex max-w-[820px] flex-col gap-6 px-8 pt-7 pb-12">
      <PageHeader
        title="Pull requests"
        meta={
          <>
            <StatusOrb status={waiting.length ? "needs-you" : "done"} size={7} label={null} />
            {subtitle}
          </>
        }
      />
      {body}
    </div>
  );
}

/** The agent's note on the set, Markdown; long ones fold. */
function AgentNote({ note, agentName }: { note: string; agentName: string }) {
  const [open, setOpen] = useState(note.length < 600);
  return (
    <section className="relative rounded-lg bg-tile-2 px-4 py-3 shadow-[inset_0_0_0_1px_var(--color-line)]" aria-label={`${agentName}'s note`}>
      <span className="kicker mb-1 block">{agentName} says</span>
      <div className={cn("overflow-hidden", !open && "max-h-24 [mask-image:linear-gradient(to_bottom,black_55%,transparent)]")}>
        <Markdown text={note} />
      </div>
      {note.length >= 600 && (
        <button type="button" onClick={() => setOpen(!open)} className="focus-ring mt-1 flex items-center gap-1 rounded-xs text-2xs font-semibold text-accent-ink">
          {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </section>
  );
}

function SetSkeleton({ mobile }: { mobile: boolean }) {
  return (
    <div className={cn("flex h-full flex-col gap-3", mobile ? "p-3" : "p-4")} aria-busy aria-label="Loading the pull requests">
      <Skeleton className="h-12 rounded-lg" />
      <div className="flex min-h-0 flex-1 gap-3">
        {!mobile && <Skeleton className="w-[340px] rounded-lg" />}
        <Skeleton className="flex-1 rounded-lg" />
      </div>
    </div>
  );
}

/** `#/pulls/:hostId/:setId[?pr=n]`: one set. */
function SetView({ hostId, setId, pr: picked }: { hostId: string; setId: string; pr?: number }) {
  const mobile = useIsMobile();
  const q = usePullSet(hostId, setId);
  const view = q.view;
  const agent = view && agentKey(hostId, view.set.agentId);
  const agentGone = useCore((s) => !!agent && !s.agents[agent]);
  const landing = useCore((s) => landingWords(agent ? s.agents[agent] : undefined, s.hosts[hostId]?.state.info.hostdVersion));
  const now = useNow(60_000);
  const heads = useMemo(() => new Map(view?.pulls.map((p) => [p.number, p.headOid]) ?? []), [view?.pulls]);
  const review = useSetReview(hostId, view?.set, heads, q.patch);
  const [tab, setTab] = useState<PullTab>("description");
  /** The form is open: the phone's sheet; on desktop once more in place of what was sent. */
  const [telling, setTelling] = useState(false);
  // The first one left to merge; of a finished set, the first.
  const selected = picked ?? review.order.find((n) => !view?.set.pulls.some((e) => e.number === n && endOf(view, e))) ?? review.order[0];
  useEffect(() => setTab("description"), [selected]);
  const select = useCallback((n: number) => navigate({ name: "pulls", hostId, setId, pr: n }, { replace: !mobile }), [hostId, setId, mobile]);

  if (!view) {
    if (q.error)
      return (
        <div className="grid h-full place-items-center p-6">
          <EmptyState
            icon={<TriangleAlert className="text-warn" />}
            title={q.error.code === "not_found" ? "This set is gone" : "Couldn't read the pull requests"}
            description={q.error.hint ?? q.error.message}
            action={
              <div className="flex gap-2">
                <Button size="sm" onClick={() => navigate({ name: "pulls" })}>
                  All pull requests
                </Button>
                {q.error.code !== "not_found" && (
                  <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => q.reload(true)}>
                    Retry
                  </Button>
                )}
              </div>
            }
          />
        </div>
      );
    return <SetSkeleton mobile={mobile} />;
  }

  const set = view.set;
  const w = forgeWords(set.forge);
  const pr = view.pulls.find((p) => p.number === selected);
  const openAgent = () => navigate({ name: "agent", hostId, agentId: set.agentId });
  const finished = finishOf(view);
  const state = setState({ status: set.status, finished, request: set.request });
  const ended = set.pulls.filter((e) => endOf(view, e)).length;
  const sent = !finished && showsSent(set) ? set.sent : undefined;
  const status = (
    <Chip tone={SET_TONE[state]}>
      {SET_WORDS[state]}
      {set.version > 1 ? ` · v${set.version}` : ""}
    </Chip>
  );
  const notes = (
    <>
      {view.errors.length > 0 && (
        <p className="flex items-start gap-1.5 rounded-md bg-warn/10 px-3 py-2 text-2xs text-warn">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          {view.errors.join(" · ")}
        </p>
      )}
      {view.stale && (
        <p className="text-2xs text-mute">
          {view.rateLimitedUntil ? `${w.site} limits how often TeleFlock may ask it: ` : `${w.site} didn't answer: `}showing what it said {view.fetchedAt ? formatAge(Date.now() - view.fetchedAt) : "before"}.
        </p>
      )}
    </>
  );
  const tell = (
    <TellAgent
      hostId={hostId}
      view={view}
      review={review}
      agentName={set.agentName}
      agentGone={agentGone}
      landing={landing}
      onSent={(next) => {
        q.patch(next);
        setTelling(false);
      }}
      onCancel={sent && !mobile ? () => setTelling(false) : undefined}
    />
  );
  const outcome = finished ? (
    <FinishedSet hostId={hostId} set={set} finished={finished} />
  ) : sent ? (
    <SentReview set={set} sent={sent} agentGone={agentGone} onAgent={openAgent} onAgain={() => setTelling(true)} />
  ) : undefined;
  const endedPulls = ended > 0 && (
    <section className="flex flex-col gap-1.5">
      {!finished && <span className={cn("kicker", !mobile && "px-1")}>No longer open</span>}
      <EndedPulls view={view} selected={selected} mobile={mobile} onSelect={select} />
    </section>
  );
  const putAside =
    finished ? null : set.status === "dismissed" ? (
      <Button size="sm" variant="ghost" icon={<ArchiveRestore />} onClick={() => review.setStatus("review")}>
        Bring back
      </Button>
    ) : (
      <Tooltip content="Put the set aside without telling the agent">
        <IconButton label="Put aside" size="sm" onClick={() => review.setStatus("dismissed")}>
          <Archive />
        </IconButton>
      </Tooltip>
    );

  const header = (
    <header className="flex items-center gap-3">
      <div className="grid size-10 shrink-0 place-items-center rounded-md bg-omp text-on-accent shadow-glow-accent">
        <GitPullRequest className="size-5" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h1 className="truncate font-display text-2xl leading-tight font-bold">
          Review <span className="text-accent-ink">{set.title}</span>
        </h1>
        <div className="flex min-w-0 items-center gap-2.5 text-2xs text-mute">
          {status}
          {set.request && (
            <>
              <span className="shrink-0">
                <span className="font-semibold text-ink-2">@{set.request.author}</span> asked you {formatAge(now - set.request.askedAt)}
              </span>
              <span className="text-line-3">·</span>
            </>
          )}
          {agentGone ? (
            <span className="truncate font-semibold text-ink-2" title={`${set.agentName} is no longer on the board`}>
              {set.agentName}
            </span>
          ) : (
            <button type="button" className="focus-ring truncate rounded-xs font-semibold text-ink-2 hover:underline" onClick={openAgent}>
              {set.agentName}
            </button>
          )}
          <span className="text-line-3">·</span>
          <span className="truncate font-mono">{set.repo}</span>
          {!set.request && (
            <>
              <span className="text-line-3">·</span>
              <span className="shrink-0">{openWords(w, set.pulls.length, ended)}</span>
            </>
          )}
        </div>
      </div>
      <Tooltip content={`Ask ${w.site} again`}>
        <IconButton label="Refresh" size="sm" onClick={() => q.reload(true)}>
          <RefreshCw className={cn(q.loading && "animate-spin tf-keep")} />
        </IconButton>
      </Tooltip>
      {!set.request?.approved && putAside}
    </header>
  );
  if (set.request && pr)
    return (
      <RequestSet
        hostId={hostId}
        view={view}
        request={set.request}
        pr={pr}
        picked={picked !== undefined}
        mobile={mobile}
        loading={q.loading}
        finished={finished}
        header={header}
        notes={notes}
        agentGone={agentGone}
        onAgent={openAgent}
        onSet={q.patch}
        reload={q.reload}
      />
    );

  // ------------------------------------------------------------------ phone
  if (mobile) {
    if (picked && pr)
      return (
        <div className="flex h-full flex-col">
          <MobileHeader
            back
            title={`${w.sigil}${pr.number}`}
            subtitle={pr.title}
            actions={
              <IconButton label={`Open on ${w.site}`} size="sm" onClick={() => openLink(pr.url)}>
                <ExternalLink />
              </IconButton>
            }
          />
          <div className="min-h-0 flex-1 px-3">
            <PullDetail hostId={hostId} setId={setId} pr={pr} repo={view.repo} forge={set.forge} review={review} tab={tab} onTab={setTab} mobile onChanged={() => q.reload(true)} />
          </div>
          {(pr.state === "OPEN" || finished) && (
            <div className="glass flex shrink-0 flex-col gap-2 border-t border-line px-3 pt-2 pb-3">
              {finished ? (
                outcome
              ) : (
                <>
                  <VerdictBar key={pr.number} pr={pr} review={review} forge={set.forge} compact />
                  <MergeMenu hostId={hostId} setId={setId} pr={pr} repo={view.repo} forge={set.forge} mobile onDone={() => q.reload(true)} />
                </>
              )}
            </div>
          )}
        </div>
      );
    return (
      <div className="flex h-full flex-col">
        <MobileHeader
          back
          title={set.title}
          subtitle={`${set.agentName} · ${set.repo}`}
          actions={
            <IconButton label="Refresh" size="sm" onClick={() => q.reload(true)}>
              <RefreshCw className={cn(q.loading && "animate-spin tf-keep")} />
            </IconButton>
          }
        />
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 pb-3">
          <div className="flex items-center gap-2">
            {status}
            <span className="flex-1" />
            {!agentGone && !sent && (
              <Button size="sm" variant="ghost" className="min-w-0" onClick={openAgent}>
                <span className="truncate">Open {set.agentName}</span>
              </Button>
            )}
            {putAside}
          </div>
          {set.note && <AgentNote note={set.note} agentName={set.agentName} />}
          {notes}
          {!finished && <span className="kicker">Merge order</span>}
          <MergeOrder view={view} review={review} mobile onSelect={select} />
          {endedPulls}
        </div>
        <div className="shrink-0 border-t border-line px-3 pt-2.5 pb-2">
          {outcome ?? (
            <Button variant="primary" icon={<Send />} className="w-full" onClick={() => setTelling(true)}>
              <span className="truncate">Tell {set.agentName}…</span>
            </Button>
          )}
        </div>
        <BottomSheet open={telling && !finished} onOpenChange={setTelling} title={`Tell ${set.agentName}`} description={`One message: the approved ${w.noun}s in this order, the changes you asked for, and how to go about it.`}>
          {tell}
        </BottomSheet>
      </div>
    );
  }

  // ------------------------------------------------------------------ desktop
  return (
    <div className="flex h-full flex-col gap-3 p-4">
      {header}
      <div className="flex min-h-0 flex-1 gap-3">
        <aside className="tile flex w-[360px] shrink-0 flex-col gap-3 overflow-y-auto overscroll-contain p-3" aria-label="Merge plan">
          {set.note && <AgentNote note={set.note} agentName={set.agentName} />}
          {notes}
          {!finished && (
            <div className="flex items-center gap-2 px-1">
              <span className="kicker">Merge order</span>
              {set.pulls.length - ended > 1 && <span className="text-2xs text-mute-2">drag to reorder</span>}
            </div>
          )}
          <MergeOrder view={view} review={review} selected={selected} mobile={false} onSelect={select} />
          {endedPulls}
          <div className="mt-1 flex flex-col gap-2 border-t border-line pt-3">
            {outcome && !(sent && telling) ? (
              outcome
            ) : (
              <>
                <span className="kicker px-1">Tell {set.agentName}</span>
                {tell}
              </>
            )}
          </div>
        </aside>
        <main className="tile min-h-0 min-w-0 flex-1 p-4">
          {pr ? (
            <PullDetail hostId={hostId} setId={setId} pr={pr} repo={view.repo} forge={set.forge} review={review} tab={tab} onTab={setTab} mobile={false} onChanged={() => q.reload(true)} />
          ) : (
            <EmptyState compact title={selected ? `${w.sigil}${selected} couldn't be read` : `No ${w.noun}`} description={view.errors.find((e) => e.startsWith(`${w.sigil}${selected}:`))} />
          )}
        </main>
      </div>
    </div>
  );
}

/** `#/pulls[/:hostId/:setId[?pr=n]]`. */
export function PullsView({ hostId, setId, pr }: { hostId?: string; setId?: string; pr?: number }) {
  if (!hostId || !setId) return <SetsList />;
  return <SetView key={`${hostId}:${setId}`} hostId={hostId} setId={setId} pr={pr} />;
}
