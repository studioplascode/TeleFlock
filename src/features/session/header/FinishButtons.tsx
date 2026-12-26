import { CheckCheck, GitCompare } from "lucide-react";
import type { AgentView } from "@/core";
import { Button, Tooltip } from "@/design";
import { ACTIONS } from "@/features/shell/vocab";
import { finishActions } from "./finish";

/**
 * A finished agent's Review and Mark done, where the Stop button stands while it works (desktop headers; the phone has
 * them above the composer). `words`: beside the icons; what gives way by itself (`headerFit`) measures them.
 */
export function FinishButtons({ agent, words }: { agent: AgentView; words: boolean }) {
  const { review, markDone } = finishActions(agent);
  return (
    <>
      {review && (
        <Tooltip content={ACTIONS.review.description}>
          <Button size="sm" icon={<GitCompare />} onClick={review} aria-label={ACTIONS.review.label} className="shrink-0">
            {words && <span data-fit="give">{ACTIONS.review.label}</span>}
          </Button>
        </Tooltip>
      )}
      {markDone && (
        <Tooltip content={ACTIONS.markDone.description}>
          <Button size="sm" icon={<CheckCheck />} onClick={markDone} aria-label={ACTIONS.markDone.label} className="shrink-0">
            {words && <span data-fit="give">{ACTIONS.markDone.label}</span>}
          </Button>
        </Tooltip>
      )}
    </>
  );
}
