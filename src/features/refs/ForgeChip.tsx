import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { openLink } from "@/core";
import { cn } from "@/design";
import { focusChip, hoverChip, leaveChip, releaseChip, toggleCard } from "./card";
import { type RefTone, stateLook } from "./RefCard";
import { useRefScope } from "./scope";
import { type RefScope, useForgeRef, useScopeRepo } from "./store";
import { scanRefs } from "./tokens";

/**
 * A resolved chip's look by its item's state. Background, a spread shadow and the text's color only: no
 * padding, border or weight, so a chip that resolves keeps the text's metrics and never rewraps a line.
 */
export const CHIP_TONE: Record<RefTone, string> = {
  open: "bg-done/14 text-done shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-done)_14%,transparent)]",
  draft: "bg-ink/8 text-ink-2 shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-ink)_8%,transparent)]",
  merged: "bg-omp-purple/16 text-omp-purple shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-omp-purple)_16%,transparent)]",
  closed: "bg-error/14 text-error shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-error)_14%,transparent)]",
  done: "bg-omp-purple/16 text-omp-purple shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-omp-purple)_16%,transparent)]",
  muted: "bg-ink/8 text-mute shadow-[0_0_0_2px_color-mix(in_srgb,var(--color-ink)_8%,transparent)]",
};

/** One observer for every chip: a chip asks for its reference once it comes near the viewport. */
const watched = new Map<Element, () => void>();
let observer: IntersectionObserver | null = null;

function watch(el: Element, seen: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    seen();
    return () => {};
  }
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        watched.get(e.target)?.();
        watched.delete(e.target);
        observer?.unobserve(e.target);
      }
    },
    { rootMargin: "200px" },
  );
  watched.set(el, seen);
  observer.observe(el);
  return () => {
    watched.delete(el);
    observer?.unobserve(el);
  };
}

/** Whether the element has come near the viewport (it stays so). */
function useSeen(ref: RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    return watch(el, () => setSeen(true));
  }, [ref, seen]);
  return seen;
}

/**
 * A reference in rendered text: plain text until it resolves (and for good where it names nothing), then the
 * same characters as a chip with its hover card (a tap or a click pins it; Ctrl/⌘+click opens it in the
 * browser).
 */
export function ForgeChip({ scope, id }: { scope: RefScope; id: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const seen = useSeen(ref);
  const item = useForgeRef(scope, id, seen);
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (el) releaseChip(el);
    };
  }, []);
  if (!item) return <span ref={ref}>{id}</span>;
  const look = stateLook(item);
  const target = { scope, id };
  return (
    <span
      ref={ref}
      role="button"
      tabIndex={0}
      aria-haspopup="dialog"
      aria-label={`${id}: ${item.title}`}
      data-ref-state={look.tone}
      className={cn("cursor-pointer rounded-[4px] [box-decoration-break:clone] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent", CHIP_TONE[look.tone])}
      onPointerEnter={(e) => e.pointerType === "mouse" && hoverChip(e.currentTarget, target)}
      onPointerLeave={(e) => e.pointerType === "mouse" && leaveChip()}
      onFocus={(e) => e.currentTarget.matches(":focus-visible") && focusChip(e.currentTarget, target)}
      onBlur={leaveChip}
      onClick={(e) => {
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey) openLink(item.url);
        else toggleCard(e.currentTarget, target);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        toggleCard(e.currentTarget, target);
      }}
    >
      {id}
    </span>
  );
}

/**
 * `text` with its references as chips where they resolve: rendered Markdown's text and a user's message as
 * typed (`message`: a `!` at its start is omp's shell prefix). Without a scope (no checkout to look them up
 * in) it is the text itself.
 */
export function RefsText({ text, message = false }: { text: string; message?: boolean }): ReactNode {
  const scope = useRefScope();
  const forge = useScopeRepo(scope)?.forge;
  const tokens = useMemo(() => (scope ? scanRefs(text, { bang: forge !== "github", message }) : []), [text, scope, forge, message]);
  if (!scope || tokens.length === 0) return text;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const t of tokens) {
    if (t.start > at) parts.push(text.slice(at, t.start));
    parts.push(<ForgeChip key={t.start} scope={scope} id={t.id} />);
    at = t.end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}
