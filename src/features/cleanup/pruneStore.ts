import { create } from "zustand";
import type { CleanupPlanRef, CleanupWorktree } from "@/core/gen";

/** A prune preview asked for: a row's Prune, "Prune all idle", or the low-disk notice's biggest worktrees. */
export interface PruneAsk {
  hostId: string;
  worktrees: CleanupPlanRef[];
  /** The dialog's title: "Prune feat/ws-reconnect?", "Prune every idle worktree?". */
  title: string;
  /** Every ask gets a fresh preview. */
  gen: number;
}

interface PruneDialogState {
  /** The preview on show (it becomes the run's progress once confirmed), until it closes. */
  ask: PruneAsk | null;
  /** The host whose running prune the dialog shows again (its progress reopened from the Disk tile). */
  watch: string | null;
}

/** The Cleanup page's prune dialog; the page mounts it, anything may open it (the low-disk notice navigates there). */
export const usePruneDialog = create<PruneDialogState>(() => ({ ask: null, watch: null }));

let gen = 0;

export function openPrune(hostId: string, worktrees: readonly CleanupWorktree[], title: string): void {
  gen += 1;
  usePruneDialog.setState({ ask: { hostId, worktrees: worktrees.map((w) => ({ path: w.path, repoRoot: w.repoRoot })), title, gen }, watch: null });
}

export function watchPrune(hostId: string): void {
  usePruneDialog.setState({ ask: null, watch: hostId });
}

export function closePrune(): void {
  usePruneDialog.setState({ ask: null, watch: null });
}
