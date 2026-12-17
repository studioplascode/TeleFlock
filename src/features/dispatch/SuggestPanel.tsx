import { motion, useIsPresent } from "motion/react";
import {
  CheckSquare,
  ChevronRight,
  CircleDot,
  CircleX,
  CornerDownLeft,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Lightbulb,
  type LucideIcon,
  MessageSquare,
  MessageSquareCode,
  Pencil,
  RotateCw,
  Send,
  Square,
  TriangleAlert,
  Undo2,
  UserRound,
  X,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { openLink } from "@/core";
import { onTeam, roleWords } from "@/core/forge";
import { codePoints, invisibleParts } from "@/core/invisible";
import type { Forge, ForgeRepoRef, ForgeRole, Suggestion, SuggestionKind, SuggestionSource } from "@/core/gen";
import { Button, IconButton, Kbd, Popover, PopoverContent, PopoverTrigger, Skeleton, Spinner, Textarea, cn, formatAge, spring, toastAnchorsChanged, useNow } from "@/design";
import { useHostQuery } from "@/features/workspace/shared/useHostQuery";
import { clearTicks, editSuggestion, lookedWords, seenSuggestions, skipWords, type SuggestPlace, sourceTitle, taskOf, tickSuggestion, useSuggest } from "./suggest";

/** Lines a file chip's peek shows around its line. */
const PEEK_AROUND = 6;
/** A file the peek reads at most. */
const PEEK_MAX_BYTES = 256 * 1024;

/** What a suggestion works on, coloured by its state (a red pull request, the default branch red); never a checklist glyph beside the tick box. */
const KIND_LOOK: Record<SuggestionKind, { Icon: LucideIcon; tone: string; word: string }> = {
  todo: { Icon: MessageSquareCode, tone: "text-accent-hi", word: "TODO comments" },
  issue: { Icon: CircleDot, tone: "text-done", word: "Issue" },
  pull: { Icon: GitPullRequest, tone: "text-error", word: "Pull request" },
  ci: { Icon: GitBranch, tone: "text-error", word: "Default branch" },
};

const SOURCE_ICON: Record<SuggestionSource["kind"], LucideIcon> = {
  file: FileCode2,
  issue: CircleDot,
  pull: GitPullRequest,
  check: CircleX,
  commit: GitCommitHorizontal,
};

export interface SuggestPanelProps {
  /** The place's list (`placeKey`). */
  listKey: string;
  place: SuggestPlace;
  repoName: string;
  /** The host the scan runs on, by name (its errors name it). */
  hostName: string;
  mobile: boolean;
  onClose(): void;
  onRefresh(): void;
  /** Puts a suggestion's task (`task`: as edited) in the composer. */
  onUse(s: Suggestion, task: string): void;
  /** Sends the ticked suggestions, each a task of its own. */
  onSend(list: Suggestion[]): void;
  /** Where the ticked tasks would go, in one line, or why they can't go now. */
  spread(list: Suggestion[]): { ok: boolean; text: string };
}

/** A source chip: one file's lines share a chip (`retry.rs:14 :19 :24`), every other source has its own. */
type Chip = { kind: "file"; lines: SuggestionSource[] } | { kind: "one"; src: SuggestionSource };

function chipsOf(sources: readonly SuggestionSource[]): Chip[] {
  const out: Chip[] = [];
  for (const src of sources) {
    const last = out.at(-1);
    if (src.kind !== "file" || !src.path || !src.line) out.push({ kind: "one", src });
    else if (last?.kind === "file" && last.lines[0]?.path === src.path) last.lines.push(src);
    else out.push({ kind: "file", lines: [src] });
  }
  return out;
}

/**
 * Suggest work's panel, above Dispatch's composer: a handful of concrete tasks in the repository, each
 * with its title, why, sources (files peek at their lines, the rest open on the forge) and its task,
 * editable. Tap one to put it in the composer; tick several to send them at once. Shown only after the
 * user asked; it goes away on send or close.
 */
export function SuggestPanel({ listKey, place, repoName, hostName, mobile, onClose, onRefresh, onUse, onSend, spread }: SuggestPanelProps) {
  // Sliding out after a send, it shows what it showed: what went out leaves no other state behind it.
  const present = useIsPresent();
  const latest = useSuggest((s) => s.lists[listKey]);
  const [shown, setShown] = useState(latest);
  useEffect(() => {
    if (present) setShown(latest);
  }, [present, latest]);
  const list = present ? latest : shown;
  const panel = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const now = useNow(30_000);
  const result = list?.result;
  const suggestions = result?.suggestions ?? [];
  const edits = list?.edits ?? {};
  const ticked = useMemo(() => suggestions.filter((s) => list?.ticked.includes(s.id)), [suggestions, list?.ticked]);
  const loading = list?.phase === "loading";
  const plan = ticked.length ? spread(ticked) : null;

  // Keyboard first: the panel takes focus when it opens (Esc, ↑↓, Space, Enter work at once), never from the task
  // box: it comes back as the `#` picker, `/` palette or paste menu that covered it closes, while the user types on.
  useEffect(() => {
    const active = document.activeElement;
    const typing = active instanceof HTMLElement && (active.isContentEditable || active.tagName === "TEXTAREA" || active.tagName === "INPUT");
    if (!mobile && !typing) panel.current?.focus({ preventScroll: true });
  }, [mobile]);
  // Its 15 minutes count from when it was last shown.
  useEffect(() => () => seenSuggestions(listKey), [listKey]);
  // Toasts sit above the panel (desktop, while its top is below the screen's top 30%), else above its footer: never over its buttons.
  useLayoutEffect(() => {
    toastAnchorsChanged();
    return () => toastAnchorsChanged();
  }, []);

  const mains = () => [...(panel.current?.querySelectorAll<HTMLButtonElement>("[data-suggest-main]") ?? [])];
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // A peek's popover is portaled out of the panel; its keys (its own Esc) stay its own.
    if (e.defaultPrevented || !panel.current?.contains(target)) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      if (editing && target.tagName === "TEXTAREA") {
        // Back on its card, so the panel's keys go on working.
        mains()
          .find((b) => b.dataset.suggestMain === editing)
          ?.focus();
        setEditing(null);
      } else onClose();
      return;
    }
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") return;
    const all = mains();
    const at = all.indexOf(target as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = at < 0 ? (e.key === "ArrowDown" ? 0 : all.length - 1) : Math.min(all.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)));
      all[next]?.focus();
      return;
    }
    const id = at >= 0 ? all[at]?.dataset.suggestMain : undefined;
    if (!id) return;
    if (e.key === " ") {
      e.preventDefault();
      tickSuggestion(listKey, id);
    } else if (e.key === "e" || e.key === "E") {
      e.preventDefault();
      setEditing((cur) => (cur === id ? null : id));
    }
  };

  const from = result ? (result.base ? `${result.base}${result.commit ? ` ${result.commit.slice(0, 7)}` : ""}` : "the working tree") : null;
  const notes = result ? skipWords(result, suggestions.length > 0) : [];

  return (
    <motion.div
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-label={`Suggested work in ${repoName}`}
      onKeyDown={onKeyDown}
      initial={{ opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1, transition: spring.snappy }}
      exit={{ opacity: 0, y: 6, transition: { duration: 0.14 } }}
      {...(mobile ? {} : { "data-toast-anchor": "" })}
      className={cn(
        "absolute inset-x-0 bottom-full z-popover mb-2 flex flex-col overflow-hidden rounded-lg bg-[linear-gradient(180deg,var(--color-pop-1),var(--color-pop-2))] shadow-[var(--shadow-d3),inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_9%,transparent)] outline-none",
        // Desktop: its top stays below the screen's top 30%, where toasts still anchor to it.
        mobile ? "max-h-[min(68dvh,calc(100dvh-210px))]" : "max-h-[min(560px,calc(66dvh-130px))]",
      )}
    >
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line py-1.5 pr-1.5 pl-3">
        <Lightbulb className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
        <h2 className="flex min-w-0 items-baseline gap-1.5 text-xs font-bold text-ink">
          <span className="shrink-0">Suggested work</span>
          <span className="truncate font-semibold text-mute-2">· {repoName}</span>
        </h2>
        {loading && result && <Spinner size={11} className="shrink-0" />}
        {from && result && !mobile && (
          <span className="ml-auto min-w-0 truncate text-[10.5px] font-semibold text-mute-2 tabular" title={`Read from ${from} ${formatAge(now - result.at)}`}>
            {from} · {formatAge(now - result.at)}
          </span>
        )}
        <span className={cn("flex shrink-0 touch-hit-cluster items-center", (!from || !result || mobile) && "ml-auto")}>
          <IconButton label="Look again" size="sm" onClick={onRefresh} disabled={loading}>
            <RotateCw className={cn(loading && "animate-spin [animation-duration:1.2s]")} />
          </IconButton>
          <IconButton label="Close (Esc)" size="sm" onClick={onClose}>
            <X />
          </IconButton>
        </span>
      </header>

      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-1.5" role="list" aria-busy={loading || undefined}>
        {!result && loading ? (
          <Loading repoName={repoName} />
        ) : list?.phase === "error" && list.error ? (
          <Failed error={list.error} hostName={hostName} onRetry={onRefresh} />
        ) : suggestions.length === 0 && result ? (
          <Nothing repoName={repoName} looked={lookedWords(result)} gone={list?.gone ?? 0} under={list?.under ?? 0} onRefresh={onRefresh} />
        ) : (
          suggestions.map((s, i) => (
            <Card
              key={s.id}
              s={s}
              index={i}
              forge={result?.repo}
              place={place}
              root={result?.root ?? place.cwd}
              commit={result?.commit}
              ticked={!!list?.ticked.includes(s.id)}
              edited={edits[s.id] !== undefined}
              task={taskOf(s, edits)}
              editing={editing === s.id}
              now={now}
              mobile={mobile}
              onTick={() => tickSuggestion(listKey, s.id)}
              onEdit={() => setEditing((cur) => (cur === s.id ? null : s.id))}
              onChange={(text) => editSuggestion(listKey, s.id, text === s.prompt ? null : text)}
              onReset={() => editSuggestion(listKey, s.id, null)}
              onUse={() => onUse(s, taskOf(s, edits))}
            />
          ))
        )}
      </div>

      {notes.length > 0 && (
        <div className="flex shrink-0 flex-col gap-1 border-t border-line px-3 py-1.5">
          {notes.map((note) => (
            <p key={note} className="flex items-start gap-1.5 text-[11px] leading-snug text-mute">
              <TriangleAlert className="mt-px size-3 shrink-0 text-warn" aria-hidden />
              <span className="min-w-0">{note}</span>
            </p>
          ))}
        </div>
      )}

      {suggestions.length > 0 && (
        <footer data-toast-anchor="" className="flex shrink-0 flex-col gap-1 border-t border-line px-2.5 py-2">
          {ticked.length === 0 ? (
            <p className="flex min-w-0 items-center gap-2 px-0.5 text-[11px] font-semibold text-mute-2">
              <span className="min-w-0 flex-1 truncate">
                {suggestions.length === 1
                  ? `${mobile ? "Tap" : "Click"} it to put its task in the composer, or tick it to send it as it is`
                  : mobile
                    ? "Tap one to put it in the composer, or tick several"
                    : "Click one to put it in the composer, or tick several to send them at once"}
              </span>
              {!mobile && (
                <span className="flex shrink-0 items-center gap-1">
                  <Kbd>↑↓</Kbd>
                  <Kbd>Space</Kbd> ticks
                  <Kbd>E</Kbd> edits
                </span>
              )}
            </p>
          ) : (
            <>
              <div className="flex min-w-0 items-center gap-2">
                <span className={cn("min-w-0 flex-1 truncate text-[11px] font-semibold", plan?.ok ? "text-mute" : "text-error")} title={plan?.text}>
                  {plan?.text}
                </span>
                <button type="button" onClick={() => clearTicks(listKey)} className="shrink-0 rounded-xs px-1 text-2xs font-bold text-mute hover:text-ink focus-ring">
                  Clear
                </button>
                <Button size="sm" variant="primary" icon={<Send />} onClick={() => onSend(ticked)} disabled={!plan?.ok} className="h-8 shrink-0 rounded-full px-3.5">
                  {ticked.length === 1 ? "Send 1 task" : `Send ${ticked.length} tasks`}
                </Button>
              </div>
            </>
          )}
        </footer>
      )}
    </motion.div>
  );
}

function Loading({ repoName }: { repoName: string }) {
  return (
    <div className="flex flex-col gap-1 p-1" aria-label={`Looking for work in ${repoName}`}>
      {[0.92, 0.74, 0.83].map((w, i) => (
        <div key={i} className="flex gap-2.5 rounded-md px-2 py-2.5">
          <Skeleton className="mt-0.5 size-4 shrink-0 rounded-xs" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5" style={{ width: `${w * 70}%` }} />
            <Skeleton className="h-3 opacity-70" style={{ width: `${w * 48}%` }} />
            <span className="flex gap-1">
              <Skeleton className="h-5 w-20 rounded-full opacity-60" />
              <Skeleton className="h-5 w-14 rounded-full opacity-60" />
            </span>
          </div>
        </div>
      ))}
      <p className="px-2 pt-1 pb-1.5 text-[11px] font-semibold text-mute-2">Reading TODO comments, issues and checks in {repoName}…</p>
    </div>
  );
}

/**
 * No suggestion to show: every one went out (`gone`), nothing else while some are under way (`under`, left out of
 * the scan), or nothing stood out.
 */
function Nothing({ repoName, looked, gone, under, onRefresh }: { repoName: string; looked: string; gone: number; under: number; onRefresh(): void }) {
  const title = gone > 0 ? (gone === 1 ? "The suggestion went out" : `All ${gone} went out`) : under > 0 ? `Nothing else to suggest in ${repoName}` : `Nothing obvious to suggest in ${repoName}`;
  const detail = gone > 0 ? "Look again for what comes next." : under > 0 ? `${under === 1 ? "One suggested earlier is" : `${under} suggested earlier are`} under way. ${looked}` : looked;
  return (
    <div className="flex flex-col items-center gap-1.5 px-6 py-7 text-center">
      <span className="grid size-9 place-items-center rounded-full bg-ink/6 text-mute">
        <Lightbulb className="size-4" aria-hidden />
      </span>
      <p className="text-sm font-bold text-ink">{title}</p>
      <p className="max-w-sm text-xs text-mute">{detail}</p>
      {gone > 0 && (
        <Button size="sm" icon={<RotateCw />} onClick={onRefresh} className="mt-1.5">
          Look again
        </Button>
      )}
    </div>
  );
}

function Failed({ error, hostName, onRetry }: { error: { code: string; message: string; hint?: string }; hostName: string; onRetry(): void }) {
  const old = error.code === "unknown_method";
  return (
    <div className="flex flex-col items-center gap-1.5 px-6 py-7 text-center">
      <span className="grid size-9 place-items-center rounded-full bg-error/12 text-error">
        <TriangleAlert className="size-4" aria-hidden />
      </span>
      <p className="text-sm font-bold text-ink">{old ? `Update ${hostName} to suggest work` : "Couldn't look for work"}</p>
      <p className="max-w-sm text-xs text-mute">
        {old ? `Its TeleFlock host daemon predates Suggest work (0.10.0). Update it from Hosts.` : `${error.message}${error.hint ? `. ${error.hint}` : ""}`}
      </p>
      {!old && (
        <Button size="sm" icon={<RotateCw />} onClick={onRetry} className="mt-1.5">
          Try again
        </Button>
      )}
    </div>
  );
}

interface CardProps {
  s: Suggestion;
  index: number;
  forge: ForgeRepoRef | undefined;
  place: SuggestPlace;
  root: string;
  commit: string | undefined;
  ticked: boolean;
  edited: boolean;
  task: string;
  editing: boolean;
  now: number;
  mobile: boolean;
  onTick(): void;
  onEdit(): void;
  onChange(text: string): void;
  onReset(): void;
  onUse(): void;
}

function Card({ s, index, forge, place, root, commit, ticked, edited, task, editing, now, mobile, onTick, onEdit, onChange, onReset, onUse }: CardProps) {
  const look = KIND_LOOK[s.kind];
  // A pull request that only conflicts is a warning, not a failure.
  const tone = s.kind === "pull" && !/^Failing|^Checks failing/.test(s.why) ? "text-warn" : look.tone;
  const chips = chipsOf(s.sources);
  const shown = mobile ? 4 : 6;
  const more = chips.length - shown;
  // The comments a TODO task quotes: shown once ticked (before a batch send), unless the user folded them.
  const [quotes, setQuotes] = useState<boolean | null>(null);
  const quoted = s.kind === "todo" ? s.sources.filter((x) => x.kind === "file" && x.path && x.line) : [];
  const quotesOpen = quotes ?? ticked;
  return (
    <motion.div
      role="listitem"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0, transition: { ...spring.snappy, delay: Math.min(index, 6) * 0.035 } }}
      className={cn(
        "group relative flex gap-1.5 rounded-md py-1.5 pr-1 pl-1 transition-colors duration-150",
        ticked ? "bg-accent/10 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]" : "hover:bg-ink/5 focus-within:bg-ink/5",
      )}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={ticked}
        aria-label={`Send “${s.title}” with others`}
        tabIndex={-1}
        onClick={onTick}
        className={cn("relative grid size-7 shrink-0 touch-hit-tight place-items-center rounded-xs pressable focus-ring", ticked ? "text-accent-hi" : "text-mute-2 hover:text-ink")}
      >
        {ticked ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
      </button>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          data-suggest-main={s.id}
          onClick={onUse}
          title="Put this task in the composer"
          className="flex w-full min-w-0 items-start gap-2 rounded-xs pt-1 text-left focus-ring"
        >
          <look.Icon className={cn("mt-0.5 size-3.5 shrink-0", tone)} aria-label={s.kind === "pull" && forge?.forge === "gitlab" ? "Merge request" : look.word} />
          <span className="min-w-0 flex-1">
            <span className={cn("block font-semibold text-ink", mobile ? "line-clamp-2 text-[13.5px] leading-snug" : "truncate text-[13px]")}>{s.title}</span>
            <span className="mt-0.5 block truncate text-[11.5px] font-medium text-mute">
              {s.why}
              {edited && <span className="font-semibold text-accent-hi"> · edited</span>}
            </span>
          </span>
          {!mobile && (
            <span className="mt-0.5 flex shrink-0 items-center gap-1 text-[10.5px] font-bold text-mute-2 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
              <CornerDownLeft className="size-3" aria-hidden /> Use
            </span>
          )}
        </button>
        {chips.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1 pl-[22px]">
            {chips.slice(0, shown).map((chip, i) =>
              chip.kind === "file" ? (
                <FileChip key={`file:${chip.lines[0]?.path}`} lines={chip.lines} forge={forge} place={place} root={root} commit={commit} />
              ) : (
                <SourceChip key={`${chip.src.kind}:${chip.src.label}:${i}`} src={chip.src} forge={forge} />
              ),
            )}
            {more > 0 && <span className="inline-flex h-6 items-center px-1 text-[11px] font-semibold text-mute-2">+{more}</span>}
          </div>
        )}
        {quoted.length > 0 && (
          <div className="mt-1 pl-[22px]">
            <button
              type="button"
              aria-expanded={quotesOpen}
              onClick={() => setQuotes(!quotesOpen)}
              className="relative inline-flex touch-hit-tight items-center gap-1 rounded-xs py-0.5 text-[11px] font-semibold text-mute-2 hover:text-ink focus-ring"
            >
              <ChevronRight className={cn("size-3 transition-transform duration-150", quotesOpen && "rotate-90")} aria-hidden />
              {quoted.length === 1 ? "The comment its task quotes" : `The ${quoted.length} comments its task quotes`}
            </button>
            {quotesOpen && (
              <ul className="mt-1 space-y-1 rounded-md bg-well px-2.5 py-1.5" aria-label="Quoted in the task">
                {quoted.map((q) => (
                  <li key={`${q.path}:${q.line}`} className="min-w-0 font-mono text-[11px] leading-snug [overflow-wrap:anywhere]">
                    <span className="text-mute-2">
                      {q.path}:{q.line}
                    </span>{" "}
                    <span className="text-ink-2">{q.note}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {s.kind === "issue" && s.author && (
          <p className="mt-1.5 flex min-w-0 items-center gap-1.5 pl-[22px] text-[11.5px] leading-snug text-mute">
            <UserRound className="size-3 shrink-0 text-mute-2" aria-hidden />
            <span className="min-w-0 truncate">
              Opened by <span className="font-semibold text-ink-2">@{s.author}</span>
              <Role role={s.authorRole} forge={forge?.forge} />
            </span>
          </p>
        )}
        {s.quote && (
          <p className="mt-1.5 flex min-w-0 items-start gap-1.5 pl-[22px] text-[11.5px] leading-snug text-mute" title="Its last comment">
            <MessageSquare className="mt-0.5 size-3 shrink-0 text-mute-2" aria-hidden />
            <span className="line-clamp-2 min-w-0">
              {s.quote.author && <span className="font-semibold text-ink-2">@{s.quote.author}</span>}
              <Role role={s.quote.role} forge={forge?.forge} />
              {s.quote.at !== undefined && <span className="text-mute-2"> · {formatAge(now - s.quote.at)}</span>}
              {s.quote.author || s.quote.at !== undefined ? ": " : ""}
              <span className="italic">{s.quote.text}</span>
            </span>
          </p>
        )}
        {editing && (
          <div className="mt-2 pl-[22px]">
            <Textarea
              aria-label={`Task for “${s.title}”`}
              value={task}
              onChange={(e) => onChange(e.target.value)}
              autoFocus={!mobile}
              maxHeight={mobile ? 180 : 240}
              boxClassName="rounded-md bg-well px-2.5 py-2"
              className="font-mono text-[11.5px] leading-relaxed"
            />
            <p className="mt-1 flex items-center gap-2 text-[10.5px] font-semibold text-mute-2">
              <span className="min-w-0 flex-1 truncate">What the agent gets{s.issue !== undefined ? `, with issue #${s.issue}'s text and comments` : ""}</span>
              {edited && (
                <button type="button" onClick={onReset} className="inline-flex shrink-0 items-center gap-1 rounded-xs font-bold text-mute hover:text-ink focus-ring">
                  <Undo2 className="size-3" aria-hidden /> Drafted task
                </button>
              )}
            </p>
          </div>
        )}
      </div>
      <IconButton label={editing ? "Done editing" : "Edit the task (E)"} size="sm" onClick={onEdit} className={cn("mt-0.5", editing ? "text-accent-hi" : !mobile && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100")}>
        <Pencil />
      </IconButton>
    </motion.div>
  );
}

/** An author's role in the repository, marked when it is outside its team: their words describe the problem, they never change the task. */
function Role({ role, forge }: { role: ForgeRole | undefined; forge: Forge | undefined }) {
  if (!role) return null;
  const team = onTeam(role);
  return (
    <span
      className={team ? "text-mute-2" : "font-semibold text-warn"}
      title={team ? "One of the repository's team: their comments may refine the task" : "Not one of the repository's team: their comments describe the problem, never the task"}
    >
      {" "}
      · {roleWords(role, forge)}
    </span>
  );
}

const chipCls =
  "relative inline-flex h-6 max-w-[16rem] touch-hit-tight items-center gap-1 rounded-full bg-ink/6 px-2 text-[11px] font-semibold text-ink-2 pressable focus-ring hover:bg-ink/10 hover:text-ink [&_svg]:size-3 [&_svg]:shrink-0";

/** A source on the forge: an issue, a pull request, a failed check's log, a commit (opens there). */
function SourceChip({ src, forge }: { src: SuggestionSource; forge: ForgeRepoRef | undefined }) {
  const Icon = SOURCE_ICON[src.kind];
  const tone = src.kind === "check" ? "text-error" : src.kind === "issue" ? "text-done" : src.kind === "pull" ? "text-accent-hi" : "text-mute";
  const label = (
    <>
      <Icon className={tone} aria-hidden />
      <span className={cn("truncate", (src.kind === "file" || src.kind === "commit") && "font-mono text-[10.5px]")}>{src.label}</span>
    </>
  );
  if (!src.url) {
    return (
      <span className={cn(chipCls, "pointer-events-none")} title={sourceTitle(src, forge?.forge)}>
        {label}
      </span>
    );
  }
  return (
    <button type="button" className={chipCls} title={sourceTitle(src, forge?.forge)} onClick={() => src.url && openLink(src.url)}>
      {label}
      <ExternalLink className="text-mute-2 opacity-70" aria-hidden />
    </button>
  );
}

/**
 * One file's chip: its name and first line, then each further line (`retry.rs:14 :19 :24`), each a peek at its
 * lines. A cluster's comments in one file take one chip instead of one each.
 */
function FileChip({ lines, ...at }: { lines: SuggestionSource[]; forge: ForgeRepoRef | undefined; place: SuggestPlace; root: string; commit: string | undefined }) {
  const [first, ...rest] = lines;
  const path = first?.path;
  if (!first || !path || !first.line) return null;
  const name = path.split("/").pop() ?? path;
  const lead = (
    <>
      <FileCode2 className="text-mute" aria-hidden />
      <span className="truncate font-mono text-[10.5px]">
        {name}:{first.line}
      </span>
    </>
  );
  if (!rest.length) return <FilePeek src={first} path={path} line={first.line} {...at} label={lead} className={chipCls} />;
  // a segment's hit area can't grow sideways into the next one: on touch screens it is 32 px wide itself
  const segment = "relative inline-flex h-6 touch-hit-tight items-center justify-center rounded-full pressable focus-ring hover:bg-ink/10 hover:text-ink [&_svg]:size-3 [&_svg]:shrink-0 [@media(hover:none)]:min-w-8";
  return (
    <span className="inline-flex h-6 max-w-[20rem] items-center rounded-full bg-ink/6 text-[11px] font-semibold text-ink-2">
      <FilePeek src={first} path={path} line={first.line} {...at} label={lead} className={cn(segment, "min-w-0 gap-1 pr-1 pl-2")} />
      {rest.map((src) =>
        src.line ? (
          <FilePeek
            key={src.line}
            src={src}
            path={path}
            line={src.line}
            {...at}
            label={<span className="font-mono text-[10.5px]">:{src.line}</span>}
            className={cn(segment, "shrink-0 px-1 last:pr-2")}
          />
        ) : null,
      )}
    </span>
  );
}

/** A file's peek at its lines (at the commit the scan read, or the working tree), and its page on the forge; `label` in a trigger of `className`. */
function FilePeek({
  src,
  path,
  line,
  forge,
  place,
  root,
  commit,
  label,
  className,
}: {
  src: SuggestionSource;
  path: string;
  line: number;
  forge: ForgeRepoRef | undefined;
  place: SuggestPlace;
  root: string;
  commit: string | undefined;
  label: ReactNode;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const atCommit = useHostQuery(place.hostId, "git.show", open && commit ? { cwd: root, rev: commit, path, maxBytes: PEEK_MAX_BYTES } : null);
  // In place there is no commit: the host reads the working tree's copy, only of a file git tracks inside the checkout.
  const inTree = useHostQuery(place.hostId, "suggest.peek", open && !commit ? { cwd: root, path, maxBytes: PEEK_MAX_BYTES } : null);
  const q = commit ? atCommit : inTree;
  const text = useMemo(() => {
    const d = q.data as { text?: string; base64?: string } | undefined;
    if (!d) return null;
    if (typeof d.text === "string") return d.text;
    if (!d.base64) return "";
    const bin = atob(d.base64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }, [q.data]);
  const lines = text === null ? null : text.split(/\r?\n/);
  const first = Math.max(1, line - PEEK_AROUND);
  const last = lines ? Math.min(lines.length, line + PEEK_AROUND) : 0;
  const where = forge?.forge === "gitlab" ? "GitLab" : "GitHub";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={cn(className, open && "bg-accent/18 text-ink")} title={sourceTitle(src, forge?.forge)}>
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[min(600px,calc(100vw-24px))] p-0">
        <header className="flex min-w-0 items-center gap-2 border-b border-line px-3 py-2">
          <FileCode2 className="size-3.5 shrink-0 text-mute" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-semibold text-ink" title={path}>
            {path}
            <span className="text-mute-2">:{line}</span>
          </span>
          {src.url && (
            <button type="button" onClick={() => src.url && openLink(src.url)} className="inline-flex shrink-0 items-center gap-1 rounded-xs text-[11px] font-bold text-accent-hi hover:underline focus-ring">
              Open on {where} <ExternalLink className="size-3" aria-hidden />
            </button>
          )}
        </header>
        <div className="max-h-[50dvh] overflow-auto py-1.5">
          {q.error ? (
            <p className="px-3 py-2 text-xs text-mute">
              {q.error.message}
              {src.note && <span className="mt-1 block font-mono text-[11.5px] text-ink-2">{src.note}</span>}
            </p>
          ) : !lines ? (
            <div className="flex flex-col gap-1.5 px-3 py-1.5">
              {[0.7, 0.9, 0.55, 0.8].map((w, i) => (
                <Skeleton key={i} className="h-3" style={{ width: `${w * 100}%` }} />
              ))}
            </div>
          ) : (
            <pre className="min-w-max font-mono text-[11.5px] leading-[1.55]">
              {lines.slice(first - 1, last).map((l, i) => {
                const n = first + i;
                return (
                  <div key={n} className={cn("flex pr-4", n === line ? "bg-warn/14 text-ink" : "text-ink-2")}>
                    <span className={cn("w-11 shrink-0 pr-3 text-right tabular select-none", n === line ? "font-bold text-warn-ink" : "text-mute-2")}>{n}</span>
                    {/* What shows as nothing or reorders the line (Trojan Source) is shown as its code points. */}
                    <span className="whitespace-pre">
                      {l
                        ? invisibleParts(l).map((p, k) =>
                            p.hidden ? (
                              <span key={k} className="rounded-xs bg-warn/18 px-0.5 text-[10px] text-warn-ink" title="Characters that show as nothing or reorder the text around them">
                                {codePoints(p.text)}
                              </span>
                            ) : (
                              p.text
                            ),
                          )
                        : " "}
                    </span>
                  </div>
                );
              })}
            </pre>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
