import { afterEach, describe, expect, test } from "bun:test";
import {
  addPair,
  capWords,
  entryKey,
  forgetEntry,
  isAuto,
  keepPair,
  keptOf,
  learnCorrections,
  learnPair,
  mergeShared,
  parseWords,
  rambleWordsOf,
  replacerOf,
  replaceWords,
  saveWord,
  serializeWords,
  setLearning,
  setWordsIo,
  sharedKey,
  vocabularyWordsOf,
  weakenPair,
  type WordEntry,
  type WordsEntry,
  WORDS_MAX,
  wordsNow,
} from "./dictionary";

const word = (written: string, heard: string | undefined, over: Partial<WordEntry> = {}): WordEntry => ({
  kind: "word",
  written,
  ...(heard ? { heard } : {}),
  learned: 0,
  reverted: 0,
  used: 0,
  at: 1,
  ...over,
});
const auto = (written: string, heard: string) => word(written, heard, { manual: true });
const replace = (entries: WordsEntry[], text: string) => replacerOf(entries)(text);

describe("the replacement step", () => {
  test("whole words only, never inside a word, an identifier, a path or a file name", () => {
    const r = [auto("Rambler", "Rambla")];
    expect(replace(r, "Rambla, ask Rambla.").text).toBe("Rambler, ask Rambler.");
    for (const kept of ["Ramblas", "xRambla", "Rambla_card", "tf-Rambla", "src/Rambla", "Rambla.ts", "@Rambla", "Rambla2"]) expect(replace(r, `see ${kept} now`).text).toBe(`see ${kept} now`);
  });

  test("a phrase matches across any spacing; the longer phrase wins over a shorter one inside it", () => {
    const r = [auto("tf-hostd", "tea of host"), auto("TeaCup", "tea")];
    const out = replace(r, "restart tea  of\nhost, then tea");
    expect(out.text).toBe("restart tf-hostd, then TeaCup");
    expect(out.made.map((m) => [m.heard, m.written, out.text.slice(m.start, m.end)])).toEqual([
      ["tea  of\nhost", "tf-hostd", "tf-hostd"],
      ["tea", "TeaCup", "TeaCup"],
    ]);
  });

  test("any case matches, and the written word goes in exactly as written, at a sentence's start too", () => {
    const r = [auto("tf-hostd", "Tea of Host"), auto("NX809J", "n x 809 j")];
    expect(replace(r, "TEA OF HOST crashed on N X 809 J.").text).toBe("tf-hostd crashed on NX809J.");
  });

  test("German umlauts and ß: case folds, composed or not, and a longer German word is left alone", () => {
    const r = [auto("TeleFlock", "Tele Flöck"), auto("Maßstab.ts", "Maß Stab")];
    expect(replace(r, "Öffne TELE FLÖCK und Tele Flo\u0308ck bitte").text).toBe("Öffne TeleFlock und TeleFlock bitte");
    expect(replace(r, "die Tele Flöckchen bleiben").text).toBe("die Tele Flöckchen bleiben");
    expect(replace(r, "MASS STAB und MAẞ STAB").text).toBe("MASS STAB und Maßstab.ts");
  });

  test("text already written as the word (only its case matched) is no replacement: not used, not underlined", () => {
    const out = replace([auto("iOS", "ios")], "ios and iOS");
    expect(out.text).toBe("iOS and iOS");
    expect(out.made).toEqual([{ heard: "ios", written: "iOS", start: 0, end: 3 }]);
    expect(replace([auto("iOS", "ios")], "only iOS here")).toEqual({ text: "only iOS here", made: [] });
  });

  test("a written word is never replaced again, and nothing is touched without an automatic word", () => {
    expect(replace([auto("Rambler", "Rambla"), auto("Ramblerish", "Rambler")], "Rambla").text).toBe("Rambler");
    const text = "nothing here";
    expect(replace([word("Rambler", "Rambla", { learned: 1 })], text)).toEqual({ text, made: [] });
  });
});

describe("when a word replaces automatically", () => {
  test("a correction learned twice (two sends) or added by hand; once, it only guides", () => {
    let e: WordsEntry[] = [];
    const first = learnPair(e, "Rambla", "Rambler", 10);
    e = first.entries;
    expect(first.promoted).toBe(false);
    expect(isAuto(e[0] as WordEntry)).toBe(false);
    expect(replace(e, "ask Rambla").text).toBe("ask Rambla");
    const second = learnPair(e, "rambla", "Rambler", 20);
    expect(second.promoted).toBe(true);
    expect(second.entries).toHaveLength(1);
    expect(replace(second.entries, "ask Rambla").text).toBe("ask Rambler");
    // A third learn is no new promotion.
    expect(learnPair(second.entries, "Rambla", "Rambler", 30).promoted).toBe(false);
    expect(isAuto(addPair([], "tf-hostd", "tea of host", 1)[0] as WordEntry)).toBe(true);
    expect(isAuto(addPair([], "TeleFlock", undefined, 1)[0] as WordEntry)).toBe(false);
  });

  test("a learned phrase of everyday words never replaces by itself: it would change ordinary sentences", () => {
    const twice = learnPair(learnPair([], "to do", "TODO", 1).entries, "to do", "TODO", 2);
    expect(twice.promoted).toBe(false);
    expect(replace(twice.entries, "a lot to do").text).toBe("a lot to do");
    // Added by hand, it is the person's choice.
    expect(replace(addPair([], "TODO", "to do", 3), "a lot to do").text).toBe("a lot TODO");
  });

  test("Rambler's fixes are marked as its own until the person's correction or a save teaches it too, and never overrule a keep", () => {
    const taught = learnPair([], "Rambla", "Rambler", 1, "rambler");
    expect(taught).toMatchObject({ added: true, promoted: false });
    expect(taught.entries).toEqual([word("Rambler", "Rambla", { rambler: true, learned: 1, at: 1 })]);
    // Taught again by Rambler: still its own, and sure now.
    const again = learnPair(taught.entries, "Rambla", "Rambler", 2, "rambler");
    expect(again).toMatchObject({ added: false, promoted: true });
    expect(again.entries[0]).toMatchObject({ rambler: true, learned: 2 });
    // The person's own correction makes it theirs; so does saving it by hand.
    expect(learnPair(taught.entries, "Rambla", "Rambler", 3).entries[0]).not.toHaveProperty("rambler");
    expect(addPair(taught.entries, "Rambler", "Rambla", 3)[0]).toEqual(word("Rambler", "Rambla", { manual: true, learned: 1, at: 3 }));
    // A word of theirs Rambler teaches again stays theirs.
    expect(learnPair(learnPair([], "Rambla", "Rambler", 1).entries, "Rambla", "Rambler", 2, "rambler").entries[0]).not.toHaveProperty("rambler");
    // Against a keep it teaches nothing and the keep stays; the person's own correction still wins over it.
    const kept = keepPair([], "Rambla", "Rambler", 1);
    expect(learnPair(kept, "Rambla", "Rambler", 2, "rambler")).toEqual({ entries: kept, promoted: false, added: false });
    expect(learnPair(kept, "Rambla", "Rambler", 2).entries.map((e) => e.kind)).toEqual(["word"]);
  });

  test("putting a replacement back weakens it, then drops it; a hand-added word only stops replacing until saved again", () => {
    let e = learnPair(learnPair([], "Rambla", "Rambler", 1).entries, "Rambla", "Rambler", 2).entries;
    e = weakenPair(e, "Rambla", "Rambler");
    expect(e).toHaveLength(1);
    expect(isAuto(e[0] as WordEntry)).toBe(false);
    expect(weakenPair(e, "Rambla", "Rambler")).toEqual([]);
    let m = weakenPair(addPair([], "herdr", "header", 1), "header", "herdr");
    expect(m).toHaveLength(1);
    expect(isAuto(m[0] as WordEntry)).toBe(false);
    m = addPair(m, "herdr", "header", 2);
    expect(isAuto(m[0] as WordEntry)).toBe(true);
  });
});

describe("keeps: a replacement put back by its mark", () => {
  test("the keep is remembered, a word making that replacement goes (by hand: stops replacing), and learning the pair again wins", () => {
    const learned = learnPair(learnPair([], "draft slots dot ts", "draftSlots.ts", 1).entries, "draft slots dot ts", "draftSlots.ts", 2).entries;
    const manual = addPair([], "draftSlots.ts", "draft slots dot ts", 1);
    const kept = keepPair(learned, "draft slots dot ts", "@draftSlots.ts", 3);
    expect(kept).toEqual([{ kind: "keep", said: "draft slots dot ts", not: "@draftSlots.ts", at: 3 }]);
    const keptManual = keepPair(manual, "Draft slots dot ts", "draftSlots.ts", 3);
    expect(keptManual.map((e) => e.kind)).toEqual(["keep", "word"]);
    expect(replace(keptManual, "keep draft slots dot ts").text).toBe("keep draft slots dot ts");
    // Rambler is told the keep (and not the word it contradicts), and a fill doing it anyway is put back.
    expect(rambleWordsOf(keptManual)).toEqual({ corrections: [], keeps: [{ said: "Draft slots dot ts", not: "draftSlots.ts" }] });
    const isKept = keptOf(kept);
    expect(isKept("draft  slots dot ts", "draftSlots.ts")).toBe(true);
    expect(isKept("draft slots dot ts", "@draftSlots.ts")).toBe(true);
    expect(isKept("draft slots dot ts", "@src/core/draftSlots.ts")).toBe(false);
    // The newest signal wins: correcting it into the term again removes the keep.
    expect(learnPair(kept, "draft slots dot ts", "draftSlots.ts", 4).entries.map((e) => e.kind)).toEqual(["word"]);
  });
});

describe("the cap and what goes first", () => {
  test(`at most ${WORDS_MAX}: the least recently used learned entries go first, keeps with them, hand-added ones last`, () => {
    const entries: WordsEntry[] = [
      ...Array.from({ length: WORDS_MAX - 2 }, (_, i) => word(`term${i}X`, `term ${i}`, { learned: 1, at: 1_000 + i })),
      word("OldManual", "old manual", { manual: true, at: 1 }),
      { kind: "keep", said: "old keep", not: "OldKeep", at: 2 },
      word("NewestX", "newest", { learned: 1, at: 99_999 }),
      word("OldestLearned", "oldest", { learned: 1, at: 3 }),
    ];
    const capped = capWords(entries);
    expect(capped).toHaveLength(WORDS_MAX);
    const kept = new Set(capped.map((e) => (e.kind === "word" ? e.written : e.not)));
    expect(kept.has("OldManual")).toBe(true);
    expect(kept.has("OldKeep")).toBe(false);
    expect(kept.has("OldestLearned")).toBe(false);
    expect(kept.has("NewestX")).toBe(true);
    const all = capWords(Array.from({ length: WORDS_MAX + 1 }, (_, i) => word(`Manual${i}X`, undefined, { manual: true, at: i })));
    expect(all.map((e) => (e as WordEntry).written)).not.toContain("Manual0X");
  });

  test("the vocabulary gets the written words, the most used and surest first, then the newest, each once", () => {
    const entries: WordsEntry[] = [
      word("Rambler", "Rambla", { learned: 2, at: 5 }),
      word("tf-hostd", "tea of host", { learned: 1, used: 4, at: 1 }),
      word("TeleFlock", undefined, { manual: true, at: 9 }),
      word("Rambler", "Ramble her", { learned: 1, at: 7 }),
      { kind: "keep", said: "ramble", not: "RamblerCard", at: 10 },
    ];
    expect(vocabularyWordsOf(entries)).toEqual(["tf-hostd", "TeleFlock", "Rambler"]);
    expect(vocabularyWordsOf(entries, 2)).toEqual(["tf-hostd", "TeleFlock"]);
  });

  test("Rambler gets corrections into terms at once, ordinary words once they replace, and the keeps", () => {
    const entries: WordsEntry[] = [
      word("Branch", "Brunch", { learned: 1, at: 3 }),
      word("tf-hostd", "tea of host", { learned: 1, at: 2 }),
      word("Commit", "Komet", { learned: 2, at: 1 }),
      { kind: "keep", said: "ramble", not: "RamblerCard", at: 10 },
    ];
    expect(rambleWordsOf(entries)).toEqual({
      corrections: [
        { heard: "Komet", written: "Commit" },
        { heard: "tea of host", written: "tf-hostd" },
      ],
      keeps: [{ said: "ramble", not: "RamblerCard" }],
    });
    expect(rambleWordsOf([word("Branch", "Brunch", { learned: 1 })])).toBeNull();
  });
});

describe("on this device", () => {
  const stored = new Map<string, string>();
  let demo = false;
  let now = 10_000;
  const io = { read: (k: string) => stored.get(k) ?? null, write: (k: string, v: string) => void stored.set(k, v), now: () => now++, demo: () => demo };
  const use = () => {
    stored.clear();
    demo = false;
    setWordsIo(io);
  };
  afterEach(() => setWordsIo(null));

  test("a corrupt or foreign list reads as empty, broken entries are left out, and the next change writes a good one", () => {
    expect(parseWords("{not json")).toEqual({ learn: true, entries: [] });
    expect(parseWords(JSON.stringify({ v: 2, entries: [{ kind: "word", written: "X", manual: true }] })).entries).toEqual([]);
    expect(parseWords(JSON.stringify([1, 2]))).toEqual({ learn: true, entries: [] });
    const mixed = parseWords(
      JSON.stringify({
        v: 1,
        learn: false,
        entries: [
          { kind: "word", written: "Rambler", heard: "Rambla", learned: 2, reverted: 0, used: 3, at: 5 },
          { kind: "word", written: "a b c d e", manual: true },
          { kind: "word", written: "Lone", heard: "lone", learned: 0, at: 1 },
          { kind: "keep", said: "ramble", not: 7 },
          { kind: "word", written: "Rambler", heard: "rambla", learned: 1, at: 6 },
          { kind: "word", written: "Multi\nline→", heard: "x\u0000y", manual: true, learned: -4, used: "many", at: "now" },
          "nonsense",
        ],
      }),
    );
    expect(mixed.learn).toBe(false);
    expect(mixed.entries).toEqual([word("Rambler", "Rambla", { learned: 2, used: 3, at: 5 }), word("Multi line", "x y", { manual: true, at: 0 })]);
    // Rambler's mark is read back, only as `true` and only on a learned word.
    const marks = parseWords(
      JSON.stringify({
        v: 1,
        entries: [
          { kind: "word", written: "Rambler", heard: "Rambla", rambler: true, learned: 1, at: 1 },
          { kind: "word", written: "TeleFlock", heard: "tele flock", rambler: "yes", learned: 1, at: 2 },
          { kind: "word", written: "tf-hostd", heard: "tea of host", rambler: true, manual: true, at: 3 },
        ],
      }),
    );
    expect(marks.entries).toEqual([
      word("Rambler", "Rambla", { rambler: true, learned: 1, at: 1 }),
      word("TeleFlock", "tele flock", { learned: 1, at: 2 }),
      word("tf-hostd", "tea of host", { manual: true, at: 3 }),
    ]);
    expect(parseWords(serializeWords(marks))).toEqual(marks);

    use();
    stored.set("tf.dictation.words", "{corrupt");
    expect(wordsNow().entries).toEqual([]);
    expect(saveWord("TeleFlock", "tele flock")).toBe(true);
    expect(parseWords(stored.get("tf.dictation.words") ?? null).entries).toHaveLength(1);
  });

  test("the demo keeps its own list and never writes the real one", () => {
    use();
    stored.set("tf.dictation.words", serializeWords({ learn: true, entries: [addPair([], "Real", undefined, 1)[0] as WordEntry] }));
    demo = true;
    expect(wordsNow().entries).toEqual([]);
    learnCorrections([{ heard: "Rambla", written: "Rambler" }]);
    expect(wordsNow().entries).toHaveLength(1);
    expect(parseWords(stored.get("tf.dictation.words") ?? null).entries.map((e) => (e as WordEntry).written)).toEqual(["Real"]);
    demo = false;
    expect(wordsNow().entries.map((e) => (e as WordEntry).written)).toEqual(["Real"]);
  });

  test("the words of another device join these: what each was used for here stays", () => {
    use();
    stored.set("tf.dictation.words", serializeWords({ learn: true, entries: [word("Rambler", "Rambla", { learned: 1, used: 7, at: 5 }), word("Komet", undefined, { manual: true })] }));
    const gone = sharedKey(word("Komet", undefined));
    const theirs = [{ kind: "word", written: "Rambler", heard: "Rambla", learned: 2, reverted: 0 }, { kind: "word", written: "NX809J", learned: 0, reverted: 0, manual: true }, { kind: "word", written: "one two three four five six" }, "nonsense"];
    mergeShared(theirs.map((entry) => ({ entry, at: 3 })), [gone]);
    expect(wordsNow().entries).toEqual([word("NX809J", undefined, { manual: true, at: 3 }), word("Rambler", "Rambla", { learned: 2, used: 7, at: 5 })]);
  });

  test("a full list keeps what was used or changed last on any device; what makes room for it is let go, not deleted, until it is back", () => {
    use();
    // Term0 was used here the longest ago.
    stored.set("tf.dictation.words", serializeWords({ learn: true, entries: Array.from({ length: WORDS_MAX }, (_, i) => word(`Term${i}`, `term ${i}`, { learned: 1, at: 10 + i })) }));
    const names = () => wordsNow().entries.map((e) => (e as WordEntry).written);
    const taught = (written: string, at: number) => ({ entry: { kind: "word", written, heard: written.toLowerCase(), learned: 1, reverted: 0 }, at });
    mergeShared([taught("Older", 5), taught("Newer", 15)], []);
    expect([names().includes("Older"), names().includes("Newer"), names().includes("Term0"), names().length]).toEqual([false, true, false, WORDS_MAX]);
    expect([...(wordsNow().letGo ?? [])].sort()).toEqual(["word:Older→older", "word:Term0→term 0"]);
    // It is still known after a restart, and no longer once the word is here again.
    setWordsIo(io);
    learnCorrections([{ heard: "term 0", written: "Term0" }]);
    expect([names().includes("Term0"), names().includes("Term1")]).toEqual([true, false]);
    expect([...(wordsNow().letGo ?? [])].sort()).toEqual(["word:Older→older", "word:Term1→term 1"]);
    // One the person deletes is deleted.
    forgetEntry(entryKey(word("Term2", "term 2")));
    expect(wordsNow().letGo).not.toContain("word:Term2→term 2");
  });

  test("with learning off nothing is learned, and the words keep working", () => {
    use();
    saveWord("Rambler", "Rambla");
    setLearning(false);
    expect(learnCorrections([{ heard: "tea of host", written: "tf-hostd", by: "rambler" }])).toEqual({ promoted: [], added: [] });
    expect(wordsNow().entries).toHaveLength(1);
    expect(replaceWords("ask Rambla").text).toBe("ask Rambler");
    setLearning(true);
    // Rambler's new words are reported (the person's are not), and so is what replaces from now on.
    expect(learnCorrections([{ heard: "tea of host", written: "tf-hostd", by: "rambler" }, { heard: "Komet", written: "Commit" }])).toEqual({
      promoted: [],
      added: [{ heard: "tea of host", written: "tf-hostd", by: "rambler" }],
    });
    expect(learnCorrections([{ heard: "tea of host", written: "tf-hostd" }])).toEqual({ promoted: [{ heard: "tea of host", written: "tf-hostd" }], added: [] });
    expect(replaceWords("restart tea of host").text).toBe("restart tf-hostd");
  });
});
