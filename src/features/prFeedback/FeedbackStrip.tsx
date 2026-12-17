import { MessageSquareText, Pause, Pencil, Play, Send, ShieldAlert, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { openLink, useAgent } from "@/core";
import type { PrFeedbackItem } from "@/core/gen";
import { Button, cn, IconButton, spring, Tooltip } from "@/design";
import { dismissFeedback, editFeedback, pauseAutoSend, sendFeedback, useAgentFeedback } from "./api";
import { autoLine, excerpt, label, pullRef, trustNote } from "./model";

/**
 * Above the composer: outside feedback on the agent's pull requests that waits for the user, one
 * chip each (`💬 @alice · src/url.ts:42`) with Send · Edit · Dismiss, Send all, and auto-send's
 * rounds with Pause / Resume while auto-send is on for one of its pull requests. Nothing shows while
 * nothing waits and auto-send hasn't acted (tf-hostd ≥ 0.10.0 with PR feedback on, §6.36).
 */
export function FeedbackStrip({ hostId, agentId, agentKey, onEdit }: { hostId: string; agentId: string; agentKey: string; onEdit(text: string): void }) {
  const { items, pulls } = useAgentFeedback(hostId, agentId);
  const parked = useAgent(agentKey)?.parked != null;
  const [busy, setBusy] = useState<string | null>(null);
  const auto = pulls.filter((p) => p.autoSend && (p.rounds > 0 || p.paused || items.some((i) => i.number === p.number && i.repo === p.repo)));
  const run = async (key: string, task: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };
  const edit = (ids: string[], key: string) =>
    run(key, async () => {
      const text = await editFeedback(hostId, agentId, ids);
      if (text) onEdit(text);
    });
  const send = parked ? "Revive & address" : "Send";
  return (
    <AnimatePresence initial={false}>
      {(items.length > 0 || auto.length > 0) && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          data-testid="pr-feedback"
          aria-label="PR feedback"
          className="mb-2 flex flex-col gap-1.5 overflow-hidden px-1"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="flex items-center gap-1 text-[10px] font-extrabold tracking-[0.1em] text-mute-2 uppercase">
              <MessageSquareText className="size-3" aria-hidden />
              PR feedback{items.length > 0 ? ` · ${items.length}` : ""}
            </span>
            {auto.map((p) => (
              <span key={`${p.repo}#${p.number}`} className="flex min-w-0 items-center gap-1 text-[11px] font-semibold text-mute">
                <span className="truncate">{autoLine(p)}</span>
                <IconButton
                  label={p.paused ? `Resume auto-send on ${pullRef(p)}` : `Pause auto-send on ${pullRef(p)}`}
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void run(`pause:${p.number}`, () => pauseAutoSend(hostId, p, !p.paused))}
                >
                  {p.paused ? <Play /> : <Pause />}
                </IconButton>
              </span>
            ))}
            {items.length > 1 && (
              <Button size="sm" variant="secondary" className="ml-auto" loading={busy === "all"} disabled={busy !== null} onClick={() => void run("all", () => sendFeedback(hostId, agentId, [], parked))}>
                {parked ? "Revive & address all" : `Send all ${items.length}`}
              </Button>
            )}
          </div>
          {items.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <AnimatePresence initial={false} mode="popLayout">
                {items.map((i) => (
                  <Chip
                    key={i.id}
                    item={i}
                    busy={busy}
                    sendLabel={send}
                    onSend={() => void run(i.id, () => sendFeedback(hostId, agentId, [i.id], parked))}
                    onEdit={() => void edit([i.id], `edit:${i.id}`)}
                    onDismiss={() => void run(`x:${i.id}`, () => dismissFeedback(hostId, agentId, [i.id]))}
                  />
                ))}
              </AnimatePresence>
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Chip({ item, busy, sendLabel, onSend, onEdit, onDismiss }: { item: PrFeedbackItem; busy: string | null; sendLabel: string; onSend(): void; onEdit(): void; onDismiss(): void }) {
  const note = trustNote(item);
  const name = label(item);
  return (
    <motion.span
      layout
      initial={{ opacity: 0, scale: 0.85, y: 6 }}
      animate={{ opacity: 1, scale: 1, y: 0, transition: spring.bouncy }}
      exit={{ opacity: 0, scale: 0.85, y: -8, transition: { duration: 0.2 } }}
      data-untrusted={item.trusted ? undefined : true}
      className={cn(
        "flex max-w-full min-w-0 items-center gap-0.5 rounded-full py-0.5 pr-0.5 pl-2.5 text-[11.5px] font-semibold shadow-hairline",
        item.trusted ? "bg-accent/12 text-accent-ink" : "bg-warn/12 text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]",
      )}
    >
      <Tooltip
        content={
          <span className="flex flex-col gap-1 font-normal">
            <span className="font-bold">
              {pullRef(item)}
              {item.title ? ` · ${item.title}` : ""}
            </span>
            <span>{excerpt(item.text, 220)}</span>
            {item.held && <span className="text-mute">Auto-send stopped for this pull request: it waits for you.</span>}
            {note && <span className="text-warn">{note}</span>}
          </span>
        }
      >
        <button type="button" onClick={() => openLink(item.url)} className="flex min-w-0 items-center gap-1 rounded-sm text-left focus-ring">
          {!item.trusted && <ShieldAlert className="size-3 shrink-0 text-warn" aria-label="From outside the repository" />}
          {item.held && <Pause className="size-3 shrink-0 text-mute" aria-label="Auto-send stopped" />}
          <span className="max-w-[260px] truncate">{name}</span>
        </button>
      </Tooltip>
      <IconButton label={`${sendLabel}: ${name}`} size="sm" disabled={busy !== null} onClick={onSend}>
        <Send />
      </IconButton>
      <IconButton label={`Edit in the composer: ${name}`} size="sm" disabled={busy !== null} onClick={onEdit}>
        <Pencil />
      </IconButton>
      <IconButton label={`Dismiss: ${name}`} size="sm" disabled={busy !== null} onClick={onDismiss}>
        <X />
      </IconButton>
    </motion.span>
  );
}
