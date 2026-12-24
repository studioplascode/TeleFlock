import { Undo2 } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { type CoreState, useCore } from "@/core";
import { cn, Tooltip } from "@/design";
import { ACTIONS } from "@/features/shell/vocab";
import { SessionCtx } from "../context";
import { undoMessage, useUndoPending } from "./actions";
import { undoOffer } from "./words";

/** How long Undo shows by itself after a message was sent; later it shows on hover and focus. */
const JUST_SENT_MS = 60_000;

/** Row `id` is the message that can be taken back, on a host that is there. */
function offered(s: CoreState, key: string, id: string): boolean {
  const a = s.agents[key];
  if (!a || s.status[a.hostId]?.phase !== "online") return false;
  const offer = undoOffer(a);
  return offer?.kind === "message" && offer.id === id;
}

function useJustSent(at: number): boolean {
  const [fresh, setFresh] = useState(() => Date.now() - at < JUST_SENT_MS);
  useEffect(() => {
    if (!fresh) return;
    // At most the whole time, should the host's clock be ahead.
    const t = setTimeout(() => setFresh(false), Math.min(at + JUST_SENT_MS - Date.now(), JUST_SENT_MS));
    return () => clearTimeout(t);
  }, [at, fresh]);
  return fresh;
}

/**
 * "Undo" on the user's newest message (row `id`, sent at `at`), in the line above it inside a `group/msg`: quiet, there
 * by itself for a minute after sending and on touch screens, else on hover and focus. Nothing on a message that can't
 * be taken back.
 */
export function UndoMessage({ id, at }: { id: string; at: number }) {
  const session = useContext(SessionCtx);
  const can = useCore((s) => !!session && offered(s, session.key, id));
  const undoing = useUndoPending(session?.key ?? "");
  const fresh = useJustSent(at);
  if (!session || !can) return null;
  return (
    <Tooltip content={ACTIONS.undoMessage.description}>
      <button
        type="button"
        data-find-skip
        disabled={undoing}
        onClick={() => void undoMessage(session.key, id)}
        className={cn(
          "pressable focus-ring flex h-5 shrink-0 items-center gap-1 rounded-xs px-1 text-[11px] font-bold text-mute transition-opacity hover:text-ink focus-visible:opacity-100 [@media(pointer:coarse)]:-my-1.5 [@media(pointer:coarse)]:h-8 [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:opacity-100",
          !fresh && !undoing && "opacity-0 group-hover/msg:opacity-100",
        )}
      >
        <Undo2 className="size-3" aria-hidden />
        {undoing ? "Undoing…" : "Undo"}
      </button>
    </Tooltip>
  );
}
