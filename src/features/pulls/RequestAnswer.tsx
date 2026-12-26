import { ArrowRight, Check, ExternalLink, Eye, GitMerge, LoaderCircle, MessageSquareWarning, Send, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { core, draftKey, navigate, openLink, toApiError, useDraft, useDraftState } from "@/core";
import type { PullRequest, PullSend, PullSet, PullSetRequest } from "@/core/gen";
import { BottomSheet, Button, Dialog, DialogContent, Textarea, cn, formatAge, toast, useNow } from "@/design";
import { ciOf, ciWords, nextWaiting } from "./model";
import { closingLine, findingsWords, reviewOf } from "./request";
import { Outcome } from "./SetOutcome";
import { useAllSets } from "./SetRow";

/*
 * The user's word on a pull request they were asked to review (architecture §6.48): approve it on
 * GitHub (`pulls.approve`), or have the agent change it (`pulls.askChanges`): it pushes to the pull
 * request's branch, the author is asked nothing. And what stands there afterwards.
 */

/** The answer while it is put together: kept per version of the set, on every page of it, until it is sent. */
export interface Answer {
  picked: readonly number[];
  toggle: (id: number) => void;
  pick: (ids: readonly number[]) => void;
  words: string;
  setWords: (text: string) => void;
  clear: () => void;
  /** There is something to ask for. */
  asks: boolean;
}

export function useAnswer(hostId: string, set: Pick<PullSet, "id" | "version">): Answer {
  const [picked, setPicked, clearPicked] = useDraftState<number[]>(draftKey("pulls.fix", hostId, set.id, set.version), []);
  const [words, setWords, clearWords] = useDraft(draftKey("pulls.changes", hostId, set.id, set.version));
  return {
    picked,
    toggle: (id) => setPicked((was) => (was.includes(id) ? was.filter((x) => x !== id) : [...was, id])),
    pick: (ids) => setPicked([...ids]),
    words,
    setWords,
    clear: () => {
      clearPicked();
      clearWords();
    },
    asks: picked.length > 0 || words.trim() !== "",
  };
}

interface AnswerProps {
  hostId: string;
  set: PullSet;
  request: PullSetRequest;
  pr: PullRequest;
  answer: Answer;
  onSet: (set: PullSet) => void;
  /** Read the pull request again (it moved on). */
  onStale: () => void;
}

function failed(title: string, e: unknown): void {
  const err = toApiError(e);
  toast({ title, description: err.hint ? `${err.message}. ${err.hint}` : err.message, status: "error", duration: 10_000 });
}

/** What speaks against approving now, for the confirm: CI, and what the agent would not have merged. */
function Against({ pr, set }: { pr: PullRequest; set: PullSet }) {
  const ci = ciOf(pr);
  const serious = reviewOf(set)?.findings.filter((f) => f.severity === "blocker" || f.severity === "major") ?? [];
  const lines = [...(ci === "fail" || ci === "pending" ? [`Checks: ${ciWords(pr)}`] : []), ...(serious.length ? [`${set.agentName} found ${findingsWords(serious)}`] : [])];
  if (!lines.length) return null;
  return (
    <ul className="flex flex-col gap-1 rounded-md bg-warn/10 px-3 py-2 text-xs text-warn">
      {lines.map((l) => (
        <li key={l} className="flex items-start gap-1.5">
          <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
          {l}
        </li>
      ))}
    </ul>
  );
}

/** Approve on GitHub, confirmed: with the commit it is for, a comment if wanted, and what happens to the agent. */
function ApproveButton({ hostId, set, request, pr, onSet, onStale, primary, className }: AnswerProps & { primary: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [comment, setComment, clearComment] = useDraft(draftKey("pulls.approve", hostId, set.id));
  const n = `#${pr.number}`;
  const approve = async () => {
    setBusy(true);
    try {
      const next = await core.host(hostId).call("pulls.approve", { id: set.id, number: pr.number, head: pr.headOid, comment: comment.trim() || undefined });
      clearComment();
      setOpen(false);
      onSet(next);
    } catch (e) {
      failed(`Couldn't approve ${n}`, e);
      if (toApiError(e).code === "stale") {
        setOpen(false);
        onStale();
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="sm" variant={primary ? "primary" : "secondary"} icon={<Check strokeWidth={3} />} onClick={() => setOpen(true)} className={className}>
        <span className="truncate">Approve on GitHub…</span>
      </Button>
      <Dialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
        {open && (
          <DialogContent
            title={`Approve ${n}?`}
            width={500}
            footer={
              <>
                <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button variant="primary" icon={<Check strokeWidth={3} />} loading={busy} onClick={() => void approve()}>
                  Approve
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3 text-sm text-mute">
              <p>
                <span className="font-semibold text-ink">{pr.title}</span> by @{request.author}, at <span className="font-mono text-ink-2">{pr.headOid.slice(0, 7)}</span>, the commit you see. GitHub shows it as your review.
              </p>
              <Against pr={pr} set={set} />
              <Textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={`A comment for @${request.author} (optional)`} maxHeight={160} aria-label="Comment with the approval" />
              <p className="text-xs">{set.agentName} is then marked done and its worktree removed, unless it has changes the pull request doesn't.</p>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** The words for the agent, and Send with a look at the whole message; where it can't push, the way to the author. */
function AskForm({ hostId, set, request, pr, answer, onSent }: AnswerProps & { onSent: (set: PullSet) => void }) {
  const [busy, setBusy] = useState<"preview" | "send" | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const name = set.agentName;
  const call = async (dryRun: boolean) => {
    setBusy(dryRun ? "preview" : "send");
    try {
      const r = await core.host(hostId).call("pulls.askChanges", { id: set.id, number: pr.number, findings: [...answer.picked], message: answer.words.trim() || undefined, head: pr.headOid, dryRun });
      if (dryRun) setPreview(r.text);
      else if (r.set) {
        setPreview(null);
        answer.clear();
        onSent(r.set);
      }
    } catch (e) {
      failed(dryRun ? "Couldn't write the message" : `Couldn't tell ${name}`, e);
    } finally {
      setBusy(null);
    }
  };
  const send = (
    <Button size="sm" variant={answer.asks ? "primary" : "secondary"} icon={<Send />} loading={busy === "send"} disabled={!answer.asks} onClick={() => void call(false)} className="min-w-0 flex-1">
      <span className="truncate">Have {name} change it</span>
    </Button>
  );
  if (request.noPush)
    return (
      <div className="flex flex-col gap-2.5">
        <p className="text-xs text-ink-2">
          {name} can't change it: {request.noPush}. What you want changed only @{request.author} can do.
        </p>
        <Button size="sm" icon={<ExternalLink />} onClick={() => openLink(pr.url)}>
          Say it on GitHub
        </Button>
      </div>
    );
  return (
    <div className="flex flex-col gap-2.5">
      <Textarea value={answer.words} onChange={(e) => answer.setWords(e.target.value)} placeholder="What should change? Pick findings, or say it in your words." maxHeight={160} aria-label={`What ${name} should change`} />
      <p className="text-2xs text-mute">
        {answer.picked.length > 0 && <span className="font-semibold text-ink-2">{answer.picked.length === 1 ? "1 finding" : `${answer.picked.length} findings`} picked. </span>}
        It goes to {name}, which pushes to {pr.crossRepo ? "the fork's branch" : "the pull request's branch"}; @{request.author} is asked nothing.
      </p>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" icon={<Eye />} loading={busy === "preview"} disabled={!answer.asks} onClick={() => void call(true)}>
          Preview
        </Button>
        {send}
      </div>
      <Dialog open={preview !== null} onOpenChange={(o) => !o && setPreview(null)}>
        {preview !== null && (
          <DialogContent
            title={`The message to ${name}`}
            width={640}
            footer={
              <>
                <Button variant="ghost" onClick={() => setPreview(null)}>
                  Close
                </Button>
                {send}
              </>
            }
          >
            <pre className="max-h-[60vh] overflow-auto rounded-md bg-bg-deep p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line)]">{preview}</pre>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

/**
 * The two answers. Desktop: the words for the agent stand open above Approve; phones: two buttons,
 * and the words in a sheet. What was begun leads: with findings picked or words typed it is the change,
 * else the approval, unless the agent itself wants changes.
 */
export function YourAnswer({ mobile, onCancel, ...p }: AnswerProps & { mobile: boolean; onCancel?: () => void }) {
  const { set, answer } = p;
  const approves = !answer.asks && reviewOf(set)?.advice !== "changes";
  const [asking, setAsking] = useState(false);
  const form = (
    <AskForm
      {...p}
      onSent={(next) => {
        setAsking(false);
        p.onSet(next);
      }}
    />
  );
  if (!mobile)
    return (
      <div className="flex flex-col gap-3">
        {form}
        <div className="flex items-center gap-2 border-t border-line pt-3">
          {onCancel && (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <ApproveButton {...p} primary={approves} className="min-w-0 flex-1" />
        </div>
      </div>
    );
  return (
    <>
      <div className="flex items-center gap-2">
        <Button size="sm" variant={answer.asks ? "primary" : "secondary"} icon={<MessageSquareWarning />} onClick={() => setAsking(true)} className="min-w-0 flex-1">
          <span className="truncate">Have it changed{answer.picked.length > 0 ? ` (${answer.picked.length})` : "…"}</span>
        </Button>
        <ApproveButton {...p} primary={approves} className="min-w-0 flex-1" />
      </div>
      <BottomSheet open={asking} onOpenChange={setAsking} title={`Have ${set.agentName} change it`}>
        {form}
      </BottomSheet>
    </>
  );
}

/** Changes are with the agent: when and from where they went, what was asked, its session, and Approve all the same. */
export function AskedChanges({ sent, agentGone, onAgent, onAgain, ...p }: AnswerProps & { sent: PullSend; agentGone: boolean; onAgent: () => void; onAgain: () => void }) {
  const now = useNow(30_000);
  const name = p.set.agentName;
  return (
    <section className="flex flex-col gap-2.5" aria-label={`${name} changes it`}>
      <Outcome icon={<Send />} tone="bg-accent/14 text-accent-ink" title={`${name} changes it`} when={`asked ${formatAge(now - sent.at)} from ${sent.device}`}>
        <span className="mt-1 text-xs text-ink-2">It pushes to #{p.pr.number} and shows it to you again.</span>
        {agentGone && <span className="text-2xs text-warn">{name} is no longer on the board.</span>}
      </Outcome>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onAgain}>
          Ask again…
        </Button>
        {!agentGone && (
          <Button size="sm" variant="primary" icon={<ArrowRight />} className="min-w-0 flex-1" onClick={onAgent}>
            <span className="truncate">Open {name}</span>
          </Button>
        )}
      </div>
    </section>
  );
}

/** After the approval (or the merge, the close): what the forge has, what becomes of the agent and its worktree, and what waits next. */
export function RequestDone({ hostId, set, request, how, merge }: { hostId: string; set: PullSet; request: PullSetRequest; how?: { title: string; at: number }; merge?: ReactNode }) {
  const now = useNow(15_000);
  const next = nextWaiting(useAllSets(), hostId, set.id);
  const a = request.approved;
  const closing = closingLine(request, set.agentName);
  const at = how?.at ?? a?.at;
  const title = how?.title ?? "Approved on GitHub";
  const from = !how && a ? (a.device ? ` from ${a.device}` : ", on GitHub itself") : "";
  return (
    <section className="flex flex-col gap-2.5" aria-label={title}>
      <Outcome icon={how ? <GitMerge /> : <Check strokeWidth={3} />} tone="bg-done/14 text-done" title={title} when={at ? `${formatAge(now - at)}${from}` : ""}>
        {closing && (
          <span className={cn("mt-1 flex items-start gap-1.5 text-xs [overflow-wrap:anywhere]", closing.state === "kept" ? "text-warn" : "text-ink-2")}>
            {closing.state === "running" ? <LoaderCircle className="tf-keep mt-0.5 size-3 shrink-0 animate-spin" aria-hidden /> : closing.state === "kept" ? <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden /> : null}
            {closing.state === "kept" ? `Its worktree stays: ${closing.text}` : closing.text}
          </span>
        )}
        {closing?.state === "kept" && (
          <button type="button" onClick={() => navigate({ name: "cleanup", hostId })} className="focus-ring relative self-start rounded-xs text-xs font-semibold text-accent-ink touch-hit-tight hover:underline">
            Look at it in Cleanup
          </button>
        )}
      </Outcome>
      {next ? (
        <Button size="sm" variant="primary" icon={<ArrowRight />} className="w-full" onClick={() => navigate({ name: "pulls", hostId: next.hostId, setId: next.id })}>
          <span className="truncate">Next: {next.title}</span>
        </Button>
      ) : (
        <Button size="sm" className="w-full" onClick={() => navigate({ name: "pulls" })}>
          All pull requests
        </Button>
      )}
      {merge}
    </section>
  );
}
