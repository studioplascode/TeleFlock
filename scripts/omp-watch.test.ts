import { describe, expect, test } from "bun:test";
import {
  buildIndex,
  buildReport,
  classify,
  cleanEntry,
  codeSpans,
  compareSemver,
  conflictPairs,
  diffCommands,
  diffDecls,
  diffRpcCommands,
  diffRpcDefs,
  diffSettings,
  excerpts,
  extractClassCommands,
  extractCliRules,
  extractDecls,
  extractExports,
  extractOmpImports,
  extractSettings,
  extractSlashCommands,
  extractTools,
  type Finding,
  finding,
  identifiersOf,
  idStrength,
  inRange,
  type JsonOutput,
  moduleShape,
  ompCommandLines,
  ompJsonCalls,
  oneLine,
  paramShape,
  parseArgs,
  parseBundledPackages,
  parseChangelog,
  parseSemver,
  parseSubpathRemaps,
  printedShapes,
  rankCandidates,
  relativeImports,
  remapSubpath,
  renderMarkdown,
  scoreOf,
  selectReleases,
  servedModules,
  settingArea,
  sortVersions,
  type Structure,
  summarizeRpcSchema,
  tokenize,
  typeClosure,
  usesOf,
  variantsOf,
  withInheritedMembers,
  xref,
} from "./omp-watch-lib";

describe("versions", () => {
  test("parses releases, pre-releases and build metadata", () => {
    expect(parseSemver("19.3.0")).toEqual({ major: 19, minor: 3, patch: 0, pre: [] });
    expect(parseSemver("v1.2.3-rc.1+build.5")).toEqual({ major: 1, minor: 2, patch: 3, pre: ["rc", 1] });
    expect(parseSemver("19.3")).toBeUndefined();
    expect(parseSemver("latest")).toBeUndefined();
  });

  test("orders by semver precedence, pre-releases included", () => {
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
    expect(sortVersions([...ordered].reverse())).toEqual(ordered);
    expect(compareSemver("19.0.1", "19.10.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0+a", "1.0.0+b")).toBe(0);
    expect(() => compareSemver("1.0", "1.0.0")).toThrow("not a version");
    expect(sortVersions(["19.1.0", "nope", "19.0.1"])).toEqual(["19.0.1", "19.1.0"]);
  });

  test("ranges exclude since and include to", () => {
    expect(inRange("19.0.1", "19.0.1", "19.3.0")).toBe(false);
    expect(inRange("19.3.0", "19.0.1", "19.3.0")).toBe(true);
    expect(inRange("19.3.0-beta.1", "19.0.1", "19.3.0")).toBe(true);
    expect(inRange("19.3.1", "19.0.1", "19.3.0")).toBe(false);
    expect(inRange("1.0.0", undefined, "19.3.0")).toBe(true);
    expect(inRange("Unreleased", undefined, "19.3.0")).toBe(false);
  });
});

const CHANGELOG = `# Changelog

## [Unreleased]

- not released yet

## [19.3.0] - 2026-11-28

### Breaking Changes

- \`/fast\` and \`/computer\` now toggle ([#20509](https://github.com/x/pull/20509) by [@a](https://github.com/a), [#1](https://github.com/x/issues/1)).
- Replace \`display.hideToolActivity\` with \`display.toolActivity\`.

### Added

- **Terminal:** Opt in to fullscreen with \`tui.screen: fullscreen\`.
  Wrapped onto a second line.
  - a nested bullet
### Fixed
- Fixed a thing (see [the docs](https://omp.sh/docs)).

## [19.2.1] - 2026-11-25

### Bug Fixes

- Older fix.

## 19.0.1 (2026-11-19)

Paragraph entry without a section.

#### Deep heading
- After a deep heading.
`;

describe("changelog", () => {
  const releases = parseChangelog(CHANGELOG);

  test("reads releases, kinds, wrapped lines and nested bullets; skips [Unreleased]", () => {
    expect(releases.map((r) => [r.version, r.date])).toEqual([
      ["19.3.0", "2026-11-28"],
      ["19.2.1", "2026-11-25"],
      ["19.0.1", "2026-11-19"],
    ]);
    const latest = releases[0]!;
    expect(latest.entries.map((e) => e.kind)).toEqual(["Breaking", "Breaking", "Added", "Fixed"]);
    expect(latest.entries[2]!.text).toBe("**Terminal:** Opt in to fullscreen with `tui.screen: fullscreen`.\nWrapped onto a second line.\n  - a nested bullet");
    expect(releases[1]!.entries[0]).toEqual({ kind: "Fixed", heading: "Bug Fixes", text: "Older fix." });
    expect(releases[2]!.entries.map((e) => [e.kind, e.text])).toEqual([
      ["Other", "Paragraph entry without a section."],
      ["Other", "After a deep heading."],
    ]);
  });

  test("selects (since, to], newest first", () => {
    expect(selectReleases(releases, "19.0.1", "19.3.0").map((r) => r.version)).toEqual(["19.3.0", "19.2.1"]);
    expect(selectReleases(releases, undefined, "19.2.1").map((r) => r.version)).toEqual(["19.2.1", "19.0.1"]);
    expect(selectReleases(releases, "19.3.0", "19.3.0")).toEqual([]);
  });

  test("drops credit lists, unwraps links, flattens nested bullets", () => {
    expect(cleanEntry(releases[0]!.entries[0]!.text)).toBe("`/fast` and `/computer` now toggle.");
    expect(cleanEntry(releases[0]!.entries[3]!.text)).toBe("Fixed a thing (see the docs).");
    expect(oneLine(releases[0]!.entries[2]!.text)).toBe("**Terminal:** Opt in to fullscreen with `tui.screen: fullscreen`. Wrapped onto a second line. · a nested bullet");
    expect(codeSpans("Use `a.b` or ` c ` but not ``")).toEqual(["a.b", "c"]);
  });
});

describe("areas and audience", () => {
  const known = { settings: new Set(["tui.screen", "bash.reapBackground"]), commands: new Set(["annotate"]), tools: new Set(["bash", "read"]) };

  test("keywords, bold lead-ins and known code spans pick the area", () => {
    expect(classify("**Terminal:** Opt in to fullscreen with `tui.screen: fullscreen`.", known).area).toBe("transcript");
    expect(classify("`/annotate` highlights source, selections, and diffs.", known).area).toBe("commands");
    expect(classify("Collab hosts now show when the relay reconnects.", known).area).toBe("wire");
    expect(classify("Fixed the `read` tool's output for archives.", known).area).toBe("tools");
    expect(classify("Added `archive.transcript(id)` for rendering older evaluation sessions.", known).area).toBe("eval");
    expect(classify("Nothing to see here.", known).area).toBe("other");
  });

  test("tells user-visible, API and internal changes apart", () => {
    expect(classify("Opt in to fullscreen for scrollback search.", known).audience).toBe("user");
    expect(classify("Cancel a session job with `ctx.cancelAsyncJob(id)`.", known).audience).toBe("api");
    expect(classify("Added standby tools through `Agent.setStandbyTools()`.", known).audience).toBe("api");
    expect(classify("Removed unused public CLI parser exports for configuration.", known).audience).toBe("internal");
    expect(classify("Interactive startup loads fewer modules.", known).audience).toBe("internal");
  });

  test("setting keys map to their area", () => {
    expect(settingArea("tui.screen")).toBe("transcript");
    expect(settingArea("bash.reapBackground")).toBe("tools");
    expect(settingArea("task.completionProbe")).toBe("jobs");
    expect(settingArea("compaction.summaryMaxTokens")).toBe("sessions");
    expect(settingArea("snapcompact.shape")).toBe("settings");
  });
});

describe("slash commands", () => {
  test("reads omp's registry: literals, consts, spreads, factories and getters", () => {
    const source = `
function speedToggle(name: string, description: string): SlashCommandSpec { return { name, description }; }
const LOOP: SlashCommandSpec = { name: "loop", description: "Re-submit a prompt", subcommands: [{ name: "stop", description: "" }] };
const MORE = [{ name: "more", aliases: ["mo"], description: "More" }];
export const BUILTIN_MODE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
  { name: "plan", aliases: ["p"], description: "Toggle " + "plan mode", subcommands: [{ name: "on", description: "" }, { name: "off", description: "" }] },
  speedToggle("fast", "Toggle fast service"),
  LOOP,
  ...MORE,
  { name: "model", get description() { return \`Open the \${"model"} hub\`; } },
];
const NOT_A_REGISTRY = [{ name: "ignored" }];`;
    const commands = extractSlashCommands([{ path: "src/slash-commands/builtin-modes.ts", text: source }]);
    expect(commands.map((c) => c.name)).toEqual(["plan", "fast", "loop", "more", "model"]);
    expect(commands[0]).toMatchObject({ aliases: ["p"], description: "Toggle plan mode", subcommands: ["on", "off"], file: "src/slash-commands/builtin-modes.ts" });
    expect(commands[1]!.description).toBe("Toggle fast service");
    expect(commands[2]!.subcommands).toEqual(["stop"]);
    expect(commands[3]!.aliases).toEqual(["mo"]);
    expect(commands[4]!.description).toBe("Open the … hub");
  });

  test("reads TeleFlock's catalog: subs from helpers and maps, aliases without their colon", () => {
    const source = `
const ON_OFF = (what: string): OmpSubcommand[] => [{ name: "on", description: \`Enable \${what}\` }, { name: "off", description: "x" }];
export const OMP_COMMANDS: OmpCommand[] = [
  { name: "skillful", subs: ON_OFF("skills"), mode: "direct" },
  { name: "effort", subs: ["off", "low", "high"].map((l) => ({ name: l, description: l })) },
  { name: "skill", aliases: ["skill:"] },
];`;
    const commands = extractSlashCommands([{ path: "src/core/ompCommands.ts", text: source }], /^OMP_COMMANDS$/);
    expect(commands.map((c) => [c.name, c.subcommands, c.aliases])).toEqual([
      ["skillful", ["on", "off"], []],
      ["effort", ["off", "low", "high"], []],
      ["skill", [], ["skill"]],
    ]);
  });

  test("reads bundled custom commands from their classes", () => {
    const source = `export class ReviewCommand implements CustomCommand { name = "review"; readonly description = "Launch interactive code review"; execute() {} }
class Helper { readonly name = "Not A Command"; }`;
    expect(extractClassCommands([{ path: "src/extensibility/custom-commands/bundled/review/index.ts", text: source }])).toEqual([
      { name: "review", aliases: [], description: "Launch interactive code review", subcommands: [], file: "src/extensibility/custom-commands/bundled/review/index.ts", bundled: true },
    ]);
  });

  test("diffs names, aliases, subcommands and descriptions", () => {
    const before = [
      { name: "fast", aliases: [], subcommands: ["on", "off", "status"], description: "Toggle fast", file: "a" },
      { name: "seance", aliases: [], subcommands: [], file: "a" },
    ];
    const after = [
      { name: "fast", aliases: [], subcommands: [], description: "Toggle fast service", file: "a" },
      { name: "ultrafast", aliases: [], subcommands: [], file: "a" },
    ];
    const d = diffCommands(before, after);
    expect(d.added.map((c) => c.name)).toEqual(["ultrafast"]);
    expect(d.removed.map((c) => c.name)).toEqual(["seance"]);
    expect(d.changed[0]!.changes).toEqual(["subcommands − `on`, `off`, `status`", "description: `Toggle fast` → `Toggle fast service`"]);
  });
});

describe("settings", () => {
  const source = `
const MODES = ["detailed", "concise", "hidden"] as const;
const DEFAULT_LINES = 500;
export const cfgActivity = register({
  id: "display.toolActivity",
  type: "enum",
  values: MODES,
  default: "detailed",
  ui: { tab: "appearance", group: "Display", label: "Tool Activity", description: "How tool calls show" },
});
export const cfgLines = register({
  id: "tools.lines",
  type: "number",
  default: DEFAULT_LINES,
  ui: { tab: "tools", label: "Lines", description: "Max " + "lines", options: [{ value: "100", label: "100" }, { value: "500", label: "500" }] },
});
export const cfgHidden = register({ id: "hidden.key", type: "boolean", default: false });
const dynamic = register({ id: \`x.\${name}\`, type: "boolean" });
registry.register({ id: "not.a.setting" });`;
  const settings = extractSettings([{ path: "src/modes/settings.ts", text: source }]);

  test("reads id, type, default, values, tab and description; skips computed ids and other calls", () => {
    expect(settings.map((s) => s.id)).toEqual(["display.toolActivity", "tools.lines", "hidden.key"]);
    expect(settings[0]).toEqual({
      id: "display.toolActivity",
      type: "enum",
      default: '"detailed"',
      values: ["detailed", "concise", "hidden"],
      tab: "appearance",
      group: "Display",
      label: "Tool Activity",
      description: "How tool calls show",
      ui: true,
      file: "src/modes/settings.ts",
    });
    expect(settings[1]).toMatchObject({ default: "500", values: ["100", "500"], description: "Max lines" });
    expect(settings[2]).toMatchObject({ default: "false", ui: false, tab: undefined });
  });

  test("diffs defaults, values and wording", () => {
    const changed = { ...settings[0]!, default: '"concise"', values: ["detailed", "concise", "hidden", "minimal"], description: "How model tool calls show" };
    const d = diffSettings(settings, [changed, settings[1]!]);
    expect(d.removed.map((s) => s.id)).toEqual(["hidden.key"]);
    expect(d.changed[0]!.changes).toEqual(['default: `"detailed"` → `"concise"`', "values + `minimal`", "description: `How tool calls show` → `How model tool calls show`"]);
  });

  test("long values show only the differing stretch", () => {
    const head = "Tool names, or device names of write dispatches (for example mcp__peers_wait), ";
    const [b, a] = excerpts(`${head}that may repeat consecutively with no corrective steer at all in the session.`, `${head}that may repeat back to back with no corrective steer at all in the session.`, 80);
    expect(b).toContain("consecutively");
    expect(a).toContain("back to back");
    expect(b.startsWith("…")).toBe(true);
  });
});

describe("tools and declarations", () => {
  test("finds tool classes, tool literals and the builtin list, not commands", () => {
    const source = `
export const BUILTIN_TOOL_NAMES = ["read", "bash"] as const;
export class BashTool { readonly name = "bash"; readonly label = "Bash"; }
export const imageGenTool = { name: "generate_image", label: "GenerateImage", parameters: {}, execute() {} };
export class AnnotateCommand { readonly name = "annotate"; readonly description = "Annotate"; }`;
    expect(extractTools([{ path: "src/tools/x.ts", text: source }])).toEqual([
      { name: "bash", label: "Bash", file: "src/tools/x.ts" },
      { name: "generate_image", label: "GenerateImage", file: "src/tools/x.ts" },
      { name: "read", file: "src/tools/x.ts" },
    ]);
  });

  test("a field added to BashToolDetails, a changed type, a new union variant, a new protocol number", () => {
    const before = `import type { ShellTrace } from "@oh-my-pi/pi-wire";
export interface BashToolDetails {
  exitCode?: number;
  /** True when the command timed out. */
  timedOut?: boolean;
}
export type HostFrame = { t: "hello"; v: number } | { t: "bye" };
export const COLLAB_PROTO = 3;
export function toolIntentLabel(intent: string): string { return intent; }`;
    const after = `export interface BashToolDetails {
  exitCode?: number | null;
  timedOut?: boolean;
  /** The embedded shell's live trace. */
  trace?: ShellTrace;
}
export type HostFrame = { t: "hello"; v: number } | { t: "bye" } | ({ t: "resume" } & Base);
export const COLLAB_PROTO = 4;`;
    const d = diffDecls(extractDecls(before, "a.ts"), extractDecls(after, "a.ts"));
    expect(d.removed.map((x) => x.name)).toEqual(["toolIntentLabel"]);
    const bash = d.changed.find((c) => c.name === "BashToolDetails")!;
    expect(bash.membersAdded).toEqual([{ name: "trace", optional: true, type: "ShellTrace" }]);
    expect(bash.membersChanged).toEqual([{ name: "exitCode", before: "?: number", after: "?: number | null" }]);
    expect(d.changed.find((c) => c.name === "HostFrame")!.variantsAdded).toEqual(['t: "resume"']);
    expect(d.changed.find((c) => c.name === "COLLAB_PROTO")!.other).toEqual(["value: `3` → `4`"]);
  });

  test("events of on() overloads, members of the extension API, .d.ts syntax", () => {
    const dts = `export interface ExtensionAPI {
    on(event: "session_start", handler: Handler): void;
    on(event: "goal_updated", handler: Handler): void;
    registerTool(tool: ToolDefinition): void;
    logger: Logger;
}
export declare const VERSION: "19.3.0";
export declare function load(path: string): Promise<void>;`;
    const [api, version, load] = extractDecls(dts, "types.d.ts");
    expect(api).toMatchObject({ name: "ExtensionAPI", events: ["goal_updated", "session_start"] });
    expect(api!.members!.map((m) => m.name)).toEqual(["registerTool", "logger"]);
    expect(version).toMatchObject({ kind: "const", value: '"19.3.0"' });
    expect(load).toMatchObject({ kind: "function", value: "(path: string): Promise<void>" });
  });

  test("members inherited from another file's interface: a move into a base is no change, a local base stays apart", () => {
    const before = `import type { X } from "./x.js";
export interface ExtensionContext { cwd: string; }
export interface ExtensionCommandContext extends ExtensionContext {
    waitForIdle(): Promise<void>;
    branch(entryId: string): Promise<{ cancelled: boolean }>;
}`;
    const after = `import type { SessionControlContext } from "../session-handler-types.js";
export interface ExtensionContext { cwd: string; }
export interface ExtensionCommandContext extends ExtensionContext, SessionControlContext {
    reload(): Promise<void>;
}`;
    const bases = extractDecls(
      `export interface ControlBase { on(event: "settled", handler: () => void): void; }
export interface SessionControlContext extends ControlBase, Pick<Other, "x"> {
    waitForIdle(): Promise<void>;
    branch(entryId: string): Promise<{ cancelled: boolean }>;
}`,
      "session-handler-types.d.ts",
    );
    expect(relativeImports(after)).toEqual(["../session-handler-types.js"]);
    const flat = withInheritedMembers(extractDecls(after, "types.d.ts"), bases);
    expect(flat.find((d) => d.name === "ExtensionCommandContext")).toMatchObject({ members: [{ name: "reload" }, { name: "waitForIdle" }, { name: "branch" }], events: ["settled"] });
    const d = diffDecls(withInheritedMembers(extractDecls(before, "types.d.ts"), []), flat);
    expect(d.changed.map((c) => [c.name, c.membersAdded.map((m) => m.name), c.membersRemoved.map((m) => m.name)])).toEqual([["ExtensionCommandContext", ["reload"], []]]);
  });

  test("exports: declarations, specifiers, defaults and stars; JSX in .tsx", () => {
    expect(extractExports(`export { a, b as c } from "./x"; export * from "./y"; export const d = 1, { e } = obj; export default 1; export interface F {}`)).toEqual({
      names: ["F", "a", "c", "d", "default", "e"],
      stars: ["./y"],
    });
    expect(extractExports(`export function allocateUsage(): number { return 1; }\nexport const View = () => <div>{allocateUsage()}</div>;`, "context-viewer.tsx").names).toEqual(["View", "allocateUsage"]);
  });
});

describe("TeleFlock's omp imports", () => {
  test("attributes the names read from static and dynamic imports", () => {
    const source = `
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { realThing } from "@oh-my-pi/pi-tui/x";
async function probe(load: (m: Promise<unknown>) => Promise<Record<string, unknown> | undefined>, cond: boolean) {
  const handle = (await load(import("@oh-my-pi/pi-coding-agent/task/settings")))?.cfgTaskCompletionProbe;
  const [errors, executor] = await Promise.all([load(import("@oh-my-pi/pi-ai/error")), cond ? undefined : load(import("@oh-my-pi/pi-coding-agent/task/executor"))]);
  errors?.classifyMessage; executor?.runSubagentFollowUpTurn;
  const mcp = (await import("@oh-my-pi/pi-coding-agent/mcp/settings")) as { cfgMcpEnableProjectConfig?: unknown };
  load(import("@oh-my-pi/pi-coding-agent/tools/approval")).then((m) => m?.ApprovalGate);
  const restored = await import("@oh-my-pi/pi-coding-agent/task/restore").catch(() => undefined);
  return [handle, mcp, restored?.restoreSession];
}
need(() => import("@oh-my-pi/pi-coding-agent/extensibility/skills"), "extensibility/skills", "1", ["loadSkills"]);`;
    const imports = extractOmpImports([{ path: "host/x.ts", text: source }]);
    expect(Object.fromEntries(imports.map((i) => [i.specifier, i.names]))).toEqual({
      "@oh-my-pi/pi-ai/error": ["classifyMessage"],
      "@oh-my-pi/pi-coding-agent": ["ExtensionAPI"],
      "@oh-my-pi/pi-coding-agent/extensibility/skills": ["loadSkills"],
      "@oh-my-pi/pi-coding-agent/mcp/settings": ["cfgMcpEnableProjectConfig"],
      "@oh-my-pi/pi-coding-agent/task/executor": ["runSubagentFollowUpTurn"],
      "@oh-my-pi/pi-coding-agent/task/restore": ["restoreSession"],
      "@oh-my-pi/pi-coding-agent/task/settings": ["cfgTaskCompletionProbe"],
      "@oh-my-pi/pi-coding-agent/tools/approval": ["ApprovalGate"],
      "@oh-my-pi/pi-tui/x": ["realThing"],
    });
    expect(imports.find((i) => i.specifier === "@oh-my-pi/pi-coding-agent")!.typeOnly).toBe(true);
    expect(imports.find((i) => i.specifier === "@oh-my-pi/pi-tui/x")).toMatchObject({ typeOnly: false, static: true });
    expect(imports.find((i) => i.specifier === "@oh-my-pi/pi-ai/error")!.static).toBeUndefined();
  });

  test("follows shapes declared in the file, aliases and helper parameters", () => {
    const source = `
interface ReauthModule { findMcpServerForAuth(n: string): unknown; McpReauthRefusalError?: unknown }
const reauth = () => need<ReauthModule>(() => import("@oh-my-pi/pi-coding-agent/mcp/oauth-reauth"), "mcp/oauth-reauth", "1");
function kit(core: Record<string, unknown> | undefined) { return core?.shellVisualization; }
async function probe(load: (m: Promise<unknown>) => Promise<Record<string, unknown> | undefined>) {
  const [core] = await Promise.all([load(import("@oh-my-pi/pi-coding-agent/tools/shell-viz"))]);
  const parseMod = await load(import("@oh-my-pi/pi-coding-agent/tools/html-form/parse"));
  const { parseHtmlForm } = parseMod ?? {};
  const ai = (await load(import("@oh-my-pi/pi-ai/error"))) ?? undefined;
  return [kit(core), parseHtmlForm, ai?.classifyMessage];
}`;
    const names = Object.fromEntries(extractOmpImports([{ path: "host/y.ts", text: source }]).map((i) => [i.specifier, i.names]));
    expect(names).toEqual({
      "@oh-my-pi/pi-ai/error": ["classifyMessage"],
      "@oh-my-pi/pi-coding-agent/mcp/oauth-reauth": ["McpReauthRefusalError", "findMcpServerForAuth"],
      "@oh-my-pi/pi-coding-agent/tools/html-form/parse": ["parseHtmlForm"],
      "@oh-my-pi/pi-coding-agent/tools/shell-viz": ["shellVisualization"],
    });
  });
});

describe("modules omp serves extensions", () => {
  const script = `
const BUNDLED_PACKAGES: readonly BundledPackage[] = [
  { dir: "coding-agent", npmDir: "pi-coding-agent", identifier: "PiCodingAgent", rootShim: "legacy-pi-coding-agent-shim.ts", rootWildcard: null },
  { dir: "ui", npmDir: "pi-tui", identifier: "PiUi", rootShim: null, rootWildcard: "nested" },
  { dir: "utils", npmDir: "pi-utils", identifier: "PiUtils", rootShim: null, rootWildcard: "flat" },
];`;
  test("reads the bundled packages and the subpath remaps", () => {
    expect(parseBundledPackages(script)).toEqual([
      { npmDir: "pi-coding-agent", rootWildcard: null },
      { npmDir: "pi-tui", rootWildcard: "nested" },
      { npmDir: "pi-utils", rootWildcard: "flat" },
    ]);
    const remaps = parseSubpathRemaps(`const PI_SUBPATH_REMAPS: ReadonlyMap<string, string> = new Map<string, string>([
      ["pi-ai/utils/oauth/", "pi-ai/oauth/"],
      ["pi-tui/fuzzy", "pi-coding-agent/utils/fuzzy"],
    ]);`);
    expect(remaps).toEqual([
      ["pi-ai/utils/oauth/", "pi-ai/oauth/"],
      ["pi-tui/fuzzy", "pi-coding-agent/utils/fuzzy"],
    ]);
    expect(remapSubpath("pi-tui/fuzzy", remaps)).toBe("pi-coding-agent/utils/fuzzy");
    expect(remapSubpath("pi-ai/utils/oauth/github", remaps)).toBe("pi-ai/oauth/github");
    expect(remapSubpath("pi-tui/html-form/parse", remaps)).toBe("pi-tui/html-form/parse");
  });

  test("serves explicit exports and wildcard matches, not .tsx under a .ts pattern, tests or private folders", () => {
    const agent = servedModules(
      "@oh-my-pi/pi-coding-agent",
      {
        ".": { types: "./dist/types/index.d.ts", import: "./src/index.ts" },
        "./*": { types: "./dist/types/*.d.ts", import: "./src/*.ts" },
        "./mcp/*": { types: "./dist/types/mcp/*.d.ts", import: "./src/mcp/*.ts" },
        "./tools/*": { import: "./src/tools/*.js" },
        "./async": { types: "./dist/types/async/index.d.ts", import: "./src/async/index.ts" },
      },
      ["src/index.ts", "src/main.ts", "src/mcp/manager.ts", "src/mcp/host/store.ts", "src/mcp/manager.test.ts", "src/mcp/_private/x.ts", "src/tools/a.tsx", "src/async/index.ts", "src/ui/overlays/panels/context-viewer.tsx"],
      null,
    );
    expect([...agent.keys()].sort()).toEqual([
      "@oh-my-pi/pi-coding-agent",
      "@oh-my-pi/pi-coding-agent/async",
      "@oh-my-pi/pi-coding-agent/mcp/host/store",
      "@oh-my-pi/pi-coding-agent/mcp/manager",
      "@oh-my-pi/pi-coding-agent/tools/a",
    ]);
    expect(agent.get("@oh-my-pi/pi-coding-agent/mcp/manager")).toEqual({ file: "src/mcp/manager.ts", types: "dist/types/mcp/manager.d.ts" });
    const tui = servedModules("@oh-my-pi/pi-tui", { "./*": { import: "./src/*.ts" } }, ["src/theme/runtime.ts", "src/html-form/view.tsx"], "nested");
    expect([...tui.keys()]).toEqual(["@oh-my-pi/pi-tui/theme/runtime"]);
    const utils = servedModules("@oh-my-pi/pi-utils", { "./*": { import: "./src/*.ts" } }, ["src/dirs.ts", "src/deep/x.ts"], "flat");
    expect([...utils.keys()]).toEqual(["@oh-my-pi/pi-utils/dirs"]);
  });
});

describe("declared signatures and TeleFlock's uses", () => {
  test("functions, consts, class constructors and members, re-exports and stars", () => {
    const dts = `
export declare function loadSkills(options?: LoadSkillsOptions): Promise<LoadSkillsResult>;
export declare const cfgSkills: Derived<{ enabled: boolean }>;
export declare class MCPManager {
    #private;
    private cwd;
    static instance(): MCPManagerApi | undefined;
    constructor(cwd: string, loadConfigs?: MCPConfigLoader, idleMs?: number);
    getTools(scope?: string): CustomTool[];
    get size(): number;
}
export { getMarketplacesRegistryPath } from "@oh-my-pi/pi-utils";
export { local as renamed };
export * from "./types.js";`;
    const shape = moduleShape(dts, "dist/types/mcp/manager.d.ts");
    expect(shape.decls.get("loadSkills")).toMatchObject({ kind: "function", line: 2, lines: ["(options?: LoadSkillsOptions): Promise<LoadSkillsResult>"] });
    expect(shape.decls.get("cfgSkills")).toMatchObject({ kind: "const", lines: ["Derived<{ enabled: boolean }>"] });
    const manager = shape.decls.get("MCPManager")!;
    expect(manager.lines).toEqual(["(cwd: string, loadConfigs?: MCPConfigLoader, idleMs?: number)"]);
    expect(manager.members).toEqual({ cwd: "private", "static instance": "(): MCPManagerApi | undefined", getTools: "(scope?: string): CustomTool[]", size: "get (): number" });
    expect(shape.reexports.get("getMarketplacesRegistryPath")).toEqual({ from: "@oh-my-pi/pi-utils", name: "getMarketplacesRegistryPath" });
    expect(shape.reexports.get("renamed")).toEqual({ from: "", name: "local" });
    expect(shape.stars).toEqual(["./types.js"]);
  });

  test("parameter shapes ignore types but not names, optionality or rests", () => {
    expect(paramShape("(cwd: string, toolCache?: MCPToolCache | null, loadConfigs?: (c: string) => Promise<X>, reconnectPolicy?: P)")).toEqual(["cwd", "toolCache?", "loadConfigs?", "reconnectPolicy?"]);
    expect(paramShape("(cwd: string, loadConfigs?: MCPConfigLoader, idleMs?: number)")).toEqual(["cwd", "loadConfigs?", "idleMs?"]);
    expect(paramShape('(o: { a: "x,y" }, n = 3, ...rest: string[]): void')).toEqual(["o", "n?", "...rest"]);
    expect(paramShape("({ a, b }: Opts, [x]: T[])")).toEqual(["{…}", "[…]"]);
    expect(paramShape("(a: Map<string, number>)")).toEqual(paramShape("(a: Record<string, number>)"));
  });

  test("uses: calls with argument counts, constructions, reads and `in` tests", () => {
    const uses = usesOf([{ path: "host/m.ts", text: `const m = new MCPManager(cwd, loader);\nif ("loadConfigs" in m) m.setAuthStorage(s);\nconst t = m.getTools;` }]);
    expect(uses.get("MCPManager")).toEqual([{ file: "host/m.ts", line: 1, how: "new", args: 2 }]);
    expect(uses.get("loadConfigs")).toEqual([{ file: "host/m.ts", line: 2, how: "in" }]);
    expect(uses.get("setAuthStorage")).toEqual([{ file: "host/m.ts", line: 2, how: "call", args: 1 }]);
    expect(uses.get("getTools")).toEqual([{ file: "host/m.ts", line: 3, how: "read" }]);
  });
});

describe("omp's command line", () => {
  const args = `
export function parseArgs(args: string[]) {
  for (const arg of args) {
    if (arg === "--no-tools") result.noTools = true;
    else if (arg === "--print" || arg === "-p") result.print = true;
    else if (arg.startsWith("--profile=")) result.profile = arg;
  }
  if (result.noTools && result.extensions?.length) {
    throw new CliUsageError("--no-tools cannot be combined with --extension, -e, --hook, or --trusted-extension");
  }
  if (result.systemPrompt !== undefined && result.systemPromptTemplate !== undefined) throw new CliUsageError("--system-prompt and --system-prompt-template cannot be combined");
  throw new CliUsageError(\`--restore requires an interactive terminal (not --print or --mode).\`);
}`;
  const tables = `export const STRING_SETTERS = { "--mode": set, "--extension": set, "-e": set, "--hook": set, "--system-prompt": set, "--system-prompt-template": set };`;

  test("flags and refused pairs from args.ts and flag-tables.ts", () => {
    expect(conflictPairs("--goal requires an interactive terminal (not --print or --mode).")).toEqual([
      ["--goal", "--print"],
      ["--goal", "--mode"],
    ]);
    expect(conflictPairs("--goal requires goal.enabled to be enabled.")).toEqual([]);
    const rules = extractCliRules([
      { path: "src/cli/args.ts", text: args },
      { path: "src/cli/flag-tables.ts", text: tables },
    ]);
    expect(rules.flags).toEqual(["--extension", "--hook", "--mode", "--no-tools", "--print", "--profile", "--system-prompt", "--system-prompt-template", "-e", "-p"]);
    expect(rules.conflicts.map((c) => `${c.flag}~${c.other}`)).toEqual([
      "--no-tools~--extension",
      "--no-tools~-e",
      "--no-tools~--hook",
      "--no-tools~--trusted-extension",
      "--system-prompt~--system-prompt-template",
      "--restore~--print",
      "--restore~--mode",
    ]);
  });

  test("tf-hostd's command lines: functions naming omp, flags with lines, no tests or comments", () => {
    const rust = `
/// argv of a throwaway omp: "--no-tools" in a doc comment is not an argument.
fn rpc_args() -> [&'static str; 3] {
    ["--mode", "rpc", "--no-tools"]
}

fn helper(cmd: &mut Command, ext: &Path) {
    // omp ≥ 19.2 refuses "--no-tools" next to "-e"
    let c = '"';
    cmd.args(["--mode", "rpc", "--no-tools", "-e"]).arg(ext).arg(format!("--resume={}", c));
    let r = r#"--not-a-flag "quoted""#;
}

fn git(root: &Path) { run(root, &["cat-file", "-e", "x"]); }

#[cfg(test)]
mod tests {
    fn omp_fixture() -> Vec<&'static str> { vec!["--no-tools", "-e"] }
}`;
    const lines = ompCommandLines([{ path: "crates/tf-hostd/src/ops/x.rs", text: rust }]);
    expect(lines.map((l) => `${l.fn}:${l.line} ${l.flags.map((f) => `${f.flag}@${f.line}`).join(" ")}`)).toEqual(["rpc_args:3 --mode@4 --no-tools@4", "helper:7 --mode@10 --no-tools@10 -e@10 --resume@10"]);
  });
});

describe("TeleFlock's use of omp in the report", () => {
  const base: Structure = { version: "", commands: [], settings: [], tools: [], details: [], extension: [], wire: [], natives: [], areas: {} };
  test("fatal imports, changed signatures and refused command lines rank first", () => {
    const rules = (conflicts: boolean) => ({ flags: ["--mode", "--no-tools", "-e"], conflicts: conflicts ? [{ flag: "--no-tools", other: "-e", message: "--no-tools cannot be combined with -e" }] : [] });
    const sig = (lines: string[], line: number) => ({ kind: "class" as const, file: "dist/types/mcp/manager.d.ts", line, lines, members: { getTools: "(): T[]" } });
    const report = buildReport({
      meta: { since: "19.0.1", to: "19.3.0", releases: [], packages: [], generatedAt: "", notes: [] },
      changelogs: [],
      before: { ...base, version: "19.0.1", cli: rules(false) },
      after: { ...base, version: "19.3.0", cli: rules(true) },
      teleflock: {
        index: buildIndex([]),
        app: [],
        hostd: [],
        uses: usesOf([{ path: "host/m.ts", text: "new MCPManager(cwd, null, loader);" }]),
        commandLines: [{ file: "crates/tf-hostd/src/ops/mcp/helper.rs", fn: "start", line: 226, flags: [{ flag: "--mode", line: 240 }, { flag: "--no-tools", line: 240 }, { flag: "-e", line: 240 }] }],
      },
      imports: [
        { import: { specifier: "@oh-my-pi/pi-tui/html-form/parse", names: ["parseHtmlForm"], typeOnly: false, files: ["host/b.ts"] }, before: { found: true, missing: [] }, after: { found: false, missing: ["parseHtmlForm"], fatal: true } },
        { import: { specifier: "@oh-my-pi/pi-coding-agent/ui/x", names: ["y"], typeOnly: false, files: ["host/b.ts"] }, before: { found: false, missing: ["y"], unserved: "src/ui/x.tsx" }, after: { found: false, missing: ["y"], unserved: "src/ui/x.tsx" } },
      ],
      signatures: [
        { specifier: "@oh-my-pi/pi-coding-agent/mcp/manager", name: "MCPManager", files: ["host/m.ts"], before: sig(["(cwd: string, toolCache?: C | null, loadConfigs?: L)"], 164), after: sig(["(cwd: string, loadConfigs?: L, idleMs?: number)"], 149) },
      ],
    });
    const usage = report.sections.find((s) => s.id === "usage")!;
    expect(usage.lists.map((l) => l.findings.map((f) => `${f.change} ${f.key}`))).toEqual([
      ["fatal import:@oh-my-pi/pi-tui/html-form/parse", "stale import:@oh-my-pi/pi-coding-agent/ui/x"],
      ["signature signature:@oh-my-pi/pi-coding-agent/mcp/manager#MCPManager"],
      ["fatal cli:crates/tf-hostd/src/ops/mcp/helper.rs#start:--no-tools+-e"],
    ]);
    expect(usage.lists[1]!.findings[0]!.detail).toEqual([
      "omp 19.0.1: `(cwd: string, toolCache?: C | null, loadConfigs?: L)` (dist/types/mcp/manager.d.ts:164)",
      "omp 19.3.0: `(cwd: string, loadConfigs?: L, idleMs?: number)` (dist/types/mcp/manager.d.ts:149)",
      "TeleFlock: host/m.ts:1 (new, 3 args)",
    ]);
    expect(usage.lists[2]!.findings[0]!.detail).toEqual(["`--no-tools` at crates/tf-hostd/src/ops/mcp/helper.rs:240, `-e` at crates/tf-hostd/src/ops/mcp/helper.rs:240", "omp 19.0.1 accepted it"]);
    expect(report.candidates.slice(0, 3).map((f) => f.change)).toEqual(["fatal", "fatal", "signature"]);
    expect(renderMarkdown(report)).toContain("compiled and bundled omp serve extensions only the package's exported modules");
  });
});

describe("omp's JSON that tf-hostd parses", () => {
  const files = (tree: Record<string, string>) => (pkg: string, file: string) => tree[`${pkg}:${file}`];
  const model = `
import type { DaemonState, UnitScope, UnitSnapshot } from "../daemon/daemon-types";
export interface PsDaemonInfo { pid: number; build: string; startedAt: number }
export interface PsScopeReport { scope: UnitScope; units: UnitSnapshot[] }
export interface PsBoard { daemon?: PsDaemonInfo; reports: PsScopeReport[] }
export interface Unrelated { x: Map<string, DaemonState> }`;
  const types = (extra: string) => `
export type DaemonState = "starting" | "ready" | "exited";
export type UnitScope = { kind: "global" } | { kind: "project"; dir: string };
export interface UnitPolicy { hold: "leases" | "persist"; idleMs: number }
export interface UnitSnapshot { id: string; key: string; state: DaemonState; pids: number[]; policy: UnitPolicy; ${extra}
  /** A method is no JSON. */
  render(theme: Theme): string }`;

  test("a type's closure follows its fields through its file, relative imports, re-exports and stars", () => {
    const tree = {
      "pi-coding-agent:src/cli/ps-model.ts": model,
      "pi-coding-agent:src/daemon/daemon-types.ts": "export * from './unit-types';",
      "pi-coding-agent:src/daemon/unit-types.ts": types("owner?: string;"),
    };
    const shape = typeClosure(
      [
        { file: "src/cli/ps-model.ts", name: "PsBoard" },
        { file: "src/cli/ps-model.ts", name: "Gone" },
      ],
      files(tree),
    );
    expect(shape.decls.map((d) => `${d.name} ${d.file}`)).toEqual([
      "PsBoard src/cli/ps-model.ts",
      "PsDaemonInfo src/cli/ps-model.ts",
      "PsScopeReport src/cli/ps-model.ts",
      "UnitScope src/daemon/unit-types.ts",
      "UnitSnapshot src/daemon/unit-types.ts",
      "DaemonState src/daemon/unit-types.ts",
      "UnitPolicy src/daemon/unit-types.ts",
    ]);
    expect(shape.missing).toEqual(["Gone"]);
    // Another package's declarations are named by their package.
    const usage = typeClosure([{ package: "pi-ai", file: "src/usage.ts", name: "UsageReport" }], files({ "pi-ai:src/usage.ts": "import { Provider } from './types.js';\nexport interface UsageReport { provider: Provider; limits: Record<string, number> }", "pi-ai:src/types.ts": 'export type Provider = "anthropic" | "openai";' }));
    expect(usage.decls.map((d) => d.file)).toEqual(["pi-ai/src/usage.ts", "pi-ai/src/types.ts"]);
  });

  test("printers: the keys of what a function stringifies, else of the object it returns", () => {
    const cli = `
function handleGet(key, json) {
  if (json) console.log(JSON.stringify(redacted ? { key: setting.id, redacted: true } : { key: setting.id, value }));
}
async function printEntries(entries, json) {
  const result: Record<string, { value?: unknown; type: string }> = {};
  await writeStdout(JSON.stringify(result, null, 2));
}
async function runList(flags) {
  const payload = { generatedAt: Date.now(), reports: trimmed, ...extra };
  if (flags.json) process.stdout.write(JSON.stringify(providers.map(p => ({ id: p.id, name: p.name }))));
  else process.stdout.write(JSON.stringify(payload));
}
const toModelJson = (model) => { return { provider: model.provider, id: model.id }; };`;
    const keys = (fn: string) => printedShapes(cli, "src/cli/x.ts", fn)?.map((d) => `${d.name}: ${d.members?.map((m) => (m.name === "(type)" ? m.type : m.name)).join(", ") ?? d.value}`);
    expect(keys("handleGet")).toEqual(["handleGet() JSON: key, redacted, value"]);
    expect(keys("printEntries")).toEqual(["printEntries() JSON: Record<string, { value?: unknown; type: string }>"]);
    expect(keys("runList")).toEqual(["runList() JSON: id, name", "runList() JSON #2: generatedAt, reports, ...extra"]);
    expect(keys("toModelJson")).toEqual(["toModelJson() returns: provider, id"]);
    expect(printedShapes(cli, "src/cli/x.ts", "missing")).toBeUndefined();
  });

  test("tf-hostd's --json call sites: the omp subcommand of each argv, no gh, no tests", () => {
    const rust = `
/// omp's units.
async fn list() -> Result<String, ApiError> {
    let args = ["ps", "--all", "--json"].map(String::from);
    omp(&args).await
}

/// The unit as omp left it.
async fn act(verb: &str, id: &str) {
    let out = omp(&strings(&["ps", "info", id, "--json"])).await;
    let mut args = vec!["config".to_string(), "list".into()];
    args.push("--json".into());
}

/// gh's accounts.
fn gh_status(bin: &Path) { run(bin, &["auth", "status", "--json", "hosts"]); }

#[cfg(test)]
mod tests {
    fn omp_fixture() { run(&["usage", "--json"]); }
}`;
    const calls = ompJsonCalls([{ path: "crates/tf-hostd/src/ops/x.rs", text: rust }], new Set(["ps", "config", "usage", "auth"]));
    expect(calls.map((c) => `${c.command} ${c.fn}:${c.line}`)).toEqual(["ps list:4", "ps info act:10", "config list act:12"]);
  });

  test("a field the parser reads that went is a risk; a new shape and an unwatched command lead; an added field trails", () => {
    const shape = (tree: Record<string, string>) => typeClosure([{ file: "src/cli/ps-model.ts", name: "PsBoard" }], files(tree));
    const before = shape({ "pi-coding-agent:src/cli/ps-model.ts": model, "pi-coding-agent:src/daemon/daemon-types.ts": types("owner?: string; generation: string;") });
    const after = shape({ "pi-coding-agent:src/cli/ps-model.ts": model, "pi-coding-agent:src/daemon/daemon-types.ts": types("owner?: number; adopted?: boolean;") });
    const outputs: JsonOutput[] = [
      { command: "omp ps --json", argv: ["ps"], parser: "crates/tf-hostd/src/ops/services.rs", area: "jobs", types: [{ file: "src/cli/ps-model.ts", name: "PsBoard" }], printers: [{ file: "src/cli/ps-cli.ts", name: "runList" }] },
      { command: "omp gc --json", argv: ["gc"], parser: "crates/tf-hostd/src/ops/cleanup/storage.rs", area: "sessions", types: [{ file: "src/cli/gc-cli.ts", name: "GcResult" }] },
    ];
    const empty = (version: string): Structure => ({ version, commands: [], settings: [], tools: [], details: [], extension: [], wire: [], natives: [], areas: {} });
    const report = buildReport({
      meta: { since: "19.4.8", to: "19.7.0", releases: [], packages: [], generatedAt: "", notes: [] },
      changelogs: [],
      before: empty("19.4.8"),
      after: empty("19.7.0"),
      teleflock: { index: buildIndex([{ path: "crates/tf-hostd/src/ops/services.rs", text: "struct UnitSnapshot { generation: Option<String>, owner: Option<String> }" }]), app: [], hostd: [] },
      imports: [],
      json: {
        outputs,
        before: { "omp ps --json": { decls: before.decls, missing: ["runList"] }, "omp gc --json": { decls: [], missing: ["GcResult"] } },
        after: { "omp ps --json": { decls: after.decls, missing: [] }, "omp gc --json": { decls: [], missing: ["GcResult"] } },
        calls: [
          { file: "crates/tf-hostd/src/ops/services.rs", fn: "list", line: 4, command: "ps" },
          { file: "crates/tf-hostd/src/ops/models.rs", fn: "fetch", line: 9, command: "models" },
        ],
      },
    });
    const json = report.sections.find((s) => s.id === "json")!;
    const rows = (i: number) => json.lists[i]!.findings.map((f) => `${f.change} ${f.why} ${f.key}`);
    expect(rows(0)).toEqual(["removed risk json:UnitSnapshot.generation@ps", "changed risk json:UnitSnapshot.owner@ps", "added gap json:UnitSnapshot.adopted@ps"]);
    expect(rows(1)).toEqual(["reshaped risk json:ps#runList", "unwatched risk json:unwatched:models", "stale risk json:gc#GcResult", "stale risk json:stale:gc"]);
    const owner = json.lists[0]!.findings[1]!;
    expect(owner.detail).toEqual(["`?: string` → `?: number`"]);
    expect(owner.xref.hits[0]!.files).toEqual(["crates/tf-hostd/src/ops/services.rs"]);
    expect(json.lists[1]!.findings[1]!.detail).toEqual(["`fetch` crates/tf-hostd/src/ops/models.rs:9"]);
    expect(renderMarkdown(report)).toContain("## omp's JSON that tf-hostd parses");
  });
});

describe("RPC schema", () => {
  test("summarizes commands and types, and diffs them", () => {
    const schema = (extra: Record<string, unknown>, commands: string[]) => ({
      $defs: {
        StopReason: { enum: ["stop", "error"] },
        RpcFrame: { oneOf: [{ $ref: "#/$defs/Ready" }, { properties: { type: { const: "event" } } }] },
        SessionState: { properties: { model: {}, ...extra }, required: ["model"] },
      },
      "x-rpc": { commands: commands.map((name) => ({ name, doc: `${name} doc`, params: `${name}Params`, result: null })) },
    });
    const before = summarizeRpcSchema(schema({}, ["prompt"]));
    expect(before.defs.find((d) => d.name === "RpcFrame")!.variants).toEqual(["Ready", 'type: "event"']);
    expect(before.commands).toEqual([{ name: "prompt", doc: "prompt doc", params: "promptParams", result: undefined }]);
    const after = summarizeRpcSchema(schema({ thinkingLevels: {} }, ["prompt", "clear_context"]));
    expect(diffRpcCommands(before.commands, after.commands).added.map((c) => c.name)).toEqual(["clear_context"]);
    expect(diffRpcDefs(before.defs, after.defs).changed.map((c) => [c.after.name, c.changes])).toEqual([["SessionState", ["properties + `thinkingLevels`"]]]);
    expect(summarizeRpcSchema("not a schema")).toEqual({ commands: [], defs: [] });
  });
});

describe("cross-reference", () => {
  const corpus = [
    { path: "src/a.ts", text: "settings.get('task.completionProbe'); const fooBar = 1;" },
    { path: "crates/b.rs", text: "fn cancel_async_job() {} // bash trace of xd://report_issue" },
    { path: "docs/c.md", text: "bash notes and `/plan-review`" },
    ...Array.from({ length: 45 }, (_, i) => ({ path: `src/filler${i}.ts`, text: "commonword everywhere" })),
  ];
  const index = buildIndex(corpus);

  test("tokens: compounds with their parts, URL schemes", () => {
    const tokens = tokenize("omp's `task.completionProbe` and /plan-review use xd://x");
    for (const t of ["task.completionProbe", "task", "completionProbe", "plan-review", "plan", "review", "xd://"]) expect(tokens.has(t)).toBe(true);
    expect(variantsOf("cancelAsyncJob")).toContain("cancel_async_job");
    expect(variantsOf("clear_context")).toContain("clearContext");
  });

  test("identifier strength", () => {
    expect(["/fast", "tui.screen", "cancelAsyncJob", "OMP_AUTH", "xd://", "kimi-code-global"].map(idStrength)).toEqual(["strong", "strong", "strong", "strong", "strong", "strong"]);
    expect(idStrength("fullscreen")).toBe("plain");
    expect(idStrength("bash")).toBe("weak");
  });

  test("statuses: referenced, partial, not found, common", () => {
    expect(xref(index, ["cancelAsyncJob"])).toMatchObject({ status: "referenced", hits: [{ id: "cancelAsyncJob", files: ["crates/b.rs"], count: 1 }] });
    expect(xref(index, ["task.completionProbe", "missingThing"]).status).toBe("partial");
    expect(xref(index, ["nothingHereAtAll"]).status).toBe("not found");
    expect(xref(index, ["commonword"])).toMatchObject({ status: "common", hits: [{ common: true, count: 45 }] });
    expect(xref(index, ["xd://"]).status).toBe("referenced");
    expect(xref(index, []).status).toBe("n/a");
  });

  test("strong identifiers decide; plain words only without them; weak ones never", () => {
    expect(xref(index, ["bash"]).status).toBe("common");
    expect(xref(index, ["task.completionProbe", "bash"]).status).toBe("referenced");
    expect(xref(index, ["nothingHereAtAll", "bash"]).status).toBe("not found");
  });

  test("a qualifier narrows a field to files naming its tool", () => {
    expect(xref(index, ["trace"], { within: ["bash"] })).toMatchObject({ status: "referenced", hits: [{ files: ["crates/b.rs"] }] });
    expect(xref(index, ["fooBar"], { within: ["bash"] }).status).toBe("not found");
    // A qualifier TeleFlock never mentions doesn't narrow anything.
    expect(xref(index, ["fooBar"], { within: ["unheardOf"] }).status).toBe("referenced");
  });

  test("slash commands are looked up in the catalogs", () => {
    const commands = new Set(["plan", "fast"]);
    expect(xref(index, ["/plan"], { commands })).toMatchObject({ status: "referenced", hits: [{ catalog: true }] });
    expect(xref(index, ["/annotate", "/fast"], { commands }).status).toBe("partial");
  });

  test("identifiers of code spans", () => {
    const ids = identifiersOf(["/fast ultra", "--no-tools", "--preset <name>", "ctx.cancelAsyncJob(id)", "display.toolActivity", "xd://<tool>/<topic>", "@oh-my-pi/pi-tui", "on", "kimi-code-global", "AgentLoopError"]);
    expect(ids).toEqual(["/fast", "no-tools", "preset", "ctx.cancelAsyncJob", "cancelAsyncJob", "display.toolActivity", "toolActivity", "xd://", "kimi-code-global", "AgentLoopError"]);
  });
});

describe("scoring and ranking", () => {
  const index = buildIndex([{ path: "src/a.ts", text: "/* uses */ cancelAsyncJob display.toolActivity" }]);
  const entry = (key: string, change: string, text: string, pkg = "pi-coding-agent"): Finding => {
    const ids = identifiersOf(codeSpans(text));
    const { area, audience } = classify(text);
    return finding({ key, section: "changelog", change, title: text, where: `${pkg} CHANGELOG`, package: pkg, version: "19.3.0", area, audience, ids, xref: xref(index, ids) });
  };

  test("gaps and risks outrank fixes and internals; the package and structure weigh in", () => {
    const gap = entry("gap", "Added", "Opt in to fullscreen with `tui.screen: fullscreen` for scrollback search in the composer.");
    const risk = entry("risk", "Breaking", "Replace `display.toolActivity` with `display.mode` in the transcript.");
    const fix = entry("fix", "Fixed", "Fixed transcript rendering of long lines.");
    const internal = entry("internal", "Changed", "Interactive startup loads fewer modules.");
    expect(gap.why).toBe("gap");
    expect(risk.why).toBe("risk");
    expect(gap.score).toBeGreaterThan(fix.score);
    expect(risk.score).toBeGreaterThan(fix.score);
    expect(fix.score).toBeGreaterThan(internal.score);
    const tui = entry("tui", "Added", "Opt in to fullscreen with `tui.screen: fullscreen` for scrollback search in the composer.", "pi-tui");
    expect(gap.score - tui.score).toBe(3);
    const base = { change: "added", area: "transcript", audience: "user" as const, xref: { status: "not found" as const, hits: [] } };
    expect(scoreOf({ ...base, section: "changelog" }).score - scoreOf({ ...base, section: "settings" }).score).toBe(2);
    expect(scoreOf({ ...base, change: "Added", section: "changelog", xref: { status: "referenced", hits: [] } }).why).toBe("matched?");
    expect(scoreOf({ ...base, change: "missing", section: "imports", xref: { status: "n/a", hits: [] } }).why).toBe("risk");
  });

  test("structural findings fold into the changelog entry naming them; matched additions leave the list", () => {
    const text = "Opt in to fullscreen with `tui.screen: fullscreen` for scrollback search in the composer.";
    const changelog = entry("changelog:x", "Added", text);
    const setting = finding({ key: "setting:tui.screen", section: "settings", change: "added", title: "`tui.screen`", where: "src/modes/settings.ts", area: "transcript", audience: "user", ids: ["tui.screen"], xref: xref(index, ["tui.screen"]) });
    const plainField = finding({ key: "wire:X.cursor", section: "wire", change: "added", title: "`X.cursor`", where: "pi-wire", area: "wire", audience: "api", ids: ["fullscreen"], xref: xref(index, ["fullscreen"]) });
    const matched = entry("changelog:y", "Added", "Use `display.toolActivity` to pick a layout.");
    const ranked = rankCandidates([setting, changelog, plainField, matched], 10);
    expect(ranked.map((f) => f.key)).toEqual(["changelog:x", "wire:X.cursor"]);
    expect(changelog.related).toEqual(["setting:tui.screen"]);
    expect(setting.related).toEqual(["changelog:x"]);
    expect(plainField.related).toBeUndefined();
  });
});

describe("report", () => {
  const empty = (version: string): Structure => ({ version, commands: [], settings: [], tools: [], details: [], extension: [], wire: [], natives: [], areas: {} });

  test("builds every section and renders Markdown", () => {
    const before: Structure = {
      ...empty("19.0.1"),
      commands: [
        { name: "fast", aliases: [], subcommands: ["on", "off"], file: "src/slash-commands/builtin-modes.ts" },
        { name: "commit", aliases: [], subcommands: [], file: "src/slash-commands/builtin-commit.ts" },
      ],
      details: [{ name: "BashToolDetails", kind: "interface", file: "src/tools/bash.ts", members: [{ name: "exitCode", optional: true, type: "number" }] }],
    };
    const after: Structure = {
      ...empty("19.3.0"),
      commands: [
        { name: "fast", aliases: [], subcommands: [], file: "src/slash-commands/builtin-modes.ts" },
        { name: "commit", aliases: [], subcommands: [], file: "src/slash-commands/builtin-commit.ts" },
        { name: "annotate", aliases: [], subcommands: [], description: "Annotate a diff | text", file: "x.ts", bundled: true },
      ],
      settings: [{ id: "tui.screen", type: "enum", values: ["inline", "fullscreen"], default: '"inline"', tab: "appearance", ui: true, file: "src/modes/settings.ts" }],
      details: [{ name: "BashToolDetails", kind: "interface", file: "src/tools/details/bash.ts", members: [{ name: "exitCode", optional: true, type: "number" }, { name: "trace", optional: true, type: "ShellTrace" }] }],
      areas: { "src/ui/": 443, "omp auth": 1 },
    };
    const releases = parseChangelog(CHANGELOG);
    const report = buildReport({
      meta: { since: "19.0.1", to: "19.3.0", releases: ["19.3.0"], packages: ["pi-coding-agent"], generatedAt: "2026-11-29 12:00 UTC", notes: [] },
      changelogs: [{ package: "pi-coding-agent", releases: selectReleases(releases, "19.0.1", "19.3.0") }],
      before,
      after,
      teleflock: {
        index: buildIndex([{ path: "crates/x.rs", text: "bash trace" }]),
        app: [
          { name: "fast", aliases: [], subcommands: [], file: "c" },
          { name: "seance", aliases: [], subcommands: [], file: "c" },
        ],
        hostd: ["fast", "seance", "plan"],
      },
      imports: [{ import: { specifier: "@oh-my-pi/pi-tui/html-form/parse", names: ["parseHtmlForm"], typeOnly: false, files: ["host/b.ts"] }, before: { found: true, missing: [] }, after: { found: false, missing: ["parseHtmlForm"] } }],
    });
    const keys = (id: string) => report.sections.find((s) => s.id === id)!.lists.flatMap((l) => l.findings.map((f) => `${f.change} ${f.key}`));
    expect(keys("commands")).toEqual(["added command:/annotate", "changed command:/fast", "uncovered command:/commit", "stale command:stale:/seance", "mismatch command:mismatch:/plan"]);
    expect(keys("settings")).toEqual(["added setting:tui.screen"]);
    expect(keys("tools")).toEqual(["added details:BashToolDetails.trace"]);
    expect(keys("usage")).toEqual(["missing import:@oh-my-pi/pi-tui/html-form/parse"]);
    expect(keys("areas")).toEqual(["added area:omp auth", "added area:src/ui/"]);
    expect(report.candidates[0]!.key).toBe("import:@oh-my-pi/pi-tui/html-form/parse");
    expect(report.sections.find((s) => s.id === "tools")!.lists[2]!.findings[0]!.xref.status).toBe("referenced");
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("# omp changes since TeleFlock's last review: 19.0.1 → 19.3.0");
    expect(markdown).toContain("### pi-coding-agent 19.3.0 (2026-11-28) (4)");
    expect(markdown).toContain("**Breaking**\n\n- `/fast` and `/computer` now toggle.");
    expect(markdown).toContain("Annotate a diff \\| text");
  });
});

describe("command line", () => {
  test("versions, flags and --name=value", () => {
    expect(parseArgs(["--since", "v19.0.1", "--to=19.3.0", "--json", "--out", "x.md"])).toEqual({ since: "19.0.1", to: "19.3.0", json: true, out: "x.md", offline: false, help: false });
    expect(parseArgs(["--mark-reviewed"]).markReviewed).toBe(true);
    expect(parseArgs(["--mark-reviewed", "19.3.0"]).markReviewed).toBe("19.3.0");
    expect(parseArgs(["--mark-reviewed", "--offline"])).toMatchObject({ markReviewed: true, offline: true });
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  test("refuses missing values, non-versions and unknown flags", () => {
    expect(() => parseArgs(["--since"])).toThrow("--since needs a value");
    expect(() => parseArgs(["--to", "latest"])).toThrow("not a version");
    expect(() => parseArgs(["--bogus"])).toThrow("unknown argument");
  });
});
