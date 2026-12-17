import { describe, expect, test } from "bun:test";
import { hasMenu, menuLabel, phoneTools } from "./toolPlan";

const everything = { secret: true, mic: true, context: { todos: true, cost: true } };

describe("phone composer tools", () => {
  test("a row with room shows every tool and the whole context readout, no menu", () => {
    const plan = phoneTools(0, everything);
    expect(plan).toMatchObject({ attach: "row", secret: "row", mic: "row", context: { todos: true, cost: true, ring: false } });
    expect(hasMenu(plan)).toBe(false);
  });

  test("the context readout steps back first: its cost, its todos, then a ring with the share", () => {
    expect(phoneTools(1, everything).context).toEqual({ todos: true, cost: false, ring: false });
    expect(phoneTools(2, everything).context).toEqual({ todos: false, cost: false, ring: false });
    expect(phoneTools(3, everything).context).toEqual({ todos: false, cost: false, ring: true });
    for (const step of [1, 2, 3]) expect(phoneTools(step, everything)).toMatchObject({ attach: "row", secret: "row", mic: "row" });
  });

  test("then the readout and the secret go into the menu together, then attach, the microphone last", () => {
    expect(phoneTools(4, everything)).toMatchObject({ context: "menu", secret: "menu", attach: "row", mic: "row" });
    expect(phoneTools(5, everything)).toMatchObject({ attach: "menu", mic: "row" });
    const last = phoneTools(99, everything);
    expect(last).toMatchObject({ attach: "menu", secret: "menu", mic: "menu", context: "menu", last: 6 });
    expect(hasMenu(last)).toBe(true);
  });

  test("steps exist only for what is there: no readout, no secret, no microphone", () => {
    const bare = phoneTools(0, { secret: false, mic: false, context: null });
    expect(bare).toEqual({ attach: "row", secret: null, mic: null, context: null, last: 1 });
    expect(phoneTools(1, { secret: false, mic: false, context: null })).toMatchObject({ attach: "menu" });
    // a readout with just the share: straight to the ring
    expect(phoneTools(1, { secret: false, mic: true, context: { todos: false, cost: false } }).context).toEqual({ todos: false, cost: false, ring: true });
  });

  test("every step shows less than the one before", () => {
    const shown = (step: number) => {
      const p = phoneTools(step, everything);
      const ctx = p.context;
      const ctxParts = ctx === "menu" || ctx === null ? 0 : 1 + Number(ctx.todos) + Number(ctx.cost) + Number(!ctx.ring);
      return [p.attach, p.secret, p.mic].filter((t) => t === "row").length * 10 + ctxParts;
    };
    for (let s = 1; s <= phoneTools(0, everything).last; s++) expect(shown(s)).toBeLessThan(shown(s - 1));
  });

  test("the menu button names only what stepped into the menu", () => {
    expect(menuLabel(phoneTools(4, everything))).toBe("More: secret, context");
    expect(menuLabel(phoneTools(5, everything))).toBe("More: attach, secret, context");
    expect(menuLabel(phoneTools(99, everything))).toBe("More: attach, secret, dictate, context");
    expect(menuLabel(phoneTools(1, { secret: false, mic: true, context: null }))).toBe("More: attach");
  });
});
