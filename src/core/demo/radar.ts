import type { ChangedFile, Column, RadarFile, RadarHit, RadarIgnored, RadarIndex, RadarInfo, RadarKind, RadarPair, RadarRef, RadarUpstream, RadarWorktree } from "../gen";
import { makePatch } from "./codegen";

/*
 * The demo's collision radar (tf-hostd's `radar/`, §3.44): forge reads the worktrees of its running,
 * waiting and Review agents every two seconds from what their sims changed (their diffs as `git.diff`
 * answers them, so the popover's hunks are the ones the ranges come from), pairs those of one
 * repository whose files meet (push and reconnect change the same lines of tf-client's lib.rs; pool
 * and limits meet in the router once pool edits it), and says that main moved under push. studio-pc
 * plays a tf-hostd before 0.10.0: no radar.
 */

/** One agent of the demo host, as the radar reads it. */
export interface DemoRadarAgent {
  id: string;
  column: Column;
  archived: boolean;
  chat: boolean;
  stateSince: number;
  /** Its worktree's folder and repository; absent outside a repository. */
  path?: string;
  remote?: string;
  /** Committed and uncommitted changes against main (`AgentSim.branchFiles`). */
  files: ChangedFile[];
}

export interface DemoRadarDeps {
  now: () => number;
  hostname: () => string;
  agents: () => DemoRadarAgent[];
  publish: (radar: RadarInfo) => void;
}

const DEFAULTS = ["*.lock", "*.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "go.sum", "*.min.js", "*.min.css", "*.map", "*.generated.*", "*.pb.go", "*_pb2.py", "*.g.dart", "generated/", "__generated__/", "gen/"];
const HITS = 20;
const IGNORE_FOR_MS = 30 * 86_400_000;

/** teleflock's main moved under the Android push work: these commits on origin/main change these files (those it changes too show). */
const MAIN_MOVED = { agentId: "push", base: "origin/main", commits: 4, files: ["crates/tf-client/src/lib.rs", "android/app/build.gradle.kts", "Cargo.toml"] };

type Range = [number, number];

/** A gitignore-style pattern as a regular expression (tf-hostd's `radar/ignore.rs`, the parts the demo needs). */
function patternRe(p: string): { re: RegExp; keep: boolean } | null {
  let s = p.trim();
  if (!s || s.startsWith("#")) return null;
  const keep = s.startsWith("!");
  if (keep) s = s.slice(1);
  const folder = s.endsWith("/");
  s = s.replace(/\/+$/, "");
  const anchored = s.includes("/");
  s = s.replace(/^\/+/, "");
  const body = s
    .split("/")
    .map((seg) => (seg === "**" ? "\u0000" : seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")))
    .join("/")
    .replace(/^\u0000\//, "(?:.*/)?")
    .replace(/\/\u0000\//g, "/(?:.*/)?")
    .replace(/\/\u0000$/, "/.*")
    .replace(/\u0000/g, ".*");
  return { re: new RegExp(`${anchored ? "^" : "(?:^|/)"}${body}${folder ? "/.*$" : "(?:/.*)?$"}`), keep };
}

function ignoredBy(rules: { re: RegExp; keep: boolean }[], path: string): boolean {
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i] as { re: RegExp; keep: boolean };
    if (r.re.test(path)) return !r.keep;
  }
  return false;
}

/** The changed ranges of a unified patch's hunks in the base's lines, one per run of changes between context lines. */
export function patchRuns(patch: string): Range[] {
  const out: Range[] = [];
  let old = 0;
  let at = 0;
  let first: number | null = null;
  let last: number | null = null;
  let run = false;
  const close = () => {
    if (run) out.push(first !== null && last !== null ? [first, last + 1] : [at, at]);
    run = false;
    first = null;
    last = null;
  };
  for (const line of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (h) {
      close();
      old = Number(h[1]);
      at = h[2] === "0" ? old + 1 : old;
      continue;
    }
    if (old === 0 && !line.startsWith("@@")) continue;
    if (line.startsWith(" ")) {
      close();
      at = old + 1;
      old++;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      run = true;
      first ??= old;
      last = old;
      at = old + 1;
      old++;
    } else if (line.startsWith("+") && !line.startsWith("+++")) run = true;
  }
  close();
  return out;
}

function radarFile(f: ChangedFile): RadarFile {
  if (f.status === "added" || f.status === "untracked") return { path: f.path, added: true };
  const patch = makePatch(f.path, f.added, f.removed, f.status, f.oldPath);
  // a binary file (Review's media): it counts whole
  const whole = !patch.includes("\n@@ ");
  return { path: f.path, ...(f.oldPath ? { from: f.oldPath } : {}), ...(whole ? {} : { hunks: patchRuns(patch) }) };
}

function linesMeet(a: Range[] | undefined, b: Range[] | undefined): boolean {
  if (a?.length === 0 || b?.length === 0) return false;
  if (!a || !b) return true;
  return a.some((x) => b.some((y) => x[0] <= y[1] && y[0] <= x[1]));
}

function overlap(a: RadarFile[], b: RadarFile[]): { kind: RadarKind; files: RadarHit[]; more: number } | null {
  const theirs = new Map(b.map((f) => [f.from ?? f.path, f]));
  const hits = a.flatMap((f) => {
    const o = theirs.get(f.from ?? f.path);
    return o ? [{ path: f.from ?? f.path, lines: linesMeet(f.hunks, o.hunks) }] : [];
  });
  if (!hits.length) return null;
  hits.sort((x, y) => Number(y.lines) - Number(x.lines) || x.path.localeCompare(y.path));
  return { kind: hits.some((h) => h.lines) ? "lines" : "files", files: hits.slice(0, HITS), more: Math.max(0, hits.length - HITS) };
}

const stronger = (kind: RadarKind, than: RadarKind) => kind === "lines" && than === "files";

function ordered(a: RadarRef, b: RadarRef): [RadarRef, RadarRef] {
  return `${a.host}\u0000${a.path}` <= `${b.host}\u0000${b.path}` ? [a, b] : [b, a];
}

export class DemoRadar {
  private ignore: string[] | null = null;
  private ignored: RadarIgnored[] = [];
  private rev = 1;
  private sig = "";
  private index: RadarIndex = { rev: 0, worktrees: [] };
  private current: RadarInfo;

  constructor(private readonly deps: DemoRadarDeps) {
    this.current = this.build();
  }

  info(): RadarInfo {
    return this.current;
  }

  /** The two-second look: publishes when what the radar is made of changed. */
  tick(): void {
    const next = this.build();
    if (JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    this.deps.publish(next);
  }

  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "radar.get":
        return this.index;
      case "radar.ignore": {
        const [a, b] = ordered(p.a as RadarRef, p.b as RadarRef);
        this.ignored = this.ignored.filter((x) => !(x.a.host === a.host && x.a.path === a.path && x.b.host === b.host && x.b.path === b.path));
        if (p.ignore !== false) this.ignored.unshift({ a, b, kind: p.kind as RadarKind, at: this.deps.now() });
        this.tick();
        return {};
      }
      case "radar.settings": {
        if (p.defaultIgnore === true) this.ignore = null;
        else if (Array.isArray(p.ignore)) this.ignore = (p.ignore as unknown[]).map(String).map((s) => s.trim()).filter(Boolean);
        if (p.clearIgnored === true) this.ignored = [];
        this.tick();
        return {};
      }
      default:
        throw new Error(`unknown method \`${method}\``);
    }
  }

  private build(): RadarInfo {
    const now = this.deps.now();
    const host = this.deps.hostname();
    const list = this.ignore ?? DEFAULTS;
    const rules = list.flatMap((p) => patternRe(p) ?? []);
    const trees = new Map<string, { remote?: string; agents: DemoRadarAgent[] }>();
    for (const a of this.deps.agents()) {
      if (a.archived || a.chat || !a.path || (a.column !== "running" && a.column !== "needs" && a.column !== "review")) continue;
      const t = trees.get(a.path) ?? { remote: a.remote, agents: [] };
      t.agents.push(a);
      trees.set(a.path, t);
    }
    const worktrees: RadarWorktree[] = [...trees.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .flatMap(([path, t]) => {
        const files = new Map<string, RadarFile>();
        for (const a of t.agents) for (const f of a.files) if (!f.path.startsWith("local://") && !ignoredBy(rules, f.path)) files.set(f.path, radarFile(f));
        if (files.size === 0) return [];
        const agents = [...t.agents].sort((x, y) => Number(x.column === "review") - Number(y.column === "review") || y.stateSince - x.stateSince).map((a) => a.id);
        return [{ path, agents, ...(t.remote ? { remote: t.remote } : {}), base: "8d2f1a9c", files: [...files.values()].sort((x, y) => x.path.localeCompare(y.path)), more: 0, at: now }];
      });
    const sig = JSON.stringify(worktrees.map((w) => ({ ...w, at: 0 })));
    if (sig !== this.sig) {
      this.sig = sig;
      this.rev += 1;
    }
    this.index = { rev: this.rev, worktrees };
    const ignored = this.ignored.filter((x) => now - x.at < IGNORE_FOR_MS);
    const pairs: RadarPair[] = [];
    worktrees.forEach((a, i) => {
      for (const b of worktrees.slice(i + 1)) {
        if (!a.remote || a.remote !== b.remote) continue;
        const o = overlap(a.files, b.files);
        if (!o) continue;
        const [ra, rb] = ordered({ host, path: a.path }, { host, path: b.path });
        if (ignored.some((x) => x.a.path === ra.path && x.b.path === rb.path && x.a.host === ra.host && x.b.host === rb.host && !stronger(o.kind, x.kind))) continue;
        pairs.push({ a: { path: a.path, agents: a.agents }, b: { path: b.path, agents: b.agents }, kind: o.kind, files: o.files, more: o.more });
      }
    });
    const upstream: RadarUpstream[] = worktrees.flatMap((w) => {
      if (!w.agents.includes(MAIN_MOVED.agentId)) return [];
      const files = MAIN_MOVED.files.filter((p) => w.files.some((f) => f.path === p));
      return files.length ? [{ path: w.path, agents: w.agents, base: MAIN_MOVED.base, commits: MAIN_MOVED.commits, files, more: 0 }] : [];
    });
    const remotes = [...new Set(worktrees.flatMap((w) => w.remote ?? []))].sort();
    return { rev: this.rev, pairs, upstream, remotes, ignore: [...list], ignoreDefault: this.ignore === null, ignored };
  }
}
