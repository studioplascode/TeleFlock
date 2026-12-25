import type { ReactNode } from "react";
import { create } from "zustand";
import { type CoreState, parseAgentKey } from "@/core";
import { coreStore } from "@/core/store/store";
import { hostCall } from "./api";
import { agentWorks } from "./composer/queue";

/*
 * Stopping a turn: one per agent at a time, whoever asks (the composer, the header, Esc, the board, the palette), and
 * said everywhere from the click on, however long the host takes.
 */

/** The host passed the stop on, but the turn went on this long: it can be asked again. */
const STOPS_WITHIN_MS = 15_000;

/** The turns being stopped: agent key → when the turn began. */
const useStops = create<Record<string, number>>()(() => ({}));

/** When the agent's running turn began (0: unknown); undefined while none runs. */
function turnOf(s: CoreState, key: string): number | undefined {
  return agentWorks(s, key) ? (s.agents[key]?.omp?.turnStartedAt ?? 0) : undefined;
}

let unwatch: (() => void) | null = null;

/** Drops the stops whose turn is over (or is another one by now), and `done`. */
function settle(done?: string): void {
  const s = coreStore.getState();
  const stops = useStops.getState();
  const left = Object.fromEntries(Object.entries(stops).filter(([key, turn]) => key !== done && turnOf(s, key) === turn));
  if (Object.keys(left).length !== Object.keys(stops).length) useStops.setState(left, true);
  if (Object.keys(left).length === 0) {
    unwatch?.();
    unwatch = null;
  }
}

/** Is the agent's running turn being stopped from this app? */
export function useStopping(key: string): boolean {
  return useStops((s) => key in s);
}

/** The agent's state word (`children`), "Stopping…" while its turn is being stopped from here. */
export function AgentWord({ agentKey, children }: { agentKey: string; children: ReactNode }): ReactNode {
  return useStopping(agentKey) ? "Stopping…" : children;
}

/** Interrupts the agent's turn (Esc in omp); the agent stays alive. Nothing more while a stop is on its way. */
export async function stopTurn(key: string): Promise<boolean> {
  if (key in useStops.getState()) return true;
  const { hostId, agentId } = parseAgentKey(key);
  const s = coreStore.getState();
  const turn = turnOf(s, key);
  if (turn !== undefined) {
    useStops.setState({ [key]: turn });
    unwatch ??= coreStore.subscribe(() => settle());
  }
  const r = await hostCall(hostId, "agent.stop", { agentId, mode: "interrupt" }, { failure: `Couldn't stop ${s.agents[key]?.name ?? "the agent"}` });
  if (!r.ok) settle(key);
  else setTimeout(() => useStops.getState()[key] === turn && settle(key), STOPS_WITHIN_MS);
  return r.ok;
}
