import { useEffect, useState } from "react";
import { agentKey, type AgentView, core, type DraftImage, pulseBus, showAtOnce, toApiError, useCore, useHostStale, useIsMuted, useSettings } from "@/core";
import type { Agent, HostMethods } from "@/core/gen";
import type { AgentPatch, MetaPatch } from "@/core/store/expected";
import { type Status, toast } from "@/design";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { herdrOrbStatus } from "@/features/hosts/herdrHealth";

export function errorText(e: unknown): { title: string; hint?: string } {
  const err = toApiError(e);
  return { title: err.message, hint: err.hint };
}

export type CallResult<T> = { ok: true; value: T } | { ok: false; value?: undefined };

export interface HostCallOptions {
  /** Toast once it went through. */
  success?: string;
  /** Title of the toast when it didn't. */
  failure?: string;
  /** What the call changes on the agent its `params` name: shown at once, taken back when the call fails (`showAtOnce`). */
  now?: { agent?: AgentPatch; meta?: MetaPatch };
}

/** Host call that reports failures as an error toast (honest state: never swallow). */
export async function hostCall<M extends keyof HostMethods>(
  hostId: string,
  method: M,
  params: HostMethods[M]["params"],
  opts: HostCallOptions = {},
): Promise<CallResult<HostMethods[M]["result"]>> {
  try {
    const call = core.host(hostId).call(method, params);
    const value = await (opts.now && "agentId" in params ? showAtOnce(agentKey(hostId, String(params.agentId)), opts.now, call) : call);
    if (opts.success) toast({ title: opts.success, status: "done", duration: 2600 });
    return { ok: true, value };
  } catch (e) {
    const { title, hint } = errorText(e);
    toast({ title: opts.failure ?? `${method} failed`, description: hint ? `${title} — ${hint}` : title, status: "error" });
    return { ok: false };
  }
}

/** Tracks one in-flight action so buttons can show a spinner and block double-submits. */
export function usePending(): [boolean, <T>(p: Promise<T>) => Promise<T>] {
  const [n, setN] = useState(0);
  const run = async <T,>(p: Promise<T>): Promise<T> => {
    setN((x) => x + 1);
    try {
      return await p;
    } finally {
      setN((x) => x - 1);
    }
  };
  return [n > 0, run];
}

export function agentStatus(agent: Agent | undefined): Status {
  if (!agent) return "idle";
  if (agent.omp && (agent.omp.link === "error" || agent.omp.link === "unsupported")) return agent.column === "running" ? "running" : "error";
  switch (agent.column) {
    case "needs":
      return "needs-you";
    case "running":
      return "running";
    case "review":
      // an ended card (its omp ended without anyone closing it) sits calmly, like the board shows it
      return agent.parked?.ended || (agent.turns === 0 && agent.state !== "done") ? "idle" : "review";
    case "done":
      return "done";
  }
}

/**
 * The status an agent shows in (orb, pill, glyph): its own while its host can say so; what herdr does while that is
 * down; idle for one that ran or waited when its host was last seen.
 */
export function useShownStatus(agent: AgentView | undefined): Status {
  const hostId = agent?.hostId ?? "";
  const herdr = useHerdrDown(hostId);
  const stale = useHostStale(hostId);
  if (herdr) return herdrOrbStatus(herdr);
  return stale && (agent?.column === "running" || agent?.column === "needs") ? "idle" : agentStatus(agent);
}

/**
 * The agent as the app last had it: with `useAgent` undefined, one that was there a moment ago (its omp quit, its host
 * no longer lists it), which the page it leaves behind still names and can resume.
 */
export function useLastAgent(key: string): AgentView | undefined {
  const last = useCore((s) => s.agents[key], (_, now) => now === undefined);
  return last?.key === key ? last : undefined;
}

/**
 * Monotonic event counter for one agent, fed by the imperative pulse bus. State updates are
 * batched to ≤ 5 Hz so a streaming agent never re-renders its subscribers per token.
 */
export function useBeat(key: string): number {
  const [beat, setBeat] = useState(0);
  useEffect(() => {
    let pending = 0;
    let timer: number | undefined;
    const off = pulseBus.subscribe(key, (p) => {
      pending += Math.max(1, Math.min(p.n, 6));
      timer ??= window.setTimeout(() => {
        timer = undefined;
        const add = pending;
        pending = 0;
        setBeat((b) => b + add);
      }, 200);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [key]);
  return beat;
}

/** A composer attachment (persisted with the composer draft). */
export type PendingImage = DraftImage;

export interface MuteState {
  muted: boolean;
  toggle(): Promise<void>;
}

/** Per-agent OS-notification mute (core `useIsMuted` / `setMuted`) with result toasts. */
export function useMute(key: string): MuteState {
  const muted = useIsMuted(key);
  const setMuted = useSettings((s) => s.setMuted);
  const toggle = async () => {
    try {
      await setMuted(key, !muted);
      toast({ title: muted ? "Notifications unmuted" : "Notifications muted", description: muted ? undefined : "This agent won't raise OS notifications.", status: "done", duration: 2400 });
    } catch (e) {
      toast({ title: "Couldn't change mute", description: errorText(e).title, status: "error" });
    }
  };
  return { muted, toggle };
}
