/**
 * Device-local state of the inspector's cards (`tf.inspector`): which cards are collapsed, the side
 * questions (btw) the user dismissed or collapsed per session, and the subagent branches the user
 * opened or closed per session. The pure reducers below carry the logic (and the tests); the store
 * only persists their results. Groups inside a card that start collapsed keep only what the user opened.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";

/** Card ids: the inspector tabs plus the Session card's own tiles. */
export type CardId = "note" | "overview" | "spend" | "throughput" | "resources" | "btw" | "todos" | "agents" | "jobs" | "artifacts" | "files" | "chat" | "tree" | "secrets";

/** Groups inside a card that start collapsed (the Artifacts card's Logs and Subagent outputs); only the ones the user opened are stored. */
export type GroupId = "outputs" | "logs";

/** Marks kept per session (side questions, subagent branches), and sessions kept: the oldest fall out, so the store stays small. */
export const MAX_MARK_IDS = 300;
export const MAX_MARK_SESSIONS = 40;

/** What the user did with a session's side questions. */
export interface BtwMarks {
  dismissed: string[];
  collapsed: string[];
  /** Up to when they have seen the messages side answers hold for the agent (host time of the questions). */
  seen?: number;
}

export type BtwState = Record<string, BtwMarks>;

const NO_MARKS: BtwMarks = { dismissed: [], collapsed: [] };

/**
 * The session a mark belongs to. omp's session id is stable across pane and agent ids, so a
 * dismissal survives reopening the session; before the bridge reports it, the agent id stands in.
 */
export function sessionScope(hostId: string, agentId: string, sessionId: string | undefined): string {
  return sessionId ? `${hostId}/s:${sessionId}` : `${hostId}/a:${agentId}`;
}

export function marksOf(state: BtwState, scope: string): BtwMarks {
  return state[scope] ?? NO_MARKS;
}

function merge(list: readonly string[], ids: readonly string[], on: boolean): string[] {
  if (!on) {
    const drop = new Set(ids);
    return list.filter((id) => !drop.has(id));
  }
  const have = new Set(list);
  const out = [...list, ...ids.filter((id) => !have.has(id))];
  return out.length > MAX_MARK_IDS ? out.slice(out.length - MAX_MARK_IDS) : out;
}

/** `scope` set to `next` (gone when null) as the newest scope; the oldest scopes beyond the cap go. */
function withScope<M>(state: Record<string, M>, scope: string, next: M | null): Record<string, M> {
  const { [scope]: _old, ...rest } = state;
  if (next === null) return rest;
  const out: Record<string, M> = { ...rest, [scope]: next };
  const scopes = Object.keys(out);
  for (const s of scopes.slice(0, Math.max(0, scopes.length - MAX_MARK_SESSIONS))) delete out[s];
  return out;
}

/** Sets (or clears) `field` for `ids` in `scope`; the scope becomes the newest, the oldest scopes beyond the cap go. */
export function markBtw(state: BtwState, scope: string, field: "dismissed" | "collapsed", ids: readonly string[], on: boolean): BtwState {
  if (ids.length === 0) return state;
  const cur = marksOf(state, scope);
  const next: BtwMarks = { ...cur, [field]: merge(cur[field], ids, on) };
  // dismissing makes "collapsed" moot
  if (field === "dismissed" && on) next.collapsed = merge(next.collapsed, ids, false);
  return withScope(state, scope, next.dismissed.length === 0 && next.collapsed.length === 0 && !next.seen ? null : next);
}

/** Remembers that the user has seen what side answers asked up to `at` hold for the agent; the scope becomes the newest. */
export function seeBtw(state: BtwState, scope: string, at: number): BtwState {
  const cur = marksOf(state, scope);
  return at > (cur.seen ?? 0) ? withScope<BtwMarks>(state, scope, { ...cur, seen: at }) : state;
}

/** The rows still shown: dismissed ones are gone. */
export function visibleBtw<T extends { id: string }>(rows: readonly T[], marks: BtwMarks): T[] {
  if (marks.dismissed.length === 0) return [...rows];
  const gone = new Set(marks.dismissed);
  return rows.filter((r) => !gone.has(r.id));
}

/** Subagent branches the user opened or closed in a session; the others follow `opensByDefault` (subagents/grouping.ts). */
export interface SubMarks {
  open: string[];
  closed: string[];
}

export type SubsState = Record<string, SubMarks>;

const NO_SUB_MARKS: SubMarks = { open: [], closed: [] };

export function subMarksOf(state: SubsState, scope: string): SubMarks {
  return state[scope] ?? NO_SUB_MARKS;
}

/** Remembers that the user opened (or closed) subagent `id`'s branch in `scope`; the scope becomes the newest. */
export function markSub(state: SubsState, scope: string, id: string, open: boolean): SubsState {
  const cur = subMarksOf(state, scope);
  return withScope(state, scope, { open: merge(cur.open, [id], open), closed: merge(cur.closed, [id], !open) });
}

interface CardsState {
  /** Collapsed cards (only collapsed ones are stored: everything is open by default). */
  collapsed: Partial<Record<CardId, true>>;
  /** Collapsed-by-default groups the user opened, per device (not per session: it is a taste, not a place). */
  groupsOpen: Partial<Record<GroupId, true>>;
  btw: BtwState;
  subs: SubsState;
  setCollapsed(id: CardId, collapsed: boolean): void;
  toggle(id: CardId): void;
  markBtw(scope: string, field: "dismissed" | "collapsed", ids: readonly string[], on: boolean): void;
  seeBtw(scope: string, at: number): void;
  markSub(scope: string, id: string, open: boolean): void;
  toggleGroup(id: GroupId): void;
}

function withCollapsed(map: CardsState["collapsed"], id: CardId, collapsed: boolean): CardsState["collapsed"] {
  if (!!map[id] === collapsed) return map;
  const { [id]: _drop, ...rest } = map;
  return collapsed ? { ...rest, [id]: true } : rest;
}

export const useInspectorCards = create<CardsState>()(
  persist(
    (set) => ({
      collapsed: {},
      groupsOpen: {},
      btw: {},
      subs: {},
      setCollapsed: (id, collapsed) => set((s) => ({ collapsed: withCollapsed(s.collapsed, id, collapsed) })),
      toggle: (id) => set((s) => ({ collapsed: withCollapsed(s.collapsed, id, !s.collapsed[id]) })),
      markBtw: (scope, field, ids, on) => set((s) => ({ btw: markBtw(s.btw, scope, field, ids, on) })),
      seeBtw: (scope, at) => set((s) => ({ btw: seeBtw(s.btw, scope, at) })),
      markSub: (scope, id, open) => set((s) => ({ subs: markSub(s.subs, scope, id, open) })),
      toggleGroup: (id) =>
        set((s) => {
          const { [id]: was, ...rest } = s.groupsOpen;
          return { groupsOpen: was ? rest : { ...rest, [id]: true } };
        }),
    }),
    { name: "tf.inspector", version: 1, storage: createJSONStorage(() => deviceStorage), partialize: ({ collapsed, groupsOpen, btw, subs }) => ({ collapsed, groupsOpen, btw, subs }) },
  ),
);

/** `[collapsed, toggle]` of a card. */
export function useCardCollapsed(id: CardId): [boolean, () => void] {
  const collapsed = useInspectorCards((s) => !!s.collapsed[id]);
  const toggle = useInspectorCards((s) => s.toggle);
  return [collapsed, () => toggle(id)];
}

/** `[open, toggle]` of a group that starts collapsed: closed until the user opens it, then open on this device until they close it. */
export function useGroupOpen(id: GroupId): [boolean, () => void] {
  const open = useInspectorCards((s) => !!s.groupsOpen[id]);
  const toggle = useInspectorCards((s) => s.toggleGroup);
  return [open, () => toggle(id)];
}

/** Opens a card (a request to look at it: a slash command, a tab pick). */
export function expandCard(id: string): void {
  const s = useInspectorCards.getState();
  if (s.collapsed[id as CardId]) s.setCollapsed(id as CardId, false);
}
