import { MessageSquareText } from "lucide-react";
import { useAgent } from "@/core";
import { cn, Tooltip } from "@/design";
import { useAgentFeedback } from "./api";
import { label, shown, stripTitle } from "./model";

/**
 * The board card's `💬 2`: outside feedback on the agent's pull requests, or new comments on the issues
 * it was started from, wait for the user (its session shows the chips, the Inbox the parked agents').
 * Nothing while none waits (what only looks like the agent's own post doesn't count).
 */
export function FeedbackChip({ agentKey, className }: { agentKey: string; className?: string }) {
  const agent = useAgent(agentKey);
  const { items: all } = useAgentFeedback(agent?.hostId ?? "", agent?.id ?? "");
  const items = shown(all).filter((i) => !i.auto);
  if (!agent || items.length === 0) return null;
  const untrusted = items.some((i) => !i.trusted);
  return (
    <Tooltip
      content={
        <span className="flex flex-col gap-0.5 font-normal">
          <span className="font-bold">{stripTitle(items)}</span>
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
        <span className="sr-only">{items.length === 1 ? " comment waits for you" : " comments wait for you"}</span>
      </span>
    </Tooltip>
  );
}
