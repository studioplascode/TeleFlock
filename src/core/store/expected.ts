import type { OmpInfo, SessionMeta } from "@/core/gen";
import type { HeldAgent } from "./state";

/** Fields of an agent as the user just set them; `omp`'s merge into the agent's own. `undefined` takes a field away. */
export type AgentPatch = Partial<Omit<HeldAgent, "id" | "omp">> & { omp?: Partial<OmpInfo> };

/** The same for its session's meta. */
export type MetaPatch = Partial<SessionMeta>;

/** What the user just did to an agent, shown before the host says it (`showAtOnce`). */
export interface Expected {
  id: number;
  agent?: AgentPatch;
  meta?: MetaPatch;
  /** The call that does it succeeded: from here on the host's state may take over. */
  met?: boolean;
}

/** The agent as the host says it, with what the user just did laid over. */
export function layAgent(said: HeldAgent, expected: readonly Expected[] | undefined): HeldAgent {
  let shown = said;
  for (const e of expected ?? []) {
    if (!e.agent) continue;
    const { omp, ...rest } = e.agent;
    shown = { ...shown, ...rest, omp: omp && shown.omp ? { ...shown.omp, ...omp } : shown.omp };
  }
  return shown;
}

/** `layAgent` for the session's meta. */
export function layMeta(said: SessionMeta | undefined, expected: readonly Expected[] | undefined): SessionMeta | undefined {
  let shown = said;
  for (const e of expected ?? []) if (e.meta && shown) shown = { ...shown, ...e.meta };
  return shown;
}

/** Does the host say what was expected? It may say more (a model's label): only what the patch names counts. */
function agrees(said: unknown, want: unknown): boolean {
  if (said === want) return true;
  if (typeof want !== "object" || want === null || typeof said !== "object" || said === null) return false;
  if (Array.isArray(want)) return JSON.stringify(said) === JSON.stringify(want);
  return Object.entries(want).every(([k, v]) => agrees((said as Record<string, unknown>)[k], v));
}

/**
 * What still has to be laid over now that the host says `agent` (and `meta`, of an open session): everything whose call
 * is under way, and what a finished call did until the host tells it. The same list when nothing changed.
 */
export function stillExpected(expected: Expected[], agent: HeldAgent | undefined, meta: SessionMeta | undefined): Expected[] {
  const left = expected.filter((e) => !(e.met && agrees(agent, e.agent ?? {}) && (meta === undefined || agrees(meta, e.meta ?? {}))));
  return left.length === expected.length ? expected : left;
}
