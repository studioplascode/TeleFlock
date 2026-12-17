import type { AwayPlanItem } from "@/core/gen";
import { formatUsd } from "@/design/lib/format";

/** What happened on a host while the app was away from it (`WhileAwayToast`). */
export interface AwayCounts {
  /** Turns that finished, and questions asked, in the gap (`host.activity`). */
  finished: number;
  asked: number;
  /** Agents in Needs you now. */
  needsNow: number;
  /** Questions decide for me answered in the gap that nobody reviewed yet (`HostInfo.decisions`). */
  decided: number;
  /** Spent in the gap; null when the cost before it is unknown. */
  spent: number | null;
}

export interface AwayDigest {
  /** "finished 2 · needs you 1 · decided 3 questions for you · spent $1.20". */
  parts: string[];
  status: "needs-you" | "review" | "running";
  /** Answer next while something needs you, else Review (the Inbox's decisions), else Activity. */
  action: "answer" | "review" | "activity";
}

/** An Away window that ended, its plan, and what the night brought on its host (`WhileAwayToast`). */
export interface PlanOutcome {
  /** When it was set, its planned end, when it ended, and on which device when that was early. */
  since: number;
  until: number;
  endedAt: number;
  endedBy?: string;
  /** What Before you go foresaw when it was set (`AwayWindow.plan`). */
  plan: readonly AwayPlanItem[];
  /** Turns that finished in the window (`host.activity`). */
  finished: number;
  /** Questions decide for me answered, and requests it declined, in the window (unreviewed). */
  decided: number;
  declined: number;
  /** Agents that waited on you through the end of the window and still do; `foreseen`: the plan named it and it was not fixed. */
  waiting: readonly { name: string; foreseen: boolean }[];
  /** Spent in the window; null when unknown. */
  spent: number | null;
}

/**
 * The morning digest against the plan: how the window went (as planned, or ended early on a
 * device), how many of the foreseen stalls were fixed before leaving, what decide for me did, and
 * what still waits: as foreseen, or a stall nobody saw coming. `clock` formats a time of day.
 */
export function planDigest(o: PlanOutcome, clock: (at: number) => string): AwayDigest {
  const stalls = o.plan.filter((i) => i.kind !== "ask");
  const fixed = stalls.filter((i) => i.fixed).length;
  const ask = o.plan.find((i) => i.kind === "ask");
  const foreseen = o.waiting.filter((w) => w.foreseen);
  const unforeseen = o.waiting.filter((w) => !w.foreseen);
  const parts = [
    o.endedBy ? `away ${clock(o.since)}–${clock(o.endedAt)}, ended on ${o.endedBy}` : `away ${clock(o.since)}–${clock(o.until)} as planned`,
    stalls.length > 0 ? `${fixed} of ${stalls.length} foreseen stall${stalls.length === 1 ? "" : "s"} fixed before you left` : "nothing foreseen",
    ...(ask ? [ask.label.replace(/^Asked/, "asked")] : []),
    ...(o.decided > 0 ? [`decided ${o.decided} for you`] : []),
    ...(o.declined > 0 ? [`declined ${o.declined}`] : []),
    `finished ${o.finished}`,
    ...(foreseen.length > 0 ? [`${foreseen.length} still wait${foreseen.length === 1 ? "s" : ""} as foreseen (${foreseen.map((w) => w.name).join(", ")})`] : []),
    ...(unforeseen.length > 0 ? [`${unforeseen.length} stalled unforeseen (${unforeseen.map((w) => w.name).join(", ")})`] : []),
    ...(o.spent !== null && o.spent >= 0.005 ? [`spent ${formatUsd(o.spent)}`] : []),
  ];
  const reviewed = o.decided + o.declined > 0;
  return {
    parts,
    status: o.waiting.length > 0 ? "needs-you" : reviewed || o.finished > 0 ? "review" : "running",
    action: o.waiting.length > 0 ? "answer" : reviewed ? "review" : "activity",
  };
}

/** The "While you were away" digest, or null when nothing happened worth a toast. */
export function awayDigest(c: AwayCounts): AwayDigest | null {
  if (c.finished === 0 && c.needsNow === 0 && c.asked === 0 && c.decided === 0 && (c.spent === null || c.spent < 0.005)) return null;
  const parts = [
    `finished ${c.finished}`,
    `needs you ${c.needsNow}`,
    ...(c.decided > 0 ? [`decided ${c.decided} question${c.decided === 1 ? "" : "s"} for you`] : []),
    ...(c.spent !== null ? [`spent ${formatUsd(c.spent)}`] : []),
  ];
  return {
    parts,
    status: c.needsNow > 0 ? "needs-you" : c.finished > 0 || c.decided > 0 ? "review" : "running",
    action: c.needsNow > 0 ? "answer" : c.decided > 0 ? "review" : "activity",
  };
}
