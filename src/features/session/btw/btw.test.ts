import { describe, expect, test } from "bun:test";
import type { BtwThread } from "@/core/gen";
import { answerParts, btwRows, draftIn, draftOf, fromBtw, hasText, newDraft, type Said, splitInject } from "./btw";

const T0 = 1_797_840_000_000;
const HOUR = 3_600_000;

type Turn = BtwThread["turns"][number];
const turn = (question: string, answer: string, more: Partial<Turn> = {}): Turn => ({ question, answer, status: "complete", at: T0, ...more });
const thread = (btwId: string, ...turns: Turn[]): BtwThread => ({ btwId, at: turns[0]?.at ?? T0, turns });
const said = (more: Partial<Said> = {}): Said => ({ at: new Map(), queued: new Set(), since: 0, ...more });

describe("the message an answer drafts for the agent", () => {
  test("the last closed block, as omp splits it: tags the prose mentions around it don't capture it", () => {
    expect(splitInject("Yes.\n\n<inject>\nFix it.\n</inject>\nDone.")).toEqual({ before: "Yes.\n\n", inject: "\nFix it.\n", after: "\nDone.", closed: true });
    expect(splitInject("<inject>one</inject> or <inject>two</inject> it is")).toEqual({ before: "<inject>one</inject> or ", inject: "two", after: " it is", closed: true });
    expect(splitInject("An `<inject>` tag. <inject>go</inject> and `</inject>`")).toMatchObject({ inject: "go", after: " and `</inject>`" });
    // A new block that is still written doesn't take over from the closed one.
    expect(splitInject("<inject>go</inject> <inject>and th")).toMatchObject({ inject: "go", closed: true });
    expect(splitInject("Sure. <inject>Fix the lo")).toEqual({ before: "Sure. ", inject: "Fix the lo", after: "", closed: false });
    expect(splitInject("No block here, </inject> alone")).toBeUndefined();
  });

  test("no tag shows while the answer streams, nor in one that was cut short; an unclosed tag of a whole answer is prose", () => {
    const parts = (text: string, done = false, complete = false) => answerParts({ text, done, complete });
    const answer = "Sure.\n\n<inject>\nFix the logout.\n</inject>\nThat is all.";
    for (let i = 0; i <= answer.length; i++) {
      const { before, draft, after } = parts(answer.slice(0, i));
      expect(`${before}${draft?.text}${after}`).not.toMatch(/<\/?i|inject|<$/);
    }
    expect(parts("Sure.\n\n<inject>")).toEqual({ before: "Sure.", draft: { text: "", open: true }, after: "" });
    expect(parts(answer, true, true)).toEqual({ before: "Sure.", draft: { text: "Fix the logout.", open: false }, after: "That is all." });
    expect(parts("Sure.\n\n<inject>Fix the lo", true)).toEqual({ before: "Sure.", draft: { text: "Fix the lo", open: true }, after: "" });
    expect(parts("Use an `<inject>` tag.", true, true)).toEqual({ before: "Use an `<inject>` tag.", after: "" });
    expect(parts("Nothing to do. <inject> \n</inject>", true, true)).toEqual({ before: "Nothing to do.", after: "" });
    expect(parts("a < b and x</i", false).before).toBe("a < b and x");
  });

  test("only the newest answer of a conversation can be sent, once it is complete", () => {
    const [row] = btwRows([thread("b1", turn("One?", "<inject>One.</inject>"), turn("Two?", "<inject>Two.</inject>", { at: T0 + 1 }))], {});
    expect(draftOf(row!)).toEqual({ btwId: "b1", turn: 1, text: "Two.", at: T0 + 1, sent: undefined });
    const newest = (more: Partial<Turn>) => draftOf(btwRows([thread("b1", turn("One?", "<inject>One.</inject>"), turn("Two?", "<inject>Two.</inject>", more))], {})[0]!);
    for (const status of ["running", "cancelled", "error", "interrupted"] as const) expect(newest({ status })).toBeUndefined();
    expect(newest({ answer: "Nothing." })).toBeUndefined();
  });

  test("an earlier answer's message is still told from its prose, for the card to say that the agent has it; so is an aside's that broke off after it", () => {
    const [row] = btwRows([thread("b1", turn("One?", "<inject>One.</inject> On it.", { sent: true }), turn("Two?", "<inject>Two.</inject> I", { status: "cancelled", sent: false }), turn("Three?", "<inject>Thr", { status: "error" }))], {});
    expect(row!.turns.map((t) => draftIn("b1", t))).toEqual([{ btwId: "b1", turn: 0, text: "One.", at: T0, sent: true }, { btwId: "b1", turn: 1, text: "Two.", at: T0, sent: undefined }, undefined]);
  });
});

describe("omp's history and what streams live", () => {
  test("a live turn shows until omp's history has it whole; what went wrong stays out of the answer", () => {
    const live = { b1: { turns: [{ question: "Why?", text: "Beca", done: false }] }, b2: { turns: [{ question: "How?", text: "<inject>Fix\n\n⚠ cancelled", done: true }] } };
    const [b2, b1] = btwRows([thread("b1", turn("Why?", "", { status: "running" }))], live);
    expect(b1).toEqual({ id: "b1", turns: [{ turn: 0, question: "Why?", text: "Beca", done: false, complete: false, trouble: undefined, at: T0 }] });
    expect(b2?.turns[0]).toMatchObject({ text: "<inject>Fix", done: true, complete: false, trouble: "cancelled" });
    const told = btwRows([thread("b1", turn("Why?", "Because.", { sent: false })), thread("b2", turn("How?", "<inject>Fix", { status: "cancelled" }))], live);
    expect(told.map((r) => r.turns[0])).toEqual([
      { turn: 0, question: "How?", text: "<inject>Fix", done: true, complete: false, trouble: "cancelled", at: T0, sent: undefined },
      { turn: 0, question: "Why?", text: "Because.", done: true, complete: true, trouble: undefined, at: T0, sent: false },
    ]);
  });

  test("a turn keeps its place when the ones before it were never seen", () => {
    expect(btwRows([], { b1: { turns: [undefined, { question: "And?", text: "", done: false }] } })[0]?.turns.map((t) => t.turn)).toEqual([1]);
  });
});

describe("whether the agent has it", () => {
  const draft = { at: T0, sent: undefined as boolean | undefined };

  test("one of the user's messages since the question says the same, or it waits in the queue", () => {
    expect(hasText(said({ at: new Map([["Fix it. Now.", T0 + 5]]) }), "Fix it.\nNow.", draft)).toBe(true);
    expect(hasText(said({ at: new Map([["Fix it.", T0 - 5]]) }), "Fix it.", draft)).toBe(false);
    expect(hasText(said({ queued: new Set(["Fix it."]) }), "Fix it.", draft)).toBe(true);
  });

  test("past the loaded rows the host's word counts; where they reach, a message taken back can be sent again", () => {
    const later = said({ since: T0 + HOUR });
    expect(hasText(later, "Fix it.", { at: T0, sent: true })).toBe(true);
    expect(hasText(later, "Fix it.", { at: T0, sent: false })).toBe(false);
    expect(hasText(later, "Fix it.", { at: T0 })).toBeUndefined();
    expect(hasText(said({ since: T0 }), "Fix it.", { at: T0, sent: true })).toBe(false);
  });

  test("the news is the newest draft neither sent nor seen; an old one is none", () => {
    const rows = btwRows([thread("b1", turn("One?", "<inject>One.</inject>")), thread("b2", turn("Two?", "<inject>Two.</inject>", { at: T0 + 10 })), thread("b3", turn("Three?", "Three.", { at: T0 + 20 }))], {});
    expect(newDraft(rows, said(), 0, T0 + HOUR)?.text).toBe("Two.");
    expect(newDraft(rows, said({ queued: new Set(["Two."]) }), 0, T0 + HOUR)?.text).toBe("One.");
    expect(newDraft(rows, said(), T0 + 10, T0 + HOUR)).toBeUndefined();
    expect(newDraft(rows, said(), 0, T0 + 24 * HOUR)).toBeUndefined();
  });

  test("hosts before 0.10.3 report the message as a system turn", () => {
    expect([fromBtw({ fromBtw: true, synthetic: false }), fromBtw({ synthetic: true, author: "btw-inject" }), fromBtw({ synthetic: true, author: "advisor" }), fromBtw({ synthetic: false })]).toEqual([true, true, false, false]);
  });
});
