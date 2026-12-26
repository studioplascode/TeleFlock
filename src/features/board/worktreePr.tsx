import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { type CoreState, core, toApiError, useCore, useHosts } from "@/core";
import { isChat } from "@/core/chats";
import { forgeWords, glabUnavailable } from "@/core/forge";
import type { ApiError, Forge, PrInfo, PrStatusResult } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { useInView } from "@/design";
import { mergeChecking } from "@/features/review/fix";
import { type ShipMemo, useShipMemo } from "./shipMemo";

/*
 * The pull request of a Review/Done card's linked worktree: merged or closed, the card can offer "Delete worktree";
 * green or red, Next up knows what is left to do (`nextUp/`). Review's memo (`useShipMemo`) only knows worktrees Review
 * has shown, so visible cards ask `gh.prStatus` themselves: lazily (after a moment on screen), queued per host, cached
 * per worktree and branch, re-asked only when an answer expires or the agent ended another turn (it may have opened,
 * pushed to or merged it). Never toasts: a host whose gh is missing or signed out just gets no button (and is left
 * alone for a while). A GitLab repository's merge request comes the same way (the host asks glab, hosts ≥ 0.10.0): the
 * quiet period is per host and forge, so a missing glab never stops the GitHub cards of that host, nor a missing gh its
 * GitLab ones.
 */

const MIN = 60_000;

/** How long an answer holds before a card that is still on screen asks again. */
export const PR_TTL = {
  /** Merged or closed: as good as final. */
  shipped: 30 * MIN,
  /** Open: it may be merged on GitHub (or GitLab) any time. */
  open: 5 * MIN,
  /** Open, and its checks run: what they say decides what is left to do on it. */
  checks: 2 * MIN,
  /** No pull request yet. */
  none: 10 * MIN,
  /** Timeouts, a host still connecting, a forge that still works out whether it merges (GitHub begins when it is asked). */
  retry: MIN,
  /** No GitHub remote, gh (or glab) missing or signed out, …: nothing to offer for a while. */
  never: 60 * MIN,
} as const;

/** On screen this long before a card asks: scrolling past cards asks nothing. */
const DWELL_MS = 600;
/** `gh` (or glab) runs in flight per host. */
const PER_HOST = 2;
/** `gh.prStatus` answers this stage of Review's memo: merged (see `shipState`). */
const MERGED_STAGE = 4;

/** What `gh.prStatus` last said about a linked worktree's branch. */
export interface WorktreePr {
  /** null = no pull request, or gh can't tell. */
  pr: PrInfo | null;
  /** The forge that answered (`gitlab`: a merge request, its number the iid); absent: GitHub, or not known. */
  forge?: Forge;
  /** Ask again after this (epoch ms). */
  until: number;
}

export interface ShippedPr {
  state: "MERGED" | "CLOSED";
  number?: number;
  /** `gitlab`: a merge request. Absent: GitHub. */
  forge?: Forge;
}

export function prFromResult({ pr, forge }: PrStatusResult, now: number): WorktreePr {
  if (!pr) return { pr: null, forge, until: now + PR_TTL.none };
  const ttl = pr.state !== "OPEN" ? PR_TTL.shipped : mergeChecking(pr) ? PR_TTL.retry : pr.checks?.pending ? PR_TTL.checks : PR_TTL.open;
  return { pr, forge: pr.forge ?? forge, until: now + ttl };
}

/**
 * The forges whose CLI can't answer on the host for a while, by a failed `gh.prStatus`: gh missing or signed
 * out (`gh_error`), glab missing or signed out (`glab_error`, hosts ≥ 0.10.0), or a host before `gh.prStatus`
 * (neither). Those aren't asked again there for a while; anything else is one worktree's failure.
 */
export function unavailableFor(e: ApiError): Forge[] {
  if (e.code === "unknown_method") return ["github", "gitlab"];
  if (e.code === "gh_error" && /not installed|not authenticated|gh auth login/i.test(`${e.message} ${e.hint ?? ""}`)) return ["github"];
  if (e.code === "glab_error" && glabUnavailable(e.message)) return ["gitlab"];
  return [];
}

/** A failed check: transient failures keep what was known and retry soon; anything else hides the button for a while. */
export function prFromError(e: ApiError, prev: WorktreePr | undefined, now: number): WorktreePr {
  if (e.retryable || e.code === "timeout" || e.code === "not_connected") return { pr: prev?.pr ?? null, forge: prev?.forge, until: now + PR_TTL.retry };
  // glab answers for GitLab repositories only: the worktree's forge is known from now on
  return { pr: null, forge: e.code === "glab_error" ? "gitlab" : e.code === "gh_error" ? "github" : prev?.forge, until: now + PR_TTL.never };
}

/** The worktree's pull request once it is merged or closed: as last answered, else as Review's memo has it. */
export function shippedOf(known: WorktreePr | undefined, memo: ShipMemo | undefined, forge?: Forge): ShippedPr | null {
  const pr = known?.pr;
  if (pr?.state === "MERGED" || pr?.state === "CLOSED") return { state: pr.state, number: pr.number, forge: known?.forge ?? forge };
  if (memo?.stage === MERGED_STAGE) return { state: "MERGED", number: memo.pr, forge };
  return null;
}

/** "PR #96 is merged", "PR #12 was closed"; on GitLab "MR !96 is merged". */
export function shippedWords(pr: ShippedPr): string {
  const w = forgeWords(pr.forge);
  return `${pr.number !== undefined ? `${w.short} ${w.ref(pr.number)}` : `Its ${w.noun}`} ${pr.state === "MERGED" ? "is merged" : "was closed"}`;
}

interface PrCache {
  /** By worktree and branch (`Target.key`). */
  byKey: Record<string, WorktreePr>;
  /** What was last asked for each agent (`stampOf`). */
  asked: Record<string, string>;
}

const usePrCache = create<PrCache>()(() => ({ byKey: {}, asked: {} }));

const SEP = "\u0000";

interface Target {
  hostId: string;
  workspaceId: string;
  /** Worktree root (`gh.prStatus` cwd). */
  path: string;
  /** Its repository's forge, as the board knows it before asking (`RepoInfo.forge`, hosts ≥ 0.10.0). */
  forge?: Forge;
  /** Cache key: host, path and branch (a checkout of another branch asks again). */
  key: string;
}

/**
 * The agent's linked worktree as one primitive (a stable selector result), or null: its live workspace's,
 * else the checkout a parked agent's card remembers (Mark done closed its workspace; hosts ≥ 0.5.2), with
 * the forge of its repository (a parked one's: any workspace of the same repository). A chat has none, so
 * its card never asks gh.
 */
function selectTarget(s: CoreState, agentKey: string): string | null {
  const a = s.agents[agentKey];
  if (!a || isChat(a)) return null;
  const workspaces = s.hosts[a.hostId]?.state.workspaces ?? [];
  const ws = workspaces.find((w) => w.id === a.workspaceId);
  if (ws?.worktree) return [a.hostId, ws.id, ws.worktree.path, ws.worktree.branch ?? ws.repo?.branch ?? "", ws.repo?.forge ?? ""].join(SEP);
  const parked = a.parked?.worktree;
  if (!parked) return null;
  const forge = workspaces.find((w) => w.repo?.forge && w.repo.root === parked.repoRoot)?.repo?.forge;
  return [a.hostId, "", parked.path, a.branch ?? "", forge ?? ""].join(SEP);
}

/** The agent's worktree after its latest turn: an answer to a question asked before that says nothing about it. */
const stampOf = (t: Target, turns: number) => `${t.key}${SEP}${turns}`;

function parseTarget(t: string): Target {
  const [hostId = "", workspaceId = "", path = "", branch = "", forge = ""] = t.split(SEP);
  return { hostId, workspaceId, path, forge: forge === "github" || forge === "gitlab" ? forge : undefined, key: [hostId, path, branch].join(SEP) };
}

/* ───────────── the queue: a few `gh` (or glab) runs per host at a time, none while the window is hidden ───────────── */

interface Job {
  hostId: string;
  key: string;
  cwd: string;
  agentKey: string;
  stamp: string;
}

const queue: Job[] = [];
const queued = new Set<string>();
const running = new Map<string, number>();
/** Host and forge pairs not asked again before the time (that forge's CLI is missing or signed out there). */
const quietUntil = new Map<string, number>();
let waitingForVisible = false;

const FORGES: readonly Forge[] = ["github", "gitlab"];

/** The host's CLI for `forge` is quiet now; a worktree whose forge isn't known yet waits only while both are. */
function quiet(hostId: string, forge: Forge | undefined, now: number): boolean {
  const until = (f: Forge) => quietUntil.get(`${hostId}${SEP}${f}`) ?? 0;
  return forge ? until(forge) > now : FORGES.every((f) => until(f) > now);
}

function pump(): void {
  if (typeof document !== "undefined" && document.hidden) {
    if (!waitingForVisible) {
      waitingForVisible = true;
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener("visibilitychange", onVisible);
        waitingForVisible = false;
        pump();
      };
      document.addEventListener("visibilitychange", onVisible);
    }
    return;
  }
  for (let i = 0; i < queue.length; ) {
    const job = queue[i] as Job;
    const n = running.get(job.hostId) ?? 0;
    if (n >= PER_HOST) {
      i++;
      continue;
    }
    queue.splice(i, 1);
    running.set(job.hostId, n + 1);
    void ask(job).finally(() => {
      running.set(job.hostId, (running.get(job.hostId) ?? 1) - 1);
      queued.delete(job.key);
      pump();
    });
  }
}

async function ask(job: Job): Promise<void> {
  let next: WorktreePr;
  try {
    next = prFromResult(await core.host(job.hostId).call("gh.prStatus", { cwd: job.cwd }), Date.now());
  } catch (err) {
    const e = toApiError(err);
    const now = Date.now();
    for (const f of unavailableFor(e)) quietUntil.set(`${job.hostId}${SEP}${f}`, now + PR_TTL.never);
    next = prFromError(e, usePrCache.getState().byKey[job.key], now);
  }
  usePrCache.setState((s) => ({ byKey: { ...s.byKey, [job.key]: next }, asked: { ...s.asked, [job.agentKey]: job.stamp } }));
}

/** No answer comes for this worktree for a while: its forge's CLI can't give one there. */
const silent = (t: Target) => quiet(t.hostId, t.forge ?? usePrCache.getState().byKey[t.key]?.forge, Date.now());

function request(t: Target, agentKey: string, turns: number): void {
  if (queued.has(t.key) || silent(t)) return;
  queued.add(t.key);
  queue.push({ hostId: t.hostId, key: t.key, cwd: t.path, agentKey, stamp: stampOf(t, turns) });
  pump();
}

/** Asks about the agent's pull request again now: it was just merged from here. */
export function recheckPr(agentKey: string): void {
  const s = coreStore.getState();
  const raw = selectTarget(s, agentKey);
  if (raw) request(parseTarget(raw), agentKey, s.agents[agentKey]?.turns ?? 0);
}

/* ───────────── hooks ───────────── */

/**
 * The merged or closed pull request of the agent's linked worktree, once known (the board's own check or
 * Review's memo). Null without a linked worktree, while its host isn't online, or while nothing says shipped;
 * `enabled: false` (cards outside Review/Done) skips the lookup.
 */
export function useShippedPr(agentKey: string, enabled = true): ShippedPr | null {
  const raw = useCore((s) => (enabled ? selectTarget(s, agentKey) : null));
  const t = raw ? parseTarget(raw) : null;
  const online = useHosts((h) => !!t && h.status[t.hostId]?.phase === "online");
  const memo = useShipMemo((s) => (t ? s.byWorkspace[`${t.hostId}/${t.workspaceId}`] : undefined));
  const pr = usePrCache((s) => (t ? s.byKey[t.key] : undefined));
  return t && online ? shippedOf(pr, memo, t.forge) : null;
}

/** What is known of the pull request of an agent's linked worktree. */
export interface AgentPr {
  /** As the forge last said it; absent without one. */
  pr?: PrInfo;
  /** It is merged or closed. */
  shipped?: ShippedPr;
  /** Asked since the agent's last turn (or there is nothing to ask): this is how it is now. */
  sure: boolean;
}

/**
 * What the board's cache holds of these agents' pull requests, by agent key. It asks nothing itself: mount a `PrProbe`
 * for each agent whose answer matters.
 */
export function useAgentPrs(keys: readonly string[]): Readonly<Record<string, AgentPr>> {
  const targets = useCore((s) => keys.map((k) => `${s.agents[k]?.turns ?? 0}\t${selectTarget(s, k) ?? ""}`).join("\n"));
  const { byKey, asked } = usePrCache();
  const memos = useShipMemo((s) => s.byWorkspace);
  return useMemo(() => {
    const out: Record<string, AgentPr> = {};
    targets.split("\n").forEach((line, i) => {
      const key = keys[i];
      if (key === undefined) return;
      const [turns, raw] = line.split("\t");
      if (!raw) {
        out[key] = { sure: true };
        return;
      }
      const t = parseTarget(raw);
      const known = byKey[t.key];
      const shipped = shippedOf(known, memos[`${t.hostId}/${t.workspaceId}`], t.forge);
      out[key] = { pr: known?.pr ?? undefined, shipped: shipped ?? undefined, sure: asked[key] === stampOf(t, Number(turns)) || silent(t) };
    });
    return out;
  }, [keys, targets, byKey, asked, memos]);
}

/**
 * Invisible probe for a Review/Done card (mount inside its positioned surface): once the card has been
 * on screen for a moment, asks what became of its linked worktree's PR (or GitLab MR). Renders nothing
 * without a linked worktree, while the host isn't online, or once Review already saw the PR merged.
 */
export function PrProbe({ agentKey }: { agentKey: string }) {
  const raw = useCore((s) => selectTarget(s, agentKey));
  const hostId = raw ? parseTarget(raw).hostId : "";
  const online = useHosts((h) => !!hostId && h.status[hostId]?.phase === "online");
  const merged = useShipMemo((s) => {
    const t = raw ? parseTarget(raw) : null;
    return !!t && s.byWorkspace[`${t.hostId}/${t.workspaceId}`]?.stage === MERGED_STAGE;
  });
  if (!raw || !online || merged) return null;
  // keyed: a new worktree (or branch) gets a fresh observer
  return <Probe key={raw} target={raw} agentKey={agentKey} />;
}

function Probe({ target, agentKey }: { target: string; agentKey: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, "0px");
  const turns = useCore((s) => s.agents[agentKey]?.turns ?? 0);
  const until = usePrCache((s) => s.byKey[parseTarget(target).key]?.until ?? 0);
  const current = usePrCache((s) => s.asked[agentKey] === stampOf(parseTarget(target), turns));
  useEffect(() => {
    if (!inView) return;
    // first ask, and the one after another turn, once the card is on screen for a moment; then when the answer expires, if
    // it still is. Dropped while another agent's question about the same worktree is out, it goes once that is answered.
    const timer = window.setTimeout(() => request(parseTarget(target), agentKey, turns), Math.max(DWELL_MS, current ? until - Date.now() : 0));
    return () => window.clearTimeout(timer);
  }, [inView, until, current, target, agentKey, turns]);
  return <span ref={ref} aria-hidden className="pointer-events-none absolute inset-0" />;
}
