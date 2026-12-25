import { CircleAlert, Clock, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { parseAgentKey, useHostSilence } from "@/core";
import { cn, Spinner } from "@/design";
import { useHostName } from "@/features/hosts/HerdrControls";
import { RefsText } from "@/features/refs/ForgeChip";
import { editSend, retrySend, withdrawSend } from "../composer/outbox";
import { type PendingSend, useQueue } from "../composer/queue";
import type { SendBlock } from "../composer/sendBlock";
import { useSendBlock } from "../composer/useSendBlock";
import { clock, userBubble } from "./rows";

/** A message on its way this long says so: on a host that answers at once nothing flashes. */
const SAY_AFTER_MS = 600;

function useLate(since: number): boolean {
  const [late, setLate] = useState(() => Date.now() - since >= SAY_AFTER_MS);
  useEffect(() => {
    if (late) return;
    const timer = setTimeout(() => setLate(true), Math.max(0, since + SAY_AFTER_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [late, since]);
  return late;
}

/** What to say about a message that isn't there yet: why it waits, that it goes, why it didn't. Null: nothing yet. */
export function useSendWords(agentKey: string, send: PendingSend, block: SendBlock | undefined, behind: boolean): { text: string; hint?: string; tone: "wait" | "going" | "failed" } | null {
  const { hostId } = parseAgentKey(agentKey);
  const silent = useHostSilence(hostId) !== undefined;
  const hostName = useHostName(hostId);
  const late = useLate(send.at);
  if (send.state === "failed") return { text: send.error?.title ?? "Not sent", hint: send.error?.hint, tone: "failed" };
  if (!late || send.state === "sent") return null;
  if (block) return { text: `Waiting: ${block.why}`, tone: "wait" };
  if (silent) return { text: `${hostName} isn't answering. It goes out as soon as it does.`, tone: "wait" };
  if (send.state === "sending") return { text: "Sending…", tone: "going" };
  return { text: behind ? "Waiting for the message before it" : "Waiting to try again", tone: "wait" };
}

function Act({ icon, label, onClick, danger }: { icon: ReactNode; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "pressable focus-ring relative touch-hit-tight inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11.5px] font-bold hover:bg-ink/6 [&_svg]:size-3",
        danger ? "text-mute hover:text-error-ink" : "text-ink-2 hover:text-ink",
      )}
    >
      {icon}
      {label}
    </button>
  );
}

/** What the user can do with a message that hasn't gone out. */
export function SendActions({ send }: { send: PendingSend }) {
  if (send.state !== "failed" && send.state !== "waiting") return null;
  return (
    <span className="flex touch-hit-cluster items-center gap-0.5">
      {send.state === "failed" && <Act icon={<RotateCcw />} label="Send" onClick={() => retrySend(send.id)} />}
      <Act icon={<Pencil />} label="Edit" onClick={() => editSend(send.id)} />
      <Act icon={<Trash2 />} label="Discard" danger onClick={() => withdrawSend(send.id)} />
    </span>
  );
}

function PendingMessage({ agentKey, send, block, behind }: { agentKey: string; send: PendingSend; block: SendBlock | undefined; behind: boolean }) {
  const words = useSendWords(agentKey, send, block, behind);
  return (
    <div data-pending={send.state} className="flex flex-col items-end gap-1 pt-2 max-md:gap-0.5 max-md:pt-0.5">
      <div className="flex items-center gap-2 pr-1 text-[11px] font-bold text-mute-2">
        <span>You</span>
        <span className="font-semibold tabular">{clock(send.at)}</span>
      </div>
      <div className={cn(userBubble(false), "transition-opacity", send.state === "failed" ? "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_45%,transparent)]" : words && "opacity-70")}>
        <RefsText text={send.text} message />
        {send.images.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {send.images.map((img, i) => (
              <img key={i} src={img.preview} alt={`attachment ${i + 1}`} className="max-h-40 rounded-md object-cover shadow-hairline" />
            ))}
          </div>
        )}
      </div>
      {words && (
        <div className="flex max-w-[min(720px,88%)] flex-wrap items-center justify-end gap-x-2 gap-y-0.5 max-md:max-w-[92%]">
          <span role="status" className={cn("flex min-w-0 items-center gap-1.5 text-2xs font-semibold", words.tone === "failed" ? "text-error-ink" : "text-mute")}>
            {words.tone === "failed" ? <CircleAlert className="size-3 shrink-0" /> : words.tone === "going" ? <Spinner size={11} /> : <Clock className="size-3 shrink-0" />}
            <span className="min-w-0">
              {words.text}
              {words.hint && <span className="text-mute"> {words.hint}</span>}
            </span>
          </span>
          <SendActions send={send} />
        </div>
      )}
    </div>
  );
}

/**
 * The messages sent from here that start a turn of their own, until their rows land: at the end of the transcript from
 * the key press on, looking as their rows will. One that can't go out yet says why, and can be taken back.
 */
export function PendingMessages({ agentKey }: { agentKey: string }) {
  const { turns } = useQueue(agentKey);
  const block = useSendBlock(agentKey, "composer");
  if (turns.length === 0) return null;
  return (
    <div className="flex flex-col gap-3 pt-3 max-md:gap-2 max-md:pt-2">
      {turns.map((p, i) => (
        <PendingMessage key={p.id} agentKey={agentKey} send={p} block={block?.passing ? block : undefined} behind={i > 0} />
      ))}
    </div>
  );
}
