# `@/core` — TeleFlock frontend core

Transports, typed client, zustand stores with per-frame batching, imperative pulse/terminal
buses, hash navigation, UI state, and the demo host. Wire types come from `@/core/gen`
(generated from `crates/tf-proto`; never edit).

```ts
import { core, startCore, useAgentKeys, useAgent, navigate } from "@/core";
```

## Boot & backend selection

`startCore()` is idempotent. `main.tsx` calls it before rendering; importing the hooks in a
browser also starts it.

| Backend | Chosen when |
|---|---|
| `tauri` | inside the Tauri webview (`window.__TAURI_INTERNALS__`) — `core_call` / `core_term_input` / `core_events(Channel)` |
| `ws` | `?core=ws://127.0.0.1:7420/ws`, `VITE_TF_CORE`, or a production build served over http(s) (same-origin `/ws`, i.e. tf-devserver). Production builds ignore a cross-origin `?core=`. The devserver token is the page's `?token=` (open the address tf-devserver printed at its start), which moves to the tab's `sessionStorage` for the socket it is for (`transport/devToken.ts`), and is sent as `/ws?token=…`; a token already in the `?core=` URL is kept when the page has none. Refused or missing: the page says so. `vite dev` against a devserver needs `tf-devserver --allow-origin http://localhost:<port>`. Unreachable same-origin devserver → demo |
| `demo` | `?demo` (or `?demo=empty` for zero profiles / onboarding), or the fallback (e.g. `vite dev`). `?demo&long=2000` seeds `forge::pool` with N extra history rows cycling every item kind and ToolView type (long-transcript perf testing; pages via `session.history`). `?demo&lag=900`: `session.open` / `session.history` answer after N ms, and a session opened before shows the rows it held at its close first, as a device's session cache does (`demo/host.ts`) |

Host profiles with `kind: "demo"` always route to the in-process demo engine, even with a real
backend (offline “Try the demo”). Events the real core emits about demo hosts are ignored.

## Client

```ts
core.backend;                                             // "tauri" | "ws" | "demo"
await core.app("hosts.list", {});                         // AppMethods, typed
await core.host(hostId).call("agent.answer", { agentId, requestId, answer }); // HostMethods, typed
core.termInput(hostId, termId, data);                      // fast path, no response
```

Rejections are `CoreError` (`extends Error implements ApiError`: `code`, `message`, `hint?`,
`retryable`). Helpers: `isApiError(e)`, `toApiError(e)`, `apiError(code, msg, {hint, retryable})`.

Other entry points: `onAppEvent(cb)` (raw AppEvents as they arrive, before the store flush —
toasts, `openAgent`), `refreshHost(hostId)` / `refreshAll()` (`state.get`, applied in order),
`flushCoreEvents()` (test seam), and `startCoreWith(transport, { demoClock? })` (DI/test seam,
import from `@/core/client`).

## What the user just did (`atOnce.ts`, `store/expected.ts`)

A click shows its result now, not when its host says so. `showAtOnce(key, { agent?, meta? }, call)` lays a change over the
agent (card, row, header) and its open session's meta while `call` runs and until the host's state agrees with it (10 s
after the call at the latest); a failed call takes it away, telling the user is the caller's (`hostCall(…, { now })` in
`features/session/api.ts` does both). `hosts[id].state` keeps the host's own words, `agents[key]` is what shows. Other news
about the agent goes through underneath, a refused change goes back also under a later one that stands.
`bun test src/core/store/expected.test.ts`.

`useHostSilence(hostId)`: since when an online host has answered nothing (`ConnStatus.silentSince`, set by the app's core
from its own clock), for what must say that the picture stands still. `isResuming(key)`: this app is resuming a parked agent.

A failed `session.open` never takes a transcript off the screen. Without one, a host that was too slow, busy or gone is
asked again every 3 s while the session stays open; any other error shows.

## Stores & hooks

One zustand data store, written once per animation frame (events are queued and reduced in
order; rAF with a 100 ms timer fallback for hidden tabs). Untouched agents, sessions and
transcript rows keep identity, so selectors re-render only what changed.

| Hook | Returns |
|---|---|
| `useHosts(sel?)` / `.getState()` | `{ profiles, status, filter, setFilter(id), loaded }` (filter persisted; `"all"`) |
| `useHostIds()` | host ids in profile order |
| `useHostState(hostId)` | `HeldHostState \| undefined`: the host's state, its agents without their beats (cached snapshot when offline) |
| `useHostStale(hostId)` | `true` when showing a cached snapshot (status ≠ online) |
| `useHostStates()` | `Record<hostId, HeldHostState>` (stable between changes) |
| `useWorkspaces(hostId)` | `Workspace[]` |
| `useAgent(key)` | `AgentView \| undefined` (the `Agent` with `hostId` and `key`, without its beat) |
| `useLastEventAt(key)` / `useTps(key)` / `useTpsSplit(key)` | the agent's beat (`AgentBeat`: `lastEventAt`, to the second; output rate, per spender), which moves several times a second while it works: for a component of its own |
| `useAgentKeys(filter?)` / `useColumnKeys(column, filter?)` | ordered keys. Filter `{ column?, hostId? ("all" ok), workspaceId?, repo?, kind?, q? }`. Order: needs → oldest request first; running → longest running first; review/done → newest first; no column → host, workspace, name |
| `useInbox()` | Needs-you keys across hosts, oldest first |
| `useSession(key)` | `{ status, meta?, itemIds, ui?, hasMore, error?, endedReason? }` — `ui` is `UiRequest \| null` once loaded |
| `useSessionItem(key, itemId)` | one `TranscriptItem` (per-row subscription) |
| `useBtw(key)` | `Record<btwId, { turns: ({ question?, text, done } \| undefined)[] }>`: live `/btw` conversations (asked here or in omp's TUI), deltas accumulated per turn; turns never seen live are holes (fill them from `agent.btwHistory`) |
| `useNotifications(sel?)` / `.getState()` | `{ items (Notification & {hostId, read, resolved?}), unread, markRead(), clear() }`; `markRead`/`clear`, `markAgentNotificationsRead(hostId, agentId)` (an agent's session viewed: everything but its presented documents, which are read when their document is opened) and `markNotificationsRead(hostId, ids)` (the Inbox's Mark read, an opened document) also call `app.notifyRead`, so the core retracts OS notifications and the host marks them read on the other devices; `notifyDone` events mark items read / resolved |
| `useActivity(hostId?)` | `(ActivityEvent & {hostId})[]` newest first; loads `host.activity` on every mount (`watchActivity`: an unwatched feed is not refreshed, so it may have missed entries), refreshes on lane changes/notifications while mounted. `loadOlderActivity(hostId)` pages |
| `useAccountLimits(hostIds, everyMs)` | `Record<hostId, { data?: AccountLimits, error?, loading, receivedAt? }>`; one shared `host.limits` poll per host while anything is mounted, at the shortest cadence asked (`LIMITS_EVERY_MS` 5 min, Usage's `LIMITS_USAGE_EVERY_MS` 1 min; `null` = don't poll); `refreshLimits(hostId)` forces one. Pure helpers in `limits.ts`: `projectWindow` (pace + `runsOut`/`resetsFirst`/`idle`/`exhausted`/`reset`/`unknown`), `paceFromSamples` (the newest reading against one 5 min older when that moved ≥ 2 %, else back to the reading 2 % below within a fifth of the window, 30 min … 24 h; a level held t ≥ 5 min caps it at 1 % per t), `paceBasis` ("5 minutes", or the real basis when it widened), `tightestWindow`, `windowsForModel` (tier windows only for models naming the tier), `sessionLimits(data, sessionId, model, now)`, `describePace` ("At the last 5 minutes' pace you run out in ~40m …"), `formatSpan`, `formatPct` |
| `useSettings(sel?)` / `.getState()` | `Settings & { update(patch), setMuted(key, muted), saveTemplate(t), removeTemplate(id), loaded }` (optimistic, rolls back on error; `mutedAgents`/`templates` always present) |
| `isMuted(key)` / `useIsMuted(key)` | agent muted in `settings.mutedAgents` → suppress needs-you toasts, sounds, OS notifications |
| `useTunnels()` | `TunnelInfo[]` |
| `useForwards()` | `ForwardList \| null` (host-to-host forwarding: rules, status, streams; `forward.list` + `AppEvent::Forwards`; field rules and validation in `forward.ts`) |
| `useBackend()` | current backend |
| `useCore(selector, equal?)` | raw `CoreState` access for aggregates (pass `shallow` for derived arrays/objects) |

Non-reactive: `getAgentViews()`, `getBeat(key)`, `getWorkspacesSnapshot()`, `selectAgentKeys(state, filter)`.

Sessions are ref-counted:

```tsx
useEffect(() => openSession(key), [key]);   // returns release; closes 8 s after the last release
const { itemIds, ui, meta, hasMore } = useSession(key);
// rows: <Row key={id} k={key} id={id} /> → useSessionItem(key, id)
if (hasMore) await loadOlder(key);
```

Live sessions are reopened automatically when a host comes back online or the devserver
socket reconnects. A host patch with a revision gap triggers `state.get`.

## Drafts (`drafts.ts`, `draftImages.ts`, `draftSweep.ts`)

Every user-typed field persists so it survives unmounts (switching agent or view), reloads and
restarts. Keys come from `draftKey(scope, ...parts)` with every context identity the value
belongs to (host, agent key, repo, request id, edited item id or `"new"`).

```ts
const [text, setText, clear] = useDraft(draftKey("review.commit", hostId, cwd));      // useState("") drop-in
const [title, setTitle] = useDraft(draftKey("dialog.rename", agentKey), meta.title);  // prefilled field
const [form, setForm, clearForm] = useDraftState(draftKey("hosts.edit", id ?? "new"), profile); // JSON object
const { form, changed, patch, clear } = useFormDraft(draftKey("automation.editor", hostId, id ?? "new"), saved); // a form over saved values: only the changed fields are kept, the others follow what is saved
drafts.get(key, initial?) / drafts.set(key, value, initial?) / drafts.clear(key) / drafts.clearWhere(pred)
const [images, setImages, clearImages] = useDraftImages(key);                         // composer attachments; setImages(cur => …) edits
```

- A value equal to the field's default (`initial`, `""` by default) deletes the entry; clear form
  drafts only after a successful submit (cancel/close keeps them; a form that opens on one says so and
  offers to start over, `features/workspace/shared/KeptNote.tsx`).
- No drafts: the filter over a list (plain state: it goes with what it was for, and never hides anything
  after a restart), and what may be a secret (in memory at most; `features/mcp/editorDraft.ts` keeps the
  rest of a form that holds one).
- Text: zustand `persist` to localStorage `tf.drafts` with an IndexedDB copy (`mirrored.ts`
  `mirroredItem`: each write stores both under the next revision, the newer wins at start, so a
  kill that cost localStorage its last writes (Chromium commits it 1–5 s or minutes late) loses
  nothing IndexedDB had). Writes debounced (300 ms, flushed on page hide/unload), only in the page
  that called `startDrafts()` (the main page; Quick capture reads them), never throw (quota →
  smaller budget in localStorage, the whole copy in IndexedDB). Persisted copies are pruned by
  `pruneDrafts` (`DRAFT_LIMITS`: 400 entries, 30 days, 1 M chars; newest first).
- Flush (`draftFlush.ts`): `flushAll()` writes every draft store now and resolves once IndexedDB
  has it, after up to 1.5 s for draft work in flight (`trackDraftWork`: `attachImages`, a paste
  waiting for its stored list). `answerFlushRequests()` answers the desktop/Android shell, which
  asks before an update restart, an installer or Quit (architecture §5.4);
  `setDraftWorkBusy(what, on)` tells it about work a restart would lose (uploads in flight).
- Images: `DraftImage { mime, data (base64), preview }`, ≤ `MAX_DRAFT_IMAGES` (8) per key, in memory
  and written through to IndexedDB `tf.drafts`/`images` (`{ images: {mime,data}[], at }`; preview is
  rebuilt). Hydrated on first `useDraftImages(key)`; IndexedDB missing or failing → memory only.
  Edits made before the stored images are read show at once and are replayed in order on top of
  them (an added image lands after them, a clear stays a clear); nothing is written before that.
  Edit with updaters (`setImages(cur => …)`, remove by identity), not lists built from a stale render.
  At open, entries older than 30 days and all but the newest 40 are swept.
- What a file attaches as (`clipboardImages.ts`): `transferFiles(clipboardData | dataTransfer)`
  takes every file of a paste or drop (`items`, else `files`; dropped folders left out), and
  `splitAttachments(files)` sends PNG, JPEG, GIF and WebP inline as images (the formats omp hands
  models; one without a type, as Android providers and some drops hand them over, by its
  extension) and everything else to the host as an upload: videos (`isVideoFile`: `video/*`, or a
  video extension without a type; a `.ts` source typed `video/mp2t` is no video), PDFs, text and
  code, spreadsheets, Office and OpenDocument files, archives, other images (SVG, HEIC…).
- Uploads (`draftUploads.ts`, through `upload.ts`): in memory, with each draft's list written
  through to IndexedDB `tf.draftVideos`/`videos` (the names from when only videos uploaded;
  `hydrateDraftUploads`, on first `useDraftUploads(key)`): an uploaded file comes back as it was,
  one cut off mid-upload as failed ("attach it again": the browser reads a picked file only while
  that page lives; switching agents or views keeps the upload going). `attachUploads(key, hostId |
  null, files)` (≤ `MAX_DRAFT_UPLOADS` (8) per prompt, ≤ 2 GiB each, the same file once; a video
  stays a video, any other file is `kind: "file"`) starts the upload at once when the host is
  known, one upload per host at a time; `startUploads(ids, hostId)` starts waiting ones (Dispatch
  Auto), `whenUploaded(ids)` resolves with `{name, size, path, kind}` once all are up (rejects
  `upload_failed`), `withUploadRefs(text, refs)` appends one line each: `Attached video "<name>"
  (<size>): <host path> (read it to see it)` or `Attached file "<name>" (<size>): <host path> (read
  it to see its contents)`. Removing a chip (`removeDraftUpload`) drops the upload on the host,
  finished or not; a sent one is `detachDraftUploads` + `releaseUploads`. A browser recording
  attaches with a source that uploads itself (`attachUploadSource`, `registerUploadSource`).
  `uploadFile(hostId, file, {onProgress, signal, mime})` → `{path, size, sha256, uploadId}` is the
  reusable uploader (terminal pastes use it too; architecture §3.13).
- Answers: `answerDraftKey(agentKey, requestId, field)` (`"other"` is shared by the ask card, board
  quick answer and answer-next HUD). `startDraftSweep()` (called at boot) drops them once the
  agent's online host no longer lists that pending request (30 s grace for fresh typing).
- Agents: drafts whose key holds an agent key move to the new key when a parked agent resumes under a new id
  (`onAgentMoved`), and are deleted (text and images) when the agent is pruned (`onAgentsPruned`); both wired in
  `startDraftSweep()`. Parked/pruned agents themselves: architecture §6.1 and `agentLifecycle.ts`.

## Imperative buses (no React state)

```ts
const off = pulseBus.subscribe(agentKey(hostId, agentId), (p, at) => orbRef.current?.beat(p.n));
pulseBus.subscribeAll((key, p, at) => heartbeat.beat(p));
termBus.subscribe(hostId, termId, (ev) => ev.k === "frame" && term.write(base64ToBytes(ev.data)));
```

`termBus` buffers events for terminals nobody listens to yet (from the last full frame, ≤ 256
events / 15 s) and replays them on the first subscribe, so the initial frame is never lost.

## Navigation & UI

```ts
type Route = { name: "board" } | { name: "agent"; hostId; agentId } | { name: "terminal"; hostId; paneId?; agentId? }
  | { name: "review"; hostId; workspaceId; file? } | { name: "dispatch" | "inbox" | "activity" | "usage" | "hosts" | "settings" | "more" | "design" };
navigate(route, { replace? }); useRoute(); getRoute(); routeToHash(route); parseHash(hash);
parentRoute(route): Route | undefined; // the page a sub-page opens from (Flock Wrapped → Usage)
```

Hashes: `#/board`, `#/dispatch`, `#/agent/:h/:a`, `#/terminal/:h`, `#/terminal/:h/p/:paneId`,
`#/terminal/:h/a/:agentId`, `#/review/:h/:ws` (`?file=<path>`: opened at that file), `#/inbox`, `#/activity`, `#/usage`, `#/hosts`,
`#/settings`, `#/more`, `#/design`. An unknown hash (an old link to a removed page) is the board.
`parentRoute` tells the shell which page a sub-page belongs to: back lands there when there is no page to go
back to, the desktop sidebar lights it, and phones slide between the two as a push and a pop.

`useUi(sel?)` (zustand; `.getState()`): `dialog: UiDialog | null`, `openDialog`, `closeDialog`,
`paletteOpen`/`setPalette`, `answerNextOpen`/`setAnswerNext` (AppEvent `answerNext` opens it),
`split`/`setSplit`, `sidebarCollapsed`/`toggleSidebar` (persisted), `selectedKey`/`select`, `focusMode`/`setFocusMode`. Dialog kinds include `fanOut { hostId?, cwd?, prompt? }`.
AppEvent `openAgent` navigates to the session; `openPresented` (a system notification about a presented
document) is handled by `src/features/notify` (`openPresented`: the session with the document in the viewer).

## AI naming & drafting (`ai.ts`)

The only API UI code uses for AI. Every helper calls `ai.complete` on the host (omp's `tiny` model
role; see `docs/architecture.md` §3.8) and resolves to `null` whenever the caller should use its
deterministic fallback: Settings → New agents → AI naming off (`usePrefs().aiNaming`), host unavailable, offline,
timeout, error or junk output. Show AI-made values with a small ✨ and "Named by omp's tiny model".

| Function | Result |
|---|---|
| `useAiNaming(hostId)` / `aiNamingEnabled(hostId)` | `prefs.aiNaming` && host not marked unavailable (hook / non-hook) |
| `suggestBranch(hostId, task, opts?)` | kebab slug, 2–5 words, ≤ 40 chars, starts with a letter, no prefix |
| `suggestAgentName(hostId, task, taken, opts?)` | kebab, 1–3 words, ≤ 24 chars, unique vs `taken` (`-2`, `-3`, …) |
| `suggestTitle(hostId, text, opts?)` | ≤ 6 words, sentence case, no quotes / trailing period |
| `suggestAgentRename(hostId, { name, title?, repo?, branch?, cwd?, goal?, digest?, task?, reply?, tools?, line?, recap? }, taken, opts?)` | `AiOutcome<{ name, title (≤ 8 words) }>` (each `null` when the model gave none) for the overall work of the agent's whole session: `agentRenamePrompt` gives the model the current names, the goal, the host's `session.digest` (the first prompt whole, the prompts since spread over the session, the newest, the todo list, compaction summaries, subagents) and only then the latest activity, in at most `RENAME_PROMPT_MAX` (12 000) chars; without a digest (hosts before 0.9.1) the transcript's latest `task` stands in. The one helper that says why it failed (`AiFailure`), and it skips the cache and the unavailable memo (a click, not a background suggestion); "Name it again" in `features/board/renameAgain.ts` |
| `suggestCommitMessage(hostId, { files, patch?, hint? }, opts?)` | `{ subject (≤ 72 chars), body? }` |
| `suggestPullRequest(hostId, { branch, base, commits, files, patch? }, opts?)` | `{ title (≤ 72 chars), body (markdown) }` |
| `suggestTemplateName(hostId, { model?, thinking?, plan?, prompt? }, opts?)` | ≤ 4 words, sentence case |
| `prewarmRamble(hostId, { role?, cwd? }?)` | fire and forget `ai.prewarm` with the Rambler system prompt: the host starts the omp worker the next `suggestRamble` call uses, when dictation starts and every minute while it lasts (`createRambler`'s `warm`); errors ignored, a host answering `unknown_method` is not asked again |
| `useAiSuggestion(hostId, key, run, { debounceMs? = 900 })` | `{ value, loading }` for the current `key` (null = nothing to suggest); `loading` from the first keystroke until the debounced run settles; results for an older key are dropped |

`opts`: `{ timeoutMs?, cwd?, fresh? }` (`fresh`: a deliberate click: skip the cache and the unavailable memo; host budget; defaults 12 s for names, 25 s for commit/PR drafts, capped
at 28 s to stay inside the app core's 30 s request timeout; the client gives up 5 s after it). Inputs are clipped (task text 2 000 chars, file list 4 000, patch
12 000, 30 commits). Results are cached 10 min per host + task + input (memory only); identical
in-flight calls share one request; `unknown_method` (older hostd) or `ai_unavailable` marks the host
unavailable for 10 min. Model output is sanitized (labels like `branch:`, `dispatch/`/`feat/`
prefixes, quotes, backticks, chatter lines, Title Case, trailing periods); the sanitizers and
parsers are exported for tests, and `aiTesting` swaps the transport and clock.

## Moving an agent to another host (`move.ts`)

The app relays between two hosts (they never talk to each other; architecture §3.28). The UI is
`src/features/move`; this module is the injectable orchestrator (`HostClient`s plus a
`{ now, sleep, records }` env, like `uploadVia`).

- `checkMove(src, agentId)` / `probeMove(dst, source, repoPath?)` / `preflightMove(src, dst, agentId, { repoPath? })`:
  `move.check` on the agent's host, `move.probe` on the target. An old host's `unknown_method` becomes
  `unsupported` "This host's TeleFlock is too old to move agents". Pure helpers for the choice:
  `defaultChoice`, `issuesFor`, `blockersOf`, `chosenRepo`, `canMove(source, probe, choice)`.
- `runMove({ src, dst, srcHostId, agentId, name?, fromLabel, to: { label, hostId }, choice: { repoPath? | cloneTo? | cwd? } }, { onProgress, signal }, env?)`
  never rejects: `{ ok: true, agentId?, cwd?, sessionFile?, notes, status }` or `{ ok: false, failure }`
  (`failure`: `error`, `side` source|target|app, `cancelled`, `rolledBack` = the source confirmed its
  rollback, `unsettled` = a host stayed unreachable, `notes`). Flow: `move.start` (A) → poll
  `move.status` (700 ms) → `ready` → per part `upload.begin` (B) and `move.read` (A) → `upload.chunk` (B) →
  `upload.finish {sha256}` (the retry, resync and adaptive-chunk rules of `uploadVia`, sharing its
  helpers) → `move.receive` (B) → poll → `done` → `move.finish` (A; a failure is a note, not a failure).
  Any failure before the finish drops the begun uploads and aborts A (`move.abort`, poll to `failed`);
  a cancel during the receive aborts B first (a B that finished first makes the move succeed).
  Status polls tolerate transient failures for 3 minutes; then the move is `unsettled` (nothing is
  rolled back blindly, the record stays).
- `onProgress(MoveProgress)`: `stage` (preparing, copying, receiving, finishing, cancelling,
  rollingBack, done, failed), `steps` (A's steps with its `finish` last, a synthetic `copy`, B's steps),
  `sent` / `total` bytes.
- Records: every in-flight move is saved (`localStorage` `tf.moves` via `localRecordStore`; tests use
  `memoryRecordStore`). `reconcileMoves(hosts, env?)` settles leftovers: B `done` (or known done) →
  `move.finish` on A; B failed or unaware → `move.abort` on A (unless A is done/failed/unaware); a host
  not online leaves the record. `isMoveActive(moveId)` skips moves this app runs. The move store
  (`features/move/store.ts`) runs it at start and whenever a host comes online.

## Progress estimates (`progress.ts`)

Pure time-left math over an agent's own completion estimate `{ pct, at, since }`: the main agent's
`OmpInfo.progress` and each running subagent's (`subagentEstimate(sub)`: `completionPct` since `startedAt`, as of
`completionAt`). `estimatedEnd(e)` = `at + (at − since) × (100 − pct) / pct`, undefined under `MIN_PCT` (5) or with less
than `MIN_ELAPSED_MS` (1 min) behind the estimate; `timeLeft(e, now)` → `{kind: "left", ms}`, `"due"` (past the end by
less than a fifth of the estimated whole, 1–5 min) or `{kind: "over", ms}`; `timeLeftOfAll(estimates, now)` (the one
ending last; none while any can't tell); `timeLeftText` ("~7m left", "any minute", "over estimate"), `paceText` (the
tooltip sentence), `roundPct`, `TIME_LEFT_TICK_MS` (15 s: the clock the surfaces recompute on). Used by the board card,
the session header and inspector, subagent meters and task cards. `bun test src/core/progress.test.ts`.

## Demo host (`src/core/demo`)

Deterministic seed, time-based progression (`DemoClock`; `ManualClock` in tests).

- **forge** (online): repos teleflock, api-gateway, marketing-site, infra. Agents (ids = names):
  `kanban`, `pool`, `ci` running · `push` (select ask) and `limits` (bash approval) need you ·
  `reconnect`, `hero`, `rss` (its pull request #34 is green: first in the board's Next up) in review · `docs`, `flaky` (omp, `notShared` → `agent.connect`), `deps`
  (caps read-only) done · `copy` (kind `claude`, herdr-only, flips working/done) · `scratch` (fresh: idle, `turns: 0`, title "", `~/scratch` not a repo; the director leaves it alone) · chats `lisbon` (review) and `postcodes` (done, parked) in the `Chats` workspace (below).
- Streaming ≈ 40 tok/s with thinking, tools with live output/elapsed, diffs, todos, subagents
  (pool's task), cost/usage ticking, health jitter every 2 s, pulses at 10 Hz, patches at 5 Hz.
  `ci` runs a tool that prints nothing for more than 90 s shortly after start (not "quiet": a tool runs), and CI-themed
  follow-ups do it again.
- Running omp agents carry the main agent's progress (`OmpInfo.progress`, `demo/progress.ts`): the bridge's asks ten
  times faster (12 s, 30 s, 60 s, 3 min, 6 min, then every 6 min into a turn; none during a retry wait), each answer the
  scripted work's true share misjudged by up to ±12 % per agent, with its step (a tool's intent, a thought's first
  sentence, else the todo in progress); agents seeded mid-turn (`resume`) open with the answer to the last ask; gone
  when the turn ends. Subagent rows carry `completionAt` (when their percentage last changed); pool's load test after its
  question runs two subagents for about 2.5 min, long enough for time left. `bun test src/core/demo/progress.test.ts`.
- Undo last message works on every agent whose session has the bridge (`OmpInfo.undo`, `demo/undo.ts`, `AgentSim.undoMessage`):
  a steered turn goes on with the steps it had left, an agent the message woke rests where it was; asked first when it ran something.
- Working agents have their provider request in flight (`OmpInfo.request`, `demo/requestTrace.ts`), and three show
  nothing else for minutes (`demo/resume.ts` `WAITING`): `interleave` thinks unseen, its events coming in; `coldstart`
  got its last event 44 s before the demo opened, only pings since (the stall strip; Restart request goes on with the
  turn); `postmortem` is refused (529), waits, is tried again, answered and cut off, until the tenth try goes through.
- What else forge measures (`demo/vitals.ts`, on a random stream of its own): a second disk `/data` (91 % of 2 TB, fine),
  swap, disk wait, traffic with an install or image coming down now and then, the CPU's temperature. studio-pc sends none
  of it (an older tf-hostd). `bun test src/core/demo/vitals.test.ts`.
- Each live agent's share of the host (`HostHealth.agents`, `demo/agentLoads.ts`, on a random stream of its own): idle
  agents near zero (a few hundred MB), a working agent's own process a tenth of a core, a bash tool running tests or a
  build (`bun test`, `go test`, …) 5–8 cores and about 2 GB more, gliding there between health ticks (up fast, down
  slower); the host's own CPU and memory never drop below the agents' sum. Prompt a forge agent with "fix the flaky
  test" to see the card chip, the Resources tile and the hosts page's top agents move. `bun test src/core/demo/agentLoads.test.ts`.
- A director keeps every lane alive: idle agents (not chats) get prompted from “Pixel 9”, a new question
  arrives 40 s after the Needs-you lane empties (rotating planReview → editor → approval →
  select → confirm), unanswered questions get answered from “Pixel 9” after 4 min, review > 3
  archives the oldest.
- `?demo&next=empty`: forge's agents in Review start in Done, but for those that resume by themselves, so the board's Next
  up is empty until the first one finishes. A one-time automation ("Release notes draft") is always due in 70 to 75
  minutes, within the card's next two hours.
- `?demo&hosts=one`: forge alone (studio-pc isn't added), so the phone Flock's host chip shows one host's name and
  latency; `?demo&hosts=connecting`: forge alone, held in `connecting` from the start with its snapshot shown stale
  (`lastOnlineAt` a minute back; `hosts.connect` leaves it there). `demo/engine.ts` `DemoHostsKnob`.
- **studio-pc**: stale cached snapshot; cycles offline → reconnecting (attempt, `nextRetryAt`)
  → connecting → then, on odd cycles until trusted, hostKey (`ConnStatus.hostKey`: address,
  `ssh-ed25519`, `SHA256:` fingerprint; unconfirmed for 20 s → error), otherwise authenticating
  → authRequired (fake `login.tailscale.com` URL) → error. `hosts.trustKey` (matching
  fingerprint), `app.openExternal(authUrl)` or `hosts.connect` brings it online for 90 s;
  `hosts.connect` while the key is untrusted asks for it again.
- Every HostMethod answers: prompts (steer / follow-up queue), answers, model/thinking/fast/plan/
  goal, compact, fork, btw (streamed), slash, keys, subagents, archive, connect, start/stop,
  workspaces/worktrees (with realistic herdr/git errors), fs (`/home/demo`, git badges), git/gh
  (hero has a ~4.7k-line diff; PR checks pending → passed in 10 s), terminals (fake shell with
  echo + commands; agent panes mirror the omp stream and Enter prompts the agent; takeover
  closes the previous lease), usage (14 days), models, past sessions, resume, setup/setupApply,
  activity paging, tab.rename/tab.close/pane.close (last pane closes the workspace; refused for a primary with linked worktrees), `ai.complete` (`demo/ai.ts`: deterministic answers per task derived from the prompt after 600–1400 ms; works offline). Settings seed 3 templates. App methods: hosts.*, wsl.distros, settings, tunnels (blob: preview page), `forward.*` (`demo/forward.ts`: seeded rules, the core's validation messages, fake streams).
- Agents started with a spec (`worktree.create{agent}`, `agent.start`) begin fresh (idle, `turns: 0`, link
  `connecting`); ~1.4 s later the link goes live and the spec's prompt starts a streamed turn, after which
  they move through the lanes like the seeded agents. `worktree.create` answers after ~350 ms.

## Tests

`bun test src/core` — reducers (patch, rev gap, sessions), per-frame batching, demo invariants, AI sanitizers / cache / dedupe / demo answers.
`src/core/test/bun-test.d.ts` types `bun:test` for the app tsconfig without `@types/bun` globals.

## herdr health in the demo (`demo/herdrHealth.ts`)

Both demo hosts carry `HostInfo.herdrHealth`: forge runs herdr 0.9.5 with 0.9.6 installed (live-handoff update waiting on
"2 agents working", idle 45 s after start, then the 20-minute idle window counts down), studio-pc runs 0.9.0. `host.herdrRestart
{force: true}` replaces the server (restarting → starting → up, ~6 s, new epoch), `host.herdrLoad` hands the panes over (updating
3 s → up, `keptPanes`), `host.herdrConfig` changes the settings (a short `idleMinutes` makes the automatic load visible).
To see the incident, type `herdr server stop` in a demo shell: down at once (cause `stopped`, the omp agents ended), started again
after 12 s, or by Restart herdr. Once it runs again, the ended card `soak` (`demo/parking.ts`) gets its `restart` ticket and comes
back by itself 5 s later, with hostd's note. `bun test src/core/demo/herdrHealth.test.ts src/core/demo/parking.test.ts`.

## Notes on agents in the demo (`demo/notes.ts`)

forge keeps notes (`HostInfo.agentNotes`, `agent.setNote`; trimming, the 500 characters and `by` as on a host, with the rules of
`src/core/notes.ts`), for parked agents too, and a note stays with its agent through Mark done and a resume under a new id. It opens
with four: `kanban` (Running), `push` (Needs you, the sunset card), `reconnect` (Review; longer than a card shows) and `gobump`
(parked in Done). studio-pc plays a tf-hostd before 0.10.2: none, `unknown_method`. `bun test src/core/demo/notes.test.ts`.

## Saved app settings in the demo (`demo/clientSettings.ts`)

forge keeps app settings (`HostInfo.clientSettings`, `host.clientSettings*`; merged, dated, refused and forgotten as on a host) and has
some already: a "Work laptop"'s for computers, a "Pixel 9"'s for phones, so turning on that part in Settings → Sync asks which to use, and
what the two share (three words, a template), which a page nobody has decided about joins by itself, with its toast. They outlast a
reload (localStorage `tf.demo.clientSettings`, and `tf.demo.settingsSync` for this page's side; remove both to begin again). An Android
user agent is a phone. `?demo&sync=old`: forge plays a tf-hostd 0.10.2, which can't keep what all devices share. studio-pc plays one
before 0.10.2: none, `unknown_method`. The engine's tests run on this same host (`bun test src/features/settings/sync`).

## Chat tasks in the demo (`demo/chats.ts`)

forge's daemon starts chats (`HostInfo.chats` = `/home/demo/.teleflock/chats`). studio-pc plays a daemon from before them: no
`HostInfo.chats`, `agent.start` with the chat target fails as an old daemon parses it (`invalid_params`, "unknown variant
`chat`"), `chat.*` answers `unknown_method`; `chatsUnsupported()` recognises both. `agent.start {target: {kind: "chat"}}`
checks the spec like every start, then names the agent as tf-hostd does (`spec.name` while it is a valid herdr name no
agent has, else one made from it; else the prompt's first words within 28 characters; else `chat`; an id never repeats a
deleted chat's), makes the empty folder `<chats>/<name>-<6 [a-z0-9]>` and opens the agent in a new tab, labelled with its
name, of the host's one `Chats` workspace (made for the first chat, closed with its last tab). A chat folder given as `cwd`
opens there too, made again (empty) when it went. The agent has `chat: true` and no repo, branch or diff. Its prompts get
conversational replies (a fetch of a link in the prompt, a web search for something current, else an answer; never an
edit, a test or a commit), and the director neither prompts it nor injects questions. Mark done parks it like any agent;
resuming reopens it in a new `Chats` tab at its folder. Seeds: `lisbon` in Review (its folder keeps `itinerary.md`),
`postcodes` parked in Done (empty folder), and two folders whose cards are gone: `birthday-party-…` (only omp's
`.omp/plans/…`) and `dinner-ideas-…` (keeps `recipes.md`); with `?demo&chat=running` also `heat-pump-or-gas-boiler` in
Running (a name that fills a phone row, 2:22 into a web search that lasts 15 minutes). `chat.list` lists the folders newest first, with the card that
uses each (a live one first) and what keeps it (`.omp/` never does). `chat.delete` takes an agent (live, parked or ended)
or a chat folder (the agent using it goes too); `dryRun` changes nothing (`working`: a live agent mid-turn); otherwise the
agent stops, its pane and card go, `HostInfo.pruned` lists it, its session stays in Past sessions, and the folder is
removed unless something in it is kept or another live agent works there. `bun test src/core/demo/chats.test.ts`.
