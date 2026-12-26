import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { type AgentView, core, LIMITS_EVERY_MS, useAccountLimits, useCore } from "@/core";
import type { Automation } from "@/core/gen";
import { useNow } from "@/design";
import { currentCountdown } from "@/features/autoAnswer/format";
import { herdrDown } from "@/features/hosts/herdrHealth";
import { type Hours, hoursOf } from "./hours";

/** How often the card asks a host for its automations: their next runs move with each run only. */
const AUTOMATIONS_EVERY_MS = 5 * 60_000;

/** `automation.list` as last answered, by host: kept while the card is away, so coming back to the board asks nothing. */
const useLists = create<Record<string, readonly Automation[]>>()(() => ({}));
const askedAt = new Map<string, number>();

async function ask(hostId: string): Promise<void> {
  askedAt.set(hostId, Date.now());
  try {
    const { automations } = await core.host(hostId).call("automation.list", {});
    useLists.setState({ [hostId]: automations });
  } catch {
    // A host without automations, or one that didn't answer: the time line has none of it.
  }
}

/** The automations of these hosts, asked every five minutes while `on`. */
function useAutomationLists(hostIds: readonly string[], on: boolean): Record<string, readonly Automation[]> {
  const ids = hostIds.join("\n");
  useEffect(() => {
    if (!on || !ids) return;
    const due = () => {
      for (const id of ids.split("\n")) if (Date.now() - (askedAt.get(id) ?? 0) >= AUTOMATIONS_EVERY_MS) void ask(id);
    };
    due();
    const timer = setInterval(due, AUTOMATIONS_EVERY_MS);
    return () => clearInterval(timer);
  }, [ids, on]);
  return useLists();
}

/** What `hoursOf` reads of an agent is the same: its running text and token rate, which move all the time, are no news here. */
function sameFor(a: AgentView, b: AgentView): boolean {
  if (a === b) return true;
  const [x, y] = [a.omp, b.omp];
  const [t, u] = [a.autoResume, b.autoResume];
  const [c, d] = [currentCountdown(a), currentCountdown(b)];
  return (
    a.key === b.key &&
    a.name === b.name &&
    a.column === b.column &&
    !a.parked === !b.parked &&
    x?.progress?.at === y?.progress?.at &&
    x?.progress?.pct === y?.progress?.pct &&
    x?.retry?.retryAt === y?.retry?.retryAt &&
    x?.model?.id === y?.model?.id &&
    x?.model?.provider === y?.model?.provider &&
    x?.sessionId === y?.sessionId &&
    t?.status === u?.status &&
    t?.resumeAt === u?.resumeAt &&
    c?.status === d?.status &&
    c?.deadline === d?.deadline
  );
}

/** The next two hours over the online hosts `hostIds`; it asks them for limits and automations while `on` (the card is on screen). */
export function useHours(hostIds: readonly string[], on: boolean): { hours: Hours; now: number } {
  const now = useNow(30_000);
  const agents = useCore(
    (s) => {
      // Nothing runs while a host's herdr is down.
      const up = new Set(hostIds.filter((id) => !herdrDown(s.hosts[id]?.state.info.herdrHealth)));
      return Object.values(s.agents).filter((a) => up.has(a.hostId) && (a.column === "running" || a.column === "needs" || a.autoResume));
    },
    (a, b) => a.length === b.length && a.every((x, i) => sameFor(x, b[i] as AgentView)),
  );
  const limits = useAccountLimits([...hostIds], on ? LIMITS_EVERY_MS : null);
  const automations = useAutomationLists(hostIds, on);
  const hours = useMemo(
    () =>
      hoursOf(
        hostIds.map((hostId) => ({ hostId, agents: agents.filter((a) => a.hostId === hostId), limits: limits[hostId]?.data, automations: automations[hostId] })),
        now,
      ),
    [hostIds, agents, limits, automations, now],
  );
  return { hours, now };
}
