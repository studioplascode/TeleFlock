import type { ReactNode } from "react";
import { cn, Popover, PopoverContent, PopoverTrigger, Tooltip, useFinePointer } from "@/design";
import { GLOSSARY, type GlossaryId } from "./glossary";

/**
 * A term with a plain-language meaning: dotted underline, tooltip on hover/focus (desktop) or a
 * small popover on tap (touch, where tooltips never open). The visible text stays as written.
 * `row`: the term names its row (a checklist line, a section's title), which on touch is its target
 * (`touch-hit-row`: the row is positioned and holds no other control under it).
 */
export function Term({ id, children, className, row = false }: { id: GlossaryId; children?: ReactNode; className?: string; row?: boolean }) {
  const fine = useFinePointer();
  const entry = GLOSSARY[id];
  const text = children ?? entry.term;
  const trigger = cn("cursor-help underline decoration-ink/30 decoration-dotted underline-offset-[3px] focus-ring rounded-[3px]", className);
  if (fine) {
    return (
      <Tooltip content={<span className="font-medium">{entry.text}</span>}>
        <span tabIndex={0} className={trigger}>
          {text}
        </span>
      </Tooltip>
    );
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={cn(trigger, "text-left", row && "touch-hit-row")} onClick={(e) => e.stopPropagation()}>
          {text}
        </button>
      </PopoverTrigger>
      <PopoverContent className="max-w-72 text-xs leading-relaxed text-ink-2" side="top">
        <span className="mb-1 block font-bold text-ink">{entry.term}</span>
        {entry.text}
      </PopoverContent>
    </Popover>
  );
}
