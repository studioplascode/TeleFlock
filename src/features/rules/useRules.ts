import { useCallback, useEffect, useRef, useState } from "react";
import { apiError, core, type HostClient, navigate, toApiError, useHosts } from "@/core";
import type { ApiError, RuleList, RulesChanged } from "@/core/gen";
import { type ToastInput, toast } from "@/design";
import { type AnswerKind, AnswerOrder } from "@/features/mcp/answers";
import { type ReloadChange, reloadNote } from "@/features/mcp/model";
import { errorLine } from "@/features/plugins/model";
import { shareRuleList } from "./model";

/** A row whose change runs ("Deleting…"). */
export interface Busy {
  key: string;
  label: string;
}

export interface ChangeOptions {
  /** Rows the change runs on: they show their label meanwhile, the rest of the page stays usable. */
  busy?: readonly Busy[];
  /** The toast's title once it worked ("Saved “use-pnpm”"). */
  title: string;
  /** The toast's title when it fails ("Couldn't delete “use-pnpm”"). */
  failTitle: string;
  /** What it does to running sessions, for the toast's wording. */
  change: ReloadChange;
  /** The caller shows errors itself (the editor): the promise rejects with them instead of a toast. */
  inline?: boolean;
  /** The toast's action ("Show"). */
  action?: ToastInput["action"];
}

export interface RulesQuery {
  list?: RuleList;
  error?: ApiError;
  /** A read is in flight (first load, reload). */
  loading: boolean;
  /** The host's tf-hostd predates rules (`unknown_method`). */
  outdated: boolean;
  /** Rows whose change runs: key → what it shows ("Deleting…"). */
  busy: Readonly<Record<string, string>>;
  /** Switches on their way: rule name → requested state (every rule of a name switches together). */
  pendingEnabled: Readonly<Record<string, boolean>>;
  /** The built-in rules' switch on its way. */
  pendingBuiltin?: boolean;
  reload(): void;
  /**
   * A change on `hostId` answering with the list of `cwd`: one quiet toast (what reached running
   * sessions, omp's warnings about the rule), the page shows the list when it is the one shown.
   */
  change(hostId: string, cwd: string | undefined, run: (host: HostClient) => Promise<RulesChanged>, o: ChangeOptions): Promise<RulesChanged | null>;
  /** Optimistic: flips every row of the name at once, rolls back with a toast when the host refuses. */
  setEnabled(name: string, enabled: boolean): void;
  setBuiltin(enabled: boolean): void;
}

interface ListState {
  key: string | null;
  data?: RuleList;
  error?: ApiError;
  loading: boolean;
}

/** A host's refusal as a toast: omp too old offers its update, a busy host or a lost connection Try again. */
export function failToast(title: string, e: ApiError, hostName: string, retry?: () => void): void {
  if (e.code === "unsupported") {
    toast({ title, description: e.hint ? errorLine(e) : `${e.message} — update omp on ${hostName}.`, status: "error", duration: 8000, action: { label: "Update omp", onClick: () => navigate({ name: "hosts" }) } });
    return;
  }
  const again = e.code === "busy" || e.retryable;
  toast({ title, description: errorLine(e), status: "error", duration: 8000, action: again && retry ? { label: "Try again", onClick: retry } : undefined });
}

/** One toast for a change that worked: omp's warnings about the rule first, then what reached running sessions. */
function toastChanged(o: ChangeOptions, changed: RulesChanged): void {
  const reached = reloadNote(changed.reload, o.change);
  const lines = [...changed.warnings, reached && reached.charAt(0).toUpperCase() + reached.slice(1), changed.note, ...changed.reload.errors].filter((l): l is string => !!l);
  const loud = changed.warnings.length > 0 || changed.reload.errors.length > 0;
  toast({
    title: o.title,
    description: lines.join(" · ") || undefined,
    status: changed.reload.errors.length ? "error" : changed.warnings.length ? "review" : undefined,
    duration: loud ? 10_000 : o.action ? 6000 : 3500,
    action: o.action,
  });
}

/**
 * `rules.list` of one host and folder (`cwd` absent: the rules of no project, "Global") and every
 * change of them. Answers are ordered by {@link AnswerOrder}: a slow answer never replaces a newer
 * one, and a change's answer that lost to a newer read is followed by a fresh read.
 */
export function useRules(hostId: string | undefined, cwd: string | undefined, hostName: string): RulesQuery {
  const online = useHosts((h) => (hostId ? h.status[hostId]?.phase === "online" : false));
  const key = hostId ? `${hostId}\u0000${cwd ?? ""}` : null;
  const [state, setState] = useState<ListState>({ key: null, loading: false });
  const [request, setRequest] = useState(0);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [pendingEnabled, setPendingEnabled] = useState<Record<string, boolean>>({});
  const [pendingBuiltin, setPendingBuiltin] = useState<boolean>();
  const order = useRef(new AnswerOrder());
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);

  const reload = useCallback(() => setRequest((n) => n + 1), []);

  /** Shows a list unless a newer answer is shown or the page moved on; true when it lost and a fresh read should follow. */
  const accept = useCallback((k: string, n: number, kind: AnswerKind, list: RuleList): boolean => {
    if (keyRef.current !== k) return false;
    const { show, next } = order.current.answer(n, kind, false);
    if (show) setState((s) => ({ key: k, data: shareRuleList(s.key === k ? s.data : undefined, list), loading: false }));
    return next === "read";
  }, []);

  // Read on open, on host / folder change, when the host comes online, on reload. The host runs a
  // throwaway omp to list them (2–4 s).
  useEffect(() => {
    if (!key || !hostId || !online) return;
    let live = true;
    const n = order.current.start();
    setState((s) => ({ key, data: s.key === key ? s.data : undefined, loading: true }));
    core
      .host(hostId)
      .call("rules.list", cwd ? { cwd } : {})
      .then(
        (list) => {
          if (!live) return;
          accept(key, n, "read", list);
          setState((s) => (s.key === key && s.loading ? { ...s, loading: false } : s));
        },
        (e: unknown) => {
          if (live) setState((s) => ({ key, data: s.key === key ? s.data : undefined, error: toApiError(e), loading: false }));
        },
      );
    return () => {
      live = false;
    };
  }, [key, hostId, cwd, online, request, accept]);

  const markBusy = useCallback((items: readonly Busy[] | undefined, on: boolean) => {
    if (!items?.length) return;
    setBusy((b) => {
      const next = { ...b };
      for (const i of items) {
        if (on) next[i.key] = i.label;
        else delete next[i.key];
      }
      return next;
    });
  }, []);

  const change = useCallback(
    async (target: string, targetCwd: string | undefined, run: (host: HostClient) => Promise<RulesChanged>, o: ChangeOptions): Promise<RulesChanged | null> => {
      if (!key) return Promise.reject(apiError("not_connected", "No host selected"));
      const k = `${target}\u0000${targetCwd ?? ""}`;
      const shown = k === key;
      const n = shown ? order.current.start() : 0;
      markBusy(o.busy, true);
      try {
        const changed = await run(core.host(target));
        if (shown && accept(k, n, "change", changed.list)) reload();
        toastChanged(o, changed);
        return changed;
      } catch (raw) {
        const e = toApiError(raw);
        if (o.inline) throw e;
        // A file that changed or went since it was listed: show what is there now.
        if (e.code === "conflict" || e.code === "not_found") reload();
        failToast(o.failTitle, e, hostName, () => void change(target, targetCwd, run, o));
        return null;
      } finally {
        markBusy(o.busy, false);
      }
    },
    [key, hostName, accept, reload, markBusy],
  );

  const setEnabled = useCallback(
    (name: string, enabled: boolean) => {
      if (!hostId) return;
      setPendingEnabled((p) => ({ ...p, [name]: enabled }));
      void change(hostId, cwd, (h) => h.call("rules.setEnabled", { name, enabled, ...(cwd ? { cwd } : {}) }), {
        title: `Switched “${name}” ${enabled ? "on" : "off"}`,
        failTitle: `Couldn't switch “${name}” ${enabled ? "on" : "off"}`,
        change: enabled ? "add" : "remove",
      }).finally(() =>
        setPendingEnabled((p) => {
          const { [name]: _done, ...rest } = p;
          return rest;
        }),
      );
    },
    [hostId, cwd, change],
  );

  const setBuiltin = useCallback(
    (enabled: boolean) => {
      if (!hostId) return;
      setPendingBuiltin(enabled);
      void change(hostId, cwd, (h) => h.call("rules.setBuiltin", { enabled, ...(cwd ? { cwd } : {}) }), {
        title: `Built-in rules ${enabled ? "on" : "off"}`,
        failTitle: `Couldn't switch the built-in rules ${enabled ? "on" : "off"}`,
        change: enabled ? "add" : "remove",
      }).finally(() => setPendingBuiltin(undefined));
    },
    [hostId, cwd, change],
  );

  const mine = state.key === key;
  const error = mine ? state.error : undefined;
  return {
    list: mine ? state.data : undefined,
    error,
    loading: mine ? state.loading : !!key && online,
    outdated: error?.code === "unknown_method",
    busy,
    pendingEnabled,
    pendingBuiltin,
    reload,
    change,
    setEnabled,
    setBuiltin,
  };
}
