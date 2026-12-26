import { describe, expect, test } from "bun:test";
import { projectWindow } from "@/core/limits";
import type { LimitWindow } from "@/core/gen";
import { balanceLeft, expiredLogin, formatPlan, formatSpanShort, limitsOwner, modelAccessLines, paceAlert, paceStatus, tierLabel, usedAmount, windowLabel, windowLeft } from "./limitsUi";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

function win(over: Partial<LimitWindow> = {}): LimitWindow {
  return { id: "anthropic:7d", label: "Claude 7 Day", window: "7 Day", durationMs: 7 * DAY, resetsAt: NOW + 6 * DAY, used: 0.1, status: "ok", unit: "percent", notes: [], samples: [], ...over };
}

test("amounts read in the provider's own unit", () => {
  expect(usedAmount({ amount: 0.00421, limit: 1, unit: "kwh" })).toBe("0.0042 / 1 kWh");
  expect(usedAmount({ amount: 3.1, limit: 20, unit: "usd" })).toBe("$3.10 / $20.00");
  expect(usedAmount({ amount: 5000, limit: 20_000, unit: "tokens" })).toBe("5,000 / 20,000 tokens");
  expect(usedAmount({ unit: "percent" })).toBeUndefined();
  expect(balanceLeft({ remaining: 9.2, unit: "usd" })).toBe("$9.20 left");
  expect(balanceLeft({ remaining: -1.5, unit: "usd" })).toBe("$1.50 overdrawn");
  expect(balanceLeft({ remaining: 12.345, unit: "credits" })).toBe("12.35 credits left");
  expect(balanceLeft({ unit: "usd" })).toBeUndefined();
});

test("a window past its limit says how far", () => {
  expect(windowLeft({ used: 1.07, remaining: 0 })).toBe("107% used");
  expect(windowLeft({ used: 1, remaining: 0 })).toBe("0% left");
  expect(windowLeft({ used: 0.57, remaining: 0.43 })).toBe("43% left");
  expect(windowLeft({})).toBeUndefined();
});

test("an API key's limits name nobody instead of the provider's id", () => {
  expect(limitsOwner({ provider: "neuralwatt", label: "neuralwatt" })).toBeUndefined();
  expect(limitsOwner({ provider: "anthropic", label: "you@flock.dev" })).toBe("you@flock.dev");
});

describe("paceAlert", () => {
  test("a window that runs out before its reset says when, briefly and in full", () => {
    // 1 %/h for the last 10 h, 90 % left → ~90 h; resets in 6 d.
    const w = win({ samples: [{ at: NOW - 10 * HOUR, used: 0 }] });
    const pace = projectWindow(w, NOW, NOW);
    expect(pace.outcome).toBe("runsOut");
    const a = paceAlert(w, pace);
    expect(a?.status).toBe("needs-you");
    expect(a?.status).toBe(paceStatus(w, pace));
    expect(a?.short).toBe("runs out in ~3d at this pace");
    expect(a?.full).toBe("At the last 10 hours' pace you run out in ~3d 18h (2d 6h before it resets)");
  });

  test("a burst after a quiet day raises the alert at the last 5 minutes' pace", () => {
    // Flat at 30 % for a day, then 1 % a minute for 10 minutes: 60 % left lasts about an hour.
    const quiet = Array.from({ length: 24 }, (_, h) => ({ at: NOW - (24 - h) * HOUR, used: 0.3 }));
    const burst = Array.from({ length: 10 }, (_, m) => ({ at: NOW - (10 - m) * MIN, used: (30 + m) / 100 }));
    const w = win({ used: 0.4, samples: [...quiet, ...burst] });
    const pace = projectWindow(w, NOW, NOW);
    expect(pace.etaMs ?? Number.NaN).toBeCloseTo(HOUR, -3);
    const a = paceAlert(w, pace);
    expect(a?.status).toBe("needs-you");
    expect(a?.full).toMatch(/^At the last 5 minutes' pace you run out in ~1h /);
  });

  test("a used-up window says so, with its reset", () => {
    const w = win({ used: 1, status: "exhausted", resetsAt: NOW + 21 * MIN });
    const a = paceAlert(w, projectWindow(w, NOW, NOW));
    expect(a).toEqual({ status: "error", short: "limit reached", full: "Limit reached · resets in 21m" });
  });

  test("omp's exhausted verdict counts even when the reading rounds below 100 %", () => {
    const w = win({ used: 0.995, status: "exhausted", resetsAt: NOW + 2 * HOUR, samples: [{ at: NOW - HOUR, used: 0.995 }] });
    expect(paceAlert(w, projectWindow(w, NOW, NOW))?.short).toBe("limit reached");
  });

  test("no alert while the window resets first, is idle, or can't be measured yet", () => {
    const resetsFirst = win({ samples: [{ at: NOW - 10 * HOUR, used: 0.09 }] });
    expect(projectWindow(resetsFirst, NOW, NOW).outcome).toBe("resetsFirst");
    expect(paceAlert(resetsFirst, projectWindow(resetsFirst, NOW, NOW))).toBeUndefined();
    const idle = win({ samples: [{ at: NOW - 10 * HOUR, used: 0.1 }] });
    expect(paceAlert(idle, projectWindow(idle, NOW, NOW))).toBeUndefined();
    expect(paceAlert(win(), projectWindow(win(), NOW, NOW))).toBeUndefined();
  });

  test("a window that reset since omp's exhausted reading raises no alert", () => {
    const w = win({ used: 1, status: "exhausted", resetsAt: NOW - MIN });
    expect(paceAlert(w, projectWindow(w, NOW, NOW))).toBeUndefined();
  });
});

describe("formatSpanShort", () => {
  test("keeps the largest unit, rounded down", () => {
    expect(formatSpanShort(0)).toBe("1m");
    expect(formatSpanShort(45 * MIN + 59_000)).toBe("45m");
    expect(formatSpanShort(2 * HOUR + 50 * MIN)).toBe("2h");
    expect(formatSpanShort(47 * HOUR + 59 * MIN)).toBe("47h");
    expect(formatSpanShort(4 * DAY + 13 * HOUR)).toBe("4d");
  });
});

describe("windowLabel", () => {
  test("one spelling for every provider's window names", () => {
    expect(windowLabel({ window: "5 Hour", label: "Claude 5 Hour" })).toBe("5 hours");
    expect(windowLabel({ window: "5 hours", label: "5 hours" })).toBe("5 hours");
    expect(windowLabel({ window: "7 Day", label: "Claude 7 Day (Opus)" })).toBe("7 days");
    expect(windowLabel({ window: "7 days", label: "7 days" })).toBe("7 days");
    expect(windowLabel({ window: "5h", label: "x" })).toBe("5 hours");
    expect(windowLabel({ window: "1 hour", label: "x" })).toBe("1 hour");
    expect(windowLabel({ window: "30 min", label: "x" })).toBe("30 minutes");
    expect(windowLabel({ window: "1 month", label: "x" })).toBe("1 month");
    expect(windowLabel({ window: "weekly", label: "x" })).toBe("Weekly");
  });

  test("without a window name: the duration in the label, else the window's length, else the label", () => {
    expect(windowLabel({ label: "GPT-5 Codex 7 days" })).toBe("7 days");
    expect(windowLabel({ label: "Monthly credits", durationMs: 30 * DAY })).toBe("30 days");
    expect(windowLabel({ label: "Requests", durationMs: HOUR })).toBe("1 hour");
    expect(windowLabel({ label: "Tokens" })).toBe("Tokens");
  });

  test("tiers read the same on both pages", () => {
    expect(tierLabel({ tier: "opus" })).toBe("Opus only");
    expect(tierLabel({ tier: " " })).toBeUndefined();
    expect(tierLabel({})).toBeUndefined();
  });
});

describe("formatPlan", () => {
  test("one casing for every provider's plan names", () => {
    expect(formatPlan("pro")).toBe("Pro");
    expect(formatPlan("Max 20x")).toBe("Max 20x");
    expect(formatPlan("max_20x")).toBe("Max 20x");
    expect(formatPlan("default_claude_max_20x")).toBe("Max 20x");
    expect(formatPlan("prolite")).toBe("Pro Lite");
    expect(formatPlan("team")).toBe("Team");
    expect(formatPlan("OpenCode Go")).toBe("OpenCode Go");
  });
});

describe("expiredLogin", () => {
  test("a failed refresh reads as an expired login, omp's reason kept as the detail", () => {
    const usage = expiredLogin("Claude", "Disabled by omp: oauth refresh failed: invalid_grant (Refresh token expired)");
    const accounts = expiredLogin("Claude", "oauth refresh failed: invalid_grant (Refresh token expired)");
    expect(accounts).toEqual(usage);
    expect(`${usage.title} ${usage.action}`).toBe("This login expired: Claude no longer accepts it. Sign in again to bring it back.");
    expect(usage.detail).toBe("oauth refresh failed: invalid_grant (Refresh token expired)");
  });

  test("other causes don't claim an expiry", () => {
    const stopped = { title: "omp stopped using this login.", action: "Sign in again to bring it back." };
    expect(expiredLogin("Claude", "disabled")).toEqual({ ...stopped, detail: "disabled" });
    expect(expiredLogin("Claude", undefined)).toEqual({ ...stopped, detail: undefined });
  });
});

describe("modelAccessLines", () => {
  test("a refusal first, then what the account serves, newest first; nothing known: no lines", () => {
    const lines = modelAccessLines([
      { model: "claude-opus-5", denied: false, at: NOW - HOUR },
      { model: "claude-mythos-5-2", denied: true, at: NOW - DAY },
      { model: "claude-sonnet-5", denied: false, at: NOW - MIN },
    ]);
    expect(lines.map((l) => l.text)).toEqual(["No access to claude-mythos-5-2", "Serves claude-sonnet-5", "Serves claude-opus-5"]);
    expect(modelAccessLines(undefined)).toEqual([]);
  });
});

