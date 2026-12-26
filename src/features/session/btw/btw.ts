/**
 * Side questions (omp's `/btw`) as the btw card shows them. omp lets an answer end in a message for the
 * agent, `<inject>…</inject>` (its `btw.inject`): what is said around it, whether it can go to the agent,
 * and whether the agent has it already. Pure; `store.ts` feeds it, `BtwPanel.tsx` draws it.
 */
import type { BtwEntry } from "@/core";
import type { BtwThread, BtwTurn, UserItem } from "@/core/gen";
import { queueKey } from "../composer/queue";
import { stripAnsi } from "../lib/ansi";

const OPEN = "<inject>";
const CLOSE = "</inject>";

/** An answer around its `<inject>` block. */
export interface InjectParts {
  before: string;
  inject: string;
  after: string;
  /** False while no opener has a close: the block runs to the end. */
  closed: boolean;
}

/**
 * omp's `splitBtwInject` (`session/btw-inject.ts`): an answer at its last closed block, the last opener that has a close
 * after it with the first close after that one, so a tag the prose merely mentions can't capture it. Without a closed
 * block, from the last opener to the end.
 */
export function splitInject(answer: string): InjectParts | undefined {
  const lastClose = answer.lastIndexOf(CLOSE);
  const open = lastClose === -1 ? -1 : answer.lastIndexOf(OPEN, lastClose - OPEN.length);
  if (open !== -1) {
    const close = answer.indexOf(CLOSE, open + OPEN.length);
    return { before: answer.slice(0, open), inject: answer.slice(open + OPEN.length, close), after: answer.slice(close + CLOSE.length), closed: true };
  }
  const streaming = answer.lastIndexOf(OPEN);
  if (streaming === -1) return undefined;
  return { before: answer.slice(0, streaming), inject: answer.slice(streaming + OPEN.length), after: "", closed: false };
}

/** One question of a side conversation and its answer. */
export interface ShownTurn {
  /** Its place in the conversation (0: the question that opened it). */
  turn: number;
  question?: string;
  text: string;
  done: boolean;
  /** Ended with the whole answer. */
  complete: boolean;
  /** Why it ended without one. */
  trouble?: string;
  /** When it was asked (host time); unknown until omp's history has told. */
  at?: number;
  /** The host's word on whether the agent has what it holds for it (`BtwTurn.sent`). */
  sent?: boolean;
}

/** One side conversation, oldest turn first. */
export interface BtwRow {
  id: string;
  turns: ShownTurn[];
}

function recorded(t: BtwTurn, turn: number): ShownTurn {
  const complete = t.status === "complete";
  const done = t.status !== "running";
  return { turn, question: t.question, text: t.answer, done, complete, trouble: done && !complete ? (t.error ?? t.status) : undefined, at: t.at, sent: t.sent };
}

/** A turn as it streamed. tf-hostd ends the text of one that went wrong with `⚠ <why>`. */
function streamed(t: NonNullable<BtwEntry["turns"][number]>, turn: number, known?: BtwTurn): ShownTurn {
  const mark = t.done ? (t.text.startsWith("⚠ ") ? 0 : t.text.lastIndexOf("\n\n⚠ ")) : -1;
  const trouble = mark < 0 ? undefined : t.text.slice(mark).trimStart().slice(2);
  return { turn, question: t.question ?? known?.question, text: mark < 0 ? t.text : t.text.slice(0, mark), done: t.done, complete: t.done && mark < 0, trouble, at: known?.at };
}

/** omp's history (oldest first) with what streamed live since, newest conversation first. */
export function btwRows(history: readonly BtwThread[], live: Readonly<Record<string, BtwEntry>>): BtwRow[] {
  const row = (id: string, told: readonly BtwTurn[]): BtwRow => {
    const seen = live[id]?.turns ?? [];
    const turns: ShownTurn[] = [];
    for (let i = 0; i < Math.max(told.length, seen.length); i++) {
      const [t, s] = [told[i], seen[i]];
      if (t && (t.status !== "running" || !s)) turns.push(recorded(t, i));
      else if (s) turns.push(streamed(s, i, t));
    }
    return { id, turns };
  };
  const known = new Set(history.map((t) => t.btwId));
  return [...history.map((t) => row(t.btwId, t.turns)), ...Object.keys(live).flatMap((id) => (known.has(id) ? [] : [row(id, [])]))].reverse();
}

/** A tag the end of a streaming answer has only begun. */
const PARTIAL_TAG = /<\/?(?:i(?:n(?:j(?:e(?:ct?)?)?)?)?)?$/;

/** An answer as it is shown: its prose, and the message it drafts for the agent. */
export interface AnswerParts {
  before: string;
  /** `open`: it is still being written, or was left unfinished. */
  draft?: { text: string; open: boolean };
  after: string;
}

export function answerParts(t: Pick<ShownTurn, "text" | "done" | "complete">): AnswerParts {
  const text = t.done ? t.text : t.text.replace(PARTIAL_TAG, "");
  const parts = splitInject(text);
  // In a complete answer a tag that never closed is prose.
  if (!parts || (!parts.closed && t.complete)) return { before: text, after: "" };
  // As omp sends it: control sequences stripped, trimmed.
  const draft = stripAnsi(parts.inject).trim();
  const [before, after] = [parts.before.trimEnd(), parts.after.trimStart()];
  return draft || !parts.closed ? { before, draft: { text: draft, open: !parts.closed }, after } : { before, after };
}

/** The turn holds something for the agent: a message its answer drafted, or the question no answer came to. */
export function forAgent(t: ShownTurn): boolean {
  return t.trouble !== undefined || t.text.includes(OPEN);
}

/** A message a side answer holds for the agent. */
export interface Draft {
  btwId: string;
  turn: number;
  text: string;
  /** When the question was asked (host time). */
  at: number;
  sent?: boolean;
}

/** The message turn `t` of `btwId` drafted, once its answer is over. */
export function draftIn(btwId: string, t: ShownTurn): Draft | undefined {
  if (!t.done || t.at === undefined) return undefined;
  const { draft } = answerParts(t);
  // Of an answer that broke off the host's word is about the question.
  return draft?.text && !draft.open ? { btwId, turn: t.turn, text: draft.text, at: t.at, sent: t.complete ? t.sent : undefined } : undefined;
}

/** What of a conversation can be sent to the agent, as in omp: only its newest answer's draft, once that is complete. */
export function draftOf(row: BtwRow): Draft | undefined {
  const t = row.turns.at(-1);
  return t?.complete ? draftIn(row.id, t) : undefined;
}

/** What the agent has of the user's words. */
export interface Said {
  /** By text (`queueKey`): when one of the user's messages in the loaded transcript said it last. */
  at: ReadonlyMap<string, number>;
  /** What is on its way: in omp's queue, or in this app's outbox (`queueKey`). */
  queued: ReadonlySet<string>;
  /** The loaded transcript goes back to here (host time). */
  since: number;
}

/**
 * Whether the agent has `text`, which a turn asked at `t.at` holds for it: from the transcript, so every device agrees
 * and a message taken back is one to send again. Undefined: only an older host could tell, and it doesn't.
 */
export function hasText(said: Said, text: string, t: { at?: number; sent?: boolean }): boolean | undefined {
  const key = queueKey(text);
  if (said.queued.has(key)) return true;
  if (t.at === undefined) return t.sent;
  if ((said.at.get(key) ?? Number.NEGATIVE_INFINITY) >= t.at) return true;
  return said.since <= t.at ? false : t.sent;
}

/** A draft older than this is no news. */
const NEWS_MS = 12 * 60 * 60_000;

/** The newest draft nobody sent that the user hasn't seen (`seen`: up to when they have). */
export function newDraft(rows: readonly BtwRow[], said: Said, seen: number, now: number): Draft | undefined {
  let newest: Draft | undefined;
  for (const row of rows) {
    const d = draftOf(row);
    if (d && d.at > Math.max(seen, now - NEWS_MS, newest?.at ?? 0) && hasText(said, d.text, d) === false) newest = d;
  }
  return newest;
}

/** The user's message is one a side answer drafted. Hosts before 0.10.3 report it as a system turn of omp's `btw-inject`. */
export function fromBtw(item: Pick<UserItem, "fromBtw" | "synthetic" | "author">): boolean {
  return item.fromBtw === true || (item.synthetic && item.author === "btw-inject");
}

/** Alt+I, omp's key for "Send as steer": the letter, or the I key where Alt types a symbol instead (macOS). */
export function isSendDraftKey(e: { key: string; code?: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  return e.key === "i" || e.key === "I" || (e.code === "KeyI" && !/^[a-z]$/i.test(e.key));
}
