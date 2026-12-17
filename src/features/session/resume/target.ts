/** An agent (its key), and one of its subagents when the keys are pressed in that subagent's viewer. */
export interface ResumeTarget {
  key: string;
  subagent?: { id: string; name: string };
}

/** The parts of a DOM element the lookup reads (an `Element` has them; tests pass plain objects). */
export interface KeyTarget {
  closest(selectors: string): { getAttribute(name: string): string | null } | null;
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
}

/** Elements that name the agent they show: a session view (pane, desktop view, split, wall tile, phone page), a sidebar row, a board card. */
const AGENT_MARKS = ["data-session-root", "data-sidebar-agent", "data-agent-key"] as const;

/**
 * Whom omp's retry keys (F5, Alt+R) pressed at `target` resume, as omp's F5 acts on the session its
 * terminal shows: the subagent whose viewer holds focus (`data-subagent-of` / `-id` / `-name`), else
 * the agent of the session view, sidebar row or board card focus is in; else, focus anywhere else
 * in the window (title bar, nothing at all, a field of its own), `context`: the open session's agent,
 * or the board's selected card. Menus and dialogs of their own keep the keys, and text fields outside
 * a session keep Alt+R (Option+R types "®" on a Mac); F5 types nothing anywhere.
 */
export function resumeTargetAt(target: KeyTarget | null, alt: boolean, context: string | null): ResumeTarget | null {
  if (target) {
    const viewer = target.closest("[data-subagent-id]");
    if (viewer) {
      const key = viewer.getAttribute("data-subagent-of");
      const id = viewer.getAttribute("data-subagent-id");
      return key && id ? { key, subagent: { id, name: viewer.getAttribute("data-subagent-name") || id } } : null;
    }
    for (const mark of AGENT_MARKS) {
      const key = target.closest(`[${mark}]`)?.getAttribute(mark);
      if (key) return { key };
    }
    if (target.closest("[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']")) return null;
    if (alt && (target.isContentEditable === true || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return null;
  }
  return context ? { key: context } : null;
}
