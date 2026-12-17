import type {
  ChangedFile,
  Forge,
  ForgeCli,
  MergeMethod,
  PullCheck,
  PullDiff,
  PullEdge,
  PullEntry,
  PullInstructions,
  PullPlan,
  PullRepo,
  PullRequest,
  PullReviewEdit,
  PullSet,
  PullSetStatus,
  PullsInfo,
  PullSetSummary,
} from "../gen";
import { apiError } from "../errors";
import { HOME } from "./data";
import { bash, say, type Step, think } from "./scripts";

/*
 * Pull request review on the demo host (`pulls.*`, `HostInfo.pulls`; tf-hostd `ops/pulls`, §3.40).
 * forge's reconnect agent presented "Reliable reconnects": five pull requests of demo/teleflock: a
 * green one, one stacked on it whose CI is still running, one behind main that changes the same file
 * as the first, one with a failing check and one that conflicts with main (and touches README.md
 * like the failing one). pool's "Connection pool" set was sent back yesterday. limits presented
 * "Rate limiter": two GitLab merge requests of gitlab.com/demo/gateway (hosts ≥ 0.10.0), !13
 * stacked on !12, its pipeline still running and one of its two approvals in. Telling the agent
 * runs a scripted merge train: it merges the approved ones in order, rebasing the one that
 * conflicts once the others are in; merging one yourself retargets what is stacked on it.
 */

const REPO = "demo/teleflock";
const ROOT = `${HOME}/code/teleflock`;
/** The GitLab set's project: a GitLab set's `repo` always names its host. */
const GITLAB_REPO = "gitlab.com/demo/gateway";
const GITLAB_WEB = `https://${GITLAB_REPO}`;
const BASE_SHA = "9a1f0c3d2e4b5a6978c0d1e2f3a4b5c6d7e8f901";
/** CI of #159 (stacked on #158) and the pipeline of !13 (stacked on !12) run this long from the demo's start. */
const CI_MS = 45_000;
const MERGE_STEP_MS = 6_000;
/** The demo host's forge CLIs (`PullsInfo.forges`). */
const FORGES: ForgeCli[] = [
  { forge: "github", cli: "gh", installed: true, signedIn: true, hosts: ["github.com"] },
  { forge: "gitlab", cli: "glab", installed: true, signedIn: true, hosts: ["gitlab.com"] },
];

interface DemoFile {
  path: string;
  before?: string[];
  /** A new file's lines, or the lines inserted at `at` (replacing `removed` lines of `before`). */
  lines: string[];
  at?: number;
  removed?: number;
}

interface DemoPull {
  pr: PullRequest;
  files: DemoFile[];
}

const check = (name: string, bucket: PullCheck["bucket"], workflow = "CI", min = 2): PullCheck => ({
  name,
  workflow,
  bucket,
  state: bucket === "pass" ? "SUCCESS" : bucket === "fail" ? "FAILURE" : bucket === "pending" ? "IN_PROGRESS" : "SKIPPED",
  url: `https://github.com/${REPO}/actions/runs/7${name.length}0${min}/job/${name.length}`,
  startedAt: 0,
  completedAt: bucket === "pending" ? undefined : min * 60_000,
});

const README = ["# TeleFlock", "", "Follow your omp agents from your phone and desktop.", "", "## Install", "", "Download the app for your platform.", "", "## Hosts", "", "TeleFlock runs `tf-hostd` on every host.", ""];
const ARCH = ["# Architecture", "", "## Transport", "", "The app reaches each host over Tailscale SSH.", "", "## Hosts", "", "tf-hostd serves every device.", ""];
const SSH_RS = ["use russh::client;", "", "pub struct Ssh {", "    session: client::Handle<Handler>,", "}", "", "impl Ssh {", "    pub async fn connect(host: &str) -> Result<Self> {", "        let session = client::connect(config(), host, Handler).await?;", "        Ok(Self { session })", "    }", "}", ""];

function file(path: string, lines: string[], before?: string[], at?: number, removed = 0): DemoFile {
  return { path, lines, before, at, removed };
}

function pull(n: number, title: string, head: string, base: string, body: string, checks: PullCheck[], files: DemoFile[], over: Partial<PullRequest> = {}): DemoPull {
  const additions = files.reduce((s, f) => s + f.lines.length, 0);
  const deletions = files.reduce((s, f) => s + (f.removed ?? 0), 0);
  return {
    files,
    pr: {
      number: n,
      url: `https://github.com/${REPO}/pull/${n}`,
      title,
      body,
      state: "OPEN",
      draft: false,
      author: "flock-dev",
      baseRef: base,
      baseOid: BASE_SHA,
      headRef: head,
      headOid: `${n}c0ffee${n}`.padEnd(40, "0"),
      crossRepo: false,
      mergeable: true,
      mergeState: "CLEAN",
      reviews: [],
      checks,
      additions,
      deletions,
      changedFiles: files.length,
      files: files.map((f) => ({ path: f.path, additions: f.lines.length, deletions: f.removed ?? 0 })),
      labels: ["agent"],
      ...over,
    },
  };
}

const passing = (extra: PullCheck[] = []) => [check("lint", "pass"), check("test (ubuntu)", "pass", "CI", 4), check("test (macos)", "pass", "CI", 6), check("test (windows)", "pass", "CI", 7), ...extra];

/** A GitLab pipeline job as tf-hostd reads it: its stage as the workflow, GitLab's status in capitals. */
const job = (name: string, stage: string, bucket: PullCheck["bucket"], id: number, min = 2): PullCheck => ({
  name,
  workflow: stage,
  bucket,
  state: bucket === "pass" ? "SUCCESS" : bucket === "fail" ? "FAILED" : bucket === "pending" ? "RUNNING" : "MANUAL",
  url: `${GITLAB_WEB}/-/jobs/${id}`,
  startedAt: 0,
  completedAt: bucket === "pending" ? undefined : min * 60_000,
});

function rateLimiterPulls(): DemoPull[] {
  const gitlab = (n: number): Partial<PullRequest> => ({ url: `${GITLAB_WEB}/-/merge_requests/${n}`, author: "limits-bot", labels: ["backend"] });
  return [
    pull(
      12,
      "Rate limits: sliding window counter",
      "feat/rate-window",
      "main",
      "Adds a per-tenant sliding window counter (1 s buckets over 60 s) behind the `ratelimit` package.\n\n- [x] unit tests for the window\n- [x] benchmark: 38 ns per hit",
      [job("build", "build", "pass", 7101, 1), job("unit", "test", "pass", 7102, 3), job("lint", "test", "pass", 7103, 1), job("deploy-review", "deploy", "skipping", 7104)],
      [file("internal/ratelimit/window.go", ["// Window counts hits per tenant in 1 s buckets over the last 60 s.", "type Window struct {", "\tbuckets [60]uint32", "\tat      int64", "}"])],
      { ...gitlab(12), approvals: { approved: true, required: 2, left: 0, by: ["ana", "bo"] }, reviewDecision: "APPROVED" },
    ),
    pull(
      13,
      "Rate limits: tenant config table",
      "feat/rate-config",
      "feat/rate-window",
      "Reads each tenant's limit from `tenant_rate_limits` (migration 0042), falling back to the plan's default.\n\n**Stacked on !12.**",
      [job("build", "build", "pass", 7201, 1), job("unit", "test", "pending", 7202), job("migrations", "test", "pending", 7203), job("deploy-review", "deploy", "skipping", 7204)],
      [file("migrations/0042_rate_limits.sql", ["CREATE TABLE tenant_rate_limits (", "  tenant_id uuid PRIMARY KEY,", "  per_minute integer NOT NULL", ");"]), file("internal/ratelimit/config.go", ["// LimitOf is the tenant's limit, else its plan's default.", "func LimitOf(t Tenant) int { return t.Limit.Or(t.Plan.Default) }"])],
      { ...gitlab(13), approvals: { approved: false, required: 2, left: 1, by: ["ana"] }, reviewDecision: "REVIEW_REQUIRED", mergeable: undefined, mergeState: "BLOCKED" },
    ),
  ];
}

/** "Rate limiter"'s project: GitLab merges or squashes, and says what review can't do there. */
const GITLAB_SETTINGS: PullRepo = {
  nameWithOwner: "demo/gateway",
  defaultBranch: "main",
  methods: ["merge", "squash"],
  defaultMethod: "squash",
  deleteBranchOnMerge: false,
  viewerPermission: "MAINTAIN",
  forge: "gitlab",
  limits: ["no rebase merge", "stacks are found by target branch only", "checks are the head pipeline's jobs, without child pipelines"],
};

/** `#12` on GitHub, `!12` on GitLab. */
const num = (forge: Forge | undefined, n: number) => `${forge === "gitlab" ? "!" : "#"}${n}`;

function reconnectPulls(): DemoPull[] {
  return [
    pull(
      158,
      "Transport: exponential backoff for SSH reconnects",
      "feat/ssh-backoff",
      "main",
      "## Summary\n\nA dropped SSH connection now retries with exponential backoff (1 s doubling to 30 s, ±20 % jitter) instead of a fixed 5 s.\n\n- [x] unit tests for the schedule\n- [x] lab run: Wi-Fi off for 2 min, back in 3 s\n\n```rust\nlet wait = backoff.next(); // 1s, 2s, 4s … 30s\n```",
      passing([check("clippy", "pass")]),
      [
        file("crates/tf-transport/src/backoff.rs", ["/// Exponential backoff with jitter for reconnects.", "pub struct Backoff { step: u32 }", "", "impl Backoff {", "    pub fn next(&mut self) -> Duration {", "        let secs = (1u64 << self.step.min(5)).min(30);", "        self.step += 1;", "        jitter(Duration::from_secs(secs), 0.2)", "    }", "}"]),
        file("crates/tf-transport/src/ssh.rs", ["        let mut backoff = Backoff::default();", "        let session = loop {", "            match client::connect(config(), host, Handler).await {", "                Ok(s) => break s,", "                Err(e) if e.is_transient() => tokio::time::sleep(backoff.next()).await,", "                Err(e) => return Err(e.into()),", "            }", "        };"], SSH_RS, 8, 1),
      ],
    ),
    pull(
      159,
      "Hostd: resume herdr attach after a reconnect",
      "feat/resume-attach",
      "feat/ssh-backoff",
      "Once the transport is back (#158), `attach` resumes the herdr session it had instead of starting over, so the terminal keeps its scrollback.\n\n**Stacked on #158.**",
      [check("lint", "pass"), check("test (ubuntu)", "pending", "CI", 5), check("test (windows)", "pending", "CI", 8), check("clippy", "pass")],
      [file("crates/tf-hostd/src/attach.rs", ["    // Resume the session the client had: same panes, scrollback kept.", "    if let Some(prev) = resume.take() {", "        return attach_existing(prev).await;", "    }"], ["pub async fn attach() -> Result<()> {", "    let session = start().await?;", "    serve(session).await", "}"], 1)],
      { mergeState: "UNSTABLE" },
    ),
    pull(
      157,
      "Deps: bump russh to 0.55",
      "chore/russh-0.55",
      "main",
      "Bumps russh to 0.55 (keepalive fixes). One call site changes its name.",
      passing(),
      [file("Cargo.toml", ['russh = "0.55"'], ["[workspace.dependencies]", 'russh = "0.54"', 'tokio = "1"'], 1, 1), file("crates/tf-transport/src/ssh.rs", ["        let session = client::connect_with(config(), host, Handler).await?;"], SSH_RS, 8, 1)],
      { mergeState: "BEHIND" },
    ),
    pull(
      160,
      "App: show reconnect progress in the title bar",
      "feat/reconnect-progress",
      "main",
      "While a host reconnects, the title bar shows *Reconnecting · try 3 in 4 s* instead of a frozen pill.\n\n| State | Title bar |\n|---|---|\n| retrying | Reconnecting · try N in Ts |\n| back | the host's name again |",
      [check("lint", "pass"), check("test (ubuntu)", "pass", "CI", 4), check("test (android)", "fail", "CI", 9), check("deploy preview", "skipping", "Preview", 1)],
      [
        file("src/features/shell/ReconnectChip.tsx", ['import { useHostStatus } from "@/core";', "", "export function ReconnectChip({ hostId }: { hostId: string }) {", "  const s = useHostStatus(hostId);", '  if (s.phase !== "reconnecting") return null;', "  return <span>Reconnecting · try {s.attempt} in {s.retryIn}s</span>;", "}"]),
        file("README.md", ["While a host reconnects, the title bar shows how far along it is."], README, 12),
      ],
      { mergeState: "UNSTABLE" },
    ),
    pull(
      161,
      "Docs: how TeleFlock reconnects",
      "docs/reconnect",
      "main",
      "Documents the reconnect path end to end: backoff, attach resume, what the app shows.",
      [check("docs build", "pass", "Docs", 1)],
      [
        file("docs/architecture.md", ["### Reconnects", "", "A dropped connection retries with backoff (1 s doubling to 30 s).", "", "```mermaid", "flowchart LR", "  drop([Connection drops]) --> wait[Back off] --> retry{Connect?}", "  retry -->|no| wait", "  retry -->|yes| resume[Resume herdr attach]", "```", ""], ARCH, 6),
        file("README.md", ["## Reconnects", "", "See docs/architecture.md: Reconnects.", ""], README, 12),
      ],
      { mergeable: false, mergeState: "DIRTY" },
    ),
  ];
}

function poolPulls(): DemoPull[] {
  const merged = { state: "MERGED", mergeable: undefined, mergeState: "UNKNOWN", mergedBy: "flock-dev" } as const;
  return [
    pull(88, "Pool: reuse idle connections", "perf/pool-reuse", "main", "Reuses idle connections instead of opening one per request.", passing(), [file("internal/db/pool.go", ["// reuse idle connections"])], { ...merged, url: "https://github.com/demo/api-gateway/pull/88" }),
    pull(89, "Pool: cap connections per host", "perf/pool-cap", "main", "Caps the pool at 32 connections per host.", passing(), [file("internal/db/pool.go", ["const maxPerHost = 32"])], { ...merged, url: "https://github.com/demo/api-gateway/pull/89" }),
  ];
}

/** A unified diff of the demo files (one hunk each, three lines of context). */
function patchOf(files: DemoFile[]): string {
  return files
    .map((f) => {
      if (!f.before) return `diff --git a/${f.path} b/${f.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${f.path}\n@@ -0,0 +1,${f.lines.length} @@\n${f.lines.map((l) => `+${l}`).join("\n")}\n`;
      const at = f.at ?? f.before.length;
      const removed = f.removed ?? 0;
      const from = Math.max(0, at - 3);
      const to = Math.min(f.before.length, at + removed + 3);
      const pre = f.before.slice(from, at).map((l) => ` ${l}`);
      const del = f.before.slice(at, at + removed).map((l) => `-${l}`);
      const post = f.before.slice(at + removed, to).map((l) => ` ${l}`);
      const oldLen = to - from;
      const newLen = oldLen - removed + f.lines.length;
      const body = [...pre, ...del, ...f.lines.map((l) => `+${l}`), ...post].join("\n");
      return `diff --git a/${f.path} b/${f.path}\nindex 1111111..2222222 100644\n--- a/${f.path}\n+++ b/${f.path}\n@@ -${from + 1},${oldLen} +${from + 1},${newLen} @@\n${body}\n`;
    })
    .join("");
}

/** A file's text at the pull request's head. */
function textAt(f: DemoFile): string {
  if (!f.before) return `${f.lines.join("\n")}\n`;
  const at = f.at ?? f.before.length;
  return `${[...f.before.slice(0, at), ...f.lines, ...f.before.slice(at + (f.removed ?? 0))].join("\n")}\n`;
}

/** The plan as tf-hostd's `plan.rs` makes it. */
export function demoPlan(entries: PullEntry[], pulls: PullRequest[]): PullPlan {
  const by = new Map(pulls.map((p) => [p.number, p]));
  const numbers = entries.map((e) => e.number);
  const edges: PullEdge[] = [];
  for (const e of entries) {
    const pr = by.get(e.number);
    for (const o of entries) {
      const base = by.get(o.number);
      if (pr && base && o.number !== e.number && !base.crossRepo && base.headRef && pr.baseRef === base.headRef) edges.push({ before: o.number, after: e.number, kind: "stack" });
    }
  }
  for (const e of entries) for (const d of e.dependsOn) if (d !== e.number && numbers.includes(d) && !edges.some((x) => x.before === d && x.after === e.number)) edges.push({ before: d, after: e.number, kind: "agent" });
  const stacked = (a: number, b: number) => edges.some((x) => x.kind === "stack" && ((x.before === a && x.after === b) || (x.before === b && x.after === a)));
  const overlaps: PullPlan["overlaps"] = [];
  numbers.forEach((a, i) => {
    for (const b of numbers.slice(i + 1)) {
      const pa = by.get(a);
      const pb = by.get(b);
      if (!pa || !pb || pa.state !== "OPEN" || pb.state !== "OPEN" || stacked(a, b)) continue;
      const fa = new Set(pa.files.map((f) => f.path));
      const both = [...new Set(pb.files.map((f) => f.path).filter((p) => fa.has(p)))].sort();
      if (both.length) overlaps.push({ a, b, files: both.slice(0, 20), more: Math.max(0, both.length - 20) });
    }
  });
  const placed: number[] = [];
  const left = [...numbers];
  let cycle = false;
  while (left.length) {
    const i = left.findIndex((n) => edges.filter((x) => x.after === n && numbers.includes(x.before)).every((x) => placed.includes(x.before)));
    if (i < 0) {
      cycle = true;
      break;
    }
    placed.push(...left.splice(i, 1));
  }
  return { edges, overlaps, order: cycle ? numbers : placed, cycle };
}

export interface DemoPullsOptions {
  now(): number;
  after(ms: number, fn: () => void): void;
  publish(info: PullsInfo): void;
  /** A message to the agent, with the turn it then runs (the demo's merge train). */
  deliver(agentId: string, text: string, steps: Step[]): void;
  device(): string;
}

interface Entry {
  set: PullSet;
  pulls: Map<number, DemoPull>;
}

const REPO_SETTINGS: PullRepo = { nameWithOwner: REPO, defaultBranch: "main", methods: ["squash", "rebase"], defaultMethod: "squash", deleteBranchOnMerge: true, viewerPermission: "ADMIN" };

export class DemoPulls {
  private readonly sets: Entry[] = [];
  private rev = 1;
  private readonly ciDoneAt: number;

  constructor(private readonly o: DemoPullsOptions) {
    const now = o.now();
    this.ciDoneAt = now + CI_MS;
    const reconnect = reconnectPulls();
    this.sets.push({
      pulls: new Map(reconnect.map((p) => [p.pr.number, p])),
      set: {
        id: "ps-reliable",
        agentId: "reconnect",
        agentName: "reconnect",
        sessionId: "s-reconnect",
        title: "Reliable reconnects",
        note: "Split the reconnect work so each piece reviews on its own:\n\n1. **#158** the backoff itself, the base of the stack\n2. **#159** resumes herdr's attach once the transport is back (*stacked on #158*)\n3. **#157** bumps russh; it touches `ssh.rs` like #158\n4. **#160** shows the progress in the title bar\n5. **#161** documents it, after #160\n\n#160 and #161 both change `README.md`. CI on #160 fails on Android: a flaky emulator boot, I think, worth a look.",
        repo: REPO,
        cwd: ROOT,
        pulls: reconnect.map((p) => ({ number: p.pr.number, dependsOn: p.pr.number === 161 ? [160] : [], title: p.pr.title, head: p.pr.headOid })),
        suggested: [158, 159, 157, 160, 161],
        status: "review",
        version: 1,
        createdAt: now - 25 * 60_000,
        updatedAt: now - 25 * 60_000,
        notificationId: "n-pulls-reliable",
      },
    });
    const pool = poolPulls();
    this.sets.push({
      pulls: new Map(pool.map((p) => [p.pr.number, p])),
      set: {
        id: "ps-pool",
        agentId: "pool",
        agentName: "pool",
        title: "Connection pool",
        repo: "demo/api-gateway",
        cwd: `${HOME}/code/api-gateway`,
        pulls: pool.map((p) => ({ number: p.pr.number, dependsOn: [], title: p.pr.title, head: p.pr.headOid, verdict: "approved", reviewedHead: p.pr.headOid, reviewedAt: now - 20 * 3600_000 })),
        suggested: [88, 89],
        status: "sent",
        version: 1,
        createdAt: now - 22 * 3600_000,
        updatedAt: now - 20 * 3600_000,
        sent: { at: now - 20 * 3600_000, device: "Pixel 9", instructions: { merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "squash" }, order: [88, 89], text: "…" },
      },
    });
    const limiter = rateLimiterPulls();
    this.sets.push({
      pulls: new Map(limiter.map((p) => [p.pr.number, p])),
      set: {
        id: "ps-limiter",
        agentId: "limits",
        agentName: "limits",
        title: "Rate limiter",
        note: "The rate limits in two merge requests:\n\n1. **!12** the sliding window itself\n2. **!13** reads each tenant's limit (*stacked on !12*); its pipeline is still running and it needs one more approval.",
        repo: GITLAB_REPO,
        forge: "gitlab",
        cwd: `${HOME}/code/api-gateway`,
        pulls: limiter.map((p) => ({ number: p.pr.number, dependsOn: [], title: p.pr.title, head: p.pr.headOid })),
        suggested: [12, 13],
        status: "review",
        version: 1,
        createdAt: now - 12 * 60_000,
        updatedAt: now - 12 * 60_000,
        notificationId: "n-pulls-limiter",
      },
    });
  }

  info(): PullsInfo {
    const now = this.o.now();
    const waiting = this.sets.filter((e) => e.set.status === "review").sort((a, b) => a.set.updatedAt - b.set.updatedAt);
    const rest = this.sets.filter((e) => e.set.status !== "review" && now - e.set.updatedAt < 24 * 3600_000).sort((a, b) => b.set.updatedAt - a.set.updatedAt);
    const summary = ({ set: s }: Entry): PullSetSummary => ({
      id: s.id,
      agentId: s.agentId,
      agentName: s.agentName,
      title: s.title,
      repo: s.repo,
      forge: s.forge,
      status: s.status,
      version: s.version,
      numbers: s.pulls.map((e) => e.number),
      reviewed: s.pulls.filter((e) => e.verdict && (!e.reviewedHead || e.reviewedHead === e.head)).length,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      notificationId: s.notificationId,
      sentAt: s.sent?.at,
      callId: s.callId,
    });
    return { rev: this.rev, sets: [...waiting, ...rest].map(summary), forges: FORGES };
  }

  private changed(): void {
    this.rev += 1;
    this.o.publish(this.info());
  }

  private entry(id: unknown): Entry {
    const e = this.sets.find((x) => x.set.id === id);
    if (!e) throw apiError("not_found", `no pull request set \`${String(id)}\` in this session`);
    return e;
  }

  /** A pull request as GitHub (GitLab) answers now: the CI of #159 and the pipeline of !13 finish `CI_MS` into the demo. */
  private view(p: DemoPull): PullRequest {
    const pr = { ...p.pr };
    if ((pr.number === 159 || pr.number === 13) && pr.state === "OPEN" && this.o.now() >= this.ciDoneAt) {
      pr.checks = pr.checks.map((c) => (c.bucket === "pending" ? { ...c, bucket: "pass", state: "SUCCESS", completedAt: 6 * 60_000 } : c));
      if (pr.mergeState === "UNSTABLE") pr.mergeState = "CLEAN";
    }
    const counted = pr.checks.length ? { passed: 0, failed: 0, pending: 0 } : undefined;
    for (const c of pr.checks) if (counted) counted[c.bucket === "pass" || c.bucket === "skipping" ? "passed" : c.bucket === "pending" ? "pending" : "failed"] += 1;
    const updatedAt = this.o.now() - 20 * 60_000;
    return { ...pr, checksSummary: counted, updatedAt, createdAt: updatedAt - 3600_000, checks: pr.checks.map((c) => ({ ...c, startedAt: updatedAt + (c.startedAt ?? 0), completedAt: c.completedAt === undefined ? undefined : updatedAt + c.completedAt })) };
  }

  /** `git.show` of a pull request's file at its head (Rendered Markdown). */
  show(rev: string, path: string): { size: number; offset: number; base64: string; truncated: boolean } | undefined {
    for (const e of this.sets)
      for (const p of e.pulls.values()) {
        if (p.pr.headOid !== rev) continue;
        const f = p.files.find((x) => x.path === path);
        if (!f) continue;
        const bytes = new TextEncoder().encode(textAt(f));
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return { size: bytes.length, offset: 0, base64: btoa(bin), truncated: false };
      }
    return undefined;
  }

  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "pulls.list":
        return { sets: [...this.sets].sort((a, b) => b.set.updatedAt - a.set.updatedAt).map((e) => e.set) };
      case "pulls.get": {
        const e = this.entry(p.id);
        const pulls = e.set.pulls.flatMap((x) => {
          const d = e.pulls.get(x.number);
          return d ? [this.view(d)] : [];
        });
        const repo = e.set.forge === "gitlab" ? GITLAB_SETTINGS : e.set.repo === REPO ? REPO_SETTINGS : { ...REPO_SETTINGS, nameWithOwner: e.set.repo };
        return { set: e.set, pulls, repo, plan: demoPlan(e.set.pulls, pulls), errors: [], fetchedAt: this.o.now() - 2_000, stale: false };
      }
      case "pulls.diff": {
        const e = this.entry(p.id);
        const d = e.pulls.get(Number(p.number));
        if (!d) throw apiError("invalid_params", `${num(e.set.forge, Number(p.number))} is not in this set`);
        const files: ChangedFile[] = d.files.map((f) => ({ path: f.path, added: f.lines.length, removed: f.removed ?? 0, status: f.before ? "modified" : "added" }));
        const out: PullDiff = { patch: patchOf(d.files), files, truncated: false, base: BASE_SHA, head: d.pr.headOid, root: e.set.cwd };
        return out;
      }
      case "pulls.update":
        return this.update(p);
      case "pulls.send":
        return this.send(p);
      case "pulls.merge":
        return this.merge(p);
    }
    throw apiError("unknown_method", `unknown method \`${method}\``);
  }

  private update(p: Record<string, unknown>): PullSet {
    const e = this.entry(p.id);
    const order = Array.isArray(p.order) ? (p.order as number[]) : undefined;
    if (order) {
      if ([...order].sort().join() !== e.set.pulls.map((x) => x.number).sort().join()) throw apiError("invalid_params", "the order must name every pull request of the set once");
      e.set.pulls = order.map((n) => e.set.pulls.find((x) => x.number === n) as PullEntry);
    }
    for (const r of (Array.isArray(p.reviews) ? p.reviews : []) as PullReviewEdit[]) {
      const x = e.set.pulls.find((y) => y.number === r.number);
      if (!x) throw apiError("invalid_params", `${num(e.set.forge, r.number)} is not in this set`);
      const note = r.note?.trim() || undefined;
      const reviewed = !!r.verdict || !!note;
      Object.assign(x, { verdict: r.verdict, note, reviewedHead: reviewed ? (r.head ?? x.head) : undefined, reviewedAt: reviewed ? this.o.now() : undefined });
    }
    if (typeof p.status === "string") e.set.status = p.status as PullSetStatus;
    e.set.updatedAt = this.o.now();
    this.changed();
    return e.set;
  }

  /** The message as tf-hostd's `message.rs` words it (shortened). */
  private compose(e: Entry, ins: PullInstructions, extra?: string): { text: string; order: number[] } {
    const gitlab = e.set.forge === "gitlab";
    const state = (n: number) => e.pulls.get(n)?.pr.state ?? "OPEN";
    const approved = e.set.pulls.filter((x) => x.verdict === "approved" && state(x.number) === "OPEN");
    const changes = e.set.pulls.filter((x) => x.verdict === "changes" && state(x.number) === "OPEN");
    const open = e.set.pulls.filter((x) => !x.verdict && state(x.number) === "OPEN");
    const label = (x: PullEntry) => `${num(e.set.forge, x.number)} ${e.pulls.get(x.number)?.pr.title ?? x.title ?? ""}`.trim();
    const lines = [`I reviewed the ${gitlab ? "merge" : "pull"} requests you presented in TeleFlock: “${e.set.title}” in ${e.set.repo}.`, ""];
    if (approved.length) {
      lines.push(ins.merge ? "Merge these, one at a time, in this order:" : "Approved (don't merge them yet):");
      approved.forEach((x, i) => {
        lines.push(`${i + 1}. ${label(x)} (approved at ${(x.reviewedHead ?? "").slice(0, 7)})`);
        if (x.note) lines.push(`   My note: ${x.note}`);
      });
      lines.push("");
    }
    if (changes.length) {
      lines.push("Changes requested (don't merge these):");
      for (const x of changes) lines.push(`- ${label(x)}`, ...(x.note ? [`   My note: ${x.note}`] : []));
      lines.push("");
    }
    if (open.length) lines.push(`Not reviewed yet, leave them open: ${open.map(label).join("; ")}.`, "");
    lines.push("How to go about it:");
    if (ins.merge && approved.length && gitlab) {
      lines.push(`- Merge with ${ins.method === "squash" ? "squash merges" : "the project's merge method"} (\`glab mr merge <iid>${ins.method === "squash" ? " --squash" : ""}${ins.deleteBranch ? " --remove-source-branch" : ""} --sha <its head commit> --yes\`), one at a time in the order above.`);
      if (ins.waitCi) lines.push("- Before each merge, wait for its pipeline to pass (`glab ci status --live --branch <its source branch>`); if a job fails, fix it, push, and wait again.");
      lines.push(ins.fixConflicts ? "- If a merge request conflicts with its target branch once the ones before it have merged, rebase it, resolve the conflicts keeping both sides' intent, push with `git push --force-with-lease`, and wait for its pipeline again." : "- If a merge request conflicts with its target branch, stop and tell me.");
    } else if (ins.merge && approved.length) {
      lines.push(`- Merge with ${ins.method ?? "the repository's default"} merges, one at a time in the order above.`);
      if (ins.waitCi) lines.push("- Before each merge, wait for its checks to pass (`gh pr checks <number> --watch`); if one fails, fix it, push, and wait again.");
      lines.push(ins.fixConflicts ? "- If a pull request conflicts with its base once the ones before it have merged, rebase it, resolve the conflicts keeping both sides' intent, push with `git push --force-with-lease`, and wait for its checks again." : "- If a pull request conflicts with its base, stop and tell me.");
    } else if (!ins.merge) lines.push("- Don't merge anything yet.");
    if (changes.length) lines.push(`- For the ones with changes requested: make the changes, push, and present the set again with present_pull_requests (set "${e.set.id}").`);
    lines.push("- When you are done, tell me what merged and what is left.");
    if (extra?.trim()) lines.push("", extra.trim());
    return { text: lines.join("\n"), order: ins.merge ? approved.map((x) => x.number) : [] };
  }

  private send(p: Record<string, unknown>): unknown {
    const e = this.entry(p.id);
    const ins = p.instructions as PullInstructions;
    const { text, order } = this.compose(e, ins, typeof p.message === "string" ? p.message : undefined);
    if (p.dryRun) return { text };
    this.o.deliver(e.set.agentId, text, this.trainTurn(e, order, ins));
    e.set.sent = { at: this.o.now(), device: this.o.device(), instructions: ins, order, text };
    e.set.status = "sent";
    e.set.updatedAt = this.o.now();
    this.changed();
    return { text, set: e.set };
  }

  /** The agent's merge train: each approved pull request (merge request) in order, rebasing one that conflicts. */
  private trainTurn(e: Entry, order: number[], ins: PullInstructions): Step[] {
    const gitlab = e.set.forge === "gitlab";
    const tag = (n: number) => num(e.set.forge, n);
    const steps: Step[] = [think(`Merging ${order.map(tag).join(", ")} in that order, waiting for CI before each.`, 1500)];
    let at = 1500;
    for (const n of order) {
      const d = e.pulls.get(n);
      if (!d) continue;
      if (d.pr.mergeable === false || d.pr.mergeState === "DIRTY" || d.pr.mergeState === "BEHIND") {
        steps.push(bash(`${gitlab ? `glab mr checkout ${n}` : `gh pr checkout ${n}`} && git rebase origin/main`, ["Successfully rebased and updated refs/heads/" + d.pr.headRef + "."], 1800, 0, `Rebasing ${tag(n)} onto main`));
        steps.push(bash("git push --force-with-lease", [`+ ${d.pr.headOid.slice(0, 7)}...4f2e9a1 ${d.pr.headRef} -> ${d.pr.headRef} (forced update)`], 900, 0, "Pushing the rebased branch"));
        at += 2700;
      }
      if (ins.waitCi) {
        steps.push(gitlab ? bash(`glab ci status --live --branch ${d.pr.headRef}`, ["Pipeline state: success"], 1600, 0, `Waiting for ${tag(n)}'s pipeline`) : bash(`gh pr checks ${n} --watch`, ["All checks were successful"], 1600, 0, `Waiting for #${n}'s checks`));
        at += 1600;
      }
      steps.push(gitlab ? bash(`glab mr merge ${n}${ins.method === "squash" ? " --squash" : ""} --sha ${d.pr.headOid.slice(0, 12)} --yes`, [`✓ Merged !${n}`], 1200, 0, `Merging !${n}`) : bash(`gh pr merge ${n} --${ins.method ?? "squash"}`, [`✓ Squashed and merged pull request ${REPO}#${n}`], 1200, 0, `Merging #${n}`));
      at += 1200;
      this.o.after(at + MERGE_STEP_MS / 3, () => this.merged(e, n, e.set.agentId));
    }
    steps.push(say(order.length ? `Merged ${order.map(tag).join(", ")} in your order; nothing is left to merge from what you approved.` : "Nothing to merge yet: I'll make the changes you asked for and present the set again."));
    return steps;
  }

  /** `n` merged: what is stacked on it moves to main, what changes its files may conflict now. */
  private merged(e: Entry, n: number, by: string): void {
    const d = e.pulls.get(n);
    if (!d || d.pr.state !== "OPEN") return;
    d.pr = { ...d.pr, state: "MERGED", mergedBy: by, mergedAt: this.o.now(), mergeable: undefined, mergeState: "UNKNOWN", autoMerge: undefined };
    const paths = new Set(d.files.map((f) => f.path));
    for (const o of e.pulls.values()) {
      if (o.pr.state !== "OPEN") continue;
      if (o.pr.baseRef === d.pr.headRef) o.pr = { ...o.pr, baseRef: "main" };
      else if (o.files.some((f) => paths.has(f.path)) && o.pr.mergeState !== "DIRTY") o.pr = { ...o.pr, mergeable: false, mergeState: "DIRTY" };
    }
    this.changed();
  }

  private merge(p: Record<string, unknown>): unknown {
    const e = this.entry(p.id);
    const n = Number(p.number);
    const gitlab = e.set.forge === "gitlab";
    const at = num(e.set.forge, n);
    const d = e.pulls.get(n);
    if (!d) throw apiError("invalid_params", `${at} is not in this set`);
    if (p.disableAuto) {
      d.pr = { ...d.pr, autoMerge: undefined };
      this.changed();
      return { merged: false, auto: false, message: `Auto-merge is off for ${at}` };
    }
    if (gitlab && p.method === "rebase") throw apiError("invalid_params", "GitLab has no rebase merge", { hint: "Merge or squash it; to rebase the branch onto its target first, tell the agent" });
    if (typeof p.head === "string" && p.head !== d.pr.headOid) {
      if (gitlab) throw apiError("glab_error", "SHA does not match HEAD of source branch", { hint: "The branch moved since you reviewed it: look at the new commits, then merge again" });
      throw apiError("gh_error", "GraphQL: Head branch was modified. Review and try the merge again.");
    }
    const pr = this.view(d);
    if (pr.mergeable === false || pr.mergeState === "DIRTY") throw apiError(gitlab ? "glab_error" : "gh_error", gitlab ? `Merge request !${n} cannot be merged: it has conflicts` : `Pull request #${n} is not mergeable: the merge commit cannot be cleanly created.`);
    if (p.auto || pr.mergeState === "BLOCKED" || pr.mergeState === "BEHIND" || (pr.checksSummary?.pending ?? 0) > 0) {
      d.pr = { ...d.pr, autoMerge: { method: (p.method as MergeMethod | undefined) ?? "squash", by: "flock-dev", at: this.o.now() } };
      // GitHub (GitLab) merges it once its checks (its pipeline) pass and it is up to date.
      this.o.after(Math.max(4_000, this.ciDoneAt - this.o.now() + 2_000), () => this.merged(e, n, "flock-dev"));
      this.changed();
      return { merged: false, auto: true, message: gitlab ? `${at} merges once its pipeline succeeds` : `#${n} merges once GitHub's requirements are met` };
    }
    this.merged(e, n, "flock-dev");
    return { merged: true, auto: false, message: `Merged ${at}` };
  }

  /** The reconnect agent's last tool call: presenting the set (its transcript row). */
  static presentSteps(): Step[] {
    const pulls = [158, 159, 157, 160, 161];
    return [
      { t: "user", text: "Split the reconnect work into pull requests I can review one by one, and show them to me in TeleFlock." },
      bash("gh pr create --fill --base main --head feat/ssh-backoff", ["https://github.com/demo/teleflock/pull/158"], 1400, 0, "Opening the pull requests"),
      {
        t: "tool",
        spec: {
          tool: "present_pull_requests",
          title: "Reliable reconnects",
          args: { title: "Reliable reconnects", pulls, order: pulls, depends_on: [{ pull: 161, after: [160] }], note: "Split the reconnect work so each piece reviews on its own." },
          ms: 2200,
          output: ['Presented 5 pull requests of demo/teleflock to the user for review in TeleFlock: set "ps-reliable" (“Reliable reconnects”).', "Overlap: #157 and #158 both change crates/tf-transport/src/ssh.rs: whichever merges second may conflict."],
        },
      },
      say("The five pull requests are in TeleFlock for your review. #159 is stacked on #158, and #157 and #158 both touch `ssh.rs`, so whichever merges second needs a rebase."),
    ];
  }
}
