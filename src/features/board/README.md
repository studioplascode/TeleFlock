# features/{board,inbox,activity,usage} (owner: FrontBoard)

The home of the app: the "is everything alive?" surface.

## Public API (stable)

```ts
// src/features/board/BoardView.tsx — desktop home (#/board, #/). Mounts <WhileAwayToast/> itself.
// Toolbar: repo filter (each repo with its accent icon), search (kept while the app runs, never over a restart; a lane or board
// it leaves empty names it, with its ×), Status|Repo; the host filter is the title-bar pill (its menu is the one place for hosts) and "New task" (D → Dispatch) is the sidebar's primary button.
// Below it <BoardNotices/> (Notices.tsx), two lines at most until expanded.
// Bento row: [First steps] · Stats (today's spend, tokens, lane bar, tightest subscription window → Usage) ·
// Hosts (one row per host: orb, name + hostAccent swatch, latency/phase, its metrics as far as the tile has room, `tileLayout`; tooltip: all of them → Hosts) ·
// Next up / Next two hours (`nextUp/`, see below; steps aside under ~1130 px of board with First steps, ~900 px without).
// Windows ≤ 820 px tall (`short:`) get the same facts in one ~72 px strip (BentoStrip).
// Lanes (vocab LANE_ORDER/LANE_TITLE/LANE_LEGEND): Needs you (header links to Inbox; top card gets the sunset
// hero treatment) · Running (header: "Queue for all", see below) · Review · Done (footer: Older → Activity, Closed panes → Past sessions).
export function BoardView(): JSX.Element;
// src/features/board/FlockHome.tsx — mobile home (same routes on mobile).
// Header (FlockActions.tsx `FlockHeaderChips`): repo chip (shown once the agents in view span 2+ repos, or while one is
// picked; its sheet sets useBoard().repo, the same filter as the desktop toolbar), sort chip, host chip (one host: name
// and latency or phase → Hosts; several: the filter and "1/2 online" → host-filter sheet driving useHosts().setFilter),
// Keep me posted, ⋯. Measured, they step back until they fit (`useStepFit`): "Repos", the host's name, the sort's word,
// a picked repo's name, then the host's detail truncates (never under 3 characters) and goes; icons, orbs and chevrons
// stay, nothing spills. "+" FAB above the bottom nav → create sheet (new task, chat, worktree / agent, open folder, past sessions); away while the
// list is read down (it would lie on a row's button), back as soon as it is scrolled up.
// Acting tiles: "need you · Answer →" opens the HUD, "running ↓" scrolls to Running (counts quiet agents: quiet.ts
// `silentSince`, no events for QUIET_AFTER_MS where something should be coming), "$ … today ›" opens Usage. Above them
// <PhoneNotices/> (Notices.tsx): the notices that can't wait, folded into one line until expanded. Rows and needs cards: the
// name on a line of its own, under it host · RepoTag · time, then the title and its chips (parked, auto-resume, comments);
// ⋯ (CardMenuButton mobile; Review/Done rows add "Delete worktree…" once the PR is merged or closed), Review rows with Mark done + Review, ctx/subs/diff/Connect/model meta, swipe Stop turn on
// running rows. Running section header: "Queue for all" (as on the desktop lane).
export function FlockHome(): JSX.Element;
// src/features/inbox/InboxView.tsx — #/inbox (desktop + mobile): "Needs you" (today's needs cards, oldest first), "Decided for you"
// (autoAnswer/DecidedForYou.tsx, while decisions await review) then "Updates"
// (unread notifications via notify/NotificationCenter `useUpdates`/`UpdatesList`, 20 then "N more in Activity →").
// Each needs card (and the HUD) shows "Agent said" (`NeedsContext.tsx` `LastAssistantText`): the host's `needs.context`
// when it sends one (asks, hosts ≥ 0.8.0; "" shows nothing; the session stays closed), else the end of the last
// assistant message from the transcript (session held open while shown); Markdown, the question itself left out.
// Number keys (desktop): one question has them and only it shows its numbers (`keyed.ts`, tested): the one with the focus, else
// the one J / K went to, else the top one, the last two only while its answers are on screen; for SETTLE_MS after they went
// on to another question a digit does nothing, so a second press never answers the next one.
export function InboxView(): JSX.Element;
// src/features/inbox/AnswerNextHud.tsx — global overlay, mount once. Renders while useUi().answerNextOpen.
// Starts at useUi().selectedKey when that agent needs you, else the oldest inbox item. Tab/J/K, Enter, Esc here;
// 1…N (Other = N+1) and ← (previous question of a multi-question ask; footer hint while it applies) come from its
// QuickAnswer (`hotkeys`; a key pressed in a dialog or menu over the question is not its). Options ticked one by one (a
// multi-select) are the question's, not the view's: the card, the Inbox, the HUD and the session show the same ticks
// (inbox/ticks.ts), and Enter here sends them. Footer link "All in Inbox · Ctrl 2".
// Ctrl+J toggling is the shell's keymap.
export function AnswerNextHud(): JSX.Element | null;
// src/features/activity/ActivityView.tsx — #/activity
export function ActivityView(): JSX.Element;
// (an Away window that ended has its report there: a row "Away", awayDigest.ts `planDigest`)
// src/features/activity/WhileAwayToast.tsx — on computers, after a reconnect or an Away window and only while an agent
// waits: what waits, finished, was decided for you and cost, per host (awayDigest.ts)
export function WhileAwayToast(): null;
// src/features/usage/UsageView.tsx — #/usage: spend history and insights from omp's stats index (`host.usage`, see
// src/features/usage/README.md) + "Subscriptions & limits"
// (LimitsSection.tsx, `host.limits` via `useAccountLimits`): one tile per account (merged across hosts by
// `LimitAccount.key`), each window's % left, reset countdown, %/h pace (the last 5 minutes, further back when they
// moved less than 2 %) and "At the last 5 minutes' pace you run out in ~X" / "… it resets before you run out";
// striped bar = projected use at reset. `limitsUi.ts` (provider names, tint) is shared with the inspector LimitsTile /
// header LimitsChip and the board Stats tile.
export function UsageView(): JSX.Element;
// src/features/board/BentoRow.tsx — useTodayUsage(hostFilter): the Stats tile / strip / Flock home Today figure is
// `useTodaySpend` (src/core/usage.ts), the same as the Usage page's Today tile: indexed hours since this device's
// midnight + live spend since each host's last sync; asked every 5 min while the window is active (live part ticks).

// src/features/board/QuickAnswer.tsx — inline answer controls for a NeedsYou (agent.answer), drawn with the shared option
// model in src/features/inbox/AnswerParts.tsx (also used by session AskCard): number badges, "★ recommended" outline,
// descriptions inside the buttons, "+N more" → HUD past `max`, "Answer…" → HUD for input requests on cards,
// a text question's field + Skip on `full` surfaces (Inbox, HUD); a deck card's note there and on the phone's cards
// (src/features/inbox/AnswerFields.tsx; every field has the mic). A multi-question ask (`needs.step`, bridge ≥ 2.2.0): "Question 2 of 3"
// and ← Back above the options (← key with `hotkeys`, or `numbered` while focus is in the controls) → `{back:true}`,
// "Back to the previous question…" until it arrives as a new request; a question Back brought up again shows its earlier
// answer (multi: `step.choices` ticked; single: that option lit, any tap answers; else `step.text` in Other). Picks and
// the open Other field are kept per request, so a card that outlives its question starts the next one clean.
export function QuickAnswer(props: { agentKey: string; appearance?: "card" | "hero" | "big"; max?: number; full?: boolean; numbered?: boolean; hotkeys?: boolean; mobile?: boolean; chat?: boolean; onAnswered?(): void; className?: string }): JSX.Element | null;

// src/features/board/agentActions.ts — shared agent actions (board, phone, review, palette)
export function archiveWithUndo(keys: readonly string[]): Promise<void>; // Mark done (+ close: Settings.closeDone) + Undo toast (no confirm)
export function markDoneAndRemove(key: string): Promise<void>; // confirm → worktree.remove (dirty → force confirm, trust prompt) → archive; never rejects
export function deleteWorktree(key: string): Promise<void>; // the same flow for shipped PRs ("Delete worktree…"); archives only agents not done yet
export function resumeParked(key: string): Promise<string | null>; // agent.resume of a parked agent → new key (failures toast; old hosts: "update")
// setArchived(key, archived, after?): the card moves at once (`showAtOnce` in @/core), back when the host refuses; unarchiving a parked agent resumes it
// also: answerAgent, openAgent, promptAgent (stopping: `stopTurn` in features/session/stop.ts),
// openTerminal (full view, or beside: Ctrl/⌘-click, wantsBeside; parked: resume first, then the new pane), openAnswerHud, canReview, setMuted, useMuted

// src/features/board/renameAgain.ts — "Name it again" (✨ in every agent menu: sidebar, board card ⋯/right-click, phone rows, session header ⋯ and sheet, palette)
export function renameAgain(key: string): Promise<void>; // session.digest of the agent's whole session (omp agents; ≤ 5 s, else none) → suggestAgentRename for its overall work → agent.renameHandle, then agent.rename (title only through omp's bridge or when idle, and only where the session has one); "Naming…" toast, Undo toast; a name or title given meanwhile stays (the answer is dropped with a toast); failures say why; never rejects
export function useRenameAgain(key: string): { available: boolean; busy: boolean; run(): void }; // available: pane (not parked), online host, past the first prompt
// also: agentRenameInput (what the model is told: names, repository, branch, folder, goal, the host's digest, then the latest activity; without a digest, from a host before 0.9.1, the loaded transcript's latest task), planRename (only what differs; no first title: omp can't clear one, so Undo couldn't), undoRename (leaves parts renamed again since), canRetitle, canRenameAgain

// src/features/board/Notices.tsx — the notices above the lanes, for the hosts in view, most urgent first
// (notice.tsx `noticeRank`): host that needs the person to get online (sign-in, host key, error; connAction verb) · herdr not up
// (below) · omp without an account
// (accounts/LinkAccountNudge) · low disk space (cleanup/LowDiskNotice: a disk an online host's agents use with under 2 GiB or 5 % free, or under 10 GiB
// and 15 %; "Clean up…" = #/cleanup/<id>, for another disk than the home folder's "Show disks" = #/hosts; hidden for a day unless it gets worse) · hosts merely away (two or more
// share one line: how many, which, Connect all, each with its own Connect when opened; its × hides them until they were online
// again, `tf.board.closedHosts`) · setup gap (setupGap.ts: no TeleFlock bridge and no session sharing, else no herdr
// integration; never for demo hosts; "Fix…" = #/hosts?setup=<id>, dismiss per host in tf.board.setupGaps) · a recommended omp
// setting · idle shells · demo.
export function BoardNotices(): JSX.Element; // desktop: one box with room for two (NoticeTray room={2}); from the third on the second is a line with "+N ⌄"
export function PhoneNotices(): JSX.Element; // phone: only a host that isn't there, herdr down, an expired login (and the demo); the rest is on the Hosts and Cleanup pages. NoticeTray: the most urgent notice on one line + its action + "+N ⌄"; expanded: the full rows + "Show less"
// src/features/board/notice.tsx — row classes, `noticeRank`/`trayLayout` (tested), `NoticeTray`, `useNoticeView(key, rank)`
// (row | line | hidden: every notice stays mounted, so the accounts check keeps running while folded), `NoticeLine`.
// src/features/board/setupGap.ts — `setupGap` / `boardSetupGap` (tested): the one setup-gap rule for the notices,
// the phone empty state's Hosts button and the First steps "Finish host setup" tick.

// src/features/board/LiveBits.tsx — card parts shared with the phone rows
// AgentOrb, AgentHeartbeat ("last event 4s ago"), useQuiet, QuietChip, ToolChip, LiveLine, TpsSparkline ("tok/s"),
// ContextMeter ("ctx 61%", neutral until 80 %; "ctx 376K" with no bar when the tokens exceed omp's window for the model, `design/lib/context.ts`), SubagentsDone ("subs 59%"), ConnectLinkButton (not-shared → /collab)

// src/features/board/ProgressChip.tsx — the main agent's own estimate of its turn (`OmpInfo.progress`, bridge ≥ 2.6.0)
// ProgressChip (card meter and phone row fact: ring, "64% done · ~7m left"; its step and the pace in the tooltip; its own
// 15 s clock), useTurnProgress(key) (only while running on an online host with herdr up), turnProgressHint, madeAgo;
// the session header line and the inspector tile use them too. Time left: `@/core/progress` (see features/session).

// src/features/board/LoadChip.tsx — card meter and phone row fact "cpu 38% · ram 2.4 GB" (only the resource near its threshold), mounted
// while useNotableLoad(key) (features/hosts/agentLoad.ts: hosts ≥ 0.9.5 `HostHealth.agents`); the tooltip has cores,
// memory share and process count.

// src/features/board/RecapLine.tsx (+ pure recap.ts, tested) — omp's idle recap (`OmpInfo.recap`, hostd sends it only while
// current): RestingLine (Review/Done cards: recap with a scroll mark and its age in the tooltip, else `live.line`),
// RecapLine (recap only: phone Review/Done rows, desktop session header, phone session under the chips), RecapText.
// currentRecap(agent) / restingLine(agent): never for running or needs-you agents.

// src/features/notes — the user's own note on an agent (`Agent.note`, architecture §6.41), under a card's title on every lane and
// on the phone's cards and rows. AgentNote: the strip; NoteField: its editor in place, also in NotePanel (the session's Note card);
// NoteDialog: the dialog / phone sheet (mounted by app/App.tsx); editor.ts: openNote(keys, place?), saveNote (at once; a refusal comes
// back into the editor), leftNote (the person went on: saved), useNoteFromMenu ("Add note…" in the card menus), takesNote
// (hosts ≥ 0.10.2); keyboard.ts: who has the keyboard while one is written. Bulk: `bulkActions` "Note for N".
// src/features/board/held.ts — useHeldLanes(lanes): the card whose note is being written keeps its lane and place.

// src/features/board/RepoTag.tsx — where an agent works, on every agent surface (cards, phone rows, Inbox/HUD header, Wall tiles)
export function RepoTag(props: { hostId: string; repo?: string; branch?: string; cwd?: string; chat?: boolean; sunset?: boolean; className?: string }): JSX.Element | null;
export function repoAccent(repo: string): string; // the hue of the Repo grouping's glyph, mixed with the theme's text colour: readable on light and dark (tested)
// src/features/board/repoGroups.ts (tested) — Repo grouping's columns, from the lanes: the repositories by name, then "No repository"
// (agents in folders outside any), then Chats. Every agent in view has a column; one the filters leave empty isn't there.

// src/features/board/worktreePr.tsx — the pull request of a Review/Done card's linked worktree (lazy gh.prStatus)
export function useShippedPr(agentKey: string): { state: "MERGED" | "CLOSED"; number?: number } | null; // once merged or closed
export function useAgentPrs(keys: readonly string[]): Record<string, AgentPr>; // what the cache holds of each: {pr?, shipped?, sure}; asks nothing itself
export function PrProbe(props: { agentKey: string }): JSX.Element | null; // invisible; mount inside the card's positioned surface
export function recheckPr(agentKey: string): void; // merged from here just now: ask again

// src/features/board/nextUp/NextUpCard.tsx — Next up and the next two hours, one card (see below)
export function NextUpTile(): JSX.Element; // bento tile
export function NextUpCell(): JSX.Element; // a short window's strip
export function NextUpPhone(): JSX.Element | null; // Flock home

// src/features/board/shipMemo.ts — what Review last saw of a worktree's ship pipeline (fed by ReviewView, read by review cards)
export function rememberShip(hostId: string, workspaceId: string, memo: { stage: number; blocked: boolean; next: string; pr?: number }): void;

// src/features/board/firstSteps.ts — First steps checklist (demo: 6 steps; fresh real host: setup → first agent → first answer),
// ticked by state changes (activity "You answered…", steer queue, Review/palette opened, a Dispatch task started on a demo host), persisted in tf.firstSteps.

// src/features/board/QueueAllDialog.tsx — "Queue a message for all running agents" (section below); the dialog is mounted once by app/App.tsx
export function openQueueAll(): void; // also the palette action "Queue a message for all running agents" (any page, while any agent runs)
export function QueueAllButton(props: { min?: number; mobile?: boolean }): JSX.Element | null; // "Queue for all": Running lane header, phone Running section
// src/features/board/queueAll.ts (tested) — runningKeys(state, scope): the recipients; queueBlock(state, key): why an agent can't
// take the message (null when it can); queueSummary(results, delivery): the toast's title and who failed; settleSend(sent, now,
// failed): what a finished send may still do to the dialog (elsewhere | done | retry | keep)
```

Everything is re-exported from `src/features/board/index.ts`.

## Cards

Five fixed zones on every lane: (1) state strip (`agentStateWord` + tool, `StateTime` top-right), (2) identity (todo
ring/glyph · name, which gives way in its middle (`CutName`) · host chip when > 1 host · repo chip · branch), (3) title, (4) lane body, (5) meters in one order that
wraps (progress · `ctx` · `subs` · jobs · `cpu`/`ram` · diff · ✦ model · 🧠 thinking). Progress (`ProgressChip`, desktop card and phone row
facts) is there only while the agent runs and has answered TeleFlock's bridge: "◔ 64% done · ~7m left" ("any minute",
"over estimate" past its estimate; just the % while too early to tell), the agent's step in its words and the pace in the
tooltip. Motion budget: in Calm (default) running cards keep only the
heartbeat trace and a standing tool ring; needs-you glow/pulse play three cycles on arrival, then the 20 s nudge repeats;
Lively restores looping glow/breath/orbits. Per-second work stays out of the card: `useQuiet` is a threshold timer,
`QuietChip`/the heartbeat age own their 1 s clock, `ProgressChip` its 15 s one, and `TpsSparkline` stops sampling a flat
zero line.

**Load** (`LoadChip`): `cpu 38% · ram 2.4 GB` with the figure in warn, on any lane, while the agent's process tree
(its omp and everything it started, tf-hostd ≥ 0.9.5) takes a quarter of the host's CPU (when that is at least a core)
or 2 GB of memory (a quarter of a host with less than 8 GB), and until it falls below 70 % of that, so it does not
flicker at the edge. CPU is a share of the whole host, like the host's own `cpu` figure. `useNotableLoad` re-renders
a card only when that flips (one recorder per app follows every host's health); the chip itself follows the 5 s
health ticks. Demo: prompt a forge agent with "fix the flaky test": the chip shows during its `bun test` runs.

**Repo chip** (`RepoTag`, also on phone rows, phone needs cards and the Inbox/HUD needs header): FolderGit2 + repo name
on a soft tint of the repo's accent (`repoAccent`, so a repo has the same hue as its Repo-grouping glyph and its
filter icon); in the card's text colour on its tint on the sunset hero card. An agent outside a git repo gets a neutral folder chip
(FolderOpen + cwd basename, `~` for the host's home). The branch follows as secondary mono text and truncates first.
Static styles only: no animation, blur or layer.

**Chats** (`Agent.chat`, features/chats): the "Chat" chip (`ChatTag` through `RepoTag chat`) stands in for the repo or
folder chip and branch; no diff meter, no Review (`canReview` is false), no worktree removal (`agentWorktree` is null,
`PrProbe` never asks gh), no Move; the ⋯/right-click menu and phone rows add "Delete chat…" (`deleteChatAgent`). With
no repository they are not in the repo filter; Repo grouping shows them in one Chats column after the others.

**Delete worktree** (Review and Done cards that ran in a linked worktree whose pull request is merged or closed): a
danger button on the desktop card and "Delete worktree…" in the ⋯/right-click menu (on Review it takes the place of
"Mark done & remove worktree…"). The worktree is `agentWorktree(agent)`: the live workspace's, else the parked card's
`Agent.parked.worktree` (Mark done closed that workspace; hosts ≥ 0.5.2, older ones omit it and show no button).
It runs `deleteWorktree`: `removeWorktreeTarget`'s confirm, force confirm when dirty, trust prompt for repos owned by
another user, toast; a Review agent is marked done afterwards. A parked card's worktree goes by path
(`worktree.remove {workspaceId: "", path}`), and the card leaves the board with it (hosts ≥ 0.9.6; its session stays in
Past sessions). A parked card whose folder was deleted any other way (git, herdr, Cleanup, by hand) leaves within a
minute too (architecture §3.5, "A parked card leaves with its folder"). On hosts ≥ 0.9.6 the confirm names the cards
that leave with the worktree and says their conversations stay in Past sessions (`cardsLeaving`: the agents in the
workspace that closes, whose panes close with it, and the parked Done cards that ran in it; not an ended card, which
the host keeps, nor one moving to another host); "Mark done & remove" and the Cleanup page's Delete / Forget say it
too. Older hosts keep their parked cards, and the confirm says nothing about cards. The PR state
comes from Review's memo (stage merged) or from `worktreePr.tsx`: each such card (not fresh, host online) carries an
invisible `PrProbe`; after 600 ms on screen it queues `gh.prStatus {cwd: worktree}` (2 in flight per host, none
while the window is hidden), cached per host + worktree path + branch. Answers hold 30 min (merged/closed), 5 min
(open; 2 min while its checks run, 1 min while the forge works out whether it merges), 10 min (no PR); a card still on
screen asks again when its answer expires, or once its agent ended another turn. Failures never toast: timeouts
and offline hosts keep the last answer and retry in 1 min; gh missing or signed out (or a host without
`gh.prStatus`) means no button and no further asks to that host for an hour; other gh errors (no GitHub remote)
hide the button for that worktree for an hour. A GitLab repository's merge request comes the same way (hosts ≥ 0.10.0
ask glab; "MR !96 is merged"): the hour's quiet is per host and forge (the card knows its repository's forge from its
workspace's `RepoInfo.forge`, a parked card's from a workspace of the same repository, else from its last answer), so
glab missing or signed out (`glab_error`) never stops the host's GitHub cards, nor gh its GitLab ones.

**Parked agents** (Mark done closed their pane, `Agent.parked`): a quiet "closed" chip (`ParkedChip`, "resuming…"
while it resumes) on the card and the phone row; the ⋯ menu offers Open, Resume, Terminal (resumes first),
Reopen (resumes too) and, once its worktree's pull request is merged or closed, Delete worktree…; no Review (the
worktree workspace may be gone), no Connect. Dragging one back to Review
resumes it; the card then reappears under the new id.

**Sort** (toolbar select beside Status|Repo; phone: the ↕ chip in the Flock header, a sheet; `useBoard().sort`,
kept in localStorage "tf.board"): **Lane order** (each lane's own, `LANE_LEGEND`), **Project** (by repository name,
agents outside a repository last, then the lane's order) or **Worktree created** (newest first: the linked worktree's
`RepoInfo.worktreeCreatedAt`, hosts ≥ 0.9.6, else the agent's `startedAt`; `createdAtOf` in `@/core`). The lanes'
legend names the order in its first part ("by project · time waiting"). Repo grouping orders each repository's
sections the same way. `selectAgentKeys(s, { …, sort })` does the ordering.

**Ended cards** (`Agent.parked.ended`, hosts ≥ 0.7.0, docs/architecture.md §3.25: the agent's omp ended without anyone
closing it — herdr stopped or crashed, a reboot, omp crashed): the card stays in Review, calm (idle status), its pill
says "Ended" (`agentStateWord`) and its time counts from `ended.at` ("25m ago"; phone rows the same). One chip,
`EndedChip` (through `ParkedChip`, in place of "closed" and of the auto-resume chip), reads "ended 13:58" (24-hour
clock); with its `restart` ticket "coming back" / "coming back…" (Hourglass, then RotateCw), and "ended 13:58" with a
Hand while it waits for Continue. Its tooltip has "Ended at 13:58 (herdr stopped)" and what it was doing in hostd's
words ("It was in bash: sleep 30; echo done >> /tmp/c.out", "It was writing a reply", "It was idle"), the ticket's
line ("Bringing it back in 0:05", "Ended: herdr stopped · Auto-resume is off on this host"), or, while herdr is down
(`useHerdrDown`) and there is no ticket, "· comes back when herdr runs again". With a ticket its Continue (Continue
now) leads the card body in place of Review (its workspace went with its pane), on the phone row too, and the ⋯ menu
offers Continue / Dismiss (or Don't auto-continue) instead of the parked Resume. Mark done files it in Done as an
ordinary parked card.

**Auto-resume chip** (`AutoResumeBadge`, every lane, phone rows and phone needs cards too; hosts ≥ 0.7.0): an agent
whose session stopped on a provider limit (`Agent.autoResume`) shows "Limit · ~03:00" (resumes around then; weekday
or date when not today), "Limit · checking", "Resuming…", "Resume by hand" (it won't resume by itself); a live agent
cut off mid-turn (`restart`) "Continuing soon" / "Continuing…" / "Continue by hand"; the tooltip has the reason,
provider · model and since (wording shared with the session strip, `features/session/resume/words.ts`). Ended cards
show their ticket in `EndedChip` instead. The ⋯ / right-click menu adds Resume now (Continue) and Don't auto-resume
(Dismiss), with the ticket's own hints. Static styles; the minute clock (seconds while a restart counts down).
Settings → Agents → "Resume after usage limits" switches it on the host shown (`host.autoResumeSet`); the row under it,
"Bring agents back after a reboot", is the consent for the host's boot service
(`bringBack`, default on; off removes the units the agents asked for, an enabled automation keeps its own).

**Provider retry line** (`RetryLine`, running cards, phone rows, Dispatch replies; `retryOf(agent)` in `retry.ts`): while omp waits to
retry a provider error (`OmpInfo.retry`, bridge/collab `auto_retry_start` … `auto_retry_end`; docs/architecture.md §3.5 "Provider
retry") the agent stays in Running and its line reads "Rate limit · retrying in 4:54 (1/10)" (kind words "Rate limit",
"Usage limit", "Overloaded", "Provider error"; seconds clock; "retrying now…" once due) in place of "Thinking…". The quiet
treatment is off for it everywhere: no quiet chip or amber ring (`silentSince`), no heartbeat age,
FlockHome's "running" tile does not count it. The session header and the phone session show the same words as a strip
(`features/session/resume/RetryStrip`, shared helpers in `words.ts`). Once omp gave up, `Agent.autoResume` wins and the retry
is gone. Demo agent `quota` shows it.

**Decide for me chip** (`features/autoAnswer/CountdownChip`, Needs-you cards: desktop above the quick answers, in the
card's text colour on the sunset hero card, and the phone needs card; hosts ≥ 0.7.0): while the question shown has a decide-for-me
countdown (`Agent.autoAnswer`) the card says "auto-picks in 12:40" (seconds clock), "when no app · 12:40 left" (it
stands while an app is connected) or "auto-picking…"; the tooltip names the ★ option. A cancelled countdown shows
nothing here (the ask card in the session has Cancel, +10 min, +1 h and Restart). Static styles. The ⋯ / right-click
menu of an omp agent on a host with decide for me has "Decide for me…" (`features/autoAnswer/DecideDialog`: its own
policy, `agent.setAutoAnswer`).

**Agent said on Needs-you cards** (desktop `AgentCard` and the phone needs card; asks on hosts ≥ 0.8.0): above the
question, what the agent wrote before asking (`needs.context` less the paragraphs that only repeat the question,
`withoutQuestion`), as Markdown in `features/session/ask/AgentSaid` with a left rule: two lines with a fade and "Show
more" / "Show less" only when it runs longer (measured), on the sunset hero card in its text colour. The toggle and links keep
their clicks, presses and keys, so they never open the agent, start a drag or a long-press. Cards hold no transcript:
without the field (older hosts, approvals, plan reviews) they show nothing. Expanded state resets per request.

## Next up and the next two hours (`nextUp/`)

One card with two sides, where the embedded terminal was: **Next up** (its count, a check when nothing waits) and **Next
two hours**. `NextUpTile` in the bento row (212 px high; with 420 px of content it shows the next three beside the entry,
and bars), `NextUpCell` in a short window's strip (one line and the button), `NextUpPhone` under Needs you (at the top
when nobody asks; not while a search or a repository is picked). The names are tabs: arrow keys, Home and End turn it, a
swipe on a touch screen (a pan on the panel, `startsSwipe`), a click. Nothing turns by time.

- **Which side** (`passOver.ts`, pure; `useCard.ts` holds the card's state). Next up while it holds an entry the user has
  not passed over, else the next two hours. Turning away from Next up passes over everything in it, also what waits on an
  offline host (its host's return is no news); an entry is new again once its agent ended another turn (`Agent.turns`), or
  what is left on it became more pressing (a commit, then a green pull request). New ones are listed first. Turned back to
  Next up by hand it stays there (`kept`) until something new comes or its last entry goes. An entry whose pull request
  isn't known yet turns nothing.
- **Never under a hand**: while the pointer is in the card (a finger counts for 8 s after it lifts), the keyboard is in it
  (a click's leftover focus doesn't count, a field or a menu it opened does), or a button's work is on its way, it neither
  turns nor brings another entry to the top. What came up less than 350 ms ago takes no click. A pressed button has the
  focus again once its work is done; one that went with its entry leaves it in the panel.
- **Next up** (`entries.ts`, pure): one entry per agent in Review, by what is left on it. (1) one tap finishes it: its pull
  request merges cleanly (`mergeKind` ready); (2) one tap sets it going: it ended its turn on a question, was cut off and
  won't resume by itself, checks failed, comments wait to be sent, conflicts or behind its base; (3) it needs a look: a
  set of pull requests it presented, uncommitted work, unpushed commits, a merged pull request, changes to review, an
  answer to read. In each the longest wait first (`stateSince`, a ticket's `since`, an ended card's end). Not in it: Needs
  you, a session that never got a prompt, and what only waits for a time or another agent: its own subagents and jobs
  (comments and presented sets still count), a ticket that resumes by itself, a pull request whose checks run.
- **Its buttons** (`actions.ts`) are the board's, Review's and the Inbox's own: Merge asks first with the ship panel's
  choices (`review/merge.tsx`), Commit / Push / Review open Review, Continue and Resume (`resumeNow`, `retryTurn`), Make it
  green and Rebase (`startFix`), Send all N (`sendFeedback`, untrusted ones ask first), replies to tap (`QuickAnswer`),
  Mark done with its Undo, Delete worktree. **Later** puts the entry off for 3 hours or until its agent worked again, with
  Undo in the toast; with nothing else left, "put off until 17:40 · Show".
- **The next two hours** (`hours.ts`, pure): a row per working agent, five in all, the others counted: a bar up to its own
  estimate (`OmpInfo.progress`), soonest first, then those past their estimates ("past its estimate · 85%", the furthest
  along first), those that need longer, those without one yet; a limit from when it runs out to its reset with how many
  agents wait (`limitStalls` of Before you go, once per provider however many hosts draw on it, and tickets of agents it
  already stopped), and what happens by itself: decide for me's picks and declines, resumes, retries, automations. The
  phone draws the same with rows a finger can hit, in the height the card has anyway; one column lists it, agents past
  their estimates last ("late"). "Quiet" with the next automation and limit reset when there is nothing. **Going away…**
  opens Before you go.
- **Kept on this device** (`store.ts`, `tf.board.nextUp`): what was passed over and put off, by agent key; it follows an
  agent resumed under a new id and loses those that are gone.
- **What it asks**, only while it is on screen: the pull requests, through the cards' cache and queue (`PrProbe`), and
  while the next two hours show in a window in front the limits (the Stats tile's poll) and every 5 minutes
  `automation.list`. It reads the shared 30 s clock and narrow selectors, so nothing around it renders with it. Hosts
  follow the title bar's filter; agents on an offline host are only counted, those of a host on its way back are listed
  greyed.

Demo: `rss`'s #34 is green (Merge…), `purge` and `retries` end on a question, `reconnect` has comments; turned away, the
card comes back when `kanban` ends its turn; `?demo&next=empty` starts with an empty Next up.
`bun test src/features/board/nextUp`.

## Board keyboard (desktop, only while the board is mounted and focus is not in a text field)
`J`/`K` (or arrows) move selection (`useUi().select`), `H`/`L` jump lanes, `Enter` open session, `A` answer (opens the
HUD at the selected card), `T` terminal (full view; Ctrl/⌘-click on a Terminal button, or `Ctrl \`, puts it beside), `X` select, `/` focus search, `Esc` clear selection.

## Multi-selection (`boardStore.ts` `picked`/`anchor`, pure transitions in `selection.ts`)
One selection of agent keys shared by the board's cards (Ctrl/⌘-click toggles, Shift-click adds the range in the visible card
order), the floating `SelectionBar` and the desktop sidebar's agent rows (Ctrl/⌘-click, Shift-click replaces with the range in the
sidebar's order, Ctrl/⌘+Shift-click adds it, plain click clears; right-click on a selected row opens a bulk menu: Mark N done
with Undo, Reopen, Stop turn, Mute/Unmute, Clear; see shell README). Mark N done and Reopen end the selection wherever they
were picked (`runBulk`), so the next click opens a card. `pickRange(key, {order, additive})` takes the order of
whichever surface was clicked; `togglePicked`/`pickRangeTo` are the pure functions (`selection.test.ts`).

## Queue a message for all running agents (`QueueAllDialog.tsx`, pure `queueAll.ts`)

"Queue for all" in the Running lane header (desktop: while 2+ agents run in the board's filters and one of them can take
a message), the same in the phone Running section header, and the palette action "Queue a message for all running
agents" (any page, while any agent runs) open one dialog (`ResponsiveDialog`: a bottom sheet on phones). Its text box is
a draft (`board.queueAll`), cleared once a send reaches every picked agent.

**Recipients**: the running agents of the board's host filter (title-bar pill) and repo filter (not the search text), in
the Running lane's order, each with a checkbox, all ticked. An agent that can't take a message is listed unticked and
disabled with why (`queueBlock`: the session composer's rules and words, `session/composer/sendBlock.ts`, on what the board knows without a session): its host isn't
online ("studio-pc is offline"), herdr isn't running there, it isn't an omp agent ("claude agent: only its terminal takes
input"), its link isn't live (not shared: "Connect it first"; connecting; an omp it can't drive; link lost; relay down), or an open
session says it is read-only. Rows stay put while the dialog is open, so none moves under the pointer: an agent whose turn
ends keeps its row ("Its turn ended: it starts on this right away"; one that starts asking or gets closed is disabled, as a
prompt would wait on its question or resume it), agents that start running join at the end, ticked. A row shows how many
follow-ups already wait in its queue.

**Queue for N** (Ctrl/⌘+Enter) sends `agent.prompt {delivery: "followUp"}` to every picked agent at once, each through its
own host: omp runs it after the current turn, and it shows in that session's Queued strip meanwhile (the host's queue,
`OmpInfo.queue`); an agent idle by then starts on it at once. **Steer now** sends `delivery: "auto"` (a steer mid-turn, a
prompt when idle). Each agent's row tells its own result as it comes ("Queueing…", "✓ Queued", "Not queued: …"; "Maybe not
queued: …" when no answer came, and then Queue asks again under the same `sendId`, so the agent gets it once). Agents that
have the message are unticked, failed ones stay ticked, and neither waits for the rest: the box and the other agents stay
usable, another text can go out meanwhile. The dialog closes and clears the box once every agent it went to has the text;
closed before that, a toast shows how many are still being sent to. A draft edited meanwhile stays, and so does a dialog
opened again (`settleSend`).
No new host or bridge version: it is the composer's follow-up.

Demo: on forge `kanban`, `pool`, `ci` and `quota` take it, `copy` (kind claude) and studio-pc's `render` (host not online)
are listed disabled; each queued agent shows the message in its Queued strip and runs it when its turn ends.
`bun test src/features/board/queueAll.test.ts`.

## herdr not up (`features/hosts/HerdrNotice.tsx`, `herdrHealth.ts`)

`HostInfo.herdrHealth` (architecture §6.6) puts a notice kind `herdr` in the tray, right after a host that needs the
person to get online (`noticeRank`): per online host whose herdr server is not up (`down`, `starting`, `restarting`, `unresponsive`, and the
live handoff `updating`) a row "forge · herdr stopped at 13:58 · 9 agents ended" with the status under it ("Starting it
again in 12s", "Attempt 3 failed: … · next try in 60s", "Automatic restart is off for this host", "herdr kept stopping soon after
each start, so TeleFlock stopped restarting it by itself" when it keeps dying within a minute of each start) and **Restart herdr**
(`host.herdrRestart`; when `unresponsive` it forces, after a confirm saying every agent and terminal of the session
ends). The folded phone tray shows the headline as its line. For a minute after a server this device saw down is back:
"herdr is running again". Cards of a host whose herdr is not up never show Running visuals: the running and needs-you
cards (desktop `AgentCard`, phone `AgentRow`) say "herdr stopped" instead of the state word, stop their timers (the time
slot reads "since 13:58"), and are dimmed like a stale host's; review and done cards keep their state. Agents of such a
host are not counted as running in the bento strip and have no bar in the next two hours.
