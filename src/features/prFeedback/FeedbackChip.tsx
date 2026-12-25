import { MessageSquareText } from "lucide-react";
import { type SyntheticEvent, useState } from "react";
import { useAgent } from "@/core";
import { BottomSheet, cn, Popover, PopoverContent, PopoverTrigger, Tooltip, useIsMobile } from "@/design";
import { useAgentFeedback } from "./api";
import { GroupActions } from "./GroupActions";
import { label, stripTitle, waitingOf, whereLine } from "./model";

// The chip sits on cards that open their session on click and drag on press: its own clicks stay its own.
const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * The card's `💬 2` (board cards; "2 comments" on the phone's rows): outside feedback on the agent's pull requests, or new
 * comments on the issues it was started from, wait to be sent. It opens them with Send and Dismiss (a
 * popover, a bottom sheet on phones), as the Inbox lists them; the agent's session has them as chips.
 * Nothing while none waits (what only looks like the agent's own post doesn't count).
 */
export function FeedbackChip({ agentKey, className }: { agentKey: string; className?: string }) {
  const agent = useAgent(agentKey);
  const feedback = useAgentFeedback(agent?.hostId ?? "", agent?.id ?? "");
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const g = agent && waitingOf(agent.hostId, agent.id, agent, feedback);
  if (!g) return null;
  const { items } = g;
  const comments = items.length === 1 ? "1 comment" : `${items.length} comments`;
  const title = stripTitle(items);
  const about = `${comments} on ${whereLine(items)}`;
  const chip = (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${comments} to send to ${g.agentName}`}
      data-testid="pr-feedback-chip"
      onClick={(e) => {
        stop(e);
        if (mobile) setOpen(true);
      }}
      onPointerDown={stop}
      onKeyDown={stop}
      className={cn(
        "pressable focus-ring relative inline-flex shrink-0 touch-hit-tight items-center gap-1 rounded-full px-1.5 py-px text-[9.5px] font-bold",
        items.some((i) => !i.trusted) ? "bg-warn/14 text-ink-2 hover:bg-warn/22" : "bg-accent/14 text-accent-ink hover:bg-accent/22",
        className,
      )}
    >
      <MessageSquareText className="size-2.5" aria-hidden />
      {mobile ? comments : items.length}
    </button>
  );
  // Its clicks bubble through the portal to the card underneath otherwise.
  const panel = (
    <div onClick={stop} onPointerDown={stop} onKeyDown={stop}>
      <GroupActions g={g} />
    </div>
  );
  if (mobile)
    return (
      <>
        {chip}
        <BottomSheet open={open} onOpenChange={setOpen} title={title} description={about}>
          {panel}
        </BottomSheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        content={
          <span className="flex flex-col gap-0.5 font-normal">
            <span className="font-bold">{title}</span>
            {items.slice(0, 5).map((i) => (
              <span key={i.id} className="truncate">
                {label(i)}
              </span>
            ))}
            {items.length > 5 && <span className="text-mute">and {items.length - 5} more</span>}
          </span>
        }
      >
        <PopoverTrigger asChild>{chip}</PopoverTrigger>
      </Tooltip>
      <PopoverContent align="start" className="flex w-[min(440px,calc(100vw-24px))] flex-col gap-2 p-3.5">
        <div>
          <p className="text-xs font-extrabold text-ink">{title}</p>
          <p className="text-2xs font-semibold text-mute">{about}</p>
        </div>
        {panel}
      </PopoverContent>
    </Popover>
  );
}
