import { describe, expect, test } from "bun:test";
import { parseRamble, parseRambleFixes, ramblePrompt } from "@/core/ai";
import { ramblerTeaches, termsOf } from "@/features/dictation/dictionaryLearn";
import { findReplacements, rambleReplacements } from "@/features/dictation/replacements";
import { rambleTerms } from "@/features/dictation/vocabulary";
import { demoAiComplete } from "./ai";
import { DEMO_SPEECH } from "./dictation";
import { demoVocabulary } from "./vocabulary";

/** The transcript as the demo recognizer hands it over: one capitalised final per utterance. */
const heard = (lang: "en" | "de") => DEMO_SPEECH[lang].map((u) => `${u.charAt(0).toUpperCase()}${u.slice(1)}.`).join(" ");

describe("demo flock-aware dictation", () => {
  for (const lang of ["en", "de"] as const) {
    test(`the ${lang} demo ramble comes back with the agent's file and component, and the composer finds what was said for each`, () => {
      const v = demoVocabulary([]);
      const vocabulary = { files: v.files, terms: v.symbols };
      const raw = heard(lang);
      const text = parseRamble(demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary })).text, raw) ?? "";
      const reps = findReplacements(text, raw, rambleTerms({ vocabulary }));
      expect(reps.map((r) => [r.term, r.said.toLowerCase()])).toEqual([
        ["@src/core/draftSlots.ts", lang === "en" ? "draft slots dot ts" : "draft slots punkt ts"],
        ["DispatchComposer", "dispatch composer"],
      ]);
      for (const r of reps) expect(text.slice(r.start, r.end)).toBe(r.term);
    });

    test(`the ${lang} demo ramble's "Rambla" comes back fixed and reported, and the composer marks it with the vocabulary's terms`, () => {
      const v = demoVocabulary([]);
      const vocabulary = { files: v.files, terms: v.symbols };
      const raw = heard(lang);
      const reply = demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary })).text;
      const text = parseRamble(reply, raw) ?? "";
      const fixes = parseRambleFixes(reply);
      expect(fixes).toEqual([{ heard: "Rambla", written: "Rambler" }]);
      expect(text).toContain("Rambler");
      expect(text).not.toMatch(/\bRambla\b/);
      const none = termsOf([]);
      const reps = rambleReplacements(text, raw, rambleTerms({ vocabulary }), fixes, (h, w) => ramblerTeaches(h, w, none));
      expect(reps.map((r) => [r.term, r.said.toLowerCase()])).toEqual([
        ["@src/core/draftSlots.ts", lang === "en" ? "draft slots dot ts" : "draft slots punkt ts"],
        ["DispatchComposer", "dispatch composer"],
        ["Rambler", "rambla"],
      ]);
      // Told to keep it as said, it doesn't fix it.
      const kept = demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary, words: { keeps: [{ said: "Rambla", not: "Rambler" }] } })).text;
      expect(parseRambleFixes(kept)).toEqual([]);
      expect(parseRamble(kept, raw)).toContain("Rambla");
    });
  }

  test("without a vocabulary the demo model writes what was said", () => {
    const raw = DEMO_SPEECH.en.map((u) => `${u}.`).join(" ");
    const text = parseRamble(demoAiComplete("ramble", ramblePrompt({ transcript: raw })).text, raw) ?? "";
    expect(text).toContain("draft slots.ts");
    expect(text).toContain("dispatch composer");
    expect(text).not.toContain("@");
  });
});
