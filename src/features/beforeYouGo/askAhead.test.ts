import { describe, expect, test } from "bun:test";
import { aheadMessage, parseDecisions } from "./askAhead";

describe("parseDecisions", () => {
  test("blocks of DECISION and options, the recommendation marked, at most 3", () => {
    const reply = [
      "DECISION: Which database should the cache use?",
      "- SQLite (recommended)",
      "- Postgres",
      "Why: fewer moving parts tonight.",
      "",
      "**Decision 2:** Deploy the migration tonight?",
      "- Yes",
      "- No, wait for you ★",
      "DECISION: A",
      "DECISION: B",
    ].join("\n");
    const d = parseDecisions(reply);
    expect(d).toHaveLength(3);
    expect(d[0]).toEqual({
      question: "Which database should the cache use?",
      options: [
        { label: "SQLite", recommended: true },
        { label: "Postgres", recommended: false },
      ],
      detail: "Why: fewer moving parts tonight.",
    });
    expect(d[1]?.options).toEqual([
      { label: "Yes", recommended: false },
      { label: "No, wait for you", recommended: true },
    ]);
  });

  test("none, in a few ways, is none; a reply in another form is one question to answer in words", () => {
    for (const none of ["NONE", "None.", "none — nothing needed tonight", "Keine"]) expect(parseDecisions(none)).toEqual([]);
    expect(parseDecisions("I might need to know whether to rename the API.")).toEqual([{ question: "I might need to know whether to rename the API.", options: [] }]);
  });
});

test("the answers go back as one message, open ones named", () => {
  expect(
    aheadMessage([
      { question: "Which database?", answer: "SQLite" },
      { question: "Rename the API?", answer: "after the release", typed: true },
      { question: "Delete old migrations?" },
    ]),
  ).toBe(
    [
      "Decisions in advance (I answered these before going away; use them when you get there instead of asking):",
      "1. Which database? → SQLite",
      "2. Rename the API? → “after the release”",
      "Not decided yet: Delete old migrations?. Ask about these if they come up.",
    ].join("\n"),
  );
});
