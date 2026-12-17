import { Reply } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type AgentView, useAgent } from "@/core";
import { cn, popIn, Spinner, spring } from "@/design";
import { OptionTile } from "@/features/inbox/AnswerParts";
import { sendReply, useReplySends } from "./actions";
import { FollowUpsChip } from "./FollowUps";
import { followUpsOf, replyForKey } from "./replies";

/**
 * Right above the composer: the replies the agent's last message asks for (`Agent.replies`, the
 * board card's chips too), one tap each; `1`–`9` send them while the composer is empty and focused
 * (`numbered`: their badges show then). The composer stays for any other answer. Then the agent's
 * `N follow-ups`. Nothing shows when the turn asks nothing and left nothing.
 */
export function ReplyStrip({ agentKey, mobile, numbered }: { agentKey: string; mobile: boolean; numbered: boolean }) {
  const agent = useAgent(agentKey);
  const ask = agent?.replies?.ask;
  const send = useReplySends((s) => s.sends[agentKey]);
  const sent = send && ask?.requestId === send.requestId ? send : null;
  const followUps = followUpsOf(agent).length;
  const shown = !!ask || followUps > 0;
  return (
    <AnimatePresence initial={false}>
      {shown && (
        <motion.div
          key="replies"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          transition={spring.snappy}
          className="overflow-hidden"
        >
          <div
            role="group"
            aria-label={ask ? "Suggested replies" : "Follow-ups"}
            data-testid="reply-strip"
            className={cn("mb-2 flex min-w-0 items-center gap-1.5 px-1", mobile ? "no-scrollbar -mx-1 overflow-x-auto px-2 pb-0.5" : "flex-wrap")}
          >
            {ask && (
              <span className="flex shrink-0 items-center gap-1 pr-0.5 text-[11px] font-bold text-mute" title={ask.question}>
                <Reply className="size-3.5 text-accent-hi" aria-hidden />
                {!mobile && "Reply"}
              </span>
            )}
            {ask &&
              (sent ? (
                <motion.span {...popIn} className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs font-bold text-ink">
                  {sent.done ? (
                    <span className="grid size-4 place-items-center rounded-full bg-done text-on-done" aria-hidden>
                      <svg viewBox="0 0 12 12" className="size-2.5">
                        <path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                  ) : (
                    <Spinner size={12} label="Sending" />
                  )}
                  <span className="truncate">Sent · {sent.label}</span>
                </motion.span>
              ) : (
                ask.options.map((o, i) => (
                  <OptionTile
                    key={o.id}
                    skin={mobile ? "panel" : "card"}
                    option={o}
                    number={numbered && i < 9 ? i + 1 : undefined}
                    describe="clamp"
                    onClick={() => void sendReply(agentKey, ask, o)}
                    className={cn("shrink-0", mobile ? "max-w-[78vw]" : "max-w-full")}
                  />
                ))
              ))}
            {followUps > 0 && <FollowUpsChip agentKey={agentKey} mobile={mobile} variant="strip" className={ask ? "ml-1" : undefined} />}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * The composer's `1`–`9` while it is empty: sends that suggested reply. Returns whether the key was
 * taken (the composer then types nothing).
 */
export function replyKey(agent: Pick<AgentView, "key" | "replies"> | undefined, key: string): boolean {
  const ask = agent?.replies?.ask;
  const option = replyForKey(ask, key);
  if (!agent || !ask || !option) return false;
  void sendReply(agent.key, ask, option);
  return true;
}
