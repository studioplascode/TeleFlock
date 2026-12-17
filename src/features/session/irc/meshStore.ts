import { useCallback, useEffect, useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { core, parseAgentKey, toApiError, useCore } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import type { AgentMeshInfo, AgentMeshView, MeshPeer } from "@/core/gen";
import type { AgentView } from "@/core/store/state";
import { type PeerAgent, type PeerWho, whoIs } from "./mesh";

/**
 * omp's agent mesh as the app holds it (tf-hostd ≥ 0.9.8): each host's view (`host.agentMesh`),
 * fetched again whenever `HostInfo.agentMesh` names a newer revision; the host-wide view's place
 * on screen; what was read in it on this device; who an address of another instance is.
 */

interface MeshEntry {
  view?: AgentMeshView;
  loading: boolean;
  /** Why the last fetch failed. */
  error?: string;
}

const useMeshViews = create<{ hosts: Record<string, MeshEntry> }>()(() => ({ hosts: {} }));

function update(hostId: string, change: (e: MeshEntry) => MeshEntry): void {
  useMeshViews.setState((s) => ({ hosts: { ...s.hosts, [hostId]: change(s.hosts[hostId] ?? { loading: false }) } }));
}

const inflight = new Map<string, Promise<void>>();
/** Asked again while a fetch ran: one more follows it. */
const again = new Set<string>();

/** Brings the host's view up to date: one request at a time per host. */
export function syncAgentMesh(hostId: string): Promise<void> {
  const running = inflight.get(hostId);
  if (running) {
    again.add(hostId);
    return running;
  }
  const run = (async () => {
    do {
      again.delete(hostId);
      update(hostId, (e) => ({ ...e, loading: true }));
      try {
        const view = await core.host(hostId).call("host.agentMesh", {});
        update(hostId, () => ({ view, loading: false }));
      } catch (err) {
        const e = toApiError(err);
        update(hostId, (x) => ({ ...x, loading: false, error: e.hint ? `${e.message} (${e.hint})` : e.message }));
        break;
      }
    } while (again.has(hostId));
  })().finally(() => inflight.delete(hostId));
  inflight.set(hostId, run);
  return run;
}

/** The host's mesh in brief (`HostInfo.agentMesh`): none from a tf-hostd before 0.9.8. */
export function useMeshInfo(hostId: string | undefined): AgentMeshInfo | undefined {
  return useCore((s) => (hostId ? s.hosts[hostId]?.state.info.agentMesh : undefined));
}

/** The host's agent mesh view, kept up to date while shown. `hostId` undefined: none. */
export function useAgentMesh(hostId: string | undefined): MeshEntry & { info?: AgentMeshInfo; refresh(): void } {
  const info = useMeshInfo(hostId);
  const entry = useMeshViews((s) => (hostId ? s.hosts[hostId] : undefined));
  const held = entry?.view;
  const behind = !!hostId && !!info && (held?.epoch !== info.epoch || held.rev < info.rev);
  useEffect(() => {
    if (behind && hostId) void syncAgentMesh(hostId);
  }, [hostId, behind, info?.epoch, info?.rev]);
  return {
    view: held,
    loading: entry?.loading ?? false,
    error: entry?.error,
    info,
    refresh: () => {
      if (!hostId) return;
      update(hostId, (e) => ({ ...e, error: undefined }));
      void syncAgentMesh(hostId);
    },
  };
}

/** The host's agents as addresses are matched to them; a string first, so unrelated agent changes re-render nothing. */
function peerAgentsOf(agents: Record<string, AgentView>, hostId: string): string {
  const list: PeerAgent[] = [];
  for (const a of Object.values(agents)) {
    if (a.hostId !== hostId) continue;
    list.push({ key: a.key, id: a.id, name: a.name, title: a.title, cwd: a.cwd, omp: a.omp ? { pid: a.omp.pid, sessionId: a.omp.sessionId } : undefined });
  }
  return JSON.stringify(list);
}

/** The host's agents for `whoIs` (none while `enabled` is false: nothing to name). */
export function usePeerAgents(hostId: string, enabled = true): readonly PeerAgent[] {
  const json = useCore((s) => (enabled ? peerAgentsOf(s.agents, hostId) : "[]"));
  return useMemo((): PeerAgent[] => JSON.parse(json), [json]);
}

/**
 * Who an address of another omp instance is, for a session's views (`agentNamer`'s `peerOf`):
 * by the session's log (`peers`), the host's agents and the host's mesh view if loaded.
 */
export function usePeerOf(agentKey: string, peers: readonly MeshPeer[] | undefined, enabled = true): (address: string, label?: string) => PeerWho | undefined {
  const { hostId } = parseAgentKey(agentKey);
  const agents = usePeerAgents(hostId, enabled);
  const instances = useMeshViews((s) => s.hosts[hostId]?.view?.instances);
  return useCallback((address: string, label?: string) => whoIs(address, { peers, agents, instances }, label), [peers, agents, instances]);
}

// ── the host-wide view on screen ──

/** What the host-wide view opens on: a conversation between two instances, or an instance's newest. */
export interface MeshFocus {
  /** `threadKey` of a pair of instances. */
  thread?: string;
  /** An instance by its pid: its newest conversation (with `withAgent`'s instance, when given). */
  pid?: number;
  /** The TeleFlock agent (id) on the other end. */
  withAgent?: string;
}

interface MeshUi {
  /** The host whose view shows full screen. */
  open: string | null;
  focus: MeshFocus | null;
}

export const useMeshUi = create<MeshUi>()(() => ({ open: null, focus: null }));

/** Opens the host's agent mesh view (mounted once by the app, with the message board's overlay). */
export function openMesh(hostId: string, focus?: MeshFocus): void {
  useMeshUi.setState({ open: hostId, focus: focus ?? null });
  void syncAgentMesh(hostId);
}

export function closeMesh(): void {
  useMeshUi.setState({ open: null, focus: null });
}

// ── read on this device ──

interface MeshSeen {
  /** `host\nthread` → the newest message time read. */
  marks: Record<string, number>;
  markSeen(hostId: string, thread: string, at: number): void;
}

/** What was read in the host-wide view, per conversation (kept on this device). */
export const useMeshSeen = create<MeshSeen>()(
  persist(
    (set) => ({
      marks: {},
      markSeen: (hostId, thread, at) =>
        set((s) => {
          const key = `${hostId}\n${thread}`;
          return (s.marks[key] ?? 0) >= at ? s : { marks: { ...s.marks, [key]: at } };
        }),
    }),
    { name: "tf.meshSeen", storage: createJSONStorage(() => deviceStorage) },
  ),
);
