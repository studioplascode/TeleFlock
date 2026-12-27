import { ArrowUpRight, Brain, GitBranch, MessagesSquare, Sparkles, SquareTerminal } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { type AgentView, useAgent, useCore, useHostStale, useLastEventAt, useSession } from "@/core";
import { isChat } from "@/core/chats";
import type { Subagent } from "@/core/gen";
import { AgentGlyph, Button, Elapsed, formatAge, formatCompact, formatElapsed, formatUsd, ProgressRing, Shimmer, Skeleton, StatusOrb, StatusPill, useNow } from "@/design";
import { openAgent, openTerminal, wantsBeside } from "@/features/board/agentActions";
import { DiffStat, HostTag } from "@/features/board/AgentCard";
import { JobsMeter, WaitingForJobs } from "@/features/board/JobsMeter";
import { ContextMeter, LiveLine, SubagentsDone } from "@/features/board/LiveBits";
import { LoadChip } from "@/features/board/LoadChip";
import { RestingLine } from "@/features/board/RecapLine";
import { RepoTag } from "@/features/board/RepoTag";
import { RetryLine } from "@/features/board/RetryLine";
import { retryOf } from "@/features/board/retry";
import { useNotableLoad } from "@/features/hosts/agentLoad";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { herdrAgentWord } from "@/features/hosts/herdrHealth";
import { useShownStatus } from "@/features/session/api";
import { StateWord } from "@/features/session/header/SessionHeader";
import { ProgressLine } from "@/features/session/header/ProgressLine";
import { useSessionUi } from "@/features/session/state";
import { SubagentMeters } from "@/features/session/subagents/SubagentMeters";
import { SUB_LABEL, SUB_STATUS, SubagentActivity } from "@/features/session/subagents/Subagents";
import { AgentNote } from "@/features/notes/AgentNote";
import { ACTIONS, agentStateId, NEEDS_WORD } from "@/features/shell/vocab";
import { Ticks } from "@/features/shell/Ticks";
import { basename } from "@/features/workspace/shared/paths";
import { peekDismiss } from "./store";
import { stateClock, subagentLineage, type SummaryView, useSummary } from "./summary";

/** The card's heading: its dialog is labelled by it (one card shows at a time). */
export const PEEK_TITLE_ID = "tf-peek-title";

const NO_SUBS: readonly Subagent[] = [];

/** One `term` / value row of a card's facts. */
function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-2xs font-bold text-mute">{term}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-2">{children}</dd>
    </>
  );
}

/** "made 2m ago" under the summary (its own clock). */
function MadeAgo({ at }: { at: number }) {
  const now = useNow(30_000);
  return <>{now - at < 60_000 ? "just now" : formatAge(now - at)}</>;
}

/** The model's three lines: a skeleton while they are made, the old ones (marked) while newer ones are; nothing when there are none. */
function SummaryBlock({ view }: { view: SummaryView }) {
  if (view.kind === "off" || view.kind === "none") return null;
  const lines = view.lines;
  return (
    <section
      aria-label="In short"
      aria-busy={view.kind === "loading"}
      className="mx-3 rounded-lg bg-accent/[0.07] px-3 py-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_22%,transparent)]"
    >
      <p className="mb-1 flex items-center gap-1.5 text-2xs font-bold text-accent-hi">
        <Sparkles className="size-3" aria-hidden />
        In short
        <span className="font-semibold text-mute-2">
          {view.kind === "ready" ? (
            <>
              · <MadeAgo at={view.madeAt} />
            </>
          ) : (
            lines && <Shimmer>· updating…</Shimmer>
          )}
        </span>
      </p>
      {lines ? (
        <ul className="flex flex-col gap-0.5 text-[12.5px] leading-snug">
          {lines.map((line, i) => (
            <li key={`${i}:${line}`} className={i === 0 ? "font-semibold text-ink" : "text-ink-2"}>
              <Ticks text={line} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex flex-col gap-1.5 py-0.5" aria-label="Summarising…">
          <Skeleton className="h-3 w-[92%]" />
          <Skeleton className="h-3 w-[76%]" />
          <Skeleton className="h-3 w-[58%]" />
        </div>
      )}
    </section>
  );
}

/** The state's time with its verb ("turn 4:12", "waiting 1:03", "finished 3m ago"), the last event, its age; its own clock. */
function Times({ agent }: { agent: AgentView }) {
  const state = agentStateId(agent);
  const now = useNow(state === "running" || state === "needs" ? 1000 : 30_000);
  const last = useLastEventAt(agent.key);
  return (
    <>
      <span className="tabular">{stateClock(agent, now)}</span>
      {last !== undefined && <span className="text-mute tabular">last event {formatAge(now - last)}</span>}
      {agent.startedAt !== undefined && <span className="text-mute tabular">started {formatAge(now - agent.startedAt)}</span>}
    </>
  );
}

/** The card actions: each closes the card first. `autoFocus`: the first one of a card opened with Ctrl/⌘+I. */
function Action({ icon, label, run, autoFocus = false }: { icon: ReactNode; label: string; run: (e: MouseEvent) => void; autoFocus?: boolean }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={icon}
      autoFocus={autoFocus}
      onClick={(e) => {
        peekDismiss();
        run(e);
      }}
    >
      {label}
    </Button>
  );
}

/**
 * A main agent's hover card: who and where, the model's summary, what it does now, how far along, and its numbers.
 * `focus`: opened from the keyboard, so its first action takes focus.
 */
export function AgentPeek({ agentKey, focus }: { agentKey: string; focus: boolean }) {
  const agent = useAgent(agentKey);
  const hostId = agent?.hostId ?? "";
  const stale = useHostStale(hostId);
  const herdr = useHerdrDown(hostId);
  const heavy = useNotableLoad(agentKey);
  const worktree = useCore((s) => (agent ? s.hosts[hostId]?.state.workspaces.find((w) => w.id === agent.workspaceId)?.worktree : undefined));
  const summary = useSummary(agent ? { kind: "agent", agent } : null);
  const status = useShownStatus(agent);
  if (!agent) return <p className="p-3.5 text-xs text-mute">This agent is gone.</p>;
  const omp = agent.omp;
  const live = !stale && !herdr;
  const running = agent.column === "running" && live;
  const needs = agent.column === "needs" ? agent.needs : undefined;
  const retry = retryOf(agent);
  const chat = isChat(agent);
  const thinking = omp?.thinking && omp.thinking !== "off" ? omp.thinking : undefined;
  const todos = omp?.todos;
  const subs = omp?.subagents;
  return (
    <div className="flex flex-col gap-2.5 pt-3.5 pb-1">
      <header className="flex items-start gap-3 px-3.5">
        <AgentGlyph name={agent.name} size={34} status={running || needs ? status : undefined} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 id={PEEK_TITLE_ID} className="min-w-0 truncate font-display text-[15px] font-bold tracking-[-0.01em] text-ink">
              {agent.name}
            </h3>
            {agent.kind !== "omp" && <span className="shrink-0 rounded-xs bg-ink/6 px-1 text-[9.5px] font-bold text-mute uppercase">{agent.kind}</span>}
            <StatusPill status={status} activity={running ? "busy" : "silent"} size="sm" className="ml-auto">
              {herdr ? herdrAgentWord(herdr) : <StateWord agent={agent} />}
            </StatusPill>
          </div>
          {agent.title && agent.title !== agent.name && <p className="mt-0.5 line-clamp-2 text-xs font-semibold text-ink-2">{agent.title}</p>}
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <HostTag hostId={hostId} />
            <RepoTag hostId={hostId} repo={agent.repo} branch={agent.branch} cwd={agent.cwd} chat={chat} />
            {worktree && (
              <span className="inline-flex min-w-0 items-center gap-1 text-2xs font-semibold text-mute" title={`Linked worktree ${worktree.path}`}>
                <GitBranch className="size-3 shrink-0" aria-hidden />
                <span className="truncate">worktree {basename(worktree.path)}</span>
              </span>
            )}
          </div>
        </div>
      </header>

      <AgentNote agentKey={agentKey} variant="peek" beforeEdit={peekDismiss} className="mx-3" />
      <SummaryBlock view={summary} />

      <section aria-label="Now" className="flex flex-col gap-2 px-3.5">
        {needs ? (
          <div data-status="needs-you" className="rounded-lg st-soft px-2.5 py-2">
            <p className="text-[9.5px] font-extrabold tracking-[0.1em] uppercase">{NEEDS_WORD[needs.kind]}: waits on you</p>
            <p className="mt-0.5 line-clamp-3 text-xs font-bold text-ink">
              <Ticks text={needs.question || needs.title} className="text-[0.9em]" />
            </p>
          </div>
        ) : retry && live ? (
          <RetryLine wait={retry} />
        ) : omp?.jobs?.waiting && live ? (
          <WaitingForJobs jobs={omp.jobs} />
        ) : agent.column === "running" ? (
          <LiveLine live={agent.live} turnStartedAt={omp?.turnStartedAt} running={running} />
        ) : (
          <RestingLine agent={agent} lines={2} />
        )}
        <ProgressLine agentKey={agentKey} />
      </section>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 border-t border-line px-3.5 pt-2.5">
        {omp?.goal && (
          <Fact term="Goal">
            <span className="line-clamp-2">{omp.goal.objective}</span>
          </Fact>
        )}
        {todos && todos.total > 0 && (
          <Fact term="Todos">
            <span className="inline-flex shrink-0 items-center gap-1.5 tabular">
              <ProgressRing done={todos.done} total={todos.total} size={13} stroke={2} status="idle" label={null} ariaLabel={`${todos.done} of ${todos.total} todos done`} />
              <b className="font-bold text-ink">
                {todos.done}/{todos.total}
              </b>
            </span>
            {todos.current && <span className="min-w-0 truncate text-mute">{todos.current}</span>}
          </Fact>
        )}
        {subs && subs.total > 0 && (
          <Fact term="Subagents">
            <span className="tabular">
              {subs.live > 0 ? <b className="font-bold text-accent-hi">{subs.live} running</b> : "none running"} of {subs.total}
            </span>
            {subs.completionPct != null && subs.live > 0 && <SubagentsDone pct={subs.completionPct} live={subs.live} />}
          </Fact>
        )}
        {omp?.jobs && (omp.jobs.running > 0 || omp.jobs.recent > 0) && (
          <Fact term="Jobs">
            <JobsMeter jobs={omp.jobs} />
          </Fact>
        )}
        {(omp?.context || omp?.cost || (heavy && live)) && (
          <Fact term="Uses">
            {omp?.context && <ContextMeter ctx={omp.context} model={omp.model?.id} />}
            {omp?.cost && <span className="font-mono text-2xs text-ink-2 tabular">{formatUsd(omp.cost.usd)} spent</span>}
            {heavy && live && <LoadChip agentKey={agentKey} />}
          </Fact>
        )}
        {(omp?.model || thinking) && (
          <Fact term="Model">
            {omp?.model && <span className="min-w-0 truncate font-mono text-2xs">{omp.model.label ?? omp.model.id}</span>}
            {thinking && (
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs text-mute">
                <Brain className="size-3 text-mute-2" aria-hidden />
                {thinking}
              </span>
            )}
          </Fact>
        )}
        {agent.diff && !chat && (
          <Fact term="Changes">
            <DiffStat {...agent.diff} />
          </Fact>
        )}
        <Fact term="Time">
          <Times agent={agent} />
        </Fact>
      </dl>

      <footer className="flex items-center gap-0.5 border-t border-line px-2 pt-1">
        <Action icon={<ArrowUpRight />} label={ACTIONS.openSession.label} run={() => openAgent(agentKey)} autoFocus={focus} />
        {(agent.paneId || agent.parked) && <Action icon={<SquareTerminal />} label={ACTIONS.terminal.label} run={(e) => openTerminal(agentKey, wantsBeside(e))} />}
      </footer>
    </div>
  );
}

/** A subagent's hover card: where it sits, its assignment, the model's summary, what it does now, its own estimate and numbers. */
export function SubagentPeek({ agentKey, subId, focus }: { agentKey: string; subId: string; focus: boolean }) {
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  const subs = meta?.subagents ?? NO_SUBS;
  const sub = subs.find((s) => s.id === subId);
  const summary = useSummary(agent && sub ? { kind: "subagent", agent, sub, subs } : null);
  if (!agent || !sub) return <p className="p-3.5 text-xs text-mute">This subagent is no longer listed.</p>;
  const running = sub.status === "running";
  const status = SUB_STATUS[sub.status];
  const above = subagentLineage(subs, sub.id);
  return (
    <div className="flex flex-col gap-2.5 pt-3.5 pb-1">
      <header className="flex flex-col gap-1 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <StatusOrb status={status} activity={running ? "busy" : "silent"} size={9} label={null} />
          <h3 id={PEEK_TITLE_ID} className="min-w-0 truncate font-display text-[15px] font-bold tracking-[-0.01em] text-ink">
            {sub.name}
          </h3>
          <StatusPill status={status} activity={running ? "busy" : "silent"} size="sm" className="ml-auto">
            {SUB_LABEL[sub.status]}
          </StatusPill>
        </div>
        <p className="flex min-w-0 items-center gap-1 text-2xs text-mute">
          <span className="shrink-0">works for</span>
          {/* the chain keeps its room (up to most of the line); the parent's title takes what is left */}
          <b className="max-w-[75%] shrink-0 truncate font-bold text-ink-2">{[agent.name, ...above.map((s) => s.name)].join(" › ")}</b>
          {agent.title && agent.title !== agent.name && above.length === 0 && <span className="min-w-0 truncate">· {agent.title}</span>}
        </p>
        {sub.description && <p className="mt-0.5 line-clamp-3 text-xs leading-snug whitespace-pre-line text-ink-2">{sub.description}</p>}
      </header>

      <SummaryBlock view={summary} />

      <section aria-label="Now" className="flex flex-col gap-2 px-3.5">
        <SubagentActivity sub={sub} className="block truncate font-mono text-[11px] text-mute" />
        <SubagentMeters sub={sub} size="md" />
      </section>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 border-t border-line px-3.5 pt-2.5">
        {sub.model && (
          <Fact term="Model">
            <span className="min-w-0 truncate font-mono text-2xs">{sub.model}</span>
          </Fact>
        )}
        {(sub.toolCount != null || sub.tokens != null || sub.costUsd != null) && (
          <Fact term="Work">
            {sub.toolCount != null && (
              <span className="tabular">
                <b className="font-bold text-ink">{sub.toolCount}</b> tool call{sub.toolCount === 1 ? "" : "s"}
              </span>
            )}
            {sub.tokens != null && <span className="text-mute tabular">{formatCompact(sub.tokens)} tokens</span>}
            {sub.costUsd != null && <span className="font-mono text-2xs tabular">{formatUsd(sub.costUsd)}</span>}
          </Fact>
        )}
        <Fact term="Time">
          <SubTimes sub={sub} />
        </Fact>
      </dl>

      <footer className="flex items-center gap-0.5 border-t border-line px-2 pt-1">
        <Action icon={<MessagesSquare />} label="Open transcript" run={() => useSessionUi.getState().openSubagent(agentKey, subId)} autoFocus={focus} />
      </footer>
    </div>
  );
}

/** "for 4:12" while it runs, "ran 12:03 · ended 5m ago" once it stopped. */
function SubTimes({ sub }: { sub: Subagent }) {
  const now = useNow(sub.status === "running" ? null : 30_000);
  if (sub.startedAt == null) return <span className="text-mute">not started yet</span>;
  if (sub.status === "running")
    return (
      <span className="tabular">
        for <Elapsed since={sub.startedAt} />
      </span>
    );
  return (
    <>
      <span className="tabular">ran {formatElapsed((sub.endedAt ?? sub.startedAt) - sub.startedAt)}</span>
      {sub.endedAt != null && <span className="text-mute tabular">ended {formatAge(now - sub.endedAt)}</span>}
    </>
  );
}
