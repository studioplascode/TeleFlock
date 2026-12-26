import type { AgentView } from "@/core";
import type { AccountLimits, Automation } from "@/core/gen";
import { estimatedEnd, roundPct, type TimeLeft, timeLeft } from "@/core/progress";
import { providerName } from "@/features/accounts/providers";
import { currentCountdown } from "@/features/autoAnswer/format";
import { clock, limitStalls } from "@/features/beforeYouGo/forecast";
import { formatClock } from "@/features/session/resume/words";
import { shortWindow } from "../limitHeadline";

/*
 * The next two hours, the pure part (tested in `hours.test.ts`): which working agent is back first by its own estimate,
 * when a limit runs out and returns, and what goes on without the user.
 */

const MIN = 60_000;
/** How far the card looks ahead. */
export const SPAN_MS = 120 * MIN;
/** Agents that resume this close to a limit's return resume because of it. */
const WITH_RETURN_MS = 5 * MIN;

/** An online host. */
export interface HoursHost {
  hostId: string;
  agents: readonly AgentView[];
  limits?: AccountLimits;
  automations?: readonly Automation[];
}

/** A working agent and the end it estimates. */
export interface Back {
  key: string;
  name: string;
  /** That end is ahead, has just passed (any minute now) or passed a while ago; or it says nothing (yet). */
  state: TimeLeft["kind"] | "unsaid";
  /** The end it estimates; now, while it says nothing. */
  at: number;
  /** How far along it says it is. */
  pct?: number;
}

/** A provider's limit while agents have to wait for it: one, however many hosts draw on it. */
export interface Gap {
  provider: string;
  name: string;
  /** "5h"; absent when only the agents it stopped tell of it. */
  window?: string;
  /** When it runs out, an estimate; not after now: it has. */
  outAt: number;
  backAt?: number;
  /** How many agents wait for it then. */
  agents: number;
}

/** What happens without the user: a question answered, an agent that goes on, an automation. */
export interface Own {
  id: string;
  kind: "picks" | "answers" | "declines" | "resumes" | "retries" | "starts";
  at: number;
  /** The time is a guess. */
  about: boolean;
  /** The agent's name, or the automation's. */
  name: string;
  /** The agent; absent for an automation. */
  key?: string;
  /** Whose limit it waits for. */
  provider?: string;
}

export interface Hours {
  /** The working agents: those back within the two hours, soonest first, those past their estimates, those that need longer, those that say nothing. */
  backs: Back[];
  gaps: Gap[];
  /** Within the two hours, soonest first. */
  own: Own[];
  /** The next automation and the next limit reset, however far off. */
  next: { automation?: { name: string; at: number }; reset?: { name: string; at: number } };
}

const soonest = <T extends { at: number }>(list: readonly T[]): T | undefined => list.reduce<T | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined);

/** Whom to expect first: an agent past its estimate says no time, but rather sooner than one that needs hours. */
function turnOf(b: Back, until: number): number {
  if (b.state === "unsaid") return 3;
  if (b.state === "over") return 1;
  return b.at < until ? 0 : 2;
}

export function hoursOf(hosts: readonly HoursHost[], now: number): Hours {
  const until = now + SPAN_MS;
  const backs: Back[] = [];
  const own: Own[] = [];
  /** By provider: agents a limit stopped, and when it lets them go on (once a reset tells). */
  const stopped = new Map<string, { agents: number; backAt?: number }>();

  for (const a of hosts.flatMap((h) => h.agents)) {
    const { key, name, omp, autoResume: ticket } = a;
    const add = (kind: Own["kind"], at: number, about = false, provider?: string) => {
      if (at < until) own.push({ id: key, kind, at: Math.max(now, at), about, name, key, provider });
    };
    if (ticket?.status === "waiting" && ticket.resumeAt !== undefined) {
      const { provider, resumeAt } = ticket;
      // Neither the account nor the error told when: usage is looked at again then.
      const guess = ticket.basis === "backoff";
      add("resumes", resumeAt, guess, provider);
      if (provider && (ticket.kind === "usageLimit" || ticket.kind === "rateLimit")) {
        const s = stopped.get(provider);
        stopped.set(provider, { agents: (s?.agents ?? 0) + 1, backAt: guess ? s?.backAt : Math.min(s?.backAt ?? Infinity, resumeAt) });
      }
    } else if (a.parked) {
      continue;
    } else if (a.column === "running") {
      const retryAt = omp?.retry?.retryAt;
      const estimate = omp?.progress;
      const left = estimate && timeLeft(estimate, now);
      if (retryAt !== undefined && retryAt > now + MIN && retryAt < until) add("retries", retryAt);
      else backs.push(left ? { key, name, state: left.kind, at: estimatedEnd(estimate) ?? now, pct: roundPct(estimate.pct) } : { key, name, state: "unsaid", at: now });
    } else if (a.column === "needs") {
      const cd = currentCountdown(a);
      if (cd?.status === "counting" && cd.deadline !== undefined) add(cd.decline ? "declines" : cd.earlier ? "answers" : "picks", cd.deadline);
    }
  }

  const stalls = limitStalls(
    hosts.map((h) => ({ ...h, online: true })),
    now,
    until,
  );
  const gaps = stalls.map(
    (s): Gap => ({ provider: s.provider, name: providerName(s.provider), window: shortWindow({ window: s.window, label: s.window }), outAt: s.outAt, backAt: s.resetAt, agents: s.agentKeys.length }),
  );
  for (const [provider, s] of stopped) {
    const gap = gaps.find((g) => g.provider === provider);
    if (!gap) gaps.push({ provider, name: providerName(provider), outAt: now, ...s });
    // Not out yet for those that work: what stopped the others is another account of theirs.
    else if (gap.outAt <= now) gap.agents += s.agents;
  }

  const runs = hosts.flatMap((h) => (h.automations ?? []).flatMap((m) => (m.nextRunAt !== undefined && m.nextRunAt >= now ? [{ id: `${h.hostId}/${m.id}`, name: m.name, at: m.nextRunAt }] : [])));
  for (const r of runs) if (r.at < until) own.push({ ...r, kind: "starts", about: false });
  const resets = hosts.flatMap((h) =>
    (h.limits?.accounts ?? []).flatMap((acc) =>
      acc.disabled ? [] : acc.windows.flatMap((w) => (w.used && w.resetsAt !== undefined && w.resetsAt > now ? [{ name: `${providerName(acc.provider)} ${shortWindow(w)}`, at: w.resetsAt }] : [])),
    ),
  );
  const byTime = (a: { at: number; name: string }, b: { at: number; name: string }) => a.at - b.at || a.name.localeCompare(b.name);
  // Past their estimates the furthest along comes first: how long ago they should have been done says less.
  const byTurn = (a: Back, b: Back) => turnOf(a, until) - turnOf(b, until) || (a.state === "over" ? (b.pct ?? 0) - (a.pct ?? 0) : 0) || byTime(a, b);
  return { backs: backs.sort(byTurn), gaps, own: own.sort(byTime), next: { automation: soonest(runs), reset: soonest(resets) } };
}

/** Nothing works, stops or happens by itself in the next two hours. */
export function isQuiet(h: Hours): boolean {
  return h.backs.length + h.gaps.length + h.own.length === 0;
}

/** When a working agent is back, for its row: "~14:48", "any minute", "past its estimate · 85%", "no estimate yet". */
export function backWords(b: Back): string {
  switch (b.state) {
    case "left":
      return `~${clock(b.at)}`;
    case "due":
      return "any minute";
    case "over":
      return `past its estimate · ${b.pct}%`;
    case "unsaid":
      return "no estimate yet";
  }
}

/** Where a moment is on the time line, 0 (now) to 1 (in two hours). */
export function placeOf(at: number, now: number): number {
  return Math.min(1, Math.max(0, (at - now) / SPAN_MS));
}

/** The half hours on this device's clock within the two hours. */
export function ticksOf(now: number): number[] {
  const first = new Date(now);
  first.setMinutes(first.getMinutes() < 30 ? 30 : 60, 0, 0);
  return [0, 1, 2, 3].map((i) => first.getTime() + i * 30 * MIN).filter((at) => at <= now + SPAN_MS);
}

/** A few words around a name, apart because a name gives way in its middle where it has no room (`Words`). */
export interface Phrase {
  before?: string;
  name?: string;
  after: string;
}

export function textOf({ before = "", name = "", after }: Phrase): string {
  return before + name + after;
}

const DOES: Record<Own["kind"], string> = {
  picks: " auto-picks its ★",
  answers: " gets your earlier answer",
  declines: "'s request is declined",
  resumes: " resumes",
  retries: " tries again",
  starts: " starts",
};

/** What happens by itself, in words. */
export function ownWords({ kind, name }: Own): Phrase {
  return { name, after: DOES[kind] };
}

const agents = (n: number, short = false) => (short ? `${n} wait${n === 1 ? "s" : ""}` : n === 1 ? "1 agent waits" : `${n} agents wait`);

/** The time alone says when within the next hours, past midnight too; a week's window needs its day: "Mon 09:00". */
const backClock = (at: number, now: number) => (at - now < 12 * 60 * MIN ? clock(at) : formatClock(at, now, { hourCycle: "h23" }));

/** "empty ~14:52 to 15:58 · 3 agents wait"; `short`: "· 3 wait". */
export function gapWords(g: Gap, now: number, short = false): string {
  const from = g.outAt > now ? ` ~${clock(g.outAt)}` : "";
  const to = g.backAt === undefined ? "" : ` to ${backClock(g.backAt, now)}`;
  return `empty${from && !to ? " from" : ""}${from}${to} · ${agents(g.agents, short)}`;
}

/** The agent says when: its estimated end is ahead, or has just passed. */
export const saysWhen = (b: Back): boolean => b.state === "due" || b.state === "left";

/** The card's first line: who is back first, else what is next. */
export function leadOf(h: Hours, now: number): Phrase {
  const [back] = h.backs;
  if (back && saysWhen(back)) return { before: "First back: ", name: back.name, after: back.state === "due" ? ", any minute now" : `, around ${clock(back.at)}` };
  const [own] = h.own;
  if (own) return { before: "Next: ", name: own.name, after: `${DOES[own.kind]}, ${own.about ? "around" : "at"} ${clock(own.at)}` };
  const over = h.backs.filter((b) => b.state === "over").length;
  if (back && over > 0) return over === 1 ? { name: back.name, after: " is past its estimate" } : { after: `${over} agents are past their estimates` };
  if (back) return h.backs.length === 1 ? { name: back.name, after: " is at work, no estimate" } : { after: `${h.backs.length} agents at work, no estimate` };
  // Nobody works, and whom the limit stopped goes on after the two hours only.
  const [gap] = h.gaps;
  if (gap) return { after: `${gap.name} is empty${gap.backAt === undefined ? "" : `, back ${backClock(gap.backAt, now)}`}` };
  return { after: "Quiet" };
}

/** One line of the list the narrow card shows in place of the bars. */
export interface Line extends Phrase {
  id: string;
  at: number;
  about: boolean;
  /** Past its estimate: `at` was the time. */
  late?: boolean;
  icon: "back" | "pick" | "out" | "reset" | "resume" | "start";
  /** What it opens. */
  to: { agent: string } | "usage" | "automations";
}

export const OWN_ICON: Record<Own["kind"], Line["icon"]> = { picks: "pick", answers: "pick", declines: "pick", resumes: "resume", retries: "resume", starts: "start" };

const some = (names: readonly string[]) => (names.length < 3 ? names.join(" and ") : `${names[0]} and ${names.length - 1} more`);

/** Everything within the two hours as lines, soonest first, then the agents past their estimates; without what the lead (`leadOf`) already says. */
export function linesOf(h: Hours, now: number): Line[] {
  const until = now + SPAN_MS;
  const [first] = h.backs;
  const led = first !== undefined && saysWhen(first);
  const back = (b: Back) => ({ id: `back:${b.key}`, at: b.at, about: true, icon: "back" as const, name: b.name, to: { agent: b.key } });
  const lines: Line[] = h.backs.slice(led ? 1 : 0).flatMap((b) => (saysWhen(b) && b.at < until ? [{ ...back(b), after: " finishes" }] : []));
  let own = led ? h.own : h.own.slice(1);
  for (const g of h.gaps) {
    lines.push({ id: `out:${g.provider}`, at: g.outAt, about: true, icon: "out", after: `${g.name} ${g.outAt > now ? "runs out" : "is empty"}, ${agents(g.agents)}`, to: "usage" });
    const { backAt } = g;
    if (backAt === undefined || backAt >= until) continue;
    const with_ = own.filter((o) => o.kind === "resumes" && o.provider === g.provider && Math.abs(o.at - backAt) <= WITH_RETURN_MS);
    own = own.filter((o) => !with_.includes(o));
    lines.push({ id: `reset:${g.provider}`, at: backAt, about: false, icon: "reset", after: `${g.name} is back${with_.length > 0 ? `, ${some(with_.map((o) => o.name))} resume${with_.length === 1 ? "s" : ""}` : ""}`, to: "usage" });
  }
  lines.push(...own.map((o): Line => ({ ...ownWords(o), id: `own:${o.id}`, at: o.at, about: o.about, icon: OWN_ICON[o.kind], to: o.key ? { agent: o.key } : "automations" })));
  // One alone past its estimate, with nothing else to say, is the lead.
  const late = h.backs.filter((b) => b.state === "over");
  if (led || h.own.length > 0 || late.length > 1) lines.push(...late.map((b): Line => ({ ...back(b), at: now, late: true, after: `, ${b.pct}% done` })));
  return lines.sort((a, b) => Number(!!a.late) - Number(!!b.late) || a.at - b.at);
}

/** "now", "~14:48", "15:58"; "late" for an agent past its estimate. */
export function lineTime({ at, about, late }: Pick<Line, "at" | "about" | "late">, now: number): string {
  return late ? "late" : at <= now ? "now" : `${about ? "~" : ""}${clock(at)}`;
}
