import { useEffect, useMemo, useState } from "react";
import { type AgentView, core, LIMITS_EVERY_MS, useAccountLimits, useCore, useHostStates, useHosts } from "@/core";
import type { PrInfo, Workspace } from "@/core/gen";
import type { ForecastHost } from "./forecast";

/** Review agents whose pull request is looked up at most, and `gh` (or glab) runs per host at a time. */
const PR_MAX = 16;
const PR_PER_HOST = 2;

/** The linked worktree a Review agent works in (its pull request's branch), as `gh.prStatus` takes it. */
export function worktreeOf(a: AgentView, workspaces: readonly Workspace[]): { ws: Workspace; cwd: string } | undefined {
  const ws = workspaces.find((w) => w.id === a.workspaceId);
  return ws?.worktree && ws.repo ? { ws, cwd: ws.worktree.path ?? ws.cwd } : undefined;
}

/**
 * Everything the forecast reads, gathered while the sheet is open: every host's state and agents,
 * its account limits (polled as the board does), its auto-resume setting and the pull requests of
 * its Review agents (asked once per opening; `checking` counts those still on their way).
 */
export function useForecastInputs(open: boolean): { hosts: ForecastHost[]; prs: Record<string, PrInfo | null>; checking: number } {
  const profiles = useHosts((s) => s.profiles);
  const status = useHosts((s) => s.status);
  const states = useHostStates();
  const agents = useCore((s) => s.agents);
  const online = useMemo(() => profiles.filter((p) => status[p.id]?.phase === "online").map((p) => p.id), [profiles, status]);
  const limits = useAccountLimits(online, open ? LIMITS_EVERY_MS : null);
  const [autoResume, setAutoResume] = useState<Record<string, boolean>>({});
  const [prs, setPrs] = useState<Record<string, PrInfo | null>>({});
  const [checking, setChecking] = useState(0);
  const onlineKey = online.join("\n");

  useEffect(() => {
    if (!open) return;
    let live = true;
    for (const hostId of onlineKey ? onlineKey.split("\n") : []) {
      core
        .host(hostId)
        .call("host.autoResume", {})
        .then(
          (c) => live && setAutoResume((m) => ({ ...m, [hostId]: c.enabled })),
          () => {},
        );
    }
    return () => {
      live = false;
    };
  }, [open, onlineKey]);

  // The Review agents' pull requests, once per opening (a few per host at a time).
  useEffect(() => {
    if (!open) return;
    let live = true;
    const jobs = new Map<string, { key: string; cwd: string }[]>();
    let n = 0;
    for (const a of Object.values(agents)) {
      if (a.column !== "review" || n >= PR_MAX || status[a.hostId]?.phase !== "online") continue;
      const w = worktreeOf(a, states[a.hostId]?.workspaces ?? []);
      if (!w) continue;
      jobs.set(a.hostId, [...(jobs.get(a.hostId) ?? []), { key: a.key, cwd: w.cwd }]);
      n++;
    }
    setChecking(n);
    for (const [hostId, list] of jobs) {
      const next = async (): Promise<void> => {
        const job = list.shift();
        if (!job || !live) return;
        const pr = await core
          .host(hostId)
          .call("gh.prStatus", { cwd: job.cwd })
          .then(
            (r) => r.pr ?? null,
            () => null,
          );
        if (!live) return;
        setPrs((m) => ({ ...m, [job.key]: pr }));
        setChecking((c) => Math.max(0, c - 1));
        return next();
      };
      for (let i = 0; i < PR_PER_HOST; i++) void next();
    }
    return () => {
      live = false;
    };
    // Asked once per opening: the board's later changes don't ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const hosts = useMemo(() => {
    const byHost = new Map<string, AgentView[]>();
    for (const a of Object.values(agents)) byHost.set(a.hostId, [...(byHost.get(a.hostId) ?? []), a]);
    return profiles.map(
      (p): ForecastHost => ({
        hostId: p.id,
        name: p.name,
        kind: p.kind,
        online: status[p.id]?.phase === "online",
        info: states[p.id]?.info,
        agents: byHost.get(p.id) ?? [],
        limits: limits[p.id]?.data,
        autoResume: autoResume[p.id],
      }),
    );
  }, [profiles, status, states, agents, limits, autoResume]);
  return { hosts, prs, checking };
}
