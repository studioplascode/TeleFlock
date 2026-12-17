import { useCallback, useEffect, useRef, useState } from "react";
import { core, toApiError, useHosts } from "@/core";
import type { ApiError, McpCatalog, McpCatalogEntry, McpCatalogKind, McpCatalogSort } from "@/core/gen";

/** Typing settles this long before the host is asked. */
const DEBOUNCE_MS = 350;
/** Servers a page. */
export const CATALOG_PAGE = 30;
/** While the host copies or updates the registry, each ask waits up to this long for it to end. */
const WAIT_MS = 8000;
const MAX_POLL_FAILURES = 3;

export interface CatalogFilters {
  kind?: McpCatalogKind;
  noKey?: boolean;
  verifiedDomain?: boolean;
  runnable?: boolean;
}

export interface CatalogQuery {
  /** The search field. */
  text: string;
  setText(text: string): void;
  /** The query the shown answer is for (debounced). */
  query: string;
  sort: McpCatalogSort;
  setSort(sort: McpCatalogSort): void;
  filters: CatalogFilters;
  setFilters(update: (f: CatalogFilters) => CatalogFilters): void;
  /** The newest answer for the current query, filters and sort. */
  data?: McpCatalog;
  /** Its servers, with the pages loaded since ("Show more"). */
  items: McpCatalogEntry[];
  error?: ApiError;
  loading: boolean;
  loadingMore: boolean;
  /** The host's tf-hostd predates the catalog (`unknown_method`). */
  outdated: boolean;
  more(): void;
  /** "Update now": the host asks the registry for changes at once. */
  refresh(): void;
  retry(): void;
}

/** `next`'s servers in place of the first ones of `prev`, the rest of `prev` after them (each server once). */
export function mergePages(prev: readonly McpCatalogEntry[], next: readonly McpCatalogEntry[], append: boolean): McpCatalogEntry[] {
  const base = append ? prev : prev.slice(next.length);
  const head = append ? prev : next;
  const tail = append ? next : base;
  const seen = new Set(head.map((e) => e.server.name));
  return [...head, ...tail.filter((e) => !seen.has(e.server.name) && seen.add(e.server.name))];
}

interface State {
  key: string;
  data?: McpCatalog;
  items: McpCatalogEntry[];
  error?: ApiError;
  loading: boolean;
  loadingMore: boolean;
}

/**
 * `mcp.catalog` as the Browse section asks it: the query debounced, filters and sort, pages
 * appended by "Show more", and while the host copies or updates the registry, the view asked again
 * (each ask waiting up to 8 s for that to end) so the counts and progress keep moving. A newer
 * view's answer never loses to an older one's; the polling stops when the view changes or closes.
 */
export function useCatalog(hostId: string | undefined): CatalogQuery {
  const online = useHosts((h) => (hostId ? h.status[hostId]?.phase === "online" : false));
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<McpCatalogSort>("relevance");
  const [filters, setFiltersState] = useState<CatalogFilters>({});
  const [nonce, setNonce] = useState({ n: 0, refresh: false });
  useEffect(() => {
    const q = text.trim();
    const t = window.setTimeout(() => setQuery(q), q === "" ? 0 : DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [text]);

  const key = JSON.stringify([hostId ?? "", query, sort, filters]);
  const [state, setState] = useState<State>({ key: "", items: [], loading: false, loadingMore: false });
  const keyRef = useRef(key);
  /** Servers shown: a poll asks for as many (≤ 100) so the list doesn't shrink under the user. */
  const shown = useRef(0);
  const shownNow = state.key === key ? state.items.length : 0;
  useEffect(() => {
    keyRef.current = key;
    shown.current = shownNow;
  }, [key, shownNow]);

  const base = useCallback(
    () => ({
      ...(query ? { query } : {}),
      sort,
      ...(filters.kind ? { kind: filters.kind } : {}),
      ...(filters.noKey ? { noKey: true } : {}),
      ...(filters.verifiedDomain ? { verifiedDomain: true } : {}),
      ...(filters.runnable ? { runnable: true } : {}),
    }),
    [query, sort, filters],
  );

  useEffect(() => {
    if (!hostId || !online) return;
    let live = true;
    let failures = 0;
    const host = core.host(hostId);
    const ask = (extra: Record<string, unknown>) => {
      host.call("mcp.catalog", { ...base(), ...extra }).then(
        (answer) => {
          if (!live) return;
          failures = 0;
          setState((s) => ({ key, data: answer, items: mergePages(s.key === key ? s.items : [], answer.items, false), loading: false, loadingMore: false }));
          // The copy is being made or updated: ask again (the host waits for it to end).
          if (answer.sync.running) ask({ waitMs: WAIT_MS, limit: Math.min(100, Math.max(CATALOG_PAGE, shown.current)) });
        },
        (e: unknown) => {
          if (!live) return;
          const error = toApiError(e);
          // A poll that fails is tried again a few times before the error shows.
          if (extra.waitMs !== undefined && error.code !== "unknown_method" && ++failures <= MAX_POLL_FAILURES) {
            window.setTimeout(() => live && ask(extra), 1500 * failures);
            return;
          }
          setState((s) => ({ ...s, key, error, loading: false, loadingMore: false }));
        },
      );
    };
    setState((s) => (s.key === key ? { ...s, loading: true, error: undefined } : { key, items: [], loading: true, loadingMore: false }));
    ask({ limit: CATALOG_PAGE, ...(nonce.refresh ? { refresh: true } : {}) });
    return () => {
      live = false;
    };
  }, [hostId, online, key, base, nonce]);

  const more = useCallback(() => {
    const cursor = state.key === key ? state.data?.nextCursor : undefined;
    if (!hostId || !cursor || state.loadingMore) return;
    const startedFor = key;
    setState((s) => ({ ...s, loadingMore: true }));
    core
      .host(hostId)
      .call("mcp.catalog", { ...base(), limit: CATALOG_PAGE, cursor })
      .then(
        (answer) => {
          if (keyRef.current !== startedFor) return;
          setState((s) => (s.key === startedFor ? { ...s, data: { ...answer, items: s.data?.items ?? [] }, items: mergePages(s.items, answer.items, true), loadingMore: false } : s));
        },
        (e: unknown) => keyRef.current === startedFor && setState((s) => ({ ...s, error: toApiError(e), loadingMore: false })),
      );
  }, [hostId, key, base, state.key, state.data?.nextCursor, state.loadingMore]);

  const current = state.key === key;
  return {
    text,
    setText,
    query,
    sort,
    setSort,
    filters,
    setFilters: setFiltersState,
    data: current ? state.data : undefined,
    items: current ? state.items : [],
    error: current ? state.error : undefined,
    loading: !current || state.loading,
    loadingMore: current && state.loadingMore,
    outdated: current && state.error?.code === "unknown_method",
    more,
    refresh: useCallback(() => setNonce((n) => ({ n: n.n + 1, refresh: true })), []),
    retry: useCallback(() => setNonce((n) => ({ n: n.n + 1, refresh: false })), []),
  };
}
