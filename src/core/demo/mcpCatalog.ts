/**
 * Demo `mcp.catalog`: the MCP Registry's servers from a demo host's copy of it, with tf-hostd's
 * semantics (`ops/mcp/catalog`): every word a prefix of a word of the server's name, title,
 * publisher, description or packages; ranked by the publisher's own name, then whole words of the
 * name and title, then the entry's completeness; filters with counts, pages (`cursor` = offset),
 * servers omp has its own tool for left out (Exa search, browser automation).
 *
 * The copy: whole, last updated 25 minutes earlier on the demo clock; `refresh` updates it for
 * ~1.5 s (`sync.running`, `waitMs` waits for it). Knobs (the page's URL): `?demo&catalog=copying`
 * (the first copy is being made: a few servers more every second, A–Z, with the registry's own name
 * search answering meanwhile, `live`), `catalog=offline` (updates fail; the copy is 3 days old),
 * `catalog=old` (a tf-hostd from before the catalog: `unknown_method`).
 */
import { apiError } from "../errors";
import type { McpCatalog, McpCatalogEntry, McpCatalogKind, McpCatalogSort, McpCatalogSync, McpRegistryField, McpRegistryPackage, McpRegistryRemote } from "../gen";
import type { DemoClock } from "./clock";
import { DEMO_CATALOG } from "./mcpCatalogFixture";

export type CatalogKnob = "copying" | "offline" | "old" | null;

export interface CatalogEnv {
  clock: DemoClock;
  /** Runners on the demo host's PATH. */
  runtimes: string[];
  /** Read from the page URL when absent. */
  knob?: CatalogKnob;
}

const REGISTRY = "https://registry.modelcontextprotocol.io";
const PAGE = 30;
const MAX_PAGE = 100;
const MAX_WAIT_MS = 20_000;
const UPDATE_MS = 1500;
/** While copying: servers copied per second. */
const COPY_RATE = 4;

function readKnob(): CatalogKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("catalog");
    return v === "copying" || v === "offline" || v === "old" ? v : null;
  } catch {
    return null;
  }
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** What tf-hostd derives from an entry for search, filters and order. */
interface Facts {
  entry: McpCatalogEntry;
  label: string;
  short: string[];
  title: string[];
  /** Every word the entry can be found by. */
  all: string[];
  remote: boolean;
  local: boolean;
  runners: string[];
  noKey: boolean;
  domain: boolean;
  builtin: boolean;
  score: number;
  sortkey: string;
}

function runnerOf(p: McpRegistryPackage): string | undefined {
  if (p.transport !== "stdio") return undefined;
  const hint = (p.runtimeHint ?? "").toLowerCase();
  if (p.registryType === "npm") return hint === "bunx" || hint === "bun" ? "bunx" : "npx";
  if (p.registryType === "pypi") return "uvx";
  if (p.registryType === "oci") return hint === "podman" ? "podman" : "docker";
  if (p.registryType === "nuget") return "dnx";
  return undefined;
}

const remoteOk = (r: McpRegistryRemote) => (r.transport === "streamable-http" || r.transport === "sse") && /^https?:\/\//.test(r.url);
const SECRET = /token|key|secret|password|passwd|auth|cookie|session|credential|private/i;
const asks = (f: McpRegistryField) =>
  (f.isRequired && (f.isSecret || SECRET.test(f.name ?? "")) && (f.value === undefined || f.value.includes("{"))) ||
  Object.values(f.variables).some((v) => v?.isRequired && v.isSecret && v.value === undefined);
const BROWSER = /@modelcontextprotocol\/server-puppeteer|@playwright\/mcp|@browserbasehq\/mcp-server-browserbase|@agentdeskai\/browser-tools-mcp|@agent-infra\/mcp-server-browser|puppeteer-mcp|playwright-mcp|pptr-mcp|browser-use-mcp|mcp-browser-use/i;
/** Words that mark a test, demo or template entry. */
const JUNK: Record<string, true> = {
  test: true,
  tests: true,
  testing: true,
  demo: true,
  example: true,
  examples: true,
  sample: true,
  template: true,
  hello: true,
  helloworld: true,
  playground: true,
  tutorial: true,
  untitled: true,
  dummy: true,
  mymcp: true,
};
/** Second-level suffixes: the registered name is one label further left. */
const SUFFIX2: Record<string, true> = { "co.uk": true, "org.uk": true, "com.au": true, "co.jp": true, "co.nz": true, "com.br": true, "co.in": true, "co.za": true };

function facts(e: McpCatalogEntry): Facts {
  const s = e.server;
  const short = s.name.split("/").pop() ?? s.name;
  const p = e.publisher;
  const labels = p.id.toLowerCase().split(".");
  const label = p.kind === "github" ? p.id.toLowerCase() : labels.length >= 3 && Object.hasOwn(SUFFIX2, labels.slice(-2).join(".")) ? (labels.at(-3) as string) : (labels.at(-2) ?? labels[0] ?? "");
  const remotes = s.remotes.filter(remoteOk);
  const packages = s.packages.filter((x) => runnerOf(x));
  const noKey =
    remotes.some((r) => !r.headers.some(asks) && !Object.values(r.variables).some((v) => v?.isRequired && v.isSecret && v.value === undefined)) ||
    packages.some((x) => ![...x.environmentVariables, ...x.packageArguments, ...x.runtimeArguments].some(asks));
  const slug = (s.title ?? short).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  const urls = s.remotes.map((r) => r.url.toLowerCase());
  const pkgText = s.packages.flatMap((x) => [x.identifier, ...[...x.packageArguments, ...x.runtimeArguments].map((a) => a.value ?? "")]).join(" ");
  const builtin =
    slug === "exa" ||
    urls.some((u) => u.includes("mcp.exa.ai") || u.includes("browserbase.com") || u.includes("browser-use.com")) ||
    pkgText.toLowerCase().includes("mcp.exa.ai") ||
    ["puppeteer", "playwright", "browserbase", "browser-tools", "browser-use", "browser"].includes(slug) ||
    BROWSER.test(pkgText);
  const ways = remotes.length + packages.length > 0;
  const domain = p.kind === "domain";
  let score = 0;
  if (domain) score += 30;
  if (e.own) score += domain ? 20 : 10;
  if (s.title) score += 10;
  if (s.repositoryUrl) score += 8;
  if (s.websiteUrl) score += 6;
  if (s.description.length >= 40) score += 5;
  if (e.deprecated) score -= 100;
  if (!ways) score -= 10;
  if ([...words(short), ...words(s.title ?? "")].some((w) => Object.hasOwn(JUNK, w))) score -= 25;
  const hosts = s.remotes.map((r) => {
    try {
      return new URL(r.url).hostname;
    } catch {
      return "";
    }
  });
  return {
    entry: e,
    label,
    short: words(short),
    title: words(s.title ?? ""),
    all: words([short, s.title ?? "", p.id, s.description, ...s.packages.map((x) => x.identifier), ...hosts, s.repositoryUrl ?? ""].join(" ")),
    remote: remotes.length > 0,
    local: packages.length > 0,
    runners: packages.map((x) => runnerOf(x) as string),
    noKey: ways && noKey,
    domain,
    builtin,
    score,
    sortkey: (s.title ?? short).toLowerCase(),
  };
}

function rank(f: Facts, q: readonly string[]): number {
  let r = f.score / 4;
  for (const w of q) {
    if (f.label === w) r += 100;
    else if (w.length >= 4 && f.label.includes(w)) r += 60;
    r += f.short.includes(w) ? 50 : f.short.some((x) => x.startsWith(w)) ? 25 : 0;
    r += f.title.includes(w) ? 40 : f.title.some((x) => x.startsWith(w)) ? 20 : 0;
  }
  return r;
}

export class DemoCatalog {
  private readonly facts = DEMO_CATALOG.map(facts);
  private readonly knob: CatalogKnob;
  private syncedAt: number;
  private running = false;
  private error?: string;
  private waiters = new Set<() => void>();
  /** `catalog=copying`: when the first copy started. */
  private readonly copyStarted: number;

  constructor(private readonly env: CatalogEnv) {
    this.knob = env.knob === undefined ? readKnob() : env.knob;
    const now = env.clock.now();
    this.copyStarted = now;
    this.syncedAt = this.knob === "offline" ? now - 3 * 24 * 3_600_000 : now - 25 * 60_000;
    if (this.knob === "offline") this.error = "Could not resolve host: registry.modelcontextprotocol.io";
  }

  /** Servers copied so far (A–Z), all of them once the copy is whole. */
  private copied(): Facts[] {
    const sorted = [...this.facts].sort((a, b) => (a.entry.server.name < b.entry.server.name ? -1 : 1));
    if (this.knob !== "copying") return sorted;
    const n = Math.floor(((this.env.clock.now() - this.copyStarted) / 1000) * COPY_RATE) + 6;
    return sorted.slice(0, n);
  }

  private complete(): boolean {
    return this.copied().length >= this.facts.length;
  }

  private sync(): McpCatalogSync {
    const copied = this.copied();
    const complete = copied.length >= this.facts.length;
    return {
      servers: copied.length,
      complete,
      running: this.running || !complete,
      syncedAt: complete && this.knob !== "copying" ? this.syncedAt : undefined,
      error: this.error,
      at: complete ? undefined : copied.at(-1)?.entry.server.name,
    };
  }

  private update(): void {
    if (this.running) return;
    this.running = true;
    this.env.clock.after(UPDATE_MS, () => {
      this.running = false;
      if (this.knob !== "offline") {
        this.syncedAt = this.env.clock.now();
        this.error = undefined;
      }
      for (const w of [...this.waiters]) w();
    });
  }

  call(p: Record<string, unknown>): McpCatalog | Promise<McpCatalog> {
    if (this.knob === "old") throw apiError("unknown_method", "Unknown method mcp.catalog");
    if (p.refresh === true) this.update();
    const wait = typeof p.waitMs === "number" ? Math.min(Math.max(0, p.waitMs), MAX_WAIT_MS) : 0;
    const busy = this.running || !this.complete();
    if (!busy || wait === 0) return this.answer(p);
    // Executor form: the app's TS lib (ES2023) predates `Promise.withResolvers`.
    return new Promise<McpCatalog>((resolve) => {
      let cancel: () => void = () => {};
      const wake = () => {
        this.waiters.delete(wake);
        cancel();
        resolve(this.answer(p));
      };
      this.waiters.add(wake);
      cancel = this.env.clock.after(wait, wake);
    });
  }

  private answer(p: Record<string, unknown>): McpCatalog {
    const q = words(typeof p.query === "string" ? p.query : "").slice(0, 8);
    const kind = p.kind as McpCatalogKind | undefined;
    const sort = (p.sort as McpCatalogSort | undefined) ?? "relevance";
    const limit = Math.min(Math.max(1, typeof p.limit === "number" ? p.limit : PAGE), MAX_PAGE);
    const offset = typeof p.cursor === "string" && /^\d+$/.test(p.cursor) ? Number(p.cursor) : 0;
    const copied = this.copied();
    // The registry's own search (by name) while the copy isn't whole.
    const term = q.filter((w) => w.length >= 3).sort((a, b) => b.length - a.length)[0];
    const live = !this.complete() && !!term;
    const pool = live ? [...copied, ...this.facts.filter((f) => !copied.includes(f) && f.entry.server.name.toLowerCase().includes(term as string))] : copied;
    const matches = pool.filter((f) => q.every((w) => f.all.some((x) => x.startsWith(w))));
    const runnable = (f: Facts) => f.remote || f.runners.some((r) => this.env.runtimes.includes(r));
    const kept = matches.filter((f) => !f.builtin);
    const shown = kept.filter(
      (f) =>
        (kind !== "remote" || f.remote) &&
        (kind !== "local" || f.local) &&
        (p.noKey !== true || f.noKey) &&
        (p.verifiedDomain !== true || f.domain) &&
        (p.runnable !== true || runnable(f)),
    );
    const updated = (f: Facts) => f.entry.updatedAt ?? 0;
    const order =
      sort === "recent"
        ? (a: Facts, b: Facts) => updated(b) - updated(a)
        : sort === "name"
          ? (a: Facts, b: Facts) => a.sortkey.localeCompare(b.sortkey)
          : q.length
            ? (a: Facts, b: Facts) => rank(b, q) - rank(a, q) || updated(b) - updated(a)
            : (a: Facts, b: Facts) => b.score - a.score || updated(b) - updated(a);
    const sorted = [...shown].sort(order);
    const items = sorted.slice(offset, offset + limit).map((f) => structuredClone(f.entry));
    const end = offset + items.length;
    return {
      registryUrl: REGISTRY,
      items,
      total: shown.length,
      nextCursor: items.length === limit && end < shown.length ? String(end) : undefined,
      counts: {
        all: kept.length,
        remote: kept.filter((f) => f.remote).length,
        local: kept.filter((f) => f.local).length,
        noKey: kept.filter((f) => f.noKey).length,
        verifiedDomain: kept.filter((f) => f.domain).length,
        runnable: kept.filter(runnable).length,
      },
      leftOut: matches.length - kept.length,
      sync: this.sync(),
      runtimes: [...this.env.runtimes],
      live,
    };
  }
}
