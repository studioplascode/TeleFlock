import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";
import { scanRefs } from "@/features/refs/tokens";
import type { DispatchIssue } from "./issues";
import { suggestionsWentOut } from "./suggest";
import { taskItemsSent } from "./taskList";

/*
 * A task put in a composer's draft from one of Dispatch's lists: a suggestion's (Suggest work, `suggest.ts`) or a task
 * list's item (`taskList.ts`). It goes out with the draft's next send while the text still holds its first line, and
 * its list counts it as gone then. One per draft. A task list item's is kept across reloads, as its list is; a
 * suggestion's lives in memory, as its list does.
 */

/** A suggestion's task in a draft: once it goes out, the suggestion is under way (`suggestionsWentOut`). */
export interface TakenSuggestion {
  kind: "suggestion";
  id: string;
  /** Its place's list (`placeKey`) and its thread. */
  listKey: string;
  thread: string;
  task: string;
  /** An issue suggestion's issue: its text and comments go with the task. */
  issue?: DispatchIssue;
}

/** A task list's item in a draft: once it goes out, the item is sent (`taskItemsSent`). */
export interface TakenItem {
  kind: "item";
  id: string;
  thread: string;
  task: string;
}

export type Taken = TakenSuggestion | TakenItem;

/** Drafts holding an item, kept at most. */
const KEPT_MAX = 50;

interface TakenState {
  /** By draft key. */
  drafts: Record<string, Taken>;
}

/** Task list items in drafts, as saved; anything else left out. */
function itemsOf(drafts: unknown): Record<string, TakenItem> {
  if (!drafts || typeof drafts !== "object") return {};
  const items = Object.entries(drafts as Record<string, Partial<TakenItem> | null>).filter(
    (e): e is [string, TakenItem] => e[1]?.kind === "item" && typeof e[1].id === "string" && typeof e[1].thread === "string" && typeof e[1].task === "string",
  );
  return Object.fromEntries(items.slice(-KEPT_MAX));
}

export const useTaken = create<TakenState>()(
  persist(() => ({ drafts: {} as Record<string, Taken> }), {
    name: "tf.dispatch.taken",
    version: 1,
    storage: createJSONStorage(() => deviceStorage),
    partialize: (s): TakenState => ({ drafts: itemsOf(s.drafts) }),
    merge: (saved, current) => ({ ...current, drafts: { ...itemsOf((saved as Partial<TakenState> | undefined)?.drafts), ...current.drafts } }),
  }),
);

/** Task `t` is now draft `draftKey`'s text (what it took before is forgotten). */
export function takeTask(draftKey: string, t: Taken): void {
  useTaken.setState((s) => ({ drafts: { ...s.drafts, [draftKey]: t } }));
}

/** The draft went back to what it was (Undo), or out: nothing taken is in it. */
export function forgetTaken(draftKey: string): void {
  useTaken.setState((s) => {
    if (!s.drafts[draftKey]) return s;
    const drafts = { ...s.drafts };
    delete drafts[draftKey];
    return { drafts };
  });
}

/** `text` still holds `task`: its first line. */
export function holdsTask(text: string, task: string): boolean {
  const lead = task.split("\n", 1)[0]?.trim();
  return !!lead && text.includes(lead);
}

/**
 * Draft `draftKey` going out as `prompt`: what was taken into it, while the text still holds its task's first line or
 * names a suggestion's issue, and that issue while the text names it outside TeleFlock's quoted blocks, so its text
 * and comments go with the task even before the composer resolved the reference.
 */
export function takenIn(draftKey: string, prompt: string): { taken?: Taken; issue?: DispatchIssue } {
  const t = useTaken.getState().drafts[draftKey];
  if (!t) return {};
  const ref = t.kind === "suggestion" ? t.issue : undefined;
  const issue = ref && scanRefs(prompt, { bang: ref.forge === "gitlab", message: true, skipQuoted: true }).some((r) => r.id === ref.id) ? ref : undefined;
  return { ...(issue || holdsTask(prompt, t.task) ? { taken: t } : {}), ...(issue ? { issue } : {}) };
}

/** Draft `draftKey` went out as Dispatch entry `entry`, with `went` in it (`takenIn`): its list counts it as gone. */
export function draftSent(draftKey: string, went: Taken | undefined, entry: string): void {
  forgetTaken(draftKey);
  if (went?.kind === "suggestion") suggestionsWentOut(went.listKey, went.thread, [{ id: went.id, entry }]);
  else if (went) taskItemsSent(went.thread, [{ id: went.id, entry }]);
}
