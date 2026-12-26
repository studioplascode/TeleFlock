import { describe, expect, test } from "bun:test";
import type { AgentEnded, AutoResume, RequestTrace } from "@/core/gen";
import { ACTIONS } from "@/features/shell/vocab";
import { findCommand } from "../composer/slash";
import { badgeText, dontToast, endedWords, type F5Facts, f5Offer, formatResumeAt, isResumeKey, nothingReason, retryToast, requestSilentSince, STALL_AFTER_MS, stallDetail, stallsAt, stallText, stripWords, ticketActions, ticketTickMs } from "./words";

const UTC = { locale: "en-GB", timeZone: "UTC" };
/** Tue 3 Nov 2026, 01:00 UTC. */
const NOW = Date.UTC(2026, 10, 3, 1, 0);
const H = 3_600_000;
const kind = (k: string) => k as unknown as AutoResume["kind"];

const ticket = (over: Partial<AutoResume> = {}): AutoResume => ({
  status: "waiting",
  kind: "usageLimit",
  reason: "Claude Max 5-hour limit reached",
  provider: "anthropic",
  model: "claude-opus-5",
  resumeAt: NOW + 2 * H,
  basis: "window",
  since: NOW - H / 2,
  attempts: 0,
  root: true,
  subagentIds: [],
  ...over,
});

const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };

describe("resume words", () => {
  test("resume times: today, later this week, further out, due", () => {
    expect(formatResumeAt(NOW + 2 * H, NOW, UTC)).toBe("~03:00");
    expect(formatResumeAt(NOW + 26 * H, NOW, UTC)).toBe("~Wed 03:00");
    expect(formatResumeAt(NOW + 240 * H, NOW, UTC)).toBe("~13 Nov, 01:00");
    expect(formatResumeAt(NOW - 1000, NOW, UTC)).toBe("~now");
  });

  test("strip: waiting, backoff, subagents, attempts, checking, resuming, manual, kinds it doesn't know", () => {
    expect(stripWords(ticket({ subagentIds: ["s1"] }), NOW, UTC)).toMatchObject({
      text: "Usage limit · resumes ~03:00 · +1 subagent",
      tone: "wait",
      actions: { resume: "Resume now", cancel: "Don't auto-resume", dismiss: false },
    });
    expect(stripWords(ticket({ kind: "rateLimit", basis: "backoff", resumeAt: NOW + H / 4, attempts: 2 }), NOW, UTC).text).toBe("Rate limit · checks again ~01:15 · tried 2×");
    // A provider that failed (HTTP 529/503/5xx) is no limit: its own words, no usage check.
    expect(stripWords(ticket({ kind: "overloaded", basis: "backoff", resumeAt: NOW + H / 4 }), NOW, UTC).text).toBe("Overloaded · checks again ~01:15");
    expect(stripWords(ticket({ kind: "providerError", status: "checking" }), NOW, UTC).text).toBe("Checking…");
    expect(stripWords(ticket({ root: false, subagentIds: ["a", "b"] }), NOW, UTC).text).toBe("Usage limit · resumes ~03:00 · 2 subagents stopped");
    expect(stripWords(ticket({ status: "checking" }), NOW, UTC)).toMatchObject({ text: "Checking usage…", actions: { dismiss: false } });
    expect(stripWords(ticket({ status: "resuming" }), NOW, UTC)).toMatchObject({ text: "Resuming…", actions: null });
    expect(stripWords(ticket({ status: "manual", reason: "omp exited while waiting", resumeAt: undefined }), NOW, UTC)).toMatchObject({
      text: "Won't resume by itself — omp exited while waiting",
      tone: "manual",
      actions: { resume: "Resume now", cancel: "Dismiss", dismiss: true },
    });
    expect(stripWords(ticket({ kind: kind("quota") }), NOW, UTC).text).toBe("Stopped · resumes ~03:00");
    expect(stripWords(ticket(), NOW, UTC).detail).toEqual(["Claude Max 5-hour limit reached", "anthropic · claude-opus-5", "Stopped 00:30", "Resumes when the account's usage window resets."]);
  });

  test("restart on a live agent (its previous omp ended): a seconds countdown, Continue, Dismiss", () => {
    const restart = ticket({ kind: "restart", reason: "its previous process ended unexpectedly", provider: undefined, model: undefined, basis: undefined, resumeAt: NOW + 42_000 });
    expect(ticketTickMs(restart)).toBe(1000);
    expect(ticketTickMs(ticket())).toBe(60_000);
    expect(stripWords(restart, NOW, UTC)).toMatchObject({ text: "Continuing where it stopped in 0:42", actions: { resume: "Continue now", cancel: "Don't auto-continue", dismiss: false } });
    expect(stripWords({ ...restart, resumeAt: NOW - 1 }, NOW, UTC).text).toBe("Continuing where it stopped…");
    expect(stripWords({ ...restart, status: "manual", reason: "You asked not to continue it by itself", resumeAt: undefined }, NOW, UTC)).toMatchObject({
      text: "Cut off mid-turn · You asked not to continue it by itself",
      actions: { resume: "Continue", cancel: "Dismiss", dismiss: true },
    });
    expect(stripWords({ ...restart, status: "resuming" }, NOW, UTC).text).toBe("Continuing…");
    expect(badgeText({ ...restart, status: "manual" }, NOW, UTC)).toBe("Continue by hand");
    expect(badgeText(restart, NOW, UTC)).toBe("Continuing soon");
  });

  const ENDED: AgentEnded = { at: NOW - 22 * 60_000, cause: "herdrStopped", reason: "herdr stopped", turn: "working", lastAction: "bash: sleep 30; echo done >> /tmp/c.out" };

  test("an ended card's ticket brings it back: countdown, its end in the tooltip, why it waits, Continue / Dismiss", () => {
    const o = { ...UTC, ended: ENDED };
    const back = ticket({ kind: "restart", reason: "herdr stopped", provider: undefined, model: undefined, basis: undefined, resumeAt: NOW + 5_000, since: ENDED.at });
    expect(stripWords(back, NOW, o)).toMatchObject({
      text: "Bringing it back in 0:05",
      detail: ["Ended at 00:38 (herdr stopped)", "It was in bash: sleep 30; echo done >> /tmp/c.out"],
      tone: "wait",
      actions: { resume: "Continue now", cancel: "Don't auto-continue", dismiss: false },
    });
    expect(stripWords({ ...back, resumeAt: NOW }, NOW, o).text).toBe("Bringing it back…");
    expect(stripWords({ ...back, status: "resuming" }, NOW, o)).toMatchObject({ text: "Bringing it back…", actions: null });
    const off: AutoResume = { ...back, status: "manual", reason: "Auto-resume is off on this host", resumeAt: undefined };
    expect(stripWords(off, NOW, o)).toMatchObject({ text: "Ended: herdr stopped · Auto-resume is off on this host", tone: "manual", actions: { resume: "Continue", cancel: "Dismiss", dismiss: true } });
    expect(stripWords({ ...off, reason: "herdr stopped" }, NOW, o).text).toBe("Ended: herdr stopped");
    expect(stripWords({ ...off, reason: "Couldn't continue: omp did not start", attempts: 3 }, NOW, o).text).toBe("Ended: herdr stopped · Couldn't continue: omp did not start · tried 3×");
    // the ended card's one chip: the countdown's state, else when it ended
    expect([badgeText(back, NOW, o), badgeText({ ...back, status: "resuming" }, NOW, o), badgeText(off, NOW, o)]).toEqual(["coming back", "coming back…", "ended 00:38"]);
    expect(ticketActions(back, o)?.cancelHint).toBe("It stays ended until you continue it");
    expect(ticketActions(off, o)?.cancelHint).toContain("Done");
    // limit tickets keep their words, whatever the card
    expect(ticketActions(ticket(), o)).toMatchObject({ resume: "Resume now", resumeHint: ACTIONS.resumeNow.description, cancelHint: ACTIONS.noAutoResume.description });
  });

  test("an ended card without a ticket: when, why, what it was doing; comes back once herdr runs", () => {
    expect(endedWords(ENDED, NOW, { ...UTC, herdrDown: true })).toEqual({
      chip: "ended 00:38",
      text: "Ended at 00:38 (herdr stopped) · comes back when herdr runs again",
      detail: ["It was in bash: sleep 30; echo done >> /tmp/c.out"],
    });
    expect(endedWords(ENDED, NOW, UTC).text).toBe("Ended at 00:38 (herdr stopped)");
    expect(endedWords({ ...ENDED, lastAction: undefined }, NOW, UTC).detail).toEqual(["It was working"]);
    expect(endedWords({ ...ENDED, turn: "replying", lastAction: undefined }, NOW, UTC).detail).toEqual(["It was writing a reply"]);
    expect(endedWords({ ...ENDED, turn: "idle" }, NOW, UTC).detail).toEqual(["It was idle", "Last action: bash: sleep 30; echo done >> /tmp/c.out"]);
    // the night before: with its weekday; a 24-hour clock in every locale, like herdr's own words
    expect(endedWords({ ...ENDED, at: NOW - 3 * H }, NOW, UTC).chip).toBe("ended Mon 22:00");
    expect(endedWords({ ...ENDED, at: NOW + 12 * H }, NOW + 12 * H, { locale: "en-US", timeZone: "UTC" }).chip).toBe("ended 13:00");
  });

  test("Don't: the toast says what stays put", () => {
    expect(dontToast("audit", ticket(), undefined).title).toBe("audit won't resume by itself");
    expect(dontToast("soak", ticket({ kind: "restart" }), ENDED).title).toBe("soak won't come back by itself");
    expect(dontToast("schema", ticket({ kind: "restart" }), undefined).title).toBe("schema won't continue by itself");
  });

  test("board badge", () => {
    expect(badgeText(ticket(), NOW, UTC)).toBe("Limit · ~03:00");
    expect(badgeText(ticket({ resumeAt: NOW + 26 * H }), NOW, UTC)).toBe("Limit · ~Wed 03:00");
    expect(badgeText(ticket({ status: "checking" }), NOW, UTC)).toBe("Limit · checking");
    expect(badgeText(ticket({ status: "resuming" }), NOW, UTC)).toBe("Resuming…");
    expect(badgeText(ticket({ status: "manual" }), NOW, UTC)).toBe("Resume by hand");
    expect(badgeText(ticket({ kind: "overloaded" }), NOW, UTC)).toBe("Overloaded · ~03:00");
    expect(badgeText(ticket({ kind: "providerError" }), NOW, UTC)).toBe("Provider error · ~03:00");
    expect(badgeText(ticket({ kind: kind("quota") }), NOW, UTC)).toBe("Stopped · ~03:00");
  });

  test("retry answers and the keys", () => {
    expect(retryToast({ started: true, via: "retry" }, "x")).toBeNull();
    expect(retryToast({ started: false, via: "retry" }, "It's working right now.")).toMatchObject({ title: "Nothing to resume", description: "It's working right now." });
    expect(retryToast({ started: true, via: "command" }, "")?.title).toBe("Sent /retry to omp");
    expect(nothingReason({ column: "running" })).toBe("It's working right now.");
    expect(nothingReason({ column: "needs", needs: {} })).toBe("It's waiting for your answer.");
    expect(nothingReason({ column: "review" })).toBe("Its last turn neither failed nor was stopped.");
    // a turn that ended on a refusal has nothing omp can retry; being busy or asked still comes first
    expect(nothingReason({ column: "review" }, true)).toBe("It ended on a provider refusal, which omp can't retry. Switch to another model to continue it.");
    expect(nothingReason({ column: "running" }, true)).toBe("It's working right now.");
    // F5 found no request in flight: a tool runs, or omp waits to try again itself.
    expect(nothingReason({ column: "running", live: { tool: { name: "bash" } } })).toBe("It's running bash, not waiting on the provider.");
    expect(nothingReason({ column: "running", omp: { link: "live", retry: {} } })).toBe("omp tries the provider again by itself.");
    // omp's F5 mid-request says it took, or that a restart is already under way.
    expect(retryToast({ started: true, via: "request" }, "")).toMatchObject({ title: "Restarted the request", status: "done" });
    expect(retryToast({ started: false, via: "request" }, "")).toMatchObject({ title: "Already restarting", status: "idle" });
  });

  test("F5 from a menu and mid-request: a stopped turn the host knows of, a request that sent nothing", () => {
    const now = 1_000_000;
    const omp = { link: "live", requestRestart: true };
    const working = { column: "running", omp };
    const heardAt = now - STALL_AFTER_MS;
    expect(requestSilentSince(working, heardAt)).toBe(heardAt);
    expect(f5Offer(working, heardAt, now)).toBe("restart");
    expect(f5Offer(working, heardAt, now - 1)).toBeNull();
    // Not waiting on the provider, or a bridge that cannot restart a request: nothing to restart.
    expect(requestSilentSince({ ...working, live: { tool: { name: "bash" } } }, 0)).toBeUndefined();
    expect(requestSilentSince({ ...working, omp: { ...omp, retry: {} } }, 0)).toBeUndefined();
    expect(requestSilentSince({ ...working, omp: { link: "live" } }, 0)).toBeUndefined();
    // Idle: the host's flag decides; a ticket offers Resume now instead.
    const idle = (over: object) => f5Offer({ column: "review", ...over }, 0, now);
    expect(idle({ omp: { link: "live", retryable: true } })).toBe("resume");
    expect(idle({ omp: { link: "live", retryable: false } })).toBeNull();
    expect(idle({ omp: { link: "live" } })).toBeNull();
    expect(idle({ autoResume: {}, omp: { link: "live", retryable: true } })).toBeNull();
    expect(idle({ omp: { link: "notShared", retryable: true } })).toBeNull();
    expect(stallText(45_000)).toEqual({ text: "No data from the provider for 45s" });
    expect(isResumeKey({ ...keys, key: "F5", code: "F5" })).toBe(true);
    expect(isResumeKey({ ...keys, key: "F5", code: "F5", ctrlKey: true })).toBe(false);
    expect(isResumeKey({ ...keys, key: "r", code: "KeyR", altKey: true })).toBe(true);
    expect(isResumeKey({ ...keys, key: "r", code: "KeyR" })).toBe(false);
    expect(isResumeKey({ ...keys, key: "®", code: "KeyR", altKey: true })).toBe(true);
    expect(isResumeKey({ ...keys, key: "p", code: "KeyR", altKey: true })).toBe(false);
  });

  test("a stall by omp's trace: from what the provider sent, never from what the agent showed", () => {
    const now = 1_000_000;
    const request: RequestTrace = { provider: "anthropic", model: "claude-opus-5", startedAt: now - 80_000, frames: 0, pings: 0, chars: 0, restarting: false };
    const at = (over: Partial<RequestTrace>) => ({ column: "running", omp: { link: "live", requestRestart: true, request: { ...request, ...over } } });
    const answered = { at: now - 60_000, status: 200, transport: "http" as const };
    /** The agent itself last said something when the request went out. */
    const heardAt = now - 80_000;
    const offer = (a: F5Facts, t = now) => f5Offer(a, heardAt, t);
    const silentSince = (a: F5Facts) => requestSilentSince(a, heardAt);

    // The false alarm: the model thinks unseen, so the agent's last event is 80 s old while events come in.
    const thinking = at({ response: answered, firstFrameAt: now - 59_000, lastFrameAt: now - 2_000, frames: 67 });
    expect(silentSince(thinking)).toBe(now - 2_000);
    expect(offer(thinking)).toBeNull();
    // Without the trace (a bridge before 2.11.0) the same agent reads as stalled, as before.
    expect(offer({ ...thinking, omp: { link: "live", requestRestart: true } })).toBe("restart");

    // Really silent: from its newest event, else its answer, else when it was sent.
    const silent = at({ response: answered, firstFrameAt: now - 59_000, lastFrameAt: now - STALL_AFTER_MS, frames: 67 });
    expect(offer(silent)).toBe("restart");
    expect(offer(silent, now - 1)).toBeNull();
    expect(silentSince(at({ response: answered }))).toBe(now - 60_000);
    expect(silentSince(at({}))).toBe(now - 80_000);

    // A retry's wait is no silence: it counts from when the next attempt went out.
    const retry = { at: now - 70_000, delayMs: 40_000, attempt: 1, maxAttempts: 11, status: 429 };
    expect(offer(at({ retries: [retry] }))).toBe("restart");
    expect(offer(at({ retries: [{ ...retry, delayMs: 90_000 }] }))).toBeNull();
    // omp already restarts it; no request in flight (the host says so): nothing to restart.
    expect(silentSince(at({ restarting: true }))).toBeUndefined();
    expect(silentSince({ column: "running", omp: { link: "live" } })).toBeUndefined();

    // The strip warns later, once the connection gave no sign of life for as long as omp waits with its line: a ping is one.
    expect(stallsAt(at({ response: answered, firstFrameAt: now - 59_000, lastFrameAt: now - 50_000, frames: 67 }), heardAt)).toBe(now + 10_000);
    expect(stallsAt(at({ response: answered, firstFrameAt: now - 59_000, lastFrameAt: now - 50_000, frames: 67, pings: 9, lastPingAt: now - 3_000 }), heardAt)).toBe(now + 57_000);
    expect(stallsAt(at({ lineAfterMs: 20_000 }), heardAt)).toBe(now - 50_000);
    // omp can't see the stream (Amazon Bedrock): no alarm, however long; a menu still offers the restart.
    const unseen = at({ provider: "amazon-bedrock", untraced: true });
    expect(stallsAt(unseen, heardAt)).toBeUndefined();
    expect(offer(unseen)).toBe("restart");
    expect(offer(at({ provider: "amazon-bedrock", untraced: true, firstFrameAt: now - 9_000, lastFrameAt: now - 3_000 }))).toBeNull();

    // The strip names the provider, a missing answer, and the ping after which the connection went quiet.
    expect(stallText(45_000, silent.omp.request, now)).toEqual({ text: "No data from Claude for 45s", ping: undefined });
    expect(stallText(45_000, { ...silent.omp.request, lastPingAt: now - 3_000 }, now).ping).toBe("last ping 3s ago");
    expect(stallText(45_000, { ...silent.omp.request, lastPingAt: now - 50_000 }, now).ping).toBeUndefined();
    expect(stallText(80_000, at({}).omp.request, now).text).toBe("No answer from Claude for 1:20");
    expect(stallDetail(80_000, at({}).omp.request, now)[0]).toBe("omp sent the request 1:20 ago and Claude has not answered yet.");
    expect(stallDetail(60_000, at({ response: answered, lastPingAt: now - 3_000 }).omp.request, now).slice(0, 2)).toEqual([
      "Claude took the request (HTTP 200) and has sent nothing for 1:00.",
      "Its pings stopped too: the connection looks dead.",
    ]);
  });

  test("/retry in the composer is the native retry", () => {
    expect(findCommand("retry")?.modeFor("")).toBe("native");
  });

  test("model access: a refused model, the accounts left out, a move, and the user's pin with its offer", () => {
    const mythos = { provider: "anthropic", model: "claude-mythos-5-2" };
    // Waiting on a limit with an account that has no access left out of the count.
    const waiting = stripWords(ticket({ ...mythos, noAccess: ["team@example.test"] }), NOW, UTC);
    expect(waiting.detail).toContain("Not counted, no access to claude-mythos-5-2: team@example.test");
    // A refused model, moved to an account that serves it.
    const moved = ticket({ ...mythos, kind: kind("providerError"), refusedModel: true, noAccess: ["team@example.test"], movedTo: "dev@example.test", resumeAt: NOW + 60_000 });
    expect(stripWords(moved, NOW, UTC).text.startsWith("No model access · resumes")).toBe(true);
    expect(stripWords(moved, NOW, UTC).detail).toContain("Moved to dev@example.test: team@example.test has no access to claude-mythos-5-2");
    expect(badgeText(moved, NOW, UTC).startsWith("No access · ")).toBe(true);
    // The user's own pin refuses it: it waits, offering the account that serves it.
    const held = ticket({ ...mythos, status: "manual", kind: kind("providerError"), refusedModel: true, reason: "team@example.test (your pin) has no access to claude-mythos-5-2", userPin: "team@example.test", offer: { key: "anthropic|email:dev@example.test", label: "dev@example.test" } });
    expect(stripWords(held, NOW, UTC).text).toBe("Won't resume by itself — team@example.test (your pin) has no access to claude-mythos-5-2");
    expect(ticketActions(held)?.use).toEqual({ key: "anthropic|email:dev@example.test", label: "Use dev@example.test for this session", hint: expect.stringContaining("serves claude-mythos-5-2") });
    expect(ticketActions(ticket())?.use).toBeUndefined();
  });
});
