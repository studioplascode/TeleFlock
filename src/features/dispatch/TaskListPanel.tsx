import { motion } from "motion/react";
import { ChevronDown, Circle, CircleCheck, CornerDownLeft, ListPlus, ListTodo, Lock, Send, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDraft } from "@/core";
import { Button, IconButton, Kbd, Textarea, cn, formatCompact, spring, toast, toastAnchorsChanged } from "@/design";
import { isMac } from "@/design/lib/platform";
import { holdsTask, useTaken } from "./taken";
import {
  addTasks,
  clearSentTasks,
  clearTaskList,
  MAX_LIST_CHARS,
  MAX_TASKS,
  parseTaskList,
  progressWords,
  removeTask,
  restoreTask,
  restoreTaskList,
  type TaskItem,
  taskListDraftKey,
  useTaskLists,
} from "./taskList";

const MOD = isMac ? "⌘" : "Ctrl";
const NONE: readonly TaskItem[] = [];
const HINT = "One task per line; bullets, numbers and checkboxes are fine";

export interface TaskListPanelProps {
  /** The thread (`threadKey`). */
  thread: string;
  /** The task box's draft: the item it holds shows so. */
  draftKey: string;
  repoName: string;
  mobile: boolean;
  /** Why no task can go out now (the composer's reason): the send buttons are off. */
  blocked?: string | null;
  onClose(): void;
  /** Puts an item's task in the task box. */
  onUse(item: TaskItem): void;
  /** Sends an item as a task of its own now; false: refused (a toast said why). */
  onSend(item: TaskItem): boolean;
}

interface RowProps {
  item: TaskItem;
  index: number;
  /** The task box holds it. */
  boxed: boolean;
  mobile: boolean;
  blocked?: string | null;
  onUse(): void;
  /** False: refused. */
  onSend(): boolean;
  onDelete(): void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The thread's task list, above Dispatch's composer where Suggest work's panel goes: paste a list, then work through
 * it. Click/tap an item (Enter) to put it in the task box, where it shows as such and counts as sent once that draft
 * goes out; its paper plane sends it at once as a task of its own; × (Delete) drops it, with Undo. Sent items stay
 * ticked until "Clear sent". Shown only when asked for (the composer's ⋯); it stays open across sends until closed.
 */
export function TaskListPanel({ thread, draftKey, repoName, mobile, blocked, onClose, onUse, onSend }: TaskListPanelProps) {
  const items = useTaskLists((s) => s.lists[thread]?.items ?? NONE);
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [paste, setPaste, clearPaste] = useDraft(taskListDraftKey(thread));
  const parsed = useMemo(() => parseTaskList(paste), [paste]);
  // The item in the task box: taken from here, while the box still holds its first line.
  const taken = useTaken((s) => s.drafts[draftKey]);
  const [box] = useDraft(draftKey);
  const boxed = taken?.kind === "item" && taken.thread === thread && holdsTask(box, taken.task) ? taken.id : null;
  const sent = items.filter((i) => i.sent !== undefined).length;
  const writing = items.length === 0 || adding;

  // Keyboard first: an empty list's field takes the focus to paste into, a list the panel (↑↓, Enter, Delete, Esc).
  // As it was when opened: later changes keep the focus where the user put it.
  const emptyAtOpen = useRef(items.length === 0);
  useEffect(() => {
    if (emptyAtOpen.current) field.current?.focus({ preventScroll: true });
    else if (!mobile) panel.current?.focus({ preventScroll: true });
  }, [mobile]);
  // Toasts sit above the panel (desktop), else above its footer: never over its buttons.
  useLayoutEffect(() => {
    toastAnchorsChanged();
    return () => toastAnchorsChanged();
  }, []);

  const make = () => {
    if (!parsed.tasks.length) return;
    const fresh = !items.length;
    const r = addTasks(thread, parsed.tasks);
    // Nothing added: the paste stays in the field, to be shortened or split.
    if (r.tooLong) {
      toast({
        title: "Too long to keep",
        description: `The list would hold ${formatCompact(r.tooLong)} characters; a task list keeps up to ${formatCompact(MAX_LIST_CHARS)}. Shorten or split the paste, then make it again.`,
        status: "error",
      });
      return;
    }
    clearPaste();
    setAdding(false);
    const out = parsed.over + r.full;
    if (r.known || out) {
      toast({
        title: r.added ? `${plural(r.added, "task")} added` : "Nothing new to add",
        description: [r.known && `${r.known} ${r.known === 1 ? "was" : "were"} already on the list`, out && `${out} left out: a list holds ${MAX_TASKS} tasks`].filter(Boolean).join(". "),
      });
    }
    requestAnimationFrame(() => {
      // Added: the list shows its end, where they are.
      if (!fresh && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
      if (!mobile) panel.current?.focus({ preventScroll: true });
    });
  };

  const remove = (item: TaskItem) => {
    // The focus in its row moves on to the next one (the last row's: the previous) before it goes, so the keys go on working.
    const all = [...(panel.current?.querySelectorAll<HTMLButtonElement>("[data-task-main]") ?? [])];
    const at = all.findIndex((b) => b.dataset.taskMain === item.id);
    if (all[at]?.closest("[role=listitem]")?.contains(document.activeElement)) (all[at + 1] ?? all[at - 1] ?? panel.current)?.focus({ preventScroll: true });
    const removed = removeTask(thread, item.id);
    if (!removed) return;
    toast({ title: "Task deleted", description: item.text.split("\n", 1)[0], action: { label: "Undo", onClick: () => restoreTask(thread, removed) } });
  };

  const clearAll = () => {
    const list = clearTaskList(thread);
    setAdding(false);
    if (list) toast({ title: "Task list cleared", description: plural(list.items.length, "task"), action: { label: "Undo", onClick: () => restoreTaskList(thread, list) } });
    if (!mobile) requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || !panel.current?.contains(target)) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      if (adding && target === field.current) {
        // Back to the list, so its keys go on working.
        setAdding(false);
        panel.current.focus({ preventScroll: true });
      } else onClose();
      return;
    }
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") return;
    const all = [...panel.current.querySelectorAll<HTMLButtonElement>("[data-task-main]")];
    const at = all.indexOf(target as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = at < 0 ? (e.key === "ArrowDown" ? 0 : all.length - 1) : Math.min(all.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)));
      all[next]?.focus();
      return;
    }
    const item = at >= 0 ? items.find((i) => i.id === all[at]?.dataset.taskMain) : undefined;
    if (item && (e.key === "Delete" || e.key === "Backspace")) {
      e.preventDefault();
      remove(item);
    }
  };

  return (
    <motion.div
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-label={`Task list for ${repoName}`}
      onKeyDown={onKeyDown}
      initial={{ opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1, transition: spring.snappy }}
      exit={{ opacity: 0, y: 6, transition: { duration: 0.14 } }}
      {...(mobile ? {} : { "data-toast-anchor": "" })}
      className={cn(
        "absolute inset-x-0 bottom-full z-popover mb-2 flex flex-col overflow-hidden rounded-lg bg-[linear-gradient(180deg,var(--color-pop-1),var(--color-pop-2))] shadow-[var(--shadow-d3),inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_9%,transparent)] outline-none",
        // As Suggest work's: on a computer its top stays below the screen's top 30%, where toasts still anchor to it.
        mobile ? "max-h-[min(68dvh,calc(100dvh-210px))]" : "max-h-[min(560px,calc(66dvh-130px))]",
      )}
    >
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line py-1.5 pr-1.5 pl-3">
        <ListTodo className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
        <h2 className="flex min-w-0 items-baseline gap-1.5 text-xs font-bold text-ink">
          <span className="shrink-0">Task list</span>
          <span className="truncate font-semibold text-mute-2">· {repoName}</span>
        </h2>
        {items.length > 0 && <span className="ml-auto shrink-0 text-[10.5px] font-semibold text-mute tabular">{progressWords(items)}</span>}
        <IconButton label="Close (Esc)" size="sm" onClick={onClose} className={cn(items.length === 0 && "ml-auto")}>
          <X />
        </IconButton>
      </header>

      {items.length > 0 && (
        <div ref={scroller} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5" role="list">
          {items.map((item, i) => (
            <Row
              key={item.id}
              item={item}
              index={i}
              boxed={boxed === item.id}
              mobile={mobile}
              blocked={blocked}
              onUse={() => onUse(item)}
              onSend={() => onSend(item)}
              onDelete={() => remove(item)}
            />
          ))}
        </div>
      )}

      {writing ? (
        <div data-toast-anchor="" className={cn("flex shrink-0 flex-col gap-1.5 px-2.5 py-2", items.length > 0 && "border-t border-line")}>
          <Textarea
            ref={field}
            aria-label={items.length ? "Tasks to add" : "Tasks"}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
              e.preventDefault();
              make();
            }}
            placeholder={items.length ? "Paste more tasks" : "Paste a list of tasks, or type one per line"}
            maxHeight={mobile ? 150 : 220}
            boxClassName="rounded-md bg-well px-2.5 py-2"
            className={cn(
              "leading-relaxed",
              mobile ? "text-[14px]" : "text-[13px]",
              items.length ? "min-h-[2.5lh] [@media(hover:none)]:min-h-[2.5lh]" : "min-h-[4lh] [@media(hover:none)]:min-h-[4lh]",
            )}
          />
          <div className="flex min-w-0 items-center gap-2">
            <p className="min-w-0 flex-1 text-[11px] leading-snug font-semibold text-mute-2">
              {!paste.trim()
                ? HINT
                : parsed.tasks.length
                  ? `${plural(parsed.tasks.length, "task")}${parsed.over ? ` · ${parsed.over} more than a list holds` : ""}`
                  : "No task in it yet"}
            </p>
            {!mobile && (
              <span className="flex shrink-0 items-center gap-1" title={`${MOD}+Enter`}>
                <Kbd>{MOD}</Kbd>
                <Kbd>↵</Kbd>
              </span>
            )}
            {adding && (
              <button type="button" onClick={() => setAdding(false)} className="relative h-8 shrink-0 touch-hit-tight rounded-full px-2.5 text-[11.5px] font-bold text-mute pressable focus-ring hover:bg-ink/6 hover:text-ink">
                Cancel
              </button>
            )}
            <Button size="sm" variant="primary" icon={<ListPlus />} disabled={!parsed.tasks.length} onClick={make} className="h-8 shrink-0 rounded-full px-3.5">
              {items.length ? "Add to list" : "Make list"}
            </Button>
          </div>
        </div>
      ) : (
        <footer data-toast-anchor="" className="flex min-w-0 shrink-0 items-center gap-1 border-t border-line py-1.5 pr-1.5 pl-3">
          <p className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] font-semibold text-mute-2">
            {blocked ? (
              <>
                <Lock className="size-3 shrink-0" aria-hidden />
                <span className="truncate" title={blocked}>
                  {blocked}
                </span>
              </>
            ) : mobile ? null : (
              <>
                <span className="min-w-0 truncate">Click one to put it in the task box</span>
                <span className="flex shrink-0 items-center gap-1 max-lg:hidden">
                  <Kbd>↑↓</Kbd>
                  <Kbd>Del</Kbd> deletes
                </span>
              </>
            )}
          </p>
          <span className="flex shrink-0 touch-hit-cluster items-center gap-1">
            {sent > 0 && (
              <button type="button" onClick={() => clearSentTasks(thread)} className="relative h-8 touch-hit-tight rounded-full px-2.5 text-[11.5px] font-bold text-mute pressable focus-ring hover:bg-ink/6 hover:text-ink">
                Clear sent
              </button>
            )}
            <button type="button" onClick={clearAll} className="relative h-8 touch-hit-tight rounded-full px-2.5 text-[11.5px] font-bold text-mute pressable focus-ring hover:bg-ink/6 hover:text-ink">
              Clear list
            </button>
            <Button
              size="sm"
              icon={<ListPlus />}
              onClick={() => {
                setAdding(true);
                requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
              }}
              className="h-8 shrink-0 rounded-full px-3"
            >
              Add more
            </Button>
          </span>
        </footer>
      )}
    </motion.div>
  );
}

/** An item: its text (clamped; Show all), where it stands (to send, in the task box, sent), send and delete. */
function Row({ item, index, boxed, mobile, blocked, onUse, onSend, onDelete }: RowProps) {
  const sent = item.sent !== undefined;
  const main = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [whole, setWhole] = useState(false);
  const [clamped, setClamped] = useState(false);
  // Whether the clamp hides any of it: then "Show all" opens it.
  useLayoutEffect(() => {
    const el = text.current;
    if (!el || whole) return;
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [item.text, whole]);
  const state = sent ? "Sent" : boxed ? "In the task box" : null;
  return (
    <motion.div
      role="listitem"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0, transition: { ...spring.snappy, delay: Math.min(index, 6) * 0.03 } }}
      className={cn(
        "group relative flex items-start gap-1 rounded-md py-0.5 pr-0.5 pl-1.5 transition-colors duration-150",
        boxed ? "bg-accent/10 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]" : "hover:bg-ink/5 focus-within:bg-ink/5",
      )}
    >
      <div className="min-w-0 flex-1">
        <button
          ref={main}
          type="button"
          data-task-main={item.id}
          onClick={onUse}
          title={boxed ? "In the task box" : sent ? "Put this task in the task box again" : "Put this task in the task box"}
          className={cn("flex w-full min-w-0 items-start gap-2 rounded-xs text-left focus-ring", mobile ? "min-h-8 py-1.5" : "py-1")}
        >
          {sent ? (
            <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-done" aria-hidden />
          ) : boxed ? (
            <CornerDownLeft className="mt-0.5 size-3.5 shrink-0 text-accent-hi" aria-hidden />
          ) : (
            <Circle className="mt-0.5 size-3.5 shrink-0 text-mute-2" aria-hidden />
          )}
          <span className="min-w-0 flex-1">
            <span
              ref={text}
              className={cn(
                "block leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]",
                mobile ? "text-[13.5px]" : "text-[13px]",
                !whole && (mobile ? "line-clamp-3" : "line-clamp-2"),
                sent ? "text-mute line-through decoration-mute-2/70" : "font-medium text-ink",
              )}
            >
              {item.text.replace(/\n{2,}/g, "\n")}
            </span>
            {state && <span className={cn("mt-0.5 block text-[11px] font-semibold", sent ? "text-mute-2" : "text-accent-hi")}>{boxed && sent ? "Sent · in the task box again" : state}</span>}
          </span>
        </button>
        {(clamped || whole) && (
          <button
            type="button"
            aria-expanded={whole}
            onClick={() => setWhole(!whole)}
            className="relative ml-[22px] inline-flex touch-hit-tight items-center gap-1 rounded-xs pb-1 text-[11px] font-semibold text-mute-2 hover:text-ink focus-ring"
          >
            <ChevronDown className={cn("size-3 transition-transform duration-150", whole && "rotate-180")} aria-hidden />
            {whole ? "Show less" : "Show all"}
          </button>
        )}
      </div>
      <span className="flex shrink-0 touch-hit-cluster items-center">
        {!sent && (
          <IconButton
            label="Send as a task"
            title={blocked ?? "Send as a task"}
            size={mobile ? "md" : "sm"}
            onClick={(e) => {
              // Sent, the button goes: the focus it had stays in the row.
              const focused = e.currentTarget === document.activeElement;
              if (onSend() && focused) main.current?.focus({ preventScroll: true });
            }}
            disabled={!!blocked}
            className="touch-hit-tight text-accent-hi"
          >
            <Send />
          </IconButton>
        )}
        {/* Rows sit close together: 32 px hit areas (34 px buttons on phones), never into the next row's. */}
        <IconButton label="Delete" size={mobile ? "md" : "sm"} onClick={onDelete} className="touch-hit-tight">
          <X />
        </IconButton>
      </span>
    </motion.div>
  );
}
