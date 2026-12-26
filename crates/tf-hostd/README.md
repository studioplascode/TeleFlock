# tf-hostd

Host daemon (architecture §3). Owners: HostdCore (everything not listed below), HostdOps
(`src/ops/{fs,git,gh,workspace,worktree,host,term}.rs`), BridgeExt (`src/bridge.rs`).

## CLI
```
tf-hostd daemon [--relay-port P]                             # exit 3 when another daemon holds the lock
tf-hostd attach [--session S] [--replace] [--relay-port P]   # stdio <-> hostd.sock, starts the daemon if needed
tf-hostd stop [--force]
tf-hostd fire <automation id|name> [--text T | --text-file PATH|-] [--json]   # exit 0 started, 1 not, 2 usage
tf-hostd --version                                           # "tf-hostd 0.1.0 proto 1"
```
- `TF_HOSTD_HOME` overrides `~/.teleflock` (lab: `/tmp/tf-lab-core-home`). Layout in `src/paths.rs`.
- `attach` starts the daemon detached (`setsid`, stdio null; Windows `DETACHED_PROCESS`) and waits ≤ 10 s
  for the socket. stdout carries protocol lines only; diagnostics go to stderr as `tf-hostd: …`.
  On Linux with systemd the daemon runs in its own transient scope (`teleflock-hostd-<pid>-<ms>.scope`,
  `tf_herdr::durable`; root, or a lingering user), so tearing down the attaching login session spares it;
  if `systemd-run` cannot create the unit, `attach` starts the daemon plainly. `attach` raises itself
  first where it may (`priority::raise_attach`: nice −10 as root, above-normal class on Windows); the
  daemon inherits that until its own check takes over.
- Several devices share one daemon, and their apps update at different times, so a host only moves
  forward (`tf_proto::version::cmp_lines`: semver, then protocol):
  - `attach --replace` (the app just installed its build) stops a running daemon whose binary identity
    (path, size, mtime) differs from its own when that daemon is older; never when it is newer; and for
    the same version only when no client is connected (`replace_policy`). A kept daemon is attached to.
  - While clients are connected, the daemon refuses `stop` from an older build, and from builds that
    predate this rule (they send no version; `daemon::stop_policy`). The refused `attach` connects to
    the running daemon instead. An idle daemon always stops; `tf-hostd stop --force` always stops it.
- One daemon serves every herdr session: the client's `hello.herdrSession` picks the session context.
- Internal control lines on the socket: `{"ctl":"info"|"stop","version":"<--version line>","force":bool}`
  (used by `stop` / `--replace`). `info` reports `version`, `exe`, `pid` and `clients` (connected now);
  a refused `stop` answers `"ok":false,"refused":"<why>"`. `{"ctl":"fire","version":…,"automation":"<id or
  name>","text":…}` (`tf-hostd fire`, hosts ≥ 0.10.0; it starts the daemon like `ensure` when none runs and
  waits ≤ 10 min) runs an automation that is on and has an API trigger, with trigger `api`, and answers
  once the run is recorded (after a launch of the automation in flight):
  `{"ok":true,"run":<AutomationRun>,"name":<automation>,"agent":<agent name>}`, or
  `{"ok":false,"error":"<why>"}` when it was refused (none or several automations by that name, off, no API
  trigger, text over 128 KiB).
- Logs: `<home>/hostd.log` (rolled to `.log.1` at 8 MiB; level via `TF_HOSTD_LOG`).

## Dispatcher contract (`src/ops/mod.rs`)
One `Ctx` per attached herdr session, shared by its clients (`Arc<Ctx>`).
```rust
pub struct Ctx {
    pub herdr_session: String,
    pub herdr: Arc<tf_herdr::HerdrClient>,
    pub state: crate::state::StateHandle,
    pub omp: crate::omp::OmpHandle,             // shared across herdr sessions
    pub bridge: crate::bridge::BridgeHandle,     // shared across herdr sessions (BridgeExt)
    pub terms: crate::ops::term::TermRegistry,   // HostdOps
    pub paths: crate::paths::Paths,
    pub relay_port: u16,
    pub sessions: crate::state::subs::SessionSubs, // session.open bookkeeping
    pub tools: crate::ops::tools::Tools,         // shared across herdr sessions: omp/herdr updater
    pub auto_answer: crate::autoanswer::AutoAnswers, // decide for me of this session (§3.23)
    pub chats: crate::chats::ChatRoot,           // <home>/chats, resolved once (chat tasks, §3.31)
    pub cancel: CancellationToken,               // cancelled on shutdown
}
fn arc(&self) -> Arc<Ctx>                         // for spawned tasks
fn daemon(&self) -> Option<Arc<Daemon>>           // the other sessions' contexts, state.json (chat.*)
// every family:
pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<serde_json::Value, ApiError>
```
Helpers: `ops::to_value(v)`, `ops::herdr_err(HerdrError) -> ApiError`. `state.get` re-sends a snapshot.

### `ClientHandle` (`src/clients.rs`, `Clone`)
```rust
fn id(&self) -> &str
fn info(&self) -> &ClientInfo
fn send(&self, msg: ServerMsg) -> bool       // non-blocking; bounded queue; pulses dropped above 32 pending;
                                             // a client with 8192 pending lines is disconnected (it resyncs)
fn is_closed(&self) -> bool
async fn closed(&self)
```
`ClientMsg::TermIn` → `ops::term::input(ctx, client, &term_id, &data).await`;
disconnect → `ops::term::client_gone(ctx, client_id).await`.

### `StateHandle` (`src/state/mod.rs`, `Clone`, sync)
```rust
fn snapshot(&self) -> HostState
fn agent(&self, agent_id: &str) -> Option<Agent>
fn agent_by_pane(&self, pane_id: &str) -> Option<Agent>
fn omp_session_of(&self, agent_id: &str) -> Option<String>
fn activity_page(&self, before: Option<Millis>, limit: usize, agent_id: Option<&str>) -> (Vec<ActivityEvent>, bool)
fn record_activity(&self, agent_id: &str, kind: ActivityKind, title: String, detail: Option<String>)
fn refresh(&self)                            // re-pull the herdr snapshot soon (after workspace/tab ops)
fn refresh_repo(&self, cwd: &str)            // re-read git info for a folder (after commits)
fn set_info(&self, info: HostInfo)            // keeps `info.tools` (owned by set_tools) and `info.priority`
fn set_tools(&self, tools: Option<ToolUpdates>)
fn set_priority(&self, p: Option<PriorityStatus>) // what runs above the agents (crate::priority)
fn set_auto_answer(&self, aa: AutoAnswers)    // once per context: rebuilds call `aa.observe(agent, now, apps)`
fn decisions_changed(&self)                   // publishes decide for me's unreviewed review items (HostInfo.decisions)
fn set_chats(&self, root: ChatRoot)           // once per context: chat agents/workspaces marked, HostInfo.chats
fn usage_today(&self) -> UsageTotals
fn health(&self) -> Option<HostHealth>       // the latest health tick's sample, per-agent loads included (`host.health` answers with it)
fn work_folders(&self) -> Vec<String>        // where the board's agents and workspaces work (`ops::health`: which disks matter)
```
### `OmpHandle` (`src/omp.rs`, `Clone`)
`relay_listening()`, `relay_port()`, `session(sid)`, `repoll()`, `usage_today()`.

### Launch recipe (`src/ops/agent.rs`, §3.7)
```rust
pub enum LaunchPane { Target(StartTarget), New(String), ChatTab { cwd: PathBuf, name: String } } // From<StartTarget>; New = a root pane hostd just created; ChatTab = a tab of the chats workspace
pub enum SessionArg<'a> { Resume(&'a str) }                 // --resume=<file> (never --restore: crate::restart decides what goes on)
pub async fn start_agent(ctx: &Ctx, target: impl Into<LaunchPane>, spec: &AgentSpec, session: Option<SessionArg<'_>>) -> Result<Started, ApiError>
```
Passes `--config <home>/omp-overlay.yml` / `-e <home>/ext/teleflock-bridge.ts` only when the app deployed them.
`spec.roleModels` / `spec.fallbackChains` (validated first) become the agent's own overlay
`<home>/agent-config/<id>.yml`, passed as a second `--config` right after it; with `roleModels.default`
the agent gets neither `--model` nor `--thinking` (`omp_args`).
A busy shell (herdr `agent_pane_busy`) is waited for 45 s in a pane hostd made (`New`, `Workspace`, `Cwd`, `ChatTab`) and 2 s in
a pane the client picked (`StartTarget::Pane`), then fails as a retryable `busy`; the agent gets 90 s to become
interactive and the first prompt/plan mode 90 s for the collab link.
`StartTarget::Chat` is named first (`chats::chat_name`), gets a new folder `<home>/chats/<name>-<id>/` and becomes a
`ChatTab`, as does a `Cwd` target in a chat folder (`chat_launch`): a new tab of the session's workspace labelled
`Chats` (found through herdr's `workspace.list` + `pane.list` under one lock, else created) with
`GIT_CEILING_DIRECTORIES=<home>/chats`. A chat launch that fails closes the pane it made and removes the folder it made
while nothing is in it (`undo_chat_launch`).

## Behavior summary
- **Board** (`state/`): herdr snapshot + coalesced events (re-snapshot debounced on structure changes),
  replicas, bridge, git (per worktree; on turn ends, cwd changes and connects, 5 min while clients are
  connected) → `HostState`; patches ≤ 10 Hz, one rev per message; pulses per 100 ms. Columns, needs and
  notifications per §3.5; archive/turns/activity/usage in `state.json` (compact; usage and scan positions alone ≤ 1/min).
  The main agent's own progress estimate (bridge ≥ 2.6.0 `state.progress`, asked because hostd's `welcome`
  says `caps.progress`) is `OmpInfo.progress` while the board's turn runs (herdr working, or the replica's
  turn), gone with the turn or the bridge.
- **Host metrics** (`ops/health.rs`, `HostHealth`): every health tick samples CPU, load, memory, swap, the
  disks the agents use, disk wait (PSI), traffic over the default route and the CPU's temperature from
  `/proc` and `/sys` (macOS and Windows: `sysinfo`, without the last three). The folders the board's agents
  and workspaces are in say which disks matter, looked up once a minute.
- **Agent loads** (`state/loads.rs`, `HostHealth.agents`, hosts ≥ 0.9.5): every health tick (5 s, while
  clients are connected; a connect takes a fresh baseline) samples the process table once and gives each
  board agent with a running process its tree's CPU (on the host's scale: 100 % = every core), resident
  memory and process count, busiest first. The tree starts at the agent's omp (`OmpInfo.pid`) when that runs
  in its pane, else at the pane's shell; parent links find what omp's tools start in sessions of their own,
  and a process counts for the nearest agent above it. CPU deltas are keyed by (pid, start time); a process
  born since the last sample counts its whole life; on Linux reaped children's time (`cutime`/`cstime`) counts
  minus what earlier samples saw of them, so short commands are not lost and an exit adds no spike. Linux
  reads `/proc/stat` and one `/proc/<pid>/stat` per process; macOS and Windows refresh `sysinfo`'s processes
  with CPU time and memory only.
- **omp** (`omp.rs`): relay on `127.0.0.1:<relay-port>`, registry poll every 1.5 s, one guest + replica per
  room on our relay (rooms on other relays are `notShared`), session events coalesced to one flush / 50 ms
  (`meta` ≤ 2/s per session, the tree only when it changed for apps ≥ 0.5.1)
  and ordered with the `session.open` snapshot. Agents map by herdr `agent_session` id, cross-checked by pid.
  Session files are read whole one at a time (`load_turns.rs`: one somebody waits for first, then the smallest).
- **Controls** (`ops/agent.rs`): collab → bridge → injection (`inject.rs`, §3.6: idle, composer visible,
  no draft, catalog-only canonical commands, re-read + one extra `enter`).
- **The agent's own omp settings** (`agentcfg.rs`, `ops/roles.rs`, §3.7): `agentcfg::Store` keeps
  `<home>/agent-config/agents.json` (herdr session → agent id → overlay file + role/chain maps) and renders
  the per-agent overlays from it (`prepare` before launch, `bind` after, `discard` on failure, `set`/`restore`
  for `agent.setRoleModels`, `forget` on resume, `sweep` from the prune pass for agents gone from the board).
  `agent.getRoleModels` / `agent.setRoleModels` go to the bridge (`caps.roleModels`), else `unsupported`.
- **Chat tasks** (`chats.rs`, `ops/chat.rs`, §3.31): `ChatRoot` matches paths against `<home>/chats` as given and as
  resolved once (no I/O per match); the store marks agents in a chat folder `chat` without repo/branch and skips
  git for those folders. One chats folder serves every herdr session, a board only one: `chat.list` lists the
  folders (bounded walk, never through symlinks) with the agent using each, but not the chats of another herdr
  session (its board, or its Done and ended cards in `state.json`); `chat.delete` closes a live agent's pane
  (`parked::close_pane`), forgets the agent everywhere (ledger, tickets, own settings, policy, card →
  `HostInfo.pruned`; never omp's session file) and removes the folder only while nothing but omp's `.omp/` is in
  it and no card of any herdr session uses it (`chats::remove_if_unused`: direct, non-symlinked children of the root).
- **Flock Wrapped** (`ops/wrapped/`, §3.19): `host.wrapped {since, until?, hourOffset?, refresh?}` reads the
  week's agents, work, busy stretches, model speeds and subagents from `ops::usage::usage_report`, counts the
  automation runs, and (`code.rs`) gathers commits (`git log --all --no-merges`, your `user.email`, not
  GitHub's merge commits, no lock files) and merged pull requests (`gh pr list --author @me`) in the
  repositories the agents worked in, in the background: single-flight per window, reused 5 min, a request
  waits ≤ 6 s and otherwise answers `pending`.
- **Notifications that find you** (`notify/`, §3.21): `Notifier` (daemon-wide, `ctx.notify`) keeps every app
  past its hello with its `presence`; the state store's `notify` hands notifications to `Notifier::post`,
  which marks them `alert` for the device in use (else the phones; never one whose own settings say no),
  holds an agent's error back from phones and push channels until the agent stands still, arms escalation
  for what waits for the user and nobody saw (`notifyAlert`; push channels set to `unseen`), retracts reads on the other
  apps (`notifyDone`) and pushes to the channels in `<home>/notify.json` (ntfy, Pushover, webhook;
  `curl -q -K -`, secrets on stdin; burst 5, then one per 20 s, the rest as one summary; a failed one again after 5 s,
  30 s and 2 min). `client_attached` tells an app what it may have missed (`notify {missed}`); its first presence alerts
  for what waited for a device (`alert_late`: no app had alerted for it, or its escalation found no phone); `ledger.rs`
  keeps the notifications of 24 h in `<home>/notifications.json`, and `resume` goes on with them once a session's board
  is up. With a channel on,
  `notify::start` (daemon start) opens the known sessions so pushes go out before any app connects.
  `notify.config|setPolicy|saveChannel|removeChannel|test`; `presence(session)` / `any_app_connected`.
- **Decide for me** (`autoanswer/`, §3.23): `core.rs` is the pure state machine (policies: host default +
  own per agent; one countdown per agent with an answerable `ask` that has a ★ recommended option; clock
  stops while an app is connected under `onlyWhenNoApp` and for 60 s after the context starts; cancel,
  postpone, sweep, review items: `Decided`, 30 days / newest 200); `store.rs` keeps `<home>/auto-answer.json`;
  `mod.rs` holds `AutoAnswers` (per session, `ctx.auto_answer`), the worker that answers at the deadline through
  the session's data path (as `agent.answer`), records activity `answered` "Auto-answered ★ …", a review item
  (`HostInfo.decisions` until `host.autoAnswerReview` marks it reviewed for every device and retracts its
  notification everywhere, `Notifier::read_everywhere`) and notifies, the five methods and the daemon-start hook
  that opens sessions with something to watch. Lock order: state store, then decide for me.
- **Auto-resume tickets** (`recovery.rs`, §3.22): daemon-wide `recovery::get()`; tickets per herdr session and
  root omp session in `<home>/autoresume.json` with the host setting (`enabled`, `subscribe()`), kinds
  `usageLimit` / `rateLimit` / `restart`. `open` / `close` / `ticket` for detection; `attach` puts
  `Agent.autoResume` on cards (parked too) in the board rebuild; the worker runs due tickets through the
  kind's executor (`rescheduled` = too early, not counted; `gone` = the agent's omp went away: Resume by
  hand), retries retryable failures 3× and closes tickets whose agent works again, was marked done, moved
  to another host or has no card for 10 min. `agent.autoResumeNow|Cancel`, `host.autoResume|Set`.
- **Limit stops** (`limit_resume.rs`, §3.22): bridge `turn_error` (usage / rate limit, after omp gave up)
  → the root session's ticket; `resumeAt` from omp's usage report over every account of the provider
  (`ops::limits::limits_for`, no `Ctx`): another account has room → 1 min, else the earliest reset + 2 min,
  else the provider's retry-after + 30 s, else 15 → 30 → 60 min; a rate limit on an account out of usage is
  a usage limit; an overloaded / failing provider (HTTP 529, 503, 5xx) gets kind `overloaded` /
  `providerError` and plain backoff. Reconcile after a restart (`failedTails`, `reconcilable`): only stops
  ≤ 12 h old, a subagent's only while its parent and the root still wait for it (`went_on` reads their
  transcripts; fixtures in `src/testdata/resume/`). `setAutoResume` pushed to every 2.1.0 bridge,
  `intervened` (prompt, Stop, model, new session, Mark done close the ticket), `agent.retry` (`retry` / `f5`:
  bridge 2.1.0 `retry`, else TUI `/retry`, else `/retry` injected while idle).
- **Subscription limits** (`ops/limits.rs`, §3.4): `host.limits` = `omp usage --json` (5 min) + omp's cached
  report rows (`agent.db` `usage_cache:report:…`, read-only, on every answer: omp refreshes them from response
  headers about once a minute while it works); `limits::start` (daemon start) reads those rows every 60 s while
  an omp session on this host runs a turn, so the client's 5-minute pace has a reading a minute with no app
  connected. Each window's last hour of readings is sent whole.
- **Refusal fallback** (`refusal.rs`, §3.22): `refusal::get()` holds the host's rules in
  `<home>/refusalfallback.json` (`host.refusalFallback|Set`, 0600, atomic, a damaged file fails closed with a
  notice and a `.bad-<ms>` copy), `Refusals::pick` (category, refused model, never the same model; the loop guard:
  one fallback per session, agent and `promptAt`). `refusal::start` reacts to the `turn_error`s that carry a
  `refusal` from bridges with `caps.refusals` (2.3.0 in an omp that can go on; omp reports it only once it settled
  the turn; other sessions' refusals are `state`'s alone), brings up the contexts
  of the herdr sessions the host knows so it works with no app connected, and calls `retryRefused` (switch model,
  transcript notice, go on without a prompt; a subagent is asked again twice while its status lags). It posts the
  one Activity entry and notification (`state::on_signals` leaves the refusal signal's to it for such bridges);
  `after: back` returns the main agent to its model once the continued turn ended and the board shows it idle.
  `agent.refusalRetry` is the one-off "Retry with <model>" (`unsupported` + hint without `refusals`). Tests
  `cargo test -p tf-hostd refusal`; lab `scripts/lab/refusal/`.
- **Bring agents back** (`restart/`, §3.25): a per-session worker (`start_session`) keeps the agent ledger
  (`ledger.rs`, `<home>/ledger.json`: every live omp agent with its card record, pane, process and command
  line, own settings and policy copies, what it was doing, boot and herdr server). An entry whose omp is
  gone without anyone closing it (herdr down per `herdr_health`, another boot or herdr server, omp gone from
  a pane that is still there, a pane that died) becomes an ended card (`Parked.ended`, Review) with a plan
  (`decide.rs` over `detect.rs`'s facts: what omp's restore would repeat, the calls that never returned, a
  reply cut off by a signal, subagents cut off mid-turn or in a reply); herdr going down makes the cards at
  once (`restart::herdr_down`, called by `herdr_health` right before `herdr_gone`; plans follow), and a
  `restart` ticket per ended card opens while herdr runs. `continue_session` (the executor) relaunches with
  `--resume` under its name (`ops::agent::resume_parked`; its restored pane when that is a shell), never
  while an omp runs the session (`herdr::omp_running` and the ledger's recorded process,
  `restart::still_running`, checked by `resume_parked` too), waits for a built board, replaces a limit
  ticket on an ended card with its restart, takes over an omp someone else started
  (`launch::restart_in_place`, rechecking the pid's command line before SIGTERM, when it lacks TeleFlock's launch), starts an agent ended in its first turn
  (no session file yet) as a new session with its prompts (`start_fresh`), and once it is live on its
  bridge goes on by the plan: selective `restore` (`caps.restoreSelect`) of what only reads and of
  subagents' cut-off replies, `retry` of a cut-off reply, one note otherwise (at most once; the plan is put
  back only when the error proves omp never got the call). An agent that ended more than three times in 10
  minutes, an omp stopped with SIGTERM/SIGINT, and a pane lost while hostd was not watching wait for
  Continue (`Entry.hold`, `Entry.ends`). An ended card whose omp never saved its session (its first turn was
  cut off) is never started again by itself: its ticket is manual (`restart_hold`), the ledger keeps its
  prompts and images (`restart/images.rs`, `<home>/ledger-images/`), and Continue or a prompt on the card
  (`session.open` shows the ledger's prompts) goes through `start_fresh`: a new agent by the normal
  `start_agent` with the kept prompt and images, guarded by `Entry.launching` against a second start (`busy`
  "It is starting again as <name>"). The old card and entry stay until the new agent's session file exists
  (`Worker::launched`), so a hostd that dies in between leaves the card, never a resend. The card is never
  pruned for lack of a file.
  `launch::after_timeout` renames an agent herdr's start timed out on. `herdr.rs` reports `--resume` with
  TeleFlock's flags to herdr (`pane.report_agent_session` `resume_argv`, herdr ≥ 0.9.4) and rebinds the
  agent's own settings to a restored pane. `restart::start` opens the ledger's herdr sessions at daemon
  start; the boot service (`automations/boot.rs`: a systemd timer on Linux, a launchd agent on macOS,
  a Task Scheduler task on Windows, the last two after login) stays while the ledger has agents and the
  host setting "Bring agents back after a reboot" is on (default; `autoresume.json` `bringBack`; real
  home only, else `TF_HOSTD_KEEPALIVE=1`, which only the Linux timer honors; `host.autoResume` reports
  `bootService` with its `kind`: systemd with root or lingering, launchd, Task Scheduler).
  Stores are fsynced (`paths::write_atomic`) and an unreadable `state.json` or `ledger.json` is set aside
  as `.bad-<ms>`, never overwritten; an unreadable `autoresume.json` is copied to `.bad-<ms>` and replaced
  at once, atomically (the primary is never moved away), by the fail-closed settings (auto-resume and
  bring-back off, `AutoResumeConfig.notice` says why), so every later start stays closed.
- **herdr's server lifecycle** (`herdr_health/`, §3.29): a worker per herdr session context probes the
  server every 1.5 s (peer pid + start time = one instance; `epoch` bumps per new instance), drops the
  dead herdr view at once when it is gone (`StateHandle::herdr_gone`), starts it again (2 s, 5 s, 15 s, then
  60 s; per-host `autoRestart`), and loads a newer installed herdr once the session was idle for
  `idleMinutes` (live handoff, else stop + start; `idle.rs` lists what blocks). Servers TeleFlock starts read
  `<home>/herdr-config.toml` (`HERDR_CONFIG_PATH`: the user's config with `resume_agents_on_restore = false`).
  `subscribe` / `current` for agent recovery, `down_error` for requests, `HostInfo.herdrHealth` for apps.
- **Keeping the host responsive** (`priority/`, §3.35): at daemon start and every 5 min tf-hostd runs
  TeleFlock, the SSH server and Tailscale above the agents' work and publishes `HostInfo.priority`
  `{raised, note?, checkedAt}` (every session context follows it, `priority::follow`). Linux with systemd
  and cgroup v2 CPU control: `CPUWeight`/`IOWeight` 1000 (`systemctl set-property --runtime`, never
  lowering a higher one) on its own `teleflock-hostd-*.scope`, the sshd listener's unit and
  `tailscaled.service` (system units as root; a user only its own manager's scope). Elsewhere nice −10
  on every thread (+ the autogroup where tasks sit in the root CPU group), macOS as root; Windows the
  above-normal class (sshd/tailscaled only elevated). Agents' work never rides on it: herdr servers
  (`tf_herdr::durable::drop_raised_nice`) and forwarded commands drop a raised nice in their own session;
  forwarded commands start held (`priority/work.rs`: a `/bin/sh` trampoline reads its release on fd 3)
  and are moved into their own `teleflock-forward-*.scope` (`busctl … StartTransientUnit` with their pid,
  then seen in `/proc/<pid>/cgroup`) while tf-hostd's unit is raised; a failed move still runs them, once
  (and triggers a re-check), tf-hostd dying first makes them exit 125 unrun. tf-hostd raises its own unit
  only after a probe made that same move (hourly while it works, at once after a failed move) and not
  while a herdr server shares its cgroup (then nice, and the weights it raised go back). Only the real
  home touches sshd/tailscaled; `TF_HOSTD_PRIORITY_SERVICES=ssh=<unit>,tailscale=<unit>` names stand-in
  units (labs), `none` touches neither. `tf-forward` relays run inside panes: agent work, not raised.
  **herdr and omp** (`priority/agents.rs`): a herdr server's `teleflock-herdr-*.scope` also holds all its
  agents run, so one sweep a second moves everything but the server and the omp main processes into
  `teleflock-work-*.scope` (`StartTransientUnit` around the first process, `cgroup.procs` for the others) and
  raises the scope only once nothing is left to move; the weights go back when a move fails and when the
  daemon stops (`Worker::stopped`). `priority::follow` registers a session (`agents::serve`); the server is
  `HerdrHealth.pid`, omp `StateHandle::omp_pids` and `BridgeHandle::tui_pids`. Real home only, or
  `TF_HOSTD_PRIORITY_AGENTS=1` (labs; `0` switches it off).
  **Memory** (`priority/memory.rs`): with the weights, `MemoryLow` on tf-hostd's unit, on the scope herdr and
  omp stay in and on the slices above (the value before is noted on the cgroup, `user.teleflock.memory_low`);
  none where a container's own root has no floor. tf-hostd's own pages are locked in RAM (`mlockall`, on
  fault) while it holds at most 1 GiB or an eighth of the memory, and never under a `RLIMIT_MEMLOCK`.

## Forwarding (`src/forward/`, architecture §3.30)
- `Forwarder` (`Daemon::forward`, `Clone`): `offer(client, offers)` (`fwdOffer`; newest offer per name wins), `fwd(client, sid, ev)` (`fwd` events: even sids are streams this host opened, odd ones streams an app opened here), `client_gone(id)` (its offers go, its streams end, what ran for it is killed). `clients.rs` negotiates the `forward` feature and routes the messages only for clients that speak it.
- `tf-hostd forward …` (`forward/cli.rs`) is what `<home>/bin/tf-forward` and `<home>/forward/bin/tf-forward` run (written at daemon start, `forward/shims.rs`, with the tool shims): `tf-forward <name> [-t|-T] [--cwd DIR] [--] [command…]`, `tf-forward --list`; exit status = the remote command's, 255 with one stderr line when it could not run.
- The endpoint (`forward/endpoint.rs`): `<home>/run/forward/cli.sock`, 0600 in a 0700 dir (Windows: `\\.\pipe\teleflock-forward-<user>[-<hash>]`, user-only DACL like `ipc.rs`).
- To-host: `forward/exec.rs` (`$SHELL -c`, `$SHELL -l`, tools by argv; a pseudo-terminal from `forward/pty.rs` when asked on Unix, else pipes; process group killed on an early close), flow control in `forward/flow.rs`.

## Tests
`cargo test -p tf-hostd` (unit + `tests/attach.rs` lifecycle through the real binary, no herdr needed).
Lab e2e: `examples/e2e.rs` (see its header); decide for me: `examples/e2e_autoanswer.rs` (real omp in a lab; its mock model and omp settings in `src/autoanswer/testdata/`).
Agent recovery: `cargo test -p tf-hostd restart recovery` (session facts, the decision table and note, the ledger, never-double-launch, names, start-timeout rename, herdr's argv rules, ticket policy); lab `examples/e2e_lifeboat.rs` (see its header).
Main-agent progress (`OmpInfo.progress`, bridge 2.6.0): lab `examples/e2e_progress.rs` with its mock model `examples/e2e_progress_mock.ts` (see its header: real omp and herdr with herdr's omp integration, the bridge on a seconds schedule; the estimate on the agent while its turn runs, gone after it, each question billed in the session file; nothing with omp's `task.completionProbe` off).
herdr lifecycle: `cargo test -p tf-hostd herdr_health` (state machine, idle gating, managed config, stale saved sessions).
Chat tasks: `cargo test -p tf-hostd chat` (names, folders, path matching, what keeps a folder, removal safety, the chats workspace, launch mapping, `chat.delete`'s target, other herdr sessions' chats, the board marker).
Subscription limits: `cargo test -p tf-hostd ops::limits` (parsing, omp's cached reports over the snapshot, recent readings kept whole, full reports giving way to header readings, session pins).
Host metrics: `cargo test -p tf-hostd ops::health` (mount tables, disks by device and space, CPU, memory, pressure,
routes and traffic, sensors); a sample's cost: `cargo test -p tf-hostd --lib -- ops::health::tests::linux::sample_cost --ignored --nocapture`.
Agent loads: `cargo test -p tf-hostd state::loads` (trees per pane, the omp-or-shell root, nested agents,
CPU deltas on the host's scale, new and missed processes, pid reuse, reaped children and grandchildren, the
gap baseline, stale Windows parents, `/proc/<pid>/stat` parsing, a real process tree); the scan's cost:
`cargo test -p tf-hostd --release state::loads -- --ignored --nocapture` (`TF_LOADS_SPAWN=2000` adds sleeping
processes).
Process priority: `cargo test -p tf-hostd priority` (the planner on cgroup/nice/root/user/lab/Windows/macOS
facts, probe reuse and failure, undoing tf-hostd's weights, notes, the trampoline from any descriptor:
released, failed move, never released; the sweep of herdr's scope on a made-up host; memory floors, the
slices above, the lock) and `cargo test -p tf-hostd forward::exec` (held commands through
pipes and a terminal; a raised daemon's commands start at nice 0, root only); against a recording `System`.
The same on the real systemd, as root, with throwaway processes in a slice of their own:
`cargo test -p tf-hostd --lib -- priority::tests::linux::the_real --ignored --nocapture`.
