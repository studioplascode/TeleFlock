import type { Automation, AutomationRun, AutomationRunStatus, AutomationTrigger, AutomationWorktreeMode } from "@/core/gen";
import type { Status } from "@/design";

const ABSOLUTE: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };

/** "Mon, Oct 26, 09:00" in this device's zone, or in `timeZone` (an IANA name; null when the runtime can't use it). */
export function formatWhen(t: number, timeZone?: string): string {
  return new Intl.DateTimeFormat(undefined, { ...ABSOLUTE, timeZone }).format(t);
}

/** `formatWhen` in the host's zone, or null when it is this device's zone (or not an IANA name). */
export function hostWhen(t: number, timeZone: string): string | null {
  if (timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone) return null;
  try {
    return formatWhen(t, timeZone);
  } catch {
    return null;
  }
}

/** "in 45s", "in 12m", "in 3h 20m", "in 2d 4h" (past: "due now"). */
export function formatIn(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s <= 0) return "due now";
  if (s < 60) return `in ${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `in ${h}h ${m % 60}m` : `in ${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `in ${d}d ${h % 24}h` : `in ${d}d`;
}

export const RUN_STATUS: Record<AutomationRunStatus, { label: string; tone: Status }> = {
  started: { label: "Started", tone: "done" },
  failed: { label: "Failed", tone: "error" },
  skipped: { label: "Skipped", tone: "idle" },
};

export const TRIGGER_LABEL: Record<AutomationTrigger, string> = {
  schedule: "Scheduled",
  manual: "Run now",
  catchUp: "Catch-up",
  once: "One time",
  github: "GitHub",
  gitlab: "GitLab",
  api: "API",
};

/** Where an automation's runs work: its `worktreeMode`, else (hosts before 0.9.7) `worktree`. */
export function modeOf(a: Pick<Automation, "worktree" | "worktreeMode">): AutomationWorktreeMode {
  return a.worktreeMode ?? (a.worktree ? "perRun" : "inPlace");
}

/** The editor's choice, the card's chip and the one-line explanation of each mode. */
export const MODES: Record<AutomationWorktreeMode, { label: string; chip: string; about: string }> = {
  perRun: { label: "New worktree each run", chip: "Fresh worktree", about: "A fresh branch from the default branch every run: runs never touch your checkout or each other." },
  dedicated: { label: "Its own worktree", chip: "Own worktree", about: "One worktree made when you save: every run works in it and finds what the last one left there." },
  inPlace: { label: "In place", chip: "In place", about: "The agent works in the folder itself, on whatever is checked out there: for reports and notes." },
};

/** tf-hostd's `store::slug`: the `[a-z0-9-]` name in an automation's branches (≤ 24 characters, never empty). */
export function automationSlug(name: string): string {
  let out = "";
  for (const c of name.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (out && !out.endsWith("-")) out += "-";
    if (out.length >= 24) break;
  }
  out = out.replace(/-+$/, "");
  return out || "run";
}

/** Where one run worked (the runs list): its automation's own worktree, a fresh one, or its folder; null when it got nowhere. */
export function runPlace(r: Pick<AutomationRun, "worktreeMode" | "branch" | "path">): { mode: AutomationWorktreeMode; text: string } | null {
  // Hosts before 0.9.7 say nothing more: a branch means a fresh worktree.
  const mode = r.worktreeMode ?? (r.branch ? "perRun" : "inPlace");
  if (mode !== "inPlace" && r.branch) return { mode, text: r.branch };
  return r.path ? { mode: "inPlace", text: r.path } : null;
}
