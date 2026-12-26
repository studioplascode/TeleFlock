import type { McpFailure } from "../gen";
import type { AgentSim } from "./agent";
import type { AgentDef } from "./data";
import { say, type Step, think } from "./scripts";

/*
 * Failed MCP calls on the demo host (architecture §3.15 "Failed calls"): `pricing`, in Review, whose
 * last turn failed on two servers. GitHub's remote MCP server says it is signed out (twice: a call of
 * the tool, then the same server run as a command of a bash call, so the card's fixes collapse onto
 * the newer one), and Figma's Dev Mode server on 127.0.0.1:3845 refused the connection (the desktop
 * app was closed; it runs now, so Test connects). The demo MCP host (`./mcp`) has both servers:
 * Sign in finishes github's OAuth sign-in, Test connects figma, Reload MCP answers like tf-hostd, and
 * "Tell the agent to retry" runs the scripted retry below.
 */

/** What the demo host gives this agent (closures over its state). */
export interface McpFailuresHost {
  now(): number;
  /** A seeded agent in a new pane of `workspaceId`. */
  seedSim(def: AgentDef, workspaceId: string): AgentSim;
}

const DEF: AgentDef = {
  id: "pricing",
  kind: "omp",
  workspace: "w19",
  column: "review",
  model: "sonnet-5",
  thinking: "medium",
  since: 260,
  age: 1300,
  ctxPct: 21,
  cost: 0.71,
  title: "Build the pricing cards from the Figma frame",
  files: [],
};

/** omp 19.7's diagnostic block for a failed call (`formatMCPToolFailure`), as the session records it. */
function block(server: string, tool: string, fields: [string, string][]): string[] {
  return ["MCP failure", `server: ${server}`, `tool: ${tool}`, ...fields.map(([k, v]) => `${k}: ${v}`)];
}

const GITHUB_401 =
  'HTTP 401: {"message":"Requires authentication"} [WWW-Authenticate: Bearer error="invalid_token", error_description="The access token expired", resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"]';
const signedOut = (tool: string): McpFailure => ({ server: "github", tool, kind: "signedOut", retryable: false, code: "401", message: GITHUB_401 });
const githubBlock = (tool: string) =>
  block("github", tool, [
    ["transport", "http"],
    ["stage", "receive"],
    ["failure", "http_status"],
    ["retryable", "no"],
    ["message", GITHUB_401],
    ["code", "401"],
    ["next", "Check the MCP endpoint and authentication configuration."],
  ]);
const FIGMA_REFUSED = "ECONNREFUSED: Unable to connect. Is the computer able to access the url?";
const figmaFailure: McpFailure = { server: "figma", tool: "get_design_context", kind: "unreachable", retryable: true, code: "ECONNREFUSED", message: FIGMA_REFUSED };

const ISSUES_ARGS = { owner: "flock", repo: "marketing-site", labels: ["design"], state: "open" };
const LIST_COMMAND = "mcp__github_list_issues --owner flock --repo marketing-site --labels design --state open";

const STEPS: Step[] = [
  { t: "user", text: "Build the pricing cards from the Figma frame (node 214:3051). Check GitHub first for open design bugs on the pricing page." },
  think("Open design bugs first, so the cards don't repeat them: search GitHub, then pull the frame's design context from Figma.", 2600),
  {
    t: "tool",
    spec: {
      tool: "mcp__github_search_issues",
      label: "github/search_issues",
      title: "repo:flock/marketing-site is:open label:design pricing",
      intent: "Finding open design bugs on the pricing page",
      args: { query: "repo:flock/marketing-site is:open label:design pricing" },
      ms: 420,
      output: githubBlock("search_issues"),
      error: GITHUB_401,
      mcp: signedOut("search_issues"),
    },
  },
  think("Signed out of GitHub's MCP server. The list command goes through the same server, but try it before giving up on it.", 1400),
  {
    t: "tool",
    spec: {
      tool: "bash",
      title: LIST_COMMAND,
      intent: "Listing the design issues instead",
      args: { command: LIST_COMMAND },
      ms: 380,
      output: githubBlock("list_issues"),
      exitCode: 1,
      error: GITHUB_401,
      view: {
        type: "bash",
        command: LIST_COMMAND,
        output: "",
        exitCode: 1,
        background: false,
        timedOut: false,
        toolCommands: [{ tool: "mcp__github_list_issues", label: "github/list_issues", help: false, exitCode: 1, args: ISSUES_ARGS, sole: true, mcp: signedOut("list_issues") }],
      },
    },
  },
  {
    t: "tool",
    spec: {
      tool: "mcp__figma_get_design_context",
      label: "figma/get_design_context",
      title: "nodeId=214:3051",
      intent: "Reading the pricing frame from Figma",
      args: { nodeId: "214:3051", clientLanguages: "typescript", clientFrameworks: "react" },
      ms: 60,
      output: block("figma", "get_design_context", [
        ["transport", "http"],
        ["stage", "connect"],
        ["failure", "connect"],
        ["retryable", "yes"],
        ["message", FIGMA_REFUSED],
        ["code", "ECONNREFUSED"],
        ["next", "Check that the MCP server is running and reachable, then retry."],
      ]),
      error: FIGMA_REFUSED,
      mcp: figmaFailure,
    },
  },
  say(
    "I couldn't start: GitHub's MCP server says I'm signed out, and Figma's Dev Mode server on `127.0.0.1:3845` refused the connection (is the Figma desktop app open?). Once both answer again I'll check the open design bugs and build the cards from frame `214:3051`.",
  ),
];

/** The retried calls, once the user fixed a server and told the agent: the server's calls that failed, now answering. */
function retryOf(server: "github" | "figma"): Step[] {
  if (server === "github")
    return [
      {
        t: "tool",
        spec: {
          tool: "mcp__github_search_issues",
          label: "github/search_issues",
          title: "repo:flock/marketing-site is:open label:design pricing",
          intent: "Finding open design bugs on the pricing page",
          args: { query: "repo:flock/marketing-site is:open label:design pricing" },
          ms: 900,
          output: [
            "3 open issues",
            "#418  Pricing: annual toggle jumps 2px on hover            design, bug      2 days ago",
            "#409  Pricing cards: \"Most popular\" badge clips on mobile   design           5 days ago",
            "#396  Feature list contrast below 4.5:1 in dark mode       design, a11y     2 weeks ago",
          ],
        },
      },
      say("Signed in again, thanks. Three open design bugs touch the pricing cards: **#418** (the annual toggle shifts 2 px on hover), **#409** (the *Most popular* badge clips on phones) and **#396** (feature-list contrast in dark mode). I'll build the cards so none of them carries over."),
    ];
  return [
    {
      t: "tool",
      spec: {
        tool: "mcp__figma_get_design_context",
        label: "figma/get_design_context",
        title: "nodeId=214:3051",
        intent: "Reading the pricing frame from Figma",
        args: { nodeId: "214:3051", clientLanguages: "typescript", clientFrameworks: "react" },
        ms: 1300,
        output: [
          "Frame 214:3051 “Pricing / Desktop” · 1440 × 912",
          "3 cards (Starter, Team ★ Most popular, Enterprise) · gap 24 · radius 20 · padding 32",
          "Tokens: color/surface/raised, color/accent/500, type/display/md, type/body/sm",
          "Annual / monthly toggle: segmented control, 2 options, “Save 20%” chip",
        ],
      },
    },
    say("Figma answers again. Frame `214:3051` is three cards on a 24 px grid with the *Team* card raised as *Most popular*, using the `surface/raised` and `accent/500` tokens, plus the annual/monthly toggle with its *Save 20%* chip. Building the cards from it now."),
  ];
}

/** The agent's turn for a message, when it is TeleFlock's "retry" follow-up naming a server this agent failed on. */
export function mcpRetryTurn(agentId: string, text: string): Step[] | undefined {
  if (agentId !== DEF.id) return undefined;
  const servers = (["github", "figma"] as const).filter((s) => text.includes(`\`${s}\``));
  return servers.length ? servers.flatMap(retryOf) : undefined;
}

/** forge: the agent whose last turn failed on both servers (its omp is 19.7.1: a session reload keeps the prompt cache). */
export function seedMcpFailures(host: McpFailuresHost): void {
  const now = host.now();
  const sim = host.seedSim(DEF, DEF.workspace);
  sim.seed(STEPS, now - DEF.age * 1000, now - DEF.since * 1000);
  sim.agent.live = { ...sim.agent.live, line: "Stopped: GitHub and Figma MCP failed" };
  if (sim.agent.omp) sim.agent.omp = { ...sim.agent.omp, version: "19.7.1" };
  sim.refreshDerived();
}
