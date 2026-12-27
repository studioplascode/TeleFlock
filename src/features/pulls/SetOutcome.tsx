import { ArrowRight, Check, GitMerge, GitPullRequestClosed } from "lucide-react";
import type { ReactNode } from "react";
import { navigate } from "@/core";
import type { PullSend, PullSet, PullSetFinished } from "@/core/gen";
import { Button, cn, formatAge, useNow } from "@/design";
import { endedWords, forgeWords, nextWaiting } from "./model";
import { useAllSets } from "./SetRow";

/*
 * What a set's page has in place of the "Tell the agent" form (desktop: in the plan; phones: at the
 * bottom): what was sent, until something changes, and what comes next once the set is finished.
 */

export function Outcome({ icon, tone, title, when, children }: { icon: ReactNode; tone: string; title: string; when: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className={cn("grid size-8 shrink-0 place-items-center rounded-full [&_svg]:size-4", tone)} aria-hidden>
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-bold text-ink [overflow-wrap:anywhere]">{title}</span>
        <span className="text-2xs text-mute [overflow-wrap:anywhere]">{when}</span>
        {children}
      </span>
    </div>
  );
}

/**
 * The review the agent has: when it went, from which device, what it is to merge in which order, and
 * the agent's session. "Send again…" brings the form back.
 */
export function SentReview({ set, sent, agentGone, onAgent, onAgain }: { set: PullSet; sent: PullSend; agentGone: boolean; onAgent: () => void; onAgain: () => void }) {
  const now = useNow(30_000);
  const { sigil } = forgeWords(set.forge);
  const changes = set.pulls.filter((e) => e.verdict === "changes").map((e) => `${sigil}${e.number}`);
  return (
    <section className="flex flex-col gap-2.5" aria-label={`Sent to ${set.agentName}`}>
      <Outcome icon={<Check strokeWidth={3} />} tone="bg-done/14 text-done" title={`Sent to ${set.agentName}`} when={`${formatAge(now - sent.at)} from ${sent.device}`}>
        <span className="mt-1 text-xs text-ink-2 [overflow-wrap:anywhere]">
          {sent.order.length > 0 ? (
            <>
              Merge order: <span className="font-mono font-semibold">{sent.order.map((n) => `${sigil}${n}`).join(" → ")}</span>
            </>
          ) : (
            "Nothing to merge yet"
          )}
        </span>
        {changes.length > 0 && (
          <span className="text-xs text-ink-2 [overflow-wrap:anywhere]">
            Changes asked for: <span className="font-mono font-semibold">{changes.join(", ")}</span>
          </span>
        )}
        {agentGone && <span className="text-2xs text-warn">{set.agentName} is no longer on the board.</span>}
      </Outcome>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onAgain}>
          Send again…
        </Button>
        {!agentGone && (
          <Button size="sm" variant="primary" icon={<ArrowRight />} className="min-w-0 flex-1" onClick={onAgent}>
            <span className="truncate">Open {set.agentName}</span>
          </Button>
        )}
      </div>
    </section>
  );
}

/** A finished set: how it ended, and the set that waits longest next (else the list). */
export function FinishedSet({ hostId, set, finished }: { hostId: string; set: PullSet; finished: PullSetFinished }) {
  const now = useNow(60_000);
  const next = nextWaiting(useAllSets(), hostId, set.id);
  const { merged } = finished;
  const total = set.pulls.length;
  const closed = total - merged;
  const how = merged > 0 ? "merged" : "closed";
  const title = merged > 0 && closed > 0 ? endedWords(merged, closed) : total > 2 ? `All ${total} ${how}` : total === 2 ? `Both ${how}` : how === "merged" ? "Merged" : "Closed";
  return (
    <section className="flex flex-col gap-2.5" aria-label="This set is finished">
      <Outcome icon={merged > 0 ? <GitMerge /> : <GitPullRequestClosed />} tone={merged > 0 ? "bg-merged/14 text-merged" : "bg-ink/8 text-mute"} title={title} when={`${finished.at > 0 ? `${formatAge(now - finished.at)} · ` : ""}nothing here waits for you`} />
      {next ? (
        <Button size="sm" variant="primary" icon={<ArrowRight />} className="w-full" onClick={() => navigate({ name: "pulls", hostId: next.hostId, setId: next.id })}>
          <span className="truncate">Next: {next.title}</span>
        </Button>
      ) : (
        <Button size="sm" className="w-full" onClick={() => navigate({ name: "pulls" })}>
          All pull requests
        </Button>
      )}
    </section>
  );
}
