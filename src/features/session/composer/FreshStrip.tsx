import { RefreshCw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useAgent } from "@/core";
import { Spinner } from "@/design";
import { freshNote } from "./fresh";

/**
 * Above the composer: the agent runs an older omp or TeleFlock bridge than its host, so sending
 * restarts it onto them first (`OmpInfo.fresh`), or that restart runs now (every device sees it); or
 * it follows omp's default model, and sending moves it onto the new one first (`OmpInfo.newDefault`).
 */
export function FreshStrip({ agentKey }: { agentKey: string }) {
  const note = freshNote(useAgent(agentKey));
  return (
    <AnimatePresence initial={false}>
      {note && (
        <motion.div
          key={note.restarting ? "restarting" : "restart"}
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          role="status"
          data-testid="fresh-omp"
          className="mb-2 flex min-w-0 items-start gap-1.5 overflow-hidden px-2 text-[11.5px] leading-4 font-semibold text-mute"
        >
          <span className="flex h-4 shrink-0 items-center">
            {note.restarting ? <Spinner size={12} label="Restarting" /> : <RefreshCw className="size-3 text-accent-hi" aria-hidden />}
          </span>
          {/* A phone takes two lines: what sending does stands at the end. */}
          <span className="line-clamp-2 min-w-0 text-pretty" title={note.text}>
            {note.text}
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
