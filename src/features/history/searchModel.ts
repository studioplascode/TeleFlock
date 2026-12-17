import type { HostClient } from "@/core";
import type { PastSession, SearchPage, SearchResults, SearchSnippet, SearchStop, SessionIndexStatus, SessionSearchHit } from "@/core/gen";
import { formatInt } from "@/design/lib/format";

/** Fewest non-space characters a message search starts at. */
export const MIN_QUERY = 2;
/** Quiet time after the last keystroke before a search starts. */
export const DEBOUNCE_MS = 300;
/** Long-poll wait: how long the host holds a poll for new hits. */
export const POLL_WAIT_MS = 1500;
/** The host's cap on matching sessions per search (its default). */
export const HIT_LIMIT = 100;
/** Sessions the session index answers with for Past sessions (merged with its list). */
export const INDEX_LIMIT = 200;
/** While the host's session index is building, its answer is asked for again this often. */
export const INDEX_REFRESH_MS = 2000;

/** What the dialog searches the messages for: the trimmed query, or null while it is too short. */
export function searchQuery(q: string): string | null {
  const t = q.trim();
  return t.replace(/\s/g, "").length >= MIN_QUERY ? t : null;
}

export type SearchStatus = "idle" | "searching" | "done" | "unsupported" | "error";

export interface SearchState {
  status: SearchStatus;
  hits: SessionSearchHit[];
  /** Session files read so far, and in all. */
  files: number;
  filesTotal: number;
  stopped?: SearchStop;
  elapsedMs: number;
  error?: string;
  /** How the host answered: its session index (hosts ≥ 0.10.0), or reading the files (`search.start`). */
  via?: "index" | "scan";
  /** The host's session index, as its last answer described it (also when it was not ready and the files were read). */
  index?: SessionIndexStatus;
  /** Index answers: sessions that matched (`hits` holds the best of them), and whether only the newest matches were weighed. */
  total?: number;
  partial?: boolean;
}

export const IDLE: SearchState = { status: "idle", hits: [], files: 0, filesTotal: 0, elapsedMs: 0 };
export const SEARCHING: SearchState = { ...IDLE, status: "searching" };

/** The state after the host answered with `page` (its hits are the ones after those held). */
export function applyPage(prev: SearchState, page: SearchPage): SearchState {
  return {
    status: page.done ? "done" : "searching",
    hits: page.hits.length ? [...prev.hits, ...page.hits] : prev.hits,
    files: page.files,
    filesTotal: page.filesTotal,
    stopped: page.stopped,
    elapsedMs: page.elapsedMs,
    via: "scan",
    ...(prev.index ? { index: prev.index } : {}),
  };
}

/** The state after the session index answered: its best hits, so far while it is still building. */
export function applyResults(r: SearchResults): SearchState {
  return {
    status: r.index.building ? "searching" : "done",
    hits: r.hits,
    files: r.index.sessions,
    filesTotal: r.index.sessionsTotal,
    elapsedMs: r.elapsedMs,
    via: "index",
    index: r.index,
    total: r.total,
    partial: r.partial,
  };
}

/** The index has read nothing yet (its first build has not started): the files are searched instead. */
export function indexEmpty(i: SessionIndexStatus): boolean {
  return i.files === 0;
}

function codeOf(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e);
}

/** The state after a request failed: an older host answers `unknown_method` for every search method. */
export function failed(prev: SearchState, e: unknown): SearchState {
  if (codeOf(e) === "unknown_method") return { ...IDLE, status: "unsupported" };
  return { ...prev, status: "error", error: messageOf(e) };
}

export interface SearchParams {
  query: string;
  cwd?: string;
  /** Sessions the session index answers with (default `INDEX_LIMIT`). */
  indexLimit?: number;
  /** Matching sessions a file search stops at (default: the host's, `HIT_LIMIT`). */
  scanLimit?: number;
}

export interface SearchRun {
  /** Stops the run: no more callbacks, the host drops a search still going. */
  cancel(): void;
  /** Resolves once the run has no request in flight. */
  settled: Promise<void>;
}

export interface SearchCallbacks {
  /** A page of a file search (`search.start` / `search.poll`). */
  page(page: SearchPage): void;
  /** An answer of the session index (`search.query`); again while it builds. */
  results(r: SearchResults): void;
  /** The index has read nothing yet: the files are searched instead (pages follow). */
  indexNotReady?(index: SessionIndexStatus): void;
  error(e: unknown): void;
}

/**
 * One search. The host's session index first (`search.query`, hosts ≥ 0.10.0): its answer at once,
 * and again every `INDEX_REFRESH_MS` while it is still building. A host before it (`unknown_method`)
 * or an index that has read nothing yet: the files are searched (`search.start`, then `search.poll`,
 * a long poll, until the host reports the end). One request at a time (a cancel may overlap, to cut
 * a pending poll or wait short). After `cancel()` nothing more is reported and a file search the
 * host still runs is cancelled. `after` delays the first request until the previous run has settled.
 */
export function startSearch(host: Pick<HostClient, "call">, params: SearchParams, on: SearchCallbacks, after: Promise<void> = Promise.resolve()): SearchRun {
  let live = true;
  let searchId: string | undefined;
  let ended = false;
  let wake: (() => void) | undefined;
  const drop = () => {
    if (searchId && !ended) host.call("search.cancel", { searchId }).catch(() => {});
    ended = true;
  };
  // `Promise.withResolvers` is newer than some webviews TeleFlock runs in (older WebKitGTK, Android).
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  const cwd = params.cwd ? { cwd: params.cwd } : {};
  const settled = (async () => {
    await after;
    if (!live) return;
    try {
      for (;;) {
        let r: SearchResults;
        try {
          r = await host.call("search.query", { query: params.query, ...cwd, limit: params.indexLimit ?? INDEX_LIMIT });
        } catch (e) {
          if (codeOf(e) === "unknown_method") break;
          throw e;
        }
        if (!live) return;
        if (indexEmpty(r.index)) {
          on.indexNotReady?.(r.index);
          break;
        }
        on.results(r);
        if (!r.index.building) return;
        await pause(INDEX_REFRESH_MS);
        if (!live) return;
      }
      if (!live) return;
      let held = 0;
      let page = await host.call("search.start", { query: params.query, ...cwd, ...(params.scanLimit ? { limit: params.scanLimit } : {}), waitMs: POLL_WAIT_MS });
      for (;;) {
        searchId = page.searchId;
        ended = page.done;
        if (!live) return drop();
        held += page.hits.length;
        on.page(page);
        if (page.done) return;
        page = await host.call("search.poll", { searchId: page.searchId, after: held, waitMs: POLL_WAIT_MS });
      }
    } catch (e) {
      if (live) on.error(e);
    }
  })();
  return {
    settled,
    cancel() {
      if (!live) return;
      live = false;
      wake?.();
      drop();
    },
  };
}

// ------------------------------------------------------------------ the merged list

export interface Entry {
  s: PastSession;
  /** The content hit of this session (absent: only its title, folder or id matched). */
  hit?: SessionSearchHit;
}

/** Whether a session's title, folder or id holds the (lowercased) needle. */
export function metaMatches(s: PastSession, needle: string): boolean {
  return `${s.title ?? ""} ${s.cwd ?? ""} ${s.id}`.toLowerCase().includes(needle);
}

/**
 * The sessions to list: those whose title/folder/id match (the instant filter), plus those with
 * content hits, merged by file. A hit's own `PastSession` fills in sessions the list lacks (older
 * than its newest-N); the list's copy wins otherwise (its `live`/`agentId` are fresher).
 */
export function mergeEntries(list: readonly PastSession[], hits: readonly SessionSearchHit[], needle: string): Entry[] {
  const byFile = new Map<string, SessionSearchHit>();
  for (const h of hits) byFile.set(h.session.file, h);
  const out: Entry[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    const hit = byFile.get(s.file);
    if (hit || !needle || metaMatches(s, needle)) out.push({ s, hit });
    seen.add(s.file);
  }
  for (const h of hits) if (!seen.has(h.session.file)) out.push({ s: h.session, hit: h });
  return out;
}

/**
 * What Find looks for when a snippet is opened: the text the host marked in it, which is in that
 * row as written. Not the query: the session index matches words as prefixes, in any order and
 * apart ("cache invalid" finds "invalidate the cache"), which Find's literal match would not find
 * there. None when the snippet marks nothing: the session opens at the row without Find.
 */
export function snippetNeedle(sn: SearchSnippet | undefined): string | undefined {
  const hit = sn?.hit.trim();
  return hit || undefined;
}

/** The label of a snippet: who said it, or which tool call/output it is in. */
export function snippetLabel(sn: SearchSnippet): string {
  switch (sn.kind) {
    case "user":
      return "You";
    case "assistant":
      return "omp";
    case "thinking":
      return "thinking";
    case "toolCall":
      return sn.tool ? `${sn.tool} call` : "tool call";
    case "toolOutput":
      return sn.tool ? `${sn.tool} output` : "tool output";
    case "summary":
      return "summary";
    case "other":
      return "note";
  }
}

/** When the index's first build starts, as a few words ("in 2 min"), or undefined once it has. */
function startsIn(index: SessionIndexStatus, now: number): string | undefined {
  if (index.startsAt === undefined || index.startsAt <= now) return undefined;
  const min = Math.ceil((index.startsAt - now) / 60_000);
  return min <= 1 ? "in a minute" : `in ${min} min`;
}

/**
 * What the host's session index says about itself, for a line under results: building (how far),
 * not started yet, sessions left out for its size budget, or its own note; undefined when it is
 * complete and has nothing to say.
 */
export function indexNote(index: SessionIndexStatus | undefined, now: number): string | undefined {
  if (!index) return undefined;
  const later = startsIn(index, now);
  if (later && index.files === 0) return `The session index starts ${later}`;
  if (index.building) return `Indexing ${formatInt(index.sessions)} of ${formatInt(index.sessionsTotal)} sessions`;
  if (index.note) return index.leftOut > 0 ? `${index.note} (${formatInt(index.leftOut)} not searched)` : index.note;
  if (index.leftOut > 0) return `${formatInt(index.leftOut)} older sessions are not indexed`;
  return undefined;
}

/** One line under the list: what is being searched, and why a search stopped. */
export function searchNote(s: SearchState, now = Date.now()): string | undefined {
  if (s.via === "index" && (s.status === "searching" || s.status === "done")) {
    const index = indexNote(s.index, now);
    if (s.status === "searching") return `${index ?? "Indexing sessions"}: showing matches so far`;
    if (index) return index;
    if (s.partial) return "Showing the best matches of the newest sessions";
    if (s.total !== undefined && s.total > s.hits.length) return `Showing the best ${formatInt(s.hits.length)} of ${formatInt(s.total)} matching sessions`;
    return undefined;
  }
  switch (s.status) {
    case "searching":
      if (s.index) return `Searching messages… ${s.files} of ${s.filesTotal} sessions · ${indexNote(s.index, now) ?? "The session index is not ready yet"}`;
      return s.filesTotal > 0 ? `Searching messages… ${s.files} of ${s.filesTotal} sessions` : "Searching messages…";
    case "unsupported":
      return "This host's TeleFlock is too old to search messages";
    case "error":
      return `Couldn't search messages: ${s.error ?? "unknown error"}`;
    case "done":
      if (s.stopped === "hits") return `Showing the first ${s.hits.length} matching sessions`;
      if (s.stopped === "time") return `Stopped after ${Math.round(s.elapsedMs / 1000)} s`;
      if (s.stopped === "bytes") return `Stopped after reading ${s.files} of ${s.filesTotal} sessions (size limit)`;
      return undefined;
    default:
      return undefined;
  }
}

/** Key of the preview's find scope. */
export function previewScope(hostId: string, file: string): string {
  return `preview:${hostId}:${file}`;
}
