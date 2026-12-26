import { Bot, FileDiff, FolderOpen, GitBranch, GitBranchPlus, History, type LucideIcon, PanelTopClose, PencilLine, Send, SquareArrowOutUpRight, SquareTerminal, SquareX, Trash2, X } from "lucide-react";
import type { ReactNode } from "react";
import { create } from "zustand";
import { type AgentView, aiNamingEnabled, core, draftKey, drafts, getAgentViews, getHostStates, navigate, suggestTitle, toApiError, useUi } from "@/core";
import type { CloseParams, CloseResult, PaneInfo, Tab, Workspace } from "@/core/gen";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
  toastWhile,
} from "@/design";
import { andList } from "@/features/cleanup/idleShells";
import { openThread } from "@/features/dispatch/openThread";
import { versionBelow } from "@/features/hosts/version";
import { ACTIONS } from "@/features/shell/vocab";
import { openNewShell } from "@/features/terminal/lastTerminal";
import { paneName } from "@/features/terminal/panes";
import { openPastSessions } from "../history/PastSessionsDialog";
import { openNewAgent } from "./NewAgentDialog";
import { classifyHerdrError, describeError } from "./shared/errors";
import { confirmAction, promptText } from "./shared/overlays";
import { tildify } from "./shared/paths";

export type WorkspaceActionId =
  | "newTask"
  | "review"
  | "newAgent"
  | "newShell"
  | "newWorktree"
  | "pastSessions"
  | "rename"
  | "close"
  | "removeWorktree"
  | `renameTab:${string}`
  | `openPane:${string}`
  | `closeTab:${string}`
  | `closePane:${string}`;

export interface WorkspaceAction {
  id: WorkspaceActionId;
  label: string;
  icon: LucideIcon;
  /** One-line explanation (menu item tooltip), from `ACTIONS` where the action is a shared one. */
  description?: string;
  danger?: boolean;
  group: "create" | "manage" | "tabs" | "danger";
  /** Sub-heading inside the group (the tab's label for per-tab actions). */
  section?: string;
  /** Handles its own confirms, toasts and errors; never rejects. */
  run(): Promise<void>;
}

function failToast(title: string, e: unknown) {
  const d = describeError(e);
  toast({ title, description: d.hint ? `${d.title} — ${d.hint}` : d.title, status: "error" });
}

export async function openReview(hostId: string, ws: Workspace): Promise<void> {
  navigate({ name: "review", hostId, workspaceId: ws.id });
}

export async function newAgentIn(hostId: string, ws: Workspace): Promise<void> {
  openNewAgent({ hostId, workspaceId: ws.id });
}

export async function newWorktreeFrom(hostId: string, ws: Workspace): Promise<void> {
  useUi.getState().openDialog({ kind: "newWorktree", hostId, cwd: ws.repo?.root ?? ws.cwd });
}

export async function revealPastSessions(hostId: string, ws: Workspace): Promise<void> {
  openPastSessions({ hostId, cwd: ws.worktree?.path ?? ws.cwd, workspaceId: ws.id });
}

/** New shell beside the workspace's focused pane: the terminal view shows at once and has the host create it (`term.open`). */
export async function newShell(hostId: string, ws: Workspace): Promise<void> {
  openNewShell({ hostId, workspaceId: ws.id, cwd: null, split: "right" });
}

/** What the workspace is about, for the tiny model: its agents' titles (session title or first prompt), then branch and label. */
function workspaceAbout(hostId: string, ws: Workspace): string {
  const titles = getAgentViews()
    .filter((a) => a.hostId === hostId && a.workspaceId === ws.id && a.title.trim())
    .map((a) => a.title.trim());
  return [...titles, ws.worktree?.branch ?? ws.repo?.branch, ws.label].filter(Boolean).join("\n");
}

export async function renameWorkspace(hostId: string, ws: Workspace): Promise<void> {
  const key = draftKey("workspace.rename", hostId, ws.id);
  const label = await promptText({
    title: "Rename workspace",
    label: "Label",
    initial: ws.label,
    draftKey: key,
    confirmLabel: "Rename",
    suggest: aiNamingEnabled(hostId) ? () => suggestTitle(hostId, workspaceAbout(hostId, ws)) : undefined,
  });
  if (!label || label === ws.label) return;
  try {
    await toastWhile(`Renaming ${ws.label}…`, core.host(hostId).call("workspace.rename", { workspaceId: ws.id, label }));
    drafts.clear(key);
    toast({ title: `Renamed to ${label}`, duration: 2500 });
  } catch (e) {
    failToast("Couldn't rename the workspace", e);
  }
}

/** What is being closed or removed from here, by host and id, until its host has answered. */
const useLeaving = create<{ keys: ReadonlySet<string> }>()(() => ({ keys: new Set() }));

/** A thing that went stays marked this much longer: the host's list still has it until its next state arrives. */
const GONE_MS = 1500;

/**
 * Is this pane, tab or workspace being closed from here, or the worktree in this folder removed (`id`: its path)? Its
 * row or button says so while the host takes its time.
 */
export function useGoingAway(hostId: string, id: string | undefined): boolean {
  return useLeaving((s) => id !== undefined && s.keys.has(`${hostId}\n${id}`));
}

/** Closes or removes a thing (`run`, true once it is gone), marked meanwhile; a second go at it only says that it is under way. */
async function goAway(hostId: string, id: string, doing: string, run: () => Promise<boolean>): Promise<boolean> {
  const key = `${hostId}\n${id}`;
  if (useLeaving.getState().keys.has(key)) {
    toast({ title: `Already ${doing}`, status: "running", duration: 2500 });
    return false;
  }
  useLeaving.setState((s) => ({ keys: new Set([...s.keys, key]) }));
  const went = await run();
  const unmark = () => useLeaving.setState((s) => ({ keys: new Set([...s.keys].filter((k) => k !== key)) }));
  if (went) setTimeout(unmark, GONE_MS);
  else unmark();
  return went;
}

/**
 * What a Close is about, as the user knows it: a shell (`bash`), a tab (`tab dev`) or a workspace (`ordista`); for a
 * repository's main checkout, how many worktrees are grouped under it (they stay open).
 */
export type CloseTarget = { kind: "pane"; id: string; name: string } | { kind: "tab"; id: string; name: string } | { kind: "workspace"; id: string; name: string; worktrees: number };

const CLOSE_METHOD = { pane: "pane.closeOrAsk", tab: "tab.closeOrAsk", workspace: "workspace.closeOrAsk" } as const;

/**
 * The confirm of a Close the host answered `confirm` for: what runs there in plain words ("npm run dev is running
 * here"), then the question ("Stop it and close bash?"). Pure.
 */
export function closeConfirmText(t: CloseTarget, r: Pick<CloseResult, "running" | "agents" | "unsure">): { title: string; body: string; confirmLabel: string } {
  const agents = r.agents ?? [];
  // command lines short enough for a sentence
  const running = (r.running ?? []).map((cmd) => (cmd.length > 48 ? `${cmd.slice(0, 47)}…` : cmd));
  const be = (n: number) => (n === 1 ? "is" : "are");
  const stay = t.kind === "workspace" && t.worktrees > 0 ? ` Its worktree${t.worktrees === 1 ? "" : "s"} stay${t.worktrees === 1 ? "s" : ""} open.` : "";
  if (agents.length === 0 && running.length === 0) {
    return { title: `Something may be running in ${t.name}`, body: `What runs there can't be told on this host. Close ${t.name} anyway?${stay}`, confirmLabel: "Close anyway" };
  }
  const working = agents.length > 0 ? `${andList(agents)} ${be(agents.length)} working here` : "";
  const runs = running.length > 0 ? `${andList(running)} ${be(running.length)} running${working ? "" : " here"}` : "";
  const n = agents.length + running.length;
  // a shell's name is often the command it runs ("npm run dev is running here. Stop it and close?")
  const what = (r.running ?? []).includes(t.name) ? "" : ` ${t.name}`;
  return { title: [working, runs].filter(Boolean).join(", and "), body: `Stop ${n === 1 ? "it" : "them"} and close${what}?${stay}`, confirmLabel: "Stop and close" };
}

/** What a Close needs from the app; `legacy` closes on a host before 0.10.0 (no `*.closeOrAsk`) the way apps did then. */
export interface CloseDeps {
  call(method: (typeof CLOSE_METHOD)[keyof typeof CLOSE_METHOD], params: CloseParams): Promise<CloseResult>;
  confirm(opts: { title: string; body: string; confirmLabel: string; danger: boolean }): Promise<boolean>;
  closed(title: string, description?: string): void;
  failed(title: string, e: unknown): void;
  legacy(): Promise<boolean>;
}

/**
 * One Close (architecture §3.5 "Closing"): closes at once when nothing runs there; when something does, one plain
 * confirm naming it, then stops it and closes. herdr's worktree groups never show: a repository's main checkout closes
 * alone and its worktrees stay open. True once it is closed (or was already).
 */
export async function runClose(t: CloseTarget, deps: CloseDeps): Promise<boolean> {
  const method = CLOSE_METHOD[t.kind];
  const failed = (e: unknown) => {
    deps.failed(`Couldn't close ${t.name}`, e);
    return false;
  };
  let r: CloseResult;
  try {
    r = await deps.call(method, { id: t.id });
  } catch (e) {
    return toApiError(e).code === "unknown_method" ? deps.legacy() : failed(e);
  }
  if (r.outcome === "confirm") {
    if (!(await deps.confirm({ ...closeConfirmText(t, r), danger: true }))) return false;
    try {
      r = await deps.call(method, { id: t.id, stop: true });
    } catch (e) {
      return failed(e);
    }
  }
  if (r.outcome === "gone") deps.closed(`${t.name.charAt(0).toUpperCase()}${t.name.slice(1)} was closed already`);
  else deps.closed(`Closed ${t.name}`, t.kind === "workspace" && t.worktrees > 0 ? "Its worktrees stay open." : undefined);
  return true;
}

/** {@link runClose} of `t` on its host; `legacy`: for a host before 0.10.0. */
function close(hostId: string, t: CloseTarget, legacy: () => Promise<boolean>): Promise<boolean> {
  const deps: CloseDeps = {
    call: (method, params) => toastWhile(`${params.stop ? "Stopping and closing" : "Closing"} ${t.name}…`, core.host(hostId).call(method, params)),
    confirm: confirmAction,
    closed: (title, description) => toast({ title, description, duration: 2500 }),
    failed: failToast,
    legacy,
  };
  return goAway(hostId, t.id, `closing ${t.name}`, () => runClose(t, deps));
}

/** A host before 0.10.0 refused to close the last of a repository's main checkout (herdr would close its worktrees too). */
function tooOld(title: string, e: unknown): boolean {
  const code = toApiError(e).code;
  if (code === "confirmation_required" || classifyHerdrError(e).kind === "groupCloseRequired") {
    toast({ title, description: "Closing the last shell of a repository's main checkout needs TeleFlock 0.10.0 or newer on this host.", status: "error" });
  } else failToast(title, e);
  return false;
}

/** Close a workspace: its tabs and panes, never the worktrees grouped under a main checkout. True once it is gone. */
export function closeWorkspace(hostId: string, ws: Workspace): Promise<boolean> {
  const worktrees = (getHostStates()[hostId]?.workspaces ?? []).filter((w) => w.worktree?.primaryWorkspaceId === ws.id).length;
  return close(hostId, { kind: "workspace", id: ws.id, name: ws.label, worktrees }, async () => {
    const ok = await confirmAction({
      title: `Close ${ws.label}?`,
      body: "Closes the workspace's tabs and panes, including any agents running in them. Files on disk are untouched.",
      confirmLabel: "Close workspace",
      danger: true,
    });
    if (!ok) return false;
    const call = (group: boolean) => toastWhile(`Closing ${ws.label}…`, core.host(hostId).call("workspace.close", { workspaceId: ws.id, group }));
    try {
      await call(false);
      toast({ title: `Closed ${ws.label}`, duration: 2500 });
      return true;
    } catch (e) {
      if (classifyHerdrError(e).kind !== "groupCloseRequired") return tooOld(`Couldn't close ${ws.label}`, e);
      const group = await confirmAction({
        title: `${ws.label} has worktrees open`,
        body: "This TeleFlock host (before 0.10.0) can close this checkout only together with its worktrees' workspaces and their agents. The worktrees stay on disk.",
        confirmLabel: "Close all of them",
        danger: true,
      });
      if (!group) return false;
      try {
        await call(true);
        toast({ title: `Closed ${ws.label} and its worktrees`, duration: 2500 });
        return true;
      } catch (e2) {
        failToast(`Couldn't close ${ws.label}`, e2);
        return false;
      }
    }
  });
}

/** A linked worktree to remove: its herdr workspace, or, for a parked agent (Mark done closed the workspace), only its folder. */
export interface WorktreeTarget {
  /** The herdr workspace holding it; absent: removed by path (hosts ≥ 0.5.2, `Parked.worktree`). */
  workspaceId?: string;
  path: string;
  branch?: string;
  /** Named by this when there is no branch. */
  label: string;
  /** Uncommitted changes, when known: the first dialog warns about the force remove. */
  dirty: number;
}

export function worktreeTargetOf(ws: Workspace): WorktreeTarget {
  return { workspaceId: ws.id, path: ws.worktree?.path ?? ws.cwd, branch: ws.worktree?.branch, label: ws.label, dirty: ws.repo?.dirty ?? 0 };
}

/** tf-hostd 0.9.6 takes the parked (Done) cards that ran in a worktree off the board when it removes it; older ones keep them. */
const CARDS_LEAVE_MIN_HOSTD = "0.9.6";

/**
 * The cards that leave the board with a removed worktree, on a host whose tf-hostd takes parked cards along
 * (≥ 0.9.6; a version not known yet counts as no, so older hosts list none): the agents in the workspace that
 * closes with it, and the parked Done cards that ran in it (their worktree is it, or their folder is it or
 * inside it, like hostd's `parked::ran_in` but by the paths' text). Not one whose move to another host is
 * unfinished, nor an ended card (Review, waiting for Continue): the host keeps those.
 */
export function cardsLeaving(hostId: string, t: Pick<WorktreeTarget, "workspaceId" | "path">): AgentView[] {
  const version = getHostStates()[hostId]?.info.hostdVersion;
  if (!version || versionBelow(version, CARDS_LEAVE_MIN_HOSTD)) return [];
  return getAgentViews().filter((a) => {
    if (a.hostId !== hostId) return false;
    if (!a.parked) return !!t.workspaceId && a.workspaceId === t.workspaceId;
    const moving = a.parked.moved?.state === "moving" || a.parked.moved?.state === "interrupted";
    const folder = a.parked.worktree?.path ?? a.cwd?.replace(/ \(deleted\)$/, "");
    return !moving && !a.parked.ended && !!folder && (folder === t.path || folder.startsWith(`${t.path}/`) || folder.startsWith(`${t.path}\\`));
  });
}

/**
 * The confirm's sentence for the cards that leave the board ({@link cardsLeaving}); null when none does. Past
 * sessions lists omp sessions, so it is named only when every card is an omp agent's.
 */
export function cardsLeaveSentence(cards: readonly Pick<AgentView, "id" | "name" | "kind">[]): string | null {
  const names = cards.map((a) => a.name || a.id);
  if (names.length === 0) return null;
  const kept = cards.every((a) => a.kind === "omp");
  return names.length === 1
    ? `${names[0]}'s card leaves the board${kept ? "; the conversation stays in Past sessions" : ""}.`
    : `The cards of ${andList(names)} leave the board${kept ? "; their conversations stay in Past sessions" : ""}.`;
}

/**
 * Remove a linked worktree: confirm, then `worktree.remove` (a second, explicit confirm to force when it has
 * uncommitted changes; a trust prompt for repos owned by another user). The confirm names the cards that leave
 * the board with it ({@link cardsLeaving}). Toasts its own outcome and never rejects; resolves true once the
 * worktree is gone. `confirm` overrides the first dialog's title and button.
 */
export async function removeWorktree(hostId: string, ws: Workspace, confirm?: { title: string; confirmLabel: string }): Promise<boolean> {
  return removeWorktreeTarget(hostId, worktreeTargetOf(ws), confirm);
}

/** {@link removeWorktree} for any {@link WorktreeTarget}, a workspace-less one included. */
export function removeWorktreeTarget(hostId: string, t: WorktreeTarget, confirm?: { title: string; confirmLabel: string }): Promise<boolean> {
  return goAway(hostId, t.path, `removing worktree ${t.branch ?? t.label}`, () => askAndRemove(hostId, t, confirm));
}

async function askAndRemove(hostId: string, t: WorktreeTarget, confirm?: { title: string; confirmLabel: string }): Promise<boolean> {
  const { path, branch, dirty } = t;
  const name = branch ?? t.label;
  const leaving = cardsLeaveSentence(cardsLeaving(hostId, t));
  const ok = await confirmAction({
    title: confirm?.title ?? `Remove worktree ${name}?`,
    body: (
      <>
        Deletes the checkout at <span className="font-mono">{path}</span>
        {t.workspaceId ? " and closes its workspace." : "."}
        {branch && (
          <>
            {" "}
            The branch <span className="font-mono">{branch}</span> is kept.
          </>
        )}
        {leaving && ` ${leaving}`}
        {dirty > 0 && <span className="mt-2 block font-semibold text-warn">{dirty} uncommitted change{dirty === 1 ? "" : "s"} will need a force remove.</span>}
      </>
    ),
    confirmLabel: confirm?.confirmLabel ?? "Remove worktree",
    danger: true,
  });
  if (!ok) return false;
  let force = false;
  let trust = false;
  for (;;) {
    try {
      const removed = core.host(hostId).call("worktree.remove", t.workspaceId ? { workspaceId: t.workspaceId, force, trust } : { workspaceId: "", path, force, trust });
      await toastWhile(`Removing worktree ${name}…`, removed);
      toast({ title: `Removed worktree ${name}`, description: force ? "Forced — local changes were discarded." : undefined, duration: 3000 });
      return true;
    } catch (e) {
      const f = classifyHerdrError(e);
      if (f.kind === "dirtyNeedsForce" && !force) {
        force = await confirmAction({
          title: "The worktree has uncommitted changes",
          body: (
            <>
              Modified or untracked files in <span className="font-mono">{path}</span> will be <b>permanently deleted</b>. Commit or stash them first if you need
              them.
            </>
          ),
          confirmLabel: "Force remove",
          danger: true,
        });
        if (!force) return false;
        continue;
      }
      if (f.kind === "untrusted" && !trust) {
        trust = await confirmAction({
          title: "This repository is owned by another user",
          body: "git refuses to touch it (“dubious ownership”). Trusting it passes -c safe.directory for this removal only; your gitconfig is not changed.",
          confirmLabel: "Trust & remove",
        });
        if (!trust) return false;
        continue;
      }
      failToast(`Couldn't remove ${name}`, e);
      return false;
    }
  }
}

export async function renameTab(hostId: string, tab: Pick<Tab, "id" | "label">): Promise<void> {
  const key = draftKey("tab.rename", hostId, tab.id);
  const label = await promptText({ title: "Rename tab", label: "Label", initial: tab.label, draftKey: key, confirmLabel: "Rename" });
  if (!label || label === tab.label) return;
  try {
    await toastWhile(`Renaming tab ${tab.label}…`, core.host(hostId).call("tab.rename", { tabId: tab.id, label }));
    drafts.clear(key);
    toast({ title: `Renamed tab to ${label}`, duration: 2500 });
  } catch (e) {
    failToast("Couldn't rename the tab", e);
  }
}

/** A tab to close: its id and label, how many panes it has and how many of them agents work in. */
export interface TabToClose {
  id: string;
  label: string;
  panes: number;
  agents: number;
}

/** Close a tab: its panes (asks first when something runs there). True once it is gone. */
export function closeTab(hostId: string, tab: TabToClose): Promise<boolean> {
  const name = `tab ${tab.label}`;
  return close(hostId, { kind: "tab", id: tab.id, name }, async () => {
    const ok = await confirmAction({
      title: `Close ${name}?`,
      body: `Closes its ${tab.panes} pane${tab.panes === 1 ? "" : "s"}${tab.agents ? `, including ${tab.agents} running agent${tab.agents === 1 ? "" : "s"}` : ""}. Files on disk are untouched.`,
      confirmLabel: "Close tab",
      danger: true,
    });
    if (!ok) return false;
    try {
      await toastWhile(`Closing ${name}…`, core.host(hostId).call("tab.close", { tabId: tab.id }));
      toast({ title: `Closed ${name}`, duration: 2500 });
      return true;
    } catch (e) {
      return tooOld(`Couldn't close ${name}`, e);
    }
  });
}

/** Close a shell (or the program a pane no agent owns runs) by its pane: `name` as the user sees it. True once it is gone. */
export function closeShell(hostId: string, paneId: string, name: string): Promise<boolean> {
  return close(hostId, { kind: "pane", id: paneId, name }, async () => {
    const ok = await confirmAction({ title: `Close ${name}?`, body: "Ends the shell and any command still running in it.", confirmLabel: "Close", danger: true });
    if (!ok) return false;
    try {
      await toastWhile(`Closing ${name}…`, core.host(hostId).call("pane.close", { paneId }));
      toast({ title: `Closed ${name}`, duration: 2500 });
      return true;
    } catch (e) {
      return tooOld(`Couldn't close ${name}`, e);
    }
  });
}

export function closePane(hostId: string, pane: PaneInfo): Promise<boolean> {
  return closeShell(hostId, pane.id, paneName(pane));
}

/** Every action that applies to `ws`, in menu order. Pure; safe to call in render. */
export function workspaceActions(hostId: string, ws: Workspace): WorkspaceAction[] {
  const bind = (fn: (h: string, w: Workspace) => Promise<void>) => () => fn(hostId, ws);
  const actions: WorkspaceAction[] = [
    { id: "newAgent", label: "New agent here", description: ACTIONS.newAgent.description, icon: Bot, group: "create", run: bind(newAgentIn) },
    { id: "newShell", label: "New shell here", icon: SquareTerminal, group: "create", run: bind(newShell) },
  ];
  if (ws.repo) {
    actions.push({ id: "newWorktree", label: "New worktree from this repo", description: ACTIONS.newWorktree.description, icon: GitBranchPlus, group: "create", run: bind(newWorktreeFrom) });
    actions.push({ id: "review", label: ACTIONS.review.label, description: ACTIONS.review.description, icon: FileDiff, group: "manage", run: bind(openReview) });
  }
  actions.push(
    { id: "pastSessions", label: "Past sessions…", description: ACTIONS.pastSessions.description, icon: History, group: "manage", run: bind(revealPastSessions) },
    { id: "rename", label: "Rename…", icon: PencilLine, group: "manage", run: bind(renameWorkspace) },
  );
  if (ws.worktree)
    actions.push({ id: "removeWorktree", label: "Remove worktree…", icon: Trash2, danger: true, group: "danger", run: async () => void (await removeWorktree(hostId, ws)) });
  for (const tab of ws.tabs) {
    // Per tab: attach to what already runs there (nothing is created), then rename / close.
    for (const pane of tab.panes) {
      const agent = pane.agentId ? getAgentViews().find((a) => a.hostId === hostId && a.id === pane.agentId) : undefined;
      actions.push({
        id: `openPane:${pane.id}`,
        label: agent ? `Open ${agent.name}'s terminal` : `Open shell ${paneName(pane)}`,
        icon: SquareArrowOutUpRight,
        group: "tabs",
        section: tab.label,
        run: async () => navigate({ name: "terminal", hostId, paneId: pane.id }),
      });
    }
    actions.push(
      { id: `renameTab:${tab.id}`, label: "Rename tab…", icon: PencilLine, group: "tabs", section: tab.label, run: () => renameTab(hostId, tab) },
      {
        id: `closeTab:${tab.id}`,
        label: "Close tab",
        icon: PanelTopClose,
        danger: true,
        group: "tabs",
        section: tab.label,
        run: async () => void (await closeTab(hostId, { id: tab.id, label: tab.label, panes: tab.panes.length, agents: tab.panes.filter((p) => p.agentId).length })),
      },
    );
    for (const pane of tab.panes) {
      if (pane.agentId) continue;
      actions.push({
        id: `closePane:${pane.id}`,
        label: `Close shell ${paneName(pane)}`,
        icon: SquareX,
        danger: true,
        group: "tabs",
        section: tab.label,
        run: async () => void (await closePane(hostId, pane)),
      });
    }
  }
  actions.push({ id: "close", label: "Close workspace", icon: X, danger: true, group: "danger", run: async () => void (await closeWorkspace(hostId, ws)) });
  return actions;
}

/** A repository as its folder's row in the sidebar shows it: where its main checkout is, and that one's workspace while it is open. */
export interface RepoFolder {
  root: string;
  main?: Workspace;
}

/**
 * What applies to a repository as a whole, in menu order: its folder's row has these, the rows below it their own. An agent
 * or a shell started here opens the main checkout when it isn't.
 */
export function repoActions(hostId: string, { root, main }: RepoFolder): WorkspaceAction[] {
  return [
    { id: "newTask", label: ACTIONS.newTask.label, description: ACTIONS.newTask.description, icon: Send, group: "create", run: async () => openThread({ hostId, repo: root }) },
    { id: "newWorktree", label: ACTIONS.newWorktree.label, description: ACTIONS.newWorktree.description, icon: GitBranchPlus, group: "create", run: async () => useUi.getState().openDialog({ kind: "newWorktree", hostId, cwd: root }) },
    { id: "newAgent", label: "New agent here", description: ACTIONS.newAgent.description, icon: Bot, group: "create", run: async () => (main ? newAgentIn(hostId, main) : openNewAgent({ hostId, folder: root })) },
    { id: "newShell", label: "New shell here", icon: SquareTerminal, group: "create", run: async () => (main ? newShell(hostId, main) : openNewShell({ hostId, workspaceId: null, cwd: root, split: "tab" })) },
    { id: "pastSessions", label: "Past sessions…", description: ACTIONS.pastSessions.description, icon: History, group: "manage", run: async () => openPastSessions({ hostId, cwd: root, workspaceId: main?.id }) },
  ];
}

/**
 * The actions of a workspace's row in the sidebar, less those on another row: its repository's (the folder above it) and its
 * panes' (their rows below it). An only tab is the workspace itself, so tabs show from two on. `had`: what the pane sharing
 * the row offers already.
 */
export function rowActions(hostId: string, ws: Workspace, had: readonly WorkspaceActionId[] = []): WorkspaceAction[] {
  return workspaceActions(hostId, ws).filter(({ id, group }) => {
    if (group === "tabs") return ws.tabs.length > 1 && !id.startsWith("openPane:") && !id.startsWith("closePane:");
    return id !== "newWorktree" && !had.includes(id);
  });
}

export interface WorkspaceActionsMenuProps {
  hostId: string;
  workspace: Workspace;
  /** The trigger (rendered with `asChild`). */
  children: ReactNode;
  /** `dropdown` (click, default) or `context` (right-click / long-press: a sidebar row, `rowActions`). */
  mode?: "dropdown" | "context";
  home?: string;
  /**
   * Context mode only: the items of the pane that shares the workspace's row; the workspace's are a submenu below them, less
   * those `leading` has itself (`leadingHas`).
   */
  leading?: ReactNode;
  leadingHas?: readonly WorkspaceActionId[];
  /** Context mode: show only `leading` (a bulk menu over the selection), none of the workspace's own items. */
  leadingOnly?: boolean;
}

/** Actions by group, in menu order. */
function byGroup(actions: readonly WorkspaceAction[]): WorkspaceAction[][] {
  return (["create", "manage", "tabs", "danger"] as const).map((g) => actions.filter((a) => a.group === g)).filter((g) => g.length > 0);
}

/** Per-tab actions get the tab label as a heading before their first item. */
const heading = (g: WorkspaceAction[], i: number) => (g[i]?.section && g[i]?.section !== g[i - 1]?.section ? g[i]?.section : undefined);

/** The items, made (`of`) only while their menu is open: a sidebar row's closed menu builds none each time the row changes. */
function ContextItems({ of }: { of: () => WorkspaceAction[] }) {
  return byGroup(of()).map((g, i) => (
    <div key={g[0]?.group}>
      {i > 0 && <ContextMenuSeparator />}
      {g.map((a, j) => (
        <div key={a.id}>
          {heading(g, j) && <ContextMenuLabel className="truncate">Tab · {a.section}</ContextMenuLabel>}
          <ContextMenuItem icon={<a.icon />} danger={a.danger} title={a.description} onSelect={() => void a.run()}>
            {a.label}
          </ContextMenuItem>
        </div>
      ))}
    </div>
  ));
}

function DropdownItems({ hostId, workspace }: { hostId: string; workspace: Workspace }) {
  return byGroup(workspaceActions(hostId, workspace)).map((g) => (
    <div key={g[0]?.group}>
      <DropdownMenuSeparator />
      {g.map((a, j) => (
        <div key={a.id}>
          {heading(g, j) && <DropdownMenuLabel className="truncate">Tab · {a.section}</DropdownMenuLabel>}
          <DropdownMenuItem icon={<a.icon />} danger={a.danger} title={a.description} onSelect={() => void a.run()}>
            {a.label}
          </DropdownMenuItem>
        </div>
      ))}
    </div>
  ));
}

/** The right-click menu of a repository's folder in the sidebar (`repoActions`). */
export function RepoActionsMenu({ hostId, repo, children }: { hostId: string; repo: RepoFolder; children: ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextItems of={() => repoActions(hostId, repo)} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

const MENU_H = "max-h-[min(560px,var(--radix-context-menu-content-available-height))]";

/** Ready-made menu of `workspaceActions` for the sidebar tree and Review. */
export function WorkspaceActionsMenu({ hostId, workspace, children, mode = "dropdown", home, leading, leadingHas, leadingOnly }: WorkspaceActionsMenuProps) {
  if (mode === "context") {
    const items = <ContextItems of={() => rowActions(hostId, workspace, leadingHas)} />;
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent className={MENU_H}>
          {leading ?? items}
          {leading && !leadingOnly && (
            <>
              <ContextMenuSeparator />
              <ContextMenuSub>
                <ContextMenuSubTrigger icon={workspace.worktree ? <GitBranch /> : <FolderOpen />}>{workspace.worktree ? "Worktree" : "Workspace"}</ContextMenuSubTrigger>
                <ContextMenuSubContent className={MENU_H}>{items}</ContextMenuSubContent>
              </ContextMenuSub>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(560px,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
        <DropdownMenuLabel className="max-w-64 truncate normal-case tracking-normal">
          {workspace.label} <span className="font-mono font-normal text-mute-2">{tildify(workspace.cwd, home)}</span>
        </DropdownMenuLabel>
        <DropdownItems hostId={hostId} workspace={workspace} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
