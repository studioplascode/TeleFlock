import { describe, expect, test } from "bun:test";
import type { Automation, AutoAnswer } from "@/core/gen";
import { automationDraft, initialForm } from "./AutomationEditor";
import { automationSlug, modeOf, runPlace } from "./format";
import { toDraft } from "./useAutomations";

const own: AutoAnswer = { enabled: true, afterSecs: 1_800, onlyWhenNoApp: true };
const saved: Automation = {
  id: "au1",
  name: "Nightly audit",
  enabled: true,
  schedule: "0 9 * * 1-5",
  cwd: "/home/ada/app",
  worktree: true,
  prompt: "Audit the dependencies",
  plan: false,
  roleModels: { smol: "openai/gpt-5-mini:low" },
  catchUp: true,
  autoAnswer: own,
  herdrSession: "default",
  createdAt: 1,
  updatedAt: 2,
};

describe("automation drafts: decide for me", () => {
  test("editing loads the automation's own policy and saves it back", () => {
    const form = initialForm(saved);
    expect(form.autoAnswer).toEqual(own);
    expect(automationDraft(form, saved.id, true)).toMatchObject({ id: "au1", name: "Nightly audit", roleModels: saved.roleModels, autoAnswer: own });
  });

  test("the host default sends nothing", () => {
    const fresh = { ...initialForm(undefined), name: "Notes", cwd: "/home/ada/notes", prompt: "Tidy the notes" };
    expect(fresh.autoAnswer).toBeUndefined();
    expect("autoAnswer" in automationDraft(fresh, undefined, true)).toBe(false);
    expect("autoAnswer" in automationDraft(initialForm({ ...saved, autoAnswer: undefined }), saved.id, true)).toBe(false);
  });

  test("a host without decide for me never gets the field", () => {
    expect("autoAnswer" in automationDraft(initialForm(saved), saved.id, false)).toBe(false);
  });

  test("the card's switch keeps everything the automation saved", () => {
    expect({ ...toDraft(saved), enabled: false }).toMatchObject({ enabled: false, schedule: "0 9 * * 1-5", roleModels: saved.roleModels, autoAnswer: own });
    expect(toDraft({ ...saved, autoAnswer: undefined }).autoAnswer).toBeUndefined();
  });
});

describe("automation drafts: where runs work", () => {
  const dedicated: Automation = {
    ...saved,
    worktreeMode: "dedicated",
    dedicated: { path: "/home/ada/.herdr/worktrees/app/automation-nightly-audit", branch: "automation/nightly-audit", repoRoot: "/home/ada/app", createdAt: 3 },
  };

  test("the form reads the mode; a host before 0.9.7 only says worktree or not", () => {
    expect(initialForm(dedicated).mode).toBe("dedicated");
    expect(initialForm({ ...saved, worktreeMode: undefined }).mode).toBe("perRun");
    expect(initialForm({ ...saved, worktree: false, worktreeMode: undefined }).mode).toBe("inPlace");
    expect(initialForm(undefined).mode).toBe("perRun");
    expect(modeOf({ worktree: true, worktreeMode: "inPlace" })).toBe("inPlace");
  });

  test("a host with worktree modes gets the mode; an older one `worktree` alone", () => {
    const form = initialForm(dedicated);
    expect(automationDraft(form, "au1", true, true, true)).toMatchObject({ worktree: true, worktreeMode: "dedicated" });
    expect(automationDraft({ ...form, mode: "inPlace" }, "au1", true, true, true)).toMatchObject({ worktree: false, worktreeMode: "inPlace" });
    const old = automationDraft({ ...form, mode: "perRun" }, "au1", true, true, false);
    expect(old.worktree).toBe(true);
    expect("worktreeMode" in old).toBe(false);
  });

  test("the card's switch keeps it in its own worktree", () => {
    expect({ ...toDraft(dedicated), enabled: false }).toMatchObject({ enabled: false, worktree: true, worktreeMode: "dedicated" });
    // From a host before 0.9.7 there is no mode to send: hostd keeps a dedicated automation there anyway.
    expect(toDraft(saved).worktreeMode).toBeUndefined();
  });

  test("branch names as hostd makes them", () => {
    expect(automationSlug("Nightly dependency audit!")).toBe("nightly-dependency-audit");
    expect(automationSlug("  ** ")).toBe("run");
    expect(automationSlug("Ünïcode café 2")).toBe("n-code-caf-2");
    expect(automationSlug("a very long automation name that keeps going").length).toBeLessThanOrEqual(24);
  });

  test("where a run worked", () => {
    expect(runPlace({ worktreeMode: "dedicated", branch: "automation/x", path: "/w/x" })).toEqual({ mode: "dedicated", text: "automation/x" });
    expect(runPlace({ worktreeMode: "perRun", branch: "automation/x-20261128-0300", path: "/w/y" })).toEqual({ mode: "perRun", text: "automation/x-20261128-0300" });
    expect(runPlace({ worktreeMode: "inPlace", path: "/home/ada/notes" })).toEqual({ mode: "inPlace", text: "/home/ada/notes" });
    // Hosts before 0.9.7: a branch means a fresh worktree.
    expect(runPlace({ branch: "automation/x-1", path: "/w/z" })?.mode).toBe("perRun");
    expect(runPlace({ path: "/home/ada/notes" })?.mode).toBe("inPlace");
    expect(runPlace({ worktreeMode: "dedicated" })).toBeNull();
  });
});
