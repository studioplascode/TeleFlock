import { useCallback, useEffect, useRef, useState } from "react";
import { core, getHostStates, toApiError, useCore } from "@/core";
import type { ApiError, ForgeRepoRef, PullSet, PullSetView } from "@/core/gen";
import { useWindowVisible } from "@/design";
import { collectSets, type PresentedSet, presentedIn } from "./model";

/** How often an open set is read while the window shows (tf-hostd's cache decides what reaches GitHub). */
export const SET_EVERY_MS = 5_000;

/** The sets a host keeps (`pulls.list`, the last 30 days'), as read at a `HostInfo.pulls.rev`. */
const kept = new Map<string, { rev: number; sets: Promise<PresentedSet[]> }>();

function keptSets(hostId: string, rev: number): Promise<PresentedSet[]> {
  const was = kept.get(hostId);
  if (was?.rev === rev) return was.sets;
  const sets = core
    .host(hostId)
    .call("pulls.list", {})
    .then((r) => r.sets.map((s): PresentedSet => ({ ...s, hostId, numbers: s.pulls.map((p) => p.number) })));
  kept.set(hostId, { rev, sets });
  sets.catch(() => kept.get(hostId)?.sets === sets && kept.delete(hostId));
  return sets;
}

/**
 * The set a pull (merge) request was presented in on any host, if it was ({@link presentedIn}): one of those every
 * host tells of (the waiting ones, the last day's), else an older one the hosts are asked for.
 */
export function usePresentedSet(repo: ForgeRepoRef | undefined, number: number | undefined): { hostId: string; setId: string } | undefined {
  const [older, setOlder] = useState<PresentedSet>();
  // A string: the same set is the same value.
  const recent = useCore((s) => {
    const set = repo && number !== undefined ? presentedIn(collectSets(s.hosts, Object.keys(s.hosts)), repo, number) : undefined;
    return set && `${set.hostId}\u0000${set.id}`;
  });
  const search = !recent && repo && number !== undefined;
  useEffect(() => {
    setOlder(undefined);
    if (!search) return;
    let alive = true;
    const hosts = Object.entries(getHostStates()).flatMap(([id, h]) => (h?.info.pulls ? [keptSets(id, h.info.pulls.rev)] : []));
    // A host that is away or doesn't answer only leaves its own sets out.
    void Promise.allSettled(hosts).then((all) => alive && setOlder(presentedIn(all.flatMap((r) => (r.status === "fulfilled" ? r.value : [])), repo, number)));
    return () => {
      alive = false;
    };
  }, [search, repo, number]);
  if (recent) {
    const [hostId = "", setId = ""] = recent.split("\u0000");
    return { hostId, setId };
  }
  return older && { hostId: older.hostId, setId: older.id };
}

export interface PullSetQuery {
  view?: PullSetView;
  error?: ApiError;
  loading: boolean;
  /** Read again; `refresh` asks GitHub now rather than tf-hostd's cache (the Refresh button). */
  reload: (refresh?: boolean) => void;
  /** The set as the host answered a change of it (`pulls.update`, `pulls.send`), before the next read. */
  patch: (set: PullSet) => void;
}

/**
 * One set with its pull requests as GitHub has them now (`pulls.get`): read at once, every
 * {@link SET_EVERY_MS} while the window shows, and whenever the host's sets change
 * (`HostInfo.pulls.rev`: a review saved on another device, a new version, a merge). A late answer
 * never replaces a newer one.
 */
export function usePullSet(hostId: string, id: string): PullSetQuery {
  const rev = useCore((s) => s.hosts[hostId]?.state.info.pulls?.rev);
  const visible = useWindowVisible();
  const [state, setState] = useState<{ key: string; view?: PullSetView; error?: ApiError; loading: boolean }>({ key: "", loading: true });
  const seq = useRef(0);
  const key = `${hostId}\u0000${id}`;
  const load = useCallback(
    (refresh = false) => {
      const n = ++seq.current;
      setState((s) => (s.key === key ? { ...s, loading: true } : { key, loading: true }));
      core
        .host(hostId)
        .call("pulls.get", { id, refresh })
        .then(
          (view) => n === seq.current && setState({ key, view, loading: false }),
          (e: unknown) => n === seq.current && setState((s) => ({ key, view: s.key === key ? s.view : undefined, error: toApiError(e), loading: false })),
        );
    },
    [hostId, id, key],
  );
  useEffect(() => load(), [load, rev]);
  useEffect(() => {
    if (!visible) return;
    const t = setInterval(() => load(), SET_EVERY_MS);
    return () => clearInterval(t);
  }, [load, visible]);
  const patch = useCallback(
    (set: PullSet) => {
      // A read asked for before the change answers with the set as it was: it no longer counts (the change's new `rev` reads again).
      seq.current++;
      setState((s) => (s.key === key && s.view && s.view.set.id === set.id ? { ...s, view: { ...s.view, set }, loading: false } : s));
    },
    [key],
  );
  const current = state.key === key;
  return { view: current ? state.view : undefined, error: current ? state.error : undefined, loading: !current || state.loading, reload: load, patch };
}
