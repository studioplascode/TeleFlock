import { create } from "zustand";
import { type AgentView, core, getAgentViews, parseAgentKey, toApiError } from "@/core";
import { type AheadAnswer, type AheadDecision, ASK_QUESTION, aheadMessage, parseDecisions } from "./askAhead";

/*
 * Ask me now's round (architecture §6.35): one `/btw` per running agent, its reply read from the
 * agent's BTW history as it completes (whether or not its session is open here), the decisions as
 * ask cards, and the answers sent back as one "decisions in advance" message. Module state: replies
 * keep arriving while the sheet is closed, and it shows them when it opens again.
 */

/** How often a pending reply is looked for. */
const POLL_MS = 3_000;
/** A side question whose turn the agent's history never shows (it was lost) is given up after this. */
const LOST_MS = 2 * 60_000;

export type AheadStatus = "asking" | "answered" | "failed" | "sending" | "sent";

export interface AheadAgent {
  key: string;
  name: string;
  status: AheadStatus;
  btwId?: string;
  turn?: number;
  /** Why it has no reply (the host's words). */
  error?: string;
  decisions: AheadDecision[];
  /** By decision index: an option's label or the user's words; absent while open. */
  answers: Record<number, { answer: string; typed: boolean }>;
}

interface AheadState {
  /** When the round started; null before the first. */
  at: number | null;
  agents: Record<string, AheadAgent>;
}

export const useAhead = create<AheadState>(() => ({ at: null, agents: {} }));

function patch(key: string, p: Partial<AheadAgent>): void {
  useAhead.setState((s) => {
    const cur = s.agents[key];
    return cur ? { agents: { ...s.agents, [key]: { ...cur, ...p } } } : s;
  });
}

// Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for the agent's reply to side question `btwId` (turn `turn`) and reads its decisions. */
async function awaitReply(key: string, btwId: string, turn: number): Promise<void> {
  const { hostId, agentId } = parseAgentKey(key);
  const sent = Date.now();
  for (;;) {
    await sleep(POLL_MS);
    const cur = useAhead.getState().agents[key];
    if (cur?.btwId !== btwId || cur.status !== "asking") return;
    if (!getAgentViews().some((a) => a.key === key)) return patch(key, { status: "failed", error: "The agent left the board" });
    try {
      const history = await core.host(hostId).call("agent.btwHistory", { agentId });
      const t = history.threads.find((x) => x.btwId === btwId)?.turns[turn];
      if (!t) {
        if (Date.now() - sent > LOST_MS) return patch(key, { status: "failed", error: "Its side question never showed up in omp" });
        continue;
      }
      if (t.status === "running") continue;
      if (t.status === "complete") return patch(key, { status: "answered", decisions: parseDecisions(t.answer) });
      return patch(key, { status: "failed", error: t.error ?? `The side question was ${t.status}` });
    } catch {
      // The host may be reconnecting: look again.
    }
  }
}

/** Asks each agent once (`agent.btw`), all at once through their own hosts; replies follow by themselves. */
export async function askAhead(targets: readonly AgentView[]): Promise<void> {
  useAhead.setState({
    at: Date.now(),
    agents: Object.fromEntries(targets.map((a) => [a.key, { key: a.key, name: a.name, status: "asking" as const, decisions: [], answers: {} }])),
  });
  await Promise.all(
    targets.map(async (a) => {
      const { hostId, agentId } = parseAgentKey(a.key);
      try {
        const r = await core.host(hostId).call("agent.btw", { agentId, question: ASK_QUESTION });
        patch(a.key, { btwId: r.btwId, turn: r.turn });
        void awaitReply(a.key, r.btwId, r.turn);
      } catch (e) {
        const err = toApiError(e);
        patch(a.key, { status: "failed", error: err.code === "busy" ? "It is answering another side question: ask it later" : err.message });
      }
    }),
  );
}

/** Records (or with `undefined` clears) the answer to decision `i` of the agent's reply. */
export function setAheadAnswer(key: string, i: number, answer: { answer: string; typed: boolean } | undefined): void {
  const cur = useAhead.getState().agents[key];
  if (!cur) return;
  const answers = { ...cur.answers };
  if (answer && answer.answer.trim()) answers[i] = answer;
  else delete answers[i];
  patch(key, { answers });
}

/** The answers as the message reads them, in the reply's order. */
export function aheadAnswers(a: AheadAgent): AheadAnswer[] {
  return a.decisions.map((d, i) => ({ question: d.question, answer: a.answers[i]?.answer, typed: a.answers[i]?.typed }));
}

/** Sends the agent its decisions in advance (`agent.prompt`, delivered at its next step while it works). */
export async function sendAhead(key: string): Promise<boolean> {
  const cur = useAhead.getState().agents[key];
  if (!cur || Object.keys(cur.answers).length === 0 || cur.status === "sending" || cur.status === "sent") return false;
  const { hostId, agentId } = parseAgentKey(key);
  patch(key, { status: "sending", error: undefined });
  try {
    await core.host(hostId).call("agent.prompt", { agentId, text: aheadMessage(aheadAnswers(cur)), images: [], delivery: "auto" });
    patch(key, { status: "sent" });
    return true;
  } catch (e) {
    const err = toApiError(e);
    patch(key, { status: "answered", error: err.hint ? `${err.message} — ${err.hint}` : err.message });
    return false;
  }
}

/** Agents asked, and those whose answers went back (the plan's `ask` item). */
export function aheadCounts(s: AheadState): { agents: number; answered: number } {
  const list = Object.values(s.agents);
  return { agents: list.length, answered: list.filter((a) => a.status === "sent").length };
}
