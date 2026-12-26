import type { SearchSnippet, SessionIndexStatus, SessionSearchHit, SnippetKind } from "@/core/gen";
import { indexNote, snippetNeedle } from "@/features/history/searchModel";
import type { PreviewTarget } from "@/features/history/SessionPreview";

/*
 * The navbar search's Sessions section (the command palette): every connected host's session hits
 * in one list. Pure parts; the hook and the rows are `SessionHits.tsx`.
 */

/** Quiet time after the last keystroke before the hosts are asked. */
export const PALETTE_DEBOUNCE_MS = 200;
/** Sessions each host's index answers with. */
export const INDEX_PER_HOST = 8;
/** Sessions a host without an index (before 0.10.0) stops its file search at. */
export const SCAN_PER_HOST = 4;
/** Rows the section shows. */
export const SHOWN = 8;
/**
 * Where the section ranks among the palette's groups, on the fuzzy scale of `fuzzy.ts`: above a
 * group whose best command only matched in the middle of a word or as scattered letters, below
 * one with a word or a keyword that starts with the query.
 */
export const SECTION_RANK = 500;

export interface HostHits {
  hostId: string;
  status: "searching" | "done" | "unsupported" | "error";
  hits: SessionSearchHit[];
  /** The host's session index as it described itself (hosts ≥ 0.10.0). */
  index?: SessionIndexStatus;
  error?: string;
}

export interface SessionRow {
  hostId: string;
  hit: SessionSearchHit;
  /** Unique across hosts. */
  key: string;
}

/**
 * Every host's hits in one list, at most `max`: hits the session indexes ranked (their scores are
 * comparable across hosts) best first, then hits of hosts that read their files, newest first.
 */
export function mergeHits(hosts: readonly HostHits[], max = SHOWN): SessionRow[] {
  const rows: SessionRow[] = [];
  for (const h of hosts) for (const hit of h.hits) rows.push({ hostId: h.hostId, hit, key: `${h.hostId}\u0000${hit.session.file}` });
  rows.sort((a, b) => {
    const sa = a.hit.score;
    const sb = b.hit.score;
    if (sa !== undefined && sb !== undefined) return sb - sa;
    if (sa !== undefined) return -1;
    if (sb !== undefined) return 1;
    return b.hit.session.updatedAt - a.hit.session.updatedAt;
  });
  return rows.slice(0, max);
}

const KIND_ORDER: Record<SnippetKind, number> = { user: 0, summary: 1, assistant: 2, thinking: 3, toolCall: 4, other: 5, toolOutput: 6 };

/** The snippet a row shows: what the user asked or the session concluded before tool output; the newest of equals. */
export function bestSnippet(hit: SessionSearchHit): SearchSnippet | undefined {
  let best: SearchSnippet | undefined;
  for (const sn of hit.snippets) {
    if (!best || KIND_ORDER[sn.kind] <= KIND_ORDER[best.kind]) best = sn;
  }
  return best;
}

/**
 * The line the section shows under its rows: hosts still answering, indexing (how far), or too old
 * to search; `name` gives a host's name, which a single host's line leaves out.
 */
export function sectionNote(hosts: readonly HostHits[], name: (hostId: string) => string, now: number, multi: boolean): string | undefined {
  const on = (h: HostHits) => (multi ? ` on ${name(h.hostId)}` : "");
  const notes: string[] = [];
  for (const h of hosts) {
    const index = indexNote(h.index, now);
    if (index) notes.push(`${index}${on(h)}`);
    else if (h.status === "unsupported") notes.push(`${multi ? `${name(h.hostId)}'s` : "This host's"} TeleFlock is too old to search sessions`);
    else if (h.status === "error") notes.push(`Couldn't search sessions${on(h)}: ${h.error ?? "unknown error"}`);
  }
  if (notes.length) return notes.join(" · ");
  if (hosts.some((h) => h.status === "searching") && hosts.every((h) => h.hits.length === 0)) return "Searching sessions…";
  return undefined;
}

/** What picking a row does. */
export type SessionPick =
  /**
   * The agent on the board that ran it, at the match: Find on the snippet's marked text (in that row
   * as written, `snippetNeedle`), landing on its row; no needle: the session only.
   */
  | { kind: "find"; hostId: string; agentId: string; needle?: string; target: { rowId?: string; at?: number } }
  /** The live agent (the session's title or folder matched). */
  | { kind: "agent"; hostId: string; agentId: string }
  /** The Past sessions preview, at the match (a subagent's: in its transcript). */
  | { kind: "preview"; hostId: string; target: PreviewTarget };

/**
 * A live session (or a parked agent that ran it) opens in its agent's session view, with Find on
 * the match when it is in the session's own transcript; anything else, and a match in a subagent's
 * transcript, opens the Past sessions preview at the match. Either lands on the snippet's row with
 * the snippet's marked text as Find's needle, never the query itself: the index matches the
 * query's words as prefixes in any order, which Find's literal match would not find in that row.
 * `agentOf` names the board's agent of a session file, if any.
 */
export function pickAction(row: SessionRow, agentOf: (hostId: string, file: string) => string | undefined): SessionPick {
  const { hostId, hit } = row;
  const s = hit.session;
  const sn = bestSnippet(hit);
  const needle = snippetNeedle(sn);
  const agentId = s.live && s.agentId ? s.agentId : agentOf(hostId, s.file);
  if (agentId && !sn?.file) {
    if (sn) return { kind: "find", hostId, agentId, ...(needle ? { needle } : {}), target: { rowId: sn.rowId, at: sn.at } };
    if (s.live) return { kind: "agent", hostId, agentId };
  }
  return { kind: "preview", hostId, target: { session: s, query: needle ?? "", rowId: sn?.rowId, at: sn?.at, file: sn?.file, transcript: sn?.transcript } };
}
