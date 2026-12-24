import { AnimatePresence, motion } from "motion/react";
import { useAgent, useSessionItem } from "@/core";
import { cn, Elapsed, Shimmer, StatusOrb } from "@/design";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { RequestLine, useRequestLine } from "../resume/RequestLine";

/**
 * Under the last row while a turn runs: a "waiting on the model" heartbeat while nothing visible streams, and what its
 * provider request is doing once omp says so too (`RequestLine`): beside the heartbeat, in its place where the list is
 * narrow (phones, split panes), alone under a reply that stopped halfway.
 */
export function WorkingFooter({ agentKey, lastId }: { agentKey: string; lastId: string | undefined }) {
  const agent = useAgent(agentKey);
  const last = useSessionItem(agentKey, lastId ?? "");
  const line = useRequestLine(agentKey);
  // herdr is down: nothing runs, whatever the cached column says
  const herdrDown = useHerdrDown(agent?.hostId ?? "") !== undefined;
  const running = agent?.column === "running" && !herdrDown;
  const lastLive =
    last != null &&
    ((last.kind === "assistant" && last.streaming) || (last.kind === "thinking" && last.streaming) || (last.kind === "tool" && (last.status === "running" || last.status === "pending")));
  const since = agent?.omp?.turnStartedAt ?? agent?.stateSince ?? Date.now();
  // Its room stays while the agent runs, one line high, its content fading in and out of it: a footer that came and
  // went with every streamed reply and tool call, or grew with its words, moved the whole transcript under the reader.
  if (!running) return null;
  return (
    <div className="@container relative h-8 pt-3 pl-[var(--tf-gutter,38px)]" aria-live="polite">
      <AnimatePresence>
        {(!lastLive || line) && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="flex h-5 min-w-0 items-center gap-2.5 text-xs leading-5 font-semibold whitespace-nowrap text-mute"
          >
            <span data-status="running" className="relative grid size-5 shrink-0 place-items-center">
              <span className="tf-loop absolute inset-0 animate-breathe rounded-full bg-accent/25 [--tf-breath:2.8s]" />
              <StatusOrb status="running" activity="calm" size={8} label={null} />
            </span>
            {!lastLive && (
              <span className={cn("flex min-w-0 items-center gap-2.5", line && "hidden @min-[34rem]:flex")}>
                <Shimmer className="min-w-0 truncate">{agent?.live.thinking ? "Thinking" : agent?.live.line ? agent.live.line : "Working"}…</Shimmer>
                <Elapsed since={since} className="shrink-0 text-mute-2 tabular" />
              </span>
            )}
            {line && <RequestLine {...line} />}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
