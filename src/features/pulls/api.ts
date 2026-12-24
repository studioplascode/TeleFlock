import { useCallback, useEffect, useRef, useState } from "react";
import { core, toApiError, useCore } from "@/core";
import type { ApiError, PullSet, PullSetView } from "@/core/gen";
import { useWindowVisible } from "@/design";

/** How often an open set is read while the window shows (tf-hostd's cache decides what reaches GitHub). */
export const SET_EVERY_MS = 5_000;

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
