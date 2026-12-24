import type { ReactNode } from "react";
import { cn, Popover, PopoverContent, PopoverTrigger, Tooltip, useFinePointer } from "@/design";

/** A line with more behind it: a tooltip on hover or focus, a popover on tap (touch never opens tooltips). `className` styles the line. */
export function Hint({ content, className, children }: { content: ReactNode; className?: string; children: ReactNode }) {
  const trigger = cn("focus-ring min-w-0 rounded-xs text-left", className);
  if (useFinePointer()) {
    return (
      <Tooltip content={content} align="start" className="max-w-96">
        <span tabIndex={0} className={trigger}>
          {children}
        </span>
      </Tooltip>
    );
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={trigger}>
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-auto min-w-0 max-w-[calc(100vw-1.5rem)] text-xs font-semibold text-ink">
        {content}
      </PopoverContent>
    </Popover>
  );
}

/** Its content as lines. */
export function HintLines({ lines }: { lines: string[] }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5 tabular [overflow-wrap:anywhere]">
      {lines.map((line, i) => (
        <span key={i}>{line}</span>
      ))}
    </span>
  );
}
