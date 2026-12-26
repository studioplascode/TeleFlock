import { describe, expect, test } from "bun:test";
import { CLOSES_WITHIN_MS, type Keyboard, keyboardNow, type WindowLook } from "./softKeyboard";

/** A 412×915 phone whose bars take 24 px, nothing focused. */
const rest: Keyboard = { up: false, width: 412, screen: 915, tallest: 891, leftAt: null };
const look = (w: Partial<WindowLook> = {}): WindowLook => ({ width: 412, height: 891, view: 891, screen: 915, editing: false, now: 0, ...w });
const run = (k: Keyboard, ...looks: Partial<WindowLook>[]) => looks.reduce<Keyboard>((s, w) => keyboardNow(s, look(w)), k);

const typing = { editing: true, height: 541, view: 541 };
const open = run(rest, { editing: true }, typing);

describe("the phone's keyboard", () => {
  test("is up once the view shrank under a focused field, whether the webview resizes or is overlaid", () => {
    expect(run(rest, { editing: true }).up).toBe(false);
    expect(open.up).toBe(true);
    expect(run(rest, { editing: true, view: 541 }).up).toBe(true);
  });

  test("a hidden address bar, or a short window nobody types in, is no keyboard", () => {
    expect(run(rest, { editing: true, height: 835, view: 835 }).up).toBe(false);
    expect(run(rest, { height: 541, view: 541 }).up).toBe(false);
  });

  test("a field left while the window is still short keeps it up until the room is back", () => {
    const left = run(open, { ...typing, editing: false, now: 1000 });
    expect(left.up).toBe(true);
    expect(run(left, { now: 1200 }).up).toBe(false);
  });

  test("the focus going from one field to the next is no way out", () => {
    const between = run(open, { ...typing, editing: false, now: 1000 }, { ...typing, now: 1010 });
    expect(between).toMatchObject({ up: true, leftAt: null });
    expect(run(between, { ...typing, now: 1010 + 2 * CLOSES_WITHIN_MS }).up).toBe(true);
  });

  test("a window that stays short after the field was left is only a short window", () => {
    const short = run(open, { ...typing, editing: false, now: 1000 }, { ...typing, editing: false, now: 1000 + CLOSES_WITHIN_MS });
    expect(short).toMatchObject({ up: false, tallest: 541 });
    // what is typed there next opens a keyboard of its own
    expect(run(short, { editing: true, height: 541, view: 541 }).up).toBe(false);
    expect(run(short, { editing: true, height: 300, view: 300 }).up).toBe(true);
  });

  test("the phone turned sideways while it is up: still up, and gone with the room there", () => {
    const sideways = { width: 915, screen: 412 };
    const turned = run(open, { ...sideways, editing: true, height: 190, view: 190 });
    expect(turned.up).toBe(true);
    expect(run(turned, { ...sideways, height: 388, view: 388, now: 1000 }).up).toBe(false);
    // turned with nothing focused, there is none
    expect(run(rest, { ...sideways, height: 388, view: 388 }).up).toBe(false);
  });

  test("a window resized while typing in it starts over", () => {
    expect(run(rest, { editing: true }, { editing: true, width: 390, height: 600, view: 600 }).up).toBe(false);
  });
});
