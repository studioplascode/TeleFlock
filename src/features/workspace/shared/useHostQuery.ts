import { useCallback, useEffect, useRef, useState } from "react";
import { core, toApiError, useHosts } from "@/core";
import type { ApiError, HostMethods } from "@/core/gen";
import { type KeptAnswer, KeptAnswers, RequestTurns } from "./hostAnswers";

export interface HostQuery<T> {
  data: T | undefined;
  /** When `data` was answered. */
  at: number | undefined;
  error: ApiError | undefined;
  /** True while a request is in flight (also during refetches; `data` keeps the last value). */
  loading: boolean;
  reload: () => void;
  /** The request failed because the host isn't online (not yet, or its connection dropped); it re-runs by itself once it is. */
  waiting: boolean;
}

/** The last answers of queries asked with `keep`. A worktree's Review keeps three (its diff is at most 2 MB). */
const kept = new KeptAnswers(24);

/**
 * One host request bound to component state. Re-runs when `hostId`, `method` or the JSON of `params`
 * changes; `params: null` (or no host) skips the request. A request that failed while the host was still
 * connecting, or because its connection dropped, re-runs once the host comes online.
 *
 * `keep`: the last answer outlives the view, in memory. The next view that asks the same shows it at once, `loading`
 * until the host answered again, and a request that fails leaves it beside its `error`; the view says how old it is
 * (`RefreshNote`).
 */
export function useHostQuery<M extends keyof HostMethods>(
  hostId: string | undefined,
  method: M,
  params: HostMethods[M]["params"] | null,
  { keep = false }: { keep?: boolean } = {},
): HostQuery<HostMethods[M]["result"]> {
  type Answer = KeptAnswer<HostMethods[M]["result"]>;
  const paramsJson = hostId && params !== null ? JSON.stringify(params) : null;
  const key = paramsJson === null ? null : `${hostId}\u0000${method}\u0000${paramsJson}`;
  const [state, setState] = useState<{ key: string | null; answer?: Answer; error?: ApiError; loading: boolean; retryOnline?: boolean }>({
    key: null,
    loading: key !== null,
  });
  const [nonce, setNonce] = useState(0);
  const online = useHosts((h) => (hostId ? h.status[hostId]?.phase === "online" : false));
  const onlineRef = useRef(online);
  useEffect(() => {
    onlineRef.current = online;
  }, [online]);

  const [turns] = useState(() => new RequestTurns());
  useEffect(() => {
    turns.show(key);
    if (!key || !hostId || paramsJson === null) return;
    const n = turns.send();
    const startedOnline = onlineRef.current;
    setState((s) => ({ key, answer: s.key === key ? s.answer : keep ? kept.get(key) : undefined, loading: true }));
    core
      .host(hostId)
      .call(method, JSON.parse(paramsJson) as HostMethods[M]["params"])
      .then(
        (data) => {
          const answer: Answer = { data, at: Date.now() };
          if (keep) kept.put(key, data, answer.at);
          const turn = turns.answered(key, n);
          if (turn) setState({ key, answer, loading: turn.more });
        },
        (e: unknown) => {
          const error = toApiError(e);
          if (turns.failed(key, n)) setState((s) => ({ key, answer: keep ? s.answer : undefined, error, loading: false, retryOnline: !startedOnline || error.code === "not_connected" }));
        },
      );
  }, [key, hostId, method, paramsJson, nonce, keep, turns]);
  useEffect(() => () => turns.show(null), [turns]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const current = state.key === key;
  const retry = current && !!state.retryOnline && online;
  useEffect(() => {
    if (retry) reload();
  }, [retry, reload]);
  // What is kept shows from the first render on, before the request is even sent.
  const answer: Answer | undefined = current ? state.answer : keep && key ? kept.get(key) : undefined;
  return {
    data: answer?.data,
    at: answer?.at,
    error: current ? state.error : undefined,
    loading: key !== null && (!current || state.loading),
    reload,
    waiting: current && !!state.retryOnline && !online,
  };
}
