import { FileText, ShieldAlert } from "lucide-react";
import { useRef, useState } from "react";
import { agentKey } from "@/core";
import type { PrFeedbackItem } from "@/core/gen";
import { Button, cn, readableText, useStepFit } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { dismissFeedback, sendFeedback } from "./api";
import { FullTextDialog } from "./FullText";
import { asideLine, excerpt, GROUP_ROWS, groupSendLabel, label, untrustedConfirm, type WaitingGroup } from "./model";

/**
 * One agent's waiting comments with what to do about them: the Inbox's rows and the card's 💬 list. Send (a
 * parked or Done agent's Revive & address), Dismiss and Full text (the whole message the agent gets, as
 * plain text) take exactly the comments listed, at most six: the rest and what arrives meanwhile keep
 * waiting. Send asks first when one of them is untrusted; Open leads to a live agent's chips (Edit). Why
 * auto-send left them to the user is said above them, what was put aside because too many waited below.
 */
export function GroupActions({ g, className }: { g: WaitingGroup; className?: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  /** The comments whose Full text is open, as they were listed then: its Send sends exactly these. */
  const [full, setFull] = useState<PrFeedbackItem[] | null>(null);
  const listed = g.items.slice(0, GROUP_ROWS);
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
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <ul className="flex flex-col gap-1">
        {g.stopped.map((line) => (
          <li key={line} className="text-2xs font-semibold text-mute" data-testid="pr-feedback-stopped">
            {line}
          </li>
        ))}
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
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" loading={busy === "send"} disabled={busy !== null} onClick={() => void send()}>
          {groupSendLabel(listed, g.items.length, g.parked)}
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
          sendLabel={groupSendLabel(full, g.items.length, g.parked)}
          onSend={() => run("send", () => sendFeedback(g.hostId, g.agentId, full.map((i) => i.id), g.parked))}
          onClose={() => setFull(null)}
        />
      )}
    </div>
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
