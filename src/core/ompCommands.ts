/**
 * omp's builtin slash commands (omp `slash-commands/builtin-*.ts`, checked against omp 19.8.14;
 * `docs/research/omp.md` §1.3), with how TeleFlock runs each one remotely. hostd keeps the same
 * name list in `crates/tf-hostd/src/inject.rs` (`CATALOG`, with the omp each newer one needs in
 * `SINCE`): keep them in sync.
 *
 * Modes:
 * - `direct`: injected through `agent.slash`; the effect shows up in the session (transcript, state).
 * - `report`: injected through `agent.slash`; omp prints the result in its TUI only, so the client
 *   opens the agent's terminal to show it.
 * - `terminal`: opens a TUI selector, panel or dashboard; the client opens the terminal next to the
 *   session and runs the command there, so the user continues in the real TUI.
 */
export type OmpCommandMode = "direct" | "report" | "terminal";

/**
 * Why a command (or one argument form of it) is no first message for a brand-new agent (Dispatch
 * doesn't offer it): it works on what a session already has (`history`: its conversation, plan,
 * goal, todos or jobs), leaves or replaces the session (`session`), acts on a turn in progress
 * (`turn`), or changes omp on the host for every agent rather than this one's work (`host`).
 * Forms whose output only omp's TUI shows (`report`, `terminal`) don't fit either.
 */
export type NotFirst = "history" | "session" | "turn" | "host";

export interface OmpSubcommand {
  name: string;
  /** Argument hint after the subcommand, e.g. `<id>|all`. */
  args?: string;
  description: string;
  /** Overrides the command's mode for this subcommand. */
  mode?: OmpCommandMode;
  /** Not a new agent's first message (`NotFirst`), where the command itself is. */
  notFirst?: NotFirst;
}

export interface OmpCommand {
  name: string;
  aliases?: string[];
  /** Argument hint, e.g. `[on|off|status]`. */
  args?: string;
  description: string;
  /** Mode with arguments (and without, unless `bare` says otherwise). */
  mode: OmpCommandMode;
  /** Mode when run without arguments. */
  bare?: OmpCommandMode;
  /** Refuse to run without arguments (omp would only print usage). */
  needsArgs?: boolean;
  /** Destructive or disruptive: ask before running. */
  confirm?: string;
  subs?: OmpSubcommand[];
  /** Its argument text is a task for the agent (`/plan add a settings page`); Dispatch names a new agent after it. */
  task?: true;
  /** Turns on one of omp's plan, vibe, precise and goal modes, which exclude each other: a new agent it starts gets no Plan option. */
  sessionMode?: true;
  /** No first message for a brand-new agent (`NotFirst`). */
  notFirst?: NotFirst;
  group: "Modes" | "Session" | "Context" | "Tools" | "Info" | "Setup" | "App";
}

const ON_OFF_STATUS = (what: string): OmpSubcommand[] => [
  { name: "on", description: `Enable ${what}` },
  { name: "off", description: `Disable ${what}` },
  { name: "status", description: `Show ${what} status`, mode: "report" },
];

export const OMP_COMMANDS: OmpCommand[] = [
  // ── modes and model ──
  { name: "model", aliases: ["models"], description: "Open the model hub (role models)", mode: "terminal", group: "Modes" },
  { name: "switch", args: "[provider/id[:level] | @role]", description: "Switch model for this session", mode: "direct", bare: "terminal", group: "Modes" },
  {
    name: "effort",
    args: "[off|minimal|low|medium|high|xhigh|max|auto]",
    description: "Set the thinking level",
    mode: "direct",
    bare: "terminal",
    group: "Modes",
    subs: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"].map((l) => ({ name: l, description: `Thinking ${l}` })),
  },
  {
    name: "fast",
    args: "[on|off|ultra]",
    description: "Toggle fast mode (priority service tier)",
    mode: "direct",
    group: "Modes",
    // omp ≥ 19.3 has no `status` (/session info shows it).
    subs: [
      { name: "on", description: "Enable fast mode (priority tier)" },
      { name: "off", description: "Disable fast mode" },
      { name: "ultra", description: "Enable Ultrafast (same as /ultrafast on)" },
    ],
  },
  {
    name: "ultrafast",
    args: "[on|off]",
    description: "Toggle Ultrafast on OpenAI-family models that offer it",
    mode: "direct",
    group: "Modes",
    subs: [
      { name: "on", description: "Enable Ultrafast" },
      { name: "off", description: "Disable Ultrafast" },
    ],
  },
  {
    name: "slow",
    args: "[on|off]",
    description: "Flex / low-priority service tier",
    mode: "direct",
    group: "Modes",
    // omp ≥ 19.4.2 toggles it bare and has no `status` (/session info shows it).
    subs: [
      { name: "on", description: "Flex tier, or Anthropic low priority at the session limit" },
      { name: "off", description: "Standard service" },
    ],
  },
  {
    name: "sampling",
    args: "[temperature|top_p|top_k] [value|default]",
    description: "Sampling overrides for this session (omp ≥ 19.4.2)",
    mode: "report",
    group: "Modes",
    subs: [
      { name: "temperature", args: "[value|default]", description: "A finite non-negative number" },
      { name: "top_p", args: "[value|default]", description: "A number from 0 to 1" },
      { name: "top_k", args: "[value|default]", description: "A non-negative integer" },
    ],
  },
  { name: "plan", args: "[prompt]", description: "Toggle plan mode (plan before executing)", mode: "direct", task: true, sessionMode: true, group: "Modes" },
  { name: "plan-review", description: "Re-open the review of the latest plan", mode: "terminal", group: "Modes" },
  {
    name: "goal",
    args: "[objective | set | show | pause | resume | drop | budget <N|off>]",
    description: "Persistent autonomous objective",
    mode: "direct",
    bare: "terminal",
    task: true,
    sessionMode: true,
    group: "Modes",
    subs: [
      { name: "set", args: "<objective>", description: "Set or replace the goal" },
      { name: "show", description: "Show current goal details", mode: "report" },
      { name: "pause", description: "Pause the current goal", notFirst: "history" },
      { name: "resume", description: "Resume a paused goal", notFirst: "history" },
      { name: "drop", description: "Drop the current goal", notFirst: "history" },
      { name: "budget", args: "<N|off>", description: "Adjust the token budget", notFirst: "history" },
    ],
  },
  { name: "guided-goal", args: "[rough objective]", description: "Interview in chat, then set up goal mode", mode: "direct", task: true, sessionMode: true, group: "Modes" },
  { name: "vibe", args: "[prompt]", description: "Toggle vibe mode (director with worker sessions)", mode: "direct", task: true, sessionMode: true, group: "Modes" },
  {
    name: "precise",
    args: "[prompt]",
    description: "Toggle precise mode: the turn goes on when omp sees cut corners (omp ≥ 19.6)",
    mode: "direct",
    task: true,
    sessionMode: true,
    group: "Modes",
  },
  { name: "loop", args: "[count|duration] [--while|--until '<cmd>'] [prompt]", description: "Re-submit a prompt after every yield", mode: "direct", task: true, group: "Modes" },
  { name: "queue", args: "<message>", description: "Queue a message for after the agent yields", mode: "direct", needsArgs: true, notFirst: "turn", group: "Modes" },
  { name: "skillful", args: "[on|off|status]", description: "List available skills in the system prompt", mode: "direct", subs: ON_OFF_STATUS("the skills listing"), group: "Modes" },
  {
    name: "text-tools",
    args: "[on|off|reset|status]",
    description: "Run tool calls this model writes as text (risky: injected ones too; omp ≥ 19.8.12)",
    mode: "report",
    notFirst: "host",
    group: "Modes",
    subs: [
      { name: "on", description: "Run them, injected ones included" },
      { name: "off", description: "Refuse them without notices" },
      { name: "reset", description: "Forget what is saved for this model" },
      { name: "status", description: "Show whether they run" },
    ],
  },
  { name: "dose", args: "[preset[*scale]|L<layer>N<neuron>±<dose> …|off]", description: "Dose the model's neurons for this session (models that take it, omp ≥ 19.8.13)", mode: "report", group: "Modes" },
  { name: "extended-context", args: "[on|off|status]", description: "Toggle extended context windows", mode: "direct", subs: ON_OFF_STATUS("extended context"), group: "Modes" },
  {
    name: "computer",
    args: "[on|off]",
    description: "Toggle computer use for this session",
    mode: "direct",
    group: "Modes",
    subs: [
      { name: "on", description: "Enable computer use" },
      { name: "off", description: "Disable computer use" },
    ],
  },
  {
    name: "prewalk",
    args: "[into] | restart [from] [into] | off",
    description: "Arm a one-shot handoff to another model at the first edit (prewalk.into, unless one is named)",
    mode: "direct",
    group: "Modes",
    subs: [
      { name: "restart", args: "[from] [into]", description: "Return to the planning model and re-arm the handoff" },
      { name: "off", description: "Cancel this session's handoff" },
    ],
  },
  {
    name: "modelpreset",
    args: "[list|save|switch|clear|delete] [name]",
    description: "Save and switch model presets (role models + thinking level)",
    mode: "direct",
    bare: "terminal",
    group: "Modes",
    subs: [
      { name: "list", description: "List saved presets", mode: "report" },
      { name: "save", args: "<name>", description: "Save the current role models and thinking level", notFirst: "host" },
      // omp ≥ 19.6.1: the session goes on the preset, and new sessions start on it.
      { name: "switch", args: "<name>", description: "Put this session (and new ones) on a saved preset" },
      { name: "clear", description: "Leave the preset for the configured role models (omp ≥ 19.6.1)" },
      { name: "delete", args: "<name>", description: "Delete a saved preset", notFirst: "host" },
    ],
  },
  { name: "ratchet", args: "[flow and goal]", description: "Build an eval for an LLM flow, then hill-climb it", mode: "direct", task: true, group: "Modes" },
  {
    name: "advisor",
    args: "[on|off|status|dump [raw]|configure]",
    description: "Advisor: a second model that reviews each turn",
    mode: "direct",
    group: "Modes",
    subs: [
      { name: "on", description: "Enable the advisor" },
      { name: "off", description: "Disable the advisor" },
      { name: "status", description: "Show advisor status", mode: "report" },
      { name: "dump", args: "[raw]", description: "Copy the advisor transcript to the host clipboard", mode: "report" },
      { name: "configure", description: "Open the advisor configuration editor", mode: "terminal" },
    ],
  },
  { name: "force", aliases: ["force:"], args: "<tool> [prompt]", description: "Force the next turn to use a tool", mode: "direct", needsArgs: true, task: true, group: "Modes" },

  // ── session ──
  { name: "new", description: "Start a new session", mode: "direct", notFirst: "session", group: "Session" },
  { name: "resume", args: "[session id | @claude | @codex | @agy]", description: "Resume a different session in this omp", mode: "direct", bare: "terminal", notFirst: "session", group: "Session" },
  {
    name: "fork",
    args: "[pane|window|tab]",
    description: "Fork the session (in place, or in a new pane / window)",
    mode: "direct",
    notFirst: "history",
    group: "Session",
    subs: [
      { name: "pane", description: "Open the fork in a new herdr pane" },
      { name: "window", description: "Open the fork in a new herdr tab" },
      { name: "tab", description: "Alias for window" },
    ],
  },
  { name: "branch", aliases: ["rewind"], description: "Rewind to a previous message, keeping the old path as a branch", mode: "terminal", group: "Session" },
  { name: "tree", description: "Navigate the session tree (switch branches)", mode: "terminal", group: "Session" },
  { name: "rename", args: "[title]", description: "Rename the session (no title: generate one)", mode: "direct", notFirst: "history", group: "Session" },
  { name: "pin", args: "[session id]", description: "Pin or unpin a session in the resume list", mode: "direct", notFirst: "host", group: "Session" },
  { name: "unpin", args: "[session id]", description: "Unpin a session from the top of the resume list", mode: "direct", notFirst: "host", group: "Session" },
  {
    name: "schedule",
    args: "[<2h30m|14:05|reset> <prompt> | list | cancel <id>|all]",
    description: "Send a prompt later: after a duration, at a time, or when the rate limit resets (omp ≥ 19.4)",
    mode: "direct",
    bare: "report",
    group: "Session",
    subs: [
      { name: "list", description: "List scheduled prompts", mode: "report" },
      { name: "cancel", args: "<id>|all", description: "Cancel a scheduled prompt", notFirst: "history" },
    ],
  },
  { name: "commit", args: "[instructions]", description: "Commit only the changes this agent and its subagents made", mode: "direct", notFirst: "history", group: "Session" },
  { name: "local", args: "[name]", description: "Open a session local:// file in $EDITOR on the host", mode: "terminal", group: "Session" },
  { name: "btw", args: "[question]", description: "Side question that doesn't touch the session", mode: "direct", bare: "terminal", notFirst: "history", group: "Session" },
  { name: "tan", args: "<work>", description: "Run a background agent on tangential work", mode: "direct", needsArgs: true, task: true, group: "Session" },
  { name: "export", args: "[--themes] [path]", description: "Export the session to HTML on the host", mode: "report", group: "Session" },
  {
    name: "dump",
    args: "[all|anon]",
    description: "Transcript dump (host clipboard, or a zip in tmp)",
    mode: "report",
    group: "Session",
    subs: [
      { name: "all", description: "Zip of transcript, LLM request JSON and subagents" },
      { name: "anon", description: "Zip of the anonymized session JSONL plus subagents" },
    ],
  },
  { name: "share", description: "Share via an encrypted link", mode: "report", group: "Session" },
  { name: "copy", args: "[code|cmd|link]", description: "Copy text or code to the host clipboard", mode: "terminal", group: "Session" },
  { name: "open", args: "[link]", description: "Open the last link in the host's browser", mode: "terminal", group: "Session" },
  {
    name: "session",
    args: "[info|delete|pin [account]]",
    description: "Session info and management",
    mode: "direct",
    bare: "report",
    group: "Session",
    subs: [
      { name: "info", description: "Show session info and stats", mode: "report" },
      { name: "delete", description: "Delete this session and return to the selector", mode: "terminal" },
      { name: "pin", args: "[account]", description: "Pin an OAuth account to this session's provider" },
      { name: "unpin", description: "Let omp pick this provider's account again (omp ≥ 19.4.3)" },
    ],
  },
  { name: "delete", description: "Delete the current session and start a new one", mode: "direct", confirm: "Delete this session permanently?", notFirst: "session", group: "Session" },
  {
    name: "collab",
    args: "[start|view|list|stop|status] [relayUrl]",
    description: "Share this session live via a relay",
    mode: "report",
    group: "Session",
    subs: [
      { name: "view", description: "Share a read-only link" },
      { name: "list", description: "List active local collab hosts" },
      { name: "status", description: "Show link + participants" },
      { name: "stop", description: "Stop sharing (disconnects TeleFlock's live view)" },
    ],
  },
  { name: "join", args: "<link>", description: "Join a shared collab session in this omp", mode: "direct", needsArgs: true, notFirst: "session", group: "Session" },
  { name: "leave", description: "Leave the collab session", mode: "direct", notFirst: "session", group: "Session" },
  {
    name: "todo",
    args: "[append|start|done|drop|rm|edit|copy|export|import|expand|collapse]",
    description: "View or modify the todo list",
    mode: "direct",
    bare: "report",
    notFirst: "history",
    group: "Session",
    subs: [
      { name: "append", args: "[<phase>] <task…>", description: "Append a task (phase fuzzy-matched or created)" },
      { name: "start", args: "<task>", description: "Mark a task in progress" },
      { name: "done", args: "[<task|phase>]", description: "Mark task / phase / all completed" },
      { name: "drop", args: "[<task|phase>]", description: "Mark task / phase / all abandoned" },
      { name: "rm", args: "[<task|phase>]", description: "Remove task / phase / all" },
      { name: "edit", description: "Edit todos in $EDITOR on the host", mode: "terminal" },
      { name: "copy", description: "Copy todos as Markdown to the host clipboard" },
      { name: "export", args: "[<path>]", description: "Write todos as Markdown (default TODO.md)" },
      { name: "import", args: "[<path>]", description: "Replace todos from Markdown (default TODO.md)" },
      { name: "expand", description: "Show every phase and task in the TUI HUD" },
      { name: "collapse", description: "Restore the bounded HUD preview" },
    ],
  },

  // ── context ──
  {
    name: "compact",
    args: "[soft|remote|snapcompact|spotlight|shake|smolscan] [focus]",
    description: "Compact the session context",
    mode: "direct",
    notFirst: "history",
    group: "Context",
    subs: [
      { name: "soft", args: "[focus]", description: "Summarize locally with the active model" },
      { name: "remote", args: "[focus]", description: "Provider-side compaction, else a local summary" },
      // omp refuses focus instructions for snapcompact and shake.
      { name: "snapcompact", description: "Archive history onto images the model reads back (no LLM call)" },
      { name: "handoff", args: "[focus]", description: "A handoff summary written in the background, compacted in place" },
      { name: "spotlight", args: "[focus]", description: "Rank context against a follow-up with Spotlight, trim to budget (omp ≥ 19.4.10)" },
      { name: "shake", description: "Elide heavy tool results and blocks in place, no LLM call (omp ≥ 19.4.10)" },
      { name: "smolscan", args: "[focus]", description: "@smol keeps the key turns verbatim for a follow-up (omp ≥ 19.4.10)" },
    ],
  },
  {
    name: "handoff",
    args: "[--local | focus]",
    description: "Compact with a handoff summary, or export a model-free continuation brief with --local (idle only)",
    mode: "direct",
    notFirst: "history",
    group: "Context",
  },
  {
    name: "shake",
    args: "[elide|images|thinking]",
    description: "Drop heavy content from context",
    mode: "direct",
    notFirst: "history",
    group: "Context",
    subs: [
      { name: "elide", description: "Strip tool results + large blocks (default)" },
      { name: "images", description: "Strip image blocks" },
      { name: "thinking", description: "Drop all thinking blocks" },
    ],
  },
  { name: "clear", description: "Clear the conversation context in place", mode: "direct", confirm: "Clear the whole conversation context?", notFirst: "history", group: "Context" },
  { name: "fresh", description: "Reset provider stream state (transcript kept)", mode: "direct", notFirst: "history", group: "Context" },
  { name: "retry", description: "Retry the last failed turn", mode: "direct", notFirst: "history", group: "Context" },
  {
    name: "refresh",
    description: "Apply held context changes now (tools, MCP, skills, settings); breaks the prompt cache once (omp ≥ 19.7; from 19.7.1 /reload's alias)",
    mode: "direct",
    notFirst: "history",
    group: "Context",
  },
  {
    name: "reload",
    args: "[tree] [keep]",
    description: "Reload prompt files, rules, skills, agents, commands and MCP and apply them now; breaks the prompt cache once (omp ≥ 19.7.1)",
    mode: "direct",
    notFirst: "history",
    group: "Context",
    subs: [
      { name: "tree", description: "Also reload every live subagent below this session" },
      { name: "keep", description: "Reload without breaking the prompt cache; changes apply at the next prompt refresh" },
    ],
  },
  { name: "context", description: "Estimated context usage breakdown", mode: "report", group: "Context" },
  {
    name: "memory",
    args: "<view|stats|diagnose|queue|sync|clear|enqueue|mm …>",
    description: "Inspect and operate the memory backend",
    mode: "report",
    group: "Context",
    subs: [
      { name: "view", description: "Show the current memory injection payload" },
      { name: "stats", description: "Memory backend statistics" },
      { name: "diagnose", description: "Run memory backend diagnostics" },
      { name: "queue", description: "Pending memory deltas" },
      { name: "sync", description: "Run memory consolidation now" },
      { name: "clear", description: "Clear persisted memory data" },
      { name: "reset", description: "The same as clear" },
      { name: "enqueue", description: "Enqueue consolidation maintenance" },
      { name: "rebuild", description: "The same as enqueue" },
      { name: "mm", args: "<list|show|refresh|history|seed|delete|reload> [id]", description: "Mental models" },
    ],
  },
  { name: "forget-approvals", description: "Forget every remembered file/folder approval", mode: "direct", notFirst: "host", group: "Context" },
  { name: "move", aliases: ["cd"], args: "[<path>]", description: "Move this session to another directory (/cd: omp ≥ 19.4.7)", mode: "direct", bare: "terminal", notFirst: "session", group: "Context" },
  { name: "wt", aliases: ["worktree"], args: "[<branch>]", description: "Move this session into a new worktree", mode: "direct", notFirst: "session", group: "Context" },
  { name: "add-dir", args: "<path>", description: "Add a workspace directory (multi-root)", mode: "direct", needsArgs: true, group: "Context" },
  { name: "remove-dir", args: "<path>", description: "Remove a workspace directory", mode: "direct", needsArgs: true, group: "Context" },
  { name: "dirs", description: "List this session's workspace directories", mode: "report", group: "Context" },

  // ── tools and extensions ──
  {
    name: "jobs",
    args: "[full|kill <id>|kill all]",
    description: "Background jobs",
    mode: "report",
    group: "Tools",
    subs: [
      { name: "full", description: "Show full command lines" },
      { name: "kill", args: "<id>|all", description: "Cancel a background job", mode: "direct", notFirst: "history" },
    ],
  },
  { name: "tools", description: "Tools visible to the agent", mode: "report", group: "Tools" },
  {
    name: "skills",
    args: "<search|install|installed|update|learned|forget>",
    description: "Skill registry (skills.omp.sh) and learned skills",
    mode: "report",
    needsArgs: true,
    group: "Tools",
    subs: [
      { name: "search", args: "<query>", description: "Search the skill registry" },
      { name: "install", args: "<@scope/name[@range]>… [--global]", description: "Install registry skills" },
      { name: "installed", description: "List installed registry skills" },
      { name: "update", args: "[@scope/name…] [--global]", description: "Update registry skills" },
      { name: "learned", description: "Learned skills and where they came from" },
      { name: "forget", args: "<name>", description: "Delete a learned skill" },
    ],
  },
  {
    name: "mcp",
    args: "<list|add|remove|test|reauth|enable|disable|reload|resources|prompts|…>",
    description: "Manage MCP servers",
    mode: "report",
    needsArgs: true,
    group: "Tools",
    subs: [
      { name: "list", description: "List configured MCP servers" },
      { name: "add", args: "<name> [--scope project|user] [--url <url>] [-- <command…>]", description: "Add an MCP server" },
      { name: "remove", args: "<name> [--scope project|user]", description: "Remove an MCP server" },
      { name: "test", args: "<name>", description: "Test a server connection" },
      { name: "reauth", args: "<name>", description: "Reauthorize OAuth for a server", mode: "terminal" },
      { name: "unauth", args: "<name>", description: "Remove OAuth auth from a server" },
      { name: "enable", args: "<name>", description: "Enable a server" },
      { name: "disable", args: "<name>", description: "Disable a server" },
      { name: "reconnect", args: "<name>", description: "Reconnect a server" },
      { name: "reload", description: "Force reload MCP runtime tools" },
      { name: "resources", description: "Resources from connected servers" },
      { name: "prompts", description: "Prompts from connected servers" },
      { name: "notifications", description: "Notification capabilities and subscriptions" },
    ],
  },
  {
    name: "security",
    args: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
    description: "OMP-native security scans",
    mode: "report",
    group: "Tools",
    subs: [
      { name: "plan", description: "Create a security scan plan" },
      { name: "scan", description: "Start a planned or new scan" },
      { name: "status", description: "Scan operation status" },
      { name: "cancel", description: "Cancel a running scan" },
      { name: "scans", description: "List stored scans" },
      { name: "show", args: "<scan|resource>", description: "Render a scan or security:// resource" },
      { name: "import", args: "<file>", description: "Import SARIF or a Codex Security bundle" },
      { name: "export", args: "[…]", description: "Export a bundle, SARIF, or report" },
      { name: "validate", args: "<finding>", description: "Validate one finding" },
      { name: "compare", args: "<scan> <scan>", description: "Compare finding lineage across scans" },
      { name: "disposition", args: "<finding> <disposition> <rationale>", description: "Set a finding disposition" },
    ],
  },
  { name: "cleanse", args: "[request] [--all]", description: "Detect and fix project diagnostics with subagents", mode: "direct", task: true, group: "Tools" },
  { name: "omfg", args: "<complaint>", description: "Forge a rule from a complaint about recurring behavior", mode: "direct", needsArgs: true, task: true, group: "Tools" },
  { name: "review", args: "[PR | MR] [instructions]", description: "Code review: pick what to review, or a PR/MR", mode: "direct", group: "Tools" },
  { name: "green", description: "Iterate on CI failures until the branch is green", mode: "direct", group: "Tools" },
  { name: "annotate", args: "[file|prompt|reply|session]", description: "Annotate a diff or text in omp's annotation view", mode: "terminal", group: "Tools" },
  {
    name: "browser",
    args: "[headless|visible]",
    description: "Browser eval prelude mode",
    mode: "direct",
    group: "Tools",
    subs: [
      { name: "headless", description: "Headless mode" },
      { name: "visible", description: "Visible mode (on the host's display)" },
    ],
  },
  {
    name: "ssh",
    args: "<add|list|remove>",
    description: "Manage SSH hosts for the agent",
    mode: "report",
    needsArgs: true,
    group: "Tools",
    subs: [
      { name: "add", args: "<name> --host <host> [--user <u>] [--port <p>] [--key <path>]", description: "Add an SSH host" },
      { name: "list", description: "List configured SSH hosts" },
      { name: "remove", args: "<name>", description: "Remove an SSH host" },
    ],
  },
  {
    name: "marketplace",
    args: "<add|remove|update|list|discover|install|uninstall|installed|upgrade>",
    description: "Marketplace plugin sources and plugins",
    mode: "report",
    bare: "terminal",
    group: "Tools",
    subs: [
      { name: "list", description: "List configured marketplaces" },
      { name: "add", args: "<source>", description: "Add a marketplace source" },
      { name: "remove", args: "<name>", description: "Remove a marketplace source" },
      { name: "update", args: "[name]", description: "Update marketplace catalogs" },
      { name: "discover", args: "[marketplace]", description: "Browse available plugins" },
      { name: "install", args: "[--force] <name@marketplace>", description: "Install a plugin" },
      { name: "uninstall", args: "<name@marketplace>", description: "Uninstall a plugin" },
      { name: "installed", description: "List installed plugins" },
      { name: "upgrade", args: "[name@marketplace]", description: "Upgrade outdated plugins" },
    ],
  },
  {
    name: "plugins",
    aliases: ["plugin"],
    args: "[list|enable|disable]",
    description: "Installed plugins",
    mode: "report",
    group: "Tools",
    subs: [
      { name: "list", description: "List installed plugins" },
      { name: "enable", args: "<plugin>", description: "Enable a plugin" },
      { name: "disable", args: "<plugin>", description: "Disable a plugin" },
    ],
  },

  // ── info and dashboards ──
  {
    name: "usage",
    args: "[show|reset [provider/credential[:credit]]]",
    description: "Provider usage and rate limits",
    mode: "report",
    group: "Info",
    subs: [
      { name: "show", description: "Provider usage and limits" },
      { name: "reset", args: "[provider/credential-id|provider/active][:credit-id]", description: "Spend a saved rate-limit reset (:credit-id says which, omp ≥ 19.8.10)", mode: "direct", notFirst: "host" },
    ],
  },
  {
    name: "changelog",
    args: "[full|last [N]]",
    description: "omp changelog",
    mode: "report",
    group: "Info",
    subs: [
      { name: "full", description: "Complete changelog" },
      { name: "last", args: "[N]", description: "The last N releases" },
    ],
  },
  { name: "hotkeys", description: "omp TUI keyboard shortcuts", mode: "report", group: "Info" },
  { name: "stats", args: "[--port <port>] [--host <host>]", description: "Launch the stats dashboard on the host", mode: "report", group: "Info" },
  { name: "perf", args: "[days]", description: "CPU sampling report: top CPU eaters and worst stalls (dev.perfSampling, omp ≥ 19.4.10)", mode: "report", group: "Info" },
  { name: "trace", description: "Open this session's trace in the stats dashboard", mode: "terminal", group: "Info" },
  { name: "agents", description: "Agents hub (per-agent model, prewalk, advisor)", mode: "terminal", group: "Info" },
  { name: "hub", aliases: ["subagents"], description: "Live Agent Hub, finished subagents included (/subagents: omp ≥ 19.7.1)", mode: "terminal", group: "Info" },
  { name: "extensions", aliases: ["status"], description: "Extension Control Center", mode: "terminal", group: "Info" },
  { name: "debug", description: "Debug tools", mode: "terminal", group: "Info" },
  { name: "git", args: "[revision]", description: "omp's git UI (diff, staging, commit)", mode: "terminal", group: "Info" },

  // ── setup ──
  { name: "settings", description: "omp settings", mode: "terminal", group: "Setup" },
  { name: "setup", aliases: ["providers"], args: "[providers]", description: "Provider setup", mode: "terminal", group: "Setup" },
  { name: "login", args: "[provider|redirect URL]", description: "OAuth login (opens a browser on the host)", mode: "terminal", group: "Setup" },
  { name: "logout", args: "[provider]", description: "OAuth logout", mode: "direct", bare: "terminal", notFirst: "host", group: "Setup" },
  {
    name: "secrets",
    args: "[list|add|rm <name>]",
    description: "Saved and session-only secrets (omp ≥ 19.4.2)",
    mode: "report",
    group: "Setup",
    subs: [
      { name: "list", description: "List saved and session-only secrets" },
      { name: "add", args: "[name]", description: "Save a secret, typed into the terminal's hidden input", mode: "terminal" },
      { name: "rm", args: "<name>|#<n>", description: "Remove a saved secret, or a session-only one by its number", mode: "direct", notFirst: "host" },
    ],
  },

  // ── app ──
  { name: "pause", description: "Freeze all agents until resumed in the terminal", mode: "terminal", group: "App" },
  { name: "live", description: "Realtime voice mode (host microphone)", mode: "terminal", group: "App" },
  { name: "record", description: "Record this screen to a replayable file", mode: "terminal", group: "App" },
  { name: "restart", description: "Restart omp with the same flags, resuming this session", mode: "direct", confirm: "Restart omp in this pane?", notFirst: "session", group: "App" },
  { name: "exit", aliases: ["quit", "q"], description: "Quit omp (the pane keeps its shell)", mode: "direct", confirm: "Quit omp in this pane?", notFirst: "session", group: "App" },
];

/** Every builtin name and alias (what hostd's `inject::CATALOG` accepts). */
export const OMP_COMMAND_NAMES: ReadonlySet<string> = new Set(OMP_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? []).map((a) => a.replace(/:$/, ""))]));

/** The builtin a name or alias stands for (`rewind` → `branch`). */
export function ompCommand(name: string): OmpCommand | undefined {
  return OMP_COMMANDS.find((c) => c.name === name || c.aliases?.some((a) => a.replace(/:$/, "") === name));
}

/** `/name args` → name (omp splits at the first whitespace or `:`; `/skill:<name>` keeps its prefix). */
export function ompCommandName(command: string): string {
  const body = command.trim().replace(/^\//, "");
  const skill = /^skill:\S+/.exec(body);
  if (skill) return skill[0];
  return body.split(/[\s:]/, 1)[0] ?? "";
}
