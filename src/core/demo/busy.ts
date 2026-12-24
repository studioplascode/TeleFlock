import { bash, edit, grep, read, say, type Step, type SubagentSpec, think } from "./scripts";

/*
 * `?demo&busy=N`: forge::pool coordinates a busy turn, as heavy as a big live omp session. A `task`
 * call runs N subagents in the background for a quarter of an hour: their intent lines come and go,
 * completion estimates, context meters and timers move, they send IRC. Meanwhile the coordinator
 * streams text and makes tool calls, and a second, smaller task starts below. The transcript's scroll
 * lab (scripts/lab/scroll) measures how still the view stays under this load.
 */

/**
 * The `?output=N` page knob: every test run of the busy turn prints N lines (at most 2000) and is one omp
 * traced, whose card shows the script and only the output's last lines; 0: a dozen, as usual.
 */
function outputKnob(): number {
  const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("output");
  return v === null ? 0 : Math.max(0, Math.min(2000, Math.floor(Number(v)) || 0));
}

/** How long the subagents work. */
const BUSY_MS = 15 * 60_000;
/** The first task call started this long before the demo opened: estimates are in, timers run in minutes. */
export const BUSY_BACKDATE_MS = 150_000;
/** A subagent's intent changes this often; every third slot it has none (thinking between calls). */
const LINE_MS = 1_600;

const NAMES = [
  "QueryScout", "PoolBench", "LockAudit", "SchemaDiff", "ReplayTrace", "IndexScan", "CacheProbe", "RetryAudit",
  "TraceDiff", "LatencyMap", "ConnLeak", "TxAudit", "PlanCheck", "VacuumWatch", "ReplicaLag", "BouncerCfg",
  "HealthCheck", "MetricsWire", "DocsPass", "LoadShape", "ErrorBudget", "Backpressure", "DeadlockHunt", "StmtCache",
  "TimeoutAudit", "BatchWriter", "FlakyTests", "MigrationRun", "ConfigAudit", "SlowLog",
];
const VERBS = ["reading", "grep", "editing", "running go test on", "tracing", "benchmarking", "checking", "diffing", "profiling", "linting"];
const FILES = [
  "internal/db/pool.go", "internal/http/router.go", "internal/http/middleware.go", "cmd/gateway/main.go", "internal/db/tx.go",
  "internal/billing/locks.go", "internal/search/shards.go", "internal/tenants/handler.go", "deploy/pgbouncer.ini", "bench/pool_test.go",
];
const IRC_TEXTS = [
  "Found another handler that opens a connection per shard lookup: `/v1/search/suggest`. Rank it with search?",
  "Staging's replica lags **4 s** under the 64-connection run; numbers past 32 are not trustworthy.",
  "The `tx.go` helper leaks a connection when the context is cancelled mid-query. Fixing it in my branch.",
  "Heads-up: billing still takes advisory locks per invoice run. Leaving it on its own connection.",
  "p99 with the pool at 16: **18 ms** (was 41 ms). Writing it up.",
  "Two tests are flaky only under `-race`; they share a package-level pool. Splitting them.",
];

/** The `?busy=N` page knob (subagents of the busy turn), 0 when absent. */
export function busyKnob(): number {
  const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("busy");
  if (v === null) return 0;
  return Math.max(1, Math.min(60, Math.floor(Number(v)) || 24));
}

function busySub(i: number, ms: number, ircFrom: number): SubagentSpec {
  const slots = Math.round(ms / LINE_MS);
  const lines = Array.from({ length: slots }, (_, k) =>
    k % 3 === 2 ? "" : `${VERBS[(i + k) % VERBS.length]} ${FILES[(i * 3 + k) % FILES.length]}${k % 4 === 0 ? ` (pass ${Math.floor(k / 4) + 1})` : ""}`,
  );
  const at = ircFrom + ((i * 7) % 45) * 1_000;
  return {
    name: i < NAMES.length ? (NAMES[i] as string) : `Worker${i + 1}`,
    description: `Audit ${FILES[i % FILES.length]} for per-request connections and pool-unsafe state`,
    ms,
    model: i % 3 === 0 ? "sonnet-5" : "luna",
    lines,
    contextEnd: 60_000 + (i % 7) * 32_000,
    irc: [
      { at, text: IRC_TEXTS[i % IRC_TEXTS.length] as string, reply: i % 2 === 0 ? { after: 2_400, text: "Thanks, noted. Keep going and put it in your summary." } : undefined },
      { at: at + 75_000, text: IRC_TEXTS[(i + 3) % IRC_TEXTS.length] as string },
    ],
  };
}

/**
 * A test run of `lines` output lines; `traced` by omp's shell engine (`BashView.script`), it prints them all
 * at once right before it ends, so its card meets the whole output in one go.
 */
function testRun(r: number, lines: number, traced: boolean): Step {
  const command = "go test ./internal/... -run Pool -count=1";
  const printed = Array.from({ length: lines }, (_, k) => (k % 4 === 3 ? `--- PASS: TestPool/case_${r}_${k} (0.${(k * 37) % 90}s)` : `=== RUN   TestPool/case_${r}_${k}`));
  const step = bash(command, printed, 3_600);
  if (traced && step.t === "tool" && step.spec.view?.type === "bash") {
    const row = { depth: 0, segments: [{ text: "go", style: "cmd" }, { text: command.slice(2), style: "arg" }] };
    step.spec.view.script = { rows: [{ ...row, state: "ok", meta: "3.60s" }], traced: true };
    const running = { rows: [{ ...row, state: "running" as const, active: true }], traced: true, running: true, executing: true };
    step.spec.frames = [{ at: 0, script: running, printed: 0 }, { at: 3_500, script: running, printed: lines }];
  }
  return step;
}

/** One round of the coordinator's own work while the subagents run: text, reads, a test run, an edit. */
function round(r: number, output: number): Step[] {
  const f = FILES[r % FILES.length] as string;
  return [
    say(
      `Round ${r + 1}: ${r % 2 ? "two more handlers" : "the search shards"} now share the pool. ` +
        "The subagents' numbers agree so far: **16 connections** is the knee, and nothing in the hot path holds session state. " +
        (r % 3 === 0 ? "\n\n- `/v1/search` drops from 3 opens per request to none\n- `/v1/tenants` keeps its read-only transaction\n- billing stays on its own connection" : "Next I wire the remaining handlers and re-run the race tests."),
    ),
    read(f, 80 + r),
    testRun(r, output || 8 + (r % 5), output > 0),
    grep("db\\.Open|QueryRow", [{ path: f, line: 20 + r, text: "conn, err := pool.Acquire(ctx)" }]),
    edit({ path: f, added: 6 + (r % 9), removed: 3 + (r % 4), status: "modified" }, "Acquire from the shared pool"),
    think(`Round ${r + 1} done; the next handler is ${FILES[(r + 1) % FILES.length]}.`, 1_800),
  ];
}

/** The busy turn (`?demo&busy=N`), its first step started `BUSY_BACKDATE_MS` before the demo opened. */
export function busyTurn(n: number): Step[] {
  const subs = Array.from({ length: n }, (_, i) => busySub(i, BUSY_MS + i * 7_919, BUSY_BACKDATE_MS + 3_000));
  const steps: Step[] = [
    {
      t: "tool",
      spec: {
        tool: "task",
        title: `${n} subagents auditing the gateway for the pool`,
        intent: "Audit every handler for per-request connections",
        args: { tasks: n },
        ms: BUSY_MS + n * 7_919,
        background: true,
        subagents: subs,
      },
    },
  ];
  const output = outputKnob();
  for (let r = 0; r < 60; r++) {
    steps.push(...round(r, output));
    if (r === 2) {
      // A second, smaller task while the first runs: for a while it is the transcript's last row.
      steps.push({
        t: "tool",
        spec: {
          tool: "task",
          title: "6 subagents load-testing the migrated handlers",
          intent: "Load test the migrated handlers",
          args: { tasks: 6 },
          ms: 4 * 60_000,
          background: true,
          subagents: Array.from({ length: 6 }, (_, i) => ({ ...busySub(n + i, 4 * 60_000 + i * 5_003, 20_000), name: `Load${i + 1}` })),
        },
      });
    }
  }
  return steps;
}
