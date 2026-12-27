import { type AgentView, core, getAgentViews, getWorkspacesSnapshot, markResuming, navigate, parseAgentKey, resumeAgent, showAtOnce, useSettings, useUi } from "@/core";
import { isChat } from "@/core/chats";
import type { Answer, ApiError } from "@/core/gen";
import { dismissToast, morphTo, phoneLayout, toast } from "@/design";
import { blockedAction } from "@/features/browser/actions";
import { haptic } from "@/features/shell/haptics";
import { confirmResumeMoved } from "@/features/move/resumeGuard";
import { openNote } from "@/features/notes/editor";
import { keepAsDrafts } from "@/features/replies/actions";
import { retryTurn } from "@/features/session/resume/actions";
import { useSessionUi } from "@/features/session/state";
import { stopTurn } from "@/features/session/stop";
import { removeWorktreeTarget, type WorktreeTarget, worktreeTargetOf } from "@/features/workspace/workspaceActions";
import { useBoard } from "./boardStore";
import type { BulkAction } from "./selection";

function isApiError(e: unknown): e is ApiError {
  return typeof e === "object" && e !== null && "code" in e && "message" in e;
}

/** Toast an ApiError (or anything thrown) with its hint (and, for a browser the organization's policy blocks, the way out). */
export function reportError(title: string, err: unknown): void {
  const description = isApiError(err) ? [err.message, err.hint].filter(Boolean).join(" — ") : String(err);
  toast({ title, description, status: "error", action: blockedAction(err) });
}

/** What a toast calls an agent: its name on the board, not herdr's agent id (a terminal id, `term_65f3…`). */
function agentLabel(key: string): string {
  return getAgentViews().find((a) => a.key === key)?.name || parseAgentKey(key).agentId;
}

/** `agent.answer` for a pending request. Rejects (after toasting) on failure. */
export async function answerAgent(key: string, requestId: string, answer: Answer): Promise<void> {
  const { hostId, agentId } = parseAgentKey(key);
  try {
    await core.host(hostId).call("agent.answer", { agentId, requestId, answer });
    haptic("success");
  } catch (err) {
    haptic("warning");
    reportError(`Couldn't answer ${agentLabel(key)}`, err);
    throw err;
  }
}

/**
 * `agent.archive` (Mark done: Review → Done when true; Reopen: Done → Review when false). Mark done
 * also closes the pane once the agent is idle (`Settings.closeDone`; the agent stays in Done,
 * parked); reopening a parked agent resumes it under a new id (views follow it). The card changes
 * lanes at once and goes back when the host refuses. `after`: the call this one takes back, which
 * the host gets first.
 */
export async function setArchived(key: string, archived: boolean, after?: Promise<void>): Promise<void> {
  const { hostId, agentId } = parseAgentKey(key);
  const agentNow = () => getAgentViews().find((a) => a.key === key);
  // a card that moved to another host forks an older copy when it resumes here: ask first
  if (!archived && agentNow()?.parked && !(await confirmResumeMoved(key))) return;
  const call = async () => {
    await after?.catch(() => {});
    const parked = !archived && agentNow()?.parked != null;
    if (parked) markResuming(key, true);
    try {
      await core.host(hostId).call("agent.archive", archived ? { agentId, archived, close: useSettings.getState().closeDone } : { agentId, archived });
    } catch (err) {
      if (parked) markResuming(key, false);
      throw err;
    }
  };
  // The host's rule: a card at work or waiting for an answer stays in its lane, done or not.
  const column = agentNow()?.column;
  const rests = column === "review" || column === "done";
  haptic("success");
  try {
    await (rests ? showAtOnce(key, { agent: { archived, column: archived ? "done" : "review" } }, call()) : call());
  } catch (err) {
    haptic("warning");
    reportError(archived ? `Couldn't mark ${agentLabel(key)} done` : `Couldn't reopen ${agentLabel(key)}`, err);
    throw err;
  }
}

/**
 * Resume a parked agent (its pane was closed when it was marked done): omp --resume in a new pane.
 * Resolves to the new agent's key (null when it failed or never showed up; failures toast).
 */
export async function resumeParked(key: string): Promise<string | null> {
  if (!(await confirmResumeMoved(key))) return null;
  try {
    const next = await resumeAgent(key);
    haptic("success");
    return next;
  } catch (err) {
    haptic("warning");
    if (isApiError(err) && err.code === "unknown_method") toast({ title: "This host can't resume closed agents", description: "Update TeleFlock on the host, or reopen it from Past sessions.", status: "error" });
    else reportError(`Couldn't resume ${agentLabel(key)}`, err);
    return null;
  }
}

/**
 * Mark done with an Undo toast (cards, menus, drops, swipes, bulk): no confirm step, one click to revert.
 * Resolves to the keys that were marked done (failures toast on their own).
 */
export async function archiveWithUndo(keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const label = keys.length === 1 ? agentLabel(keys[0] ?? "") : `${keys.length} agents`;
  // What they left for later (§6.31) can become Dispatch drafts right here.
  const keep = keepAsDrafts(keys);
  const calls = keys.map((k) => setArchived(k, true));
  const said = toast({
    title: `Marked ${label} done`,
    status: "done",
    action: { label: "Undo", onClick: () => keys.forEach((k, i) => void setArchived(k, false, calls[i]).catch(() => {})) },
    ...(keep ? { secondary: keep, duration: 8000 } : {}),
  });
  const results = await Promise.allSettled(calls);
  const done = keys.filter((_, i) => results[i]?.status === "fulfilled");
  if (done.length === 0) dismissToast(said);
  return done;
}

/**
 * The agent's linked worktree: its live workspace's, else, for a parked agent (Mark done closed the
 * workspace), the checkout its card remembers (hosts ≥ 0.5.2). A chat never has one.
 */
export function agentWorktree(agent: AgentView): WorktreeTarget | null {
  if (isChat(agent)) return null;
  const ws = getWorkspacesSnapshot().find((w) => w.hostId === agent.hostId && w.ws.id === agent.workspaceId)?.ws;
  if (ws?.worktree) return worktreeTargetOf(ws);
  const parked = agent.parked?.worktree;
  if (!parked) return null;
  return { path: parked.path, branch: agent.branch, label: parked.path.split(/[\\/]/).filter(Boolean).pop() ?? parked.path, dirty: 0 };
}

/**
 * The shared `removeWorktree` flow (confirm, force confirm when dirty, trust prompt) for the agent's linked
 * worktree, then Mark done while the agent is still on the board and not done yet. Never rejects.
 */
async function removeAgentWorktree(key: string, confirm: (agent: AgentView, name: string) => { title: string; confirmLabel: string }, missing: string): Promise<void> {
  const { hostId } = parseAgentKey(key);
  const agent = getAgentViews().find((a) => a.key === key);
  const target = agent ? agentWorktree(agent) : null;
  if (!agent || !target) {
    toast({ title: "No worktree to remove", description: `${agent?.name ?? "This agent"} doesn't run in a linked worktree. ${missing}`, status: "error" });
    return;
  }
  const removed = await removeWorktreeTarget(hostId, target, confirm(agent, target.branch ?? target.label));
  // Removing the worktree usually closes the agent's pane with it; archive only what is still on the board.
  if (removed && getAgentViews().some((a) => a.key === key && !a.archived)) await setArchived(key, true).catch(() => {});
}

/** Mark done & remove worktree (Review cards, Review's wrap-up): `removeAgentWorktree`. Never rejects. */
export async function markDoneAndRemove(key: string): Promise<void> {
  await removeAgentWorktree(key, (agent) => ({ title: `Mark ${agent.name} done and remove its worktree?`, confirmLabel: "Mark done & remove" }), "Use Mark done instead.");
}

/**
 * Delete worktree (Review/Done cards whose pull request is merged or closed, parked ones included):
 * `removeAgentWorktree`, so a Review card is marked done afterwards. Never rejects.
 */
export async function deleteWorktree(key: string): Promise<void> {
  await removeAgentWorktree(
    key,
    (agent, name) =>
      agent.archived
        ? { title: `Delete worktree ${name}?`, confirmLabel: "Delete worktree" }
        : { title: `Delete worktree ${name} and mark ${agent.name} done?`, confirmLabel: "Delete & mark done" },
    "It may be gone already.",
  );
}

/** Whether an agent's notifications are muted (`Settings.mutedAgents`). */
export function useMuted(key: string): boolean {
  return useSettings((s) => (s.mutedAgents ?? []).includes(key));
}

/** Mute or unmute agents: their needs-you cards stay on the board, but they stop pinging you. */
export async function setMuted(keys: readonly string[], muted: boolean): Promise<void> {
  const s = useSettings.getState();
  const cur = s.mutedAgents ?? [];
  const next = muted ? [...cur, ...keys.filter((k) => !cur.includes(k))] : cur.filter((k) => !keys.includes(k));
  try {
    await s.update({ mutedAgents: next });
  } catch (err) {
    reportError(muted ? "Couldn't mute" : "Couldn't unmute", err);
  }
}

/**
 * Runs a bulk action of a multi-selection (`bulkActions`: the board's SelectionBar, the sidebar's menu) on its agents. Those
 * that move on by it end the selection: the next click opens a card again.
 */
export function runBulk({ id, keys }: BulkAction): void {
  if (id === "markDone" || id === "reopen") useBoard.getState().clearPicked();
  if (id === "markDone") void archiveWithUndo(keys);
  else if (id === "reopen") for (const k of keys) void setArchived(k, false).catch(() => {});
  else if (id === "resume") for (const k of keys) void retryTurn(k);
  else if (id === "stop") for (const k of keys) void stopTurn(k);
  else if (id === "note") openNote(keys);
  else void setMuted(keys, id === "mute");
}

/** Open the agent's session; tagged cards on screen morph into its header (design `morphTo`). */
export function openAgent(key: string): void {
  const { hostId, agentId } = parseAgentKey(key);
  morphTo(key, () => navigate({ name: "agent", hostId, agentId }));
}

/**
 * Open the session with the composer focused (fresh agents waiting for their first prompt). The
 * composer's draft (text and images) is kept.
 */
export function promptAgent(key: string): void {
  useSessionUi.getState().focusComposer(key);
  openAgent(key);
}

/** "Review diff" makes sense only in a git repo with something to look at; never for a chat. */
export function canReview(agent: { repo?: string; diff?: { files: number }; turns: number; chat?: boolean }): boolean {
  return !isChat(agent) && !!agent.repo && ((agent.diff?.files ?? 0) > 0 || agent.turns > 0);
}

/** Ctrl/⌘+click on a Terminal button: the terminal beside what is on screen, not its full view. */
export function wantsBeside(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return e.ctrlKey || e.metaKey;
}

/**
 * Open the agent's terminal: its full view, or `beside` what is on screen in the split pane (phones
 * have none: always the full view). A parked agent has no pane: it resumes first, then its new pane opens.
 */
export function openTerminal(key: string, beside = false): void {
  if (getAgentViews().some((a) => a.key === key && a.parked)) {
    void resumeParked(key).then((next) => next && openTerminal(next, beside));
    return;
  }
  const { hostId, agentId } = parseAgentKey(key);
  const { split, setSplit, answerNextOpen, setAnswerNext } = useUi.getState();
  // "Answer in terminal" in the Answer-next HUD, which would cover it.
  if (answerNextOpen) setAnswerNext(false);
  if (beside && !phoneLayout()) {
    setSplit({ kind: "terminal", hostId, agentId });
    return;
  }
  // The full view replaces the same terminal beside.
  if (split?.kind === "terminal" && split.hostId === hostId && split.agentId === agentId) setSplit(null);
  navigate({ name: "terminal", hostId, agentId });
}

/** Answer-next HUD, starting at this agent. */
export function openAnswerHud(key: string): void {
  const ui = useUi.getState();
  ui.select(key);
  ui.setAnswerNext(true);
}
