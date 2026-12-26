# features/session (owner: FrontSession)

Native GUI for one agent session (desktop + mobile). Import from `@/features/session`.

```ts
// Route entry (FrontShell mounts it for #/agent/:hostId/:agentId). Adapts to mobile and
// includes the mobile agent pager; non-omp agents get a terminal-first view.
export function SessionView(props: { hostId: string; agentId: string }): JSX.Element;

// Embeddable pieces (split view, wall tiles, inbox, HUD):
export function SessionPane(props: { agentKey: string; compact?: boolean; header?: boolean; composer?: boolean; bloom?: boolean }): JSX.Element; // transcript + ask + composer
// compact: split view / wall tile (tight padding, no global hotkeys); composer={false}: no composer (wall tiles other
// than the active one); bloom={false}: no blurred sunset layer behind the ask card (nine wall tiles skip it).
export function AskCard(props: { agentKey: string; request: UiRequest; compact?: boolean; hotkeys?: boolean; onAnswered?(): void }): JSX.Element;
// What the agent wrote before asking (ask card, Inbox, HUD, board cards): Markdown folded to `lines` with Show more / Show
// less when longer; `sunset` re-maps the text tokens to the sunset's own text colour. Helpers (tested): ask/askContext.ts.
export function AgentSaid(props: { text: string; variant: "ask" | "panel" | "card" | "phone"; sunset?: boolean; lines?: number; className?: string }): JSX.Element;
// Markdown renderer of the transcript, plan reviews, documents and tool cards. `imageSrc` maps a `![alt](src)` source to what is
// shown (only `data:image/*` results are; without it only such sources are, everything else shows its alt text); `image` draws
// a picture itself instead, `<img>` tags included (a pull request's description), which stay text otherwise. Parsing
// (markdown/parse.ts `parseBlocks` / `parseInline`) takes time linear in the text, however it is written; nesting past 16
// block / 8 inline levels stays text. omp's rich blocks (`:::note` … `:::` callouts, `details` folds, `tabs`, `columns`,
// `cards`, `steps`, `stats`, `tree`, `> [!TIP]` alerts, `<details>`, the `[INFERENCE]` tag) render as omp 19.7 reads them
// (markdown/Rich.tsx; architecture §6.11); while `streaming`, a last line that may still become one waits for its end.
export function Markdown(props: { text: string; streaming?: boolean; className?: string; imageSrc?(src: string): string | undefined; image?(node: ImageNode): ReactNode }): JSX.Element;
// Figures (markdown/Figures.tsx): MermaidFigure({ code }), SvgFigure({ code }), InlineMath / DisplayMath({ tex }) for other surfaces.
// svg.ts: prepareSvg / svgDataUrl / previewKind(path) (svg | mermaid | markdown); tools/preview.ts: previewOf(FileDiff).
```

Phone gestures (`mobile/MobileSession.tsx`): a sideways swipe pages to the next agent from anywhere except text fields and
what scrolls sideways itself (code, tables, diffs, formulas, rows of chips), which keeps the pan. A new block that can be
wider than the phone needs its own `overflow-x-auto overscroll-x-contain` scroller and nothing more; a new scroller that
goes up and down uses `overflow-y-auto`, so swipes that start in it still page (design README, architecture §6.3).

Keyboard (session owns): `Esc` stop turn (when the composer is empty / not in a popup), `Enter` send (steer while
the agent works; a quick command runs), `Shift+Enter` newline, `Alt+Enter` queue follow-up (while it works), `1–9` answer the sticky ask
card, `←` its previous question (multi-question asks), `/` slash palette, `@` file mention, `Ctrl/Cmd+Z` undo and
`Ctrl/Cmd+Shift+Z` or `Ctrl+Y` redo in the composer (below), `Alt+I` send the agent what a side answer drafted for it
(`btw/`, while its card is open). `F5` / `Alt+R` resume a failed or stopped turn (below). Phone: the ⋯ menu is a
bottom sheet (its Terminal item opens the full terminal view).

A finished agent (`header/finish.ts` `finishActions`: Review, Mark done, for a done one Reopen) is finished in its session:
first in the ⋯ menu, as buttons where Stop stands while it works (`header/FinishButtons.tsx`), on a phone above the composer
(`SessionDock` in `mobile/MobileSession.tsx`). Beside them "Next:" leads to the agent that has waited for you the longest,
and while nobody waits from a finished one to the next to review (`comingUp`; agents of a host that is away are passed
over). The pager goes through who needs you, who runs and what there is to review (`mobile/pager.ts` `pagerKeys`); one
marked done keeps its place there, so what comes next is still what came after it. Tests:
`bun test src/features/session/mobile`.

An agent whose host is away stands still: `useShownStatus` (`api.ts`) is the status every orb, pill and glyph of a session
shows, `StateTime` (`features/board`) the time beside it ("last seen 3h ago"), and the last row reads "Was working".

omp quit (Exit omp, `/exit`, Close pane, or by itself): the page left behind (`MissingAgent.tsx`) goes by what it last knew
of the agent (`useLastAgent`) and offers **Resume** (`host.resume` in the same pane, where it is the same agent again; with
the pane gone in a new one, and the page goes on to it) and the pane's **Terminal**. Exit omp and Close pane ask first and
name the turn or the question they end.

Keyboard up on a phone (`features/shell/softKeyboard.ts`, architecture §6.3): what isn't needed to write has `kb:hidden`;
the ask card has `composing:hidden` and one line in its place (`AskBar` in `SessionPane.tsx`), as it leaves no room for the
transcript. Give a new row above or below the transcript `kb:hidden` too, unless it is about what is being typed.

Command palette (`composer/SlashPalette.tsx` `useSlashPalette`, `composer/slash.ts`): `/` lists omp's builtins and the
session's skills, prompt templates and extension commands (`agent.commands`) with argument hints and how each runs, then a
command's argument choices once its name is typed (`slashPopupAt`; on the draft's first line, more lines may follow);
↑↓ move, Tab or Enter picks, Esc closes. A pick replaces only what is typed before the caret (`spliceSlash`): the text
after it stays, so `/pl` typed in front of a written task gives `/plan <task>`, the caret after `/plan `. A pick that
takes no arguments runs at once (`runSlash`) and leaves that text in the box. Dispatch's composer uses the same palette
narrowed to what a new agent can run (`features/dispatch/commands.ts`), where a pick only completes the text. Tests:
`bun test src/features/session/composer/slash.test.ts`.

Undo (`composer/undo.ts`, `composer/useUndoHistory.ts`): the composers (this one, Dispatch's, Quick capture's) keep
their own history, because the browser's can't serve them: WebKitGTK binds no key to undo, every draft write the app
makes (a slash completion, a send, a picked file) empties Chromium's stack and leaves WebKit's stale, and React
rewriting the controlled textarea on each keystroke makes Chromium undo one character at a time. Every change of the
draft is a step that puts back its text and selection: typing and deleting at the caret group until a pause of 1 s,
a jump elsewhere or the other kind of edit; a paste, a cut, a deleted or replaced selection and the app's own edits
(slash completion, a picked `@` file, paste markers and chips, dictation, Edit on a queued message) are steps of
their own; an input method's composition is one step once it ends. A send starts over (what was sent is not undone
into the box); another draft key (agent, Dispatch target or repository) has its own history; at most 100 steps and
1M characters. The browser's own undo (its menu, a key it binds) runs this history too. Elsewhere in the app the
fields use the browser's undo; on Linux `src-tauri/src/edit_keys.rs` gives WebKitGTK's the keys. Tests:
`bun test src/features/session/composer/undo.test.ts`.

Sending (`composer/outbox.ts`, architecture §6.42): `sendMessage(key, { text, images?, followUp? })` is how every message
goes (composer, page forms, Send what you see). The composer is free again at once; the message goes out from the
outbox, one at a time per agent in the order written, each under its own `sendId`. No answer (`timeout`,
`not_connected`) means the same id is asked for again once the host is back, and the host delivers an id once. What only
passes (host offline or silent, herdr down, loading, resuming, restarting: `SendBlock.passing`) makes a message wait,
never the composer; what somebody has to settle first (not shared, not an omp agent, a question) blocks as before. A
refusal, or 30 minutes of waiting, leaves it as "Not sent" with **Send again**, **Edit** and **Discard**; messages
written before it failed wait behind it, later ones go. What hasn't gone out is kept on this device and offered again after
a restart of the app, never sent by itself. `/` commands and `!` runs keep their place in that order (`inLane`); `/stop`,
`/btw` and commands that open something don't wait. The promise resolves true once the host has it, false when the user
took it back. Tests: `bun test src/features/session/composer/outbox.test.ts src/features/session/composer/sendBlock.test.ts`.

Where a message shows until its row lands (`composer/queue.ts` `useQueue`): one that starts a turn at the end of the
transcript (`transcript/PendingMessages.tsx`, "Sending…", "Waiting for forge", "Not sent"), one for a running turn in the
Queued strip (`composer/QueueStrip.tsx`) with the host's own queue (`meta.queue` / `omp.queue`). With bridge 2.4.0 every
queued steer reaches the model together at the next step boundary. A send whose row landed hides one host listing of its
text while the host's queue still has it (`reconcileQueue`), so delivered messages leave the strip with their rows,
together when they land together. omp pulls back only its last queued message (the last steer, else the last follow-up),
so the pencil and × sit on that chip and on messages that haven't gone out; a pull that finds nothing left
(`agent.dequeue` → `{}`) says "Already delivered" and clears this client's settled sends (hostd drops its own list).
Tests: `bun test src/features/session/composer/queue.test.ts`.

Stopping (`stop.ts`): `stopTurn(key)` for the composer, the header, `Esc`, the board, the Wall and the palette, one per agent
at a time. `useStopping(key)` is true from the click until the turn is over; `<AgentWord>` says "Stopping…" for the state
word meanwhile.

Undo last message (`takeback/`, architecture §3.5 and §6.18; hosts ≥ 0.10.1 with bridge ≥ 2.11.0): takes the newest
message out of the conversation on every device; a turn it steered goes on without it, an agent it woke rests where it
was. **Undo** stands in the line above that message (`UndoMessage`, in `transcript/rows`), by itself for a minute after
sending and on touch screens, later on hover and focus; "Undo last message" is in every agent menu. A message still
queued comes off the queue instead (`words.ts` `undoOffer`, tested). When the agent ran something since, the host says
what and the app asks once: "ana ran 3 commands since. What that changed stays." The toast ("Message removed · ana goes on
without it.") offers **Edit**, which puts text and images into the agent's composer, or **Copy text** while a draft is
there. `actions.ts` allows one undo per agent at a time and also serves the Queued strip's pencil and ×.
Tests: `bun test src/features/session/takeback`.

Restart onto a newer omp (`composer/fresh.ts`, `composer/FreshStrip.tsx`; architecture §3.9 "Restarts onto a newer
omp", hosts ≥ 0.10.0): when the card carries `omp.fresh` and the agent is idle, a line above the composer says
"omp 19.5.1 → 19.7.0: sending restarts it first"; while the restart runs (`fresh.restartingSince`) every device shows
"Restarting onto omp 19.7.0…" and the composer waits ("Restarting onto a newer omp: wait until it is back"). The message itself waits on the host,
so the draft clears only once it reached the restarted agent. Only a newer omp or TeleFlock bridge makes an agent
stale: a changed reviewer model (`task.agentModelOverrides`, the model role it uses, an `agents/*.md` definition)
reaches a running agent's next subagent by itself (omp 19.7, shown in the `scripts/lab/freshomp` lab), so nothing says
"sending restarts it" for that. An agent on omp's default model moves onto a new one (`omp.newDefault`, §3.25 "The
default model", hosts ≥ 0.10.1): the line says "Opus 5.5 → 5.6 (new default): sending switches it first", and a restart
that brings it along names it too ("omp 19.8.9 → 19.8.14, Opus 5.5 → 5.6 (new default): sending restarts it first").
Tests: `bun test src/features/session/composer/fresh.test.ts`.

Quick commands (`@/core/quickCommand`, `composer/quick.ts`, `composer/QuickCue.tsx`, `composer/RunStrip.tsx`;
architecture §3.4): a draft without attachments that omp's composer would read as `!cmd`, `!!cmd`, `$ code` or
`$$ code` (judged on what was typed, trimmed; a `$` line that reads like a shell command, such as `$ git status`, is
a message, as in omp) shows a cue above the text (`!` badge, "Shell command · output goes to the agent" / "· output not
added to the context", Python likewise), and Enter (or the send button, then a terminal icon) runs it with
`agent.shell`, the paste tokens expanded: never a steer or a follow-up, also while the agent works. The draft clears once
the host took it, an error toasts, and the "Running" strip shows the run until its row lands (`useRuns`; "Still
running" when omp had not finished after 15 s). A session without `caps.shell` (an older bridge, no TUI) says so in the
cue and on Enter, and sends nothing. Rows (`transcript/rows.tsx` `UserRunRow`): a tool row with `userRun` is the
user's, right-aligned under "You ran" ("not in context" for `!!` / `$$`), its bash card labelled with the prefix and
its output in ANSI colours; it is off the tool-call timeline and ends `lastTurnRetryable`'s walk like a user row. Tests:
`bun test src/core/quickCommand.test.ts src/features/session/composer/quick.test.ts src/core/demo/quickRuns.test.ts`.

Chats (`Agent.chat`, features/chats): the desktop header and the phone top bar's subtitle show the "Chat" chip
(`ChatTag`) where repo · branch go; the ⋯ menu (dropdown and phone sheet) leaves out Move to host… and adds
"Delete chat…" under End session; the inspector's Changed files lists them without Review links.

Inspector cards (`inspector/`; architecture §6.3): every card (Note, §6.41; Session, Todos, btw, Subagents, Background jobs,
Artifacts, Changed files, Agent chat, Session tree on the desktop rail and the phone's tab bodies, and the Session
card's Spend, Throughput and Resources tiles) is an `InspectorCard` / `CollapsibleTile`: a chevron button (`aria-expanded`) and a
click on the title collapse it; the card's id (`cards.ts` `CardId`) is remembered on this device (`tf.inspector`,
`useInspectorCards`; only collapsed ids are stored) and a collapsed card shows a one-line summary
(Note: its text on one line; `summaries.ts`: Session `ctx 41% · limit 58% left · $2.41`, Todos `3/7 · <task in progress>`, Subagents `2 running · 1 failed`, else `3 done · 1 stopped`,
Changed files `9 files +531 −63`, tree, btw, jobs, artifacts) in place of its body, which unmounts (a collapsed tree
does no layout; the transcript's width does not change). `setTab` (a `/btw` or `/todos` request, a phone tab pick)
opens a collapsed card; with `item` a row of it brings itself into view. Where the rail has no room the panels open in a
dialog (`SessionView`). Side questions (`btw/`, architecture §6.46): each row collapses (question + turn count stay;
Follow up and Cancel hide) and can be dismissed (×; not while answering); the card has Collapse all / Dismiss all from
two side questions on, and stays with its input when every one is dismissed (fold it like any card to put it away). Both marks
persist per session on this device in `tf.inspector` (`sessionScope`: host + omp session id, so a reopened pane keeps
them; the newest 300 ids of the newest 40 sessions). Subagents (`subagents/SubagentList.tsx`, `subagents/grouping.ts`):
a tree, each subagent's own subagents under it at any depth (`Subagent.parentId`, else the dotted id `A.B.C` → `A.B`;
a subagent whose parent the roster lacks stays at the top level with "from <id>"; rows in a branch drop the parent's
name, `Shots` under `Lab.Ui`). A parent with subagents gets a rail and a roll-up line ("3 subagents · 2 running · 1
failed") that folds them; a branch is open while anything below it runs or failed, and what the user picks is kept
per session in `tf.inspector` (`subs`, same caps). Each level: running, then failed (counting what is below), then
finished, latest end first; branches that finished entirely go into the collapsed "N completed" group (open state
per agent key while the app runs), the rest stay on top, a done parent of a failed grandchild included. On a computer a
row's hover card (`features/peek`, architecture §6.30) opens when the pointer or keyboard focus rests on it. The card's
header and collapsed summary count every depth (`tallySubagents`). The viewer's `[` / `]` follow the tree order
(`treeOrder`) and its header shows "under Lab › Ui" (each opens that parent) and the roll-up, which opens the first
child. Changed files lists the repository's files only: `repoFiles` drops
omp-internal paths (`local://…`, `artifact://…`, omp's session folder) that hosts before 0.9.0 still put in
`SessionMeta.files`; tf-collab's replica no longer records them (architecture §3.20). Background jobs lists
commands only (`withoutSubagents`: `task` jobs are subagents, shown under Subagents at any nesting depth; a command a
subagent started stays, labelled "by <subagent>"); its count and the "Waiting for N background jobs" line count
commands (`commandSummary`), and the bridge's `jobs` summary counts them the same way (the wait still covers
subagents: omp resumes the turn when one reports back). Tests: `bun test src/features/session/inspector
src/features/session/jobs src/features/session/subagents src/core/demo/subagents.test.ts`.

Progress and time left (`@/core/progress`, pure and tested; board `ProgressChip.tsx` for `useTurnProgress`): the main
agent's own estimate of its turn (`OmpInfo.progress {pct, stage?, at, since}`: TeleFlock's bridge ≥ 2.6.0 asks omp
about 2, 5, 10, 30 and 60 minutes into a turn; hostd drops it when the turn ends) shows only while the agent runs on an
online host with herdr up: under the session's name as `header/ProgressLine` (a bar, "64% done", its step in its own
words, which gives way first, "~7m left"; on the desktop while the inspector rail is not on screen, on the phone under
the chips, where the recap stands once the agent is idle) and as the Session card's first tile (`inspector/ProgressTile`:
bar, "64% done", the step, time left, "estimated 3m ago"; folded, the card's summary starts with "64% done · ~7m left",
`ProgressSummary`). Time left is the pace so far, `(at − since) × (100 − pct) /
pct`, counted down from `at`: none under 5 % or with less than a minute behind the estimate; past its end "any minute"
for a fifth of the estimated whole (1–5 min), then "over estimate", never a negative time; the tooltips give the basis
("64% after 12m: at that pace about 7m more"). Subagents show it after their percentage (`SubagentMeters`: Subagents
card, task card rows, viewer header; `since` = `startedAt`, `at` = `Subagent.completionAt`, hosts ≥ 0.9.5), and a task
card's summary reads "2 live · ~40% done · ~3m left" once every running subagent's estimate tells (`timeLeftOfAll`:
the one ending last). Demo: the agents seeded mid-turn (kanban, pool, ci, quota) open with the answer to the bridge's
last ask; new turns are asked ten times faster than the bridge asks (12 s, 30 s, 60 s, 3 min, 6 min, then every 6 min:
time left from the 60 s answer on), never during omp's retry wait (quota goes "over estimate"); answer pool's question
and its load test runs two subagents for about 2.5 minutes, with time left on the task card from about 80 s in. Tests:
`bun test src/core/progress.test.ts src/core/demo/progress.test.ts`.

Spend and throughput by model (`spend.tsx`; tf-hostd ≥ 0.9.5 fills `CostSplit.models` / `TpsSplit.models`, see
`crates/tf-collab` "Spend by model"): each spender row of the Spend tile (Main agent, Subagents, Advisor) and of the
Throughput tile opens that spender's figure by model, the largest first: model id, provider, value (USD or tok/s),
share and a share bar in the Usage page's model colours (`agentGlyphTheme("provider/model")`), then the glossary line
the row's label carried as a `<Term>`. `SpenderRow`: a tooltip on hover or focus (to the left of a Spend row, below
a Throughput one), a popover on tap on touch; a row without a split (an older host, a spender at 0) stays plain with
its `<Term>` label. The header's cost tooltip (shown while the inspector rail is not) lists each spender's models
under it. Demo: every omp agent's spend splits by model (its own model, its side calls on the smol model, each
subagent's model, the advisor's), and while `pool`'s subagents stream, Throughput splits by the models streaming.
Tests: `bun test src/core/demo/modelShares.test.ts`.

Resources (`inspector/ResourcesTile.tsx`, data in `features/hosts/agentLoad.ts`; tf-hostd ≥ 0.9.5 fills
`HostHealth.agents`, see `crates/tf-hostd` "Agent loads"): the Session card's last tile, while the agent runs a
process on an online host: CPU as a share of the whole host ("22% of host", the cores in use under it) and
resident memory ("2.4 GB", its share of the host's memory and the process count) of the agent's process and
everything it started, each bar warm from the board card's threshold on (`loadLevel`), then the CPU of the last 3
minutes as a sparkline (one sample per 5 s health tick; a flat line with "idle · under 1% of the host's CPU" below
1 %). Collapsed it reads `cpu 22% · 2.4 GB`; the tooltip names the host and what counts. Demo: prompt a forge agent
with "fix the flaky test": its `bun test` runs take 5–8 of forge's 16 cores and about 2 GB. Tests: `bun test
src/features/hosts/agentLoad.test.ts src/core/demo/agentLoads.test.ts`.

Large pastes (`composer/usePasteAttach.ts`, `composer/PasteChips.tsx`, `composer/pasteThreshold.ts`; model
`@/core/pastes`, store `@/core/draftPastes`; architecture §6.5): a paste of more than 10 lines or 1000 characters
becomes omp's marker `[Paste #N, +L lines]` in the text and a chip above it (first line, `#N`, size, inline or
attachment block); from the host's omp `paste.largeMenuThreshold` lines on (`omp.settingValues`, default 100) omp's
menu opens: **Attach as a wrapped block** (sent as `<attachment>…</attachment>`), **Attach as local file**
(`session.writeLocal` → `local://paste-N.md` in the message) or **Paste inline** (↑↓ Enter; Esc, typing or clicking
away keeps it inline). The chip opens the same menu (current choice checked) plus Edit as text and Remove; × removes.
Markers delete, copy, cut and take the caret as one unit; the send expands them as omp does on submit. Pastes stay
with the draft (IndexedDB, like images) and go when sent. Tests: `bun test src/core/pastes.test.ts
src/core/draftPastes.test.ts src/features/session/composer/pasteMenu.test.ts src/core/demo/pastes.test.ts`.

Roles (this session): "Roles (this session)…" at the foot of the desktop Model popover and of the phone "Model &
thinking" sheet opens `SessionRolesDialog` (`features/agentRoles`, mounted by `SessionDialogs`, `dialog: "roles"`):
`agent.getRoleModels` → the agent's own model roles and fallback chains over the host's, Save →
`agent.setRoleModels` with the complete maps (a changed Default switches the session's model). The host's omp
settings stay as they are; an older bridge (`unsupported`) or hostd (`unknown_method`) says what to update.
Above the roles, the model presets (`ModelPresetsSection` with `session`, `features/agentRoles`): a preset fills the
dialog's maps (its main model becomes the Default role, `sessionMaps`; nothing applies before Save), Save as preset
keeps what the dialog shows (`sessionFields`), One model for every role sets Default and every chat role, Reset all
clears the session's own roles and chains. A session on an omp model preset (omp ≥ 19.6.1, bridge 2.10.0:
`SessionRoleModels.preset`) shows the preset's roles on the host's side, and a note above the roles names it; Save
never copies them into the session's own.

Precise mode (omp ≥ 19.6, bridge 2.10.0: `SessionMeta.precise`): the header's Plan chip (`header/Controls.tsx`
`PlanToggle`) shows "Precise on" instead, and a click leaves it (`agent.slash /precise`). Plan and precise modes exclude
each other: `/plan` toasts "Precise mode is on", and hostd ≥ 0.10.0 refuses `agent.setPlan {on:true}` with that message
and a hint for every other way in (the palette's plan command). `/compact <method>` with one of omp's methods
(`ompCommands.ts`: `soft`, `spotlight`, `shake`, …) goes to omp; any other text after `/compact` is TeleFlock's
compact focus (`agent.compact`).
The Model popover's "Roles" rows show the agent's own bindings (`useSessionRoles`: `agent.getRoleModels` over the
host's `catalog.roles`), so `@smol` names the model picking it switches to; without the call they show the host's.

Subagent viewer (`subagents/SubagentViewer`, one per session, mounted by `SessionPane`): open it with
`useSessionUi.getState().openSubagent(agentKey, subagentId)` (inspector Subagents pane, task cards, IRC
bubbles, a name's menu on the message board); opening another subagent switches it. Right-side drawer on desktop, full-screen
sheet on phones. `[` / `]` previous / next subagent, `Esc` close, `Enter` steer/message, `Shift+Enter` newline.
The viewer offers **Retry** for a failed or aborted subagent when the session has `caps.subagentRetry`
(`resume/SubagentRetry`: `agent.retry {agentId, subagentId}`; omp revives it and its result reaches the parent).

Agent chat and the message board (`irc/`; architecture §6.17, host side §3.34): every omp IRC message of the
session's whole agent tree (Main, subagents at any depth, the user's own sends as "You"). `irc/store.ts` holds one copy
per agent key: `session.agentChat` whole once, then `{epoch, after: rev}` whenever `SessionMeta.agentChat` names a newer
revision or another epoch (`chat.ts` `mergeChatPage`: changed messages replace theirs by id, new ones join in time
order, 2,000 kept); a log the host reads from files (`live: false`, older bridge) is fetched again every 3 s while
the board shows (10 s for the card). Without the field (hosts before 0.9.0) the board shows the session's own IRC
rows (`fromTranscript`) and says so. The inspector's Agent chat card shows the newest three messages, unread (a dot,
"N new") and counts; its title, Open message board and each preview (at that message) open the board, and so do
"Message board" in the session menu (the phone's ⋯ sheet too) and the palette's "Open agent message board", both for
sessions with subagents or agent chat (`useHasAgentChat`) (`boardUi.tsx` `openBoard`): the split panel beside the
session (`SplitState` kind `agentChat`, `SplitHeaderRow`, Full
screen) on desktop, `FullscreenFrame` on phones and in focus mode (`AgentChatOverlay`, mounted once by the app). It
has three tabs (`boardUi.tsx` keeps each session's, so the panel and full screen show the same; a preview opens the
Board tab): Board N, Members N and Graph. The
board (`MessageBoard.tsx`, virtualised with `TranscriptLog`): one chronological channel, sender glyph and name
(nested ones "under PoolBench › Sweep"), → recipients or everyone (a broadcast; who got it in the tooltip), time,
the quote it answers (a click brings it into view), Markdown body (long ones clamped), progress notes lighter, the
delivery line (sending / queued / delivered / woke it / 5/6 delivered · 1 queued / not delivered: why), consecutive messages of the
same sender to the same recipients folded; a "New" divider above what arrived since the board was last open on this
device (it opens there when more than the last few rows are new) and Jump to latest. Filters: by agent (one: what it
sent or got; two: only between them; also from a name's menu) and a literal, case-folded search over texts and names.
Unread: only the Board tab marks messages read (the other tabs show who wrote, not what): `irc/seen.ts` (`tf.ircSeen`
v1, the newest `at` read per session: host + omp session id once known, so a parked agent resumed under a new agent id
keeps it, else the agent key, whose mark moves over; 200 sessions; the user's own never count).
Composer: one subagent or All running subagents (`agent.subagent` chat; one request per running subagent with
`broadcast: true`, which the log shows as one message), Enter sends; the main agent takes the session's composer.
Members (`BoardMembers.tsx`): everyone on the board in its order (the main agent, the subagents in tree order, You
last) with where each sits, its status, messages sent, got and broadcast, and when it last wrote or was written to; a
row opens the menu its name has on the board.
Graph (`BoardGraph.tsx`, model `graph.ts`): the session's orchestration. Its agents as pills: the main agent and every
subagent at any depth from the roster (`sessionTree`: by omp's id, under the one it runs under), silent ones too, then
anyone else who posted or was addressed (You, an agent the roster lacks); a status dot; the hub (the main agent, else the
one in the most posts) at the top centre, the others in rows by depth under it, an agent's own subagents below it, each
row that fits arcing around the hub, one too wide staggered into lanes, a tall drawing scrolling. Thin straight lines:
who runs under whom (spawned; no count). Curved arrows: who wrote to whom (@mentions; A → B and B → A bow apart; width
and a label from 2 up: how many posts; a reply is a post to the one it answers); broadcasts as an `@all N` badge on the
sender and, with **Expand @all**, dashed legs to each agent they listed. A dotted border: it posted with no mention (a
broadcast cut off before any leg went out); no fill: silent (never posted nor was addressed); dimmed, struck through
and dashed: finished at the playhead, and **Hide inactive** leaves it out (silent ones too; the rest hang under the
nearest kept agent). The timeline: ⏮, step back, play / pause, step forward, a track with a mark per post (dragging or
a tap snaps to the nearest; arrows, Page Up/Down, Home and End) and **Live** (follows new posts; reaching the end goes
live again); the graph shows the posts up to the playhead and the agents spawned and running by then (the start: just
before the first post), the newest post's arrows lit and its line under the timeline (a click opens it on the board).
**Even pacing** plays a post a second at 1×; **Real-time pacing** keeps the gaps in proportion, the whole log taking as
long; 0.5× to 8×. The summary says "25 posts over 31s", scrubbed back "9 of 25 posts · 12s of 31s". With subagents and
no post yet the tree shows alone, the timeline disabled, "0 posts"; without either, "No agents yet". A click on an agent
or an arrow highlights it and opens its card (what it posted and was addressed in, or the edge's newest posts, each
opening the board at it, and Show … on the board: the board filtered to the agent, or to the two); Esc or a click on the
canvas drops it. Full screen gives the graph the whole width; phones put the switches and pickers in one menu.
Delivery (`chat.ts` `deliveryOf`, `DeliveryState.tsx`, the same on the board and in the transcript's IRC bubbles): omp's
`injected` means queued: the recipient was busy and takes the message in when its current step ends (after a long tool
call, maybe minutes later). It shows "queued" (tooltip "Waiting for X to finish its current step") until the log says
`received` (the recipient's transcript has it; tf-hostd ≥ 0.9.5 reads the session's files every 2 s while a message
waits, so the log's revision moves when it arrives), then "delivered"; `woken` / `revived` show "woke it" / "revived
it"; several recipients "2/3 delivered · 1 queued · not to Sweep". An outbound IRC bubble finds its message in the log
(`store.ts` `useLoggedSend` → `chat.ts` `logEntryOf`: the transcript's agent as sender, the same recipient and text,
the first sent at or after the row's time, so identical sends pair up in order) and takes its `received`
(`rowReceipts`); the log is read only for a send omp queued. Without the log's word (no log, not found yet, a tf-hostd
before 0.9.5) it stays "queued" and the tooltip says TeleFlock can't tell.
Demo: in pool's task Main's answer to QueryScout (8.6 s in) stays "queued" for about 12 s (QueryScout is tracing
`db.Open` call sites), then turns "delivered" and shows in QueryScout's transcript; other queued messages arrive about
2 s after they settle. Its graph has every state: Main and four of its workers, PoolBench's own sweep and summary, the
sweep's three benches, PoolBench's two broadcasts, StaleProbe's broadcast cut off before it reached anyone (stopped
while it sent it), Size64 failing early and the rest finishing one by one.
Tests: `bun test src/features/session/irc src/core/demo/agentChat.test.ts` (`graph.test.ts`: aggregation with
broadcasts and replies, inactive agents, the timeline at a point, both pacings, snapping, the summary, the layout).

Resume (`resume/`, hosts ≥ 0.7.0), omp's F5: the header (desktop, and the phone top bar) shows **Resume** while the
agent is idle (not running, nothing asked), `caps.retry` isn't false and its last turn failed or was stopped: the
host says so (`OmpInfo.retryable`, hosts ≥ 0.10.0, which also knows a turn stopped before it wrote anything, a turn no
row shows), else the loaded rows (`@/core/retryable` `lastTurnRetryable`, tested: from the newest row, past
notice/mode/compaction/IRC rows, an assistant row that ended in an error or abort, or failed/aborted tool calls with no
reply after them). The button, **F5** and **Alt+R** (anywhere in the window, `resume/useResumeKeys` mounted once in
`App`; whom they resume is `resume/target.ts` `resumeTargetAt`, tested: the subagent whose viewer has focus, else the
session view, sidebar row or board card focus is in, else the open session's agent or the board's selected card;
menus, dialogs and text fields outside a session keep Alt+R; `preventDefault` whenever they act, so the webview never
reloads; they run even without the button), the board card and sidebar row menus (Resume, and "Resume N" over a sidebar
selection, from `OmpInfo.retryable`) and `/retry` call `agent.retry` (`resume/actions.ts`). While the agent works,
the same call restarts its provider request in flight (omp's F5 mid-request, `OmpInfo.requestRestart`, bridge
2.10.0): once a request sent nothing for 30 s `RetryStrip` shows "No data from Claude for 45s · last ping 3s ago" with
Restart request (F5), and the menus offer it; `via:"request"` toasts "Restarted the request" (or "Already restarting").
What counts is omp's trace of the request (`OmpInfo.request`, bridge ≥ 2.11.0 with hosts ≥ 0.10.1; `stalledSince`): its
newest event, whether or not it had anything to show, else the provider's answer ("No answer from Claude for 45s" before
one), else when the attempt went out; never while omp waits to retry or restarts it. Without the trace it is the agent's
last event, and the strip says "the provider".
`started:false` toasts "Nothing to resume" and why (a tool runs, omp retries itself, …), `via:"command"` "Sent /retry to omp",
and a tf-hostd without the method (`unknown_method`) gets `/retry` typed into omp (`agent.slash`). While the agent
has an auto-resume ticket (`Agent.autoResume`, any kind) the button gives way to `AutoResumeStrip` under the header
(wording in `resume/words.ts`, tested): "Usage limit · resumes ~03:00 · +1 subagent" (`~`: an estimate; weekday or
date when not today; `checks again` on backoff), "Checking usage…", "Resuming…", "Won't resume by itself —
<reason>"; an ended card's restart (`Agent.parked.ended`, §3.25) "Bringing it back in 0:05" / "Bringing it back…" /
"Ended: herdr stopped · <why it waits>" (the host's setting, Don't, failed tries), a live agent cut off mid-turn
"Continuing where it stopped in 0:42" / "Cut off mid-turn · <why>"; kinds it doesn't know read "Stopped · …".
Actions: Resume now / Continue (now) (`agent.autoResumeNow`) and Don't auto-resume / Don't auto-continue / Dismiss
(`agent.autoResumeCancel`), each with its own hint; the tooltip has the reason, provider · model and since, or for
an ended card when it ended and what it was doing. Model access (architecture §3.22): a stop on a model the provider
refuses on the account omp used reads "No model access · resumes ~03:00" ("No access" on the badge); the tooltip lists
the accounts left out ("Not counted, no access to claude-mythos-5-2: …") or the move hostd made ("Moved to
<account>: <account> has no access to claude-mythos-5-2"); when the user's own `/session pin` refuses the model the
ticket waits ("<account> (your pin) has no access to …") and offers "Use <account> for this session"
(`agent.useAccount`: omp's `/session pin` through bridge 2.7.0, then resume). An ended card without a ticket (herdr is down: hostd makes none)
gets a status line instead, no buttons: "Ended at 13:58 (herdr stopped) · comes back when herdr runs again" (the
clause while `useHerdrDown`). Minute clock (seconds only for a restart's countdown), no animation; on the phone the
line wraps to two lines instead of truncating.

What the provider request is doing (`resume/RequestLine`, in the transcript's working row `transcript/WorkingFooter`,
desktop and phone): the line omp's TUI shows under a slow reply, from the trace the stall strip reads. "Waiting for a
response · 12s", "Connected · waiting for the first event · 8s", "Receiving the reply · 67 events", "No data for 45s ·
last ping 3s ago", "Rate limit (429) · retry 2 of 10 in 12s", "Restarting the request…" (`resume/requestWords.ts`,
tested): omp's phases and omp's rules for when it shows (once the request ran for `display.requestStatusDelaySeconds`, a
minute by default; under a reply that shows something, only while nothing arrives), amber where omp warns. It shares the
row with "Thinking · 1:19", takes the place of any other status below 34rem (phones, split panes) and has the row to itself
under a reply that stopped halfway; the row keeps its one line and height. Hover or tap it for omp's details (model, host,
times, counts, every retry and its reason, the provider's request id). Neither it nor the strip shows while the host is not
connected.

Thinking (`transcript/thinking.tsx`, architecture §3.5 "Thinking time"): a thought's chip reads "Thinking · 23s" while it
runs and "Thought for 23s" after, counted from the request (or from the end of the reply's part before), not from its first
words. A model that sends nothing until it is done thinking (Claude Opus 5.6) shows the same chip in the working row from
the start; its row takes that place once it is in. Where nobody knows how long it took (old records, thoughts of under a
second) the chip says "Thought", never "0s". A host before 0.10.2 doesn't say since when: only the first thought of a reply
counts there, since its row carries the request's time. Where the provider writes short titles in place of the thought
(`ThinkingItem.title`), the newest one stands beside the time, and the open row lists them.

Compacting (`compaction.ts`, `transcript/CompactingLine.tsx`, architecture §3.5 "Compacting"): while omp compacts the
session (`OmpInfo.compaction`: from here, the terminal, omp itself) a line under the last row says "Compacting… 1:23" (a
handoff "Handing off…") with Cancel, omp's Esc, in place of the working row, or above it while the turn goes on beside a
handoff. What comes of it is a row (`transcript/CompactionRow.tsx`, its words in `compactionWords.ts`): how omp did it and
what that freed, "Server compacted · 735K → 99K tokens", and "while idle" where omp began by itself; opened, the whole
summary the model goes on from. A host before 0.10.3 says neither: "Compacted · 735K tokens". One that was cancelled or
failed is a notice. `compactSession(key, {handoff?, instructions?})` asks for one wherever that is offered, after the
messages sent before; it resolves true once omp took it on and says why not otherwise. Nothing waits for the end, and no
answer is not a failure. A toast says "Compacting…" where the session isn't open or can't show it. Tests: `bun test
src/features/session/compaction.test.ts src/features/session/transcript/compactionWords.test.ts`.

Refusals (`transcript/RefusalActions.tsx`, `features/refusal`, architecture §3.22; sessions with `caps.refusalRetry`, bridge ≥ 2.3.0
and tf-hostd ≥ 0.9.0): the refusal row that ended the session's last turn (`@/core/refusal` `lastRefusalRowId`; only the store's own
row, not an older refusal, a preview or a subagent transcript) offers, while the agent is idle on a live link, **Retry with
<model>** (`agent.refusalRetry`: the model of the host's rule for it, else Sonnet; the chevron picks another from the host's list)
and **Always do this for <category> refusals on <model>** (a rule of the host, first in order, with an Undo toast, and this turn goes
on now). The header's Resume gives way to it, since omp has nothing to retry after a refusal (F5 says so); an agent whose omp lacks
the bridge says to Mark it done and Resume it. Tests: `bun test src/features/refusal src/core/refusal.test.ts`.

`LinkGate` decides what stands above the session or in its place: the host isn't online, herdr is down, the agent is
closed, the link to omp isn't live. Whenever the session itself shows, it stands in the same place in the tree (`under`),
so a host that drops and comes back doesn't build it anew: the reader's place, the text box with its caret and the focus
stay.

Parked agents (`Agent.parked`: Mark done closed the pane; `ParkedGate.tsx`). With the read-only
snapshot `session.open` returns, the transcript shows under a "Done and closed" strip with Resume (`ParkedStrip`; not for
an ended card: the header strip says what happened and offers Continue); when it fails (`parked`), `ParkedNotice` (also
used by the terminal view) explains it and offers Resume / Terminal. The composer keeps working on a parked agent: sending
calls `agent.prompt` (the host resumes it with the prompt), the composer says "Resuming…" (`useResuming`) until the
new agent appears, and the core redirects the route to it.

Transcript (`transcript/Transcript.tsx`): a virtualised list (TanStack Virtual) that sizes rows it hasn't rendered
yet from `transcript/estimate.ts` (`estimateRowHeight`, tested): per row from its content (a collapsed read / grep
call is a one-line card, open views by their capped bodies, text by its wrapped lines; phone metrics when dense),
so the scrollbar stays put while scrolling up measures older rows in (`?demo&long=2000`, production build: the
scroll height drifted −18.5% with 27 jumps up to 24k px before; +2.2% and no jump over 134 px after).
A transcript opens at the bottom: the virtualiser starts at its estimated height less one viewport
(`initialScrollOffset`), so one shorter than the viewport starts at 0 and shows its first rows (a phone used to open a
short session with its first rows missing and a gap in their place).
It holds still while rows change size (`transcript/keeper.ts`, tested; architecture §6.26 "Holding still"): one
correction, the keeper, scrolls in the frame a row changed by what the rows on screen moved (scrolled up: the top one
stays, also when the reader scrolled in the same frame: what they scrolled to; following the bottom: nothing moves
down), the browser's own scroll anchoring is off and the virtualiser writes rows' places to the DOM itself. Following
the bottom, room a shrink leaves below the last row (a card folding up, the working row going, a reopened
session's cached rows replaced by the host's shorter ones) stays only while rows keep changing: once they have held
still for 300 ms, or after 0.8 s when there are 40 px or more of it, the list glides up onto the rows' end, and a jump
to the bottom (the first rows, Jump to latest, an ask card or the composer resizing the view) lands on the rows' end,
not in that room. More than a quarter of the view (200 px at most) never shows at all: the view goes up onto the rows'
end before the browser paints. A finished call's output is cut to its last lines in the first layout already
(`OutputTail`), so no card is ever its whole output tall. Live rows
keep their height (subagent cards' live line and meters, the working row), and each row keeps its first size
estimate (`heldEstimates`: a streaming message's growing estimate moved the rows below it). The list's growth is
followed from the virtualiser's `onChange`, not a resize observer on the content (the browser held that observer's
notice to the next frame whenever a row grew: "ResizeObserver loop completed with undelivered notifications"). Both engines keep scroll
positions in whole CSS pixels: the keeper goes to the nearest one and carries the rest, so a fractional change leaves
what the reader looks at within half a pixel of where they left it, never drifting. Lab:
`bun scripts/lab/scroll/jiggle.ts` (`?demo&busy=24`, Chromium and WebKitGTK, what every frame painted for 60 s:
following, the live card above and inside the view, `older` pages landing while the reader scrolls, `output`: calls
ending with 300 lines of output, `?output=300`; `--churn 300`
resizes a row every 300 ms besides; the limit, half the scroll step the engine keeps plus a layout unit, is measured in
the page and printed with its reason; `--modes quantum` prints only that).

Code in tool cards (`tools/CodeCard.tsx`, `tools/evalArgs.ts`, tested): an omp `eval` call opens on its code, as a bash
call opens on its output: one card per cell (`{language, code, title}`, older omp's `{cells: […]}`) with the language
(python, or javascript for `js`), the cell's title when the call has several, Copy and the code as the model wrote it,
its lines and indentation kept, highlighted, long lines wrapped, folded past 16 lines ("Show N more lines"; Find's
current match in it unfolds it). Under the code what it printed (ANSI, followed while it runs), then an image it
returned (a browser screenshot's `ImageView`, which used to replace the code). While the model is still writing the
call it reads "writing the code…"; arguments without code fall back to the generic args/output card. A bash card shows
its command in the same card (bash; python for a `$` quick command) whenever the header doesn't show it whole: several
lines, or a line its header cuts off (measured, `useClipped`; the folder it ran in becomes the card's title), and the
header's copy then leaves Find, so the command still counts once. Find (`find/rowText.ts`, and tf-hostd's
`find/rows.rs` for rows not loaded yet) searches an eval call's code as shown, not its JSON arguments, which escaped
quotes and line breaks; the row estimate sizes the open card, wrapped lines included. The highlighter
(`lib/highlight.ts`, tested) reads f-strings (fields as code, `!r` / `:>8` as keywords) and string prefixes in
Python, template literals (`${…}` as code) and regex literals in JS / TS, a member named like a keyword
(`map.get`, `re.match`) as a member, and shell commands, flags, `$(…)` and backticks (inside double quotes too),
assignments, comments that start a word and heredoc bodies; nesting stays linear (code in code at most 4 deep). Demo:
the kanban agent's turn runs JavaScript and Python cells (one a board screenshot) and a long `rg … | sort | uniq -c`
one-liner; a multi-line `$` quick command shows the python card. Tests: `bun test src/features/session/tools
src/features/session/lib src/features/session/find src/features/session/transcript`.

Jump to the last message (`TranscriptLog` `jumpBack`, `transcript/lastMessage.ts`, tested): scrolled up, beside Jump to
latest ("N new", "Streaming") a second pill goes to the newest message, the agent's last text or the user's last prompt,
whichever comes first going up from the bottom (thinking, tool calls, notices, compactions, IRC, omp's system turns and
attempts that only failed are passed over; a text row counts once it has text, so the pill follows a reply streaming in).
"↑ Agent's last message" / "↑ Your last message" ("Agent's message" / "Your message" where the list is narrower than 26rem:
phones, split panes) brings that row's top to the top of the list, just under the fade, and lets go of the bottom like
scrolling up: a row not rendered yet comes in by the virtualiser's estimates, then the row itself is placed frame by frame
until it holds still (any input on the list ends that). The pill hides while the row's top is there or when the list can't
scroll it up that far (the jump would end at the bottom, where Jump to latest goes), and points down while the row is below
the view. The subagent viewer has it too ("Last prompt" for its task or a later prompt); the message board and Past sessions
don't. Demo: `?demo&long=2000`, the pool agent, scroll up. Tests: `bun test src/features/session/transcript`.

Message by message (`TranscriptLog` `steps`, `transcript/lastMessage.ts` `readingRows` / `stepMessage`, tested): beside
those pills, scrolled up, one stepper per kind of message, "⌃ Agent ⌄" and "⌃ You ⌄" (the subagent viewer: "⌃ Prompts ⌄"
for its task and steers), the same messages as the pill (`messageKind`). Steps go from where the list is read, the row
at its top: ⌃ brings the start of the previous message of that kind there (from inside a message, its own start first),
⌄ the next one, each the same jump as the pill, so a message a step put at the top is passed over by the next step either
way and the steps walk the conversation one message at a time. A next message in the last screenful, which can't come up
to the top, takes the list to the bottom as Jump to latest does. A step back past the loaded rows pages earlier ones in
(⌃ spins, "Loading earlier messages…") until their message is among them or the host has none left; scrolling, or the
list catching the bottom, ends that. A button is disabled when there is nothing that way; a stepper shows once its kind
has a message (a session with earlier rows to page in shows both). Keys (`ACTIONS` `olderAgentMessage` …, the `?` sheet):
Alt+↑ / Alt+↓ the agent's messages, Alt+Shift+↑ / ↓ the user's (the subagent viewer: its prompts), wherever the session
view has focus (`inSessionScope`) or on nothing for the route's session, in the subagent viewer while it has focus;
not in a text field holding text (its caret's), and key repeat walks on from the row being placed. Phones: below 34rem the
steppers take a row above the pills, with 34 px buttons that grow to 48 px targets on touch. Demo: any session scrolled
up; `?demo&long=2000` (pool) pages from the first 200 rows.

Provider limits in the transcript (`transcript/limitRuns.ts`, tested): consecutive failed attempts that said only a provider
limit (an error row with no text, HTTP 429/503/529 or a rate / usage / overload text) fold into one row, "Rate limited ×4 ·
16:54–16:59" (`LimitRunRow`; tap to expand each failure and the system turns omp's background deliveries started between
them; a system turn after the last error stays its own row). Presentation only: the rows stay in the session, and while
Find is open nothing is folded so every match can be reached. omp's "Retrying (n/m) in 294.0s" notice counts down live
("Retrying (1/10) in 4:54: …", "now" once due) while that retry is the one `OmpInfo.retry` names. Under the header
(`RetryStrip`, desktop and phone) the same wait reads "Rate limit · retrying in 4:54 (1/10)"; the auto-resume strip takes
over once omp gave up.

Toasts keep clear of the composer (`data-toast-anchor`; desktop only where it runs under the toast stack) and of an
open ask card or terminal-wait card (phones too), which call `toastAnchorsChanged()` once they have landed or gone.

A wait only the agent's terminal can answer (`needs.answerable` false, no dialog open in the session: an omp prompt the
host can't bring here, herdr's `blocked`) shows where the ask card goes (`ask/TerminalWait.tsx`, `terminalWait`): its
question and detail and **Answer in terminal** (desktop: the terminal beside the session; phone: the terminal view), as
the board, Inbox and Answer-next HUD offer it. Before, the session showed nothing above "Answer above, or steer…".

Decide for me on the ask card (`features/autoAnswer/AskCountdown`, hosts ≥ 0.7.0): while the card's question has a
decide-for-me countdown (`Agent.autoAnswer`, same request), a strip above Chat about this / Skip says "auto-picks ★
Use SQLite in 12:40" (seconds clock) or "… when no app is connected · 25:00 left", with Cancel
(`agent.autoAnswerCancel`), +10 min and +1 h (`agent.autoAnswerPostpone`); once cancelled "Won't auto-pick this
question" with Restart (the policy's whole wait); no buttons while it picks. It goes once you answer. Its buttons
take no keys (1–9 and Enter still answer the card); on phones they are 32 px tall and wrap under the text. The
session menu's "Decide for me…" (omp agents, hosts with decide for me) opens `features/autoAnswer/DecideDialog`.

What the agent said, and Back (`ask/AskCard.tsx`, `ask/AgentSaid.tsx`, `ask/askContext.ts`): above the question the card
shows what the agent wrote before asking, under "Agent said": `UiRequest.context` (asks, hosts ≥ 0.8.0) as Markdown,
four lines (three on phones) with a fade and Show more / Show less only when it runs longer (measured). Trailing
paragraphs that only repeat the question are dropped (`withoutQuestion`: Markdown markers, case and spacing ignored; a
paragraph ending with the question keeps what leads up to it: its sentences always, a lead-in of three words or fewer
after them, such as "So," or "My question:", not), so the question never shows twice; `context: ""` shows
nothing. Without the field (older hosts) an ask reads it from the rows the session holds (`contextFromRows`): the text
rows of the message carrying the ask call (`callId`, same `at`), else the latest text since the last prompt (a
non-synthetic user row) with the rest of its message; never thinking; a longer text keeps its last ~4 KB, led by `…`
(`clipContext`, cut as hosts cut it: from a paragraph start, else a line start, reopening a code block's fence). A
multi-question ask (`UiRequest.step`, bridge ≥ 2.2.0) reads "Question 2 of 3" in the card's pill and, from the second
question on, offers ← Back (button; `←` with the card's keys, not while typing nor from a dialog or menu over the
session, like `1–9`) → `agent.answer {back:true}`. The card then locks ("Back ·
waiting for omp") until the previous question arrives as a new request, and so a new card, with its earlier answer:
a multi-select's `step.choices` ticked, a single-select's option lit with Enter / Send answer sending it again (a tap
on any option answers as before), else `step.text` in the open Other field, and a deck's card its note. The fields a
person answers in ("Other…", a text question, a card's note) are `features/inbox/AnswerFields.tsx`'s and
`features/dictation/DictatedField.tsx`'s: each has the mic, and a send waits for the words still on their way. Without `step` (single questions, older
hosts) there is no progress and no Back. Tests: `bun test src/features/session/ask src/core/demo/demo.test.ts`.

## Find in transcript (architecture §3.27)

- Ctrl+F / Cmd+F in a session (the selected text becomes the query) or "Find in transcript" in the session menu
  (the phone's bottom sheet too) opens `find/FindBar.tsx` over the transcript. Enter: older match, Shift+Enter (Ctrl+G /
  Shift+Ctrl+G, F3): newer, wrapping; `n/total` counts from the newest; Match case; Esc closes and gives the composer
  its focus back.
- Matching (`find/match.ts`, `find/rowText.ts`, tested in `find/find.test.ts`) is literal and case-folded, over what
  a card shows: message text, thinking, tool titles/arguments/outputs (ANSI stripped; an eval call's code as written,
  not its JSON), rich-view fields, errors and
  refusals, notices, summaries. tf-hostd matches the same fields (`crates/tf-hostd/src/find/rows.rs`) for the rows
  not loaded yet (`session.find`, once per query); stepping onto one pages older rows in (`find/SessionFind.tsx`).
- Highlights (`find/painter.ts`) use the CSS Custom Highlight API over the rendered rows only (no DOM or React
  changes), repainted at most every 90 ms; card chrome carries `data-find-skip`. A jump scrolls the virtual list,
  opens the part hiding the match (`useOpenOnFind` from `find/reveal.ts`: tool cards, diff files, thinking, summaries,
  system turns) and centres the occurrence, inner scrollers included; a one-line text cut off with an ellipsis (a
  long command in a tool header) scrolls sideways to it, clipped until the next jump. The jump keeps the occurrence in
  view for 1.5 s while rows measure in or older rows land; wheel, touch, pointer or key input on the list ends it.
- State per scope (agent key, or a preview's own key) in `find/store.ts`; `openFind(scope, {query, target})` is how
  Past sessions opens a session at a match: the target's row once it is among the matches (the host's included),
  else, after the host answered, the first match from the snippet's time.
- Tests: `bun test src/features/session/find` (matching, row texts, the match model, the store).

## Artifacts and context X-ray (architecture §3.20)

- `artifacts/`: `session.artifacts` per agent key (zustand list, refreshed when a turn ends, a subagent settles or a plan review opens; ≤ every 3 s), `artifactRows` (pending review pinned, then plans, reports & notes, subagent outputs, handoffs, logs; omp's `local://<N>.log` spill files and other `.log` files form the Logs group; the Logs header reads "100 newest of 2,053" when the host left older logs out (`SessionArtifacts.logsOmitted`; the card's `+` means only non-log truncation); Logs and Subagent outputs start collapsed, opened state kept per device by `useGroupOpen` in `inspector/cards.ts`), the rail panel / phone "Docs" tab and the viewer (Markdown, Copy, Copy path, Mention into the composer draft). Presented documents by kind (`ArtifactView.tsx`): pages, Markdown, drawings, Mermaid (`MermaidFigure`), code, tables, JSON, text; images, PDFs (Review's `PdfView`), audio and video (Review's players) read in ranges with progress (`load.ts`, Review's `readMedia`); a file to save as a card with Save and Open (`useDocActions`, `readFile`). Tests: `bun test src/features/session/artifacts` (kinds, file names, what opens as it is, ranged and older-host reads, files).
- Context meters (`ContextMeter` in `subagents/SubagentMeters.tsx` and `board/LiveBits.tsx`, the composer pill, the inspector's `ctx` meter, the X-ray header) all read `design/lib/context.ts`: omp's window for a model can be smaller than what the provider takes (gpt-6-luna: listed 272K, 376K in use), so past the window, or with none, there is no percentage and no warning-coloured bar: "376K ctx" with a tooltip saying omp's window is too small. Never above 100 %.
- `xray/`: the session dialog `context` (`/context`, the inspector's context meter): omp's `/context` breakdown from `session.context`, Compact with focus (`agent.compact`), Drop images (`agent.slash /shake images` when the answer allows it), jump to a tool row, and the totals + terminal fallback for `unsupported`.
- Tests: `bun test src/features/session/xray` (rows, shares, bar, focus suggestion, the demo methods).

- Forms in presented pages (architecture §3.32 "Forms"): `artifacts/sandbox.ts` (the prelude `FORM_SUBMITS`: submissions, changed marks per field and pre-filled values, hidden parts of a name, file fields off; the policies, `savedDocument` for Save and Open in browser, without scripts unless Open with scripts), `androidPage.ts` (the Android page through the browser's own parser: every form to its endpoint under a token per build, text fields capped to what the phone can hand over, number fields as bounded text, the page's own policies and frames' `srcdoc` dropped), `forms.ts` (reading and bounding a submission with what a reader can't see written out, fields by the page's exact names (look-alikes refused, hidden parts apart), Android's `formShapes`/`readFormQuery` with changed marks from the markup, the sheet's long values and the Send and link-prompt press rules, the gate and rate), `arming.ts` (the form sheet's and the link prompt's arming: 1 s after the dialog settles and after the last press in it), `formSend.ts` (the message, delivery, what was sent per form), `FormSheet.tsx` (the confirm step: unseen fields first under a banner, values before labels, pre-filled values and look-alike names flagged, long values behind Show all, the message open when it matters, Send armed, held on touch), `FormAnswerCard.tsx` (the transcript card, from `transcript/rows.tsx`; never in a subagent's transcript), `SandboxFrame.tsx` (the strip above the page with the answered forms' marks, outside the page), `core/formAnswer.ts` (the message format and its strict parser); src-tauri `docs.rs` serves Android's form endpoint. Tests: `bun test src/core/formAnswer.test.ts src/features/session/artifacts` (jsdom, pinned to 26.1.0, stands in for the browser's parser and DOM), `cargo test -p teleflock --lib -- docs:: csp`. Lab: `scripts/lab/artifacts/setup.sh --fresh art-lab` then `bun scripts/lab/artifacts/drive.ts art-lab` (`PRESENT-FORM` and the forms walk against real omp, in Chromium and WebKitGTK: tick, type, submit, confirm, the agent's row and its echo, the card, the sent mark, an update; the page's own `requestSubmit()` opens no sheet; a form posting elsewhere reaches no network).

## herdr not up (architecture §6.6; `HerdrGate.tsx`, `features/hosts/herdrHealth.ts`)

An agent shown while its host's herdr server is not up (`useHerdrDown`) never says Running or "collab room":
`LinkGate` says so (`HerdrStrip`, `HerdrDown`): "herdr stopped at 13:58, so this agent's omp ended. TeleFlock brings it back when herdr runs
again." with the status line ("Starting it again in 12s") and **Restart herdr** / **Terminal**, over the kept transcript (or
as the whole view without one). The header pill (desktop, focus, phone) reads "herdr stopped" / "herdr restarting" /
"herdr not answering" instead of the state and the mode controls go; the `turn` timer, the working row, tool-call
timers and a live thought freeze or stop at the outage start (`useHerdrFreeze`, `Elapsed until`); what is sent waits, with
"herdr isn't running on forge". Per-agent ended cards (`Parked.ended`) are Lifeboat's.
