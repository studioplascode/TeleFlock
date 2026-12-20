import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useToastStore } from "@/design";
import { isAuto, learnCorrections, setLearning, setWordsIo, type WordEntry, wordsNow } from "./dictionary";
import { extendStretch, type LedgerMade, lessonFor, markPutBack, newStretch, resetLedger } from "./dictionaryLedger";

const stored = new Map<string, string>();
const rambler = () => wordsNow().entries.find((e): e is WordEntry => e.kind === "word" && e.written === "Rambler");

beforeEach(() => {
  stored.clear();
  resetLedger();
  let now = 1;
  setWordsIo({ read: (k) => stored.get(k) ?? null, write: (k, v) => void stored.set(k, v), now: () => now++, demo: () => false });
  useToastStore.setState({ toasts: [] });
});
afterEach(() => {
  setWordsIo(null);
  resetLedger();
});

describe("learning when a box is sent", () => {
  test("the same correction in two sends replaces from then on, announced once with Undo", () => {
    const s = extendStretch("box", undefined, null, "so ask Rambla", []);
    expect(extendStretch("box", undefined, s, "to check the logs", [])).toBe(s);
    lessonFor("box", "So ask Rambler to check the logs.")();
    expect(rambler()?.learned).toBe(1);
    expect(isAuto(rambler() as WordEntry)).toBe(false);
    // Sent: the box's stretches are spent, so sending it again teaches nothing more.
    lessonFor("box", "So ask Rambler to check the logs.")();
    expect(rambler()?.learned).toBe(1);
    expect(useToastStore.getState().toasts).toEqual([]);

    newStretch("box", undefined, "and tell Rambla thanks", []);
    lessonFor("box", "and tell Rambler thanks")();
    expect(isAuto(rambler() as WordEntry)).toBe(true);
    const [announced] = useToastStore.getState().toasts;
    expect(announced?.title).toBe("“Rambla” → “Rambler” from now on");
    announced?.action?.onClick();
    expect(isAuto(rambler() as WordEntry)).toBe(false);
  });

  test("worked out when the send starts: dictation landing meanwhile stays the box's, and a failed send learns nothing", () => {
    const s = extendStretch("box", undefined, null, "ask Rambla about it", []);
    const lesson = lessonFor("box", "ask Rambler about it");
    // A fill lands while the send is on its way.
    newStretch("box", undefined, "and Rambla again", []);
    lesson();
    expect(rambler()?.learned).toBe(1);
    lessonFor("box", "and Rambler again")();
    expect(rambler()?.learned).toBe(2);
    // Still dictating after the send: the next phrase is the next message's, not the sent stretch's.
    expect(extendStretch("box", undefined, s, "tell Rambla", [])).not.toBe(s);
    // The send failed: nothing learned.
    lessonFor("box", "tell Rambler");
    expect(rambler()?.learned).toBe(2);
  });

  test("a replacement of the person's words put back before the send counts against the word, once", () => {
    learnCorrections([{ heard: "Rambla", written: "Rambler" }]);
    learnCorrections([{ heard: "Rambla", written: "Rambler" }]);
    newStretch("box", undefined, "ask Rambler now", [{ heard: "Rambla", written: "Rambler", by: "words" }]);
    lessonFor("box", "ask Rambla now")();
    expect(rambler()).toMatchObject({ learned: 2, reverted: 1 });
    expect(isAuto(rambler() as WordEntry)).toBe(false);
    // Put back by its mark (which counted then): the send doesn't count it again.
    newStretch("box", undefined, "ask Rambler later", [{ heard: "Rambla", written: "Rambler", by: "words" }]);
    markPutBack("box", "Rambler", "Rambla");
    lessonFor("box", "ask Rambla later")();
    expect(rambler()).toMatchObject({ learned: 2, reverted: 1 });
  });

  test("the same words sent twice (Enter again during the round trip) teach once", () => {
    extendStretch("box", undefined, null, "ask Rambla about it", []);
    const first = lessonFor("box", "ask Rambler about it");
    const second = lessonFor("box", "ask Rambler about it");
    first();
    second();
    expect(rambler()?.learned).toBe(1);
    expect(isAuto(rambler() as WordEntry)).toBe(false);
  });

  test("with learning off nothing is remembered and nothing learned", () => {
    setLearning(false);
    expect(newStretch("box", undefined, "ask Rambla", [])).toBeNull();
    lessonFor("box", "ask Rambler")();
    expect(wordsNow().entries).toEqual([]);
  });
});

describe("learning Rambler's replacements when a box is sent", () => {
  const fill = "Ask Rambler to keep the drafts in @src/core/draftSlots.ts and test the DispatchComposer.";
  const made = (): LedgerMade[] => [
    { heard: "Rambla", written: "Rambler", by: "rambler" },
    { heard: "draft slots dot ts", written: "@src/core/draftSlots.ts", by: "rambler" },
    { heard: "dispatch composer", written: "DispatchComposer", by: "rambler" },
  ];
  const words = () => wordsNow().entries.flatMap((e) => (e.kind === "word" ? [`${e.heard} → ${e.written}${e.rambler ? " (Rambler)" : ""}`] : []));

  test("sent as written, they join the person's words as Rambler's, a file path left out, in one toast whose Undo takes them back", () => {
    newStretch("box", undefined, fill, made());
    lessonFor("box", `${fill} Thanks!`)();
    expect(words()).toEqual(["dispatch composer → DispatchComposer (Rambler)", "Rambla → Rambler (Rambler)"]);
    const toasts = useToastStore.getState().toasts;
    expect(toasts.map((t) => t.title)).toEqual(["2 of Rambler's fixes added to your words"]);
    toasts[0]?.action?.onClick();
    expect(wordsNow().entries).toEqual([]);
  });

  test("the same fix sent again replaces by itself from then on, announced as Rambler's", () => {
    newStretch("box", undefined, "ask Rambler now", [{ heard: "Rambla", written: "Rambler", by: "rambler" }]);
    lessonFor("box", "ask Rambler now")();
    expect(useToastStore.getState().toasts.map((t) => t.title)).toEqual(["“Rambla” → “Rambler” added to your words"]);
    expect(isAuto(rambler() as WordEntry)).toBe(false);
    newStretch("box", undefined, "and Rambler later", [{ heard: "Rambla", written: "Rambler", by: "rambler" }]);
    lessonFor("box", "and Rambler later")();
    expect(isAuto(rambler() as WordEntry)).toBe(true);
    const last = useToastStore.getState().toasts.at(-1);
    expect(last?.title).toBe("“Rambla” → “Rambler” from now on");
    expect(String(last?.description)).toMatch(/^Rambler fixed it again and you sent it/);
  });

  test("put back by its mark or by typing, or edited into something else: that one teaches nothing", () => {
    newStretch("box", undefined, fill, made());
    markPutBack("box", "Rambler", "Rambla");
    lessonFor("box", fill.replace("Rambler", "Rambla"))();
    expect(words()).toEqual(["dispatch composer → DispatchComposer (Rambler)"]);
    resetLedger();
    newStretch("other", undefined, fill, made());
    lessonFor("other", fill.replace("Rambler", "Rambla").replace("DispatchComposer", "SessionComposer"))();
    expect(words()).toEqual(["dispatch composer → DispatchComposer (Rambler)"]);
  });

  test("with learning off, nothing", () => {
    setLearning(false);
    expect(newStretch("box", undefined, fill, made())).toBeNull();
    lessonFor("box", fill)();
    expect(wordsNow().entries).toEqual([]);
  });
});
