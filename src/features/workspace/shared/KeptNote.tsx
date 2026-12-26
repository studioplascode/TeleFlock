import { History } from "lucide-react";
import type { ReactNode } from "react";
import { Button, toast } from "@/design";

export interface KeptNoteProps {
  /** A new item's form, not a saved one's. */
  fresh: boolean;
  /** Drops what was typed; returns what brings it back. */
  onDiscard(): () => void;
  children?: ReactNode;
}

/**
 * On top of a form that keeps what is typed until it is saved (`@/core` drafts), when it opens on text from before: why it
 * isn't blank (or as saved), and the way to begin again, since closing the form keeps the text. The toast's Undo brings it back.
 */
export function KeptNote({ fresh, onDiscard, children }: KeptNoteProps) {
  return (
    <div role="status" className="flex items-center gap-2.5 rounded-md bg-accent/[0.07] py-1.5 pr-1.5 pl-3 text-xs text-ink-2 shadow-hairline">
      <History className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
      <span className="min-w-0 flex-1">{children ?? (fresh ? "What you typed before. It isn't saved yet." : "Your changes from before. They aren't saved yet.")}</span>
      <Button
        size="sm"
        variant="ghost"
        className="shrink-0"
        onClick={() => {
          const undo = onDiscard();
          toast({ title: fresh ? "Started over" : "Dropped your changes", action: { label: "Undo", onClick: undo } });
        }}
      >
        {fresh ? "Start over" : "Discard"}
      </Button>
    </div>
  );
}
