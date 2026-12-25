# Past sessions (dialog, owner: Search)

The sessions omp has written on one host, listed to resume or fork (`host.sessions` + `host.resume`),
now with **full-text search across every session file** (`search.*`, tf-hostd ≥ 0.7.0) and a
read-only **preview** that opens at a match. Opened from the palette, the board and the sidebar's "Past sessions…"
(`openPastSessions({ hostId, cwd, workspaceId })`, scoped to a folder).

| File | Role |
|---|---|
| `PastSessionsDialog.tsx` | The dialog: host / group (Date, Repo) / folder-scope controls, one search box, the merged list, the footer (Resume / Fork / Open live agent, "Resume into"), resume progress (it can be left: `../workspace/shared/launches.ts`, a toast then says how it went; selecting a session being resumed shows it again), and the drill-in to the preview. Keyboard: ↑/↓ walk **stops**: a session, then its snippets; Enter on a session selects it (again: resume, or open when live), Enter on a snippet opens it at the match |
| `SessionList.tsx` | Virtualised, grouped list. Rows with content hits show their match count and up to three snippets (kind label, the hit in the `<mark>` style); row heights are measured (estimate: row + 40 px per snippet) |
| `useSessionSearch.ts` | The hook: query → debounced search → the host's session index, or a long-polled file search → state. See below |
| `searchModel.ts` | Pure parts, tested in `searchModel.test.ts`: `searchQuery` (≥ 2 non-space characters), `startSearch` (`search.query` first, asked again while the index builds; else start + poll loop; with cancel), `applyResults` / `applyPage` / `failed` (state reducer; `unknown_method` → `unsupported`), `mergeEntries` (list + hits by `file`), `snippetLabel`, `indexNote` / `searchNote` (index, progress and stop texts). The navbar search (`src/features/palette/SessionHits.tsx`) runs the same `startSearch` on every connected host |
| `SessionPreview.tsx` | Read-only transcript of a session file around a match; the dialog's drill-in (Back button), full height on phones |
| `previewWindow.ts` | Pure window of rows the preview holds (`windowOf`, `prepend`, `append`, `hasOlder`, `hasNewer`); tests `previewWindow.test.ts` |

## Search

One box filters two ways at once. The **instant filter** (title, folder, session id over the newest
200 sessions) is unchanged. With two or more non-space characters, `useSessionSearch` also asks the
host for **content hits**, 300 ms after the query settles (`cwd` = the dialog's folder scope):

- **The host's session index** (tf-hostd ≥ 0.10.0, architecture §3.27 "Session index"):
  `search.query { limit: 200 }` answers at once with ranked hits over every session file of the host
  (subagents' transcripts and archived sessions included) and the index's status; while the index
  builds it is asked again every 2 s ("Indexing 5 of 9 sessions: showing matches so far").
- **The files themselves**, on older hosts (`unknown_method`) and while the index has read nothing
  yet (the first minutes after the host's TeleFlock started): `search.start` (`waitMs` 1500), then
  `search.poll { after }` until `done`.

One request is in flight at a time; a new query, host, scope or closing the dialog cancels (a pending
wait ends, a file search gets `search.cancel`), a run waits for the previous one's pending request,
and answers of a superseded search are dropped by key. Nothing is asked once the search ended or the
dialog closed.

The list is `mergeEntries(list, hits, needle)`: sessions whose title/folder/id match, plus sessions
with content hits, merged by `file`; a hit's own `PastSession` fills in sessions older than the
list's newest 200 (the list's copy wins otherwise, its `live`/`agentId` are fresher). Grouping is as
before (Live now / date buckets, or repository).

Texts under the box: from the index, `Indexing 3,412 of 7,482 sessions`, `The session index starts in
2 min`, sessions left out for its size budget, `Showing the best 200 of 340 matching sessions`; from
a file search `Searching messages… 34 of 77 sessions` (with why the index is not used yet); after a
stop `Showing the first N matching sessions` (limit), `Stopped after 20 s`, a size-limit text; on an
older host (`unknown_method`) `This host's TeleFlock is too old to search messages`, and the box falls
back to today's title/folder/id filter.

A snippet from a subagent's transcript carries its name (`SearchSnippet.transcript`) and opens the
preview of that transcript (`SearchSnippet.file`). A session omp archived (`.jsonl.gz`) previews, but
its footer explains that omp must restore it before it can be resumed.

## Open at match

Clicking a snippet (or Enter on it):

- **Live agent, or a parked agent that ran the file** (a match in the session's own transcript) → `openFind(agentKey(hostId, agentId), { query, target: { rowId, at } })`, close the dialog, navigate to the agent. The session view's Find lands on the match; rows not loaded yet are paged in by Find (`session.find`, which parked agents answer too).
- **Anything else** → the preview of the file (a subagent's match: of its transcript).

`openPastSessions({ hostId, preview })` opens the dialog straight on a preview: the navbar search's
session rows do so for sessions no agent on the board shows.

## Preview

`search.read { file, around: rowId, aroundAt: at }` returns a window of rows (120) around the match,
`{ items, start, rows }`. They render with `TranscriptLog` + `ItemRow` like a subagent transcript,
outside the session store. Older rows page in by scrolling up (`search.read { before: firstId }`,
`hasMore`); newer ones by the "Show later messages" button under the last row (`after: lastId`).
Find scope is `preview:<hostId>:<file>`: once the rows are in, `openFind(scope, { query, target })`
highlights the query and lands on the match; `FindBar` gets a local `FindSource` (loaded rows only:
no `search`/`loadUntil`, so it says it searches the loaded messages while older/newer rows exist).
The scope is dropped when the preview closes. The footer is the dialog's: Resume, Fork / Open live
agent, "Resume into".

## Demo

`src/core/demo/search.ts` (`?demo`, forge only; studio-pc plays a tf-hostd before 0.7.0 and answers
`unknown_method`) serves `search.query/start/poll/cancel/read` and `session.find`: live agents' real
rows, and deterministic synthetic rows for the seeded old sessions (ids derived from the file name, so
a snippet's `rowId` is what `search.read` returns); every third seeded session has an "Explore"
subagent transcript. The index "builds" for 40 s after the first query (newest sessions first), so
its progress shows; a file search grows three files per answer. Tests: `src/core/demo/search.test.ts`.
