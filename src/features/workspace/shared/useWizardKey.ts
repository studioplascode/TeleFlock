import { useWindowEvent } from "@/design";
import { openDialogs } from "@/design/lib/focus";

/**
 * Ctrl/⌘+Enter anywhere in a dialog that starts work (`ResponsiveDialog wizard`) takes its main button (`go`) while what it
 * shows is `complete`; until then the key is the focused field's (the folder browser picks and continues with it). On the
 * window: the focused field may just have left with its step. A held key counts once, or it would run through the steps and
 * start the work. With another dialog over it (Answer next) the key is that one's.
 */
export function useWizardKey(open: boolean, complete: boolean, go: () => void): void {
  useWindowEvent(
    "keydown",
    (e) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || !complete) return;
      if (!openDialogs(document).at(-1)?.querySelector("[data-wizard]")) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) go();
    },
    { on: open, capture: true },
  );
}
