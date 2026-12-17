import { parseAgentKey } from "@/core";
import type { AwayPlanItem, AwayWindow, HostInfo } from "@/core/gen";
import { type Stall, stallWords } from "./forecast";

/*
 * Away until (architecture §3.23 "Away", §6.35): the window each host keeps (`HostInfo.away`,
 * `host.awaySet`), its default end from quiet hours, the plan it carries for the morning digest,
 * and when Before you go is offered as quiet hours start. Pure (tested in `away.test.ts`).
 */

const MIN = 60_000;
/** tf-proto `AWAY_MIN_SECS` / `AWAY_MAX_SECS`. */
export const AWAY_MIN_SECS = 60;
export const AWAY_MAX_SECS = 86_400;
/** Where the night ends without quiet hours. */
export const DEFAULT_END = "07:00";
/** Quiet hours offer Before you go this long after they start, once a night. */
export const OFFER_WITHIN_MS = 2 * 60 * MIN;

/** Minutes since midnight of `HH:MM`, or null when malformed. */
function minutes(hhmm: string | undefined): number | null {
  const m = hhmm ? /^(\d{1,2}):(\d{2})$/.exec(hhmm) : null;
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v < 24 * 60 ? v : null;
}

/** The next time the clock reads `hhmm` after `now` (local time): later today, else tomorrow. */
export function nextAt(hhmm: string, now: number): number | null {
  const m = minutes(hhmm);
  if (m === null) return null;
  const d = new Date(now);
  d.setHours(Math.floor(m / 60), m % 60, 0, 0);
  let at = d.getTime();
  if (at <= now) {
    d.setDate(d.getDate() + 1);
    d.setHours(Math.floor(m / 60), m % 60, 0, 0);
    at = d.getTime();
  }
  return at;
}

/** Where tonight ends: the end of quiet hours when they are set, else 07:00, next time the clock reads it. */
export function defaultUntil(quietEnd: string | undefined, now: number): number {
  return nextAt(quietEnd ?? DEFAULT_END, now) ?? (nextAt(DEFAULT_END, now) as number);
}

/** `host.awaySet`'s `secs` for a window ending at `until`: 1 minute to 24 hours from now. */
export function awaySecs(until: number, now: number): number {
  return Math.min(AWAY_MAX_SECS, Math.max(AWAY_MIN_SECS, Math.ceil((until - now) / 1000)));
}

/** The window that holds on a host now (no end recorded, `until` ahead). */
export function holdingWindow(info: Pick<HostInfo, "away"> | undefined, now: number): AwayWindow | undefined {
  const w = info?.away?.window;
  return w && w.endedAt === undefined && now < w.until ? w : undefined;
}

/** The latest end of the windows that hold (the chip's "Away until …"), or null when none does. */
export function awayUntil(infos: readonly (Pick<HostInfo, "away"> | undefined)[], now: number): number | null {
  let until: number | null = null;
  for (const info of infos) {
    const w = holdingWindow(info, now);
    if (w && (until === null || w.until > until)) until = w.until;
  }
  return until;
}

/**
 * One host's plan for the morning digest (`AwayWindow.plan`): every stall the sheet showed for it
 * (a limit for each host whose agents it stops), whether its fix was taken (`fixed`: acted on, or
 * gone since the sheet opened), and the decisions asked for in advance.
 */
export function planFor(hostId: string, shown: readonly Stall[], fixed: ReadonlySet<string>, asked?: { agents: number; answered: number }): AwayPlanItem[] {
  const items: AwayPlanItem[] = [];
  for (const s of shown) {
    const here = s.kind === "limit" ? s.hostIds.includes(hostId) : s.hostId === hostId;
    if (!here) continue;
    const agentId = "agentKey" in s ? parseAgentKey(s.agentKey).agentId : undefined;
    items.push({ kind: s.kind === "autoResume" ? "stopped" : s.kind, ...(agentId ? { agentId } : {}), label: stallWords(s).title, fixed: fixed.has(s.id) });
  }
  if (asked && asked.agents > 0) {
    items.push({ kind: "ask", label: `Asked ${asked.agents} agent${asked.agents === 1 ? "" : "s"} for decisions; answered ${asked.answered} in advance`, fixed: asked.answered > 0 });
  }
  return items;
}

/** Quiet hours as start and end minutes, or null when off. */
function quietSpan(start: string | undefined, end: string | undefined): { a: number; b: number } | null {
  const a = minutes(start);
  const b = minutes(end);
  return a === null || b === null || a === b ? null : { a, b };
}

/**
 * The night Before you go is offered for at `now`: the start of tonight's quiet hours (epoch ms,
 * its key) when they began at most {@link OFFER_WITHIN_MS} ago, else null.
 */
export function quietOffer(start: string | undefined, end: string | undefined, now: number): number | null {
  const span = quietSpan(start, end);
  if (!span) return null;
  const d = new Date(now);
  const t = d.getHours() * 60 + d.getMinutes();
  // The start of the quiet hours that hold now: today's, or yesterday's when they wrap past midnight.
  const inside = span.a < span.b ? t >= span.a && t < span.b : t >= span.a || t < span.b;
  if (!inside) return null;
  const s = new Date(now);
  if (t < span.a) s.setDate(s.getDate() - 1);
  s.setHours(Math.floor(span.a / 60), span.a % 60, 0, 0);
  const begun = s.getTime();
  return now - begun <= OFFER_WITHIN_MS ? begun : null;
}
