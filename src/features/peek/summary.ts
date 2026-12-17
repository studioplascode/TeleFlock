import { useEffect, useRef } from "react";
import { create } from "zustand";
import { type AgentView, core, getTranscript, isApiError } from "@/core";
import { type AgentSummaryInput, type AiOutcome, agentSummaryPrompt, aiNamingEnabled, type SubagentSummaryInput, subagentSummaryPrompt, suggestAgentSummary, useAiNaming } from "@/core/ai";
import type { Agent, SessionDigest, Subagent, SubagentDigest, TranscriptItem } from "@/core/gen";
import { formatElapsed } from "@/design";
import { agentRenameInput } from "@/features/board/renameAgain";
import { groupSubagents } from "@/features/session/subagents/grouping";
import { SUB_LABEL } from "@/features/session/subagents/Subagents";
import { agentStateId, agentStateWord, stateTime } from "@/features/shell/vocab";
import { peekId } from "./store";

/*
 * The hover card's three lines on what an agent is doing, why, and what comes next: omp's tiny model on the
 * agent's own host (`ai.complete`, task `agentSummary`), from the host's digest of the session (`session.digest`)
 * or of the subagent's transcript (`session.subagentDigest`). One summary per card and revision of its facts, kept
 * in memory while the app runs: made when a card shows and its facts changed, at most every minute while the agent
 * works. The card never waits for it.
 */

/** How long the host's digest may take before the model is asked without it (as "Name it again" waits). */
const DIGEST_WAIT_MS = 5_000;
/** While an agent works, its summary is made again at most this often (and only when what it does changed). */
export const REFRESH_MS = 60_000;
/** Hosts without `session.subagentDigest` (tf-hostd before 0.10.0) are not asked again for this long. */
const NO_DIGEST_MS = 10 * 60_000;
/** Summaries kept; the least recently asked go first. */
const KEEP = 200;

export interface SummaryEntry {
  /** The facts it was asked for (`agentRevision` / `subagentRevision`). */
  rev: string;
  /** When it was asked for. */
  at: number;
  /** The newest summary the model gave: kept while a newer one is made, and when that fails. */
  lines: readonly string[] | null;
  /** When `lines` was made. */
  madeAt: number | null;
  /** A request is out. */
  loading: boolean;
}

export const useSummaries = create<{ byId: Readonly<Record<string, SummaryEntry>> }>(() => ({ byId: {} }));

/**
 * What an agent's summary is made from, as one string: it is made again only when this changes. Its state, turns,
 * title, the question it waits on, goal, todos, subagents, own estimate, recap, and what it does this second.
 */
export function agentRevision(a: Pick<Agent, "column" | "turns" | "title" | "needs" | "live" | "omp">): string {
  const o = a.omp;
  return [
    a.column,
    a.turns,
    a.title,
    a.needs ? (a.needs.requestId ?? a.needs.question) : "",
    o?.goal?.objective ?? "",
    o?.todos ? `${o.todos.done}/${o.todos.total} ${o.todos.current ?? ""}` : "",
    o?.subagents ? `${o.subagents.live}/${o.subagents.total}` : "",
    o?.progress ? `${Math.round(o.progress.pct)} ${o.progress.stage ?? ""}` : "",
    o?.recap?.at ?? "",
    a.live.tool?.label ?? a.live.line ?? "",
  ].join("\u0001");
}

/** What a subagent's summary is made from: its status, assignment, tool calls, own estimate, live line and end. */
export function subagentRevision(s: Subagent): string {
  return [s.status, s.description ?? "", s.toolCount ?? "", s.completionPct ?? "", s.line ?? "", s.endedAt ?? ""].join("\u0001");
}

/**
 * How long until the summary of facts `rev` is due: 0 now, Infinity not until the facts change (or while a request is
 * out). One per revision; a working agent's at most every `REFRESH_MS`, however fast its facts move.
 */
export function refreshIn(entry: SummaryEntry | undefined, rev: string, working: boolean, now: number): number {
  if (!entry) return 0;
  if (entry.loading || entry.rev === rev) return Infinity;
  return working ? Math.max(0, entry.at + REFRESH_MS - now) : 0;
}

/** The subagents `id` runs under, outermost first (the Subagents panel's tree: `parentId`, else omp's dotted id). */
export function subagentLineage(subs: readonly Subagent[], id: string): Subagent[] {
  const out: Subagent[] = [];
  for (let n = groupSubagents(subs).nodes.get(id)?.parent; n; n = n.parent) out.unshift(n.sub);
  return out;
}

/**
 * How long the agent has been in its state, with the verb the board's cards use: "turn 4:12", "waiting 1:03",
 * "finished 3m ago", an ended card's "ended …" (`stateTime`).
 */
export function stateClock(agent: Pick<Agent, "column" | "turns" | "title" | "needs" | "omp" | "stateSince" | "parked">, now: number): string | null {
  const state = agentStateId(agent);
  const ended = state === "review" || state === "fresh" ? agent.parked?.ended : undefined;
  if (ended) return stateTime("ended", ended.at, now);
  return stateTime(state, state === "needs" ? agent.needs?.since : state === "running" ? (agent.omp?.turnStartedAt ?? agent.stateSince) : agent.stateSince, now);
}

/** What the model is told about a main agent: what "Name it again" reads (`agentRenameInput`) and where it stands now. */
export function agentSummaryInput(agent: AgentView, rows: readonly TranscriptItem[], digest: SessionDigest | null, now: number): AgentSummaryInput {
  const needs = agent.column === "needs" ? agent.needs : undefined;
  const since = stateClock(agent, now);
  const progress = agent.column === "running" ? agent.omp?.progress : undefined;
  return {
    ...agentRenameInput(agent, rows, digest),
    state: needs ? `Needs the user: ${agentStateWord(agent)}` : agentStateWord(agent),
    ...(since ? { since } : {}),
    ...(needs ? { waiting: [needs.question || needs.title, needs.command].filter(Boolean).join("\n") } : {}),
    ...(progress ? { progress: { pct: progress.pct, ...(progress.stage ? { stage: progress.stage } : {}) } } : {}),
  };
}

/**
 * What the model is told about a subagent: the roster's facts, the agents it works for (the main agent, then the
 * subagents it runs under) and what the nearest of them works on, and the host's digest of its transcript.
 */
export function subagentSummaryInput(agent: AgentView, sub: Subagent, subs: readonly Subagent[], digest: SubagentDigest | null, now: number): SubagentSummaryInput {
  const above = subagentLineage(subs, sub.id);
  const running = sub.status === "running";
  const ran = sub.startedAt == null ? undefined : formatElapsed((running ? now : (sub.endedAt ?? now)) - sub.startedAt);
  const work = above.at(-1)?.description?.trim() || agent.omp?.goal?.objective.trim() || agent.title.trim();
  return {
    name: sub.name,
    status: SUB_LABEL[sub.status],
    ...(ran ? { since: running ? `for ${ran}` : `ran ${ran}` } : {}),
    ...(running && sub.completionPct != null ? { pct: sub.completionPct } : {}),
    parent: `${[agent.name, ...above.map((s) => s.name)].join(" › ")}${agent.title.trim() && agent.title !== agent.name ? ` (${agent.title.trim()})` : ""}`,
    ...(work ? { parentWork: work } : {}),
    ...(digest ? { digest } : {}),
    ...(sub.description ? { assignment: sub.description } : {}),
    ...(sub.line ? { line: sub.line } : {}),
  };
}

/** What a card summarises, as the card sees it now. */
export type SummarySubject = { kind: "agent"; agent: AgentView } | { kind: "subagent"; agent: AgentView; sub: Subagent; subs: readonly Subagent[] };

/** The card's id, the revision of the subject's facts and whether it works now; null for an agent without omp (nothing to read). */
export function summaryFacts(subject: SummarySubject): { id: string; rev: string; working: boolean } | null {
  const { agent } = subject;
  if (subject.kind === "subagent") return { id: peekId({ kind: "subagent", key: agent.key, subId: subject.sub.id }), rev: subagentRevision(subject.sub), working: subject.sub.status === "running" };
  return agent.omp ? { id: peekId({ kind: "agent", key: agent.key }), rev: agentRevision(agent), working: agent.column === "running" } : null;
}

/** What summaries touch outside this module (the host, the model, the clock), so tests can stand in for it. */
export interface SummaryIo {
  now(): number;
  /** AI naming is on and the host has not said "unavailable" lately (`aiNamingEnabled`). */
  enabled(hostId: string): boolean;
  digest(hostId: string, agentId: string): Promise<SessionDigest>;
  subagentDigest(hostId: string, agentId: string, subagentId: string): Promise<SubagentDigest>;
  /** The agent's loaded transcript (empty when its session was never opened). */
  transcript(key: string): readonly TranscriptItem[];
  suggest(hostId: string, prompt: string): Promise<AiOutcome<string[]>>;
  /** How long a digest may take. */
  digestWaitMs: number;
}

const realIo: SummaryIo = {
  now: () => Date.now(),
  enabled: aiNamingEnabled,
  digest: (hostId, agentId) => core.host(hostId).call("session.digest", { agentId }),
  subagentDigest: (hostId, agentId, subagentId) => core.host(hostId).call("session.subagentDigest", { agentId, subagentId }),
  transcript: (key) => getTranscript(key).items,
  suggest: (hostId, prompt) => suggestAgentSummary(hostId, prompt),
  digestWaitMs: DIGEST_WAIT_MS,
};

/** Hosts that answered `unknown_method` to `session.subagentDigest`, until when. */
const noSubDigest = new Map<string, number>();

/** `p`'s value, or null when it fails (`failed` sees why) or takes longer than `ms`. */
async function within<T>(p: Promise<T>, ms: number, failed?: (e: unknown) => void): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    return await Promise.race([p, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
  } catch (e) {
    failed?.(e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function put(id: string, entry: SummaryEntry): void {
  useSummaries.setState((s) => {
    const byId = { ...s.byId, [id]: entry };
    const ids = Object.keys(byId);
    for (const old of ids.sort((a, b) => (byId[a]?.at ?? 0) - (byId[b]?.at ?? 0)).slice(0, Math.max(0, ids.length - KEEP))) delete byId[old];
    return { byId };
  });
}

/** Asks the model for the subject's summary (its digest first, waited for `digestWaitMs` at most) and keeps it under `id`. */
async function summarize(subject: SummarySubject, id: string, rev: string, io: SummaryIo): Promise<void> {
  const { agent } = subject;
  const before = useSummaries.getState().byId[id];
  const at = io.now();
  put(id, { rev, at, lines: before?.lines ?? null, madeAt: before?.madeAt ?? null, loading: true });
  let prompt: string;
  if (subject.kind === "agent") {
    const digest = await within(io.digest(agent.hostId, agent.id), io.digestWaitMs);
    prompt = agentSummaryPrompt(agentSummaryInput(agent, io.transcript(agent.key), digest, io.now()));
  } else {
    const asks = (noSubDigest.get(agent.hostId) ?? 0) <= io.now();
    const digest = asks
      ? await within(io.subagentDigest(agent.hostId, agent.id, subject.sub.id), io.digestWaitMs, (e) => {
          if (isApiError(e) && e.code === "unknown_method") noSubDigest.set(agent.hostId, io.now() + NO_DIGEST_MS);
        })
      : null;
    prompt = subagentSummaryPrompt(subagentSummaryInput(agent, subject.sub, subject.subs, digest, io.now()));
  }
  const out = await io.suggest(agent.hostId, prompt);
  const kept = useSummaries.getState().byId[id];
  put(id, out.ok ? { rev, at, lines: out.value, madeAt: io.now(), loading: false } : { rev, at, lines: kept?.lines ?? null, madeAt: kept?.madeAt ?? null, loading: false });
}

/**
 * Starts the subject's summary when it is due (`refreshIn`) and AI naming is on for its host. Returns how long until
 * it is due when that is later (Infinity: not until its facts change, or one is being made now).
 */
export function ensureSummary(subject: SummarySubject, io: SummaryIo = realIo): number {
  const facts = summaryFacts(subject);
  if (!facts || !io.enabled(subject.agent.hostId)) return Infinity;
  const wait = refreshIn(useSummaries.getState().byId[facts.id], facts.rev, facts.working, io.now());
  if (wait > 0) return wait;
  void summarize(subject, facts.id, facts.rev, io);
  return Infinity;
}

/** What the card shows of the summary: nothing (`off`: AI naming off, the host can't, no omp), a skeleton, the lines, or none (it failed). */
export type SummaryView = { kind: "off" } | { kind: "loading"; lines: readonly string[] | null } | { kind: "ready"; lines: readonly string[]; madeAt: number } | { kind: "none" };

/** The summary of a shown card's subject: made when due while the card shows (`ensureSummary`), kept afterwards. */
export function useSummary(subject: SummarySubject | null): SummaryView {
  const facts = subject && summaryFacts(subject);
  const on = useAiNaming(subject?.agent.hostId);
  const entry = useSummaries((s) => (facts ? s.byId[facts.id] : undefined));
  const latest = useRef(subject);
  useEffect(() => {
    latest.current = subject;
  });
  const id = facts?.id;
  const rev = facts?.rev;
  const working = facts?.working;
  // `entry` too: once a request settles, a revision that moved on meanwhile is due (or will be)
  useEffect(() => {
    if (!on || id === undefined || !latest.current) return;
    const wait = ensureSummary(latest.current);
    if (!Number.isFinite(wait)) return;
    const timer = window.setTimeout(() => latest.current && ensureSummary(latest.current), wait);
    return () => clearTimeout(timer);
  }, [on, id, rev, working, entry]);
  if (!on || !facts) return { kind: "off" };
  if (!entry || entry.loading) return { kind: "loading", lines: entry?.lines ?? null };
  return entry.lines && entry.madeAt !== null ? { kind: "ready", lines: entry.lines, madeAt: entry.madeAt } : { kind: "none" };
}

/** Tests only: forget every summary and the hosts without subagent digests. */
export function resetSummaries(): void {
  useSummaries.setState({ byId: {} });
  noSubDigest.clear();
}
