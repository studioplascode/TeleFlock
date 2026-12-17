import { MessageSquareText } from "lucide-react";
import { useAgent } from "@/core";
import { cn, Tooltip } from "@/design";
import { useAgentFeedback } from "./api";
import { label } from "./model";

/**
 * The board card's `💬 2`: outside feedback on the agent's pull requests waits for the user (its
 * session shows the chips, the Inbox the parked agents'). Nothing while none waits.
 */
export function FeedbackChip({ agentKey, className }: { agentKey: string; className?: string }) {
  const agent = useAgent(agentKey);
  const { items } = useAgentFeedback(agent?.hostId ?? "", agent?.id ?? "");
  if (!agent || items.length === 0) return null;
  const untrusted = items.some((i) => !i.trusted);
  return (
    <Tooltip
      content={
        <span className="flex flex-col gap-0.5 font-normal">
          <span className="font-bold">PR feedback waits</span>
          {items.slice(0, 5).map((i) => (
            <span key={i.id} className="truncate">
              {label(i)}
            </span>
          ))}
          {items.length > 5 && <span className="text-mute">and {items.length - 5} more</span>}
        </span>
      }
    >
      <span
        data-testid="pr-feedback-chip"
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[9.5px] font-bold",
          untrusted ? "bg-warn/14 text-ink-2" : "bg-accent/14 text-accent-ink",
          className,
        )}
      >
        <MessageSquareText className="size-2.5" aria-hidden />
        {items.length}
        <span className="sr-only">{items.length === 1 ? " piece of PR feedback waits" : " pieces of PR feedback wait"}</span>
      </span>
    </Tooltip>
  );
}
