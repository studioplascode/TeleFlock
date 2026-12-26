import { describe, expect, test } from "bun:test";
import { splitName } from "./CutName";

describe("splitName", () => {
  test("names that start alike keep the word they differ in", () => {
    expect(splitName("add-keyboard-shortcuts-careful")).toEqual(["add-keyboard-shortcuts", "-careful"]);
    expect(splitName("add-keyboard-shortcuts-fast")).toEqual(["add-keyboard-shortcuts", "-fast"]);
    expect(splitName("add-keyboard-shortcuts-opus-2")).toEqual(["add-keyboard-shortcuts", "-opus-2"]);
  });

  test("an end too short or too long to be one word is the last characters", () => {
    expect(splitName("fix-login-race-in-production-b")).toEqual(["fix-login-race-in-prod", "uction-b"]);
    expect(splitName("wire-android-push-notifications")).toEqual(["wire-android-push-notif", "ications"]);
  });

  test("a short name stays in one piece", () => {
    expect(splitName("ssh-reconnect")).toEqual(["ssh-reconnect", ""]);
    expect(splitName("")).toEqual(["", ""]);
  });

  test("the two parts are the name", () => {
    for (const name of ["a".repeat(40), "feat/kanban-board_with.dots and spaces", "x-".repeat(16)]) expect(splitName(name).join("")).toBe(name);
  });
});
