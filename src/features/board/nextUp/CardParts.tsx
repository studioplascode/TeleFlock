import type { ButtonHTMLAttributes, ReactNode, RefObject } from "react";
import { useState } from "react";
import { cn, CutName, type FitMeasure, Spinner, Tooltip, useStepFit } from "@/design";
import { type Phrase, textOf } from "./hours";

/* What both sides of the card are made of. */

/** Two board columns, one, or a phone's row. */
export type CardSize = "wide" | "narrow" | "phone";

/** The card's display line: the fact, the lead of the next two hours. */
export const HEADLINE = "font-display text-[14.5px] leading-[1.3] font-bold tracking-[-0.012em] wrap-break-word text-ink";

const TONE = {
  /** Sets an agent going, as Continue on its card. */
  go: "bg-accent font-extrabold text-on-accent shadow-glow-accent hover:bg-accent-hi",
  /** Looks at its work or finishes it, as Review on its card. */
  look: "st-bg font-extrabold hover:brightness-110",
  plain: "bg-tile-4 font-bold text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5",
  quiet: "px-1.5 font-bold text-mute hover:bg-ink/6 hover:text-ink",
};

interface CardButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone: keyof typeof TONE;
  phone?: boolean;
  hint?: string;
  icon?: ReactNode;
  busy?: boolean;
}

/** A button of the card, as tall as those of the agents' cards. */
export function CardButton({ tone, phone = false, hint, icon, busy = false, children, className, ...rest }: CardButtonProps) {
  return (
    <Tooltip content={hint}>
      <button
        type="button"
        data-status={tone === "look" ? "review" : undefined}
        aria-busy={busy || undefined}
        className={cn("inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-sm px-2.5 text-2xs pressable focus-ring disabled:opacity-50 [&_svg]:size-3 [&_svg]:shrink-0", phone ? "min-h-9 px-3" : "h-7", TONE[tone], className)}
        {...rest}
      >
        {busy ? <Spinner size={12} className="[&_path]:stroke-current" /> : icon}
        <span className="truncate">{children}</span>
      </button>
    </Tooltip>
  );
}

/**
 * On a line that gives way, a long name keeps room for both its ends, a short one stays whole. It gives way so much more
 * than the words after it that they lose nothing, not a fraction of a pixel (which would cut them), before it has.
 */
export function nameRoom(name: string): string {
  return name.length > 16 ? "min-w-[13ch] shrink-[9999]" : "shrink-0";
}

/** A phrase on one line: a long name in it gives way first, in its middle, then the words after it; `whole`: those never do. */
export function Words({ whole = false, ...phrase }: Phrase & { whole?: boolean }) {
  const { before, name, after } = phrase;
  return (
    <span className="flex max-w-full min-w-0 overflow-hidden whitespace-pre" title={textOf(phrase)}>
      {before && <span className="shrink-0">{before}</span>}
      {name && <CutName name={name} title={undefined} className={whole ? undefined : nameRoom(name)} />}
      <span className={whole ? "shrink-0" : "min-w-0 shrink overflow-hidden text-ellipsis"}>{after}</span>
    </span>
  );
}

/**
 * The step a column in a tile takes back to fit its height (`useStepFit`). How high its text is depends on the width, so
 * at another one it fits afresh. A column that grows with its content never steps back.
 */
export function useHeightFit(ref: RefObject<HTMLElement | null>, last: number, content: string): number {
  const [width, setWidth] = useState(0);
  const height: FitMeasure = (el) => {
    setWidth(el.clientWidth);
    return { room: el.clientHeight, need: el.scrollHeight };
  };
  return useStepFit(ref, last, height, `${content} ${width}`);
}
