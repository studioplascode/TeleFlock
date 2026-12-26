import { ArrowRight, ExternalLink, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { core, navigate, openLink, toApiError } from "@/core";
import type { PullFinding, PullRequest, PullSet, PullSetFinished, PullSetRequest, PullSetView } from "@/core/gen";
import { Button, IconButton, cn, toast } from "@/design";
import { Markdown } from "@/features/session/markdown/Markdown";
import type { DiffNotes } from "@/features/review/diff/DiffViewer";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { AgentVerdict, FindingNote, Findings } from "./AgentReview";
import { MergeMenu } from "./MergeMenu";
import { showsSent } from "./model";
import { type DiffPlace, PullDetail, PullFacts, PullMeta, type PullTab } from "./PullDetail";
import { reviewOf } from "./request";
import { AskedChanges, RequestDone, useAnswer, YourAnswer } from "./RequestAnswer";

export interface RequestSetProps {
  hostId: string;
  view: PullSetView;
  request: PullSetRequest;
  pr: PullRequest;
  /** A phone has the pull request on a page of its own. */
  picked: boolean;
  mobile: boolean;
  loading: boolean;
  finished?: PullSetFinished;
  /** The desktop page's header, as every set has it. */
  header: ReactNode;
  /** What couldn't be read, or is old. */
  notes: ReactNode;
  agentGone: boolean;
  onAgent: () => void;
  onSet: (set: PullSet) => void;
  reload: (refresh?: boolean) => void;
}

/**
 * Someone else's pull request the user was asked to review (architecture §6.48): on the left what
 * their agent says about it, with the findings to pick from and the two answers; beside it the pull
 * request, its findings under their lines. Phones: the agent's review first, the pull request behind
 * it, the answers at the bottom of both.
 */
export function RequestSet({ hostId, view, request, pr, picked, mobile, loading, finished, header, notes, agentGone, onAgent, onSet, reload }: RequestSetProps) {
  const { set } = view;
  const review = reviewOf(set);
  const answer = useAnswer(hostId, set);
  const [tab, setTab] = useState<PullTab>("description");
  const [place, setPlace] = useState<DiffPlace>();
  /** The changes are asked for, and the form is open once more. */
  const [again, setAgain] = useState(false);
  const over = !!finished || !!request.approved;
  const sent = !over && showsSent(set) ? set.sent : undefined;
  // What the user can still have changed.
  const picks = over || sent || request.noPush ? undefined : answer;

  const show = (to: PullTab, at?: DiffPlace) => {
    setPlace(at);
    setTab(to);
    if (mobile && !picked) navigate({ name: "pulls", hostId, setId: set.id, pr: pr.number });
  };
  const onPlace = (f: PullFinding) => f.path && show("changes", { path: f.path, note: String(f.id), nonce: Date.now() });
  const lookAgain = useCallback(async () => {
    try {
      await core.host(hostId).call("pulls.reviewStart", { repo: set.repo, number: pr.number });
      toast({ title: `${set.agentName} looks at the new commits`, description: "It shows you the pull request again when it is through.", status: "running" });
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't ask ${set.agentName}`, description: err.hint ?? err.message, status: "error" });
    }
  }, [hostId, set.repo, set.agentName, pr.number]);

  const findings = review?.findings;
  const places = useMemo(() => (findings ?? []).flatMap((f) => (f.path ? [{ key: String(f.id), path: f.path, line: f.line }] : [])), [findings]);
  const diffNotes: DiffNotes = {
    places,
    render: (key) => {
      const f = findings?.find((x) => String(x.id) === key);
      return f && <FindingNote finding={f} agentName={set.agentName} picks={picks} />;
    },
  };

  const said = (
    <>
      {review ? (
        <AgentVerdict agentName={set.agentName} review={review} headOid={over ? undefined : pr.headOid} onLook={agentGone || sent ? undefined : () => void lookAgain()} />
      ) : (
        set.note && (
          <section aria-label={`${set.agentName}'s note`} className="rounded-lg bg-tile-2 px-4 py-3 shadow-hairline">
            <span className="kicker mb-1 block">{set.agentName} says</span>
            <Markdown text={set.note} />
          </section>
        )
      )}
      {/* After changes: what it did. */}
      {review && set.version > 1 && set.note && (
        <section aria-label="What it changed" className="rounded-lg bg-tile-2 px-4 py-3 shadow-hairline max-md:px-3.5">
          <span className="kicker mb-1 block">Since you last looked</span>
          <Markdown text={set.note} className="text-sm" />
        </section>
      )}
      {notes}
      {findings && <Findings findings={findings} picks={picks} onPlace={onPlace} />}
    </>
  );
  const parts = { hostId, set, request, pr, answer, onSet, onStale: () => reload(true) };
  const answers = finished ? (
    <RequestDone hostId={hostId} set={set} request={request} how={{ title: finished.merged > 0 ? "Merged" : "Closed", at: finished.at }} />
  ) : request.approved ? (
    <RequestDone hostId={hostId} set={set} request={request} merge={pr.state === "OPEN" && mobile ? <MergeMenu hostId={hostId} setId={set.id} pr={pr} repo={view.repo} forge={set.forge} mobile leads={false} onDone={() => reload(true)} /> : undefined} />
  ) : sent && !again ? (
    <AskedChanges {...parts} sent={sent} agentGone={agentGone} onAgent={onAgent} onAgain={() => setAgain(true)} />
  ) : (
    <YourAnswer
      {...parts}
      mobile={mobile}
      onSet={(next) => {
        setAgain(false);
        onSet(next);
      }}
      onCancel={sent ? () => setAgain(false) : undefined}
    />
  );
  const detail = (
    <PullDetail hostId={hostId} setId={set.id} pr={pr} repo={view.repo} forge={set.forge} tab={tab} onTab={show} mobile={mobile} notes={diffNotes} place={place} merge={!!request.approved} onChanged={() => reload(true)} />
  );

  if (!mobile)
    return (
      <div className="flex h-full flex-col gap-3 p-4">
        {header}
        <div className="flex min-h-0 flex-1 gap-3">
          <aside className="tile flex w-[384px] shrink-0 flex-col" aria-label="The review">
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-3">{said}</div>
            <div className="shrink-0 border-t border-line p-3">{answers}</div>
          </aside>
          <main className="tile min-h-0 min-w-0 flex-1 p-4">{detail}</main>
        </div>
      </div>
    );

  const foot = <div className="glass flex shrink-0 flex-col gap-2 border-t border-line px-3 pt-2.5 pb-3">{answers}</div>;
  if (picked)
    return (
      <div className="flex h-full flex-col">
        <MobileHeader
          back
          title={`#${pr.number}`}
          subtitle={pr.title}
          actions={
            <IconButton label="Open on GitHub" size="sm" onClick={() => openLink(pr.url)}>
              <ExternalLink />
            </IconButton>
          }
        />
        <div className="min-h-0 flex-1 px-3">{detail}</div>
        {foot}
      </div>
    );
  return (
    <div className="flex h-full flex-col">
      <MobileHeader
        back
        title={`#${pr.number}`}
        subtitle={`@${request.author} asks · ${set.repo}`}
        actions={
          <IconButton label="Refresh" size="sm" onClick={() => reload(true)}>
            <RefreshCw className={cn(loading && "animate-spin tf-keep")} />
          </IconButton>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-3 pt-1 pb-4">
        <div className="flex flex-col gap-2">
          <h2 className="font-display text-lg leading-tight font-bold text-ink [overflow-wrap:anywhere]">{pr.title}</h2>
          <PullFacts pr={pr} forge={set.forge} />
          <PullMeta pr={pr} />
          <Button size="sm" trailing={<ArrowRight />} onClick={() => show("changes")} className="mt-1 w-full">
            Look at the changes
          </Button>
        </div>
        {said}
      </div>
      {foot}
    </div>
  );
}
