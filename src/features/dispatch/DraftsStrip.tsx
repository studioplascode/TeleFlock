import { FilePen, Pencil, Send, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { drafts as composerDrafts } from "@/core";
import { cn, spring } from "@/design";
import { type DispatchDraft, useDispatch } from "./store";

const NONE: readonly DispatchDraft[] = [];

/**
 * Above the task box: the thread's unsent drafts, follow-ups agents left for later (§6.31). Send
 * dispatches one as it stands; Edit moves it into the task box (after what is typed there); ✕
 * drops it. Nothing shows while the thread has none.
 */
export function DraftsStrip({
  threadKey,
  draftKey,
  onSend,
  onEdited,
  disabled,
  mobile,
}: {
  threadKey: string | null;
  /** The task box's draft. */
  draftKey: string;
  /** Sends one task (false: refused, the draft stays). */
  onSend(text: string): boolean;
  /** The text went into the task box: focus it. */
  onEdited(): void;
  disabled?: boolean;
  mobile: boolean;
}) {
  const list = useDispatch((s) => (threadKey ? (s.drafts[threadKey] ?? NONE) : NONE));
  const [open, setOpen] = useState(true);
  if (!threadKey || list.length === 0) return null;
  const remove = (id: string) => useDispatch.getState().removeDraft(threadKey, id);
  const btn = cn("pressable focus-ring grid shrink-0 place-items-center rounded-sm text-mute hover:bg-ink/6 hover:text-ink disabled:opacity-50", mobile ? "size-9" : "size-7");
  return (
    <section aria-label="Drafts" data-testid="dispatch-drafts" className={cn("mb-2 rounded-lg bg-tile-2/80 shadow-[inset_0_0_0_1px_var(--color-line)]", mobile ? "px-2.5 py-2" : "px-3 py-2")}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="pressable focus-ring flex w-full items-center gap-1.5 rounded-xs text-left text-[11px] font-extrabold tracking-wide text-mute">
        <FilePen className="size-3.5 text-accent-hi" aria-hidden />
        {list.length === 1 ? "1 draft" : `${list.length} drafts`}
        <span className="font-semibold text-mute-2">· left for later, not sent yet</span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.ul
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={spring.snappy}
            className={cn("flex flex-col overflow-hidden", mobile ? "max-h-[34dvh] overflow-y-auto" : "max-h-48 overflow-y-auto")}
          >
            {list.map((d) => (
              <li key={d.id} className="flex min-w-0 items-start gap-1 border-t border-line pt-1.5 first:mt-1.5 [&:not(:first-child)]:mt-1.5">
                {/* Margin, not padding: a clamped box clips at its padding edge, so padding would show the next line's top. */}
                <p className={cn("my-1 min-w-0 flex-1 leading-snug whitespace-pre-line text-ink", mobile ? "line-clamp-3 text-sm" : "line-clamp-2 text-xs")} title={d.text}>
                  {d.text.replace(/\n{2,}/g, "\n")}
                </p>
                <button
                  type="button"
                  className={btn}
                  aria-label="Edit in the task box"
                  title="Edit in the task box"
                  onClick={() => {
                    const cur = composerDrafts.get(draftKey).trimEnd();
                    composerDrafts.set(draftKey, cur ? `${cur}\n\n${d.text}` : d.text);
                    remove(d.id);
                    onEdited();
                  }}
                >
                  <Pencil className="size-3.5" />
                </button>
                <button type="button" className={btn} aria-label="Delete draft" title="Delete draft" onClick={() => remove(d.id)}>
                  <X className="size-3.5" />
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  className={cn(btn, "bg-accent text-on-accent hover:bg-accent-hi hover:text-on-accent")}
                  aria-label="Send this task"
                  title="Send this task"
                  onClick={() => {
                    if (onSend(d.text)) remove(d.id);
                  }}
                >
                  <Send className="size-3.5" />
                </button>
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </section>
  );
}
