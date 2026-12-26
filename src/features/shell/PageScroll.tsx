import { type ReactNode, useRef } from "react";
import { useScrollMemory } from "./scrollMemory";

/** Scrolls a page on a desktop; `page` opens again where it was left. A box that shows one page after another gives each its `key`. */
export function PageScroll({ page, children }: { page: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useScrollMemory(box, page);
  return (
    // stable gutter: a page that scrolls sits exactly where one that doesn't would (no sideways jump between them)
    <div ref={box} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
      {children}
    </div>
  );
}
