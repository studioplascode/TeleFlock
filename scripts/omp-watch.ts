#!/usr/bin/env bun
/**
 * omp-watch: what changed in omp since TeleFlock last reviewed it, ranked by how likely it is worth
 * matching (docs/research/omp-watch.md).
 *
 *   bun scripts/omp-watch.ts [--since <ver>] [--to <ver>] [--json] [--out <file>] [--offline]
 *   bun scripts/omp-watch.ts --mark-reviewed [<ver>]
 *
 * `--since` defaults to the baseline in docs/research/omp-baseline.json, `--to` to the latest omp on
 * npm. The packages of both versions are cached under .research/omp-src/v<ver>/ (unpacked next to
 * their .tgz) and reused; with the registry unreachable (or `--offline`) only the cache is used.
 * The report goes to stdout or `--out`, progress to stderr. The pure parts are in omp-watch-lib.ts.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as W from "./omp-watch-lib";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, ".research/omp-src");
const BASELINE = join(ROOT, "docs/research/omp-baseline.json");
const REGISTRY = "https://registry.npmjs.org";
const SCOPE = "@oh-my-pi";
const MAIN = "pi-coding-agent";

/** What the report reads of each package: its CHANGELOG (from the newer tree) and/or its sources (both trees). */
interface PackageUse {
  name: string;
  changelog: boolean;
  sources: boolean;
}

/** Packages TeleFlock's `host/` imports are added with `sources` (their modules are checked in both trees). */
const PACKAGES: readonly PackageUse[] = [
  { name: MAIN, changelog: true, sources: true },
  { name: "pi-agent-core", changelog: true, sources: false },
  { name: "pi-ai", changelog: true, sources: false },
  // Held the tool details types in 19.0.1: read with the coding agent's.
  { name: "pi-tui", changelog: true, sources: true },
  { name: "pi-wire", changelog: true, sources: true },
  { name: "pi-natives", changelog: false, sources: true },
  // Many helpers the coding agent re-exports live here: their declarations are compared.
  { name: "pi-utils", changelog: false, sources: true },
];

const USAGE = `usage: bun scripts/omp-watch.ts [--since <ver>] [--to <ver>] [--json] [--out <file>] [--offline]
       bun scripts/omp-watch.ts --mark-reviewed [<ver>]

  --since <ver>          omp version to compare from (default: the baseline, docs/research/omp-baseline.json)
  --to <ver>             omp version to compare to (default: the latest on npm; offline: the newest cached)
  --json                 the report as JSON instead of Markdown
  --out <file>           write the report to <file> instead of stdout
  --offline              don't ask the npm registry; use .research/omp-src/ only
  --mark-reviewed [<ver>]  move the baseline to <ver> (default: --to, else the latest) once TeleFlock matched it
`;

const log = (message: string) => process.stderr.write(`omp-watch: ${message}\n`);

/** A JSON object, or undefined for anything else. */
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

// ── npm registry and the package cache ──

interface Packument {
  latest?: string;
  versions: Map<string, { tarball?: string; integrity?: string }>;
}

/** The registry's abbreviated metadata of `@oh-my-pi/<name>`; undefined when it can't be had. */
async function packument(name: string): Promise<Packument | undefined> {
  try {
    const res = await fetch(`${REGISTRY}/${SCOPE}%2f${name}`, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return undefined;
    const body = record(await res.json());
    const versions = new Map<string, { tarball?: string; integrity?: string }>();
    for (const [version, meta] of Object.entries(record(body?.versions) ?? {})) {
      const dist = record(record(meta)?.dist);
      versions.set(version, { tarball: text(dist?.tarball), integrity: text(dist?.integrity) });
    }
    return { latest: text(record(body?.["dist-tags"])?.latest), versions };
  } catch {
    return undefined;
  }
}

const versionDir = (version: string) => join(CACHE, `v${version}`);
const packageDir = (name: string, version: string) => join(versionDir(version), `oh-my-pi-${name}-${version}`);

/**
 * The unpacked package (`.research/omp-src/v<ver>/oh-my-pi-<name>-<ver>/`, the tarball beside it),
 * from the cache or npm (integrity checked); undefined when npm has no such version.
 */
async function ensurePackage(name: string, version: string, meta: Packument | undefined): Promise<string | undefined> {
  const dir = packageDir(name, version);
  if (existsSync(join(dir, "package.json"))) return dir;
  const tgz = `${dir}.tgz`;
  if (!existsSync(tgz)) {
    if (!meta) throw new Error(`${SCOPE}/${name}@${version} isn't cached in ${relative(ROOT, versionDir(version))}/ and the npm registry is unreachable`);
    const dist = meta.versions.get(version);
    if (!dist?.tarball) return undefined;
    log(`fetching ${name}@${version}`);
    const res = await fetch(dist.tarball, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`${dist.tarball}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const sri = /^(sha\d+)-(.+)$/.exec(dist.integrity ?? "");
    if (sri && createHash(sri[1]!).update(bytes).digest("base64") !== sri[2]) throw new Error(`${name}@${version}: the tarball doesn't match its integrity ${dist.integrity}`);
    mkdirSync(versionDir(version), { recursive: true });
    const part = `${tgz}.part-${process.pid}`;
    writeFileSync(part, bytes);
    renameSync(part, tgz);
  }
  // Unpacked aside and moved into place: an interrupted run (or another agent's) leaves no half tree.
  const part = `${dir}.part-${process.pid}`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", tgz, "-C", part, "--strip-components=1"], { encoding: "utf8" });
  if (tar.status !== 0) {
    rmSync(part, { recursive: true, force: true });
    throw new Error(`unpacking ${relative(ROOT, tgz)}: ${tar.stderr || tar.error?.message}`);
  }
  try {
    renameSync(part, dir);
  } catch (e) {
    rmSync(part, { recursive: true, force: true });
    if (!existsSync(join(dir, "package.json"))) throw e;
  }
  return dir;
}

/** Versions with `name` in the cache, oldest first. */
function cachedVersions(name: string): string[] {
  if (!existsSync(CACHE)) return [];
  const versions = readdirSync(CACHE)
    .filter((d) => d.startsWith("v"))
    .map((d) => d.slice(1))
    .filter((v) => existsSync(join(packageDir(name, v), "package.json")) || existsSync(`${packageDir(name, v)}.tgz`));
  return W.sortVersions(versions);
}

function installedOmp(): string | undefined {
  const run = spawnSync("omp", ["--version"], { encoding: "utf8", timeout: 15_000 });
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(run.stdout ?? "")?.[1];
}

// ── baseline ──

interface BaselineEntry {
  version: string;
  reviewedAt?: string;
  teleflock?: string;
  note?: string;
}

interface Baseline extends BaselineEntry {
  history: BaselineEntry[];
}

function entryOf(v: unknown): BaselineEntry | undefined {
  const o = record(v);
  const version = text(o?.version);
  if (!version || !W.parseSemver(version)) return undefined;
  return { version, reviewedAt: text(o?.reviewedAt), teleflock: text(o?.teleflock), note: text(o?.note) };
}

function readBaseline(): Baseline | undefined {
  if (!existsSync(BASELINE)) return undefined;
  const raw = record(JSON.parse(readFileSync(BASELINE, "utf8")));
  const current = entryOf(raw);
  if (!current) throw new Error(`${relative(ROOT, BASELINE)} has no valid "version"`);
  const history = Array.isArray(raw?.history) ? raw.history.flatMap((h) => entryOf(h) ?? []) : [];
  return { ...current, history };
}

function markReviewed(version: string, previous: Baseline | undefined): void {
  const pkg = record(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
  const entry: BaselineEntry = { version, reviewedAt: new Date().toISOString().slice(0, 10), ...(text(pkg?.version) ? { teleflock: text(pkg?.version) } : {}) };
  const file = {
    $comment: "The omp version TeleFlock was last reviewed against: scripts/omp-watch.ts reports omp's changes since it (docs/research/omp-watch.md). Move it with `bun scripts/omp-watch.ts --mark-reviewed [<version>]` once TeleFlock has matched what it wants of a release.",
    ...entry,
    history: [...(previous?.history ?? []), entry],
  };
  writeFileSync(BASELINE, `${JSON.stringify(file, null, 2)}\n`);
  if (previous && W.compareSemver(version, previous.version) < 0) log(`moved the baseline back: ${previous.version} → ${version}`);
  log(`baseline ${previous?.version ?? "(none)"} → ${version} (${relative(ROOT, BASELINE)})`);
}

// ── reading trees ──

const SKIP_DIRS: Record<string, true> = { node_modules: true, test: true, tests: true, __tests__: true, fixtures: true, target: true };
const isSource = (name: string) => /\.tsx?$/.test(name) && !/\.(test|spec|bench)\.tsx?$/.test(name) && !name.endsWith(".d.ts");

/** Files under `dir` that `accept` takes, paths relative to `base` with `/`. */
function readTree(dir: string, base: string, accept: (name: string) => boolean, skip: Record<string, true> = SKIP_DIRS, out: W.SourceFile[] = []): W.SourceFile[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (skip[e.name] !== true) readTree(path, base, accept, skip, out);
    } else if (accept(e.name)) out.push({ path: relative(base, path).split(sep).join("/"), text: readFileSync(path, "utf8") });
  }
  return out;
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** The `.d.ts` declaring the extension API: its usual place, else the first match under `dist/types`. */
function extensionTypesFile(agent: string): string | undefined {
  const re = /\binterface ExtensionAPI\b/;
  const usual = join(agent, "dist/types/extensibility/extensions/types.d.ts");
  if (isFile(usual) && re.test(readFileSync(usual, "utf8"))) return usual;
  const found = readTree(join(agent, "dist/types"), agent, (n) => n.endsWith(".d.ts")).find((f) => re.test(f.text));
  if (found) return join(agent, found.path);
  const src = join(agent, "src/extensibility/extensions/types.ts");
  return isFile(src) ? src : undefined;
}

/**
 * The extension API's declarations (`file`), each interface with the members it inherits from the
 * interfaces of the files it imports (omp 19.4 moved `ExtensionCommandContext`'s session controls into
 * `SessionControlContext` of `../session-handler-types`), so a move between files reads as no change.
 */
function extensionDecls(agent: string, file: string): W.Decl[] {
  const text = readFileSync(file, "utf8");
  const bases: W.Decl[] = [];
  for (const spec of W.relativeImports(text)) {
    const stem = join(dirname(file), spec).replace(/\.js$/, "");
    const path = [`${stem}.d.ts`, `${stem}.ts`, join(stem, "index.d.ts"), join(stem, "index.ts")].find(isFile);
    if (path && path !== file) bases.push(...W.extractDecls(readFileSync(path, "utf8"), relative(agent, path).split(sep).join("/")));
  }
  return W.withInheritedMembers(W.extractDecls(text, relative(agent, file).split(sep).join("/")), bases);
}

/**
 * Without `node_modules`, Bun installs the newest `@babel/parser` on the fly, whose AST (Babel 8:
 * `TSMethodSignature.params`, …) the extractors do not read: refuse it with what to run instead.
 */
function requireBabel7(): void {
  const pkg = join(ROOT, "node_modules/@babel/parser/package.json");
  const version = existsSync(pkg) ? String(JSON.parse(readFileSync(pkg, "utf8")).version ?? "") : "";
  if (version.startsWith("7.")) return;
  log(version ? `@babel/parser ${version} in node_modules: omp-watch reads Babel 7's AST; run \`bun install\`` : "no node_modules: run `bun install` first (omp-watch parses with the repository's @babel/parser 7)");
  process.exit(1);
}

function structureOf(version: string, dirs: Map<string, string | undefined>): W.Structure {
  const agent = dirs.get(MAIN)!;
  const src = readTree(join(agent, "src"), agent, isSource);
  const tui = dirs.get("pi-tui");
  const tuiSrc = tui ? readTree(join(tui, "src"), tui, isSource).map((f) => ({ ...f, path: `pi-tui/${f.path}` })) : [];
  const builtins = W.extractSlashCommands(src.filter((f) => /^src\/slash-commands\/builtin-[^/]+\.ts$/.test(f.path)));
  const builtinNames = new Set(builtins.map((c) => c.name));
  const bundled = W.extractClassCommands(src.filter((f) => f.path.startsWith("src/extensibility/custom-commands/bundled/"))).filter((c) => !builtinNames.has(c.name));
  // Every `*Details` type: the report keeps the tool ones (`*ToolDetails`, or under a `tools/` directory in either version).
  // A name declared twice (the tool's result type and a `ui/` render type) keeps the tool's.
  const details = new Map<string, W.Decl>();
  for (const f of [...src, ...tuiSrc]) {
    if (!/(interface|type) \w*Details\b/.test(f.text)) continue;
    for (const d of W.extractDecls(f.text, f.path, { exportedOnly: false, names: /Details$/ })) {
      const prev = details.get(d.name);
      if ((d.kind === "interface" || d.kind === "type") && (!prev || (/(^|\/)ui\//.test(prev.file) && !/(^|\/)ui\//.test(d.file)))) details.set(d.name, d);
    }
  }
  const extFile = extensionTypesFile(agent);
  const wire = dirs.get("pi-wire");
  const natives = dirs.get("pi-natives");
  const schema = join(agent, "src/modes/rpc/wire/rpc-wire.schema.json");
  const areas: Record<string, number> = {};
  const cli = ["src/cli/args.ts", "src/cli/flag-tables.ts"].filter((p) => isFile(join(agent, p)));
  for (const f of src) {
    const parts = f.path.split("/");
    if (parts.length >= 3) areas[`src/${parts[1]}/`] = (areas[`src/${parts[1]}/`] ?? 0) + 1;
    if (parts.length >= 4) areas[`src/${parts[1]}/${parts[2]}/`] = (areas[`src/${parts[1]}/${parts[2]}/`] ?? 0) + 1;
    const cli = /^src\/commands\/([^/]+)\.ts$/.exec(f.path);
    if (cli) areas[`omp ${cli[1]}`] = 1;
  }
  return {
    version,
    commands: [...builtins, ...bundled],
    settings: W.extractSettings(src),
    tools: W.extractTools(src),
    details: [...details.values()],
    extension: extFile ? extensionDecls(agent, extFile) : [],
    wire: wire ? readTree(join(wire, "src"), wire, isSource).flatMap((f) => W.extractDecls(f.text, `pi-wire/${f.path}`)) : [],
    natives: natives ? readTree(natives, natives, (n) => n.endsWith(".d.ts")).flatMap((f) => W.extractDecls(f.text, `pi-natives/${f.path}`)) : [],
    rpc: isFile(schema) ? W.summarizeRpcSchema(JSON.parse(readFileSync(schema, "utf8"))) : undefined,
    areas,
    cli: cli.length ? W.extractCliRules(cli.map((p) => ({ path: p, text: readFileSync(join(agent, p), "utf8") }))) : undefined,
  };
}

// ── TeleFlock's side ──

interface TeleFlock extends W.TeleFlockSide {
  imports: W.OmpImport[];
  /** tf-hostd's sources, for its `--json` call sites once omp's command names are known. */
  hostdSources: W.SourceFile[];
}

function readTeleFlock(): TeleFlock {
  const corpus: W.SourceFile[] = [];
  for (const dir of ["src", "crates", "host"]) readTree(join(ROOT, dir), ROOT, (n) => /\.(tsx?|rs|md)$/.test(n), { node_modules: true, target: true }, corpus);
  for (const doc of ["docs/coverage.md", "docs/research/omp.md"]) if (isFile(join(ROOT, doc))) corpus.push({ path: doc, text: readFileSync(join(ROOT, doc), "utf8") });
  const catalog = corpus.find((f) => f.path === "src/core/ompCommands.ts");
  const inject = corpus.find((f) => f.path === "crates/tf-hostd/src/inject.rs");
  const hostdList = inject && /pub const CATALOG: &\[&str\] = &\[([\s\S]*?)\];/.exec(inject.text)?.[1];
  const host = corpus.filter((f) => f.path.startsWith("host/") && isSource(f.path.slice(f.path.lastIndexOf("/") + 1)));
  // tf-hostd's own sources: no test files (`tests.rs`, `tests/`), whose argv fixtures aren't command lines.
  const hostdSources = corpus.filter((f) => f.path.startsWith("crates/tf-hostd/src/") && f.path.endsWith(".rs") && !/(^|\/)tests?(\.rs$|\/)/.test(f.path));
  return {
    index: W.buildIndex(corpus),
    app: catalog ? W.extractSlashCommands([catalog], /^OMP_COMMANDS$/) : [],
    hostd: hostdList ? [...hostdList.matchAll(/"([^"]+)"/g)].map((m) => m[1]!) : [],
    imports: W.extractOmpImports(host),
    uses: W.usesOf(host),
    commandLines: W.ompCommandLines(hostdSources),
    hostdSources,
  };
}

/** What one version declares behind each JSON output tf-hostd parses (`W.JSON_OUTPUTS`), by command. */
function jsonShapes(dirs: Map<string, string | undefined>): Record<string, W.JsonShape> {
  const read = (pkg: string, file: string) => {
    const dir = dirs.get(pkg);
    const path = dir && join(dir, file);
    return path && isFile(path) ? readFileSync(path, "utf8") : undefined;
  };
  return Object.fromEntries(
    W.JSON_OUTPUTS.map((o) => {
      const types = W.typeClosure(o.types ?? [], read);
      const printed = (o.printers ?? []).map((p) => {
        const source = read(p.package ?? MAIN, p.file);
        return { name: p.name, decls: source === undefined ? undefined : W.printedShapes(source, p.package ? `${p.package}/${p.file}` : p.file, p.name) };
      });
      return [o.command, { decls: [...types.decls, ...printed.flatMap((p) => p.decls ?? [])], missing: [...types.missing, ...printed.filter((p) => !p.decls).map((p) => p.name)] }];
    }),
  );
}

// ── TeleFlock's omp imports against a tree ──

/** The file a package subpath resolves to: package.json `exports` (exact, then the longest `*` pattern), then `src/<sub>.ts` and friends. */
function moduleFile(pkgDir: string, sub: string): string | undefined {
  const pkg = record(JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")));
  const map = record(pkg?.exports) ?? {};
  const key = sub ? `./${sub}` : ".";
  const target = (entry: unknown) => text(entry) ?? text(record(entry)?.import) ?? text(record(entry)?.default) ?? text(record(entry)?.types);
  const candidates: string[] = [];
  const exact = target(map[key]);
  if (exact) candidates.push(exact);
  const patterns = Object.keys(map)
    .filter((p) => p.includes("*"))
    .sort((a, b) => b.indexOf("*") - a.indexOf("*"));
  for (const p of patterns) {
    const [pre = "", post = ""] = p.split("*");
    const t = target(map[p]);
    if (t && key.startsWith(pre) && key.endsWith(post) && key.length >= pre.length + post.length) candidates.push(t.replace("*", key.slice(pre.length, key.length - post.length)));
  }
  if (!sub) candidates.push(text(pkg?.main) ?? "src/index.ts");
  candidates.push(`src/${sub}.ts`, `src/${sub}/index.ts`, `${sub}.ts`, `${sub}/index.ts`, `${sub}.d.ts`);
  // `.tsx` modules too: without the served-module rules (an older omp) this only says the module exists.
  candidates.push(...candidates.filter((c) => c.endsWith(".ts") && !c.endsWith(".d.ts")).map((c) => `${c}x`));
  return candidates.map((c) => join(pkgDir, c)).find(isFile);
}

function relativeModule(fromDir: string, spec: string): string | undefined {
  const base = join(fromDir, spec.replace(/\.js$/, ""));
  return [base, `${base}.ts`, `${base}.tsx`, `${base}.d.ts`, join(base, "index.ts"), join(base, "index.d.ts"), `${base}.js`].find(isFile);
}

const exportsByFile = new Map<string, { names: string[]; stars: string[] }>();

/**
 * The names in `wanted` that a module doesn't export, following `export * from` into relative
 * modules and the packages in `dirs`; the search stops once every name is found.
 */
function unexported(entry: string, wanted: string[], dirs: Map<string, string | undefined>): string[] {
  const left = new Set(wanted);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (!left.size || seen.has(file)) return;
    seen.add(file);
    let parsed = exportsByFile.get(file);
    if (!parsed) {
      parsed = W.extractExports(readFileSync(file, "utf8"), file);
      exportsByFile.set(file, parsed);
    }
    for (const n of parsed.names) left.delete(n);
    for (const spec of parsed.stars) {
      let target: string | undefined;
      if (spec.startsWith(".")) target = relativeModule(dirname(file), spec);
      else if (spec.startsWith(`${SCOPE}/`)) {
        const [, pkg = "", ...rest] = spec.split("/");
        const dir = dirs.get(pkg);
        target = dir ? moduleFile(dir, rest.join("/")) : undefined;
      }
      if (target) visit(target);
    }
  };
  visit(entry);
  return wanted.filter((n) => left.has(n));
}

// ── modules as omp serves them to extensions ──

/** Files under `dir`, `dir`-relative with `/` (no node_modules). */
function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") listFiles(path, base, out);
    } else out.push(relative(base, path).split(sep).join("/"));
  }
  return out;
}

/** How one omp version serves modules to extensions, from its own build script and loader. */
interface Serving {
  modules: Map<string, W.ServedModule & { dir: string }>;
  remaps: [string, string][];
  /** omp ≥ 19.3: an unresolvable `@oh-my-pi/pi-tui/…` import stops the whole extension from loading. */
  piTuiFatal: boolean;
}

/** Undefined for an omp without `scripts/legacy-pi-virtual-module.ts`: then a module that exists counts. */
function servingOf(dirs: Map<string, string | undefined>): Serving | undefined {
  const agent = dirs.get(MAIN)!;
  const script = join(agent, "scripts/legacy-pi-virtual-module.ts");
  if (!isFile(script)) return undefined;
  const compat = join(agent, "src/extensibility/plugins/legacy-pi-compat.ts");
  const loader = isFile(compat) ? readFileSync(compat, "utf8") : "";
  const modules: Serving["modules"] = new Map();
  for (const pkg of W.parseBundledPackages(readFileSync(script, "utf8"))) {
    const dir = dirs.get(pkg.npmDir);
    const manifest = dir ? record(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))) : undefined;
    const name = text(manifest?.name);
    if (!dir || !name) continue;
    for (const [key, m] of W.servedModules(name, record(manifest?.exports) ?? {}, listFiles(dir), pkg.rootWildcard)) modules.set(key, { ...m, dir });
  }
  return { modules, remaps: W.parseSubpathRemaps(loader), piTuiFatal: /\bfunction assertHostPiTuiSubpathResolved\b/.test(loader) };
}

/** A module's declarations: the export's `types` file, else the `dist/types/` mirror of a `src/` file, else the file itself. */
function typesFile(dir: string, file: string, types?: string): string {
  if (types && isFile(join(dir, types))) return join(dir, types);
  const mirror = /^src\/(.+)\.[cm]?[jt]sx?$/.exec(relative(dir, file).split(sep).join("/"));
  const dts = mirror ? join(dir, "dist/types", `${mirror[1]}.d.ts`) : undefined;
  return dts && isFile(dts) ? dts : file;
}

/** One version's answer for an import, with the declarations file its names are looked up in. */
function checkImport(imp: W.OmpImport, dirs: Map<string, string | undefined>, serving: Serving | undefined): W.ImportSide & { file?: string } {
  const [, pkg = "", ...rest] = imp.specifier.split("/");
  const dir = dirs.get(pkg);
  const onDisk = dir ? moduleFile(dir, rest.join("/")) : undefined;
  let file = dir && onDisk ? typesFile(dir, onDisk) : undefined;
  if (serving) {
    const key = `${SCOPE}/${W.remapSubpath([pkg, ...rest].join("/"), serving.remaps)}`;
    const served = serving.modules.get(key);
    if (!served) {
      const fatal = serving.piTuiFatal && key.startsWith(`${SCOPE}/pi-tui/`);
      return { found: false, missing: imp.names, ...(fatal ? { fatal } : {}), ...(dir && onDisk ? { unserved: relative(dir, onDisk).split(sep).join("/") } : {}) };
    }
    file = [typesFile(served.dir, join(served.dir, served.file), served.types), join(served.dir, served.file)].find(isFile);
    if (!file) return { found: true, missing: [] };
  }
  if (!file) return { found: false, missing: imp.names };
  return { found: true, missing: unexported(file, imp.names, dirs), file };
}

// ── declarations of what TeleFlock uses ──

const shapes = new Map<string, W.ModuleShape>();

/** A file as the report shows it: package-relative for the coding agent, `<package>/…` for the others. */
function shownPath(file: string, dirs: Map<string, string | undefined>): string {
  for (const [pkg, dir] of dirs) if (dir && file.startsWith(dir + sep)) return `${pkg === MAIN ? "" : `${pkg}/`}${relative(dir, file).split(sep).join("/")}`;
  return file;
}

/** Where `name` is declared, from a module's declarations file through its re-exports and `export *`s. */
function declaration(file: string, name: string, dirs: Map<string, string | undefined>, depth = 0): W.Signature | undefined {
  if (depth > 12 || !isFile(file)) return undefined;
  let shape = shapes.get(file);
  if (!shape) {
    shape = W.moduleShape(readFileSync(file, "utf8"), shownPath(file, dirs));
    shapes.set(file, shape);
  }
  const next = (spec: string, wanted: string): W.Signature | undefined => {
    let target: string | undefined;
    if (spec.startsWith(".")) target = relativeModule(dirname(file), spec);
    else if (spec.startsWith(`${SCOPE}/`)) {
      const [, pkg = "", ...rest] = spec.split("/");
      const dir = dirs.get(pkg);
      const source = dir ? moduleFile(dir, rest.join("/")) : undefined;
      target = dir && source ? typesFile(dir, source) : undefined;
    }
    return target ? declaration(target, wanted, dirs, depth + 1) : undefined;
  };
  const re = shape.reexports.get(name);
  if (re) return re.from ? next(re.from, re.name) : shape.decls.get(re.name);
  const own = shape.decls.get(name);
  if (own) return own;
  for (const star of shape.stars) {
    const found = next(star, name);
    if (found) return found;
  }
  return undefined;
}

// ── main ──

async function main(): Promise<void> {
  const started = performance.now();
  let args: W.CliArgs;
  try {
    args = W.parseArgs(process.argv.slice(2));
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    process.stderr.write(USAGE);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const baseline = readBaseline();
  if (args.markReviewed !== undefined) {
    const meta = args.offline ? undefined : await packument(MAIN);
    const version = args.markReviewed === true ? (args.to ?? meta?.latest ?? installedOmp()) : args.markReviewed;
    if (!version) throw new Error("--mark-reviewed: no version given and the latest is unknown (offline, no omp installed)");
    if (meta && !meta.versions.has(version)) throw new Error(`omp ${version} isn't on npm (${SCOPE}/${MAIN})`);
    markReviewed(version, baseline);
    return;
  }

  // npm answers while TeleFlock is read (fetch runs off the JS thread).
  const asking = args.offline ? undefined : Promise.all(PACKAGES.map(async (u) => [u.name, await packument(u.name)] as const));
  requireBabel7();
  const teleflock = readTeleFlock();
  const importedNames = new Set(teleflock.imports.map((i) => i.specifier.split("/")[1] ?? "").filter(Boolean));
  // A package declaring JSON tf-hostd parses is read in both trees too.
  for (const o of W.JSON_OUTPUTS) for (const r of [...(o.types ?? []), ...(o.printers ?? [])]) importedNames.add(r.package ?? MAIN);
  const imported = [...importedNames].filter((n) => !PACKAGES.some((p) => p.name === n));
  // A package host/ imports is read in both trees, to check its modules.
  const uses: PackageUse[] = [...PACKAGES.map((p) => (importedNames.has(p.name) ? { ...p, sources: true } : p)), ...imported.map((name) => ({ name, changelog: false, sources: true }))];
  const metas = new Map<string, Packument | undefined>(asking ? [...(await asking), ...(await Promise.all(imported.map(async (n) => [n, await packument(n)] as const)))] : []);
  const agentMeta = metas.get(MAIN);
  if (!args.offline && !agentMeta) log("the npm registry is unreachable: working from .research/omp-src/ only");
  const installed = installedOmp();
  const latest = agentMeta?.latest;

  const since = args.since ?? baseline?.version;
  if (!since) throw new Error(`no baseline: pass --since <version> or create ${relative(ROOT, BASELINE)}`);
  const cached = cachedVersions(MAIN);
  const to = args.to ?? latest ?? (installed && cached.includes(installed) ? installed : cached.at(-1));
  if (!to) throw new Error("no --to: the npm registry is unreachable and nothing is cached");
  if (W.compareSemver(since, to) > 0) throw new Error(`--since ${since} is newer than --to ${to}`);
  for (const v of [since, to]) if (agentMeta && !agentMeta.versions.has(v)) throw new Error(`omp ${v} isn't on npm (${SCOPE}/${MAIN})`);
  log(`comparing omp ${since} → ${to}${latest ? ` (latest ${latest})` : ""}${installed ? `, installed ${installed}` : ""}`);

  const wanted = [...uses.map((u) => ({ use: u, version: to })), ...uses.filter((u) => u.sources).map((u) => ({ use: u, version: since }))];
  const notes: string[] = [];
  const got = await Promise.all(
    wanted.map(async ({ use, version }) => {
      try {
        return { name: use.name, version, dir: await ensurePackage(use.name, version, metas.get(use.name)) };
      } catch (e) {
        if (use.name === MAIN) throw e;
        notes.push(`${use.name}@${version} left out: ${e instanceof Error ? e.message : String(e)}`);
        return { name: use.name, version, dir: undefined };
      }
    }),
  );
  const dirsOf = (version: string) => new Map(got.filter((g) => g.version === version).map((g) => [g.name, g.dir]));
  const dirsBefore = dirsOf(since);
  const dirsAfter = since === to ? dirsBefore : dirsOf(to);
  if (!dirsBefore.get(MAIN) || !dirsAfter.get(MAIN)) throw new Error(`${SCOPE}/${MAIN} ${dirsBefore.get(MAIN) ? to : since} isn't on npm`);

  const changelogs = uses
    .filter((u) => u.changelog && dirsAfter.get(u.name))
    .map((u) => {
      const file = join(dirsAfter.get(u.name)!, "CHANGELOG.md");
      const releases = W.parseChangelog(isFile(file) ? readFileSync(file, "utf8") : "");
      const oldest = W.sortVersions(releases.map((r) => r.version))[0];
      if (u.name === MAIN && oldest && W.compareSemver(oldest, since) > 0) notes.push(`${MAIN}'s CHANGELOG in ${to} starts at ${oldest}; older entries are archived upstream (link at its end)`);
      return { package: u.name, releases: W.selectReleases(releases, since, to) };
    })
    .filter((c) => c.releases.length);
  const before = structureOf(since, dirsBefore);
  const after = since === to ? before : structureOf(to, dirsAfter);
  const servingBefore = servingOf(dirsBefore);
  const servingAfter = since === to ? servingBefore : servingOf(dirsAfter);
  const imports = teleflock.imports.map((imp) => ({ import: imp, before: checkImport(imp, dirsBefore, servingBefore), after: checkImport(imp, dirsAfter, servingAfter) }));
  const signatures = imports.flatMap(({ import: imp, before: b, after: a }): W.SignatureCheck[] => {
    const [declaredBefore, declaredAfter] = [b.file, a.file];
    if (imp.typeOnly || !declaredBefore || !declaredAfter) return [];
    return imp.names.map((name) => ({ specifier: imp.specifier, name, files: imp.files, before: declaration(declaredBefore, name, dirsBefore), after: declaration(declaredAfter, name, dirsAfter) }));
  });
  const releases = agentMeta
    ? W.sortVersions([...agentMeta.versions.keys()].filter((v) => W.inRange(v, since, to))).reverse()
    : [...new Set(changelogs.find((c) => c.package === MAIN)?.releases.map((r) => r.version) ?? [])];
  const ompCommands = new Set([...Object.keys(before.areas), ...Object.keys(after.areas)].filter((k) => k.startsWith("omp ")).map((k) => k.slice(4)));
  const shapesBefore = jsonShapes(dirsBefore);
  const json: W.JsonInput = { outputs: W.JSON_OUTPUTS, before: shapesBefore, after: since === to ? shapesBefore : jsonShapes(dirsAfter), calls: W.ompJsonCalls(teleflock.hostdSources, ompCommands) };
  const report = W.buildReport({
    meta: {
      since,
      to,
      ...(baseline ? { baseline: { version: baseline.version, reviewedAt: baseline.reviewedAt, teleflock: baseline.teleflock } } : {}),
      latest,
      installed,
      releases,
      packages: uses.filter((u) => dirsAfter.get(u.name)).map((u) => u.name),
      generatedAt: `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
      notes,
    },
    changelogs,
    before,
    after,
    teleflock,
    imports,
    signatures,
    json,
  });
  report.meta.elapsedMs = Math.round(performance.now() - started);
  const output = args.json ? `${JSON.stringify(report, null, 2)}\n` : W.renderMarkdown(report);
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, output);
  } else process.stdout.write(output);
  const findings = report.sections.reduce((n, s) => n + s.lists.reduce((m, l) => m + l.findings.length, 0), 0);
  log(`${findings} findings, ${report.candidates.length} candidates${args.out ? `, written to ${args.out}` : ""} (${(report.meta.elapsedMs / 1000).toFixed(1)} s)`);
}

main().catch((e: unknown) => {
  log(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
