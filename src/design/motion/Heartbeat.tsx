import { useEffect, useRef } from "react";
import { onFrame, useNow } from "../lib/clock";
import { cn } from "../lib/cn";
import { formatAge } from "../lib/format";
import { useInView, useMinWidth } from "../lib/hooks";
import { useWindowActive } from "../lib/windowActive";
import { STATUS, type Status } from "../tokens";
import { resolveColor, useThemeVersion } from "../theme/apply";
import { withAlpha } from "../theme/color";
import { useMotionLevel } from "./MotionProvider";

export interface HeartbeatProps {
  /** Monotonic event counter: every increment draws one ECG spike. */
  beat: number;
  /** Time of the last event (ms epoch) for the age label. */
  lastEventAt?: number;
  status?: Status;
  /** Canvas height in px (default 28). Width fills the container. */
  height?: number;
  /** Show the "4s ago" label (default true). */
  showAge?: boolean;
  /** Words before the age, e.g. "last event" → "last event 4s ago" (default none). */
  agePrefix?: string;
  /** After this much silence the age label turns amber (default 45s). */
  staleAfterMs?: number;
  /** Silence after which the trace has fully decayed to flat (default 20s). */
  flatAfterMs?: number;
  className?: string;
}

/** One P-QRS-T complex, one value per sample (2px). */
const SPIKE = [
  0.03, 0.08, 0.11, 0.08, 0.03, 0, 0, -0.1, 0.5, 1, 0.42, -0.32, -0.12, 0, 0.02, 0.06, 0.11, 0.16, 0.17, 0.14, 0.09, 0.04, 0,
];
const PX_PER_SAMPLE = 2;
const SAMPLE_MS = 34; // ~59px/s scroll
/** A trace that doesn't scroll (Calm, Reduced, inactive, off screen) flatlines this long after its last beat. */
const STILL_FLAT_MS = 5000;
/** Narrower than this a trace is unreadable (e.g. squeezed on a narrow board card): no canvas at all. */
const MIN_TRACE_PX = 40;

interface Trace {
  samples: Float32Array;
  head: number;
  pending: number[];
  acc: number;
  lastBeatAt: number;
  seed: number;
}

function noise(t: Trace): number {
  t.seed = (t.seed * 1664525 + 1013904223) >>> 0;
  return (t.seed / 4294967296 - 0.5) * 2;
}

function pushSample(t: Trace, now: number, flatAfterMs: number) {
  const energy = Math.exp((-(now - t.lastBeatAt) / flatAfterMs) * 4);
  const spike = t.pending.length ? (t.pending.shift() ?? 0) : 0;
  const v = spike + noise(t) * 0.035 * energy + Math.sin(now / 420) * 0.02 * energy;
  t.samples[t.head] = v;
  t.head = (t.head + 1) % t.samples.length;
}

function addSpike(t: Trace, amp: number) {
  // Cap the backlog (e.g. beats that arrived while the tab was hidden and rAF was paused).
  if (t.pending.length > SPIKE.length * 2) return;
  // A beat that lands while the previous one is still drawing is damped, so bursts read as a
  // rapid rhythm instead of a solid bar.
  const scale = t.pending.length > SPIKE.length / 2 ? amp * 0.55 : amp;
  for (let i = 0; i < SPIKE.length; i++) {
    const s = (SPIKE[i] ?? 0) * scale;
    if (i < t.pending.length) t.pending[i] = Math.max(-0.45, Math.min(1.05, (t.pending[i] ?? 0) + s));
    else t.pending.push(s);
  }
}

/**
 * "Is it still running?" — an ECG trace that spikes on every agent event and decays to a flat line
 * when the agent goes quiet, plus the age of the last event. Rendered on a canvas. Lively scrolls
 * smoothly on the shared rAF clock and decays over `flatAfterMs`, stopping once flat. Calm and
 * Reduced, an unfocused/hidden window or an off-screen trace don't scroll: each beat steps the trace
 * once and it flatlines in one step a few seconds after the last beat, so a busy flock costs one
 * small redraw per beat instead of a frame loop. Narrower than MIN_TRACE_PX there is no canvas.
 */
export function Heartbeat({
  beat,
  lastEventAt,
  status = "running",
  height = 28,
  showAge = true,
  agePrefix,
  staleAfterMs = 45_000,
  flatAfterMs = 20_000,
  className,
}: HeartbeatProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const traceRef = useRef<Trace | null>(null);
  const wakeRef = useRef<() => void>(() => {});
  const prevBeatRef = useRef(beat);
  const inView = useInView(wrapRef);
  const wide = useMinWidth(wrapRef, MIN_TRACE_PX);
  const level = useMotionLevel();
  const active = useWindowActive();
  const still = level !== "full" || !active || !inView;
  const smooth = level === "full";
  const decayMs = smooth ? flatAfterMs : Math.min(flatAfterMs, STILL_FLAT_MS);
  // the trace's colours come from the theme (re-read when it changes)
  const themeVersion = useThemeVersion();

  // Size + draw loop.
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 0;
    let dpr = 1;
    let unsub: (() => void) | null = null;
    let flatTimer = 0;
    const css = getComputedStyle(wrap);
    // Resolved to rgba: a theme may write its status colours as oklch(), hsl() or names, which
    // `withAlpha` would leave opaque (the trace wouldn't fade in, the head glow would be a square).
    const c1 = resolveColor(css.getPropertyValue("--st-1").trim(), "#9b6cf7");
    const c2 = resolveColor(css.getPropertyValue("--st-2").trim(), c1);
    const solid = resolveColor(css.getPropertyValue("--st-solid").trim(), c1);
    const head = resolveColor(css.getPropertyValue("--color-ink").trim(), "#fff");

    const ensureTrace = (n: number) => {
      const prev = traceRef.current;
      if (prev && prev.samples.length === n) return prev;
      const samples = new Float32Array(n);
      if (prev) {
        // keep the most recent history when resizing
        const m = Math.min(n, prev.samples.length);
        for (let i = 0; i < m; i++) {
          samples[n - m + i] = prev.samples[(prev.head - m + i + prev.samples.length) % prev.samples.length] ?? 0;
        }
      }
      const t: Trace = prev
        ? { ...prev, samples, head: 0 }
        : { samples, head: 0, pending: [], acc: 0, lastBeatAt: -Infinity, seed: 0x9e3779b9 };
      traceRef.current = t;
      return t;
    };

    const draw = () => {
      const t = traceRef.current;
      if (!t || width === 0) return;
      const h = canvas.height;
      const w = canvas.width;
      ctx.clearRect(0, 0, w, h);
      const n = t.samples.length;
      const mid = h * 0.62;
      const amp = h * 0.5;
      const step = PX_PER_SAMPLE * dpr;
      const shift = smooth ? (t.acc / SAMPLE_MS) * step : 0;
      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, withAlpha(solid, 0));
      grad.addColorStop(0.35, withAlpha(c1, 0.53));
      grad.addColorStop(1, c2);

      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const v = t.samples[(t.head + i) % n] ?? 0;
        const x = i * step - shift;
        const y = mid - v * amp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      // glow pass
      ctx.strokeStyle = grad;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 4 * dpr;
      ctx.stroke();
      // core pass
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.5 * dpr;
      ctx.stroke();

      // head dot
      const last = t.samples[(t.head + n - 1) % n] ?? 0;
      const hx = (n - 1) * step - shift;
      const hy = mid - last * amp;
      const glow = ctx.createRadialGradient(hx, hy, 0, hx, hy, 7 * dpr);
      glow.addColorStop(0, withAlpha(c2, 0.8));
      glow.addColorStop(1, withAlpha(c2, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(hx - 8 * dpr, hy - 8 * dpr, 16 * dpr, 16 * dpr);
      ctx.fillStyle = head;
      ctx.beginPath();
      ctx.arc(hx, hy, 1.6 * dpr, 0, Math.PI * 2);
      ctx.fill();
    };

    const tick = (_t: number, dt: number) => {
      const t = traceRef.current;
      if (!t) return;
      const at = performance.now();
      t.acc += dt;
      while (t.acc >= SAMPLE_MS) {
        t.acc -= SAMPLE_MS;
        pushSample(t, at, decayMs);
      }
      draw();
      const flat = t.pending.length === 0 && at - t.lastBeatAt > decayMs && t.samples.every((v) => Math.abs(v) < 0.004);
      if (flat && unsub) {
        unsub();
        unsub = null;
      }
    };

    // A still trace can't scroll its spikes away: it flatlines in one step once the beats stop.
    const flatline = () => {
      const t = traceRef.current;
      if (!t || (t.pending.length === 0 && t.samples.every((v) => v === 0))) return;
      t.samples.fill(0);
      t.pending.length = 0;
      draw();
    };

    const wake = () => {
      if (!still) {
        if (!unsub) unsub = onFrame(tick);
        return;
      }
      draw();
      clearTimeout(flatTimer);
      const t = traceRef.current;
      if (t) flatTimer = window.setTimeout(flatline, Math.max(0, t.lastBeatAt + decayMs - performance.now()));
    };
    wakeRef.current = wake;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      // As laid out: a layout animation around it stretches what getBoundingClientRect reads.
      width = Math.max(1, wrap.offsetWidth);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ensureTrace(Math.ceil(width / PX_PER_SAMPLE) + 2);
      draw();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    wake();

    return () => {
      ro.disconnect();
      unsub?.();
      clearTimeout(flatTimer);
      wakeRef.current = () => {};
    };
  }, [still, smooth, decayMs, height, status, themeVersion, wide]);

  // Inject a spike per event.
  useEffect(() => {
    const prev = prevBeatRef.current;
    prevBeatRef.current = beat;
    if (beat === prev) return;
    const t = traceRef.current;
    if (!t) return;
    const spikes = Math.min(Math.max(beat - prev, 1), 3);
    for (let i = 0; i < spikes; i++) addSpike(t, 0.62 + ((t.seed >>> 8) % 38) / 100);
    t.lastBeatAt = performance.now();
    if (still) {
      // no scrolling: flush the spike straight into the trace
      while (t.pending.length) pushSample(t, t.lastBeatAt, decayMs);
    }
    wakeRef.current();
  }, [beat, still, decayMs]);

  return (
    <div data-status={status} className={cn("flex items-center gap-2 min-w-0", className)}>
      <div ref={wrapRef} className="relative min-w-0 flex-1" style={{ height }} aria-hidden>
        {wide && <canvas ref={canvasRef} className="absolute inset-0 block" />}
      </div>
      {showAge && lastEventAt !== undefined && <AgeLabel status={status} lastEventAt={lastEventAt} agePrefix={agePrefix} staleAfterMs={staleAfterMs} />}
    </div>
  );
}

/** "4s ago", amber once stale. Owns the 1 s clock so the canvas component doesn't re-render every second. */
function AgeLabel({ status, lastEventAt, agePrefix, staleAfterMs }: { status: Status; lastEventAt: number; agePrefix?: string; staleAfterMs: number }) {
  const age = useNow(1000) - lastEventAt;
  // staleness only means something for statuses that are supposed to be producing events
  const stale = STATUS[status].live && age > staleAfterMs;
  return (
    <span className={cn("shrink-0 font-mono text-2xs tabular transition-colors", stale ? "text-warn" : "text-mute")} title={stale ? "No events for a while" : "Last event"}>
      {agePrefix ? `${agePrefix} ${formatAge(age)}` : formatAge(age)}
    </span>
  );
}
