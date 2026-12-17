import type { AccountLimits, HostHealth, HostPreference } from "./gen";
import { formatPct, tightestWindow, windowsForModel } from "./limits";

/*
 * Host workload for Dispatch's Auto mode: how busy a host is right now, from its last health
 * sample (CPU, load average, memory), its agents (running, waiting on the user), the dispatches
 * already on their way to it, and how much of the chosen model's subscription quota it has left
 * (`host.limits`: each host has its own accounts). Lower is better. Offline hosts are never picked.
 * The user's preference for the host (`HostProfile.preference`) biases Auto's order by
 * `PREFERENCE_MARGIN`; a Manual-only host is never picked.
 */

/** The window of a provider's subscription that binds first on a host (omp's `UsageLimit`). */
export interface QuotaReading {
  /** omp's window label, e.g. "Claude 5 Hour". */
  label: string;
  /** Used fraction at the last reading (0..1; above 1 = overage). */
  used: number;
  /** At or past its limit: a task sent there waits for the reset. */
  exhausted: boolean;
}

export interface WorkloadInput {
  hostId: string;
  /** Connection is live (a cached snapshot of an offline host does not count). */
  online: boolean;
  health?: HostHealth;
  /** Agents working a turn. */
  running: number;
  /** Agents waiting on the user (they resume work once answered). */
  needs: number;
  /** Dispatches naming / queued / creating / just started on this host, not yet a running agent. */
  pending: number;
  /**
   * The chosen model's provider on this host: its binding quota window; null when the host reports
   * no metered window for it (API key, no subscription), undefined when that isn't known (limits not
   * read yet, model unknown). Both count as half used.
   */
  quota?: QuotaReading | null;
  /** How Auto treats the host (`HostProfile.preference`); absent: normal. */
  preference?: HostPreference;
}

export interface HostLoad {
  hostId: string;
  available: boolean;
  /** Lower = less busy; only comparable between available hosts. */
  score: number;
  running: number;
  needs: number;
  pending: number;
  /** CPU pressure 0–1+: the larger of CPU% and load average per core; undefined without health. */
  cpu?: number;
  /** Memory used 0–1; undefined without health. */
  mem?: number;
  /** The quota window the score counted (absent: not known, or none). */
  quota?: QuotaReading;
  /** What the quota added to `score`. */
  quotaScore: number;
  /** How Auto treats the host (normal when its profile has no preference). */
  preference: HostPreference;
}

/** A running agent or a dispatch about to become one. */
const AGENT_WEIGHT = 1;
/** An agent waiting on the user: idle now, busy again once answered. */
const NEEDS_WEIGHT = 0.3;
/** A fully busy CPU weighs like this many running agents. */
const CPU_WEIGHT = 2;
/** Memory use above this share is penalised steeply (swapping and OOM kills hurt every agent). */
const MEM_SOFT_LIMIT = 0.85;
const MEM_WEIGHT = 20;
/** Pressure assumed for a host that has not reported health yet. */
const UNKNOWN_CPU = 0.5;
/** A used-up quota window weighs like this many running agents: 70 % left vs 15 % left ≈ 1.6 agents. */
const QUOTA_WEIGHT = 3;
/** Used share assumed where the window isn't known, or the provider has none here. */
const UNKNOWN_QUOTA = 0.5;
/** An exhausted window: its task would stall until the reset, so any host with room goes first. */
const QUOTA_EXHAUSTED = 50;

/**
 * A preferred host counts this many running agents less busy, a less-often one this many more, so
 * the preference decides between hosts whose loads differ by less and the load beyond it. It is more
 * than one agent and than what sets idle hosts apart without being work for Auto (a needs-you agent
 * 0.3, a desktop's own CPU use, an unknown quota reading against a fresh window 1.5: a tie, which
 * goes to the preference), and less than real work: a saturated CPU (2), two more agents, memory
 * past 85 %, an exhausted window. A preferred host takes tasks until it runs one or two agents more
 * than the others; a less-often one gets a task once the others run one or two more than it (three
 * or four more than a preferred host).
 */
export const PREFERENCE_MARGIN = 1.5;

/** What a preference adds to a host's score in Auto's order. */
const PREFERENCE_BIAS: Record<HostPreference, number> = { prefer: -PREFERENCE_MARGIN, normal: 0, lessOften: PREFERENCE_MARGIN, manualOnly: 0 };
/** Preferences from the most wanted on: Auto's tie-break, and which hosts it passed over. */
const PREFERENCE_RANK: Record<HostPreference, number> = { prefer: 0, normal: 1, lessOften: 2, manualOnly: 3 };

/** A preference in Auto's words: the marks in Dispatch's host menu, the reasons for a pick. */
export const PREFERENCE_WORD: Record<HostPreference, string> = { prefer: "preferred", normal: "normal", lessOften: "less often", manualOnly: "manual only" };

export function hostLoad(i: WorkloadInput): HostLoad {
  const h = i.health;
  const cpu = h ? Math.max(h.cpuPct / 100, h.cores > 0 ? h.load1 / h.cores : 0) : undefined;
  const mem = h && h.memTotal > 0 ? h.memUsed / h.memTotal : undefined;
  const q = i.quota ?? undefined;
  const quotaScore = (q ? Math.min(Math.max(q.used, 0), 1) : UNKNOWN_QUOTA) * QUOTA_WEIGHT + (q?.exhausted ? QUOTA_EXHAUSTED : 0);
  const score =
    (i.running + i.pending) * AGENT_WEIGHT +
    i.needs * NEEDS_WEIGHT +
    (cpu ?? UNKNOWN_CPU) * CPU_WEIGHT +
    (mem !== undefined && mem > MEM_SOFT_LIMIT ? (mem - MEM_SOFT_LIMIT) * MEM_WEIGHT : 0) +
    quotaScore;
  return { hostId: i.hostId, available: i.online, score, running: i.running, needs: i.needs, pending: i.pending, cpu, mem, quota: q, quotaScore, preference: i.preference ?? "normal" };
}

/**
 * The binding window of `model`'s provider in one host's `host.limits` (shared windows plus the
 * model's tier): per account its tightest window (exhausted, then soonest run-out, then least left;
 * a window whose reset has passed counts as fresh), then the account with the most room, since omp
 * routes new sessions away from spent accounts. null: no metered window for the provider (or only
 * disabled logins); undefined: the host's limits aren't known.
 */
export function providerQuota(data: AccountLimits | undefined, model: { provider: string; id: string; label?: string }, now: number): QuotaReading | null | undefined {
  if (!data) return undefined;
  let best: QuotaReading | null = null;
  for (const account of data.accounts) {
    if (account.provider !== model.provider || account.disabled) continue;
    const tight = tightestWindow(windowsForModel(account, model), account.fetchedAt ?? undefined, now);
    if (!tight || tight.pace.used == null) continue;
    const reset = tight.pace.outcome === "reset";
    const reading = { label: tight.window.label, used: reset ? 0 : tight.pace.used, exhausted: tight.pace.outcome === "exhausted" };
    if (!best || (best.exhausted && !reading.exhausted) || (best.exhausted === reading.exhausted && reading.used < best.used)) best = reading;
  }
  return best;
}

/** Auto may send the next task there: online, and not Manual only. */
function pickable(l: HostLoad): boolean {
  return l.available && l.preference !== "manualOnly";
}

/**
 * Hosts in Auto's order: the ones it may pick (online, not Manual only) from least to most busy
 * with their preference counted (`PREFERENCE_MARGIN`), then online Manual-only hosts, then offline
 * ones. Ties (within 0.05) go to the more preferred host, then the one with fewer agents on the way,
 * then lower CPU, then the given order (profile order).
 */
export function rankHosts(loads: readonly HostLoad[]): HostLoad[] {
  const tier = (l: HostLoad) => (pickable(l) ? 0 : l.available ? 1 : 2);
  return loads
    .map((l, i) => ({ l, i, s: l.score + PREFERENCE_BIAS[l.preference] }))
    .sort(
      (a, b) =>
        tier(a.l) - tier(b.l) ||
        (Math.abs(a.s - b.s) > 0.05 ? a.s - b.s : 0) ||
        PREFERENCE_RANK[a.l.preference] - PREFERENCE_RANK[b.l.preference] ||
        a.l.running + a.l.pending - (b.l.running + b.l.pending) ||
        (a.l.cpu ?? UNKNOWN_CPU) - (b.l.cpu ?? UNKNOWN_CPU) ||
        a.i - b.i,
    )
    .map((x) => x.l);
}

/** The host Auto sends the next task to, or null when none is online (or every online one is Manual only). */
export function pickHost(loads: readonly HostLoad[]): HostLoad | null {
  const best = rankHosts(loads)[0];
  return best && pickable(best) ? best : null;
}

/** "2 running · 1 starting · CPU 34% · mem 61% · Claude 5 Hour 70% left" (what the pick was based on). */
export function describeLoad(l: HostLoad): string {
  const parts: string[] = [];
  parts.push(l.running ? `${l.running} running` : "idle");
  if (l.pending) parts.push(`${l.pending} starting`);
  if (l.needs) parts.push(`${l.needs} need you`);
  if (l.cpu !== undefined) parts.push(`CPU ${Math.round(Math.min(l.cpu, 9.99) * 100)}%`);
  if (l.mem !== undefined) parts.push(`mem ${Math.round(l.mem * 100)}%`);
  if (l.quota) parts.push(`${l.quota.label} ${l.quota.exhausted ? "used up" : `${formatPct(Math.max(0, 1 - l.quota.used))} left`}`);
  return parts.join(" · ");
}

/**
 * Why Auto picks `pick` of `ranked` (the hosts it weighed, best first), in a few words. It names a
 * preference only where one decided the pick or the pick goes against one:
 * - decided (load alone would have picked another host, or a host as busy): "preferred, about as
 *   busy as studio-pc", "preferred, laptop is less often", "about as busy as laptop (less often)";
 * - against: a less-often host picked anyway, "less often, forge is busy" / "less often, the others
 *   are busy"; a preferred host passed over, "least busy, forge (preferred) is busy" / "least busy,
 *   the preferred hosts are busy".
 * Otherwise the load alone: "least busy" (a preferred host that is anyway), "most Claude 5 Hour left"
 * (the quota changed the pick), "the only one online", "the only one Auto may pick". `count` names
 * how many it weighed: "least busy of 3".
 */
export function pickReason(pick: HostLoad, ranked: readonly HostLoad[], nameOf: (hostId: string) => string, count?: number): string {
  const rivals = ranked.filter((l) => l !== pick && pickable(l));
  const first = rivals[0];
  if (!first) return ranked.length > 1 && ranked.every((l) => l === pick || !l.available) ? "the only one online" : "the only one Auto may pick";
  // The host Auto would have picked by load alone. Only a host with a weaker preference than `pick`
  // can be one; listed ahead of `pick`, it also takes a full tie, since the preference decided that.
  const beaten = rivals.filter((l) => PREFERENCE_RANK[l.preference] > PREFERENCE_RANK[pick.preference]);
  const byLoadAlone = pickHost([...beaten, pick].map((l) => ({ ...l, preference: "normal" as const })));
  const instead = byLoadAlone && byLoadAlone.hostId !== pick.hostId ? beaten.find((l) => l.hostId === byLoadAlone.hostId) : undefined;
  if (instead) {
    const name = nameOf(instead.hostId);
    if (pick.preference === "prefer") return `preferred, ${instead.preference === "lessOften" ? `${name} is less often` : `about as busy as ${name}`}`;
    return `about as busy as ${name} (less often)`;
  }
  if (pick.preference === "lessOften" && rivals.some((l) => l.preference !== "lessOften")) {
    return `less often, ${rivals.length === 1 ? `${nameOf(first.hostId)} is busy` : "the others are busy"}`;
  }
  // Auto's pick without the preferences and the quota: another host means the quota changed it.
  const byWork = pickHost([pick, ...rivals].map((l) => ({ ...l, preference: "normal" as const, score: l.score - l.quotaScore })));
  const of = count ? ` of ${count}` : "";
  const lead = pick.quota && byWork && byWork.hostId !== pick.hostId ? `most ${pick.quota.label} left${of}` : `least busy${of}`;
  const passed = rivals.filter((l) => PREFERENCE_RANK[l.preference] < PREFERENCE_RANK[pick.preference]);
  const only = passed[0];
  if (!only) return lead;
  return `${lead}, ${passed.length === 1 ? `${nameOf(only.hostId)} (preferred) is busy` : "the preferred hosts are busy"}`;
}

/**
 * Why Auto sent a task to `pick` (`ranked`: every host it weighed, best first), as the card shows it:
 * the reason (`pickReason`), then the loads: "least busy of 2: idle · CPU 12% · Claude 5 Hour 70% left
 * (studio-pc: 1 running · …)", "preferred, about as busy as studio-pc: …", "less often, forge is busy: idle (forge: 4 running · CPU 92%)".
 */
export function explainPick(pick: HostLoad, ranked: readonly HostLoad[], nameOf: (hostId: string) => string): string {
  const others = ranked.filter((l) => l !== pick && l.available).map((l) => `${nameOf(l.hostId)}: ${describeLoad(l)}`);
  return `${pickReason(pick, ranked, nameOf, ranked.length)}: ${describeLoad(pick)}${others.length ? ` (${others.join("; ")})` : ""}`;
}
