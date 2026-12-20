import { describe, expect, test } from "bun:test";
import { type DispatchToolsPlan, dispatchTools, hasMenu, menuLabel, shortChars } from "./toolPlan";

const everything = { mic: true, summary: true };
const NONE = { suggest: false, tasks: false };
const REPO = { suggest: true, tasks: true };

describe("phone Dispatch footer", () => {
  test("a row with room shows every control whole; ⋯ only for what it offers", () => {
    const plan = dispatchTools(0, everything);
    expect(plan).toMatchObject({ attach: "row", mic: "row", plan: "word", goal: "row", options: "summary", model: "whole" });
    expect(hasMenu(plan, NONE)).toBe(false);
    expect(menuLabel(plan, REPO)).toBe("More: Suggest work, task list");
    // A chat or a folder thread: no Suggest work, the task list still.
    expect(hasMenu(plan, { suggest: false, tasks: true })).toBe(true);
    expect(menuLabel(plan, { suggest: false, tasks: true })).toBe("More: task list");
  });

  test("toggles lose their words first, then More agent options and Goal go into ⋯, before the model pill shortens", () => {
    expect(dispatchTools(1, everything)).toMatchObject({ plan: "icon", options: "summary", model: "whole" });
    expect(dispatchTools(2, everything)).toMatchObject({ plan: "icon", options: "icon", model: "whole" });
    expect(dispatchTools(3, everything)).toMatchObject({ options: "menu", goal: "row", model: "whole" });
    expect(dispatchTools(4, everything)).toMatchObject({ options: "menu", goal: "menu", model: "whole", attach: "row" });
    expect(dispatchTools(5, everything)).toMatchObject({ model: "short", attach: "row", plan: "icon", mic: "row" });
  });

  test("then attach, Plan and the microphone go into ⋯; the model pill never does", () => {
    expect(dispatchTools(6, everything)).toMatchObject({ attach: "menu", plan: "icon", mic: "row" });
    expect(dispatchTools(7, everything)).toMatchObject({ plan: "menu", mic: "row" });
    const last = dispatchTools(99, everything);
    expect(last).toEqual({ attach: "menu", mic: "menu", plan: "menu", goal: "menu", options: "menu", model: "short", last: 8 });
    expect(menuLabel(last, REPO)).toBe("More: Suggest work, task list, attach, dictate, agent options, plan, goal");
  });

  test("steps exist only for what is there: nothing set in More agent options, no microphone", () => {
    const bare = { mic: false, summary: false };
    expect(dispatchTools(0, bare)).toEqual({ attach: "row", mic: null, plan: "word", goal: "row", options: "icon", model: "whole", last: 6 });
    expect(dispatchTools(2, bare)).toMatchObject({ options: "menu", goal: "row" });
    expect(dispatchTools(99, bare)).toMatchObject({ attach: "menu", plan: "menu", mic: null });
    expect(menuLabel(dispatchTools(99, bare), NONE)).toBe("More: attach, agent options, plan, goal");
  });

  test("every step shows less than the one before", () => {
    const shown = (p: DispatchToolsPlan) =>
      [p.attach, p.mic, p.goal].filter((t) => t === "row").length * 10 +
      { word: 12, icon: 10, menu: 0 }[p.plan] +
      { summary: 12, icon: 10, menu: 0 }[p.options] +
      (p.model === "whole" ? 1 : 0);
    const { last } = dispatchTools(0, everything);
    for (let s = 1; s <= last; s++) expect(shown(dispatchTools(s, everything))).toBeLessThan(shown(dispatchTools(s - 1, everything)));
  });

  test("the model pill keeps its first word, 4 to 8 characters of it", () => {
    expect(shortChars("opus-5 · high")).toBe(6);
    expect(shortChars("@slow · Thinking")).toBe(5);
    expect(shortChars("Default model")).toBe(7);
    expect(shortChars("claude-opus-4-5-20251101")).toBe(8);
    expect(shortChars("A bugfix template")).toBe(4);
    expect(shortChars("gpt")).toBe(3);
  });
});
