import type { RadarHit, RadarIgnored, RadarIndex, RadarInfo, RadarKind, RadarRef, RadarUpstream } from "@/core/gen";
import { agentKey } from "@/core/keys";
import { canonicalRemote } from "@/features/dispatch/auto";
import { noStronger, overlap } from "./overlap";

/*
 * The radar's pairs per agent, pure. Pairs of one host come from its tf-hostd (`HostInfo.radar.pairs`);
 * pairs of two hosts are found here from both hosts' worktree indexes (`radar.get`), matched by their
 * remote as Dispatch matches repositories (`canonicalRemote`), by tf-hostd's own rules (./overlap).
 */

/** What the radar knows of one connected host. */
export interface RadarHost {
  hostId: string;
  /** `HostInfo.hostname`: worktrees are named across hosts and devices by it. */
  hostname: string;
  /** The herdr session the app is attached to there. */
  session: string;
  online: boolean;
  radar?: RadarInfo;
  /** Its `radar.get`, when read. */
  index?: RadarIndex;
}

/** One worktree of a pair, as the app names it. */
export interface RadarEnd {
  hostId: string;
  /** The worktree's top folder. */
  path: string;
  /** Agent keys in it, the busiest first. */
  agents: string[];
}

/** A pair as one of its agents sees it. */
export interface Collision {
  /** The pair, either side's view (`pairId`). */
  id: string;
  kind: RadarKind;
  self: RadarEnd;
  other: RadarEnd;
  files: RadarHit[];
  more: number;
  /** They forked from different commits: line numbers compare only roughly. */
  basesDiffer: boolean;
  /** The worktrees as `radar.ignore` names them: this side first. */
  refs: [RadarRef, RadarRef];
  /** Found by the app across two hosts: an ignore goes to both. */
  crossHost: boolean;
}

export interface AgentRadar {
  /** Lines first, then this host's pairs, then by the other worktree. */
  collisions: Collision[];
  /** Main moved under its worktree. */
  upstream?: RadarUpstream & { hostId: string };
}

/** Either order of two worktrees names one pair. */
export function pairId(a: RadarRef, b: RadarRef): string {
  const x = `${a.host}\u0000${a.path}`;
  const y = `${b.host}\u0000${b.path}`;
  return x <= y ? `${x}\u0001${y}` : `${y}\u0001${x}`;
}

/** The pair is ignored at `kind` by a host's list (an ignore of a weaker overlap no longer holds). */
export function ignoredIn(list: readonly RadarIgnored[] | undefined, id: string, kind: RadarKind): boolean {
  return !!list?.some((p) => pairId(p.a, p.b) === id && noStronger(kind, p.kind));
}

/** Two entries are the same herdr session of one daemon (a host added twice): never paired with each other. */
function sameSession(a: RadarHost, b: RadarHost): boolean {
  return a.hostname === b.hostname && a.session === b.session;
}

/** The online radar hosts that share a repository with another one: the hosts whose `radar.get` the app reads. */
export function hostsToRead(hosts: readonly RadarHost[]): string[] {
  const live = hosts.filter((h) => h.online && h.radar);
  const remotes = new Map(live.map((h) => [h.hostId, new Set((h.radar?.remotes ?? []).flatMap((r) => canonicalRemote(r) ?? []))]));
  return live
    .filter((h) => live.some((o) => o.hostId !== h.hostId && !sameSession(h, o) && [...(remotes.get(h.hostId) ?? [])].some((r) => remotes.get(o.hostId)?.has(r))))
    .map((h) => h.hostId);
}

function end(hostId: string, path: string, ids: readonly string[]): RadarEnd {
  return { hostId, path, agents: ids.map((id) => agentKey(hostId, id)) };
}

/** Every agent's pairs and "main moved under you": the hosts' own pairs and those across hosts. */
export function radarByAgent(hosts: readonly RadarHost[]): Record<string, AgentRadar> {
  const out: Record<string, AgentRadar> = {};
  const add = (c: Collision) => {
    for (const key of c.self.agents) (out[key] ??= { collisions: [] }).collisions.push(c);
  };
  const live = hosts.filter((h) => h.online && h.radar);
  for (const h of live) {
    const r = h.radar as RadarInfo;
    for (const p of r.pairs) {
      const a = end(h.hostId, p.a.path, p.a.agents);
      const b = end(h.hostId, p.b.path, p.b.agents);
      const ra = { host: h.hostname, path: p.a.path };
      const rb = { host: h.hostname, path: p.b.path };
      const id = pairId(ra, rb);
      const base = { id, kind: p.kind, files: p.files, more: p.more, basesDiffer: p.basesDiffer === true, crossHost: false };
      add({ ...base, self: a, other: b, refs: [ra, rb] });
      add({ ...base, self: b, other: a, refs: [rb, ra] });
    }
    for (const u of r.upstream) {
      for (const id of u.agents) (out[agentKey(h.hostId, id)] ??= { collisions: [] }).upstream = { ...u, hostId: h.hostId };
    }
  }
  // Across hosts: worktrees of one repository on two hosts, read from both.
  const indexed = live.filter((h) => h.index);
  for (let i = 0; i < indexed.length; i++) {
    for (let j = i + 1; j < indexed.length; j++) {
      const h1 = indexed[i] as RadarHost;
      const h2 = indexed[j] as RadarHost;
      if (sameSession(h1, h2)) continue;
      for (const w1 of h1.index?.worktrees ?? []) {
        const repo = canonicalRemote(w1.remote);
        if (!repo) continue;
        for (const w2 of h2.index?.worktrees ?? []) {
          if (canonicalRemote(w2.remote) !== repo) continue;
          // one folder of one machine seen through two herdr sessions
          if (h1.hostname === h2.hostname && w1.path === w2.path) continue;
          const o = overlap(w1.files, w2.files);
          if (!o) continue;
          const r1 = { host: h1.hostname, path: w1.path };
          const r2 = { host: h2.hostname, path: w2.path };
          const id = pairId(r1, r2);
          if (ignoredIn(h1.radar?.ignored, id, o.kind) || ignoredIn(h2.radar?.ignored, id, o.kind)) continue;
          const base = { id, kind: o.kind, files: o.files, more: o.more, basesDiffer: w1.base !== w2.base, crossHost: true };
          const e1 = end(h1.hostId, w1.path, w1.agents);
          const e2 = end(h2.hostId, w2.path, w2.agents);
          add({ ...base, self: e1, other: e2, refs: [r1, r2] });
          add({ ...base, self: e2, other: e1, refs: [r2, r1] });
        }
      }
    }
  }
  for (const r of Object.values(out)) {
    r.collisions.sort((x, y) => Number(y.kind === "lines") - Number(x.kind === "lines") || Number(x.crossHost) - Number(y.crossHost) || (x.other.path < y.other.path ? -1 : 1));
  }
  return out;
}
