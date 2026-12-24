import { describe, expect, test } from "bun:test";
import { chimes } from "./chime";

describe("chimes", () => {
  const on = { notifySound: true };
  const noon = new Date(2026, 0, 5, 12, 0);

  test("only where the system plays no sound, and never on a phone in your hand", () => {
    expect(chimes({ native: false, phone: false }, on, noon)).toBe(true);
    expect(chimes({ native: false, phone: true }, on, noon)).toBe(true);
    expect(chimes({ native: true, phone: false }, on, noon)).toBe(false);
    expect(chimes({ native: true, phone: false, inApp: true }, on, noon)).toBe(true);
    expect(chimes({ native: true, phone: true, inApp: true }, on, noon)).toBe(false);
  });

  test("Sound off and quiet hours keep it silent", () => {
    const here = { native: true, phone: false, inApp: true };
    expect(chimes(here, { notifySound: false }, noon)).toBe(false);
    expect(chimes(here, { ...on, quietStart: "22:00", quietEnd: "07:00" }, new Date(2026, 0, 5, 23, 30))).toBe(false);
    expect(chimes(here, { ...on, quietStart: "22:00", quietEnd: "07:00" }, noon)).toBe(true);
  });
});
