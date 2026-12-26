import type { Agent, TranscriptItem, UndoRan, UserItem } from "@/core/gen";
import type { Step } from "./scripts";

/*
 * "Undo last message" on the demo host (`agent.undoMessage`): what tf-hostd reads from the
 * transcript for it, and what a demo agent (`./agent` `undoMessage`) keeps to go back there.
 */

/** Where a message found its agent. */
export interface Before {
  agent: Pick<Agent, "archived" | "state" | "stateSince" | "title" | "turns">;
  line?: string;
  turnStartedAt?: number;
  lastTurnEndedAt?: number;
  /** omp's F5 had a stopped turn to run again. */
  stopped: boolean;
  /** What the turn it steered had left to do; absent for a message that started its own. */
  steps?: Step[];
}

/** The newest message sent, the one Undo takes back; none once omp summed it up (a shake and a spotlight sum nothing up). */
export function lastSent(items: readonly TranscriptItem[]): UserItem | undefined {
  const item = items.findLast((x) => (x.kind === "compaction" && x.method !== "shake" && x.method !== "spotlight") || (x.kind === "user" && !x.synthetic));
  return item?.kind === "user" ? item : undefined;
}

/** Tools that change nothing outside the conversation. */
const HARMLESS: Record<string, true> = {
  read: true,
  grep: true,
  search: true,
  glob: true,
  find: true,
  lsp: true,
  web_search: true,
  wait: true,
  todo: true,
  ask: true,
  present: true,
  present_pull_requests: true,
  request_secret: true,
  use_user_browser: true,
};

/** What an agent did in `rows`, the ones after a message, that stays when they go. */
export function ranIn(rows: readonly TranscriptItem[]): UndoRan {
  const ran: UndoRan = { commands: 0, files: 0, subagents: 0, tools: 0, background: 0 };
  const files = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "tool" || row.userRun || row.status === "pending" || row.status === "denied") continue;
    const { view } = row;
    if (view?.type === "diff") for (const f of view.files) files.add(f.path);
    else if (view?.type === "task") ran.subagents += Math.max(1, view.agents.length);
    else if (row.tool === "bash" || row.tool === "eval") {
      ran.commands++;
      if (view?.type === "bash" && view.background && row.status === "running") ran.background++;
    } else if (!HARMLESS[row.tool]) ran.tools++;
  }
  ran.files = files.size;
  return ran;
}
