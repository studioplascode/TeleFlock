# features/cleanup (owner: Janitor)

The Cleanup page: one host's linked git worktrees with what deciding whether to delete them takes, bulk
"Delete merged/closed" and "Prune stale", each group's "Delete all" whatever their state, and omp's own storage
cleanup limited to what is not a session.
Route `#/cleanup[/:hostId]` (`{ name: "cleanup", hostId? }`); phone More, palette view "Cleanup", the host
card's Disk tile ("Clean up ›") and ⋯ menu, and the board's low-disk notice. Host side: architecture §3.17.

## Files

```ts
// CleanupView.tsx — route screen (desktop + phone): disk tile, the two bulk tiles, automation and agent groups (or repos, each with Delete all) with their rows, omp storage, Delete all's results
// AgentSection.tsx — one main agent's worktrees: header (state, count, size, used, Open, Delete N, Delete all N), paged rows
// AutomationSection.tsx — one automation's worktrees: header (name, count, size, used, Automations, Delete N, Delete all N), its own worktree first, paged rows naming the run's agent
// groups.ts — groupByAutomation / groupByOwner / automationKey / ownerLabel / OWNER_STATE (classify.test.ts)
export function CleanupView(props: { hostId?: string }): JSX.Element;
// WorktreeRow.tsx — one worktree: kind chip, branch, path, last agent, PR, created/used, changes, size, Delete / Forget (Forget off on hosts before 0.9.6)
// StorageSection.tsx — omp storage: sessions kept (measured only), Check (dry run), per-category picks, Apply, last apply
// LowDiskNotice.tsx — board notice row (Notices.tsx, kind "disk"): host low on disk → Clean up… (another disk than the home folder's: Show disks → Hosts), and Prune N GB… for its biggest idle worktrees on hosts that prune (their report asked with `peek`, only of tf-hostd ≥ 0.10.0); hidden for a day or until worse
// actions.tsx — removeOne (confirm, naming the cards that leave the board with it (`cardsLeaving`) → cleanup.remove, with `expect` / `forget` on hosts ≥ 0.9.6: a worktree that changed is confirmed again with its current row, a folder back is offered for Delete; force / trust asked separately), removeMany (confirm the exact list, one at a time, never force; a changed worktree is listed as not removed), deleteAll (a group's Delete all: cleanup.plan → confirm everything that goes, again when something is lost for good → cleanup.remove {discard} one at a time)
// deleteAll.ts — deletesAll / lossesOf / planDeleteAll / totalsWords / discardOf / expectForAll / whyNot / outcomeTitle: Delete all's plan and summary (deleteAll.test.ts)
// DeleteAllDialogs.tsx — DeleteAllButton (a group header's "Delete all N…"), DeleteAllList / GraveList (the two confirms' bodies), DeleteAllResults (each worktree's result)
// background.ts — revalidates / followsScan / expectOf / backgroundNote: hosts that keep their report fresh by themselves (background.test.ts)
// classify.ts — classify / holdOf / bulkSet / totals / sortForPage / ago (the page's ages: "just now", "12m ago") (classify.test.ts)
// disk.ts — diskLevel / hostDisks / showDiskNotice (classify.test.ts); the host's metrics (features/hosts/metrics.ts) use them too
// rebuild.ts — prunes / peeksReport / idle / showsRebuildable / pruneAllSet / biggestSet / defaultUnticked / plannedOf / planTotals / pruneTargets / runTotals / runTitle / prunedLine / pruneAnswered / pruneUnanswered / pruneRetryIn: Prune's sets, preview, run and the run shown (rebuild.test.ts)
// PruneDialog.tsx — the prune preview (cleanup.prunePlan, folders ticked but those with no build or lock file beside them, what stays and why, why not now, Retry) and its run (cleanup.prune, followed with cleanup.pruneStatus; Stop: cleanup.pruneCancel; stopped when the host restarted; what is left, Remove what is left: cleanup.pruneLeftovers)
// pruneStore.ts — usePruneDialog: openPrune (a row's Prune…, Prune all idle…, the low-disk notice) / watchPrune (the Disk tile's Show) / closePrune
// useCleanup.ts — useCleanupReport (this device's last report at once, then the host's with `latest`; follows a scan it asked for with waitMs, never a background one; revalidates, reloadRow), useCleanupStorage (check / apply, follows a run), usePruneRun (the host's prune run, followed every 500 ms while it runs, the last one seen kept: interrupted by a restart, as last seen while the host isn't answering, asked again 1 s … 15 s later; stop, removeLeftovers)
// cache.ts — each host's last report and storage status on this device (memory + localStorage "tf.cleanup.cache", 1 MB, newest hosts first): settleReport, keepReport, keepStorage, useKept (cache.test.ts)
// store.ts — useCleanupPrefs: last host, stale days, hidden low-disk notices (zustand persist, localStorage "tf.cleanup")
```

## Host methods

`cleanup.worktrees` (CleanupScanParams → CleanupReport), `cleanup.remove` (CleanupRemoveParams → Empty),
`cleanup.plan` (CleanupPlanParams → CleanupPlan, hosts ≥ 0.10.0), `cleanup.prunePlan` (CleanupPrunePlanParams →
CleanupPrunePlan), `cleanup.prune` (CleanupPruneParams → CleanupPruneStatus), `cleanup.pruneStatus` and
`cleanup.pruneCancel` (CleanupPruneStatusParams → CleanupPruneStatus) and `cleanup.pruneLeftovers`
(CleanupPruneLeftoversParams → CleanupPruneStatus) (hosts ≥ 0.10.0, as is `cleanup.worktrees {peek}`, which only the
low-disk notice sends), `cleanup.storage` (CleanupStorageParams →
CleanupStorage), `cleanup.storageRun` (CleanupStorageRunParams → CleanupStorage). Types in `@/core/gen` (`crates/tf-proto/src/cleanup.rs`). An `unknown_method` answer means
the host's tf-hostd predates the page ("Update TeleFlock on <host>").

## Behaviour

- **Kinds** (`classify`), most telling first: `busy` (an agent works or waits for you in it), `missing` (folder
  gone, only git's record is left), `merged` / `closed` (its pull request), `open` (open PR: never stale),
  `stale` (no known PR, no herdr workspace, no agent, untouched for the chosen days: 3/7/14/30/60/90, default
  14; "untouched" is `activeAt`, else `createdAt`), `active`. A worktree without a known PR (gh missing or
  signed out, no GitHub remote; for a GitLab repository glab missing or signed out) is judged by age alone;
  the page says why PRs are unknown. A GitLab repository's rows show its merge requests (`!41`, "MR open";
  hosts ≥ 0.10.0, `CleanupPr.forge`), and its header says "merge requests unknown (…)" with glab's reason.
- **Holds**: bulk actions leave out `busy`, `locked`, `orphan` (detached HEAD on a commit no ref contains) and
  `dirty` (uncommitted changes) worktrees and list them as left alone. One at a time, a dirty or orphan one
  goes after a second, explicit "Force remove"; busy and locked ones have no Delete. hostd checks all of it
  again on the worktree itself right before removing it, never on the report; git refuses dirty ones without
  force, and the branch is always kept. Hosts ≥ 0.9.6 also check that it is still what the page showed
  (`expect`: HEAD, branch, unpushed commits, agents, herdr workspace; hosts ≥ 0.9.7 also the repository it was
  listed under and whether it is an automation's own worktree that every run works in): one that changed gets its confirm again
  with its current facts ("<name> changed since the report", the host's words first, "Delete anyway"; at most
  3 times, never while an agent works in it or it is locked); in a bulk action it is listed as not removed
  ("changed since the report: …"). One the host no longer lists is simply gone. A removal chosen for a merged
  or closed pull request (bulk "Delete merged/closed", the row's Delete on a Merged/Closed row) carries it
  (`expect.pr`): the host asks gh again right before, one lookup per worktree, and deletes only while gh still
  says merged or closed at its HEAD. Reopened, or another pull request on its branch → "changed since the
  report" (the row shows gh's answer); gh can't tell (signed out, rate limit, timeout) → "couldn't check its
  pull request #41: …" (`pr_unverified`). Either way nothing is deleted; never on the report's PR alone.
  Prune stale, an agent's "Delete N" for its stale ones and Delete on a stale row send the cutoff the user
  confirmed (`expect.staleBefore`): the host settles the worktree's last use again from all its sources (omp
  sessions, live agents, its reflog, which a same-HEAD reset writes too, changed files) and keeps one used
  since ("changed since the report: … used since the report"); confirmed again, it goes on its current facts.
- **Forget** (a `missing` row): only drops git's record of a folder that is gone, never a checkout (`forget`,
  hosts ≥ 0.9.6). The host refuses when anything is at the path (`not_missing`): a folder that is back (a disk
  mounted again, a restored folder) is offered for Delete instead ("The folder of <name> is back"); one still
  missing (an empty mount point, a folder on the way that can't be read) says why. On older hosts Forget is
  off ("Update TeleFlock on <host> to forget worktrees here"): their tf-hostd could delete a folder that came
  back instead of forgetting it.
- **Delete merged/closed** takes merged and closed ones; **Prune stale** takes stale ones (never the `missing`
  folders: one may sit on a disk that is not mounted, so only the row's "Forget" drops its record). Both
  confirm with the exact list (branch, path, size, what stays and why; files git ignores are deleted with the
  folder), then remove one at a
  time without force or trust and toast what went and what didn't. Worktrees open in herdr close their
  workspace (an idle agent there closes with it; its omp session stays in Past sessions). On hosts ≥ 0.9.6
  both act at once (hostd checks each worktree right before); older hosts' wait while a scan runs.
- **By agent** (default; hosts ≥ 0.9.0 send `owners`, older ones list by repository only): one collapsible group per
  main agent (`groups.ts` `groupByOwner`, `AgentSection.tsx`): its name and title as the board shows it, its state
  (the card's status pill, or "No card" for a session whose card is gone), worktree count, size, last use, its
  repositories and kinds, Open (the card) or Past sessions (its folder), and "Delete N" for its merged, closed and
  stale worktrees (`bulkSetIn(…, "cleanable")`, the same holds and confirm as the tiles). A subagent's worktree sits
  under its top-level agent and names the subagents ("via subagent PR1494"); rows carry a repository chip when
  several repositories are listed; "No agent" comes last. Groups agents without a card first, then ended, done and
  live ones; open while the page lists ≤ 24 worktrees, collapsed beyond (each open group shows 20 rows, then
  "Show more"). "By repository" (`store.ts` `groupBy`) keeps the old list, rows naming their agent and its state.
- **By automation** (in the agent view, hosts ≥ 0.9.7 send `automationId` / `automationKind` / `automationInUse`; older
  ones only the automation's name, grouped by it): the worktrees an automation made sit in one group per automation
  (`groupByAutomation`, `AutomationSection.tsx`) above the agents ("Automations", then "Agents"), never under the
  run's agent: its name (a deleted automation's as hostd's ledger kept it), count, size, last use, repositories and
  kinds, a link to the Automations page, and "Delete N", which takes every worktree of it (`bulkSetIn(…,
  "automation")`) through the same confirm and `removeMany` as the tiles: one `cleanup.remove` each with `expect`
  (HEAD, branch, unpushed commits, agents, workspace; a merged or closed pull request asked of gh again), never force.
  It leaves out what every bulk action leaves out (an agent working in it, locked, unsaved commits, uncommitted
  changes), folders already gone (Forget, one by one), and the automation's own worktree while every run still works
  in it (hold `reused`; the row is marked "reused by every run", first in its group): the confirm lists each with
  why, and says that the own worktree goes only by its row's Delete (whose confirm says the next run makes it again on
  its branch). Its own worktree is held from "Delete merged/closed" and "Prune stale" too, though its pull request
  merged: the automation still works there. One it no longer uses (another mode or folder) is "former own worktree"
  and goes like any other. Elsewhere (by repository) rows say "made by the automation …" or "own worktree of the
  automation …".
- **Delete all** (hosts ≥ 0.10.0, `CleanupReport.deleteAll`; older hosts show it off: "Update TeleFlock on <host>…"):
  every group's header (an agent's, "No agent", an automation's, a repository's in "By repository") has "Delete all
  N…", which takes every worktree of the group whatever its state: uncommitted changes, commits not pushed, a
  detached HEAD's commits on no branch, no pull request, stale, locked, a folder already gone (its record goes, as
  Forget), an automation's own worktree, and agents working in them (stopped first: their pane closes). It asks the
  host what each one is right now (`cleanup.plan`, "Checking…" on the button), then confirms exactly that
  (`deleteAll.ts` `planDeleteAll`): per worktree its branch, path and size and what goes with it, the gravest first
  (agents stopped, uncommitted changes, commits on no branch, its lock, a folder already gone; then the files git
  ignores, by name: `.env.local`, `node_modules/`; commits not pushed, which stay on the kept branch; its herdr
  workspace; done cards that leave the board), with the totals, and what it leaves out with why (a repository's
  main checkout or a folder that is no linked worktree is never deleted; another repository's checkout now; one
  already gone). When anything is lost for good or someone's work stops it asks a second time, listing just that
  ("This can't be undone"). Then one `cleanup.remove {discard, expect}` at a time (`discardOf`: what was confirmed
  losing, `expectForAll`: the facts it showed), "Removing 2/7…" on the button and the rows dimmed, one failure not
  stopping the rest: the host checks each worktree again right before and keeps one that changed since the confirm
  (a commit, more changes, another agent in it, a lock, a folder back). The page refreshes and a dialog lists each
  worktree's result ("deleted, 1.2 GB, 1 agent stopped", "not removed: changed since you confirmed: …").
- **Report**: hosts ≥ 0.9.6 keep the report fresh by themselves (`CleanupReport.background`): a scan every
  30 min and a minute or two after a worktree, workspace or agent changed, below the agents' work, reusing what
  did not change. The page asks with `latest` and is answered from that report at once; a scan starts only
  when it is older than the interval, or on Rescan (`refresh`). A scan the page asked for is followed with
  `waitMs` (1.5 s first, then 15 s while it runs, `followsScan`), so sizes and pull requests fill in; the
  host's own background scan is not followed (the page asks again every 2 min while visible and picks its
  result up). The status line says "Updated in the background · scanned 12m ago" (its tooltip: how often the
  host checks), "Updating in the background · …" with a spinner while the host's own scan runs, and "sizes
  and pull requests are filling in…" while one the page asked for runs (Rescan shows "Scanning…" then, and
  only then). Older hosts ignore `latest`: a report over a minute old starts a scan, every scan is followed,
  and the status line says "scanned …" as before. Rows sort removable kinds first, longest idle first.
- **Last report at once** (`cache.ts`): each host's last report and omp storage status stay on the device,
  in memory across visits and in localStorage across restarts of the app (another format or a damaged copy
  is ignored). The page shows them at once with their age ("scanned 3h ago") and "Updating…" until the
  host answers. While a scan runs, sizes and pull requests it has not filled in yet keep their earlier
  values (`settleReport`; a pull request only for the same branch and HEAD), and the host's first scan
  after a start, still at git, replaces nothing. Nothing acts on a report from before the visit: Delete,
  the bulk tiles and Apply wait for the host's answer (at once on hosts ≥ 0.9.6). A host that is
  offline shows its last report read-only ("<host> is offline: its last report, scanned 3h ago"); a failed
  ask keeps the report and says "Couldn't update". hostd keeps its own costly facts across restarts too
  (`<home>/cache/cleanup.json`: omp's session index, sizes with a fingerprint of their folders, pull
  requests), so the first scan after an update has owners, sizes and pull requests at once.
- **Chats** (`ChatCleanup`, features/chats, between the repositories and omp storage): the host's chat folders
  (`chat.list`, without the chats of its other herdr sessions) with their card's state, size, age and what keeps
  them; Delete goes through the chat's own confirm (`chat.delete` dry run first); a folder no card uses that holds
  someone's files has no Delete. A host whose daemon predates chats gets one line about updating it; the section
  is gone while no host has chats.
- **omp storage**: Check runs `omp gc` as a dry run (nothing changes) of blobs, WAL and compression and
  measures the session store (shown as kept). Apply runs only the ticked categories that have something to
  do, after a confirm naming them. Sessions are never archived or deleted here (omp's own `gc.archive` and
  `--stale` are never run: TeleFlock prefers removing worktrees to removing sessions).
- **Prune** (hosts ≥ 0.10.0, `CleanupReport.prune`; `rebuild.ts`, `PruneDialog.tsx`, `pruneStore.ts`, `usePruneRun`):
  an idle row (no agent in it) whose rebuildable folders take 100 MB or more shows "4.2 GB rebuildable" with
  Prune… (off while a prune runs there: the host runs one at a time); the Disk tile hatches what idle worktrees could
  free and offers "Prune all idle…" for the 50 biggest with 10 MB or more ("Prune the 50 biggest…" when more hold that
  much); the low-disk notice offers "Prune 5.9 GB…" for the 5 biggest. Each opens one preview the host makes now
  (`cleanup.prunePlan`): per worktree its folders (`target/`, `node_modules/`, `.venv/`, … that git ignores whole), each
  ticked but a folder with no build or lock file beside it (`noManifest`: a virtualenv made by hand, release
  artifacts), which starts unticked and says so, with its size (the last scan's when the plan ran out of time, "as the
  last scan measured it, 3h ago"), what makes it again and what stays linked from a package store; what stays and why;
  a worktree in use says why not now, one the plan ran out of time before (`timeout`) says to prune it again after
  these, and one not looked at whole (`incomplete`) that a prune afterwards finds the rest. A preview that fails has
  Retry. A worktree's checkbox ticks all its folders when some are unticked. Prune (`cleanup.prune`) deletes just the
  ticked folders, the host checking each right before; the dialog follows the run (`cleanup.pruneStatus`, every 500 ms)
  with freed of planned and each folder's state, and the Disk tile does when it is closed; both have Stop
  (`cleanup.pruneCancel`: the folder being deleted stops there and is set aside, the ones not started stay; "Stopped ·
  freed 1.2 GB of 4.0 GB"). The last run seen stays: the host keeps runs in memory, so after its tf-hostd restarted
  mid-prune it answers without one, and the dialog says "Stopped when forge restarted" with how far it got as last seen
  and the folder it was deleting then, never "Checking…" again; while the host is offline or its answers fail, the
  progress shows "as last seen" and is asked for again after 1 s, 2 s, … 15 s. What prunes set aside and didn't finish
  deleting (`leftovers`: renamed beside where they were, their old names free) is listed under the run and on the Disk
  tile ("A stopped prune left a folder partly deleted", Show), with Remove what is left (`cleanup.pruneLeftovers`,
  followed like a prune). A pruned row says "Pruned 1.3 GB just now · the next build or install makes target/ and
  node_modules/ again (cargo build, bun install)" (`prunedLine`: nothing makes them by itself, a resume runs no
  install), in two lines at most (phones give it the row's whole width), "12m ago" later; every age on the page reads
  "just now" in its first seconds, never a bare "now". The worktree, its branch, its uncommitted changes and `.env`
  always stay.
- **Low disk** (`diskLevel`): critical under 2 GiB free; low under 5 % of the disk, or under 10 GiB that is also
  under 15 % of it. The board notice (online hosts only) is about the lowest of the disks the host's agents use
  (`hostDisks`: the home folder's, hosts ≥ 0.10.3 also others) and links to the page, or for another disk than the
  home folder's to the disks on Hosts; hiding it lasts a day unless the level gets worse. The page's disk tile (the
  home folder's) uses the same tones. For what pruning frees on the home folder's disk the notice asks the host's
  report as it is (`peek`: no scan starts), only of hosts whose tf-hostd is 0.10.0 or later (`peeksReport`; the demo
  host always): older ones ignore `peek` and may start a scan.

## Demo (`src/core/demo/cleanup.ts`)

forge plays a 0.9.6 host. It lists its workspaces' worktrees, the parked agents' merged ones (gobump), and
seeded ones only git knows: stale, gone, locked (external SSD), closed with 3 changes, a detached HEAD with
unsaved commits, a merged docs fix, and automation worktrees: the nightly audit's run worktrees (merged, PR open,
2 uncommitted changes), the weekly triage's own worktree (in use, its pull request merged) and a run worktree from
before it had one, and a run worktree of the deleted "Lockfile refresh"; and what kanban (working in its own
worktree) left behind: one worktree of every state (4 changes and 2 commits not pushed, a detached HEAD with unsaved
commits, a locked one, a folder already gone), so its group's Delete all shows them all. Attribution is hostd's join: the host's
`automation.list` (runs, own worktrees) and the seeded ledger entries. It starts with the report of a
background pass 12 minutes ago (sizes and pull requests filled in, quiet `stats`), so the page is answered
at once ("Updated in the background · scanned 12m ago"); a short background pass runs every 30 minutes of
demo time and 90 s after a removal. Rescan, a report older than 30 minutes, or an ask without `latest` and
a report over a minute old runs the 1.8 s scan. `cleanup.remove` keeps hostd's checks, refuses a stale
`expect` (`worktree_changed`) and Forget of a folder that is there (`not_missing`; only try-yjs and kanban's spike
are gone); `cleanup.plan` names what git ignores by repository, and `cleanup.remove {discard}` stops the agents in a
worktree (`agent.stop`) and deletes it whatever its state, refusing what it was not confirmed on. The
omp storage check finds 23 blobs and 6 MB of WAL (compression unsupported, as on Linux) and an apply empties
what it was given. Its rows carry what a build or an install makes again (`target/`, `node_modules/`, `.next/`, … per
repository, part of `node_modules/` linked from a package store; marketing-site's tracked `build/` stays), so the
rows and the Disk tile offer Prune; the IAM audit's hand-made `.venv/` has no build or lock file beside it, so its row
doesn't count it and the preview lists it unticked. `cleanup.prunePlan` refuses a worktree an agent is in and the main
checkouts, and a prune takes a moment per folder, gives its bytes back to forge's disk and leaves the row "Pruned …
just now". Stop (`cleanup.pruneCancel`) sets the folder being deleted aside, partly deleted (`.teleflock-pruning.<name>.<hex>`),
and keeps the ones not started; `cleanup.pruneStatus` lists what is set aside until Remove what is left
(`cleanup.pruneLeftovers`) deletes the rest as a run; `cleanup.worktrees {peek}` answers the report as it is and starts
no scan. Knobs: `?demo&prune=restart` restarts forge's tf-hostd midway through the first prune (its link drops for 2.5 s
and comes back; the run is gone, the folder being deleted then is left set aside, the ones done stay pruned), and
`?demo&prune=fail` fails the first preview (a timeout), so Retry has something to do.
forge's disk has room (384 GB free), so the board shows no low-disk notice for it; `?demo&disk=low` runs it low
(8.8 GB free): the notice offers "Prune 5.9 GB…" for its 5 biggest idle worktrees. studio-pc's tf-hostd predates
the page and its disk is nearly full, so the board's low-disk notice (Clean up… alone) shows once it is online.
Reloading the page shows the last report at once with "Updating…" until the demo host (a new one after each
reload) answers from its own report.

## Labs

- `scripts/lab/cleanup` (`setup.sh`, `drive.ts`): background scans and their counters on a lab tf-hostd at a fast
  pace; `deleteall.sh` and `deleteall.ts`: a group's Delete all on worktrees in every state (architecture §3.17).
- `scripts/lab/prune` (`setup.sh`, then `scripts/lab/run prune -- bun scripts/lab/prune/drive.ts`; stop with
  `scripts/lab/stop prune --purge`): real herdr, the lab's tf-hostd and omp on a mock model, a repository with an
  idle worktree (a real `cargo build`, `node_modules/` partly hard-linked from a package store outside, a tracked
  `build/`, `.env`, a symlink out, a `.venv/` holding a git clone with an uncommitted change in `src/pkg`, a `venv/`
  holding a Mercurial checkout in `src/hgpkg`, uncommitted changes, one of them to the tracked
  `.teleflock-pruning.notes/todo.md`), one with a live omp agent and one whose `target/` a process holds a file open
  in. The driver plays this page's preview and Prune (`rebuild.ts`): only the allowlisted folders git ignores whole
  go, each freeing what the preview planned and what `du` counted; `.venv/` and `venv/` stay, the preview saying each
  holds a git or a Mercurial checkout, and one cloned into a folder after its preview stays whole at the prune;
  everything else, the branch and the uncommitted changes stay, the row counting every one of them; both busy
  worktrees are refused with why; the row says "Pruned … just now". On a slow worktree it presses Stop mid-folder
  (stopped at once, the folder set aside at what is left of it, left out of Delete all's count of changes while a
  folder only named like one is counted, Remove what is left), then kills the lab's tf-hostd mid-folder and starts it
  again (the folder listed from its ledger, `pruneAnswered` saying the prune stopped when the host restarted, Remove
  what is left). Last, Delete all of a worktree whose only change is under the tracked `.teleflock-pruning.notes/`:
  counted and confirmed, refused after one more change, deleted once confirmed again.
