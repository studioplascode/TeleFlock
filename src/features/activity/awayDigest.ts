import type { AwayPlanItem, AwayWindow, HostInfo, HostState } from "@/core/gen";
import { formatUsd } from "@/design/lib/format";

/** What happened on a host while the app was away from it (`WhileAwayToast`). */
export interface AwayCounts {
  /** Turns that finished in the gap (`host.activity`). */
  finished: number;
  /** Agents in Needs you now. */
  needsNow: number;
  /** Questions decide for me answered in the gap that nobody reviewed yet (`HostInfo.decisions`). */
  decided: number;
  /** Spent in the gap; null when the cost before it is unknown. */
  spent: number | null;
}

/** The "While you were away" digest: "finished 2 · needs you 1 · decided 3 questions for you · spent $1.20". */
export function awayDigest(c: AwayCounts): string[] {
  return [
    `finished ${c.finished}`,
    `needs you ${c.needsNow}`,
    ...(c.decided > 0 ? [`decided ${c.decided} question${c.decided === 1 ? "" : "s"} for you`] : []),
    ...(c.spent !== null ? [`spent ${formatUsd(c.spent)}`] : []),
  ];
}

/** An Away window that ended (hosts keep the last one a day). */
export type EndedWindow = AwayWindow & { endedAt: number };

/** A window shorter than this was no night away: nothing reports on it. */
const MIN_WINDOW_MS = 10 * 60_000;

/** A host's Away window that is over and worth a report. */
export function endedWindow(info: Pick<HostInfo, "away">): EndedWindow | undefined {
  const w = info.away?.window;
  return w?.endedAt !== undefined && w.endedAt - w.since >= MIN_WINDOW_MS ? (w as EndedWindow) : undefined;
}

/** An Away window that ended, its plan, and what the night brought on its host. */
export interface PlanOutcome {
  /** When it was set, its planned end, when it ended, and on which device when that was early. */
  since: number;
  until: number;
  endedAt: number;
  endedBy?: string;
  /** What Before you go foresaw when it was set (`AwayWindow.plan`). */
  plan: readonly AwayPlanItem[];
  /** Turns that finished in the window (`host.activity`); null when what is loaded doesn't reach back that far. */
  finished: number | null;
  /** Questions decide for me answered, and requests it declined, in the window (unreviewed). */
  decided: number;
  declined: number;
  /** Agents that waited on you through the end of the window and still do; `foreseen`: the plan named it and it was not fixed. */
  waiting: readonly { name: string; foreseen: boolean }[];
}

export interface PlanDigest {
  parts: string[];
  status: "needs-you" | "review" | "running";
  /** Answer next while something needs you, else Review (the Inbox's decisions). */
  action?: "answer" | "review";
}

/** Agents that waited on the user through the end of `w` and still do ({@link PlanOutcome.waiting}). */
export function stillWaiting(agents: HostState["agents"], w: EndedWindow): PlanOutcome["waiting"] {
  const foreseen = new Set((w.plan ?? []).filter((i) => i.kind === "prompt" && !i.fixed && i.agentId).map((i) => i.agentId));
  return agents.filter((a) => !a.parked && a.column === "needs" && a.needs && a.needs.since < w.endedAt).map((a) => ({ name: a.name, foreseen: foreseen.has(a.id) }));
}

/** What a host says about its Away window that ended, for {@link planDigest}. */
export function planOutcome(state: Pick<HostState, "info" | "agents">, w: EndedWindow, finished: number | null): PlanOutcome {
  const inWindow = (x: { at: number }) => x.at >= w.since && x.at <= w.endedAt;
  return {
    since: w.since,
    until: w.until,
    endedAt: w.endedAt,
    endedBy: w.endedBy,
    plan: w.plan ?? [],
    finished,
    decided: (state.info.decisions ?? []).filter(inWindow).length,
    declined: (state.info.declines ?? []).filter(inWindow).length,
    waiting: stillWaiting(state.agents, w),
  };
}

/**
 * The morning digest against the plan: how the window went (as planned, or ended early on a
 * device), how many of the foreseen stalls were fixed before leaving, what decide for me did, and
 * what still waits: as foreseen, or a stall nobody saw coming. `clock` formats a time of day.
 */
export function planDigest(o: PlanOutcome, clock: (at: number) => string): PlanDigest {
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
    ...(o.finished !== null ? [`finished ${o.finished}`] : []),
    ...(foreseen.length > 0 ? [`${foreseen.length} still wait${foreseen.length === 1 ? "s" : ""} as foreseen (${foreseen.map((w) => w.name).join(", ")})`] : []),
    ...(unforeseen.length > 0 ? [`${unforeseen.length} stalled unforeseen (${unforeseen.map((w) => w.name).join(", ")})`] : []),
  ];
  const reviewed = o.decided + o.declined > 0;
  return {
    parts,
    status: o.waiting.length > 0 ? "needs-you" : reviewed || (o.finished ?? 0) > 0 ? "review" : "running",
    action: o.waiting.length > 0 ? "answer" : reviewed ? "review" : undefined,
  };
}
