import type { RequestRetry, RequestTrace, TranscriptItem } from "@/core/gen";
import { formatCompact, formatElapsed, formatInt } from "@/design/lib/format";
import { providerName } from "@/features/accounts/providers";
import { answerText, attemptStartedAt, LINE_AFTER_MS, RETRY_KINDS, STALL_AFTER_MS } from "./words";

/*
 * omp's request line (`ui/transcript/messages/request-line.tsx`, omp ≥ 19.5): what a reply's provider request is doing
 * while the reply shows no progress, from omp's trace of it (`OmpInfo.request`). omp's phases, thresholds and rules for
 * when the line shows, in plainer words. `now` is this device's clock and the trace's times are the host's, as with
 * every other timer of an agent.
 */

/** Without an event for this long a request reads as silent, not receiving (omp's `SILENT_MS`). */
const SILENT_AFTER_MS = 20_000;

export type RequestPhase =
  | { kind: "restarting" }
  | { kind: "retrying"; retry: RequestRetry; leftMs: number }
  /** Sent, not answered yet. */
  | { kind: "sent"; sinceMs: number; attempt: number }
  /** Answered, nothing of the reply yet. */
  | { kind: "answered"; sinceMs: number }
  | { kind: "receiving" }
  /** `pingAgoMs`: the newest ping since the last event. */
  | { kind: "silent"; sinceMs: number; pingAgoMs?: number };

export function requestPhase(r: RequestTrace, now: number): RequestPhase {
  if (r.restarting) return { kind: "restarting" };
  const attemptAt = attemptStartedAt(r);
  const retry = r.retries?.at(-1);
  // `now` moves by the second: just refused, it can lie before the refusal.
  if (retry && now < attemptAt) return { kind: "retrying", retry, leftMs: Math.min(retry.delayMs, attemptAt - now) };
  if (r.lastFrameAt === undefined) {
    return r.response ? { kind: "answered", sinceMs: now - r.response.at } : { kind: "sent", sinceMs: now - attemptAt, attempt: (r.retries?.length ?? 0) + 1 };
  }
  const sinceMs = now - r.lastFrameAt;
  if (sinceMs < SILENT_AFTER_MS) return { kind: "receiving" };
  return { kind: "silent", sinceMs, pingAgoMs: r.lastPingAt !== undefined && r.lastPingAt > r.lastFrameAt ? now - r.lastPingAt : undefined };
}

/** "Rate limit (429)", "Overloaded (529)", "Provider error (500)", "Connection failed". */
function failure(retry: RequestRetry): string {
  if (retry.status === undefined) return "Connection failed";
  const kind = retry.status === 429 ? "rateLimit" : retry.status === 503 || retry.status === 529 ? "overloaded" : "other";
  return `${RETRY_KINDS[kind]} (${retry.status})`;
}

/** "retry 2 of 10"; the provider's attempts count the first one, which was no retry. */
function retryNumber(retry: RequestRetry): string {
  return retry.maxAttempts === undefined ? `retry ${retry.attempt}` : `retry ${retry.attempt} of ${retry.maxAttempts - 1}`;
}

function phaseText(r: RequestTrace, phase: RequestPhase): string {
  switch (phase.kind) {
    case "restarting":
      return "Restarting the request…";
    case "retrying":
      // Rounded up, like every countdown here: never "in 0s" before it is due.
      return `${failure(phase.retry)} · ${retryNumber(phase.retry)} in ${formatElapsed(Math.ceil(phase.leftMs / 1000) * 1000)}`;
    case "sent":
      return `${phase.attempt > 1 ? `Attempt ${phase.attempt} · waiting` : "Waiting"} for a response · ${formatElapsed(phase.sinceMs)}`;
    case "answered":
      return `Connected · waiting for the first event · ${formatElapsed(phase.sinceMs)}`;
    case "receiving":
      return `Receiving the reply · ${formatInt(r.frames)} ${r.frames === 1 ? "event" : "events"}`;
    case "silent":
      return `No data for ${formatElapsed(phase.sinceMs)}${phase.pingAgoMs === undefined ? "" : ` · last ping ${formatElapsed(phase.pingAgoMs)} ago`}`;
  }
}

/** `warn`: omp warns there too (a retry, a restart, silence from `STALL_AFTER_MS` on). */
export interface RequestLineWords {
  text: string;
  warn: boolean;
}

/**
 * The line, or null while omp shows none: it comes once the request ran for omp's delay (`lineAfterMs`), and a reply
 * that has something to show (`hasContent`) keeps it only while nothing arrives: retrying, restarting, waiting, or
 * silent for that delay. Of a stream omp can't see (`untraced`) only a retry and a restart are known: the rest would
 * read as "waiting for a response" with half the reply on the screen.
 */
export function requestLine(r: RequestTrace, now: number, hasContent: boolean): RequestLineWords | null {
  const delay = r.lineAfterMs ?? LINE_AFTER_MS;
  if (now - r.startedAt < delay) return null;
  const phase = requestPhase(r, now);
  if (r.untraced && phase.kind !== "restarting" && phase.kind !== "retrying") return null;
  if (hasContent && (phase.kind === "receiving" || (phase.kind === "silent" && phase.sinceMs < delay))) return null;
  return { text: phaseText(r, phase), warn: phase.kind === "restarting" || phase.kind === "retrying" || (phase.kind === "silent" && phase.sinceMs >= STALL_AFTER_MS) };
}

/** Whether the reply to the request sent at `startedAt` shows something in the transcript: text, thinking or a tool call. `row(i)` reads the i-th of `count` rows, oldest first. */
export function replyShows(count: number, row: (i: number) => TranscriptItem | undefined, startedAt: number): boolean {
  for (let i = count - 1; i >= 0; i--) {
    const it = row(i);
    // The rows before the request went out: what it answers.
    if (!it || it.at < startedAt) return false;
    if (it.kind === "tool" ? !it.userRun : (it.kind === "assistant" || it.kind === "thinking") && it.text.trim() !== "") return true;
  }
  return false;
}

/** "0.3s" while tenths say something, else as every timer: "12s", "1:04". */
const took = (ms: number) => (ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : formatElapsed(ms));

/**
 * Why an attempt failed: its kind, then the provider's own words where they say more: the message of a JSON error body
 * (omp cuts the line, so it may not parse), else the line without its status.
 */
function failureText(retry: RequestRetry): string {
  const kind = failure(retry);
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(retry.reason ?? "")?.[1]?.replace(/\\(["\\/])/g, "$1");
  const words = (message ?? retry.reason?.replace(/^\d{3}\b[\s:]*/, "") ?? "").trim();
  return words && !kind.toLowerCase().startsWith(words.toLowerCase()) ? `${kind} · ${words}` : kind;
}

/** What omp knows of the request, a line each (hover or tap): where it went, its timeline, what arrived, its retries, its id. */
export function requestDetails(r: RequestTrace, now: number): string[] {
  const attemptAt = attemptStartedAt(r);
  const retries = r.retries ?? [];
  const lines = [[providerName(r.provider), r.model, r.host].filter(Boolean).join(" · ")];
  const sent = `Sent ${formatElapsed(now - r.startedAt)} ago`;
  if (now < attemptAt) lines.push(`${sent} · attempt ${retries.length} failed`);
  else if (r.untraced) lines.push(`${sent}${retries.length > 0 ? ` · attempt ${retries.length + 1}` : ""} · omp can't see what arrives from this provider`);
  else lines.push(`${sent}${retries.length > 0 ? ` · attempt ${retries.length + 1}` : ""} · ${r.response ? `answered after ${took(r.response.at - attemptAt)} (${answerText(r.response)})` : "no answer yet"}`);
  if (r.firstFrameAt !== undefined && r.lastFrameAt !== undefined) {
    lines.push(`First event after ${took(r.firstFrameAt - (r.response?.at ?? attemptAt))} · last one ${formatElapsed(now - r.lastFrameAt)} ago${r.lastEvent ? ` (${r.lastEvent})` : ""}`);
  }
  if (r.frames > 0 || r.pings > 0) {
    const rate = r.eventsPerSec ? ` (${r.eventsPerSec} a second)` : "";
    lines.push(`${formatInt(r.frames)} ${r.frames === 1 ? "event" : "events"}${rate} · ${formatCompact(r.chars)} characters${r.pings > 0 ? ` · ${formatInt(r.pings)} ${r.pings === 1 ? "ping" : "pings"}` : ""}`);
  }
  for (const retry of retries) lines.push(`Attempt ${retry.attempt}: ${failureText(retry)} · next attempt after ${took(retry.delayMs)}`);
  if (r.response?.requestId) lines.push(`Request ${r.response.requestId}`);
  return lines;
}
