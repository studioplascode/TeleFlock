import { flushCoreEvents, pushInternal } from "./client";
import type { AgentPatch, MetaPatch } from "./store/expected";

/** How long after its call succeeded a change stays on show while the host's state doesn't tell it. */
const TOLD_WITHIN_MS = 10_000;

let nextId = 1;

/**
 * Shows what the user just did to agent `key` now instead of when its host says it: `show` lies over the agent (its card,
 * its row, its header) and its open session's meta while `work` runs, and then until the host's state agrees. When `work`
 * fails it goes away again; telling the user is the caller's. Returns `work`.
 */
export function showAtOnce<T>(key: string, show: { agent?: AgentPatch; meta?: MetaPatch }, work: Promise<T>): Promise<T> {
  const id = nextId++;
  pushInternal({ type: "$expect", key, expected: { id, ...show } });
  // In the same render as the click, not a frame later (a dropped card would jump back for one).
  flushCoreEvents();
  const over = () => pushInternal({ type: "$expectOver", key, id });
  work.then(() => {
    pushInternal({ type: "$expectMet", key, id });
    setTimeout(over, TOLD_WITHIN_MS);
  }, over);
  return work;
}
