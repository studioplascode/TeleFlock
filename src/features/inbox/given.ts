import { create } from "zustand";
import { answerDraftKey, clearAnswerDrafts, drafts } from "@/core";
import type { Answer, AskStep } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import { askGoesOn, withNote } from "./answers";

/*
 * Answers given here whose question the host still lists: on their way to it, or taken with its next state still coming.
 * Every answer surface reads them, so a question answered on one shows so on all of them, and the Answer-next HUD goes on to
 * the next question (`hudRound.ts`) without waiting for the host. One that didn't get through is forgotten: its question is
 * open again.
 */

export interface GivenAnswer {
  requestId: string;
  /** The control it was given with, which shows that it is under way: a button's name ("skip"), or an option's ({@link byOption}). */
  by: string;
  /** What was answered ("Sent · Allow once"). */
  label: string;
  /** The same ask goes on with another question of its form (`askGoesOn`). */
  goesOn: boolean;
  /** The host has it. */
  taken: boolean;
}

/** How long an answer the host took keeps its question closed. One still asked then never reached omp: it is open again. */
const TAKEN_MS = 30_000;

/** `by` of an option's tile. Its id is the agent's, often its label: it could read like a button's name. */
export function byOption(id: string): string {
  return `option:${id}`;
}

/** By agent: it asks one question at a time. */
export const useGivenAnswers = create<{ byAgent: Readonly<Record<string, GivenAnswer>> }>()(() => ({ byAgent: {} }));

/** The answer given here to this pending request, if any. */
export function useGiven(agentKey: string, requestId: string | undefined): GivenAnswer | undefined {
  return useGivenAnswers(({ byAgent }) => (byAgent[agentKey]?.requestId === requestId ? byAgent[agentKey] : undefined));
}

/** The question still waits for an answer: it is asked, and none was given here. */
function stillOpen(agentKey: string, requestId: string): boolean {
  const { agents, sessions } = coreStore.getState();
  const agent = agents[agentKey];
  const asked = [sessions[agentKey]?.ui?.id, agent?.needs?.requestId, agent?.replies?.ask?.requestId].includes(requestId);
  return asked && useGivenAnswers.getState().byAgent[agentKey]?.requestId !== requestId;
}

/** Puts `next` in `was`'s place (null: none), unless another question of the agent was answered since. */
function replace(agentKey: string, was: GivenAnswer, next: GivenAnswer | null): void {
  useGivenAnswers.setState((s) => {
    if (s.byAgent[agentKey] !== was) return s;
    const { [agentKey]: _, ...rest } = s.byAgent;
    return { byAgent: next ? { ...rest, [agentKey]: next } : rest };
  });
}

/** Shows `answer` as given while it is `sent` (which resolves whether it got through). Resolves the same. */
export async function give(agentKey: string, answer: Omit<GivenAnswer, "taken">, sent: Promise<boolean>): Promise<boolean> {
  const given: GivenAnswer = { ...answer, taken: false };
  useGivenAnswers.setState((s) => ({ byAgent: { ...s.byAgent, [agentKey]: given } }));
  const ok = await sent;
  const taken = { ...given, taken: true };
  replace(agentKey, given, ok ? taken : null);
  if (ok) setTimeout(() => replace(agentKey, taken, null), TAKEN_MS);
  return ok;
}

export interface QuestionAnswer {
  requestId: string;
  step: AskStep | undefined;
  /** The control it is given with, and what shows as answered ({@link GivenAnswer}). */
  by: string;
  label: string;
  answer: Partial<Answer>;
}

/**
 * Gives a question its answer from one of the app's cards, once: a question that is gone, or answered meanwhile (the
 * words of this answer were still being tidied), gets nothing. The note on a deck's card goes along as it is now.
 * Delivered (`send`), its drafts are gone, and what the person corrected in dictated words joins their words (Your
 * words). Resolves whether it got through.
 */
export async function giveAnswer(agentKey: string, { requestId, step, by, label, answer }: QuestionAnswer, send: (answer: Answer) => Promise<boolean>): Promise<boolean> {
  if (!stillOpen(agentKey, requestId)) return false;
  const key = (field: string) => answerDraftKey(agentKey, requestId, field);
  const full: Answer = { choices: [], cancel: false, chat: false, ...withNote(step, answer, drafts.get(key("note"), step?.note ?? "")) };
  const lessons = [
    ...(full.text === undefined ? [] : [lessonFor(key("other"), full.text), lessonFor(key("text"), full.text)]),
    ...(full.note === undefined ? [] : [lessonFor(key("note"), full.note)]),
  ];
  if (!(await give(agentKey, { requestId, by, label, goesOn: askGoesOn(step, answer) }, send(full)))) return false;
  for (const learn of lessons) learn();
  clearAnswerDrafts(agentKey, requestId);
  return true;
}
