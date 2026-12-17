import { apiError } from "../errors";
import type {
  Agent,
  AutomationList,
  AutomationWorktreeKind,
  CleanupAgent,
  CleanupDiscard,
  CleanupExpect,
  CleanupOwner,
  CleanupOwnerRef,
  CleanupPlan,
  CleanupPlanned,
  CleanupPruneFolderResult,
  CleanupPruneKept,
  CleanupPruneLeftover,
  CleanupPrunePlan,
  CleanupPrunePlanned,
  CleanupPruneResult,
  CleanupPruneRun,
  CleanupPruneStatus,
  CleanupPruneTarget,
  CleanupPruned,
  CleanupRebuildFolder,
  CleanupRebuildable,
  CleanupReport,
  CleanupRepo,
  CleanupScanKind,
  CleanupScanStats,
  CleanupStorage,
  CleanupWorktree,
  GcCategory,
  GcRun,
  HostState,
  PrStatusResult,
  PruneState,
  WorktreeList,
} from "../gen";
import type { DemoClock } from "./clock";
import { HOME, REPOS, WORKTREES, prUrlOf, repoForge, repoForPath } from "./data";

/**
 * Demo knobs for the prune dialog's states: `?demo&prune=restart` (forge's tf-hostd restarts midway through the first
 * prune: its link drops for a moment, the run is gone and the folder being deleted is left set aside) and
 * `?demo&prune=fail` (the first preview fails, so Retry has something to do).
 */
export type DemoPruneKnob = "restart" | "fail" | null;

function readPruneKnob(): DemoPruneKnob {
  try {
    const v = typeof location !== "undefined" ? new URLSearchParams(location.search).get("prune") : null;
    return v === "restart" || v === "fail" ? v : null;
  } catch {
    return null;
  }
}

/** What the simulated Cleanup page backend (`cleanup.*`) needs from its demo host. */
export interface CleanupHostEnv {
  /** false: the host's tf-hostd predates the Cleanup page (every method answers `unknown_method`). */
  supported: boolean;
  clock: DemoClock;
  /** The board now (workspaces and agents, parked ones included). */
  state(): HostState;
  /** The host's own methods (`worktree.list`, `gh.prStatus`, `worktree.remove`, `agent.stop`). */
  call(method: string, params: Record<string, unknown>): unknown;
  /** A prune freed this much on the host's disk (`HostHealth.diskFree`). */
  freed?(bytes: number): void;
  /** tf-hostd restarted (`?demo&prune=restart`): the host's link drops and comes back. */
  restarted?(): void;
  /** Demo knob (`?demo&prune=…`); read from the page URL when absent. */
  prune?: DemoPruneKnob;
}

const DAY = 86_400_000;
const MB = 1024 * 1024;
const SCAN_MS = 1800;
const CHECK_MS = 2500;
const APPLY_MS = 1500;
const WAIT_MAX_MS = 20_000;
const MIN = 60_000;
/** How often the host scans by itself (`CleanupBackground.everyMs`), as hostd. */
const EVERY_MS = 30 * MIN;
/** A background pass: short, since nothing changed since the last scan. */
const BACKGROUND_MS = 1200;
/** The host starts with the report of a background pass that ended this long ago. */
const SEEDED_AGO = 12 * MIN;
/** A removal brings the next background pass this close (hostd: a minute or two after a change). */
const CHANGE_MS = 90_000;
/** Without `latest` (apps before 0.9.6) a report over this old starts a scan, as before. */
const OLD_RULE_MS = MIN;

/** A pull request of a seeded worktree. */
interface SeedPr {
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  closedDaysAgo?: number;
}

/** A linked worktree only this module knows (no herdr workspace, no agent on the board in it). */
interface Extra {
  path: string;
  branch?: string;
  head: string;
  createdDaysAgo: number;
  activeDaysAgo: number;
  bytes: number;
  pr?: SeedPr;
  dirty?: number;
  /** Commits ahead of its upstream. */
  unpushed?: number;
  /** What git ignores in it (`cleanup.plan`); else the repository's usual ones. */
  ignored?: string[];
  missing?: boolean;
  locked?: string;
  orphan?: boolean;
  session?: string;
  /** The automation that made it (its id, its name then, why). */
  automation?: { id: string; name: string; kind: AutomationWorktreeKind };
  /** The main agent it belongs to: a card's id, or a `GONE` session. */
  owner?: string;
  /** That agent's subagents that worked in it. */
  subagents?: string[];
}

/** omp sessions whose worktrees outlived their card (`CleanupOwner.state` "gone"). */
const GONE: Record<string, { title: string; cwd: string; daysAgo: number }> = {
  wsv1: { title: "First try at WebSocket reconnect with jittered backoff", cwd: `${WORKTREES}/teleflock/ws-reconnect-v1`, daysAgo: 41 },
  burst: { title: "Rate limiter: allow short bursts", cwd: `${WORKTREES}/api-gateway/fix-rate-limit`, daysAgo: 6 },
  hero1: { title: "First hero section draft", cwd: `${WORKTREES}/marketing-site/hero-v1`, daysAgo: 71 },
  sweep: { title: "Security sweep across every service", cwd: `${HOME}/code/api-gateway`, daysAgo: 9 },
  nightly: { title: "Nightly dependency audit", cwd: `${HOME}/code/infra`, daysAgo: 24 },
  typos: { title: "Fix docs typos", cwd: `${WORKTREES}/herdr-web/docs-typos`, daysAgo: 9 },
};

function seedExtras(): Extra[] {
  const sub = (repo: string, name: string, x: Omit<Extra, "path" | "head" | "bytes">): Extra => ({ path: `${WORKTREES}/${repo}/${name}`, head: name.slice(0, 4).padEnd(7, "0"), bytes: sizeOf(name), ...x });
  return [
    { path: `${WORKTREES}/teleflock/ws-reconnect-v1`, branch: "feat/ws-reconnect-v1", head: "41c2aa0", createdDaysAgo: 58, activeDaysAgo: 41, bytes: 1940 * MB, session: "First try at WebSocket reconnect with jittered backoff", owner: "wsv1" },
    {
      path: `${WORKTREES}/api-gateway/fix-rate-limit`,
      branch: "fix/rate-limit-burst",
      head: "c09b7e2",
      createdDaysAgo: 19,
      activeDaysAgo: 6,
      bytes: 612 * MB,
      pr: { number: 77, title: "Allow bursts above the rate limit", state: "CLOSED", closedDaysAgo: 5 },
      dirty: 3,
      session: "Rate limiter: allow short bursts",
      owner: "burst",
    },
    { path: `${WORKTREES}/teleflock/try-yjs`, branch: "spike/try-yjs", head: "77ab10d", createdDaysAgo: 33, activeDaysAgo: 33, bytes: 0, missing: true },
    { path: `${WORKTREES}/marketing-site/hero-v1`, branch: "design/hero-v1", head: "e5f0019", createdDaysAgo: 96, activeDaysAgo: 71, bytes: 2380 * MB, locked: "on the external SSD", session: "First hero section draft", owner: "hero1" },
    { path: `${WORKTREES}/teleflock/bisect-flaky`, head: "0b9d3f4", createdDaysAgo: 26, activeDaysAgo: 25, bytes: 1210 * MB, orphan: true, session: "Bisect the flaky reconnect test", owner: "flaky", subagents: ["Bisect"] },
    {
      path: `${WORKTREES}/infra/automation-deps-audit-20261002-0300`,
      branch: "automation/nightly-dependency-audit-20261002-0300",
      head: "d1e2f3a",
      createdDaysAgo: 27,
      activeDaysAgo: 27,
      bytes: 228 * MB,
      pr: { number: 212, title: "Bump lockfile: 14 patched advisories", state: "MERGED", closedDaysAgo: 24 },
      automation: { id: "auto-1", name: "Nightly dependency audit", kind: "run" },
      session: "Nightly dependency audit",
      owner: "nightly",
    },
    // More of the nightly audit's run worktrees, its own worktree of the weekly triage (and a run worktree from before
    // it had one), and a run worktree of a deleted automation the ledger still names.
    sub("infra", "automation-nightly-dependency-audit-20261118-0300", {
      branch: "automation/nightly-dependency-audit-20261118-0300",
      createdDaysAgo: 11,
      activeDaysAgo: 10,
      pr: { number: 219, title: "Bump tokio to 1.48", state: "OPEN" },
      automation: { id: "auto-1", name: "Nightly dependency audit", kind: "run" },
    }),
    sub("infra", "automation-nightly-dependency-audit-20261121-0300", {
      branch: "automation/nightly-dependency-audit-20261121-0300",
      createdDaysAgo: 8,
      activeDaysAgo: 8,
      dirty: 2,
      automation: { id: "auto-1", name: "Nightly dependency audit", kind: "run" },
    }),
    sub("api-gateway", "automation-weekly-flaky-test-triage", {
      branch: "automation/weekly-flaky-test-triage",
      createdDaysAgo: 16,
      activeDaysAgo: 2,
      pr: { number: 97, title: "Stabilise the retry tests", state: "MERGED", closedDaysAgo: 3 },
      automation: { id: "auto-3", name: "Weekly flaky test triage", kind: "dedicated" },
    }),
    sub("api-gateway", "automation-weekly-flaky-test-triage-20261030-1400", {
      branch: "automation/weekly-flaky-test-triage-20261030-1400",
      createdDaysAgo: 30,
      activeDaysAgo: 29,
      automation: { id: "auto-3", name: "Weekly flaky test triage", kind: "run" },
    }),
    sub("teleflock", "automation-lockfile-refresh-20261021-0600", {
      branch: "automation/lockfile-refresh-20261021-0600",
      createdDaysAgo: 39,
      activeDaysAgo: 38,
      pr: { number: 1504, title: "Refresh bun.lock", state: "MERGED", closedDaysAgo: 36 },
      automation: { id: "auto-9", name: "Lockfile refresh", kind: "run" },
    }),
    {
      path: `${WORKTREES}/herdr-web/docs-typos`,
      branch: "docs/typos",
      head: "a7a7c01",
      createdDaysAgo: 12,
      activeDaysAgo: 9,
      bytes: 96 * MB,
      pr: { number: 31, title: "Fix typos in the getting-started guide", state: "MERGED", closedDaysAgo: 8 },
      session: "Fix docs typos",
      owner: "typos",
    },
    // An orchestrator whose card is gone: its subagents worked in worktrees of three repositories.
    sub("api-gateway", "sweep-authz", { branch: "sweep/authz", createdDaysAgo: 10, activeDaysAgo: 9, pr: { number: 88, title: "Check authorization on every admin route", state: "MERGED", closedDaysAgo: 3 }, owner: "sweep", subagents: ["SweepAuthz"] }),
    sub("teleflock", "sweep-csp", { branch: "sweep/csp", createdDaysAgo: 18, activeDaysAgo: 16, owner: "sweep", subagents: ["SweepCsp"] }),
    sub("infra", "sweep-secrets", { branch: "sweep/secrets", createdDaysAgo: 10, activeDaysAgo: 9, dirty: 2, pr: { number: 41, title: "Move secrets to the vault", state: "CLOSED", closedDaysAgo: 2 }, owner: "sweep", subagents: ["SweepSecrets", "SweepSecrets.Verify"] }),
    // Subagent worktrees of cards on the board.
    sub("api-gateway", "invoices-pdf", { branch: "invoices/pdf-renderer", createdDaysAgo: 5, activeDaysAgo: 4, pr: { number: 93, title: "Render invoices as PDF", state: "MERGED", closedDaysAgo: 1 }, owner: "invoices", subagents: ["PdfRenderer"] }),
    // kanban (working in its own worktree) left one of every state behind: its group's Delete all shows them all.
    sub("teleflock", "kanban-dnd", {
      branch: "kanban/drag-and-drop",
      createdDaysAgo: 3,
      activeDaysAgo: 1,
      dirty: 4,
      unpushed: 2,
      ignored: [".env.local", "node_modules/", "target/"],
      owner: "kanban",
      subagents: ["DragDrop"],
    }),
    { path: `${WORKTREES}/teleflock/kanban-bisect`, head: "5e1c0aa", createdDaysAgo: 4, activeDaysAgo: 3, bytes: 940 * MB, orphan: true, owner: "kanban", subagents: ["Bisect"] },
    sub("teleflock", "kanban-demo-video", { branch: "kanban/demo-video", createdDaysAgo: 6, activeDaysAgo: 5, locked: "recording the demo video", owner: "kanban", subagents: ["Recorder"] }),
    { path: `${WORKTREES}/teleflock/kanban-spike`, branch: "kanban/spike", head: "a11ce55", createdDaysAgo: 9, activeDaysAgo: 8, bytes: 0, missing: true, owner: "kanban", subagents: ["Spike"] },
    sub("api-gateway", "invoices-tax", { branch: "invoices/tax-rules", createdDaysAgo: 5, activeDaysAgo: 1, pr: { number: 94, title: "Tax rules per country", state: "OPEN" }, owner: "invoices", subagents: ["TaxRules"] }),
    sub("infra", "audit-iam", { branch: "audit/iam", createdDaysAgo: 30, activeDaysAgo: 22, owner: "audit", subagents: ["IamReview"] }),
    // omp-plugins is on GitLab: its worktree's merge request !19 was merged (glab answers for it).
    sub("omp-plugins", "jira-sync", { branch: "feat/jira-sync", createdDaysAgo: 13, activeDaysAgo: 5, pr: { number: 19, title: "Jira tool: sync issue states", state: "MERGED", closedDaysAgo: 4 } }),
  ];
}

/** A size that stays put for a path. */
function sizeOf(path: string): number {
  let h = 2166136261;
  for (const c of path) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return (80 + (h % 2300)) * MB;
}

function busy(a: Agent): boolean {
  return a.column === "running" || a.column === "needs" || a.state === "working" || a.state === "blocked";
}

interface Run {
  run: GcRun;
  endsAt: number;
  waiters: Set<() => void>;
}

/** A Cleanup scan: who started it (a page that waits takes a background pass over), and when. */
interface Scan {
  kind: CleanupScanKind;
  startedAt: number;
  /** Cancels its end (a Rescan stops any other scan). */
  cancel(): void;
}

/** What git ignores in a repository's worktrees, by repository (`cleanup.plan`), files first as hostd lists them. */
const IGNORED: Record<string, string[]> = {
  teleflock: [".env.local", "node_modules/", "target/"],
  "api-gateway": [".env", "bin/"],
  "marketing-site": [".env.local", ".next/", "node_modules/"],
  "herdr-web": ["dist/", "node_modules/"],
  infra: ["terraform.tfstate.backup", ".terraform/"],
};

/**
 * What a build or an install makes again in a repository's worktrees, as hostd finds them: each folder's share of the
 * worktree's size, and (bun's and pnpm's `node_modules`) the share linked from the package store, which a prune leaves.
 * api-gateway is Go: nothing of it has a rebuildable name.
 */
const REBUILD: Record<string, { path: string; rebuild?: string; share: number; linked?: number }[]> = {
  teleflock: [
    { path: "target", rebuild: "cargo build", share: 0.61 },
    { path: "node_modules", rebuild: "bun install", share: 0.05, linked: 0.14 },
  ],
  "marketing-site": [
    { path: ".next", rebuild: "next build", share: 0.24 },
    { path: "node_modules", rebuild: "pnpm install", share: 0.06, linked: 0.38 },
  ],
  "herdr-web": [
    { path: "node_modules", rebuild: "bun install", share: 0.07, linked: 0.41 },
    { path: "dist", rebuild: "bun run build", share: 0.06 },
  ],
  infra: [
    { path: "node_modules", rebuild: "bun install", share: 0.09, linked: 0.3 },
    { path: ".turbo", share: 0.12 },
  ],
  "omp-plugins": [{ path: "node_modules", rebuild: "bun install", share: 0.08, linked: 0.37 }],
};

/**
 * Folders with a rebuildable name and nothing beside them that says what makes them again (`noManifest`), by worktree:
 * the IAM audit's virtualenv, made by hand for a script. Rows don't count them; a plan lists them, and the preview leaves
 * them unticked.
 */
const HAND_MADE: Record<string, { path: string; share: number }[]> = {
  [`${WORKTREES}/infra/audit-iam`]: [{ path: ".venv", share: 0.16 }],
};

/** Folders with a rebuildable name a repository's prune leaves, and why (a plan says so). */
const KEPT: Record<string, CleanupPruneKept[]> = {
  "marketing-site": [{ path: "build", why: "git tracks files in it" }],
};

/** A prune folder deletes this fast in the demo (bytes per ms), taking at least / at most this long. */
const PRUNE_RATE = 4 * MB;
const PRUNE_MIN_MS = 160;
const PRUNE_MAX_MS = 900;

/** One folder of a demo prune: when it goes, or why it stays. */
interface PruneStep {
  path: string;
  /** What deleting it frees (what is left of it, for a leftover). */
  bytes: number;
  rebuild?: string;
  noManifest?: boolean;
  startAt: number;
  endAt: number;
  /** Left as it was, with why. */
  kept?: string;
  /** It was gone already. */
  gone?: boolean;
  /** Stopped while being deleted (Stop, or tf-hostd restarting): partly deleted, what is left set aside as `aside`. */
  stoppedAt?: number;
  aside?: string;
  /** A leftover this step removes (`cleanup.pruneLeftovers`), by its name. */
  leftover?: string;
  /** Its end was recorded (`pruned`): freed on the disk, named in the row. */
  went?: boolean;
}

interface DemoPrune {
  startedAt: number;
  endsAt: number;
  planned: number;
  /** Stopped (`cleanup.pruneCancel`) before it was through. */
  stopped?: boolean;
  /** It removes what earlier prunes left (`cleanup.pruneLeftovers`). */
  leftovers?: boolean;
  worktrees: { path: string; error?: CleanupPrunePlanned["error"]; steps: PruneStep[] }[];
  /** Cancels what is scheduled for it: each folder's end, its own end, a restart. */
  cancels: (() => void)[];
}

/** A folder a prune set aside and did not finish deleting, with what is left of it (hostd's ledger). */
interface Leftover {
  leftover: CleanupPruneLeftover;
  remaining: number;
}

/** What a step being deleted freed by `at`. */
function freedBy(s: PruneStep, at: number): number {
  return s.endAt > s.startAt ? Math.round(s.bytes * Math.min(1, Math.max(0, (at - s.startAt) / (s.endAt - s.startAt)))) : 0;
}

/** `CleanupRemoveParams.discard` as the app sent it. */
function discardFrom(raw: unknown): CleanupDiscard | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const d = raw as Record<string, unknown>;
  return {
    dirty: typeof d.dirty === "number" ? d.dirty : undefined,
    orphanCommits: d.orphanCommits === true,
    locked: d.locked === true,
    missing: d.missing === true,
    agents: Array.isArray(d.agents) ? d.agents.filter((a): a is string => typeof a === "string") : [],
  };
}

/** `CleanupRemoveParams.expect` as the app sent it. */
function expectFrom(raw: unknown): CleanupExpect | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const e = raw as Record<string, unknown>;
  return {
    head: typeof e.head === "string" ? e.head : undefined,
    branch: typeof e.branch === "string" ? e.branch : undefined,
    unpushed: typeof e.unpushed === "number" ? e.unpushed : undefined,
    agents: typeof e.agents === "number" ? e.agents : 0,
    workspaceId: typeof e.workspaceId === "string" ? e.workspaceId : undefined,
    automationInUse: typeof e.automationInUse === "boolean" ? e.automationInUse : undefined,
    repoRoot: typeof e.repoRoot === "string" ? e.repoRoot : undefined,
  };
}

/**
 * tf-hostd's Cleanup page for the demo, as a 0.9.6 host: forge's worktrees (its workspaces' linked
 * worktrees, the parked agents' merged ones, and a few that only git still knows: stale, gone, locked,
 * closed with changes, a detached HEAD with unsaved commits, an automation's merged one). It starts with the
 * report of a background pass 12 minutes ago and keeps it fresh by itself (a short pass every 30 min, and
 * 90 s after a removal), so a page asking with `latest` is answered at once; Rescan, a report older than
 * that, or an app without `latest` and a report over a minute old run a scan that fills sizes and pull
 * requests in ~2 s. `cleanup.remove` keeps hostd's checks (busy, locked, unsaved commits, dirty, `expect`,
 * `forget`); a group's Delete all (`cleanup.plan`, `cleanup.remove {discard}`) stops the agents in a worktree and
 * deletes it whatever its state, refusing what it was not confirmed on; and an `omp gc` check / apply covers blobs
 * and WAL (compression unsupported, as on Linux).
 * studio-pc plays a host whose tf-hostd predates the page.
 */
export class DemoCleanup {
  private extras = seedExtras();
  /** The scan running now. */
  private scan?: Scan;
  /** The last scan that ended: the report's `scannedAt` and `stats`. */
  private last: { kind: CleanupScanKind; startedAt: number; at: number };
  /** When the next background pass is due. */
  private nextAt = 0;
  private cancelNext: () => void = () => {};
  private scanWaiters = new Set<() => void>();
  private blobs = { count: 23, bytes: 184 * MB };
  private wal = { history: 6 * MB, models: Math.round(0.3 * MB) };
  private gc: { running?: Run; check?: GcRun; applied?: GcRun } = {};
  /** Worktree path → what its prunes deleted (still gone: nothing in the demo builds them again). */
  private prunedOf = new Map<string, CleanupPruned>();
  /** The prune run going, else the last one since tf-hostd (re)started. */
  private pruneRun?: DemoPrune;
  private pruneWaiters = new Set<() => void>();
  /** Folders prunes set aside and did not finish deleting (`CleanupPruneStatus.leftovers`): they outlive a restart. */
  private left: Leftover[] = [];
  private readonly knob: DemoPruneKnob;
  /** `?demo&prune=restart` restarts tf-hostd in the first prune only; `fail` fails the first preview only. */
  private knobUsed = false;

  constructor(private readonly env: CleanupHostEnv) {
    const at = this.now - SEEDED_AGO;
    this.last = { kind: "background", startedAt: at - BACKGROUND_MS, at };
    this.knob = env.prune === undefined ? readPruneKnob() : env.prune;
    if (env.supported) this.plan(at + EVERY_MS - BACKGROUND_MS);
  }

  call(method: string, p: Record<string, unknown>): unknown {
    if (!this.env.supported) throw apiError("unknown_method", `unknown method \`${method}\``);
    switch (method) {
      case "cleanup.worktrees":
        // `peek` (hosts ≥ 0.10.0): the report as it is, however old; no scan starts, a running one is left as it is.
        if (p.peek === true) return this.report();
        return this.worktrees(Boolean(p.refresh), typeof p.waitMs === "number" ? p.waitMs : 0, Boolean(p.latest));
      case "cleanup.remove": {
        const discard = discardFrom(p.discard);
        if (discard) return this.discard(String(p.path ?? ""), expectFrom(p.expect), discard);
        return this.remove(String(p.path ?? ""), Boolean(p.force), Boolean(p.trust), Boolean(p.forget), expectFrom(p.expect));
      }
      case "cleanup.plan":
        return this.planRemoval(Array.isArray(p.worktrees) ? (p.worktrees as { path?: unknown }[]).map((r) => String(r?.path ?? "")) : []);
      case "cleanup.prunePlan":
        return this.prunePlan(Array.isArray(p.worktrees) ? (p.worktrees as { path?: unknown }[]).map((r) => String(r?.path ?? "")) : []);
      case "cleanup.prune":
        return this.prune(Array.isArray(p.worktrees) ? (p.worktrees as CleanupPruneTarget[]) : [], typeof p.waitMs === "number" ? p.waitMs : 0);
      case "cleanup.pruneStatus":
        return this.pruneStatus(typeof p.waitMs === "number" ? p.waitMs : 0);
      case "cleanup.pruneCancel":
        return this.pruneCancel(typeof p.waitMs === "number" ? p.waitMs : 0);
      case "cleanup.pruneLeftovers":
        return this.pruneLeftovers(Array.isArray(p.names) ? p.names.filter((n): n is string => typeof n === "string") : [], typeof p.waitMs === "number" ? p.waitMs : 0);
      case "cleanup.storage":
        return this.storage(typeof p.waitMs === "number" ? p.waitMs : 0);
      case "cleanup.storageRun":
        return this.storageRun(Boolean(p.apply), Array.isArray(p.categories) ? p.categories.filter((c): c is GcCategory => c === "blobs" || c === "wal" || c === "compress") : []);
      default:
        throw apiError("unknown_method", `unknown method \`${method}\``);
    }
  }

  private get now(): number {
    return this.env.clock.now();
  }

  /** Resolves when `waiters` fire or after `wait` ms, whichever is first. */
  private waitFor<T>(waiters: Set<() => void>, wait: number, answer: () => T): Promise<T> {
    // Executor form: the app's TS lib (ES2023) predates `Promise.withResolvers`.
    return new Promise<T>((resolve) => {
      let cancel: () => void = () => {};
      const wake = () => {
        waiters.delete(wake);
        cancel();
        resolve(answer());
      };
      waiters.add(wake);
      cancel = this.env.clock.after(wait, wake);
    });
  }

  // ---------------------------------------------------------------- worktrees

  /** Schedules the next background pass (hostd: every `everyMs`, and soon after a change). */
  private plan(at: number): void {
    this.cancelNext();
    this.nextAt = at;
    // While a scan the page asked for runs, its end plans the next pass.
    this.cancelNext = this.env.clock.after(at - this.now, () => {
      if (!this.scan) this.start("background");
    });
  }

  /** Starts a scan; a Rescan stops the one that runs. */
  private start(kind: CleanupScanKind): void {
    this.scan?.cancel();
    const ms = kind === "background" ? BACKGROUND_MS : SCAN_MS;
    const scan: Scan = { kind, startedAt: this.now, cancel: () => {} };
    scan.cancel = this.env.clock.after(ms, () => this.end(scan));
    this.scan = scan;
  }

  private end(scan: Scan): void {
    this.scan = undefined;
    this.last = { kind: scan.kind, startedAt: scan.startedAt, at: this.now };
    // The next pass ends as this report turns `everyMs` old: a page asking with `latest` never waits for one.
    this.plan(this.now + EVERY_MS - BACKGROUND_MS);
    for (const w of [...this.scanWaiters]) w();
  }

  /** hostd scans again a minute or two after a worktree, workspace or agent changed. */
  private changed(): void {
    if (this.nextAt > this.now + CHANGE_MS) this.plan(this.now + CHANGE_MS);
  }

  private worktrees(refresh: boolean, waitMs: number, latest: boolean): CleanupReport | Promise<CleanupReport> {
    const running = this.scan;
    // `latest` (apps ≥ 0.9.6): the report is good while younger than the background interval; else a minute.
    const young = this.now - this.last.at < (latest ? EVERY_MS : OLD_RULE_MS);
    if (refresh) {
      // A Rescan stops any other scan that runs (a background pass, a page's) and runs now.
      if (running?.kind !== "refresh") this.start("refresh");
    } else if (!young) {
      if (!running) this.start("page");
      // A page that waits takes a background pass over: it goes on at normal priority.
      else if (running.kind === "background") running.kind = "page";
    }
    const scan = this.scan;
    const wait = Math.min(Math.max(0, waitMs), WAIT_MAX_MS);
    // Nobody waits for a background pass (apps ≥ 0.9.6 don't follow it); a scan the page asked for is waited
    // for, and older apps wait for any scan.
    if (!scan || wait === 0 || (latest && scan.kind === "background")) return this.report();
    return this.waitFor(this.scanWaiters, wait, () => this.report());
  }

  private report(): CleanupReport {
    const scan = this.scan;
    // A page's or a Rescan's scan fills sizes and pull requests in as it ends; a background pass keeps them.
    const filled = !scan || scan.kind === "background";
    const state = this.env.state();
    const made = this.madeBy();
    const byRepo = new Map<string, CleanupWorktree[]>();
    const seen = new Set<string>();
    const owners = new Map<string, CleanupOwner>();
    const add = (w: CleanupWorktree, x?: Extra) => {
      const repo = repoForPath(w.path);
      if (!repo || seen.has(w.path)) return;
      seen.add(w.path);
      byRepo.set(repo.name, [...(byRepo.get(repo.name) ?? []), { ...w, ...made(w.path, x), repoRoot: repo.root }]);
    };
    // hostd's `CleanupOwner`: a card on the board, else a session that outlived its card.
    const own = (id: string | undefined, subagents: string[] = []): CleanupOwnerRef | undefined => {
      const card = state.agents.find((a) => a.id === id);
      const gone = id ? GONE[id] : undefined;
      if (card) {
        const key = card.omp?.sessionFile ?? `agent:${card.id}`;
        const lifecycle = card.parked ? (card.parked.ended ? "ended" : "parked") : "live";
        owners.set(key, { key, state: lifecycle, agentId: card.id, name: card.name, title: card.title || undefined, herdr: card.parked ? undefined : card.state, sessionId: card.omp?.sessionId, cwd: card.cwd, at: card.live.lastEventAt ?? card.stateSince });
        return { key, subagents };
      }
      if (!gone || !id) return undefined;
      const key = `${HOME}/.omp/agent/sessions/gone-${id}.jsonl`;
      owners.set(key, { key, state: "gone", title: gone.title, sessionId: `gone-${id}`, cwd: gone.cwd, at: this.now - gone.daysAgo * DAY });
      return { key, subagents };
    };
    for (const repo of REPOS) {
      let listed: WorktreeList;
      try {
        listed = this.env.call("worktree.list", { cwd: repo.root }) as WorktreeList;
      } catch {
        continue;
      }
      for (const e of listed.worktrees.filter((x) => !x.primary)) add(this.fromBoard(e.path, e.branch, e.head, e.workspaceId, e.dirty ?? 0, state, filled, own));
    }
    for (const a of state.agents) {
      const wt = a.parked?.worktree;
      if (wt) add(this.fromBoard(wt.path, a.branch, undefined, undefined, 0, state, filled, own));
    }
    for (const x of this.extras) add({ ...this.fromExtra(x, filled), owner: own(x.owner, x.subagents) }, x);
    const repos: CleanupRepo[] = [...byRepo.entries()]
      .map(([name, worktrees]) => ({ root: REPOS.find((r) => r.name === name)?.root ?? `${HOME}/code/${name}`, name, worktrees: worktrees.sort((a, b) => a.path.localeCompare(b.path)) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      scannedAt: this.last.at,
      scanning: scan !== undefined,
      repos,
      owners: [...owners.values()],
      background: { everyMs: EVERY_MS, running: scan?.kind === "background", nextAt: scan ? undefined : this.nextAt },
      stats: this.stats(repos),
      // `cleanup.plan` and `cleanup.remove {discard}`: a group's Delete all (tf-hostd ≥ 0.10.0).
      deleteAll: true,
      // `cleanup.prunePlan`, `cleanup.prune` and `cleanup.pruneStatus`: rebuildable folders (tf-hostd ≥ 0.10.0).
      prune: true,
    };
  }

  /**
   * hostd's provenance join: the automation that made a worktree, by the host's automations (`automation.list`: a
   * run's worktree, its own worktree, used by every run while it is in that mode), else the seeded record of one
   * (the ledger, which outlives the run history and the automation).
   */
  private madeBy(): (path: string, x?: Extra) => Pick<CleanupWorktree, "automation" | "automationId" | "automationKind" | "automationInUse"> {
    let list: AutomationList | undefined;
    try {
      list = this.env.call("automation.list", {}) as AutomationList;
    } catch {
      list = undefined;
    }
    const automations = list?.automations ?? [];
    const byId = new Map(automations.map((a) => [a.id, a]));
    return (path, x) => {
      const run = list?.runs?.find((r) => r.branch && r.path === path);
      const ownOf = automations.find((a) => a.dedicated?.path === path);
      const id = x?.automation?.id ?? ownOf?.id ?? run?.automationId;
      if (!id) return {};
      const a = byId.get(id);
      const kind: AutomationWorktreeKind = x?.automation?.kind ?? (ownOf || run?.worktreeMode === "dedicated" ? "dedicated" : "run");
      const inUse = kind === "dedicated" && a?.worktreeMode === "dedicated" && a.dedicated?.path === path;
      return { automation: a?.name ?? x?.automation?.name, automationId: id, automationKind: kind, automationInUse: inUse || undefined };
    };
  }

  /**
   * What the last scan looked at (`CleanupScanStats`): a background pass found nothing changed, so it only
   * looked at file times; a page's scan ran git and checked the trees' folders; a Rescan walked them and asked
   * gh again.
   */
  private stats(repos: CleanupRepo[]): CleanupScanStats {
    const { kind, startedAt, at } = this.last;
    const list = repos.flatMap((r) => r.worktrees);
    const n = list.length;
    const present = list.filter((w) => !w.missing).length;
    const branches = list.filter((w) => w.branch !== undefined).length;
    const common = { kind, at, ms: at - startedAt, low: kind === "background", cancelled: false, repos: repos.length, worktrees: n, sizesDeferred: 0, dirStats: 4 * n + repos.length };
    if (kind === "background")
      return { ...common, reposListed: 0, statuses: 0, statusesKept: n, gitCalls: 0, sizeWalks: 0, sizeChecks: 0, sizesKept: present, dirReads: 0, dirEntries: 0, prLookups: 0, prsKept: branches, sessionFiles: 0, sessionBytes: 0 };
    const refresh = kind === "refresh";
    return {
      ...common,
      reposListed: repos.length,
      statuses: present,
      statusesKept: n - present,
      gitCalls: repos.length + 2 * present,
      sizeWalks: refresh ? present : 0,
      sizeChecks: refresh ? 0 : present,
      sizesKept: refresh ? 0 : present,
      dirReads: (refresh ? 3100 : 40) * present,
      dirEntries: (refresh ? 52_000 : 640) * present,
      prLookups: refresh ? branches : 0,
      prsKept: refresh ? 0 : branches,
      sessionFiles: refresh ? 12 : 1,
      sessionBytes: refresh ? 2_400_000 : 36_000,
    };
  }

  private fromBoard(
    path: string,
    branch: string | undefined,
    head: string | undefined,
    workspaceId: string | undefined,
    dirty: number,
    state: HostState,
    filled: boolean,
    own: (id: string | undefined) => CleanupOwnerRef | undefined,
  ): CleanupWorktree {
    const live = state.agents.filter((a) => !a.parked && workspaceId && a.workspaceId === workspaceId);
    const parked = state.agents.filter((a) => a.parked?.worktree?.path === path);
    const at = (a: Agent) => (a.parked ? a.parked.at : (a.live.lastEventAt ?? a.stateSince));
    const last = [...live, ...parked].sort((a, b) => at(b) - at(a))[0];
    const lastAgent: CleanupAgent | undefined = last && { agentId: last.id, name: last.name, title: last.title || undefined, state: last.parked ? undefined : last.state, parked: !!last.parked, at: at(last) };
    let status: PrStatusResult = {};
    try {
      // The host's own `gh.prStatus` answer for this checkout.
      status = this.env.call("gh.prStatus", { cwd: path }) as PrStatusResult;
    } catch {
      status = {};
    }
    const found = status.pr;
    const days = (sizeOf(path) / MB) % 17;
    const createdAt = this.now - (days + 3) * DAY;
    const idle = live.length === 0;
    return {
      path,
      branch,
      head,
      missing: false,
      dirty,
      orphanCommits: false,
      workspaceId,
      agents: live.length,
      busy: live.some(busy),
      createdAt,
      activeAt: lastAgent ? Math.max(lastAgent.at, createdAt) : this.now - days * DAY,
      activeBy: lastAgent ? "agent" : "git",
      size: filled ? sizeOf(path) - (this.prunedOf.get(path)?.bytes ?? 0) : undefined,
      sizePartial: false,
      // hostd measures them while no agent is in it
      rebuildable: filled && idle ? this.rebuildable(path, sizeOf(path)) : undefined,
      pruned: this.prunedOf.get(path),
      pr:
        filled && found
          ? { number: found.number, url: found.url, title: found.title, state: found.state, draft: found.draft, closedAt: found.state === "OPEN" ? undefined : this.now - 2 * DAY, ...(found.forge ? { forge: found.forge } : {}) }
          : undefined,
      prCheckedAt: filled ? this.now : undefined,
      lastAgent,
      owner: own(last?.id),
    };
  }

  private fromExtra(x: Extra, filled: boolean): CleanupWorktree {
    const repo = repoForPath(x.path);
    // a GitLab repository's is a merge request (glab's answer, `forge: gitlab`)
    const forge = repo && repoForge(repo) === "gitlab" ? { forge: "gitlab" as const } : {};
    const pr = x.pr && {
      number: x.pr.number,
      url: repo ? prUrlOf(repo, x.pr.number) : `https://github.com/demo/repo/pull/${x.pr.number}`,
      title: x.pr.title,
      state: x.pr.state,
      draft: false,
      closedAt: x.pr.closedDaysAgo !== undefined ? this.now - x.pr.closedDaysAgo * DAY : undefined,
      ...forge,
    };
    return {
      path: x.path,
      branch: x.branch,
      head: x.head,
      missing: !!x.missing,
      locked: x.locked,
      dirty: x.missing ? undefined : (x.dirty ?? 0),
      unpushed: x.missing ? undefined : x.unpushed,
      orphanCommits: !!x.orphan,
      agents: 0,
      busy: false,
      createdAt: this.now - x.createdDaysAgo * DAY,
      activeAt: this.now - x.activeDaysAgo * DAY,
      activeBy: x.subagents || x.session ? "agent" : "git",
      size: filled && !x.missing ? x.bytes - (this.prunedOf.get(x.path)?.bytes ?? 0) : undefined,
      sizePartial: false,
      rebuildable: filled && !x.missing ? this.rebuildable(x.path, x.bytes) : undefined,
      pruned: x.missing ? undefined : this.prunedOf.get(x.path),
      pr: filled ? pr : undefined,
      prCheckedAt: filled && x.branch ? this.now : undefined,
      lastAgent: x.session ? { title: x.session, parked: false, at: this.now - x.activeDaysAgo * DAY } : undefined,
    };
  }

  /** The live agents on the board in a worktree: in its herdr workspace, or in a folder inside it. */
  private agentsIn(w: CleanupWorktree): Agent[] {
    return this.env.state().agents.filter((a) => !a.parked && ((w.workspaceId !== undefined && a.workspaceId === w.workspaceId) || a.cwd === w.path || !!a.cwd?.startsWith(`${w.path}/`)));
  }

  /** `cleanup.plan`: each worktree as it is now, with what git ignores in it and the agents in it. */
  private planRemoval(paths: string[]): CleanupPlan {
    const rows = this.report().repos.flatMap((r) => r.worktrees);
    const worktrees = paths.map((path): CleanupPlanned => {
      const base: CleanupPlanned = { path, ignoredMore: 0, agents: [], gone: false };
      if (REPOS.some((r) => r.root === path))
        return {
          ...base,
          error: { code: "not_git_repo", message: `${path} is the repository's main checkout`, hint: "Only linked worktrees are deleted here, never a repository's main checkout or another folder.", retryable: false },
        };
      const w = rows.find((x) => x.path === path);
      if (!w) return { ...base, gone: true };
      const extra = this.extras.find((x) => x.path === path);
      const agents = this.agentsIn(w).map((a) => ({ agentId: a.id, name: a.name, state: a.state }));
      return { ...base, worktree: w, agents, ignored: w.missing ? [] : (extra?.ignored ?? IGNORED[repoForPath(path)?.name ?? ""] ?? []) };
    });
    return { worktrees };
  }

  /**
   * `cleanup.remove {discard}` (a group's Delete all): checked as hostd checks it (`expect`, then what `d` confirmed:
   * no more uncommitted changes, no lock or unsaved commits it was not confirmed with, no other agent in it, a folder
   * that was gone still gone), its agents stopped first (`agent.stop`, pane closed), then removed whatever its state.
   */
  private discard(path: string, expect: CleanupExpect | undefined, d: CleanupDiscard): unknown {
    if (!expect) throw apiError("invalid_params", "cleanup.remove with discard needs expect: what the user confirmed");
    const w = this.report().repos.flatMap((r) => r.worktrees).find((x) => x.path === path);
    if (!w) return {};
    if (d.missing !== w.missing) {
      if (d.missing) throw apiError("not_missing", `${path}: the folder is there again (a disk mounted again, or the folder restored). Nothing was forgotten.`);
      throw apiError("worktree_changed", `${path} changed since you confirmed: its folder is gone (a disk unplugged, or the folder moved away)`);
    }
    const what: string[] = [];
    this.recheck(path, { ...expect, agents: w.agents }, what);
    const agents = this.agentsIn(w);
    // While an agent confirmed in it still runs there, what it writes until it stops goes with it.
    const writing = agents.some((a) => d.agents.includes(a.id));
    if (!writing && d.dirty !== undefined && !w.missing && (w.dirty === undefined || w.dirty > d.dirty))
      what.push(`${w.dirty ?? "unknown"} uncommitted changes now (${d.dirty} when you confirmed)`);
    if (w.locked !== undefined && !d.locked) what.push(`it is locked now${w.locked ? ` (${w.locked})` : ""}`);
    if (w.orphanCommits && !d.orphanCommits) what.push("its detached HEAD's commit is on no branch now");
    for (const a of agents) if (!d.agents.includes(a.id)) what.push(`agent ${a.name} is in it now`);
    if (what.length > 0) throw apiError("worktree_changed", `${path} changed since you confirmed: ${what.join("; ")}`, { hint: "Nothing was deleted. Look at it as it is now: the page shows it again." });
    for (const a of agents) this.env.call("agent.stop", { agentId: a.id, mode: "closePane" });
    const extra = this.extras.find((x) => x.path === path);
    if (extra) this.extras = this.extras.filter((x) => x !== extra);
    else {
      const ws = this.env.state().workspaces.find((x) => x.worktree?.path === path);
      if (ws) this.env.call("worktree.remove", { workspaceId: ws.id, force: true, trust: false });
      else this.env.call("worktree.remove", { workspaceId: "", path, force: true, trust: false });
    }
    this.changed();
    return {};
  }

  /**
   * hostd's `expect` check right before a removal: the worktree is still what the page showed (its row as
   * this host reports it now). One that is not listed is left to the removal's own checks. With `into`, what
   * changed is added there instead of refused.
   */
  private recheck(path: string, expect: CleanupExpect, into?: string[]): void {
    const w = this.report().repos.flatMap((r) => r.worktrees).find((x) => x.path === path);
    if (!w) return;
    const changed: string[] = into ?? [];
    if (expect.repoRoot !== undefined && w.repoRoot !== undefined && expect.repoRoot !== w.repoRoot) changed.push(`its folder is a checkout of ${w.repoRoot} now, not of ${expect.repoRoot}, where the page listed it`);
    if ((w.branch ?? null) !== (expect.branch ?? null)) changed.push(`it is on ${w.branch ?? "a detached HEAD"} now, not ${expect.branch ?? "a detached HEAD"}`);
    else if ((w.head ?? null) !== (expect.head ?? null)) changed.push(`its HEAD moved from ${expect.head ?? "none"} to ${w.head ?? "none"}`);
    if ((w.unpushed ?? 0) > (expect.unpushed ?? 0)) changed.push(`it has ${w.unpushed} unpushed commits now (${expect.unpushed ?? 0} before)`);
    if (w.agents > expect.agents) changed.push("an agent has a pane in it now");
    if (w.workspaceId !== undefined && w.workspaceId !== expect.workspaceId) changed.push("a herdr workspace shows it now");
    if (expect.automationInUse === false && w.automationInUse) changed.push("an automation works in it again (its own worktree, which every run starts in)");
    if (!into && changed.length > 0) throw apiError("worktree_changed", changed.join("; "), { hint: "Look at it again before removing it." });
  }

  private remove(path: string, force: boolean, trust: boolean, forget: boolean, expect: CleanupExpect | undefined): unknown {
    if (expect) this.recheck(path, expect);
    const extra = this.extras.find((x) => x.path === path);
    // Forget only drops git's record of a folder that is gone, never a checkout.
    if (forget && !extra?.missing)
      throw apiError("not_missing", `${path} is there: Forget only drops git's record of a worktree whose folder is gone`, {
        hint: "Something is at that path again (a disk mounted again, a restored folder, an empty mount point): delete it as a worktree instead.",
      });
    if (extra) {
      if (extra.locked !== undefined)
        throw apiError("worktree_locked", `${path} is locked (${extra.locked})`, { hint: `TeleFlock never removes a locked worktree. Unlock it first if it should go: git worktree unlock ${path}` });
      if (extra.orphan && !force)
        throw apiError("orphan_commits", `its detached HEAD ${extra.head} is on no branch: removing the worktree loses that commit`, { hint: "Create a branch there to keep it (git switch -c <name>), or remove it with force to discard it." });
      if ((extra.dirty ?? 0) > 0 && !force)
        throw apiError("dirty_worktree", `'${path}' contains modified or untracked files, use --force to delete it`, { hint: "Remove it with “force” to discard them (the branch is kept)." });
      this.extras = this.extras.filter((x) => x !== extra);
      this.changed();
      return {};
    }
    const state = this.env.state();
    const ws = state.workspaces.find((w) => w.worktree?.path === path);
    const agent = state.agents.find((a) => !a.parked && ws && a.workspaceId === ws.id && busy(a));
    if (agent) throw apiError("busy", `agent ${agent.name} is working in ${path}`, { hint: "Wait until it is done, or stop it, before removing its worktree.", retryable: true });
    const out = ws ? this.env.call("worktree.remove", { workspaceId: ws.id, force, trust }) : this.env.call("worktree.remove", { workspaceId: "", path, force, trust });
    this.changed();
    return out;
  }

  // ---------------------------------------------------------------- rebuildable folders

  /** A worktree's size before any prune: a seeded one's, else its path's. */
  private baseSize(path: string): number {
    return this.extras.find((x) => x.path === path)?.bytes ?? sizeOf(path);
  }

  /**
   * A worktree's folders with a rebuildable name now, biggest first: its repository's and those made by hand there
   * (`noManifest`), less what a prune deleted or set aside.
   */
  private folders(path: string, size: number): CleanupRebuildFolder[] {
    const gone = new Set(this.prunedOf.get(path)?.folders.map((f) => f.path));
    const made = (REBUILD[repoForPath(path)?.name ?? ""] ?? []).map((f) => ({ ...f, noManifest: false }));
    const loose = (HAND_MADE[path] ?? []).map((f) => ({ ...f, rebuild: undefined, linked: 0, noManifest: true }));
    return [...made, ...loose]
      .filter((f) => !gone.has(f.path))
      .map((f) => ({
        path: f.path,
        rebuild: f.rebuild,
        bytes: Math.round(size * f.share),
        shared: Math.round(size * (f.linked ?? 0)),
        files: Math.round((size * f.share) / 7000),
        ...(f.noManifest ? { noManifest: true } : {}),
      }))
      .sort((a, b) => b.bytes - a.bytes);
  }

  /** What a row counts as rebuildable: never a folder nothing says how to make again. */
  private rebuildable(path: string, size: number): CleanupRebuildable | undefined {
    const folders = this.folders(path, size).filter((f) => !f.noManifest);
    if (folders.length === 0) return undefined;
    return { bytes: folders.reduce((n, f) => n + f.bytes, 0), folders, more: 0, at: this.last.at };
  }

  /** Why nothing is pruned in a worktree now: an agent is in it (hostd also asks omp's services and the processes). */
  private usedBy(w: CleanupWorktree): CleanupPrunePlanned["error"] {
    if (w.missing) return { code: "not_found", message: `${w.path}: its folder is gone`, hint: "Nothing to prune: the folder is not there (a disk unplugged, or the folder moved away).", retryable: false };
    const agents = this.agentsIn(w);
    if (agents.length === 0) return undefined;
    return {
      code: "busy",
      message: `${w.path}: ${agents.map((a) => `agent ${a.name} is in it`).join("; ")}`,
      hint: "Nothing was deleted. Prune it once that has stopped, or stop it first.",
      retryable: true,
    };
  }

  /** `cleanup.prunePlan`: each worktree's rebuildable folders now, or why none goes now. */
  private prunePlan(paths: string[]): CleanupPrunePlan {
    if (paths.length > 200) throw apiError("invalid_params", "cleanup.prunePlan takes at most 200 worktrees");
    if (this.knob === "fail" && !this.knobUsed) {
      this.knobUsed = true;
      throw apiError("timeout", "the host didn't answer within 30 s", { hint: "Try again.", retryable: true });
    }
    const rows = this.report().repos.flatMap((r) => r.worktrees);
    const worktrees = paths.map((path): CleanupPrunePlanned => {
      const base: CleanupPrunePlanned = { path, folders: [], bytes: 0, kept: [] };
      if (REPOS.some((r) => r.root === path))
        return { ...base, error: { code: "not_git_repo", message: `${path} is not a linked git worktree`, hint: "Only linked worktrees are pruned here, never a repository's main checkout or another folder.", retryable: false } };
      const w = rows.find((x) => x.path === path);
      const error = w ? this.usedBy(w) : { code: "not_found", message: `${path}: its folder is gone`, retryable: false };
      if (!w || error) return { ...base, error };
      const folders = this.folders(path, this.baseSize(path)).map((f) => ({ ...f, id: `demo:${f.path}` }));
      return { ...base, folders, bytes: folders.reduce((n, f) => n + f.bytes, 0), kept: KEPT[repoForPath(path)?.name ?? ""] ?? [] };
    });
    return { worktrees };
  }

  /**
   * `cleanup.prune`: the confirmed folders, one worktree after another, each checked as hostd checks it right before
   * (no agent in it, the folder still there); each folder takes a moment by its size and frees its bytes on the host's
   * disk as it goes.
   */
  private prune(targets: CleanupPruneTarget[], waitMs: number): CleanupPruneStatus | Promise<CleanupPruneStatus> {
    this.notBusy();
    if (targets.length === 0 || targets.length > 200) throw apiError("invalid_params", "cleanup.prune takes 1 to 200 worktrees");
    const rows = this.report().repos.flatMap((r) => r.worktrees);
    let t = this.now + 250;
    const worktrees = targets.map((target) => {
      const w = rows.find((x) => x.path === target.path);
      const error = w ? this.usedBy(w) : { code: "not_found", message: `${target.path}: its folder is gone`, retryable: false };
      const present = new Map(w ? this.folders(w.path, this.baseSize(w.path)).map((f) => [f.path, f] as const) : []);
      const steps = (target.folders ?? []).map((f): PruneStep => {
        const now = present.get(f.path);
        if (error || !now) return { path: f.path, bytes: 0, startAt: t, endAt: t, gone: !error };
        const ms = Math.min(PRUNE_MAX_MS, Math.max(PRUNE_MIN_MS, now.bytes / PRUNE_RATE));
        const step = { path: f.path, bytes: now.bytes, rebuild: now.rebuild, noManifest: now.noManifest, startAt: t, endAt: t + ms };
        t += ms;
        return step;
      });
      return { path: target.path, error, steps };
    });
    const run: DemoPrune = { startedAt: this.now, endsAt: t, planned: targets.flatMap((x) => x.folders ?? []).reduce((n, f) => n + (f.bytes ?? 0), 0), worktrees, cancels: [] };
    this.begin(run);
    if (this.knob === "restart" && !this.knobUsed) {
      this.knobUsed = true;
      // Midway: in the middle of the folder being deleted at the run's half.
      const steps = worktrees.flatMap((w) => (w.error ? [] : w.steps.filter((s) => s.endAt > s.startAt)));
      const mid = run.startedAt + (run.endsAt - run.startedAt) / 2;
      const s = steps.find((x) => x.endAt > mid) ?? steps.at(-1);
      if (s) run.cancels.push(this.env.clock.after((s.startAt + s.endAt) / 2 - this.now, () => this.restart(run)));
    }
    return this.pruneStatus(waitMs);
  }

  /** One prune run per daemon: `busy` while one runs. */
  private notBusy(): void {
    if (this.pruneRun && this.now < this.pruneRun.endsAt) throw apiError("busy", "TeleFlock is already pruning on this host", { hint: "Wait for that prune to end, then prune again.", retryable: true });
  }

  /** Starts `run`: each folder goes at its end, and the run ends after the last. */
  private begin(run: DemoPrune): void {
    this.pruneRun = run;
    for (const w of run.worktrees) for (const s of w.steps) if (!w.error && !s.gone) run.cancels.push(this.env.clock.after(s.endAt - this.now, () => this.went(w.path, s)));
    run.cancels.push(this.env.clock.after(run.endsAt - this.now, () => this.ended()));
  }

  /** A folder of a run reached its end (once: a Stop or restart landing on that moment records it too). */
  private went(path: string, s: PruneStep): void {
    if (s.went) return;
    s.went = true;
    this.pruned(path, s);
  }

  /**
   * The run stops now (Stop, a restart): what it cancels no longer happens. A folder that reached its end went; the one
   * being deleted is set aside; one not started stays (a Stop says so, `kept`).
   */
  private halt(run: DemoPrune, stopped: boolean): void {
    const now = this.now;
    for (const c of run.cancels) c();
    for (const w of run.worktrees) {
      if (w.error) continue;
      for (const s of w.steps) {
        if (s.gone) continue;
        if (now >= s.endAt) this.went(w.path, s);
        else if (now >= s.startAt) this.setAside(w.path, s, now);
        else if (stopped) s.kept = "not started: the prune was stopped";
      }
    }
  }

  private ended(): void {
    this.changed();
    for (const wake of [...this.pruneWaiters]) wake();
  }

  /**
   * A folder of a prune went (`step.bytes` of it): the row says it, the worktree takes that much less, the disk has it
   * free. A leftover's rest adds to the folder it was.
   */
  private pruned(path: string, step: PruneStep): void {
    if (step.leftover) this.left = this.left.filter((l) => l.leftover.name !== step.leftover);
    const was = this.prunedOf.get(path)?.folders ?? [];
    const same = was.find((f) => f.path === step.path);
    const folders = same
      ? was.map((f) => (f === same ? { ...f, bytes: f.bytes + step.bytes } : f))
      : [...was, { path: step.path, rebuild: step.rebuild, bytes: step.bytes, shared: 0, files: 0, ...(step.noManifest ? { noManifest: true } : {}) }];
    this.prunedOf.set(path, { at: this.now, bytes: folders.reduce((n, f) => n + f.bytes, 0), folders });
    this.env.freed?.(step.bytes);
  }

  /**
   * hostd renames a folder in its parent before emptying it, so one whose deletion stopped midway (Stop, a restart) is
   * left set aside under another name, what is left of it recorded; its old name is free. What went is freed.
   */
  private setAside(worktree: string, s: PruneStep, at: number): void {
    const gone = freedBy(s, at);
    s.stoppedAt = at;
    if (s.leftover) {
      s.aside = s.leftover;
      for (const l of this.left) if (l.leftover.name === s.leftover) l.remaining -= gone;
    } else {
      // Set aside as its deletion began.
      const since = Math.round(s.startAt);
      s.aside = `.teleflock-pruning.${s.path.split("/").pop()}.${since.toString(16)}`;
      this.left.push({ leftover: { worktree, path: s.path, name: s.aside, at: since, bytes: s.bytes, rebuild: s.rebuild }, remaining: s.bytes - gone });
    }
    this.pruned(worktree, { ...s, leftover: undefined, bytes: gone });
  }

  /** `?demo&prune=restart`: tf-hostd restarts mid-way. The run was in its memory; the folder being deleted stays set aside. */
  private restart(run: DemoPrune): void {
    if (this.pruneRun !== run) return;
    this.halt(run, false);
    this.pruneRun = undefined;
    this.ended();
    this.env.restarted?.();
  }

  /** `cleanup.pruneCancel`: the folder being deleted stops there (set aside), the ones not started stay. */
  private pruneCancel(waitMs: number): CleanupPruneStatus | Promise<CleanupPruneStatus> {
    const r = this.pruneRun;
    if (r && this.now < r.endsAt) {
      this.halt(r, true);
      r.stopped = true;
      r.endsAt = this.now;
      this.ended();
    }
    return this.pruneStatus(waitMs);
  }

  /** `cleanup.pruneLeftovers`: what is left of those set aside, removed as a run; names it doesn't list are skipped, none listed is `invalid_params`. */
  private pruneLeftovers(names: string[], waitMs: number): CleanupPruneStatus | Promise<CleanupPruneStatus> {
    this.notBusy();
    const picked = this.left.filter((l) => names.includes(l.leftover.name));
    if (picked.length === 0) throw apiError("invalid_params", "none of these folders is waiting to be removed any more", { hint: "Ask for the host's prune status again: they may be gone already." });
    let t = this.now + 250;
    const byWorktree = new Map<string, PruneStep[]>();
    for (const { leftover: l, remaining } of picked) {
      const ms = Math.min(PRUNE_MAX_MS, Math.max(PRUNE_MIN_MS, remaining / PRUNE_RATE));
      byWorktree.set(l.worktree, [...(byWorktree.get(l.worktree) ?? []), { path: l.path, bytes: remaining, rebuild: l.rebuild, startAt: t, endAt: t + ms, leftover: l.name }]);
      t += ms;
    }
    const worktrees = [...byWorktree].map(([path, steps]) => ({ path, steps }));
    this.begin({ startedAt: this.now, endsAt: t, planned: picked.reduce((n, l) => n + l.remaining, 0), leftovers: true, worktrees, cancels: [] });
    return this.pruneStatus(waitMs);
  }

  private folderNow(s: PruneStep, now: number): CleanupPruneFolderResult {
    const base = { path: s.path, freed: 0, left: 0 };
    if (s.gone) return { ...base, state: "done", note: "it was gone already" };
    if (s.kept) return { ...base, state: "kept", note: s.kept };
    if (s.stoppedAt !== undefined) return { ...base, state: "stopped", freed: freedBy(s, s.stoppedAt), note: `stopped while being deleted: what is left of it is set aside as ${s.aside}` };
    if (now < s.startAt) return { ...base, state: "waiting" };
    if (now < s.endAt) return { ...base, state: "pruning", freed: freedBy(s, now) };
    return { ...base, state: "done", freed: s.bytes };
  }

  private pruneNow(): CleanupPruneStatus {
    const r = this.pruneRun;
    const now = this.now;
    // As hostd: about what is left of each, and none while a run runs (what it sets aside is its own until it ends).
    const leftovers = this.left.length > 0 && !(r && now < r.endsAt) ? { leftovers: this.left.map((l) => ({ ...l.leftover, bytes: l.remaining })) } : {};
    if (!r) return leftovers;
    const worktrees = r.worktrees.map((w): CleanupPruneResult => {
      const folders = w.steps.map((s) => (w.error ? { path: s.path, freed: 0, left: 0, state: "kept" as PruneState } : this.folderNow(s, now)));
      const has = (state: PruneState) => folders.some((f) => f.state === state);
      const state: PruneState = w.error
        ? "kept"
        : has("pruning") || (has("done") && has("waiting"))
          ? "pruning"
          : has("waiting")
            ? "waiting"
            : has("stopped")
              ? "stopped"
              : has("done")
                ? "done"
                : "kept";
      return { path: w.path, state, freed: folders.reduce((n, f) => n + f.freed, 0), folders, error: w.error };
    });
    const run: CleanupPruneRun = {
      startedAt: r.startedAt,
      finishedAt: now >= r.endsAt ? r.endsAt : undefined,
      planned: r.planned,
      freed: worktrees.reduce((n, w) => n + w.freed, 0),
      worktrees,
      ...(r.stopped ? { stopped: true } : {}),
      ...(r.leftovers ? { leftovers: true } : {}),
    };
    return { run, ...leftovers };
  }

  /** `cleanup.pruneStatus`: the run, once it ended or after `waitMs`. */
  private pruneStatus(waitMs: number): CleanupPruneStatus | Promise<CleanupPruneStatus> {
    const r = this.pruneRun;
    const wait = Math.min(Math.max(0, waitMs), WAIT_MAX_MS);
    if (!r || this.now >= r.endsAt || wait === 0) return this.pruneNow();
    return this.waitFor(this.pruneWaiters, wait, () => this.pruneNow());
  }

  // ---------------------------------------------------------------- omp storage

  private storageNow(): CleanupStorage {
    return {
      agentDir: `${HOME}/.omp/agent`,
      running: this.gc.running?.run,
      check: this.gc.check,
      applied: this.gc.applied,
      sessions: this.gc.check ? { bytes: 2140 * MB, files: 1022 } : undefined,
    };
  }

  private storage(waitMs: number): CleanupStorage | Promise<CleanupStorage> {
    const r = this.gc.running;
    const wait = Math.min(Math.max(0, waitMs), WAIT_MAX_MS);
    if (!r || wait === 0) return this.storageNow();
    return this.waitFor(r.waiters, wait, () => this.storageNow());
  }

  private storageRun(apply: boolean, asked: GcCategory[]): CleanupStorage | Promise<CleanupStorage> {
    const categories = (["blobs", "compress", "wal"] as const).filter((c) => !apply || asked.includes(c));
    if (categories.length === 0) throw apiError("invalid_params", "name at least one storage category (blobs, wal, compress)");
    const r = this.gc.running;
    if (r && (r.run.apply !== apply || r.run.categories.join() !== categories.join()))
      throw apiError("busy", `TeleFlock is already ${r.run.apply ? "applying omp's storage cleanup" : "checking omp's storage"} on this host`, { retryable: true });
    if (!r) {
      const run: Run = { run: { apply, categories, startedAt: this.now, errors: [] }, endsAt: this.now + (apply ? APPLY_MS : CHECK_MS), waiters: new Set() };
      this.gc.running = run;
      this.env.clock.after(run.endsAt - this.now, () => this.finish(run));
    }
    return this.storage(WAIT_MAX_MS);
  }

  private finish(r: Run): void {
    const { apply, categories } = r.run;
    const run: GcRun = { ...r.run, finishedAt: this.now };
    if (categories.includes("blobs")) {
      run.blobs = { referenced: 412, wouldDelete: this.blobs.count, deleted: apply ? this.blobs.count : 0, bytes: this.blobs.bytes };
      if (apply) this.blobs = { count: 0, bytes: 0 };
    }
    if (categories.includes("wal")) {
      const dbs = [
        { path: `${HOME}/.omp/agent/history.db`, walBytes: apply ? 0 : this.wal.history, checkpointed: apply },
        { path: `${HOME}/.omp/agent/models.db`, walBytes: apply ? 0 : this.wal.models, checkpointed: apply },
      ];
      run.wal = { databases: dbs, walBytes: apply ? 0 : this.wal.history + this.wal.models, checkpointed: apply };
      if (apply) this.wal = { history: 0, models: 0 };
    }
    if (categories.includes("compress"))
      run.compress = { supported: false, sessions: 0, wouldCompress: 0, compressed: 0, bytes: 0, allocatedBefore: 0, allocatedAfter: 0, skippedLive: 0 };
    this.gc.running = undefined;
    if (apply) this.gc.applied = run;
    else this.gc.check = run;
    for (const w of [...r.waiters]) w();
  }
}
