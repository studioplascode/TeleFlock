import type { ReactNode } from "react";
import { useLastEventAt } from "@/core";
import { Heartbeat, type Status, StatusOrb, StatusPill, useActivity } from "@/design";
import { useBeat } from "../api";

/*
 * What moves with the agent's every event in a session's headers: each a component of its own, so a
 * working agent re-renders these several times a second and not the header around them.
 */

/** The state's pill, breathing with the agent's pulses. */
export function LivePill({ agentKey, status, children }: { agentKey: string; status: Status; children: ReactNode }) {
  const { tier } = useActivity(useBeat(agentKey));
  return (
    <StatusPill status={status} activity={tier} size="sm">
      {children}
    </StatusPill>
  );
}

/** The same as an orb alone. */
export function LiveOrb({ agentKey, status, label }: { agentKey: string; status: Status; label?: string | null }) {
  const { tier } = useActivity(useBeat(agentKey));
  return <StatusOrb status={status} activity={tier} size={8} label={label} />;
}

/** Its heartbeat and the age of its last event. */
export function LiveBeat({ agentKey, status, height }: { agentKey: string; status: Status; height: number }) {
  const beat = useBeat(agentKey);
  return <Heartbeat beat={beat} lastEventAt={useLastEventAt(agentKey)} status={status} height={height} />;
}
