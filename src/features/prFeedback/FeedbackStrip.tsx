import { ChevronDown, ExternalLink, EyeOff, FileText, MessageSquareText, Pause, Pencil, Play, Send, ShieldAlert, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { openLink, useAgent } from "@/core";
import type { PrFeedbackItem } from "@/core/gen";
import { Button, cn, IconButton, Popover, PopoverClose, PopoverContent, PopoverTrigger, spring, useIsMobile, useNow, useSideways } from "@/design";
import { dismissFeedback, editFeedback, maySend, pauseAutoSend, sendFeedback, useAgentFeedback } from "./api";
import { FullTextDialog } from "./FullText";
import { asideLine, autoLine, chipGroups, clock, excerpt, goesLine, groupLabel, mineNote, onPull, ownPostLine, pullRef, reviveLabel, shown, sources, strippedNote, stripTitle, trustNote, writer } from "./model";

/** Chips the strip shows before the rest folds into "N more"; on a phone turned sideways they all fold away. */
const PHONE_CHIPS = 2;
const DESKTOP_CHIPS = 4;

/**
 * Above the composer: outside feedback on the agent's pull requests, and new comments on the issues it
 * was started from, that wait for the user: one chip each (`💬 @alice · src/url.ts:42`; an issue's
 * comments by one author a few minutes apart as one, `💬 @you · 23:31`; another agent's post
 * `💬 posted by ana · 23:32`) with Send · Edit · Dismiss, Send all (exactly the chips the strip holds:
 * what arrives meanwhile keeps waiting), and auto-send's rounds with Pause / Resume while auto-send is on for
 * one of its pull requests or issues. What auto-send took shows with when it goes by itself (`goes by
 * itself in ≈3 min`) and Pause in place of Send, and counts nowhere as waiting for the user. Chips name
 * their pull request or issue (`#412`) when the strip holds more than one. A chip opens its details:
 * where, what it says, why it needs a tap, Full text (the whole message the agent gets, as plain text)
 * and Open on the forge. What only looks like the agent's own post waits hidden behind
 * "Looks like an agent's own post · Show"; what was put aside because too many waited is counted
 * ("12 older outsider comments set aside"). Many chips fold into "N more", so the transcript keeps its room (Send all
 * then names what needs a check among the folded ones); while a phone's keyboard is up only the title line stays.
 * Nothing shows while nothing waits and auto-send hasn't acted (tf-hostd ≥ 0.10.0 with PR feedback on, §6.36).
 */
export function FeedbackStrip({ hostId, agentId, agentKey, onEdit }: { hostId: string; agentId: string; agentKey: string; onEdit(text: string): void }) {
  const { items: all, pulls, aside } = useAgentFeedback(hostId, agentId);
  const agent = useAgent(agentKey);
  const parked = agent?.parked != null;
  const mobile = useIsMobile();
  const sideways = useSideways();
  const cap = sideways ? 0 : mobile ? PHONE_CHIPS : DESKTOP_CHIPS;
  const [busy, setBusy] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const items = shown(all, reveal);
  const hidden = reveal ? undefined : ownPostLine(all);
  const setAside = asideLine(aside);
  const auto = pulls.filter((p) => p.autoSend && (p.rounds > 0 || p.paused || all.some((i) => onPull(i, p))));
  const groups = chipGroups(items);
  /** The chips as they stand: only a change of it moves one (else motion measures the page on every render, each key typed). */
  const row = groups.map((g) => `${g[0]!.id}×${g.length}`).join();
  const chips = unfolded ? groups : groups.slice(0, cap);
  const folded = groups.slice(chips.length).flat();
  const waiting = items.filter((i) => !i.auto);
  const sendable = groups.filter((g) => !g[0]!.auto);
  const named = sources(items) > 1;
  const now = useNow(30_000);
  /** The chip whose Full text is open: its comments, and whether it is the user's to send. */
  const [full, setFull] = useState<{ group: PrFeedbackItem[]; send: boolean } | null>(null);
  const run = async (key: string, task: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };
  const sendAll = async () => {
    // untrusted comments nobody sees among the chips: said first
    if (folded.some((i) => !i.auto && !i.trusted) && !(await maySend(waiting, agent?.name ?? agentId))) return;
    await run("all", () =>
      sendFeedback(
        hostId,
        agentId,
        waiting.map((i) => i.id),
        parked,
      ),
    );
  };
  const edit = (ids: string[], key: string) =>
    run(key, async () => {
      const text = await editFeedback(hostId, agentId, ids);
      if (text) onEdit(text);
    });
  return (
    <AnimatePresence initial={false}>
      {(all.length > 0 || auto.length > 0) && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          data-testid="pr-feedback"
          aria-label={stripTitle(all, auto)}
          className="mb-2 flex flex-col gap-1.5 overflow-hidden px-1"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="flex items-center gap-1 text-[10px] font-extrabold tracking-[0.1em] text-mute-2 uppercase">
              <MessageSquareText className="size-3" aria-hidden />
              {stripTitle(all, auto)}
              {waiting.length > 0 ? ` · ${waiting.length}` : ""}
            </span>
            {auto.map((p) => (
              <span key={`${p.issue ? "i" : "p"}:${p.repo}#${p.number}`} className="flex min-w-0 items-center gap-1 text-[11px] font-semibold text-mute kb:hidden">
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
            {groups.length > cap && (
              <button
                type="button"
                aria-expanded={unfolded}
                onClick={() => setUnfolded(!unfolded)}
                className="relative flex touch-hit items-center gap-1 rounded-sm text-[11px] font-bold text-accent-ink pressable focus-ring kb:hidden"
              >
                {folded.some((i) => !i.trusted) && <ShieldAlert className="size-3 shrink-0 text-warn" aria-label="Some need your check" />}
                {unfolded ? "Fewer" : cap > 0 ? `${groups.length - cap} more` : "Show"}
                <ChevronDown className={cn("size-3 shrink-0 transition-transform", unfolded && "rotate-180")} aria-hidden />
              </button>
            )}
            {sendable.length > 1 && (
              <Button size="sm" variant="secondary" className="ml-auto" loading={busy === "all"} disabled={busy !== null} onClick={() => void sendAll()}>
                {parked ? `${reviveLabel(waiting)} all` : `Send all ${waiting.length}`}
              </Button>
            )}
          </div>
          {(hidden || setAside) && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold text-mute kb:hidden">
              {hidden && (
                <span className="flex items-center gap-1" data-testid="pr-feedback-own-post">
                  <EyeOff className="size-3 shrink-0" aria-hidden />
                  {hidden}
                  <span aria-hidden>·</span>
                  <button type="button" className="rounded-sm text-accent-ink underline-offset-2 hover:underline focus-ring" onClick={() => setReveal(true)}>
                    Show
                  </button>
                </span>
              )}
              {setAside && <span data-testid="pr-feedback-aside">{setAside}</span>}
            </div>
          )}
          {chips.length > 0 && (
            <motion.div layoutScroll className={cn("flex flex-wrap items-center gap-1.5 kb:hidden", unfolded && "max-h-[40dvh] overflow-y-auto overscroll-contain")}>
              {/* folded and unfolded each its own list: chips move for what comes and goes, not for that */}
              <AnimatePresence key={String(unfolded)} initial={false} mode="popLayout">
                {chips.map((g) => {
                  const ids = g.map((i) => i.id);
                  const first = g[0]!;
                  const thread = first.auto ? pulls.find((p) => onPull(first, p)) : undefined;
                  return (
                    <Chip
                      key={first.id}
                      row={row}
                      group={g}
                      named={named}
                      busy={busy}
                      sendLabel={parked ? reviveLabel(g) : "Send"}
                      goes={first.auto ? goesLine(first, now) : undefined}
                      onPause={thread ? () => void run(`pause:${first.id}`, () => pauseAutoSend(hostId, thread, true)) : undefined}
                      onSend={() => void run(first.id, () => sendFeedback(hostId, agentId, ids, parked))}
                      onEdit={() => void edit(ids, `edit:${g[0]!.id}`)}
                      onDismiss={() => void run(`x:${g[0]!.id}`, () => dismissFeedback(hostId, agentId, ids))}
                      onFullText={() => setFull({ group: g, send: !first.auto })}
                    />
                  );
                })}
              </AnimatePresence>
            </motion.div>
          )}
          {full && (
            <FullTextDialog
              hostId={hostId}
              agentId={agentId}
              agentName={full.group[0]!.agentName}
              ids={full.group.map((i) => i.id)}
              sendLabel={parked ? reviveLabel(full.group) : "Send"}
              onSend={full.send ? () => sendFeedback(hostId, agentId, full.group.map((i) => i.id), parked) : undefined}
              onClose={() => setFull(null)}
            />
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** The chip's details: where, what it says (each comment of a batch), and why it needs a tap. */
function ChipTip({ group }: { group: PrFeedbackItem[] }) {
  const first = group[0]!;
  const note = trustNote(first);
  return (
    <span className="flex flex-col gap-1 text-xs font-normal">
      <span className="font-bold">
        {first.issue ? `Issue ${pullRef(first)}` : pullRef(first)}
        {first.title ? ` · ${first.title}` : ""}
      </span>
      {group.length === 1 ? (
        <span>{excerpt(first.text, 220)}</span>
      ) : (
        group.map((i) => (
          <span key={i.id} className="flex gap-1.5">
            <span className="shrink-0 font-mono text-mute">{clock(i.at)}</span>
            <span className="min-w-0">{excerpt(i.text, 140)}</span>
          </span>
        ))
      )}
      {first.edited && <span className="text-mute">{writer(first)} edited a comment the agent has: it gets the new text.</span>}
      {first.mine && !first.postedBy && <span className="text-mute">{mineNote(first)}.</span>}
      {first.ownPost && <span className="text-mute">Looks like the agent's own post: it waits here, never sent by itself.</span>}
      {first.held && <span className="text-mute">Auto-send stopped for this {first.issue ? "issue" : "pull request"}: it waits for you.</span>}
      {first.auto && <span className="text-mute">Auto-send took it: it goes to the agent by itself; if the agent can't take it for two minutes, it waits for you. Pause keeps it for you.</span>}
      {strippedNote(first) && <span className="text-mute">{strippedNote(first)}</span>}
      {note && <span className="text-warn">{note}</span>}
    </span>
  );
}

function Chip({
  row,
  group,
  named,
  busy,
  sendLabel,
  goes,
  onSend,
  onPause,
  onEdit,
  onDismiss,
  onFullText,
}: {
  /** The strip's chips, in order: when it changes, this one may have to move. */
  row: string;
  group: PrFeedbackItem[];
  named: boolean;
  busy: string | null;
  sendLabel: string;
  /** Auto-send took it: when it goes by itself (Pause in place of Send). */
  goes?: string;
  onSend(): void;
  onPause?: () => void;
  onEdit(): void;
  onDismiss(): void;
  onFullText(): void;
}) {
  const first = group[0]!;
  const name = groupLabel(group, named);
  const site = first.forge === "gitlab" ? "GitLab" : "GitHub";
  return (
    <motion.span
      layout
      layoutDependency={row}
      initial={{ opacity: 0, scale: 0.85, y: 6 }}
      animate={{ opacity: 1, scale: 1, y: 0, transition: spring.bouncy }}
      exit={{ opacity: 0, scale: 0.85, y: -8, transition: { duration: 0.2 } }}
      data-untrusted={first.trusted ? undefined : true}
      className={cn(
        // a cluster: each button's hit area meets its neighbours' in the middle of the gap; tight, as the chips wrap
        "flex max-w-full min-w-0 touch-hit-cluster items-center gap-0.5 rounded-full py-0.5 pr-0.5 pl-2.5 text-[11.5px] font-semibold shadow-hairline",
        first.trusted ? "bg-accent/12 text-accent-ink" : "bg-warn/12 text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]",
      )}
    >
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" aria-label={`${name}: details`} className="relative flex min-w-0 touch-hit-tight items-center gap-1 rounded-sm text-left focus-ring">
            {!first.trusted && <ShieldAlert className="size-3 shrink-0 text-warn" aria-label={first.postedBy ? "Another agent's post" : "From outside the repository"} />}
            {first.held && <Pause className="size-3 shrink-0 text-mute" aria-label="Auto-send stopped" />}
            <span className="max-w-[260px] truncate">{name}</span>
            {goes && <span className="shrink-0 font-normal text-mute">· {goes}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="flex w-[min(360px,calc(100vw-24px))] flex-col gap-2.5" data-testid="pr-feedback-chip-details">
          <ChipTip group={group} />
          <div className="flex flex-wrap gap-1.5">
            <PopoverClose asChild>
              <Button size="sm" variant="secondary" icon={<FileText />} onClick={onFullText}>
                Full text
              </Button>
            </PopoverClose>
            <Button size="sm" variant="ghost" icon={<ExternalLink />} onClick={() => openLink(first.url)}>
              Open on {site}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {goes && onPause ? (
        <IconButton label={`Pause auto-send: ${name}`} size="sm" disabled={busy !== null} onClick={onPause} className="touch-hit-tight">
          <Pause />
        </IconButton>
      ) : (
        <IconButton label={`${sendLabel}: ${name}`} size="sm" disabled={busy !== null} onClick={onSend} className="touch-hit-tight">
          <Send />
        </IconButton>
      )}
      <IconButton label={`Edit in the composer: ${name}`} size="sm" disabled={busy !== null} onClick={onEdit} className="touch-hit-tight">
        <Pencil />
      </IconButton>
      <IconButton label={`Dismiss: ${name}`} size="sm" disabled={busy !== null} onClick={onDismiss} className="touch-hit-tight">
        <X />
      </IconButton>
    </motion.span>
  );
}
