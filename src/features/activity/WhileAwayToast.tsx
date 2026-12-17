import { useEffect, useRef } from "react";
import { type CoreState, core, navigate, useCore, useUi } from "@/core";
import type { AwayWindow, ConnStatus } from "@/core/gen";
import { formatAge, toast } from "@/design";
import { decidedSince } from "@/features/autoAnswer/review";
import { clock } from "@/features/beforeYouGo/forecast";
import { openHostPage } from "@/features/notify/openNotification";
import { type AwayDigest, awayDigest, planDigest } from "./awayDigest";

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
/** A window shorter than this was no night away: no digest. */
const MIN_WINDOW_MS = 10 * 60_000;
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

/** Runs `fn` now while the page shows, else the next time it does (the phone's morning). */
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
 * "While you were away" digest (spec §5 Activity): when a host comes back online after a real
 * gap, toast what finished, what needs you now, the questions decide for me answered for you in
 * between (still unreviewed) and what it cost. Renders nothing.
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
  // their plan per window and device, also on the phone that stayed connected all night.
  const ended = useCore((s) =>
    Object.entries(s.hosts)
      .map(([hostId, e]) => {
        const w = e.state.info.away?.window;
        return w?.endedAt !== undefined ? `${hostId}\n${w.id}` : "";
      })
      .filter(Boolean)
      .join("\n\n"),
  );
  useEffect(() => {
    if (!ended) return;
    const seen = reportedWindows();
    for (const [hostId, id] of ended.split("\n\n").map((p) => p.split("\n") as [string, string])) {
      const w = costsRef.current[hostId]?.state.info.away?.window;
      if (!w || w.id !== id || w.endedAt === undefined || seen.includes(id)) continue;
      markReported(id);
      if (w.endedAt - w.since < MIN_WINDOW_MS || Date.now() - w.endedAt > WINDOW_NEWS_MS) continue;
      PLAN_SHOWN[hostId] = Date.now();
      whenVisible(() => void planReport(hostId, w, costsRef));
    }
  }, [ended]);

  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);
  return null;
}

function digestToast(hostId: string, hostname: string, d: AwayDigest, description: string): void {
  toast({
    title: `While you were away · ${hostname}`,
    description,
    status: d.status,
    duration: 14_000,
    action:
      d.action === "answer"
        ? { label: "Answer next", onClick: () => useUi.getState().setAnswerNext(true) }
        : d.action === "review"
          ? { label: "Review", onClick: () => openHostPage(hostId, "decisions") }
          : { label: "Activity", onClick: () => navigate({ name: "activity" }) },
  });
}

/** The morning digest of an Away window that ended: what the plan foresaw and what the night brought. */
async function planReport(hostId: string, w: AwayWindow, costsRef: { current: CoreState["hosts"] }) {
  const end = w.endedAt ?? w.until;
  let finished = 0;
  try {
    const page = await core.host(hostId).call("host.activity", { limit: 200 });
    finished = page.events.filter((ev) => ev.kind === "finished" && ev.at >= w.since && ev.at <= end).length;
  } catch {
    // activity unavailable: report what the state tells us
  }
  const entry = costsRef.current[hostId];
  if (!entry) return;
  const info = entry.state.info;
  const inWindow = (at: number) => at >= w.since && at <= end;
  const plan = w.plan ?? [];
  const foreseen = new Set(plan.filter((i) => i.kind === "prompt" && !i.fixed && i.agentId).map((i) => i.agentId));
  const waiting = entry.state.agents.filter((a) => !a.parked && a.column === "needs" && a.needs && a.needs.since < end).map((a) => ({ name: a.name, foreseen: foreseen.has(a.id) }));
  const d = planDigest(
    {
      since: w.since,
      until: w.until,
      endedAt: end,
      endedBy: w.endedBy,
      plan,
      finished,
      decided: (info.decisions ?? []).filter((x) => inWindow(x.at)).length,
      declined: (info.declines ?? []).filter((x) => inWindow(x.at)).length,
      waiting,
      spent: null,
    },
    clock,
  );
  const text = d.parts.join(" · ");
  digestToast(hostId, info.hostname, d, `${text.charAt(0).toUpperCase()}${text.slice(1)}.`);
}

async function digest(hostId: string, since: number, costBefore: number | null, costsRef: { current: CoreState["hosts"] }) {
  let finished = 0;
  let asked = 0;
  try {
    const page = await core.host(hostId).call("host.activity", { limit: 200 });
    for (const ev of page.events) {
      if (ev.at < since) continue;
      if (ev.kind === "finished") finished++;
      else if (ev.kind === "asked") asked++;
    }
  } catch {
    // activity unavailable: still report what the state tells us
  }
  const entry = costsRef.current[hostId];
  if (!entry) return;
  // The night's Away window was reported against its plan just now: that digest covers this gap.
  if (Date.now() - (PLAN_SHOWN[hostId] ?? 0) < PLAN_COVERS_MS) return;
  const needsNow = entry.state.agents.filter((a) => a.column === "needs").length;
  const spent = costBefore !== null ? Math.max(0, entry.state.usage.costUsd - costBefore) : null;
  const decided = decidedSince(entry.state.info.decisions, since);
  const d = awayDigest({ finished, asked, needsNow, decided, spent });
  if (!d) return;
  digestToast(hostId, entry.state.info.hostname, d, `${d.parts.join(" · ")} — over the last ${formatAge(Date.now() - since).replace(/ ago$/, "")}.`);
}
