import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";
import { draftKey } from "@/core/drafts";
import { MAX_STORED_PROMPT } from "./store";

/*
 * A thread's task list (Dispatch's ⋯ → Task list): a pasted list of tasks, worked through one by one. Each item goes
 * into the task box (`taken.ts`) or out as a task of its own, and stays listed, sent, until the sent ones are
 * cleared. Kept per thread (`threadKey`) on the device, across reloads.
 */

/** Tasks a list holds at most, the sent ones included. */
export const MAX_TASKS = 100;
/** A task's characters at most: what a thread keeps of a prompt. */
export const MAX_TASK_CHARS = MAX_STORED_PROMPT;
/** Threads with a list at most: past it, the list changed longest ago goes. */
const MAX_LISTS = 30;
/** Characters of tasks saved at most, newest lists first (localStorage is ~5 MB, shared with the app). */
const MAX_SAVED_CHARS = 400_000;

// ───────────────────────────── reading a pasted list ─────────────────────────────

/** A bullet (`-`, `*`, `+` and an empty one need a space after them, `•`, `–`, `—`… don't), or a number or letter: `1.` `1)` `(1)` `a)` `(a)`. */
const MARKER = /^(?:[-*+](?:\s+|$)|[•·–—◦▪‣●]\s*|\d{1,3}[.)](?:\s+|$)|\(\d{1,3}\)\s*|[a-zA-Z]\)(?:\s+|$)|\([a-zA-Z]\)\s*)/;
/** A checkbox: Markdown's `[ ]` and `[x]`, or a ballot box. */
const BOX = /^(?:\[([ xX])\]|([☐☑☒]))(?:\s+|$)/;
/** A rule: `---`, `***`, `___`, `===`. */
const RULE = /^([-*_=])(?:\s*\1){2,}$/;
/** A Markdown heading, or a line wholly in bold (`**Backend**`). */
const HEADING = /^(?:#{1,6}(?:\s|$)|\*\*[^*]+\*\*:?$|__[^_]+__:?$)/;

interface Line {
  kind: "rule" | "heading" | "list" | "plain";
  /** Leading whitespace, in columns (a tab is 4). */
  indent: number;
  /** The line after its indentation. */
  rest: string;
  /** A list line's text after its marker and checkbox; a plain line's `rest`. */
  text: string;
  /** Where a list line's text starts, in columns. */
  col: number;
  /** A ticked checkbox. */
  done: boolean;
}

function lineOf(raw: string): Line | null {
  const lead = /^[ \t\u00a0]*/.exec(raw)?.[0] ?? "";
  const rest = raw.slice(lead.length).trimEnd();
  if (!rest) return null;
  const indent = [...lead].reduce((n, c) => n + (c === "\t" ? 4 : 1), 0);
  const base = { indent, rest, text: rest, col: indent, done: false };
  if (RULE.test(rest)) return { ...base, kind: "rule" };
  if (HEADING.test(rest)) return { ...base, kind: "heading" };
  const marker = MARKER.exec(rest)?.[0] ?? "";
  const box = BOX.exec(rest.slice(marker.length));
  if (!marker && !box) return { ...base, kind: "plain" };
  const at = marker.length + (box?.[0].length ?? 0);
  const ticked = box?.[1] ?? box?.[2];
  return { kind: "list", indent, rest, text: rest.slice(at).trim(), col: indent + at, done: !!ticked && ticked !== " " && ticked !== "☐" };
}

/** An item being read: its first line's shape and the lines that stay with it. */
interface Open {
  indent: number;
  col: number;
  list: boolean;
  done: boolean;
  lines: string[];
  /** A blank line came after its last line. */
  gap: boolean;
}

/** `text` cut to `max` characters, never between a surrogate pair's halves. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end).trimEnd();
}

/** What makes two tasks the same: their words, whatever the case and spacing. */
export function taskKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The tasks a pasted list holds, in its order, and how many past `MAX_TASKS` were left out (`over`). An item starts
 * at each bullet, number or checkbox (`- `, `* `, `•`, `1.`, `1)`, `(1)`, `a)`, `- [ ] `), and at each other line
 * that isn't one's: lines indented under an item stay with it as further lines (sub-items, continuation lines; a
 * blank line between them kept), and so does a line wrapped right under a bulleted item without a blank line between
 * (as in Markdown). Not tasks: ticked checkboxes (`[x]`, with the lines under them), headings (`#`, a line wholly in
 * bold, a line underlined with `===` or `---`), rules, blank lines, and a line ending in ":" that leads into a list
 * (`Backend:` before its items). Every task is cut to `MAX_TASK_CHARS`; the same task twice is one.
 */
export function parseTaskList(input: string): { tasks: string[]; over: number } {
  const lines = input.replace(/^\uFEFF/, "").split(/\r\n?|\n/).map(lineOf);
  // The next line after each that could start an item (no blank line, heading or rule).
  const next: (Line | null)[] = [];
  for (let i = lines.length - 1, after: Line | null = null; i >= 0; i--) {
    next[i] = after;
    const l = lines[i];
    if (l?.kind === "list" || l?.kind === "plain") after = l;
  }
  const tasks: string[] = [];
  const seen = new Set<string>();
  let over = 0;
  let cur: Open | null = null;
  const close = (keep = true) => {
    const text = cur && keep && !cur.done ? cut(cur.lines.join("\n").trim(), MAX_TASK_CHARS) : "";
    cur = null;
    const key = taskKey(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (tasks.length < MAX_TASKS) tasks.push(text);
    else over++;
  };
  for (const [i, l] of lines.entries()) {
    if (!l) {
      if (cur) cur.gap = true;
      continue;
    }
    if (l.kind === "rule" || l.kind === "heading") {
      // A plain line underlined right under it was a heading.
      const underline = l.kind === "rule" && /^[=-]/.test(l.rest) && cur && !cur.list && cur.lines.length === 1 && !cur.gap;
      close(!underline);
      continue;
    }
    if (cur && l.indent > cur.indent) {
      if (cur.gap) cur.lines.push("");
      cur.lines.push(" ".repeat(l.indent - Math.min(l.indent, cur.col)) + l.rest);
      cur.gap = false;
      continue;
    }
    // A line ending in ":" leads into a list when a list follows it (at any depth), or a plain line no deeper than it.
    const after = next[i];
    if (l.kind === "plain" && l.rest.endsWith(":") && after && (after.kind === "list" || after.indent <= l.indent)) {
      close();
      continue;
    }
    if (l.kind === "plain" && cur?.list && !cur.gap) {
      cur.lines.push(l.rest);
      continue;
    }
    close();
    cur = { indent: l.indent, col: l.col, list: l.kind === "list", done: l.done, lines: [l.text], gap: false };
  }
  close();
  return { tasks, over };
}

// ───────────────────────────── the lists ─────────────────────────────

export interface TaskItem {
  id: string;
  /** The task: its first line, then the lines that stay with it. */
  text: string;
  /** When it went out as a task; absent: still to send. */
  sent?: number;
  /** The Dispatch entry it went out as (the last one, when it went out again). */
  entry?: string;
}

export interface TaskList {
  items: TaskItem[];
  /** Its last change. */
  at: number;
}

interface TaskListsState {
  /** By thread (`threadKey`). */
  lists: Record<string, TaskList>;
}

/** The text field a thread's list is pasted into (kept like every typed field, `@/core/drafts`). */
export function taskListDraftKey(thread: string): string {
  return draftKey("dispatch.taskList", thread);
}

/** How far a list is: "3 of 7 left", "All 7 sent" ("Sent", its one task). */
export function progressWords(items: readonly TaskItem[]): string {
  const left = items.filter((i) => i.sent === undefined).length;
  return left ? `${left} of ${items.length} left` : items.length === 1 ? "Sent" : `All ${items.length} sent`;
}

/** At most `MAX_LISTS` lists, the ones changed last. */
function newest(lists: Record<string, TaskList>): Record<string, TaskList> {
  const keys = Object.keys(lists);
  if (keys.length <= MAX_LISTS) return lists;
  const kept = keys.sort((a, b) => (lists[b]?.at ?? 0) - (lists[a]?.at ?? 0)).slice(0, MAX_LISTS);
  return Object.fromEntries(kept.map((k) => [k, lists[k] as TaskList]));
}

/** The lists as saved: the ones changed last while their tasks fit `MAX_SAVED_CHARS` (a list too big for what is left is skipped). */
export function savedLists(lists: Record<string, TaskList>): Record<string, TaskList> {
  const out: Record<string, TaskList> = {};
  let chars = 0;
  for (const [k, l] of Object.entries(newest(lists)).sort((a, b) => b[1].at - a[1].at)) {
    const size = l.items.reduce((n, i) => n + i.text.length, 0);
    if (chars + size > MAX_SAVED_CHARS) continue;
    out[k] = l;
    chars += size;
  }
  return out;
}

/** Lists read back from storage: anything malformed left out, the caps applied. */
export function readLists(saved: unknown): Record<string, TaskList> {
  const raw = (saved as { lists?: unknown } | undefined)?.lists;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, TaskList> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const l = v as Partial<TaskList> | null;
    if (!l || !Array.isArray(l.items) || typeof l.at !== "number") continue;
    const items = l.items
      .filter((i): i is TaskItem => !!i && typeof i.id === "string" && typeof i.text === "string" && i.text.trim() !== "" && (i.sent === undefined || typeof i.sent === "number"))
      .slice(0, MAX_TASKS)
      .map((i) => ({ id: i.id, text: cut(i.text, MAX_TASK_CHARS), ...(i.sent !== undefined ? { sent: i.sent } : {}), ...(typeof i.entry === "string" ? { entry: i.entry } : {}) }));
    if (items.length) out[k] = { items, at: l.at };
  }
  return newest(out);
}

export const useTaskLists = create<TaskListsState>()(
  persist(() => ({ lists: {} as Record<string, TaskList> }), {
    name: "tf.dispatch.taskLists",
    version: 1,
    storage: createJSONStorage(() => deviceStorage),
    partialize: (s): TaskListsState => ({ lists: savedLists(s.lists) }),
    merge: (saved, current) => ({ ...current, lists: { ...readLists(saved), ...current.lists } }),
  }),
);

let seq = 0;

/** Thread `thread`'s items become `f`'s (unchanged when it returns its input); a list left empty goes. */
function change(thread: string, f: (items: readonly TaskItem[]) => readonly TaskItem[], now: number): void {
  useTaskLists.setState((s) => {
    const before = s.lists[thread]?.items ?? [];
    const items = f(before);
    if (items === before) return s;
    const lists = { ...s.lists };
    if (items.length) lists[thread] = { items: [...items], at: now };
    else delete lists[thread];
    return { lists: newest(lists) };
  });
}

/**
 * Adds tasks to thread `thread`'s list (a new one, or after its items): `added`, and the ones left out, `known` (the
 * list has the task, sent or not) and `full` (past `MAX_TASKS`).
 */
export function addTasks(thread: string, tasks: readonly string[], now = Date.now()): { added: number; known: number; full: number } {
  const items = useTaskLists.getState().lists[thread]?.items ?? [];
  const keys = new Set(items.map((i) => taskKey(i.text)));
  const fresh: TaskItem[] = [];
  let known = 0;
  let full = 0;
  for (const task of tasks) {
    const text = cut(task.trim(), MAX_TASK_CHARS);
    const key = taskKey(text);
    if (!key) continue;
    if (keys.has(key)) known++;
    else if (items.length + fresh.length >= MAX_TASKS) full++;
    else {
      keys.add(key);
      fresh.push({ id: `${now.toString(36)}-${(seq++).toString(36)}`, text });
    }
  }
  if (fresh.length) change(thread, (cur) => [...cur, ...fresh], now);
  return { added: fresh.length, known, full };
}

/** An item taken off a list, and where it was: `restoreTask` puts it back (Undo). */
export interface RemovedTask {
  item: TaskItem;
  index: number;
}

export function removeTask(thread: string, id: string, now = Date.now()): RemovedTask | null {
  const items = useTaskLists.getState().lists[thread]?.items ?? [];
  const index = items.findIndex((i) => i.id === id);
  const item = items[index];
  if (!item) return null;
  change(thread, (cur) => cur.filter((i) => i.id !== id), now);
  return { item, index };
}

/** The removed item back where it was (or at the end, when the list got shorter); never twice. */
export function restoreTask(thread: string, removed: RemovedTask, now = Date.now()): void {
  change(thread, (cur) => (cur.some((i) => i.id === removed.item.id) ? cur : [...cur.slice(0, removed.index), removed.item, ...cur.slice(removed.index)]), now);
}

/** Items of thread `thread` that went out, each as Dispatch entry `entry`: sent now. */
export function taskItemsSent(thread: string, went: readonly { id: string; entry: string }[], now = Date.now()): void {
  const by = new Map(went.map((w) => [w.id, w.entry]));
  change(thread, (cur) => (cur.some((i) => by.has(i.id)) ? cur.map((i) => (by.has(i.id) ? { ...i, sent: now, entry: by.get(i.id) } : i)) : cur), now);
}

/** The sent items go; how many. */
export function clearSentTasks(thread: string, now = Date.now()): number {
  const sent = useTaskLists.getState().lists[thread]?.items.filter((i) => i.sent !== undefined).length ?? 0;
  if (sent) change(thread, (cur) => cur.filter((i) => i.sent === undefined), now);
  return sent;
}

/** The whole list goes; it is returned for `restoreTaskList` (Undo). */
export function clearTaskList(thread: string, now = Date.now()): TaskList | null {
  const list = useTaskLists.getState().lists[thread] ?? null;
  if (list) change(thread, () => [], now);
  return list;
}

/** A cleared list back, before whatever was added since. */
export function restoreTaskList(thread: string, list: TaskList, now = Date.now()): void {
  change(thread, (cur) => {
    const ids = new Set(list.items.map((i) => i.id));
    return [...list.items, ...cur.filter((i) => !ids.has(i.id))].slice(0, MAX_TASKS);
  }, now);
}
