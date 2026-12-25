import { useEffect, useRef } from "react";
import { type CoreState, core, useCore, useUi } from "@/core";
import type { ConnStatus } from "@/core/gen";
import { announce, formatAge } from "@/design";
import { decidedSince } from "@/features/autoAnswer/review";
import { clock } from "@/features/beforeYouGo/forecast";
import { awayDigest, type EndedWindow, endedWindow, planDigest, planOutcome, stillWaiting } from "./awayDigest";

/** Gaps shorter than this are network blips, not "being away". */
const MIN_AWAY_MS = 45_000;
/** Give the fresh snapshot a moment to land after the phase flips to online. */
const SETTLE_MS = 1500;

interface HostMark {
  phase: ConnStatus["phase"];
  /** When we last knew the host was online (start of the gap), if it is not online now. */
  awaySince: number | null;
  /** Today's cost from the last snapshot we saw before the gap (cache or live). */
  costBefore: number | null;
}

/** Per-host connection memory; module-level so a gap that ends while the board is hidden is reported on return. */
const MARKS: Record<string, HostMark> = {};

/** Away windows this device reported against their plan (window ids, newest last). */
const REPORTED_KEY = "tf.away.reported";
const REPORTED_MAX = 20;
/** A window that ended longer ago than this is old news (hosts keep it a day). */
const WINDOW_NEWS_MS = 18 * 3_600_000;
/** When this device last reported a host's window: its connection gap's digest then says nothing new. */
const PLAN_SHOWN: Record<string, number> = {};
const PLAN_COVERS_MS = 5 * 60_000;

function reportedWindows(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(REPORTED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function markReported(id: string): void {
  try {
    localStorage.setItem(REPORTED_KEY, JSON.stringify([...reportedWindows().filter((x) => x !== id), id].slice(-REPORTED_MAX)));
  } catch {
    // Private mode: reported again on the next start, at most.
  }
}

/** Runs `fn` now while the page shows, else the next time it does. */
function whenVisible(fn: () => void): void {
  if (document.visibilityState === "visible") return fn();
  const on = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", on);
    fn();
  };
  document.addEventListener("visibilitychange", on);
}

/**
 * "While you were away" digest (spec §5 Activity) on computers: when a host comes back online after
 * a real gap, or its Away window ended, and an agent waits for the user, a toast with what waits,
 * what finished, what decide for me answered in between (still unreviewed) and what it cost. While
 * nobody waits there is nothing to act on and nothing pops up: Activity, the Inbox and Usage have it.
 * Renders nothing.
 */
export function WhileAwayToast(): null {
  const statuses = useCore((s) => s.status);
  const marks = useRef(MARKS);
  const costs = useCore((s) => s.hosts);
  const costsRef = useRef(costs);
  useEffect(() => {
    costsRef.current = costs;
  }, [costs]);
  const timers = useRef<number[]>([]);

  useEffect(() => {
    for (const [hostId, st] of Object.entries(statuses)) {
      const prev = marks.current[hostId];
      const cost = costsRef.current[hostId]?.state.usage.costUsd ?? null;
      if (!prev) {
        // first sighting: only a cached (not yet online) host starts a gap we can report on
        marks.current[hostId] = { phase: st.phase, awaySince: st.phase === "online" ? null : (st.lastOnlineAt ?? null), costBefore: cost };
        continue;
      }
      if (st.phase !== "online") {
        if (prev.phase === "online") {
          prev.awaySince = st.lastOnlineAt ?? st.since;
          prev.costBefore = cost;
        }
      } else if (prev.phase !== "online" && prev.awaySince !== null) {
        const since = prev.awaySince;
        const before = prev.costBefore;
        if (st.since - since >= MIN_AWAY_MS) timers.current.push(window.setTimeout(() => void digest(hostId, since, before, costsRef), SETTLE_MS));
        prev.awaySince = null;
      }
      prev.phase = st.phase;
    }
  }, [statuses]);

  // Away windows that ended (by themselves at their `until`, or ended early): one digest against
  // their plan per window and device. Activity keeps the report of every one.
  const ended = useCore((s) =>
    Object.entries(s.hosts)
      .map(([hostId, e]) => {
        const w = endedWindow(e.state.info);
        return w ? `${hostId}\n${w.id}` : "";
      })
      .filter(Boolean)
      .join("\n\n"),
  );
  useEffect(() => {
    if (!ended) return;
    const seen = reportedWindows();
    for (const [hostId, id] of ended.split("\n\n").map((p) => p.split("\n") as [string, string])) {
      const state = costsRef.current[hostId]?.state;
      const w = state && endedWindow(state.info);
      if (!w || w.id !== id || seen.includes(id)) continue;
      markReported(id);
      if (Date.now() - w.endedAt > WINDOW_NEWS_MS || stillWaiting(state.agents, w).length === 0) continue;
      PLAN_SHOWN[hostId] = Date.now();
      whenVisible(() => void planReport(hostId, w, costsRef));
    }
  }, [ended]);

  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);
  return null;
}

function digestToast(hostname: string, description: string): void {
  announce({
    title: `While you were away · ${hostname}`,
    description,
    status: "needs-you",
    duration: 14_000,
    action: { label: "Answer next", onClick: () => useUi.getState().setAnswerNext(true) },
  });
}

/** Turns that finished on a host from `since` to `until`; null when its activity can't be read. */
async function finishedIn(hostId: string, since: number, until: number): Promise<number | null> {
  try {
    const page = await core.host(hostId).call("host.activity", { limit: 200 });
    return page.events.filter((ev) => ev.kind === "finished" && ev.at >= since && ev.at <= until).length;
  } catch {
    return null;
  }
}

/** The morning digest of an Away window that ended: what the plan foresaw and what the night brought. */
async function planReport(hostId: string, w: EndedWindow, costsRef: { current: CoreState["hosts"] }) {
  const finished = await finishedIn(hostId, w.since, w.endedAt);
  const state = costsRef.current[hostId]?.state;
  if (!state) return;
  const text = planDigest(planOutcome(state, w, finished), clock).parts.join(" · ");
  digestToast(state.info.hostname, `${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
}

async function digest(hostId: string, since: number, costBefore: number | null, costsRef: { current: CoreState["hosts"] }) {
  const state = costsRef.current[hostId]?.state;
  const needsNow = state?.agents.filter((a) => a.column === "needs").length ?? 0;
  // The night's Away window was reported against its plan just now: that digest covers this gap.
  if (!state || needsNow === 0 || Date.now() - (PLAN_SHOWN[hostId] ?? 0) < PLAN_COVERS_MS) return;
  const finished = (await finishedIn(hostId, since, Number.POSITIVE_INFINITY)) ?? 0;
  const spent = costBefore !== null ? Math.max(0, state.usage.costUsd - costBefore) : null;
  const parts = awayDigest({ finished, needsNow, decided: decidedSince(state.info.decisions, since), spent });
  digestToast(state.info.hostname, `${parts.join(" · ")} — over the last ${formatAge(Date.now() - since).replace(/ ago$/, "")}.`);
}
