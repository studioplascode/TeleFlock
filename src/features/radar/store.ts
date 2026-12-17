import { useEffect } from "react";
import { create } from "zustand";
import { core, type CoreState } from "@/core";
import type { RadarIndex } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { type AgentRadar, hostsToRead, type RadarHost, radarByAgent } from "./match";

/*
 * The radar in the app: every host's `HostInfo.radar`, the worktree indexes of the hosts that share a
 * repository with another connected host (`radar.get`, read again whenever its `rev` moves), and from
 * both every agent's pairs (./match). One subscription to the core store for the whole app, started by
 * the first chip that renders.
 */

interface RadarStore {
  /** hostId → its `radar.get`, for the hosts {@link hostsToRead} names. */
  indexes: Record<string, RadarIndex>;
  /** Agent key → its pairs and "main moved under you". */
  byAgent: Record<string, AgentRadar>;
}

export const useRadar = create<RadarStore>(() => ({ indexes: {}, byAgent: {} }));

/** The radar's view of the connected hosts. */
export function radarHosts(s: Pick<CoreState, "hosts" | "status" | "profiles">, indexes: Record<string, RadarIndex>): RadarHost[] {
  return Object.entries(s.hosts).map(([hostId, h]) => {
    const info = h.state.info;
    const profile = s.profiles.find((p) => p.id === hostId);
    return { hostId, hostname: info.hostname, session: info.herdrSession || profile?.herdrSession || "default", online: s.status[hostId]?.phase === "online", radar: info.radar, index: indexes[hostId] };
  });
}

let started = false;
/** hostId → the `rev` a `radar.get` in flight answers for. */
const reading = new Map<string, number>();

async function read(hostId: string, rev: number): Promise<void> {
  reading.set(hostId, rev);
  try {
    const index = await core.host(hostId).call("radar.get", {});
    useRadar.setState((s) => ({ indexes: { ...s.indexes, [hostId]: index } }));
  } catch {
    // The next move of its rev, or its next connection, reads it again.
  } finally {
    if (reading.get(hostId) === rev) reading.delete(hostId);
  }
}

/**
 * Follows the core store: reads the indexes it needs, drops those it no longer does, and rebuilds the
 * pairs when a host's radar, its connection or an index changed (not on every agent tick). Idempotent.
 */
export function startRadar(): void {
  if (started) return;
  started = true;
  // what the last rebuild was made of: per host its radar, index and whether it was online
  let made = "";
  let inputs: unknown[] = [];
  const sync = () => {
    const s = coreStore.getState();
    const { indexes } = useRadar.getState();
    const hosts = radarHosts(s, indexes);
    const next = hosts.flatMap((h) => [h.hostId, h.online, h.radar, h.index, h.hostname]);
    if (next.length === inputs.length && next.every((v, i) => v === inputs[i])) return;
    inputs = next;
    const want = new Set(hostsToRead(hosts));
    for (const h of hosts) {
      if (!want.has(h.hostId) || !h.radar) continue;
      if (h.index?.rev !== h.radar.rev && reading.get(h.hostId) !== h.radar.rev) void read(h.hostId, h.radar.rev);
    }
    const stale = Object.keys(indexes).filter((id) => !want.has(id));
    if (stale.length > 0) {
      useRadar.setState((st) => ({ indexes: Object.fromEntries(Object.entries(st.indexes).filter(([id]) => want.has(id))) }));
      return;
    }
    const byAgent = radarByAgent(hosts.map((h) => (want.has(h.hostId) ? h : { ...h, index: undefined })));
    const json = JSON.stringify(byAgent);
    if (json === made) return;
    made = json;
    useRadar.setState({ byAgent });
  };
  coreStore.subscribe(sync);
  useRadar.subscribe((st, prev) => {
    if (st.indexes !== prev.indexes) sync();
  });
  sync();
}

/** One agent's pairs and "main moved under you" (undefined: nothing); starts the radar. */
export function useAgentRadar(agentKey: string): AgentRadar | undefined {
  useEffect(() => startRadar(), []);
  return useRadar((s) => s.byAgent[agentKey]);
}
