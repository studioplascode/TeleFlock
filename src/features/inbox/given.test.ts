import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { type AgentView, answerDraftKey, drafts } from "@/core";
import type { Answer, AskStep } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { byOption, giveAnswer, useGivenAnswers } from "./given";

const KEY = "h::ada";
const CARD: AskStep = { index: 1, total: 4, canBack: true, canSkip: true, card: { yes: "Keep", no: "Drop" }, canNote: true };

/** The host asks `requestId` (null: nothing any more). */
function asks(requestId: string | null) {
  const needs = requestId === null ? undefined : { kind: "ask", requestId, since: 0, title: "Badge count", question: "", options: [], multi: false, allowOther: false, allowChat: false, answerable: true };
  coreStore.setState({ agents: { [KEY]: { id: "ada", hostId: "h", key: KEY, needs } as unknown as AgentView } });
}

const got: Answer[] = [];
const delivered = (ok: boolean) => (answer: Answer) => {
  got.push(answer);
  return Promise.resolve(ok);
};
const keep = (requestId: string, step?: AskStep) => ({ requestId, step, by: byOption("Keep"), label: "Keep", answer: { choices: ["Keep"] } });
const note = (requestId: string) => answerDraftKey(KEY, requestId, "note");

const before = coreStore.getState().agents;
beforeEach(() => {
  got.length = 0;
  useGivenAnswers.setState({ byAgent: {} });
  drafts.clearWhere(() => true);
});
afterAll(() => coreStore.setState({ agents: before }));

describe("giving a question its answer", () => {
  test("once: one that waited for its words goes nowhere when the question was answered otherwise, or is gone", async () => {
    asks("q1");
    const first = giveAnswer(KEY, keep("q1"), delivered(true));
    // the typed answer whose words are tidied by now
    expect(await giveAnswer(KEY, { ...keep("q1"), by: "submit", label: "both", answer: { text: "both" } }, delivered(true))).toBe(false);
    expect(await first).toBe(true);
    asks("q2");
    expect(await giveAnswer(KEY, keep("q1"), delivered(true))).toBe(false);
    asks(null);
    expect(await giveAnswer(KEY, keep("q2"), delivered(true))).toBe(false);
    expect(got).toEqual([{ choices: ["Keep"], cancel: false, chat: false }]);
  });

  test("a card takes along what is written on it by then; the draft goes once it is delivered, and stays when it isn't", async () => {
    asks("q1");
    drafts.set(note("q1"), "only on /orders");
    expect(await giveAnswer(KEY, keep("q1", CARD), delivered(false))).toBe(false);
    expect(drafts.get(note("q1"))).toBe("only on /orders");
    // Not through: the question is open again.
    drafts.set(note("q1"), "only on /orders and /cart ");
    expect(await giveAnswer(KEY, keep("q1", CARD), delivered(true))).toBe(true);
    expect(drafts.get(note("q1"))).toBe("");
    expect(got.map((a) => a.note)).toEqual(["only on /orders", "only on /orders and /cart"]);
  });

  test("a card that came back with a note keeps it unless it was changed; emptied, the note is taken back", async () => {
    const back = { ...CARD, note: "only on /orders" };
    asks("q1");
    await giveAnswer(KEY, keep("q1", back), delivered(true));
    asks("q2");
    drafts.set(note("q2"), "", back.note);
    await giveAnswer(KEY, { requestId: "q2", step: back, by: "skipQuestion", label: "Skipped", answer: { skip: true } }, delivered(true));
    expect(got).toEqual([
      { choices: ["Keep"], cancel: false, chat: false },
      { choices: [], cancel: false, chat: false, skip: true, note: "" },
    ]);
  });
});
