import { describe, expect, test } from "bun:test";
import { type AppKey, appKey, leavesTerminal, reachesPage } from "./keyboard";

type Mods = Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>>;
const press = (key: string, mods: Mods = { ctrlKey: true }) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods }) as KeyboardEvent;
const inbox: AppKey = { name: "inbox" };

describe("the app's keys", () => {
  test("Ctrl or ⌘ with K, J, B, \\ and 1–8", () => {
    expect(["k", "K", "j", "b", "\\"].map((k) => appKey(press(k)))).toEqual(["palette", "palette", "answerNext", "sidebar", "split"]);
    expect(appKey(press("k", { metaKey: true }))).toBe("palette");
    expect(["1", "2", "7", "8"].map((k) => appKey(press(k)))).toEqual([{ name: "board" }, { name: "inbox" }, { name: "automations" }, { name: "omp" }]);
  });

  test("nothing else: a letter that is typed, a digit without a view, another modifier (AltGr writes \\ on many layouts)", () => {
    expect(["9", "0", " ", "", "a", "Enter"].map((k) => appKey(press(k)))).toEqual([null, null, null, null, null, null]);
    expect([press("k", {}), press("\\", { ctrlKey: true, altKey: true }), press("K", { ctrlKey: true, shiftKey: true })].map(appKey)).toEqual([null, null, null]);
  });

  test("a terminal keeps its shell's keys, but for the palette, the views and the key that closes it beside", () => {
    expect(["k", "\\", "1", "6", "7", "8"].map((k) => leavesTerminal(press(k)))).toEqual([true, true, true, true, true, true]);
    expect(["c", "j", "b", "9", "l", "r"].map((k) => leavesTerminal(press(k)))).toEqual([false, false, false, false, false, false]);
    expect(leavesTerminal(press("\\", { ctrlKey: true, altKey: true }))).toBe(false);
  });
});

describe("a key of the page under what is open over it", () => {
  test("the palette and Answer next make way", () => {
    expect(reachesPage(inbox, { quick: false, dialogs: 0, viewers: 0 })).toBe(true);
    expect(reachesPage(inbox, { quick: true, dialogs: 1, viewers: 0 })).toBe(true);
    expect(reachesPage("split", { quick: true, dialogs: 1, viewers: 0 })).toBe(true);
  });

  test("a dialog keeps the page behind it, also with the palette over it", () => {
    expect(reachesPage(inbox, { quick: false, dialogs: 1, viewers: 0 })).toBe(false);
    expect(reachesPage(inbox, { quick: true, dialogs: 2, viewers: 0 })).toBe(false);
  });

  test("a viewer goes with its page, but nothing moves behind it", () => {
    expect(reachesPage(inbox, { quick: false, dialogs: 1, viewers: 1 })).toBe(true);
    expect(reachesPage(inbox, { quick: true, dialogs: 2, viewers: 1 })).toBe(true);
    expect(reachesPage("sidebar", { quick: false, dialogs: 1, viewers: 1 })).toBe(false);
  });
});
