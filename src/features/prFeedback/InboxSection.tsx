import { MoonStar } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useMemo } from "react";
import { agentKey, useCore, useHosts } from "@/core";
import { cn, fadeRise, formatAge, StatusOrb, useNow } from "@/design";
import { SectionHeader } from "@/features/inbox/SectionHeader";
import { GroupActions } from "./GroupActions";
import { inboxGroups, sectionTitle, type WaitingGroup, whereLine } from "./model";

/** Every host's PR feedback waiting for the user, grouped by agent (the Inbox section and its count). */
export function useFeedbackGroups(): WaitingGroup[] {
  const profiles = useCore((s) => s.profiles);
  const hosts = useCore((s) => s.hosts);
  const agents = useCore((s) => s.agents);
  return useMemo(
    () =>
      inboxGroups(
        profiles.map((p) => ({ hostId: p.id, info: hosts[p.id]?.state.info.prFeedback })),
        (hostId, agentId) => agents[agentKey(hostId, agentId)],
      ),
    [profiles, hosts, agents],
  );
}

/**
 * The Inbox's "PR feedback": outside feedback on agents' pull requests, and new comments on the issues
 * they were started from, that waits to be sent, per agent, longest waiting first (`GroupActions`). A
 * parked or Done agent's comes with Revive & address (an issue's comments: Revive & send; it resumes with
 * them). A section of its own: no agent needs the user for it, and no badge counts it. Nothing while
 * nothing waits.
 */
export function PrFeedbackInboxSection({ mobile }: { mobile: boolean }) {
  const groups = useFeedbackGroups();
  const profiles = useHosts((h) => h.profiles);
  if (!groups.length) return null;
  const items = groups.flatMap((g) => g.items);
  const title = sectionTitle(items);
  return (
    <section aria-label={title} data-testid="pr-feedback-section" className={cn("flex flex-col", mobile ? "gap-3" : "gap-3.5")}>
      <SectionHeader title={title} meta={`${items.length} · oldest first`} />
      <div className="flex flex-col gap-2.5">
        <AnimatePresence mode="popLayout" initial={false}>
          {groups.map((g) => (
            <motion.div key={`${g.hostId}:${g.agentId}`} {...fadeRise}>
              <GroupRow g={g} hostName={profiles.length > 1 ? profiles.find((p) => p.id === g.hostId)?.name : undefined} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </section>
  );
}

function GroupRow({ g, hostName }: { g: WaitingGroup; hostName?: string }) {
  const now = useNow(60_000);
  const where = whereLine(g.items);
  const title = g.items.find((i) => i.title)?.title;
  return (
    <article className="card-surface flex flex-col gap-2 rounded-xl p-3.5" data-testid="pr-feedback-inbox">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <StatusOrb status={g.parked ? "done" : "review"} size={8} label={null} />
        <span className="truncate font-extrabold text-ink">{g.agentName}</span>
        {g.parked && (
          <span className="inline-flex items-center gap-1 rounded-full bg-ink/6 px-1.5 py-px text-[9.5px] font-bold text-mute-2">
            <MoonStar className="size-2.5" aria-hidden />
            done
          </span>
        )}
        <span className="min-w-0 truncate text-xs font-semibold text-mute">
          {g.items.length === 1 ? "1 comment" : `${g.items.length} comments`} on {where}
          {title ? ` · ${title}` : ""}
          {hostName ? ` · ${hostName}` : ""}
        </span>
        <span className="ml-auto shrink-0 font-mono text-2xs text-mute-2">{formatAge(now - g.items[0]!.at)}</span>
      </div>
      <GroupActions g={g} className="pl-4" />
    </article>
  );
}
