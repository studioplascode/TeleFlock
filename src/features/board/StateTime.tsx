import { useHosts } from "@/core";
import type { Agent, HerdrHealth } from "@/core/gen";
import { cn, formatAge, useNow } from "@/design";
import { herdrCardTime } from "@/features/hosts/herdrHealth";
import { type AgentStateId, stateTime } from "@/features/shell/vocab";

export interface StateTimeProps {
  agent: Agent & { hostId: string };
  /** The state it is drawn in (a lane may lead the host's during an optimistic move). */
  state: AgentStateId;
  /** Its host isn't online: when it was last seen, instead of a timer that goes on. */
  stale: boolean;
  /** herdr is down on its host: the time stops where the outage began. */
  herdr?: HerdrHealth;
  className?: string;
}

/** An agent's time with its verb ("turn 27:24", "waiting 6:13", "finished 25m ago", "last seen 3h ago"), on every surface. Ticks on its own. */
export function StateTime({ agent, state, stale, herdr, className }: StateTimeProps) {
  const lastOnlineAt = useHosts((s) => s.status[agent.hostId]?.lastOnlineAt);
  const reconnecting = useHosts((s) => s.status[agent.hostId]?.phase === "reconnecting" || s.status[agent.hostId]?.phase === "connecting");
  const ticking = !stale && !herdr && (state === "running" || state === "needs");
  const now = useNow(ticking ? 1000 : 30_000);
  if (herdr && !stale) return <span className={className}>{herdrCardTime(herdr)}</span>;
  if (stale)
    return (
      <span className={cn(className, reconnecting && "tf-shimmer-text")} title="Last seen while the host was online">
        last seen {lastOnlineAt ? formatAge(now - lastOnlineAt) : "—"}
      </span>
    );
  // an ended card (its omp ended without anyone closing it): since then; its pill says "Ended"
  const ended = state === "review" || state === "fresh" ? agent.parked?.ended : undefined;
  if (ended) return <span className={className}>{stateTime("ended", ended.at, now)}</span>;
  const since = state === "needs" ? agent.needs?.since : state === "running" ? (agent.omp?.turnStartedAt ?? agent.stateSince) : agent.stateSince;
  return <span className={className}>{stateTime(state, since, now)}</span>;
}
