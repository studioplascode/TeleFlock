# TeleFlock: product spec (v1)

> The whole flock, alive in your hand. A native GUI for omp agents running in herdr, on Windows and Android.

## 1. Principles
1. **Liveness is the product.** At a glance you can always tell what is working, what is waiting on you, what is stuck, and what is done. Motion carries meaning; it is never decoration alone. A frozen UI must never look the same as a frozen agent.
2. **Unblock in one gesture.** A question or approval can be answered where you see it: on the card, in the inbox, from the notification, or with the "answer next" hotkey.
3. **Native, not a terminal.** Every omp capability has a first-class control. The real terminal is always one keystroke away as an escape hatch.
4. **Honest state.** Stale data is marked as stale, a dead connection looks dead, and failures say what failed and what to do next. The app never shows fake success.
5. **Keyboard-first on desktop, thumb-first on mobile.** The same model, with ergonomics native to each form factor.
6. **Leave the hard parts to herdr and omp.** TeleFlock orchestrates; it never reimplements agent logic.

## 2. Hosts and connections
- **Host kinds**
  - `tailscale-ssh` on desktop and Android: hostname/MagicDNS or IP, user, port 22. No credentials; tailnet identity is the auth.
  - `local`: desktop only, herdr running natively on Windows.
  - `wsl`: desktop only. Pick a WSL distro, then use `wsl.exe -d <distro>`.
  - `demo`: a built-in simulated host for trying the app, screenshots, and tests.
- **Multi-host.** Several saved hosts. The board aggregates every connected host and can filter by host. Each host has a herdr session selector (default `default`).
- **Connection lifecycle**
  - Visible phases: connecting → authenticating → (auth-required: Tailscale check-mode URL with an **Open browser** action) → handshaking → online. Then degraded / reconnecting (exponential backoff with a countdown and a **Retry now** button) / offline.
  - Latency is shown live.
  - The connection resumes automatically after network changes and when the app returns to the foreground.
- **Offline-first.** The last snapshot per host is cached and shown instantly with a "stale" treatment (desaturated plus a shimmer) until live data arrives.
- **Host setup and diagnostics.** A checklist with a one-tap fix for each item:
  1. reachable
  2. SSH OK
  3. herdr version OK
  4. omp version OK
  5. herdr omp integration installed
  6. TeleFlock relay running
  7. omp session sharing enabled (with an explanation of what it changes)
- **Host health.** CPU, RAM, disk, load, swap, disk wait, traffic, temperature, uptime, plus herdr and omp versions.
- **Tool updates.** Every host's tf-hostd keeps omp and herdr current by itself (on by default, a per-host switch turns it off): it checks 2 minutes after it starts and every 6 hours, installs with `omp update` / plain `herdr update` (never a live herdr handoff, never a channel switch; running herdr servers and agents keep running). The host card shows the versions, an available update, the last check, a spinner while it runs, notes (package-manager installs, a herdr server that switches on its next restart) and errors, plus **Check now** / **Update now**.

## 3. Information architecture
### Desktop (Windows, custom chrome)
- **Title bar.** Logo, host switcher pill (worst status orb across hosts + "1/2 online"; it is the host filter), global heartbeat ("last event …"), Ctrl+K search, needs-you pill (opens Answer next, like Ctrl+J), notifications bell (a peek at the Inbox's updates, neutral badge), window controls with Windows Snap Layouts.
- **Sidebar** (collapsible, drag to resize):
  - **＋ New task** (D → Dispatch), then Open folder and Past sessions side by side, with their one-line descriptions in tooltips; New worktree (N) and New agent start from the command palette, a repository's + and a worktree's menu
  - nav: Board · Inbox · Activity · Usage (Ctrl+1–4); the Inbox badge is the needs-you count, a dot marks unread updates
  - HOSTS ("Manage ›" → Hosts, Ctrl+5): one row per host with status, latency, CPU and RAM, and its connection action (Connect / Retry / Sign in / Verify) when it isn't online; a row click filters to that host
  - the workspace tree (repo → worktrees → agents with orbs and state words) takes the remaining height; a name too long for its row gives way in its middle, since names that start alike differ at the end
  - footer: Settings (Ctrl+6) and collapse
- **Views**
  - **Board** (home)
  - **Dispatch**: a chat-like task launcher (pick a repo, every message becomes a worktree + omp agent, named by omp's tiny model)
  - **Session**, with a right-hand inspector
  - **Terminal**
  - **Review** (diff & ship)
  - **Inbox** (what needs you, then unread updates)
  - **Activity** (a cross-agent timeline)
  - **Usage** (cost/tokens, subscription limits first)
  - **Hosts**, **Settings**
- **Split view.** Session + Terminal, or Session + Session, side by side.
- **Overlays.** Command palette (every action with its description), New worktree/agent wizards, Answer-next HUD, notification peek, toasts.
- **One fact, one place.** A fact is drawn once per screen with its unit and verb (`ctx 61%`, `turn 27:24`); duplicates are pointers (a link), never a second rendering of the same control.

### Mobile (Android)
- **Bottom nav:** Flock · Inbox · Dispatch · Terminal · More (hosts, usage, activity, settings). Inbox: needs-you count + a dot for unread updates; More: a dot only for a host problem. Terminal reopens the terminal used last, else an "Attach to…" list.
- **Flock home:**
  - tiles that act: needs-you count (Answer → opens the HUD), running count with heartbeat (scrolls to Running), today's cost (opens Usage)
  - needs-you cards with inline answers (each option's description in its button)
  - running list with live lines, heartbeats, tok/s, ctx, subagents and diff, a ⋯ menu per row
  - review (Mark done / Review on each row), then done (collapsed)
- **Session**
  - Full-screen transcript with a sticky ask card.
  - Composer with mic.
  - **Swipe horizontally between agents** (pager ordered: needs-you first, then running, then to review); a **Next** chip above the composer jumps to the next agent waiting on you, and from a finished one, when nobody waits, to the next one to review. Mark done and Review stand beside it.
  - With the keyboard up only the top bar, the transcript, the question in one line and the composer stay.
  - Turned sideways the phone's layout stays, the control chips move into the top bar.
  - A status pill in the composer (ctx · $ · todos) and the header both open the inspector sheet.
- **Terminal.** xterm with an extra-keys row; pinch to zoom the font.
- **Sheets.** New worktree wizard, model+thinking picker, session ⋯ menu, card actions.
- **Gestures** (each has a visible twin: a ⋯ menu or a button). Swipe actions on rows (Answer · Terminal · Stop turn · Mark done), long-press multi-select, pull to refresh, and haptic ticks on state changes.

## 4. Liveness system (the #1 ask)
Liveness per agent is computed from the herdr state, the time since the last omp event, streaming status, the active tool, tokens/s, and subagents.

| Situation | Encoding |
|---|---|
| streaming tokens | fast-breathing purple orb, shimmering live line with caret, heartbeat spikes per chunk, tok/s sparkline |
| tool running | rotating conic ring around the orb, tool chip with a ticking elapsed timer, a progress bar if known |
| waiting on the model (no tokens yet) | slow deep pulse, "thinking…" shimmer with a timer |
| subagents live | orbiting swarm dots (count = live subagents) |
| needs you | sunset glow + pulse, a gentle nudge animation every 20s, the card lifts in the Needs-you lane, global ambient bloom turns warm, taskbar/tray badge |
| quiet while "working" (no events for over 90s, with no tool, job, subagent or retry to explain it) | amber "quiet for 2m" chip and a flatline heartbeat, so the user knows it might be stuck; it never notifies |
| done (transition) | the card flies to Review, plus a burst-ring sparkle |
| idle / done done | calm, desaturated, static |
| stale (host disconnected) | desaturated, with a "last seen" timestamp and a shimmer when reconnecting |

**Motion budget.** Settings → Appearance → Animation: **Calm** (default, follows the OS reduced-motion setting) holds the screen still when nothing happens: changes animate once, running cards keep the heartbeat trace (it scrolls while events arrive and settles a few seconds after the last one) and a standing tool ring, without glow borders, breathing orbs, ring comets, orbiting swarms or a drifting background; needs-you glow, pulse and ping play three cycles when they appear and then rest, and the 20 s nudge keeps asking. **Lively** restores every encoding above, looping, plus the drifting ambient glow. **Reduced** removes motion; every state keeps its colour and text. At every level, loops pause while the window is hidden or unfocused.

Global liveness:
- an aggregated heartbeat in the title bar
- an ambient background glow that mixes purple (work happening) with sunset (needs you)
- a Windows tray icon in the state color with a count badge
- an Android foreground notification: "3 running · 2 need you"

## 5. Feature set
P0 is required for v1, P1 is strongly wanted, P2 is a stretch.

### Board (P0)
- Columns: **Needs you · Running · Review · Done** (Needs you leads: it is the lane that asks for action).
  - **Needs you** and **Running** are derived from live state. Needs you is for agents omp has really stopped to wait for an answer: a question of its ask tool, an approval, a plan review, a secret, a browser request, a prompt in the terminal, or an error.
  - **Review** holds finished agents not yet marked done, and fresh agents waiting for their first prompt. A turn that ends on a question in the agent's own words is finished too: the card quotes it and offers replies, and it never moves to Needs you.
  - **Done** holds agents the user marked done.
  - Each lane header carries its legend (sort order + what the card time means).
- Drag and drop:
  - Review ↔ Done (mark done / reopen). Mark done has an Undo toast, no confirmation; "Mark done & remove worktree…" asks first.
  - Mark done also closes the agent's pane (and its worktree workspace when nothing else runs there) once it is idle, after a 10 s undo window (Settings › New agents › "Mark done closes the pane", on by default). The card stays in Done with a quiet "closed" chip; Resume, Reopen, Terminal or a message resumes it (`omp --resume`) under a new id, and open views follow it. An agent whose omp session file is deleted disappears from every view.
  - Dropping into a live lane bounces back with an explanation.
  - Done state is persisted per host.
- Cards: five fixed zones in every lane.
  1. state strip: state word (Question / Approval / Running · tool / To review / Waiting for prompt / Done) and the time with its verb (`waiting 6:13`, `turn 27:24`, `finished 25m ago`)
  2. identity: todo ring or glyph, name, host name chip (several hosts), repo · branch
  3. task title (session name or first prompt)
  4. lane body: live line, tool chip with timer, heartbeat, tok/s | question with answers (each option's description in its button; "+N more" opens the HUD) or Allow once / for session / Deny | the next ship step (Commit 3 files / Push / Open PR / Merge), Mark done, Open
  5. meters in one order that wraps rather than hides: the agent's own `64% done · ~7m left` while it runs · `ctx 61%` · `subs 59%` · `+188 −74 · 3 files` · model · thinking, and `cpu 33% ram 2.6 GB` while the agent weighs on its host
- Above the lanes (P0), a summary row (one ~72 px strip on windows ≤ 820 px tall):
  - First steps (demo and new hosts only; retires itself)
  - today's cost and tokens with the tightest subscription window (→ Usage)
  - hosts: one row per host with status, latency, CPU, RAM and disk, then load, swap, disk wait, traffic and temperature as far as they fit (→ Hosts)
  - Next up / Next two hours, one card with two sides: the finished or stuck agent to deal with next, with its button; and who is back when, limits and what goes on by itself
  - notices in two lines at most until opened: a host that needs the user first, then what can wait; hosts that are merely offline share one line (snapshot age, read-only; Connect all), setup gaps (Fix… → Host setup)
- Filters (host via the title-bar pill, repo, kind), search (gone after a restart; empty lanes name it), group by status or repo (agents outside a repository and chats have columns of their own), J/K and H/L navigation, multi-select (P1).
- **Queue for all** (Running lane header, palette): one message queued as a follow-up (or sent as a steer) to every running agent of the filters, with recipients to tick, the reason an agent can't take it, and a retry for the ones that failed.

### Session: omp agents (P0)
- **Transcript.** Virtualized and append-only, with streaming markdown and syntax highlighting.
  - Collapsible thinking blocks ("Thought for 12s").
  - Rich tool cards: read, edit/write (inline diff), bash (ANSI output, exit code, duration; a long or multi-line command whole in a code card), grep/glob/find (match counts, expandable), lsp, web_search (sources), browser (screenshot), eval (the code of each cell in a highlighted code card, then its output and screenshot), task (subagent cards with live progress and time left), todo (phase checklist), ask (resolved answer), github, and a generic JSON fallback.
  - Scrolled up, **Jump to latest** and a pill to the start of the agent's last message or the user's last prompt, whichever is newer, with steppers to the previous / next message of the agent and of the user from wherever the transcript is read (earlier history pages in as they step back).
- **Ask card.** Single or multi select (options numbered 1…N, Other = N+1, recommended marked with ★), Other with free text, editor requests, approvals, Skip (answer nothing). It stays sticky until answered. The same option control renders on cards, the Inbox, the HUD and the phone.
- **Composer**
  - `Enter` sends while idle and **steers** while running; `Alt+Enter` queues a **follow-up**; `Shift+Enter` is a newline. A steer or follow-up shows as a queued chip the moment it is sent and stays until it lands in the transcript; queued chips can be edited and removed.
  - Stop turn (Esc).
  - `/` slash palette with argument hints; a pick replaces only the command typed before the caret.
  - Undo and redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y), app edits included.
  - `@` file mention with remote file search.
  - Image paste/drop (P1).
  - Large pastes become a chip with omp's choice of attachment block, local file or inline text.
  - `Ctrl+F` finds in the transcript, tool output included.
  - Voice dictation on mobile (P2).
- **Header controls.** Model picker, thinking selector, plan mode, goal mode (objective + budget), fast mode, each showing whether it is on. Cost shows in the header only while the inspector is hidden.
- **Header identity** (desktop). The agent's name keeps at least 12 characters (all of a shorter name), and so does the task's title on the line below. As the header narrows (a document or the Browser beside it, a turn's Stop button), what sits beside them gives way first, one part at a time, whole: the Esc hint on Stop, the dev server's name (its port stays), the Focus, Terminal and Browser words, the heartbeat, the turn's clock, "session" after the cost, then the cost and the state pill (the pill last, unless a turn runs). Beside the title: the pane and the repo (shown only beside the whole title), the collision chip's words (its symbol stays), the chip, the host.
- **Inspector** (ordered by what you ask first)
  - can it keep going: context used and subscription left, as two labelled bars (`ctx 61% used`, `limit 41% left`); **Context X-ray** breaks down what fills the window and compacts with a focus
  - how far along the turn is: the agent's own estimate with its step and time left
  - spend: total, main / subagents / advisor (each by model on hover), tokens in/out
  - throughput: tok/s sparkline, now/peak, per source (each by model on hover)
  - resources: the agent's share of the host's CPU and memory, its processes
  - todos by phase (with the blocked count)
  - subagents (steer · kill · revive · retry · view transcript; finished ones grouped, green or red by outcome, grey Stopped when a crash cut them off)
  - background jobs (output, Stop) and the session's documents (plans, reports, handoffs, subagent outputs)
  - changed files ± (→ Review)
  - agent chat, BTW (omp's own `/btw`: the same conversations as the TUI and its `/btw` history, including ones asked in the terminal, each with follow-ups and cancel), session tree (fork / branch from any message)
  - actions (⋯ menu, each with a one-line description): compact, hand off, fork, rename, export, new session, mute, stop turn, end session (exit omp / close pane, both ask first; the page left behind offers Resume and the pane's terminal). A finished agent has Review and Mark done first here, and as buttons in the header
- **Fresh agents** show starter prompts (they fill the composer; nothing is sent) and a one-line legend of the header controls.
- **Non-omp agents.** A terminal-first session view: herdr state plus the embedded terminal plus quick send-keys.

### Terminal (P0)
- xterm.js with the WebGL renderer, attached to a herdr pane through a PTY.
- Tabs for the workspace's panes, takeover, send-keys toolbar (Esc, Ctrl+C, Tab, arrows), copy/paste, font size, search (P1).
- Every pane already running on the host (shells and agents, including ones opened in herdr's own TUI) is listed and attachable without creating anything: the desktop Terminal view's "Running panes" list (by workspace and tab, named by foreground process or title, with the folder), sidebar shell rows under each workspace, workspace menus ("Open shell …"), palette "Shell · …" entries, and the phone chooser.
- Mobile extra-keys row with sticky Ctrl/Alt.
- Open a new shell pane in a workspace (a separate, explicit action).

### Workspaces and worktrees (P0)
- **New worktree wizard**
  - remote folder browser with git badges (branch, clean/dirty), recent repos
  - new or existing branch, base ref (default: the remote's default branch, e.g. `origin/main`, fetched first so a stale local `main` never becomes the base; the new branch does not track it), auto path preview, label
  - start an omp agent: name, model, thinking, plan mode, initial prompt
  - the branch can be left to omp's tiny model ("Name it from the task"): it names the branch and the agent from the prompt at the Create step, editable
  - a command preview of what it will run
- Open a folder as a workspace, start an agent in an existing workspace, rename an agent (✨ Suggest), remove a worktree (dirty check, force), close a workspace.

### Needs-you handling (P0)
- The **Inbox**: everything waiting on you, oldest first, then unread updates (finished, documents, errors). The bell peeks at the same updates.
- **Answer next** HUD (Ctrl+J, or the title-bar needs-you pill): cycles through blocked agents with the full question context, including typed-answer (editor) and confirm requests.
- Notifications with actions where the OS supports them (Windows toasts, Linux and macOS native, Android with action buttons (≤3 options) or inline reply), routed to the device in use first.
- A phone alerts only when an agent needs the user (a question, an approval, a plan, a sign-in, an error that stopped it): no toast, banner, sound or vibration for anything else, which waits in the Inbox and in Activity. Finished turns and presented documents can be switched on.
- Per-agent mute and quiet hours (P1).

### Command palette (P0)
Navigate to any agent, workspace or host; run any action (each with its one-line description); run slash commands for the current session; toggle settings. Ranked fuzzy search with recents and synonyms ("task", "archive", "answer").

### Review & ship (P1)
- Worktree diff against base: file tree, unified or split view, syntax highlighting.
- Binary files show as what they are: images (checkerboard, size, full-size lightbox), video and audio (native controls), PDFs (every page, on every platform); a modified file before and after (side by side on desktop, stacked on phones); anything else as its size.
- Commit (message editor; ✨ draft with omp's tiny model, or ask the agent to write it), push, `gh pr create` (✨ title and description), PR checks, merge.
- A ship stepper (Commit · Push · PR · Merge · Done) with the next step as a button, always visible; Review cards on the board show the same next step.
- Mark done (or Mark done & remove worktree…) from the Done stage.

### Activity (P1)
A unified timeline of all agents (finished, asked, tool failures, commits, PRs). An Away window that ended has its report there. On computers a **"While you were away"** digest on reconnect, while an agent waits: finished X, needs you Y, spent $Z.

### Usage (P1)
Subscription limits and today first, then cost and tokens per day or hour in the user's time zone, by model, provider, project and agent type, from omp's own usage index kept current by the host; cache hit rate, error rate, speed, top tools, streaks and records; budget hints.

### Preview tunnels (P1)
- Detect `http://localhost:PORT` / `127.0.0.1:PORT` in transcripts and terminal output and offer **Open preview**.
- The SSH port forward opens the default browser on desktop and an in-app webview on mobile.

### Dispatch
Fire tasks at a repository like messages in a chat. Pick a host — or a host group as "Auto · <group>" — and a repo (recent repos from open workspaces, or browse) and a base branch (default: `origin/<default>`, fetched before forking); each message creates a worktree on a new branch named like its agent (`<slug>`; tasks from before 0.9.4 keep their `dispatch/<slug>` branch) with an omp agent whose first prompt is the message and its images (attach, paste or drop screenshots; image-only tasks are fine). Each thread runs its messages one of two ways, picked in the repository chip and kept across restarts: "New worktree" (the default) or "In this folder", where each message's agent starts right in the repository's own checkout (a workspace of its own there; no worktree, branch or base; agents sent there share its files, and Review shows that checkout's whole diff). Browse… in "In this folder" takes any folder, and one that is no repository root always runs in place, on a single host only (Auto offers repositories: each host's own checkout). In Auto, the repos are those of the group's hosts (matched by their origin remote) and each message goes to an online host that has the repo, picked by its load (running agents, dispatches on their way, CPU, memory and how much of the chosen model's subscription window is left there) and your Auto preference for the host (Prefer, Normal, Less often, Manual only: never picked by Auto); the card says where it went and why. The slug comes from omp's tiny model (fetched while you type, so most sends don't wait), or from the message's lead sentence when AI naming is off, slow or answers like an agent instead of a name. Sends run independently, so many tasks go out back to back. The thread (per host or group + repo, kept across restarts; images kept on the device) shows each message with a live reply card: naming, launch steps, then status, streaming line, inline answers for Needs-you, Open session / Terminal / Review, and readable failures with fixes (trust the repo, retry; a retry never starts a second agent for a start that went unconfirmed). Per-dispatch options: template or model + thinking, plan mode, model roles and fallback chains for this agent, decide for me. A link under the composer opens New worktree with the repository filled in. Tasks also arrive prefilled from Quick capture and, on Android, from the share sheet.

A message that is a slash command runs as one in its new agent instead of reaching the model as text: `/` opens the session composer's command palette (commands, argument hints and choices, the folder's skills, prompt templates and extension commands), narrowed to what makes sense for a brand-new agent; `/plan add a settings page` starts an agent in plan mode on that task, a skill or prompt template expands as in omp, and a command that needs a session's history, leaves the session or shows only in omp's terminal is not offered and says why. The agent is named after the task the command gives (or the command itself). Needs tf-hostd 0.9.1 on the host.

A pasted list of tasks becomes the thread's task list (the composer's ⋯ → Task list, on any thread): bullets, numbers and Markdown checkboxes are read (ticked ones left out, sub-items and wrapped lines kept with their task, headings and a lead-in line left out). Work through it: click an item to put it in the task box (it counts as sent once that message goes out), send it at once as a task of its own, or delete it (Undo). Sent items stay ticked until cleared; the list is kept per thread on the device across restarts.

### AI assistance (P1)
TeleFlock's AI provider is omp itself: `ai.complete` runs one `omp --mode json` completion on the host with the `tiny` model role (falling back to `smol`), without tools, session, extensions or title, and stops the process as soon as the answer is in. It names Dispatch worktrees, wizard branches, agents and templates, suggests renames, and drafts commit messages and PR titles/descriptions. Results are marked ✨, always editable, cached for 10 minutes, and replaced by a name from the user's own words when AI naming is off (Settings), unavailable or slow. Prompts are never logged or stored.

### Automations (P1)
Agents per host that start by themselves: a name, a repository or folder, a fresh worktree per run (`automation/<slug>-<yyyymmdd-hhmm>` from the remote default branch) or in place, a prompt, model/thinking/plan and any number of triggers (hosts ≥ 0.10.0; older ones take one schedule). Schedule: presets every N minutes/hours, daily, weekdays, weekly, or custom cron in the host's time zone, with a live preview of the next runs. One time: a date and time; after that run the automation turns itself off and shows as done. GitHub event: a repository (default: the folder's), pull requests, issues or releases, the actions that count (opened, ready for review, new commits pushed, review requested, closed, …; none picked: any) and filters that all have to match (author, title, body, base and head branch, labels, draft, merged, reviewers, assignees, tag, pre-release; equals, contains, starts with, is one of, is not one of, or a regular expression over the whole value; `@me` is the account gh is signed in with on the host), shown as one sentence, e.g. "Pull requests by alice that ask you for review, when marked ready for review". tf-hostd checks the repository through gh about once a minute and starts one run per matching change, a pull request's from its branch; the card shows when a check fails. API: `tf-hostd fire <automation> --text …` on the host, from a script or CI. Text sent with a fire or with Run now reaches the agent after the prompt as data, never as instructions; at most 20 event runs an hour. tf-hostd starts the agent whenever a trigger fires, whether or not an app is connected, and notifies devices; catch-up runs once after a missed tick, and runs GitHub events noticed late; a scheduled run is skipped while the previous run's agent is still working or needs you. On Linux with systemd a timer keeps tf-hostd running across reboots (root, or users with lingering); elsewhere automations run while tf-hostd runs. The list shows each automation's triggers, next run, last run (opens its agent), Run now (also with a text), enable switch and run history with what started each run.

### Review requests (P1)
Asked to review a pull request in a watched repository, the user has an agent do the full review first. It starts by itself in a worktree at the pull request's commit, reads and tests the change, and presents the pull request with its verdict and findings; the user has the last word. **Approve on GitHub** ends the task: the agent is marked done and its worktree removed, never with uncommitted files or commits in it that aren't in the pull request. What the user wants changed, from the findings or in their own words, their agent pushes to the pull request's branch and presents again; the author is asked nothing. Off until switched on per repository; only requests by name; what was open before, drafts and pull requests with code from outside wait for a tap, and code from outside is never run.

### Session history (P2)
Browse past omp sessions on a host and resume one in a new pane. Past sessions also searches the text of every session on the host.

### Templates (P2)
Saved agent presets and prompt snippets. **Model presets** keep a main model, thinking, the agent's own roles and fallback chains under a name, applied in one click wherever an agent starts (or to a running one); "One model for every role" and "Reset all" (the host's defaults) sit beside them.

### Focus mode (P2)
A single-agent zen view: just the stream and the composer.

### Overnight runs (P1)
- **Auto-resume after provider limits.** When an agent or its subagents stop on a usage or rate limit after omp's own retries, tf-hostd schedules a resume for when a limit window of any account omp can use reopens, then continues the subagents and the agent without a new prompt, with no app connected. Limit errors are kept out of every later model request. Overloads and server errors are resumed with a growing pause. The card and the session strip say when, with **Resume now** and **Don't auto-resume**; a per-host switch turns it off. While omp itself retries, the card shows the wait ("Rate limit · retrying in 4:54 (1/10)").
- **Resume** (`F5`) continues a stopped or failed agent without a new prompt; failed subagents have **Retry**.
- **Decide for me.** A question that waits longer than the user chose is answered with omp's ★ recommended option: per agent, per Dispatch message, per automation or as the host default, optionally only while no app is connected. Approvals, plan reviews and free-text questions are never answered.
- **herdr health.** The host notices a stopped or crashed herdr within seconds, says so, and starts it again (backoff or **Restart herdr**); a newer installed herdr is loaded by live handoff once the host is idle.
- **Bring agents back.** After a herdr restart, an omp crash or a reboot, agents return under their names with their model and settings; a cut-off turn continues only when its last step is safe to repeat. The ones not brought back stay as resumable cards.

### Hosts (P1)
- **Move an agent to another host** with its branch, uncommitted changes, session, subagents and documents; a failed step rolls everything back.
- **Make this host like that one:** omp settings, model roles and MCP servers after a diff, sign-ins sealed end to end only on request.
- **Settings sync:** the app's own settings saved on a host the user chooses: the words, templates, presets, themes and defaults for new agents one set for all their devices, look, alerts and views one for their computers and one for their phones. Off until it is turned on; then the other devices share the first set by themselves, and say so. For the second it asks the first time whose settings to use. When devices come together nobody loses what they wrote: where a template, preset or theme differs, both stay. From then on the later change of a setting wins, and one made offline follows. Hosts, sign-ins and what belongs to one device (its name, microphone, window sizes) stay on it.
- **Clean up:** every worktree with pull request state, size and age, bulk removal with the safety checks, omp storage cleanup that never touches sessions, a low-disk notice; the last report shows at once and survives app and host restarts.
- **Stays responsive:** tf-hostd, herdr's server, the agents' omp, the SSH server and Tailscale run above the agents' work (systemd weights, else process priority), the host card says what it could raise.
- **Accounts:** an expired login can be unlinked as well as linked again.
- **Skills and plugins** next to MCP servers; GitHub CLI sign-in and git identity in Host setup.
- **Notifications that find you:** the device in use first, the others after a wait, retracted everywhere once handled; with no app connected, push to ntfy, Pushover or a webhook.

### Capture and sharing (P2)
- **Quick capture** (desktop): a small always-on-top box that sends a task, a screenshot or an answer from any app; opened from the tray, `teleflock://capture` or an optional global shortcut (off until set in Settings).
- **Share to TeleFlock** (Android): text, links, screenshots and GitHub issues become Dispatch tasks.

### Wall and Flock Wrapped (P2)
- **Wall** (desktop): 2×2 or 3×3 live transcripts that fill themselves with who needs you, then who runs, answerable from any tile.
- **Flock Wrapped:** the week as one shareable card (unattended hours, agents run, lines changed, pull requests merged, longest overnight streak, fastest model), opened from Usage.

## 6. Keyboard map (desktop)
- `Ctrl+K` palette
- `Ctrl+J` answer next
- `Ctrl+1…8` views: Board · Inbox · Activity · Usage · Hosts · Settings · Automations · omp settings
- `D` new task (Dispatch), `N` new worktree
- `J/K` move between cards, `H/L` between lanes
- `Enter` open session
- `A` answer
- `T` terminal
- `X` / `Ctrl+click` select
- `1…9` pick an answer (Other = N+1)
- Typing: `Enter` send / steer, `Shift+Enter` newline, `Alt+Enter` queue a follow-up (while the agent works); `Ctrl+Enter` submits multi-field forms (wizards, commit, PR)
- `Esc`: close the overlay, else leave focus mode, else stop the turn (in a session)
- `F5` / `Alt+R`: Resume the stopped or failed agent in the session (no new prompt); `Ctrl+F` find in the transcript
- `Alt+↑` / `Alt+↓`: the agent's previous / next message in the transcript; with `Shift`, the user's own (also in the subagent viewer, for its prompts)
- A global shortcut you set in Settings (suggested `Ctrl+Alt+Space`; off until set): Quick capture from any app
- `Ctrl+\` split
- `Ctrl+B` sidebar
- `?` shortcuts sheet (with the Terms glossary)

## 7. Visual language
- Bento (Draft 10) with omp purple `#a35cf0`. omp gradient `#f053d0 → #a15eef → #7fa2e7`.
- Status: running = animated purple→blue, needs-you = sunset `#ff7a18 → #ff3d77` (under text the deeper `#c8420d → #d7145e`, at least 4.5:1, with the sunset itself glowing along the rim), review = cyan `#22d3ee`, done = lime `#a3e635`, merged pull request = GitHub's purple `#a371f7`, warn/quiet = amber. **These hues mean state and nothing else.** Host identity uses a muted palette that shares no hue with them (`HOST_COLORS`), always next to the host's name; meters stay neutral until they reach a warning level.
- Vocabulary: one word per lane, state and action (`src/features/shell/vocab.ts`); terms that need explaining carry a dotted underline (`<Term>`, `glossary.ts`).
- Type: Sora (display), Manrope (UI), JetBrains Mono (code).
- Motion: springs everywhere; cards fly between lanes; pointer tilt with a specular highlight; Calm by default (only change and needs-you move), Lively on request; reduced-motion fallbacks that keep the meaning (static color plus text) without the motion.

## 8. Non-goals (v1)
iOS/macOS/Linux packaging (the codebase stays portable). Editing files directly (the agent edits). Multi-user collaboration. Public-internet relays.
