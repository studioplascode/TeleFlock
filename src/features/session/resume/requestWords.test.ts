import { describe, expect, test } from "bun:test";
import type { RequestTrace, TranscriptItem } from "@/core/gen";
import { replyShows, requestDetails, requestLine, requestPhase } from "./requestWords";

const NOW = 1_798_143_300_000;
const S = 1000;
/** Sent `ran` ago, nothing back yet. */
const sent = (ran: number, over: Partial<RequestTrace> = {}): RequestTrace => ({
  provider: "anthropic", model: "claude-opus-5", host: "api.anthropic.com", startedAt: NOW - ran, frames: 0, pings: 0, chars: 0, restarting: false, ...over,
});
const answer = (ago: number) => ({ at: NOW - ago, status: 200, transport: "http" as const, requestId: "req_011C" });
/** Answered and streaming; its last event `quiet` ago. */
const streaming = (ran: number, quiet: number, over: Partial<RequestTrace> = {}) =>
  sent(ran, { response: answer(ran - 1200), firstFrameAt: NOW - ran + 1500, lastFrameAt: NOW - quiet, lastEvent: "content_block_delta", frames: 67, pings: 1, chars: 14_010, ...over });
const refused = { at: NOW - 4 * S, delayMs: 15_400, attempt: 2, maxAttempts: 11, status: 429, reason: '429 {"type":"error","error":{"type":"rate_limit_error","message":"Slow down, \\"lab\\""}}' };

describe("requestPhase (omp's)", () => {
  test("a restart first, then a retry's wait, then what the current attempt received", () => {
    expect(requestPhase(streaming(90 * S, 0, { restarting: true, retries: [refused] }), NOW)).toEqual({ kind: "restarting" });
    expect(requestPhase(sent(90 * S, { retries: [refused] }), NOW)).toEqual({ kind: "retrying", retry: refused, leftMs: 11_400 });
    // The wait is over: the next attempt counts from its end.
    expect(requestPhase(sent(90 * S, { retries: [refused] }), NOW + 12 * S)).toEqual({ kind: "sent", sinceMs: 600, attempt: 2 });
    expect(requestPhase(sent(5 * S), NOW)).toEqual({ kind: "sent", sinceMs: 5 * S, attempt: 1 });
    expect(requestPhase(sent(5 * S, { response: answer(3 * S) }), NOW)).toEqual({ kind: "answered", sinceMs: 3 * S });
  });

  test("receiving for 20 s after an event, then silent; a ping counts only since the last event", () => {
    expect(requestPhase(streaming(90 * S, 20 * S - 1), NOW)).toEqual({ kind: "receiving" });
    expect(requestPhase(streaming(90 * S, 20 * S), NOW)).toEqual({ kind: "silent", sinceMs: 20 * S, pingAgoMs: undefined });
    expect(requestPhase(streaming(90 * S, 45 * S, { lastPingAt: NOW - 3 * S }), NOW)).toEqual({ kind: "silent", sinceMs: 45 * S, pingAgoMs: 3 * S });
    expect(requestPhase(streaming(90 * S, 45 * S, { lastPingAt: NOW - 50 * S }), NOW)).toMatchObject({ pingAgoMs: undefined });
    // A device clock behind the host's: an event from the future is an event.
    expect(requestPhase(streaming(90 * S, -5 * S), NOW)).toEqual({ kind: "receiving" });
  });
});

describe("requestLine", () => {
  const text = (r: RequestTrace) => requestLine(r, NOW, false);

  test("each phase in words, amber where omp warns", () => {
    expect(text(sent(72 * S))).toEqual({ text: "Waiting for a response · 1:12", warn: false });
    expect(text(sent(90 * S, { retries: [{ ...refused, at: NOW - 40 * S, delayMs: 10 * S }] }))).toEqual({ text: "Attempt 2 · waiting for a response · 30s", warn: false });
    expect(text(sent(72 * S, { response: answer(12 * S) }))).toEqual({ text: "Connected · waiting for the first event · 12s", warn: false });
    expect(text(streaming(79 * S, S))).toEqual({ text: "Receiving the reply · 67 events", warn: false });
    expect(text(streaming(79 * S, S, { frames: 1 }))?.text).toBe("Receiving the reply · 1 event");
    expect(text(streaming(79 * S, 25 * S))).toEqual({ text: "No data for 25s", warn: false });
    expect(text(streaming(90 * S, 45 * S, { lastPingAt: NOW - 3 * S }))).toEqual({ text: "No data for 45s · last ping 3s ago", warn: true });
    expect(text(sent(90 * S, { retries: [refused] }))).toEqual({ text: "Rate limit (429) · retry 2 of 10 in 12s", warn: true });
    expect(text(sent(90 * S, { retries: [{ ...refused, status: 529 }] }))?.text).toBe("Overloaded (529) · retry 2 of 10 in 12s");
    expect(text(sent(90 * S, { retries: [{ ...refused, status: 500 }] }))?.text).toBe("Provider error (500) · retry 2 of 10 in 12s");
    // A dropped connection, on a provider that sets no limit to its attempts.
    expect(text(sent(90 * S, { retries: [{ ...refused, status: undefined, maxAttempts: undefined }] }))?.text).toBe("Connection failed · retry 2 in 12s");
    expect(text(streaming(90 * S, 45 * S, { restarting: true }))).toEqual({ text: "Restarting the request…", warn: true });
  });

  test("shows once the request ran for omp's delay: its setting, else a minute", () => {
    expect(requestLine(sent(60 * S - 1), NOW, false)).toBeNull();
    expect(requestLine(sent(60 * S), NOW, false)).not.toBeNull();
    expect(requestLine(sent(20 * S, { lineAfterMs: 20 * S }), NOW, false)).not.toBeNull();
    expect(requestLine(sent(119 * S, { lineAfterMs: 120 * S }), NOW, false)).toBeNull();
  });

  test("a reply with something to show keeps it only while nothing arrives", () => {
    const shows = (r: RequestTrace) => requestLine(r, NOW, true) !== null;
    expect(shows(streaming(300 * S, S))).toBe(false);
    expect(shows(streaming(300 * S, 60 * S - 1))).toBe(false);
    expect(shows(streaming(300 * S, 60 * S))).toBe(true);
    expect(shows(streaming(300 * S, 25 * S, { lineAfterMs: 20 * S }))).toBe(true);
    expect(shows(streaming(300 * S, S, { restarting: true }))).toBe(true);
    expect(shows(sent(300 * S, { retries: [refused] }))).toBe(true);
    expect(shows(sent(300 * S))).toBe(true);
  });

  test("a stream omp can't see (Amazon Bedrock) is never told as waiting: only its retries and a restart are known", () => {
    const unseen = (over: Partial<RequestTrace> = {}) => requestLine(sent(160 * S, { provider: "amazon-bedrock", untraced: true, ...over }), NOW, false);
    expect(unseen()).toBeNull();
    expect(unseen({ firstFrameAt: NOW - 130 * S, lastFrameAt: NOW - 90 * S })).toBeNull();
    expect(unseen({ retries: [refused] })?.text).toBe("Rate limit (429) · retry 2 of 10 in 12s");
    expect(unseen({ restarting: true })?.text).toBe("Restarting the request…");
  });
});

describe("requestDetails", () => {
  test("where it went, its timeline, what came, every retry in the provider's words, its id", () => {
    expect(requestDetails(streaming(79 * S, 2 * S, { eventsPerSec: 0.8 }), NOW)).toEqual([
      "Claude · claude-opus-5 · api.anthropic.com",
      "Sent 1:19 ago · answered after 1.2s (HTTP 200)",
      "First event after 0.3s · last one 2s ago (content_block_delta)",
      "67 events (0.8 a second) · 14.01K characters · 1 ping",
      "Request req_011C",
    ]);
    expect(requestDetails(sent(40 * S, { response: { ...answer(39 * S), status: 101, transport: "websocket" } }), NOW)[1]).toBe("Sent 40s ago · answered after 1.0s (WebSocket)");
    const dropped = { at: NOW - 30 * S, delayMs: 996, attempt: 1, maxAttempts: 11, reason: "The socket connection was closed unexpectedly" };
    const r = sent(40 * S, { host: undefined, retries: [dropped, refused] });
    expect(requestDetails(r, NOW)).toEqual([
      "Claude · claude-opus-5",
      "Sent 40s ago · attempt 2 failed",
      "Attempt 1: Connection failed · The socket connection was closed unexpectedly · next attempt after 1.0s",
      'Attempt 2: Rate limit (429) · Slow down, "lab" · next attempt after 15s',
    ]);
    expect(requestDetails(r, NOW + 20 * S)[1]).toBe("Sent 1:00 ago · attempt 3 · no answer yet");
  });

  test("an attempt's error: its kind, and the provider's words where they say more", () => {
    const failed = (status: number, reason: string) => requestDetails(sent(40 * S, { retries: [{ ...refused, attempt: 1, status, reason }] }), NOW).at(-1);
    expect(failed(529, '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')).toBe("Attempt 1: Overloaded (529) · next attempt after 15s");
    // omp cuts the error's line, so its JSON may not end.
    expect(failed(429, '429 {"type":"error","error":{"message":"This request would exceed your organ')).toBe("Attempt 1: Rate limit (429) · This request would exceed your organ · next attempt after 15s");
    expect(failed(429, "429 status code (no body)")).toBe("Attempt 1: Rate limit (429) · status code (no body) · next attempt after 15s");
  });
});

describe("replyShows", () => {
  const user: TranscriptItem = { kind: "user", id: "u", at: 100, text: "go", images: [], steering: false, synthetic: false };
  const said = (at: number, text: string): TranscriptItem => ({ kind: "assistant", id: `a${at}`, at, text, streaming: true });
  const thought = (at: number, text: string): TranscriptItem => ({ kind: "thinking", id: `t${at}`, at, text, streaming: true, redacted: false });
  const call = (at: number, userRun?: true): TranscriptItem =>
    ({ kind: "tool", id: `c${at}`, at, callId: "c", tool: "bash", title: "ls", args: {}, status: "pending", truncated: false, ...(userRun ? { userRun: { excluded: false } } : {}) }) as TranscriptItem;
  const notice: TranscriptItem = { kind: "notice", id: "n", at: 260, level: "info", text: "x" };
  const shows = (...items: TranscriptItem[]) => replyShows(items.length, (i) => items[i], 200);

  test("text, thinking or a tool call of this reply, whatever else came in since; not the reply before it", () => {
    expect(shows(user, said(210, "Hello"))).toBe(true);
    expect(shows(user, thought(210, "Hmm"), notice)).toBe(true);
    expect(shows(user, call(210))).toBe(true);
    expect(shows(user, said(210, " "), thought(210, ""))).toBe(false);
    expect(shows(user, said(150, "Reading it."), call(150))).toBe(false);
    expect(shows(user, call(230, true))).toBe(false);
    expect(shows()).toBe(false);
  });
});
