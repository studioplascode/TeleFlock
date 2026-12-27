<div align="center">

<img src="src/assets/logo/teleflock-icon.svg" width="112" alt="TeleFlock logo">

# TeleFlock

### Your agents, herded.

TeleFlock is a native desktop and phone app for the [omp](https://github.com/can1357/oh-my-pi) coding agents you run inside [herdr](https://herdr.dev). Every agent lands on one live board: you see what each one is doing right now, answer its questions and approvals with one tap, dispatch new tasks into fresh worktrees, review and ship the diff, and drop into a real terminal whenever you need it. It connects over Tailscale SSH or plain SSH, to herdr on this machine, or inside WSL. Your sessions keep running in herdr as they always did; TeleFlock is the window onto them, and the safety net under them.

[![Latest release](https://img.shields.io/github/v/release/studioplascode/TeleFlock?include_prereleases&sort=semver&color=a15eef&label=release)](https://github.com/studioplascode/TeleFlock/releases)
[![Downloads](https://img.shields.io/github/downloads/studioplascode/TeleFlock/total?color=f053d0)](https://github.com/studioplascode/TeleFlock/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-7fa2e7)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20Android%20%C2%B7%20Linux%20%C2%B7%20macOS-3a3a4f)](#install)
<br>
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)](https://v2.tauri.app)
[![Rust](https://img.shields.io/badge/Rust-core-CE422B?logo=rust&logoColor=white)](crates/)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](src/)

**Download:**
[Windows](https://github.com/studioplascode/TeleFlock/releases/latest) ·
[Android](https://github.com/studioplascode/TeleFlock/releases/latest) ·
[Linux .deb / AppImage / Arch](https://github.com/studioplascode/TeleFlock/releases/latest) ·
[macOS](https://github.com/studioplascode/TeleFlock/releases/latest)

<br>

<img src="docs/assets/readme/hero.webp" alt="TeleFlock on the desktop with the live board, and on a phone answering an agent's question" width="100%">

</div>

<br>

## Contents

[Feature tour](#feature-tour) · [Install](#install) · [Set up a host](#set-up-a-host) · [How it works](#how-it-works) · [Build from source](#build-from-source) · [Repository](#repository) · [Credits](#credits) · [License](#license)

## Feature tour

<sub>All screenshots are from the built-in demo host (`?demo`), which simulates a flock of agents. Nothing in them is mocked up.</sub>

### The board: is everything alive?

Four lanes, **Needs you · Running · Review · Done**, with every omp agent on every host. Needs you comes first, and its oldest question sits on top, answerable right on the card. Every card has the same layout in every lane: the state and its time on top (`turn 27:24`, `waiting 6:13`, `finished 25m ago`), then who and where (each repository has a chip in its own colour), the task, and what it is doing right now, or, once it has gone quiet, omp's own recap of where it stands. Labelled meters show context, subagent progress, the diff and the model. Running cards keep a live heartbeat with the streaming line, tool timers and tokens per second; agents that go quiet while working, agents that are only waiting for their background jobs and agents waiting out a provider rate limit each say so.

- **How far along, and how long still.** A running agent says how far along it thinks it is, the way omp's subagents do: `64% done · ~7m left` on its card, with what it is working on in the tooltip, and as a bar in its session. Subagents show their time left next to their percentage too. The estimate comes from the agent itself (asked a few minutes into a turn, then less and less often) and needs agents started on TeleFlock 0.9.5.
- **Who is using the host.** Each agent's share of the host's CPU and memory, its tests, builds and servers included: a `cpu 33% ram 2.6 GB` chip on cards that weigh on the host, a Resources tile in the session, and an Agents list on each host card that sorts by CPU or memory.
- **Queue a message for all of them.** **Queue for all** in the Running lane (or the palette) sends one message to every running agent in your filters, as a follow-up after its current turn (or as a steer, right away): pick who gets it, see who can't and why, and retry the ones that failed.

Above the lanes sit today's spend with the subscription limit you will hit first and every host's health. Beside them **Next up** shows the finished or stuck agent to deal with next, with the button for what is left: merge its green pull request, tap a reply, continue a cut-off turn, commit, review. Turn the card over (arrow keys, or a swipe on the phone) for the **next two hours**: which agent is back first, when a limit runs out and returns, what answers or starts by itself. Chats you leave in Review on purpose don't hold it. Mark a reviewed card done (with Undo) and its herdr pane closes; the card stays in Done with its transcript, and **Resume**, opening its terminal or simply sending it a message picks the session back up. Once a card's pull request is merged or closed, **Delete worktree** removes the worktree, keeps the branch and takes the card off the board (its session stays in Past sessions); a worktree deleted any other way takes its Done card along too. Drag a card back to reopen it, multi-select, filter by host or repository, sort the lanes by project or by when the worktree was created, and drive everything from the keyboard (`J`/`K`, `Enter`, `A` answer, `T` terminal).

<img src="docs/assets/readme/board.webp" alt="Board with Needs you, Running, Review and Done lanes" width="100%">

### Built to run overnight

Leave a flock working and come back to finished work, not to a wall of stopped agents.

- **Auto-resume after usage limits.** When an agent or its subagents stop on a provider usage or rate limit after omp's own retries, the host waits until a limit window reopens (counting every account omp can switch to), then resumes the subagents and the agent where they stopped, without a new prompt. Provider overloads and server errors are retried too, with a growing pause. The limit errors are kept out of what the model sees afterwards, so agents don't start economising out of caution. It runs on the host, so no app needs to be connected; the card says when it will resume, with **Resume now** and **Don't auto-resume** (Settings → Agents turns it off per host). While omp itself is still retrying, the card says so: "Rate limit · retrying in 4:54 (1/10)". The host also learns which account can run which model: an account that refuses the agent's model (Claude Mythos on a plan without it) counts for nothing, and a session it refused is moved to an account that serves the model and has room, then goes on; a session you pinned yourself (`/session pin`) stays, and the card offers **Use ‹account› for this session** instead.
- **Refusal fallback.** When the provider refuses a turn (a cyber refusal on Opus 5.5, say) and omp's own fallbacks don't take over, the host switches the agent to the model you chose for it (Sonnet 5.5, whose safety classifier is the newer one) and goes on with the same turn, with no new prompt and no app connected. Rules are per host in Settings → Agents → Refusal fallback (which refusals, on which model, go on with which model and thinking level, stay there or switch back; a suggestion offers Opus → Sonnet), and a refusal in the transcript offers **Retry with…** once, or **Always do this** to make it a rule.
- **Agents that use TeleFlock.** An agent can use TeleFlock on its own host: look at the board, read usage and limits, start a new agent in a worktree, set up or run an automation, or notify you. Agents message each other through omp's own agent messages. On omp 19.3 and later these tools are bash commands, with `--help`. Reading is allowed by default. Anything else asks first, in the agent's terminal and on its card: **Allow once**, **Allow for this session** or **Deny**. Settings → Agents sets Allow / Ask / Off per kind of action and host. Everything an agent does through TeleFlock shows in the activity feed, and new agents and automation changes are also notified.
- **Decide for me.** Per agent, per Dispatch message, per automation or as a host default: if a question waits longer than you choose, the host picks omp's ★ recommended option. It can apply only while no TeleFlock app is connected to the host. Approvals and plan reviews are never answered for you, and every automatic answer is logged and notified. Each one also waits in the Inbox under **Decided for you** on every device, including ones that connect later, until you mark it reviewed on any of them; from there you can tell the agent to go with another answer.
- **Nothing is lost when something crashes.** If herdr stops or crashes, the machine reboots or an omp process dies, the host notices within seconds, says so on the board instead of showing stale "running" cards, starts herdr again and brings the agents back under their names, in their folders, with their model and settings. After a reboot that happens by itself, with no TeleFlock app open: at boot on Linux hosts with systemd (as root, or as a user with lingering enabled), and once you log in again on macOS (a login item, a launchd agent) and on Windows (a Task Scheduler task), which the host installs while agents are running or waiting to come back, or while an automation is on; starting before login is not offered. Settings → Agents says what a host can install and switches it off; on Linux without systemd it happens once the host daemon runs again. A turn that was cut off continues when its last step is safe to repeat; otherwise the agent is told what happened and checks before running anything again. An omp you stopped yourself, an agent that keeps crashing, and one that ended before its first reply (its prompt and images are kept) stay on the board as ended cards until you press **Continue**.
- **New herdr versions without restarts.** The host installs herdr updates and loads them into the running server by live handoff once the host has been idle for a while, so agents and terminals keep running. An update that would need a restart waits for you.
- **Resume a stopped turn.** **Resume** (or `F5`) continues an agent you stopped, or one whose turn failed, without sending a new prompt, as omp's own `F5` does. Failed subagents have **Retry**.

### Easy to start, nothing hidden

New to omp and herdr? The board's **First steps** checklist walks you through the demo flock (answer a question, approve a command, steer an agent, review, dispatch, the palette) and retires itself. Dotted terms such as *pane*, *steer*, *follow-up*, *worktree* or *compact* explain themselves on hover or tap, and every launcher and palette action says what it does. Motion is calm by default: only changes and what needs you move, briefly, then the screen holds still; nothing animates while the window is in the background, and Settings → Appearance → Animation → Lively brings back the full show. On a laptop or phone, **Depends on power** gives it a second level for when the charger is out (say Lively plugged in, Calm on battery), which the battery saver can take too; the switch happens live.

### AI naming with omp's tiny model

TeleFlock uses the **tiny model role** you set up in omp (`modelRoles.tiny`, falling back to `smol`) as its AI provider, on the host and through your own omp login. It names Dispatch worktrees and branches, wizard branches, agents and templates, suggests names when you rename a session or workspace, and drafts commit messages and pull request titles and descriptions in Review. **Name it again** in any agent's menu renames a running agent from its whole session (its first and later prompts, goal, todos, compaction summaries and subagents, which the host reads from the session file), so the name says what the work is about and the title its current phase, not the latest edit; it keeps a name that still fits and offers Undo. AI-made names carry a ✨, are always editable, and fall back to names made from your own text when the model is slow or switched off (Settings → New agents → AI naming). Nothing is stored: the text goes only to your own model provider, through omp.

### Every omp setting, in the app

Everything you can configure in omp is on the **omp settings** page (`Ctrl+8`, a host card's ⋯ menu, or Settings → omp), per host: all of omp's settings under omp's own tabs, groups, labels and descriptions, with search, the right control for each, a modified dot and reset to default. TeleFlock reads omp's settings schema from the omp on the host and writes through `omp config`, so omp validates every change; secrets are write-only.

- **Model roles.** The editor at the top of the Model tab assigns a model and thinking level to every role (default, smol, slow, plan, tiny, task, advisor, …) and to roles of your own.
- **Fallback models.** Model → Retry & Fallback → **Retry Fallback Chains** has a guided editor: pick what a chain applies to (a role, an exact model, every model of a provider, or a provider id prefix) and list the models to try next, each with an optional thinking level. Retry Model Fallback and the Fallback Trigger sit next to it. omp switches along the chain after a provider error once retries on the current model are used up.
- **Roles for one agent only.** **Agent options → Model roles** in New agent, New worktree, Dispatch and Automations sets the model of every role, and fallback chains, for that one agent without touching the host's settings (the host needs TeleFlock 0.7.0 or later; older hosts say so). A running agent's roles can be changed from its model menu (**Roles (this session)…**).
- **Model presets.** Save a main model, thinking level, roles and fallback chains as a preset ("Mythos everywhere" for a cyber review) and apply it in one click wherever an agent starts, or to a running one. **One model for every role…** sets them all at once, and **Reset all** goes back to the host's defaults, main model included; each change can be undone from its toast.

<img src="docs/assets/readme/omp-settings.webp" alt="omp settings page with omp's tabs and the model roles editor" width="100%">

### MCP servers, skills and plugins

The **MCP servers** page, next to omp settings on every host, lists each MCP server omp loads there, user-wide and per project, with its live status and tool count. Add a server from popular templates or by hand (stdio, HTTP or SSE), edit it with its secrets masked, test it, switch it off and on, or remove it; running sessions pick the change up through omp's own `/mcp reload`. A server that needs an OAuth login signs in from the app even when omp runs on a remote host: TeleFlock opens the sign-in page on your device and carries the redirect back to the host.

The **Skills and plugins** page next to it lists the omp skills and plugins installed on the host with their versions, updates them, switches them on and off, and installs new ones from the Skillshare registry and plugin marketplaces. A skill that comes as a `.zip` (or Claude's `.skill`) with its reference files and scripts can be uploaded from the device or dropped on the page: you see the skills it holds, what they replace and which scripts they bring before they are installed, for every project or one. It also reloads running sessions, so a change takes effect without restarting them (a plugin's own code loads when a session starts).

<img src="docs/assets/readme/mcp.webp" alt="MCP servers page with connected servers, tool counts, a sign-in and a failed server" width="100%">

### Your subscriptions and sign-ins, linked from the app

The **Accounts** page shows the subscriptions and API keys omp signs in with on each host (ChatGPT, Claude, GitHub Copilot, Gemini and the rest): every account's plan, its live sessions and its quota windows, with a pace warning before one runs out, and which models it serves or has no access to. **Link account** runs omp's own login on the host and brings the sign-in to you: a page on this device whose redirect comes back to the host over a tunnel, a device code to enter, or a code to paste. A login that expired can be linked again or unlinked. The same flow signs the host's GitHub CLI in for reviews and pull requests, and Host setup checks that git knows your name and email.

<img src="docs/assets/readme/accounts.webp" alt="Accounts page with ChatGPT, Claude and OpenRouter accounts, quota bars and an expired login" width="100%">

### A native session for every agent

A real GUI for the omp transcript: streaming markdown, rich tool cards (diffs, bash with ANSI colours, search, todos, subagents, web, images) and thinking blocks. Mermaid diagrams, math and SVG render in the transcript, in documents and in the preview of the `.svg`, `.mmd` and Markdown files the agent writes (drawn on this device, expandable, copyable and downloadable). When the agent asks, its question becomes a card you answer with a click or `1`–`9`, with each option's trade-off written inside its button. The card starts with what the agent wrote just before asking, so you read the why without scrolling back (on the phone, in the Inbox and on board cards too), and a set of questions shows "Question 2 of 3" with **Back** (or `←`) to change an earlier answer, as in omp. omp's form asks (omp 18.18 and later ask with one form) come the same way, one card per field: choices with the agent's preselection marked ★, your own answer under Other…, text fields with their value filled in and omp's checks, and the form's own text (its intro, notes, tables, diagrams, highlights and pictures) on the card of the field it leads to. You never lose what you answered: **Skip question** (`S`) leaves one unanswered, **Send answers so far** ends the form with what you gave, and **Dismiss form** asks before it throws answers away. omp 19.4's decks of yes / no cards come as cards you swipe or drag right or left (or tap a side, or press `←` / `→`), with Skip, Undo and a note for the agent on any card (omp 19.7 and later). Wherever you answer in your own words you can also dictate, with **Rambler** if you like, and an answer you send mid-sentence waits for your last word. `Enter` sends, or steers the running turn, and `Alt+Enter` queues a follow-up, with an editable queue, a `/` palette covering omp's commands and your own, `@` file search, and attachments of any kind: images go inline, and PDFs, documents, videos and every other file upload to the host for the agent to read (on your phone too). Steers you send while the agent works reach it together at its next step, not one at a time. Large pastes become a compact attachment, and from omp's threshold on you choose, as in omp, between an attachment block, a file the agent reads on demand, or inline text. Whatever you type stays put: drafts, pasted images and attachments survive switching agents and restarts until you send them. Dictation tools type and paste into every text field, Whisper-based ones on Linux included. With more than one host, the session header shows which host the agent runs on.

- **Find** (`Ctrl+F`) searches the whole transcript, tool output included, and Past sessions searches the text of every session on the host.
- **Code you can read.** When the agent runs Python or JavaScript in omp's eval tool, the code shows as a card with its language, syntax colours and line breaks as written (long code folds, Copy), with the output and any screenshot under it; a long or multi-line bash command shows whole in the same kind of card.
- **omp's script view.** A shell command the agent runs reads the way omp's own terminal shows it: one row per statement in omp's readable form (`a = (awk …)`, `print(f"…")`), the statement running now marked ▶ with everything else dimmed, failed ones marked × with their exit code, how long each took and the values it set (`‹ d = "" ›`), then the output's last lines and the run time against the deadline (`21.0s/1m30s`). A script handed to another shell (`ssh host '…'`, `bash -c '…'`) shows its statements one level in, as omp draws them. **Raw** shows the command as written. Earlier calls and past sessions get it too, from the trace omp saved (omp 18.17 or newer, agents on the 0.9.7 bridge; omp 19.4 needs the 0.9.8 bridge and saves no values, so a call read back shows none).
- **Copy as Markdown.** Every agent message has a copy button in its header that copies the whole message as Markdown, text written around tool calls included.
- **Back to the last message, and message by message.** Scrolled up, a second pill next to **Jump to latest** takes you to the start of the agent's last message or your last prompt, whichever is newer, past the wall of tool calls after it. Beside it, **⌃ Agent ⌄** and **⌃ You ⌄** step from wherever you are to the start of the previous or next message of the agent or your own, loading earlier history as you go (`Alt+↑` / `Alt+↓`, with `Shift` for your messages); in the subagent viewer and on the phone too.
- **omp's quick commands.** Type `!ls` in the composer and it runs in the agent's folder as it does in omp's terminal, its output added to the agent's context; `!!git status` keeps the output out of it, and `$ code` / `$$ code` run Python in omp's kernel. The composer shows which one you typed before you press Enter, runs it at once even while the agent works, and every run, also one typed in the terminal, shows in the transcript as yours ("You ran", "not in context" for `!!` and `$$`), with the output in colour. Agents started before this version need a restart to load the TeleFlock bridge that runs them.
- **Errors say what happened.** A failed request shows its message and status, a provider refusal shows its category and explanation (for example a cyber safety refusal) with what to do next, and omp's warnings (extension notices, fallbacks, configuration problems) appear in the transcript where they happened.
- **omp's own prompts.** A request to change a setting becomes an approval card (**Always for this session**, **Allow once**, **Deny**), and omp's other confirmations, such as reporting a tool issue or "Exit plan mode?", become Yes/No cards; answer in the app or in the terminal, whichever comes first. An agent waiting for you in the terminal, for example in omp's interactive console, shows as Needs you with what the terminal shows and **Answer in terminal**; so does a settings approval of an agent whose omp still runs a TeleFlock bridge older than 0.9.0's (restart it to answer in the app).
- **Dictation on your computer.** Dictation runs on your computer: pick a speech model in Settings → Dictation (Parakeet TDT 0.6B v3 recommended), download it once, and the mic in every composer and answer field works offline, your words appearing while you speak; the phone keeps Android's speech recognizer. **Rambler** (off by default) has a model on the host turn what you said into one clear prompt once you stop dictating, with your raw words one tap away. It is told the session's newest messages, or in Dispatch what the repository is, so it knows which word you meant and what "the second one" is. A microphone the system blocks for TeleFlock (one Deny click is enough) says so, with a button to the exact setting that unblocks it.
- **Artifacts.** The agent can present what it made for you to read, watch or keep: an HTML report with charts and tables, a Markdown document, a diagram (SVG or Mermaid), an image, a PDF, audio or video, code, a table, or any other file to save as it is. It shows as a card in the chat and opens beside the session (full screen on a phone), every version kept, and a notification in the Inbox and the bell, unread until you open the document, opens it from anywhere. PDFs show page by page on every platform (Android too), audio and video play in the app, and a large file arrives in pieces with its progress shown. Pages run sandboxed: they can't read or change TeleFlock or your files, and their own requests are blocked (on Android they show without their scripts).
- **The TeleFlock Browser.** A browser in the desktop app with a profile of its own, so your logins stay, shown on its own page, beside a session or full screen. It continues where it left off: your tabs and your sign-ins, including the ones that last only while the browser runs, survive it restarting. Agents use their own browser on the host unless a task needs your signed-in sessions or you tell them to use yours. Let an agent use it from the session ("Let ‹agent› use my browser"), or let the agent ask: you answer **Allow for this session**, **Allow once** (until its turn ends) or **Deny** (on a phone you can deny). An agent drives it with omp's own browser tool, on any host: it can use your tabs, browsing around your wiki or ticketing tool from the page you opened but never closing them, and open its own (Settings → Browser → "Agents can use your tabs"; turned off, only the tabs it opened or you lent it), never another agent's; **Lock for agents** keeps a tab on its page. A banner shows who can control it, and you can take over a tab or detach the agent at any time. In its own window an agent's tabs open in that window, not a new window per agent. It runs your installed Chrome, Chromium, Edge or Brave, or TeleFlock's own browser (Chrome for Testing), which it downloads when you ask; when your organization's policy forbids remote control of the installed browser, TeleFlock says so and offers its own in one click. Settings → Browser picks the engine, whether agents can use your tabs, how many agents may use it at once, and clears cookies, the cache or the whole profile; on Windows, **Sign in to Microsoft with your Windows account** (off by default, your organization's policy first) lets Microsoft sites sign in with the account you use on Windows.
- **The inspector** shows context and subscription left, spend by source and throughput (hover a source to see which models it went to), how far along the turn is and the agent's share of the host's CPU and memory, then the btw side questions, todos, subagents (nested under their parent, finished ones grouped), background **jobs** with their output and a stop button, the session's **documents** (presented ones, plans, reports, handoffs and subagent outputs), changed files, agent chat and the session tree. Every card folds to a one-line summary, and side questions you are done with can be dismissed. A side answer that ends in a message for the agent offers **Send**, and **Ask aside** in the composer gets you an answer without interrupting the agent's turn. **Context X-ray** breaks down what fills the context window and compacts with a focus in one tap.
- **Secrets for agents.** Send an agent a password, a token or a key file from the lock button next to the paperclip (or "Send a secret…" in the palette), or answer when the agent asks for one: a masked field, Reveal, several lines for a key file. The value goes into a file on the host that only you can read; the agent gets its path and uses it from there (`--password-stdin < FILE`), and omp shows the agent and the model a placeholder instead of the value, in its tools' output too. Nothing of it goes into the transcript, the session file, logs or notifications; the inspector lists each secret with its path, Copy path and Delete (omp 19.4 with the 0.9.8 bridge masks the value; older ones get the path alone).

| Ask cards | Approvals |
|---|---|
| <img src="docs/assets/readme/session-ask.webp" alt="Session with an ask card: what the agent said before asking, question 2 of 3 with Back, five answers"> | <img src="docs/assets/readme/session-approval.webp" alt="Session with an approval card for a bash command"> |

**Attached natively, even to big swarms.** TeleFlock follows each omp session through the TeleFlock bridge, an extension running inside omp that streams the session's live events and takes questions, approvals and controls over a private local socket, while `tf-hostd` reads the history straight from omp's session file. A session running dozens of subagents stays live, and a restarted host daemon picks every session up again with the same rows. Sessions are also cached on your devices: reopening one, reconnecting or restarting the app fetches only the rows that changed, over a zstd-compressed link.

### Dispatch: fire tasks into fresh worktrees, or right into a folder

Pick a repository and send tasks like chat messages. omp's tiny model names each one (`offline-board-cache`, which is the agent's name and its branch), and each gets its own worktree and omp agent; they all run side by side. A thread per repo shows every agent's progress live, and you can answer its questions inline and jump to its session, terminal or review. Templates, model presets, model, thinking, plan mode and agent options are set per message, and attachments (images, PDFs, documents, videos, any file) go to the agent with its first message. A task can also be one of omp's commands: `/` opens the same palette as in a session (skills and prompt templates included), and `/plan add a settings page` starts the agent in plan mode on that task; type the task first and put `/plan` in front of it later, the text stays. Ctrl+Z and Ctrl+Shift+Z undo and redo in every composer. Every worktree forks from a freshly fetched `origin/main`. Pick **In this folder** in the repository chip and each task's agent starts right in the repository's own checkout instead, no worktree or branch (agents sent there share its files); **Browse…** in that mode takes any folder, git or not. Put hosts in a **group** and pick **Auto**: each task goes to the host with the most room, counting running agents, CPU and memory and how much of the chosen model's subscription window is left there, and its card says why it went there.

**No repository needed.** Pick **No folder · chat** in the repository chip (or **New chat** in the palette or on your phone) and a task becomes a chat: an omp agent with all its tools and your agent options, in a fresh empty folder TeleFlock makes for it on the host, with no branch, worktree or review. Chats sit on the board like any agent, can be marked done and resumed, and **Delete chat** removes the folder too unless the agent left files in it.

Tasks reach Dispatch from anywhere: **Quick capture** (an optional system-wide shortcut you set in Settings, or the tray) opens a small box over any app to send a task, paste a screenshot or answer the next question, and on Android you can **share** text, links, screenshots or a GitHub issue to TeleFlock. In the TeleFlock Browser, press **Record**, click through the problem and say what you see: after a quick review (trim, cut out anything private, let Rambler tidy what you said) the task lands in Dispatch, or goes to an agent already working, with the video, a timeline of your clicks, pages, typing (passwords never), console errors and failed requests next to what you said at each moment, and key screenshots. Recordings stay on your computer until you send one.

<img src="docs/assets/readme/dispatch.webp" alt="Dispatch in Auto mode: two tasks, one with an image, each sent to the least busy host of the group" width="100%">

### Automations: agents on a schedule, on GitHub events or on call

A host can start an omp agent by itself: a nightly dependency audit, a weekday standup summary, a review of every pull request a teammate marks ready for review with you as reviewer. Each automation has a prompt, a model, agent options, a place to run (a fresh worktree for every run, a worktree of its own that every run continues in, made when you save the automation and made again if it gets deleted; if something else ends up in its folder, runs stop and say so instead of working there; or a folder it runs in as it is) and any number of triggers, modelled on Claude Code's scheduled tasks:

- **Schedule**: cron expressions in the host's time zone; the editor has presets and reads the next runs back in plain English.
- **One time**: a single run at a date and time; the automation turns itself off afterwards.
- **GitHub event**: pull requests, issues or releases of a repository (by default the folder's own). Pick the actions that count, such as opened, ready for review, new commits pushed, review requested, converted to draft or closed, and filters that all have to match: author, requested reviewers, assignees, labels, title, description, branches, draft and merged state, each with equals, contains, starts with, is one of, is not one of or a regular expression, and `@me` for you. The host asks GitHub through `gh` about once a minute, so no webhook or public address is needed; each matching change starts its own run, and in a fresh worktree a pull request's run starts on the pull request's branch.
- **API**: `tf-hostd fire <automation> --text "…"` starts it from a script, CI or an alert, on the host or over SSH.

What started a run (the pull request's details, or the text sent with it, also from **Run now with text**) reaches the agent after its prompt, marked as data rather than instructions. A scheduled run whose previous agent is still busy is skipped instead of piling up, at most 20 event runs an hour start per automation, and a run missed while the host was off can catch up once. `tf-hostd` runs the triggers itself, so no app needs to be connected. The host remembers every worktree an automation made, so Cleanup can gather them under it.

<img src="docs/assets/readme/automations.webp" alt="Automations page with three scheduled agents and their recent runs" width="100%">

### Subagents and agent chat

When omp fans out, TeleFlock shows the swarm live: each subagent's own estimate of how far it is (**% done**) and the time it has left, its context meter, tool count and cost, with finished ones collected in a group you can open. Subagents started by other subagents sit under their parent at any depth, and each parent's line ("3 subagents · 2 running · 1 failed") folds them. Open any of them in the full-height **subagent viewer** to read its transcript as it streams, message or steer it, retry, kill or revive it (`[` / `]` step through the tree). When agents talk to each other over omp's IRC, the messages appear as **chat bubbles** in the transcript, and the **message board** collects every message of the session's agent tree, between subagents and from a nested orchestrator to its workers too, with search and a filter by agent; write to one subagent or to all running ones from it. A message to an agent busy with a long tool call reads **queued** until it takes the message in, then **delivered**. The board's **Graph** tab draws the orchestration: the agent tree, silent workers included, and who @mentions whom (arrows by count, `@all` posts), replayed post by post on a timeline or followed live.

omp 19.3 and later also let agents of different omp sessions on one host write to each other (omp's **agent mesh**, `agent://<pid>`). TeleFlock names the other agent instead of its process number, marks it as an agent on this host and opens its session from the message; it says what became of each message in words: queued until that agent finishes its current step, refused because omp's 20 messages per 10 minutes are used up, or not delivered because no such instance runs. **Agent mesh** (command palette, or the link on the message board) shows every conversation between the host's sessions once, which agents are in the mesh and why one isn't (its `task.crossInstance` setting is off, say), and a graph of who wrote to whom.

| Agent chat in the transcript | Subagent viewer |
|---|---|
| <img src="docs/assets/readme/session-irc.webp" alt="Agent chat bubbles between the main agent and its subagents"> | <img src="docs/assets/readme/subagent-viewer.webp" alt="Subagent viewer drawer with a subagent's live transcript"> |

### Usage, limits and Flock Wrapped

Every agent's spend counts its subagents and the advisor too, alongside a live tokens-per-second meter. The **Usage** page reads omp's own usage index on each host, kept up to date by the host, so the history is complete and the same on every device: spend and tokens per day or hour in your time zone, by model, provider, project and agent type, with cache hit rate, error rate, speed per model, top tools, longest sessions, streaks and records. Subscription prices are shown as API-equivalent estimates. **Subscriptions & limits** reads the quota windows of every account omp is logged into, with reset countdowns and a projection from your pace over the last 5 minutes (a reading about every minute while agents work) that warns before you hit a limit. **Flock Wrapped**, opened from the Usage page, turns your week into one card (unattended hours, agents run, lines changed, pull requests merged, the longest overnight streak, the fastest model) that you can save or copy as an image.

<img src="docs/assets/readme/limits.webp" alt="Usage page, Subscriptions and limits section with pace projections" width="100%">

### Review and ship

A diff viewer (unified or split) for any worktree. Images, video, audio and PDFs in it show as themselves, before and after for a changed file, instead of "Binary file". From there you commit (✨ let the tiny model draft the message, or ask the agent), push, open a PR (✨ title and description), watch the checks and merge. When checks fail, **Make it green** has the worktree's agent run omp's `/green` (fix, push, repeat until the checks pass); when the branch conflicts or falls behind, **Rebase and resolve** hands that to the agent. A ship stepper shows where the worktree stands and its next step, and Review cards on the board show that next step too.

<img src="docs/assets/readme/review.webp" alt="Review screen with file list and split diff" width="100%">

**Asked for a review?** Switch on review requests for a repository in Settings → Pull requests, and when someone asks you to review a pull request there, an agent of yours reviews it first: in a worktree of its own it reads every changed file where it is used, runs the checks that cover it, and then shows you the pull request with its verdict and its findings, each under its line in the diff. You have the last word. **Approve on GitHub** marks the agent done and removes its worktree. What you want changed, picked from the findings or in your own words, your agent pushes to the pull request's branch itself and shows you again; the author is asked nothing. A pull request with code from outside, from someone who can't push to the repository, waits for your tap, and its code is only read, never run.

<img src="docs/assets/readme/review-request.webp" alt="A pull request somebody asked you to review: what your agent found on the left, two findings picked to be changed, one of them under its line in the diff" width="100%">

### Hosts you don't have to babysit

- **Move an agent to another host.** "My laptop is going to sleep": the branch is pushed, uncommitted changes and the session (subagents and documents included) are carried over, and the agent resumes on the other host in its worktree. If any step fails, nothing is half-moved.
- **Make this host like that one.** Copy omp settings, model roles and MCP servers from one host to another after a preview of every difference (omp ≥ 18.13.3 on both); sign-ins can come along, each with its own consent, encrypted between the two hosts.
- **Clean up.** A page per host lists every worktree, grouped by the agent it belongs to (the worktrees its subagents made included) or by the automation that made it, with its pull request state, age, size, changes and when it was last really used, removes merged and stale ones in bulk with the usual safety checks (a worktree with changes needs force, a locked one is refused, branches are kept, and each one is checked again right before it goes), and runs omp's storage cleanup without touching sessions. An automation's group deletes all of its worktrees at once with the same checks, keeping the worktree of its own while the automation still runs in it. The host keeps the report fresh by itself, below the agents' work and incrementally (only worktrees and folders that changed are looked at again), so the page opens with a current report at once. The board warns when a host runs low on disk. Shells nobody uses (no agent in their workspace, nothing running, no input or output for a day) close by themselves, except on Windows hosts and in shells that run background jobs inside themselves (nu, PowerShell, elvish, xonsh); with that switched off, they wait on the page for one tap.
- **Stays responsive under load.** When agents hammer a host with test runs, TeleFlock's host service, the SSH server and Tailscale keep running above the agents' work (systemd CPU and I/O weights where the host has them, a higher process priority elsewhere), so the app, SSH and Tailscale stay responsive; the host card says what it could raise.
- **Tools stay current.** Every host keeps omp and herdr up to date by itself, and Host setup offers one-tap fixes for whatever is missing.

### Forwarding: let one host use another

An agent on your remote dev box can use your own computer: run a command there, open a shell, call a tool such as `agent-browser` by its plain name so the browser opens headed on your screen, or reach a port there such as a browser's DevTools. Save a **forward** on the Forwarding page: the host whose agents and shells use it, the host they use, and what it offers (a shell and commands, tools by name, port pairs). On the first host, `tf-forward laptop -- <command>` runs a command on the other one with its output and exit status, `tf-forward laptop` opens an interactive shell, and forwarded tools run by name in every agent TeleFlock starts. The page shows the exact commands to copy and a ready-made instruction for an agent.

The hosts never reach each other: the TeleFlock app connected to both relays, so a forward works while that device runs and is connected to both hosts (a server and your laptop, or a WSL distro and its Windows machine). A forward is off until you save it and is kept on the device that relays it, and the page lists everything using it right now, with **Stop**. Everything on the first host, its agents included, can then run commands as you on the other one; the editor says so before you save. A forwarded program with a window opens it in the desktop session you are logged in to on a Linux computer (0.8.1 and later), and on macOS and Windows when TeleFlock on that computer started its host service (not over SSH from another device).

<img src="docs/assets/readme/forwarding.webp" alt="Forwarding page: two forwards between two hosts with their status, a port warning, and three connections in use with Stop" width="100%">

### A real terminal when you need it

xterm.js attached to any herdr pane, in **Fira Code** with **Nerd Font** icons. Beside it, **Running panes** lists every pane on the host, shells and agents, with the program running in each (`vim`, `bun run dev`, `htop`); opening one attaches to the existing pane instead of starting a new shell. It supports control or observe mode with take-over, search, tabs, `localhost` preview tunnels (on Android in a window of their own), and an extra-keys row on phones. Paste or drop any file (an image, a video, a PDF…) and it is uploaded to the host and its path pasted, so omp in the pane attaches it as it would in a local terminal.

<img src="docs/assets/readme/terminal.webp" alt="Terminal attached to an omp pane in herdr, with the list of running panes beside it" width="100%">

### Wall

**Wall** fills a big monitor with a 2×2 or 3×3 grid of live transcripts that fills itself with whoever needs you or is working, and you can answer from any tile.

### Themes

Settings → Appearance has seven themes: TeleFlock (the default), **Daylight** (light), **High contrast**, **Nord**, **Dracula**, **Catppuccin Mocha** and **Gruvbox**; the terminal palette and code highlighting follow the theme, and each device keeps its own unless you sync settings. Write your own in CSS: start from any theme with every variable listed, edit it with a live preview, and import or export `.css` files. On Linux a theme with a translucent `--color-bg` lets your desktop show through the window; the seven built-in ones are solid. A new custom theme sticks only once you press **Keep**, and if one ever leaves TeleFlock unreadable, `Ctrl+Alt+Shift+T` brings back the default.

<img src="docs/assets/readme/themes.webp" alt="Settings, Appearance in the Daylight theme: the list of pages, seven themes, New theme, Import and Animation" width="100%">

### Settings

**Settings** has two halves: what this computer or phone keeps for itself (appearance, notifications, new agents, dictation, the browser, updates) and what each host keeps for all your devices and agents (what agents may do, what happens when they stop or ask, pull request feedback, review requests, alerts and push, cleanup, omp). Every page says where it is saved. The search at the top (`/`) finds a setting by what you would call it ("dark mode", "sound", "do not disturb") and opens it; `Ctrl+K` finds the same ones.

**Settings → Sync** gives all your computers the same settings, and all your phones a set of their own, through a host you choose: change the theme, a template or a dictation word on one and the others follow, also after a while offline. It is off until you turn it on. Hosts and how you sign in to them, passwords and keys are never part of it; the page lists what is.

### In your pocket

The phone layout is built for one thumb: **Flock · Inbox · Dispatch · Terminal · More**. Flock home puts what needs you first, with each option's trade-off on the card. Sessions swipe between agents, and a Next chip jumps to the next one waiting. The composer's mic dictates through Android's speech recognizer (with **Rambler** on in Settings → Dictation, your ramble becomes a clean prompt first), and anything shared to TeleFlock becomes a task. **Keep me posted** (the bell on Flock home, or the Quick Settings tile) keeps TeleFlock connected in the background so agents can tell you they're done or have a question, with only a silent, minimized notification while it's on; off, TeleFlock disconnects 30 seconds after you leave it and nothing runs in the background. **Tailscale in TeleFlock** (Settings → Connections) signs the app itself into your tailnet, with the browser or an auth key: no Tailscale app, no VPN, connected only while TeleFlock is open.

<img src="docs/assets/readme/phones.webp" alt="Four phone screens: Flock home, a question, a multi-select question with the Next chip, the inbox" width="100%">

### Notifications that find you

When an agent needs you, you get a notification you can act on: a Windows toast with buttons and inline reply, an Android notification with actions and inline reply (while TeleFlock is open, or closed with **Keep me posted** on), and native notifications on Linux and macOS. The host notices which of your devices you are using and notifies that one first, then the others if nobody answers. A phone only alerts you when an agent needs you: a question, an approval, a plan, a sign-in, or an error that stopped it. Everything else waits in the Inbox and in Activity, and finished turns can be switched on. Once a question is handled anywhere (a card, a notification, another device or the omp TUI itself), its notification disappears everywhere. With no app connected at all, the host can push to [ntfy](https://ntfy.sh), Pushover or a webhook of your own, which also reaches an iPhone. The **Inbox** holds what needs you first, then unread updates (finished agents, documents an agent presented, …); desktop also has a tray icon with a live badge, per-agent mute and quiet hours.

### Updates

The app finds new versions on GitHub releases by itself: shortly after launch, about every hour while it keeps running, and when you come back to it after 20 minutes or more. A check you start yourself (Settings → Updates and help) installs at once. An automatic check downloads and verifies the package in the background and shows "TeleFlock vX is ready" with **Restart now**. By itself it installs only while you are away: nobody has touched the computer for 5 minutes, or it is locked, and nothing uses the app, such as an agent in the TeleFlock Browser, a recording or a forward between hosts (on a Linux desktop that doesn't report idle time: once the window has been out of the front for 20 seconds). The app then comes back as you left it: on the same page, in the tray if it was there, and without taking the focus. Before the app restarts for an update or quits, every window saves what you were typing. After an update, **What's new** shows the release notes of every version you skipped, once; Settings → Updates and help and the palette open them again.

| Platform | How it updates |
|---|---|
| Windows | Downloads the signed installer, installs it with a progress window (no prompts) and relaunches, at once when you ask, otherwise while you are away |
| Linux AppImage / .deb | Downloads the signed package. The AppImage is replaced and restarted while you are away (also when the app quits); the .deb install needs your password, so it always waits for **Install** |
| Android | Downloads the APK, checks its checksum and signing certificate, then Android asks you to confirm |
| macOS | Tells you a new version is out and opens the download (the CI-built app is not signed for auto-install) |
| Arch | Through pacman / the AUR, like any other package |

Desktop packages are verified against the release signing key and the release version before anything is installed. Turn automatic updates off in Settings → Updates and help.

### GitHub and GitLab

GitHub, through the GitHub CLI (`gh`), is the primary and complete target. Repositories on GitLab (gitlab.com or a self-managed instance) work through the GitLab CLI (`glab`), reduced where GitLab differs. TeleFlock picks the forge per repository from its remote, so one host can hold both.

| | GitHub (`gh`) | GitLab (`glab`) |
|---|---|---|
| Which repositories | github.com, GitHub Enterprise hosts gh knows | gitlab.com, self-managed hosts glab knows (or named `gitlab…`) |
| Cards: merged or closed, offer to delete the worktree | ✓ | ✓ merge requests (`!12`) |
| Review → Ship: open | pull request (draft, base) | merge request (draft, target branch) |
| Ship: checks | check runs and statuses | the head pipeline's jobs |
| Ship: merge | merge, squash or rebase, pinned to the head you saw | merge or squash, pinned (`--sha`); the project's merge method decides the rest, no rebase merge |
| Make it green / Rebase and resolve | ✓ (omp's `/green`) | ✓ (a prompt that watches `glab ci`; omp's `/green` knows only GitHub Actions) |
| Cleanup: delete merged and closed worktrees | ✓ | ✓ |
| Pull request review (present, changes, checks, merge order, merge) | ✓ reviews and review decision, auto-merge | ✓ approvals (n of m), merge when the pipeline succeeds; stacks by target branch only |
| Review requests: an agent reviews first | ✓ when you are asked by name | not yet |
| Automation triggers | pull requests, issues, releases; who may start a run by author association; ETag polling | merge requests, issues, releases (no drafts or pre-releases); by role in the project; polled by time window |
| Flock Wrapped: merged | your merged pull requests | your merged merge requests |
| Quick capture and Share | issue and pull request links | issue and merge request links |
| Plugins from a git source | `github:user/repo`, URLs | `gitlab:group/project`, URLs |
| Host setup: install the CLI | ✓ | ✓ (Linux, macOS) |
| Host setup: sign in from the app | ✓ | ✓ browser sign-in (glab 1.90 or later); a self-managed host without an OAuth app for glab needs a token in a terminal |
| git over HTTPS through the CLI's sign-in | ✓ | ✓ |
| git name and email suggested from the account | ✓ | GitHub only |

### And more

Command palette (`Ctrl+K`) with a one-line description for every action, an activity feed with a report on your time away, agent templates, worktree and agent wizards with a remote folder browser, past sessions and resume, offline-first cached state, and the built-in demo host.

## Install

Grab the files from the [latest release](https://github.com/studioplascode/TeleFlock/releases/latest). Every package has a `.sha256` next to it.

| Platform | File | Notes |
|---|---|---|
| **Windows 10/11** (x64) | `TeleFlock_<version>_x64-setup.exe` | Per-user install, no admin. Needs WebView2, which Windows 11 includes. |
| **Android 7+** (arm64) | `TeleFlock_<version>_universal.apk` | 64-bit ARM phones and tablets (arm64-v8a). Allow installs from this source. Grant notifications on first launch; for alerts while the app is closed, turn on **Keep me posted** (the bell on Flock home, or its Quick Settings tile) and allow the battery-optimisation exemption it offers in Settings. Updates need the "install unknown apps" permission once. |
| **Debian / Ubuntu** (x64) | `TeleFlock_<version>_amd64.deb` | `sudo apt install ./TeleFlock_<version>_amd64.deb`. Debian 12+, Ubuntu 22.04+. |
| **Other Linux** (x64) | `TeleFlock_<version>_amd64.AppImage` | `chmod +x` and run. Needs glibc 2.35 or newer (distros from 2022 on). Registers `teleflock://` links on first launch. |
| **Arch Linux** (x64) | `teleflock-bin-<version>-1-x86_64.pkg.tar.zst` | `sudo pacman -U teleflock-bin-…pkg.tar.zst`. The PKGBUILD is in [`packaging/arch/`](packaging/arch/PKGBUILD). |
| **macOS 11+** (Apple silicon + Intel) | `TeleFlock_<version>_universal.dmg` | Not notarized, so see below. |

<details>
<summary><b>macOS first launch (Gatekeeper)</b></summary>

The app is ad-hoc signed but not notarized, so macOS blocks it the first time:

1. Drag TeleFlock to Applications and open it once. macOS says it can't be verified.
2. Open System Settings → Privacy & Security, scroll down and click **Open Anyway** (on macOS 14 and older you can instead right-click the app → **Open**).

Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/TeleFlock.app`.
</details>

**iOS** is not offered: without the paid Apple Developer Program an app can only be sideloaded with a 7-day signature, and iOS would also suspend the live host connection in the background. Push notifications through ntfy, Pushover or a webhook (see [Notifications](#notifications-that-find-you)) reach an iPhone.

## Set up a host

On the machine that runs herdr and omp:

1. **Make it reachable.**
   - **Tailscale SSH** (recommended for remote hosts): run `sudo tailscale set --ssh` and make sure your tailnet policy lets your devices SSH to this host as your user. If the policy uses `check` mode, TeleFlock shows an **Open browser** card to finish the login. On Android the Tailscale app is optional: sign TeleFlock itself in under Settings → Connections (an untagged auth key or the browser sign-in makes it your device, so the same policy applies; a tagged key acts as its tags and needs its own SSH rule).
   - **Any OpenSSH server** works too: open **Advanced: authentication** in the host dialog and pick **Private key** or **Password**. The secret stays on that device, readable by your user only, and is sent only to that host. The host's key is shown for you to confirm on the first connect.
   - On the desktop, **Local** uses herdr on the same machine, and on Windows **WSL** uses a WSL distro.
2. **herdr and omp** (omp ≥ 18.12). You don't have to install them first: **Host setup** installs whatever is missing, and from then on the host keeps both current.
3. **In TeleFlock:** **Add host** (first launch, or **Add host…** in the host pill of the title bar), pick the kind, **Test**, then **Add host**. The test looks for herdr and omp the way the host daemon will and says what Host setup can install. TeleFlock deploys its host daemon, `tf-hostd`, to `~/.teleflock/` and connects.
4. **Host setup** (on the Hosts page, which opens it by itself while items are open) offers one-tap fixes, each explained by what goes wrong without it, and each runs only with your consent: installing omp, bun, herdr, gh, git and ffmpeg; herdr's omp integration (accurate working/blocked/idle states, with an update when it is outdated); the **TeleFlock bridge for every session** (recommended: TeleFlock follows and controls every omp session, including ones you start by hand); signing the GitHub CLI in; setting the git name and email; and, on Linux with systemd, moving herdr out of a login session that would take every agent down when it ends.

**WSL:** Windows stops a WSL distro about 15 s after the last Windows program using it exits, and every agent inside stops with it. TeleFlock keeps the distro running while the app runs. For agents that keep working after you quit TeleFlock, add this to `%UserProfile%\.wslconfig` and run `wsl --shutdown` once:

```ini
[general]
instanceIdleTimeout=-1
```

## How it works

```mermaid
flowchart LR
  subgraph devices["Your devices"]
    desk["TeleFlock desktop<br/>Windows · Linux · macOS"]
    phone["TeleFlock phone<br/>Android"]
  end
  subgraph host["herdr host"]
    hostd["tf-hostd<br/>(deployed by the app)"]
    omp["omp TUIs in herdr panes<br/>(+ TeleFlock bridge)"]
    files[("omp session files")]
    herdr[("herdr server")]
    gh["GitHub (git · gh)"]
    tiny["omp workers<br/>(tiny model role)"]
  end
  push["ntfy · Pushover · webhook"]
  desk -- "SSH · Local · WSL<br/>(zstd, cached deltas)" --> hostd
  phone -- "SSH" --> hostd
  omp -- "bridge: live events, dialogs, controls" --> hostd
  files -- "history" --> hostd
  hostd <-- "local API: state, panes, restarts" --> herdr
  hostd --> gh
  hostd -- "naming, drafts, Rambler" --> tiny
  hostd -. "when no app is connected" .-> push
```

- omp keeps running as its normal TUI inside herdr, so herdr's state tracking and the real terminal keep working.
- The app's Rust core uploads and starts a small host daemon, `tf-hostd`, over SSH (or locally), and speaks one protocol to it whatever the transport. All your devices share that daemon; when they run different app versions, the host keeps the newest `tf-hostd`.
- `tf-hostd` follows each omp session through the TeleFlock bridge, an omp extension that streams the session's live events (messages, tools, subagents at any depth, questions and approvals) over a private local socket and carries every control back, while the history comes straight from omp's session file. Sessions started without the bridge fall back to a private collab guest on a loopback relay, and while neither delivers (a room that ended or can't be joined) the transcript keeps following omp's session file. A watchdog on the host compares each transcript with omp's session file and repairs one that fell behind.
- `tf-hostd` is also the host's caretaker, with or without an app connected: it watches herdr and restarts it, brings agents back after crashes and reboots, resumes agents after usage limits, moves a refused turn to your fallback model, answers questions you delegated, runs automations, closes idle shells, keeps omp and herdr up to date and sends push notifications. On Linux with systemd it and the herdr servers it starts run in scopes of their own, so the SSH login that started them can end without taking the agents down.
- Each device keeps the sessions it opened in a compressed cache; reopening, reconnecting or restarting sends what the device holds, and the host answers with only the missing or changed rows.
- herdr is driven through its local API; git and `gh` run on the host for review and shipping. AI naming and Rambler run short `omp` calls on the host with the `tiny` role (Rambler can use `smol` or `default`); Rambler's one call when you stop dictating finds an omp process the host started, and kept warm, while you spoke.
- Hosts never talk to each other. Moving an agent, copying settings from one host to another and forwarding go through the app connected to both; a forward's bytes travel host → app → host over the same links, with flow control per stream. An agent using your TeleFlock Browser reaches it the same way: its DevTools connection goes from a loopback port on its host over that host's link to the app.
- The UI is React, rendered by the system webview through Tauri 2. Desktop and Android share all of it.

Details: [`docs/architecture.md`](docs/architecture.md) · spec: [`docs/spec.md`](docs/spec.md) · bridge protocol: [`docs/bridge-protocol.md`](docs/bridge-protocol.md) · feature coverage: [`docs/coverage.md`](docs/coverage.md).

## Build from source

Toolchain, signing and every command are in [`docs/build.md`](docs/build.md).

```bash
bun install
bun run dev                  # UI with the demo host: http://127.0.0.1:1420/?demo
cargo test --workspace && bun test && bun run typecheck
bun scripts/omp-watch.ts     # what changed in omp since TeleFlock last matched it (docs/research/omp-watch.md)
scripts/build-windows.sh     # → dist-release/TeleFlock_<v>_x64-setup.exe (cross-compiled, NSIS)
scripts/build-android.sh     # → dist-release/TeleFlock_<v>_universal.apk (signed)
scripts/build-linux.sh       # → dist-release/ .deb + AppImage + Arch package (in a container)
```

macOS is built on GitHub's macOS runners (`.github/workflows/macos.yml`), and releases come from `scripts/release.sh`.

## Repository

| Path | What |
|---|---|
| `crates/tf-proto` | Wire protocol, the single source of truth (TypeScript generated into `src/core/gen` by `scripts/gen-proto-ts.sh`) |
| `crates/tf-hostd` | Host daemon: bridge server, session feeds, state, herdr client, recovery, automations, ops |
| `crates/tf-collab` · `crates/tf-herdr` | omp session replica and collab protocol · herdr API client |
| `crates/tf-transport` · `crates/tf-client` | SSH / Local / WSL transports · the app's core engine |
| `crates/tf-devserver` | Browser bridge to the app core (token-protected) |
| `src-tauri/` | Tauri 2 shell: tray, notifications, quick capture, deep links, self-update; Android Kotlin plugin |
| `host/teleflock-bridge/` | omp companion extension |
| `src/` | React UI: `core` (transports, stores, demo host), `design` (design system), `features/*` |
| `packaging/` · `scripts/` | Linux release build container, Arch PKGBUILD · build, release and lab scripts |
| `docs/` | Architecture, spec, coverage, build, research notes |

## Credits

- [Tauri](https://tauri.app) (MIT / Apache-2.0) for the app shell, its plugins (updater, deep link, single instance, global shortcut, log) and [`tauri-plugin-snap-layout`](https://crates.io/crates/tauri-plugin-snap-layout).
- [xterm.js](https://xtermjs.org) (MIT) for the terminal.
- [Fira Code](https://github.com/tonsky/FiraCode) by The Fira Code Project Authors, [SIL Open Font License 1.1](src/assets/fonts/fira-code/LICENSE).
- [Nerd Fonts](https://www.nerdfonts.com) Symbols Only v3.5.1 by Ryan L McIntyre, [MIT](src/assets/fonts/symbols-nerd-font/LICENSE); the bundled icon sets keep their own licenses, listed in [its README](src/assets/fonts/symbols-nerd-font/README.md).
- [React](https://react.dev), [Radix UI](https://www.radix-ui.com), [Tailwind CSS](https://tailwindcss.com), [Lucide](https://lucide.dev), [Motion](https://motion.dev), [zustand](https://github.com/pmndrs/zustand), [russh](https://github.com/Eugeny/russh), [tokio](https://tokio.rs) and the rest of the dependency tree in `package.json` and `Cargo.lock`.
- [omp](https://github.com/can1357/oh-my-pi) and [herdr](https://herdr.dev), which do the actual herding of agents.

## License

[MIT](LICENSE) © 2026 Studio Plascode
