import { describe, expect, test } from "bun:test";
import type { Automation, AutomationDraft, AutomationList, AutomationRun, AutomationTriggerSpec, SchedulePreview } from "../gen";
import { DemoAutomations } from "./automations";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  engine.subscribe(() => {});
  clock.advance(5000);
  const call = async <T,>(hostId: string, method: string, params: unknown = {}): Promise<T> => {
    const p = engine.callHost(hostId, method, params);
    clock.advance(400);
    return (await p) as T;
  };
  return { clock, call };
}

describe("demo automations", () => {
  test("seeded automations, runs and scheduler", async () => {
    const r = rig();
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.automations.map((a) => a.name)).toEqual(["Nightly dependency audit", "Weekday standup summary", "Weekly flaky test triage", "Review Mara's PRs"]);
    expect(list.scheduler).toMatchObject({ kind: "systemd", persistent: true });
    expect(list.runs.map((x) => x.status)).toContain("failed");
    expect(list.runs.map((x) => x.status)).toContain("skipped");
    expect(list.runs.some((x) => x.agentId === "deps")).toBe(true);
    const disabled = list.automations.find((a) => !a.enabled);
    expect(disabled?.nextRunAt).toBeUndefined();
    for (const a of list.automations.filter((x) => x.enabled && x.schedule)) expect(a.nextRunAt).toBeGreaterThan(r.clock.now());
  });

  test("save validates, run starts an agent, delete removes", async () => {
    const r = rig();
    const draft = { name: "Docs sweep", enabled: true, schedule: "0 9 * * 1-5", cwd: "/home/demo/code/teleflock", worktree: true, prompt: "Fix stale docs", plan: false, catchUp: false };
    await expect(r.call("forge", "automation.save", { ...draft, schedule: "0 25 * * *" })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(r.call("forge", "automation.save", { ...draft, prompt: " " })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(r.call("forge", "automation.save", { ...draft, cwd: "/home/demo/nowhere" })).rejects.toMatchObject({ code: "invalid_params" });
    const saved = await r.call<Automation>("forge", "automation.save", draft);
    expect(saved.nextRunAt).toBeGreaterThan(r.clock.now());
    const run = await r.call<AutomationRun>("forge", "automation.run", { id: saved.id });
    expect(run).toMatchObject({ status: "started", trigger: "manual" });
    expect(run.branch?.startsWith("automation/docs-sweep-")).toBe(true);
    expect(run.agentId).toBeTruthy();
    await r.call("forge", "automation.delete", { id: saved.id });
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.automations.some((a) => a.id === saved.id)).toBe(false);
  });

  test("due schedules fire; preview reads the schedule", async () => {
    const r = rig();
    const saved = await r.call<Automation>("forge", "automation.save", { name: "Notes", enabled: true, schedule: "* * * * *", cwd: "/home/demo/scratch", worktree: false, prompt: "Tidy notes", plan: false, catchUp: false });
    r.clock.advance(61_000);
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.runs.find((x) => x.automationId === saved.id)).toMatchObject({ trigger: "schedule", status: "started" });
    const preview = await r.call<SchedulePreview>("forge", "automation.preview", { schedule: "30 8 * * 1-5" });
    expect(preview).toMatchObject({ valid: true, description: "At 08:30, Monday through Friday" });
    expect(preview.next).toHaveLength(5);
    expect(await r.call<SchedulePreview>("forge", "automation.preview", { schedule: "nope" })).toMatchObject({ valid: false });
  });

  test("a host whose tf-hostd predates automations answers unknown_method", async () => {
    const old = new DemoAutomations({ supported: false, now: () => 0, herdrSession: "default", call: () => ({}) });
    await expect(Promise.resolve().then(() => old.call("automation.list", {}))).rejects.toMatchObject({ code: "unknown_method" });
  });

  test("three modes: a fresh worktree per run, its own worktree made at save and reused by every run, in place", async () => {
    const r = rig();
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.worktreeModes).toEqual(["perRun", "dedicated", "inPlace"]);
    expect(list.automations.map((a) => a.worktreeMode)).toEqual(["perRun", "inPlace", "dedicated", "perRun"]);
    const triage = list.automations[2] as Automation;
    expect(triage.dedicated?.branch).toBe("automation/weekly-flaky-test-triage");
    expect(list.runs.filter((x) => x.automationId === triage.id).some((x) => x.worktreeMode === "dedicated" && x.path === triage.dedicated?.path)).toBe(true);

    const draft = { name: "Docs sweep", enabled: true, schedule: "0 9 * * 1-5", cwd: "/home/demo/code/teleflock", worktree: true, worktreeMode: "dedicated", prompt: "Fix stale docs", plan: false, catchUp: false };
    const saved = await r.call<Automation>("forge", "automation.save", draft);
    expect(saved).toMatchObject({ worktree: true, worktreeMode: "dedicated", dedicated: { branch: "automation/docs-sweep" } });
    const first = await r.call<AutomationRun>("forge", "automation.run", { id: saved.id });
    expect(first).toMatchObject({ status: "started", worktreeMode: "dedicated", branch: "automation/docs-sweep", path: saved.dedicated?.path });
    // An app before 0.9.7 saves it without a mode: it stays in its own worktree, the same one.
    const again = await r.call<Automation>("forge", "automation.save", { ...draft, id: saved.id, worktreeMode: undefined, enabled: false });
    expect(again).toMatchObject({ worktreeMode: "dedicated", dedicated: saved.dedicated });
    // Switched to in place: its own worktree is kept on the automation (switching back uses it again).
    const inPlace = await r.call<Automation>("forge", "automation.save", { ...draft, id: saved.id, worktree: false, worktreeMode: undefined });
    expect(inPlace).toMatchObject({ worktree: false, worktreeMode: "inPlace", dedicated: saved.dedicated });
    const run = await r.call<AutomationRun>("forge", "automation.run", { id: saved.id });
    expect(run).toMatchObject({ worktreeMode: "inPlace", path: "/home/demo/code/teleflock" });
    // Saved paused, a new one gets its own worktree from its first run; pausing keeps the one it has.
    const paused = await r.call<Automation>("forge", "automation.save", { ...draft, name: "Paused sweep", enabled: false });
    expect(paused.dedicated).toBeUndefined();
    const made = await r.call<AutomationRun>("forge", "automation.run", { id: paused.id });
    expect(made).toMatchObject({ status: "started", worktreeMode: "dedicated", branch: "automation/paused-sweep" });
    const back = await r.call<Automation>("forge", "automation.save", { ...draft, id: saved.id, enabled: false });
    expect(back).toMatchObject({ worktreeMode: "dedicated", enabled: false, dedicated: saved.dedicated });
  });

  const github: AutomationTriggerSpec = {
    kind: "github",
    repo: null,
    event: "pullRequest",
    actions: ["readyForReview"],
    filters: [
      { field: "author", op: "equals", values: ["alice"] },
      { field: "reviewers", op: "equals", values: ["@me"] },
    ],
  };
  const draft = (over: Partial<AutomationDraft> = {}): AutomationDraft => ({
    name: "PR reviews",
    enabled: true,
    schedule: "",
    triggers: [github],
    cwd: "/home/demo/code/teleflock",
    worktree: true,
    worktreeMode: "perRun",
    prompt: "Review it",
    plan: false,
    catchUp: true,
    ...over,
  });

  test("triggers: every kind, the fire command, a GitHub trigger with its run and its watch", async () => {
    const r = rig();
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.triggerKinds).toEqual(["schedule", "once", "github", "api"]);
    expect(list.fireCommand).toBe("/home/demo/.teleflock/bin/tf-hostd fire");
    const [audit, , , reviews] = list.automations as [Automation, Automation, Automation, Automation];
    expect(audit.triggers).toEqual([{ kind: "schedule", cron: "0 3 * * *" }]);
    expect(reviews).toMatchObject({ schedule: "", triggers: [{ kind: "github", repo: "demo/teleflock", event: "pullRequest", actions: ["readyForReview"] }] });
    expect(reviews.nextRunAt).toBeUndefined();
    expect(reviews.watches).toEqual([{ repo: "demo/teleflock", checkedAt: expect.any(Number) }]);
    expect(r.clock.now() - (reviews.watches?.[0]?.checkedAt ?? 0)).toBeLessThan(61_000);
    const runs = list.runs.filter((x) => x.automationId === reviews.id);
    expect(runs.map((x) => x.trigger)).toEqual(["github", "github"]);
    expect(runs[0]).toMatchObject({ status: "started", event: { summary: expect.stringContaining("ready for review"), url: expect.stringContaining("/pull/"), repo: "demo/teleflock" } });
    expect(runs[0]?.branch).toMatch(/^automation\/review-mara-s-prs-pr\d+-\d{8}-\d{4}$/);
  });

  test("save checks triggers like hostd", async () => {
    const r = rig();
    const refused = (d: AutomationDraft, message: string) => expect(r.call("forge", "automation.save", d)).rejects.toMatchObject({ code: "invalid_params", message: expect.stringContaining(message) });
    await refused(draft({ triggers: [{ kind: "schedule", cron: "0 25 * * *" }] }), "The schedule `0 25 * * *` is invalid");
    await refused(draft({ triggers: [{ kind: "schedule", cron: " " }] }), "Give the schedule trigger a cron expression");
    await refused(draft({ triggers: [{ ...github, event: "issue" }] }), "GitHub trigger: Issues have no “ready for review” action: pick another one.");
    await refused(draft({ triggers: [{ ...github, filters: [{ field: "reviewers", op: "equals", values: ["@me"] }], actions: [], event: "release" }] }), "Releases have no reviewers: pick another field.");
    await refused(draft({ triggers: [{ ...github, filters: [{ field: "draft", op: "contains", values: ["true"] }] }] }), "“Draft” takes only “equals” with true or false.");
    await refused(draft({ triggers: [{ ...github, filters: [{ field: "labels", op: "oneOf", values: [] }] }] }), "“Labels is one of” needs at least one value.");
    await refused(draft({ triggers: [{ ...github, filters: [{ field: "author", op: "equals", values: ["a", "b"] }] }] }), "“Author equals” takes one value: use “is one of” for several.");
    await refused(draft({ triggers: [{ ...github, filters: [{ field: "title", op: "matches", values: ["fix("] }] }] }), "“Title matches” is not a valid regular expression");
    await refused(draft({ worktree: false, worktreeMode: "inPlace", cwd: "/home/demo/scratch" }), "GitHub trigger: The folder ~/scratch is not a git repository: name the repository (owner/name).");
    await refused(draft({ triggers: [{ ...github, repo: "not a repo" }] }), "GitHub trigger: “not a repo” is not a GitHub repository");
    // The trigger is checked before the folder.
    await refused(draft({ cwd: "", triggers: [{ kind: "once", at: Number.NaN }] }), "Pick a date and time for the one-time run");

    const saved = await r.call<Automation>("forge", "automation.save", draft({ triggers: [{ kind: "api" }, github, { kind: "schedule", cron: " 0  9 * * 1-5" }, { kind: "schedule", cron: "0 18 * * 5" }] }));
    expect(saved.schedule).toBe("0 9 * * 1-5");
    expect(saved.triggers?.[1]).toMatchObject({ kind: "github", repo: "demo/teleflock" });
    expect(saved.nextRunAt).toBeGreaterThan(r.clock.now());
    const given = await r.call<Automation>("forge", "automation.save", draft({ triggers: [{ ...github, repo: "https://github.com/octo/app.git" }] }));
    expect(given.triggers?.[0]).toMatchObject({ repo: "octo/app" });
    // The demo's gh sees the demo's repositories only: the watch says why not.
    expect(given.watches?.[0]).toMatchObject({ repo: "octo/app", error: expect.stringContaining("GitHub shows no repository octo/app") });
    const paused = await r.call<Automation>("forge", "automation.save", draft({ id: given.id, enabled: false, triggers: [{ ...github, repo: "octo/app" }] }));
    expect(paused.watches).toEqual([{ repo: "octo/app" }]);
    // Saved paused, a repository that can't be resolved stays as sent (resolved when it is turned on).
    const unresolved = await r.call<Automation>("forge", "automation.save", draft({ enabled: false, worktree: false, worktreeMode: "inPlace", cwd: "/home/demo/scratch" }));
    expect(unresolved.triggers?.[0]).toMatchObject({ kind: "github", repo: null });
    expect(await r.call<Automation>("forge", "automation.save", draft({ triggers: [{ ...github, repo: "ghe.example.com/team/app" }] }))).toMatchObject({ triggers: [{ repo: "ghe.example.com/team/app" }] });
    // No triggers: only Run now starts it.
    const bare = await r.call<Automation>("forge", "automation.save", draft({ triggers: [] }));
    expect(bare).toMatchObject({ schedule: "" });
    expect(bare.triggers).toBeUndefined();
    expect(bare.nextRunAt).toBeUndefined();
  });

  test("a one-time run fires once, then the automation turns itself off; a past one can't keep it on", async () => {
    const r = rig();
    const at = r.clock.now() + 90_000;
    const once = await r.call<Automation>("forge", "automation.save", draft({ triggers: [{ kind: "once", at }] }));
    expect(once.nextRunAt).toBe(at);
    const both = await r.call<Automation>("forge", "automation.save", draft({ name: "Both", triggers: [{ kind: "once", at }, { kind: "schedule", cron: "0 9 * * *" }] }));
    r.clock.advance(120_000);
    const list = await r.call<AutomationList>("forge", "automation.list");
    expect(list.runs.find((x) => x.automationId === once.id)).toMatchObject({ trigger: "once", status: "started", at });
    expect(list.automations.find((a) => a.id === once.id)).toMatchObject({ enabled: false, nextRunAt: undefined });
    expect(list.automations.find((a) => a.id === both.id)).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) });
    await expect(r.call("forge", "automation.save", draft({ id: once.id, triggers: [{ kind: "once", at }] }))).rejects.toMatchObject({
      code: "invalid_params",
      message: "Its one-time run is past: pick a new time, or add another trigger.",
    });
    expect(await r.call<Automation>("forge", "automation.save", draft({ id: once.id, enabled: false, triggers: [{ kind: "once", at }] }))).toMatchObject({ enabled: false });
    expect(await r.call<Automation>("forge", "automation.save", draft({ id: once.id, triggers: [{ kind: "once", at }, { kind: "api" }] }))).toMatchObject({ enabled: true });
  });

  test("an older app's draft replaces the schedule and keeps the other triggers", async () => {
    const r = rig();
    const list = await r.call<AutomationList>("forge", "automation.list");
    const reviews = list.automations[3] as Automation;
    const old = { ...draft({ id: reviews.id, cwd: reviews.cwd, schedule: "0 9 * * 1-5" }), triggers: undefined };
    const scheduled = await r.call<Automation>("forge", "automation.save", old);
    expect(scheduled.triggers?.map((t) => t.kind)).toEqual(["schedule", "github"]);
    expect(scheduled.schedule).toBe("0 9 * * 1-5");
    const again = await r.call<Automation>("forge", "automation.save", { ...old, schedule: "30 7 * * *" });
    expect(again.triggers).toEqual([{ kind: "schedule", cron: "30 7 * * *" }, reviews.triggers?.[0]]);
    const none = await r.call<Automation>("forge", "automation.save", { ...old, schedule: "" });
    expect(none.triggers).toEqual(reviews.triggers);
  });

  test("Run now with a text: a manual run whose event is the text's first line", async () => {
    const r = rig();
    const saved = await r.call<Automation>("forge", "automation.save", draft({ triggers: [{ kind: "api" }] }));
    const run = await r.call<AutomationRun>("forge", "automation.run", { id: saved.id, text: "\n  Deploy 1.4 finished  \nlogs: https://ci.example/1" });
    expect(run).toMatchObject({ status: "started", trigger: "manual", event: { summary: "Deploy 1.4 finished" } });
    const plain = await r.call<AutomationRun>("forge", "automation.run", { id: saved.id, text: "   " });
    expect(plain.event).toBeUndefined();
    await expect(r.call("forge", "automation.run", { id: saved.id, text: "x".repeat(129 * 1024) })).rejects.toMatchObject({ code: "invalid_params" });
  });
});
