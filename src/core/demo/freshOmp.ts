/**
 * Demo restarts onto a newer omp (`OmpInfo.fresh`, `ToolUpdates.restartIdle`; architecture §3.9
 * "Restarts onto a newer omp"). On forge, `linear` (Review, idle) runs omp 18.12.1 while the host
 * has 18.12.3, so its composer says that sending restarts it first; once forge's automatic update
 * installs 18.12.6 every idle omp agent there says so. A message to such an agent while it is idle
 * shows "Restarting onto omp …" on every device for {@link RESTART_MS}, then the agent runs the
 * host's omp ("Restarted on omp …" in Activity) and the message starts its turn; to a busy agent it
 * goes the normal way. studio-pc plays a host before 0.10.0: no setting, no restarts.
 *
 * And demo agents on omp's default model (`OmpInfo.newDefault`, §3.25 "The default model"): the ones
 * launched without a model, and on forge {@link ON_DEFAULT}, follow `modelRoles.default` until a model
 * is picked for them. `hero` and `linear` were started before the default became Opus 5: `hero`'s
 * composer says that sending switches it first, `linear`'s restart brings it along. Another default in
 * omp's settings reaches the others the same way.
 */
import type { Agent, FreshOmp, NewDefault, OmpInfo } from "../gen";
import { selectorParts } from "./roleModels";

/** forge's seeded agents that were launched without a model. */
export const ON_DEFAULT = ["hero", "linear", "reconnect", "kanban"];

/** How long a demo restart takes (stop, start, the bridge's hello). */
export const RESTART_MS = 2400;

/** `a` is an older dotted version than `b` (`18.12.1` < `18.12.3`). */
export function olderVersion(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return false;
    if (x !== y) return x < y;
  }
  return false;
}

/**
 * What a restart would bring a demo agent: it runs an older omp than the host, linked through the
 * bridge, the host's setting is on, and it is in no state a restart would lose (plan mode, a goal).
 */
export function demoFresh(agent: Agent, hostOmp: string | undefined, enabled: boolean, newDefault?: NewDefault): FreshOmp | undefined {
  const o = agent.omp;
  if (!enabled || !hostOmp || !o || agent.kind !== "omp" || agent.parked || o.link !== "live" || !o.bridge || !o.version) return undefined;
  if (o.mode !== "normal" || o.goal || !olderVersion(o.version, hostOmp)) return undefined;
  return { ompFrom: o.version, ompTo: hostOmp, ...(newDefault ? { newDefault } : {}) };
}

/** What omp's default model `selector` (`provider/id[:level]`) changes for an agent that follows it. */
export function demoNewDefault(o: OmpInfo, selector: string | undefined): NewDefault | undefined {
  if (!selector || !o.model || o.link !== "live" || o.mode !== "normal") return undefined;
  const { model, thinking } = selectorParts(selector);
  const slash = model.indexOf("/");
  const to = { provider: model.slice(0, slash), id: model.slice(slash + 1) };
  const level = thinking !== undefined && thinking !== o.thinking ? { thinkingFrom: o.thinking, thinkingTo: thinking } : undefined;
  if (to.provider === o.model.provider && to.id === o.model.id && !level) return undefined;
  return { from: o.model, to, ...level };
}

/** Idle the way tf-hostd asks before it restarts an agent (nothing running, nothing asked or queued). */
export function demoIdle(agent: Agent): boolean {
  const o = agent.omp;
  if (!o || agent.needs || (agent.state !== "idle" && agent.state !== "done") || agent.live.streaming || agent.live.tool) return false;
  return (o.subagents?.live ?? 0) === 0 && (o.jobs?.running ?? 0) === 0 && o.queue.steering.length === 0 && o.queue.followUp.length === 0;
}

/** The card while its omp starts again: linking up, with what the restart brings. */
export function restartingOmp(o: OmpInfo, fresh: FreshOmp, now: number): OmpInfo {
  return {
    ...o,
    link: "connecting",
    linkReason: "starting",
    linkVia: undefined,
    linkError: `TeleFlock is restarting it onto omp ${fresh.ompTo}.`,
    linkSince: now,
    fresh: { ...fresh, restartingSince: now },
  };
}

/** The card once the new omp is live: the host's omp, linked through the bridge again. */
export function restartedOmp(o: OmpInfo, fresh: FreshOmp, now: number): OmpInfo {
  return { ...o, version: fresh.ompTo ?? o.version, link: "live", linkReason: undefined, linkVia: "bridge", linkError: undefined, linkSince: now, fresh: undefined };
}
