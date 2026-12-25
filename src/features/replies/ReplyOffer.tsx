import { useAgent } from "@/core";
import { QuickAnswer } from "@/features/board/QuickAnswer";
import { Ticks } from "@/features/shell/Ticks";
import { offeredReplies } from "./replies";

/**
 * What an agent's last message asks, on its Review card and the phone's row: the question quoted in at
 * most two lines, then the replies to tap when it offers any. An offer: the agent rests in Review
 * either way, and nothing waits for the answer.
 */
export function ReplyOffer({ agentKey, mobile = false, className }: { agentKey: string; mobile?: boolean; className?: string }) {
  const agent = useAgent(agentKey);
  if (!agent?.replies) return null;
  return (
    <div className={className} data-testid="reply-offer">
      <p className="line-clamp-2 text-xs font-semibold wrap-break-word text-ink-2">
        “<Ticks text={agent.replies.ask.question} className="text-[0.9em]" />”
      </p>
      {offeredReplies(agent) && <QuickAnswer agentKey={agentKey} replies mobile={mobile} className="mt-2" max={4} chat={false} />}
    </div>
  );
}
