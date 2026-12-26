import type { ModelRef, RequestTrace } from "@/core/gen";

/*
 * The provider request a demo agent has in flight (`OmpInfo.request`), as TeleFlock's bridge reports omp's trace of it:
 * phases at once, moving counts at most about once a second. Thinking and text stream into it; a silent stretch (the
 * script's `wait`) follows a plan, so each of the request's states can be seen.
 */

/** What a silent stretch's request does: the reply streams unseen (hidden thinking), stops arriving, or is refused again and again. */
export type RequestPlan = "hidden" | "stalls" | "refused";

const S = 1000;
/** The provider answers this long after a request went out; its first event follows. */
const ANSWER_MS = 1.1 * S;
const FIRST_MS = 1.9 * S;
/** Hidden thinking: an event this often, of so many characters. */
const EVENT_MS = 1.18 * S;
const EVENT_CHARS = 209;
/** A stalling request gets no event past this, and three more pings: then its connection is dead. */
const STALL_MS = 54 * S;
const PING_MS = 5 * S;
const LAST_PINGS = 3;
/** A refused try, from its start: the answer, the first event, the error, the next try. */
const TRY = { answer: 22 * S, first: 40 * S, refused: 48 * S, next: 60 * S };
const COUNTS_MS = 900;

const HOSTS: Record<string, string> = {
  anthropic: "api.anthropic.com",
  google: "generativelanguage.googleapis.com",
  openai: "api.openai.com",
  "openai-codex": "chatgpt.com",
};

/** Something that comes every `ms` from `from` on, by `now`: how often it came, and when it last did. */
function beats(from: number, ms: number, now: number): { n: number; last?: number } {
  if (now < from) return { n: 0 };
  const n = Math.floor((now - from) / ms) + 1;
  return { n, last: from + (n - 1) * ms };
}

function answered(at: number): NonNullable<RequestTrace["response"]> {
  return { at, status: 200, transport: "http", requestId: `req_demo_${at.toString(36)}` };
}

/** The current try's part of a trace: its answer and its events. */
function reply(answerAt: number, events: { n: number; last?: number }, firstAt: number, now: number): Partial<RequestTrace> {
  if (now < answerAt) return {};
  const span = events.last === undefined ? 0 : events.last - firstAt;
  return {
    response: answered(answerAt),
    ...(events.last !== undefined && { firstFrameAt: firstAt, lastFrameAt: events.last, lastEvent: "content_block_delta" }),
    ...(span > 0 && { eventsPerSec: Math.round((events.n / (span / S)) * 10) / 10 }),
  };
}

function planned(sent: RequestTrace, plan: RequestPlan, now: number): RequestTrace {
  const { startedAt } = sent;
  if (plan !== "refused") {
    const firstAt = startedAt + FIRST_MS;
    const events = beats(firstAt, EVENT_MS, plan === "stalls" ? Math.min(now, startedAt + STALL_MS) : now);
    // One ping with the first event, then only while nothing else comes.
    const pings = plan === "stalls" ? beats(startedAt + STALL_MS + PING_MS, PING_MS, Math.min(now, startedAt + STALL_MS + LAST_PINGS * PING_MS)) : { n: 0 };
    return {
      ...sent,
      ...reply(startedAt + ANSWER_MS, events, firstAt, now),
      frames: events.n,
      chars: events.n * EVENT_CHARS,
      pings: events.n > 0 ? pings.n + 1 : 0,
      lastPingAt: events.n > 0 ? (pings.last ?? firstAt) : undefined,
    };
  }
  const over = Math.floor((now - startedAt) / TRY.next);
  const tryAt = startedAt + over * TRY.next;
  const refusals = now - tryAt >= TRY.refused ? over + 1 : over;
  const perTry = beats(TRY.first, EVENT_MS, TRY.refused - 1).n;
  const events = refusals > over ? { n: perTry } : beats(tryAt + TRY.first, EVENT_MS, now);
  const frames = over * perTry + events.n;
  return {
    ...sent,
    ...(refusals === over && reply(tryAt + TRY.answer, events, tryAt + TRY.first, now)),
    ...(refusals > 0 && {
      retries: Array.from({ length: refusals }, (_, i) => ({
        at: startedAt + i * TRY.next + TRY.refused,
        delayMs: TRY.next - TRY.refused,
        attempt: i + 1,
        maxAttempts: 11,
        status: 529,
        reason: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      })),
    }),
    frames,
    chars: frames * EVENT_CHARS,
  };
}

/** What the app shows at once when it changes: a refusal, the answer, the first event, a restart. */
function phase(r: RequestTrace): string {
  return `${r.retries?.length ?? 0} ${r.response?.at} ${r.firstFrameAt} ${r.restarting}`;
}

export class DemoRequest {
  private trace: RequestTrace;
  private told: RequestTrace;
  private toldAt = 0;

  constructor(
    model: ModelRef | undefined,
    startedAt: number,
    private plan?: RequestPlan,
  ) {
    const provider = model?.provider ?? "anthropic";
    this.trace = { provider, model: model?.id ?? "", host: HOSTS[provider], startedAt, frames: 0, pings: 0, chars: 0, restarting: false };
    this.told = this.trace;
  }

  /** An event of the reply, of `chars` characters. */
  received(now: number, chars: number): void {
    const r = this.trace;
    this.trace = { ...r, response: r.response ?? answered(now), firstFrameAt: r.firstFrameAt ?? now, lastFrameAt: now, lastEvent: "content_block_delta", frames: r.frames + 1, chars: r.chars + chars };
  }

  get restarting(): boolean {
    return this.trace.restarting;
  }

  /** omp's F5: this request is being ended, and stays as it was meanwhile. */
  restart(now: number): void {
    this.trace = { ...(this.plan ? planned(this.trace, this.plan, now) : this.trace), restarting: true };
    this.plan = undefined;
  }

  /** The trace as the host has it: the same object until there is something new to tell. */
  at(now: number): RequestTrace {
    const r = this.plan ? planned(this.trace, this.plan, now) : this.trace;
    const moved = r.frames !== this.told.frames || r.pings !== this.told.pings;
    if (phase(r) !== phase(this.told) || (moved && now - this.toldAt >= COUNTS_MS)) {
      this.told = r;
      this.toldAt = now;
    }
    return this.told;
  }
}
