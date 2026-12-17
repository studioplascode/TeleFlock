import { describe, expect, test } from "bun:test";
import type { RuleInfo, RuleList } from "@/core/gen";
import { NO_FIELDS, parseRule, type RuleFields } from "@/core/ruleFrontmatter";
import { fieldsForMode, groupRules, modeOf, OMFG_MAX, omfgCommand, ruleText, shareRuleList, sourceOf, streamsLabel, whenOf } from "./model";

function rule(name: string, extra: Partial<RuleInfo> = {}): RuleInfo {
  return {
    name,
    applies: "always",
    alwaysApply: true,
    globs: [],
    condition: [],
    astCondition: [],
    scope: [],
    agents: [],
    provider: "native",
    providerName: "OMP",
    level: "user",
    path: `/home/u/.omp/agent/rules/${name}.md`,
    enabled: true,
    body: "Body.",
    ...extra,
  };
}

describe("the page's groups", () => {
  test("this project's and the user's own rules, every other source, then omp's built-in ones; each by name", () => {
    const g = groupRules([
      rule("zeta"),
      rule("ts-no-any", { provider: "builtin-defaults", path: "builtin-defaults:ts-no-any.md" }),
      rule("Alpha"),
      rule("testing", { level: "project", path: "/w/p/.omp/rules/testing.md" }),
      rule("stacked", { provider: "omp-plugins", plugin: "omp-git-tools", path: "/x/rules/stacked.md" }),
      rule("commits", { provider: "agents", path: "/home/u/.agents/rules/commits.md" }),
    ]);
    expect([g.project, g.global, g.other, g.builtin].map((l) => l.map((r) => r.name))).toEqual([["testing"], ["Alpha", "zeta"], ["commits", "stacked"], ["ts-no-any"]]);
  });

  test("an answer that changed one rule keeps the other rules' objects", () => {
    const a = rule("a");
    const b = rule("b");
    const list = (rules: RuleInfo[]): RuleList => ({ rules, userDir: "/r", ttsrEnabled: true, builtinRules: true, contextFiles: [], warnings: [] });
    const prev = list([a, b]);
    const next = shareRuleList(prev, list([{ ...a }, { ...b, body: "New." }]));
    expect(next.rules[0]).toBe(a);
    expect(next.rules[1]).not.toBe(b);
    expect(shareRuleList(prev, list([{ ...a }, { ...b }])).rules).toBe(prev.rules);
  });
});

describe("how a rule applies, as its row says it", () => {
  test("a trigger names its pattern and the streams it watches", () => {
    const lazy = rule("rs-lazylock", { applies: "trigger", alwaysApply: false, condition: ["once_cell::", "OnceLock::new"], scope: ["tool:edit(*.rs)", "tool:write(*.rs)"] });
    expect(whenOf(lazy)).toMatchObject({ label: "Trigger", detail: "/once_cell::/ +1 · edit/write *.rs" });
    const judged = rule("claims", { applies: "trigger", condition: ["(?i)tests? pass"], question: "Does the reply claim tests pass without running them?", scope: ["text"] });
    expect(whenOf(judged).detail).toBe("judge: “Does the reply claim tests pass without run…” · prose");
    const ast = rule("go-range-int", { applies: "trigger", astCondition: ["for $I := 0; $I < $N; $I++ { $$$BODY }"], scope: ["tool:edit(*.go)"] });
    expect(whenOf(ast).detail).toBe("ast-grep for $I := 0; $I < $N; $I++ { … · edit *.go");
    expect(streamsLabel([])).toBe("prose and tool calls");
    expect(streamsLabel(["text", "thinking", "tool:bash"])).toBe("prose, thinking, bash");
  });

  test("a listed rule shows its globs; one no session sees says so", () => {
    expect(whenOf(rule("api", { applies: "onRequest", alwaysApply: false, description: "x", globs: ["src/api/**", "*.sql"] }))).toMatchObject({ label: "On request", detail: "src/api/**, *.sql" });
    expect(whenOf(rule("x", { applies: "never", alwaysApply: false })).label).toBe("Never applies");
  });

  test("a rule TeleFlock can't change names where to change it", () => {
    expect(sourceOf(rule("s", { provider: "omp-plugins", providerName: "OMP Extension Packages", plugin: "omp-git-tools" }))?.label).toBe("omp-git-tools");
    expect(sourceOf(rule("c", { provider: "agents", providerName: "Agent Dirs (.agent/.agents)" }))?.label).toBe(".agents");
    expect(sourceOf(rule("RULES"))?.label).toBe("RULES.md");
    expect(sourceOf(rule("mine", { file: { at: "user", text: "x", hash: "h" } }))).toBeNull();
  });
});

describe("triggers in the editor", () => {
  test("switching what a rule does drops what would make omp apply it another way", () => {
    const trigger: RuleFields = { ...NO_FIELDS, description: "d", condition: ["a", " a ", ""], scope: ["text"], interruptMode: "never" };
    expect(modeOf(trigger)).toBe("trigger");
    expect(fieldsForMode("trigger", trigger, "trigger")).toEqual({ ...trigger, condition: ["a"] });
    expect(fieldsForMode("always", trigger, "trigger")).toEqual({ ...NO_FIELDS, description: "d", alwaysApply: true });
    expect(fieldsForMode("onRequest", { ...trigger, alwaysApply: true }, "trigger")).toEqual({ ...NO_FIELDS, description: "d" });
    // The mode the file had: odd leftovers stay, as the file has them.
    const odd: RuleFields = { ...NO_FIELDS, alwaysApply: true, scope: ["text"] };
    expect(fieldsForMode("always", odd, modeOf(odd))).toEqual(odd);
  });
});

describe("copies and /omfg", () => {
  test("a copy starts from the file as written, or from what omp read of one TeleFlock can't change", () => {
    expect(ruleText(rule("mine", { file: { at: "user", text: "---\nname: mine\n---\nx", hash: "h" } }))).toBe("---\nname: mine\n---\nx");
    const builtin = rule("go-ioutil", { provider: "builtin-defaults", applies: "trigger", alwaysApply: false, description: "Use io and os", condition: ['"io/ioutil"'], scope: ["tool:edit(*.go)", "tool:write(*.go)"], interruptMode: "never", body: "`io/ioutil` is deprecated." });
    const text = ruleText(builtin);
    const parsed = parseRule(text);
    expect(parsed.ok && parsed.doc.fields).toEqual({ ...NO_FIELDS, description: "Use io and os", condition: ['"io/ioutil"'], scope: ["tool:edit(*.go)", "tool:write(*.go)"], interruptMode: "never" });
    expect(parsed.ok && parsed.doc.body).toBe("`io/ioutil` is deprecated.\n");
  });

  test("/omfg gets the complaint on one line, clipped", () => {
    expect(omfgCommand("  stop\n\nusing  npm\t")).toBe("/omfg stop using npm");
    const long = omfgCommand("x".repeat(OMFG_MAX + 50));
    expect(long.length).toBe("/omfg ".length + OMFG_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});
