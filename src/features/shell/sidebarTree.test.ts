import { describe, expect, test } from "bun:test";
import { sameName, soleRow } from "./sidebarTree";

describe("soleRow", () => {
  test("exactly one row folds, whichever kind it is", () => {
    expect(soleRow({ agents: ["a"], shells: [] })).toEqual({ kind: "agent", agent: "a" });
    expect(soleRow({ agents: [], shells: ["s"] })).toEqual({ kind: "shell", shell: "s" });
  });

  test("none, or two or more, keep the grouped worktree", () => {
    expect(soleRow({ agents: [], shells: [] })).toBeUndefined();
    expect(soleRow({ agents: ["a"], shells: ["s"] })).toBeUndefined();
    expect(soleRow({ agents: ["a", "b"], shells: [] })).toBeUndefined();
    expect(soleRow({ agents: [], shells: ["s", "t"] })).toBeUndefined();
  });
});

describe("sameName", () => {
  test("the worktree is called like the pane, with or without its prefix", () => {
    expect(sameName("feat/fix-login", "fix-login")).toBe(true);
    expect(sameName("ci-main-prs-green", "CI-main-prs-green")).toBe(true);
    expect(sameName("fanout/keyboard-shortcuts/careful", "keyboard-shortcuts-careful")).toBe(true);
  });

  test("a name that only shares some words says something of its own", () => {
    expect(sameName("main", "omp")).toBe(false);
    expect(sameName("feat/login", "login-agent")).toBe(false);
    expect(sameName("feat/android-push", "push")).toBe(false);
    expect(sameName("~", "bash")).toBe(false);
  });
});
