import { describe, expect, test } from "bun:test";
import { ramblePrompt } from "@/core/ai";
import { findReplacements } from "@/features/dictation/replacements";
import { rambleTerms } from "@/features/dictation/vocabulary";
import { demoAiComplete } from "./ai";
import { DEMO_SPEECH } from "./dictation";
import { demoVocabulary } from "./vocabulary";

describe("demo flock-aware dictation", () => {
  for (const lang of ["en", "de"] as const) {
    test(`the ${lang} demo ramble comes back with the agent's file and component, and the composer finds what was said for each`, () => {
      const v = demoVocabulary([]);
      const vocabulary = { files: v.files, terms: v.symbols };
      // The transcript as the demo recognizer hands it over: one capitalised final per utterance.
      const raw = DEMO_SPEECH[lang].map((u) => `${u.charAt(0).toUpperCase()}${u.slice(1)}.`).join(" ");
      const { text } = demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary }));
      const reps = findReplacements(text, raw, rambleTerms({ vocabulary }));
      expect(reps.map((r) => [r.term, r.said.toLowerCase()])).toEqual([
        ["@src/core/draftSlots.ts", lang === "en" ? "draft slots dot ts" : "draft slots punkt ts"],
        ["DispatchComposer", "dispatch composer"],
      ]);
      for (const r of reps) expect(text.slice(r.start, r.end)).toBe(r.term);
    });
  }

  test("without a vocabulary the demo model writes what was said", () => {
    const raw = DEMO_SPEECH.en.map((u) => `${u}.`).join(" ");
    const { text } = demoAiComplete("ramble", ramblePrompt({ transcript: raw }));
    expect(text).toContain("draft slots.ts");
    expect(text).toContain("dispatch composer");
    expect(text).not.toContain("@");
  });
});
