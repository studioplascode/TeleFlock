/**
 * MCP Registry entries (`mcp.catalog`) as omp server definitions: the ways one can be set up, and
 * the template (`./templates`) of each way for the add sheet, where the user reviews and completes
 * it before anything is saved. tf-hostd's catalog (`ops/mcp/catalog/derive.rs`) counts the same
 * ways for its filters.
 *
 * - **Remote** (`streamable-http` → omp's `http`, `sse`): the URL (`{name}` variables become
 *   inputs) and headers. An `Authorization` value is shown behind its scheme (`Bearer`).
 * - **npm** → `npx -y <pkg>@<version>` (`bunx` when the publisher says so), **PyPI** → `uvx
 *   <pkg>@<version>` (uv's own form; `==` would be read as the command's name), **OCI** → `docker
 *   run -i --rm … <image>` (`podman`), each env variable passed in with `-e NAME`, **NuGet** → `dnx
 *   <pkg>@<version> --yes`. Runtime arguments go before the package, package arguments after it,
 *   as VS Code's gallery does it.
 * - **Inputs**: what the entry asks for. Env variables and headers without a value, `{name}`
 *   variables, positional arguments with a hint, named arguments with a description or default
 *   (a `boolean` one is a switch for its flag). Optional ones left blank leave their argument,
 *   variable or header out; a required default is filled in, an optional one is its placeholder.
 *   Secrets are password fields. A container's `-e NAME={secret}` becomes an env variable passed
 *   by name; a secret argument (`--api-key {key}`) stays on the command line, where the host's
 *   process list shows it (`WhatRuns` says so).
 * - Entries whose packages or remotes hold the page's secret mask, `${VAR}` or bidi / invisible
 *   formatting characters ([`misleads`]) have no template (tf-hostd doesn't list them either).
 * - Anything else (an MCPB bundle, cargo, a package that serves HTTP itself) is "manual setup".
 */
import type { McpCatalogEntry, McpRegistryField, McpRegistryInput, McpRegistryPackage, McpRegistryRemote, McpRegistryServer, McpServer, McpServerDraft } from "@/core/gen";
import { endpointKey, looksSecret, SECRET_MASK, slugName } from "./model";
import { type ArgGroup, type FillRow, MCP_TEMPLATES, type McpTemplate, type McpTemplateInput } from "./templates";

export type Runner = "npx" | "bunx" | "uvx" | "docker" | "podman" | "dnx";

/** A way to set an entry up: one of its remotes or packages. */
export interface RegistryWay {
  /** `remote:0`, `package:1`. */
  id: string;
  kind: "remote" | "local" | "manual";
  /** "Streamable HTTP", "npm package", "Docker image", "MCPB bundle". */
  label: string;
  /** The URL, or the package and version. */
  detail: string;
  runner?: Runner;
  /** Manual setup: why TeleFlock can't do it. */
  manual?: string;
  index: number;
}

/** What a runner is, for "what the host needs". */
export const RUNNER_NEEDS: Record<Runner, string> = {
  npx: "Node.js (npx)",
  bunx: "Bun (bunx)",
  uvx: "uv (uvx)",
  docker: "Docker",
  podman: "Podman",
  dnx: ".NET 10 SDK (dnx)",
};

const PACKAGE_LABEL: Record<string, string> = { npm: "npm package", pypi: "PyPI package", oci: "Container image", nuget: "NuGet package", mcpb: "MCPB bundle", cargo: "Rust crate" };

/** The runner a package starts with; undefined: TeleFlock can't start it. */
export function packageRunner(p: McpRegistryPackage): Runner | undefined {
  if (p.transport !== "stdio") return undefined;
  const hint = (p.runtimeHint ?? "").toLowerCase();
  switch (p.registryType) {
    case "npm":
      return hint === "bunx" || hint === "bun" ? "bunx" : "npx";
    case "pypi":
      return "uvx";
    case "oci":
      return hint === "podman" ? "podman" : "docker";
    case "nuget":
      return "dnx";
    default:
      return undefined;
  }
}

export function remoteSupported(r: McpRegistryRemote): boolean {
  return (r.transport === "streamable-http" || r.transport === "sse") && /^https?:\/\//i.test(r.url);
}

function packageSpec(p: McpRegistryPackage): string {
  if (p.registryType === "oci") return imageRef(p);
  return p.version ? `${p.identifier}@${p.version}` : p.identifier;
}

/** Every remote, then every package, with why one can't be set up here. */
export function registryWays(s: McpRegistryServer): RegistryWay[] {
  const ways: RegistryWay[] = [];
  s.remotes.forEach((r, index) => {
    const label = r.transport === "sse" ? "Remote · SSE" : "Remote · Streamable HTTP";
    ways.push(remoteSupported(r) ? { id: `remote:${index}`, kind: "remote", label, detail: r.url, index } : { id: `remote:${index}`, kind: "manual", label, detail: r.url, index, manual: `omp can't connect to a “${r.transport}” server.` });
  });
  s.packages.forEach((p, index) => {
    const runner = packageRunner(p);
    const label = PACKAGE_LABEL[p.registryType] ?? `${p.registryType} package`;
    const detail = packageSpec(p);
    if (runner) ways.push({ id: `package:${index}`, kind: "local", label, detail, runner, index });
    else {
      const manual =
        p.transport !== "stdio"
          ? "It serves HTTP itself: start it on the host as its documentation says, then add its address as a URL server."
          : p.registryType === "mcpb"
            ? "An MCPB bundle is installed by the apps that read bundles; omp can't start one. Follow its documentation to run it, or pick another way."
            : `TeleFlock can't start a ${label}: follow its documentation to set it up, then add it as a command.`;
      ways.push({ id: `package:${index}`, kind: "manual", label, detail, index, manual });
    }
  });
  return ways;
}

/** The way to start from: a remote (nothing runs on the host), else a package whose runner the host has, else any package. */
export function preferredWay(ways: readonly RegistryWay[], runtimes: readonly string[]): RegistryWay | undefined {
  return ways.find((w) => w.kind === "remote") ?? ways.find((w) => w.kind === "local" && w.runner && runtimes.includes(w.runner)) ?? ways.find((w) => w.kind === "local");
}

// ---------------------------------------------------------------- inputs

/** `GITHUB_TOKEN` stays; `allowed_directory` → "Allowed directory"; `--port` stays. */
function inputLabel(id: string): string {
  if (/^[A-Z0-9_]+$/.test(id) || id.startsWith("-")) return id;
  const words = id.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Collects the template's inputs: one per id (the first definition wins, a later one can make it required or secret). */
class Inputs {
  readonly list: McpTemplateInput[] = [];

  add(input: McpTemplateInput): string {
    const known = this.list.find((i) => i.id === input.id);
    if (!known) this.list.push(input);
    else {
      known.required ||= input.required;
      known.secret ||= input.secret;
      known.description ??= input.description;
    }
    return input.id;
  }

  /** An id not used yet, from `base`. */
  fresh(base: string): string {
    const clean = base.replace(/[{}\s]+/g, "_") || "value";
    let id = clean;
    for (let n = 2; this.list.some((i) => i.id === id); n++) id = `${clean}_${n}`;
    return id;
  }
}

function fromInput(id: string, i: McpRegistryInput & { isRepeated?: boolean }, extra: Partial<McpTemplateInput> = {}): McpTemplateInput {
  const secret = i.isSecret || looksSecret(id);
  const hint = i.placeholder ?? (i.default !== undefined && !i.isRequired ? `default: ${i.default}` : undefined) ?? (i.choices.length ? i.choices.join(" · ") : undefined);
  return {
    id,
    label: inputLabel(id),
    description: i.description,
    placeholder: hint,
    secret,
    required: i.isRequired,
    path: i.format === "filepath",
    choices: i.choices.length ? i.choices : undefined,
    initial: i.isRequired && i.default !== undefined ? i.default : undefined,
    ...extra,
  };
}

/**
 * A value with `{name}` variables: fixed ones filled in, the others as inputs (placeholders left
 * for them); a variable of a required value (or of a URL) is required too.
 */
function withVariables(value: string, variables: Record<string, McpRegistryInput | undefined>, inputs: Inputs, required = false): string {
  return value.replace(/\{([^{}\s]+)\}/g, (whole, name: string) => {
    const v = variables[name];
    if (!v) return whole;
    if (v.value !== undefined) return v.value;
    inputs.add(fromInput(name, v, required ? { required: true } : {}));
    return `{${name}}`;
  });
}

/**
 * An env variable or header: its value as a template (`{id}` placeholders), or undefined when it
 * has nothing to set. Without a value, the field itself is asked for (VS Code's reading).
 */
function keyValue(f: McpRegistryField, inputs: Inputs): { template: string; optional: boolean } | undefined {
  const name = f.name ?? "";
  if (f.value !== undefined && Object.keys(f.variables).length > 0) {
    const template = withVariables(f.value, f.variables, inputs, f.isRequired);
    return { template, optional: !f.isRequired };
  }
  if (f.value !== undefined) return { template: f.value, optional: false };
  if (!(f.isRequired || f.isSecret || f.description || f.choices.length || f.default !== undefined)) return undefined;
  const id = inputs.add(fromInput(name, f));
  return { template: `{${id}}`, optional: !f.isRequired };
}

const SCHEME = /^(bearer|basic|token)\s+(.*)$/i;

/** A header as a fill row; an `Authorization` value shows its scheme in front (asked for whole: `Bearer` assumed). */
function headerRow(f: McpRegistryField, inputs: Inputs): FillRow | undefined {
  const kv = keyValue(f, inputs);
  const key = f.name ?? "";
  if (!kv) return undefined;
  const secret = f.isSecret || looksSecret(key);
  if (key.toLowerCase() === "authorization" || key.toLowerCase() === "proxy-authorization") {
    const m = SCHEME.exec(kv.template);
    if (m) return { key, prefix: `${(m[1] as string).charAt(0).toUpperCase()}${(m[1] as string).slice(1).toLowerCase()} `, value: m[2] as string, secret: true, optional: kv.optional };
    if (f.value === undefined) return { key, prefix: "Bearer ", value: kv.template, secret: true, optional: kv.optional };
  }
  return { key, value: kv.template, secret, optional: kv.optional };
}

/** An argument as words and the inputs they use; undefined: nothing goes on the command line. */
function argGroup(a: McpRegistryField, inputs: Inputs): ArgGroup | undefined {
  if (a.arg === "named") {
    const flag = a.name ?? "";
    if (a.value !== undefined) return { words: [flag, withVariables(a.value, a.variables, inputs, a.isRequired)] };
    if (a.format === "boolean") {
      const id = inputs.add({ ...fromInput(inputs.fresh(flag.replace(/^-+/, "")), a), label: flag, toggle: true, required: false, initial: a.isRequired || a.default === "true" ? "true" : "" });
      return { words: [flag], uses: [id] };
    }
    if (a.description || a.default !== undefined || a.isRequired || a.choices.length || a.format) {
      const id = inputs.add(fromInput(inputs.fresh(flag.replace(/^-+/, "")), a, { label: flag, repeated: a.isRepeated || undefined }));
      return { words: [flag, `{${id}}`] };
    }
    return { words: [flag] };
  }
  if (a.value !== undefined) return { words: [withVariables(a.value, a.variables, inputs, a.isRequired)] };
  const hint = a.valueHint;
  if (hint && (a.description || a.default !== undefined || a.isRequired)) {
    const id = inputs.add(fromInput(inputs.fresh(hint), a, { repeated: a.isRepeated || undefined }));
    return { words: [`{${id}}`] };
  }
  // A bare hint is the value itself (VS Code's fallback).
  return hint ? { words: [hint] } : undefined;
}

/** `ghcr.io/x/y:1.0`; a version is added only when the identifier has no tag or digest. */
function imageRef(p: McpRegistryPackage): string {
  let image = p.identifier;
  const base = p.registryBaseUrl?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (base && !/^(docker\.io|registry-1\.docker\.io|index\.docker\.io)$/i.test(base) && !image.toLowerCase().startsWith(`${base.toLowerCase()}/`)) image = `${base}/${image}`;
  const name = image.split("@", 1)[0] ?? image;
  const tagged = image.includes("@") || name.lastIndexOf(":") > name.lastIndexOf("/");
  return p.version && !tagged ? `${image}:${p.version}` : image;
}

const DEFAULT_REGISTRY: Record<string, RegExp> = { npm: /^https?:\/\/registry\.npmjs\.(org|com)\/?$/i, pypi: /^https?:\/\/(pypi\.org|pypi\.python\.org)(\/simple)?\/?$/i, nuget: /^https?:\/\/api\.nuget\.org\/v3\/index\.json$/i };

function customRegistry(p: McpRegistryPackage): string | undefined {
  const url = p.registryBaseUrl?.trim();
  return url && !DEFAULT_REGISTRY[p.registryType]?.test(url) ? url : undefined;
}

/** Runner flags already given (`-y`, `-i`, `--rm`, a TTY that would break stdio) are left out of the runtime arguments. */
const RUNNER_DUPES: Partial<Record<Runner, RegExp>> = { npx: /^(-y|--yes)$/, docker: /^(-i|--interactive|--rm|-t|--tty|-it|-ti)$/, podman: /^(-i|--interactive|--rm|-t|--tty|-it|-ti)$/, dnx: /^(--yes|-y)$/ };

/** The inputs a template text uses (other `{…}` text stays as written). */
function uses(text: string, inputs: Inputs): string[] {
  return [...text.matchAll(/\{([^{}\s]+)\}/g)].map((m) => m[1] as string).filter((id) => inputs.list.some((i) => i.id === id));
}

/** The command and its argument groups, env and fill rows of a package. */
function packageParts(p: McpRegistryPackage, runner: Runner, inputs: Inputs): { command: string; args: ArgGroup[]; env: FillRow[] } {
  const env: FillRow[] = [];
  const container = runner === "docker" || runner === "podman";
  // A container gets its env variables by name (`-e NAME`); one left out is left out of the list too.
  const passed: ArgGroup[] = [];
  const addEnv = (row: FillRow) => {
    env.push(row);
    if (container) passed.push({ words: ["-e", row.key], uses: row.optional ? uses(row.value, inputs) : undefined });
  };
  const runtime: ArgGroup[] = [];
  for (const a of p.runtimeArguments) {
    const g = argGroup(a, inputs);
    if (!g) continue;
    if (g.words.length === 1 && RUNNER_DUPES[runner]?.test(g.words[0] as string)) continue;
    // `-e NAME={value}`: passed by name from the env, so a secret never is on the command line.
    const assign = container && (g.words[0] === "-e" || g.words[0] === "--env") ? /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(g.words[1] ?? "") : null;
    const used = assign ? uses(assign[2] as string, inputs) : [];
    if (assign && used.length > 0) {
      const key = assign[1] as string;
      const secret = looksSecret(key) || used.some((id) => inputs.list.find((i) => i.id === id)?.secret);
      addEnv({ key, value: assign[2] as string, secret, optional: !a.isRequired });
      continue;
    }
    runtime.push(g);
  }
  for (const v of p.environmentVariables) {
    const kv = keyValue(v, inputs);
    if (!kv) continue;
    const key = v.name ?? "";
    addEnv({ key, value: kv.template, secret: v.isSecret || looksSecret(key), optional: kv.optional });
  }
  const pkgArgs = p.packageArguments.map((a) => argGroup(a, inputs)).filter((g): g is ArgGroup => !!g);
  const registry = customRegistry(p);
  const fixed = (...words: string[]): ArgGroup[] => words.map((w) => ({ words: [w] }));
  switch (runner) {
    case "npx":
      return { command: "npx", args: [...fixed("-y"), ...runtime, ...(registry ? [{ words: ["--registry", registry] }] : []), ...fixed(packageSpec(p)), ...pkgArgs], env };
    case "bunx":
      return { command: "bunx", args: [...runtime, ...fixed(packageSpec(p)), ...pkgArgs], env };
    case "uvx":
      return { command: "uvx", args: [...runtime, ...(registry ? [{ words: ["--index-url", registry] }] : []), ...fixed(packageSpec(p)), ...pkgArgs], env };
    case "docker":
    case "podman":
      return { command: runner, args: [...fixed("run", "-i", "--rm"), ...runtime, ...passed, ...fixed(imageRef(p)), ...pkgArgs], env };
    case "dnx":
      return {
        command: "dnx",
        args: [...runtime, ...fixed(packageSpec(p), "--yes"), ...(registry ? [{ words: ["--source", registry] }] : []), ...(pkgArgs.length ? [{ words: ["--"] }] : []), ...pkgArgs],
        env,
      };
  }
}

// ---------------------------------------------------------------- templates

const MARK_COLORS = ["#2563eb", "#0f9f6e", "#7c3aed", "#db2777", "#ea580c", "#0891b2", "#4f46e5", "#65a30d", "#b45309", "#475569", "#be123c", "#0d9488"];

/** Two letters and a colour that stay the same for a server. */
export function markOf(s: Pick<McpRegistryServer, "name" | "title">): { mark: string; color: string } {
  const name = displayName(s);
  const words = (s.title ? name : name.replace(/[-_.]?(mcp|server)[-_.]?/gi, " ")).split(/[^A-Za-z0-9]+/).filter(Boolean);
  const first = words[0] ?? name;
  const mark = words.length > 1 ? `${first[0]}${(words[1] as string)[0]}` : `${first[0]}${first[1] ?? ""}`;
  let h = 0;
  for (const c of s.name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { mark: `${mark.charAt(0).toUpperCase()}${mark.slice(1).toLowerCase()}`, color: MARK_COLORS[h % MARK_COLORS.length] as string };
}

/** Server names that say nothing about it (`com.notion/mcp`). */
const GENERIC_NAME = /^(mcp|mcp[-_.]?server|server|remote|api|official)$/i;

/** The name an entry shows: its title, else its own name after the namespace, else (a name like `mcp`) the publisher's. */
export function displayName(s: Pick<McpRegistryServer, "name" | "title">): string {
  if (s.title) return s.title;
  const [ns = "", short = s.name] = s.name.split("/");
  if (!GENERIC_NAME.test(short)) return short;
  const parts = ns.split(".");
  const owner = parts[0] === "io" && parts[1] === "github" ? parts[2] : parts.length >= 3 && /^(com|co|org|net|ac)$/.test(parts[1] ?? "") ? parts[2] : parts[1];
  return owner ? `${owner.charAt(0).toUpperCase()}${owner.slice(1)}` : short;
}

/**
 * Text that would mislead (`ops/mcp/catalog/registry.rs` `misleads`): the secret mask (a test
 * fills it in from a saved server), `${VAR}` (omp fills it in from the host's environment), bidi
 * and invisible formatting characters (a command that reads differently from what runs).
 */
export function misleads(text: string): boolean {
  return text.includes(SECRET_MASK) || text.includes("${") || INVISIBLE.test(text);
}

/** Bidi controls and invisible formatting characters. */
export const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/u;

/** The entry's way `way` as a template for the add sheet; undefined for manual setup or text that [`misleads`]. */
export function registryTemplate(entry: McpCatalogEntry, way: RegistryWay): McpTemplate | undefined {
  const s = entry.server;
  if (misleads(JSON.stringify([s.name, s.packages, s.remotes]))) return undefined;
  const inputs = new Inputs();
  const { mark, color } = markOf(s);
  const base = {
    id: `registry:${s.name}:${way.id}`,
    name: slugName(displayName(s)),
    title: displayName(s),
    description: s.description,
    mark,
    color,
    homepage: s.websiteUrl ?? s.repositoryUrl ?? "",
    registry: { entry, way },
  };
  if (way.kind === "remote") {
    const r = s.remotes[way.index];
    if (!r) return undefined;
    const url = withVariables(r.url, r.variables, inputs, true);
    const headers = r.headers.map((h) => headerRow(h, inputs)).filter((h): h is FillRow => !!h);
    const server: McpServerDraft = { transport: r.transport === "sse" ? "sse" : "http", url, args: [], env: [], headers: [] };
    const tag = inputs.list.some((i) => i.secret && i.required) ? "Token" : "Remote";
    return { ...base, tag, server, inputs: inputs.list, fill: { url, headers } };
  }
  if (way.kind !== "local" || !way.runner) return undefined;
  const p = s.packages[way.index];
  if (!p) return undefined;
  const parts = packageParts(p, way.runner, inputs);
  const server: McpServerDraft = { transport: "stdio", command: parts.command, args: [], env: [], headers: [] };
  return { ...base, tag: "Local", needs: `Runs with ${RUNNER_NEEDS[way.runner]} on the host`, server, inputs: inputs.list, fill: { args: parts.args, env: parts.env } };
}

/** What a way connects to, for "already set up" (a URL or a package, however its runner starts it). */
function wayKey(s: McpRegistryServer, way: RegistryWay): string | null {
  if (way.kind === "remote") {
    const r = s.remotes[way.index];
    return r && !/\{[^{}\s]+\}/.test(r.url) ? endpointKey({ transport: "http", url: r.url, args: [], env: [], headers: [] }) : null;
  }
  const p = s.packages[way.index];
  if (way.kind !== "local" || !p || !way.runner) return null;
  const command = way.runner === "podman" ? "docker" : way.runner;
  const args = way.runner === "docker" || way.runner === "podman" ? ["run", imageRef(p)] : [packageSpec(p)];
  return endpointKey({ transport: "stdio", command, args, env: [], headers: [] });
}

/** The server the host already has for any way of the entry (sessions' winner first). */
export function addedAs(s: McpRegistryServer, servers: readonly McpServer[]): McpServer | undefined {
  const keys = new Set(registryWays(s).map((w) => wayKey(s, w)).filter((k): k is string => !!k));
  if (keys.size === 0) return undefined;
  const hits = servers.filter((x) => {
    const k = endpointKey(x.server);
    return !!k && keys.has(k);
  });
  return hits.find((x) => !x.shadowed) ?? hits[0];
}

/** The recommended template that is this entry (same URL or package), if any. */
export function recommendedAs(s: McpRegistryServer): McpTemplate | undefined {
  const keys = new Set(registryWays(s).map((w) => wayKey(s, w)).filter((k): k is string => !!k));
  return MCP_TEMPLATES.find((t) => {
    const k = endpointKey(t.server);
    return !!k && keys.has(k);
  });
}

/** Recommended templates matching a query (every word in the title, name or description). */
export function matchTemplates(query: string): McpTemplate[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return [...MCP_TEMPLATES];
  return MCP_TEMPLATES.filter((t) => {
    const text = `${t.title} ${t.name} ${t.description}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
