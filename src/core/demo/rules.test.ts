import { describe, expect, test } from "bun:test";
import type { Agent, McpReload, RuleInfo, RuleList, RulesChanged } from "../gen";
import { agentKey } from "../keys";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";
import { DemoRules, forgeRule, omfgSteps, type RulesHostEnv, sha256Hex } from "./rules";

const HOME = "/home/demo";
const REPO = `${HOME}/code/teleflock`;

function agent(id: string, cwd: string, state: string, link: string, extra: Record<string, unknown> = {}): Agent {
  return { id, name: id, kind: "omp", state, cwd, omp: { link }, ...extra } as unknown as Agent;
}

/** The host's agents as the plugins reload sees them: only live omp sessions count. */
const AGENTS: Agent[] = [agent("in-repo", REPO, "idle", "live"), agent("in-repo-busy", `${REPO}/crates`, "working", "live"), agent("elsewhere-old", `${HOME}/code/other`, "idle", "stale"), agent("parked", REPO, "idle", "live", { parked: { at: 0 } })];
const EVERY: McpReload = { reloaded: 1, queued: 1, restartNeeded: 1, errors: [] };
const IN_REPO: McpReload = { reloaded: 1, queued: 1, restartNeeded: 0, errors: [] };
const NONE: McpReload = { reloaded: 0, queued: 0, restartNeeded: 0, errors: [] };

/** A forge-like host on a manual clock; `knob` plays `?demo&rules=…`. */
function rig(knob: RulesHostEnv["knob"] = null, supported = true) {
  const clock = new ManualClock();
  const rules = new DemoRules({ supported, clock, home: HOME, agents: () => AGENTS, ompVersion: () => "19.7.0", knob });
  const call = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    let answer: Promise<T>;
    try {
      answer = Promise.resolve(rules.call(method, params) as T | Promise<T>);
    } catch (e) {
      answer = Promise.reject(e);
    }
    clock.advance(5000);
    return answer;
  };
  return { rules, call };
}

const byName = (list: RuleList, name: string, provider = "native") => list.rules.filter((r) => r.name === name && r.provider === provider);
const one = (list: RuleList, name: string, provider = "native"): RuleInfo => {
  const found = byName(list, name, provider);
  if (found.length !== 1) throw new Error(`${found.length} rules named ${name}`);
  return found[0] as RuleInfo;
};

describe("the demo's SHA-256", () => {
  test("is SHA-256 of the UTF-8 bytes, over several blocks", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    // Bun.CryptoHasher's answer for it.
    expect(sha256Hex(`---\ndescription: "café ☕"\n---\n\n${"Use pnpm. ".repeat(40)}`)).toBe("03e7189bb07bdf8db902ed7aeea22aeeabda6a6eb7707ea61bdfaa1b6b6bc95c");
  });
});

describe("demo rules", () => {
  test("Global lists the user's rules, the read-only sources and omp's own; a file's hash is its text's", async () => {
    const list = await rig().call<RuleList>("rules.list");
    expect([list.cwd, list.userDir, list.projectDir, list.ttsrEnabled, list.builtinRules, list.memoryBackend, list.autolearn, list.ompVersion]).toEqual([
      undefined,
      `${HOME}/.omp/agent/rules`,
      undefined,
      true,
      true,
      "off",
      false,
      "19.7.0",
    ]);
    const native = list.rules.filter((r) => r.provider === "native").map((r) => r.name);
    expect(native.sort()).toEqual(["api-errors", "no-emoji", "no-force-push", "testing", "use-pnpm"]);
    expect(one(list, "no-force-push")).toMatchObject({ applies: "trigger", scope: ["tool:bash"], file: { at: "user" } });
    expect(one(list, "use-pnpm").applies).toBe("always");
    expect(one(list, "api-errors")).toMatchObject({ applies: "onRequest", globs: ["src/api/**", "crates/*/src/http/**"] });
    expect(one(list, "no-emoji")).toMatchObject({ enabled: false, off: "switch" });
    const own = one(list, "use-pnpm");
    expect(own.file?.hash).toBe(sha256Hex(own.file?.text ?? ""));
    expect(one(list, "commit-messages", "agents").file).toBeUndefined();
    expect(one(list, "stacked-prs", "omp-plugins").plugin).toBe("omp-git-tools");
    expect(one(list, "stacked-prs", "omp-plugins").file).toBeUndefined();
    const builtin = list.rules.filter((r) => r.provider === "builtin-defaults");
    expect(builtin.map((r) => r.name).sort()).toEqual(["go-ioutil", "go-range-int", "rs-lazylock", "ts-bare-catch", "ts-no-any"]);
    expect(builtin.find((r) => r.name === "go-range-int")).toMatchObject({ applies: "trigger", astCondition: ["for $I := 0; $I < $N; $I++ { $$$BODY }"] });
    expect(list.contextFiles.map((c) => c.path)).toEqual([`${HOME}/.omp/agent/AGENTS.md`]);
  });

  test("a project adds its own rules: its testing hides the global one, a file saying enabled: false is listed as off", async () => {
    const list = await rig().call<RuleList>("rules.list", { cwd: `${REPO}/` });
    expect([list.cwd, list.projectDir]).toEqual([REPO, `${REPO}/.omp/rules`]);
    const testing = byName(list, "testing");
    expect(testing.map((r) => [r.level, r.shadowedBy])).toEqual([
      ["project", undefined],
      ["user", `${REPO}/.omp/rules/testing.md`],
    ]);
    // omp's shorthand: a file glob as the condition watches edits and writes of those files.
    expect(one(list, "no-edit-generated")).toMatchObject({ applies: "trigger", condition: [".*"], scope: ["tool:edit(src/core/gen/**)", "tool:write(src/core/gen/**)"] });
    expect(one(list, "old-release-flow")).toMatchObject({ enabled: false, off: "file", level: "project" });
    expect(list.rules.at(-1)?.name).toBe("old-release-flow");
    expect(list.contextFiles.map((c) => c.level)).toEqual(["user", "project", "project"]);
    await expect(rig().call("rules.list", { cwd: "code/teleflock" })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("creating: omp's check refuses what it would misread, a taken name, a name omp wouldn't give; warns about one no session sees", async () => {
    const r = rig();
    const text = '---\ndescription: "Prefer early returns"\n---\n\nReturn early instead of nesting.\n';
    const made = await r.call<RulesChanged>("rules.save", { at: "user", name: "early-returns", text });
    expect(made.changes).toEqual(["Created early-returns"]);
    expect(made.reload).toEqual(EVERY);
    expect(made.note).toContain("/refresh");
    expect(one(made.list, "early-returns")).toMatchObject({ applies: "onRequest", file: { at: "user", text, hash: sha256Hex(text) } });
    await expect(r.call("rules.save", { at: "user", name: "early-returns", text })).rejects.toMatchObject({ code: "already_exists" });
    await expect(r.call("rules.save", { at: "user", name: "RULES", text })).rejects.toMatchObject({ code: "invalid_params", message: "name: RULES is omp's RULES.md" });
    await expect(r.call("rules.save", { at: "user", name: "x", text: "---\ndescription: 42\n---\n\nBody" })).rejects.toMatchObject({ message: "description: text expected" });
    await expect(r.call("rules.save", { at: "user", name: "x", text: "---\nalwaysApply: true\n---\n" })).rejects.toMatchObject({ message: expect.stringContaining("has no text") });
    await expect(r.call("rules.save", { at: "user", name: "x", text: '---\ncondition: "(unclosed"\n---\n\nBody' })).rejects.toMatchObject({ message: expect.stringContaining("condition “(unclosed”: ") });
    await expect(r.call("rules.save", { at: "project", name: "x", text })).rejects.toMatchObject({ message: "cwd: a project rule needs the project's folder" });
    const never = await r.call<RulesChanged>("rules.save", { at: "user", name: "lonely", text: "Just text.\n" });
    expect(never.warnings).toEqual(["No session will see it: give it a description, make it always apply, or add a trigger."]);
    expect(one(never.list, "lonely").applies).toBe("never");
  });

  test("a project's change reaches the sessions in its folder; a list of another folder answers it", async () => {
    const r = rig();
    const made = await r.call<RulesChanged>("rules.save", { at: "project", cwd: REPO, name: "migrations", text: "---\nalwaysApply: true\n---\n\nNever edit an applied migration.\n" });
    expect(made.reload).toEqual(IN_REPO);
    expect(one(made.list, "migrations")).toMatchObject({ level: "project", path: `${REPO}/.omp/rules/migrations.md` });
    expect(byName(await r.call<RuleList>("rules.list"), "migrations")).toEqual([]);
  });

  test("editing names the hash it was read with: a stale one is a conflict, a rename keeps the text under the new name", async () => {
    const r = rig();
    const pnpm = one(await r.call<RuleList>("rules.list"), "use-pnpm");
    const hash = pnpm.file?.hash as string;
    const edited = `${pnpm.file?.text}\nAlso for one-off scripts.\n`;
    await expect(r.call("rules.save", { at: "user", name: "use-pnpm", text: edited, expectedHash: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
    const saved = await r.call<RulesChanged>("rules.save", { at: "user", name: "use-pnpm", text: edited, expectedHash: hash });
    expect(saved.changes).toEqual(["Saved use-pnpm"]);
    const now = one(saved.list, "use-pnpm").file?.hash as string;
    const renamed = await r.call<RulesChanged>("rules.save", { at: "user", name: "pnpm-only", from: "use-pnpm", text: edited, expectedHash: now });
    expect(renamed.changes).toEqual(["Renamed use-pnpm to pnpm-only"]);
    expect(byName(renamed.list, "use-pnpm")).toEqual([]);
    expect(one(renamed.list, "pnpm-only")).toMatchObject({ path: `${HOME}/.omp/agent/rules/pnpm-only.md`, file: { text: edited } });
    await expect(r.call("rules.save", { at: "user", name: "pnpm-only", text: edited, expectedHash: hash })).rejects.toMatchObject({ code: "conflict" });
    await expect(r.call("rules.save", { at: "user", name: "use-pnpm", text: edited, expectedHash: hash })).rejects.toMatchObject({ code: "not_found" });
  });

  test("another device saved api-errors after it was listed: the first change is a conflict, the list then has theirs", async () => {
    const r = rig();
    const listed = one(await r.call<RuleList>("rules.list"), "api-errors");
    const mine = `${listed.file?.text}- Mine.\n`;
    await expect(r.call("rules.save", { at: "user", name: "api-errors", text: mine, expectedHash: listed.file?.hash })).rejects.toMatchObject({ code: "conflict" });
    const theirs = one(await r.call<RuleList>("rules.list"), "api-errors");
    expect(theirs.file?.text).toContain("Every 5xx is logged");
    const over = await r.call<RulesChanged>("rules.save", { at: "user", name: "api-errors", text: mine, expectedHash: theirs.file?.hash });
    expect(one(over.list, "api-errors").file?.text).toBe(mine);
  });

  test("deleting names the hash too", async () => {
    const r = rig();
    const rule = one(await r.call<RuleList>("rules.list", { cwd: REPO }), "no-edit-generated");
    await expect(r.call("rules.remove", { at: "project", cwd: REPO, name: rule.name, expectedHash: "f".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
    const gone = await r.call<RulesChanged>("rules.remove", { at: "project", cwd: REPO, name: rule.name, expectedHash: rule.file?.hash });
    expect([gone.changes, gone.reload]).toEqual([["Deleted no-edit-generated"], IN_REPO]);
    expect(byName(gone.list, "no-edit-generated")).toEqual([]);
  });

  test("a switch turns every rule of the name off and on, reloading nothing: omp applies it itself", async () => {
    const r = rig();
    const off = await r.call<RulesChanged>("rules.setEnabled", { name: "testing", enabled: false, cwd: REPO });
    expect(byName(off.list, "testing").map((x) => [x.level, x.enabled, x.off])).toEqual([
      ["project", false, "switch"],
      ["user", false, "switch"],
    ]);
    expect([off.reload, off.note]).toEqual([NONE, "omp applies rule switches to running sessions by itself (it watches its config file)."]);
    const on = await r.call<RulesChanged>("rules.setEnabled", { name: "no-emoji", enabled: true });
    expect(one(on.list, "no-emoji")).toMatchObject({ enabled: true });
    expect(one(on.list, "no-emoji").off).toBeUndefined();
  });

  test("the built-in rules switch together and reach every running session", async () => {
    const changed = await rig().call<RulesChanged>("rules.setBuiltin", { enabled: false });
    expect(changed.reload).toEqual(EVERY);
    expect(changed.list.builtinRules).toBe(false);
    expect(changed.list.rules.filter((x) => x.provider === "builtin-defaults").every((x) => x.off === "builtin" && !x.enabled)).toBe(true);
  });

  test("knobs: a fresh host has omp's own rules only, a failing list, trigger rules off; an older tf-hostd knows no rules", async () => {
    const empty = await rig("empty").call<RuleList>("rules.list", { cwd: REPO });
    expect(new Set(empty.rules.map((x) => x.provider))).toEqual(new Set(["builtin-defaults"]));
    expect(empty.contextFiles).toEqual([]);
    await expect(rig("error").call("rules.list")).rejects.toMatchObject({ code: "omp_error" });
    const off = await rig("ttsr-off").call<RuleList>("rules.list");
    expect(off.ttsrEnabled).toBe(false);
    // A trigger that can't fire is listed by its description.
    expect(one(off, "no-force-push").applies).toBe("onRequest");
    expect(() => rig(null, false).rules.call("rules.list", {})).toThrow(expect.objectContaining({ code: "unknown_method" }));
  });
});

describe("/omfg in a demo session", () => {
  test("the model's rule: a pattern for what the complaint quotes, else a question; in omfg's file", () => {
    const quoted = forgeRule("Stop running `npm install` here, this repo uses pnpm!");
    expect(quoted.name).toBe("stop-running-npm-install");
    expect(quoted.text.startsWith("---\nname: stop-running-npm-install\ndescription: ")).toBe(true);
    expect(quoted.text).toContain('condition: "npm install"');
    expect(forgeRule("you keep claiming the tests pass without running them").text).toContain("question:");
  });

  test("omp shows the rule in its question of where to save it, then saves it there", () => {
    const saved: string[] = [];
    const steps = omfgSteps("Never use `as any`", { project: REPO, home: HOME, save: (at, name) => (saved.push(`${at}:${name}`), `${REPO}/.omp/rules/${name}.md`) });
    const ask = steps.find((s) => s.t === "ui");
    if (ask?.t !== "ui") throw new Error("no question");
    expect(ask.ui.options.map((o) => o.label)).toEqual(["This project (.omp/rules)", "Global — all projects (~/.omp/agent/rules)"]);
    expect(ask.ui.context).toContain("condition:");
    const then = ask.then({ choices: ["project"], cancel: false, chat: false }, []);
    expect(saved).toEqual(["project:never-use-as-any"]);
    expect(then).toEqual([{ t: "mode", text: "Saved TTSR rule to ~/code/teleflock/.omp/rules/never-use-as-any.md" }]);
  });

  test("agent.slash /omfg asks where to save the rule, and the Rules page lists it", async () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    let state: CoreState = initialCoreState("demo");
    engine.subscribe((e) => {
      state = reduceEvents(state, [e as CoreEvent]).state;
    });
    clock.advance(2000);
    const idle = Object.values(state.agents).find((a) => a.hostId === "forge" && a.kind === "omp" && !a.parked && a.omp?.link === "live" && a.state !== "working" && a.state !== "blocked");
    if (!idle) throw new Error("no idle omp agent on forge");
    const sent = engine.callHost("forge", "agent.slash", { agentId: idle.id, command: "/omfg you keep committing straight to main" });
    clock.advance(400);
    await sent;
    clock.advance(4000);
    const needs = state.agents[agentKey("forge", idle.id)]?.needs;
    expect(needs).toMatchObject({ title: "Save TTSR rule where?" });
    const answered = engine.callHost("forge", "agent.answer", { agentId: idle.id, requestId: needs?.requestId, answer: { choices: ["global"], cancel: false, chat: false } });
    clock.advance(400);
    await answered;
    const listed = engine.callHost("forge", "rules.list", {});
    clock.advance(2000);
    const list = (await listed) as RuleList;
    expect(one(list, "committing-straight-to-main")).toMatchObject({ applies: "trigger", question: expect.stringContaining("committing straight to main"), file: { at: "user" } });
  });
});
