/**
 * Pure helpers of the MCP servers page: secrets, names, the shell-like argument line, the editor
 * form ⇄ `McpServerDraft`, row summaries and status labels, reload notes, a row's state after its
 * test, and spotting the same server set up twice.
 */
import type { McpKeyValue, McpList, McpOAuthSettings, McpReload, McpScope, McpServer, McpServerDraft, McpStatus, McpTestResult, McpTool, McpTransport, Workspace } from "@/core/gen";
import { basename, expandTilde, tildify } from "@/features/workspace/shared/paths";
import type { ArgGroup, FillRow, McpTemplate } from "./templates";

/** Stands in for a stored secret (`tf_proto::mcp::SECRET_MASK`): sent back unchanged in a draft, it keeps the stored value. */
export const SECRET_MASK = "••••••••";

const SECRET_NAME = /token|key|secret|password|passwd|auth|cookie|session|credential|private/i;

/** An env variable or header whose name says it holds a credential (new rows default to secret). */
export function looksSecret(key: string): boolean {
  return SECRET_NAME.test(key) || key.trim().toLowerCase() === "authorization";
}

// ---------------------------------------------------------------- names

/** omp's limit (`validateServerName`). */
export const NAME_MAX = 100;
const NAME_RE = /^[a-zA-Z0-9_.:-]+( [a-zA-Z0-9_.:-]+)*$/;

/** omp's check of a server name (`validateServerName`; hostd `validate_name`), phrased for the field. */
export function nameError(name: string): string | null {
  if (!name) return "Enter a name";
  if (name.length > NAME_MAX) return `At most ${NAME_MAX} characters`;
  if (!NAME_RE.test(name)) return "Letters, digits, - _ . : and single spaces only";
  return null;
}

/** omp accepts spaces and colons, but tools are named `mcp__<server>_<tool>`: plain slugs read best. */
export function nameAdvice(name: string): string | null {
  return /[ :]/.test(name) ? "Works, but a name without spaces or colons (like “my-server”) reads better in tool names." : null;
}

/** "Hugging Face" → "hugging-face". */
export function slugName(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/^@/, "")
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "server"
  );
}

/** `base`, else `base-2`, `base-3`… not in `taken`. */
export function uniqueName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
}

// ---------------------------------------------------------------- arguments

/** Characters the argument line gives a meaning to (whitespace aside). */
const LINE_SPECIAL = /[\s'"\\$]/;

/** One argument as the line writes it: plain, '…', or $'…' when it holds line breaks or tabs. */
export function quoteArg(arg: string): string {
  if (arg === "") return "''";
  if (!LINE_SPECIAL.test(arg)) return arg;
  if (/[\n\r\t]/.test(arg)) return `$'${arg.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}'`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function joinArgs(args: readonly string[]): string {
  return args.map(quoteArg).join(" ");
}

const ANSI_ESC: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };

/**
 * Splits the argument line the way a POSIX shell would for these cases: whitespace separates,
 * '…' is literal, "…" honours \" \\ \$, $'…' honours \n \r \t \\ \', and outside quotes a backslash
 * escapes whitespace, a quote, `$` or another backslash (else it stays, so `C:\x` survives).
 */
export function splitArgs(line: string): { args: string[]; error?: string } {
  const args: string[] = [];
  let cur = "";
  let inWord = false;
  let i = 0;
  while (i < line.length) {
    const c = line[i] as string;
    if (/\s/.test(c)) {
      if (inWord) args.push(cur);
      cur = "";
      inWord = false;
      i++;
      continue;
    }
    inWord = true;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return { args, error: "Unclosed ' in the arguments" };
      cur += line.slice(i + 1, end);
      i = end + 1;
    } else if (c === "$" && line[i + 1] === "'") {
      let j = i + 2;
      let closed = false;
      while (j < line.length) {
        const d = line[j] as string;
        if (d === "\\" && j + 1 < line.length) {
          const e = line[j + 1] as string;
          cur += ANSI_ESC[e] ?? `\\${e}`;
          j += 2;
        } else if (d === "'") {
          closed = true;
          j++;
          break;
        } else {
          cur += d;
          j++;
        }
      }
      if (!closed) return { args, error: "Unclosed $' in the arguments" };
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        const d = line[j] as string;
        if (d === "\\" && /["\\$`]/.test(line[j + 1] ?? "")) {
          cur += line[j + 1];
          j += 2;
        } else if (d === '"') {
          closed = true;
          j++;
          break;
        } else {
          cur += d;
          j++;
        }
      }
      if (!closed) return { args, error: 'Unclosed " in the arguments' };
      i = j;
    } else if (c === "\\" && i + 1 < line.length && /[\s'"\\$]/.test(line[i + 1] as string)) {
      cur += line[i + 1];
      i += 2;
    } else {
      cur += c;
      i++;
    }
  }
  if (inWord) args.push(cur);
  return { args };
}

/** The line with argument `index` set to `value` (appended when the line is shorter). */
export function setArgAt(line: string, index: number, value: string): string {
  const { args, error } = splitArgs(line);
  if (error) return line;
  const next = [...args];
  if (index < next.length) next[index] = value;
  else next.push(value);
  return joinArgs(next);
}

/**
 * A whole command line in Command (`npx -y @sentry/mcp-server@latest`) split into the program and
 * its arguments: omp starts Command as one program, so the line fails with ENOENT. The words after
 * the program go before the arguments already there, or replace them (`replaceArgs`: a pasted line
 * that replaced the whole field). Unchanged when Command is one word, doesn't split (an unclosed
 * quote) or starts with a path (`/opt/My Tools/x`, `C:\Program Files\…`: it may hold spaces); a
 * quoted path splits (`"C:\Program Files\nodejs\npx.cmd" -y pkg`).
 */
export function splitCommandLine(f: McpForm, replaceArgs = false): McpForm {
  const line = f.command.trim();
  if (!/\s/.test(line)) return f;
  if (!/^["']/.test(line) && /[\\/]/.test(line.split(/\s/, 1)[0] ?? "")) return f;
  const words = splitArgs(line);
  if (words.error || words.args.length < 2) return f;
  const rest = replaceArgs ? { args: [] as string[] } : splitArgs(f.argsText);
  if (rest.error) return f;
  return { ...f, command: words.args[0] as string, argsText: joinArgs([...words.args.slice(1), ...rest.args]) };
}

/** What to do when omp couldn't start a local server's program: its error text (Bun's) says why. */
export function startHint(error: string): string | undefined {
  const missing = /Executable not found in \$PATH: "([^"]+)"/.exec(error)?.[1];
  const program = missing ?? /ENOENT: no such file or directory, posix_spawn '([^']+)'/.exec(error)?.[1];
  if (!program) return undefined;
  const first = program.split(/\s/, 1)[0] ?? "";
  if (first !== program && !/[\\/]/.test(first)) return `Command holds a whole command line: put “${first}” under Command and the rest under Arguments.`;
  if (missing) {
    return `“${missing}” is not on this host's PATH (TeleFlock uses your login shell's). Install it on the host, or enter its full path under Command: “command -v ${missing}” in a terminal there shows it.`;
  }
  return `“${program}” couldn't start: there is no such file on the host, or the interpreter its first line (#!) names is missing. Arguments go under Arguments; quote a path with spaces.`;
}

// ---------------------------------------------------------------- summaries

/** `mcp.example.com/mcp` (no scheme, query or trailing slash). */
export function urlHostPath(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.host}${path}`;
  } catch {
    return url;
  }
}

/** One line for the row: `command args…` or the URL's host and path. */
export function summarize(d: McpServerDraft): string {
  if (d.transport === "stdio") return [d.command ?? "", ...d.args.map(quoteArg)].join(" ").trim();
  return d.url ? urlHostPath(d.url) : "";
}

export type StatusTone = "ok" | "warn" | "error" | "busy" | "muted";

export const STATUS_META: Record<McpStatus, { label: string; tone: StatusTone }> = {
  connected: { label: "Connected", tone: "ok" },
  needsAuth: { label: "Sign in needed", tone: "warn" },
  failed: { label: "Failed", tone: "error" },
  pending: { label: "Starting…", tone: "busy" },
  checking: { label: "Checking…", tone: "busy" },
  disabled: { label: "Off", tone: "muted" },
  skipped: { label: "Skipped", tone: "muted" },
  unknown: { label: "Not checked", tone: "muted" },
};

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Connected · 14 tools", "Sign in needed", … */
export function statusLabel(status: McpStatus, tools: number): string {
  return status === "connected" ? `Connected · ${plural(tools, "tool")}` : STATUS_META[status].label;
}

/** HTTP and SSE servers sign in with OAuth; stdio servers take their credentials from env / args. */
export function canSignIn(d: McpServerDraft): boolean {
  return d.transport !== "stdio";
}

/** Stable identity of a listed server (one name can appear in several origins). */
export function serverKey(s: Pick<McpServer, "origin" | "name">): string {
  return `${s.origin}:${s.name}`;
}

/** The definition `mcp.*` refs address: `user` / `project` for omp's files, absent for imported ones. */
export function scopeOf(s: Pick<McpServer, "origin">): McpScope | undefined {
  return s.origin === "imported" ? undefined : s.origin;
}

/** omp's servers (project and user files) and the ones it imports from other tools. */
export function groupServers(servers: readonly McpServer[]): { omp: McpServer[]; imported: McpServer[] } {
  return { omp: servers.filter((s) => s.origin !== "imported"), imported: servers.filter((s) => s.origin === "imported") };
}

/** Who hides a shadowed server: the same name in a file of higher precedence. */
export function shadowedBy(s: McpServer, servers: readonly McpServer[]): string | null {
  if (!s.shadowed) return null;
  const w = servers.find((x) => x.name === s.name && !x.shadowed && x !== s);
  if (!w) return "Hidden by a server of the same name";
  const where = w.origin === "project" ? "this project's" : w.origin === "user" ? "omp's" : `${w.sourceLabel ?? "another tool"}'s`;
  return `Hidden by ${where} “${w.name}”`;
}

/** Tools whose name or description has `query` (case-insensitive). */
export function filterTools(tools: readonly McpTool[], query: string): McpTool[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tools];
  return tools.filter((t) => t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q));
}

/** Answers whose servers didn't change keep their old objects, so memoized rows skip rendering. */
export function shareList(prev: McpList | undefined, next: McpList): McpList {
  if (!prev) return next;
  const old = new Map(prev.servers.map((s) => [serverKey(s), s]));
  let same = prev.servers.length === next.servers.length;
  const servers = next.servers.map((s, i) => {
    const o = old.get(serverKey(s));
    const keep = o && JSON.stringify(o) === JSON.stringify(s) ? o : s;
    if (keep !== prev.servers[i]) same = false;
    return keep;
  });
  return { ...next, servers: same ? prev.servers : servers };
}

/** Project folders of the host's workspaces (repository root, else the folder), in board order. */
export function projectFolders(workspaces: readonly Workspace[], home?: string): { path: string; label: string; hint: string }[] {
  const seen = new Set<string>();
  const out: { path: string; label: string; hint: string }[] = [];
  for (const ws of [...workspaces].sort((a, b) => a.order - b.order)) {
    const path = ws.repo?.root ?? ws.cwd;
    if (!path || seen.has(path) || path === home) continue;
    seen.add(path);
    out.push({ path, label: basename(path) || path, hint: tildify(path, home) });
  }
  return out;
}

/**
 * What a change does to a server for running sessions: they start using it (added, switched on),
 * use its new definition (edited, signed out, reloaded) or drop it (removed, switched off).
 */
export type ReloadChange = "add" | "change" | "remove";

/**
 * What a change did to running sessions, as one line ("applied to 2 running sessions · 1 more
 * when it finishes its turn · restart 1 session to use it"; a removal: "dropped by 2 running
 * sessions · … · 1 session keeps it until restarted"); null when nothing ran.
 */
export function reloadNote(r: McpReload, change: ReloadChange): string | null {
  const drop = change === "remove";
  const parts: string[] = [];
  if (r.reloaded > 0) parts.push(`${drop ? "dropped by" : "applied to"} ${plural(r.reloaded, "running session")}`);
  if (r.queued > 0) {
    const one = r.queued === 1;
    const when = one ? "when it finishes its turn" : "when they finish their turns";
    const does = drop ? (one ? "drops it" : "drop it") : one ? "picks it up" : "pick it up";
    parts.push(r.reloaded > 0 ? `${r.queued} more ${when}` : `${plural(r.queued, "busy session")} ${does} ${when}`);
  }
  if (r.restartNeeded > 0) {
    const n = r.restartNeeded;
    parts.push(drop ? `${plural(n, "session")} ${n === 1 ? "keeps" : "keep"} it until restarted` : `restart ${plural(n, "session")} to ${change === "add" ? "use it" : "pick it up"}`);
  }
  return parts.length ? parts.join(" · ") : null;
}

/** The newest `checkedAt` of the servers: when the last check that got through ended (none: undefined). */
export function lastGoodCheck(servers: readonly McpServer[]): number | undefined {
  let at: number | undefined;
  for (const s of servers) if (s.checkedAt !== undefined && (at === undefined || s.checkedAt > at)) at = s.checkedAt;
  return at;
}

/** A test of a server's saved definition (its row's Test): running since `startedAt`, or its outcome. */
export interface RowTest {
  startedAt?: number;
  result?: McpTestResult;
  error?: string;
  /** When the outcome arrived. */
  at?: number;
  /** The row's `checkedAt` when the test started: a check that ends later wins over the test. */
  since?: number;
}

/** What a row shows of a server's state; `tested`: its test's outcome, newer than the last check. */
export type RowState = Pick<McpServer, "status" | "error" | "tools" | "serverInfo" | "checkedAt"> & { tested: boolean };

/** Statuses a test can replace (off, skipped and checking rows keep theirs). */
const TESTABLE: Record<McpStatus, boolean> = { unknown: true, connected: true, needsAuth: true, failed: true, pending: true, checking: false, disabled: false, skipped: false };

/**
 * The server as listed, or as its row's test found it when that is newer: the list's `checkedAt`
 * hasn't moved since the test started (no clock comparison: the host's and this device's differ).
 */
export function rowState(s: McpServer, test: RowTest | undefined): RowState {
  if (!test?.result || test.at === undefined || test.since !== s.checkedAt || s.shadowed || !TESTABLE[s.status]) {
    return { status: s.status, error: s.error, tools: s.tools, serverInfo: s.serverInfo, checkedAt: s.checkedAt, tested: false };
  }
  const r = test.result;
  return { status: r.status, error: r.error, tools: r.status === "connected" ? r.tools : [], serverInfo: r.serverInfo, checkedAt: test.at, tested: true };
}

// ---------------------------------------------------------------- the same server twice

/** `/usr/bin/npx` → `npx`, `npx.cmd` → `npx`. */
function commandName(command: string): string {
  return (command.trim().split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, "");
}

type Ecosystem = "npm" | "pypi" | "oci" | "nuget";

const DOCKER_VALUED = [
  "-e", "--env", "--env-file", "-v", "--volume", "--mount", "-p", "--publish", "--name", "-w", "--workdir", "-u", "--user", "--network", "--net", "--entrypoint",
  "-l", "--label", "--label-file", "--platform", "--pull", "--add-host", "--cpus", "-m", "--memory", "--device", "--dns", "-h", "--hostname", "--ipc", "--pid",
  "--restart", "--runtime", "--security-opt", "--shm-size", "--stop-signal", "--tmpfs", "--ulimit", "--cap-add", "--cap-drop", "--group-add", "--log-driver",
  "--log-opt", "--gpus", "--cidfile", "--expose", "--memory-swap", "--cpuset-cpus", "--userns", "--volumes-from",
];

/** Runner flags whose value is the package, and flags that take a value (skipped along with it). */
const RUNNER_FLAGS: Record<Ecosystem, { pkg: Record<string, true>; valued: Record<string, true> }> = {
  oci: { pkg: {}, valued: Object.fromEntries(DOCKER_VALUED.map((f) => [f, true])) as Record<string, true> },
  nuget: { pkg: {}, valued: { "--source": true, "-s": true, "--configfile": true } },
  npm: { pkg: { "-p": true, "--package": true }, valued: { "--registry": true, "--cache": true, "--userconfig": true, "-w": true, "--workspace": true } },
  pypi: {
    pkg: { "--from": true, "--spec": true },
    valued: {
      "-p": true,
      "--python": true,
      "--with": true,
      "--with-editable": true,
      "--with-requirements": true,
      "--index": true,
      "--index-url": true,
      "--extra-index-url": true,
      "--default-index": true,
      "-f": true,
      "--find-links": true,
    },
  },
};

/** A package without its version: `@scope/pkg@1.2` → `@scope/pkg`; on PyPI `Foo_Bar[x]==1` → `foo-bar`; an image without its tag or digest. */
function packageName(eco: Ecosystem, spec: string): string {
  if (eco === "npm" || eco === "nuget") {
    const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
    return (at > 0 ? spec.slice(0, at) : spec).toLowerCase();
  }
  if (eco === "oci") {
    const name = spec.split("@", 1)[0] ?? spec;
    const slash = name.lastIndexOf("/");
    const colon = name.lastIndexOf(":");
    return (colon > slash ? name.slice(0, colon) : name).toLowerCase();
  }
  if (/:\/\/|^[./~]/.test(spec)) return spec;
  return (/^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(spec)?.[0] ?? spec).toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * The package a runner starts and the arguments after it: `npx -y pkg@1 …`, `bunx`, `pnpm dlx`,
 * `yarn dlx`, `bun x`, `npm exec` (npm); `uvx pkg@1 …`, `uv tool run`, `pipx run` (PyPI);
 * `docker run … image` / `podman run` (OCI); `dnx pkg@1` (NuGet).
 */
export function runnerPackage(command: string, args: readonly string[]): { eco: Ecosystem; name: string; rest: string[] } | null {
  const cmd = commandName(command);
  const sub = (...words: string[]) => words.every((w, i) => args[i] === w);
  let eco: Ecosystem;
  let i = 0;
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpx") eco = "npm";
  else if (((cmd === "pnpm" || cmd === "yarn") && sub("dlx")) || (cmd === "bun" && sub("x")) || (cmd === "npm" && (sub("exec") || sub("x")))) {
    eco = "npm";
    i = 1;
  } else if (cmd === "uvx") eco = "pypi";
  else if (cmd === "uv" && sub("tool", "run")) {
    eco = "pypi";
    i = 2;
  } else if (cmd === "pipx" && sub("run")) {
    eco = "pypi";
    i = 1;
  } else if ((cmd === "docker" || cmd === "podman") && (sub("run") || sub("container", "run"))) {
    eco = "oci";
    i = args[0] === "container" ? 2 : 1;
  } else if (cmd === "dnx") eco = "nuget";
  else return null;
  const flags = RUNNER_FLAGS[eco];
  let pkg: string | undefined;
  for (; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-")) break;
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (flags.pkg[flag]) pkg = eq > 0 ? a.slice(eq + 1) : args[++i];
    else if (flags.valued[flag] && eq < 0) i++;
  }
  const spec = pkg ?? args[i];
  return spec ? { eco, name: packageName(eco, spec), rest: args.slice(i + 1) } : null;
}

/**
 * A URL as an identity: scheme, host (case and default port folded by parsing) and path without
 * trailing slashes, and the query without credentials (masked values, secret-looking names).
 */
export function urlKey(url: string): string {
  const text = url.trim();
  try {
    const u = new URL(text);
    const query = [...u.searchParams]
      .filter(([k, v]) => !v.includes(SECRET_MASK) && !looksSecret(k))
      .map(([k, v]) => `${k}=${v}`)
      .sort();
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${query.length ? `?${query.join("&")}` : ""}`;
  } catch {
    return text.replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * What a definition connects to, the same however it is spelled: its URL (http and sse alike), the
 * package a runner starts (`npx -y pkg@1` ≈ `bunx pkg`, `uvx pkg==1` ≈ `pipx run pkg`, a Smithery
 * server by its id), else the command line and its folder. Null while there is nothing to compare.
 */
export function endpointKey(d: McpServerDraft): string | null {
  if (d.transport !== "stdio") return d.url?.trim() ? `url ${urlKey(d.url)}` : null;
  const command = d.command?.trim();
  if (!command) return null;
  const p = runnerPackage(command, d.args);
  if (p?.eco === "npm" && p.name === "@smithery/cli" && p.rest[0] === "run" && p.rest[1]) return `smithery ${p.rest[1].toLowerCase()}`;
  if (p) return `${p.eco} ${p.name}`;
  return `cmd ${JSON.stringify([commandName(command), ...d.args, d.cwd ?? ""])}`;
}

/** What two definitions share when `endpointKey` matches them, for the warning's wording. */
export function endpointKind(d: McpServerDraft): "URL" | "package" | "command" {
  if (d.transport !== "stdio") return "URL";
  return runnerPackage(d.command ?? "", d.args) ? "package" : "command";
}

/** Servers already set up for what `d` connects to, the ones sessions load first; `except` (a server key) is the one being edited. */
export function findSame(d: McpServerDraft, servers: readonly McpServer[], except?: string): McpServer[] {
  const key = endpointKey(d);
  if (!key) return [];
  const hits = servers.filter((s) => serverKey(s) !== except && endpointKey(s.server) === key);
  return [...hits.filter((s) => !s.shadowed), ...hits.filter((s) => s.shadowed)];
}

/** Where a listed server is defined, for a sentence: "omp's config", "this project's config", "Cursor". */
export function definedIn(s: Pick<McpServer, "origin" | "sourceLabel">): string {
  return s.origin === "user" ? "omp's config" : s.origin === "project" ? "this project's config" : (s.sourceLabel ?? "another tool");
}

/** What the editor's form connects to, read while the rest of it may still be incomplete. */
export function formEndpoint(f: McpForm): McpServerDraft {
  if (f.transport !== "stdio") return { transport: f.transport, url: f.url, args: [], env: [], headers: [] };
  return { transport: "stdio", command: f.command, args: splitArgs(f.argsText).args, cwd: f.cwd.trim() || undefined, env: [], headers: [] };
}

// ---------------------------------------------------------------- editor form

export type FieldKey = "name" | "command" | "args" | "env" | "url" | "headers" | "timeout" | "oauth";

const FIELD_OF: Record<string, FieldKey> = { name: "name", command: "command", arguments: "args", args: "args", env: "env", url: "url", headers: "headers", timeout: "timeout", oauth: "oauth" };
const FIELD_PREFIX = /^([a-zA-Z]+)(?:\.[a-zA-Z]+)?: /;

/**
 * The editor field a host error is about, else null. hostd prefixes its `invalid_params` messages
 * with the field (`name: …`, `headers: …`, `oauth.clientSecret: …`; `cwd:` is the page's folder,
 * not a field); omp's own wording (`Server "x": stdio server requires "command"`) is recognised too.
 */
export function errorField(message: string): FieldKey | null {
  const p = FIELD_PREFIX.exec(message);
  if (p) return p[1] && Object.hasOwn(FIELD_OF, p[1]) ? (FIELD_OF[p[1]] ?? null) : null;
  // `Server "<name>": …` would match the words of the name itself.
  const m = message.replace(/^Server "[^"]*":\s*/, "");
  if (/already exists|server name/i.test(m)) return "name";
  if (/"command"/.test(m)) return "command";
  if (/"url"/.test(m)) return "url";
  return null;
}

/** A host message shown under its field: without the field prefix, capitalised. */
export function fieldMessage(message: string): string {
  const m = message.replace(FIELD_PREFIX, "");
  return m.charAt(0).toUpperCase() + m.slice(1);
}

export interface KvRow {
  id: number;
  key: string;
  /** Typed value (without `prefix`); "" for a stored secret left as is. */
  value: string;
  secret: boolean;
  /** The value is a stored secret (listed as the mask): blank keeps it. */
  stored: boolean;
  /** Fixed text before the value (`Bearer ` for "Add bearer token"). */
  prefix?: string;
  /** The user set `secret` themselves (else it follows the key's name). */
  secretSet?: boolean;
}

export interface McpForm {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  /** stdio */
  command: string;
  argsText: string;
  cwd: string;
  env: KvRow[];
  /** http / sse */
  url: string;
  headers: KvRow[];
  timeoutMs: string;
  oauth: { clientId: string; clientSecret: string; clientSecretStored: boolean; scope: string; callbackPort: string; redirectUri: string };
}

let rowSeq = 0;
/** Fresh ids for key/value rows (React keys). */
export function nextRowId(): number {
  rowSeq += 1;
  return rowSeq;
}

/** Headers that carry `<scheme> <credential>` (hostd keeps their scheme readable when it hides the credential). */
export function isAuthHeader(key: string): boolean {
  const k = key.trim().toLowerCase();
  return k === "authorization" || k === "proxy-authorization";
}

/** `Bearer xyz` → the scheme with its space(s) and the rest; null without a scheme and a credential after it. */
export function splitScheme(value: string): { prefix: string; rest: string } | null {
  const m = /^(?:bearer|basic|token)\s+(?=\S)/i.exec(value);
  return m ? { prefix: m[0], rest: value.slice(m[0].length) } : null;
}

export function kvRow(kv?: Partial<McpKeyValue> & { prefix?: string }): KvRow {
  const value = kv?.value ?? "";
  const stored = value === SECRET_MASK;
  const key = kv?.key ?? "";
  return { id: nextRowId(), key, value: stored ? "" : value, secret: stored || !!kv?.secret || looksSecret(key), stored, prefix: kv?.prefix };
}

/**
 * A listed header as a row. An authorization value (`Bearer ••••••••` when hidden, else the value)
 * loads like a new "bearer token" row: the scheme is the fixed start, the field holds the credential.
 */
export function headerRow(kv: McpKeyValue): KvRow {
  const s = isAuthHeader(kv.key) ? splitScheme(kv.value) : null;
  return s ? kvRow({ ...kv, value: s.rest, prefix: s.prefix }) : kvRow(kv);
}

/**
 * What typing `text` in a row's value field changes. In a row with a scheme, a typed or pasted
 * `Bearer xyz` (or `Basic xyz`) sets that scheme and keeps `xyz` as the credential: never `Bearer Bearer xyz`.
 * A hidden credential belongs to the scheme it was listed with, in any case (a bearer token is no
 * Basic credential, and hostd keeps it under that scheme only): under another scheme or other
 * spacing it is no longer kept, and has to be typed.
 */
export function typeValue(r: Pick<KvRow, "prefix">, text: string): Partial<KvRow> {
  const s = r.prefix ? splitScheme(text) : null;
  if (!s) return { value: text };
  return s.prefix.toLowerCase() === r.prefix?.toLowerCase() ? { prefix: s.prefix, value: s.rest } : { prefix: s.prefix, value: s.rest, stored: false };
}

/**
 * The row without its scheme: the value is sent as typed. A hidden credential can't be carried
 * over (its scheme is part of what hostd stores), so it has to be typed again.
 */
export function dropScheme(r: Pick<KvRow, "prefix" | "value">): Partial<KvRow> {
  return { prefix: undefined, value: r.value === "" ? "" : `${r.prefix ?? ""}${r.value}`, stored: false };
}

export function emptyForm(scope: McpScope): McpForm {
  return {
    name: "",
    scope,
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    env: [],
    url: "",
    headers: [],
    timeoutMs: "",
    oauth: { clientId: "", clientSecret: "", clientSecretStored: false, scope: "", callbackPort: "", redirectUri: "" },
  };
}

/** The editor's fields for a definition (listed: secrets masked → "Unchanged" password fields). */
export function formFromDraft(d: McpServerDraft, name: string, scope: McpScope): McpForm {
  const o = d.oauth;
  return {
    name,
    scope,
    transport: d.transport,
    command: d.command ?? "",
    argsText: joinArgs(d.args),
    cwd: d.cwd ?? "",
    env: d.env.map((kv) => kvRow(kv)),
    url: d.url ?? "",
    headers: d.headers.map(headerRow),
    timeoutMs: d.timeoutMs === undefined ? "" : String(d.timeoutMs),
    oauth: {
      clientId: o?.clientId ?? "",
      clientSecret: o?.clientSecret === SECRET_MASK ? "" : (o?.clientSecret ?? ""),
      clientSecretStored: o?.clientSecret === SECRET_MASK,
      scope: o?.scope ?? "",
      callbackPort: o?.callbackPort === undefined ? "" : String(o.callbackPort),
      redirectUri: o?.redirectUri ?? "",
    },
  };
}

/** Whether the Advanced section has anything set (it opens by itself then). */
export function hasAdvanced(f: McpForm): boolean {
  const o = f.oauth;
  return f.timeoutMs.trim() !== "" || !!(o.clientId.trim() || o.clientSecret || o.clientSecretStored || o.scope.trim() || o.callbackPort.trim() || o.redirectUri.trim()) || f.transport === "sse";
}

// ---------------------------------------------------------------- template inputs

/** The values a template's inputs start with (`initial`, else blank). */
export function initialValues(t: Pick<McpTemplate, "inputs">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of t.inputs ?? []) out[i.id] = i.initial ?? "";
  return out;
}

const PLACEHOLDER = /\{([^{}\s]+)\}/g;

/** The inputs a text's `{id}` placeholders name (others are kept as written). */
export function placeholders(text: string, ids: ReadonlySet<string>): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1] as string).filter((id) => ids.has(id));
}

/** Input `id`'s value as it goes in: trimmed, a path with `~` expanded, a switch as `true` or nothing. */
function inputValue(t: Pick<McpTemplate, "inputs">, values: Readonly<Record<string, string>>, id: string, home?: string): string {
  const input = t.inputs?.find((i) => i.id === id);
  const raw = values[id] ?? "";
  if (input?.toggle) return raw === "true" ? "true" : "";
  if (input?.repeated) return raw;
  return input?.path ? expandTilde(raw.trim(), home) : raw.trim();
}

/** `text` with its placeholders filled; `blank`: one of them has no value. */
export function fillText(text: string, t: Pick<McpTemplate, "inputs">, values: Readonly<Record<string, string>>, home?: string): { text: string; blank: boolean } {
  const ids = new Set((t.inputs ?? []).map((i) => i.id));
  let blank = false;
  const out = text.replace(PLACEHOLDER, (whole, id: string) => {
    if (!ids.has(id)) return whole;
    const v = inputValue(t, values, id, home);
    if (v === "") blank = true;
    return v;
  });
  return { text: out, blank };
}

/** The argument list of `groups`: each group's words filled, left out while an input it uses is blank or its switch is off; a repeated input alone in a word repeats the group per value. */
export function fillArgs(groups: readonly ArgGroup[], t: Pick<McpTemplate, "inputs">, values: Readonly<Record<string, string>>, home?: string): string[] {
  const out: string[] = [];
  for (const g of groups) {
    if (g.uses?.some((id) => inputValue(t, values, id, home) === "")) continue;
    const repeated = g.words
      .map((w) => /^\{([^{}\s]+)\}$/.exec(w)?.[1])
      .find((id) => id !== undefined && t.inputs?.some((i) => i.id === id && i.repeated));
    // One value: its words; a repeated input's values: the group once per value.
    const runs: { t: Pick<McpTemplate, "inputs">; values: Readonly<Record<string, string>> }[] = repeated
      ? splitArgs(values[repeated] ?? "")
          .args.filter((v) => v.trim() !== "")
          .map((item) => ({ t: { inputs: t.inputs?.map((i) => (i.id === repeated ? { ...i, repeated: false } : i)) }, values: { ...values, [repeated]: item } }))
      : [{ t, values }];
    for (const run of runs) {
      const words = g.words.map((w) => fillText(w, run.t, run.values, home));
      if (!words.some((w) => w.blank)) out.push(...words.map((w) => w.text));
    }
  }
  return out;
}

/** The rows of `field` with `rows` filled in: set (created when missing), or dropped while an optional one has a blank input. */
function fillRows(current: readonly KvRow[], rows: readonly FillRow[], t: Pick<McpTemplate, "inputs">, values: Readonly<Record<string, string>>, home?: string): KvRow[] {
  let next = [...current];
  for (const r of rows) {
    const { text, blank } = fillText(r.value, t, values, home);
    const i = next.findIndex((x) => x.key.toLowerCase() === r.key.toLowerCase());
    if (blank && r.optional) {
      if (i >= 0) next = next.filter((_, j) => j !== i);
      continue;
    }
    const typed = r.prefix ? typeValue({ prefix: r.prefix }, text) : { value: text };
    const row: KvRow = { ...(next[i] ?? kvRow({ key: r.key })), key: r.key, prefix: r.prefix, ...typed, secret: r.secret ?? looksSecret(r.key), stored: false };
    next = i >= 0 ? next.map((x, j) => (j === i ? row : x)) : [...next, row];
  }
  return next;
}

/**
 * The form with a template's inputs written where they go (`fill`): the whole argument list
 * (unless `keepArgs`: the user edited it), env variables and headers by name, the URL.
 */
export function applyFill(f: McpForm, t: Pick<McpTemplate, "inputs" | "fill">, values: Readonly<Record<string, string>>, home?: string, keepArgs = false): McpForm {
  const fill = t.fill;
  if (!fill) return f;
  let next = f;
  if (fill.args && !keepArgs) next = { ...next, argsText: joinArgs(fillArgs(fill.args, t, values, home)) };
  if (fill.env) next = { ...next, env: fillRows(next.env, fill.env, t, values, home) };
  if (fill.headers) next = { ...next, headers: fillRows(next.headers, fill.headers, t, values, home) };
  if (fill.url !== undefined) next = { ...next, url: fillText(fill.url, t, values, home).text };
  return next;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The row's value as sent: the mask for an untouched stored secret (behind its scheme), nothing for a scheme with no credential. */
function kvValue(r: KvRow): string {
  if (r.stored && r.value === "") return `${r.prefix ?? ""}${SECRET_MASK}`;
  return r.value === "" ? "" : `${r.prefix ?? ""}${r.value}`;
}

export type FormErrors = Partial<Record<FieldKey, string>>;

/**
 * The draft `mcp.save` / `mcp.test` take, or the problems that keep it from being one. Only the
 * chosen transport's fields go in; empty rows are dropped; untouched stored secrets travel as the mask.
 */
export function draftFromForm(f: McpForm): { draft?: McpServerDraft; errors: FormErrors } {
  const errors: FormErrors = {};
  const name = f.name.trim();
  const ne = nameError(name);
  if (ne) errors.name = ne;
  let draft: McpServerDraft;
  if (f.transport === "stdio") {
    // A whole command line left in Command goes out as the program and its arguments.
    const line = splitCommandLine(f);
    const command = line.command.trim();
    if (!command) errors.command = "Enter the program omp starts (for example npx, uvx or a path)";
    const { args, error } = splitArgs(line.argsText);
    if (error) errors.args = error;
    const env: McpKeyValue[] = [];
    for (const r of f.env) {
      const key = r.key.trim();
      if (!key && !r.value && !r.stored) continue;
      if (!key) errors.env = "Every variable needs a name";
      else if (/[=\s]/.test(key)) errors.env = `“${key}”: variable names can't contain spaces or =`;
      else if (env.some((e) => e.key === key)) errors.env = `${key} is set twice`;
      env.push({ key, value: kvValue(r), secret: r.secret });
    }
    draft = { transport: "stdio", command, args, cwd: f.cwd.trim() || undefined, env, headers: [] };
  } else {
    const url = f.url.trim();
    if (!url) errors.url = "Enter the server's URL";
    else if (!/^https?:\/\/[^/\s]+/i.test(url)) errors.url = "Use an http:// or https:// address";
    const headers: McpKeyValue[] = [];
    for (const r of f.headers) {
      const key = r.key.trim();
      if (!key && !r.value && !r.stored) continue;
      if (!key) errors.headers = "Every header needs a name";
      else if (!HEADER_NAME.test(key)) errors.headers = `“${key}” isn't a valid header name`;
      else if (headers.some((h) => h.key.toLowerCase() === key.toLowerCase())) errors.headers = `${key} is set twice`;
      headers.push({ key, value: kvValue(r), secret: r.secret });
    }
    draft = { transport: f.transport, url, args: [], env: [], headers };
  }
  const t = f.timeoutMs.trim();
  if (t !== "") {
    if (!/^\d+$/.test(t)) errors.timeout = "A whole number of milliseconds (0 = no limit)";
    else draft.timeoutMs = Number(t);
  }
  const o = f.oauth;
  const port = o.callbackPort.trim();
  if (port !== "" && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) errors.oauth = "The callback port is a number from 1 to 65535";
  const oauth: McpOAuthSettings = {};
  if (o.clientId.trim()) oauth.clientId = o.clientId.trim();
  if (o.clientSecret) oauth.clientSecret = o.clientSecret;
  else if (o.clientSecretStored) oauth.clientSecret = SECRET_MASK;
  if (o.scope.trim()) oauth.scope = o.scope.trim();
  if (port !== "" && !errors.oauth) oauth.callbackPort = Number(port);
  if (o.redirectUri.trim()) oauth.redirectUri = o.redirectUri.trim();
  if (Object.keys(oauth).length > 0 && f.transport !== "stdio") draft.oauth = oauth;
  return Object.keys(errors).length ? { errors } : { draft, errors };
}

// ---------------------------------------------------------------- row actions

/**
 * What a row offers. A hidden imported server (a server of the same name wins) gets no working
 * switch and no test: sessions don't load it, omp switches other tools' servers through user-level
 * lists keyed by name (they would switch the winner too), and a test without a scope tests the
 * winner. Sign-in and sign-out: servers of omp's own `mcp.json` files (its `/mcp reauth` and
 * `/mcp unauth` never read the `.mcp.json` siblings) that connect over HTTP and are on.
 */
export function rowActions(s: Pick<McpServer, "origin" | "shadowed" | "enabled" | "path" | "server">): { toggle: boolean; test: boolean; signIn: boolean } {
  const hiddenImport = s.origin === "imported" && s.shadowed;
  const inMcpJson = /(^|[\\/])mcp\.json$/.test(s.path ?? "");
  return { toggle: !hiddenImport, test: !hiddenImport, signIn: canSignIn(s.server) && s.origin !== "imported" && s.enabled && inMcpJson };
}
