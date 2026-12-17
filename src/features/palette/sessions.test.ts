import { describe, expect, test } from "bun:test";
import type { PastSession, SearchSnippet, SessionIndexStatus, SessionSearchHit } from "@/core/gen";
import { countIn, type Needle, needleOf } from "@/features/session/find/match";
import { bestSnippet, type HostHits, mergeHits, pickAction, sectionNote, type SessionRow } from "./sessions";

const sess = (file: string, over: Partial<PastSession> = {}): PastSession => ({ file, id: `id-${file}`, title: file, cwd: "/code/app", updatedAt: 1, live: false, ...over });
const sn = (over: Partial<SearchSnippet> = {}): SearchSnippet => ({ kind: "toolOutput", before: "", hit: "x", after: "", rowId: "r1", at: 5, ...over });
const hit = (s: PastSession, over: Partial<SessionSearchHit> = {}): SessionSearchHit => ({ session: s, matches: 1, snippets: [], ...over });
const host = (hostId: string, hits: SessionSearchHit[], over: Partial<HostHits> = {}): HostHits => ({ hostId, status: "done", hits, ...over });
const index = (over: Partial<SessionIndexStatus> = {}): SessionIndexStatus => ({ sessions: 10, sessionsTotal: 10, files: 40, filesTotal: 40, building: false, bytes: 1, budget: 2, leftOut: 0, ...over });
const row = (h: SessionSearchHit, hostId = "forge"): SessionRow => ({ hostId, hit: h, key: `${hostId}\u0000${h.session.file}` });
const name = (id: string) => ({ forge: "forge", studio: "studio-pc" })[id] ?? id;
const nobody = () => undefined;

describe("the palette's Sessions section", () => {
  test("hosts' hits merge by score; hosts that read their files follow, newest first; the list is capped", () => {
    const forge = host("forge", [hit(sess("/f/a"), { score: 40 }), hit(sess("/f/b"), { score: 12 })]);
    const studio = host("studio", [hit(sess("/s/c"), { score: 31 })]);
    const old = host("old", [hit(sess("/o/d", { updatedAt: 10 })), hit(sess("/o/e", { updatedAt: 20 }))]);
    const rows = mergeHits([old, forge, studio]);
    expect(rows.map((r) => r.hit.session.file)).toEqual(["/f/a", "/s/c", "/f/b", "/o/e", "/o/d"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(5);
    expect(mergeHits([forge, studio], 2).map((r) => r.hostId)).toEqual(["forge", "studio"]);
    // The same file name on two hosts is two rows.
    expect(mergeHits([host("forge", [hit(sess("/same"))]), host("studio", [hit(sess("/same"))])])).toHaveLength(2);
  });

  test("a row shows what the user asked or the session concluded before tool output", () => {
    const h = hit(sess("/a"), { snippets: [sn({ kind: "toolOutput", at: 1 }), sn({ kind: "user", at: 2, rowId: "u2" }), sn({ kind: "summary", at: 3 })] });
    expect(bestSnippet(h)?.rowId).toBe("u2");
    expect(bestSnippet(hit(sess("/b")))).toBeUndefined();
    expect(bestSnippet(hit(sess("/c"), { snippets: [sn({ kind: "thinking", at: 1, rowId: "t1" }), sn({ kind: "thinking", at: 2, rowId: "t2" })] }))?.rowId).toBe("t2");
  });

  test("its line: searching, indexing (per host when there are several), not started, too old", () => {
    expect(sectionNote([host("forge", [], { status: "searching" })], name, 0, false)).toBe("Searching sessions…");
    expect(sectionNote([host("forge", [hit(sess("/a"))], { status: "searching" })], name, 0, false)).toBeUndefined();
    expect(sectionNote([host("forge", [], { index: index({ building: true, sessions: 3412, sessionsTotal: 7482 }) })], name, 0, false)).toBe("Indexing 3,412 of 7,482 sessions");
    expect(
      sectionNote([host("forge", [], { index: index({ building: true, sessions: 3, sessionsTotal: 9 }) }), host("studio", [], { status: "unsupported" })], name, 0, true),
    ).toBe("Indexing 3 of 9 sessions on forge · studio-pc's TeleFlock is too old to search sessions");
    expect(sectionNote([host("forge", [], { index: index({ files: 0, startsAt: 120_000 }) })], name, 0, false)).toBe("The session index starts in 2 min");
    expect(sectionNote([host("forge", [hit(sess("/a"))], { index: index() })], name, 0, false)).toBeUndefined();
  });

  test("picking: the live agent with Find on its match, a subagent's match or a past session in the preview", () => {
    const live = sess("/s/live.jsonl", { live: true, agentId: "ag1" });
    const own = row(hit(live, { snippets: [sn({ kind: "user", hit: "needle", rowId: "u9", at: 9 })] }));
    expect(pickAction(own, nobody)).toEqual({ kind: "find", hostId: "forge", agentId: "ag1", needle: "needle", target: { rowId: "u9", at: 9 } });
    // Only its title matched: the agent itself.
    expect(pickAction(row(hit(live)), nobody)).toEqual({ kind: "agent", hostId: "forge", agentId: "ag1" });
    // A subagent's transcript matched: its preview, even for a live session.
    const sub = row(hit(live, { snippets: [sn({ rowId: "t:c1", file: "/s/live/Explore.jsonl", transcript: "Explore" })] }));
    expect(pickAction(sub, nobody)).toMatchObject({ kind: "preview", target: { file: "/s/live/Explore.jsonl", transcript: "Explore", rowId: "t:c1", query: "x" } });
    // A parked agent that ran the file: its session view.
    const past = row(hit(sess("/s/past.jsonl"), { snippets: [sn({ rowId: "u1" })] }));
    expect(pickAction(past, (h, f) => (h === "forge" && f === "/s/past.jsonl" ? "parked1" : undefined))).toMatchObject({ kind: "find", agentId: "parked1" });
    // Anything else: the preview at the match.
    expect(pickAction(past, nobody)).toEqual({ kind: "preview", hostId: "forge", target: { session: past.hit.session, query: "x", rowId: "u1", at: 5, file: undefined, transcript: undefined } });
  });

  test("Ctrl+K “cache invalid” found “Please invalidate the cache”: Find looks for the marked text, in that row, and lands there", () => {
    // The index matched both words as prefixes, out of order and apart; the host marked the longest
    // word as it is written in the row (find/index/query.rs `snippet_of`).
    const row_text = "Please invalidate the cache before the rollout";
    const marked = sn({ kind: "user", before: "Please ", hit: "invalid", after: "ate the cache before the rollout", rowId: "u7", at: 7 });
    const query = "cache invalid";
    // What Find counts in the row for a needle (`find/match.ts`, the app's literal matcher).
    const literal = (needle: string) => countIn(row_text, needleOf(needle, false) as Needle);
    expect(literal(query)).toBe(0);

    const live = row(hit(sess("/s/live.jsonl", { live: true, agentId: "ag1" }), { snippets: [marked] }));
    const pick = pickAction(live, nobody);
    expect(pick).toEqual({ kind: "find", hostId: "forge", agentId: "ag1", needle: "invalid", target: { rowId: "u7", at: 7 } });
    expect(pick.kind === "find" && pick.needle ? literal(pick.needle) : 0).toBeGreaterThan(0);

    // A past session: the preview opens on the same row, Find on the same marked text.
    const past = pickAction(row(hit(sess("/s/past.jsonl"), { snippets: [marked] })), nobody);
    expect(past).toMatchObject({ kind: "preview", target: { query: "invalid", rowId: "u7", at: 7 } });

    // A snippet that marks nothing (the index folded the word, e.g. “cafe” for “café”): the row, no Find.
    const unmarked = sn({ kind: "user", hit: "", after: "Le café est fermé", rowId: "u8", at: 8 });
    expect(pickAction(row(hit(sess("/s/live.jsonl", { live: true, agentId: "ag1" }), { snippets: [unmarked] })), nobody)).toEqual({ kind: "find", hostId: "forge", agentId: "ag1", target: { rowId: "u8", at: 8 } });
    expect(pickAction(row(hit(sess("/s/past.jsonl"), { snippets: [unmarked] })), nobody)).toMatchObject({ kind: "preview", target: { query: "", rowId: "u8" } });
  });
});
