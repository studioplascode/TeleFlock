# features/automations (owner: Automations)

omp agents per host that start by themselves: tf-hostd starts an omp agent with the automation's
prompt whenever one of its triggers fires (a schedule, a one-time run, a GitHub event, `tf-hostd fire`;
hosts before 0.10.0: a schedule alone) or on Run now, in a fresh worktree of a repository each run, in
the automation's own worktree (made when it is saved, reused by every run), or in a folder as is,
whether or not an app is connected. Route `#/automations[/:hostId]` (`{ name: "automations", hostId? }`);
sidebar icon button, phone More, palette view "Automations", `Ctrl 7`.

## Files

```ts
// AutomationsView.tsx — route screen (desktop + phone)
export function AutomationsView(props: { hostId?: string }): JSX.Element;
// AutomationCard.tsx — one automation: triggers (or schedule), next / last run, enable switch, Run now (with text), Edit, Delete
// AutomationEditor.tsx — create / edit (ResponsiveDialog: dialog on desktop, full-height sheet on phones)
// TriggersField.tsx — the editor's Triggers section: AddTrigger menu, one card per trigger (schedule, one time, GitHub event, API)
// ScheduleField.tsx — preset picker + inputs, live host preview
// RunsList.tsx — recent runs (all, or one automation)
// parts.tsx — SchedulerBanner, RunChip (status chip → agent session), OutdatedHost, mode / trigger icons
// useAutomations.ts — useAutomations(hostId) (list + polling + `outdated`), useSchedulePreview, useGhLogin, toDraft
// schedule.ts — presets ⇄ cron (schedule.test.ts)
// triggers.ts — trigger drafts ⇄ specs, what each GitHub event takes, checks before saving, plain-English readings (triggers.test.ts)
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
`automation.delete` (AutomationRef), `automation.run` (AutomationRunParams `{id, text?}` → AutomationRun),
`automation.preview` (SchedulePreviewParams → SchedulePreview), `gh.authStatus` (who `@me` is). Types in
`@/core/gen` (`crates/tf-proto/src/methods.rs`).

## Behaviour

- Host: the route's host, else the last one shown, else the first online host. Picking another
  host (chip, more than one host) replaces the route. An `unknown_method` answer means the host's
  tf-hostd predates automations: "Update TeleFlock on <host>" (it updates when an updated app
  reconnects). Offline hosts show a waiting state; the list loads once the host is online.
- The list refreshes after every mutation, every 30 s while the page is visible, when it becomes
  visible, and ~2.5 s after the soonest next run (so the new last run shows up). The last list shows at once when the
  page opens again and stays when the host can't be asked, with a note saying how old it is (`RefreshNote`). A host whose
  tf-hostd predates automations isn't polled; it is asked again when it reconnects.
- Scheduler banner from `AutomationList.scheduler`: the host's OS mechanism active (a systemd timer
  on Linux: runs without an app, survives reboots; a launchd agent on macOS or a Task Scheduler
  task on Windows: starts after you log in, so after a reboot schedules wait until then), systemd
  without persistence (its `note`, with a copyable `loginctl enable-linger <user>` when the note
  names it), a launchd or Task Scheduler failure (its `note`), or daemon-only (its `note`). Shows
  the host's time zone.
- Card: name, worktree / in-place chip, its triggers (hosts ≥ 0.10.0, `triggerLine`: a schedule's description and raw
  cron, "Once · <time>", "GitHub · PR ready for review · owner/name" with the trigger in one sentence and the host's
  last check of its repository on hover, "API"; none: "Run now only"; older hosts: the schedule's description,
  `describeCron` as `Automation` has none, and the raw cron), a GitHub watch's error (`Automation.watches`, its last
  successful check on hover), a warning per public repository where a GitHub trigger takes anyone's pull requests or
  issues (`openPublicRepos`: no `authors`, `GithubWatch.public`), folder, model; next run (relative, absolute on hover; "On events" when only GitHub or API
  triggers start it; "Paused" while disabled; "Done", with a Done badge in place of Paused, for a one-time automation
  whose run started and that turned itself off: `oneTimeDone`); last run chip (started / failed / skipped, error on hover) that opens
  the agent while it is still on the host. The switch saves the draft with `enabled` flipped (`toDraft`: everything it
  saved, triggers, roles and decide for me included; shows the requested state until the saved automation arrives).
  Run now → `automation.run`, toast with "Open agent"; on hosts with triggers its menu has "Run now with text…" (a
  small dialog, `automation.run {id, text}`: the text reaches the agent after the prompt, as data; it closes at once, the
  card's Run now spins, and a text the host didn't take is still there when it opens again). Delete asks first
  (agents and worktrees already started stay); the card then stays in its place, dimmed and "Deleting…", until it is gone.
- Editor: name; worktree vs in place (worktree = a fresh `automation/<slug>-<date>` branch forked
  from the remote's default branch per run); repository / folder (typed, or the FolderBrowser in
  repo mode for worktrees, folder mode otherwise, shown in place of the form; Esc goes back); prompt (required unless plan mode, as in hostd);
  schedule (hosts before 0.10.0) or triggers (below); model / thinking (host catalog) / plan; Agent options (model presets, `features/agentRoles`
  `ModelPresetsSection`, which set model, thinking, roles and chains in one pick; each run's agent's own model roles and fallback
  chains, `features/agentRoles`; hostd's role/chain errors show under them; its decide for me, `features/autoAnswer`,
  loaded from `Automation.autoAnswer` and saved as `AutomationDraft.autoAnswer` only when set and the host has
  decide for me: `automationDraft`); catch-up; enabled. Presets: every N minutes
  (N divides 60), every N hours at minute M (N divides 24), daily, weekdays, weekly on chosen days
  (all at HH:MM), custom cron; so runs stay N apart across the hour / midnight.
  An existing cron reads back into the preset that generates exactly it, else custom. The preview
  is the host's `automation.preview` (debounced 300 ms; the host's time zone): description and the
  next 5 runs in this device's time (plus host time when the zones differ), or the error.
  Save → `automation.save`; `invalid_params` messages (hostd's `store::validate`) show inline, under the field they are
  about (`errorField`), and a save that didn't go through scrolls its first message into view. Closed while it saves, the
  save goes on: a toast shows it, and one that fails offers to open the editor again. What is typed is a draft per host and
  automation (`useFormDraft`: the changed fields only, so a field left alone shows what another device saved) until it is
  saved: Esc, Cancel, the backdrop and a restart keep it, and the form then opens with "What you typed before" and Start
  over (`workspace/shared/KeptNote.tsx`).
- Triggers (hosts listing `AutomationList.triggerKinds`, tf-hostd ≥ 0.10.0; `TriggersField.tsx`, `triggers.ts`): a
  "Triggers" section in place of "Schedule", one card per trigger with a trash button and "+ Add trigger" offering the
  kinds the host lists (one API trigger at most); none: only Run now starts it. Schedule: the preset picker with its own
  host preview. One time: date and time in this device's zone (`onceAt`), the host's clock beside it when the zones
  differ, flagged once past; it runs once, then the automation turns itself off unless another trigger can still start
  it. GitHub event: repository (empty: the folder's GitHub repository, which hostd resolves at save; saved as
  `owner/name`), event (Pull request / Issue / Release), who can start it for pull requests and issues (`authors`:
  write access, which the host asks GitHub about per author, new triggers' default; write access, or contributor by
  association; anyone, strangers included; or picked as chips: write access and GitHub's associations, labelled as
  such: "Org member, any access", "Collaborator, any role"), the note under it saying what decides (`authorsBy`), with a warning while it takes
  anyone's (plainly once the host read the repository as public, as a condition before; releases take no filter),
  actions as toggle chips (none: any action), filters as rows of
  field, operator and value limited to what the event takes (`GITHUB_EVENTS`, `opsFor`: list fields read "include …",
  Yes / No fields "is"; "is one of" / "is not one of" take values as chips; "matches regex" says it matches the whole
  value), `@me` for author, reviewers and assignees (the account gh is signed in with on the host: its login from
  `gh.authStatus` when known, a warning when gh is signed in nowhere there), and the trigger in one sentence
  (`githubSummary`: "Pull requests by alice that ask you for review, when marked ready for review"). API: the copyable
  `fireCommand <id> --text "…"` (once the automation exists), that the text reaches the agent as data, and that more
  than 20 event runs an hour are skipped. Checked before saving (`triggersProblem`: crons, a one-time run's date and
  time, filter values and regular expressions, and that an enabled automation keeps a trigger that can still start it);
  hostd's messages about triggers (told by how they begin: `GitHub trigger:`, `The schedule`, …) show under the section.
  What the host offers (trigger kinds, worktree modes, fire command, time zone) is read when the editor opens, so a
  failed poll never turns an open editor into another one. Such hosts get `triggers` and `schedule` = the first
  schedule's cron ("" without one); older hosts keep the Schedule section and drafts with `schedule` alone. Catch up
  and Enabled say what they cover (GitHub events where it has them); the branch note names a GitHub event run's
  `automation/<slug>-pr123-<yyyymmdd-hhmm>`.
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
  history button selects it); status, trigger (Scheduled / Run now / Catch-up / One time / GitHub / API), age, what
  started an event run (`AutomationRun.event`: the pull request, issue or release, linking to it, or a text's first
  line), branch or folder, error, "Open agent" while the agent is live.

## Demo (`src/core/demo/automations.ts`)

forge seeds four automations ("Nightly dependency audit" `0 3 * * *` a fresh worktree per run, catch-up on; "Weekday
standup summary" `30 8 * * 1-5` in place; "Weekly flaky test triage" disabled, in its own worktree
`automation/weekly-flaky-test-triage` for the last 16 days, fresh worktrees before; "Review Mara's PRs", a GitHub
trigger on `demo/teleflock`: pull requests by `mara-lind` that ask `@me` for review, when marked ready for review) with
runs: started ones linking to the demo agents `deps` / `docs` (older ones to closed agents), a failed `git fetch`, a
skipped missed run and two GitHub runs (`#145`, `#151`, linking to their pull requests). Save / delete / preview
validate like hostd (`cron.ts`, modes and an older app's draft without a mode or without triggers included; trigger
checks and messages as `store::check_trigger` and `github::validate`; a GitHub trigger's repository as given, as
`owner/name`, `<host>/owner/name` or a URL, else the folder's GitHub remote, resolved at save: one that can't be fails a
save that leaves the automation on, a paused save keeps it as sent); saving in "Its own worktree" makes it through the
host's `worktree.create` (`automation/<slug>`, its workspace stays open in the demo). Run now (with a text: the event
and the prompt's block as hostd makes them) and due schedule and one-time triggers (checked on every `automation.*`
call; a skipped one-time run is tried again, and once it started or failed to launch the automation turns itself off)
really start an agent through the host's `worktree.create` / `agent.start` (in its own worktree: a new tab where a
workspace shows it, else opened again on its branch). Watches:
checked about once a minute while the automation is on; the demo's gh sees the demo's repositories only (others: "GitHub
shows no repository …", as hostd says it). No GitHub events arrive live. Scheduler: systemd, persistent, the browser's
time zone; `worktreeModes` all three, `triggerKinds` all four, `fireCommand` `/home/demo/.teleflock/bin/tf-hostd fire`.
studio-pc plays a host whose tf-hostd predates automations (`unknown_method`).
