import { RefreshCw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useAgent } from "@/core";
import { Spinner } from "@/design";
import { freshNote } from "./fresh";

/**
 * Above the composer: the agent runs an older omp or TeleFlock bridge than its host, so sending
 * restarts it onto them first (`OmpInfo.fresh`), or that restart runs now (every device sees it).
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
          className="mb-2 flex min-w-0 items-center gap-1.5 overflow-hidden px-2 text-[11.5px] font-semibold text-mute"
        >
          {note.restarting ? <Spinner size={12} label="Restarting" /> : <RefreshCw className="size-3 shrink-0 text-accent-hi" aria-hidden />}
          <span className="truncate" title={note.text}>
            {note.text}
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
