import { type PointerEvent, type ReactNode, type RefObject, useRef } from "react";
import { cn } from "@/design";
import { useMirrorBox } from "@/features/refs/ComposerRefs";
import type { Replacement } from "./replacements";

/*
 * Replacements in a composer: a faint dotted underline under each term Rambler, or one of the person's own words (Your
 * words), put in for other words, drawn in a mirror of the text box under its transparent background (the
 * references' mirror, `useMirrorBox`), so the text stays plain text. Resting the pointer on one names what was said;
 * a click puts it back (and, while learning is on, Rambler keeps it as said next time; one of the person's words counts
 * it against itself). A tap (phone) only places the caret, as always: there is no hover to tell what it would do, and
 * the strip's "Use raw transcript" swaps the whole fill back.
 */

export interface ReplacementMarks {
  /** Put under the text box's text, next to other mirrors (`Textarea`'s `backdrop`). */
  backdrop: ReactNode;
  /** The text box's pointer handlers, merged with the references'. */
  pointer: {
    onPointerMove(e: PointerEvent<HTMLTextAreaElement>): void;
    onPointerLeave(): void;
    onPointerUp(e: PointerEvent<HTMLTextAreaElement>): void;
  };
}

/** The mark under the pointer: its index in `marks`, from the mirror's spans. */
function markAt(mirror: HTMLDivElement | null, x: number, y: number): number | null {
  if (!mirror) return null;
  for (const span of mirror.querySelectorAll<HTMLElement>("[data-mark]")) {
    for (const r of span.getClientRects()) if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 2) return Number(span.dataset.mark);
  }
  return null;
}

/** What resting the pointer on a mark says (`learning`: Settings' "Learn from corrections"). */
function markTitle(m: Replacement, learning: boolean): string {
  if (m.yours) return `Heard “${m.said}”: written as in your words. Click to put it back`;
  return learning ? `Heard “${m.said}”. Click to put it back: Rambler keeps it as said next time` : `Heard “${m.said}”. Click to put it back`;
}

/** `marks` (in `text`, in order) of a text area; nothing for another kind of field, or none to show. `tone`: on the ask card's sunset background. */
export function useReplacementMarks(ta: RefObject<HTMLTextAreaElement | null>, text: string, marks: readonly Replacement[], revert: (i: number) => void, learning = false, tone?: "sun"): ReplacementMarks {
  const mirror = useRef<HTMLDivElement>(null);
  const box = useMirrorBox(ta, mirror, text);
  const hovered = useRef<number | null>(null);
  const show = marks.length > 0 && box !== null && ta.current?.tagName === "TEXTAREA";
  let backdrop: ReactNode = null;
  if (show) {
    const parts: ReactNode[] = [];
    let at = 0;
    marks.forEach((m, i) => {
      if (m.start > at) parts.push(text.slice(at, m.start));
      parts.push(
        <span
          key={`${m.start}:${m.term}`}
          data-mark={i}
          className={cn("underline decoration-dotted decoration-[1.5px] underline-offset-[3px] [text-decoration-skip-ink:none]", tone === "sun" ? "decoration-on-sun/80" : "decoration-accent/60")}
        >
          {text.slice(m.start, m.end)}
        </span>,
      );
      at = m.end;
    });
    parts.push(text.slice(at), "\u200b");
    backdrop = (
      <div ref={mirror} aria-hidden data-rambler-marks="" className="pointer-events-none absolute overflow-hidden text-transparent select-none" style={box}>
        {parts}
      </div>
    );
  }
  const hover = (el: HTMLTextAreaElement, i: number | null) => {
    if (hovered.current === i) return;
    hovered.current = i;
    const m = i === null ? undefined : marks[i];
    el.style.cursor = m ? "pointer" : "";
    if (m) el.title = markTitle(m, learning);
    else el.removeAttribute("title");
  };
  return {
    backdrop,
    pointer: {
      onPointerMove(e) {
        if (!show || e.pointerType !== "mouse") return;
        hover(e.currentTarget, markAt(mirror.current, e.clientX, e.clientY));
      },
      onPointerLeave() {
        if (hovered.current !== null && ta.current) hover(ta.current, null);
      },
      onPointerUp(e) {
        if (!show || e.button !== 0 || e.pointerType === "touch") return;
        const el = e.currentTarget;
        // A drag that selected text is no click.
        if (el.selectionStart !== el.selectionEnd) return;
        const i = markAt(mirror.current, e.clientX, e.clientY);
        if (i === null) return;
        hover(el, null);
        revert(i);
      },
    },
  };
}
