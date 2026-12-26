import { useEffect, useState } from "react";
import { create } from "zustand";
import { core, useHosts } from "@/core";
import type { ModelCatalog, RoleBinding } from "@/core/gen";
import { errorText } from "../api";

/*
 * The hosts' model catalogs (`host.models`), one per host for every picker. The last one shows at once, however old;
 * past five minutes it is read again meanwhile, and every picker on screen gets the newer one. A host ≥ 0.10.3 does the
 * same with its own last catalog (`refreshing`: omp lists the models anew), so the first picker after a start waits
 * for omp only when nothing was read there before.
 */

export interface KnownCatalog {
  catalog?: ModelCatalog;
  /** When it was read; 0: it is an old one. */
  at: number;
  /** A newer one is asked for. */
  loading: boolean;
  /** Why the last ask failed. */
  error?: string;
}

const TTL_MS = 5 * 60_000;
/** How long the host may hold an ask for the newer catalog omp lists (its own limit), and how often it is asked for that one. */
const FOLLOW_MS = 20_000;
const FOLLOWS = 3;

export const useCatalogs = create<Record<string, KnownCatalog>>()(() => ({}));
/** The ask under way per host. */
const asks = new Map<string, Promise<ModelCatalog>>();
/** How often each host's models may have changed (`forgetModels`): the answer to an ask from before is an old one. */
const changes = new Map<string, number>();

/** The host's newest model catalog: the known one while it is under five minutes old, else asked for (`useCatalogs` gets each answer as it comes). */
export function fetchModels(hostId: string): Promise<ModelCatalog> {
  const known = useCatalogs.getState()[hostId];
  if (known?.catalog && Date.now() - known.at < TTL_MS) return Promise.resolve(known.catalog);
  const running = asks.get(hostId);
  if (running) return running;
  const ask = read(hostId);
  asks.set(hostId, ask);
  const over = () => asks.get(hostId) === ask && asks.delete(hostId);
  ask.then(over, over);
  return ask;
}

async function read(hostId: string): Promise<ModelCatalog> {
  const since = changes.get(hostId);
  const put = (part: Partial<KnownCatalog>) => {
    if (changes.get(hostId) === since) useCatalogs.setState((s) => ({ [hostId]: { at: 0, loading: false, ...s[hostId], ...part } }));
  };
  put({ loading: true, error: undefined });
  try {
    for (let n = 0; ; n++) {
      const catalog = await core.host(hostId).call("host.models", { waitMs: n === 0 ? 0 : FOLLOW_MS });
      const more = !!catalog.refreshing && n < FOLLOWS;
      put({ catalog, at: catalog.refreshing ? 0 : Date.now(), loading: more });
      if (!more) return catalog;
    }
  } catch (e) {
    put({ loading: false, error: errorText(e).title });
    throw e;
  }
}

/** The host's accounts changed, so may the models omp can use: what is known, or on its way, is an old catalog. */
export function forgetModels(hostId: string): void {
  changes.set(hostId, (changes.get(hostId) ?? 0) + 1);
  asks.delete(hostId);
  useCatalogs.setState((s) => (s[hostId] ? { [hostId]: { ...s[hostId], at: 0, loading: false } } : s));
}

export interface ModelsState {
  catalog: ModelCatalog | null;
  /** Why there is none. */
  error: string | null;
  /** The first one is on its way. */
  loading: boolean;
}

/** The host's model catalog, read when `enabled` (again once the host is back, and past five minutes). */
export function useModels(hostId: string, enabled = true): ModelsState {
  const known = useCatalogs((s) => s[hostId]);
  const online = useHosts((h) => h.status[hostId]?.phase === "online");
  useEffect(() => {
    // The store has why it failed.
    if (enabled) fetchModels(hostId).catch(() => undefined);
  }, [hostId, enabled, online]);
  const none = known !== undefined && !known.catalog;
  return { catalog: known?.catalog ?? null, error: (none && known.error) || null, loading: none && known.loading };
}

/**
 * The role bindings a session runs with: the host's (`catalog.roles`) with the agent's own over them
 * (`agent.getRoleModels`: the roles set for it at launch or in "Roles (this session)"), so a role row
 * names the model picking it really switches to. A host without the call, or an agent whose bridge
 * can't answer it, keeps the host's bindings.
 */
export function useSessionRoles(hostId: string, agentId: string, hostRoles: readonly RoleBinding[] | undefined): RoleBinding[] {
  const [own, setOwn] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => {
    let alive = true;
    core
      .host(hostId)
      .call("agent.getRoleModels", { agentId })
      .then(
        (r) => alive && setOwn(r.session),
        () => undefined,
      );
    return () => {
      alive = false;
    };
  }, [hostId, agentId]);
  return mergeRoles(hostRoles ?? [], own);
}

/** `host` bindings with `own` replacing the model of a role it names; roles only `own` has come last. */
export function mergeRoles(host: readonly RoleBinding[], own: Readonly<Record<string, string>>): RoleBinding[] {
  const seen = new Set(host.map((r) => r.role));
  return [...host.map((r) => ({ role: r.role, model: own[r.role] ?? r.model })), ...Object.entries(own).filter(([role]) => !seen.has(role)).map(([role, model]) => ({ role, model }))];
}
