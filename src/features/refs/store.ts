import { useEffect } from "react";
import { create } from "zustand";
import { core, toApiError } from "@/core";
import type { ForgeItem, ForgeItemKind, ForgeItemsResult, ForgeRepoRef } from "@/core/gen";

/*
 * What `#12` and `!7` name, per checkout (`RefScope`: a host and a folder of the repository), asked of
 * the host lazily (`forge.refs`, hosts ≥ 0.10.0): every chip that shows asks for its reference, the asks
 * of one scope wait a moment and go as one call (at most 50 references), and the answers are kept (an
 * open item a minute, a closed or merged one ten, a number that names nothing two). A scope whose host
 * can't answer (no remote on a forge, gh or glab missing or signed out, a rate limit, a host before
 * 0.10.0) is left alone for a while: its references stay plain text. The `#` picker's lists are kept too:
 * the last one shows at once while a newer one is read. Nothing here ever blocks a render.
 */

/** Where references are looked up: a host and a folder of the checkout (an agent's worktree). */
export interface RefScope {
  hostId: string;
  cwd: string;
}

export const scopeKey = (s: RefScope): string => `${s.hostId}\u0000${s.cwd}`;

/** How long an answer is used before a chip that shows asks again. */
export const REF_TTL = { open: 60_000, ended: 600_000, missing: 120_000 } as const;
/** Why nothing resolves in a scope, and for how long it is left alone (by the host's error code). */
const DOWN_MS: Record<string, number> = {
  unknown_method: 30 * 60_000,
  no_remote: 10 * 60_000,
  cli_missing: 10 * 60_000,
  not_found: 10 * 60_000,
  not_signed_in: 2 * 60_000,
  rate_limited: 60_000,
  not_connected: 15_000,
};
const DOWN_DEFAULT_MS = 30_000;
/** Asks of one scope made within this long go as one call. */
const BATCH_MS = 40;
/** The host's limit per call. */
const PER_CALL = 50;

export interface Known {
  /** null: the reference names nothing. */
  item: ForgeItem | null;
  at: number;
}

/** A scope whose references don't resolve for now, and why (`code`: the host's error code). */
export interface RefsDown {
  code: string;
  message: string;
  hint?: string;
  until: number;
}

interface RefsState {
  /** `scopeKey\0#12` → what it names. */
  known: Record<string, Known>;
  /** The repository each scope's references are looked up in, once a host said. */
  repos: Record<string, ForgeRepoRef>;
  down: Record<string, RefsDown>;
}

export const useRefs = create<RefsState>()(() => ({ known: {}, repos: {}, down: {} }));

const knownKey = (scope: RefScope, id: string): string => `${scopeKey(scope)}\u0000${id}`;

/** An answer still good at `now`. */
export function isFresh(k: Known, now: number): boolean {
  const ttl = k.item === null ? REF_TTL.missing : k.item.state === "open" ? REF_TTL.open : REF_TTL.ended;
  return now - k.at < ttl;
}

/**
 * Whether `item`, answered at `at`, replaces what is known of it: not with an older state of it (the host's last list),
 * nor with a plainer answer that says nothing new (a picker's row has no description or checks).
 */
function replaces(item: ForgeItem, at: number, known: Known | undefined): boolean {
  if (!known?.item) return true;
  const was = known.item.updatedAt ?? 0;
  const is = item.updatedAt ?? 0;
  return is === was ? at >= known.at && (item.detailed || !known.item.detailed) : is > was;
}

const pending = new Map<string, { scope: RefScope; ids: Set<string> }>();
const inflight = new Set<string>();
/** The calls on their way (`flushRefs` waits for them). */
const calls = new Set<Promise<void>>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** Whether `scope` answers nothing for now. */
function isDown(sk: string, now: number): boolean {
  const d = useRefs.getState().down[sk];
  return !!d && d.until > now;
}

/** Asks for `id` in `scope` unless its answer is fresh or on its way (batched with the scope's other asks). */
export function wantRef(scope: RefScope, id: string): void {
  const sk = scopeKey(scope);
  const k = knownKey(scope, id);
  const now = Date.now();
  const s = useRefs.getState();
  if (isDown(sk, now) || inflight.has(k)) return;
  // GitHub names no merge request: `!7` is text there.
  if (id.startsWith("!") && s.repos[sk]?.forge === "github") return;
  const known = s.known[k];
  if (known && isFresh(known, now)) return;
  let p = pending.get(sk);
  if (!p) pending.set(sk, (p = { scope, ids: new Set() }));
  p.ids.add(id);
  timer ??= setTimeout(flush, BATCH_MS);
}

function flush(): void {
  timer = null;
  for (const [sk, { scope, ids }] of pending) {
    pending.delete(sk);
    const all = [...ids];
    for (let i = 0; i < all.length; i += PER_CALL) track(resolve(scope, all.slice(i, i + PER_CALL)));
  }
}

function track(call: Promise<void>): void {
  calls.add(call);
  void call.finally(() => calls.delete(call));
}

/** Test seam: sends what waits for its batch now, and settles every call on its way. */
export async function flushRefs(): Promise<void> {
  clearTimeout(timer ?? undefined);
  flush();
  await Promise.all([...calls]);
}

/** One `forge.refs` call: its answers, or the scope left alone for a while. */
async function resolve(scope: RefScope, ids: string[], opts: { detail?: boolean; refresh?: boolean } = {}): Promise<void> {
  const sk = scopeKey(scope);
  const keys = ids.map((id) => knownKey(scope, id));
  for (const k of keys) inflight.add(k);
  try {
    const r = await core.host(scope.hostId).call("forge.refs", { cwd: scope.cwd, refs: ids, ...opts });
    const at = Date.now();
    useRefs.setState((s) => {
      const known = { ...s.known };
      for (const item of r.items) {
        const k = knownKey(scope, item.id);
        if (replaces(item, at, known[k])) known[k] = { item, at };
      }
      for (const id of r.missing) known[knownKey(scope, id)] = { item: null, at };
      const { [sk]: _gone, ...down } = s.down;
      return { known, repos: { ...s.repos, [sk]: r.repo }, down };
    });
  } catch (err) {
    const e = toApiError(err);
    const until = Date.now() + (DOWN_MS[e.code] ?? DOWN_DEFAULT_MS);
    useRefs.setState((s) => ({ down: { ...s.down, [sk]: { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}), until } } }));
  } finally {
    for (const k of keys) inflight.delete(k);
  }
}

/**
 * A hover card's item read again whole, when the answer it has is older than 10 s or a plain one: a GitHub row from
 * the picker lacks the description and the checks, a GitLab merge request its checks and review.
 */
export async function readDetail(scope: RefScope, id: string): Promise<void> {
  const k = knownKey(scope, id);
  const known = useRefs.getState().known[k];
  if (inflight.has(k) || isDown(scopeKey(scope), Date.now())) return;
  if (known?.item && known.item.detailed && Date.now() - known.at < 10_000) return;
  const call = resolve(scope, [id], { detail: true, refresh: true });
  track(call);
  await call;
}

/** Items the host listed for the picker, as of `at` (0: its last list, however old): their chips resolve without another call. */
function learnItems(scope: RefScope, repo: ForgeRepoRef, items: readonly ForgeItem[], at: number): void {
  useRefs.setState((s) => {
    const known = { ...s.known };
    for (const item of items) {
      const k = knownKey(scope, item.id);
      if (replaces(item, at, known[k])) known[k] = { item, at };
    }
    return { known, repos: { ...s.repos, [scopeKey(scope)]: repo } };
  });
}

/**
 * What `id` names in `scope`: the item, null for nothing, undefined while not known (or never asked: no
 * scope, `ask` false). Asking is batched and never blocks.
 */
export function useForgeRef(scope: RefScope | null, id: string, ask = true): ForgeItem | null | undefined {
  const k = scope ? knownKey(scope, id) : "";
  const known = useRefs((s) => (k ? s.known[k] : undefined));
  const hostId = scope?.hostId;
  const cwd = scope?.cwd;
  useEffect(() => {
    if (ask && hostId && cwd) wantRef({ hostId, cwd }, id);
  }, [ask, hostId, cwd, id]);
  return known ? known.item : undefined;
}

/** The repository a scope's references are looked up in, once a host said. */
export function useScopeRepo(scope: RefScope | null): ForgeRepoRef | undefined {
  return useRefs((s) => (scope ? s.repos[scopeKey(scope)] : undefined));
}

/** Why a scope's references don't resolve right now, while they don't. */
export function useScopeDown(scope: RefScope | null): RefsDown | undefined {
  return useRefs((s) => {
    const d = scope ? s.down[scopeKey(scope)] : undefined;
    return d && d.until > Date.now() ? d : undefined;
  });
}

/* ───────────── the # picker's lists ───────────── */

export interface ItemsQuery {
  query: string;
  mine: boolean;
  label: string | null;
  kind?: ForgeItemKind;
}

/** A list younger than this is shown without asking again. */
const LIST_TTL = 30_000;
const LISTS_MAX = 100;
/** How long the host may hold an ask for the newer list it reads (its own limit), and how often it is asked for that one. */
const FOLLOW_MS = 20_000;
const FOLLOWS = 3;
/** The last list of each query, the one answered longest ago first (`at` 0: the host was reading a newer one). */
const lists = new Map<string, { at: number; list: ForgeItemsResult }>();

function keepList(key: string, list: ForgeItemsResult, at: number): void {
  lists.delete(key);
  lists.set(key, { at, list });
  for (const oldest of lists.keys()) {
    if (lists.size <= LISTS_MAX) break;
    lists.delete(oldest);
  }
}

/**
 * The scope's open issues and pull or merge requests for `q` (`forge.items`), their items into the cache. `show` gets
 * the last list at once, this app's or the host's, then the newer one once the host has read it (`more`: that is still
 * to come). Rejects only when there was nothing to show.
 */
export async function listItems(scope: RefScope, q: ItemsQuery, show: (list: ForgeItemsResult, more: boolean) => void): Promise<void> {
  const query = q.query.trim();
  const key = [scopeKey(scope), query, q.mine, q.label ?? "", q.kind ?? ""].join("\u0000");
  const kept = lists.get(key);
  let last = kept?.list;
  if (kept) {
    const fresh = Date.now() - kept.at < LIST_TTL;
    show(kept.list, !fresh);
    if (fresh) return;
  }
  const ask = { cwd: scope.cwd, ...(query ? { query } : {}), ...(q.mine ? { mine: true } : {}), ...(q.label ? { label: q.label } : {}), ...(q.kind ? { kind: q.kind } : {}), limit: 30 };
  try {
    for (let n = 0; n <= FOLLOWS; n++) {
      last = await core.host(scope.hostId).call("forge.items", { ...ask, waitMs: n === 0 ? 0 : FOLLOW_MS });
      const more = !!last.refreshing && n < FOLLOWS;
      const at = last.refreshing ? 0 : Date.now();
      keepList(key, last, at);
      learnItems(scope, last.repo, last.items, at);
      show(last, more);
      if (!more) return;
    }
  } catch (err) {
    if (!last) throw err;
    show(last, false);
  }
}

/** Where the row at `at` of `before` is in `after`, the newer list shown in its place (gone: the row now there). */
export function sameRow(before: readonly ForgeItem[], at: number, after: readonly ForgeItem[]): number {
  const found = after.findIndex((i) => i.id === before[at]?.id);
  return found >= 0 ? found : Math.min(at, Math.max(0, after.length - 1));
}

/** Test seam: everything forgotten. */
export function resetRefs(): void {
  pending.clear();
  inflight.clear();
  lists.clear();
  clearTimeout(timer ?? undefined);
  timer = null;
  useRefs.setState({ known: {}, repos: {}, down: {} });
}
