# features/automations (owner: Automations)

Scheduled omp agents per host: at every cron tick tf-hostd starts an omp agent with the
automation's prompt, in a fresh worktree of a repository each run, in the automation's own worktree
(made when it is saved, reused by every run), or in a folder as is, whether or not an app is
connected. Route `#/automations[/:hostId]` (`{ name: "automations", hostId? }`); sidebar
item, phone More, palette view "Automations", `Ctrl 7`.

## Files

```ts
// AutomationsView.tsx — route screen (desktop + phone)
export function AutomationsView(props: { hostId?: string }): JSX.Element;
// AutomationCard.tsx — one automation: description, next / last run, enable switch, Run now, Edit, Delete
// AutomationEditor.tsx — create / edit (ResponsiveDialog: dialog on desktop, full-height sheet on phones)
// ScheduleField.tsx — preset picker + inputs, live host preview
// RunsList.tsx — recent runs (all, or one automation)
// parts.tsx — SchedulerBanner, RunChip (status chip → agent session), OutdatedHost
// useAutomations.ts — useAutomations(hostId) (list + polling + `outdated`), useSchedulePreview, toDraft
// schedule.ts — presets ⇄ cron (schedule.test.ts)
// format.ts — formatWhen / hostWhen / formatIn, run status + trigger labels
// store.ts — useAutomationsPrefs: last host (zustand persist, localStorage "tf.automations")

// src/core/cron.ts — 5-field cron (cron.test.ts)
export function parseCron(expr: string): CronSpec;            // throws CronError; macros @hourly @daily @midnight @weekly @monthly @yearly @annually
export function cronError(expr: string): string | null;
export function nextRuns(expr: string | CronSpec, from: number, count: number): number[]; // local zone, strictly after `from`
export function describeSpec(spec: CronSpec): string;          // hostd's phrasing: "At 09:00, Monday through Friday"
export function describeCron(expr: string): string | null;
```

## Host methods

`automation.list` (Empty → AutomationList), `automation.save` (AutomationDraft → Automation),
`automation.delete` (AutomationRef), `automation.run` (AutomationRef → AutomationRun),
`automation.preview` (SchedulePreviewParams → SchedulePreview). Types in `@/core/gen`
(`crates/tf-proto/src/methods.rs`).

## Behaviour

- Host: the route's host, else the last one shown, else the first online host. Picking another
  host (chip, more than one host) replaces the route. An `unknown_method` answer means the host's
  tf-hostd predates automations: "Update TeleFlock on <host>" (it updates when an updated app
  reconnects). Offline hosts show a waiting state; the list loads once the host is online.
- The list refreshes after every mutation, every 30 s while the page is visible, when it becomes
  visible, and ~2.5 s after the soonest next run (so the new last run shows up). A host whose
  tf-hostd predates automations isn't polled; it is asked again when it reconnects.
- Scheduler banner from `AutomationList.scheduler`: the host's OS mechanism active (a systemd timer
  on Linux: runs without an app, survives reboots; a launchd agent on macOS or a Task Scheduler
  task on Windows: starts after you log in, so after a reboot schedules wait until then), systemd
  without persistence (its `note`, with a copyable `loginctl enable-linger <user>` when the note
  names it), a launchd or Task Scheduler failure (its `note`), or daemon-only (its `note`). Shows
  the host's time zone.
- Card: name, worktree / in-place chip, description (`describeCron`, `Automation` has none) and the
  raw cron, folder, model; next run (relative, absolute on hover; "Paused" while disabled); last
  run chip (started / failed / skipped, error on hover) that opens the agent while it is still on
  the host. The switch saves the draft with `enabled` flipped (`toDraft`: everything it saved, roles and decide for me included; shows the requested state until the
  saved automation arrives). Run now → `automation.run`, toast with "Open agent". Delete asks first
  (agents and worktrees already started stay).
- Editor: name; worktree vs in place (worktree = a fresh `automation/<slug>-<date>` branch forked
  from the remote's default branch per run); repository / folder (typed, or the FolderBrowser in
  repo mode for worktrees, folder mode otherwise, shown in place of the form; Esc goes back); prompt (required unless plan mode, as in hostd);
  schedule; model / thinking (host catalog) / plan; Agent options (model presets, `features/agentRoles`
  `ModelPresetsSection`, which set model, thinking, roles and chains in one pick; each run's agent's own model roles and fallback
  chains, `features/agentRoles`; hostd's role/chain errors show under them; its decide for me, `features/autoAnswer`,
  loaded from `Automation.autoAnswer` and saved as `AutomationDraft.autoAnswer` only when set and the host has
  decide for me: `automationDraft`); catch-up; enabled. Presets: every N minutes
  (N divides 60), every N hours at minute M (N divides 24), daily, weekdays, weekly on chosen days
  (all at HH:MM), custom cron; so runs stay N apart across the hour / midnight.
  An existing cron reads back into the preset that generates exactly it, else custom. The preview
  is the host's `automation.preview` (debounced 300 ms; the host's time zone): description and the
  next 5 runs in this device's time (plus host time when the zones differ), or the error.
  Save → `automation.save`; `invalid_params` messages (hostd's `store::validate`) show inline, under the field they are about.
- Where it runs (`AutomationWorktreeMode`, `format.ts` `MODES` / `modeOf`): three cards with a one-line explanation
  each: "New worktree each run" (`perRun`), "Its own worktree" (`dedicated`), "In place" (`inPlace`). Below them
  what the pick does: each run's `automation/<slug>-<yyyymmdd-hhmm>` branch; its own worktree's branch and path
  (or that Save makes it on `automation/<slug>`, or a new one when the folder moved to another repository); and,
  switching away, that its own worktree stays (Cleanup lists it) and switching back uses it again. Save sends
  `worktreeMode` only to hosts that list it in `AutomationList.worktreeModes` (tf-hostd ≥ 0.9.7); on older hosts
  "Its own worktree" is disabled with "Update TeleFlock on <host> …" and drafts carry `worktree` alone. A save
  that leaves the automation on with no own worktree for its mode, folder and repository yet (new, switched to this
  mode, moved) makes it first: a failure shows in the editor and nothing is saved. A paused save, or one that keeps
  them (Pause, Resume, edits), leaves it to the next run, which records a failed run when it can't make it; the note
  says which ("Saving makes it" / "Its next run (Run now, or turning it on) makes it"). The card's chip says
  the mode (Fresh worktree / Own worktree / In place) and an own worktree's branch · path; Delete says that its
  worktrees, its own included, stay. The runs list says where each run ran: "new worktree <branch>", "own
  worktree <branch>" or "in <folder>" (`runPlace`; hosts before 0.9.7: a branch means a fresh worktree).
- Runs: newest first (≤ 100 from the host), filter by automation (a card's "Last run" / phone
  history button selects it); status, trigger (Scheduled / Run now / Catch-up), age, branch or
  folder, error, "Open agent" while the agent is live.

## Demo (`src/core/demo/automations.ts`)

forge seeds three automations, one per mode ("Nightly dependency audit" `0 3 * * *` a fresh worktree per run,
catch-up on; "Weekday standup summary" `30 8 * * 1-5` in place; "Weekly flaky test triage" disabled, in its own
worktree `automation/weekly-flaky-test-triage` for the last 16 days, fresh worktrees before) with runs: started ones
linking to the demo agents `deps` / `docs` (older ones to closed agents), a failed `git fetch` and a skipped missed
run. Save / delete / preview validate like hostd (`cron.ts`, modes and an older app's draft without a mode
included); saving in "Its own worktree" makes it through the host's `worktree.create` (`automation/<slug>`, its
workspace stays open in the demo). Run now and due schedules (checked on every `automation.*` call) really start an
agent through the host's `worktree.create` / `agent.start` (in its own worktree: a new tab where a workspace shows it,
else opened again on its branch). Scheduler: systemd, persistent, the browser's time zone; `worktreeModes` all three.
studio-pc plays a host whose tf-hostd predates automations (`unknown_method`).
