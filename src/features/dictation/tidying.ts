import { rambleWho } from "@/core/ai";
import type { AiPhase } from "@/core/gen";
import type { RambleState } from "@/core/rambler";

/** What the call is doing, in the words the tidying card uses. */
const PHASE: Record<AiPhase, string> = {
  queued: "queued behind other calls",
  starting: "starting omp",
  waiting: "waiting for the model",
  thinking: "thinking",
  writing: "writing",
};

/** `0:42`, `12:05`: how long the rewrite has run. */
export function elapsedClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The tidying card's status: who tidies (the role asked for; once the host said, the role running, with its model and
 * thinking level) and what the call is doing: `Tidying with smol (gpt-6-luna:max) · thinking`. The card adds the time.
 */
export function tidyingStatus(progress: RambleState["progress"], role: string): string {
  if (!progress) return `Tidying with ${role}`;
  return `Tidying with ${rambleWho(progress.role, progress.model, progress.thinking)} · ${PHASE[progress.phase]}`;
}
