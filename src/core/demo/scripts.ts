import type { Answer, AskInput, ChangedFile, CompactionItem, ImageRef, McpFailure, NeedsOption, PlanReview, PresentedArtifact, SecretAsk, SettingChange, ShellScript, Subagent, SwipeCard, ToolJob, ToolView, UiKind } from "@/core/gen";
import { fileBody } from "./codegen";
import type { RequestPlan } from "./requestTrace";
import type { Rng } from "./rng";
import { lvWritesStep } from "./shellTrace";

/** A tool call the simulated agent makes. */
export interface ToolSpec {
  tool: string;
  title: string;
  intent?: string;
  args: unknown;
  /** Run time (ms). */
  ms: number;
  /** Output streamed line by line while running (ANSI allowed). */
  output?: string[];
  /** Final rich view. Bash views get their output filled in automatically. */
  view?: ToolView;
  exitCode?: number;
  error?: string;
  /** Files this call changes (edit/write). */
  files?: ChangedFile[];
  /** A failed MCP call (`ToolItem.mcp`): its server and why it failed. */
  mcp?: McpFailure;
  /** An MCP tool as `server/tool` (`ToolItem.label`). */
  label?: string;
  /** Background jobs it leaves running (`ToolItem.jobs`). */
  jobs?: ToolJob[];
  /** A write to omp's settings (`ToolItem.setting`). */
  setting?: SettingChange;
  /** Task tool: subagents that run in parallel during `ms`. */
  subagents?: SubagentSpec[];
  /** omp's async task: the turn goes on while the call runs; its card stays live until `ms` have passed. */
  background?: boolean;
  /** Produce no events while running (quiet detection). */
  silent?: boolean;
  /** `present` (bridge ≥ 2.3.0): the document it showed the user, on the finished row (`ToolItem.artifact`). */
  artifact?: PresentedArtifact;
  /** A traced bash call while it runs: its script view frame by frame (the view's own `script` is the finished one). */
  frames?: ScriptFrame[];
}

/** From `at` ms into a traced bash call's run: omp's script view then, with the first `printed` output lines out. */
export interface ScriptFrame {
  at: number;
  script: ShellScript;
  printed: number;
}

export interface SubagentSpec {
  name: string;
  description: string;
  ms: number;
  model?: string;
  lines: string[];
  /** How it ends when `ms` have passed: default `done`; `parked` is omp's idle park, as older hostds reported a finished agent. */
  end?: "failed" | "aborted" | "parked";
  /** omp IRC with the parent while the task runs (ms after it starts). */
  irc?: IrcSpec[];
  /** Its own subagents (omp names them `<name>.<child>`), each starting its `after` ms into this one's run. */
  children?: SubagentSpec[];
  /** A nested subagent's start, ms into its parent's run (default 0). */
  after?: number;
  /** Its context tokens when the run ends (default ~47K); above its model's window it is a model omp lists too small (luna: 272K). */
  contextEnd?: number;
}

/** A subagent → parent IRC message, optionally answered by the parent (`write agent://<name>`). */
export interface IrcSpec {
  at: number;
  text: string;
  /** omp's automatic relay of the subagent's final answer, not a hand-written message. */
  relay?: boolean;
  /** Sent to every live agent (`agent://all`): the parent gets it as one of its legs. */
  broadcast?: boolean;
  reply?: { after: number; text: string };
}

export interface UiSpec {
  kind: UiKind;
  /** NeedsYou kind override (approvals are `select` UIs with `approval` needs). */
  needs?: "ask" | "approval" | "planReview" | "confirm" | "input";
  title: string;
  message?: string;
  /** `NeedsYou.detail`: a second line under the question (omp's own dialogs: the change an approval makes). */
  detail?: string;
  /** `NeedsYou.context` when set: `""` for omp's own approvals and confirms, which have nothing the agent wrote before them. */
  context?: string;
  options: NeedsOption[];
  allowOther?: boolean;
  allowChat?: boolean;
  initial?: string;
  plan?: PlanReview;
  command?: string;
  /** The tool call shown while waiting (ask tool / gated bash). */
  tool?: ToolSpec;
  /**
   * omp's ask with several questions: one dialog per question in turn (`UiRequest.step`, Back from
   * the second on); this spec's own kind, message and options are unused. `then` runs after the last.
   */
  questions?: AskQuestionSpec[];
  /**
   * A prompt only the agent's terminal answers (omp's own dialog on a bridge older than 2.3.0, as tf-hostd
   * infers it): Needs you `blocked` with `message` and `detail`, not answerable in the app and no session
   * dialog; the tool row runs meanwhile. The agent's terminal shows omp's dialog: `message`, the `shows` line
   * and `options` with `options[initial]` highlighted; there ↑/↓ move, Enter answers with the highlighted
   * option, Esc cancels. `needs` stays the answer's kind (an approval: allowed or denied).
   */
  terminal?: { initial: number; shows: string };
  /** The agent asks for a secret (`request_secret`, §3.38): a confirm with no options whose answer is a masked text. */
  secret?: SecretAsk;
  /**
   * omp's ask form (bridge ≥ 2.9.0) asked through `questions`: each question offers Skip, Send answers so
   * far once one has an answer (`step.canSkip`, `canFinish`, `answered`), a question with a `card` is a
   * `<booldeck>` card, which takes a note (bridge ≥ 2.13.0). `then` gets a skipped question's answer as
   * `skip: true`, and each card's with its `note`.
   */
  form?: boolean;
  /** The pictures the form's text shows (`![alt](media:<n>)`), as `data:` URLs (`UiRequest.media`). */
  media?: string[];
}

/** One question of a multi-question ask. */
export interface AskQuestionSpec {
  /** `editor`: a text field, with its `input` and no options. */
  kind: "select" | "multiSelect" | "editor";
  message: string;
  options: NeedsOption[];
  /** What the text field takes (`step.input`, bridge ≥ 2.13.0). */
  input?: AskInput;
  allowOther?: boolean;
  /** The form's text before the question, as Markdown (`about`), shown after what the agent wrote. */
  about?: string;
  /** A `<booldeck>` card: its two sides (option ids) and its content. */
  card?: SwipeCard;
}

export type Step =
  | { t: "user"; text: string; author?: string; steering?: boolean; synthetic?: boolean; images?: ImageRef[] }
  /** `unseen`: nothing of the thought comes before it is over, then the whole reply at once. `title`: `ThinkingItem.title`. */
  | { t: "think"; ms: number; text: string; unseen?: boolean; title?: string }
  | { t: "say"; text: string }
  | { t: "tool"; spec: ToolSpec }
  | { t: "todo"; task: string; status: "pending" | "inProgress" | "completed" | "abandoned" | "blocked" }
  /** `all`: each question's answer, in order (one for a single question; a cancel or chat ends the ask early). */
  | { t: "ui"; ui: UiSpec; then: (a: Answer, all: Answer[]) => Step[] }
  | { t: "notice"; level: "info" | "warn" | "error"; text: string; source?: string }
  /** A turn that failed without text: a provider error (`status`: HTTP) or a refusal. */
  | { t: "fail"; error: string; status?: number; refusal?: { kind: string; category?: string; explanation?: string } }
  | { t: "mode"; text: string }
  /** omp made room in the model's context. */
  | { t: "compacted"; item: Omit<CompactionItem, "id" | "at"> }
  /** omp waits `ms` before its next attempt at a provider error (`OmpInfo.retry`). */
  | { t: "retry"; kind: "rateLimit" | "usageLimit" | "overloaded" | "other"; attempt: number; max: number; ms: number; error: string }
  /** Nothing to see for a while; `request`: what its provider request does meanwhile (default: no answer yet). */
  | { t: "wait"; ms: number; request?: RequestPlan };

// ------------------------------------------------------------------ builders

export const opt = (id: string, extra: Partial<NeedsOption> = {}): NeedsOption => ({
  id,
  label: extra.label ?? id,
  recommended: false,
  tone: "neutral",
  ...extra,
});

const G = "\x1b[32m";
const R = "\x1b[31m";
const Y = "\x1b[33m";
const D = "\x1b[2m";
const B = "\x1b[1m";
const X = "\x1b[0m";

export function bash(command: string, output: string[], ms: number, exitCode = 0, intent?: string): Step {
  return {
    t: "tool",
    spec: {
      tool: "bash",
      title: command,
      intent,
      args: { command },
      ms,
      output,
      exitCode,
      view: { type: "bash", command, output: "", exitCode, background: false, timedOut: false },
      error: exitCode === 0 ? undefined : `exit code ${exitCode}`,
    },
  };
}

/** An omp `eval` call: one cell of Python (`py`) or JavaScript (`js`) code, its `output` printed line by line while it runs. */
export function evalCell(language: "py" | "js", title: string, code: string, output: string[], ms: number, view?: ToolView): Step {
  return { t: "tool", spec: { tool: "eval", title, args: { language, code, title }, ms, output, view } };
}

export function read(path: string, lines = 88): Step {
  return {
    t: "tool",
    spec: {
      tool: "read",
      title: path,
      args: { path },
      ms: 400,
      view: { type: "read", path, range: `1-${lines}`, lines, preview: fileBody(path, 14), lang: path.split(".").pop() },
    },
  };
}

export function grep(query: string, hits: { path: string; line: number; text: string }[]): Step {
  const files = new Set(hits.map((h) => h.path)).size;
  return {
    t: "tool",
    spec: {
      tool: "grep",
      title: query,
      args: { pattern: query },
      ms: 700,
      view: { type: "search", query, matches: hits.length, files, hits },
    },
  };
}

export function edit(file: ChangedFile, intent?: string): Step {
  return {
    t: "tool",
    spec: {
      tool: file.status === "added" ? "write" : "edit",
      title: file.path,
      intent,
      args: { path: file.path },
      ms: 900,
      files: [file],
    },
  };
}

export function think(text: string, ms = 2500): Step {
  return { t: "think", ms, text };
}

export function say(text: string): Step {
  return { t: "say", text };
}

export function todo(task: string, status: "pending" | "inProgress" | "completed" | "abandoned" | "blocked"): Step {
  return { t: "todo", task, status };
}

// ------------------------------------------------------------------ per-agent turns

const BOARD_TESTS = [
  `${G}❯${X} bun test src/board`,
  `bun test v1.4.3`,
  ``,
  `${G}✓${X} columns.test.ts ${D}(6)${X}`,
  `${G}✓${X} persist.test.ts ${D}(9)${X}`,
  `${G}✓${X} drag-drop.test.ts ${D}(12)${X}`,
  `${R}✗${X} keyboard-move.test.ts ${D}(2/6)${X}`,
  `  ${R}●${X} moves a card down with Shift+J ${D}— expected index 2, got 3${X}`,
  `${G}✓${X} lane-order.test.ts ${D}(4)${X}`,
  `${Y}●${X} a11y.test.ts ${D}(0/3) running…${X}`,
  ``,
  `${B}31/40 passing${X} ${D}· 9 failed · 1.82s${X}`,
];

const BOARD_TESTS_GREEN = [
  `${G}❯${X} bun test src/board`,
  `bun test v1.4.3`,
  ``,
  `${G}✓${X} columns.test.ts ${D}(6)${X}`,
  `${G}✓${X} persist.test.ts ${D}(9)${X}`,
  `${G}✓${X} drag-drop.test.ts ${D}(12)${X}`,
  `${G}✓${X} keyboard-move.test.ts ${D}(6)${X}`,
  `${G}✓${X} lane-order.test.ts ${D}(4)${X}`,
  `${G}✓${X} a11y.test.ts ${D}(3)${X}`,
  ``,
  `${G}${B}40 pass${X} ${D}· 0 fail · 112 expect() calls · 1.64s${X}`,
];

/** `moveCard`, tried on a sample lane (kanban's history, `codeCardSteps`). */
const MOVE_CHECK = `const lane = ["a", "b", "c", "d"];
const moveCard = (cards, key, dir) => {
  const from = cards.indexOf(key);
  const next = cards.filter((k) => k !== key);
  next.splice(Math.max(0, Math.min(next.length, from + dir)), 0, key);
  return next;
};
for (const [key, dir] of [["c", 1], ["d", 1], ["a", -1]]) {
  console.log(\`\${key} \${dir > 0 ? "↓" : "↑"}\`, moveCard(lane, key, dir).join(" "));
}`;

const SLOWEST_TESTS = `import json
from pathlib import Path
from statistics import median

runs = json.loads(Path("coverage/board-timings.json").read_text())
slowest = sorted(runs, key=lambda r: r["ms"], reverse=True)[:3]
for r in slowest:
    print(f"{r['file']:<24} {r['ms']:>7.1f} ms  ({r['tests']} tests)")
print(f"median {median(r['ms'] for r in runs):.1f} ms across {len(runs)} files")`;

const BOARD_SHOT_CODE = `const tab = await browser.open("http://localhost:5173/board");
await tab.press("Shift+J");
const shot = await tab.screenshot({ selector: "[data-board]" });
console.log(\`\${shot.width}×\${shot.height} → \${shot.path}\`);`;

const BOARD_SHOT = btoa(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 270"><rect width="480" height="270" fill="#101018"/><g font-family="sans-serif" font-size="11" font-weight="600" fill="#9a9aad"><text x="20" y="26">Backlog</text><text x="136" y="26">Doing</text><text x="252" y="26">Review</text><text x="368" y="26">Done</text></g><g fill="#1b1b25"><rect x="12" y="36" width="104" height="222" rx="10"/><rect x="128" y="36" width="104" height="222" rx="10"/><rect x="244" y="36" width="104" height="222" rx="10"/><rect x="360" y="36" width="104" height="222" rx="10"/></g><g fill="#2c2c3b"><rect x="20" y="46" width="88" height="36" rx="7"/><rect x="20" y="90" width="88" height="36" rx="7"/><rect x="136" y="46" width="88" height="36" rx="7"/><rect x="252" y="46" width="88" height="36" rx="7"/><rect x="368" y="46" width="88" height="36" rx="7"/><rect x="368" y="90" width="88" height="36" rx="7"/></g><rect x="136" y="90" width="88" height="36" rx="7" fill="#a35cf0"/><rect x="136" y="90" width="88" height="36" rx="7" fill="none" stroke="#e9dcff" stroke-width="1.5"/></svg>`,
);

/**
 * Code in tool cards (eval cells in Python and JavaScript, one returning a screenshot, and a long
 * bash one-liner), for kanban's history: instant rows, so the live demo's timeline stays as it was.
 */
export function codeCardSteps(): Step[] {
  return [
    evalCell("js", "Try moveCard on a sample lane", MOVE_CHECK, ["c ↓ a b d c", "d ↓ a b c d", "a ↑ a b c d"], 1800),
    bash(
      'rg -n --no-heading "moveCard\\(" src/features/board | cut -d: -f1 | sort | uniq -c | sort -rn && git diff --stat -- src/features/board | tail -1',
      ["      2 src/features/board/keyboard.ts", "      1 src/features/board/BoardView.tsx", "      1 src/features/board/keyboard-move.test.ts", " 1 file changed, 14 insertions(+), 7 deletions(-)"],
      1400,
      0,
      "Where moveCard is called, and what changed",
    ),
    evalCell(
      "py",
      "Rank the slowest board tests",
      SLOWEST_TESTS,
      [
        `${"drag-drop.test.ts".padEnd(24)} ${"412.0".padStart(7)} ms  (12 tests)`,
        `${"persist.test.ts".padEnd(24)} ${"288.4".padStart(7)} ms  (9 tests)`,
        `${"keyboard-move.test.ts".padEnd(24)} ${"201.7".padStart(7)} ms  (6 tests)`,
        "median 141.2 ms across 6 files",
      ],
      3200,
    ),
    evalCell("js", "Screenshot the board after Shift+J", BOARD_SHOT_CODE, ["960×540 → /tmp/omp/board.png"], 2600, {
      type: "image",
      image: { mime: "image/svg+xml", data: BOARD_SHOT, width: 480, height: 270 },
      alt: "Board after Shift+J",
      url: "http://localhost:5173/board",
    }),
  ];
}

export function kanbanTurn(): Step[] {
  return [
    bash("bun test src/board", BOARD_TESTS, 9000, 1, "Run the board suite after the persistence change"),
    think(
      "keyboard-move fails only for Shift+J at the end of a lane. The move handler computes the target index before removing the card from its old position, so moving down skips one slot. Fix: remove first, then clamp the insertion index.",
      5200,
    ),
    read("src/features/board/keyboard.ts", 74),
    grep("moveCard\\(", [
      { path: "src/features/board/keyboard.ts", line: 31, text: "moveCard(lanes, key, dir)" },
      { path: "src/features/board/BoardView.tsx", line: 88, text: "onMove={(k, d) => moveCard(lanes, k, d)}" },
      { path: "src/features/board/keyboard-move.test.ts", line: 12, text: "expect(moveCard(l, 'a', 1)).toEqual(…)" },
    ]),
    edit({ path: "src/features/board/keyboard.ts", added: 14, removed: 7, status: "modified" }, "Remove before insert; clamp the index"),
    say("The off-by-one was in `moveCard`: it computed the destination **before** removing the card, so Shift+J skipped a slot at lane ends. Re-running the suite."),
    bash("bun test src/board", BOARD_TESTS_GREEN, 7000, 0),
    todo("Keyboard move (J/K + Shift)", "completed"),
    todo("Card flight animation", "inProgress"),
    think("Card flights: give every card a stable layoutId derived from the agent key, and wrap lanes in one LayoutGroup so a column change animates across lanes.", 3200),
    edit({ path: "src/features/board/AgentCard.tsx", added: 62, removed: 8, status: "modified" }, "Shared-layout card flights"),
    edit({ path: "src/features/board/BoardView.tsx", added: 9, removed: 3, status: "modified" }),
    bash("bun run typecheck", [`${G}❯${X} bun run typecheck`, `$ tsc -b --noEmit`, `${D}Done in 4.1s${X}`], 4500),
    todo("Card flight animation", "completed"),
    todo("a11y announcements", "inProgress"),
    edit({ path: "src/features/board/announce.ts", added: 38, removed: 0, status: "added" }, "Live-region announcements for moves"),
    todo("a11y announcements", "completed"),
    todo("Reduced-motion fallbacks", "inProgress"),
    edit({ path: "src/features/board/Lane.tsx", added: 11, removed: 2, status: "modified" }),
    todo("Reduced-motion fallbacks", "completed"),
    bash("bun test src/board", BOARD_TESTS_GREEN, 6000, 0),
    say(
      "Board is done: keyboard moves, card flights and a11y announcements, with all 40 tests green.\n\n| Area | Change |\n|---|---|\n| Keyboard | `moveCard` removes before inserting; Shift+J/K clamp at lane ends |\n| Motion | Cards share `layoutId`s, so lane changes fly instead of jumping |\n| a11y | Moves are announced in a polite live region |\n| Reduced motion | Flights become cross-fades |\n\nTypecheck is clean.",
    ),
  ];
}

export function poolTurn(): Step[] {
  return [
    {
      t: "tool",
      spec: {
        tool: "task",
        title: "7 subagents exploring query hot paths",
        intent: "Parallel investigation of where connections churn",
        args: { tasks: 7 },
        ms: 34_000,
        subagents: [
          {
            name: "QueryScout",
            description: "Rank handlers by connection opens per request",
            ms: 26_000,
            model: "sonnet-5",
            lines: ["reading internal/http/router.go", "tracing db.Open call sites", "12 handlers open a fresh conn", "ranking by p99 contribution"],
            irc: [
              {
                at: 6_000,
                text: "Heads-up: `/v1/search` opens **3 connections per request** (one per shard lookup). Rank it per request or per open?",
                reply: { after: 2_600, text: "Per request: that's what the pool has to absorb. Keep the 3× in a column so I can quote it." },
              },
            ],
          },
          {
            name: "PoolBench",
            description: "Benchmark pgxpool sizes 8/16/32 against staging replica",
            ms: 33_000,
            model: "sonnet-5",
            lines: ["go test -bench Pool -benchtime 10s", "size=8 p99 41ms", "size=16 p99 18ms", "size=32 p99 17ms (diminishing)"],
            irc: [
              {
                at: 11_000,
                text: "Staging caps `max_connections` at **50**. Two pods × 32 would trip it. Bench 64 anyway?",
                reply: { after: 3_200, text: "No, stop at 32. Prod has 100 shared by two pods, so 16 per pod is the realistic target." },
              },
              {
                at: 15_300,
                broadcast: true,
                text: "Staging is shared: **keep your connections ≤ 16** until my sweep is done (~12 s). A 64-connection run already tripped `max_connections`.",
              },
              // The all-clear once its sweep is in: by then only Main and the sweep itself are still running to get it.
              { at: 27_000, broadcast: true, text: "Sweep is in and staging is free again: back to your usual connection counts." },
              { at: 31_500, relay: true, text: "Done. size=8 → p99 41 ms, **size=16 → 18 ms**, size=32 → 17 ms. 16 is the knee." },
            ],
            // Its sweep runs one subagent per pool size: staging refuses the 64 run (a failed
            // grandchild under a sweep that still finishes), then a summary charts the rest.
            children: [
              {
                name: "Sweep",
                description: "Run the size sweep, one benchmark per pool size",
                after: 1_500,
                ms: 26_000,
                model: "luna",
                contextEnd: 294_000,
                lines: ["spawning one bench per size", "size=64 refused by staging", "size=16 and size=32 measured", "sweep done: 16 is the knee"],
                children: [
                  { name: "Size16", description: "Bench a 16-connection pool for 10 s", after: 1_000, ms: 14_000, model: "luna", lines: ["go test -bench 'Pool/16' -benchtime 10s", "p99 18ms at 1.2k RPS"] },
                  { name: "Size32", description: "Bench a 32-connection pool for 10 s", after: 1_500, ms: 16_000, model: "luna", lines: ["go test -bench 'Pool/32' -benchtime 10s", "p99 17ms at 1.2k RPS"] },
                  { name: "Size64", description: "Bench a 64-connection pool for 10 s", after: 2_000, ms: 7_000, model: "luna", end: "failed", lines: ["go test -bench 'Pool/64' -benchtime 10s", "staging refused: too many clients (max_connections 50)"] },
                ],
              },
              { name: "Summary", description: "Chart p99 per pool size for the PR", after: 28_500, ms: 4_000, model: "luna", lines: ["plotting p99 per size", "chart written to bench/pool.svg"] },
            ],
          },
          {
            name: "LockAudit",
            description: "Check for session-level state that breaks pooling",
            ms: 21_000,
            model: "luna",
            contextEnd: 376_242,
            lines: ["grep SET LOCAL / advisory locks", "2 handlers use SET search_path", "both can switch to schema-qualified names"],
            irc: [
              {
                at: 15_500,
                text: "`billing` takes `pg_advisory_lock` per invoice run. A pooled conn would carry the lock into the next request.\n\nFlagging so billing stays out of this PR.",
                reply: { after: 1_800, text: "Thanks, billing stays on its own connection for now." },
              },
            ],
          },
          // Quick ones that end every way a subagent can, so the panel's completed group has a mix to collapse.
          { name: "SchemaDiff", description: "Diff tenant schemas for search_path drift", ms: 5_000, model: "luna", lines: ["pg_dump --schema-only", "no drift across 14 tenants"] },
          { name: "ReplayTrace", description: "Replay last week's slow-query trace against a pool", ms: 8_000, model: "luna", end: "failed", lines: ["loading trace.ndjson", "staging replica refused: too many clients"] },
          { name: "StaleProbe", description: "Probe idle-in-transaction sessions", ms: 6_000, model: "luna", end: "aborted", lines: ["querying pg_stat_activity", "stopped: superseded by LockAudit"] },
          { name: "IndexScan", description: "List indexes the pool migration touches", ms: 4_000, model: "luna", end: "parked", lines: ["scanning migrations/", "9 indexes, none affected"] },
        ],
      },
    },
    think("16 connections gives most of the win. Search and tenants dominate opens; billing uses advisory locks so it should move last.", 3800),
    say("Findings: **12 handlers** open a fresh connection per request. A pool of **16** cuts p99 from 41 ms to 18 ms on the staging replica; 32 barely helps. Two handlers rely on `SET search_path`, which I can make schema-qualified."),
    {
      t: "ui",
      ui: {
        kind: "multiSelect",
        needs: "ask",
        title: "Question",
        message: "Which endpoints should move to the pool in this PR?",
        options: [
          opt("/v1/search", { recommended: true, description: "Hottest path: 61% of connection opens", tone: "primary" }),
          opt("/v1/tenants", { recommended: true, description: "22% of opens, no session state" }),
          opt("/v1/events", { description: "Streaming endpoint; holds conns longer" }),
          opt("/v1/billing", { description: "Uses advisory locks; needs care" }),
        ],
        allowOther: true,
        allowChat: true,
        tool: { tool: "ask", title: "Which endpoints first?", args: {}, ms: 0 },
      },
      then: (a) => [
        say(a.chat ? "Sure, let's talk it through. My default would be search + tenants first." : `Moving ${a.choices.length ? a.choices.map((c) => `\`${c}\``).join(", ") : "the hot paths"} to the pool.`),
        todo("Map query hot paths", "completed"),
        todo("pgxpool client with health checks", "inProgress"),
        edit({ path: "internal/db/pool.go", added: 48, removed: 12, status: "modified" }, "Health-checked pgxpool with 16 conns"),
        todo("pgxpool client with health checks", "completed"),
        todo("Wire pool into handlers", "inProgress"),
        edit({ path: "internal/http/router.go", added: 22, removed: 31, status: "modified" }),
        bash("go test ./internal/db/... ./internal/http/...", [`ok  \tgateway/internal/db\t2.114s`, `ok  \tgateway/internal/http\t3.870s`], 8000),
        todo("Wire pool into handlers", "completed"),
        todo("Load test p99", "inProgress"),
        {
          t: "tool",
          spec: {
            tool: "task",
            title: "2 subagents load-testing the pool",
            intent: "Load test p99 against the local gateway (dev server on :8080)",
            args: { tasks: 2 },
            ms: 150_000,
            // Minutes long, as a real load test is: long enough for their own estimates to tell time left.
            subagents: [
              {
                name: "LoadTest",
                description: "Drive /v1/search with 64 connections for 2 minutes",
                ms: 146_000,
                model: "luna",
                lines: ["hey -z 120s -c 64 http://127.0.0.1:8080/v1/search?q=flock", "warming up: 3.9k req/s", "steady at 4.2k req/s, p99 17.8 ms", "done: 4182 req/s, p99 17.6 ms, all 200"],
              },
              {
                name: "PoolWatch",
                description: "Sample db_pool_* every second while the load runs",
                ms: 140_000,
                model: "luna",
                lines: ["polling /debug/pool every second", "11 to 16 of 16 conns in use, acquire under 2 ms", "peak 16 of 16 for 40 ms, no timeouts", "no acquire timeouts in 2 minutes"],
              },
            ],
          },
        },
        todo("Load test p99", "completed"),
        todo("Docs", "completed"),
        say("p99 is now **17.6 ms** (was 41 ms) at 4.2k req/s. The pool is health-checked every 30 s and exposes `db_pool_*` metrics. Ready for review; preview the dev server at http://localhost:8080/debug/pool."),
      ],
    },
  ];
}

/** ci opens mid-run on a traced bash call (`LV_BACKDATE_MS` in), then waits for the warm CI run. */
export function ciTurn(): Step[] {
  return [
    lvWritesStep(),
    say("That window measured nothing: VM 102 has no LV on this host (`readlink` found no device), and `dmsetup` lists disks for VMs 101, 103, 104, 112 and 113. The runners are VMs 112 and 113; I'll measure those during the warm run."),
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: "gh run watch 9127 --exit-status",
        intent: "Wait for the warm CI run",
        args: { command: "gh run watch 9127 --exit-status" },
        ms: 128_000,
        silent: true,
        output: [
          `${G}✓${X} ci/bun-cache CI · 9127`,
          `Triggered via push about 2 minutes ago`,
          ``,
          `${B}JOBS${X}`,
          `${G}✓${X} build in 1m48s (ID 51122)`,
          `  ${G}✓${X} Restore bun cache ${D}(hit: 412 MB)${X}`,
          `  ${G}✓${X} Restore turbo cache ${D}(89/91 tasks cached)${X}`,
          `  ${G}✓${X} bun install --frozen-lockfile ${D}0.9s${X}`,
          `  ${G}✓${X} turbo run build test ${D}41s${X}`,
        ],
        view: { type: "bash", command: "gh run watch 9127 --exit-status", output: "", exitCode: 0, background: false, timedOut: false },
        exitCode: 0,
      },
    },
    say("Warm run finished in **1m48s** (was 6m12s): bun cache hit 412 MB, 89/91 turbo tasks cached."),
    todo("Verify a warm run", "completed"),
    {
      t: "ui",
      ui: {
        kind: "confirm",
        needs: "confirm",
        title: "Open a draft PR?",
        message: "Push ci/bun-cache and open a draft PR against main?",
        options: [opt("Yes", { tone: "primary", recommended: true }), opt("No")],
      },
      then: (a) =>
        a.choices.includes("Yes")
          ? [
              bash("git push -u origin ci/bun-cache", [`To github.com:demo/infra.git`, ` * [new branch]      ci/bun-cache -> ci/bun-cache`, `branch 'ci/bun-cache' set up to track 'origin/ci/bun-cache'.`], 3000),
              {
                t: "tool",
                spec: {
                  tool: "github",
                  title: "gh pr create --draft",
                  args: { draft: true },
                  ms: 2500,
                  view: { type: "markdown", text: "**#64 · Cache bun install + turbo artifacts in CI** (draft)\n\nCuts warm CI from 6m12s to 1m48s.\n\nhttps://github.com/demo/infra/pull/64" },
                },
              },
              say("Opened draft PR **#64**."),
            ]
          : [say("OK, leaving the branch local. It's ready whenever you want to push.")],
    },
  ];
}

/** The error omp's provider answered with while a usage window is used up (what the demo's `quota` agent waits out). */
export const QUOTA_ERROR = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}} retry-after-ms=294000`;

/** `quota`: its provider answered 429; omp waits 4:54 before it tries again, then the turn goes on. */
export function quotaTurn(): Step[] {
  return [
    { t: "retry", kind: "rateLimit", attempt: 1, max: 10, ms: 294_000, error: QUOTA_ERROR },
    think("The window is back. Continuing with the tenant totals backfill.", 3000),
    say("Backfilled **14 tenants** from the billing export; totals match the invoices to the cent."),
    todo("Verify totals against invoices", "completed"),
  ];
}

export const PUSH_ASK: UiSpec = {
  kind: "select",
  needs: "ask",
  title: "Question",
  message: "How should notifications reach your phone?",
  options: [
    opt("ntfy on your tailnet", { recommended: true, tone: "primary", description: "Self-hosted on forge. No Google account, and it never leaves Tailscale." }),
    opt("Firebase Cloud Messaging", { description: "Best battery life, but needs a Google project and a public push path." }),
    opt("UnifiedPush", { description: "Pick a distributor per device. More moving parts." }),
  ],
  allowOther: true,
  allowChat: true,
  tool: { tool: "ask", title: "How should notifications reach your phone?", args: {}, ms: 0 },
};

export function pushAfter(a: Answer): Step[] {
  if (a.cancel) return [{ t: "notice", level: "warn", text: "Question dismissed" }, say("No problem: I'll stop here. The watcher and tests are in; the delivery transport is still open.")];
  if (a.chat) return [say("Happy to talk it through. The short version: ntfy keeps everything on your tailnet, FCM is the most battery-friendly but needs Google, UnifiedPush is flexible but more setup. What matters most to you?")];
  const choice = a.text ?? a.choices[0] ?? "ntfy on your tailnet";
  const fcm = choice.startsWith("Firebase");
  return [
    say(`Going with **${choice}**.`),
    todo("Pick a delivery transport", "completed"),
    todo("Notification actions: Answer, Open terminal", "inProgress"),
    edit({ path: "android/app/src/main/java/dev/teleflock/notify/NotifyModule.kt", added: fcm ? 64 : 41, removed: 6, status: "modified" }, fcm ? "FCM messaging service" : "ntfy subscription over the tailnet"),
    edit({ path: "android/app/build.gradle.kts", added: fcm ? 4 : 2, removed: 0, status: "modified" }),
    bash(
      "./gradlew :app:testDebugUnitTest",
      [`> Task :app:compileDebugKotlin`, `> Task :app:testDebugUnitTest`, ``, `AgentStateWatcherTest > emits on blocked ${G}PASSED${X}`, `AgentStateWatcherTest > ignores working→idle flaps ${G}PASSED${X}`, `NotifyModuleTest > action buttons ≤ 3 ${G}PASSED${X}`, ``, `${G}BUILD SUCCESSFUL${X} in 21s`, `37 tests completed, 0 failed`],
      14_000,
    ),
    todo("Notification actions: Answer, Open terminal", "completed"),
    todo("Deep-link into the agent session", "inProgress"),
    edit({ path: "android/app/src/main/java/dev/teleflock/notify/DeepLink.kt", added: 27, removed: 0, status: "added" }),
    todo("Deep-link into the agent session", "completed"),
    say(`Push is wired end to end via ${choice}: blocked agents raise a notification with **Answer** and **Open terminal** actions, and tapping it deep-links into the session. 37/37 tests pass.`),
  ];
}

export const LIMITS_APPROVAL: UiSpec = {
  kind: "select",
  needs: "approval",
  title: "Allow bash?",
  message: "Allow tool: bash\n\nbun run db:migrate --env staging",
  command: "bun run db:migrate --env staging",
  options: [
    opt("Allow once", { tone: "primary", recommended: true }),
    opt("Allow for session"),
    opt("Deny", { tone: "danger" }),
  ],
  tool: {
    tool: "bash",
    title: "bun run db:migrate --env staging",
    intent: "Apply the rate-limit table on staging",
    args: { command: "bun run db:migrate --env staging" },
    ms: 0,
  },
};

export function limitsAfter(a: Answer): Step[] {
  const allowed = !a.cancel && a.choices.some((c) => c.startsWith("Allow"));
  if (!allowed) {
    return [
      { t: "notice", level: "warn", text: "Tool call denied: bun run db:migrate --env staging" },
      say("Understood, I won't touch staging. I generated `migrations/0042_rate_limits.sql` so you can apply it yourself; everything else is tested locally."),
      todo("Run staging migration", "abandoned"),
    ];
  }
  return [
    bash(
      "bun run db:migrate --env staging",
      [`$ drizzle-kit migrate --config staging.config.ts`, `Reading migrations from ./migrations`, `Applying 0042_rate_limits.sql … ${G}done${X} ${D}(212ms)${X}`, `${G}✓${X} 1 migration applied`],
      6000,
    ),
    todo("Run staging migration", "completed"),
    todo("Load test", "inProgress"),
    bash(
      "k6 run load/rate-limits.js --vus 200 --duration 45s",
      [`running (0m45.0s), 000/200 VUs, 18342 complete iterations`, `✓ status is 200 or 429`, `✓ 429 only after quota`, `http_req_duration..: avg=9.1ms p(95)=21.4ms`, `rate_limited.......: 31.22% ✓ 5727`],
      45_000,
    ),
    todo("Load test", "completed"),
    say("Rate limits are live on staging: tenants get a **sliding 60 s window**, over-quota requests return `429` with `Retry-After`, and p95 stays at 21 ms under 200 VUs."),
  ];
}

// ------------------------------------------------------------------ follow-ups & generic turns

const PLAN = `# Plan: offline snapshot cache

1. **Cache** the last \`HostState\` per host in \`data_dir/cache/<host>.json\` on every snapshot (debounced 2 s).
2. **Boot** from cache: emit it as a stale snapshot before the live link is up.
3. **UI**: desaturate stale cards and shimmer while reconnecting; show "last seen".
4. **Tests**: cache round-trip, stale→live transition, corrupt cache ignored.

One file per host, written whole and renamed into place:

\`\`\`json
{ "schema": 2, "host": "forge", "savedAt": "2026-10-02T08:14:55Z", "revision": 4182, "agents": { "kanban": { "state": "working" } } }
\`\`\`

Risks: cache size with large boards (cap 2 MB), clock skew in "last seen".`;

/** Questions the director injects so the Needs-you lane keeps cycling through every dialog kind. */
export function injectedAsk(kind: number, agentName: string): Step {
  switch (kind % 5) {
    case 0:
      return {
        t: "ui",
        ui: {
          kind: "planReview",
          needs: "planReview",
          title: "Review plan",
          message: "Approve the plan to start implementing.",
          plan: { title: "Offline snapshot cache", content: PLAN, path: `.omp/plans/${agentName}.md` },
          options: [opt("Approve", { tone: "primary", recommended: true }), opt("Approve and compact"), opt("Refine")],
          allowOther: true,
        },
        then: (a) =>
          a.choices.includes("Refine") || a.text
            ? [say(`Updating the plan${a.text ? `: ${a.text}` : ""}.`), think("Folding the feedback into the plan.", 2500), say("Plan updated; proceeding with step 1.")]
            : [{ t: "mode", text: "Plan approved · implementing" }, edit({ path: "crates/tf-client/src/cache.rs", added: 72, removed: 0, status: "added" }), say("Step 1 done: snapshots are cached per host.")],
      };
    case 1:
      return {
        t: "ui",
        ui: {
          kind: "editor",
          needs: "input",
          title: "Commit message",
          message: "Edit the commit message, then submit.",
          initial: `${agentName}: tighten edge cases\n\n- clamp indices at lane ends\n- cover reconnect mid-stream`,
          options: [],
        },
        then: (a) => [
          bash(`git commit -am "${(a.text ?? "update").split("\n")[0]}"`, [`[${agentName} ${"3fa9c1e"}] ${(a.text ?? "update").split("\n")[0]}`, ` 3 files changed, 41 insertions(+), 9 deletions(-)`], 2000),
          say("Committed."),
        ],
      };
    case 2:
      return {
        t: "ui",
        ui: {
          kind: "select",
          needs: "approval",
          title: "Allow bash?",
          message: "Allow tool: bash\n\nrm -rf node_modules/.cache && bun install",
          command: "rm -rf node_modules/.cache && bun install",
          options: [opt("Allow once", { tone: "primary", recommended: true }), opt("Allow for session"), opt("Deny", { tone: "danger" })],
          tool: { tool: "bash", title: "rm -rf node_modules/.cache && bun install", args: { command: "rm -rf node_modules/.cache && bun install" }, ms: 0 },
        },
        then: (a) =>
          a.choices.some((c) => c.startsWith("Allow"))
            ? [bash("rm -rf node_modules/.cache && bun install", [`bun install v1.4.3`, ``, `${G}+${X} 412 packages installed ${D}[2.31s]${X}`], 4000)]
            : [{ t: "notice", level: "warn", text: "Tool call denied" }, say("Skipping the reinstall.")],
      };
    case 3:
      return {
        t: "ui",
        ui: {
          kind: "select",
          needs: "ask",
          title: "Question",
          message: "Two tests are flaky on CI only. How should I handle them?",
          options: [
            opt("Fix the race", { recommended: true, tone: "primary", description: "Await the debounce flush instead of sleeping" }),
            opt("Quarantine for now", { description: "Mark .skip with a tracking issue" }),
            opt("Increase timeouts", { description: "Quick, but hides the bug" }),
          ],
          allowOther: true,
          allowChat: true,
          tool: { tool: "ask", title: "Flaky tests: fix or quarantine?", args: {}, ms: 0 },
        },
        then: (a) => [say(`Going with **${a.text ?? a.choices[0] ?? "Fix the race"}**.`), edit({ path: "src/features/board/persist.test.ts", added: 9, removed: 6, status: "modified" })],
      };
    default:
      return {
        t: "ui",
        ui: {
          kind: "confirm",
          needs: "confirm",
          title: "Continue?",
          message: "This will rewrite 14 snapshot files. Continue?",
          options: [opt("Yes", { tone: "primary", recommended: true }), opt("No")],
        },
        then: (a) => (a.choices.includes("Yes") ? [bash("bun test -u", [`${G}14 snapshots updated${X}`], 3000)] : [say("Left the snapshots alone.")]),
      };
  }
}

/** "Write a commit message": inspect the diff, answer with one ```text block, no dialogs. */
function commitMessageTurn(ctx: { repo: string; title?: string; branch?: string; changed?: ChangedFile[] }): Step[] {
  const changed = ctx.changed ?? [];
  const kind = ctx.branch?.startsWith("fix/") ? "fix" : ctx.branch?.startsWith("ci/") ? "ci" : ctx.branch?.startsWith("perf/") ? "perf" : ctx.branch?.startsWith("docs") ? "docs" : "feat";
  const scope = (ctx.branch?.split("/").pop() ?? ctx.repo).split("-")[0] ?? ctx.repo;
  const title = (ctx.title ?? "update").replace(/\.$/, "");
  const subject = `${kind}(${scope}): ${title.charAt(0).toLowerCase()}${title.slice(1)}`.slice(0, 72);
  const bullets = changed.length
    ? changed.slice(0, 6).map((f) => `- ${f.status === "added" || f.status === "untracked" ? "add" : f.status === "deleted" ? "remove" : f.status === "renamed" ? "rename" : "update"} ${f.path} (+${f.added} −${f.removed})`)
    : ["- no functional changes"];
  if (changed.length > 6) bullets.push(`- plus ${changed.length - 6} more file${changed.length - 6 > 1 ? "s" : ""}`);
  const files = changed.length;
  return [
    bash("git diff --stat HEAD", [...changed.slice(0, 8).map((f) => ` ${f.path} | ${f.added + f.removed} ${"+".repeat(Math.min(20, Math.ceil(f.added / 20)))}${"-".repeat(Math.min(10, Math.ceil(f.removed / 20)))}`), ` ${files} file${files === 1 ? "" : "s"} changed`], 1200),
    think("Summarising the diff into a conventional commit: type and scope from the branch, subject from the task, one bullet per notable file.", 2200),
    say(`Here's a commit message for the current changes:\n\n\`\`\`text\n${subject}\n\n${bullets.join("\n")}\n\`\`\``),
  ];
}

/** A task that needs a credential the agent lacks: it asks with `request_secret` (§3.38), then logs in from the file. */
function secretTurn(ctx: { repo: string; secrets?: string }): Step[] {
  const name = "REGISTRY_TOKEN";
  const reason = `To log in to ghcr.io and push the ${ctx.repo} image.`;
  const image = `ghcr.io/demo/${ctx.repo}:dev`;
  return [
    bash(`docker build -t ${image} .`, [`${G}✓${X} built ${image} ${D}(14.2s)${X}`], 2500),
    think("Pushing needs a registry token I don't have. I'll ask for it with request_secret instead of in the chat.", 1800),
    {
      t: "ui",
      ui: { kind: "confirm", needs: "confirm", title: `The agent asks for the secret ${name}`, detail: reason, options: [], secret: { name, reason }, tool: { tool: "request_secret", title: name, args: { name, reason }, ms: 0 } },
      then: (a) =>
        a.cancel
          ? [say(`No token, so the image stays local as \`${image}\`. Send ${name} when you want it pushed.`)]
          : [
              bash(`docker login ghcr.io -u demo --password-stdin < ${ctx.secrets ?? "~/.teleflock/secrets"}/${name}`, ["Login Succeeded"], 1500),
              bash(`docker push ${image}`, ["dev: digest: sha256:5f1c09e2b7d4 size: 1784"], 3500),
              say(`Pushed \`${image}\`. The token went from its file straight into \`docker login\`; I never saw it.`),
            ],
    },
  ];
}

/** A scripted reply to a user prompt: keyword-aware, always streams and uses a few tools. */
export function replyTurn(
  text: string,
  ctx: { repo: string; files: string[]; rng: Rng; plan: boolean; title?: string; branch?: string; changed?: ChangedFile[]; secrets?: string },
): Step[] {
  const t = text.toLowerCase();
  const file = ctx.rng.pick(ctx.files.length ? ctx.files : ["README.md"]);
  if (/commit message/i.test(text)) return commitMessageTurn(ctx);
  if (ctx.plan) return [think("Drafting a plan before touching code.", 3000), say("Here's how I'd approach it."), injectedAsk(0, ctx.repo)];
  // tf-hostd's message for a secret the user sent: noted, used later from its file.
  if (text.startsWith("TeleFlock: the user sent you a secret")) return [think("Noting where the secret is. I'll hand the file to the one command that needs it and never print it.", 1500), say("Got it. I'll read it from its file only inside the command that needs it, never in the chat.")];
  if (/\b(secret|password|passphrase|token|credentials?|api[ -]?key|registry|log ?in)\b/.test(t)) return secretTurn(ctx);
  // Some models show nothing of their thoughts, then send all of the reply at once.
  if (/\bthink\b/.test(t))
    return [
      { t: "think", ms: 24_000, unseen: true, text: "Two ways to do this. The first is simpler, but it holds the lock across the network call; the second doesn't, and costs one more field. Checking whether anything reads that field while it is stale… nothing does." },
      say("Take the second way: copy what you need, **drop the lock**, then make the call. One more field, and no request ever waits behind a slow host. Nothing reads the field while it is stale, so no second lock either."),
    ];
  if (/\b(why|what|how|explain)\b|\?$/.test(t)) {
    return [
      think("Looking at the relevant code before answering.", 2600),
      read(file, 120),
      say(
        `Short answer: it's driven by \`${file.split("/").pop()}\`.\n\n- State flows one way: herdr events → hostd → patch → store.\n- Liveness is derived, never stored.\n- The UI only subscribes to the rows it renders.\n\nWant me to add a diagram to the docs?`,
      ),
    ];
  }
  if (/\btest|ci|flaky\b/.test(t)) {
    return [
      bash("bun test", [`bun test v1.4.3`, ``, `${G}✓${X} 212 pass`, `${R}✗${X} 1 fail ${D}(persist.test.ts › survives reload)${X}`], 9000, 1),
      think("The failure is timing-related: the test reads storage before the debounced write lands.", 3000),
      edit({ path: "src/features/board/persist.test.ts", added: 6, removed: 2, status: "modified" }),
      bash("bun test", [`bun test v1.4.3`, ``, `${G}✓${X} 213 pass`, `${D}0 fail · 1.9s${X}`], 7000),
      say("Fixed: the test now awaits the debounced flush. **213/213** pass. Pushing and waiting for CI."),
      bash("git push", [`To github.com:demo/${ctx.repo}.git`, `   4be91a7..c03d9e2  HEAD -> HEAD`], 2500),
      {
        t: "tool",
        spec: {
          tool: "bash",
          title: "gh run watch --exit-status",
          intent: "Wait for CI (no output until it finishes)",
          args: { command: "gh run watch --exit-status" },
          ms: 105_000,
          silent: true,
          output: [`${G}✓${X} CI · build, test, lint`, `${D}completed in 1m44s${X}`],
          view: { type: "bash", command: "gh run watch --exit-status", output: "", exitCode: 0, background: false, timedOut: false },
          exitCode: 0,
        },
      },
      say("CI is green."),
    ];
  }
  if (/\bcommit|pr\b|pull request|ship/.test(t)) {
    return [
      bash("git status --short", [` M ${file}`, `?? docs/notes.md`], 900),
      injectedAsk(1, ctx.repo),
    ];
  }
  if (/\bsearch|research|docs?|look up\b/.test(t)) {
    return [
      {
        t: "tool",
        spec: {
          tool: "web_search",
          title: text.slice(0, 60),
          args: { query: text },
          ms: 4200,
          view: {
            type: "web",
            query: text.slice(0, 80),
            answer: "Both approaches work; the pooled client is the common recommendation for request/response services.",
            sources: [
              { title: "pgxpool package docs", url: "https://pkg.go.dev/github.com/jackc/pgx/v5/pgxpool", snippet: "Pool is a connection pool for pgx…" },
              { title: "Tailscale SSH check mode", url: "https://tailscale.com/kb/1193/tailscale-ssh", snippet: "Check mode requires re-authentication…" },
            ],
          },
        },
      },
      say("Summarised the two most relevant sources above. The pooled approach is what I'd pick."),
    ];
  }
  const rng = ctx.rng;
  return [
    think(`Plan: inspect ${file}, make the change, run the tests.`, 2800 + rng.int(0, 2000)),
    read(file, rng.int(40, 220)),
    edit({ path: file, added: rng.int(4, 40), removed: rng.int(0, 12), status: "modified" }, text.slice(0, 60)),
    bash("bun test --bail", [`bun test v1.4.3`, ``, `${G}✓${X} ${rng.int(30, 220)} pass`, `${D}0 fail · ${rng.int(1, 4)}.${rng.int(0, 9)}s${X}`], 6000 + rng.int(0, 4000)),
    say(`Done: updated \`${file}\` for "${text.length > 70 ? `${text.slice(0, 70)}…` : text}". Tests pass.`),
  ];
}

/** studio-pc: a long render job with progress output. */
export function renderTurn(): Step[] {
  const frames = Array.from({ length: 12 }, (_, i) => `Fra:${(i + 1) * 120} Mem:2.1G | Time:00:${String(8 + i * 3).padStart(2, "0")}.4 | Remaining:${String(Math.max(0, 33 - i * 3)).padStart(2, "0")}s | Rendering ${Math.round(((i + 1) / 12) * 100)}%`);
  return [
    bash("blender -b onboarding.blend -E CYCLES -a", frames, 60_000, 0, "Render frames 1–1440 at 4K"),
    bash("ffmpeg -framerate 60 -i out/%04d.png -c:v libx265 -crf 20 onboarding.mp4", [`frame= 1440 fps=212 q=-0.0 Lsize=   38412kB time=00:00:24.00 bitrate=13110.9kbits/s`, `${G}done${X}`], 12_000),
    say("Rendered all 1440 frames at 4K and encoded `onboarding.mp4` (24 s, 38 MB)."),
  ];
}

/** Prompts another device "sends" so idle agents pick up work again. */
export const DIRECTOR_PROMPTS: string[] = [
  "Can you add tests for the edge cases you mentioned?",
  "Rebase on main and make sure CI is green",
  "Search the docs for how other clients handle reconnect backoff",
  "Why does the lane order reset after a reconnect?",
  "Polish the empty states and run the tests",
  "Commit this and get it ready for a PR",
  "Put the latest test results in a report I can look at",
];

/** Context window of the demo subagent models (luna matches the 272K omp reports for gpt-6-luna). */
const SUB_WINDOW: Record<string, number> = { luna: 272_000, "sonnet-5": 200_000 };

/** Fractions of a demo subagent's run at which omp's completion probe "answers" (real omp: 2, 7, 17 min…). */
const PROBES = [0.12, 0.27, 0.42, 0.57, 0.72, 0.87];

/**
 * The subagent's own completion estimate as omp's probe reports it: absent until the first answer, then a
 * step that lags the true progress a little and holds until the next probe (each agent misjudges by its own bias).
 * `at`: the share of the run at which the probe first gave that percentage (`completionAt`: when it last changed).
 */
function completionEstimate(spec: SubagentSpec, p: number): { pct: number; at: number } | undefined {
  const bias = (spec.name.length % 5) * 3 - 6;
  let est: { pct: number; at: number } | undefined;
  for (const probe of PROBES) {
    if (p < probe) break;
    const pct = Math.max(5, Math.min(95, Math.round(probe * 100 + bias)));
    if (pct !== est?.pct) est = { pct, at: probe };
  }
  return est;
}

/** One subagent of a `task` call, its own subagents included (`taskSubs`). */
export interface TaskSub {
  spec: SubagentSpec;
  id: string;
  /** Its row's name: omp names a nested subagent `<parent>.<name>`. */
  name: string;
  /** When it starts, ms after the call's own subagents (which start together). */
  at: number;
  /** The subagent that spawned it. */
  parent?: TaskSub;
}

/** A `task` call's subagents and theirs, parents first: `newId()` ids the call's own, a nested one is `<parent id>.<name>` (omp's naming). */
export function taskSubs(specs: readonly SubagentSpec[], newId: () => string): TaskSub[] {
  const out: TaskSub[] = [];
  const add = (list: readonly SubagentSpec[], parent?: TaskSub) => {
    for (const spec of list) {
      const sub: TaskSub = parent
        ? { spec, id: `${parent.id}.${spec.name}`, name: `${parent.name}.${spec.name}`, at: parent.at + (spec.after ?? 0), parent }
        : { spec, id: newId(), name: spec.name, at: 0 };
      out.push(sub);
      if (spec.children) add(spec.children, sub);
    }
  };
  add(specs);
  return out;
}

/** Fixed subagent rows for task views, with live progress. */
export function subagentRow(sub: TaskSub, startedAt: number, now: number): Subagent {
  const spec = sub.spec;
  const p = Math.min(1, (now - startedAt) / spec.ms);
  const done = p >= 1;
  const lineIdx = Math.min(spec.lines.length - 1, Math.floor(p * spec.lines.length));
  const window = SUB_WINDOW[spec.model ?? ""] ?? 200_000;
  const contextTokens = Math.floor(6_400 + p * ((spec.contextEnd ?? 47_400) - 6_400));
  const estimate = done ? undefined : completionEstimate(spec, p);
  return {
    id: sub.id,
    name: sub.name,
    description: spec.description,
    status: done ? (spec.end ?? "done") : "running",
    startedAt,
    endedAt: done ? startedAt + spec.ms : undefined,
    model: spec.model,
    // An empty line is no current intent (a subagent thinking between its tool calls).
    line: spec.lines[lineIdx] || undefined,
    completionPct: estimate?.pct,
    completionAt: estimate && startedAt + Math.round(estimate.at * spec.ms),
    context: { tokens: contextTokens, window, pct: (contextTokens / window) * 100 },
    toolCount: Math.floor(p * 14) + 1,
    tokens: Math.floor(p * 38_000),
    costUsd: Math.round(p * 0.42 * 100) / 100,
    parentId: sub.parent?.id,
  };
}
