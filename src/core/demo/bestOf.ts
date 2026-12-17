import { apiError } from "../errors";
import type { Agent, AgentSpec, BestOf, BestOfList, BestOfParams, BestOfVariant, NotifyKind, WorktreeCreated } from "../gen";
import { checkPolicy } from "./autoAnswer";
import type { DemoClock } from "./clock";
import { HOME, repoForPath } from "./data";
import { agentOmpOf } from "./roleModels";

/** What the simulated best-of watcher needs from its demo host. */
export interface BestOfHostEnv {
  /** false: the host's tf-hostd predates best of (every method answers `unknown_method`). */
  supported: boolean;
  clock: DemoClock;
  /** The board's agents now. */
  agents(): Agent[];
  folderExists(path: string): boolean;
  /** The host's own method dispatch (`worktree.create`). */
  call(method: string, params: Record<string, unknown>): unknown;
  notify(agentId: string, kind: NotifyKind, title: string, body: string): void;
}

/** hostd checks waiting best-ofs this often. */
export const BEST_OF_WATCH_MS = 5000;
/** How long the judge takes to start once every variant is done (cancelling meanwhile is `busy`). */
export const JUDGE_START_MS = 1200;
/** A variant never seen working counts as done after this long (its agent never started a turn). */
const NEVER_WORKED_MS = 10 * 60_000;
/** Checks in a row a variant's agent is gone before it counts as done. */
const GONE_CHECKS = 2;
/** Checks in a row that must find every variant done before the judge starts. */
const READY_CHECKS = 2;
/** Judge starts tried before a best of fails (a retryable failure waits for the next). */
const JUDGE_ATTEMPTS = 5;
/** Ended best-ofs kept, newest first (waiting ones always stay). */
const ENDED_CAP = 50;
/** Attempts at a free judge branch (`fanout/<slug>/best`, `-2`, …). */
const BRANCH_ATTEMPTS = 5;
const SLUG_MAX = 64;
/** Longest judge name seed `<slug>-best`, so herdr's 32 hold a `-N` suffix. */
const NAME_SEED = 28;

/** What the watcher knows of one variant's agent. */
interface Track {
  worked: boolean;
  gone: number;
}

/** What hostd's watcher keeps of a waiting best of beside the `BestOf`. */
interface Watch {
  tracks: Track[];
  /** Checks in a row that found every variant done. */
  ready: number;
  /** Judge starts that failed. */
  failures: number;
}

/** How the board shows a variant's agent (tf-hostd's `Seen`); `worked`: idle after it completed a turn. */
type Seen = "gone" | "working" | "blocked" | "finished" | "idle" | "worked";

/** tf-hostd's `seen`: how the board shows a variant's agent (absent: gone). */
function look(a: Agent | undefined): Seen {
  if (!a) return "gone";
  if (a.parked) {
    // Mark done, or an ended card dismissed to Done; an omp that ended mid-turn comes back where it stopped.
    if (!a.parked.ended) return "finished";
    if (a.parked.ended.turn !== "idle") return "blocked";
  }
  if (a.state === "working" || a.column === "running") return "working";
  if (a.state === "blocked" || a.column === "needs" || a.autoResume?.root) return "blocked";
  if (a.archived) return "finished";
  return a.turns > 0 ? "worked" : "idle";
}

/** tf-hostd's `step`: whether a variant is done on this check. */
function step(t: Track, seen: Seen, waited: number): boolean {
  if (seen === "gone") {
    t.gone = Math.min(t.gone + 1, GONE_CHECKS);
    return t.gone >= GONE_CHECKS;
  }
  t.gone = 0;
  if (seen === "working") t.worked = true;
  if (seen === "working" || seen === "blocked") return false;
  if (seen === "finished") return true;
  t.worked ||= seen === "worked";
  return t.worked || waited >= NEVER_WORKED_MS;
}

/** tf-hostd's `check_launch_model`: `provider/id`, or one of omp's model roles as `@<role>`; its words otherwise. */
function checkLaunchModel(model: string): void {
  if (model.startsWith("@") ? /^@[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(model) : /^[^\s/]+\/\S+$/.test(model)) return;
  throw apiError("invalid_params", `model must be \`provider/id\`${model.startsWith("@") ? " or `@<role>`" : ""}, got \`${model}\``);
}

/** tf-hostd's `valid_slug`: a fan-out name a branch (`fanout/<slug>/…`) can carry. */
function validSlug(s: string): boolean {
  return s.length > 0 && s.length <= SLUG_MAX && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.includes("..") && !s.endsWith(".") && !s.endsWith(".lock");
}

/** tf-hostd's `validate`, messages included. */
function validate(p: BestOfParams): void {
  const bad = (m: string) => apiError("invalid_params", m);
  const slug = typeof p.slug === "string" ? p.slug : "";
  if (!validSlug(slug)) throw bad(`\`${slug}\` is no fan-out name for a branch: letters, digits, \`.\`, \`_\` and \`-\`, at most ${SLUG_MAX}`);
  if (!(p.task ?? "").trim()) throw bad("task is empty");
  const variants = Array.isArray(p.variants) ? p.variants : [];
  if (variants.length < 2) throw bad("the best of needs at least two variants");
  const keys = new Set<string>();
  for (const v of variants) {
    if (!(v.key ?? "").trim()) throw bad("a variant has no key");
    if (keys.has(v.key)) throw bad(`variant \`${v.key}\` is listed twice`);
    keys.add(v.key);
    if (!(v.branch ?? "").trim()) throw bad(`variant \`${v.key}\` has no branch`);
    if (!(v.path ?? "").trim()) throw bad(`variant \`${v.key}\` has no folder`);
  }
  // The judge's own settings, as a launch checks them.
  const judge = p.judge ?? { kind: "omp", plan: false };
  try {
    if (judge.model !== undefined) checkLaunchModel(judge.model);
    agentOmpOf(judge);
    if (judge.autoAnswer) checkPolicy(judge.autoAnswer);
  } catch (e) {
    const err = e as { message?: string };
    throw bad(`judge: ${err.message ?? String(e)}`);
  }
}

/**
 * tf-hostd's judge name (`bestof::judge_seed`, then `derive_handle`): the slug lowercased, runs of other characters
 * than letters, digits and `_` as `-`, `a-` before a slug that starts with no letter, cut at a word boundary so
 * `-best` fits; the first one no agent has (`-2`, … after it).
 */
function judgeName(slug: string, taken: ReadonlySet<string>): string {
  let name = slug
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(name)) name = `a-${name}`;
  const max = NAME_SEED - "-best".length;
  if (name.length > max) name = name.slice(0, max + 1).replace(/-?[^-]*$/, "") || name.slice(0, max).replace(/-+$/, "");
  const base = `${name}-best`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * tf-hostd's best of a fan-out for the demo (`fanout.bestOf`, hosts ≥ 0.10.0, `bestof.rs`): a registered
 * best of waits until every variant's agent is done (gone from the board on two checks in a row, or
 * neither working nor blocked after it was seen working) on two checks in a row, then makes
 * `fanout/<slug>/best` from the variants' base through the host's own `worktree.create` and starts the
 * judge agent there. Variants registered later join it while it waits.
 */
export class DemoBestOf {
  private items: BestOf[] = [];
  private readonly watches = new Map<string, Watch>();
  /** Each waiting best of's judge spec and trust (not part of `BestOf`). */
  private readonly judges = new Map<string, { spec: AgentSpec; trust: boolean }>();
  /** Best-ofs whose judge is starting now. */
  private readonly starting = new Set<string>();
  private nextId = 1;
  private stopWatch: (() => void) | null = null;

  constructor(private readonly env: BestOfHostEnv) {}

  call(method: string, p: Record<string, unknown>): unknown {
    if (!this.env.supported) throw apiError("unknown_method", `unknown method \`${method}\``);
    switch (method) {
      case "fanout.bestOf":
        return this.register(p as unknown as BestOfParams);
      case "fanout.bestOfList":
        return { items: this.items.map((b) => structuredClone(b)) } satisfies BestOfList;
      case "fanout.bestOfCancel":
        return this.cancel(typeof p.id === "string" ? p.id : "");
      default:
        throw apiError("unknown_method", `${method} is not a fan-out method`);
    }
  }

  /** The host went away: the watcher stops. */
  dispose(): void {
    this.stopWatch?.();
    this.stopWatch = null;
  }

  private register(p: BestOfParams): BestOf {
    validate(p);
    const cwd = this.repoFolder(p.cwd ?? "");
    // As hostd's `known`: a waiting or started best of of the same folder and fan-out whose variants (key, branch and
    // agent) hold these answers (a retry); one whose variants these hold and more takes them in while it waits. Other
    // agents on the same branches are another run, and a failed or cancelled one doesn't count: those register anew.
    const run = (v: BestOfVariant) => `${v.key}\n${v.branch}\n${v.agentId ?? ""}`;
    const wanted = new Set(p.variants.map(run));
    for (const x of this.items) {
      if ((x.status !== "waiting" && x.status !== "started") || x.cwd !== cwd || x.slug !== p.slug) continue;
      const have = new Set(x.variants.map(run));
      if ([...wanted].every((r) => have.has(r))) return structuredClone(x);
      if (![...have].every((r) => wanted.has(r))) continue;
      if (x.status !== "waiting") return structuredClone(x);
      if (this.starting.has(x.id)) throw apiError("busy", "its judge is starting now", { retryable: true });
      const watch = this.watches.get(x.id);
      for (const v of p.variants) {
        if (have.has(run(v))) continue;
        x.variants.push({ ...v });
        watch?.tracks.push({ worked: false, gone: 0 });
      }
      if (watch) watch.ready = 0;
      return structuredClone(x);
    }
    const base = p.base?.trim();
    const b: BestOf = {
      id: `bo-${this.nextId++}`,
      cwd,
      slug: p.slug,
      task: p.task,
      ...(base ? { base } : {}),
      variants: p.variants.map((v): BestOfVariant => ({ ...v })),
      status: "waiting",
      done: 0,
      createdAt: this.env.clock.now(),
    };
    this.items = [b, ...this.items];
    this.prune();
    this.watches.set(b.id, { tracks: b.variants.map(() => ({ worked: false, gone: 0 })), ready: 0, failures: 0 });
    // hostd's judge: the app's model, thinking, plan, roles and decide for me; kind, name and prompt are its own.
    this.judges.set(b.id, { spec: { ...p.judge, kind: "omp", name: undefined, prompt: undefined, command: undefined, images: undefined }, trust: !!p.trust });
    this.watch();
    return structuredClone(b);
  }

  /** hostd's `repo_folder`: an existing folder inside a git repository. */
  private repoFolder(raw: string): string {
    const t = raw.trim();
    const dir = t === "~" ? HOME : t.startsWith("~/") ? `${HOME}/${t.slice(2)}` : t;
    if (!this.env.folderExists(dir)) throw apiError("not_found", `${dir} does not exist`);
    if (!repoForPath(dir)) throw apiError("not_git_repo", `fatal: not a git repository (or any of the parent directories): .git`, { hint: "Pick a folder inside a git repository." });
    return dir;
  }

  /** hostd's `cancel`: a waiting best of is cancelled, one that ended is answered as it is, one whose judge is starting is `busy`. */
  private cancel(id: string): BestOf {
    const b = this.items.find((x) => x.id === id);
    if (!b) throw apiError("not_found", `best-of ${id} does not exist`);
    if (b.status !== "waiting") return structuredClone(b);
    if (this.starting.has(id)) throw apiError("busy", "its judge is starting now", { retryable: true });
    b.status = "cancelled";
    b.endedAt = this.env.clock.now();
    this.forget(b.id);
    this.prune();
    return structuredClone(b);
  }

  /** Keeps the newest ended best-ofs (waiting ones always stay). */
  private prune(): void {
    let ended = 0;
    this.items = this.items.filter((b) => b.status === "waiting" || ++ended <= ENDED_CAP);
  }

  private forget(id: string): void {
    this.watches.delete(id);
    this.judges.delete(id);
    if (!this.items.some((x) => x.status === "waiting" && !this.starting.has(x.id))) {
      this.stopWatch?.();
      this.stopWatch = null;
    }
  }

  private watch(): void {
    this.stopWatch ??= this.env.clock.every(BEST_OF_WATCH_MS, () => this.check());
  }

  /** One watcher pass: counts the variants done; a best of whose variants all were on two passes in a row starts its judge. */
  private check(): void {
    const agents = this.env.agents();
    const now = this.env.clock.now();
    for (const b of this.items) {
      const watch = this.watches.get(b.id);
      if (b.status !== "waiting" || !watch || this.starting.has(b.id)) continue;
      b.done = b.variants.filter((v, i) => {
        const t = (watch.tracks[i] ??= { worked: false, gone: 0 });
        return step(t, look(agents.find((x) => (v.agentId ? x.id === v.agentId : x.cwd === v.path))), now - b.createdAt);
      }).length;
      watch.ready = b.done < b.variants.length ? 0 : watch.ready + 1;
      if (watch.ready < READY_CHECKS) continue;
      // Starts in the background, as hostd's `launch`: cancelling meanwhile is refused.
      this.starting.add(b.id);
      this.env.clock.after(JUDGE_START_MS, () => this.startJudge(b));
    }
  }

  private startJudge(b: BestOf): void {
    const judge = this.judges.get(b.id);
    const watch = this.watches.get(b.id);
    try {
      const made = this.makeWorktree(b, judge);
      Object.assign(b, { status: "started", branch: made.branch, path: made.path, workspaceId: made.workspaceId, agentId: made.agent?.agentId });
    } catch (e) {
      const err = e as { message?: string; hint?: string; retryable?: boolean };
      const failures = (watch?.failures ?? 0) + 1;
      // One that can pass (a busy shell, herdr away) is tried again once every variant is found done again.
      if (watch && err.retryable && failures < JUDGE_ATTEMPTS) {
        Object.assign(watch, { failures, ready: 0 });
        this.starting.delete(b.id);
        return;
      }
      b.status = "failed";
      b.error = `${err.hint ? `${err.message} (${err.hint})` : (err.message ?? String(e))}${failures > 1 ? ` (tried ${failures} times)` : ""}`;
    }
    b.endedAt = this.env.clock.now();
    this.starting.delete(b.id);
    this.forget(b.id);
    this.prune();
    if (b.status === "started") {
      const name = this.env.agents().find((a) => a.id === b.agentId)?.name ?? b.agentId ?? "";
      const task = b.task.length > 120 ? `${b.task.slice(0, 119)}…` : b.task;
      this.env.notify(b.agentId ?? "", "info", `Best of ${b.slug} started ${name}`, `${b.branch} · ${b.variants.length} variants · ${task}`);
    } else this.env.notify("", "info", `Best of ${b.slug} failed`, b.error ?? "");
  }

  /** `fanout/<slug>/best` (`-2`, … when taken) from the variants' base, the judge in it. */
  private makeWorktree(b: BestOf, judge: { spec: AgentSpec; trust: boolean } | undefined): WorktreeCreated {
    const taken = new Set(this.env.agents().map((a) => a.name));
    const agent: AgentSpec = { ...(judge?.spec ?? { kind: "omp", plan: false }), name: judgeName(b.slug, taken), prompt: judgePrompt(b) };
    for (let n = 1; ; n++) {
      const branch = `fanout/${b.slug}/best${n === 1 ? "" : `-${n}`}`;
      try {
        return this.env.call("worktree.create", { cwd: b.cwd, branch, ...(b.base ? { base: b.base } : {}), label: `${b.slug}-best`, existing: false, trust: judge?.trust ?? false, agent }) as WorktreeCreated;
      } catch (e) {
        if (n >= BRANCH_ATTEMPTS || !/already (exists|used)/.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    }
  }
}

/** The judge's first prompt: the task, the variants, the base, and how to judge and take the best. */
export function judgePrompt(b: Pick<BestOf, "task" | "variants" | "base">): string {
  const list = b.variants.map((v) => `- ${v.key}: branch ${v.branch}, folder ${v.path}${v.model ? `, model ${v.model}` : ""}`).join("\n");
  return [
    `Several agents worked on the same task, each in its own worktree. Pick the best result and bring it into this worktree.`,
    ``,
    `<task>\n${b.task}\n</task>`,
    ``,
    `Variants (all from ${b.base ? `\`${b.base}\`` : "the default base"}):`,
    list,
    ``,
    `For each variant, read its commits since the base AND the uncommitted and untracked changes in its folder. Do not change anything there.`,
    `Judge them against the task: correctness, completeness, tests, code quality, and staying within scope.`,
    `Bring the winning variant's whole change into this worktree. Take a small fix from another variant only when it clearly fixes a flaw of the winner.`,
    `Run the checks the repository has, commit, and finish with your verdict: the ranking, why, and what you took from the others.`,
  ].join("\n");
}
