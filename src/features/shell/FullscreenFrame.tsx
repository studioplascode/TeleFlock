import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useAgent } from "@/core";
import { IconButton, Tooltip, useDialogFocus } from "@/design";

export interface FullscreenFrameProps {
  open: boolean;
  onClose: () => void;
  /** Accessible name of the overlay. */
  label: string;
  /** Title row: leading glyph, title and controls before Close. Without `title` there is no row:
   *  the body brings its own chrome (and its own way to close). */
  icon?: ReactNode;
  title?: ReactNode;
  actions?: ReactNode;
  /** Esc closes it (default). Pass false when Esc belongs to the content (a page in the browser). */
  closeOnEscape?: boolean;
  /** Full-bleed: a bounded flex column that fills the rest of the screen (no padding, no scroller). */
  children: ReactNode;
}

/** The title of what belongs to one agent (its document, its agent chat): the agent's name after it. */
export function FullTitle({ agentKey, children }: { agentKey: string; children: ReactNode }) {
  const name = useAgent(agentKey)?.name;
  return (
    <>
      {children}
      {name && <span className="font-semibold text-mute"> · {name}</span>}
    </>
  );
}

/**
 * Something shown over the whole app (a document or the browser "full screen"; on phones the sheet
 * every artifact opens in): a modal overlay with focus kept inside, the safe areas left free, and
 * Esc or the Android back button closing it (unless `closeOnEscape` is false).
 */
export function FullscreenFrame({ open, onClose, label, icon, title, actions, closeOnEscape = true, children }: FullscreenFrameProps) {
  const focus = useDialogFocus(open);
  return (
    <RadixDialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <RadixDialog.Portal>
        <RadixDialog.Content
          {...focus}
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (!closeOnEscape) e.preventDefault();
          }}
          className="fixed inset-0 z-modal flex flex-col bg-bg pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] outline-none"
          // the whole screen: toasts stay in front, in their usual place (Toaster)
          data-toasts="front"
        >
          <RadixDialog.Title className="sr-only">{label}</RadixDialog.Title>
          {title !== undefined && (
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-chrome/60 px-3 max-md:h-12 max-md:px-2">
              {icon}
              <span className="min-w-0 flex-1 truncate text-sm font-bold text-ink-2">{title}</span>
              {actions}
              <Tooltip content="Close" shortcut={closeOnEscape ? "Esc" : undefined}>
                <IconButton label="Close" size="md" onClick={onClose}>
                  <X />
                </IconButton>
              </Tooltip>
            </div>
          )}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
