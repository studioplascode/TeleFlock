import { expect, test } from "bun:test";
import type { CompactionItem } from "@/core/gen";
import { formatTokens } from "@/design/lib/context";
import { compactionFreed, compactionSize, compactionStory, compactionWords } from "./compactionWords";

const row = (over: Partial<CompactionItem>): CompactionItem => ({ id: "c1", at: 0, summary: "", ...over });

test("the row says what became of the context, by what its host knows", () => {
  const said = (over: Partial<CompactionItem>) => {
    const size = compactionSize(row(over));
    const freed = compactionFreed(row(over));
    return [size?.long, freed && `${formatTokens(freed.tokens)}, ${freed.pct}%`];
  };
  expect(said({ tokensBefore: 735_153, tokensAfter: 98_612 })).toEqual(["735K → 99K tokens", "636K, 86%"]);
  // omp counts only what a shake took out.
  expect(said({ tokensBefore: 343_448, tokensFreed: 184_442 })).toEqual(["184K tokens freed", "184K, 53%"]);
  expect(said({ tokensBefore: 200_000, tokensAfter: 700 })).toEqual(["200K → 700 tokens", "199K, 99%"]);
  // A host before 0.10.3, a compaction that made it no smaller, a branch.
  expect(said({ tokensBefore: 142_000 })).toEqual(["142K tokens", undefined]);
  expect(said({ tokensBefore: 9_000, tokensAfter: 9_600 })).toEqual(["9K → 9.6K tokens", undefined]);
  expect(said({ branch: true })).toEqual([undefined, undefined]);
});

test("an open row tells how, since when, why, and what was tried before", () => {
  expect(compactionStory(row({ method: "remote", noSummary: true, summary: "Only the model can read it.", trigger: "idle-timer", fallbackFrom: "snapcompact" }), "Tue 14:02")).toEqual([
    "The provider summed the older messages up on its own servers.",
    "Only the model can read it.",
    "Since Tue 14:02 the older messages above are out of the model's context.",
    "omp did it while the session rested.",
    "Snapcompact was tried first and didn't work out.",
  ]);
  // A shake leaves the messages where they are; a method or a reason of a newer omp has no words here.
  expect(compactionStory(row({ method: "shake", noSummary: true, summary: "omp cut 80 tool results out." }), "14:02")).toEqual(["omp cut 80 tool results out."]);
  expect(compactionStory(row({ method: "fold", trigger: "tide", summary: "Goal: …" }), "14:02")).toEqual(["Since 14:02 the older messages above are out of the model's context."]);
  expect([compactionWords("fold").done, compactionWords(undefined).running]).toEqual(["Compacted", "Compacting"]);
});
