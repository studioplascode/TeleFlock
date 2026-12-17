/**
 * Demo `rules.*`: omp's rules on a demo host, with tf-hostd's semantics (`tf_proto::rules`,
 * architecture §3.43) and the files kept as text with their real SHA-256.
 *
 * - forge's omp: in its rules folder (`~/.omp/agent/rules`, "Global") a rule /omfg forged
 *   (`no-force-push`, a trigger with omfg's `name:` line), an always-on one (`use-pnpm`), one listed
 *   on request with globs (`api-errors`), one switched off (`no-emoji`) and `testing`; in
 *   `~/code/teleflock/.omp/rules` a trigger written with omp's file-glob shorthand
 *   (`no-edit-generated`), a `testing` that hides the global one there, and a file that says
 *   `enabled: false`; read-only: a `.agents/rules` rule, a plugin's rule and five rules built into
 *   omp; context files and omp's memory (off) and auto-learn (off).
 * - omp's reading of a file is the app's own frontmatter reader (`@/core/ruleFrontmatter`),
 *   standing in for omp's YAML; a save is checked the way tf-hostd's helper checks it (types,
 *   text, conditions that compile) and answers its warnings.
 * - `rules.list` takes ~1.5 s (a throwaway omp), a save ~3 s. Changes answer the new list and what
 *   the plugins reload (`/reload keep`) did to the host's live omp sessions (a project's change: those in its folder).
 * - Another device saved `api-errors` right after it was listed: the first change of it answers
 *   `conflict` (Load theirs shows that device's version; Overwrite goes through).
 * - `/omfg <complaint>` in a demo session (`omfgSteps`): a rule forged from the complaint, shown in
 *   omp's question of where to save it, saved there.
 *
 * Knobs (the page's URL): `?demo&rules=empty` (no rules of the user's: a fresh host, omp's built-in
 * ones only), `rules=error` (the list fails), `rules=ttsr-off` (omp's `ttsr.enabled` is off).
 */
import { conditionProblem, isFileGlob, NO_FIELDS, parseRule, type ParseResult, type RuleFields, ruleNameError, scopeProblem, slugRuleName } from "@/core/ruleFrontmatter";
import { apiError } from "../errors";
import type { Agent, InstallScope, McpReload, RuleApplies, RuleContextFile, RuleInfo, RuleList, RuleOff, RulesChanged } from "../gen";
import type { DemoClock } from "./clock";
import { opt, type Step } from "./scripts";

export interface RulesHostEnv {
  /** false: the host's tf-hostd predates rules (every method answers `unknown_method`). */
  supported: boolean;
  clock: DemoClock;
  home: string;
  /** The host's agents: live omp ones are the sessions the plugins reload reaches. */
  agents(): Agent[];
  ompVersion(): string | undefined;
  /** Demo knob (`?demo&rules=…`); read from the page URL when absent. */
  knob?: "empty" | "error" | "ttsr-off" | null;
  /** Whether a folder exists on the host (absent: every one does). */
  folderExists?(path: string): boolean;
}

const MS = { list: 1500, save: 3000, remove: 1200, switch: 800, builtin: 1400 };
const MAX_TEXT = 256 * 1024;
const FILE_NOTE =
  "Running sessions use changed trigger rules at once; other rules reach a session's prompt when omp next rebuilds it (it keeps the prompt cache until then), or at once with /refresh.";
const SWITCH_NOTE = "omp applies rule switches to running sessions by itself (it watches its config file).";
const INTERRUPT_MODES = ["never", "prose-only", "tool-only", "always"];
const REPEAT_MODES = ["once", "after-gap", "always"];

// ---------------------------------------------------------------- SHA-256

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of the text's UTF-8 bytes, lowercase hex (tf-hostd's `RuleFile.hash`), with no Web Crypto (an insecure origin has none). */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const size = (((bytes.length + 9 + 63) >> 6) << 6) >>> 0;
  const buf = new Uint8Array(size);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  const bits = bytes.length * 8;
  view.setUint32(size - 8, Math.floor(bits / 2 ** 32));
  view.setUint32(size - 4, bits >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const ror = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < size; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      w[i] = w[i - 16]! + (ror(a, 7) ^ ror(a, 18) ^ (a >>> 3)) + w[i - 7]! + (ror(b, 17) ^ ror(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, k] = h as unknown as number[];
    for (let i = 0; i < 64; i++) {
      const t1 = (k! + (ror(e!, 6) ^ ror(e!, 11) ^ ror(e!, 25)) + ((e! & f!) ^ (~e! & g!)) + K[i]! + w[i]!) | 0;
      const t2 = ((ror(a!, 2) ^ ror(a!, 13) ^ ror(a!, 22)) + ((a! & b!) ^ (a! & c!) ^ (b! & c!))) | 0;
      k = g;
      g = f;
      f = e;
      e = (d! + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0]! += a!;
    h[1]! += b!;
    h[2]! += c!;
    h[3]! += d!;
    h[4]! += e!;
    h[5]! += f!;
    h[6]! += g!;
    h[7]! += k!;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

// ---------------------------------------------------------------- files

/** omfg's layout of a rule file (omp's `assembleRuleMarkdown`). */
function omfgFile(r: { name: string; description: string; condition?: string[]; question?: string; scope: string[]; body: string }): string {
  const list = (v: string[]) => (v.length === 1 ? JSON.stringify(v[0]) : `[${v.map((x) => JSON.stringify(x)).join(", ")}]`);
  const lines = ["---", `name: ${r.name}`, `description: ${JSON.stringify(r.description)}`];
  if (r.condition) lines.push(`condition: ${list(r.condition)}`);
  if (r.question) lines.push(`question: ${JSON.stringify(r.question)}`);
  lines.push(`scope: ${list(r.scope)}`, "---", "", r.body.trim());
  return lines.join("\n");
}

const NO_FORCE_PUSH = omfgFile({
  name: "no-force-push",
  description: "Never force-push a shared branch: use --force-with-lease on your own branch, or ask first",
  condition: ["git push\\b[^\\n]*\\s(?:-f|--force)(?=\\s|$)"],
  scope: ["tool:bash"],
  body: "Never run `git push --force` (or `-f`) on a branch someone else may have pulled: it throws their commits away.\n\n- On your own feature branch, use `git push --force-with-lease`: it refuses when the remote moved.\n- On `main` or a shared branch, don't rewrite history at all: ask first.",
});

const USE_PNPM = `---
description: This machine uses pnpm for every JavaScript project
alwaysApply: true
---

Use \`pnpm\` for installs and scripts: \`pnpm install\`, \`pnpm run <script>\`, \`pnpm dlx\` instead of \`npx\`.
Never run \`npm\` or \`yarn\`: they write the wrong lockfile.
`;

const API_ERRORS = `---
description: "How HTTP handlers report errors: problem+json, stable codes, no stack traces"
globs: ["src/api/**", "crates/*/src/http/**"]
---

## Errors from handlers

- Answer \`application/problem+json\` with \`type\`, \`title\`, \`status\` and a stable \`code\` clients can switch on.
- Never put a stack trace or an internal path in a response: log it with the request id instead.
- 4xx for what the caller can fix, 5xx for the rest; a validation error names the field.
`;

/** What another device made of `api-errors` right after the page listed it. */
const API_ERRORS_THEIRS = API_ERRORS.replace("- 4xx for", "- Every 5xx is logged with the request id and the route.\n- 4xx for");

const NO_EMOJI = `---
description: No emoji in commits, code, comments or docs
alwaysApply: true
---

Write plain text: no emoji in commit messages, code, comments, docs or pull request descriptions.
`;

const TESTING_GLOBAL = `---
description: Run the tests you touched before you say they pass
---

Before you report that something works, run the tests that cover what you changed and read their output.
Say which ones you ran. If you couldn't run them, say so instead of guessing.
`;

const NO_EDIT_GENERATED = `---
description: "Never edit generated wire types in src/core/gen: change crates/tf-proto and regenerate"
condition: "src/core/gen/**"
interruptMode: always
---

\`src/core/gen\` is generated from \`crates/tf-proto\` by ts-rs: an edit there is lost on the next build.

Change the Rust type in \`crates/tf-proto/src\`, then run \`cargo test -p tf-proto export_bindings\` to regenerate.
`;

const TESTING_PROJECT = `---
description: How tests run in this repository
alwaysApply: true
---

Run only what covers your change: \`bun test <files>\` for the app, \`cargo test -p <crate> <filter>\` for Rust.
Never run the whole suite or \`cargo test\` without \`-p\`: other agents share this checkout and its target dir.
`;

const OLD_RELEASE_FLOW = `---
description: The release steps before 0.9 (kept for reference)
alwaysApply: true
enabled: false
---

1. Bump the version in \`package.json\` and \`Cargo.toml\` by hand.
2. Tag \`vX.Y.Z\` and push the tag; CI builds the installers.
`;

const COMMIT_MESSAGES = `---
description: "Commit messages: an imperative subject under 72 characters, a body that says why"
---

- Subject: imperative mood ("Add", "Fix"), no trailing period, under 72 characters.
- Body: why the change was needed and what it affects; wrap at 72.
- Reference the issue as \`Fixes #123\` on its own line.
`;

const STACKED_PRS = `---
description: "Stacked pull requests with omp-git-tools: /stack keeps the branches rebased"
globs: ["**/.git/**"]
---

When a change is too big for one pull request, split it into a stack: one branch per step, each based on the one before.
Run \`/stack sync\` after the bottom branch merges: omp-git-tools rebases the rest and updates their pull requests.
`;

// The rules omp 19.7 ships (src/discovery/builtin-rules, MIT): five of its 26.
const BUILTIN: Record<string, string> = {
  "go-ioutil": "---\ndescription: \"Use io and os instead of the deprecated io/ioutil package\"\ncondition: '\"io/ioutil\"'\nscope: \"tool:edit(*.go), tool:write(*.go)\"\ninterruptMode: never\n---\n\n`io/ioutil`: deprecated since Go 1.16. All functions moved to `io` or `os`; same behavior except `ReadDir`. New code: NEVER import `io/ioutil`.\n\n## Mapping\n\n|io/ioutil|Replacement|\n|---|---|\n|`ioutil.ReadAll`|`io.ReadAll`|\n|`ioutil.ReadFile`|`os.ReadFile`|\n|`ioutil.WriteFile`|`os.WriteFile`|\n|`ioutil.ReadDir`|`os.ReadDir`|\n|`ioutil.TempFile`|`os.CreateTemp`|\n|`ioutil.TempDir`|`os.MkdirTemp`|\n|`ioutil.NopCloser`|`io.NopCloser`|\n|`ioutil.Discard`|`io.Discard`|\n\n## Migration\n\n```go\n// Before\nimport \"io/ioutil\"\ndata, err := ioutil.ReadFile(path)\n_ = ioutil.WriteFile(out, data, 0o644)\n\n// After\nimport \"os\"\ndata, err := os.ReadFile(path)\n_ = os.WriteFile(out, data, 0o644)\n```\n\n`os.ReadDir`: returns `[]os.DirEntry`, not `[]os.FileInfo`; for old `FileInfo`, call `entry.Info()`. Other mappings: drop-in renames.\n",
  "go-range-int": "---\ndescription: \"Use for i := range n instead of the C-style for i := 0; i < n; i++ loop (Go 1.22)\"\ninterruptMode: never\nscope: \"tool:edit(*.go), tool:write(*.go)\"\nastCondition:\n  - \"for $I := 0; $I < $N; $I++ { $$$BODY }\"\n---\n\nGo 1.22: `for` ranges integers. For `i := 0; i < n; i++`, prefer `for i := range n`; if index unused, `for range n`.\n\n## Avoid\n\n```go\nfor i := 0; i < n; i++ {\n\tuse(i)\n}\n\nfor i := 0; i < len(s); i++ {\n\tuse(s[i])\n}\n```\n\n## Use\n\n```go\nfor i := range n {\n\tuse(i)\n}\n\n// Ranging the slice directly is usually clearer than indexing.\nfor i := range s {\n\tuse(s[i])\n}\n\n// Index unused → drop it entirely.\nfor range n {\n\ttick()\n}\n```\n\n## Exceptions\n\n- Keep explicit: non-zero start; step other than `++`; descending (`for i := n - 1; i >= 0; i--`).\n- Keep explicit if body reassigns loop variable or depends on `i` surviving past loop.\n- Requires Go 1.22+. If module `go` directive older, keep classic loop.\n",
  "rs-lazylock": "---\ndescription: Prefer std::sync::LazyLock over OnceLock and once_cell\ncondition:\n  - \"once_cell::\"\n  - \"OnceLock::new\"\nscope: \"tool:edit(*.rs), tool:write(*.rs)\"\ninterruptMode: never\n---\n\nPrefer `std::sync::LazyLock` over `OnceLock` and the `once_cell` crate when the initializer is known at declaration time.\n\n`LazyLock` stores the cell and initializer together. There is no separate `init()` function, no repeated `get_or_init`, and no missing initialization path.\n\n## once_cell → std\n\n```rust\n// Before\nuse once_cell::sync::Lazy;\nstatic CONFIG: Lazy<String> = Lazy::new(|| \"value\".to_string());\n\n// After\nuse std::sync::LazyLock;\nstatic CONFIG: LazyLock<String> = LazyLock::new(|| \"value\".to_string());\n```\n\n## OnceLock → LazyLock\n\n```rust\n// Before — fixed initializer hidden in accessor.\nuse std::sync::OnceLock;\nstatic SETTINGS: OnceLock<Settings> = OnceLock::new();\nfn settings() -> &'static Settings {\n    SETTINGS.get_or_init(Settings::load)\n}\n\n// After — initializer lives with the static.\nuse std::sync::LazyLock;\nstatic SETTINGS: LazyLock<Settings> = LazyLock::new(Settings::load);\n```\n\n## Keep OnceLock when runtime input is required\n\n```rust\nuse std::sync::OnceLock;\nstatic DATABASE: OnceLock<Database> = OnceLock::new();\n\nfn init_database(url: &str) {\n    let _ = DATABASE.set(Database::connect(url));\n}\n```\n\nDo not add `once_cell` for new code. Use the standard library equivalent.\n",
  "ts-bare-catch": "---\ndescription: Use bare `catch {` when the error binding is unused\ncondition: \"catch \\\\(_\"\nscope: \"tool:edit(*.ts), tool:edit(*.tsx), tool:write(*.ts), tool:write(*.tsx)\"\ninterruptMode: never\n---\n\nUse bare `catch {}` when the caught value is unused. An underscore-prefixed binding adds noise and still allocates a local name.\n\n## Replace\n\n```typescript\n// Bad\ntry {\n\tawait loadConfig();\n} catch (_err) {\n\treturn null;\n}\n\n// Good\ntry {\n\tawait loadConfig();\n} catch {\n\treturn null;\n}\n```\n\n## Keep a real name when used\n\n```typescript\ntry {\n\tawait saveConfig();\n} catch (err) {\n\tlogger.error(\"save failed\", { err });\n\tthrow err;\n}\n```\n\nUnused error? Bare `catch`. Used error? Name it for what it carries.\n",
  "ts-no-any": "---\ndescription: \"Never use `any` in TypeScript annotations or assertions — use `unknown`, generics, a schema parse at trust boundaries, or the actual type\"\ncondition: \"(?m)^(?![ \\\\t]*(?://|/\\\\*|\\\\*(?:\\\\s|/)))(?:(?!//)[^\\\\n])*?(?:: |\\\\bas )any(?![\\\\w$.]|[ \\\\t]*\\\\?\\\\.|[ \\\\t]+(?!(?:as|satisfies|in|instanceof|extends)\\\\b)[A-Za-z_$])\"\nscope: \"tool:edit(*.ts), tool:edit(*.tsx), tool:write(*.ts), tool:write(*.tsx)\"\ninterruptMode: never\n---\n\nNever use `: any` or `as any`. They disable type checking exactly where the boundary needs precision.\n\n## Use instead\n\n- `unknown` for unvalidated input.\n- A schema parse (Zod, Valibot, …; e.g. Zod v4 when it is already in the project) for untrusted or external input — validate once, then consume a typed value.\n- A domain type when the shape is known.\n- A generic when the caller supplies the shape.\n- A type guard when runtime checks establish shape.\n- `satisfies` for object literals that must match a contract.\n\n## Parameters and returns\n\n```typescript\n// Bad\nfunction readId(value: any): any {\n\treturn value.id;\n}\n\n// Good — validate unknown input.\nfunction readId(value: unknown): string | undefined {\n\tif (value && typeof value === \"object\" && \"id\" in value) {\n\t\tconst candidate = value.id; // `in` narrowing types this as unknown — no cast needed\n\t\treturn typeof candidate === \"string\" ? candidate : undefined;\n\t}\n}\n```\n\n## Assertions\n\n```typescript\n// Bad\nconst root = document.getElementById(\"root\") as any;\nroot.innerText = \"ready\";\n\n// Good\nconst root = document.getElementById(\"root\") as HTMLElement | null;\nroot?.innerText = \"ready\";\n```\n\n## Object literals\n\n```typescript\n// Bad\nconst config = { port: 3000 } as any as ServerConfig;\n\n// Good\nconst config = { port: 3000 } satisfies ServerConfig;\n```\n\n## Choosing: guard vs schema vs unchecked cast\n\n|Situation|Reach for|\n|---|---|\n|Data from outside your control — network/RPC, parsed JSON, config files, env vars, CLI/IPC, persisted blobs — or a shape reused across the codebase|**Schema parse** (Zod/Valibot/…): runtime validation, typed output, and a clear error on bad shape|\n|In-process value the compiler merely lost track of — an `unknown` from a generic, a union to discriminate, a one-off read of a field or two|**Type guard** (`in` / `typeof`): no dependency, but it only checks what you write, so keep the checked surface small|\n|You genuinely know more than the compiler *and* a runtime check is impossible or meaningless — a well-known DOM node (`as HTMLElement`), structurally-identical types inference can't unify, a library type that is wrong or unexpressible, `as const`|**Unchecked cast** (`as` / `as unknown as T`): assign to a named const with a one-line reason; never for raw external input|\n\nIf a library boundary truly requires an unchecked cast, use `as unknown as T` with a short reason. Never leave a bare `any`.\n",
};

// ---------------------------------------------------------------- the host

/** A rule file the demo host has (omp's folders, the read-only sources). */
interface DemoFile {
  /** `native` (omp's folders, TeleFlock changes them), `agents`, `omp-plugins`, `builtin-defaults`. */
  provider: string;
  providerName: string;
  level: "user" | "project";
  /** The project it belongs to (`level: project`). */
  project?: string;
  name: string;
  path: string;
  plugin?: string;
  text: string;
}

function readKnob(): RulesHostEnv["knob"] {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("rules");
    return v === "empty" || v === "error" || v === "ttsr-off" ? v : null;
  } catch {
    return null;
  }
}

/** omp's read of a file: the app's frontmatter reader, lenient about YAML comments (omp's YAML reads them). */
function ompRead(text: string): ParseResult {
  const first = parseRule(text);
  if (first.ok || first.why !== "It has YAML comments") return first;
  const end = text.indexOf("\n---", 3);
  const meta = text
    .slice(0, end)
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => (/["']/.test(l) ? l : l.replace(/\s+#.*$/, "")))
    .join("\n");
  return parseRule(meta + text.slice(end));
}

/** omp's `parseRuleConditionAndScope`: a condition that looks like a file glob becomes edit / write scopes. */
function conditionAndScope(f: RuleFields): { condition: string[]; scope: string[] } {
  const inferred: string[] = [];
  const condition: string[] = [];
  for (const token of f.condition) {
    if (isFileGlob(token)) inferred.push(`tool:edit(${token})`, `tool:write(${token})`);
    else condition.push(token);
  }
  if (condition.length === 0 && inferred.length > 0) condition.push(".*");
  return { condition, scope: [...new Set([...f.scope, ...inferred])] };
}

const hasTrigger = (f: Pick<RuleFields, "condition" | "astCondition" | "question">) => f.condition.length > 0 || f.astCondition.length > 0 || f.question.trim() !== "";

/** Whether omp's TTSR takes a trigger: its conditions compile and its scope reaches a stream. */
function accepted(f: RuleFields): boolean {
  const { condition, scope } = conditionAndScope(f);
  if (condition.some((c) => conditionProblem(c))) return false;
  return scope.length === 0 || scope.some((s) => !scopeProblem(s));
}

/** The host helper's type check of a frontmatter, in its words. */
function typeError(why: string): string {
  const m = /^(\w+): omp reads only (text there|true or false there|text or a list there|text items there)$/.exec(why);
  if (!m) return `The frontmatter isn't valid YAML: ${why}`;
  return `${m[1]}: ${m[2] === "text there" ? "text expected" : m[2] === "true or false there" ? "true or false expected" : "text or a list of texts expected"}`;
}

export class DemoRules {
  private readonly knob: RulesHostEnv["knob"];
  private readonly files: DemoFile[] = [];
  /** omp's `disabledExtensions` (`rule:<name>`). */
  private readonly switchedOff = new Set<string>();
  /** omp's `ttsr.disabledRules`. */
  private readonly disabledRules = new Set<string>();
  private builtinRules = true;
  private readonly ttsrEnabled: boolean;
  /** Files another device saves right after they were listed (`at:name`): their first change answers `conflict`. */
  private readonly raced = new Set<string>();
  private readonly contextFiles: (RuleContextFile & { project?: string })[] = [];

  constructor(private readonly env: RulesHostEnv) {
    this.knob = env.knob === undefined ? readKnob() : env.knob;
    this.ttsrEnabled = this.knob !== "ttsr-off";
    if (env.supported) this.seed();
  }

  private get userDir(): string {
    return `${this.env.home}/.omp/agent/rules`;
  }

  private seed(): void {
    const h = this.env.home;
    const repo = `${h}/code/teleflock`;
    for (const [name, text] of Object.entries(BUILTIN)) {
      this.files.push({ provider: "builtin-defaults", providerName: "Builtin Defaults", level: "user", name, path: `builtin-defaults:${name}.md`, text });
    }
    if (this.knob === "empty") return;
    const own = (name: string, text: string, project?: string) =>
      this.files.push({ provider: "native", providerName: "OMP", level: project ? "project" : "user", project, name, path: `${project ? `${project}/.omp/rules` : this.userDir}/${name}.md`, text });
    own("no-force-push", NO_FORCE_PUSH);
    own("use-pnpm", USE_PNPM);
    own("api-errors", API_ERRORS);
    own("no-emoji", NO_EMOJI);
    own("testing", TESTING_GLOBAL);
    own("no-edit-generated", NO_EDIT_GENERATED, repo);
    own("testing", TESTING_PROJECT, repo);
    own("old-release-flow", OLD_RELEASE_FLOW, repo);
    this.files.push({ provider: "agents", providerName: "Agent Dirs (.agent/.agents)", level: "user", name: "commit-messages", path: `${h}/.agents/rules/commit-messages.md`, text: COMMIT_MESSAGES });
    this.files.push({
      provider: "omp-plugins",
      providerName: "OMP Extension Packages",
      level: "user",
      name: "stacked-prs",
      path: `${h}/.omp/plugins/node_modules/omp-git-tools/rules/stacked-prs.md`,
      plugin: "omp-git-tools",
      text: STACKED_PRS,
    });
    this.switchedOff.add("no-emoji");
    this.raced.add("user:api-errors");
    this.contextFiles.push(
      { path: `${h}/.omp/agent/AGENTS.md`, level: "user", providerName: "OMP", size: 1342 },
      { path: `${repo}/AGENTS.md`, level: "project", providerName: "AGENTS.md", size: 4870, project: repo },
      { path: `${repo}/CLAUDE.md`, level: "project", providerName: "CLAUDE.md", size: 612, project: repo },
    );
  }

  call(method: string, p: Record<string, unknown>): unknown {
    if (!this.env.supported) throw apiError("unknown_method", `Unknown method ${method}`);
    switch (method) {
      case "rules.list": {
        const cwd = this.cwdOf(p);
        return this.later(MS.list, () => this.list(cwd), this.knob === "error" ? () => this.listFailure() : undefined);
      }
      case "rules.save":
        return this.save(p);
      case "rules.remove":
        return this.remove(p);
      case "rules.setEnabled":
        return this.setEnabled(p);
      case "rules.setBuiltin":
        return this.setBuiltin(p);
      default:
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  /** omp's `/omfg` saving the rule it forged (`at: project`: the session's folder). */
  omfgSave(at: InstallScope, cwd: string | undefined, name: string, text: string): string {
    const project = at === "project" && cwd && cwd !== this.env.home ? cwd : undefined;
    const path = `${project ? `${project}/.omp/rules` : this.userDir}/${name}.md`;
    const i = this.files.findIndex((f) => f.path === path);
    const file: DemoFile = { provider: "native", providerName: "OMP", level: project ? "project" : "user", project, name, path, text };
    if (i >= 0) this.files[i] = file;
    else this.files.push(file);
    return path;
  }

  // ---------------------------------------------------------------- plumbing

  /** `fn`'s answer after `ms` on the demo clock (its error, too); `failure` fails the call instead. */
  private later<T>(ms: number, fn: () => T, failure?: () => never): Promise<T> {
    // Executor form: the app's TS lib (ES2023) predates `Promise.withResolvers`.
    return new Promise<T>((resolve, reject) => {
      this.env.clock.after(ms, () => {
        try {
          if (failure) failure();
          resolve(fn());
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  private listFailure(): never {
    throw apiError("omp_error", `omp exited with code 1: EACCES: permission denied, scandir '${this.userDir}'`, { hint: "Check the folder's owner and permissions on the host." });
  }

  private cwdOf(p: Record<string, unknown>): string | undefined {
    const cwd = p.cwd;
    if (cwd === undefined || cwd === null) return undefined;
    if (typeof cwd !== "string" || !cwd.startsWith("/")) throw apiError("invalid_params", `cwd: \`${String(cwd)}\` is not an absolute path`);
    const trimmed = cwd.replace(/\/+$/, "") || "/";
    if (this.env.folderExists && !this.env.folderExists(trimmed)) throw apiError("not_found", `${cwd}: No such file or directory (os error 2)`, { hint: "The folder is gone from the host: pick another project." });
    return trimmed === this.env.home ? undefined : trimmed;
  }

  private text(p: Record<string, unknown>, key: string): string {
    const v = p[key];
    if (typeof v !== "string") throw apiError("invalid_params", `${key}: required`);
    return v;
  }

  /** Sessions a change reaches: every live omp session for a user-level change, those in the folder for a project's. */
  private reload(project: string | undefined): McpReload {
    const r: McpReload = { reloaded: 0, queued: 0, restartNeeded: 0, errors: [] };
    for (const a of this.env.agents()) {
      if (a.kind !== "omp" || a.parked || !a.omp) continue;
      if (project && a.cwd !== project && !(a.cwd ?? "").startsWith(`${project}/`)) continue;
      if (a.omp.link !== "live") r.restartNeeded += 1;
      else if (a.state === "working") r.queued += 1;
      else r.reloaded += 1;
    }
    return r;
  }

  private changed(cwd: string | undefined, reload: McpReload, line: string, warnings: string[] = [], note = FILE_NOTE): RulesChanged {
    return { list: this.list(cwd), reload, changes: [line], note: reload.reloaded + reload.queued > 0 ? note : undefined, warnings };
  }

  // ---------------------------------------------------------------- the list

  /** Files a session in `cwd` loads, highest priority first: the project's, the user's, `.agents`, plugins, omp's own. */
  private loaded(cwd: string | undefined): DemoFile[] {
    const rank = (f: DemoFile) => (f.provider === "native" ? (f.level === "project" ? 0 : 1) : f.provider === "agents" ? 2 : f.provider === "builtin-defaults" ? 4 : 3);
    return this.files.filter((f) => !f.project || f.project === cwd).sort((a, b) => rank(a) - rank(b));
  }

  private list(cwd: string | undefined): RuleList {
    const rows: RuleInfo[] = [];
    const winners = new Map<string, string>();
    const skipped: RuleInfo[] = [];
    for (const f of this.loaded(cwd)) {
      const read = ompRead(f.text);
      const fields = read.ok ? read.doc.fields : NO_FIELDS;
      const fileOff = read.ok && read.doc.fields.enabled === false;
      const row = this.row(f, fields, read.ok ? read.doc.body : f.text, fileOff);
      if (fileOff) {
        skipped.push(row);
        continue;
      }
      const winner = winners.get(f.name);
      if (winner) row.shadowedBy = winner;
      else winners.set(f.name, f.path);
      rows.push(row);
    }
    const contextFiles = this.contextFiles.filter((c) => !c.project || c.project === cwd).map(({ project: _p, ...c }) => c);
    return {
      rules: [...rows, ...skipped],
      ...(cwd ? { cwd, projectDir: `${cwd}/.omp/rules` } : {}),
      userDir: this.userDir,
      ttsrEnabled: this.ttsrEnabled,
      builtinRules: this.builtinRules,
      memoryBackend: "off",
      autolearn: false,
      contextFiles,
      warnings: [],
      ompVersion: this.env.ompVersion(),
    };
  }

  private row(f: DemoFile, fields: RuleFields, body: string, fileOff: boolean): RuleInfo {
    const { condition, scope } = conditionAndScope(fields);
    const trigger = hasTrigger(fields) && accepted(fields);
    const applies: RuleApplies = trigger && this.ttsrEnabled ? "trigger" : fields.alwaysApply ? "always" : fields.description ? "onRequest" : "never";
    const off: RuleOff | undefined = fileOff
      ? "file"
      : this.switchedOff.has(f.name)
        ? "switch"
        : this.disabledRules.has(f.name)
          ? "disabledRules"
          : !this.builtinRules && f.provider === "builtin-defaults"
            ? "builtin"
            : undefined;
    const problem = body.trim() === "" ? "It has no text: omp drops it." : hasTrigger(fields) && !trigger ? "omp's TTSR can't use its trigger: its scope reaches no stream." : undefined;
    return {
      name: f.name,
      ...(fields.description ? { description: fields.description } : {}),
      applies,
      alwaysApply: fields.alwaysApply,
      globs: fields.globs,
      condition,
      astCondition: fields.astCondition,
      ...(fields.question ? { question: fields.question } : {}),
      scope,
      agents: fields.agents.map((a) => a.toLowerCase()),
      ...(INTERRUPT_MODES.includes(fields.interruptMode) ? { interruptMode: fields.interruptMode } : {}),
      ...(REPEAT_MODES.includes(fields.repeatMode) ? { repeatMode: fields.repeatMode } : {}),
      provider: f.provider,
      providerName: f.providerName,
      level: f.level,
      path: f.path,
      ...(f.plugin ? { plugin: f.plugin } : {}),
      enabled: !off,
      ...(off ? { off } : {}),
      ...(problem ? { problem } : {}),
      body,
      ...(f.provider === "native" ? { file: { at: f.level === "project" ? ("project" as const) : ("user" as const), text: f.text, hash: sha256Hex(f.text) } } : {}),
    };
  }

  // ---------------------------------------------------------------- changes

  /** The folder `at`'s rules live in and the project it belongs to (tf-hostd's `dir_of`). */
  private dirOf(at: unknown, cwd: string | undefined): { at: InstallScope; project?: string } {
    if (at === "user") return { at };
    if (at !== "project") throw apiError("invalid_params", "at: user or project");
    if (!cwd) throw apiError("invalid_params", "cwd: a project rule needs the project's folder", { hint: "Pick the project first." });
    return { at, project: cwd };
  }

  private fileIn(where: { project?: string }, name: string): DemoFile | undefined {
    return this.files.find((f) => f.provider === "native" && f.name === name && (f.project ?? "") === (where.project ?? ""));
  }

  /** tf-hostd's name checks: a new name like omp's own, an existing one a plain file name. */
  private checkName(name: string, fresh: boolean): void {
    if (fresh) {
      const why = ruleNameError(name);
      if (why) throw apiError("invalid_params", `name: ${why}`, { hint: "Use letters, digits, `-`, `_` and `.`, like omp's own rule names (`use-pnpm`)." });
    } else if (!name || name.startsWith(".") || /[/\\:]/.test(name)) {
      throw apiError("invalid_params", `name: “${name}” is not a rule file's name`);
    }
  }

  /** The file as it is now, checked against the hash the change was made from; another device's save lands first. */
  private current(where: { at: InstallScope; project?: string }, name: string, hash: string): DemoFile {
    const f = this.fileIn(where, name);
    if (!f) throw apiError("not_found", `No rule file named ${name} here any more`, { hint: "Reload the rules." });
    if (this.raced.delete(`${where.at}:${name}`) && name === "api-errors") f.text = API_ERRORS_THEIRS;
    if (sha256Hex(f.text) !== hash) throw apiError("conflict", `${name} changed on the host since it was read`, { hint: "Load the new version, or overwrite it with yours." });
    return f;
  }

  /** omp's check of a file about to be written (the helper's `check`): refused when omp would misread it; its warnings. */
  private check(name: string, text: string): string[] {
    const read = ompRead(text);
    if (!read.ok) throw apiError("invalid_params", typeError(read.why));
    const f = read.doc.fields;
    if (f.interruptMode && !INTERRUPT_MODES.includes(f.interruptMode)) throw apiError("invalid_params", `interruptMode: one of ${INTERRUPT_MODES.join(", ")}`);
    if (f.repeatMode && !REPEAT_MODES.includes(f.repeatMode)) throw apiError("invalid_params", `repeatMode: one of ${REPEAT_MODES.join(", ")}`);
    if (read.doc.body.trim() === "") throw apiError("invalid_params", "The rule has no text: write what the agent should do under the frontmatter.");
    for (const c of conditionAndScope(f).condition) {
      const problem = conditionProblem(c);
      if (problem) throw apiError("invalid_params", `condition “${c}”: ${problem}`);
    }
    const warnings: string[] = [];
    const trigger = hasTrigger(f) && accepted(f);
    if (hasTrigger(f) && !trigger) warnings.push("omp's TTSR can't use its trigger: its scope reaches no stream.");
    else if (hasTrigger(f) && !this.ttsrEnabled) warnings.push("Trigger rules are off on this host (omp's ttsr.enabled).");
    if (!trigger && !f.alwaysApply && !f.description) warnings.push("No session will see it: give it a description, make it always apply, or add a trigger.");
    const declared = read.doc.declaredName;
    if (declared && declared !== name) warnings.push(`omp names a rule after its file: it is “${name}”, not “${declared}”.`);
    return warnings;
  }

  private save(p: Record<string, unknown>): Promise<RulesChanged> {
    const name = this.text(p, "name");
    const text = this.text(p, "text");
    if (text.length > MAX_TEXT) throw apiError("invalid_params", "text: larger than 256 KiB", { hint: "Keep a rule short: agents read it often." });
    const hash = typeof p.expectedHash === "string" ? p.expectedHash : undefined;
    const from = typeof p.from === "string" ? p.from : undefined;
    if (from && !hash) throw apiError("invalid_params", "expectedHash: a rename names the hash of the file it renames");
    const renaming = !!from && from !== name;
    this.checkName(name, !hash || renaming);
    if (renaming) this.checkName(from, false);
    const cwd = this.cwdOf(p);
    const where = this.dirOf(p.at, cwd);
    return this.later(MS.save, () => {
      const warnings = this.check(name, text);
      let line: string;
      if (!hash) {
        if (this.fileIn(where, name)) throw apiError("already_exists", `A rule named ${name} is there already`, { hint: "Pick another name, or edit that rule." });
        this.files.push({
          provider: "native",
          providerName: "OMP",
          level: where.project ? "project" : "user",
          project: where.project,
          name,
          path: `${where.project ? `${where.project}/.omp/rules` : this.userDir}/${name}.md`,
          text,
        });
        line = `Created ${name}`;
      } else if (!renaming) {
        this.current(where, name, hash).text = text;
        line = `Saved ${name}`;
      } else {
        const f = this.current(where, from, hash);
        if (this.fileIn(where, name)) throw apiError("already_exists", `A rule named ${name} is there already`, { hint: "Pick another name, or edit that rule." });
        f.name = name;
        f.path = f.path.replace(/[^/]+(\.mdc?)$/, `${name}$1`);
        f.text = text;
        line = `Renamed ${from} to ${name}`;
      }
      return this.changed(cwd, this.reload(where.project), line, warnings);
    });
  }

  private remove(p: Record<string, unknown>): Promise<RulesChanged> {
    const name = this.text(p, "name");
    const hash = this.text(p, "expectedHash");
    this.checkName(name, false);
    const cwd = this.cwdOf(p);
    const where = this.dirOf(p.at, cwd);
    return this.later(MS.remove, () => {
      const f = this.current(where, name, hash);
      this.files.splice(this.files.indexOf(f), 1);
      return this.changed(cwd, this.reload(where.project), `Deleted ${name}`);
    });
  }

  private setEnabled(p: Record<string, unknown>): Promise<RulesChanged> {
    const name = this.text(p, "name").trim();
    if (!name || name.length > 300) throw apiError("invalid_params", "name: not a rule name");
    const enabled = p.enabled === true;
    const cwd = this.cwdOf(p);
    return this.later(MS.switch, () => {
      if (enabled) this.switchedOff.delete(name);
      else this.switchedOff.add(name);
      // omp watches `disabledExtensions`; clearing `ttsr.disabledRules` needs a rediscovery.
      const named = enabled && this.disabledRules.delete(name);
      const reload = named ? this.reload(undefined) : { reloaded: 0, queued: 0, restartNeeded: 0, errors: [] };
      return { ...this.changed(cwd, reload, `${enabled ? "Switched on" : "Switched off"} ${name}`), note: SWITCH_NOTE };
    });
  }

  private setBuiltin(p: Record<string, unknown>): Promise<RulesChanged> {
    const enabled = p.enabled === true;
    const cwd = this.cwdOf(p);
    return this.later(MS.builtin, () => {
      this.builtinRules = enabled;
      return this.changed(cwd, this.reload(undefined), `Built-in rules ${enabled ? "on" : "off"}`);
    });
  }
}

// ---------------------------------------------------------------- /omfg

const FILLER: Record<string, true> = { a: true, an: true, the: true, please: true, you: true, your: true, i: true, me: true, my: true, it: true, this: true, that: true, again: true, keep: true, just: true };

/** The demo model's rule for a complaint: a pattern for something it quotes, else a judge question; omfg's file. */
export function forgeRule(complaint: string): { name: string; text: string } {
  const c = complaint.replace(/\s+/g, " ").trim();
  const quoted = /`([^`]{2,60})`/.exec(c)?.[1] ?? /"([^"]{2,60})"/.exec(c)?.[1];
  const words = c
    .replace(/[`"'.,!?;:()]/g, " ")
    .split(" ")
    .filter((w) => w && !Object.hasOwn(FILLER, w.toLowerCase()))
    .slice(0, 4)
    .join(" ");
  const name = slugRuleName(words) || "omfg-rule";
  const first = c.split(/(?<=[.!?])\s/)[0] ?? c;
  const description = first.length > 100 ? `${first.slice(0, 99)}…` : first;
  const trigger = quoted
    ? { condition: [quoted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")], scope: ["text", "tool"] }
    : { question: `Does the output do what the user complained about here: “${c.length > 140 ? `${c.slice(0, 139)}…` : c}”?`, scope: ["text"] };
  const body = `The user complained:\n\n> ${c}\n\nDon't do that again. Do what they asked for instead; if you can't, say so before you start.`;
  return { name, text: omfgFile({ name, description, ...trigger, body }) };
}

/**
 * omp's `/omfg <complaint>` in a demo session (`agent.slash`): omp forges the rule (a beat), shows it
 * in its question of where to save it (this project, when the session has one, or Global), saves it
 * there and says where.
 */
export function omfgSteps(complaint: string, o: { project?: string; home: string; save(at: InstallScope, name: string, text: string): string }): Step[] {
  const { name, text } = forgeRule(complaint);
  const options = [
    ...(o.project ? [opt("project", { label: "This project (.omp/rules)" })] : []),
    opt("global", { label: "Global — all projects (~/.omp/agent/rules)" }),
  ];
  return [
    { t: "wait", ms: 1800 },
    {
      t: "ui",
      ui: { kind: "select", title: "Save TTSR rule where?", message: "Save TTSR rule where?", context: `\`\`\`\`markdown\n${text}\n\`\`\`\``, options },
      then: (a) => {
        const choice = a.choices[0];
        if (a.cancel || !choice) return [{ t: "mode", text: "/omfg: the rule wasn't saved" }];
        const path = o.save(choice === "project" ? "project" : "user", name, text);
        return [{ t: "mode", text: `Saved TTSR rule to ${path.startsWith(`${o.home}/`) ? `~${path.slice(o.home.length)}` : path}` }];
      },
    },
  ];
}
