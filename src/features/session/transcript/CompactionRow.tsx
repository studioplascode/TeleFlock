import { AlertTriangle, ArrowLeftRight, Camera, ChevronDown, ChevronRight, ChevronUp, Cloud, Feather, GitBranch, Handshake, Layers, type LucideIcon, Moon, ScanText, Snowflake, Spotlight, Vibrate } from "lucide-react";
import { useRef, useState } from "react";
import type { CompactionFiles, CompactionItem } from "@/core/gen";
import { cn, formatTokens } from "@/design";
import { useOpenOnFind } from "../find/reveal";
import { Markdown } from "../markdown/Markdown";
import { formatClock } from "../resume/words";
import { compactionFreed, compactionSize, compactionStory, compactionWords, TRIGGER_WORDS } from "./compactionWords";

const ICONS: Record<string, LucideIcon> = { remote: Cloud, snapcompact: Camera, handoff: Handshake, soft: Feather, spotlight: Spotlight, shake: Vibrate, smolscan: ScanText };
const TRIGGER_ICONS: Record<string, LucideIcon> = { "idle-timer": Moon, "cold-resume": Snowflake, "model-switch": ArrowLeftRight };

const iconOf = (icons: Record<string, LucideIcon>, name: string | undefined): LucideIcon | undefined => (name !== undefined && Object.hasOwn(icons, name) ? icons[name] : undefined);

/** The picture of omp's `method`, beside its words (`compactionWords`). */
export const compactionIcon = (method: string | undefined): LucideIcon => iconOf(ICONS, method) ?? Layers;

/** The pill of a compaction, done or under way. */
export const compactionPill = "flex min-w-0 items-center gap-1.5 rounded-full bg-review/10 px-3 py-1 text-[11px] font-bold text-review shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-review)_30%,transparent)]";

/** A summary longer than this ends with a way to fold it where the reader is. */
const LONG_SUMMARY = 900;

/**
 * omp made room in the model's context: how, what became of its size, and why omp began by itself. Opened: how much that
 * freed, since when the messages before it are out of the context, and the summary the model goes on from.
 */
export function CompactionRow({ item }: { item: CompactionItem }) {
  const [open, setOpen] = useState(false);
  useOpenOnFind(item.id, () => setOpen(true));
  const head = useRef<HTMLButtonElement>(null);
  const Icon = item.branch ? GitBranch : compactionIcon(item.method);
  const TriggerIcon = iconOf(TRIGGER_ICONS, item.trigger);
  const trigger = item.trigger ? TRIGGER_WORDS[item.trigger]?.short : undefined;
  const size = compactionSize(item);
  return (
    <div className="@container py-1" data-compaction={item.method ?? ""}>
      <button ref={head} type="button" data-find-skip onClick={() => setOpen((o) => !o)} aria-expanded={open} className="focus-ring relative flex w-full scroll-mt-12 touch-hit-tight items-center gap-3 rounded-md text-left">
        <span className="h-px flex-1 bg-gradient-to-r from-transparent to-review/40" />
        <span className={compactionPill}>
          <Icon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{item.branch ? "Branch summed up" : compactionWords(item.method).done}</span>
          {size && (
            <span className="shrink-0 tabular">
              · <span className="@max-[30rem]:hidden">{size.long}</span>
              <span className="@min-[30rem]:hidden">{size.short}</span>
            </span>
          )}
          {trigger && (
            <>
              <span className="shrink-0 @max-[30rem]:sr-only">· {trigger}</span>
              {TriggerIcon && <TriggerIcon className="size-3 shrink-0 @min-[30rem]:hidden" aria-hidden />}
            </>
          )}
          {item.warning && <AlertTriangle className="size-3 shrink-0 text-warn" aria-label="With a warning" />}
          <ChevronDown className={cn("size-3 shrink-0 transition-transform", !open && "-rotate-90")} aria-hidden />
        </span>
        <span className="h-px flex-1 bg-gradient-to-l from-transparent to-review/40" />
      </button>
      {open && (
        <CompactionBody
          item={item}
          onFold={() => {
            // The row's head first: folding what is above the reader would leave them somewhere else in the transcript.
            head.current?.scrollIntoView({ block: "nearest" });
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function CompactionBody({ item, onFold }: { item: CompactionItem; onFold: () => void }) {
  const freed = compactionFreed(item);
  const when = formatClock(item.at, Date.now());
  return (
    <div className="mx-auto mt-2 flex max-w-[760px] flex-col gap-3 rounded-lg bg-ink/[0.025] px-4 py-3 text-[12.5px] shadow-hairline max-md:px-3">
      {freed && (
        <div data-find-skip>
          <div className="flex items-baseline gap-1.5 text-xs font-semibold text-mute tabular">
            <span className="font-display text-lg font-bold text-ink">{formatTokens(freed.tokens)}</span>
            tokens freed{freed.pct !== undefined && `, ${freed.pct}%`}
            {item.tokensAfter != null && <span className="ml-auto">{formatTokens(item.tokensAfter)} left</span>}
          </div>
          {freed.pct !== undefined && (
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-ink/8" aria-hidden>
              <span className="block h-full rounded-full bg-review/70" style={{ width: `${100 - freed.pct}%` }} />
            </div>
          )}
        </div>
      )}
      <p className="leading-relaxed text-mute">
        {compactionStory(item, when).map((sentence, i) => (
          // Find searches what the host wrote, not the words around it.
          <span key={sentence} data-find-skip={sentence !== item.summary || undefined}>
            {i > 0 && " "}
            {sentence}
          </span>
        ))}
      </p>
      {item.warning && (
        <p className="flex items-start gap-2 rounded-md bg-warn/12 px-3 py-2 text-xs font-semibold text-warn">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{item.warning}</span>
        </p>
      )}
      {!item.noSummary && item.summary && (
        <div>
          <div data-find-skip className="kicker mb-1.5">
            {item.branch ? "Summary" : "What the model goes on from"}
          </div>
          <Markdown text={item.summary} className="text-[12.5px]" />
        </div>
      )}
      {item.files && <SummedFiles id={item.id} files={item.files} />}
      {!item.noSummary && item.summary.length > LONG_SUMMARY && (
        <button type="button" data-find-skip onClick={onFold} className="pressable focus-ring relative touch-hit mx-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-2xs font-bold text-mute hover:text-ink">
          Show less <ChevronUp className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

/** The files the summed-up part worked with, as omp noted them. */
function SummedFiles({ id, files }: { id: string; files: CompactionFiles }) {
  const [open, setOpen] = useState(false);
  useOpenOnFind(id, () => setOpen(true), [...files.changed, ...files.read].join("\n"));
  const groups = [
    { word: "changed", paths: files.changed, count: files.changedCount },
    { word: "read", paths: files.read, count: files.readCount },
  ].filter((g) => g.count > 0);
  const total = files.changedCount + files.readCount;
  return (
    <div>
      <button type="button" data-find-skip aria-expanded={open} onClick={() => setOpen(!open)} className="focus-ring relative inline-flex touch-hit-tight items-center gap-1 rounded-xs text-2xs font-semibold text-mute hover:text-ink">
        <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} aria-hidden />
        {total === 1 ? "1 file" : `${total} files`} it worked with: {groups.map((g) => `${g.count} ${g.word}`).join(", ")}
      </button>
      {open &&
        groups.map((g) => (
          <div key={g.word} className="mt-2">
            <div data-find-skip className="kicker mb-0.5">
              {g.word}
            </div>
            <ul className="font-mono text-[11.5px] leading-[1.6] text-mute">
              {g.paths.map((p) => (
                <li key={p} className="break-all">
                  {p}
                </li>
              ))}
            </ul>
            {g.count > g.paths.length && (
              <div data-find-skip className="text-2xs font-semibold text-mute-2">
                and {g.count - g.paths.length} more
              </div>
            )}
          </div>
        ))}
    </div>
  );
}
