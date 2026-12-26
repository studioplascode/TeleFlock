import { describe, expect, test } from "bun:test";
import type { AskStep } from "@/core/gen";
import { answersText, askGoesOn, CONFIRM_OPTIONS, dismissAsks, formControls, needsOptions, optionAnswer, otherAnswer, skipOffered, stepLabel, textEntry, withNote } from "./answers";

describe("answer payloads", () => {
  test("Other sends its text without choices (the host ignores text next to choices)", () => {
    expect(otherAnswer("  use the staging DB instead ")).toEqual({ choices: [], text: "use the staging DB instead", cancel: false });
  });

  test("options send their id; the synthetic confirm pair maps to confirm / cancel", () => {
    expect(optionAnswer("Allow once")).toEqual({ choices: ["Allow once"], cancel: false });
    const [confirm, cancel] = needsOptions({ kind: "confirm", options: [] });
    expect(optionAnswer(confirm?.id ?? "")).toEqual({ choices: [], cancel: false });
    expect(optionAnswer(cancel?.id ?? "")).toEqual({ choices: [], cancel: true });
  });

  test("only an option-less confirm gets Confirm / Cancel; a secret request none (the host refuses a Confirm without it)", () => {
    expect(needsOptions({ kind: "confirm", options: [] })).toBe(CONFIRM_OPTIONS);
    expect(needsOptions({ kind: "input", options: [] })).toEqual([]);
    const own = [{ id: "Yes", label: "Yes", recommended: true, tone: "primary" as const }];
    expect(needsOptions({ kind: "confirm", options: own })).toBe(own);
    expect(needsOptions({ kind: "confirm", options: [], secret: { name: "STAGING_DB_PASSWORD" } })).toEqual([]);
  });

  test("an agent's browser request offers Deny only where this device can't allow it (a phone, a core without the browser)", () => {
    const options = ["session", "turn", "deny"].map((id) => ({ id, label: id, recommended: false, tone: "neutral" as const }));
    const ask = { kind: "confirm" as const, options, browser: true };
    expect(needsOptions(ask, true).map((o) => o.id)).toEqual(["session", "turn", "deny"]);
    expect(needsOptions(ask, false).map((o) => o.id)).toEqual(["deny"]);
    // Other questions keep their options either way.
    expect(needsOptions({ kind: "confirm", options }, false)).toBe(options);
  });
});

describe("textEntry", () => {
  test("words are said as well as typed; a number, a date, an address and a password are not", () => {
    const spoken = (type?: string) => textEntry(type === undefined ? undefined : { type }).spoken;
    // no `input`: an older bridge, or a plain editor
    expect([undefined, "textarea", "text", "search", "something-new"].map(spoken)).toEqual([true, true, true, true, true]);
    expect(["number", "range", "date", "datetime-local", "month", "week", "time", "email", "url", "tel", "color", "password"].filter(spoken)).toEqual([]);
  });

  test("a textarea and an unknown editor take several lines, the rest one; the form's own placeholder wins", () => {
    expect([undefined, { type: "textarea" }, { type: "text" }, { type: "number" }].map((i) => textEntry(i).multiline)).toEqual([true, true, false, false]);
    expect(textEntry({ type: "date" }).placeholder).toBe("YYYY-MM-DD");
    expect(textEntry({ type: "date", placeholder: "the day it ships" }).placeholder).toBe("the day it ships");
    expect(textEntry({ type: "number" }).inputMode).toBe("decimal");
    expect(textEntry({ type: "password" }).secret).toBe(true);
  });
});

describe("skipOffered", () => {
  test("Skip cancels the dialog, which omp reads as Deny / No: not offered where those are options", () => {
    expect(skipOffered("approval")).toBe(false);
    expect(skipOffered("confirm")).toBe(false);
    expect(skipOffered("planReview")).toBe(false);
  });

  test("asks and inputs keep it", () => {
    expect(skipOffered("ask")).toBe(true);
    expect(skipOffered("input")).toBe(true);
  });
});

describe("ask form controls", () => {
  const step = (s: Partial<AskStep> = {}): AskStep => ({ index: 2, total: 5, canBack: true, ...s });

  test("a 2.9.0 form question: Skip, Send answers so far once one has an answer, and the count a dismiss would lose", () => {
    const c = formControls(step({ canSkip: true, canFinish: true, answered: 2 }));
    expect(c).toEqual({ skip: true, finish: true, decline: false, answered: 2, form: true, card: false });
    expect(dismissAsks(c)).toBe(true);
    // Everything skipped so far: nothing to send, nothing to lose.
    const none = formControls(step({ canSkip: true, answered: 0 }));
    expect(none?.finish).toBe(false);
    expect(dismissAsks(none)).toBe(false);
  });

  test("an older bridge counts no answers: every question before this one has its answer, and it has no Skip or Send", () => {
    const c = formControls(step());
    expect(c).toEqual({ skip: false, finish: false, decline: false, answered: 2, form: true, card: false });
    expect(dismissAsks(c)).toBe(true);
    expect(dismissAsks(formControls(step({ index: 0 })))).toBe(false);
  });

  test("a lone question is no form: a dismiss is today's Skip; a declinable one offers Decline", () => {
    const lone = formControls(step({ index: 0, total: 1, canBack: false, canDecline: true, answered: 0 }));
    expect(lone).toMatchObject({ form: false, decline: true });
    expect(dismissAsks(lone)).toBe(false);
    expect(dismissAsks(undefined)).toBe(false);
  });

  test("a form goes on with its next question after an answer, a skip or Back; its last answer, a dismiss and a chat end it", () => {
    for (const a of [{ choices: ["Yes"] }, { text: "use staging" }, { skip: true }, { back: true }]) expect(askGoesOn(step(), a)).toBe(true);
    for (const a of [{ cancel: true }, { finish: true }, { decline: true }, { chat: true }]) expect(askGoesOn(step(), a)).toBe(false);
    expect(askGoesOn(step({ index: 4 }), { choices: ["Yes"] })).toBe(false);
    expect(askGoesOn(step({ index: 4 }), { back: true })).toBe(true);
    expect(askGoesOn(undefined, { choices: ["Yes"] })).toBe(false);
  });

  test("a card's note goes along with whatever the card gets, when it changed; a dismiss and a decline leave it", () => {
    const fresh = step({ card: { yes: "Keep", no: "Drop" }, canNote: true });
    const back = { ...fresh, note: "only on /orders" };
    for (const a of [{ choices: ["Keep"] }, { skip: true }, { back: true }, { finish: true }]) {
      expect(withNote(fresh, a, " ask ana first\n")).toEqual({ ...a, note: "ask ana first" });
      expect(withNote(fresh, a, "  ")).toBe(a);
      expect(withNote(back, a, "only on /orders")).toBe(a);
      // Emptied: taken back.
      expect(withNote(back, a, "")).toEqual({ ...a, note: "" });
    }
    for (const a of [{ cancel: true }, { decline: true }]) expect(withNote(fresh, a, "ask ana first")).toBe(a);
    // A host that takes no notes is sent none.
    expect(withNote(step(), { choices: ["Keep"] }, "ask ana first")).toEqual({ choices: ["Keep"] });
  });

  test("labels", () => {
    expect(answersText(1)).toBe("1 answer");
    expect(answersText(18)).toBe("18 answers");
    expect(stepLabel(step())).toBe("Question 3 of 5");
    expect(stepLabel(step({ card: { yes: "Keep", no: "Drop" } }))).toBe("Card 3 of 5");
    expect(stepLabel(step({ index: 0, total: 1 }))).toBeUndefined();
  });
});
