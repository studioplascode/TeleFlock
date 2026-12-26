import { CircleAlert, Clock, CornerDownRight, ListPlus, Pencil, RefreshCw, RotateCcw, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { cn, IconButton, spring } from "@/design";
import { usePending } from "../api";
import { pullQueued, unqueue } from "../takeback/actions";
import { useSendWords } from "../transcript/PendingMessages";
import { editSend, retrySend, withdrawSend } from "./outbox";
import { type QueueChip, useQueue } from "./queue";
import { useSendBlock } from "./useSendBlock";

/**
 * The "Queued" strip above the composer: the host's queue plus the messages just sent from here (`useQueue`). omp pulls
 * back only its last queued message (the last steer, else the last follow-up, as its Alt+Up does), so the edit and
 * remove controls sit on that chip alone. A message tf-hostd holds for the session's MCP reload (a failed MCP call's
 * retry, `QueueInfo.afterReload`) goes after all of them, so it comes back first: its chip carries a cancel, and no edit
 * (sent from the composer, it would reach the agent before the reload). One that hasn't left this device yet says why,
 * and is the user's to send, edit or drop.
 */
export function QueueStrip({
  agentKey,
  canPull,
  onCopy,
  onPulled,
}: {
  agentKey: string;
  /** The session's bridge can pull a queued message back (`agent.dequeue`). */
  canPull: boolean;
  /** A chip was clicked: its text goes into the composer. */
  onCopy(text: string): void;
  /** The message was pulled back to be edited. */
  onPulled(text: string): void;
}) {
  const { chips } = useQueue(agentKey);
  const [busy, run] = usePending();
  // Only what the host has can be pulled back from it.
  const taken = chips.map((q) => q.own === undefined || q.own.state === "sent");
  const lastSteer = chips.findLastIndex((q, i) => q.kind === "steer" && taken[i]);
  const lastHeld = chips.findLastIndex((q) => q.kind === "afterReload");
  const popIdx = lastHeld >= 0 ? lastHeld : !canPull ? -1 : lastSteer >= 0 ? lastSteer : taken.lastIndexOf(true);
  /** The chips as they stand, and which one carries the controls: only a change of it moves one (else motion measures the page on every render, each key typed). */
  const row = `${chips.map((c) => c.id).join()}/${popIdx}`;
  const edit = async () => {
    const text = await run(pullQueued(agentKey, false));
    if (text !== null) onPulled(text);
  };
  return (
    <AnimatePresence initial={false}>
      {chips.length > 0 && (
        <motion.div
          // clipped only while the height animates: a chip's touch-hit area reaches past the strip's edges
          initial={{ opacity: 0, height: 0, overflow: "hidden" }}
          animate={{ opacity: 1, height: "auto", overflow: "hidden", transitionEnd: { overflow: "visible" } }}
          exit={{ opacity: 0, height: 0, overflow: "hidden" }}
          className="mb-2 flex flex-wrap items-center gap-1.5 px-1"
          aria-label="Queued messages"
        >
          <span className="mr-0.5 text-[10px] font-extrabold tracking-[0.1em] text-mute-2 uppercase">Queued · {chips.length}</span>
          <AnimatePresence initial={false} mode="popLayout">
            {chips.map((q, i) => (
              <motion.span
                layout
                layoutDependency={row}
                key={q.id}
                initial={{ opacity: 0, scale: 0.8, y: 6 }}
                animate={{ opacity: 1, scale: 1, y: 0, transition: spring.bouncy }}
                exit={{ opacity: 0, scale: 0.85, y: -10, transition: { duration: 0.22 } }}
                // a cluster: each control's hit area meets its neighbours' in the middle of the gap; tight, as the strip wraps
                className="flex max-w-full min-w-0 touch-hit-cluster items-center gap-0.5"
              >
                <Chip agentKey={agentKey} chip={q} last={i === popIdx} others={popIdx >= 0 && i !== popIdx} onCopy={onCopy} />
                {i === popIdx && <PullBack chip={q} busy={busy} onEdit={() => void edit()} onRemove={() => void run(unqueue(agentKey, q.kind === "afterReload"))} />}
              </motion.span>
            ))}
          </AnimatePresence>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

const excerpt = (text: string) => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

/** The controls of the one message omp (or tf-hostd) gives back. */
function PullBack({ chip, busy, onEdit, onRemove }: { chip: QueueChip; busy: boolean; onEdit(): void; onRemove(): void }) {
  if (chip.kind === "afterReload")
    return (
      <IconButton label={`Cancel “${excerpt(chip.text)}”: it won't be sent after the MCP reload`} size="sm" disabled={busy} onClick={onRemove} className="touch-hit-tight">
        <X />
      </IconButton>
    );
  return (
    <>
      <IconButton label={`Pull “${excerpt(chip.text)}” back into the composer to edit it`} size="sm" disabled={busy} onClick={onEdit} className="touch-hit-tight">
        <Pencil />
      </IconButton>
      <IconButton label={`Remove “${excerpt(chip.text)}” from the queue`} size="sm" disabled={busy} onClick={onRemove} className="touch-hit-tight">
        <X />
      </IconButton>
    </>
  );
}

function Chip({ agentKey, chip: q, last, others, onCopy }: { agentKey: string; chip: QueueChip; last: boolean; others: boolean; onCopy(text: string): void }) {
  const held = q.kind === "afterReload";
  const how = q.kind === "steer" ? "Steering: lands mid-turn" : held ? "After the MCP reload: goes once this turn ends and MCP reloaded in this session" : "Follow-up: runs after this turn";
  return (
    <>
      <button
        type="button"
        title={`${how}\n${q.text}\nClick to copy into the composer${others ? "\nOnly the last queued message can be pulled back" : ""}`}
        onClick={() => onCopy(q.text)}
        data-pending={q.own?.state}
        className={cn(
          "focus-ring relative flex max-w-[300px] min-w-0 touch-hit-tight items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1 text-[11.5px] font-semibold shadow-hairline",
          q.kind === "steer" ? "bg-accent/14 text-accent-ink" : "bg-ink/5 text-ink-2",
          (q.own?.state === "sending" || q.own?.state === "waiting") && "opacity-70",
          q.own?.state === "failed" && "bg-error/12 text-error-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_45%,transparent)]",
          last && "shadow-[inset_0_0_0_1px_var(--color-accent)]",
        )}
      >
        <span
          className={cn(
            "flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[9.5px] font-extrabold tracking-wider uppercase",
            q.kind === "steer" ? "bg-accent/25 text-accent-hi" : "bg-ink/8 text-mute",
          )}
        >
          {q.kind === "steer" ? <CornerDownRight className="size-2.5" /> : held ? <RefreshCw className="size-2.5" /> : <ListPlus className="size-2.5" />}
          {q.kind === "steer" ? "steer" : held ? "after reload" : "follow-up"}
        </span>
        <span className="truncate">{q.text}</span>
        <span className="tf-loop size-1.5 shrink-0 animate-breathe rounded-full bg-current opacity-70" aria-hidden />
      </button>
      {q.own && <Unsent agentKey={agentKey} send={q.own} />}
    </>
  );
}

/** Beside the chip of a message that hasn't left this device: why, and what to do with it. */
function Unsent({ agentKey, send }: { agentKey: string; send: NonNullable<QueueChip["own"]> }) {
  const block = useSendBlock(agentKey, "composer");
  const words = useSendWords(agentKey, send, block?.passing ? block : undefined, false);
  if (!words || send.state === "sending") return null;
  const failed = send.state === "failed";
  return (
    <>
      <span role="status" title={words.hint} className={cn("flex min-w-0 items-center gap-1 text-2xs font-semibold", failed ? "text-error-ink" : "text-mute")}>
        {failed ? <CircleAlert className="size-3 shrink-0" /> : <Clock className="size-3 shrink-0" />}
        <span className="line-clamp-2">{words.text}</span>
      </span>
      {failed && (
        <IconButton label="Send again" size="sm" onClick={() => retrySend(send.id)} className="touch-hit-tight">
          <RotateCcw />
        </IconButton>
      )}
      <IconButton label="Edit in the composer" size="sm" onClick={() => editSend(send.id)} className="touch-hit-tight">
        <Pencil />
      </IconButton>
      <IconButton label="Discard" size="sm" onClick={() => withdrawSend(send.id)} className="touch-hit-tight">
        <X />
      </IconButton>
    </>
  );
}
