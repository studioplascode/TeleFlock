/**
 * omp-watch's pure parts (docs/research/omp-watch.md): versions, CHANGELOG parsing, the area and
 * audience heuristics, structural extraction from omp's sources (slash commands, settings, tools and
 * their details, exported declarations, the RPC schema, TeleFlock's own omp imports), their diffs,
 * the TeleFlock cross-reference, scoring and the Markdown report. All I/O (registry, tarball cache,
 * reading trees) lives in scripts/omp-watch.ts.
 */
import { parse } from "@babel/parser";
import type * as t from "@babel/types";

// ───────────────────────────── versions ─────────────────────────────

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release identifiers, numeric ones as numbers (`1.0.0-rc.2` → `["rc", 2]`). */
  pre: (string | number)[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): SemVer | undefined {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return undefined;
  const pre = m[4] ? m[4].split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [];
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre };
}

/** semver.org §11: a pre-release sorts before its release, numeric identifiers before alphanumeric ones; build metadata is ignored. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) throw new Error(`not a version: ${x ? b : a}`);
  for (const k of ["major", "minor", "patch"] as const) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p < q ? -1 : 1;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** `since` exclusive (none: everything up to `to`), `to` inclusive. */
export function inRange(version: string, since: string | undefined, to: string): boolean {
  if (!parseSemver(version)) return false;
  return (since === undefined || compareSemver(version, since) > 0) && compareSemver(version, to) <= 0;
}

/** Valid versions only, oldest first. */
export const sortVersions = (versions: Iterable<string>): string[] => [...versions].filter((v) => parseSemver(v)).sort(compareSemver);

// ───────────────────────────── changelog ─────────────────────────────

export type ChangeKind = "Breaking" | "Added" | "Changed" | "Deprecated" | "Removed" | "Security" | "Fixed" | "Other";
const KIND_ORDER: readonly ChangeKind[] = ["Breaking", "Added", "Changed", "Deprecated", "Removed", "Security", "Fixed", "Other"];

/** Keep-a-Changelog section headings (`### Breaking Changes`, `### Bug Fixes`, …) to one kind. */
function kindOf(heading: string): ChangeKind {
  const h = heading.trim().toLowerCase();
  if (h.includes("breaking")) return "Breaking";
  if (/^(add|new|feature)/.test(h)) return "Added";
  if (/^(chang|improv|perf|updat)/.test(h)) return "Changed";
  if (h.startsWith("deprecat")) return "Deprecated";
  if (h.startsWith("remov")) return "Removed";
  if (h.includes("secur")) return "Security";
  if (/^(fix|bug)/.test(h)) return "Fixed";
  return "Other";
}

export interface ChangelogEntry {
  kind: ChangeKind;
  /** The section heading as written. */
  heading: string;
  /** The bullet's Markdown, nested bullets and continuation lines included (newline-joined). */
  text: string;
}

export interface ChangelogRelease {
  version: string;
  date?: string;
  entries: ChangelogEntry[];
}

const RELEASE_RE = /^\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—(]\s*(\d{4}-\d{2}-\d{2}))?/;

/** Releases of a Keep-a-Changelog file in file order; `[Unreleased]` is left out. */
export function parseChangelog(markdown: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let release: ChangelogRelease | undefined;
  let heading = "";
  let kind: ChangeKind = "Other";
  let entry: string[] | undefined;
  let afterBlank = false;
  const flush = () => {
    const text = entry?.join("\n").trim();
    if (release && text) release.entries.push({ kind, heading, text });
    entry = undefined;
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{4,}\s/.test(line)) {
      // A sub-heading inside a section is no entry.
      flush();
      continue;
    }
    const h = /^(#{1,3})\s+(.*?)\s*$/.exec(line);
    if (h) {
      flush();
      if (h[1] === "###") {
        heading = h[2]!;
        kind = kindOf(heading);
        continue;
      }
      const m = h[1] === "##" ? RELEASE_RE.exec(h[2]!) : null;
      release = m ? { version: m[1]!, date: m[2], entries: [] } : undefined;
      if (release) releases.push(release);
      heading = "";
      kind = "Other";
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      entry = [bullet[1]!];
    } else if (!line.trim()) {
      afterBlank = true;
      continue;
    } else if (entry && (/^\s/.test(line) || !afterBlank)) {
      // Nested bullets and wrapped lines belong to the bullet above.
      entry.push(/^\s+[-*+]\s/.test(line) ? `  ${line.trim()}` : line.trim());
    } else {
      flush();
      entry = [line];
    }
    afterBlank = false;
  }
  flush();
  return releases;
}

/** Releases in `(since, to]`, newest first. */
export function selectReleases(releases: ChangelogRelease[], since: string | undefined, to: string): ChangelogRelease[] {
  return releases.filter((r) => inRange(r.version, since, to)).sort((a, b) => compareSemver(b.version, a.version));
}

/** Drops omp's PR / issue credit lists (`([#1](…) by [@x](…), [#2](…))`) and unwraps the remaining links. */
export function cleanEntry(text: string): string {
  return text
    .replace(/\s*\((?:\s*(?:\[[#@][^\]]*\]\([^)]*\)|by|and|,|;)\s*)+\)/g, "")
    .replace(/\[([#@][^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|\.{0,2}\/)[^)]*\)/g, "$1")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** One line: nested bullets become ` · `. */
export const oneLine = (text: string): string =>
  text
    .replace(/\n\s*[-*+]\s+/g, " · ")
    .replace(/\s*\n\s*/g, " ")
    .trim();

export const codeSpans = (text: string): string[] => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim()).filter(Boolean);

/** An entry's bold lead-in (`**Terminal and Tern:** …` → `Terminal and Tern`). */
const boldLabel = (text: string): string | undefined => /^\*\*([^*]+?):?\*\*/.exec(text)?.[1]?.trim();

// ───────────────────────────── areas and audience ─────────────────────────────

export interface Area {
  id: string;
  label: string;
  /** How much TeleFlock cares (0–3): it renders transcripts and tool cards, runs slash commands and dialogs remotely, follows subagents through collab and its bridge extension. */
  weight: number;
  /** Global patterns: strong hits count 2, weak ones 1. */
  strong: RegExp;
  weak?: RegExp;
}

/** In priority order: a tie goes to the earlier area. */
export const AREAS: readonly Area[] = [
  {
    id: "commands",
    label: "slash commands",
    weight: 3,
    strong: /(?<![\w/:.~-])\/[a-z][a-z0-9-]*(?![\w-]*\/)|\bslash[- ]commands?\b|\bcommand palette\b/gi,
    weak: /\bcommands?\b/gi,
  },
  {
    id: "transcript",
    label: "TUI/transcript/tool cards",
    weight: 3,
    strong: /\b(transcripts?|tool cards?|tool[- ]output|TUI|Tern|composer|status ?line|statusLine|fullscreen|scrollback|overlays?|pickers?|tray|widgets?|toasts?|render(?:s|ed|ing|er)?)\b/gi,
    weak: /\b(display(?:s|ed)?|terminals?|themes?|markdown|mermaid|images?|cards?|notices?|spinners?|hyperlinks?|highlight\w*|layouts?|footers?|selection|scroll\w*|colou?r(?:s|ed)?|icons?|glyphs?)\b/gi,
  },
  {
    id: "tools",
    label: "tools/details",
    weight: 3,
    strong: /\btool (?:calls?|results?|output|details)\b|`(?:bash|eval|read|edit|write|grep|glob|find|ast_grep|ast_edit|lsp|todo|ask|task|wait|web_search|apply_patch|debug|github|gitlab)`/gi,
    weak: /\b(tools?|shell|details)\b/gi,
  },
  {
    id: "ask",
    label: "ask/approvals/plan review",
    weight: 3,
    strong: /\b(approvals?|plan review|plan mode|plan approval|forms?|dialogs?)\b|`ask`/gi,
    weak: /\b(questions?|confirm\w*|selects?|selectors?)\b/gi,
  },
  {
    id: "jobs",
    label: "jobs/subagents/IRC",
    weight: 3,
    strong: /\b(subagents?|task tool|background (?:jobs?|processes?)|async jobs?|jobs?|IRC|peers?|tangents?|vibe|workpool|agent tray)\b/gi,
    weak: /\b(agents?|parallel|spawn\w*|services?)\b/gi,
  },
  {
    id: "wire",
    label: "RPC/collab/wire",
    weight: 3,
    strong: /\b(RPC|collab|relay|wire|TSP|frames?|protocol|ACP|guests?|websockets?)\b/gi,
    weak: /\b(events?|clients?)\b/gi,
  },
  {
    id: "extensions",
    label: "extension API",
    weight: 3,
    strong: /\b(extensions?|ExtensionAPI|ExtensionContext|hooks?|SDK|registerTool|registerCommand|custom (?:tools?|commands?))\b|\b(?:ctx|pi)\.[a-zA-Z]+/gi,
    weak: /\b(API|exports?|events?)\b/gi,
  },
  {
    id: "sessions",
    label: "sessions/compaction",
    weight: 2,
    strong: /\b(sessions?|resume[sd]?|forks?|compaction|compact(?:s|ed)?|rewind|handoff|history)\b/gi,
    weak: /\b(context|restart\w*|checkpoints?|branch(?:es|ing)?)\b/gi,
  },
  {
    id: "models",
    label: "models/auth/usage",
    weight: 2,
    strong:
      /\b(models?|providers?|OAuth|log ?ins?|logout|credentials?|API keys?|usage|quotas?|accounts?|Anthropic|OpenAI|Codex|Copilot|Gemini|Claude|GPT|Bedrock|OpenRouter|Moonshot|Kimi|xAI|thinking|reasoning|effort|fast mode|service tiers?|rate limits?|fallback chains?|retr(?:y|ies)|pricing)\b/gi,
    weak: /\b(tokens?|costs?)\b/gi,
  },
  {
    id: "settings",
    label: "settings",
    weight: 2,
    strong: /\b(settings?|configuration|config)\b/gi,
    weak: /\b(options?|defaults?|environment variables?|OMP_\w+)\b/gi,
  },
  { id: "browser", label: "browser", weight: 2, strong: /\b(browsers?|CDP|puppeteer|headless|chrome|chromium)\b/gi, weak: /\btabs?\b/gi },
  { id: "mcp", label: "MCP/plugins/skills", weight: 2, strong: /\b(MCP|plugins?|skills?|marketplace)\b/gi },
  { id: "eval", label: "eval/notebooks", weight: 1, strong: /\b(eval\w*|python|kernels?|notebooks?|ipython|preludes?)\b/gi },
  { id: "voice", label: "voice/dictation", weight: 1, strong: /\b(dictation|voice|speech|TTS|STT|transcription|microphone|audio)\b|\/live\b/gi },
  { id: "git", label: "git/worktrees/GitHub", weight: 1, strong: /\b(git|worktrees?|commits?|pull requests?|PRs?|GitHub|GitLab|merge requests?)\b/gi },
  {
    id: "platform",
    label: "install/startup/platform",
    weight: 0,
    strong: /\b(Windows|macOS|Linux|install(?:er|ation|s|ed)?|uninstall|startup|binar(?:y|ies)|performance|faster|memory use|CPU|first paint|event loop)\b/gi,
  },
];

const OTHER_AREA: Area = { id: "other", label: "other", weight: 1, strong: /$^/g };
/** RPC mode's schema: TeleFlock drives omp through collab and its bridge, not RPC. */
const RPC_AREA: Area = { id: "rpc", label: "RPC mode", weight: 1, strong: /$^/g };
const AREA_BY_ID: Record<string, Area> = Object.fromEntries([...AREAS, OTHER_AREA, RPC_AREA].map((a) => [a.id, a]));
const areaOf = (id: string): Area => (Object.hasOwn(AREA_BY_ID, id) ? AREA_BY_ID[id]! : OTHER_AREA);

/** Setting key prefixes → area (settings themselves fall back to "settings"). */
const SETTING_AREAS: readonly [RegExp, string][] = [
  [/^(tui|display|statusLine|theme|symbols|composer|images|terminal|ui|completion|startup|markdown|mermaid)\b/, "transcript"],
  [/^(bash|tools|read|edit|write|eval|lsp|find|grep|glob|fetch|web|python|js|todo|ast)\b/, "tools"],
  [/^(task|async|irc|vibe|jobs|wait|subagents?|advisor)\b/, "jobs"],
  [/^(compaction|session|context|branch|handoff|memory|memories|mnemopi|hindsight)\b/, "sessions"],
  [/^(providers|model|modelRoles|auth|retry|thinking|codexResets|fast|slow|usage)\b/, "models"],
  [/^(collab|rpc|relay)\b/, "wire"],
  [/^(extensions|plugins|skills|mcp|marketplace|hooks)\b/, "mcp"],
  [/^(browser)\b/, "browser"],
  [/^(speech|stt|tts|dictation|voice|live)\b/, "voice"],
  [/^(git|commit|github|gitlab|worktree)\b/, "git"],
  [/^(ask|approval|plan|goal)\b/, "ask"],
];
export const settingArea = (key: string): string => SETTING_AREAS.find(([re]) => re.test(key))?.[1] ?? "settings";

export type Audience = "user" | "api" | "internal";

/** What omp's own structures say about a code span: a setting key, a builtin command, a tool name. */
export interface KnownNames {
  settings?: ReadonlySet<string>;
  commands?: ReadonlySet<string>;
  tools?: ReadonlySet<string>;
}

const INTERNAL_RE =
  /\b(internal|refactor\w*|re-?exports?|exports?|typings?|tests?|testing|bench\w*|lint\w*|bundl\w*|dependenc\w*|bump\w*|CI|loads fewer modules|event loop|startup (?:time|cost)|performance|faster|memory use|no longer imports?)\b/i;
const USER_CUE_RE = /\b(now|you|your|users?|shows?|press|click)\b/i;
const API_RE = /\b(RPC|SDK|ExtensionAPI|extension API|extensions?|TSP|wire|protocol|hooks?|events?)\b|\b(?:ctx|pi)\.[a-zA-Z]+/i;
/** A class's method in a code span (`Agent.continue(…)`, `Host.requestFrame()`): library API. */
const SDK_RE = /`[A-Z][A-Za-z]+\.[a-z]\w*/;

export interface Classification {
  area: string;
  /** Every area that scored, best first. */
  areas: string[];
  audience: Audience;
}

/**
 * Keyword heuristic: strong pattern hits count 2, weak ones 1, the entry's bold lead-in counts
 * three times, and code spans omp's own structures know (setting keys, `/commands`, tool names)
 * count 3 for their area. The best score wins; ties go to the earlier area in {@link AREAS}.
 */
export function classify(text: string, known: KnownNames = {}): Classification {
  const label = boldLabel(text) ?? "";
  const body = label ? text.replace(/^\*\*[^*]+\*\*:?/, "") : text;
  const scores = new Map<string, number>();
  const add = (id: string, n: number) => n && scores.set(id, (scores.get(id) ?? 0) + n);
  const hits = (re: RegExp | undefined, s: string) => (re ? (s.match(re) ?? []).length : 0);
  for (const area of AREAS) {
    add(area.id, 2 * hits(area.strong, body) + hits(area.weak, body));
    if (label) add(area.id, 3 * (2 * hits(area.strong, label) + hits(area.weak, label)));
  }
  for (const span of codeSpans(text)) {
    const word = span.split(/[\s(:=]/)[0] ?? "";
    if (known.settings?.has(word)) {
      add(settingArea(word), 3);
      add("settings", 2);
    }
    if (/^\/[a-z]/.test(word) && known.commands?.has(word.slice(1))) add("commands", 3);
    if (known.tools?.has(word)) add("tools", 3);
    // The eval tool's helper namespaces (`archive.search`, `dsm.open`, …) name the feature's home.
    if (/^(archive|computer|commit|dsm|judge)\.\w/.test(word)) add("eval", 5);
  }
  const rank = (id: string) => AREAS.findIndex((a) => a.id === id);
  const areas = [...scores.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]))
    .map(([id]) => id);
  const area = areas[0] ?? "other";
  const audience: Audience =
    INTERNAL_RE.test(body) && !USER_CUE_RE.test(body) ? "internal" : area === "extensions" || area === "wire" || API_RE.test(body) || SDK_RE.test(body) ? "api" : "user";
  return { area, areas, audience };
}

// ───────────────────────────── TypeScript sources ─────────────────────────────

export interface SourceFile {
  /** Repository- or package-relative path, for the report. */
  path: string;
  text: string;
}

/** Parses TypeScript; the path picks declaration-file (`.d.ts`) and JSX (`.tsx`) syntax. */
function parseSource(text: string, path = "module.ts"): t.Program | undefined {
  const dts = path.endsWith(".d.ts");
  try {
    return parse(text, {
      sourceType: "module",
      errorRecovery: true,
      plugins: [dts ? ["typescript", { dts: true }] : "typescript", ...(path.endsWith(".tsx") ? (["jsx"] as const) : []), "importAttributes", "explicitResourceManagement", "decorators"],
    }).program;
  } catch {
    return undefined;
  }
}

const isNode = (value: unknown): value is t.Node => typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const SKIP_KEYS: Record<string, true> = { loc: true, leadingComments: true, trailingComments: true, innerComments: true, extra: true, range: true };

/** Depth-first; `visit` returning false skips the node's children. */
function walk(node: t.Node, visit: (node: t.Node, parent: t.Node | undefined) => boolean | void, parent?: t.Node): void {
  if (visit(node, parent) === false) return;
  // Babel nodes are plain objects: the children are the fields holding nodes or node arrays.
  const fields = node as unknown as Record<string, unknown>;
  for (const key in fields) {
    if (SKIP_KEYS[key] === true) continue;
    const value = fields[key];
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, visit, node);
    } else if (isNode(value)) walk(value, visit, node);
  }
}

const FUNCTION_TYPES: Record<string, true> = { FunctionDeclaration: true, FunctionExpression: true, ArrowFunctionExpression: true, ObjectMethod: true, ClassMethod: true, ClassPrivateMethod: true };
const isFunction = (node: t.Node): node is t.Function => FUNCTION_TYPES[node.type] === true;

function unwrap(node: t.Node | null | undefined): t.Node | undefined {
  let n = node ?? undefined;
  while (n) {
    if (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression" || n.type === "TSNonNullExpression" || n.type === "TSTypeAssertion" || n.type === "ParenthesizedExpression") n = n.expression;
    else break;
  }
  return n;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Source text without comments, whitespace collapsed (`//` right after `:` stays: URLs). */
const squash = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[\s;,{(])\/\/[^\n]*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

/** A node's source, squashed and clipped. */
const sourceOf = (text: string, node: t.Node | null | undefined, max = 400): string => (node ? clip(squash(text.slice(node.start ?? 0, node.end ?? 0)), max) : "");

function keyName(key: t.Node | null | undefined, computed = false): string | undefined {
  if (!key) return undefined;
  if (key.type === "StringLiteral") return key.value;
  if (computed) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "NumericLiteral") return String(key.value);
  if (key.type === "PrivateName") return `#${key.id.name}`;
  return undefined;
}

/** What a function, method or getter returns (its expression body, or the first `return`). */
function returned(fn: t.Function): t.Node | undefined {
  const body = fn.body;
  if (body.type !== "BlockStatement") return body;
  let found: t.Node | undefined;
  walk(body, (n) => {
    if (found || (n !== body && isFunction(n))) return false;
    if (n.type === "ReturnStatement" && n.argument) {
      found = n.argument;
      return false;
    }
  });
  return found;
}

function prop(obj: t.ObjectExpression, name: string): t.Node | undefined {
  for (const p of obj.properties) {
    if (p.type === "ObjectProperty" && keyName(p.key, p.computed) === name) return p.value;
    if (p.type === "ObjectMethod" && keyName(p.key, p.computed) === name) return p;
  }
  return undefined;
}

/** A file's top-level `const`s and functions, for resolving identifiers to their literals. */
class Scope {
  readonly consts = new Map<string, t.Node>();

  constructor(
    program: t.Program,
    readonly text: string,
  ) {
    for (const statement of program.body) {
      const decl = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) if (d.id.type === "Identifier" && d.init) this.consts.set(d.id.name, d.init);
      } else if (decl?.type === "FunctionDeclaration" && decl.id) this.consts.set(decl.id.name, decl);
    }
  }

  resolve(node: t.Node | null | undefined): t.Node | undefined {
    let n = unwrap(node);
    const seen = new Set<string>();
    while (n?.type === "Identifier") {
      const next = this.consts.get(n.name);
      if (!next || seen.has(n.name)) break;
      seen.add(n.name);
      n = unwrap(next);
    }
    return n;
  }

  /** A static string: literals, `+` of them, templates (expressions become `…`), a getter's return. */
  str(node: t.Node | null | undefined): string | undefined {
    const n = this.resolve(node);
    if (!n) return undefined;
    if (n.type === "StringLiteral") return n.value;
    if (n.type === "TemplateLiteral") return n.quasis.map((q) => q.value.cooked ?? q.value.raw).join("…");
    if (n.type === "BinaryExpression" && n.operator === "+") {
      const l = this.str(n.left);
      const r = this.str(n.right);
      return l !== undefined && r !== undefined ? l + r : undefined;
    }
    return isFunction(n) ? this.str(returned(n)) : undefined;
  }

  /** The array an expression stands for: a literal, a const, `f()` of a function returning one. */
  array(node: t.Node | null | undefined): t.ArrayExpression | undefined {
    const n = this.resolve(node);
    if (n?.type === "ArrayExpression") return n;
    if (n?.type === "CallExpression") {
      const callee = this.resolve(n.callee);
      if (callee && isFunction(callee)) return this.array(returned(callee));
    }
    return undefined;
  }

  /** Names in an array: string literals, `{ name }` objects, `[…strings].map(…)`. */
  strings(node: t.Node | null | undefined): string[] | undefined {
    const n = this.resolve(node);
    if (n?.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee.property, n.callee.computed) === "map") return this.strings(n.callee.object);
    const arr = this.array(n);
    if (!arr) return undefined;
    const out: string[] = [];
    for (const el of arr.elements) {
      if (el?.type === "SpreadElement") out.push(...(this.strings(el.argument) ?? []));
      else {
        const v = this.resolve(el);
        const s = v?.type === "ObjectExpression" ? this.str(prop(v, "name")) : this.str(v);
        if (s !== undefined) out.push(s);
      }
    }
    return out;
  }
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── slash commands ──

export interface SlashCommandInfo {
  name: string;
  aliases: string[];
  description?: string;
  subcommands: string[];
  file: string;
  /** A bundled custom command (`src/extensibility/custom-commands/bundled/`), not a builtin. */
  bundled?: boolean;
}

const COMMAND_NAME_RE = /^[a-z][\w:-]*$/;

/**
 * Commands of every top-level array whose name matches `arrayName` (omp's `BUILTIN_*_SLASH_COMMANDS`,
 * TeleFlock's `OMP_COMMANDS`): object literals, consts naming one, spreads, and factory calls
 * (`speedToggle("fast", "…")` → name and description from the first two arguments).
 */
export function extractSlashCommands(files: SourceFile[], arrayName: RegExp = /SLASH_COMMANDS$/): SlashCommandInfo[] {
  const out: SlashCommandInfo[] = [];
  for (const file of files) {
    const program = parseSource(file.text, file.path);
    if (!program) continue;
    const scope = new Scope(program, file.text);
    for (const [name, init] of scope.consts) {
      if (!arrayName.test(name)) continue;
      for (const el of scope.array(init)?.elements ?? []) collectCommand(el, scope, file.path, out, 0);
    }
  }
  return uniqueBy(out, (c) => c.name);
}

function collectCommand(el: t.Node | null | undefined, scope: Scope, file: string, out: SlashCommandInfo[], depth: number): void {
  if (!el || depth > 4) return;
  if (el.type === "SpreadElement") {
    for (const e of scope.array(el.argument)?.elements ?? []) collectCommand(e, scope, file, out, depth + 1);
    return;
  }
  const node = scope.resolve(el);
  if (node?.type === "ObjectExpression") {
    const command = commandOf(node, scope, file);
    if (command) out.push(command);
  } else if (node?.type === "CallExpression") {
    const [first, second] = node.arguments;
    const obj = scope.resolve(first);
    const command = obj?.type === "ObjectExpression" ? commandOf(obj, scope, file) : undefined;
    const name = command ? undefined : scope.str(first);
    if (command) out.push(command);
    else if (name && COMMAND_NAME_RE.test(name)) out.push({ name, aliases: [], description: scope.str(second), subcommands: [], file });
  }
}

function commandOf(obj: t.ObjectExpression, scope: Scope, file: string): SlashCommandInfo | undefined {
  const name = scope.str(prop(obj, "name"));
  if (!name) return undefined;
  return {
    name,
    aliases: (scope.strings(prop(obj, "aliases")) ?? []).map((a) => a.replace(/:$/, "")),
    description: scope.str(prop(obj, "description")),
    subcommands: scope.strings(prop(obj, "subcommands") ?? prop(obj, "subs")) ?? [],
    file,
  };
}

/** Non-static fields and methods of a class body, by name. */
function classMembers(body: t.ClassBody): Map<string, t.Node | undefined> {
  const members = new Map<string, t.Node | undefined>();
  for (const m of body.body) {
    if (m.type === "ClassProperty" && !m.static) members.set(keyName(m.key, m.computed) ?? "", m.value ?? undefined);
    else if (m.type === "ClassMethod" && !m.static) members.set(keyName(m.key, m.computed) ?? "", m);
  }
  return members;
}

/** Classes with a literal `name` (and `description`) field: omp's bundled custom commands. */
export function extractClassCommands(files: SourceFile[]): SlashCommandInfo[] {
  const out: SlashCommandInfo[] = [];
  for (const file of files) {
    const program = parseSource(file.text, file.path);
    if (!program) continue;
    const scope = new Scope(program, file.text);
    walk(program, (n) => {
      if (n.type !== "ClassBody") return;
      const members = classMembers(n);
      const name = scope.str(members.get("name"));
      if (name && COMMAND_NAME_RE.test(name)) out.push({ name, aliases: [], description: scope.str(members.get("description")), subcommands: [], file: file.path, bundled: true });
    });
  }
  return uniqueBy(out, (c) => c.name);
}

// ── settings ──

export interface SettingDef {
  id: string;
  type?: string;
  /** Source of the default, identifiers resolved to their literal when the file declares them. */
  default?: string;
  /** Enum values (`values`, else the UI's options). */
  values?: string[];
  tab?: string;
  group?: string;
  label?: string;
  description?: string;
  /** Has a row in /settings (`ui`); without one the key is config-file only. */
  ui: boolean;
  file: string;
}

const LITERAL_DEFAULTS: Record<string, true> = {
  StringLiteral: true,
  NumericLiteral: true,
  BooleanLiteral: true,
  NullLiteral: true,
  TemplateLiteral: true,
  ArrayExpression: true,
  ObjectExpression: true,
  UnaryExpression: true,
};

/** Every `register({ id: "…", type, default, values, ui: { tab, group, label, description, options } })` call. */
export function extractSettings(files: SourceFile[]): SettingDef[] {
  const out: SettingDef[] = [];
  for (const file of files) {
    if (!file.text.includes("register(")) continue;
    const program = parseSource(file.text, file.path);
    if (!program) continue;
    const scope = new Scope(program, file.text);
    walk(program, (n) => {
      if (n.type !== "CallExpression" || n.callee.type !== "Identifier" || n.callee.name !== "register") return;
      const obj = scope.resolve(n.arguments[0]);
      if (obj?.type !== "ObjectExpression") return;
      const id = scope.str(prop(obj, "id"));
      if (!id || id.includes("…")) return;
      const ui = scope.resolve(prop(obj, "ui"));
      const uiObj = ui?.type === "ObjectExpression" ? ui : undefined;
      const optionValues: string[] = [];
      for (const o of (uiObj && scope.array(prop(uiObj, "options"))?.elements) ?? []) {
        const v = scope.resolve(o);
        const value = v?.type === "ObjectExpression" ? scope.str(prop(v, "value")) : undefined;
        if (value !== undefined) optionValues.push(value);
      }
      const defaultNode = prop(obj, "default");
      const resolved = scope.resolve(defaultNode);
      out.push({
        id,
        type: scope.str(prop(obj, "type")),
        default: sourceOf(file.text, resolved && LITERAL_DEFAULTS[resolved.type] === true ? resolved : defaultNode, 80) || undefined,
        values: scope.strings(prop(obj, "values")) ?? (optionValues.length ? optionValues : undefined),
        tab: uiObj && scope.str(prop(uiObj, "tab")),
        group: uiObj && scope.str(prop(uiObj, "group")),
        label: uiObj && scope.str(prop(uiObj, "label")),
        description: (uiObj && scope.str(prop(uiObj, "description"))) ?? scope.str(prop(obj, "description")),
        ui: !!uiObj,
        file: file.path,
      });
    });
  }
  return uniqueBy(out, (s) => s.id);
}

// ── tools ──

export interface ToolInfo {
  name: string;
  label?: string;
  file: string;
}

const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;

/**
 * Tool classes (`readonly name = "bash"` beside a `label`), tool object literals (`name`, `label` and
 * `parameters` or `execute`), and `BUILTIN_TOOL_NAMES`.
 */
export function extractTools(files: SourceFile[]): ToolInfo[] {
  const out: ToolInfo[] = [];
  for (const file of files) {
    if (!(/name = "|name: "/.test(file.text) && file.text.includes("label")) && !file.text.includes("BUILTIN_TOOL_NAMES")) continue;
    const program = parseSource(file.text, file.path);
    if (!program) continue;
    const scope = new Scope(program, file.text);
    for (const name of scope.strings(scope.consts.get("BUILTIN_TOOL_NAMES")) ?? []) out.push({ name, file: file.path });
    walk(program, (n) => {
      if (n.type === "ClassBody") {
        const members = classMembers(n);
        const name = scope.str(members.get("name"));
        if (name && TOOL_NAME_RE.test(name) && members.has("label")) out.push({ name, label: scope.str(members.get("label")), file: file.path });
      } else if (n.type === "ObjectExpression") {
        const name = scope.str(prop(n, "name"));
        if (name && TOOL_NAME_RE.test(name) && prop(n, "label") && (prop(n, "parameters") || prop(n, "execute"))) out.push({ name, label: scope.str(prop(n, "label")), file: file.path });
      }
    });
  }
  // A labelled definition beats a bare name from BUILTIN_TOOL_NAMES.
  out.sort((a, b) => Number(!!b.label) - Number(!!a.label));
  return uniqueBy(out, (tool) => tool.name).sort((a, b) => a.name.localeCompare(b.name));
}

// ── declarations ──

export interface Member {
  name: string;
  optional: boolean;
  /** Squashed type text (for methods the signature). */
  type: string;
  method?: boolean;
}

export type DeclKind = "interface" | "type" | "const" | "function" | "class" | "enum";

export interface Decl {
  name: string;
  kind: DeclKind;
  file: string;
  members?: Member[];
  extends?: string[];
  /** Union members: literals, referenced types, `t: "hello"` discriminants. */
  variants?: string[];
  /** Event names of `on(event: "…", …)` overloads. */
  events?: string[];
  /** A const's literal value, a function's signature, an alias's other type. */
  value?: string;
}

const DISCRIMINANTS = ["t", "type", "kind", "op", "event", "cmd", "action", "method"];
const EVENT_METHODS: Record<string, true> = { on: true, once: true, off: true };

/** Exported (or, with `exportedOnly: false`, all) top-level declarations of a .ts or .d.ts file. */
export function extractDecls(text: string, file: string, opts: { exportedOnly?: boolean; names?: RegExp } = {}): Decl[] {
  const program = parseSource(text, file);
  if (!program) return [];
  const out: Decl[] = [];
  for (const statement of program.body) {
    const exported = statement.type === "ExportNamedDeclaration";
    const decl = exported ? statement.declaration : statement;
    if (!decl || (opts.exportedOnly !== false && !exported)) continue;
    for (const d of declsOf(decl, text, file)) if (!opts.names || opts.names.test(d.name)) out.push(d);
  }
  // Overloads and declaration merging: one entry per name.
  const byName = new Map<string, Decl>();
  for (const d of out) {
    const prev = byName.get(d.name);
    if (!prev) byName.set(d.name, d);
    else if (prev.kind === "function" && d.kind === "function" && d.value && prev.value !== d.value) prev.value = [prev.value, d.value].sort().join(" ; ");
    else if (prev.kind === "interface" && d.kind === "interface") prev.members = [...(prev.members ?? []), ...(d.members ?? [])];
  }
  return [...byName.values()];
}

/** The relative module specifiers a file imports or re-exports from (`from "../x.js"`), in order, once each. */
export function relativeImports(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bfrom\s+["'](\.{1,2}\/[^"']+)["']/g)) out.add(m[1]!);
  return [...out];
}

/**
 * `decls` with the members and events their interfaces inherit from `bases` (interfaces of other
 * files, e.g. the relative imports of `decls`' file) added after their own: by name, transitively
 * among `bases`; a generic base's type arguments are ignored, a mapped base such as `Pick<…>` is
 * skipped. Moving members into a base interface of another file (omp 19.4: `ExtensionCommandContext
 * extends SessionControlContext`) then changes nothing. A base declared beside the interface stays
 * apart: its own diff reports its changes once.
 */
export function withInheritedMembers(decls: readonly Decl[], bases: readonly Decl[]): Decl[] {
  const local = new Set(decls.map((d) => d.name));
  const interfaces = new Map<string, Decl>();
  for (const d of bases) if (d.kind === "interface" && !local.has(d.name)) interfaces.set(d.name, d);
  const flat = new Map<string, { members: Member[]; events: string[] }>();
  const resolve = (d: Decl, seen: ReadonlySet<string>): { members: Member[]; events: string[] } => {
    const done = flat.get(d.name);
    if (done) return done;
    const members = [...(d.members ?? [])];
    const names = new Set(members.map((m) => m.name));
    const events = new Set(d.events ?? []);
    for (const heritage of d.extends ?? []) {
      const name = /^([A-Za-z_$][\w$]*)\s*(?:<|$)/.exec(heritage.trim())?.[1];
      const base = name && !seen.has(name) ? interfaces.get(name) : undefined;
      if (!base) continue;
      const inherited = resolve(base, new Set([...seen, base.name]));
      for (const m of inherited.members) {
        if (names.has(m.name)) continue;
        names.add(m.name);
        members.push(m);
      }
      for (const e of inherited.events) events.add(e);
    }
    const out = { members, events: [...events].sort() };
    flat.set(d.name, out);
    return out;
  };
  return decls.map((d) => {
    if (d.kind !== "interface" || !d.extends?.length) return d;
    const { members, events } = resolve(d, new Set([d.name]));
    return { ...d, members, ...(events.length ? { events } : {}) };
  });
}

function declsOf(decl: t.Node, text: string, file: string): Decl[] {
  switch (decl.type) {
    case "TSInterfaceDeclaration": {
      const { members, events } = membersOf(decl.body.body, text);
      return [
        {
          name: decl.id.name,
          kind: "interface",
          file,
          members,
          ...(events.length ? { events } : {}),
          ...(decl.extends?.length ? { extends: decl.extends.map((h) => sourceOf(text, h)) } : {}),
        },
      ];
    }
    case "TSTypeAliasDeclaration": {
      const ta = unwrapType(decl.typeAnnotation);
      const base = { name: decl.id.name, kind: "type" as const, file };
      if (ta.type === "TSTypeLiteral") {
        const { members, events } = membersOf(ta.members, text);
        return [{ ...base, members, ...(events.length ? { events } : {}) }];
      }
      if (ta.type === "TSUnionType") return [{ ...base, variants: [...new Set(ta.types.map((u) => variantOf(u, text)))].sort() }];
      return [{ ...base, value: sourceOf(text, ta) }];
    }
    case "VariableDeclaration":
      return decl.declarations.flatMap((d): Decl[] => {
        if (d.id.type !== "Identifier") return [];
        const init = unwrap(d.init);
        if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
          return [{ name: d.id.name, kind: "function", file, value: clip(squash(text.slice(init.start ?? 0, init.body.start ?? 0)).replace(/\s*=>$/, ""), 400) }];
        const annotation = d.id.typeAnnotation?.type === "TSTypeAnnotation" ? d.id.typeAnnotation.typeAnnotation : undefined;
        return [{ name: d.id.name, kind: "const", file, value: constValue(init, annotation, text) }];
      });
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      if (!decl.id) return [];
      const end = decl.type === "FunctionDeclaration" ? decl.body.start : decl.end;
      return [{ name: decl.id.name, kind: "function", file, value: clip(squash(text.slice(decl.id.end ?? 0, end ?? 0)).replace(/;$/, ""), 400) }];
    }
    case "ClassDeclaration": {
      if (!decl.id) return [];
      const members: Member[] = [];
      for (const m of decl.body.body) {
        if (m.type !== "ClassMethod" && m.type !== "TSDeclareMethod" && m.type !== "ClassProperty") continue;
        const name = keyName(m.key, m.computed);
        if (!name || m.accessibility === "private" || m.accessibility === "protected") continue;
        const method = m.type !== "ClassProperty";
        const type =
          m.type === "ClassProperty" ? sourceOf(text, m.typeAnnotation?.type === "TSTypeAnnotation" ? m.typeAnnotation.typeAnnotation : undefined) : clip(squash(text.slice(m.key.end ?? 0, (m.type === "ClassMethod" ? m.body.start : m.end) ?? 0)).replace(/;$/, ""), 400);
        members.push({ name: m.static ? `static ${name}` : name, optional: !!m.optional, type, ...(method ? { method } : {}) });
      }
      return [{ name: decl.id.name, kind: "class", file, members }];
    }
    case "TSEnumDeclaration":
      return [{ name: decl.id.name, kind: "enum", file, variants: (decl.body?.members ?? decl.members ?? []).map((m) => keyName(m.id) ?? sourceOf(text, m.id)) }];
    default:
      return [];
  }
}

const unwrapType = (ty: t.TSType): t.TSType => (ty.type === "TSParenthesizedType" ? unwrapType(ty.typeAnnotation) : ty);

function membersOf(list: t.TSTypeElement[], text: string): { members: Member[]; events: string[] } {
  const members: Member[] = [];
  const events: string[] = [];
  for (const m of list) {
    if (m.type === "TSMethodSignature") {
      const name = keyName(m.key, m.computed);
      if (!name) continue;
      const first = m.parameters[0];
      const annotation = first?.type === "Identifier" && first.typeAnnotation?.type === "TSTypeAnnotation" ? first.typeAnnotation.typeAnnotation : undefined;
      if (EVENT_METHODS[name] === true && annotation?.type === "TSLiteralType" && annotation.literal.type === "StringLiteral") {
        events.push(annotation.literal.value);
        continue;
      }
      const signature = squash(text.slice(m.key.end ?? 0, m.end ?? 0))
        .replace(/^\?/, "")
        .replace(/[;,]$/, "");
      members.push({ name, optional: !!m.optional, type: clip(signature, 400), method: true });
    } else if (m.type === "TSPropertySignature") {
      const name = keyName(m.key, m.computed);
      if (name) members.push({ name, optional: !!m.optional, type: sourceOf(text, m.typeAnnotation?.typeAnnotation) || "unknown" });
    } else {
      const name = m.type === "TSCallSignatureDeclaration" ? "(call)" : m.type === "TSConstructSignatureDeclaration" ? "(new)" : "[index]";
      members.push({ name, optional: false, type: sourceOf(text, m).replace(/[;,]$/, "") });
    }
  }
  // Overloads: one member, their signatures joined.
  const merged = new Map<string, Member>();
  for (const m of members) {
    const prev = merged.get(m.name);
    if (!prev) merged.set(m.name, { ...m });
    else if (!prev.type.split(" ; ").includes(m.type)) prev.type = [...prev.type.split(" ; "), m.type].sort().join(" ; ");
  }
  return { members: [...merged.values()], events: [...new Set(events)].sort() };
}

function variantOf(ty: t.TSType, text: string): string {
  const u = unwrapType(ty);
  if (u.type === "TSLiteralType" || u.type === "TSTypeReference") return sourceOf(text, u, 80);
  if (u.type === "TSTypeLiteral") return discriminant(u.members, text) ?? `{${u.members.map((m) => ("key" in m ? keyName(m.key) : undefined) ?? "?").join(", ")}}`;
  if (u.type === "TSIntersectionType") {
    for (const part of u.types) {
      const p = unwrapType(part);
      const d = p.type === "TSTypeLiteral" ? discriminant(p.members, text) : undefined;
      if (d) return d;
    }
  }
  return sourceOf(text, u, 80);
}

function discriminant(members: t.TSTypeElement[], text: string): string | undefined {
  for (const key of DISCRIMINANTS) {
    const m = members.find((x): x is t.TSPropertySignature => x.type === "TSPropertySignature" && keyName(x.key) === key);
    const ty = m?.typeAnnotation?.typeAnnotation;
    if (ty && (ty.type === "TSLiteralType" || (ty.type === "TSUnionType" && ty.types.every((x) => x.type === "TSLiteralType")))) return `${key}: ${sourceOf(text, ty)}`;
  }
  return undefined;
}

function literalish(node: t.Node | null | undefined): boolean {
  const n = unwrap(node);
  if (!n) return false;
  switch (n.type) {
    case "NumericLiteral":
    case "StringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
      return true;
    case "TemplateLiteral":
      return n.expressions.length === 0;
    case "UnaryExpression":
      return literalish(n.argument);
    case "BinaryExpression":
      return literalish(n.left) && literalish(n.right);
    case "ArrayExpression":
      return n.elements.length <= 40 && n.elements.every(literalish);
    default:
      return false;
  }
}

function constValue(init: t.Node | undefined, annotation: t.TSType | undefined, text: string): string | undefined {
  if (init && literalish(init)) return sourceOf(text, init, 300);
  if (!init && annotation?.type === "TSLiteralType") return sourceOf(text, annotation);
  return undefined;
}

/** Binds every identifier of a destructuring pattern. */
function patternNames(pattern: t.Node | null | undefined, into: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === "Identifier") into.add(pattern.name);
  else if (pattern.type === "ObjectPattern") for (const p of pattern.properties) patternNames(p.type === "RestElement" ? p.argument : p.value, into);
  else if (pattern.type === "ArrayPattern") for (const e of pattern.elements) patternNames(e, into);
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, into);
  else if (pattern.type === "RestElement") patternNames(pattern.argument, into);
}

/** Names a module exports, and the specifiers of its `export * from`. */
export function extractExports(text: string, path = "module.ts"): { names: string[]; stars: string[] } {
  const names = new Set<string>();
  const stars: string[] = [];
  for (const s of parseSource(text, path)?.body ?? []) {
    if (s.type === "ExportNamedDeclaration") {
      const d = s.declaration;
      if (d?.type === "VariableDeclaration") for (const v of d.declarations) patternNames(v.id, names);
      else if (d && "id" in d && d.id?.type === "Identifier") names.add(d.id.name);
      for (const sp of s.specifiers) {
        const exported = keyName(sp.exported);
        if (exported) names.add(exported);
      }
    } else if (s.type === "ExportDefaultDeclaration") names.add("default");
    else if (s.type === "ExportAllDeclaration") stars.push(s.source.value);
  }
  return { names: [...names].sort(), stars };
}

// ── TeleFlock's own omp imports ──

export interface OmpImport {
  /** `@oh-my-pi/<package>[/<path>]`. */
  specifier: string;
  /** Names the importing code reads from the module, as far as the heuristics can attribute them. */
  names: string[];
  /** Only `import type`: nothing at runtime depends on it. */
  typeOnly: boolean;
  /** A static value import (`import { a } from …`): the whole extension fails to load when it doesn't resolve. */
  static?: boolean;
  files: string[];
}

const IMPORT_WRAPPERS: Record<string, true> = {
  AwaitExpression: true,
  ParenthesizedExpression: true,
  TSAsExpression: true,
  TSSatisfiesExpression: true,
  TSNonNullExpression: true,
  ConditionalExpression: true,
  LogicalExpression: true,
};

/**
 * Static `import { a } from "@oh-my-pi/…"` and dynamic `import("@oh-my-pi/…")`, with the names read
 * from a dynamic import: `(await load(import(x)))?.name`, `const m = await import(x)` then `m.name`,
 * `const [a, b] = await Promise.all([load(import(x)), …])` then `a.name`, `.then((m) => m.name)`,
 * `(await import(x)) as { name: … }`, `need(() => import(x), …, ["name"])` and `need<Shape>(…)` of a
 * shape declared in the file; through `const { name } = m ?? {}`, aliases (`const a = m ?? …`) and
 * the parameter of a function of the file that `m` is passed to.
 */
export function extractOmpImports(files: SourceFile[], prefix = "@oh-my-pi/"): OmpImport[] {
  const found = new Map<string, { names: Set<string>; typeOnly: boolean; static: boolean; files: Set<string> }>();
  const add = (specifier: string, names: Iterable<string>, typeOnly: boolean, file: string, isStatic = false) => {
    const entry = found.get(specifier) ?? { names: new Set<string>(), typeOnly: true, static: false, files: new Set<string>() };
    for (const n of names) entry.names.add(n);
    entry.typeOnly &&= typeOnly;
    entry.static ||= isStatic;
    entry.files.add(file);
    found.set(specifier, entry);
  };
  for (const file of files) {
    if (!file.text.includes(prefix)) continue;
    const program = parseSource(file.text, file.path);
    if (!program) continue;
    const parents = new Map<t.Node, t.Node>();
    walk(program, (n, p) => {
      if (p) parents.set(n, p);
    });
    const context: FileContext = { parents, functions: new Map(), shapes: new Map() };
    for (const s of program.body) {
      const decl = s.type === "ExportNamedDeclaration" ? s.declaration : s;
      if (decl?.type === "FunctionDeclaration" && decl.id) context.functions.set(decl.id.name, decl);
      else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) {
          const init = unwrap(d.init);
          if (d.id.type === "Identifier" && init && isFunction(init)) context.functions.set(d.id.name, init);
        }
      } else if (decl?.type === "TSInterfaceDeclaration") context.shapes.set(decl.id.name, decl.body.body);
      else if (decl?.type === "TSTypeAliasDeclaration" && decl.typeAnnotation.type === "TSTypeLiteral") context.shapes.set(decl.id.name, decl.typeAnnotation.members);
    }
    for (const s of program.body) {
      if (s.type !== "ImportDeclaration" || !s.source.value.startsWith(prefix)) continue;
      const names = s.specifiers.flatMap((sp) => (sp.type === "ImportSpecifier" ? [keyName(sp.imported) ?? ""] : []));
      const typeOnly = s.importKind === "type" || (s.specifiers.length > 0 && s.specifiers.every((sp) => sp.type === "ImportSpecifier" && sp.importKind === "type"));
      add(s.source.value, names, typeOnly, file.path, !typeOnly);
    }
    walk(program, (n) => {
      const source = n.type === "ImportExpression" ? n.source : n.type === "CallExpression" && n.callee.type === "Import" ? n.arguments[0] : undefined;
      if (source?.type === "StringLiteral" && source.value.startsWith(prefix)) add(source.value, namesRead(n, context), false, file.path);
    });
  }
  return [...found.entries()]
    .map(([specifier, e]) => ({ specifier, names: [...e.names].filter(Boolean).sort(), typeOnly: e.typeOnly, ...(e.static ? { static: true } : {}), files: [...e.files].sort() }))
    .sort((a, b) => a.specifier.localeCompare(b.specifier));
}

/** A file's parent links, functions and object shapes (interfaces, type literals), by name. */
interface FileContext {
  parents: Map<t.Node, t.Node>;
  functions: Map<string, t.Function>;
  shapes: Map<string, t.TSTypeElement[]>;
}

function namesRead(imp: t.Node, { parents, functions, shapes }: FileContext): Set<string> {
  const names = new Set<string>();
  const typeLiteralNames = (ty: t.Node | null | undefined) => {
    const members = ty?.type === "TSTypeLiteral" ? ty.members : ty?.type === "TSTypeReference" && ty.typeName.type === "Identifier" ? shapes.get(ty.typeName.name) : undefined;
    for (const m of members ?? []) if ("key" in m) names.add(keyName(m.key, m.computed) ?? "");
  };
  const bound = new Set<t.Node>();
  const bind = (pattern: t.Node | null | undefined, from: t.Node) => {
    if (pattern?.type === "AssignmentPattern") bind(pattern.left, from);
    else if (pattern?.type === "ObjectPattern") {
      for (const p of pattern.properties) if (p.type === "ObjectProperty") names.add(keyName(p.key, p.computed) ?? "");
    } else if (pattern?.type === "Identifier" && !bound.has(pattern)) {
      bound.add(pattern);
      const id = pattern.name;
      const holds = (node: t.Node | null | undefined): boolean => {
        const n = unwrap(node);
        if (n?.type === "LogicalExpression") return holds(n.left) || holds(n.right);
        if (n?.type === "ConditionalExpression") return holds(n.consequent) || holds(n.alternate);
        return n?.type === "Identifier" && n.name === id;
      };
      walk(enclosingFunction(from, parents), (n) => {
        if ((n.type === "MemberExpression" || n.type === "OptionalMemberExpression") && n.object.type === "Identifier" && n.object.name === id) names.add(keyName(n.property, n.computed) ?? "");
        else if (n.type === "VariableDeclarator" && n.id !== pattern && holds(n.init)) bind(n.id, n);
        else if ((n.type === "CallExpression" || n.type === "OptionalCallExpression") && n.callee.type === "Identifier") {
          const fn = functions.get(n.callee.name);
          if (fn)
            n.arguments.forEach((arg, i) => {
              if (holds(arg)) bind(fn.params[i], fn);
            });
        }
      });
    }
  };
  let cur = imp;
  let parent = parents.get(cur);
  // `need(() => import(x), "label", v, ["a", "b"])`, maybe typed `need<{ a(): … }>(…)`.
  if (parent?.type === "ArrowFunctionExpression" && parent.body === cur) {
    const arrow = parent;
    const call = parents.get(arrow);
    if (call?.type === "CallExpression" && call.arguments.some((a) => a === arrow)) {
      for (const arg of call.arguments) if (arg.type === "ArrayExpression") for (const e of arg.elements) if (e?.type === "StringLiteral") names.add(e.value);
      for (const ty of call.typeParameters?.params ?? []) typeLiteralNames(ty);
      cur = call;
      parent = parents.get(cur);
    }
  }
  // Through `await`, parentheses, `as`, conditionals, wrappers taking it first (`load(import(x))`) and
  // `.catch(…)` / `.finally(…)`, which settle to the same module.
  while (parent) {
    if (IMPORT_WRAPPERS[parent.type] === true || (parent.type === "CallExpression" && parent.arguments[0] === cur && parent.callee !== cur)) {
      if (parent.type === "TSAsExpression") typeLiteralNames(parent.typeAnnotation);
      cur = parent;
    } else {
      const call = parents.get(parent);
      const settles = (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && parent.object === cur && /^(catch|finally)$/.test(keyName(parent.property, parent.computed) ?? "");
      if (!settles || !call || (call.type !== "CallExpression" && call.type !== "OptionalCallExpression") || call.callee !== parent) break;
      cur = call;
    }
    parent = parents.get(cur);
  }
  const from = cur;
  if ((parent?.type === "MemberExpression" || parent?.type === "OptionalMemberExpression") && parent.object === from) {
    const property = keyName(parent.property, parent.computed);
    const call = parents.get(parent);
    const callback = call?.type === "CallExpression" || call?.type === "OptionalCallExpression" ? call.arguments[0] : undefined;
    if (property === "then" && callback && isFunction(callback)) bind(callback.params[0], callback.body);
    else if (property) names.add(property);
  } else if (parent?.type === "VariableDeclarator" && parent.init === from) bind(parent.id, parent);
  else if (parent?.type === "ArrayExpression") {
    // `const [a, b] = await Promise.all([…, load(import(x)), …])`
    const index = parent.elements.findIndex((e) => e === from);
    let up = parents.get(parent);
    if (up?.type === "CallExpression" && up.callee.type === "MemberExpression" && keyName(up.callee.property, up.callee.computed) === "all") {
      let p = parents.get(up);
      while (p && IMPORT_WRAPPERS[p.type] === true) {
        up = p;
        p = parents.get(up);
      }
      if (p?.type === "VariableDeclarator" && p.id.type === "ArrayPattern") bind(p.id.elements[index], p);
    }
  }
  names.delete("");
  return names;
}

function enclosingFunction(node: t.Node, parents: Map<t.Node, t.Node>): t.Node {
  let n: t.Node | undefined = node;
  while (n && !isFunction(n) && n.type !== "Program") n = parents.get(n);
  return n ?? node;
}

// ── modules omp serves extensions ──

/**
 * A package compiled and bundled omp serve to extensions (`scripts/legacy-pi-virtual-module.ts`
 * `BUNDLED_PACKAGES`); `rootWildcard`: how much of its root `./*` export (top-level files, nested ones, none).
 */
export interface BundledPackage {
  npmDir: string;
  rootWildcard: "flat" | "nested" | null;
}

export function parseBundledPackages(text: string): BundledPackage[] {
  const program = parseSource(text, "legacy-pi-virtual-module.ts");
  if (!program) return [];
  const scope = new Scope(program, text);
  const out: BundledPackage[] = [];
  for (const el of scope.array(scope.consts.get("BUNDLED_PACKAGES"))?.elements ?? []) {
    const obj = unwrap(el);
    if (obj?.type !== "ObjectExpression") continue;
    const npmDir = scope.str(prop(obj, "npmDir"));
    const wildcard = scope.str(prop(obj, "rootWildcard"));
    if (npmDir) out.push({ npmDir, rootWildcard: wildcard === "flat" || wildcard === "nested" ? wildcard : null });
  }
  return out;
}

/** A served module's source and, from the export's `types` condition, its declarations (package-relative). */
export interface ServedModule {
  file: string;
  types?: string;
}

const SERVED_SOURCE_RE = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;
const UNSERVED_BASENAME_RE = /\.(test|spec|d|d\.json|generated|bench)$/;

function exportTarget(entry: unknown, condition: "import" | "types"): string | undefined {
  if (typeof entry === "string") return condition === "import" ? entry : undefined;
  const value: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, condition) : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * The module keys a compiled or bundled omp serves extensions from one package (`collectBundledPiEntries`):
 * the root, each explicit export, and each file a wildcard export's source pattern matches (a `.js`
 * pattern takes `.ts`/`.tsx`, any other only its own suffix; the root `./*` as `rootWildcard` allows;
 * no `_`/`.` folders, tests or declaration files). `files`: the package's files, package-relative.
 */
export function servedModules(name: string, exportsField: Record<string, unknown>, files: readonly string[], rootWildcard: BundledPackage["rootWildcard"]): Map<string, ServedModule> {
  const served = new Map<string, ServedModule>();
  const add = (key: string, file: string | undefined, types: string | undefined) => {
    if (file === undefined || served.has(key)) return;
    served.set(key, { file: file.replace(/^\.\//, ""), ...(types ? { types: types.replace(/^\.\//, "") } : {}) });
  };
  add(name, exportTarget(exportsField["."], "import"), exportTarget(exportsField["."], "types"));
  const keys = Object.keys(exportsField).filter((k) => k.startsWith("./"));
  for (const k of keys) if (!k.includes("*")) add(`${name}/${k.slice(2)}`, exportTarget(exportsField[k], "import"), exportTarget(exportsField[k], "types"));
  const sorted = [...files].sort();
  for (const k of keys) {
    const source = exportTarget(exportsField[k], "import");
    const star = k.indexOf("*");
    const sourceStar = source?.indexOf("*") ?? -1;
    if (star < 0 || !source || sourceStar < 0 || k.includes("*", star + 1) || source.includes("*", sourceStar + 1) || !source.startsWith("./")) continue;
    const exportPrefix = k.slice(2, star);
    const exportSuffix = k.slice(star + 1);
    const sourcePrefix = source.slice(2, sourceStar);
    const sourceSuffix = source.slice(sourceStar + 1);
    // omp globs inside the prefix as a directory: a partial name finds nothing.
    if (!SERVED_SOURCE_RE.test(sourceSuffix) || (sourcePrefix && !sourcePrefix.endsWith("/"))) continue;
    const root = exportPrefix === "" || exportPrefix === "/";
    if (root && !rootWildcard) continue;
    const suffixes = sourceSuffix === ".js" ? [".ts", ".tsx"] : [sourceSuffix];
    const types = exportTarget(exportsField[k], "types");
    for (const file of sorted) {
      if (!file.startsWith(sourcePrefix)) continue;
      const match = file.slice(sourcePrefix.length);
      const suffix = suffixes.find((s) => match.endsWith(s));
      if (!suffix || (root && rootWildcard === "flat" && match.includes("/"))) continue;
      const base = match.slice(0, -suffix.length);
      const segments = base.split("/");
      const last = segments.at(-1) ?? "";
      if (!last || last === "worker-entry" || UNSERVED_BASENAME_RE.test(last) || segments.some((s) => s.startsWith(".") || s.startsWith("_"))) continue;
      add(`${name}/${exportPrefix}${base}${exportSuffix}`, file, types?.replace("*", base));
    }
  }
  return served;
}

/** omp's `PI_SUBPATH_REMAPS` (`extensibility/plugins/legacy-pi-compat.ts`): old subpaths and where they moved. */
export function parseSubpathRemaps(text: string): [string, string][] {
  const program = parseSource(text, "legacy-pi-compat.ts");
  const init = program ? unwrap(new Scope(program, text).consts.get("PI_SUBPATH_REMAPS")) : undefined;
  const list = init?.type === "NewExpression" ? unwrap(init.arguments[0]) : undefined;
  if (list?.type !== "ArrayExpression") return [];
  return list.elements.flatMap((el): [string, string][] => {
    const pair = unwrap(el);
    const [from, to] = pair?.type === "ArrayExpression" ? pair.elements.map((e) => unwrap(e)) : [];
    return from?.type === "StringLiteral" && to?.type === "StringLiteral" ? [[from.value, to.value]] : [];
  });
}

/** `pi-tui/fuzzy` → `pi-coding-agent/utils/fuzzy`: an exact remap, else the first `from/` prefix. */
export function remapSubpath(rest: string, remaps: readonly [string, string][]): string {
  const exact = remaps.find(([from]) => from === rest);
  if (exact) return exact[1];
  const prefix = remaps.find(([from]) => from.endsWith("/") && rest.startsWith(from));
  return prefix ? `${prefix[1]}${rest.slice(prefix[0].length)}` : rest;
}

// ── declared signatures ──

/** A declaration's comparable shape, from a package's `.d.ts` where it ships one. */
export interface Signature {
  kind: DeclKind;
  /** File (as passed to `moduleShape`) and line of the declaration. */
  file: string;
  line: number;
  /** A function's overloads, a const's type, a class's constructor overloads: `(…)` each. */
  lines: string[];
  /** A class's members (`static x` for statics): signatures or types; a private one is `private`. */
  members?: Record<string, string>;
}

export interface ModuleShape {
  decls: Map<string, Signature>;
  /** `export { a as b } from "./x"` → `b: { from: "./x", name: "a" }`; a local `export { a as b }` has `from: ""`. */
  reexports: Map<string, { from: string; name: string }>;
  stars: string[];
}

/** A module's top-level declarations (exported or not), re-exports and `export *` specifiers. */
export function moduleShape(text: string, file: string): ModuleShape {
  const shape: ModuleShape = { decls: new Map(), reexports: new Map(), stars: [] };
  for (const s of parseSource(text, file)?.body ?? []) {
    if (s.type === "ExportAllDeclaration") shape.stars.push(s.source.value);
    else if (s.type === "ExportNamedDeclaration" && !s.declaration) {
      for (const sp of s.specifiers) {
        const exported = keyName(sp.exported);
        if (exported && sp.type === "ExportSpecifier") shape.reexports.set(exported, { from: s.source?.value ?? "", name: keyName(sp.local) ?? exported });
      }
    } else {
      const decl = s.type === "ExportNamedDeclaration" ? s.declaration : s;
      for (const [name, sig] of decl ? signaturesOf(decl, text, file) : []) {
        const prev = shape.decls.get(name);
        if (!prev) shape.decls.set(name, sig);
        else if (prev.kind === sig.kind) for (const l of sig.lines) if (!prev.lines.includes(l)) prev.lines.push(l);
      }
    }
  }
  return shape;
}

function signaturesOf(decl: t.Node, text: string, file: string): [string, Signature][] {
  const sig = (kind: DeclKind, node: t.Node, lines: string[], members?: Record<string, string>): Signature => ({ kind, file, line: node.loc?.start.line ?? 0, lines, ...(members ? { members } : {}) });
  // Whole signatures are compared (long types differ late); the report shows excerpts.
  const between = (from: number | null | undefined, to: number | null | undefined) => clip(squash(text.slice(from ?? 0, to ?? 0)).replace(/;$/, ""), 4000);
  switch (decl.type) {
    case "FunctionDeclaration":
    case "TSDeclareFunction":
      return decl.id ? [[decl.id.name, sig("function", decl, [between(decl.id.end, decl.type === "FunctionDeclaration" ? decl.body.start : decl.end)])]] : [];
    case "VariableDeclaration":
      return decl.declarations.flatMap((d): [string, Signature][] => {
        if (d.id.type !== "Identifier") return [];
        const init = unwrap(d.init);
        if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") return [[d.id.name, sig("function", d, [between(init.start, init.body.start).replace(/\s*=>$/, "")])]];
        const type = d.id.typeAnnotation?.type === "TSTypeAnnotation" ? sourceOf(text, d.id.typeAnnotation.typeAnnotation, 4000) : "";
        return [[d.id.name, sig("const", d, type ? [type] : [])]];
      });
    case "ClassDeclaration": {
      if (!decl.id) return [];
      const constructors: string[] = [];
      const members: Record<string, string> = {};
      for (const m of decl.body.body) {
        if (m.type !== "ClassMethod" && m.type !== "TSDeclareMethod" && m.type !== "ClassProperty") continue;
        const name = keyName(m.key, m.computed);
        if (!name) continue;
        const shown =
          m.type === "ClassProperty"
            ? sourceOf(text, m.typeAnnotation?.type === "TSTypeAnnotation" ? m.typeAnnotation.typeAnnotation : undefined, 4000) || "unknown"
            : `${m.kind === "get" || m.kind === "set" ? `${m.kind} ` : ""}${between(m.key.end, m.type === "ClassMethod" ? m.body.start : m.end)}`;
        if (m.type !== "ClassProperty" && m.kind === "constructor") constructors.push(shown);
        else {
          const key = m.static ? `static ${name}` : name;
          const value = m.accessibility === "private" ? "private" : shown;
          members[key] = Object.hasOwn(members, key) ? `${members[key]} ; ${value}` : value;
        }
      }
      return [[decl.id.name, sig("class", decl, constructors, members)]];
    }
    case "TSInterfaceDeclaration":
      return [[decl.id.name, sig("interface", decl, [])]];
    case "TSTypeAliasDeclaration":
      return [[decl.id.name, sig("type", decl, [])]];
    case "TSEnumDeclaration":
      return [[decl.id.name, sig("enum", decl, [])]];
    default:
      return [];
  }
}

/** A signature's parameters as `name`, `name?` or `...name` (destructured: `{…}`), from its first top-level `(…)`. */
export function paramShape(signature: string): string[] {
  const params: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < signature.length; i++) {
    const c = signature[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const end = signature.indexOf(c, i + 1);
      i = end < 0 ? signature.length : end;
    } else if (c === "=" && signature[i + 1] === ">") i++;
    else if (c === "(" && depth === 0 && start < 0) {
      start = i + 1;
      depth = 1;
    } else if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c)) {
      depth--;
      if (depth === 0 && start >= 0) {
        params.push(signature.slice(start, i));
        break;
      }
    } else if (c === "," && depth === 1 && start >= 0) {
      params.push(signature.slice(start, i));
      start = i + 1;
    }
  }
  return params
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const m = /^(?:(?:public|private|protected|readonly)\s+)*(\.\.\.)?\s*([\w$]+|\{|\[)[^:?=]*?(\?)?\s*(?::|=|$)/.exec(p);
      const name = m?.[2] === "{" ? "{…}" : m?.[2] === "[" ? "[…]" : (m?.[2] ?? p);
      return `${m?.[1] ?? ""}${name}${m?.[3] || /^[^:]*=/.test(p) ? "?" : ""}`;
    });
}

// ── TeleFlock's uses of names ──

/** Where TeleFlock's code names something: `f(…)` / `x.f(…)` calls, `new F(…)`, `x.f` reads, `"f" in x` tests. */
export interface Use {
  file: string;
  line: number;
  how: "call" | "new" | "read" | "in";
  /** Arguments of a call. */
  args?: number;
}

/** Every called, constructed, read or `in`-tested name in the files, by name. */
export function usesOf(files: SourceFile[]): Map<string, Use[]> {
  const uses = new Map<string, Use[]>();
  const add = (name: string | undefined, use: Use) => {
    if (!name) return;
    const list = uses.get(name);
    if (list) list.push(use);
    else uses.set(name, [use]);
  };
  for (const f of files) {
    const program = parseSource(f.text, f.path);
    if (!program) continue;
    const callees = new Set<t.Node>();
    walk(program, (n) => {
      const line = n.loc?.start.line ?? 0;
      if (n.type === "CallExpression" || n.type === "OptionalCallExpression" || n.type === "NewExpression") {
        const callee = unwrap(n.callee);
        const use: Use = { file: f.path, line, how: n.type === "NewExpression" ? "new" : "call", args: n.arguments.length };
        if (callee?.type === "Identifier") add(callee.name, use);
        else if (callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression") {
          callees.add(callee);
          add(keyName(callee.property, callee.computed), use);
        }
      } else if ((n.type === "MemberExpression" || n.type === "OptionalMemberExpression") && !callees.has(n)) add(keyName(n.property, n.computed), { file: f.path, line, how: "read" });
      else if (n.type === "BinaryExpression" && n.operator === "in" && n.left.type === "StringLiteral") add(n.left.value, { file: f.path, line, how: "in" });
    });
  }
  return uses;
}

// ── omp's command line, as tf-hostd uses it ──

export interface CliRules {
  /** Flags omp's root parser knows. */
  flags: string[];
  /** Flag pairs it refuses together, with its message. */
  conflicts: { flag: string; other: string; message: string }[];
}

const FLAG_RE = /^-{1,2}[A-Za-z][\w-]*$/;
const FLAG_IN_TEXT_RE = /(?<![\w-])-{1,2}[A-Za-z][\w-]*/g;

/** The flag pairs a `CliUsageError` message refuses: `--a cannot be combined with --b or -c`, `--a and --b cannot be combined`, `--a requires … (not --b or --c)`. */
export function conflictPairs(message: string): [string, string][] {
  const subject = /^-{1,2}[A-Za-z][\w-]*/.exec(message)?.[0];
  if (!subject) return [];
  const scope = message.includes("cannot be combined") ? message.slice(subject.length) : /\((?:not|no) ([^)]*)\)/.exec(message)?.[1];
  const others = new Set([...(scope ?? "").matchAll(FLAG_IN_TEXT_RE)].map((m) => m[0]));
  others.delete(subject);
  return [...others].map((other): [string, string] => [subject, other]);
}

/** omp's root command line from `src/cli/args.ts` (flags it compares, `CliUsageError` conflicts) and `src/cli/flag-tables.ts` (its value flags). */
export function extractCliRules(files: SourceFile[]): CliRules {
  const flags = new Set<string>();
  const conflicts: CliRules["conflicts"] = [];
  for (const f of files) {
    const program = parseSource(f.text, f.path);
    if (!program) continue;
    const table = f.path.endsWith("flag-tables.ts");
    walk(program, (n) => {
      if (table && n.type === "StringLiteral" && FLAG_RE.test(n.value)) flags.add(n.value);
      else if (n.type === "BinaryExpression" && (n.operator === "===" || n.operator === "==")) {
        for (const side of [n.left, n.right]) if (side.type === "StringLiteral" && FLAG_RE.test(side.value)) flags.add(side.value);
      } else if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee.property) === "startsWith") {
        const arg = n.arguments[0];
        if (arg?.type === "StringLiteral" && /^--[A-Za-z][\w-]*=$/.test(arg.value)) flags.add(arg.value.slice(0, -1));
      } else if (n.type === "NewExpression" && n.callee.type === "Identifier" && n.callee.name === "CliUsageError") {
        const arg = n.arguments[0];
        const message = arg?.type === "StringLiteral" ? arg.value : arg?.type === "TemplateLiteral" && !arg.expressions.length ? arg.quasis.map((q) => q.value.cooked ?? q.value.raw).join("") : undefined;
        if (message) for (const [flag, other] of conflictPairs(message)) conflicts.push({ flag, other, message });
      }
    });
  }
  return { flags: [...flags].sort(), conflicts };
}

/** An omp command line tf-hostd builds: a Rust function naming omp, and the flag-shaped strings in it. */
export interface OmpCommandLine {
  file: string;
  fn: string;
  line: number;
  /** `--name` / `-x` literals (`--name=value` cut at `=`), with their lines. */
  flags: { flag: string; line: number }[];
}

/** Rust source with comments, string and char literals blanked (offsets and lines kept), and the string literals. */
function lexRust(text: string): { masked: string; strings: { value: string; at: number }[] } {
  const strings: { value: string; at: number }[] = [];
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  let masked = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const word = /\w/.test(text[i - 1] ?? "");
    const raw = word ? null : /^b?r(#*)"/.exec(text.slice(i, i + 32));
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const j = end < 0 ? text.length : end;
      masked += blank(text.slice(i, j));
      i = j;
    } else if (c === "/" && text[i + 1] === "*") {
      let j = i + 2;
      for (let depth = 1; j < text.length && depth > 0; ) {
        if (text.startsWith("/*", j)) {
          depth++;
          j += 2;
        } else if (text.startsWith("*/", j)) {
          depth--;
          j += 2;
        } else j++;
      }
      masked += blank(text.slice(i, j));
      i = j;
    } else if (raw) {
      const open = i + raw[0].length;
      const close = text.indexOf(`"${raw[1]}`, open);
      const end = close < 0 ? text.length : close;
      strings.push({ value: text.slice(open, end), at: open });
      masked += text.slice(i, open) + blank(text.slice(open, end)) + text.slice(end, end + 1 + raw[1]!.length);
      i = end + 1 + raw[1]!.length;
    } else if (c === '"' || (c === "b" && text[i + 1] === '"' && !word)) {
      const open = i + (c === '"' ? 1 : 2);
      let j = open;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      strings.push({ value: text.slice(open, j), at: open });
      masked += text.slice(i, open) + blank(text.slice(open, j)) + '"';
      i = j + 1;
    } else {
      // A char literal ('x', '\n', '\''), not a lifetime ('a).
      const ch = c === "'" ? /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'\n])'/.exec(text.slice(i, i + 12)) : null;
      masked += ch ? `'${blank(ch[0].slice(1, -1))}'` : c;
      i += ch ? ch[0].length : 1;
    }
  }
  return { masked, strings };
}

/** The index of the `}` closing the `{` at `open` in blanked Rust source. */
function closingBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}" && --depth === 0) return i;
  }
  return masked.length;
}

/** A Rust function of tf-hostd that names omp: its body's span in the blanked source, and its file's string literals. */
interface OmpFunction {
  fn: string;
  line: number;
  /** The body's `{` and `}`. */
  brace: number;
  end: number;
  masked: string;
  strings: { value: string; at: number }[];
  lineOf(at: number): number;
}

/**
 * Each Rust function whose doc comment or body names omp. `#[test]` functions and `#[cfg(test)]`
 * modules are left out; a nested function counts as its outer one.
 */
function* ompFunctions(f: SourceFile): Generator<OmpFunction> {
  const { masked, strings } = lexRust(f.text);
  const lineStarts = [0];
  for (let i = f.text.indexOf("\n"); i >= 0; i = f.text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineOf = (at: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const skipped: [number, number][] = [];
  for (const m of masked.matchAll(/#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g)) skipped.push([m.index, closingBrace(masked, m.index + m[0].length - 1)]);
  let lastEnd = -1;
  for (const m of masked.matchAll(/\bfn\s+([A-Za-z_]\w*)/g)) {
    const at = m.index;
    if (at < lastEnd || skipped.some(([s, e]) => at >= s && at <= e)) continue;
    // The body: the first `{` outside the signature's parentheses and brackets (`-> [&str; 8]`); `;` first is a declaration.
    let brace = -1;
    for (let i = at, depth = 0; i < masked.length; i++) {
      const c = masked[i];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (depth === 0 && (c === "{" || c === ";")) {
        if (c === "{") brace = i;
        break;
      }
    }
    if (brace < 0) continue;
    const end = closingBrace(masked, brace);
    lastEnd = end;
    // The attribute and doc lines right above the function.
    const head: string[] = [];
    for (let l = lineOf(at) - 2; l >= 0; l--) {
      const line = f.text.slice(lineStarts[l], (lineStarts[l + 1] ?? f.text.length + 1) - 1);
      if (!/^\s*(\/\/\/|\/\/!|#!?\[)/.test(line)) break;
      head.push(line);
    }
    if (head.some((h) => /#\[(?:(?:[\w:]+::)?test\b|cfg\(test\))/.test(h)) || !/\bomp\b/i.test(`${head.join("\n")}\n${f.text.slice(at, end)}`)) continue;
    yield { fn: m[1]!, line: lineOf(at), brace, end, masked, strings, lineOf };
  }
}

/**
 * tf-hostd's omp command lines: each Rust function whose doc comment or body names omp, with the
 * flag-shaped string literals in it (`"--mode"`, `"-e"`, `"--resume=…"`).
 */
export function ompCommandLines(files: SourceFile[]): OmpCommandLine[] {
  const out: OmpCommandLine[] = [];
  for (const f of files) {
    for (const { fn, line, brace, end, strings, lineOf } of ompFunctions(f)) {
      const flags = strings.flatMap((s) => {
        const flag = s.at > brace && s.at < end ? /^(-{1,2}[A-Za-z][\w-]*)(?:=[\s\S]*)?$/.exec(s.value)?.[1] : undefined;
        return flag ? [{ flag, line: lineOf(s.at) }] : [];
      });
      if (flags.length) out.push({ file: f.path, fn, line, flags });
    }
  }
  return out;
}

/** A tf-hostd call site running an omp command with `--json`, whose output it parses. */
export interface OmpJsonCall {
  file: string;
  fn: string;
  /** The `"--json"` literal's line. */
  line: number;
  /** omp's subcommand words: `ps`, `ps info`, `config list`. */
  command: string;
}

/**
 * tf-hostd's omp `--json` call sites: in each function naming omp, every `"--json"` literal and the
 * omp subcommand of its argv: the first of `commands` (omp's `src/commands/` names) among the
 * literals of the bracketed list holding it (`&["config", "list", "--json"]`), else the last one
 * before it in the function (an argv built up with `push`), and the next literal when it is a plain
 * word (`list`, `info`).
 */
export function ompJsonCalls(files: SourceFile[], commands: ReadonlySet<string>): OmpJsonCall[] {
  const out: OmpJsonCall[] = [];
  for (const f of files) {
    for (const { fn, brace, end, masked, strings, lineOf } of ompFunctions(f)) {
      const inBody = strings.filter((s) => s.at > brace && s.at < end);
      for (const json of inBody.filter((s) => s.value === "--json")) {
        // The innermost `[` still open before the literal, unless a statement or block boundary comes first.
        let open = -1;
        for (let i = json.at - 2, depth = 0; i > brace && open < 0; i--) {
          const c = masked[i];
          if (c === "]") depth++;
          else if (c === "[" && depth-- === 0) open = i;
          else if (c === ";" || c === "{" || c === "}") break;
        }
        const close = open < 0 ? -1 : closingBracket(masked, open);
        const argv = open < 0 ? inBody.filter((s) => s.at < json.at) : inBody.filter((s) => s.at > open && s.at < close);
        const first = open < 0 ? argv.findLastIndex((s) => commands.has(s.value)) : argv.findIndex((s) => commands.has(s.value));
        if (first < 0) continue;
        const next = argv[first + 1]?.value;
        const command = next !== undefined && next !== "--json" && /^[a-z][a-z-]*$/.test(next) ? `${argv[first]!.value} ${next}` : argv[first]!.value;
        out.push({ file: f.path, fn, line: lineOf(json.at), command });
      }
    }
  }
  return out;
}

/** The index of the `]` closing the `[` at `open` in blanked Rust source. */
function closingBracket(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "[") depth++;
    else if (masked[i] === "]" && --depth === 0) return i;
  }
  return masked.length;
}

// ── omp's JSON output that tf-hostd parses ──

/** A declaration or function of an omp package. */
export interface OmpSymbol {
  /** Package name without its scope; the coding agent when omitted. */
  package?: string;
  /** Package-relative source file. */
  file: string;
  name: string;
}

/** An omp command whose `--json` output tf-hostd parses, and what in omp shapes that output. */
export interface JsonOutput {
  /** How tf-hostd runs it. */
  command: string;
  /** The subcommands it covers (`ps`, `config list`): a call site whose subcommand starts with one of them. */
  argv: string[];
  /** tf-hostd's parser: a field counts as read when this file names it (Rust spells it snake_case). */
  parser: string;
  area: string;
  /** Declarations the output carries, and every type their fields name (same file, relative imports). */
  types?: OmpSymbol[];
  /** Functions printing an inline shape: the keys of the objects they `JSON.stringify`, else of the object they return. */
  printers?: OmpSymbol[];
}

/**
 * The omp commands whose JSON tf-hostd parses (`--json` call sites in `crates/tf-hostd/src`), and
 * the omp declarations behind each. A call site no entry covers is reported (`unwatched`), and so
 * is an entry no call site uses any more.
 */
export const JSON_OUTPUTS: readonly JsonOutput[] = [
  {
    command: "omp ps --all --json; omp ps stop|kill|restart|info <id> --json",
    argv: ["ps"],
    parser: "crates/tf-hostd/src/ops/services.rs",
    area: "jobs",
    types: [
      { file: "src/cli/ps-model.ts", name: "PsBoard" },
      { file: "src/daemon/daemon-types.ts", name: "UnitSnapshot" },
    ],
    printers: [{ file: "src/cli/ps-cli.ts", name: "runAction" }],
  },
  {
    command: "omp config list [--scope global] --json",
    argv: ["config list"],
    parser: "crates/tf-hostd/src/ops/omp_config.rs",
    area: "settings",
    printers: [{ file: "src/cli/config-cli.ts", name: "printEntries" }],
  },
  {
    command: "omp config get <key> --json",
    argv: ["config get"],
    parser: "crates/tf-hostd/src/ops/omp_config.rs",
    area: "settings",
    printers: [{ file: "src/cli/config-cli.ts", name: "handleGet" }],
  },
  {
    command: "omp usage [--history] --json",
    argv: ["usage"],
    parser: "crates/tf-hostd/src/ops/limits.rs",
    area: "models",
    types: [
      { package: "pi-ai", file: "src/usage.ts", name: "UsageReport" },
      { package: "pi-ai", file: "src/usage.ts", name: "UsageHistoryEntry" },
    ],
    printers: [{ file: "src/cli/usage-cli.ts", name: "runUsageCommand" }],
  },
  {
    command: "omp auth-broker list --json",
    argv: ["auth-broker list"],
    parser: "crates/tf-hostd/src/ops/accounts.rs",
    area: "models",
    printers: [{ file: "src/cli/auth-broker-cli.ts", name: "runList" }],
  },
  {
    command: "omp models --json",
    argv: ["models"],
    parser: "crates/tf-hostd/src/ops/host.rs",
    area: "models",
    printers: [
      { file: "src/cli/models-cli.ts", name: "renderProviderModels" },
      { file: "src/cli/models-cli.ts", name: "toModelJson" },
    ],
  },
  {
    command: "omp gc --json [--apply] …",
    argv: ["gc"],
    parser: "crates/tf-hostd/src/ops/cleanup/storage.rs",
    area: "sessions",
    types: [{ file: "src/cli/gc-cli.ts", name: "GcResult" }],
  },
];

/** What one omp version declares behind an output: the declarations and printed shapes found, and the roots it lacks. */
export interface JsonShape {
  decls: Decl[];
  /** Roots and printers (`name`) this version doesn't have. */
  missing: string[];
}

/** Type names TypeScript and the platform declare, never followed. */
const BUILTIN_TYPES: Record<string, true> = Object.fromEntries(
  ["Array", "ReadonlyArray", "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract", "NonNullable", "ReturnType", "Parameters", "Awaited", "Promise", "Map", "Set", "ReadonlyMap", "ReadonlySet", "Date", "RegExp", "Error", "Uint8Array", "Buffer"].map((n) => [n, true]),
);

/** A file's relative imports and re-exports: local name → the specifier and the name it has there; `export *` specifiers. */
interface RelativeBindings {
  names: Map<string, { from: string; name: string }>;
  stars: string[];
}

function relativeBindings(text: string, path: string): RelativeBindings {
  const names = new Map<string, { from: string; name: string }>();
  const stars: string[] = [];
  for (const s of parseSource(text, path)?.body ?? []) {
    if (s.type === "ImportDeclaration" && s.source.value.startsWith(".")) {
      for (const sp of s.specifiers) if (sp.type === "ImportSpecifier") names.set(sp.local.name, { from: s.source.value, name: keyName(sp.imported) ?? sp.local.name });
    } else if (s.type === "ExportNamedDeclaration" && s.source?.value.startsWith(".")) {
      for (const sp of s.specifiers) if (sp.type === "ExportSpecifier") names.set(keyName(sp.exported) ?? sp.local.name, { from: s.source.value, name: sp.local.name });
    } else if (s.type === "ExportAllDeclaration" && s.source.value.startsWith(".")) stars.push(s.source.value);
  }
  return { names, stars };
}

/**
 * The declarations behind `roots` in one omp version: each root and every type its fields, variants
 * and aliases name, resolved in the declaring file, then through its relative imports and re-exports
 * (transitively); names declared elsewhere (another package, the platform) are not followed. `read`
 * gives a package file's text (undefined when it doesn't exist). Declarations keep their package in
 * `file` (`pi-ai/src/usage.ts`) outside the coding agent.
 */
export function typeClosure(roots: readonly OmpSymbol[], read: (pkg: string, file: string) => string | undefined): JsonShape {
  type Loaded = { decls: Map<string, Decl>; bindings: RelativeBindings } | undefined;
  const files = new Map<string, Loaded>();
  const load = (pkg: string, file: string): Loaded => {
    const id = `${pkg}:${file}`;
    if (files.has(id)) return files.get(id);
    const text = read(pkg, file);
    const shown = pkg === "pi-coding-agent" ? file : `${pkg}/${file}`;
    const loaded = text === undefined ? undefined : { decls: new Map(extractDecls(text, shown, { exportedOnly: false }).map((d) => [d.name, d])), bindings: relativeBindings(text, file) };
    files.set(id, loaded);
    return loaded;
  };
  // `./x.js`, `../a/b` → the package file it names.
  const target = (pkg: string, from: string, spec: string): string | undefined => {
    const parts = from.split("/").slice(0, -1);
    for (const p of spec.replace(/\.(js|ts|tsx)$/, "").split("/")) {
      if (p === "..") parts.pop();
      else if (p !== ".") parts.push(p);
    }
    const stem = parts.join("/");
    return [`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find((f) => load(pkg, f) !== undefined);
  };
  const resolve = (pkg: string, file: string, name: string, depth = 0): { decl: Decl; file: string } | undefined => {
    const loaded = load(pkg, file);
    if (!loaded || depth > 8) return undefined;
    const decl = loaded.decls.get(name);
    if (decl) return { decl, file };
    const bound = loaded.bindings.names.get(name);
    const via = bound && target(pkg, file, bound.from);
    if (bound && via) return resolve(pkg, via, bound.name, depth + 1);
    for (const star of loaded.bindings.stars) {
      const starred = target(pkg, file, star);
      const found = starred && resolve(pkg, starred, name, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  const decls = new Map<string, Decl>();
  const missing: string[] = [];
  const queue = roots.map((r) => ({ pkg: r.package ?? "pi-coding-agent", file: r.file, name: r.name, root: true }));
  for (let item = queue.shift(); item; item = queue.shift()) {
    const found = resolve(item.pkg, item.file, item.name);
    if (!found) {
      if (item.root) missing.push(item.name);
      continue;
    }
    if (decls.has(found.decl.name)) continue;
    decls.set(found.decl.name, found.decl);
    const d = found.decl;
    const named = [...(d.members ?? []).filter((m) => !m.method).map((m) => m.type), ...(d.variants ?? []), ...(d.extends ?? []), d.value ?? ""].join(" ");
    for (const m of named.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) if (BUILTIN_TYPES[m[0]] !== true) queue.push({ pkg: item.pkg, file: found.file, name: m[0], root: false });
  }
  return { decls: [...decls.values()], missing };
}

/** Members of an object literal: `key: value` (the value's source as the type), `...spread`. */
function objectMembers(obj: t.ObjectExpression, text: string): Member[] {
  return obj.properties.flatMap((p): Member[] => {
    if (p.type === "SpreadElement") return [{ name: `...${sourceOf(text, p.argument, 80)}`, optional: false, type: "spread" }];
    const name = keyName(p.key, p.computed);
    if (!name) return [];
    return [{ name, optional: false, type: p.type === "ObjectMethod" ? "method" : sourceOf(text, p.value, 160) }];
  });
}

/**
 * The members of an object an expression evaluates to, where its source says: an object literal; a
 * conditional's both branches; `xs.map(x => ({…}))`; a variable of the function, by its annotation
 * or its initializer. Undefined for anything else.
 */
function shapeMembers(node: t.Node | null | undefined, fn: t.Node, text: string, depth = 0): Member[] | undefined {
  const n = unwrap(node);
  if (!n || depth > 4) return undefined;
  if (n.type === "ObjectExpression") return objectMembers(n, text);
  if (n.type === "ConditionalExpression") {
    const both = [...(shapeMembers(n.consequent, fn, text, depth + 1) ?? []), ...(shapeMembers(n.alternate, fn, text, depth + 1) ?? [])];
    return both.length ? uniqueBy(both, (m) => m.name) : undefined;
  }
  if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee.property) === "map") {
    const f = unwrap(n.arguments[0]);
    return f && isFunction(f) ? shapeMembers(returned(f), fn, text, depth + 1) : undefined;
  }
  if (n.type === "Identifier") {
    let shape: Member[] | undefined;
    walk(fn, (x) => {
      if (shape || x.type !== "VariableDeclarator" || x.id.type !== "Identifier" || x.id.name !== n.name) return;
      const annotation = x.id.typeAnnotation?.type === "TSTypeAnnotation" ? x.id.typeAnnotation.typeAnnotation : undefined;
      shape = annotation ? [{ name: "(type)", optional: false, type: sourceOf(text, annotation, 400) }] : shapeMembers(x.init, fn, text, depth + 1);
    });
    return shape;
  }
  return undefined;
}

/**
 * The JSON a function prints, by its source: one declaration per `JSON.stringify(…)` in it
 * (`fn() JSON`, then `#2`, `#3`, … in source order) with the members of the object it prints, else
 * one for the object it returns (`fn() returns`). Undefined when the file has no such function.
 */
export function printedShapes(text: string, file: string, fn: string): Decl[] | undefined {
  const program = parseSource(text, file);
  if (!program) return undefined;
  let found: t.Function | undefined;
  walk(program, (n) => {
    if (found) return false;
    const named =
      (n.type === "FunctionDeclaration" && n.id?.name === fn) ||
      ((n.type === "ClassMethod" || n.type === "ObjectMethod") && keyName(n.key, n.computed) === fn) ||
      (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.id.name === fn && !!n.init && isFunction(unwrap(n.init) ?? n.init));
    if (!named) return;
    found = (n.type === "VariableDeclarator" ? unwrap(n.init) : n) as t.Function;
    return false;
  });
  if (!found) return undefined;
  const body = found;
  const out: Decl[] = [];
  walk(body, (n) => {
    if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression" || n.callee.object.type !== "Identifier" || n.callee.object.name !== "JSON" || keyName(n.callee.property) !== "stringify") return;
    const members = shapeMembers(n.arguments[0], body, text);
    out.push({ name: `${fn}() JSON${out.length ? ` #${out.length + 1}` : ""}`, kind: "type", file, ...(members ? { members } : { value: sourceOf(text, n.arguments[0], 200) }) });
    return false;
  });
  if (out.length) return out;
  const members = shapeMembers(returned(body), body, text);
  return [{ name: `${fn}() returns`, kind: "type", file, ...(members ? { members } : { value: sourceOf(text, returned(body), 200) }) }];
}

// ───────────────────────────── diffs ─────────────────────────────

export interface Diff<T> {
  added: T[];
  removed: T[];
  /** Present in both, `compare` found differences (one line each). */
  changed: { before: T; after: T; changes: string[] }[];
}

function diffBy<T>(before: T[], after: T[], key: (item: T) => string, compare: (a: T, b: T) => string[] = () => []): Diff<T> {
  const old = new Map(before.map((b) => [key(b), b]));
  const now = new Map(after.map((a) => [key(a), a]));
  const changed: Diff<T>["changed"] = [];
  for (const a of after) {
    const b = old.get(key(a));
    const changes = b ? compare(b, a) : [];
    if (b && changes.length) changed.push({ before: b, after: a, changes });
  }
  return { added: after.filter((a) => !old.has(key(a))), removed: before.filter((b) => !now.has(key(b))), changed };
}

function setDiff(before: Iterable<string> = [], after: Iterable<string> = []): { added: string[]; removed: string[] } {
  const b = new Set(before);
  const a = new Set(after);
  return { added: [...a].filter((x) => !b.has(x)), removed: [...b].filter((x) => !a.has(x)) };
}

function listChange(what: string, before?: Iterable<string>, after?: Iterable<string>): string[] {
  const { added, removed } = setDiff(before, after);
  const fmt = (xs: string[]) => xs.map(code).join(", ");
  return [...(added.length ? [`${what} + ${fmt(added)}`] : []), ...(removed.length ? [`${what} − ${fmt(removed)}`] : [])];
}

/** Inline code that survives backticks in the text. */
const code = (text: string): string => (text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);

/** Long values that differ in a few words: just the differing stretch of each, with some context. */
export function excerpts(before: string, after: string, max = 140): [string, string] {
  if (before.length <= max && after.length <= max) return [before, after];
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  const cut = (x: string) => {
    const start = Math.max(0, p - 30);
    const end = Math.min(x.length, x.length - s + 30);
    return `${start > 0 ? "…" : ""}${x.slice(start, end)}${end < x.length ? "…" : ""}`;
  };
  return [clip(cut(before), max), clip(cut(after), max)];
}

function valueChange(what: string, before?: string, after?: string): string[] {
  if (before === after) return [];
  if (before === undefined || after === undefined) return [`${what}: ${before === undefined ? "—" : code(clip(before, 140))} → ${after === undefined ? "—" : code(clip(after, 140))}`];
  const [b, a] = excerpts(before, after);
  return [`${what}: ${code(b)} → ${code(a)}`];
}

export const diffCommands = (before: SlashCommandInfo[], after: SlashCommandInfo[]): Diff<SlashCommandInfo> =>
  diffBy(before, after, (c) => c.name, (b, a) => [...listChange("aliases", b.aliases, a.aliases), ...listChange("subcommands", b.subcommands, a.subcommands), ...valueChange("description", b.description, a.description)]);

export const diffSettings = (before: SettingDef[], after: SettingDef[]): Diff<SettingDef> =>
  diffBy(before, after, (s) => s.id, (b, a) => [
    ...valueChange("type", b.type, a.type),
    ...valueChange("default", b.default, a.default),
    ...listChange("values", b.values, a.values),
    ...(b.ui !== a.ui ? [a.ui ? "now in /settings" : "no longer in /settings"] : []),
    ...valueChange("label", b.label, a.label),
    ...valueChange("description", b.description, a.description),
  ]);

export interface DeclChange {
  name: string;
  kind: DeclKind;
  file: string;
  membersAdded: Member[];
  membersRemoved: Member[];
  membersChanged: { name: string; before: string; after: string }[];
  variantsAdded: string[];
  variantsRemoved: string[];
  eventsAdded: string[];
  eventsRemoved: string[];
  /** Value, signature, alias text, kind or `extends` changes, one line each. */
  other: string[];
}

export interface DeclDiff {
  added: Decl[];
  removed: Decl[];
  changed: DeclChange[];
}

export function diffDecls(before: Decl[], after: Decl[]): DeclDiff {
  const d = diffBy(before, after, (x) => x.name, () => ["?"]);
  const changed: DeclChange[] = [];
  for (const { before: b, after: a } of d.changed) {
    const members = diffBy(b.members ?? [], a.members ?? [], (m) => m.name, (x, y) => (x.type !== y.type || x.optional !== y.optional ? ["type"] : []));
    const variants = setDiff(b.variants, a.variants);
    const events = setDiff(b.events, a.events);
    const other = [
      ...(b.kind !== a.kind ? [`kind: ${b.kind} → ${a.kind}`] : []),
      ...valueChange(a.kind === "function" ? "signature" : a.kind === "const" ? "value" : "type", b.value, a.value),
      ...listChange("extends", b.extends, a.extends),
    ];
    const membersChanged = members.changed.map((c) => ({ name: c.after.name, before: `${c.before.optional ? "?: " : ": "}${c.before.type}`, after: `${c.after.optional ? "?: " : ": "}${c.after.type}` }));
    if (!members.added.length && !members.removed.length && !membersChanged.length && !variants.added.length && !variants.removed.length && !events.added.length && !events.removed.length && !other.length) continue;
    changed.push({
      name: a.name,
      kind: a.kind,
      file: a.file,
      membersAdded: members.added,
      membersRemoved: members.removed,
      membersChanged,
      variantsAdded: variants.added,
      variantsRemoved: variants.removed,
      eventsAdded: events.added,
      eventsRemoved: events.removed,
      other,
    });
  }
  return { added: d.added, removed: d.removed, changed };
}

// ── RPC schema (`src/modes/rpc/wire/rpc-wire.schema.json`) ──

export interface RpcCommandInfo {
  name: string;
  doc?: string;
  params?: string;
  result?: string;
}

export interface RpcDefInfo {
  name: string;
  props: string[];
  required: string[];
  enum: string[];
  variants: string[];
}

export interface RpcSchema {
  commands: RpcCommandInfo[];
  defs: RpcDefInfo[];
}

type JsonObject = Record<string, unknown>;
const asObject = (v: unknown): JsonObject | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as JsonObject) : undefined);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Commands of `x-rpc.commands` and the shape of every `$defs` entry (properties, required, enum, union variants). */
export function summarizeRpcSchema(schema: unknown): RpcSchema {
  const root = asObject(schema) ?? {};
  const variant = (v: unknown): string => {
    const o = asObject(v);
    const ref = asString(o?.$ref);
    if (ref) return ref.replace(/^#\/(\$defs|definitions)\//, "");
    const props = asObject(o?.properties);
    for (const key of DISCRIMINANTS) {
      const c = asObject(props?.[key])?.const;
      if (typeof c === "string") return `${key}: "${c}"`;
    }
    return o && "const" in o ? JSON.stringify(o.const) : JSON.stringify(v).slice(0, 60);
  };
  const defs = Object.entries(asObject(root.$defs) ?? asObject(root.definitions) ?? {}).map(([name, raw]): RpcDefInfo => {
    const d = asObject(raw) ?? {};
    return {
      name,
      props: Object.keys(asObject(d.properties) ?? {}).sort(),
      required: asArray(d.required).map(String).sort(),
      enum: asArray(d.enum).map(String).sort(),
      variants: [...new Set(asArray(d.oneOf ?? d.anyOf).map(variant))].sort(),
    };
  });
  const commands = asArray(asObject(root["x-rpc"])?.commands).flatMap((raw): RpcCommandInfo[] => {
    const c = asObject(raw);
    const name = asString(c?.name);
    return name ? [{ name, doc: asString(c?.doc), params: asString(c?.params), result: asString(c?.result) }] : [];
  });
  return { commands, defs };
}

export const diffRpcCommands = (before: RpcCommandInfo[], after: RpcCommandInfo[]): Diff<RpcCommandInfo> =>
  diffBy(before, after, (c) => c.name, (b, a) => [...valueChange("params", b.params, a.params), ...valueChange("result", b.result, a.result)]);

export const diffRpcDefs = (before: RpcDefInfo[], after: RpcDefInfo[]): Diff<RpcDefInfo> =>
  diffBy(before, after, (d) => d.name, (b, a) => [...listChange("properties", b.props, a.props), ...listChange("required", b.required, a.required), ...listChange("enum", b.enum, a.enum), ...listChange("variants", b.variants, a.variants)]);

// ───────────────────────────── TeleFlock cross-reference ─────────────────────────────

const TOKEN_RE = /[A-Za-z_$][\w$]*(?:[.-][A-Za-z_$][\w$]*)*/g;
const SCHEME_RE = /\b([a-z][a-z0-9+.-]*):\/\//g;

/**
 * Identifier-like tokens; dotted and kebab compounds (`task.completionProbe`, `plan-review`) also
 * yield their parts, and URL schemes count whole (`xd://`).
 */
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of text.matchAll(TOKEN_RE)) {
    const token = m[0];
    tokens.add(token);
    if (token.includes(".") || token.includes("-")) for (const part of token.split(/[.-]/)) tokens.add(part);
  }
  for (const m of text.matchAll(SCHEME_RE)) tokens.add(`${m[1]}://`);
  return tokens;
}

export interface CorpusIndex {
  files: string[];
  postings: Map<string, number[]>;
  /** A token in more files than this is too common to say anything. */
  commonAt: number;
}

export function buildIndex(files: SourceFile[]): CorpusIndex {
  const postings = new Map<string, number[]>();
  files.forEach((file, i) => {
    for (const token of tokenize(file.text)) {
      const list = postings.get(token);
      if (list) list.push(i);
      else postings.set(token, [i]);
    }
  });
  return { files: files.map((f) => f.path), postings, commonAt: Math.max(40, Math.round(files.length * 0.015)) };
}

/** The forms an omp identifier takes in TeleFlock: as written, Rust's snake_case of a camelCase name, TypeScript's camelCase of a snake_case one. */
export function variantsOf(id: string): string[] {
  const out = new Set([id]);
  if (/^[a-z][a-zA-Z0-9]*[A-Z]/.test(id)) out.add(id.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(id)) out.add(id.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()));
  return [...out];
}

export type XrefStatus = "referenced" | "partial" | "not found" | "common" | "n/a";

/**
 * How much finding an identifier says: code-shaped ones (`/commands`, dots, underscores, dashes,
 * slashes, inner capitals, CONSTANTS) are strong, plain words of eight letters or more say a little,
 * shorter ones nothing.
 */
export type IdStrength = "strong" | "plain" | "weak";

export function idStrength(id: string): IdStrength {
  if (/^\/|[._:/-]|[a-z][A-Z]/.test(id) || /^[A-Z][A-Z0-9]{3,}$/.test(id)) return "strong";
  return id.length >= 8 ? "plain" : "weak";
}

export interface XrefHit {
  id: string;
  strength: IdStrength;
  /** Up to three TeleFlock files. */
  files: string[];
  count: number;
  common?: boolean;
  /** Looked up in the slash-command catalogs instead of the text. */
  catalog?: boolean;
}

export interface Xref {
  status: XrefStatus;
  hits: XrefHit[];
}

export interface XrefOptions {
  /** TeleFlock's slash-command names (app catalog and hostd's), for `/name` identifiers. */
  commands?: ReadonlySet<string>;
  /** Count only files that also contain one of these tokens (a field next to its tool or type). */
  within?: string[];
}

/**
 * Looks each identifier up as a whole token (and in its other-language forms); `/name` looks the
 * command up in TeleFlock's catalogs. Strong identifiers decide when there are any, plain words only
 * without them, weak ones never (a qualifier from `within` makes a weak word plain): "referenced"
 * when every deciding identifier was found, "partial" for some, "not found" for none, "common" when
 * the only ones found are in too many files to tell.
 */
export function xref(index: CorpusIndex, ids: string[], opts: XrefOptions = {}): Xref {
  if (!ids.length) return { status: "n/a", hits: [] };
  const withinFiles = opts.within?.length ? new Set(opts.within.flatMap((w) => variantsOf(w).flatMap((v) => index.postings.get(v) ?? []))) : undefined;
  // A qualifier TeleFlock never mentions can't narrow anything.
  const within = withinFiles?.size ? withinFiles : undefined;
  const hits = [...new Set(ids)].map((id): XrefHit => {
    if (id.startsWith("/")) {
      const found = opts.commands?.has(id.slice(1)) ?? false;
      return { id, strength: "strong", files: found ? ["slash-command catalog"] : [], count: found ? 1 : 0, catalog: true };
    }
    const fileIds = new Set<number>();
    for (const v of variantsOf(id)) for (const f of index.postings.get(v) ?? []) if (!within || within.has(f)) fileIds.add(f);
    const sorted = [...fileIds].sort((a, b) => a - b);
    const strength = idStrength(id);
    return {
      id,
      strength: within && strength === "weak" ? "plain" : strength,
      files: sorted.slice(0, 3).map((f) => index.files[f]!),
      count: sorted.length,
      ...(sorted.length > index.commonAt ? { common: true } : {}),
    };
  });
  const strong = hits.filter((h) => h.strength === "strong");
  const deciding = strong.length ? strong : hits.filter((h) => h.strength === "plain");
  const found = deciding.filter((h) => h.count > 0 && !h.common).length;
  const missing = deciding.filter((h) => h.count === 0).length;
  const status: XrefStatus = found ? (missing ? "partial" : "referenced") : missing ? "not found" : hits.some((h) => h.count > 0) ? "common" : "not found";
  return { status, hits };
}

const STOP_IDS: Record<string, true> = Object.fromEntries(
  ["on", "off", "true", "false", "null", "undefined", "auto", "yes", "no", "all", "none", "default", "and", "or", "not", "the", "id", "ids", "name", "value", "type", "json", "md", "path", "file", "url", "string", "number", "boolean"].map((w) => [w, true]),
);

/**
 * The identifiers a changelog entry names in code spans: `/commands` (catalog lookups), URL schemes
 * (`xd://`), setting keys and other compounds whole plus a distinctive last part
 * (`ctx.cancelAsyncJob(id)` → `ctx.cancelAsyncJob`, `cancelAsyncJob`), flags without dashes
 * (`--no-tools` → `no-tools`), other identifiers of three letters or more. `<placeholders>` are
 * dropped first; package paths (`@oh-my-pi/…`) are left to the imports check.
 */
export function identifiersOf(spans: string[]): string[] {
  const out = new Set<string>();
  for (const raw of spans) {
    const span = raw.replace(/<[^>]*>/g, " ").trim();
    if (span.startsWith("@")) continue;
    const command = /^\/([a-z][\w-]*)(?:\s|$)/.exec(span);
    if (command) {
      out.add(`/${command[1]}`);
      continue;
    }
    const flag = /^--?([a-z][\w-]*)/.exec(span);
    if (flag) {
      if (flag[1]!.length > 2) out.add(flag[1]!);
      continue;
    }
    for (const m of span.matchAll(SCHEME_RE)) out.add(`${m[1]}://`);
    for (const m of span.replace(SCHEME_RE, " ").matchAll(TOKEN_RE)) {
      const token = m[0];
      if (token.includes(".") || token.includes("-")) {
        out.add(token);
        const last = token.split(/[.-]/).pop()!;
        if (/[A-Z_]/.test(last) && last.length >= 6) out.add(last);
      } else if (token.length >= 3 && STOP_IDS[token.toLowerCase()] !== true) out.add(token);
    }
  }
  return [...out];
}

// ───────────────────────────── findings and scoring ─────────────────────────────

export type Section = "changelog" | "commands" | "settings" | "tools" | "details" | "extension" | "imports" | "signatures" | "cli" | "json" | "natives" | "wire" | "rpc" | "areas" | "usage";
export type Why = "gap" | "risk" | "matched?" | "info";

export interface Finding {
  /** Stable key, e.g. `setting:tui.screen`. */
  key: string;
  section: Section;
  /**
   * Changelog kind (`Added`…) or structural change: `added`, `removed`, `changed`, `reworded` (label or
   * description only), `uncovered` (an omp builtin TeleFlock's catalog lacks), `stale` (TeleFlock names
   * something omp doesn't have), `missing` (a module or name TeleFlock imports that omp no longer
   * exports), `mismatch` (TeleFlock's app and hostd catalogs disagree), `fatal` (omp refuses TeleFlock's
   * extension or tf-hostd's command line outright), `signature` (a declaration TeleFlock calls takes
   * other parameters), `retyped` (same parameters, other types), `reshaped` (JSON tf-hostd parses gets
   * its shape from a declaration or printer the older omp didn't have), `unwatched` (tf-hostd parses
   * an omp command's JSON that the report doesn't compare).
   */
  change: string;
  /** One Markdown line. */
  title: string;
  detail?: string[];
  /** Where in omp: package-relative path or `<package> CHANGELOG`. */
  where: string;
  package?: string;
  version?: string;
  area: string;
  audience: Audience;
  /** Identifiers looked up in TeleFlock; the first is the finding's own. */
  ids: string[];
  xref: Xref;
  score: number;
  why: Why;
  /** Keys of structural findings that back this changelog entry (or of the entry backing this one). */
  related?: string[];
}

const ADDITIONS: Record<string, true> = { Added: true, added: true, extended: true, uncovered: true };
const RISKS: Record<string, true> = {
  Breaking: true,
  Removed: true,
  removed: true,
  Deprecated: true,
  Changed: true,
  changed: true,
  missing: true,
  stale: true,
  mismatch: true,
  fatal: true,
  signature: true,
  retyped: true,
  reshaped: true,
  unwatched: true,
};
/** TeleFlock's own references that omp broke are risks whatever the cross-reference says. */
const ALWAYS_RISK: Record<string, true> = { missing: true, stale: true, mismatch: true, fatal: true, signature: true, retyped: true, reshaped: true, unwatched: true };
const KIND_SCORE: Record<string, number> = {
  Breaking: 4,
  Added: 4,
  added: 4,
  Removed: 3,
  removed: 3,
  fatal: 12,
  missing: 9,
  signature: 8,
  reshaped: 8,
  unwatched: 6,
  retyped: 3,
  stale: 3,
  mismatch: 3,
  uncovered: 2,
  extended: 2,
  Changed: 2,
  changed: 2,
  Deprecated: 2,
  Security: 2,
  Fixed: 1,
  Other: 1,
  reworded: 0,
};

/**
 * Changelog entries by package: the coding agent is what TeleFlock users see and pi-wire what its
 * collab replica speaks; pi-agent-core and pi-ai are the SDK under the agent; pi-tui is the terminal
 * UI TeleFlock shows through herdr rather than drives.
 */
const PACKAGE_WEIGHT: Record<string, number> = { "pi-coding-agent": 0, "pi-wire": 0, "pi-agent-core": -2, "pi-ai": -2, "pi-tui": -3 };

/**
 * score = change (Breaking/Added 4, Removed 3, Changed/Deprecated/Security 2, Fixed/Other 1,
 * reworded 0; `fatal` 12, `missing` 9, `signature`/`reshaped` 8, `unwatched` 6, `retyped`/`stale`/`mismatch` 3, `uncovered` 2) + area weight (0–3) + audience
 * (user/api +1, internal −3) + the changelog's package (coding agent and pi-wire 0, pi-agent-core and
 * pi-ai −2, pi-tui −3) + cross-reference: an addition TeleFlock doesn't mention yet is a gap (+3 not
 * found, +2 partial, −2 referenced), a change or removal of something TeleFlock uses is a risk (+3
 * referenced, +2 partial, −1 not found), a fix of something it uses +1. Structural additions get −2:
 * the changelog names what matters, the rest is the long tail; a field added to JSON tf-hostd parses
 * another −3, as it breaks nothing.
 */
export function scoreOf(f: Pick<Finding, "section" | "change" | "area" | "audience" | "xref" | "package">): { score: number; why: Why } {
  const s = f.xref.status;
  let score = (Object.hasOwn(KIND_SCORE, f.change) ? KIND_SCORE[f.change]! : 1) + areaOf(f.area).weight + (f.audience === "internal" ? -3 : 1);
  if (f.section === "changelog" && f.package) score += Object.hasOwn(PACKAGE_WEIGHT, f.package) ? PACKAGE_WEIGHT[f.package]! : -1;
  let why: Why = "info";
  if (ADDITIONS[f.change] === true) {
    score += (s === "not found" ? 3 : s === "partial" ? 2 : s === "referenced" ? -2 : 0) + (f.section !== "changelog" && f.change === "added" ? -2 : 0) + (f.section === "json" ? -3 : 0);
    why = s === "not found" || s === "partial" ? "gap" : s === "referenced" ? "matched?" : "info";
  } else if (RISKS[f.change] === true) {
    score += s === "referenced" ? 3 : s === "partial" ? 2 : s === "not found" ? -1 : 0;
    if (s === "referenced" || s === "partial" || ALWAYS_RISK[f.change] === true) why = "risk";
  } else if (s === "referenced" || s === "partial") score += 1;
  return { score, why };
}

export const finding = (f: Omit<Finding, "score" | "why">): Finding => ({ ...f, ...scoreOf(f) });

const FIRST_KINDS: Record<string, number> = { fatal: -3, missing: -2, signature: -1, reshaped: -1 };
const kindRank = (change: string): number => {
  const i = KIND_ORDER.indexOf((change.charAt(0).toUpperCase() + change.slice(1)) as ChangeKind);
  return Object.hasOwn(FIRST_KINDS, change) ? FIRST_KINDS[change]! : i < 0 ? KIND_ORDER.length : i;
};

const byScore = (a: Finding, b: Finding): number => b.score - a.score || kindRank(a.change) - kindRank(b.change) || areaOf(b.area).weight - areaOf(a.area).weight || a.key.localeCompare(b.key);

/**
 * Links structural findings to the changelog entries naming their (strong) identifier: a setting key,
 * a `/command`, a camelCase member: such an entry gets +1 and `related`, the structural finding
 * leaves the candidate list to it. Then the best `limit` findings, leaving out additions TeleFlock
 * already references.
 */
export function rankCandidates(findings: Finding[], limit: number): Finding[] {
  const entriesById = new Map<string, Finding>();
  for (const e of findings) if (e.section === "changelog") for (const id of e.ids) if (!entriesById.has(id)) entriesById.set(id, e);
  const covered = new Set<string>();
  for (const f of findings) {
    const id = f.ids[0];
    const entry = f.section === "changelog" || !id || idStrength(id) !== "strong" ? undefined : entriesById.get(id);
    if (!entry) continue;
    entry.related = [...(entry.related ?? []), f.key];
    f.related = [...(f.related ?? []), entry.key];
    covered.add(f.key);
  }
  const boosted = (f: Finding) => f.score + (f.section === "changelog" && f.related?.length ? 1 : 0);
  return findings
    .filter((f) => !covered.has(f.key) && f.why !== "matched?")
    .sort((a, b) => boosted(b) - boosted(a) || byScore(a, b))
    .slice(0, limit);
}

// ───────────────────────────── report ─────────────────────────────

export interface ReportMeta {
  since: string;
  to: string;
  baseline?: { version: string; reviewedAt?: string; teleflock?: string };
  latest?: string;
  installed?: string;
  /** Releases of pi-coding-agent in `(since, to]`, newest first. */
  releases: string[];
  packages: string[];
  generatedAt: string;
  elapsedMs?: number;
  notes: string[];
}

export interface ReportList {
  title: string;
  intro?: string;
  findings: Finding[];
  /** The findings come grouped by `change`; a bold line heads each group. */
  grouped?: boolean;
}

export interface ReportSection {
  id: Section;
  title: string;
  intro?: string;
  lists: ReportList[];
}

export interface Report {
  meta: ReportMeta;
  candidates: Finding[];
  sections: ReportSection[];
}

/** A table cell: no pipes, no line breaks. */
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function xrefLabel(x: Xref): string {
  if (x.status === "n/a") return "—";
  const shown = x.hits.map((h) => {
    if (h.catalog) return `\`${h.id}\` ${h.count ? "in catalog" : "not in catalog"}`;
    if (!h.count) return `\`${h.id}\` not found`;
    if (h.common) return `\`${h.id}\` common (${h.count} files)`;
    if (h.strength === "weak") return `\`${h.id}\` (plain word, ${h.count} files)`;
    return `\`${h.id}\` ${h.files.map((f) => f.replace(/^.*\//, "")).join(", ")}${h.count > h.files.length ? ` +${h.count - h.files.length}` : ""}`;
  });
  return `${x.status}: ${shown.slice(0, 4).join("; ")}${shown.length > 4 ? "; …" : ""}`;
}

function renderFinding(f: Finding): string {
  const tags = [f.change, areaOf(f.area).label, f.audience, ...(f.why === "info" ? [] : [f.why]), `score ${f.score}`].join(" · ");
  const lines = [`- ${f.title} — _${tags}_ — TeleFlock: ${xrefLabel(f.xref)}`];
  for (const d of f.detail ?? []) lines.push(`  - ${d}`);
  if (f.related?.length) lines.push(`  - also: ${f.related.map((k) => `\`${k}\``).join(", ")}`);
  return lines.join("\n");
}

/** The report as Markdown: header, candidates table, then each section's lists (score order). */
export function renderMarkdown(report: Report, opts: { maxPerList?: number } = {}): string {
  const { meta } = report;
  const max = opts.maxPerList ?? 80;
  const base = meta.baseline;
  const out: string[] = [
    `# omp changes since TeleFlock's last review: ${meta.since} → ${meta.to}`,
    "",
    `- Baseline (last reviewed): ${base ? `**${base.version}**${base.reviewedAt ? ` (${base.reviewedAt}${base.teleflock ? `, TeleFlock ${base.teleflock}` : ""})` : ""} in \`docs/research/omp-baseline.json\`${base.version === meta.since ? "" : `; this report starts at ${meta.since}`}` : "none"}`,
    `- Compared: ${meta.since} → **${meta.to}** · latest on npm: ${meta.latest ?? "unknown (offline)"} · installed omp: ${meta.installed ?? "not found"}`,
    `- Releases in range: ${meta.releases.length ? meta.releases.join(", ") : "none"}`,
    `- Packages: ${meta.packages.join(", ")} (sources under \`.research/omp-src/v<version>/\`)`,
    `- Generated by \`bun scripts/omp-watch.ts\` on ${meta.generatedAt}${meta.elapsedMs === undefined ? "" : ` in ${(meta.elapsedMs / 1000).toFixed(1)} s`}; how to read and review it: \`docs/research/omp-watch.md\``,
    ...meta.notes.map((n) => `- Note: ${n}`),
    "",
    `## Worth matching first (top ${report.candidates.length})`,
    "",
    "Score = change kind + TeleFlock area weight + audience + cross-reference (gap: new and TeleFlock doesn't mention it; risk: changed or removed and TeleFlock uses it). A structural finding a changelog entry names is folded into that entry (`also:`).",
    "",
    "| # | Score | Why | Area | Finding | omp | TeleFlock |",
    "|---|---|---|---|---|---|---|",
  ];
  report.candidates.forEach((f, i) => {
    const what = `[${f.change}] ${clip(oneLine(f.title), 240)}${f.related?.length ? ` (also: ${f.related.map((k) => `\`${k}\``).join(", ")})` : ""}`;
    out.push(`| ${i + 1} | ${f.score} | ${f.why} | ${areaOf(f.area).label} | ${cell(what)} | ${cell(f.where + (f.version ? ` ${f.version}` : ""))} | ${cell(xrefLabel(f.xref))} |`);
  });
  out.push("");
  for (const section of report.sections) {
    out.push(`## ${section.title}`, "");
    if (section.intro) out.push(section.intro, "");
    for (const list of section.lists) {
      out.push(`### ${list.title} (${list.findings.length})`, "");
      if (list.intro) out.push(list.intro, "");
      if (!list.findings.length) out.push("None.");
      let group: string | undefined;
      for (const f of list.findings.slice(0, max)) {
        if (list.grouped && f.change !== group) {
          if (group !== undefined) out.push("");
          out.push(`**${f.change}**`, "");
          group = f.change;
        }
        out.push(renderFinding(f));
      }
      if (list.findings.length > max) out.push(`- … ${list.findings.length - max} more (\`--json\` has them all)`);
      out.push("");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

// ───────────────────────────── report assembly ─────────────────────────────

/** What one omp version's sources say (scripts/omp-watch.ts reads it from the package trees). */
export interface Structure {
  version: string;
  /** Builtin slash commands and bundled custom commands. */
  commands: SlashCommandInfo[];
  settings: SettingDef[];
  tools: ToolInfo[];
  /** Tool details types: `*Details` under a `tools/` directory, `*ToolDetails` anywhere (the coding agent's and pi-tui's, which held them in 19.0.1). */
  details: Decl[];
  /** The extension API's types file (`ExtensionAPI`, `ExtensionContext`, event payloads). */
  extension: Decl[];
  /** pi-wire's exports (collab frames, TSP, shell traces). */
  wire: Decl[];
  /** pi-natives' exports. */
  natives: Decl[];
  rpc?: RpcSchema;
  /** `src/<dir>/`, `src/<dir>/<sub>/` and `omp <command>` (src/commands) → number of files. */
  areas: Record<string, number>;
  /** omp's root command line (`src/cli/args.ts`). */
  cli?: CliRules;
}

export interface TeleFlockSide {
  index: CorpusIndex;
  /** The app's catalog (`src/core/ompCommands.ts` `OMP_COMMANDS`). */
  app: SlashCommandInfo[];
  /** tf-hostd's `inject::CATALOG`. */
  hostd: string[];
  /** Names `host/` code calls, constructs, reads or `in`-tests. */
  uses?: Map<string, Use[]>;
  /** tf-hostd's omp command lines. */
  commandLines?: OmpCommandLine[];
}

/** One compared version's answer for a module TeleFlock imports. */
export interface ImportSide {
  /** omp serves it to extensions (resolves it, for an omp without the bundled-module rules). */
  found: boolean;
  /** Names TeleFlock reads that it doesn't export. */
  missing: string[];
  /** On disk as this package-relative file, yet not served: compiled and bundled omp serve only exported modules. */
  unserved?: string;
  /** An `@oh-my-pi/pi-tui/…` subpath it can't resolve, so its extension loader refuses the whole extension (omp ≥ 19.3). */
  fatal?: boolean;
}

export interface ImportCheck {
  import: OmpImport;
  before: ImportSide;
  after: ImportSide;
}

/** A name TeleFlock reads from an omp module, as each compared version declares it. */
export interface SignatureCheck {
  specifier: string;
  name: string;
  /** The files importing the module: where TeleFlock's uses of the name and its members are looked up. */
  files: string[];
  before?: Signature;
  after?: Signature;
}

/** The `--json` outputs tf-hostd parses, as each compared version shapes them. */
export interface JsonInput {
  outputs: readonly JsonOutput[];
  /** By {@link JsonOutput.command}. */
  before: Record<string, JsonShape>;
  after: Record<string, JsonShape>;
  /** tf-hostd's omp `--json` call sites. */
  calls: OmpJsonCall[];
}

export interface ReportInput {
  meta: ReportMeta;
  changelogs: { package: string; releases: ChangelogRelease[] }[];
  before: Structure;
  after: Structure;
  teleflock: TeleFlockSide;
  imports: ImportCheck[];
  signatures?: SignatureCheck[];
  json?: JsonInput;
  /** How many candidates lead the report (default 40). */
  top?: number;
}

type Look = (ids: string[], within?: string[]) => Xref;

/** Every finding of the report, sections in reading order, the candidates ranked first. */
export function buildReport(input: ReportInput): Report {
  const { before, after, teleflock } = input;
  const commands = new Set([...teleflock.app.flatMap((c) => [c.name, ...c.aliases]), ...teleflock.hostd]);
  const look: Look = (ids, within) => xref(teleflock.index, ids, { commands, within });
  const known: KnownNames = {
    settings: new Set(after.settings.map((s) => s.id)),
    commands: new Set(after.commands.flatMap((c) => [c.name, ...c.aliases])),
    tools: new Set(after.tools.map((tool) => tool.name)),
  };
  const sections = [
    changelogSection(input.changelogs, known, look),
    commandsSection(before, after, teleflock, look),
    settingsSection(before, after, look),
    toolsSection(before, after, look),
    extensionSection(before, after, look, teleflock.uses),
    usageSection(input),
    ...(input.json ? [jsonSection(input.json, before.version, after.version, teleflock.index)] : []),
    wireSection(before, after, look),
    areasSection(before, after, look),
  ];
  for (const s of sections) for (const l of s.lists) if (!l.grouped) l.findings.sort(byScore);
  const all = uniqueBy(
    sections.flatMap((s) => s.lists.flatMap((l) => l.findings)),
    (f) => f.key,
  );
  return { meta: input.meta, candidates: rankCandidates(all, input.top ?? 40), sections };
}

function changelogSection(changelogs: ReportInput["changelogs"], known: KnownNames, look: Look): ReportSection {
  const lists: ReportList[] = [];
  for (const { package: pkg, releases } of changelogs) {
    for (const release of releases) {
      const findings = release.entries.map((entry, i) => {
        const text = cleanEntry(entry.text);
        const ids = identifiersOf(codeSpans(text));
        const { area, audience } = classify(text, known);
        return finding({ key: `changelog:${pkg}@${release.version}#${i + 1}`, section: "changelog", change: entry.kind, title: oneLine(text), where: `${pkg} CHANGELOG`, package: pkg, version: release.version, area, audience, ids, xref: look(ids) });
      });
      findings.sort((a, b) => kindRank(a.change) - kindRank(b.change) || byScore(a, b));
      lists.push({ title: `${pkg} ${release.version}${release.date ? ` (${release.date})` : ""}`, findings, grouped: true });
    }
  }
  return {
    id: "changelog",
    title: "Changelog",
    intro: "Each package's entries per release, grouped by kind, best score first. Tags: kind · area · audience (user; api: extension, SDK, RPC or wire; internal) · gap or risk · score. The TeleFlock column looks up the entry's code spans.",
    lists,
  };
}

function commandsSection(before: Structure, after: Structure, teleflock: TeleFlockSide, look: Look): ReportSection {
  const make = (c: SlashCommandInfo, change: string, detail?: string[]) => {
    const aliases = c.aliases.filter((a) => a !== c.name);
    const ids = [`/${c.name}`];
    return finding({
      key: `command:/${c.name}`,
      section: "commands",
      change,
      title: `\`/${c.name}\`${aliases.length ? ` (${aliases.map((a) => `/${a}`).join(", ")})` : ""}${c.bundled ? " [bundled custom command]" : ""}${c.description ? ` — ${c.description}` : ""}`,
      ...(detail?.length ? { detail } : {}),
      where: c.file,
      area: "commands",
      audience: "user",
      ids,
      xref: look(ids),
    });
  };
  const d = diffCommands(before.commands, after.commands);
  const added = new Set(d.added.map((c) => c.name));
  const app = new Set(teleflock.app.flatMap((c) => [c.name, ...c.aliases]));
  const hostd = new Set(teleflock.hostd);
  const omp = new Set(after.commands.flatMap((c) => [c.name, ...c.aliases]));
  const uncovered = after.commands.filter((c) => !added.has(c.name) && ![c.name, ...c.aliases].some((n) => app.has(n))).map((c) => make(c, "uncovered"));
  const teleflockOnly = (key: string, name: string, title: string, change: string, where: string) =>
    finding({ key, section: "commands", change, title, where, area: "commands", audience: change === "mismatch" ? "internal" : "user", ids: [`/${name}`], xref: look([`/${name}`]) });
  const stale = teleflock.app
    .filter((c) => ![c.name, ...c.aliases].some((n) => omp.has(n)))
    .map((c) => teleflockOnly(`command:stale:/${c.name}`, c.name, `\`/${c.name}\` — in TeleFlock's catalog, not an omp ${after.version} builtin`, "stale", "src/core/ompCommands.ts"));
  const mismatch = [
    ...[...app].filter((n) => !hostd.has(n)).map((n) => teleflockOnly(`command:mismatch:/${n}`, n, `\`/${n}\` — in the app's catalog but not hostd's \`inject::CATALOG\`, which refuses it`, "mismatch", "src/core/ompCommands.ts")),
    ...[...hostd].filter((n) => !app.has(n)).map((n) => teleflockOnly(`command:mismatch:/${n}`, n, `\`/${n}\` — in hostd's \`inject::CATALOG\` but not the app's catalog`, "mismatch", "crates/tf-hostd/src/inject.rs")),
  ];
  return {
    id: "commands",
    title: "Slash commands",
    intro: `omp's builtin registry (\`src/slash-commands/builtin-*.ts\`) and bundled custom commands, against TeleFlock's catalog (\`src/core/ompCommands.ts\`, ${teleflock.app.length} commands) and hostd's \`inject::CATALOG\` (${teleflock.hostd.length} names). TeleFlock runs only what both list.`,
    lists: [
      { title: `New in omp ${after.version}`, findings: d.added.map((c) => make(c, "added")) },
      { title: `Removed since ${before.version}`, findings: d.removed.map((c) => make(c, "removed")) },
      { title: "Changed", findings: d.changed.map(({ after: c, changes }) => make(c, changes.every((x) => x.startsWith("description:")) ? "reworded" : "changed", changes)) },
      { title: "omp builtins TeleFlock's catalog lacks", intro: "Older than this range, but still not runnable from the app.", findings: uncovered },
      { title: `In TeleFlock's catalog but not in omp ${after.version}`, findings: stale },
      { title: "TeleFlock's app catalog vs hostd's CATALOG", findings: mismatch },
    ],
  };
}

function settingsSection(before: Structure, after: Structure, look: Look): ReportSection {
  const describe = (s: SettingDef) => {
    const values = s.values?.length ? `${s.values.slice(0, 8).map(code).join(" / ")}${s.values.length > 8 ? " / …" : ""}` : undefined;
    const facts = [s.type, values, s.default === undefined ? undefined : `default ${code(s.default)}`, s.tab ? [s.tab, s.group].filter(Boolean).join(" › ") : s.ui ? undefined : "config file only"].filter(Boolean);
    return `\`${s.id}\`${s.label ? ` “${s.label}”` : ""}${facts.length ? ` (${facts.join(", ")})` : ""}${s.description ? `: ${oneLine(s.description)}` : ""}`;
  };
  const make = (s: SettingDef, change: string, detail?: string[]) =>
    finding({ key: `setting:${s.id}`, section: "settings", change, title: describe(s), ...(detail?.length ? { detail } : {}), where: s.file, area: settingArea(s.id), audience: s.ui ? "user" : "internal", ids: [s.id], xref: look([s.id]) });
  const d = diffSettings(before.settings, after.settings);
  const wordingOnly = (changes: string[]) => changes.every((c) => /^(label|description):/.test(c));
  return {
    id: "settings",
    title: "Settings",
    intro: `${after.settings.length} settings in omp ${after.version} (\`register({ id, … })\` calls), ${before.settings.length} in ${before.version}. TeleFlock's omp settings page lists every \`omp config\` key from omp's own schema (the bridge's schema dump), so a new key shows up there by itself; "not found" means no TeleFlock feature reads it.`,
    lists: [
      { title: "Added", findings: d.added.map((s) => make(s, "added")) },
      { title: "Removed", findings: d.removed.map((s) => make(s, "removed")) },
      { title: "Changed", findings: d.changed.filter((c) => !wordingOnly(c.changes)).map((c) => make(c.after, "changed", c.changes)) },
      { title: "Reworded (label or description only)", findings: d.changed.filter((c) => wordingOnly(c.changes)).map((c) => make(c.after, "reworded", c.changes)) },
    ],
  };
}

/** The tool a details type belongs to, as TeleFlock would spell it (`AstEditToolDetails` → `astEdit`). */
const toolOfDetails = (name: string): string => {
  const base = name.replace(/(Tool)?Details$/, "");
  return base.charAt(0).toLowerCase() + base.slice(1);
};

/** The literal a union variant stands for (`t: "checkout"` → `checkout`), else the variant. */
const variantId = (variant: string): string => /"([^"]+)"/.exec(variant)?.[1] ?? variant;

/**
 * Findings of a declaration diff: one per added or removed declaration, member, event and literal
 * variant, one per other change (signatures, values, referenced variants). Members are looked up
 * next to `within(declaration)` when it gives tokens.
 */
function declFindings(
  section: Section,
  diff: DeclDiff,
  look: Look,
  opts: { area: (decl: string) => string; audience: Audience; within?: (decl: string) => string[] },
): { decls: Finding[]; members: Finding[] } {
  const base = (name: string, file: string) => ({ section, where: file, area: opts.area(name), audience: opts.audience });
  const member = (decl: string, file: string, key: string, change: string, title: string, id: string, detail?: string[]) =>
    finding({ ...base(decl, file), key: `${section}:${decl}${key}`, change, title, ...(detail?.length ? { detail } : {}), ids: [id], xref: look([id], opts.within?.(decl)) });
  const whole = (d: Decl, change: string) =>
    finding({
      ...base(d.name, d.file),
      key: `${section}:${d.name}`,
      change,
      title: `\`${d.name}\` (${d.kind}${d.members ? `, ${d.members.length} members` : ""}${d.events ? `, ${d.events.length} events` : ""})${d.value ? ` ${code(clip(d.value, 120))}` : ""}`,
      ...(d.members?.length ? { detail: [d.members.slice(0, 12).map((m) => code(`${m.name}${m.optional ? "?" : ""}: ${clip(m.type, 80)}`)).join(", ") + (d.members.length > 12 ? ", …" : "")] } : {}),
      ids: [d.name],
      xref: look([d.name]),
    });
  const decls = [...diff.added.map((d) => whole(d, "added")), ...diff.removed.map((d) => whole(d, "removed"))];
  const members: Finding[] = [];
  for (const c of diff.changed) {
    const sig = (m: Member) => code(`${c.name}.${m.name}${m.optional ? "?" : ""}${m.method ? "" : ":"} ${clip(m.type, 160)}`);
    for (const m of c.membersAdded) members.push(member(c.name, c.file, `.${m.name}`, "added", sig(m), m.name));
    for (const m of c.membersRemoved) members.push(member(c.name, c.file, `.${m.name}`, "removed", sig(m), m.name));
    for (const m of c.membersChanged) members.push(member(c.name, c.file, `.${m.name}`, "changed", code(`${c.name}.${m.name}`), m.name, [`${code(clip(m.before, 160))} → ${code(clip(m.after, 160))}`]));
    for (const e of c.eventsAdded) members.push(member(c.name, c.file, `.on(${e})`, "added", `event ${code(e)} (\`${c.name}.on\`)`, e));
    for (const e of c.eventsRemoved) members.push(member(c.name, c.file, `.on(${e})`, "removed", `event ${code(e)} (\`${c.name}.on\`)`, e));
    const literal = (v: string) => v.includes('"');
    for (const v of c.variantsAdded.filter(literal)) members.push(member(c.name, c.file, `|${v}`, "added", `\`${c.name}\` variant ${code(v)}`, variantId(v)));
    for (const v of c.variantsRemoved.filter(literal)) members.push(member(c.name, c.file, `|${v}`, "removed", `\`${c.name}\` variant ${code(v)}`, variantId(v)));
    const refs = [...c.variantsAdded.filter((v) => !literal(v)).map((v) => `variant + ${code(v)}`), ...c.variantsRemoved.filter((v) => !literal(v)).map((v) => `variant − ${code(v)}`)];
    if (c.other.length || refs.length) {
      const change = !c.other.length && refs.every((r) => r.startsWith("variant +")) ? "extended" : "changed";
      decls.push(finding({ ...base(c.name, c.file), key: `${section}:${c.name}`, change, title: `\`${c.name}\` (${c.kind})`, detail: [...c.other, ...refs], ids: [c.name], xref: look([c.name]) }));
    }
  }
  return { decls, members };
}

function toolsSection(before: Structure, after: Structure, look: Look): ReportSection {
  const tools = diffBy(before.tools, after.tools, (x) => x.name);
  const tool = (x: ToolInfo, change: string) =>
    finding({ key: `tool:${x.name}`, section: "tools", change, title: `\`${x.name}\`${x.label ? ` (${x.label})` : ""}`, where: x.file, area: "tools", audience: "user", ids: [x.name], xref: look([x.name]) });
  // Tool details by name, wherever they live: they moved from pi-tui into the coding agent, and between files.
  const toolish = new Set([...before.details, ...after.details].filter((d) => /ToolDetails$/.test(d.name) || (/(^|\/)tools\//.test(d.file) && !/(^|\/)ui\//.test(d.file))).map((d) => d.name));
  const only = (decls: Decl[]) => decls.filter((d) => toolish.has(d.name));
  const details = declFindings("details", diffDecls(only(before.details), only(after.details)), look, { area: () => "tools", audience: "api", within: (decl) => [toolOfDetails(decl), decl] });
  return {
    id: "tools",
    title: "Tools and tool details",
    intro: `${after.tools.length} tools in omp ${after.version}. Details types are what transcripts carry in a tool result's \`details\` (TeleFlock's tool cards read them); a field is looked up in TeleFlock files that also name its tool.`,
    lists: [
      { title: "Tools added", findings: tools.added.map((x) => tool(x, "added")) },
      { title: "Tools removed", findings: tools.removed.map((x) => tool(x, "removed")) },
      { title: "Details fields", findings: details.members },
      { title: "Details types", findings: details.decls },
    ],
  };
}

/**
 * `uses`: TeleFlock's extensions call or read a member of that name (`ui.custom(…)`), which makes an
 * ExtensionAPI/Context/UIContext member referenced where the text search found only a common word.
 */
function extensionSection(before: Structure, after: Structure, look: Look, uses?: Map<string, Use[]>): ReportSection {
  const diff = diffDecls(before.extension, after.extension);
  const api = declFindings("extension", diff, look, { area: () => "extensions", audience: "api" });
  const core = (f: Finding) => /^extension:Extension(API|Context|CommandContext|UIContext)[.|]/.test(f.key);
  const changes = new Map<string, { before: string; after: string }>(diff.changed.flatMap((c) => c.membersChanged.map((m) => [`extension:${c.name}.${m.name}`, m] as const)));
  // A changed member TeleFlock's extensions call or read is a `signature` (other parameters) or `retyped` change of something it uses.
  const used = (f: Finding): Finding => {
    const id = f.ids[0];
    const at = id ? (uses?.get(id) ?? []) : [];
    if (!id || !at.length) return f;
    const files = [...new Set(at.map((u) => `${u.file}:${u.line}`))];
    const m = f.change === "changed" ? changes.get(f.key) : undefined;
    const change = m ? (paramsChanged([m.before], [m.after]) ? "signature" : "retyped") : f.change;
    return finding({ ...f, change, xref: { status: "referenced", hits: [{ id, strength: "strong", files: files.slice(0, 3), count: files.length }] } });
  };
  return {
    id: "extension",
    title: "Extension API",
    intro:
      "The extension API's types (`dist/types/extensibility/extensions/types.d.ts`), which TeleFlock's bridge (`host/teleflock-bridge/`) programs against. A member of `ExtensionAPI`, `ExtensionContext`, `ExtensionCommandContext` or `ExtensionUIContext` that TeleFlock's extensions call or read counts as referenced, and its change as `signature` (other parameters) or `retyped`.",
    lists: [
      { title: "ExtensionAPI, ExtensionContext, ExtensionCommandContext and ExtensionUIContext members and events", findings: api.members.filter(core).map(used) },
      { title: "Other extension types: fields", findings: api.members.filter((f) => !core(f)) },
      { title: "Other extension types: added, removed, changed", findings: api.decls },
    ],
  };
}

const NO_XREF: Xref = { status: "n/a", hits: [] };

function importFindings(imports: ImportCheck[], since: string, to: string): Finding[] {
  return imports.flatMap((c): Finding[] => {
    const spec = c.import.specifier;
    const base = { section: "imports" as const, where: spec, area: "extensions", audience: c.import.typeOnly ? ("internal" as const) : ("api" as const), ids: [], xref: NO_XREF };
    const detail = [`imported by ${c.import.files.join(", ")}${c.import.names.length ? `, reading ${c.import.names.map(code).join(", ")}` : ""}${c.import.typeOnly ? " (types only)" : ""}`];
    if (!c.after.found) {
      if (c.after.fatal)
        return [finding({ ...base, audience: "api", key: `import:${spec}`, change: "fatal", title: `${code(spec)} doesn't resolve in omp ${to}, whose extension loader then refuses the whole extension (\`PiTuiImportError\`, even for a guarded dynamic or a type-only import)`, detail })];
      if (c.import.static)
        return [finding({ ...base, audience: "api", key: `import:${spec}`, change: "fatal", title: `${code(spec)} is imported statically and omp ${to} doesn't serve it: the extension fails to load`, detail })];
      const unserved = c.after.unserved ? `: it's on disk (\`${c.after.unserved}\`), but compiled and bundled omp serve extensions only the package's exported modules` : "";
      return [
        finding({ ...base, key: `import:${spec}`, change: c.before.found ? "missing" : "stale", title: c.before.found ? `${code(spec)} isn't served in omp ${to} (it was in ${since})${unserved}` : `${code(spec)} is served by neither omp ${since} nor ${to}${unserved}`, detail }),
      ];
    }
    const fresh = c.after.missing.filter((n) => c.before.found && !c.before.missing.includes(n));
    const old = c.after.missing.filter((n) => !fresh.includes(n));
    return [
      ...(fresh.length ? [finding({ ...base, key: `import:${spec}#gone`, change: "missing", title: `${code(spec)} no longer exports ${fresh.map(code).join(", ")} in omp ${to}`, detail })] : []),
      ...(old.length ? [finding({ ...base, key: `import:${spec}#absent`, change: "stale", title: `${code(spec)} doesn't export ${old.map(code).join(", ")} in omp ${to}${c.before.found ? `, nor did it in ${since}` : ` (the module isn't served in ${since})`}`, detail })] : []),
    ];
  });
}

/** Up to six uses: `file:line` and how (`new`, a call's argument count, an `in` test). */
function usesText(uses: Use[]): string {
  const shown = uses.slice(0, 6).map((u) => `${u.file}:${u.line}${u.how === "new" ? ` (new, ${u.args} args)` : u.how === "call" ? ` (call, ${u.args} args)` : u.how === "in" ? " (`in` test)" : " (read)"}`);
  return `${shown.join(", ")}${uses.length > 6 ? `, +${uses.length - 6} more` : ""}`;
}

const paramsChanged = (before: string[], after: string[]): boolean => before.map((l) => paramShape(l).join(", ")).join(" ; ") !== after.map((l) => paramShape(l).join(", ")).join(" ; ");

/**
 * The declarations TeleFlock uses that changed: a function's or const's signature, a class's
 * constructor, and the class members the importing files call, read or `in`-test (by name).
 */
function signatureFindings(checks: SignatureCheck[], uses: Map<string, Use[]>, since: string, to: string): Finding[] {
  const out: Finding[] = [];
  for (const c of checks) {
    const { before, after } = c;
    if (!before || !after) continue;
    const usedIn = (name: string) => (uses.get(name) ?? []).filter((u) => c.files.includes(u.file));
    const from = `(${code(c.specifier)})`;
    const add = (key: string, change: string, title: string, b: string, a: string, at: Use[]) => {
      const [shownBefore, shownAfter] = excerpts(b, a, 240);
      out.push(
        finding({
          key: `signature:${c.specifier}#${key}`,
          section: "signatures",
          change,
          title,
          detail: [`omp ${since}: ${b ? code(shownBefore) : "—"} (${before.file}:${before.line})`, `omp ${to}: ${a ? code(shownAfter) : "—"} (${after.file}:${after.line})`, ...(at.length ? [`TeleFlock: ${usesText(at)}`] : [])],
          where: `${after.file}:${after.line}`,
          area: "extensions",
          audience: "api",
          ids: [],
          xref: NO_XREF,
        }),
      );
    };
    const b = before.lines.join(" ; ");
    const a = after.lines.join(" ; ");
    if (before.kind !== after.kind) add(c.name, "retyped", `${code(c.name)} ${from} is a ${after.kind} in omp ${to}, a ${before.kind} in ${since}`, b, a, usedIn(c.name));
    else if (b !== a) {
      const change = paramsChanged(before.lines, after.lines) ? "signature" : "retyped";
      add(c.name, change, `${code(c.name)}${before.kind === "class" ? "'s constructor" : ""} ${from} takes ${change === "signature" ? "other parameters" : "other types"} in omp ${to}`, b, a, usedIn(c.name));
    }
    if (before.kind !== "class" || after.kind !== "class") continue;
    for (const [member, was] of Object.entries(before.members ?? {})) {
      const at = usedIn(member.replace(/^static /, ""));
      const now = after.members?.[member];
      const qualified = code(`${c.name}${member.startsWith("static ") ? "." : "#"}${member.replace(/^static /, "")}`);
      if (!at.length || now === was) continue;
      if (now === undefined)
        out.push(
          finding({
            key: `signature:${c.specifier}#${c.name}.${member}`,
            section: "signatures",
            change: "missing",
            title: `${qualified} ${from} is gone in omp ${to}`,
            detail: [`omp ${since}: ${code(clip(was, 240))} (${before.file})`, `TeleFlock: ${usesText(at)}`],
            where: `${after.file}:${after.line}`,
            area: "extensions",
            audience: "api",
            ids: [],
            xref: NO_XREF,
          }),
        );
      else {
        const change = paramsChanged([was], [now]) ? "signature" : "retyped";
        add(`${c.name}.${member}`, change, `${qualified} ${from} takes ${change === "signature" ? "other parameters" : "other types"} in omp ${to}`, was, now, at);
      }
    }
  }
  return out;
}

/** tf-hostd's omp command lines (two or more omp flags) against `after`'s root parser: refused pairs and flags it no longer knows. */
function cliFindings(lines: OmpCommandLine[], before: CliRules, after: CliRules, since: string, to: string): { findings: Finding[]; checked: OmpCommandLine[] } {
  const known = new Set([...before.flags, ...after.flags]);
  const now = new Set(after.flags);
  const findings: Finding[] = [];
  const checked: OmpCommandLine[] = [];
  for (const l of lines) {
    const at = new Map<string, number>();
    for (const f of l.flags) if (known.has(f.flag) && !at.has(f.flag)) at.set(f.flag, f.line);
    // One omp flag or none: another program's arguments, or too little to judge.
    if (at.size < 2) continue;
    checked.push(l);
    const where = (flags: string[]) => flags.map((f) => `${code(f)} at ${l.file}:${at.get(f)}`).join(", ");
    const base = { section: "cli" as const, change: "fatal", where: "src/cli/args.ts", area: "platform", audience: "user" as const, ids: [], xref: NO_XREF };
    const refused = new Map<string, Set<string>>();
    for (const c of after.conflicts) if (at.has(c.flag) && at.has(c.other)) refused.set(c.message, new Set([...(refused.get(c.message) ?? []), c.flag, c.other]));
    for (const [message, flags] of refused) {
      const list = [...flags];
      const old = before.conflicts.some((c) => c.message === message || (flags.has(c.flag) && flags.has(c.other)));
      findings.push(
        finding({
          ...base,
          key: `cli:${l.file}#${l.fn}:${list.join("+")}`,
          title: `tf-hostd's \`${l.fn}\` (${l.file}:${l.line}) passes omp ${list.map(code).join(" and ")} together, which omp ${to} refuses: “${message}”`,
          detail: [where(list), old ? `omp ${since} refused it too` : `omp ${since} accepted it`],
        }),
      );
    }
    const gone = [...at.keys()].filter((f) => !now.has(f));
    if (gone.length)
      findings.push(finding({ ...base, key: `cli:${l.file}#${l.fn}:unknown`, title: `tf-hostd's \`${l.fn}\` (${l.file}:${l.line}) passes omp ${gone.map(code).join(", ")}, which omp ${to} doesn't know (it exits: unknown flag)`, detail: [where(gone), `omp ${since} knew ${gone.length === 1 ? "it" : "them"}`] }));
  }
  return { findings, checked };
}

function usageSection(input: ReportInput): ReportSection {
  const { before, after, teleflock, imports } = input;
  const fine = imports.filter((c) => c.after.found && !c.after.missing.length).length;
  const signatures = input.signatures ?? [];
  const cli = before.cli && after.cli ? cliFindings(teleflock.commandLines ?? [], before.cli, after.cli, before.version, after.version) : undefined;
  return {
    id: "usage",
    title: "TeleFlock's use of omp: imports, signatures, command lines",
    intro: "What can break without a changelog line: the omp modules TeleFlock's extensions (`host/`: bridge, MCP and plugin helpers) import and the declarations they use, and the omp command lines tf-hostd builds.",
    lists: [
      {
        title: "omp modules TeleFlock imports",
        intro: `${imports.length} modules, resolved the way compiled and bundled omp serve extensions (the package's \`exports\` per \`scripts/legacy-pi-virtual-module.ts\`; omp ≥ 19.3 refuses an extension naming a pi-tui subpath it lacks): ${fine} are served by omp ${after.version} and export every name the heuristics attribute to them (names read through omp's root export, e.g. \`ns.X\`, are not attributed).`,
        findings: importFindings(imports, before.version, after.version),
      },
      {
        title: "Declared signatures of what TeleFlock uses",
        intro: `${signatures.filter((s) => s.before && s.after).length} names declared in both versions (\`dist/types\`), compared: a function's or const's signature, a class's constructor and the members the importing files call, read or \`in\`-test. \`signature\`: parameters added, removed, renamed or made required; \`retyped\`: only types differ.`,
        findings: signatureFindings(signatures, teleflock.uses ?? new Map(), before.version, after.version),
      },
      {
        title: "tf-hostd's omp command lines",
        intro: cli
          ? `${cli.checked.length} Rust functions in \`crates/tf-hostd\` that name omp and pass it omp flags (${cli.checked.map((l) => `\`${l.fn}\` ${l.file}:${l.line}`).join(", ")}), against omp ${after.version}'s root parser (\`src/cli/args.ts\`: the flags it knows, the pairs its \`CliUsageError\`s refuse).`
          : `omp ${after.version} has no \`src/cli/args.ts\` to check tf-hostd's command lines against.`,
        findings: cli?.findings ?? [],
      },
    ],
  };
}

/** The output entry covering a call site: one of its subcommands begins the call's. */
const covering = (outputs: readonly JsonOutput[], call: OmpJsonCall): JsonOutput | undefined => outputs.find((o) => o.argv.some((a) => call.command === a || call.command.startsWith(`${a} `)));

/**
 * omp's JSON that tf-hostd parses: per output, its declarations and printed shapes diffed between
 * the versions (a removed or retyped field the parser names is a risk), roots and printers that
 * appeared or vanished, and tf-hostd's call sites no entry covers.
 */
function jsonSection(json: JsonInput, since: string, to: string, index: CorpusIndex): ReportSection {
  const fields: Finding[] = [];
  const outputs: Finding[] = [];
  for (const o of json.outputs) {
    const before = json.before[o.command] ?? { decls: [], missing: [] };
    const after = json.after[o.command] ?? { decls: [], missing: [] };
    const parser = index.files.indexOf(o.parser);
    // A field is read when tf-hostd's parser names it (as written, or snake_case in Rust).
    const read: Look = (ids) => {
      const id = ids[0] ?? "";
      const found = parser >= 0 && variantsOf(id).some((v) => index.postings.get(v)?.includes(parser));
      return { status: found ? "referenced" : "not found", hits: [{ id, strength: "strong", files: found ? [o.parser] : [], count: found ? 1 : 0 }] };
    };
    const base = { section: "json" as const, area: o.area, audience: "api" as const, ids: [], xref: NO_XREF };
    const roots = [...(o.types ?? []).map((r) => ({ ...r, printer: false })), ...(o.printers ?? []).map((r) => ({ ...r, printer: true }))];
    for (const r of roots) {
      const where = `${r.package ? `${r.package}/` : ""}${r.file}`;
      const what = r.printer ? `\`${r.name}\` (${where}), which prints \`${o.command}\`` : `\`${r.name}\` (${where}), the type of \`${o.command}\``;
      const [was, is] = [!before.missing.includes(r.name), !after.missing.includes(r.name)];
      const key = `json:${o.argv[0]}#${r.name}`;
      if (was && !is) outputs.push(finding({ ...base, key, change: "missing", title: `${what}, is gone in omp ${to}`, detail: ["the output changed or moved: read omp's new code and update tf-hostd's parser and `JSON_OUTPUTS`"], where }));
      else if (!was && is) outputs.push(finding({ ...base, key, change: "reshaped", title: `${what}, is new in omp ${to} (not in ${since}): the output has a new shape`, detail: ["check what the older omp printed; tf-hostd must read both"], where }));
      else if (!was && !is) outputs.push(finding({ ...base, key, change: "stale", title: `\`JSON_OUTPUTS\` names ${what}, which neither omp ${since} nor ${to} has`, where }));
    }
    // Roots appear and vanish above; the types they name, and their fields, here.
    const isRoot = (d: Decl) => roots.some((r) => d.name === r.name || d.name.startsWith(`${r.name}() `));
    const diff = diffDecls(before.decls, after.decls);
    const { decls, members } = declFindings("json", { ...diff, added: diff.added.filter((d) => !isRoot(d)), removed: diff.removed.filter((d) => !isRoot(d)) }, read, { area: () => o.area, audience: "api" });
    fields.push(...[...members, ...decls].map((f) => ({ ...f, key: `${f.key}@${o.argv[0]}`, title: `${f.title} — \`${o.command}\`` })));
  }
  const unwatched = new Map<string, OmpJsonCall[]>();
  for (const call of json.calls) if (!covering(json.outputs, call)) unwatched.set(call.command, [...(unwatched.get(call.command) ?? []), call]);
  for (const [command, calls] of unwatched)
    outputs.push(
      finding({
        key: `json:unwatched:${command}`,
        section: "json",
        change: "unwatched",
        title: `tf-hostd parses \`omp ${command} --json\`, which this report doesn't compare: add it to \`JSON_OUTPUTS\` (\`scripts/omp-watch-lib.ts\`)`,
        detail: [calls.map((c) => `\`${c.fn}\` ${c.file}:${c.line}`).join(", ")],
        where: `src/commands/${command.split(" ")[0]}.ts`,
        area: "platform",
        audience: "api",
        ids: [],
        xref: NO_XREF,
      }),
    );
  for (const o of json.outputs)
    if (!json.calls.some((c) => covering([o], c)))
      outputs.push(finding({ key: `json:stale:${o.argv[0]}`, section: "json", change: "stale", title: `\`JSON_OUTPUTS\` lists \`${o.command}\`, which tf-hostd no longer runs: drop it`, where: o.parser, area: o.area, audience: "api", ids: [], xref: NO_XREF }));
  const watched = json.outputs.map((o) => `\`${o.command}\` (${[...(o.types ?? []), ...(o.printers ?? [])].map((r) => `\`${r.name}\``).join(", ")})`);
  return {
    id: "json",
    title: "omp's JSON that tf-hostd parses",
    intro: `What omp prints for the ${json.outputs.length} commands whose JSON tf-hostd parses, compared between the versions: ${watched.join("; ")}. Each output's declarations with the types their fields name (followed through relative imports), and the keys of the objects its printers \`JSON.stringify\` (\`fn() JSON\`, else \`fn() returns\`). A field the parser names (camelCase, or snake_case in Rust) that changed or went is a risk; an added one breaks nothing. ${json.calls.length} \`--json\` call sites in \`crates/tf-hostd/src\`.`,
    lists: [
      { title: "Fields and types of the outputs", findings: fields },
      { title: "Outputs: their declarations, printers and tf-hostd's call sites", findings: outputs },
    ],
  };
}

function wireSection(before: Structure, after: Structure, look: Look): ReportSection {
  const wire = declFindings("wire", diffDecls(before.wire, after.wire), look, { area: () => "wire", audience: "api", within: (decl) => [decl] });
  const rpcBefore = before.rpc ?? { commands: [], defs: [] };
  const rpcAfter = after.rpc ?? { commands: [], defs: [] };
  const commands = diffRpcCommands(rpcBefore.commands, rpcAfter.commands);
  const command = (c: RpcCommandInfo, change: string, detail?: string[]) =>
    finding({ key: `rpc:${c.name}`, section: "rpc", change, title: `\`${c.name}\`${c.doc ? ` — ${c.doc}` : ""}`, ...(detail?.length ? { detail } : {}), where: "src/modes/rpc/wire/rpc-wire.schema.json", area: "rpc", audience: "api", ids: [c.name], xref: look([c.name]) });
  const defs = diffRpcDefs(rpcBefore.defs, rpcAfter.defs);
  const def = (d: RpcDefInfo, change: string, detail?: string[]) =>
    finding({
      key: `rpc:def:${d.name}`,
      section: "rpc",
      change,
      title: `\`${d.name}\`${change === "added" || change === "removed" ? ` (${[d.props.length ? `${d.props.length} properties` : "", d.enum.length ? `enum ${d.enum.slice(0, 6).map(code).join(" / ")}` : "", d.variants.length ? `${d.variants.length} variants` : ""].filter(Boolean).join(", ")})` : ""}`,
      ...(detail?.length ? { detail } : {}),
      where: "src/modes/rpc/wire/rpc-wire.schema.json",
      area: "rpc",
      audience: "api",
      ids: [d.name],
      xref: look([d.name]),
    });
  return {
    id: "wire",
    title: "Wire: pi-wire and the RPC schema",
    intro: "pi-wire carries collab's host/guest frames, agent snapshots, shell traces and TSP, which TeleFlock's collab replica (`crates/tf-collab`) speaks; a field or variant is looked up in TeleFlock files that also name its type. The RPC schema (`src/modes/rpc/wire/`) is omp's RPC mode, which TeleFlock doesn't drive: it shows what an RPC client could do, scored low.",
    lists: [
      { title: "pi-wire fields and variants", findings: wire.members },
      { title: "pi-wire exports", findings: wire.decls },
      {
        title: "RPC commands",
        findings: [...commands.added.map((c) => command(c, "added")), ...commands.removed.map((c) => command(c, "removed")), ...commands.changed.map((c) => command(c.after, "changed", c.changes))],
      },
      {
        title: "RPC schema types",
        findings: [
          ...defs.added.map((d) => def(d, "added")),
          ...defs.removed.map((d) => def(d, "removed")),
          ...defs.changed.map((c) => def(c.after, c.changes.every((x) => /^\w+ \+ /.test(x)) ? "extended" : "changed", c.changes)),
        ],
      },
    ],
  };
}

function areasSection(before: Structure, after: Structure, look: Look): ReportSection {
  const d = diffBy(Object.keys(before.areas), Object.keys(after.areas), (k) => k);
  const make = (k: string, change: string, files: number) => {
    const cli = k.startsWith("omp ");
    const last = k.replace(/\/$/, "").split(/[ /]/).pop() ?? k;
    return finding({
      key: `area:${k}`,
      section: "areas",
      change,
      title: cli ? `\`${k}\` (CLI subcommand)` : `\`${k}\` (${files} files)`,
      where: cli ? `src/commands/${last}.ts` : k,
      area: cli ? "other" : "platform",
      audience: cli ? "user" : "internal",
      ids: cli ? [last] : [],
      xref: cli ? look([last]) : { status: "n/a", hits: [] },
    });
  };
  const natives = declFindings("natives", diffDecls(before.natives, after.natives), look, { area: () => "platform", audience: "api" });
  return {
    id: "areas",
    title: "Source areas and pi-natives",
    intro: "New and removed directories of the coding agent's `src/` (two levels) and `omp` CLI subcommands (`src/commands/`): where new features live. pi-natives is omp's native addon (clipboard, desktop, VCS, …).",
    lists: [
      { title: "Added", findings: d.added.map((k) => make(k, "added", after.areas[k] ?? 0)) },
      { title: "Removed", findings: d.removed.map((k) => make(k, "removed", before.areas[k] ?? 0)) },
      { title: "pi-natives exports", findings: [...natives.decls, ...natives.members] },
    ],
  };
}

// ───────────────────────────── command line ─────────────────────────────

export interface CliArgs {
  since?: string;
  to?: string;
  json: boolean;
  out?: string;
  /** `--mark-reviewed` alone: the compared (latest) version. */
  markReviewed?: string | true;
  offline: boolean;
  help: boolean;
}

/** `--name value` and `--name=value`; versions may carry a `v`. Throws on anything else. */
export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, offline: false, help: false };
  const list = argv.flatMap((a) => (/^--[a-z-]+=/.test(a) ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a]));
  for (let i = 0; i < list.length; i++) {
    const flag = list[i]!;
    const value = () => {
      const v = list[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
      return v;
    };
    const version = () => {
      const v = value().replace(/^v/, "");
      if (!parseSemver(v)) throw new Error(`${flag}: not a version: ${v}`);
      return v;
    };
    if (flag === "--since") args.since = version();
    else if (flag === "--to") args.to = version();
    else if (flag === "--json") args.json = true;
    else if (flag === "--out") args.out = value();
    else if (flag === "--offline") args.offline = true;
    else if (flag === "--mark-reviewed") args.markReviewed = list[i + 1] !== undefined && !list[i + 1]!.startsWith("-") ? version() : true;
    else if (flag === "-h" || flag === "--help") args.help = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  return args;
}
