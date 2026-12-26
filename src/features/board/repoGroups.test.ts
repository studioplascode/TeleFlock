import { describe, expect, test } from "bun:test";
import type { LaneKeys } from "./Kanban";
import { groupByRepo, repoColumnOf } from "./repoGroups";

const lanes = (over: Partial<LaneKeys>): LaneKeys => ({ needs: [], running: [], review: [], done: [], ...over });
/** "teleflock/kanban": the agent kanban in the repository teleflock; "-": in none; "chat": a chat. */
const columnOf = (key: string) => {
  const [where = ""] = key.split("/");
  return where === "chat" ? null : where === "-" ? "" : where;
};

describe("Repo grouping", () => {
  test("every agent of the lanes has a column, also one in no repository", () => {
    const board = lanes({ needs: ["-/expenses", "teleflock/push"], running: ["api/pool"], review: ["chat/recipes"], done: ["-/dotfiles", "teleflock/docs"] });
    const groups = groupByRepo(board, columnOf);
    expect(groups.map((g) => g.repo)).toEqual(["api", "teleflock", "", null]);
    expect(groups.flatMap((g) => Object.values(g.lanes).flat()).sort()).toEqual(Object.values(board).flat().sort());
    expect(groups[2]?.lanes).toEqual(lanes({ needs: ["-/expenses"], done: ["-/dotfiles"] }));
  });

  test("a column keeps the order its lanes have", () => {
    const [only] = groupByRepo(lanes({ review: ["a/3", "a/1", "a/2"], needs: ["a/9"] }), columnOf);
    expect(only?.lanes).toEqual(lanes({ needs: ["a/9"], review: ["a/3", "a/1", "a/2"] }));
  });

  test("a repository the filter leaves nothing of has no column", () => {
    expect(groupByRepo(lanes({ running: ["teleflock/a"] }), columnOf).map((g) => g.repo)).toEqual(["teleflock"]);
    expect(groupByRepo(lanes({}), columnOf)).toEqual([]);
  });
});

test("an agent's column: its repository, none, or the chats", () => {
  expect(repoColumnOf({ repo: "teleflock" })).toBe("teleflock");
  expect(repoColumnOf({})).toBe("");
  expect(repoColumnOf({ chat: true })).toBeNull();
});
