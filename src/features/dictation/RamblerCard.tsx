import { Sparkles, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RambleState } from "@/core";
import { rambleWho } from "@/core/ai";
import { Button, IconButton, Spinner, cn } from "@/design";
import { elapsedClock, tidyingStatus } from "./tidying";

const shell = "mb-2 rounded-lg bg-accent/10 text-xs font-semibold text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]";
/** On the sunset ask card: translucent dark panel, light text (the accent would vanish on that pink). */
const sunShell = "mb-2 rounded-lg bg-black/20 text-xs font-semibold text-on-sun shadow-[inset_0_0_0_1px_rgb(255_255_255/0.22)] [&_.kicker]:text-on-sun [&_button]:text-on-sun [&_svg]:text-on-sun";

export interface RamblerCardProps {
  state: RambleState;
  /** Recognised words that may still change. */
  interim: string;
  listening: boolean;
  /** The role asked to tidy (Settings → Dictation), named until the host says what runs. */
  role: string;
  /** What shows before the first word. */
  say?: string;
  /** While tidying: stop waiting and put the words in the box as dictated. */
  onUseRaw(): void;
  /** While tidying: stop, and put nothing in the box. */
  onCancel(): void;
  mobile: boolean;
  /** `sun`: on the ask card's sunset background. */
  tone?: "sun";
}

/** The current time every second while `on`. */
function useTicking(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/**
 * Above the box while dictating with Rambler: the transcript as it is recognised, what is being heard right now in
 * italics (nothing is sent while the person speaks); after the stop, while the one rewrite runs as long as the model
 * works on it: who tidies (role, model, thinking level), what it is doing and for how long, with "Use as dictated" and
 * "Cancel". A transcript too long to tidy says it stays as dictated.
 */
export function RamblerCard({ state, interim, listening, role, say = "Say what you want done…", onUseRaw, onCancel, mobile, tone }: RamblerCardProps) {
  const heard = interim.trim();
  const sun = tone === "sun";
  const now = useTicking(state.thinking);
  // The newest words stay in view as they come, unless the person scrolled up to read.
  const words = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = words.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [state.raw, heard]);
  return (
    <div className={cn(sun ? sunShell : shell, "px-3 py-2", mobile && "text-[13px]")} role="status" aria-live="polite" aria-label="Rambler">
      <div className="flex items-center gap-2">
        <Sparkles className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
        <span className="kicker">Rambler</span>
        <span className={cn("ml-auto flex min-w-0 items-center gap-1.5 text-2xs font-bold", sun ? "text-on-sun/85" : "text-mute")}>
          {state.error ? (
            <span className={sun ? "text-on-sun" : "text-warn"}>{state.error}</span>
          ) : state.thinking ? (
            <>
              <Spinner size={12} className={sun ? "[&_path]:stroke-current" : undefined} />
              <span className="truncate" data-testid="rambler-tidying">
                {tidyingStatus(state.progress, role)}
              </span>
              {state.since !== null && <span className="shrink-0 tabular-nums">· {elapsedClock(now - state.since)}</span>}
            </>
          ) : listening ? (
            <>
              <span className={cn("tf-loop size-1.5 shrink-0 animate-breathe rounded-full [--tf-breath:1.1s]", sun ? "bg-white" : "bg-accent-hi")} aria-hidden />
              <span className="truncate">Listening · tidies when you stop</span>
            </>
          ) : null}
        </span>
      </div>
      <div
        ref={words}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        }}
        className={cn(
          "mt-1.5 overflow-y-auto whitespace-pre-wrap break-words text-[13.5px] leading-snug font-medium",
          sun ? "text-on-sun" : "text-ink",
          mobile ? "max-h-28" : "max-h-40",
          state.thinking && (sun ? "opacity-80" : "text-mute"),
        )}
        data-testid="rambler-live"
      >
        {state.raw || (!heard && <span className={sun ? "opacity-80" : "text-mute"}>{say}</span>)}
        {heard && <span className={cn("italic", sun ? "text-on-sun/75" : "text-mute-2")}>{`${state.raw ? " " : ""}${heard}`}</span>}
      </div>
      {state.thinking && (
        <div className="mt-1 flex items-center justify-end gap-0.5">
          <Button size="sm" variant="ghost" onClick={onUseRaw}>
            Use as dictated
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}

export interface RamblerResultProps {
  /** The model's rewrite was used (else the raw words stay after a failure). */
  cleaned: boolean;
  /** The raw transcript is in the box now. */
  usingRaw: boolean;
  /** There is another version to switch to. */
  canSwap: boolean;
  error: string | null;
  /** The role that tidied it, and its model when the host said. */
  role: string;
  model?: string;
  onSwap(): void;
  onUndo(): void;
  onDismiss(): void;
  mobile: boolean;
  tone?: "sun";
}

export interface RamblerDroppedProps {
  /** Put the words in the box as dictated after all. */
  onUseRaw(): void;
  onDismiss(): void;
  mobile: boolean;
  tone?: "sun";
}

/** After Cancel while tidying: nothing went into the box; the words can still go in as dictated. */
export function RamblerDropped({ onUseRaw, onDismiss, mobile, tone }: RamblerDroppedProps) {
  return (
    <div className={cn(tone === "sun" ? sunShell : shell, "flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5", mobile && "text-[13px]")} role="status" aria-label="Rambler">
      <Sparkles className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
      <span className="min-w-0 flex-1 basis-40">Cancelled: nothing added</span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <Button size="sm" variant="ghost" onClick={onUseRaw}>
          Use as dictated
        </Button>
        <IconButton label="Hide" size="sm" onClick={onDismiss}>
          <X />
        </IconButton>
      </span>
    </div>
  );
}

/** After the fill: what went into the box, "Use raw transcript" (and back), Undo. */
export function RamblerResult({ cleaned, usingRaw, canSwap, error, role, model, onSwap, onUndo, onDismiss, mobile, tone }: RamblerResultProps) {
  return (
    <div className={cn(tone === "sun" ? sunShell : shell, "flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5", mobile && "text-[13px]")} role="status" aria-label="Rambler">
      <Sparkles className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
      <span className="min-w-0 flex-1 basis-40">
        {cleaned ? (usingRaw ? "Raw transcript in the box" : model ? <>Tidied by {rambleWho(role, model)}</> : <>Tidied by the {role} model</>) : <>Kept as dictated{error ? <span className={cn("font-medium", tone === "sun" ? "text-on-sun/85" : "text-mute")}> · {error}</span> : null}</>}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        {canSwap && (
          <Button size="sm" variant="ghost" onClick={onSwap}>
            {usingRaw ? "Use tidied text" : "Use raw transcript"}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onUndo}>
          Undo
        </Button>
        <IconButton label="Hide" size="sm" onClick={onDismiss}>
          <X />
        </IconButton>
      </span>
    </div>
  );
}
