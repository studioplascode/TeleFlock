import { useEffect, useRef, useState } from "react";
import { core, toApiError, useHosts } from "@/core";
import type { ApiError, Automation, AutomationDraft, AutomationList, GlabAuthStatus, SchedulePreview } from "@/core/gen";
import { ghLogin } from "@/features/hosts/github";
import { useHostQuery } from "@/features/workspace/shared/useHostQuery";

const POLL_MS = 30_000;
/** After a run comes due, ask again once hostd has had a moment to start it. */
const AFTER_DUE_MS = 2_500;

export interface AutomationsQuery {
  data: AutomationList | undefined;
  error: ApiError | undefined;
  loading: boolean;
  /** Waiting for the host to come online (the request re-runs by itself). */
  waiting: boolean;
  /** The host's tf-hostd predates automations (`unknown_method`). */
  outdated: boolean;
  reload(): void;
}

/**
 * `automation.list` of one host, refreshed every 30 s while the page is visible, when it becomes
 * visible again, and just after the soonest scheduled run (so next/last run stay current). A host
 * that predates automations isn't polled (each reload would blank its notice); it is asked again
 * when it reconnects (after an update).
 */
export function useAutomations(hostId: string | undefined): AutomationsQuery {
  const q = useHostQuery(hostId, "automation.list", hostId ? {} : null);
  const { reload, data } = q;
  const outdated = q.error?.code === "unknown_method";
  const outdatedRef = useRef(outdated);
  outdatedRef.current = outdated;
  const online = useHosts((h) => (hostId ? h.status[hostId]?.phase === "online" : false));
  useEffect(() => {
    if (online && outdatedRef.current) reload();
  }, [online, reload]);

  useEffect(() => {
    if (!hostId || outdated) return;
    const visible = () => document.visibilityState === "visible";
    const timer = setInterval(() => visible() && reload(), POLL_MS);
    const onVisible = () => visible() && reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hostId, outdated, reload]);

  const soonest = data?.automations.reduce<number | undefined>((min, a) => (a.nextRunAt !== undefined && (min === undefined || a.nextRunAt < min) ? a.nextRunAt : min), undefined);
  useEffect(() => {
    if (soonest === undefined) return;
    const wait = soonest - Date.now() + AFTER_DUE_MS;
    if (wait > POLL_MS || wait < 0) return;
    const timer = setTimeout(reload, wait);
    return () => clearTimeout(timer);
  }, [soonest, reload]);

  return { data, error: q.error, loading: q.loading, waiting: q.waiting, outdated, reload };
}

/**
 * The editable draft of a saved automation: everything it saved (the card's switch flips `enabled` on it), its
 * `worktreeMode` too where the host sent one (hosts ≥ 0.9.7), and its `triggers` where the host sent them (hosts ≥ 0.10.0;
 * one without triggers sends none, and its `schedule` "" keeps it so).
 */
export function toDraft(a: Automation): AutomationDraft {
  return {
    id: a.id,
    name: a.name,
    enabled: a.enabled,
    schedule: a.schedule,
    triggers: a.triggers,
    cwd: a.cwd,
    worktree: a.worktree,
    worktreeMode: a.worktreeMode,
    prompt: a.prompt,
    model: a.model,
    thinking: a.thinking,
    plan: a.plan,
    roleModels: a.roleModels,
    fallbackChains: a.fallbackChains,
    catchUp: a.catchUp,
    autoAnswer: a.autoAnswer,
  };
}

/**
 * Who `@me` is on the host (`gh.authStatus`, asked while `wanted`): the signed-in account, `signedOut` when gh has none
 * that works; neither while unknown (not asked yet, or a tf-hostd without it).
 */
export function useGhLogin(hostId: string, wanted: boolean): { login?: string; signedOut: boolean } {
  const q = useHostQuery(hostId, "gh.authStatus", wanted ? {} : null);
  const login = q.data && ghLogin(q.data);
  return { login, signedOut: !!q.data && !login };
}

/**
 * Who `@me` is for a GitLab trigger on `host` (gitlab.com's when it names none), from `glab.authStatus`: the username of
 * glab's working account there (else its first working one), `signedOut` when glab has none that works, `missing` when
 * glab is not installed; none of them while unknown (not asked yet, or a tf-hostd before 0.10.0).
 */
export function glabLogin(s: GlabAuthStatus | undefined, host = "gitlab.com"): { login?: string; signedOut: boolean; missing: boolean } {
  const ok = s?.accounts.filter((a) => a.ok) ?? [];
  const login = (ok.find((a) => a.host === host) ?? ok[0])?.login;
  return { login, signedOut: !!s?.installed && !login, missing: s?.installed === false };
}

export interface PreviewState {
  /** The schedule `preview` answers (lags the typed one while the debounce runs). */
  schedule: string;
  preview?: SchedulePreview;
  error?: ApiError;
  loading: boolean;
}

/** The host's reading of `schedule` (`automation.preview`, host time zone), debounced 300 ms. */
export function useSchedulePreview(hostId: string, schedule: string, enabled: boolean): PreviewState {
  const [state, setState] = useState<PreviewState>({ schedule: "", loading: false });
  useEffect(() => {
    if (!enabled) return;
    const text = schedule.trim();
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    const timer = setTimeout(() => {
      core
        .host(hostId)
        .call("automation.preview", { schedule: text })
        .then(
          (preview) => live && setState({ schedule: text, preview, loading: false }),
          (e: unknown) => live && setState({ schedule: text, error: toApiError(e), loading: false }),
        );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [hostId, schedule, enabled]);
  return state;
}
