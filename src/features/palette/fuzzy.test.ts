import { describe, expect, test } from "bun:test";
import { NAMED, rankItem } from "./fuzzy";
import { SECTION_RANK } from "./sessions";

/** The titles, best first, for what was typed. */
function ranked(query: string, items: Record<string, string[]>): string[] {
  return Object.entries(items)
    .map(([title, keywords]) => ({ title, s: rankItem(query, title, keywords) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => (b.s ?? 0) - (a.s ?? 0))
    .map((x) => x.title);
}

describe("palette ranking", () => {
  test("a word of the title goes before a keyword: “model” switches the model, it doesn't fan out", () => {
    expect(
      ranked("model", {
        "Fan out…": ["parallel", "compare", "many agents", "models", "worktrees"],
        "omp settings": ["models", "roles", "model roles"],
        "Switch model…": ["/switch", "/model", "provider"],
      })[0],
    ).toBe("Switch model…");
    // Not even a keyword that is the query itself, nor a word far back in a long title.
    expect(ranked("chat", { "Answer next": ["chat"], "New chat": ["ask"] })).toEqual(["New chat", "Answer next"]);
    expect(rankItem("chat", "Answer next", ["chat"])).toBeLessThan(NAMED);
    expect(rankItem("chat", `${"a long title ".repeat(12)}chat`)).toBe(NAMED);
  });

  test("a keyword still finds, and the more of it was typed at its start the better", () => {
    expect(ranked("spawn", { "New agent": ["start", "omp", "spawn"], "Add a host…": ["connect"] })).toEqual(["New agent"]);
    expect(ranked("work", { "Fan out…": ["worktrees"], "Mark done": ["framework"] })).toEqual(["Fan out…", "Mark done"]);
  });

  test("sessions stand between a command with a word that starts with the query and one that only has its letters", () => {
    expect(rankItem("model", "Switch model…")).toBeGreaterThan(SECTION_RANK);
    expect(rankItem("model", "Fan out…", ["models"])).toBeGreaterThan(SECTION_RANK);
    expect(rankItem("tree", "New worktree")).toBeLessThan(SECTION_RANK);
    expect(rankItem("mdl", "Switch model…")).toBeLessThan(SECTION_RANK);
  });
});
