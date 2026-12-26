import { agentKey, type AgentView, core, type CoreState, isApiError } from "@/core";
import { exchangeOf } from "@/core/exchange";
import type { BtwThread, DictationContext, DictationContextParams, DictationExchange, DictationMessage, NeedsYou, SubagentDigest } from "@/core/gen";
import { asShown } from "@/core/ompRefs";
import type { RambleContext } from "@/core/rambler";
import type { RambleConversation, RambleQuestion } from "@/core/ramblePrompt";
import { coreStore } from "@/core/store/store";
import { askText } from "@/features/inbox/askText";
import { followUpsOf, offeredReplies } from "@/features/replies/replies";
import { contextFromRows, withoutQuestion } from "@/features/session/ask/askContext";
import { wordsForRambler, wordsForVocabulary } from "./dictionary";
import { primeVocabulary, type TermKind, type VocabTarget, vocabularyOf } from "./vocabulary";

/*
 * What Rambler is told with a dictation (docs/architecture.md §6.10 "What it is told"), so it knows which word was
 * meant and what "the second one" is: the box's vocabulary (`./vocabulary`) and
 * - from the host (`session.dictationContext`, hosts ≥ 0.10.3), which has the whole session wherever the box is: the
 *   newest exchange of the agent's session or of the subagent the words go to; for Dispatch the repository in short;
 * - from the app: the agent's goal and what it does now, the question or plan that waits, the replies and follow-ups on
 *   offer, a `/btw` conversation's turns, and what the box holds already.
 * The host's part is fetched when the microphone goes on and again when it goes off (`primeContext`), so it is there,
 * or nearly, once the last words are.
 */

/** A copy this young is taken as it is once the words are in; one older than `OLD_MS` is about something else by now. */
const FRESH_MS = 3_000;
const OLD_MS = 10 * 60_000;
/** Copies kept: a box is seldom the only one dictated into. */
const KEPT = 12;
/** Hosts that answered `unknown_method` (before 0.10.3) are not asked again for this long, unless their tf-hostd changed. */
const NO_CONTEXT_MS = 10 * 60_000;

interface Told {
  at: number;
  value: DictationContext | null;
  pending?: Promise<void>;
}

const told = new Map<string, Told>();
const noContext = new Map<string, number>();

export interface ContextIo {
  about(hostId: string, params: DictationContextParams): Promise<DictationContext>;
  /** What a host before 0.10.3 tells of a subagent (its hover card's, ≥ 0.10.0). */
  subagent(hostId: string, agentId: string, subagentId: string): Promise<SubagentDigest>;
  /** The session's `/btw` conversations. */
  btw(hostId: string, agentId: string): Promise<readonly BtwThread[]>;
  state(): CoreState;
  now(): number;
  /** The longest the call waits for the host's parts; it takes the copies there are then. */
  waitMs: number;
}

const realIo: ContextIo = {
  about: (hostId, params) => core.host(hostId).call("session.dictationContext", params),
  subagent: (hostId, agentId, subagentId) => core.host(hostId).call("session.subagentDigest", { agentId, subagentId }),
  btw: (hostId, agentId) => core.host(hostId).call("agent.btwHistory", { agentId }).then((h) => h.threads),
  state: () => coreStore.getState(),
  now: () => Date.now(),
  waitMs: 3_000,
};
let io = realIo;

/** Tests: another host, app state and clock; none puts the real ones back. */
export function setContextIo(next: Partial<ContextIo> | null): void {
  io = { ...realIo, ...next };
  told.clear();
  noContext.clear();
}

const keyOf = (t: VocabTarget) => [t.hostId, t.agentId, t.subagentId, t.btwId, t.cwd].map((p) => p ?? "").join("\u0001");
/** A host with the tf-hostd it runs: an app may meet it before its update has arrived. */
const buildOf = (hostId: string) => `${hostId}\u0001${io.state().hosts[hostId]?.state.info.hostdVersion ?? ""}`;

/** A side conversation as an exchange: its newest questions and answers. */
function sideExchange(turns: BtwThread["turns"]): DictationExchange {
  const messages = turns.slice(-3).flatMap((t): DictationMessage[] => [
    { by: "user", text: t.question },
    { by: "agent", text: t.answer },
  ]);
  return { messages: messages.filter((m) => m.text.trim()), tools: [] };
}

/** What the host knows of what the words are about; null for a box it knows nothing of. */
async function read({ hostId, agentId, subagentId, btwId, cwd }: VocabTarget): Promise<DictationContext | null> {
  if (agentId && btwId) {
    const thread = (await io.btw(hostId, agentId)).find((b) => b.btwId === btwId);
    return thread ? { exchange: sideExchange(thread.turns) } : null;
  }
  if (!agentId && !cwd) return null;
  const build = buildOf(hostId);
  if ((noContext.get(build) ?? 0) <= io.now()) {
    try {
      return await io.about(hostId, agentId ? { agentId, ...(subagentId ? { subagentId } : {}) } : { cwd });
    } catch (e) {
      if (!isApiError(e) || e.code !== "unknown_method") throw e;
      noContext.set(build, io.now() + NO_CONTEXT_MS);
    }
  }
  if (!agentId || !subagentId) return null;
  const d = await io.subagent(hostId, agentId, subagentId);
  return { exchange: { ...(d.assignment ? { task: d.assignment } : {}), messages: d.notes.map((text) => ({ by: "agent", text })), tools: d.tools } };
}

/** Fetches the host's part for `t` unless a copy younger than `freshMs` is there or one is on its way. */
export function primeContext(t: VocabTarget, freshMs = FRESH_MS): Promise<void> {
  const key = keyOf(t);
  const cur = told.get(key);
  if (cur?.pending) return cur.pending;
  if (cur && io.now() - cur.at < freshMs) return Promise.resolve();
  // A failed fetch keeps the copy there was: what was said a moment ago beats nothing.
  const had: Told = { at: cur?.at ?? 0, value: cur?.value ?? null };
  const pending = read(t)
    .then((value): Told => ({ at: io.now(), value }), () => had)
    .then((got) => {
      told.delete(key);
      told.set(key, got);
      if (told.size > KEPT) told.delete(told.keys().next().value ?? key);
    });
  told.set(key, { ...had, pending });
  return pending;
}

/** Waits for `done`, at most `ms`. */
function atMost(done: Promise<unknown>, ms: number): Promise<void> {
  // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void done.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The agent's goal and what it does now, from its card; one that `waits` shows its question there. */
function workOf(agent: AgentView, waits: boolean): string {
  const o = agent.omp;
  const live = waits ? undefined : (agent.live.tool?.label ?? agent.live.line);
  return [o?.goal?.objective && `Goal: ${o.goal.objective}`, o?.todos?.current && `Now: ${o.todos.current}`, o?.progress?.stage && `Step: ${o.progress.stage}`, live && `Live: ${live}`]
    .filter(Boolean)
    .join("\n");
}

/** What waits for the person's answer: the request the words answer, else (a box that writes a message) the one on the agent's card. */
function waiting(t: VocabTarget, agent: AgentView): NeedsYou | undefined {
  if (t.requestId === undefined) return agent.needs?.answerable ? agent.needs : undefined;
  return [agent.needs, agent.replies?.ask].find((n) => n?.requestId === t.requestId);
}

function questionOf(n: NeedsYou, answers: boolean, plan: string | undefined): RambleQuestion {
  const { headline, body } = askText({ title: n.title, message: n.question, ...(n.command ? { command: n.command } : {}), approval: n.kind === "approval" });
  const review = n.kind === "planReview";
  const detail = [...new Set([body, review ? undefined : n.detail, n.command, n.step?.card?.content])].filter((d) => d?.trim()).join("\n");
  const thePlan = review ? (plan ?? n.detail) : undefined;
  return {
    text: headline || n.question || n.title,
    ...(detail ? { detail } : {}),
    options: n.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}), recommended: o.recommended })),
    ...(thePlan ? { plan: thePlan } : {}),
    answers,
  };
}

/** `x` with what the agent wrote right before asking (`said`) as its newest words, told once and without the question at its end. */
function asking(x: DictationExchange, said: string, question: string): DictationExchange {
  const messages = [...x.messages];
  const end = (text: string) => asShown(text).replace(/\s+/g, " ").trim().slice(-200);
  const newest = messages.findLast((m) => m.by === "agent");
  if (said.trim() && !(newest && (end(newest.text).endsWith(end(said)) || end(said).endsWith(end(newest.text))))) messages.push({ by: "agent", text: said });
  const last = messages.findLastIndex((m) => m.by === "agent");
  const words = messages[last];
  if (words) messages[last] = { ...words, text: withoutQuestion(words.text, question) };
  return { ...x, messages: messages.filter((m) => m.text.trim()) };
}

/** The conversation the words go into: the host's, else what the app holds of it, with what the agent wrote before `question`. */
function conversationOf(t: VocabTarget, state: CoreState, host: DictationContext | null, needs: NeedsYou | undefined, question: string): RambleConversation | undefined {
  const key = agentKey(t.hostId, t.agentId ?? "");
  const session = state.sessions[key];
  const sub = session?.meta?.subagents.find((s) => s.id === t.subagentId);
  const rows = t.subagentId === undefined && t.btwId === undefined && session ? session.itemIds.flatMap((id) => session.items[id] ?? []) : [];
  let x = host?.exchange ?? { ...(sub?.description ? { task: sub.description } : {}), ...exchangeOf(rows) };
  if (needs) x = asking(x, needs.context ?? (session && needs.kind === "ask" ? contextFromRows(session.itemIds, session.items, session.ui?.callId) : ""), question);
  if (!x.messages.length && !x.tools.length && !x.task) return undefined;
  if (t.subagentId !== undefined) return { ...x, of: "With this subagent" };
  return t.btwId === undefined ? x : { ...x, of: "A side conversation about the agent's session (/btw), which the agent doesn't read" };
}

/**
 * What Rambler is told besides the transcript (`createRambler`'s `context`); `draft` is what stands in the box before
 * the words. With a host before 0.10.3 the exchange is read from the rows the app holds, if it holds any.
 */
export async function rambleContext(t: VocabTarget, draft = ""): Promise<RambleContext> {
  await atMost(Promise.all([primeVocabulary(t), primeContext(t)]), io.waitMs);
  const v = vocabularyOf(t);
  const copy = told.get(keyOf(t));
  const host = copy && io.now() - copy.at < OLD_MS ? copy.value : null;
  const state = io.state();
  const key = agentKey(t.hostId, t.agentId ?? "");
  const agent = state.agents[key];
  const session = state.sessions[key];
  const sub = t.subagentId === undefined ? undefined : session?.meta?.subagents.find((s) => s.id === t.subagentId);
  // A subagent's box and a side question are about their own conversation, not what the agent asks or offers.
  const own = agent && t.subagentId === undefined && t.btwId === undefined ? agent : undefined;
  const needs = own && waiting(t, own);
  const question = needs && questionOf(needs, t.requestId !== undefined, host?.exchange?.plan ?? session?.ui?.plan?.content);
  const conversation = conversationOf(t, state, host, needs, question?.text ?? "");
  const replies = question ? [] : (offeredReplies(own)?.options ?? []).map((r) => r.label);
  const later = followUpsOf(own).map((f) => f.text);
  const work = t.subagentId === undefined ? agent && workOf(agent, question !== undefined) : sub?.line && `Live: ${sub.line}`;
  const of = (kinds: readonly TermKind[]) => v.terms.filter((x) => kinds.includes(x.kind)).map((x) => x.text);
  const repo = agent?.repo ?? v.terms.find((x) => x.kind === "repo")?.text;
  const words = wordsForRambler();
  return {
    target: {
      ...(repo ? { repo } : {}),
      ...(agent?.branch ? { branch: agent.branch } : {}),
      ...(agent ? { agent: agent.name, task: agent.title } : {}),
      ...(t.subagentId === undefined ? {} : { subagent: sub?.name ?? t.subagentId }),
    },
    ...(work ? { work } : {}),
    vocabulary: {
      files: v.terms.filter((x) => x.kind === "file").map((x) => ({ path: x.text, ...(x.ambiguous ? { ambiguous: true } : {}) })),
      terms: of(["word", "agent", "repo", "branch", "symbol", "host"]),
      recent: of(["recent"]),
      commands: of(["command"]),
    },
    ...(words ? { words } : {}),
    ...(conversation ? { conversation } : {}),
    ...(question ? { question } : {}),
    ...(replies.length || later.length ? { offers: { replies, later } } : {}),
    ...(draft.trim() ? { draft } : {}),
    ...(host?.repo ? { repo: host.repo } : {}),
  };
}

/** What Rambler is told for a box that writes to no target: the person's own words as names, their corrections and keeps, and what the box holds. */
export function wordsContext(draft = ""): RambleContext {
  const terms = wordsForVocabulary();
  const words = wordsForRambler();
  return { ...(terms.length ? { vocabulary: { terms } } : {}), ...(words ? { words } : {}), ...(draft.trim() ? { draft } : {}) };
}

/**
 * The terms a rewrite made with `c` may have put in for other words (`findReplacements`): its names and identifiers,
 * and each file as `@path`, as its path and by its name.
 */
export function rambleTerms(c: RambleContext): string[] {
  const v = c.vocabulary;
  const files = (v?.files ?? []).flatMap((f) => [`@${f.path}`, f.path, f.path.split("/").pop() ?? f.path]);
  return [...files, ...(v?.terms ?? []), ...(v?.recent ?? []), ...(v?.commands ?? [])];
}
