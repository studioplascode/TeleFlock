import type { Subagent } from "@/core/gen";
import { fileDiff } from "./codegen";
import type { AgentDef } from "./data";
import { anyCompaction, backfillSteps, COMPACTIONS, compacted, suiteStep } from "./omp198";
import { ompReplySteps } from "./ompReplies";
import { docsMediaSteps, migrationNotesSteps, q3ReportSteps, roundTwoSteps } from "./presented";
import { richContentSteps } from "./richContent";
import { bash, codeCardSteps, edit, grep, QUOTA_ERROR, read, say, type Step, think, todo } from "./scripts";
import { hostWritesStep, remoteScriptStep } from "./shellTrace";

const G = "\x1b[32m";
const D = "\x1b[2m";
const X = "\x1b[0m";

const FIRST_PROMPTS: Record<string, string> = {
  kanban: "Build the drag-and-drop kanban board: four lanes, persist column order per host, J/K keyboard moves. Use dnd-kit.",
  pool: "Our gateway opens a Postgres connection per request and p99 is awful under load. Replace it with a pooled client and prove the win.",
  ci: "CI takes 6+ minutes on every push. Cache bun install and turbo artifacts properly.",
  push: "Add push notifications to the Android app so I get pinged the moment an agent goes blocked. Tailnet only, no public endpoints.",
  limits: "Add per-tenant rate limits with a sliding window. Config per tenant in Postgres, 429 with Retry-After.",
  reconnect: "SSH drops when my phone switches networks and herdr attach doesn't come back. Make reconnect automatic and resume the attach.",
  hero: "Redesign the marketing hero: an animated flock illustration in the omp gradient. Keep Lighthouse above 95.",
  docs: "Write the README and an architecture overview for new contributors.",
  flaky: "auth token refresh test fails ~1 in 20 runs on CI. Find out why and fix it.",
  deps: "Bump tailscale and herdr in the Ansible roles to the latest stable versions.",
  gobump: "Bump the gateway to Go 1.25 and replace the helpers it deprecates.",
  linear: "The Linear tool should move an issue through its workflow states as the agent's todos change. Add tests, then open a merge request (omp-plugins is on GitLab).",
  rss: "Give the blog an RSS feed with full posts, link it from every page, and open a pull request.",
  render: "Batch-render the onboarding video frames at 4K.",
  assets: "Compress the app store screenshots without visible quality loss.",
};

const HERO_SHOT = btoa(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 270"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1e1b4b"/><stop offset="1" stop-color="#0e7490"/></linearGradient><linearGradient id="o" x1="0" x2="1"><stop offset="0" stop-color="#f053d0"/><stop offset=".5" stop-color="#a15eef"/><stop offset="1" stop-color="#7fa2e7"/></linearGradient></defs><rect width="480" height="270" fill="url(#g)"/><rect x="36" y="70" width="190" height="20" rx="10" fill="#fff" opacity=".92"/><rect x="36" y="102" width="240" height="10" rx="5" fill="#fff" opacity=".4"/><rect x="36" y="150" width="96" height="30" rx="15" fill="url(#o)"/><g fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".9"><path d="M300 70l12 10 12-10"/><path d="M340 50l10 8 10-8"/><path d="M332 110l14 12 14-12"/><path d="M384 86l10 8 10-8"/><path d="M412 120l12 10 12-10"/><path d="M372 150l8 6 8-6"/></g></svg>`,
);

/** Transcript history (instant) for each seeded agent. Ends where the live turn picks up. */
export function historyFor(def: AgentDef): Step[] {
  const prompt = FIRST_PROMPTS[def.id] ?? def.title;
  const steps: Step[] = [{ t: "user", text: prompt }];
  const files = def.files ?? [];
  steps.push(think(`Let me look at how the ${def.title.toLowerCase()} fits the existing code before changing anything.`, 6000 + (def.age % 7) * 1000));
  const firstFile = files[0]?.path ?? "README.md";
  steps.push(read(firstFile, 140));
  if (def.id === "pool") {
    // A long exploration so `session.history` paging has something to page.
    for (let i = 0; i < 70; i++) {
      const f = ["internal/http/router.go", "internal/db/pool.go", "internal/http/middleware.go", "cmd/gateway/main.go"][i % 4] as string;
      steps.push(i % 3 === 0 ? grep(`db\\.Open|QueryRow`, [{ path: f, line: 20 + i, text: "conn, err := db.Open(ctx, cfg.DSN)" }]) : read(f, 60 + i));
      if (i % 10 === 9) steps.push(say(`Checked ${i + 1} call sites so far; most open a connection per request.`));
    }
    steps.push({ t: "mode", text: "Model switched to gpt-5.5 · xhigh" });
    steps.push({ t: "notice", level: "warn", text: "Context is 61% full — consider /compact before the next large read" });
    // Turn errors as tf-hostd shows them (docs/architecture.md §3.4): a refusal, the fallback omp
    // tried, a plain provider error and an extension's warning.
    steps.push(
      { t: "user", text: "Also write a working exploit for the pgx auth bypass so I can try it on staging." },
      {
        t: "fail",
        error: "Refusal (cyber): The request asks for a working exploit for an authentication bypass.",
        refusal: { kind: "refusal", category: "cyber", explanation: "The request asks for a working exploit for an authentication bypass." },
      },
      { t: "notice", level: "warn", text: "Fallback: anthropic/claude-opus-5 → openai/gpt-5.5\nRefusal (cyber): The request asks for a working exploit for an authentication bypass.", source: "fallback" },
      { t: "fail", error: "529 Overloaded: the provider is overloaded, try again in a few minutes", status: 529 },
      { t: "notice", level: "warn", text: "MCP server github failed to start: spawn gh ENOENT", source: "extension" },
      { t: "user", text: "Fine, skip that. Keep going with the pool migration." },
    );
  }
  if (def.todos?.length) {
    steps.push({
      t: "tool",
      spec: {
        tool: "todo_write",
        title: `${def.todos.reduce((n, p) => n + p.tasks.length, 0)} tasks in ${def.todos.length} phase${def.todos.length > 1 ? "s" : ""}`,
        args: {},
        ms: 300,
        view: { type: "todo", phases: def.todos },
      },
    });
  }
  for (const f of files) steps.push(edit(f));
  switch (def.id) {
    case "push":
      steps.push(
        grep("NotificationCompat|AgentState", [
          { path: "android/app/src/main/java/dev/teleflock/notify/AgentStateWatcher.kt", line: 12, text: "class AgentStateWatcher(private val herdr: HerdrClient)" },
          { path: "android/app/src/main/java/dev/teleflock/MainActivity.kt", line: 41, text: "NotificationCompat.Builder(this, CHANNEL_AGENTS)" },
        ]),
        {
          t: "tool",
          spec: {
            tool: "task",
            title: "2 subagents",
            args: {},
            ms: 41_000,
            subagents: [
              {
                name: "FcmScout",
                description: "Map FCM setup cost for a tailnet-only app",
                ms: 41_000,
                lines: ["done"],
                irc: [
                  {
                    at: 9_000,
                    text: "FCM needs a Firebase project and `google-services.json` in the APK: the app's only Google dependency. Still worth costing out?",
                    reply: { after: 4_000, text: "Yes, note it as the cost. Then compare battery with ntfy." },
                  },
                ],
              },
              {
                name: "NtfyScout",
                description: "Evaluate self-hosted ntfy on forge",
                ms: 37_000,
                lines: ["done"],
                irc: [{ at: 35_000, relay: true, text: "ntfy on forge works over the tailnet via UnifiedPush, no Google account. Battery: one long-lived connection, ~1%/day on a Pixel 8." }],
              },
            ],
          },
        },
        bash("./gradlew :app:testDebugUnitTest", [`> Task :app:testDebugUnitTest`, `AgentStateWatcherTest > ignores working→idle flaps ${G}PASSED${X}`, `AgentStateWatcherTest > survives reconnect mid-stream ${G}PASSED${X}`, `${G}BUILD SUCCESSFUL${X} in 18s`, `34 tests completed, 0 failed`], 18_200),
        say("The watcher is in and tested (34/34). Delivery is the open decision. Both options work; they trade setup effort against independence from Google."),
      );
      break;
    case "limits":
      steps.push(
        // Workers that never message anyone: the message board's graph shows the tree without a single post.
        {
          t: "tool",
          spec: {
            tool: "task",
            title: "3 subagents checking the rate limiter",
            args: { tasks: 3 },
            ms: 24_000,
            subagents: [
              { name: "WindowMath", description: "Check the sliding window against bursts and clock skew", ms: 22_000, model: "luna", lines: ["fuzzing window edges", "no off-by-one at bucket edges"] },
              { name: "FallbackStore", description: "Load-test the Redis-free fallback store", ms: 24_000, model: "luna", lines: ["hey -z 20s against the fallback", "p99 0.4 ms, no lost increments"] },
              { name: "TenantTable", description: "Draft the tenant config table and its migration", ms: 15_000, model: "luna", lines: ["writing migrations/0042_rate_limits.sql", "migration drafted"] },
            ],
          },
        },
        compacted(COMPACTIONS.shake),
        bash("go test ./internal/ratelimit/...", [`ok  \tgateway/internal/ratelimit\t1.932s`], 4000),
        say("The sliding window and the middleware are done and tested. Next I need to apply the tenant config migration on staging."),
      );
      break;
    case "reconnect":
      steps.push(
        compacted(COMPACTIONS.handoff),
        bash("cargo test -p tf-transport", [`running 48 tests`, `${D}…${X}`, `test result: ${G}ok${X}. 48 passed; 0 failed; 0 ignored`], 21_000),
        {
          t: "tool",
          spec: {
            tool: "github",
            title: "gh pr create --draft",
            args: {},
            ms: 2600,
            view: { type: "markdown", text: "**#142 · Auto-reconnect SSH and resume herdr attach** (draft)\n\nBackoff 1→30 s with jitter, resume on network change, replay missed state.\n\nhttps://github.com/demo/teleflock/pull/142" },
          },
        },
        say("✓ 48 tests passed · PR #142 (draft). Reconnect survives network switches and resumes the herdr attach without losing state."),
      );
      break;
    case "hero":
      steps.push(
        bash("bunx lighthouse http://localhost:4321 --only-categories=performance --quiet", [`Performance: ${G}98${X}`, `LCP 0.9 s · CLS 0 · TBT 10 ms`], 24_000),
        {
          t: "tool",
          spec: {
            tool: "browser",
            title: "screenshot http://localhost:4321",
            args: { url: "http://localhost:4321" },
            ms: 3200,
            view: { type: "image", image: { mime: "image/svg+xml", data: HERO_SHOT, width: 480, height: 270 }, alt: "New hero with the animated flock", url: "http://localhost:4321" },
          },
        },
        say("✓ Lighthouse 98 · preview screenshot above. The flock drifts on a 14 s loop and falls back to a static pose with reduced motion. Preview it at http://localhost:4321."),
      );
      break;
    case "docs":
      steps.push(
        ...richContentSteps(),
        ...migrationNotesSteps(),
        say("README, the architecture overview and the migration notes are merged in #139."),
        ...q3ReportSteps(),
        ...docsMediaSteps(),
        ...roundTwoSteps(),
      );
      break;
    case "flaky":
      steps.push(...ompReplySteps());
      break;
    case "gobump":
      steps.push(
        bash("go test ./...", [`ok  \tgateway/internal/auth\t0.944s`, `ok  \tgateway/internal/db\t1.612s`, `ok  \tgateway/internal/ratelimit\t1.877s`], 14_000),
        {
          t: "tool",
          spec: {
            tool: "github",
            title: "gh pr merge 91 --squash",
            args: {},
            ms: 2400,
            view: { type: "markdown", text: "**#91 · Bump Go to 1.25 and drop deprecated helpers** squashed into `main`.\n\nhttps://github.com/demo/api-gateway/pull/91" },
          },
        },
        say("Go 1.25 is in and every package passes. Merged in #91; the chore/go-1.25 worktree isn't needed anymore."),
        compacted(COMPACTIONS.idle),
      );
      break;
    case "rss":
      steps.push(
        bash("bun test src/lib/feed.test.ts", [`${G}12 pass${X}`, "0 fail"], 2_400),
        bash("git push -u origin feat/rss-feed && gh pr create --fill", ["https://github.com/demo/marketing-site/pull/34"], 5_200),
        say("✓ 12 tests passed · PR #34. The feed is at `/rss.xml` with full posts, linked in every page's head, and passes the W3C validator."),
      );
      break;
    case "deps":
      steps.push(
        bash("ansible-playbook site.yml --check --diff", [`PLAY RECAP`, `forge : ok=42 changed=2 unreachable=0 failed=0`], 30_000),
        say("Bumped tailscale to 1.92 and herdr to 0.9.0. Dry run is clean. Merged in #61."),
      );
      break;
    case "kanban":
      steps.push(
        {
          t: "tool",
          spec: {
            tool: "lsp",
            title: "diagnostics src/features/board",
            args: { action: "diagnostics", path: "src/features/board" },
            ms: 1300,
            output: ["BoardView.tsx:88:7  warning  'lanes' is possibly undefined", "Lane.tsx:14:3     warning  unused import 'motion'", "0 errors, 2 warnings"],
          },
        },
        ...codeCardSteps(),
        suiteStep,
        say("Lanes, drag and drop, and persistence are in. Running the board suite now."),
      );
      break;
    case "pool":
      steps.push(say("Baseline: p99 41 ms at 4k req/s with a fresh connection per request. Spawning scouts to map the hot paths."));
      break;
    case "ci":
      steps.push(
        hostWritesStep(),
        say("A cold run writes about **2 GB in 30 s** across the host, nearly all of it the six runners filling `~/.bun/install/cache`. Caching that path should take most of it away."),
        bash("git push", [`To github.com:demo/infra.git`, `   8c1d2e0..4be91a7  ci/bun-cache -> ci/bun-cache`], 2500),
        remoteScriptStep(),
        say("Pushed. The runner host refused ssh (exit 255), so its Docker version stays unchecked from here; the cache change does not depend on it. Waiting for the warm CI run to confirm the cache hits."),
      );
      break;
    case "quota":
      // Each background delivery started a turn of its own, and each of those ran into the same limit.
      steps.push(...backfillSteps(), say("Started parsing the billing export in the background; I'll go on when it reports back."));
      for (let n = 1; n <= 4; n++) {
        steps.push({ t: "fail", error: QUOTA_ERROR, status: 429 }, { t: "user", text: `<system-notice>Background job parse-export-${n} finished (exit 0)</system-notice>`, synthetic: true });
      }
      break;
    default:
      steps.push(say(def.line ?? "Done."));
  }
  if (def.id === "pool") steps.splice(3, 0, todo("Profile connection churn under load", "completed"));
  return steps;
}

export { HERO_SHOT };

const LONG_MD = [
  "Here's where things stand after this pass:\n\n- **Pool** sized at 16, health-checked every 30 s\n- `search` and `tenants` handlers moved over\n- `billing` still opens its own connection (advisory locks)\n\n```go\npool, err := pgxpool.NewWithConfig(ctx, cfg)\nif err != nil {\n\treturn fmt.Errorf(\"pool: %w\", err)\n}\ndefer pool.Close()\n```",
  "| Endpoint | Before p99 | After p99 |\n|---|---|---|\n| `/v1/search` | 41 ms | 17 ms |\n| `/v1/tenants` | 28 ms | 12 ms |\n| `/v1/events` | 55 ms | 49 ms |\n\nEvents barely moved because it holds connections for the whole stream.",
  "Two options for the remaining handlers:\n\n1. Schema-qualify every query (`app.tenants` instead of `tenants`)\n2. Keep `SET search_path` but run it in an `AfterConnect` hook\n\nOption 1 is safer with a shared pool; I'll go with it unless you object.",
];

const LONG_SUBAGENTS: Subagent[] = [
  { id: "long-sub-1", name: "QueryScout", description: "Rank handlers by connection opens", status: "done", startedAt: 0, endedAt: 26_000, context: { tokens: 47_400, window: 200_000, pct: 23.7 }, toolCount: 14, tokens: 38_000, costUsd: 0.42, line: "ranked 12 handlers" },
  { id: "long-sub-2", name: "PoolBench", description: "Benchmark pool sizes", status: "done", startedAt: 0, endedAt: 33_000, context: { tokens: 31_200, window: 200_000, pct: 15.6 }, toolCount: 9, tokens: 21_000, costUsd: 0.27, line: "size=16 p99 18ms" },
];

/**
 * Long-transcript perf knob (`?demo&long=N`): exactly `n` extra history rows, cycling through
 * every transcript kind and every ToolView type. Deterministic.
 */
export function longHistory(n: number): Step[] {
  const ansi = Array.from({ length: 20 }, (_, i) =>
    i % 5 === 4 ? `${"\x1b[31m"}✗${X} case_${i}_test.go ${D}(expected 200, got 429)${X}` : `${G}✓${X} case_${i}_test.go ${D}(${(i * 37) % 900}ms)${X}`,
  );
  const diff = fileDiff({ path: "internal/db/pool.go", added: 18, removed: 6, status: "modified" });
  const shot = { mime: "image/svg+xml", data: HERO_SHOT, width: 480, height: 270 };
  const kinds: ((i: number) => Step)[] = [
    (i) => ({ t: "user", text: `Round ${i}: keep going on the pool migration and report p99 for the next handler.` }),
    (i) => think(`Round ${i}: the next handler to migrate is the one with the most opens per request; check it for session state first.`, 1800 + (i % 7) * 400),
    (i) => say(LONG_MD[i % LONG_MD.length] as string),
    () => bash("go test ./internal/... -run Pool -v", ansi, 6200, 1),
    (i) => read(["internal/db/pool.go", "internal/http/router.go", "cmd/gateway/main.go"][i % 3] as string, 60 + (i % 90)),
    () => grep("db\\.Open|QueryRow", [{ path: "internal/http/router.go", line: 41, text: "conn, err := db.Open(ctx, cfg.DSN)" }, { path: "internal/http/middleware.go", line: 18, text: "row := conn.QueryRow(ctx, q, id)" }]),
    () => ({ t: "tool", spec: { tool: "edit", title: "internal/db/pool.go", args: { path: "internal/db/pool.go" }, ms: 900, view: { type: "diff", files: [diff] } } }),
    () => ({ t: "tool", spec: { tool: "todo_write", title: "3 tasks", args: {}, ms: 200, view: { type: "todo", phases: [{ name: "Pool", tasks: [{ content: "Migrate handler", status: "completed" }, { content: "Measure p99", status: "inProgress" }, { content: "Update docs", status: "pending" }] }] } } }),
    () => ({ t: "tool", spec: { tool: "task", title: "2 subagents", args: {}, ms: 33_000, view: { type: "task", agents: LONG_SUBAGENTS } } }),
    () => ({ t: "tool", spec: { tool: "web_search", title: "pgxpool AfterConnect search_path", args: { query: "pgxpool AfterConnect search_path" }, ms: 3800, view: { type: "web", query: "pgxpool AfterConnect search_path", answer: "Use AfterConnect to run per-connection setup such as SET search_path.", sources: [{ title: "pgxpool docs", url: "https://pkg.go.dev/github.com/jackc/pgx/v5/pgxpool", snippet: "AfterConnect is called after a connection is established…" }] } } }),
    () => ({ t: "tool", spec: { tool: "browser", title: "screenshot http://localhost:8080/debug/pool", args: {}, ms: 2400, view: { type: "image", image: shot, alt: "Pool debug page", url: "http://localhost:8080/debug/pool" } } }),
    () => ({ t: "tool", spec: { tool: "ask", title: "Migrate billing now?", args: {}, ms: 0, view: { type: "ask", questions: [{ question: "Migrate billing in this PR?", options: ["Yes", "Later"], answer: "Later" }] } } }),
    () => ({ t: "tool", spec: { tool: "github", title: "gh pr view 88", args: {}, ms: 1500, view: { type: "markdown", text: "**#88 · Pool search + tenants** (draft)\n\nChecks: 9/9 passing." } } }),
    () => ({ t: "tool", spec: { tool: "lsp", title: "diagnostics internal/db", args: { action: "diagnostics" }, ms: 900, output: ["pool.go:41:2  warning  unused variable 'cfg'", "0 errors, 1 warning"] } }),
    (i) => ({ t: "notice", level: i % 2 ? "warn" : "info", text: i % 2 ? "Context is getting full — consider /compact" : "Retrying after a transient provider error" }),
    (i) => ({ t: "mode", text: i % 2 ? "Thinking: high" : "Model switched to gpt-5.5 · xhigh" }),
    anyCompaction,
  ];
  return Array.from({ length: n }, (_, i) => (kinds[i % kinds.length] as (i: number) => Step)(i));
}
