import { AnimatePresence, motion } from "motion/react";
import { useAgent, useHostStale, useSessionItem } from "@/core";
import { cn, Elapsed, Shimmer, StatusOrb } from "@/design";
import { StateTime } from "@/features/board/StateTime";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { RequestLine, useRequestLine } from "../resume/RequestLine";
import { attemptStartedAt } from "../resume/words";
import { CatchingUp, useCatchingUp } from "./CatchingUp";
import { CompactingLine } from "./CompactingLine";
import { ThinkingNow, thoughtChip } from "./thinking";

/**
 * Under the last row while a turn runs: a heartbeat while nothing visible streams, and what its provider request is
 * doing once omp says so too (`RequestLine`): beside the heartbeat, in its place where the list is narrow (phones,
 * split panes), alone under a reply that stopped halfway. A model at its thoughts that sends nothing of them yet (some
 * send all of a reply at once) shows like a thought under way, and for how long. While omp compacts the session, that
 * instead (`CompactingLine`), or above it while the turn goes on. Nothing of that while the last row is not the newest:
 * the host's newer ones are on their way (`CatchingUp`). Of a host that is away it says when the agent was last seen at
 * work: nobody knows how the turn went on.
 */
export function WorkingFooter({ agentKey, lastId }: { agentKey: string; lastId: string | undefined }) {
  const agent = useAgent(agentKey);
  const last = useSessionItem(agentKey, lastId ?? "");
  const line = useRequestLine(agentKey);
  const behind = useCatchingUp(agentKey);
  // herdr is down: nothing runs, whatever the cached column says
  const herdrDown = useHerdrDown(agent?.hostId ?? "") !== undefined;
  const stale = useHostStale(agent?.hostId ?? "");
  const compaction = herdrDown ? undefined : agent?.omp?.compaction;
  const running = agent?.column === "running" && !herdrDown && (!compaction || (compaction.background && agent.state === "working"));
  const lastLive =
    last != null &&
    ((last.kind === "assistant" && last.streaming) || (last.kind === "thinking" && last.streaming) || (last.kind === "tool" && (last.status === "running" || last.status === "pending")));
  const since = agent?.omp?.turnStartedAt ?? agent?.stateSince ?? Date.now();
  // Refused by the provider, or restarted, the request waits to go out again: nobody thinks meanwhile.
  const held = line !== null && (line.request.restarting || Date.now() < attemptStartedAt(line.request));
  if (behind !== undefined) return <CatchingUp since={behind} />;
  if (agent && stale && (running || compaction))
    return (
      <div className="flex h-8 items-center gap-2.5 pt-3 pl-[var(--tf-gutter,38px)] text-xs font-semibold whitespace-nowrap text-mute">
        <span className="grid size-5 shrink-0 place-items-center">
          <StatusOrb status="idle" size={8} label={null} />
        </span>
        Was working
        <StateTime agent={agent} state="running" stale className="text-mute-2" />
      </div>
    );
  // Its room stays while the agent runs, one line high, its content fading in and out of it: a footer that came and
  // went with every streamed reply and tool call, or grew with its words, moved the whole transcript under the reader.
  if (!running) return compaction ? <CompactingLine agentKey={agentKey} run={compaction} /> : null;
  const working = (
    <div className="@container relative h-8 pt-3 pl-[var(--tf-gutter,38px)]" aria-live="polite">
      <AnimatePresence>
        {(!lastLive || line) && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="flex h-5 min-w-0 items-center gap-2.5 text-xs leading-5 font-semibold whitespace-nowrap text-mute"
          >
            {!lastLive && agent.live.thinking && !held ? (
              <span className={cn("shrink-0", thoughtChip(true))}>
                <ThinkingNow since={agent.live.thinkingSince} />
              </span>
            ) : (
              <>
                <span data-status="running" className="relative grid size-5 shrink-0 place-items-center">
                  <span className="tf-loop absolute inset-0 animate-breathe rounded-full bg-accent/25 [--tf-breath:2.8s]" />
                  <StatusOrb status="running" activity="calm" size={8} label={null} />
                </span>
                {!lastLive && (
                  <span className={cn("flex min-w-0 items-center gap-2.5", line && "hidden @min-[34rem]:flex")}>
                    <Shimmer className="min-w-0 truncate">{agent.live.line?.replace(/…$/, "") || "Working"}…</Shimmer>
                    <Elapsed since={since} className="shrink-0 text-mute-2 tabular" />
                  </span>
                )}
              </>
            )}
            {line && <RequestLine {...line} />}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
  if (!compaction) return working;
  return (
    <>
      <CompactingLine agentKey={agentKey} run={compaction} />
      {working}
    </>
  );
}
