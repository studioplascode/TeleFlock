import { useRef } from "react";
import { cn } from "../lib/cn";
import { readableText, useStepFit } from "../lib/hooks";

/**
 * Secondary text in the room a line has left (a branch after a name): it truncates, and where less than four characters of
 * it would show (a stub, "f" of feat/pricing) it goes, its room kept.
 */
export function SpareText({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const gone = useStepFit(ref, 1, readableText(4), text) === 1;
  return (
    <span ref={ref} className={cn("min-w-0 truncate", className, gone && "invisible")}>
      {text}
    </span>
  );
}
