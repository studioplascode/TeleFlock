import { type ReactNode, useEffect } from "react";
import { create } from "zustand";
import { core, navigate, type SessionEntry, toApiError } from "@/core";
import { coreStore } from "@/core/store/store";
import type { ApiError, McpFailureKind, McpList, McpScope, McpTestResult } from "@/core/gen";
import { toast } from "@/design";
import { queueKey } from "@/features/session/composer/queue";
import { closeSheet, openSheet } from "@/features/shell/sheets";
import { covers, definitionOf, failedCalls, type Fix, type FixHow, loadsSignedIn } from "./fix";
import { useMcpPrefs } from "./store";

/*
 * State behind the fixes a failed MCP call offers (`FixStrip.tsx`, architecture §3.15 "Failed
 * calls"): the folder's MCP list each card reads its server from, what fixed a server in a session,
 * the Test running or shown, and the actions themselves. Device-local and in memory: a reload of the
 * app starts over (a later successful call of the server still settles its old failures).
 */

/** The session a card belongs to and the server it failed on. */
export interface FixTarget {
  hostId: string;
  agentId: string;
  /** `${hostId}::${agentId}` (the core's agent key). */
  sessionKey: string;
  /** The folder whose MCP list the card reads (the session's, or none: user level, its folder gone). */
  cwd?: string;
  server: string;
  /** Which definition sessions use (absent: an imported one). */
  scope?: McpScope;
}

/** A Test of the server from this session's cards: running since `startedAt`, or its outcome. */
export interface FixTest {
  startedAt?: number;
  result?: McpTestResult;
  error?: string;
}

/** The folder's MCP list, as the cards of its sessions read it: the last one that came, and the error of the last read that failed. */
export interface FolderList {
  list?: McpList;
  error?: ApiError;
  /** When it was read (0: read it again on the next card). */
  at: number;
  loading: boolean;
}

interface FixState {
  /** `fixKey` → what fixed the server in that session. */
  fixes: Record<string, Fix>;
  /** `fixKey` → the action running from that session's cards. */
  busy: Record<string, "test" | "reload" | "retry">;
  tests: Record<string, FixTest>;
  /** `listKey` → the folder's list. */
  lists: Record<string, FolderList>;
}

export const useMcpFixes = create<FixState>()(() => ({ fixes: {}, busy: {}, tests: {}, lists: {} }));

export const fixKey = (sessionKey: string, server: string): string => `${sessionKey}\u0000${server}`;
export const listKey = (hostId: string, cwd: string | undefined): string => `${hostId}\u0000${cwd ?? ""}`;

/** A list younger than this answers a new card (a failed read: `ERROR_FRESH_MS`); a sign-in from a card and Open server read it again. */
const LIST_FRESH_MS = 90_000;
const ERROR_FRESH_MS = 10_000;
/** The read in flight per `listKey`: only the newest read's answer is kept, whichever comes first. */
const asking = new Map<string, { n: number; done: Promise<void> }>();
let reads = 0;

function setList(k: string, v: FolderList): void {
  useMcpFixes.setState((s) => ({ lists: { ...s.lists, [k]: v } }));
}

/**
 * The folder's list, asked once at a time and kept while fresh (`force`: again now). With it, the sign-ins TeleFlock
 * completed on the host reach the sessions it shows the servers of (`signedInElsewhere`).
 */
export function ensureList(hostId: string, cwd: string | undefined, force = false): Promise<void> {
  followSignIns();
  const k = listKey(hostId, cwd);
  const known = useMcpFixes.getState().lists[k];
  const running = asking.get(k);
  if (!force && running) return running.done;
  if (!force && known && Date.now() - known.at < (known.error ? ERROR_FRESH_MS : LIST_FRESH_MS)) {
    signedInElsewhere(hostId);
    return Promise.resolve();
  }
  const n = ++reads;
  const newest = () => asking.get(k)?.n === n;
  setList(k, { ...known, at: known?.at ?? 0, loading: true });
  const done = core
    .host(hostId)
    .call("mcp.list", cwd ? { cwd } : {})
    .then(
      (list) => {
        if (!newest()) return;
        setList(k, { list, at: Date.now(), loading: false });
        signedInElsewhere(hostId);
      },
      (e: unknown) => {
        // The list it had stays: a refresh that failed takes nothing away.
        if (newest()) setList(k, { list: useMcpFixes.getState().lists[k]?.list, error: toApiError(e), at: Date.now(), loading: false });
      },
    )
    .finally(() => {
      if (newest()) asking.delete(k);
    });
  asking.set(k, { n, done });
  return done;
}

/** Reads the folder's list again on the next card that asks (an answer on its way is dropped). */
function markStale(hostId: string, cwd: string | undefined): void {
  const k = listKey(hostId, cwd);
  asking.delete(k);
  useMcpFixes.setState((s) => {
    const l = s.lists[k];
    return l ? { lists: { ...s.lists, [k]: { ...l, at: 0, loading: false } } } : s;
  });
}

/** The failures a sign-in fixes, and every failure a fix can. */
const AUTH: readonly McpFailureKind[] = ["signedOut", "authFailed"];
const FIXABLE: readonly McpFailureKind[] = ["signedOut", "authFailed", "unreachable", "timeout"];

/** The newest failure of `server` of one of `kinds` in a loaded session (host time; `upTo`: at or before it), if it has one. */
function newestFailure(sessionKey: string, server: string, kinds: readonly McpFailureKind[], upTo = Infinity): number | undefined {
  const e = coreStore.getState().sessions[sessionKey];
  if (!e) return undefined;
  let newest: number | undefined;
  for (const c of failedCalls(e.itemIds.map((id) => e.items[id]))) if (c.failure.server === server && kinds.includes(c.failure.kind) && c.at <= upTo) newest = Math.max(newest ?? c.at, c.at);
  return newest;
}

/**
 * The fix `how` makes of `server` in session `k` up to `through`. Within the failures the fix there
 * already covered, "asked the agent to retry" stays (and the retry tf-hostd holds for a reload), and
 * so does the omp process it was fixed in (`Fix.pid`) unless this is a new sign-in.
 */
function fixOf(k: string, server: string, how: FixHow, through: number): Fix {
  const cur = useMcpFixes.getState().fixes[fixKey(k, server)];
  const same = cur !== undefined && cur.through >= through;
  const pid = same && how !== "signedIn" ? cur.pid : coreStore.getState().agents[k]?.omp?.pid;
  return { how, through, retried: same && cur.retried, ...(same && cur.held !== undefined ? { held: cur.held } : {}), ...(pid !== undefined ? { pid } : {}) };
}

/**
 * The fixes `how` makes in the host's loaded sessions (but `skip`) with failures (`kinds`) of
 * `server` whose folders load definition `def` (`definitionOf` their folders' lists: the same file,
 * scope and definition, shadowing honoured), each up to its own newest failure. A session whose
 * folder's list this device hasn't read gets none.
 */
function sameDefinition(hostId: string, server: string, def: string | undefined, how: FixHow, kinds: readonly McpFailureKind[], skip?: string): Record<string, Fix> {
  const out: Record<string, Fix> = {};
  if (!def) return out;
  const { sessions, agents } = coreStore.getState();
  const { lists } = useMcpFixes.getState();
  for (const k of Object.keys(sessions)) {
    if (k === skip || !k.startsWith(`${hostId}::`)) continue;
    const newest = newestFailure(k, server, kinds);
    if (newest !== undefined && definitionOf(lists[listKey(hostId, agents[k]?.cwd ?? undefined)]?.list, server) === def) out[fixKey(k, server)] = fixOf(k, server, how, newest);
  }
  return out;
}

/**
 * Records that `how` fixed the server: in this session up to its newest failure (at least the
 * card's own, `at`). A sign-in or a Test that connected fixes the definition, so it also reaches
 * the host's other loaded sessions with failures of that server whose folders load that same
 * definition; a reload is the session's own.
 */
export function recordFix(t: FixTarget, how: FixHow, at: number): void {
  const through = Math.max(newestFailure(t.sessionKey, t.server, FIXABLE) ?? at, at);
  const fixes: Record<string, Fix> = { [fixKey(t.sessionKey, t.server)]: fixOf(t.sessionKey, t.server, how, through) };
  if (how === "signedIn" || how === "connected") {
    const def = definitionOf(useMcpFixes.getState().lists[listKey(t.hostId, t.cwd)]?.list, t.server);
    Object.assign(fixes, sameDefinition(t.hostId, t.server, def, how, FIXABLE, t.sessionKey));
  }
  useMcpFixes.setState((s) => ({ fixes: { ...s.fixes, ...fixes } }));
}

/**
 * Sign-ins TeleFlock completed on the host (`HostInfo.mcpSignIns`: from the MCP page, a card, another
 * device): each fixes the signed-out and refused calls of its server made before it, in the host's
 * loaded sessions whose folders load that definition (`loadsSignedIn`), where no fix covers them yet.
 * A session whose folder's list this device hasn't read gets none. A server that only says it is
 * signed in (`McpServer.signedIn` turning true in a later list) counts for nothing: an edit of its
 * config can say that.
 */
function signedInElsewhere(hostId: string): void {
  const { hosts, sessions, agents } = coreStore.getState();
  const signIns = hosts[hostId]?.state.info.mcpSignIns;
  if (!signIns?.length) return;
  const { fixes, lists } = useMcpFixes.getState();
  const made: Record<string, Fix> = {};
  for (const k of Object.keys(sessions)) {
    if (!k.startsWith(`${hostId}::`)) continue;
    const list = lists[listKey(hostId, agents[k]?.cwd ?? undefined)]?.list;
    for (const s of signIns) {
      if (!loadsSignedIn(list, s)) continue;
      const newest = newestFailure(k, s.name, AUTH, s.at);
      const fk = fixKey(k, s.name);
      if (newest !== undefined && !covers(made[fk] ?? fixes[fk], newest)) made[fk] = fixOf(k, s.name, "signedIn", newest);
    }
  }
  if (Object.keys(made).length > 0) useMcpFixes.setState((s) => ({ fixes: { ...s.fixes, ...made } }));
}

let following = false;

/** Spreads each sign-in the host announces as it comes (`HostInfo.mcpSignIns`, the same on every device). Idempotent. */
function followSignIns(): void {
  if (following) return;
  following = true;
  coreStore.subscribe((s, prev) => {
    if (s.hosts === prev.hosts) return;
    for (const [hostId, h] of Object.entries(s.hosts)) if (h.state.info.mcpSignIns !== prev.hosts[hostId]?.state.info.mcpSignIns) signedInElsewhere(hostId);
  });
}

/**
 * What became of a retry tf-hostd holds for a waiting reload (`text`; `after`: the failures it retries):
 * `waiting` while the session's queue lists it (`QueueInfo.afterReload`), `sent` once its row is in the
 * transcript after them, else `none` (Stop, Mark done, a cancel, another message or its 15 minutes
 * dropped it; or it was never held).
 */
export function heldRetry(e: SessionEntry | undefined, text: string, after: number): "waiting" | "sent" | "none" {
  if (!e) return "none";
  const key = queueKey(text);
  if (e.meta?.queue.afterReload?.some((t) => queueKey(t) === key)) return "waiting";
  for (let i = e.itemIds.length - 1; i >= 0; i--) {
    const it = e.items[e.itemIds[i]!];
    if (!it) continue;
    if (it.at <= after) break;
    if (it.kind === "user" && queueKey(it.text) === key) return "sent";
  }
  return "none";
}

function setBusy(k: string, what: FixState["busy"][string] | null): void {
  useMcpFixes.setState((s) => {
    const busy = { ...s.busy };
    if (what) busy[k] = what;
    else delete busy[k];
    return { busy };
  });
}

/** The definition omp's `mcp.*` refs address for the session's server. */
function ref(t: FixTarget): { cwd?: string; name: string; scope?: McpScope } {
  return { ...(t.cwd ? { cwd: t.cwd } : {}), name: t.server, ...(t.scope ? { scope: t.scope } : {}) };
}

/** Test: connects the server the way a session in its folder would; connected counts as a fix. `at`: the card's failure. */
export async function testServer(t: FixTarget, at: number): Promise<void> {
  const k = fixKey(t.sessionKey, t.server);
  setBusy(k, "test");
  useMcpFixes.setState((s) => ({ tests: { ...s.tests, [k]: { startedAt: Date.now() } } }));
  try {
    const result = await core.host(t.hostId).call("mcp.test", ref(t));
    useMcpFixes.setState((s) => ({ tests: { ...s.tests, [k]: { result } } }));
    if (result.status === "connected") recordFix(t, "connected", at);
  } catch (e) {
    const err = toApiError(e);
    useMcpFixes.setState((s) => ({ tests: { ...s.tests, [k]: { error: [err.message, err.hint].filter(Boolean).join(" — ") } } }));
  } finally {
    setBusy(k, null);
  }
}

/** Reload MCP in this session (`mcp.reloadSession`): now, or once its turn ends. */
export async function reloadSession(t: FixTarget, at: number): Promise<void> {
  const k = fixKey(t.sessionKey, t.server);
  setBusy(k, "reload");
  try {
    const r = await core.host(t.hostId).call("mcp.reloadSession", { agentId: t.agentId });
    recordFix(t, r.now ? "reloaded" : "reloadQueued", at);
  } catch (e) {
    const err = toApiError(e);
    toast({ title: `Couldn't reload MCP in this session`, description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error" });
  } finally {
    setBusy(k, null);
  }
}

/** Sign in: the MCP page's sign-in in a sheet (it survives the transcript scrolling the card away); done counts as a fix. */
export function signIn(t: FixTarget, at: number, panel: (onDone: () => void, onClose: () => void) => ReactNode): void {
  openSheet({
    title: `Sign in to ${t.server}`,
    description: "omp signs in on the host; you approve it in this device's browser.",
    content: panel(() => {
      recordFix(t, "signedIn", at);
      void ensureList(t.hostId, t.cwd, true);
    }, closeSheet),
  });
}

/**
 * Open server: the MCP page of the host, at the session's folder, with the server's row open and
 * lit. What the user does there (a sign-in, switching it on, a longer timeout) reaches the card when
 * they come back: its list is read again then.
 */
export function openServer(t: FixTarget): void {
  markStale(t.hostId, t.cwd);
  const prefs = useMcpPrefs.getState();
  prefs.setFolder(t.hostId, t.cwd);
  prefs.setSection("servers");
  prefs.focusServer(t.hostId, t.server);
  navigate({ name: "mcp", hostId: t.hostId });
}

/**
 * Tell the agent to retry: the one follow-up (`retryMessage`) the user saw on the button. A turn
 * that runs gets it after it ends (a follow-up, never a steer into what it does now). With
 * `afterReload` (the session's reload waits for its turn to end) tf-hostd sends it once that reload
 * ran (`mcp.reloadSession {followUp}`): sent now, it would reach the agent before the reload. tf-hostd
 * holds it meanwhile (`Fix.held`), in the session's queue, where it can be cancelled.
 */
export async function tellRetry(t: FixTarget, text: string, afterReload: boolean): Promise<void> {
  const k = fixKey(t.sessionKey, t.server);
  setBusy(k, "retry");
  try {
    let how: FixHow | undefined;
    if (afterReload) {
      const r = await core.host(t.hostId).call("mcp.reloadSession", { agentId: t.agentId, followUp: text });
      how = r.now ? "reloaded" : "reloadQueued";
    } else {
      const running = coreStore.getState().agents[t.sessionKey]?.column === "running";
      await core.host(t.hostId).call("agent.prompt", { agentId: t.agentId, text, images: [], delivery: running ? "followUp" : "auto" });
    }
    useMcpFixes.setState((s) => {
      const cur = s.fixes[k];
      return cur ? { fixes: { ...s.fixes, [k]: { ...cur, ...(how ? { how } : {}), retried: true, held: how === "reloadQueued" ? text : undefined } } } : s;
    });
  } catch (e) {
    const err = toApiError(e);
    toast({ title: "Couldn't send the retry", description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error" });
  } finally {
    setBusy(k, null);
  }
}

// ---------------------------------------------------------------- the prompt cache

/** omp's setting that applies tool changes at once, rewriting the cached prompt (`context.applyToolChangesImmediately`). */
export const APPLY_TOOLS_SETTING = "context.applyToolChangesImmediately";
/** `listKey` → the setting as sessions in that folder see it (its project's `.omp` settings over the global ones). */
const useApplyNowStore = create<{ byFolder: Record<string, boolean> }>()(() => ({ byFolder: {} }));
/** When each folder's setting was last asked for: again after `SETTING_FRESH_MS`, or `SETTING_RETRY_MS` after a failed ask. */
const askedAt = new Map<string, number>();
const SETTING_FRESH_MS = 5 * 60_000;
const SETTING_RETRY_MS = 60_000;

/**
 * `context.applyToolChangesImmediately` as sessions started in `cwd` on the host see it
 * (`omp.settingValues {cwd}`; hosts before 0.10.0 answer the global value). omp's default, off,
 * until the host answers; a failed ask is not kept, so a later card asks again.
 */
export function useApplyToolsNow(hostId: string, cwd: string | undefined, wanted: boolean): boolean {
  const k = listKey(hostId, cwd);
  const known = useApplyNowStore((s) => s.byFolder[k]);
  useEffect(() => {
    const at = askedAt.get(k);
    if (!wanted || (at !== undefined && Date.now() - at < (known === undefined ? SETTING_RETRY_MS : SETTING_FRESH_MS))) return;
    askedAt.set(k, Date.now());
    void core
      .host(hostId)
      .call("omp.settingValues", { keys: [APPLY_TOOLS_SETTING], ...(cwd ? { cwd } : {}) })
      .then(
        (r) => useApplyNowStore.setState((s) => ({ byFolder: { ...s.byFolder, [k]: r.values[APPLY_TOOLS_SETTING] === true } })),
        () => {},
      );
  }, [hostId, cwd, k, wanted, known]);
  return known ?? false;
}
