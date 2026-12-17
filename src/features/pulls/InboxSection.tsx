import { AnimatePresence, motion } from "motion/react";
import { navigate, useHosts } from "@/core";
import { Button, cn, fadeRise } from "@/design";
import { SectionHeader } from "@/features/inbox/SectionHeader";
import { SetRow, useAllSets } from "./SetRow";

/** How many sets wait for the user's review on every host (`HostInfo.pulls`). */
export function useWaitingSets(): number {
  return useAllSets().filter((s) => s.status === "review").length;
}

/**
 * The Inbox's "Pull requests to review": every set an agent presented that waits for the user,
 * longest waiting first; nothing while none does.
 */
export function PullsInboxSection({ mobile }: { mobile: boolean }) {
  const sets = useAllSets().filter((s) => s.status === "review");
  const profiles = useHosts((h) => h.profiles);
  if (!sets.length) return null;
  const hostName = (id: string) => (profiles.length > 1 ? profiles.find((p) => p.id === id)?.name : undefined);
  return (
    <section aria-label="Pull requests to review" className={cn("flex flex-col", mobile ? "gap-3" : "gap-3.5")}>
      <SectionHeader
        title="Pull requests to review"
        meta={`${sets.length} · oldest first`}
        actions={
          <Button size="sm" variant="ghost" onClick={() => navigate({ name: "pulls" })}>
            All
          </Button>
        }
      />
      <div className="flex flex-col gap-2.5">
        <AnimatePresence mode="popLayout" initial={false}>
          {sets.map((s) => (
            <motion.div key={`${s.hostId}:${s.id}`} {...fadeRise}>
              <SetRow s={s} hostName={hostName(s.hostId)} compact={mobile} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </section>
  );
}
