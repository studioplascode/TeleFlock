import { AlertTriangle, Brain, Check, ChevronDown, CircleAlert, Copy, CornerDownRight, Info, Layers, Repeat2, Sparkles } from "lucide-react";
import { memo, useContext, useMemo, useState } from "react";
import { getSessionItem, getTranscript, ircOf, useAgent, useCore, useSessionItem, useSettings } from "@/core";
import type { CompactionItem, ImageRef, ModeItem, NoticeItem, ThinkingItem, ToolItem, TranscriptItem, UserItem, UserRun } from "@/core/gen";
import { cn, Elapsed, formatCompact, formatElapsed, formatUsd, Lightbox, LightboxTrigger, LogoMark, Shimmer, Tooltip, useNow } from "@/design";
import { useHerdrFreeze } from "@/features/hosts/HerdrControls";
import { SessionCtx } from "../context";
import { UndoMessage } from "../takeback/UndoMessage";
import { IrcBubble, IrcSelfCtx } from "../irc/IrcBubble";
import { Markdown } from "../markdown/Markdown";
import { useCopy } from "../markdown/CodeBlock";
import { type AgentText, type MessageSource, carriesCopy, messageMarkdown } from "./messageMarkdown";
import { useOpenOnFind } from "../find/reveal";
import { ImagePlaceholder, useImageSources, useOriginal } from "../lib/images";
import { ToolCard } from "../tools/ToolCard";
import { ErrorCard } from "./ErrorCard";
import { retryNoticeText } from "./limitRuns";
import { RefsText } from "@/features/refs/ForgeChip";
import { MakeRuleButton } from "@/features/rules/MakeRule";
import { FormAnswerCard } from "../artifacts/FormAnswerCard";
import { answerOf } from "../artifacts/formSend";

/** `in:<peer>` / `out:<peer>` for IRC rows (consecutive rows with the same key group), else null. */
export function ircThreadKey(item: TranscriptItem | undefined): string | null {
  const m = ircOf(item)?.message;
  return m ? `${m.direction}:${m.peer}` : null;
}

/** A tool call on the gutter timeline (IRC sends render as chat bubbles, the user's own commands as theirs). */
export const isRailTool = (item: TranscriptItem | undefined) => item?.kind === "tool" && item.view?.type !== "irc" && !item.userRun;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const clock = (at: number) => timeFmt.format(at);

export interface RowProps {
  agentKey: string;
  itemId: string;
  /** Neighbours, so runs of tool calls draw one connected timeline in the gutter. */
  prevId?: string;
  nextId?: string;
  /** Draw the gutter timeline (off when there is no gutter, e.g. phones). */
  rail?: boolean;
}

/** Row bound to the store: re-renders only when this item (or a neighbour's kind) changes. */
export const Row = memo(function Row({ agentKey, itemId, prevId, nextId, rail = false }: RowProps) {
  const item = useSessionItem(agentKey, itemId);
  // Read from the store when a message is copied or its first text row is told: no subscription.
  const messages = useMemo<MessageSource>(() => ({ itemOf: (id) => getSessionItem(agentKey, id), items: () => getTranscript(agentKey).items }), [agentKey]);
  // Booleans / short keys only, so a neighbour streaming output never re-renders this row.
  const prevTool = useCore((s) => rail && prevId != null && isRailTool(s.sessions[agentKey]?.items[prevId]));
  const nextTool = useCore((s) => rail && nextId != null && isRailTool(s.sessions[agentKey]?.items[nextId]));
  const prevIrc = useCore((s) => (prevId != null ? ircThreadKey(s.sessions[agentKey]?.items[prevId]) : null));
  const nextIrc = useCore((s) => (nextId != null ? ircThreadKey(s.sessions[agentKey]?.items[nextId]) : null));
  if (!item) return null;
  if (item.kind === "notice" && item.source === "retry") return <RetryNoticeRow agentKey={agentKey} item={item} />;
  const irc = ircThreadKey(item);
  return <ItemRow item={item} rail={rail} up={prevTool} down={nextTool} ircPrev={irc != null && prevIrc === irc} ircNext={irc != null && nextIrc === irc} messages={messages} own />;
});

/**
 * Same row as `Row` for items held outside the store (subagent transcripts). `up`/`down`: the
 * neighbouring rows are tool calls (joins the gutter timeline when `rail`). `ircPrev`/`ircNext`:
 * the neighbouring rows continue this IRC conversation (same peer and direction).
 */
export const ItemRow = memo(function ItemRow({
  item,
  rail = false,
  up = false,
  down = false,
  ircPrev = false,
  ircNext = false,
  messages,
  own = false,
}: {
  item: TranscriptItem;
  rail?: boolean;
  up?: boolean;
  down?: boolean;
  ircPrev?: boolean;
  ircNext?: boolean;
  /** The transcript the item is in, for its "Copy as Markdown" (the agent's messages carry one). */
  messages?: MessageSource;
  /** The session's own transcript (not a subagent's or a past session's): the user's messages offer "Make a rule from this". */
  own?: boolean;
}) {
  const irc = ircOf(item);
  if (irc) return <IrcBubble entry={irc} withPrev={ircPrev} withNext={ircNext} />;
  if (rail && item.kind === "tool" && !item.userRun) return <ToolRow item={item} up={up} down={down} />;
  return <ItemView item={item} messages={messages} own={own} />;
});

const RAIL_DOT: Record<ToolItem["status"], string> = {
  pending: "bg-accent shadow-[0_0_8px_color-mix(in_srgb,var(--color-accent)_90%,transparent)] tf-loop animate-breathe [--tf-breath:1.4s]",
  running: "bg-accent shadow-[0_0_8px_color-mix(in_srgb,var(--color-accent)_90%,transparent)] tf-loop animate-breathe [--tf-breath:1.4s]",
  ok: "bg-mute-2/70",
  error: "bg-error shadow-[0_0_8px_color-mix(in_srgb,var(--color-error)_70%,transparent)]",
  denied: "bg-sun-2",
  aborted: "bg-mute-2/40",
};

/** Tool call with its node on the turn's timeline: consecutive calls read as one connected run. */
function ToolRow({ item, up, down }: { item: ToolItem; up: boolean; down: boolean }) {
  return (
    <div className="relative pl-[var(--tf-gutter,38px)]">
      {up && <span aria-hidden className="absolute -top-3 left-[13.5px] h-[calc(0.75rem+15px)] w-px bg-line-2" />}
      {down && <span aria-hidden className="absolute top-[23px] -bottom-3 left-[13.5px] w-px bg-line-2" />}
      <span aria-hidden className={cn("absolute top-[15.5px] left-[10.5px] size-[7px] rounded-full transition-colors duration-500", RAIL_DOT[item.status])} />
      <ToolCard item={item} />
    </div>
  );
}

/** Pure renderer for one transcript item. */
function ItemView({ item, messages, own = false }: { item: TranscriptItem; messages?: MessageSource; own?: boolean }) {
  switch (item.kind) {
    case "user":
      return <UserRow item={item} own={own} />;
    case "assistant":
      return <AssistantRow item={item} messages={messages} />;
    case "thinking":
      return <ThinkingRow item={item} />;
    case "tool":
      return item.userRun ? (
        <UserRunRow item={item} run={item.userRun} />
      ) : (
        <div className="pl-[var(--tf-gutter,38px)]">
          <ToolCard item={item} />
        </div>
      );
    case "notice":
      return <NoticeRow item={item} />;
    case "compaction":
      return <CompactionRow item={item} />;
    case "mode":
      return <ModeRow item={item} />;
    case "irc": {
      const irc = ircOf(item);
      return irc && <IrcBubble entry={irc} />;
    }
  }
}

/** hostd's collab guest name: prompts it sent without a known device (e.g. before a daemon restart). */
const GUEST_NAME = "TeleFlock";

/** Author chip text: null for prompts from this device (or typed on the host), else the sending device. */
function useForeignAuthor(author: string | undefined): string | null {
  const me = useSettings((s) => s.deviceName);
  if (!author || author === me || author === GUEST_NAME) return null;
  return author;
}

function UserRow({ item, own }: { item: UserItem; own: boolean }) {
  const author = useForeignAuthor(item.author);
  // A form the user answered in a presented page (§3.32 "Forms"): its card, never its text as
  // markup. A subagent's user rows are its parent's prompts, never the user's form answers.
  const inSubagent = useContext(IrcSelfCtx) !== null;
  const answer = inSubagent ? undefined : answerOf(item);
  if (item.synthetic) {
    return (
      <div className="group/msg flex items-center justify-end gap-2">
        {/* a skill the user ran is their message too */}
        {own && <UndoMessage id={item.id} at={item.at} />}
        <SyntheticTurn item={item} />
      </div>
    );
  }
  return (
    <div className="group/msg flex flex-col items-end gap-1 pt-2 max-md:gap-0.5 max-md:pt-0.5">
      <div data-find-skip className="flex items-center gap-2 pr-1 text-[11px] font-bold text-mute-2">
        {own && !answer && <MakeRuleButton text={item.text} />}
        {own && <UndoMessage id={item.id} at={item.at} />}
        {item.steering && (
          <span className="flex items-center gap-1 rounded-full bg-accent/14 px-2 py-0.5 text-[10px] tracking-wider text-accent-hi uppercase" title="Sent while the agent was working">
            <CornerDownRight className="size-3" />
            steer
          </span>
        )}
        {author ? <span className="rounded-full bg-ink/6 px-2 py-0.5 text-[10.5px] text-ink-2 shadow-hairline">{author}</span> : <span>You</span>}
        <span className="font-semibold tabular">{clock(item.at)}</span>
      </div>
      {answer ? (
        <FormAnswerCard id={item.id} answer={answer} />
      ) : (
        <div
          className={cn(
            "max-w-[min(720px,88%)] rounded-[20px] rounded-tr-[8px] px-4 py-2.5 text-[13.5px] leading-[1.55] whitespace-pre-wrap text-ink [overflow-wrap:anywhere] max-md:max-w-[92%] max-md:rounded-[18px] max-md:rounded-tr-[6px] max-md:px-3.5 max-md:py-2",
            item.steering
              ? "bg-[linear-gradient(135deg,color-mix(in_srgb,var(--color-accent)_24%,transparent),color-mix(in_srgb,var(--color-run-2)_16%,transparent))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]"
              : "bg-tile-4 shadow-[inset_0_1px_0_rgb(255_255_255/0.06),var(--shadow-d1)]",
          )}
        >
          <RefsText text={item.text} message />
          {item.images.length > 0 && <UserImages images={item.images} />}
        </div>
      )}
    </div>
  );
}

/**
 * A quick command the user ran in omp's composer (`!`, `!!`, `$`, `$$`, typed there or sent from
 * here): on the user's side, its card under "You ran"; `!!` / `$$` say their output stayed out of
 * the agent's context.
 */
function UserRunRow({ item, run }: { item: ToolItem; run: UserRun }) {
  return (
    <div className="flex flex-col items-end gap-1 pt-2 max-md:gap-0.5 max-md:pt-0.5">
      <div data-find-skip className="flex items-center gap-2 pr-1 text-[11px] font-bold text-mute-2">
        {run.excluded && (
          <span className="rounded-full bg-ink/6 px-2 py-0.5 text-[10px] tracking-wider text-mute uppercase" title="omp kept its output out of the agent's context">
            not in context
          </span>
        )}
        <span>You ran</span>
        <span className="font-semibold tabular">{clock(item.at)}</span>
      </div>
      <div className="w-full max-w-[min(720px,88%)] max-md:max-w-[92%]">
        <ToolCard item={item} />
      </div>
    </div>
  );
}

/**
 * A message's attachments; each opens the lightbox paging through the ones that loaded. The viewer
 * swaps in the full-resolution original of the open one (`ImageRef.original`) once the host sends it.
 */
function UserImages({ images }: { images: ImageRef[] }) {
  // The open attachment by its position in the message: the lightbox pages through loaded images only, so a
  // group index would land on another attachment once an earlier one finishes loading.
  const [open, setOpen] = useState<number | null>(null);
  const sources = useImageSources(images);
  const original = useOriginal(open == null ? undefined : images[open]);
  const group = sources.flatMap((s, i) => {
    if (s.state !== "ready") return [];
    const alt = `attachment ${i + 1}`;
    // The original's size is its own: let the viewer measure it.
    return [i === open && original ? { src: original, alt, at: i } : { src: s.src, alt, width: images[i]?.width, height: images[i]?.height, at: i }];
  });
  const shown = group.findIndex((g) => g.at === open);
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {sources.map((s, i) =>
        s.state === "ready" ? (
          <LightboxTrigger key={i} onClick={() => setOpen(i)}>
            <img src={s.src} alt={`attachment ${i + 1}`} className="max-h-40 rounded-md object-cover shadow-hairline" />
          </LightboxTrigger>
        ) : (
          <ImagePlaceholder key={i} state={s.state} />
        ),
      )}
      <Lightbox images={group} index={shown < 0 ? null : shown} onIndexChange={(g) => setOpen(g == null ? null : (group[g]?.at ?? null))} />
    </div>
  );
}

function SyntheticTurn({ item }: { item: UserItem }) {
  const [open, setOpen] = useState(false);
  useOpenOnFind(item.id, () => setOpen(true));
  return (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      aria-expanded={open}
      className="focus-ring max-w-[min(720px,88%)] rounded-lg bg-ink/[0.025] px-3 py-1.5 text-left text-xs text-mute shadow-hairline hover:bg-ink/[0.04]"
    >
      <span data-find-skip className="flex items-center gap-1.5 font-semibold">
        <Repeat2 className="size-3" />
        {item.author === "advisor" ? "Advisor note" : "System turn"}
        <ChevronDown className={cn("size-3 transition-transform", !open && "-rotate-90")} />
      </span>
      <span className={cn("mt-0.5 block whitespace-pre-wrap", !open && "line-clamp-1")}>{item.text}</span>
    </button>
  );
}

/** "Copy as Markdown" on the header of a message's first text row: the whole omp message, not just this block. */
function CopyMarkdown({ item, messages }: { item: AgentText; messages: MessageSource }) {
  const { copied, copy } = useCopy(() => messageMarkdown(messages.items(), item));
  return (
    <Tooltip content={copied ? "Copied" : "Copy as Markdown"}>
      <button
        type="button"
        onClick={copy}
        aria-label="Copy as Markdown"
        className="pressable focus-ring ml-auto grid size-5 shrink-0 place-items-center rounded-xs text-mute opacity-0 transition-opacity group-hover/msg:opacity-100 hover:text-ink focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:-my-1.5 [@media(pointer:coarse)]:size-8"
      >
        {copied ? <Check className="size-3 text-done" /> : <Copy className="size-3" />}
      </button>
    </Tooltip>
  );
}

function AssistantRow({ item, messages }: { item: AgentText; messages?: MessageSource }) {
  const stopped = item.stopReason && !/^(stop|end_turn|endTurn|toolUse|tool_use|length)$/.test(item.stopReason);
  return (
    <div className="group/msg flex gap-2.5 pt-1 max-md:pt-0">
      <span
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-[10px] bg-run shadow-[0_4px_14px_-4px_color-mix(in_srgb,color-mix(in_srgb,var(--color-accent-lo)_43%,var(--color-run-2))_70%,transparent)]",
          item.streaming && "tf-loop animate-breathe [--tf-breath:1.4s]",
          "max-md:hidden",
        )}
        aria-hidden
      >
        <LogoMark size={16} mono className="text-on-run" title="omp" />
      </span>
      <div className="min-w-0 flex-1">
        <div data-find-skip className="mb-0.5 flex items-center gap-2 text-[11.5px] font-extrabold text-ink">
          omp
          {item.model && <span className="font-mono text-[10.5px] font-semibold text-mute-2">{item.model}</span>}
          <span className="font-semibold text-mute-2 tabular">{clock(item.at)}</span>
          {item.usage && (
            <Tooltip
              content={`${formatCompact(item.usage.input)} in · ${formatCompact(item.usage.output)} out · ${formatCompact(item.usage.cacheRead)} cached`}
            >
              <span tabIndex={0} className="focus-ring rounded-xs font-semibold text-mute-2 tabular">
                {formatUsd(item.usage.costUsd)}
              </span>
            </Tooltip>
          )}
          {messages && carriesCopy(messages.itemOf, item) && <CopyMarkdown item={item} messages={messages} />}
        </div>
        {item.text || item.streaming ? <Markdown text={item.text} streaming={item.streaming} /> : null}
        {item.error && <ErrorCard item={item} />}
        {stopped && !item.error && <div className="mt-1 text-2xs font-semibold text-mute-2">stopped: {item.stopReason}</div>}
      </div>
    </div>
  );
}

function ThinkingRow({ item }: { item: ThinkingItem }) {
  const [open, setOpen] = useState(false);
  useOpenOnFind(item.id, () => setOpen(true));
  // herdr is down: the thought ended with the pane; its timer stops where the outage began
  const frozenAt = useHerdrFreeze(useContext(SessionCtx)?.hostId ?? "");
  const live = item.streaming && frozenAt === undefined;
  const tail = live ? item.text.slice(-420) : "";
  return (
    <div className="pl-[var(--tf-gutter,38px)]">
      <button
        type="button"
        data-find-skip
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        disabled={item.redacted && !live}
        className={cn(
          "focus-ring pressable relative inline-flex touch-hit items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-semibold shadow-hairline",
          live ? "bg-accent/10 text-accent-ink" : "bg-ink/[0.04] text-mute hover:text-ink",
        )}
      >
        {live ? <Brain className="tf-loop size-3 animate-breathe [--tf-breath:1.2s]" /> : <Sparkles className="size-3" />}
        {live ? (
          <Shimmer>
            Thinking… <Elapsed since={item.at} />
          </Shimmer>
        ) : item.redacted ? (
          `Thought${item.durationMs != null ? ` for ${formatElapsed(item.durationMs)}` : ""} · redacted`
        ) : (
          `Thought${item.durationMs != null ? ` for ${formatElapsed(item.durationMs)}` : ""}`
        )}
        {!item.redacted && <ChevronDown className={cn("size-3 transition-transform duration-300", !open && "-rotate-90")} />}
      </button>
      {live && !open && tail && (
        // Three lines: text zoom grows lh (Blink, Android's WebView) or em (WebKitGTK's text-only zoom), the larger is the line.
        <div className="relative mt-1.5 max-h-[max(4.8em,3lh)] overflow-hidden pl-3 text-xs leading-[1.6] text-mute italic [mask-image:linear-gradient(transparent,#000_60%)]">
          <span className="absolute top-0 bottom-0 left-0 w-px bg-accent/40" />
          <div className="flex min-h-[max(4.8em,3lh)] flex-col justify-end whitespace-pre-wrap">{tail}</div>
        </div>
      )}
      {open && !item.redacted && (
        <div className="mt-1.5 border-l border-accent/30 pl-3 text-[12.5px] text-mute italic">
          <Markdown text={item.text} streaming={live} className="text-[12.5px] text-mute" />
        </div>
      )}
    </div>
  );
}

const NOTICE_TONE: Record<NoticeItem["level"], { icon: typeof Info; cls: string }> = {
  info: { icon: Info, cls: "bg-ink/[0.03] text-mute" },
  warn: { icon: AlertTriangle, cls: "bg-warn/[0.08] text-warn-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_25%,transparent)]" },
  error: { icon: CircleAlert, cls: "bg-error/[0.08] text-error-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_30%,transparent)]" },
};

/** omp's "Retrying (n/m) in Xs" notice with a live countdown while that retry is the one omp waits for. */
function RetryNoticeRow({ agentKey, item }: { agentKey: string; item: NoticeItem }) {
  const wait = useAgent(agentKey)?.omp?.retry;
  const now = useNow(wait ? 1000 : null);
  return <NoticeRow item={item} text={retryNoticeText(item.text, wait, now)} />;
}

function NoticeRow({ item, text = item.text }: { item: NoticeItem; text?: string }) {
  const tone = NOTICE_TONE[item.level];
  const Icon = tone.icon;
  return (
    <div className="pl-[var(--tf-gutter,38px)]">
      <div role={item.level === "error" ? "alert" : undefined} className={cn("flex items-start gap-2 rounded-md px-3 py-1.5 text-xs shadow-hairline", tone.cls)}>
        <Icon className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 whitespace-pre-wrap">{text}</span>
        {item.source && <span className="shrink-0 font-mono text-[10.5px] opacity-70">{item.source}</span>}
      </div>
    </div>
  );
}

function CompactionRow({ item }: { item: CompactionItem }) {
  const [open, setOpen] = useState(false);
  useOpenOnFind(item.id, () => setOpen(true));
  return (
    <div className="py-1">
      <button type="button" data-find-skip onClick={() => setOpen((o) => !o)} aria-expanded={open} className="focus-ring group/cmp relative flex w-full touch-hit-tight items-center gap-3 rounded-md text-left">
        <span className="h-px flex-1 bg-gradient-to-r from-transparent to-review/40" />
        <span className="flex items-center gap-1.5 rounded-full bg-review/10 px-3 py-1 text-[11px] font-bold text-review shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-review)_30%,transparent)]">
          <Layers className="size-3" />
          Compacted{item.tokensBefore != null && ` · ${formatCompact(item.tokensBefore)} tokens`}
          <ChevronDown className={cn("size-3 transition-transform", !open && "-rotate-90")} />
        </span>
        <span className="h-px flex-1 bg-gradient-to-l from-transparent to-review/40" />
      </button>
      {open && <Markdown text={item.summary} className="mx-auto mt-2 max-w-[760px] rounded-lg bg-ink/[0.025] px-4 py-3 text-[12.5px] shadow-hairline" />}
    </div>
  );
}

function ModeRow({ item }: { item: ModeItem }) {
  return (
    <div className="flex items-center gap-3 py-0.5 text-[11px] font-semibold text-mute-2">
      <span className="h-px flex-1 bg-line" />
      <span className="max-w-[70%] truncate">{item.text}</span>
      <span data-find-skip className="font-normal tabular">{clock(item.at)}</span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}
