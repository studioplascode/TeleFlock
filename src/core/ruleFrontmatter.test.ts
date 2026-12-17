import { describe, expect, test } from "bun:test";
import { conditionProblem, NO_FIELDS, parseRule, type RuleDoc, type RuleFields, ruleNameError, scopeProblem, slugRuleName, writeRule } from "./ruleFrontmatter";

function doc(text: string): RuleDoc {
  const r = parseRule(text);
  if (!r.ok) throw new Error(`not parsed: ${r.why}`);
  return r.doc;
}

function why(text: string): string {
  const r = parseRule(text);
  if (r.ok) throw new Error("parsed, but the form would lose something");
  return r.why;
}

/** What /omfg writes (omp's `assembleRuleMarkdown`). */
const OMFG = `---
name: no-force-push
description: "Never force-push a shared branch"
condition: ["git push (?:-f|--force)(?!-with-lease)", "push --force"]
scope: "tool:bash"
---

Use \`git push --force-with-lease\` on your own branch, and ask before rewriting a shared one.`;

/** omp's built-in rs-lazylock: a block list and a comma-separated scope. */
const LAZYLOCK = `---
description: Prefer std::sync::LazyLock over OnceLock and once_cell
condition:
  - "once_cell::"
  - "OnceLock::new"
scope: "tool:edit(*.rs), tool:write(*.rs)"
interruptMode: never
---

Prefer \`std::sync::LazyLock\`.
`;

describe("reading a rule file", () => {
  test("reads omfg's file and writes it back byte for byte when nothing changed", () => {
    const d = doc(OMFG);
    expect(d.fields).toEqual({
      ...NO_FIELDS,
      description: "Never force-push a shared branch",
      condition: ["git push (?:-f|--force)(?!-with-lease)", "push --force"],
      scope: ["tool:bash"],
    });
    expect(d.body.startsWith("Use `git push")).toBe(true);
    expect(writeRule(d, d.fields, d.body)).toBe(OMFG);
  });

  test("reads omp's built-in spellings: block lists, single quotes, comma-separated scopes, ast-grep patterns", () => {
    const d = doc(LAZYLOCK);
    expect(d.fields.condition).toEqual(["once_cell::", "OnceLock::new"]);
    expect(d.fields.scope).toEqual(["tool:edit(*.rs)", "tool:write(*.rs)"]);
    expect(d.fields.interruptMode).toBe("never");
    expect(doc(`---\ncondition: '"io/ioutil"'\nscope: "tool:edit(*.go)"\n---\nx`).fields.condition).toEqual(['"io/ioutil"']);
    const ast = doc(`---\nastCondition:\n  - "for $I := 0; $I < $N; $I++ { $$$BODY }"\nscope: "tool:edit(*.go)"\n---\nx`);
    expect(ast.fields.astCondition).toEqual(["for $I := 0; $I < $N; $I++ { $$$BODY }"]);
    // A scope token's own commas (`{ts,tsx}`) stay in it, as omp splits them.
    expect(doc(`---\nscope: tool:edit(*.{ts,tsx}), text\n---\nx`).fields.scope).toEqual(["tool:edit(*.{ts,tsx})", "text"]);
  });

  test("reads YAML's escapes, folded and literal blocks and plain text over several lines", () => {
    expect(doc(`---\ncondition: "\\\\beval\\\\s*\\\\("\n---\nx`).fields.condition).toEqual(["\\beval\\s*\\("]);
    expect(doc(`---\ndescription: "caf\\u00e9 \\"quoted\\""\n---\nx`).fields.description).toBe('café "quoted"');
    expect(doc(`---\ndescription: 'it''s'\n---\nx`).fields.description).toBe("it's");
    expect(doc(`---\ndescription: >-\n  one\n  two\n\n  three\n---\nx`).fields.description).toBe("one two\nthree");
    expect(doc(`---\nquestion: |\n  line one\n  line two\n---\nx`).fields.question).toBe("line one\nline two\n");
    expect(doc(`---\ndescription: a long\n  description\n---\nx`).fields.description).toBe("a long description");
    expect(doc(`---\nalways-apply: true\nglobs: []\n---\nx`).fields).toMatchObject({ alwaysApply: true, globs: [] });
    expect(doc(`---\nenabled: false\n---\nx`).fields.enabled).toBe(false);
  });

  test("a file without frontmatter is all body", () => {
    const d = doc("Use pnpm, never npm.\n");
    expect([d.fenced, d.body, d.fields]).toEqual([false, "Use pnpm, never npm.\n", NO_FIELDS]);
  });

  test("anything the form would lose opens the raw file instead, saying why", () => {
    expect(why(`---\ndescription: x # why\n---\nb`)).toBe("It has YAML comments");
    expect(why(`---\n# a note\ndescription: x\n---\nb`)).toBe("It has YAML comments");
    expect(why(`---\ndescription: &d x\n---\nb`)).toBe("It uses YAML anchors, tags or nested values");
    expect(why(`---\nglobs:\n  a: b\n---\nb`)).toBe("A field has a nested value");
    expect(why(`---\ndescription: 42\n---\nb`)).toBe("description: omp reads only text there");
    expect(why(`---\nalwaysApply: "yes"\n---\nb`)).toBe("alwaysApply: omp reads only true or false there");
    expect(why(`---\nalwaysApply: true\nalways-apply: false\n---\nb`)).toBe("The key always-apply is there twice");
    expect(why(`---\nttsr_trigger: foo\n---\nb`)).toBe("It uses omp's older ttsr_trigger key");
    expect(why(`---\ndescription: x\nbody without a closing line`)).toBe("Its frontmatter has no closing ---");
    expect(why(`---\ndescription: "open\n  more"\n---\nb`)).toBe("A quoted string or [list] goes on over several lines");
  });

  test("keys the form doesn't know keep their lines, nested values and all", () => {
    const text = `---\nname: my-rule\nmeta:\n  owner: team\n  tags: [a, b]\ndescription: "x"\n---\n\nbody\n`;
    const d = doc(text);
    expect(writeRule(d, { ...d.fields, description: "y" }, d.body)).toBe(`---\nname: my-rule\nmeta:\n  owner: team\n  tags: [a, b]\ndescription: "y"\n---\n\nbody\n`);
  });
});

describe("writing a rule file", () => {
  test("a form edit rewrites only what changed, in omfg's style, and keeps omfg's name line", () => {
    const d = doc(OMFG);
    const fields: RuleFields = { ...d.fields, description: "Never force-push", scope: ["tool:bash", "text"] };
    expect(writeRule(d, fields, d.body)).toBe(`---
name: no-force-push
description: "Never force-push"
condition: ["git push (?:-f|--force)(?!-with-lease)", "push --force"]
scope: ["tool:bash", "text"]
---

Use \`git push --force-with-lease\` on your own branch, and ask before rewriting a shared one.`);
  });

  test("a renamed or copied omfg rule's name line follows the file's new name; one that named another file stays", () => {
    const d = doc(OMFG);
    expect(writeRule(d, d.fields, d.body, { from: "no-force-push", to: "no-force-push-copy" })).toBe(OMFG.replace("name: no-force-push", "name: no-force-push-copy"));
    expect(writeRule(d, d.fields, d.body, { from: "other", to: "no-force" })).toBe(OMFG);
  });

  test("an unchanged block list keeps its lines; a new field goes after the others; a cleared one goes", () => {
    const d = doc(LAZYLOCK);
    const text = writeRule(d, { ...d.fields, interruptMode: "", globs: ["src/**/*.rs"] }, "Use LazyLock.\n");
    expect(text).toBe(`---
description: Prefer std::sync::LazyLock over OnceLock and once_cell
condition:
  - "once_cell::"
  - "OnceLock::new"
scope: "tool:edit(*.rs), tool:write(*.rs)"
globs: "src/**/*.rs"
---

Use LazyLock.
`);
    // What it wrote reads back as the same fields.
    expect(doc(text).fields).toEqual({ ...d.fields, interruptMode: "", globs: ["src/**/*.rs"] });
  });

  test("a changed kebab-case key keeps its spelling; CRLF line ends and a BOM stay", () => {
    const d = doc("\uFEFF---\r\nalways-apply: false\r\n---\r\n\r\nBody\r\n");
    expect(writeRule(d, { ...d.fields, alwaysApply: true }, d.body)).toBe("\uFEFF---\r\nalways-apply: true\r\n---\r\n\r\nBody\r\n");
  });

  test("a new file is laid out like omfg's: fields in its order, a blank line, the body", () => {
    const fields: RuleFields = { ...NO_FIELDS, scope: ["text"], condition: ["(?i)tests? pass"], description: 'Say "ran" only after running', question: "Does it claim tests pass?" };
    expect(writeRule(null, fields, "Run the tests first.")).toBe(`---
description: "Say \\"ran\\" only after running"
condition: "(?i)tests? pass"
question: "Does it claim tests pass?"
scope: "text"
---

Run the tests first.
`);
    expect(doc(writeRule(null, fields, "Run the tests first.")).fields).toEqual(fields);
  });

  test("fields added to a plain file get a frontmatter; a file left without fields loses it", () => {
    const plain = doc("Use pnpm.\n");
    expect(writeRule(plain, { ...plain.fields, alwaysApply: true }, plain.body)).toBe("---\nalwaysApply: true\n---\n\nUse pnpm.\n");
    const fenced = doc("---\ndescription: x\n---\n\nUse pnpm.\n");
    expect(writeRule(fenced, { ...fenced.fields, description: "" }, fenced.body)).toBe("Use pnpm.\n");
  });
});

describe("rule names", () => {
  test("a new name is what tf-hostd takes: omp's own kind of name, portable, not RULES", () => {
    for (const ok of ["use-pnpm", "my.rule_2", "_x", "A1"]) expect(ruleNameError(ok)).toBeNull();
    expect(ruleNameError("")).toBe("Give it a name");
    expect(ruleNameError("-x")).toBe("Start it with a letter, a digit or _");
    expect(ruleNameError("no spaces")).toBe("Letters, digits, -, _ and . only");
    expect(ruleNameError("x.")).toBe("Don't end it with a dot");
    expect(ruleNameError("x.MD")).toBe("Leave out .md: omp names a rule after its file");
    expect(ruleNameError("RULES")).toBe("RULES is omp's RULES.md");
    expect(ruleNameError("com1.rules")).toBe("Windows reserves “com1.rules”");
    expect(ruleNameError("constructor")).toBeNull();
    expect(ruleNameError("a".repeat(81))).toBe("At most 80 characters");
  });

  test("the suggestion is omp's own slug", () => {
    expect(slugRuleName("Don't use `any`!")).toBe("dont-use-any");
    expect(slugRuleName("  Use pnpm, never npm  ")).toBe("use-pnpm-never-npm");
    expect(ruleNameError(slugRuleName(`${"x".repeat(79)} y`))).toBeNull();
  });
});

describe("triggers", () => {
  test("a condition is checked as omp compiles it: a leading (?i) is a flag, a file glob is omp's shorthand", () => {
    expect(conditionProblem("(?i)tests? (pass|succeed)")).toBeNull();
    expect(conditionProblem("(?ms)^#")).toBeNull();
    expect(conditionProblem("*.rs")).toBeNull();
    expect(conditionProblem("src/**/*.ts")).toBeNull();
    expect(conditionProblem("(unclosed")).not.toBeNull();
    // Only i, m and s become flags: anything else stays in the pattern, which JavaScript refuses.
    expect(conditionProblem("(?x)a b")).not.toBeNull();
  });

  test("scope tokens omp reads, and the ones it would skip", () => {
    for (const ok of ["text", "thinking", "tool", "tool:bash", "tool:edit(*.ts)", "edit(src/**)"]) expect(scopeProblem(ok)).toBeNull();
    expect(scopeProblem("tool edit")).not.toBeNull();
  });
});
