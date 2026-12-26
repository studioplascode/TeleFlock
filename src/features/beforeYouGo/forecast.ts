import { type AgentView, tightestWindow, windowsForModel } from "@/core";
import type { AccountLimits, HostInfo, HostKind, LimitAccount, NeedsYou, PrInfo } from "@/core/gen";
import type { PowerSnapshot } from "@/design";
import { currentCountdown } from "@/features/autoAnswer/format";
import { limitsProvider, windowLabel } from "@/features/usage/limitsUi";

/*
 * Before you go (architecture §6.35): the stalls TeleFlock can foresee for the night from what it
 * already knows, each with the one existing action that prevents it. Pure (tested in
 * `forecast.test.ts`); the sheet gathers the inputs. A row exists only while its stall does.
 */

const MIN = 60_000;

/** One host as the forecast sees it (the sheet's inputs). */
export interface ForecastHost {
  hostId: string;
  name: string;
  kind: HostKind;
  online: boolean;
  info?: HostInfo;
  /** The host's agents (core views). */
  agents: AgentView[];
  /** `host.limits`; absent while unknown. */
  limits?: AccountLimits;
  /** `host.autoResume`'s `enabled`; absent while unknown. */
  autoResume?: boolean;
}

export interface ForecastInput {
  hosts: ForecastHost[];
  /** The pull request of each Review agent's worktree (`gh.prStatus`), by agent key: null = none. */
  prs: Readonly<Record<string, PrInfo | null>>;
  /** This device's power source (Local and WSL hosts run on it). */
  power: PowerSnapshot | null;
  now: number;
  /** The end of the night: Away until's time. */
  until: number;
  /** Away until holds or is being set: no app counts on the hosts that have it. */
  away: boolean;
}

/**
 * What becomes of a request while you are gone:
 * * `waits`: nothing answers it (a plan review, a terminal-only prompt, decide for me off or
 *   cancelled for it);
 * * `waitsForApp`: decide for me's clock stands while an app (your phone) is connected: without
 *   Away until it never picks or declines;
 * * `declined`: TeleFlock declines it at `at` (nobody could be reached) and the agent goes on
 *   without it.
 */
export type PromptFate = "waits" | "waitsForApp" | "declined";

export type Stall =
  | { kind: "prompt"; id: string; hostId: string; agentKey: string; agent: string; request: string; fate: PromptFate; why: string; at?: number; answerable: boolean }
  | { kind: "limit"; id: string; provider: string; name: string; window: string; outAt: number; resetAt?: number; agentKeys: string[]; hostIds: string[] }
  | { kind: "autoResume"; id: string; hostId: string; host: string }
  | { kind: "ci"; id: string; hostId: string; agentKey: string; agent: string; pr: PrInfo }
  | { kind: "power"; id: string; hostId: string; host: string; agentKeys: string[]; saver: boolean }
  | { kind: "stopped"; id: string; hostId: string; agentKey: string; agent: string; reason: string };

export interface Forecast {
  stalls: Stall[];
  /** Hosts TeleFlock could not look at (not online). */
  unchecked: string[];
  /** Online hosts with agents where decide for me is off: their questions wait for you. */
  decideOff: { hostId: string; name: string }[];
  /** Online hosts without Away until (tf-hostd before 0.10.0). */
  noAway: { hostId: string; name: string }[];
}

const quote = (s: string, n = 80) => {
  const t = s.trim().replace(/\s+/g, " ");
  return `“${t.length > n ? `${t.slice(0, n - 1)}…` : t}”`;
};

/** The request as the row names it: "its approval “rm -rf build”", "its plan review", "a prompt in its terminal". */
export function requestName(n: NeedsYou): string {
  if (n.secret) return n.secret.name ? `its request for the secret ${n.secret.name}` : "its request for a secret";
  if (n.browser) return "its request to use your browser";
  switch (n.kind) {
    case "approval":
      return `its approval ${quote(n.command ?? n.question)}`;
    case "planReview":
      return "its plan review";
    case "confirm":
      return `its confirmation ${quote(n.question)}`;
    case "input":
      return `its input ${quote(n.question)}`;
    case "blocked":
      return "a prompt in its terminal";
    case "error":
      return "an error";
    default:
      return `its question ${quote(n.question)}`;
  }
}

/**
 * What decide for me does with the request `a` waits on tonight (`why`: the reason it waits), or
 * null when it answers it (a ★ pick). An app is assumed connected all night (the phone), so a
 * clock that stands while one is runs only under Away until.
 */
export function promptFate(a: AgentView, away: boolean, hostHasAway: boolean, now: number): { fate: PromptFate; why: string; at?: number } | null {
  const n = a.needs;
  if (!n) return null;
  if (!n.answerable || n.kind === "blocked" || n.kind === "error") return { fate: "waits", why: "only you can answer it" };
  if (n.kind === "planReview") return { fate: "waits", why: "decide for me never answers plan reviews" };
  const policy = a.autoAnswer?.policy;
  if (a.kind !== "omp" || !policy?.enabled) return { fate: "waits", why: "decide for me is off for it" };
  const cd = currentCountdown(a);
  if (!cd) return { fate: "waits", why: "decide for me can't take it" };
  if (cd.status === "cancelled") return { fate: "waits", why: "you cancelled its countdown" };
  const left = cd.status === "counting" ? Math.max(0, (cd.deadline ?? now) - now) : (cd.remainingMs ?? 0);
  const stands = cd.decline || policy.onlyWhenNoApp;
  if (stands && cd.status === "waitingForNoApp" && !(away && hostHasAway)) {
    return { fate: "waitsForApp", why: cd.decline ? "TeleFlock declines it only while no app is connected, and your phone stays connected" : "decide for me picks only while no app is connected, and your phone stays connected" };
  }
  if (!cd.decline) return null;
  return { fate: "declined", why: "nobody could be reached", at: now + left };
}

/** A limit that stops the agents drawing on it until it resets. */
export type LimitStall = Extract<Stall, { kind: "limit" }>;

/** A provider's limit runs out for `agents` before it resets (all its accounts that serve them), by `until`. */
export function limitStalls(hosts: readonly { hostId: string; online: boolean; agents: readonly AgentView[]; limits?: AccountLimits }[], now: number, until: number): LimitStall[] {
  interface AgentOut {
    key: string;
    hostId: string;
    provider: string;
    outAt: number;
    resetAt?: number;
    window: string;
  }
  const outs: AgentOut[] = [];
  for (const h of hosts) {
    if (!h.online || !h.limits) continue;
    const data = h.limits;
    for (const a of h.agents) {
      const model = a.omp?.model;
      if (a.parked || a.kind !== "omp" || a.column !== "running" || !model) continue;
      const pin = data.sessions.find((s) => s.sessionId === a.omp?.sessionId);
      const accounts: LimitAccount[] =
        pin?.explicit && pin.accountKey
          ? data.accounts.filter((x) => x.key === pin.accountKey)
          : data.accounts.filter((x) => x.provider === model.provider && !x.disabled && x.windows.length > 0);
      if (accounts.length === 0) continue;
      // omp rotates among the provider's accounts: it stalls once every one of them ran out, until the first reset.
      let out = -Infinity;
      let reset = Infinity;
      let window = "";
      let runsOut = true;
      for (const acc of accounts) {
        const tight = tightestWindow(windowsForModel(acc, model), acc.fetchedAt ?? undefined, now);
        const p = tight?.pace;
        const at = p?.outcome === "exhausted" ? now : p?.outcome === "runsOut" ? now + (p.etaMs ?? 0) : undefined;
        if (!tight || !p || at === undefined) {
          runsOut = false;
          break;
        }
        if (at > out) {
          out = at;
          window = windowLabel(tight.window);
        }
        if (p.resetsInMs != null) reset = Math.min(reset, now + p.resetsInMs);
      }
      if (!runsOut || out >= until || (reset !== Infinity && reset <= out)) continue;
      outs.push({ key: a.key, hostId: h.hostId, provider: model.provider, outAt: out, resetAt: reset === Infinity ? undefined : reset, window });
    }
  }
  const byProvider = new Map<string, AgentOut[]>();
  for (const o of outs) byProvider.set(o.provider, [...(byProvider.get(o.provider) ?? []), o]);
  return [...byProvider.entries()].map(([provider, list]) => {
    const first = list.reduce((a, b) => (b.outAt < a.outAt ? b : a));
    return {
      kind: "limit" as const,
      id: `limit:${provider}`,
      provider,
      name: limitsProvider(provider),
      window: first.window,
      outAt: first.outAt,
      resetAt: first.resetAt,
      agentKeys: list.map((o) => o.key),
      hostIds: [...new Set(list.map((o) => o.hostId))],
    };
  });
}

/** The stalls of the night, most certain first: requests, limits, red CI, power, stopped agents. */
export function forecast(input: ForecastInput): Forecast {
  const { hosts, now, until, away } = input;
  const stalls: Stall[] = [];
  const unchecked: string[] = [];
  const decideOff: Forecast["decideOff"] = [];
  const noAway: Forecast["noAway"] = [];
  for (const h of hosts) {
    if (!h.online) {
      if (h.agents.some((a) => !a.parked && (a.column === "running" || a.column === "needs"))) unchecked.push(h.name);
      continue;
    }
    const live = h.agents.filter((a) => !a.parked && (a.column === "running" || a.column === "needs"));
    if (live.length > 0 && h.info?.autoAnswer && !h.info.autoAnswer.enabled) decideOff.push({ hostId: h.hostId, name: h.name });
    if (live.length > 0 && h.info && !h.info.away) noAway.push({ hostId: h.hostId, name: h.name });
    const hostAway = !!h.info?.away;
    for (const a of h.agents) {
      if (a.parked || a.column !== "needs" || !a.needs) continue;
      const f = promptFate(a, away, hostAway, now);
      if (!f) continue;
      stalls.push({ kind: "prompt", id: `prompt:${a.key}:${a.needs.requestId ?? ""}`, hostId: h.hostId, agentKey: a.key, agent: a.name, request: requestName(a.needs), ...f, answerable: a.needs.answerable });
    }
  }
  const limits = limitStalls(hosts, now, until);
  stalls.push(...limits);
  for (const h of hosts) {
    if (!h.online) continue;
    // Stopped by the limit, the agents would wait for a person after its reset.
    if (h.autoResume === false && limits.some((l) => l.hostIds.includes(h.hostId))) stalls.push({ kind: "autoResume", id: `autoResume:${h.hostId}`, hostId: h.hostId, host: h.name });
  }
  for (const h of hosts) {
    if (!h.online) continue;
    for (const a of h.agents) {
      const pr = input.prs[a.key];
      if (a.column !== "review" || !pr || pr.state !== "OPEN" || (pr.checks?.failed ?? 0) === 0) continue;
      stalls.push({ kind: "ci", id: `ci:${a.key}:${pr.number}`, hostId: h.hostId, agentKey: a.key, agent: a.name, pr });
    }
  }
  if (input.power?.onBattery) {
    for (const h of hosts) {
      if (!h.online || (h.kind !== "local" && h.kind !== "wsl")) continue;
      const busy = h.agents.filter((a) => !a.parked && a.kind === "omp" && (a.column === "running" || a.column === "needs"));
      if (busy.length > 0) stalls.push({ kind: "power", id: `power:${h.hostId}`, hostId: h.hostId, host: h.name, agentKeys: busy.map((a) => a.key), saver: input.power.saver === true });
    }
  }
  // Stopped on a limit or cut off, and its ticket says it won't resume by itself.
  for (const h of hosts) {
    if (!h.online) continue;
    for (const a of h.agents) {
      if (a.kind === "omp" && a.column !== "done" && a.autoResume?.status === "manual") {
        stalls.push({ kind: "stopped", id: `stopped:${a.key}`, hostId: h.hostId, agentKey: a.key, agent: a.name, reason: a.autoResume.reason });
      }
    }
  }
  return { stalls, unchecked, decideOff, noAway };
}

/** `23:40`: a time of the night on this device's clock. */
export function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "~01:30", rounded to 5 minutes: a forecast never claims the minute. */
function about(at: number): string {
  return `~${clock(Math.round(at / (5 * MIN)) * 5 * MIN)}`;
}

/** What a row says: the stall in one line, why or when (estimates marked), and its one fix. */
export interface StallWords {
  title: string;
  detail: string;
  fix: string;
  /** The detail is a forecast. */
  estimate: boolean;
}

export function stallWords(s: Stall): StallWords {
  switch (s.kind) {
    case "prompt":
      return {
        title: `${s.agent} waits on ${s.request}`,
        detail: s.fate === "declined" && s.at !== undefined ? `TeleFlock declines it at ${about(s.at)} (${s.why}); the agent goes on without it` : `It waits all night: ${s.why}`,
        fix: s.answerable ? "Answer now" : "Open",
        estimate: s.fate === "declined",
      };
    case "limit":
      return {
        title: `${s.name} limit runs out ${about(s.outAt)}${s.resetAt !== undefined ? `, resets ${about(s.resetAt)}` : ""}`,
        detail: `${s.window} window at the current pace · ${s.agentKeys.length} agent${s.agentKeys.length === 1 ? "" : "s"} would stop until it resets`,
        fix: "Switch to a cheaper preset…",
        estimate: true,
      };
    case "autoResume":
      return { title: `Auto-resume is off on ${s.host}`, detail: "Agents stopped by the limit wait for you after it resets", fix: "Turn it on", estimate: false };
    case "ci": {
      const failed = s.pr.checks?.failed ?? 0;
      const ref = s.pr.forge === "gitlab" ? `!${s.pr.number}` : `#${s.pr.number}`;
      return { title: `${s.agent}: ${failed} check${failed === 1 ? "" : "s"} failed on ${ref}`, detail: s.pr.title, fix: "Make it green", estimate: false };
    }
    case "power":
      return {
        title: `${s.host} runs on this computer's battery${s.saver ? " (saver on)" : ""}`,
        detail: `${s.agentKeys.length} agent${s.agentKeys.length === 1 ? "" : "s"} stop if it sleeps`,
        fix: "Move its agents…",
        estimate: false,
      };
    case "stopped":
      return { title: `${s.agent} won't go on by itself`, detail: s.reason, fix: "Resume now", estimate: false };
  }
}
