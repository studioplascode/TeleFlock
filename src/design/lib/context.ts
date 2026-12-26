const whole = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0 });
const tenth = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** A token count the way omp prints a window: "272K", "9.6K", "1M"; never "376.24K". */
export function formatTokens(n: number): string {
  return (n < 10_000 ? tenth : whole).format(n);
}

/**
 * The one rule behind every context meter (board card, peek, session composer and inspector, X-ray,
 * subagent rows, palette hints).
 *
 * TeleFlock mirrors omp's numbers: `tokens` in the context and the `window` omp lists for the model.
 * omp's window can be smaller than what the provider really takes (gpt-6-luna is listed at 272K and a
 * request has carried 376K), so `tokens` may exceed `window`. omp's own terminal then shows >100 %.
 * A share above 100 % is meaningless, and a "full" bar would be a false alarm: past the window no
 * percentage is shown, only the token count and a plain-words note. omp exposes no better window
 * (`maxTokens` is the output limit), so none is guessed.
 */
export interface ContextLike {
  tokens: number;
  /** The window omp lists for the model; 0 when omp does not know it. */
  window: number;
  /** omp's share, 0..100 while the tokens fit. */
  pct: number;
}

/** What a meter may show of a context reading. */
export type ContextReading =
  | { kind: "within"; tokens: number; window: number; /** 0..100. */ pct: number }
  /** More tokens than omp's window for the model: the window omp knows is too small. */
  | { kind: "over"; tokens: number; window: number }
  /** omp does not know the model's window. */
  | { kind: "noWindow"; tokens: number };

/** Context share at which a meter turns warning-coloured (the board's and subagent rows'). */
export const CONTEXT_HOT_PCT = 80;

export function readContext(ctx: ContextLike): ContextReading {
  if (!(ctx.window > 0)) return { kind: "noWindow", tokens: ctx.tokens };
  if (ctx.tokens > ctx.window || ctx.pct > 100) return { kind: "over", tokens: ctx.tokens, window: ctx.window };
  const pct = Number.isFinite(ctx.pct) ? Math.max(0, ctx.pct) : 0;
  return { kind: "within", tokens: ctx.tokens, window: ctx.window, pct };
}

/** The share to draw and judge (bar fill, hot/warn levels): `undefined` unless the tokens fit omp's window. */
export function contextPct(ctx: ContextLike): number | undefined {
  const r = readContext(ctx);
  return r.kind === "within" ? r.pct : undefined;
}

/** omp prints context with one decimal (`2.4%/272K`); `precise` keeps that below 10 % so tiny values are not all "0%". */
export function formatContextPct(pct: number, precise = false): string {
  return precise && pct < 10 ? `${(Math.round(pct * 10) / 10).toString()}%` : `${Math.round(pct)}%`;
}

/** "41%", or "376K" (the token count) when there is no share to show. */
export function contextLabel(ctx: ContextLike, precise = false): string {
  const r = readContext(ctx);
  return r.kind === "within" ? formatContextPct(r.pct, precise) : formatTokens(r.tokens);
}

/**
 * Plain-words explanation for a meter's tooltip. `whose`: whose window it is ("this session's",
 * "this subagent's own"); `model`: the model's name, when known.
 */
export function contextHint(ctx: ContextLike, opts: { whose?: string; model?: string; precise?: boolean } = {}): string {
  const { whose = "this session's", model, precise } = opts;
  const r = readContext(ctx);
  switch (r.kind) {
    case "within":
      return `Context ${formatContextPct(r.pct, precise)} full: ${formatTokens(r.tokens)} of ${formatTokens(r.window)} tokens in ${whose} context window.`;
    case "over":
      return `${formatTokens(r.tokens)} tokens in context. omp lists ${model ? `${model}'s` : "this model's"} window as ${formatTokens(r.window)}, but the model is using more, so the window omp knows is too small; no percentage shown.`;
    case "noWindow":
      return `${formatTokens(r.tokens)} tokens in ${whose} context (omp does not know its window size).`;
  }
}
