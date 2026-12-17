import type { AgentView } from "@/core";

/*
 * Ask me now (architecture §6.35): one omp `/btw` side question to each running agent for the
 * decisions it will need in the next few hours, shown as ask cards, and the answers sent back to it
 * as one "decisions in advance" message. Pure (tested in `askAhead.test.ts`).
 */

/** What each agent is asked: the owner's question, then the shape TeleFlock reads its reply in. */
export const ASK_QUESTION = [
  "Which decisions will you need from me in the next few hours? Up to 3, with your recommendation, or none.",
  "Reply in this form so TeleFlock can show each as a question card: one block per decision, its first line `DECISION: <the question>`, then one line `- <option>` per option, your recommendation marked `(recommended)`. If you need none, reply `NONE`.",
].join("\n");

/** At most this many decisions per agent, and options per decision. */
export const MAX_DECISIONS = 3;
const MAX_OPTIONS = 6;
/** A side question replays the agent's context (from the prompt cache) and adds the question and its reply. */
const QUESTION_TOKENS = 150;
const REPLY_TOKENS = 350;

export interface AheadOption {
  label: string;
  recommended: boolean;
}

/** One decision an agent foresees. No options: the reply wasn't in the form, the user answers in words. */
export interface AheadDecision {
  question: string;
  options: AheadOption[];
  /** Lines of the block that are neither the question nor an option (the agent's reasons). */
  detail?: string;
}

/** Running omp agents that can take a side question: TeleFlock's bridge, a live link. */
export function askTargets(agents: readonly AgentView[], online: (hostId: string) => boolean): AgentView[] {
  return agents.filter((a) => a.kind === "omp" && !a.parked && a.column === "running" && a.omp?.bridge && a.omp.link === "live" && online(a.hostId));
}

/** What asking costs: the agents' context (read again, mostly from cache) plus question and reply; `unknown` agents report no context size. */
export function askEstimate(targets: readonly AgentView[]): { tokens: number; context: number; unknown: number } {
  let context = 0;
  let unknown = 0;
  for (const a of targets) {
    const t = a.omp?.context?.tokens;
    if (t === undefined) unknown++;
    else context += t;
  }
  return { tokens: context + targets.length * (QUESTION_TOKENS + REPLY_TOKENS), context, unknown };
}

/** "≈ 412k tokens", "≈ 1.2M tokens", "≈ 900 tokens". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `≈ ${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M tokens`;
  if (n >= 1_000) return `≈ ${Math.round(n / 1_000)}k tokens`;
  return `≈ ${n} tokens`;
}

const MARK = String.raw`\s*(?:\((?:recommended|my recommendation|empfohlen)\)|\[(?:recommended|empfohlen)\]|[-–—]\s*recommended|★)\s*`;
const RECOMMENDED = new RegExp(MARK, "i");
const RECOMMENDED_ALL = new RegExp(MARK, "gi");
const NONE = /^(?:none|keine|nothing|no decisions?)\b/i;
const DECISION = /^(?:#{1,4}\s*)?(?:\*\*)?(?:decision|frage|entscheidung|question|q)\s*\d*\s*(?:\*\*)?\s*[:.)-]\s*(?:\*\*)?\s*(.+)$/i;
const NUMBERED = /^(?:\*\*)?\d+[.)]\s+(.+)$/;
const OPTION = /^(?:[-*•]|[a-f][.)])\s+(.+)$/i;

function clean(s: string): string {
  return s.replace(/\*\*/g, "").replace(/`/g, "").trim();
}

/**
 * The decisions an agent's reply names, at most 3 with at most 6 options each: blocks of
 * `DECISION: …` (or `Q:`, a numbered line) and `- option` lines, `(recommended)` or ★ marking its
 * pick; `NONE` (or nothing) is none. A reply in any other form is one decision without options,
 * the whole reply as its question, so it can still be answered in words.
 */
export function parseDecisions(reply: string): AheadDecision[] {
  const text = reply.replace(/```[a-z]*\n?/gi, "").trim();
  if (text === "") return [];
  const out: AheadDecision[] = [];
  let cur: AheadDecision | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const decision = DECISION.exec(line) ?? (cur?.options.length || !cur ? NUMBERED.exec(line) : null);
    const option = OPTION.exec(line);
    if (decision && !(option && cur)) {
      cur = { question: clean(decision[1] ?? ""), options: [] };
      out.push(cur);
    } else if (option && cur) {
      const label = option[1] ?? "";
      const plain = clean(label.replace(RECOMMENDED_ALL, " "));
      if (plain && cur.options.length < MAX_OPTIONS) cur.options.push({ label: plain, recommended: RECOMMENDED.test(label) });
    } else if (cur) {
      cur.detail = cur.detail ? `${cur.detail} ${clean(line)}` : clean(line);
    }
  }
  const found = out.filter((d) => d.question !== "").slice(0, MAX_DECISIONS);
  if (found.length > 0) return found;
  if (NONE.test(clean(text))) return [];
  return [{ question: clean(text), options: [] }];
}

/** An answer: an option's label, or the user's own words. */
export interface AheadAnswer {
  question: string;
  answer?: string;
  /** The user's own words, not an option. */
  typed?: boolean;
}

/**
 * The message back to the agent: every decision answered in advance, then those left open. Sent
 * as the user's message, so it reaches a working agent at its next step.
 */
export function aheadMessage(answers: readonly AheadAnswer[]): string {
  const done = answers.filter((a) => a.answer?.trim());
  const open = answers.filter((a) => !a.answer?.trim());
  const lines = ["Decisions in advance (I answered these before going away; use them when you get there instead of asking):"];
  done.forEach((a, i) => lines.push(`${i + 1}. ${a.question} → ${a.typed ? `“${a.answer?.trim()}”` : a.answer?.trim()}`));
  if (open.length > 0) lines.push(`Not decided yet: ${open.map((a) => a.question).join("; ")}. Ask about these if they come up.`);
  return lines.join("\n");
}
