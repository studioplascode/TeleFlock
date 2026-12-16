import type { FileDiff, ImageRef } from "@/core/gen";
import { fileDiff } from "./codegen";
import { say, type Step } from "./scripts";

/*
 * omp 19.4's transcript additions, in the `flaky` agent's history: tools run as commands inside a
 * bash call (an MCP tool that was the whole call, TeleFlock's own `teleflock_agents` next to a
 * `--help`), what a bash call replied to the user while it ran (`details.replies`, drawn as the
 * agent's prose after it), the file it changed with `sed -i` as its edit card, the 214 files a
 * worktree checkout wrote as one collapsed `changes` card, a backgrounded run's job, and omp's
 * references to what the user attached (`$$IMG1$$`, `$$ATT1$$`, `$$SEC1$$`) as chips.
 */

// Character references, not the characters: `btoa` takes Latin-1 only. A size, so a thumbnail has one.
const SHOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200" viewBox="0 0 480 200"><rect width="480" height="200" rx="10" fill="#14141c"/><rect width="480" height="28" rx="10" fill="#22222e"/><circle cx="18" cy="14" r="5" fill="#f87171"/><circle cx="34" cy="14" r="5" fill="#fbbf24"/><circle cx="50" cy="14" r="5" fill="#34d399"/><g font-family="monospace" font-size="13"><text x="16" y="56" fill="#a1a1aa">ci / test (push) &#183; run 1984</text><text x="16" y="86" fill="#34d399">&#10003; auth &#8250; signs in</text><text x="16" y="108" fill="#34d399">&#10003; auth &#8250; rejects a bad password</text><text x="16" y="130" fill="#f87171">&#10007; auth &#8250; refresh &#8250; renews before expiry</text><text x="32" y="152" fill="#fca5a5">timeout: refresh not called within 5000 ms</text><text x="16" y="182" fill="#a1a1aa">1 fail &#183; 41 pass</text></g></svg>`;

/** The CI screenshot the user attached: omp numbers it `$$IMG1$$`. */
export const CI_SHOT: ImageRef = { mime: "image/svg+xml", data: btoa(SHOT_SVG), width: 480, height: 200 };

const SEARCH = 'mcp__github_search_issues --query "token refresh flaky" --state open';
const BOARD = "teleflock_agents --state working && teleflock_dispatch --help | head -3";
const REPRO = "bun test test/auth/refresh.test.ts --rerun-each 200";
const FIX = "sed -i 's/useRealTimers()/useFakeTimers()/' test/auth/refresh.test.ts && bun test test/auth/refresh.test.ts --rerun-each 500";
const WORKTREE = "git worktree add -q ../auth-soak HEAD";
const SOAK = "cd ../auth-soak && bun test test/auth/ --rerun-each 2000";

/** The files a worktree checkout wrote, as hostd's one card for a call that changed more than 20 (diffs within its budget, the rest counted only). */
function checkout(): FileDiff[] {
  const dirs = ["src/auth", "src/api", "src/db", "src/ui", "test/auth", "test/api", "scripts"];
  return Array.from({ length: 214 }, (_, i) => {
    const path = `/repo/auth-soak/${dirs[i % dirs.length]}/${["session", "token", "routes", "pool", "button", "spec", "seed"][i % 7]}-${Math.floor(i / 7)}.ts`;
    const added = 18 + ((i * 37) % 160);
    return i < 12 ? fileDiff({ path, added, removed: 0, status: "added" }) : { path, patch: "", added, removed: 0, status: "added", omitted: true };
  });
}

/** The investigation after the user's screenshot, up to the agent's last word. */
export function ompReplySteps(): Step[] {
  return [
    { t: "user", text: "Here's the failing run from CI, and the log is pasted below. The CI token is in the secret I shared.", images: [CI_SHOT] },
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: SEARCH,
        intent: "Looking for an existing issue",
        args: { command: SEARCH },
        ms: 1_400,
        output: ["#412  auth: refresh test fails ~1 in 20 runs on CI  (open · 3 comments)", "#377  token refresh races logout  (closed)"],
        view: {
          type: "bash",
          command: SEARCH,
          output: "",
          exitCode: 0,
          background: false,
          timedOut: false,
          access: "read",
          toolCommands: [{ tool: "mcp__github_search_issues", label: "github/search_issues", help: false, exitCode: 0, args: { query: "token refresh flaky", state: "open" }, sole: true }],
        },
      },
    },
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: BOARD,
        intent: "Checking who else works on auth",
        args: { command: BOARD },
        ms: 900,
        // What the tools print (tf-hostd `agent_tools/text.rs`; `--help` from the tool's schema).
        output: [
          "2 of 14 agents on forge (herdr session default):",
          "Working (2):",
          "- flaky (you) [working, 1m] Fix flaky auth token refresh test · api-gateway@main · openai-codex/gpt-6-luna",
          "- ci [working, 6m] Cache bun install + turbo artifacts in CI · infra@ci/bun-cache · anthropic/claude-sonnet-5 · 62% verifying a warm run",
          "More about one: teleflock_agents <name>.",
          "teleflock_dispatch — Start a new omp agent on this host to work on a task in parallel, as TeleFlock's Dispatch does: by default in a new git worktree of the repository (its branch named like the agent, from the repository's default base); with `place: folder` in the folder itself (shared with whoever works there); with `place: chat` in a new empty folder of its own. The task is its first prompt: write it so it stands on its own, the new agent sees nothing of your conversation.",
          "`repo` (a path on this host) defaults to your own repository. Optional: `name` (the agent's and its branch's name; else made from the task), `base` (the branch a new worktree starts from), `model` (`provider/id` or `@<role>`), `thinking`, `plan` (start in plan mode).",
          "Returns the new agent's name, branch and folder. It does not report back to you: follow it with teleflock_agents. The user may be asked to allow it first: the call waits for their answer.",
        ],
        view: {
          type: "bash",
          command: BOARD,
          output: "",
          exitCode: 0,
          background: false,
          timedOut: false,
          access: "read",
          toolCommands: [
            { tool: "teleflock_agents", label: "teleflock_agents", help: false, exitCode: 0, args: { state: "working" } },
            { tool: "teleflock_dispatch", label: "teleflock_dispatch", help: true, exitCode: 0, args: null },
          ],
        },
      },
    },
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: REPRO,
        intent: "Reproducing the flake",
        args: { command: REPRO },
        ms: 21_000,
        output: ["test/auth/refresh.test.ts:", "\x1b[31m✗\x1b[0m refresh › renews before expiry \x1b[2m(9 of 200 runs)\x1b[0m", "", " 191 pass", " 9 fail"],
        exitCode: 1,
        error: "exit code 1",
        view: { type: "bash", command: REPRO, output: "", exitCode: 1, background: false, timedOut: false, access: "execute" },
      },
    },
    // What the run replied to the user through `out://` while it ran: omp draws it after the call.
    say("Reproduced it: 9 of 200 runs fail, each time the 50 ms refresh timer fires before the mock clock moves. Switching the test to fake timers."),
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: FIX,
        intent: "Switching the test to fake timers",
        args: { command: FIX },
        ms: 48_000,
        output: [" 500 pass", " 0 fail"],
        view: { type: "bash", command: FIX, output: "", exitCode: 0, background: false, timedOut: false, access: "write" },
      },
    },
    // The file `sed -i` changed, as the edit card omp draws after the call (`details.changes`).
    { t: "tool", spec: { tool: "edit", title: "test/auth/refresh.test.ts", args: { path: "test/auth/refresh.test.ts" }, ms: 0, view: { type: "diff", files: [fileDiff({ path: "test/auth/refresh.test.ts", added: 1, removed: 1, status: "modified" })] } } },
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: WORKTREE,
        intent: "A worktree for the soak run",
        args: { command: WORKTREE },
        ms: 1_400,
        view: { type: "bash", command: WORKTREE, output: "", exitCode: 0, background: false, timedOut: false, access: "execute" },
      },
    },
    { t: "tool", spec: { tool: "changes", title: "214 new", args: {}, ms: 0, view: { type: "diff", files: checkout() } } },
    {
      t: "tool",
      spec: {
        tool: "bash",
        title: SOAK,
        intent: "Soaking the auth suite",
        args: { command: SOAK, async: true },
        ms: 300,
        output: ["Started background job bg-7"],
        view: { type: "bash", command: SOAK, output: "", exitCode: 0, background: true, timedOut: false, access: "execute", job: "bg-7" },
      },
    },
    say(
      "The failure in your screenshot $$IMG1$$ and the log you pasted $$ATT1$$ are the same race: the refresh timer fired before the mock clock moved. With fake timers 500 of 500 runs pass; a 2000-run soak of the auth suite runs in the background. I read the CI logs with $$SEC1$$ and never printed it. Merged in #87.",
    ),
  ];
}
