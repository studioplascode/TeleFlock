import { describe, expect, test } from "bun:test";
import type { AgentView } from "@/core";
import type { AccountLimits, HostInfo, PrInfo } from "@/core/gen";
import { type ForecastHost, forecast, promptFate, stallWords } from "./forecast";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 16, 22, 10);
const UNTIL = NOW + 9 * 60 * MIN;

function agent(id: string, p: Partial<AgentView> = {}): AgentView {
  return {
    id,
    name: id,
    kind: "omp",
    paneId: "p",
    tabId: "t",
    workspaceId: "w",
    state: "working",
    stateSince: 0,
    column: "running",
    archived: false,
    turns: 1,
    title: "",
    live: { streaming: false, thinking: false },
    omp: { link: "live", bridge: true, fast: false, mode: "normal", queue: { steering: [], followUp: [] }, model: { provider: "anthropic", id: "claude-opus-5" }, sessionId: `s-${id}` },
    hostId: "h",
    key: `h::${id}`,
    ...p,
  } as AgentView;
}

const needs = (kind: string, extra: Record<string, unknown> = {}) =>
  ({ kind, requestId: "r1", since: NOW - MIN, title: "", question: "Delete the build cache?", options: [], multi: false, allowOther: false, allowChat: false, answerable: true, ...extra }) as AgentView["needs"];
const ON = { enabled: true, afterSecs: 1200, onlyWhenNoApp: true };
const info = { autoAnswer: ON, away: {} } as unknown as HostInfo;
const host = (agents: AgentView[], p: Partial<ForecastHost> = {}): ForecastHost => ({ hostId: "h", name: "forge", kind: "tailscaleSsh", online: true, info, agents, ...p });
const run = (hosts: ForecastHost[], p: { away?: boolean; prs?: Record<string, PrInfo | null>; onBattery?: boolean } = {}) =>
  forecast({ hosts, prs: p.prs ?? {}, power: p.onBattery ? { hasBattery: true, onBattery: true } : null, now: NOW, until: UNTIL, away: p.away ?? false });

describe("requests nothing will answer", () => {
  test("a plan review always waits; an approval's decline stands while the phone stays, and goes at its deadline once away", () => {
    const plan = agent("plan", { column: "needs", needs: needs("planReview"), autoAnswer: { policy: ON, source: "host" } });
    const ok = agent("ok", {
      column: "needs",
      needs: needs("approval", { command: "rm -rf build" }),
      autoAnswer: { policy: ON, source: "host", decline: { requestId: "r1", status: "waitingForNoApp", remainingMs: 20 * MIN, picks: [], decline: true } },
    });
    const f = run([host([plan, ok])]);
    expect(f.stalls.map((s) => (s.kind === "prompt" ? [s.agent, s.fate] : s.kind))).toEqual([
      ["plan", "waits"],
      ["ok", "waitsForApp"],
    ]);
    expect(stallWords(f.stalls[1] as never).title).toBe("ok waits on its approval “rm -rf build”");
    // Away until set: the approval is declined at the end of its wait, not approved.
    const away = run([host([plan, ok])], { away: true }).stalls.find((s) => s.kind === "prompt" && s.agent === "ok");
    expect(away).toMatchObject({ fate: "declined", at: NOW + 20 * MIN });
  });

  test("a ★ question decide for me will pick is no stall; with the app rule and no Away it waits for the phone to go", () => {
    const ask = agent("q", {
      column: "needs",
      needs: needs("ask", { options: [{ id: "a", label: "SQLite", recommended: true, tone: "neutral" }] }),
      autoAnswer: { policy: ON, source: "host", countdown: { requestId: "r1", status: "waitingForNoApp", remainingMs: 20 * MIN, picks: ["SQLite"] } },
    });
    expect(promptFate(ask, false, true, NOW)?.fate).toBe("waitsForApp");
    expect(promptFate(ask, true, true, NOW)).toBeNull();
    // An older host has no Away: it waits all the same.
    expect(promptFate(ask, true, false, NOW)?.fate).toBe("waitsForApp");
    // Decide for me off: nothing answers it.
    expect(promptFate({ ...ask, autoAnswer: undefined }, true, true, NOW)).toMatchObject({ fate: "waits", why: "decide for me is off for it" });
  });
});

describe("the limit runs out before it resets", () => {
  const limits = (used: number, resetIn: number): AccountLimits => ({
    fetchedAt: NOW,
    sessions: [],
    accounts: [
      {
        key: "anthropic|email:me",
        provider: "anthropic",
        label: "me",
        fetchedAt: NOW,
        notes: [],
        disabled: false,
        windows: [
          {
            id: "anthropic:5h",
            label: "Claude 5 Hour",
            window: "5 Hour",
            durationMs: 5 * 60 * MIN,
            resetsAt: NOW + resetIn,
            used,
            status: "ok",
            unit: "percent",
            notes: [],
            // 10 % in the last 30 minutes: 20 % an hour
            samples: [
              { at: NOW - 30 * MIN, used: used - 0.1 },
              { at: NOW - 10 * MIN, used: used - 0.04 },
              { at: NOW, used },
            ],
          },
        ],
      },
    ],
  });

  test("at the pace it runs out at ~01:10 while it resets at 04:00: a stall for the agents drawing on it", () => {
    const f = run([host([agent("a"), agent("b")], { limits: limits(0.4, 5 * 60 * MIN + 50 * MIN) })]);
    const l = f.stalls.find((s) => s.kind === "limit");
    expect(l).toMatchObject({ provider: "anthropic", name: "Claude", agentKeys: ["h::a", "h::b"] });
    expect(stallWords(l as never)).toMatchObject({ fix: "Switch to a cheaper preset…", estimate: true });
  });

  test("a window that resets before it runs out is no stall; auto-resume off makes the limit's host a row of its own", () => {
    expect(run([host([agent("a")], { limits: limits(0.4, 60 * MIN) })]).stalls).toEqual([]);
    const f = run([host([agent("a")], { limits: limits(0.4, 6 * 60 * MIN), autoResume: false })]);
    expect(f.stalls.map((s) => s.kind)).toEqual(["limit", "autoResume"]);
  });
});

describe("other stalls the data supports", () => {
  test("a Review item with failed checks; a host on this computer's battery; a ticket that won't resume", () => {
    const pr = { number: 96, url: "", title: "Hero", state: "OPEN", draft: false, checks: { passed: 7, failed: 2, pending: 0 } } as PrInfo;
    const review = agent("hero", { column: "review" });
    const stuck = agent("db", { column: "review", autoResume: { status: "manual", kind: "usageLimit", reason: "Resumes kept stopping on the limit", since: NOW, attempts: 3, root: true, subagentIds: [] } });
    const f = run([host([review, stuck, agent("w")], { kind: "local" })], { prs: { "h::hero": pr }, onBattery: true });
    expect(f.stalls.map((s) => s.kind)).toEqual(["ci", "power", "stopped"]);
    expect(stallWords(f.stalls[0] as never).title).toBe("hero: 2 checks failed on #96");
    // A remote host's battery is unknown: no row.
    expect(run([host([agent("w")])], { onBattery: true }).stalls).toEqual([]);
  });

  test("an offline host is named as not checked; nothing at all is All set", () => {
    const f = run([host([agent("w")], { online: false })]);
    expect(f.stalls).toEqual([]);
    expect(f.unchecked).toEqual(["forge"]);
  });
});
