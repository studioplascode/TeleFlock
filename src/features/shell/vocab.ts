import { Activity, BarChart3, Blocks, BrushCleaning, Cable, Clock3, GitPullRequest, Globe, Grid3x3, Inbox, KeyRound, LayoutDashboard, type LucideIcon, PartyPopper, Puzzle, ScrollText, Send, Server, Settings2, SlidersHorizontal } from "lucide-react";
import type { Agent, Column, NeedsKind } from "@/core/gen";
import { formatAge, formatElapsed } from "@/design";

/*
 * TeleFlock's vocabulary: one word per lane, agent state and action. Every surface that names one
 * of them (board, phone, sidebar, session, Dispatch, palette, menus, tooltips, the shortcuts sheet)
 * imports it from here, so a word changes in one place.
 */

// ───────────────────────────── Lanes ─────────────────────────────

/** Board lanes, left to right. Needs you leads: it is the one lane that asks for action. */
export const LANE_ORDER: readonly Column[] = ["needs", "running", "review", "done"];

export const LANE_TITLE: Record<Column, string> = {
  needs: "Needs you",
  running: "Running",
  review: "Review",
  done: "Done",
};

/** Lane legend: the sort order and what each card's time means. */
export const LANE_LEGEND: Record<Column, string> = {
  needs: "oldest first · time waiting",
  running: "longest first · turn time",
  review: "newest first · time finished",
  done: "newest first · drag back to reopen",
};

// ───────────────────────────── Agent states ─────────────────────────────

/** What a needs-you agent is waiting for (pills, badges, the HUD). */
export const NEEDS_WORD: Record<NeedsKind, string> = {
  ask: "Question",
  approval: "Approval",
  planReview: "Plan review",
  confirm: "Confirm",
  input: "Input",
  blocked: "Blocked",
  error: "Error",
};

/** The five states an agent can be in. `fresh` lives in the Review lane but has nothing to review. */
export type AgentStateId = "needs" | "running" | "fresh" | "review" | "done";

/** Started but never prompted: no completed turn and no title yet. */
export function isFresh(a: Pick<Agent, "column" | "turns" | "title">): boolean {
  return a.column === "review" && a.turns === 0 && a.title.trim() === "";
}

export function agentStateId(a: Pick<Agent, "column" | "turns" | "title">): AgentStateId {
  if (a.column === "review") return isFresh(a) ? "fresh" : "review";
  return a.column;
}

/** Full state word (card state strip, session header pill, Dispatch reply pill). */
export const STATE_WORD: Record<AgentStateId, string> = {
  needs: "Needs you",
  running: "Running",
  fresh: "Waiting for prompt",
  review: "To review",
  done: "Done",
};

/** Short state word for tight pills (sidebar tree, phone rows). Same meaning as STATE_WORD. */
export const STATE_SHORT: Record<AgentStateId, string> = {
  needs: "You",
  running: "Run",
  fresh: "New",
  review: "Review",
  done: "Done",
};

/** An ended card's pill (`Parked.ended`: its omp ended without anyone closing it; it sits in Review until it is back). */
export const ENDED_WORD = "Ended";

/** The pill word for an agent: the needs kind while it waits on you ("Question"), "Ended" for an ended card, else its state. */
export function agentStateWord(a: Pick<Agent, "column" | "turns" | "title" | "needs" | "parked">): string {
  if (a.column === "needs" && a.needs) return NEEDS_WORD[a.needs.kind];
  if (a.column === "review" && a.parked?.ended) return ENDED_WORD;
  return STATE_WORD[agentStateId(a)];
}

/**
 * The time on a card, with the verb that says what it measures: "turn 27:24", "waiting 6:13",
 * "finished 25m ago". Fresh, done and ended agents show the bare age ("46s ago", "2h ago"): their
 * state word ("Waiting for prompt", "Done", "Ended") already is the verb. `since` is the state's start
 * (stateSince / needs.since / turn start; `Parked.ended.at` for an ended card).
 */
export function stateTime(state: AgentStateId | "ended", since: number | undefined, now: number): string | null {
  if (since === undefined) return null;
  const ms = Math.max(0, now - since);
  switch (state) {
    case "running":
      return `turn ${formatElapsed(ms)}`;
    case "needs":
      return `waiting ${formatElapsed(ms)}`;
    case "fresh":
    case "done":
    case "ended":
      return formatAge(ms);
    case "review":
      return `finished ${formatAge(ms)}`;
  }
}

// ───────────────────────────── Actions ─────────────────────────────

export interface ActionDef {
  /** Visible label in menus, buttons and the palette. */
  label: string;
  /** Desktop shortcut as shown in tooltips and `Kbd`s ("Ctrl J", "N"). */
  shortcut?: string;
  /** One line: what it does (palette description column, tooltips, menu second lines). */
  description?: string;
  /** The omp slash command it maps to, shown as a hint where omp users look for it. */
  slash?: string;
}

/** Every user-facing action, by id. Menus, the palette, tooltips and the `?` sheet read from here. */
export const ACTIONS = {
  // ── start work ──
  newTask: { label: "New task", shortcut: "D", description: "Type a task: it gets its own worktree and agent, named for you" },
  newChat: { label: "New chat", description: "Ask an agent anything: no repository or folder needed" },
  newWorktree: { label: "New worktree", shortcut: "N", description: "Choose the branch, base and agent yourself" },
  newAgent: { label: "New agent", description: "Start omp in a checkout you already have" },
  openFolder: { label: "Open folder", description: "Add any folder as a workspace, with or without an agent" },
  pastSessions: { label: "Past sessions", description: "Resume an earlier omp session in a new pane" },
  quickCapture: { label: "Quick capture", description: "A small box over any app: send a task, paste a screenshot, answer the next question" },
  beforeYouGo: { label: "Before you go…", description: "What could stall while you're away, one fix for each, and Away until" },
  sendToAgent: { label: "Send to agent…", description: "Put the task in an agent's composer instead of starting a new one" },

  // ── one agent ──
  openSession: { label: "Open session", shortcut: "Enter", description: "Transcript, composer and controls" },
  terminal: { label: "Terminal", shortcut: "T", description: "The agent's real terminal in herdr" },
  terminalBeside: { label: "Terminal beside", shortcut: "Ctrl \\", description: "The agent's terminal next to its session" },
  browserBeside: { label: "Browser beside", description: "Your browser next to this session" },
  browserAttach: { label: "Let it use my browser", description: "It gets its own tabs in your browser, signed in as you, until you detach it" },
  browserDetach: { label: "Stop letting it use my browser", description: "Detach it: it can't drive your browser any more; its tabs stay until you close them" },
  review: { label: "Review", description: "Diff, then commit, push, pull request and merge" },
  answer: { label: "Answer…", shortcut: "A", description: "Answer its question or approval" },
  answerNext: { label: "Answer next", shortcut: "Ctrl J", description: "Everything waiting on you, oldest first" },
  markDone: { label: "Mark done", description: "Move it to Done; its pane closes once idle (see Settings) and the session resumes when needed" },
  markDoneRemove: { label: "Mark done & remove worktree…", description: "Also deletes the checkout folder (asks first)" },
  deleteWorktree: { label: "Delete worktree…", description: "Its pull request is merged or closed: delete the checkout folder (asks first); the branch stays" },
  deleteChat: { label: "Delete chat…", description: "End it and remove its folder (asks first); the conversation stays in Past sessions" },
  reopen: { label: "Reopen", description: "Move it back to Review" },
  resume: { label: "Resume", description: "Reopen the closed omp session in a new pane" },
  moveHost: { label: "Move to host…", description: "Continue this agent on another connected host: its branch, changes and session travel along" },
  stopTurn: { label: "Stop turn", shortcut: "Esc", description: "Interrupt the current turn; the session stays" },
  undoMessage: { label: "Undo last message", description: "Take it out of the conversation, as if never sent" },
  resumeTurn: { label: "Resume", shortcut: "F5", slash: "/retry", description: "Resume the stopped turn" },
  restartRequest: { label: "Restart request", shortcut: "F5", description: "The provider sends nothing: abort this request and send it again" },
  resumeNow: { label: "Resume now", description: "Resume it and its stopped subagents now, without waiting for the limit" },
  noAutoResume: { label: "Don't auto-resume", description: "It stays stopped until you resume it" },
  dismissAutoResume: { label: "Dismiss", description: "Forget this stop; resume it yourself when you want" },
  decideForMe: { label: "Decide for me…", description: "Let the host pick the ★ recommended option when a question of this agent waits too long" },
  exitOmp: { label: "Exit omp (keep pane)…", description: "Quit omp; the herdr pane stays open (asks first)" },
  closePane: { label: "Close pane…", description: "Quit omp and close its herdr pane (asks first)" },
  mute: { label: "Mute notifications", description: "No sound or OS notification from it; its card stays" },
  unmute: { label: "Unmute notifications", description: "Notify again when it needs you or finishes" },
  select: { label: "Select", shortcut: "X", description: "Add to the selection for bulk actions" },
  focusMode: { label: "Focus mode", shortcut: "F", description: "Just the transcript and the composer" },
  rename: { label: "Rename…", slash: "/rename", description: "Give the session a name" },
  renameAgain: { label: "Name it again", description: "Let omp's tiny model rename it from what it's doing now (Undo restores both names)" },
  addNote: { label: "Add note…", description: "A few words of your own on its card, on every device" },
  editNote: { label: "Edit note…", description: "Change your note on its card, or remove it" },

  // ── side questions (omp's /btw) ──
  askAside: { label: "Ask aside", description: "Answered beside the agent's turn, without interrupting it" },
  sendDraft: { label: "Send", shortcut: "Alt I", description: "Send the agent the message a side answer drafted for it" },

  // ── reading the transcript (steps to the start of a message, from where it is read) ──
  olderAgentMessage: { label: "Agent's previous message", shortcut: "Alt ↑" },
  newerAgentMessage: { label: "Agent's next message", shortcut: "Alt ↓" },
  olderOwnMessage: { label: "Your previous message", shortcut: "Alt Shift ↑" },
  newerOwnMessage: { label: "Your next message", shortcut: "Alt Shift ↓" },

  // ── session commands (omp) ──
  compact: { label: "Compact…", slash: "/compact", description: "Summarise older turns to free context" },
  handoff: { label: "Hand off…", slash: "/handoff", description: "Continue in a fresh session from a summary" },
  forkInPlace: { label: "Fork in place", slash: "/fork", description: "Branch the conversation here; the old path stays in the tree" },
  forkNewPane: { label: "Fork into new pane", description: "Copy the session into a new pane and continue there" },
  exportHtml: { label: "Export HTML", slash: "/export", description: "Save the transcript as a web page" },
  newSession: { label: "New session…", slash: "/new", description: "Start over in this pane; the old session stays on disk" },
} as const satisfies Record<string, ActionDef>;

export type ActionId = keyof typeof ACTIONS;

/** Tooltip of a Terminal button on a desktop: what a click opens, and what puts it beside instead. */
export const TERMINAL_TIP = `${ACTIONS.terminal.description}. Ctrl+click opens it beside`;

/** A view: its label, shortcut and one-line description (`ActionDef`) plus the one icon every entry point shows. */
export interface ViewDef extends ActionDef {
  icon: LucideIcon;
}

/**
 * Views reachable from the nav (desktop sidebar / phone tabs, More), the palette, Settings, the host
 * cards and Usage (Flock Wrapped): one label, icon and description per page, wherever it is offered.
 */
export const VIEWS = {
  board: { label: "Board", shortcut: "Ctrl 1", description: "Every agent on every host, by state", icon: LayoutDashboard },
  inbox: { label: "Inbox", shortcut: "Ctrl 2", description: "What needs you, what was decided for you, then unread updates", icon: Inbox },
  activity: { label: "Activity", shortcut: "Ctrl 3", description: "Everything that happened, newest first", icon: Activity },
  usage: { label: "Usage", shortcut: "Ctrl 4", description: "Spend, tokens and subscription limits", icon: BarChart3 },
  wrapped: { label: "Flock Wrapped", description: "Your flock's week on one card, to share as an image", icon: PartyPopper },
  hosts: { label: "Hosts", shortcut: "Ctrl 5", description: "Connections, health and setup", icon: Server },
  forward: { label: "Forwarding", description: "Let one host's agents and shells use another host: run commands there, call its tools, reach its ports", icon: Cable },
  browser: { label: "Browser", description: "Your own browser, signed in as you: browse, and let an agent use it", icon: Globe },
  settings: { label: "Settings", shortcut: "Ctrl 6", description: "How TeleFlock works on this device and on each host", icon: Settings2 },
  dispatch: { label: "Dispatch", shortcut: "D", description: "Send tasks to a repository like messages", icon: Send },
  automations: { label: "Automations", shortcut: "Ctrl 7", description: "Agents a host starts on a schedule", icon: Clock3 },
  omp: { label: "omp settings", shortcut: "Ctrl 8", description: "omp's models, roles, tools and every other setting, per host", icon: SlidersHorizontal },
  mcp: { label: "MCP servers", description: "Tool servers omp can use, per host: add, sign in, test, turn on or off", icon: Blocks },
  plugins: { label: "Skills & plugins", description: "Skills and plugins omp loads, per host: install from the registry or a marketplace, update, turn on or off", icon: Puzzle },
  rules: { label: "Rules", description: "Rules omp's agents follow, per host and project: write and edit them, switch them on or off, copy them to another host", icon: ScrollText },
  accounts: { label: "Accounts", description: "Subscription logins omp uses, per host: link, unlink, pick the default", icon: KeyRound },
  cleanup: { label: "Cleanup", description: "Worktrees per host, by pull request, age and size: delete merged or stale ones; omp's storage", icon: BrushCleaning },
  wall: { label: "Wall", description: "Live transcripts side by side, 2×2 or 3×3, answered in place: for a big monitor", icon: Grid3x3 },
  pulls: { label: "Pull requests", description: "Pull requests agents presented for your review: changes, checks, merge order, merge", icon: GitPullRequest },
} as const satisfies Record<string, ViewDef>;

/** omp's own per-host pages (the omp area), in the order every entry point lists them. */
export const OMP_PAGES = ["omp", "mcp", "plugins", "rules", "accounts"] as const;

/**
 * Send keys, one contract everywhere. Single message boxes (session composer, Dispatch, Other…,
 * prompts): Enter sends, Shift+Enter is a newline, Alt+Enter queues a follow-up while the agent
 * works. Multi-field forms (wizards, commit, pull request): Ctrl+Enter submits.
 */
export const SEND_KEYS = {
  send: "Enter",
  newline: "Shift Enter",
  followUp: "Alt Enter",
  submitForm: "Ctrl Enter",
} as const;
