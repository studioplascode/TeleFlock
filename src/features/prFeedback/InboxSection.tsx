import { MoonStar, ShieldAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useMemo, useState } from "react";
import { agentKey, useCore, useHosts } from "@/core";
import { Button, cn, fadeRise, formatAge, StatusOrb, useNow } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { SectionHeader } from "@/features/inbox/SectionHeader";
import { dismissFeedback, sendFeedback } from "./api";
import { excerpt, type InboxGroup, inboxGroups, label, pullRef } from "./model";

/** Every host's PR feedback waiting for the user, grouped by agent (the Inbox section and its count). */
export function useFeedbackGroups(): InboxGroup[] {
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
 * The Inbox's "PR feedback": outside feedback on agents' pull requests that waits for the user, per
 * agent, longest waiting first. A parked or Done agent's comes with Revive & address (it resumes
 * with the comments); a live agent's with Send, and Open for its chips (Edit). Agents whose card asks
 * in Needs you (auto-send stopped) show there instead. Nothing while nothing waits.
 */
export function PrFeedbackInboxSection({ mobile }: { mobile: boolean }) {
  const groups = useFeedbackGroups();
  const profiles = useHosts((h) => h.profiles);
  if (!groups.length) return null;
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  return (
    <section aria-label="PR feedback" className={cn("flex flex-col", mobile ? "gap-3" : "gap-3.5")}>
      <SectionHeader title="PR feedback" meta={`${count} · oldest first`} />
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

function GroupRow({ g, hostName }: { g: InboxGroup; hostName?: string }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState<string | null>(null);
  const pulls = [...new Set(g.items.map((i) => pullRef(i)))].join(", ");
  const title = g.items.find((i) => i.title)?.title;
  const run = async (what: string, task: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };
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
          {g.items.length === 1 ? "1 comment" : `${g.items.length} comments`} on {pulls}
          {title ? ` · ${title}` : ""}
          {hostName ? ` · ${hostName}` : ""}
        </span>
        <span className="ml-auto shrink-0 font-mono text-2xs text-mute-2">{formatAge(now - g.items[0]!.at)}</span>
      </div>
      <ul className="flex flex-col gap-1 pl-4">
        {g.items.slice(0, 6).map((i) => (
          <li key={i.id} className="flex min-w-0 items-baseline gap-1.5 text-xs">
            {!i.trusted && <ShieldAlert className="size-3 shrink-0 translate-y-0.5 text-warn" aria-label="From outside the repository" />}
            <span className="shrink-0 font-bold text-ink-2">{label(i)}</span>
            <span className="min-w-0 truncate text-mute">{excerpt(i.text, 140)}</span>
          </li>
        ))}
        {g.items.length > 6 && <li className="text-2xs font-semibold text-mute-2">and {g.items.length - 6} more</li>}
      </ul>
      <div className="flex flex-wrap gap-1.5 pl-4">
        <Button size="sm" variant="primary" loading={busy === "send"} disabled={busy !== null} onClick={() => void run("send", () => sendFeedback(g.hostId, g.agentId, [], g.parked))}>
          {g.parked ? "Revive & address" : g.items.length === 1 ? "Send" : `Send all ${g.items.length}`}
        </Button>
        {!g.parked && (
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => openAgent(agentKey(g.hostId, g.agentId))}>
            Open
          </Button>
        )}
        <Button size="sm" variant="ghost" loading={busy === "dismiss"} disabled={busy !== null} onClick={() => void run("dismiss", () => dismissFeedback(g.hostId, g.agentId, []))}>
          Dismiss
        </Button>
      </div>
    </article>
  );
}
