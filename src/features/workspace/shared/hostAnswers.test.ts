import { describe, expect, test } from "bun:test";
import { KeptAnswers, RequestTurns } from "./hostAnswers";

describe("the answers a view shows while its host takes its time", () => {
  test("a view that asks again faster than the host answers shows each answer as it comes", () => {
    const turns = new RequestTurns();
    turns.show("checks");
    const first = turns.send();
    const second = turns.send();
    // the poll went out again before the first answer was in: it still shows, and more is on the way
    expect(turns.answered("checks", first)).toEqual({ more: true });
    expect(turns.answered("checks", second)).toEqual({ more: false });
  });

  test("an answer overtaken by a later one, or to a question no longer asked, changes nothing", () => {
    const turns = new RequestTurns();
    turns.show("diff of a");
    const first = turns.send();
    const second = turns.send();
    expect(turns.answered("diff of a", second)).toEqual({ more: false });
    expect(turns.answered("diff of a", first)).toBeNull();
    turns.show("diff of b");
    const other = turns.send();
    turns.show("diff of a");
    expect(turns.answered("diff of b", other)).toBeNull();
    expect(turns.failed("diff of b", other)).toBe(false);
  });

  test("a failure shows only when nothing later may still answer", () => {
    const turns = new RequestTurns();
    turns.show("checks");
    const first = turns.send();
    const second = turns.send();
    expect(turns.failed("checks", first)).toBe(false);
    expect(turns.failed("checks", second)).toBe(true);
  });

  test("kept answers: asked again counts as new, the ones answered longest ago go first", () => {
    const kept = new KeptAnswers(2);
    kept.put("a", 1, 100);
    kept.put("b", 2, 200);
    kept.put("a", 3, 300);
    kept.put("c", 4, 400);
    expect(kept.get<number>("a")).toEqual({ data: 3, at: 300 });
    expect(kept.get("b")).toBeUndefined();
    expect(kept.get<number>("c")).toEqual({ data: 4, at: 400 });
  });
});
