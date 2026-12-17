import { FileText, MoonStar, ShieldAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useMemo, useRef, useState } from "react";
import { agentKey, useCore, useHosts } from "@/core";
import type { PrFeedbackItem } from "@/core/gen";
import { Button, cn, fadeRise, formatAge, readableText, StatusOrb, useNow, useStepFit } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { SectionHeader } from "@/features/inbox/SectionHeader";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { dismissFeedback, sendFeedback } from "./api";
import { FullTextDialog } from "./FullText";
import { asideLine, excerpt, INBOX_ROWS, type InboxGroup, inboxGroups, inboxSendLabel, label, sectionTitle, untrustedConfirm, whereLine } from "./model";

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
 * The Inbox's "PR feedback": outside feedback on agents' pull requests, and new comments on the issues
 * they were started from, that waits for the user, per agent, longest waiting first. A parked or Done
 * agent's comes with Revive & address (an issue's comments: Revive & send; it resumes with them); a
 * live agent's with Send, and Open for its chips (Edit). Send, Dismiss and Full text (the whole message
 * the agent gets, as plain text) take exactly the comments the row lists, at most six: the rest and what
 * arrives meanwhile keep waiting. Send asks first when one of them is untrusted. What an agent's card asks
 * about in Needs you (auto-send stopped) shows there instead; what was put aside because too many waited
 * is counted. Nothing while nothing waits.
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

function GroupRow({ g, hostName }: { g: InboxGroup; hostName?: string }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState<string | null>(null);
  /** The comments whose Full text is open, as the row listed them then: its Send sends exactly these. */
  const [full, setFull] = useState<PrFeedbackItem[] | null>(null);
  const where = whereLine(g.items);
  const title = g.items.find((i) => i.title)?.title;
  const listed = g.items.slice(0, INBOX_ROWS);
  const ids = listed.map((i) => i.id);
  const more = g.items.length - listed.length;
  const aside = asideLine(g.aside);
  const run = async (what: string, task: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };
  const send = async () => {
    const ask = untrustedConfirm(listed, g.agentName);
    if (ask && !(await confirmAction({ ...ask, confirmLabel: "Send" }))) return;
    await run("send", () => sendFeedback(g.hostId, g.agentId, ids, g.parked));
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
          {g.items.length === 1 ? "1 comment" : `${g.items.length} comments`} on {where}
          {title ? ` · ${title}` : ""}
          {hostName ? ` · ${hostName}` : ""}
        </span>
        <span className="ml-auto shrink-0 font-mono text-2xs text-mute-2">{formatAge(now - g.items[0]!.at)}</span>
      </div>
      <ul className="flex flex-col gap-1 pl-4">
        {listed.map((i) => (
          <li key={i.id} className="flex min-w-0 items-baseline gap-1.5 text-xs">
            {!i.trusted && <ShieldAlert className="size-3 shrink-0 translate-y-0.5 text-warn" aria-label={i.postedBy ? "Another agent's post" : "From outside the repository"} />}
            {/* a long path truncates once the excerpt gave way (a phone at large text) */}
            <span className="min-w-0 truncate font-bold text-ink-2">{label(i)}</span>
            <Excerpt text={excerpt(i.text, 140)} />
          </li>
        ))}
        {more > 0 && <li className="text-2xs font-semibold text-mute-2">and {more} more after these</li>}
        {aside && (
          <li className="text-2xs font-semibold text-mute-2" data-testid="pr-feedback-inbox-aside">
            {aside}
          </li>
        )}
      </ul>
      <div className="flex flex-wrap gap-1.5 pl-4">
        <Button size="sm" variant="primary" loading={busy === "send"} disabled={busy !== null} onClick={() => void send()}>
          {inboxSendLabel(listed, g.items.length, g.parked)}
        </Button>
        {!g.parked && (
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => openAgent(agentKey(g.hostId, g.agentId))}>
            Open
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<FileText />} disabled={busy !== null} onClick={() => setFull(listed)}>
          Full text
        </Button>
        <Button size="sm" variant="ghost" loading={busy === "dismiss"} disabled={busy !== null} onClick={() => void run("dismiss", () => dismissFeedback(g.hostId, g.agentId, ids))}>
          {more > 0 ? "Dismiss these" : "Dismiss"}
        </Button>
      </div>
      {full && (
        <FullTextDialog
          hostId={g.hostId}
          agentId={g.agentId}
          agentName={g.agentName}
          ids={full.map((i) => i.id)}
          sendLabel={inboxSendLabel(full, g.items.length, g.parked)}
          onSend={() => run("send", () => sendFeedback(g.hostId, g.agentId, full.map((i) => i.id), g.parked))}
          onClose={() => setFull(null)}
        />
      )}
    </article>
  );
}

/**
 * A comment's first line after its author and time (or place): it takes only the room they leave, so it gives way
 * before they do (a flex share would shrink it by its length and cut them first), and goes where less than eight
 * characters of it would show.
 */
function Excerpt({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const gone = useStepFit(ref, 1, readableText(8), text) === 1;
  return (
    <span ref={ref} className={cn("min-w-0 flex-[1_1_0] truncate text-mute", gone && "invisible")}>
      {text}
    </span>
  );
}
