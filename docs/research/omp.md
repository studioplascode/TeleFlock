# omp surface map for TeleFlock (omp 18.12.3)

Phase A research: what a user can do in omp, and how TeleFlock can reach each item remotely.
Written by ResearchOmpSurface. The collab wire protocol itself is out of scope here; it is covered in `docs/research/omp-collab.md` (written by ResearchOmpCollab).

**Evidence tags**
- `[observed]`: I ran it, in the lab herdr session `tf-lab-omp` or with read-only CLI calls on this host.
- `[source]`: I read it. Paths are relative to `.research/omp-src/package/src/` unless they start with `pi-tui/`, `pi-wire/` (both under `.research/omp-src/`), `omp://` or `~`.
- `[inferred]`: my conclusion, not verified.

Samples live in `docs/research/omp-samples/`; there is an index at the end.

---

## 0. Decisions and top findings

1. **Recommended backbone: collab guest + a TeleFlock companion extension, with herdr injection as the fallback.**
   - **The TUI stays in the herdr pane.** That keeps herdr state tracking and the real terminal working.
   - **Collab carries the data plane:** entries, events, approvals and ask, and subagent chat, kill and revive.
   - **A per-process extension handles structured control** that collab and the TUI lack. TeleFlock loads it with `omp -e <tf-bridge.ts>`, and it touches no global config. It covers model, thinking, fast/slow, the follow-up queue, rename, compact, abort, tree navigation, branch, and plan-review answers. **This was proven in the lab** (§9.3).
   - **Slash injection through herdr is the fallback** for sessions TeleFlock did not launch.
   - **RPC is rejected as the backbone.** A second process cannot attach to a live TUI session: the session ownership lease forks it into a sibling file (§5.6, §9).
2. **Slash injection works but is fragile.** All of the following were `[observed]`:
   - An unknown slash command such as `/thinking` is **sent to the model as a prompt**.
   - Autocomplete **eats the Enter** when an argument isn't typed exactly as the completion.
   - Overlays (`/session`, `/btw`, `/context`, selectors) **swallow the next injected input**.
   - herdr refuses `agent prompt` while omp is blocked.
   - Esc-abort moves queued follow-ups **back into the composer**.
3. **Several capabilities are selector-only in the TUI**, with no argument form: `/model`, `/tree`, `/branch`, `/resume` (with no argument), `/settings`, `/agents`, `/hub`. Use these instead:
   - **Model:** `/switch <provider/id[:level]>` changes the model for the session only.
   - **Thinking:** `/effort <level>`.
   - **Tree and branch:** only the extension (`navigateTree`/`branch`) or RPC (`branch`/`get_tree`) can do these non-interactively.
4. **`/plan` swaps to the `plan` model role.** On this host that is `anthropic/claude-opus-5-5:max`, an expensive model. It is a 3-state toggle (on → paused → off) `[observed]`.
5. **What herdr reports:**
   - **States:** `working`, `blocked` and `idle`; never `done`.
   - **`blocked`** comes only from the ask tool, tool approvals, a persistent retryable provider error, or an extension-emitted `herdr:blocked` event.
   - **Not reported as blocked:** plan review, the goal menu, hook confirms, and the "Exit plan mode?" confirm (§8).

---

## Lab session recipe (`tf-lab-omp`)

The default herdr session was never mutated. Every mutating command used the wrapper below, which points at the lab socket.

```sh
# start a private herdr server (I ran this as a long-lived service; ResearchHerdr recommends:
#   cd ~ && setsid -f herdr --session tf-lab-omp server </dev/null >/tmp/tf-lab-omp.out 2>&1 )
env -u HERDR_SOCKET_PATH -u HERDR_PANE_ID -u HERDR_TAB_ID -u HERDR_WORKSPACE_ID -u HERDR_ENV \
  herdr --session tf-lab-omp server
# wrapper /tmp/tf-lab-omp/h : forces the lab socket, drops inherited pane ids
exec env -u HERDR_PANE_ID -u HERDR_TAB_ID -u HERDR_WORKSPACE_ID \
  HERDR_SOCKET_PATH=/root/.config/herdr/sessions/tf-lab-omp/herdr.sock herdr "$@"
# workspace in a scratch git repo
mkdir -p /tmp/tf-lab-omp/work && git -C /tmp/tf-lab-omp/work init
h workspace create --cwd /tmp/tf-lab-omp/work --label omp-lab      # → w1:p1
h agent start lab1 --kind omp --pane w1:p1 -- --model openai-codex/gpt-6-luna --thinking low
# stop: herdr session stop tf-lab-omp
```

**Lab model.** The `tiny` role is `openai-codex/gpt-6-luna:low` (`omp config get modelRoles --json`) `[observed]`. All lab prompts used it, except the one accidental `/plan` model swap, during which no prompt was sent.

**Codex capacity.** Codex returned `turn_rate_limit_exceeded` several times. omp retried automatically (up to 10 times) and showed `Retrying (n/10)…` in the TUI `[observed]`.

---

## 1. Slash command catalog

### 1.1 Dispatch mechanics `[source]`

- **Parsing:** `parseSlashCommand` splits at the first whitespace **or `:`**, so `/foo bar` ≡ `/foo:bar` (`slash-commands/helpers/parse.ts:16-35`).
- **Lookup order:** TUI builtins are dispatched on editor submit, before the prompt path. A builtin without `allowArgs` falls through to the prompt path when given arguments (`slash-commands/builtin-registry.ts:140-177`, `modes/controllers/input-controller.ts:958-1087`).
- **Non-builtin commands** are resolved inside `AgentSession.prompt()` in this order:
  1. extension commands
  2. custom TS/MCP commands
  3. file commands
  4. prompt templates
  5. `/skill:<name>`

  **Anything unmatched is sent to the model as literal text** (`session/agent-session.ts:7666-7693`). `[observed]`: `/thinking medium` produced the assistant reply "What would you like me to think through?" and cost tokens.
- **While streaming,** Enter submits text with `streamingBehavior:"steer"`; Ctrl+Q / Ctrl+Enter submit it as `"followUp"`. Builtins still run first (`input-controller.ts:1228-1279,1878-1962`).
- **Collab guests:**
  - A guest's **prompt frame bypasses the slash dispatcher entirely**. It becomes `session.promptCustomMessage({customType: COLLAB_PROMPT_MESSAGE_TYPE, …}, {streamingBehavior:"steer"})` (`collab/host.ts:978-1003`).
  - A guest can run only a local allowlist on its own replica: `dump, export, copy, open, help, hotkeys, theme, settings, leave, collab, exit, quit` (`collab/guest.ts:49-64`).
  - **⇒ A collab guest cannot run host slash commands, and cannot send a follow-up instead of a steer.**

### 1.2 Injection rules learned in the lab `[observed]`

| # | Behavior | Evidence | Rule for TeleFlock |
|---|---|---|---|
| I1 | `herdr agent prompt <a> "<text>"` sends a bracketed paste, then Enter about 300 ms later (ResearchHerdr). | All runs. | Use it for idle submits. |
| I2 | **If the argument doesn't match a completion exactly, the autocomplete popup consumes the Enter.** | `/switch :medium` became composer text `/switch openai-codex/gpt-6-luna:medium` and was not submitted. A second `send-keys enter` submitted it. `/switch openai-codex/gpt-6-luna:low`, `/fast status`, `/fast on`, `/todo append …` and `/rename …` all submitted on the first Enter. | Always inject the **canonical full form**. Afterwards read the pane: if the composer still holds the text, send `enter` once more. |
| I3 | Unknown commands go to the model. | `/thinking medium`. | Never inject a name that isn't in `get_available_commands` (the RPC sample lists 100+ names) or in this catalog. |
| I4 | **Overlay panels capture input.** | After `/session info`, the next injected `/context` was swallowed by the panel and lost. `/btw` and `/branch` also show modal UIs ("Esc to close"). | Before injecting, check that the pane's last line is the composer. Close an overlay with `esc` **only if one is visible**, because Esc on a streaming composer aborts the turn. |
| I5 | `agent prompt` is rejected while omp is blocked. | `{"error":{"code":"agent_blocked",…}}` during an ask dialog. | Answer asks and approvals through collab `ui-response` or `send-keys` (ask: `down`, `enter`; approval: `ctrl+q` approves, `esc` denies). |
| I6 | Enter while streaming is a **steer**. | The steer is recorded as user message `"steering":true`. | Follow-up: `pane send-text <p> "<text>"`, then `agent send-keys <a> ctrl+q`. The TUI showed "After yield · 1". |
| I7 | **Esc aborts and restores queued follow-ups into the composer.** | The queued text reappeared in the editor. | After a remote abort, send `ctrl+c` to clear the draft (or keep it as a draft on purpose). |
| I8 | Background jobs re-wake the agent after an abort. | After the abort, `[async-result]` of `bg_1` started a new turn ("done steered"). | Abort does not cancel `/jobs`. Use `/jobs kill all` to stop background jobs. |
| I9 | `/rename <t>` is asynchronous: a title card is generated first. | Two injected `/rename` attempts right after a goal turn produced no `title_change` (cause unknown; they may have been superseded). A third attempt landed about 2 s after submit. | Treat rename as eventually consistent, and confirm it from the title slot or `title_change`. The bridge's `pi.setSessionName` is instant. |
| I10 | `/compact` on a small session fails. | "Compaction failed: Nothing to compact (session too small)". | Surface the error to the user. |

### 1.3 Builtins

The catalog comes from the source (SlashCatalog scout, `slash-commands/*.ts`) plus lab checks.

**Column meanings**
- **Full args:** "direct" means the command acts without UI. "SEL" opens a selector or dialog, named in the cell. "panel" opens a modal info panel (rule I4).
- **Guest:** Y means a collab guest can run it on its replica, which does not affect the host. N means host only.
- **Injectable:** can it be driven by herdr text injection?

#### Modes and model

| Command | Syntax | No args → / full args → | Guest | Effect | Injectable |
|---|---|---|---|---|---|
| `/model` (`/models`) | none in the TUI | Always **SEL `ModelHubComponent`**. **The TUI ignores args** (`builtin-modes.ts:494-497`). ACP/RPC accept a selector. | N | Pick role models. | No: use `/switch`. |
| `/switch` | `[selector]`: fuzzy id, `provider/id`, `@role`, `:level` suffix | No args → SEL `ModelPickerComponent` (temporary). Args → direct. | N | Session-only model switch. Writes `model_change{role:"temporary"}` and `thinking_level_change` `[observed]`. | Yes. **Exact form required (I2).** |
| `/effort` | `[off\|minimal\|low\|medium\|high\|xhigh\|max\|auto]` | No args → SEL `ThinkingSelectorComponent`. Level → direct. | N | Sets thinking ("Thinking set to medium.", `thinking_level_change`) `[observed]`. | Yes |
| `/fast` | `[on\|ultra\|off\|status]`; no args toggles | direct | N | Service tier priority/ultrafast → `service_tier_change{serviceTier:{openai:"priority"}}` / `null` `[observed]`. | Yes |
| `/slow` | `[on\|off\|status]` | direct | N | flex tier (OpenAI/Google). For Anthropic it is a global settings flag (`providers.anthropic.slowMode`). | Yes |
| `/plan` | `[prompt]` | Toggles **off → on → paused → off** `[observed]`. With a prompt: enter and submit. Exiting with a draft plan opens **confirm "Exit plan mode?"** (`showHookConfirm`, not mirrored to collab) `[source] interactive-mode.ts:6093-6101`. | N | Swaps to the `plan` role model `[observed: Opus 5.5 max]`. Writes `mode_change` `plan`{planFilePath}, `plan_paused` and `none`. | Yes |
| `/plan-review` | none | **SEL plan-review overlay** | N | Re-open plan approval. | Open yes; answer no (use the extension's `resolvePlanReview`). |
| `/goal` | `[objective] \| set <obj> \| show \| pause \| resume \| drop \| budget <N\|off>` | No goal + no args → SEL editor "Goal objective". Active/paused goal + no args → SEL goal menu. Subcommands → direct. | N | Autonomous objective (§3). | Yes, with subcommands |
| `/guided-goal` | `[rough objective]` | direct (chat interview) | N | Interview, then goal. | Yes |
| `/vibe` | `[prompt]` | toggle | N | Director mode with worker sessions. | Yes |
| `/loop` | `[count\|duration] [--while\|--until '<cmd>'] [prompt]` | toggle/config | N | Re-submit a prompt after every yield. Esc suspends. | Yes |
| `/queue` | `<message>` | direct | N | Queue a follow-up for after the yield. **An idle-safe way to inject a follow-up.** | Yes |
| `/skillful` `/extended-context` `/computer` | `[on\|off\|status]` | direct | N | Session toggles. | Yes |
| `/prewalk` | `[<into>\|restart [from] [into]\|off]` | direct | N | Arm switching to another model at the first edit. | Yes |
| `/modelpreset` | `[list\|save <n>\|switch <n>\|delete <n>]` | No args → SEL | N | Role and thinking presets. | With args |
| `/ratchet` | `[flow and goal]` | direct | N | Eval hill-climb. | Yes |
| `/security` | `<plan\|scan\|status\|…>` | direct (no args = `scans`) | N | Security scans. | Yes |
| `/settings` | none | **SEL `SettingsSelectorComponent`** | Y | Settings UI. | No |
| `/setup` (`/providers`) | `[providers]` | SEL wizard | N | Provider setup. | No |

#### Session

| Command | Syntax | Behavior | Guest | Effect | Injectable |
|---|---|---|---|---|---|
| `/new` | none | direct | N | Starts a new session (new file). `session_switch` → herdr re-reports the session path. | Yes |
| `/resume` | `[id\|@claude\|@codex]` | No args → **SEL `SessionSelectorComponent`**. Id → direct. | N | Switch to another session in this process. | With id |
| `/fork` | `[pane\|window\|tab]` | No args → in-place fork. **`pane`/`window` → native herdr launch** `[observed]` | N | New JSONL with `parentSession` (§5.4). | Yes |
| `/branch` (`/rewind`) | none | **SEL `RewindSelectorComponent`** ("↑/↓ step ←/→ user turns f filter ⏎ rewind") `[observed]` | N | Move the leaf to before a user message. | No: use the extension's `branch`. |
| `/tree` | none | **SEL `TreeSelectorComponent`** (full entry list) `[observed]` | N | Switch branches. | No: use the extension's `navigateTree`. |
| `/rename` | `[title]` | direct, async (I9). No args → model-generated title. | N | `title_change` + title slot + `history.db.session_titles`. | Yes |
| `/handoff` | `[focus]` | direct. **Refuses while streaming.** | N | Summarize and compact in place (`compaction` method `handoff`). | Yes, when idle |
| `/compact` | `[soft\|remote\|snapcompact] [focus]` | direct | N | `compaction` entry. | Yes |
| `/shake` | `[elide\|images\|thinking]` | direct | N | Drop heavy context. | Yes |
| `/clear` `/fresh` `/delete` | none | direct | N | Reset context / reset provider stream / delete session. | Yes (`/delete` is destructive) |
| `/btw` | `[question]` | No args → SEL history. Question → **overlay** with the answer ("c copy · f follow up · b branch · esc close") `[observed]` | N | Side question. **Not in the JSONL.** Stored in `<artifacts>/btw-history/entry-<id>.json` `[observed]`. | Yes, then `esc` |
| `/tan` | `<work>` | direct | N | Background tangential agent. | Yes |
| `/seance` | `[id\|path] [--model sel]` | No args → SEL | N | Consult a saved session. | With args |
| `/pin` | `[id]` | direct | N | Pin in the resume list. | Yes |
| `/todo` | `[edit\|copy\|expand\|collapse\|export [p]\|import [p]\|append [phase] <task>\|start <t>\|done [t\|ph]\|drop [t\|ph]\|rm [t\|ph]]` | No args → shows the list. `edit` → $EDITOR. | N | Writes `custom{customType:"user_todo_edit",data:{phases}}` + a developer reminder message `[observed]`. | Yes. The phase name is fuzzy-parsed; `/todo append Lab phase X` created phase "Lab", task "Phase X" `[observed]`. |
| `/session` | `[info\|delete\|pin [acct]]` | info → **panel** (auth, tokens, cost, MCP) `[observed]` | N | Info. | Panel |
| `/context` `/tools` `/jobs` `/usage` `/changelog` `/hotkeys` `/stats` `/trace` | — | panels or reports | hotkeys Y | Info and dashboards. `/jobs kill <id>\|all` is direct. | Panel |
| `/export` | `[--themes] [path]` | direct → "Session exported to: <path>" `[observed]` | Y | HTML export. | Yes |
| `/dump` | `[all\|anon]` | direct (clipboard / zip in tmp) | Y | Transcript dump. | Yes |
| `/share` | none | direct (encrypted link) | N | Share. | Yes |
| `/copy` `/open` | `[code\|cmd\|link]` | No args → SEL | Y | Clipboard on the **host** (useless remotely). | — |
| `/agents` `/hub` `/extensions` (`/status`) `/debug` | none | **SEL dashboards** | N | Agent Hub, Extension Control Center. | No |
| `/git` | `[revision]` | fullscreen git UI | N | Diff, stage, commit. | No (use the terminal) |
| `/move` `/wt` `/add-dir` `/remove-dir` `/dirs` | paths | direct (`/move` no args → SEL) | N | Workspace roots and worktrees. | Yes |
| `/login` `/logout` | `[provider]` | SEL OAuth | N | Auth. | No |
| `/mcp` | `<add\|list\|remove\|test\|reauth\|enable\|disable\|reload\|resources\|prompts\|…>` | Mostly direct reports. `add` with no args → wizard. | N | MCP management. | Yes (report subcommands) |
| `/memory` | `[view\|stats\|diagnose\|queue\|sync\|clear\|reset\|enqueue\|rebuild\|mm …]` | panels or direct | N | Memory backend. | Yes |
| `/skills` | `search <q>\|install <pkg>\|installed\|update` | direct | N | Skill registry. `/skill:<name> [args]` invokes a skill. | Yes |
| `/advisor` | `[on\|off\|status\|dump [raw]\|configure]` | direct; `configure` → SEL overlay | N | Advisor toggle. | Yes |
| `/collab` | `[start\|view\|list\|stop\|status] [relayUrl]` | direct (shows the link) | Y* | Live share (see the collab doc). | Yes |
| `/join` `/leave` | `<link>` / none | direct | `/leave` Y | Guest join and leave. | Yes |
| `/force` (`/force:`) | `<tool> [prompt]` | direct | N | Force the next tool. | Yes |
| `/pause` | none | pause screen (Esc/Enter/Space resumes) | N | Freeze all agents. | Partly |
| `/live` `/record` | none | voice / recording | N | — | No |
| `/forget-approvals` | none | direct | N | Clear remembered grants. | Yes |
| `/marketplace` `/plugins` | subcommands | direct, or SEL without a target | N | Plugins. | Yes |
| `/reload` | `[tree] [keep]` | direct | N | Reload prompt files, skills, agents, commands and MCP (omp ≥ 19.7.1; `/reload-plugins` before, gone since). | Yes |
| `/retry` `/restart` `/exit` `/quit` (`/q`) | none | direct | exit/quit Y | Retry, restart the process, quit. On quit omp prints `omp --resume <uuid>` `[observed]`. | Yes |
| `/browser` `/ssh` `/omfg` `/cleanse` | args | direct, or panel/SEL | N | Misc. | Mostly |

**Not commands:** there is no `/thinking`, `/name`, `/title`, `/cost`, `/irc`, `/approval` or `/continue` builtin.

### 1.4 TUI keybindings that matter for injection

Sources: `[source] pi-tui/package/src/app-keybindings.ts:89-179`, `keybindings.ts:128-145` and `omp://keybindings.md`. User remaps live in `~/.omp/agent/keybindings.yml`; **check that file on each host before relying on a chord**.

| Action | Default chord | herdr key name | Notes |
|---|---|---|---|
| Submit | Enter | `enter` | While streaming this is a **steer** `[observed]`. |
| Newline | Shift+Enter, Ctrl+J | — | — |
| Follow-up | **Ctrl+Q**, Ctrl+Enter | `ctrl+q` | `[observed]` "After yield · 1". **During an approval, Ctrl+Q approves.** |
| Dequeue the last queued message | Alt+Up, Shift+Up | — | — |
| Abort | Esc | `esc` | Aborts the turn, closes an overlay or popup, or dismisses autocomplete. **Double Esc** on an empty idle editor (within 500 ms) opens rewind (default; configurable to tree or none). |
| Clear the draft / quit | Ctrl+C / Ctrl+C×2 within 500 ms, Ctrl+D | `ctrl+c` | `[observed]` A single `ctrl+c` cleared the restored draft. |
| Cycle thinking level | **Shift+Tab** | — | Not "toggle thinking display". |
| Toggle display of thinking blocks | Ctrl+T | — | Display only. |
| Cycle role models / temporary picker / role picker | Ctrl+P, Shift+Ctrl+P / Alt+P / Alt+M | — | — |
| Plan toggle | Alt+Shift+P | — | — |
| Expand tool output | Ctrl+O | — | Also expands ask/approval details. |
| Approve tool | Ctrl+Enter, Ctrl+Q | `ctrl+q` | `[observed]` approved. **Esc denies.** Typing text denies and steers. |
| Hide ask | Alt+H | — | — |
| Retry a failed turn | F5, Alt+R | — | "F5 to retry" is shown after an abort `[observed]`. |
| Agent Hub | Alt+A | — | — |
| External editor | Ctrl+G | — | — |
| Paste image | Ctrl+V (Win: Alt+V) | — | Reads the **host** clipboard. Remote images must go through collab `prompt.images`. |
| Push-to-talk | Space (hold), when STT is enabled | — | Host microphone only. |

Ask dialog keys `[observed]`: "⏎ select · n note · ↑/↓ move · esc cancel · Alt+H hide". An "Other (type your own)" row is always appended.

---

## 2. Models and thinking

### 2.1 Listing models and roles on a host

- **`omp models --json`** `[observed]` → `{models: ModelJson[]}` with 35 models (anthropic, openai-codex) on this host. Sample: `omp-samples/models.json`.

  ```ts
  interface ModelJson { provider: string; kind: "chat"|"tiny"|"image"|"tts"|"stt"|"search"|"judge";
    id: string; selector: string; name: string; contextWindow: number|null; maxTokens: number|null;
    reasoning: boolean; thinking: Effort[]|null; input: ("text"|"image")[];
    cost: {input:number; output:number; cacheRead:number; cacheWrite:number}; pricingStatus: string }
  ```
  `[source] cli/models-cli.ts:76-133`
- **Other forms:** `omp models --kind all --json`, `omp models find <substr>`, `omp models <provider>`. `omp models refresh` forces a fetch. The list contains authenticated or keyless providers only. The cache is `~/.omp/agent/models.db` (24 h TTL) `[source] omp://models.md`.
- **Roles:** `omp config get modelRoles --json` `[observed]` → `{key, value:{default, smol, slow, designer, tiny, advisor, plan, task}, type:"record"}`. Built-in role names are: `default, smol, slow, vision, plan, commit, tiny, memory, task, advisor, widget`, plus the kind roles `image, web, speech, dictation, judge`. Custom roles such as `designer` are allowed `[source] config/model-roles.ts:56-100`. **`omp config list|get|path` are read-only. `set`/`reset` write the global `config.yml`, so never call them.**
- **No LLM call:** `omp --mode rpc --no-session` → `get_available_models` and `get_available_thinking_levels` (`{levels:["off","low","medium","high","xhigh","max"]}` for gpt-6-luna) `[observed]`.

### 2.2 Setting the model and thinking level

| Where | How | Persisted as |
|---|---|---|
| Launch | `--model <provider/id[:level]\|@role\|fuzzy>` and `--thinking <off\|minimal\|low\|medium\|high\|xhigh\|max\|auto>` `[observed]`. `--models a,b` limits the Ctrl+P cycle. `--smol/--slow/--plan <id>` override roles for the process. `PI_SMOL_MODEL`, `PI_SLOW_MODEL` and `PI_PLAN_MODEL` env vars do the same. | First entries: `model_change`, `thinking_level_change` (`configured:null`) `[observed]`. |
| TUI injection | `/switch provider/id:level` (session-only, role `temporary`); `/effort <level>`. | `model_change{role:"temporary"}`, `thinking_level_change{thinkingLevel, configured}` `[observed]`. |
| Extension (bridge) | `pi.setModel(ctx.models.resolve(spec))`; `pi.setThinkingLevel(level)` | Same entries; the TUI status line updates live `[observed]`. |
| RPC | `set_model{provider,modelId}`, `set_thinking_level{level}`, `cycle_*` | Same entries `[source]`. |
| Collab | No command. Thinking and model are only **observed** (`SessionState.model`, `thinkingLevel`; event `thinking_level_changed`) `[source] pi-wire/src/index.ts:225-236`. | — |

Thinking levels are clamped per model (`clampThinkingLevelForModel`) `[source] config/model-resolver.ts:2389-2401`. `defaultThinkingLevel` defaults to `high`.

---

## 3. Modes

| Mode | Enter/exit | TUI surface | Session JSONL | Collab | herdr |
|---|---|---|---|---|---|
| **Plan** | `/plan` (on → paused → off), Alt+Shift+P, `--plan-yolo` (auto-approve the first plan, then implement on `smol`). Overlay `plan.defaultOnStartup: true` via `--config`. | Status line shows "Plan", or "Plan ⏸" when paused. Model swaps to the `plan` role `[observed]`. Writes are blocked except `local://`. The plan is proposed with `write xd://propose`. | `mode_change{mode:"plan",data:{planFilePath:"local://PLAN.md"}}`, then `plan_paused`, then `none` `[observed]`. | Replicated entries `[inferred]`. **The plan-review overlay is not a collab ui-request** `[source] interactive-mode.ts:5539` (a custom overlay). | Plan review does **not** report blocked. |
| **Plan review** | Opens when the agent proposes. Choices are `execute\|compact\|keep\|refine\|save` (labels: "Approve and execute", "Approve and compact context", "Continue with … context", "Refine plan", "Save and quit"). | Overlay | — | Not mirrored. **The extension API can answer it:** `plan_review_requested` event, `ctx.getPendingPlanReview()`, `ctx.resolvePlanReview(reviewId, choice, {feedback?, role?})` `[source] omp://extensions.md` "Plan review lifecycle", `interactive-mode.ts:5590-5621`. | — |
| **Goal** | `/goal set <obj>`, `/goal pause\|resume\|drop\|budget N\|off`, `--goal "<obj>"` (interactive only). The model calls `goal({op:"complete"})`. | Goal card: "Goal: complete ⟨complete⟩", tokens, elapsed, Report `[observed]`. | `mode_change{mode:"goal",data:{goal:{id,objective,status,tokensUsed,timeUsedSeconds,createdAt,updatedAt}}}` (repeated as it progresses), `custom_message{customType:"goal-mode-context"}`, final `mode_change none` + `custom{customType:"goal-completed",data:{objective,tokensUsed,timeUsedSeconds}}` `[observed]`. Status values are `active\|paused\|budget-limited\|complete\|dropped`. | Entries replicate. RPC has `goal_updated`. | Plain working/idle. |
| **Fast / slow** | `/fast [on\|ultra\|off\|status]`, `/slow …`, `--service-tier <tier>` | Status-line icon ⚡ `[observed]`. | `service_tier_change{serviceTier:{openai:"priority"}\|null}` `[observed]`. Anthropic slow mode is global settings, not a journal entry. | Entries only. RPC `get_state.fastModeEnabled`. | — |
| **Approval** | `--approval-mode always-ask\|always-ask-cached\|write\|yolo` (**the default is `yolo`** on this host, where no approval prompts appeared `[observed]`); `--auto-approve`; `tools.approval.<tool>: allow\|deny\|prompt` | Dialog "Allow tool: bash / Command: … / ▸ Approve / Approve bash for this session / Deny", with footer "↑/↓ choose · ⏎ select · Ctrl+⏎/Ctrl+Q approve · Esc deny · Ctrl+O details · type to deny and steer" `[observed]`. | **Nothing**: approvals are not journaled `[observed]`. Events `tool_approval_requested/resolved`. | **Mirrored as a collab `ui-request` select** whose options are the same labels. The first answer wins. A queued steer denies the call `[source] modes/controllers/extension-ui-controller.ts:663-711`. | `blocked`, message = reason or "`<tool>` approval" `[observed: agent_status "blocked"]`. |
| **Auto-compaction** | On by default (`compaction.enabled`, methodOrder `remote, snapcompact, handoff, shake, soft`). Disable per process with a `--config` overlay `compaction: {enabled: false}` `[observed]` via RPC `get_state.autoCompactionEnabled:false`. | Context meter on the status line ("3%" … "272K") `[observed]`. | `compaction{summary, firstKeptEntryId, tokensBefore, tokensAfter?, method}` `[source] session/session-entries.ts:143-162`. | Events `auto_compaction_start{reason,action}` and `_end` are forwarded `[source]`. `contextUsage` is in `SessionState`. | Stays working. |
| **Vibe / loop** | `/vibe`, `/loop` | — | `mode_change{mode:"vibe"}`, `custom vibe-session-lifecycle` | Entries | — |

**Ask tool** `[observed]`:
- **Call:** the assistant `toolCall` has `name:"ask"`, `arguments:{questions:[{id,question,options:[{label,description,preview}],multi,recommended,header}]}`.
- **TUI:** an "Ask" dialog.
- **herdr:** `blocked` with the first question as its message.
- **Result:** `toolResult{content:"User selected: blue", details:{question, options, multi, selectedOptions:["blue"]}}`.
- **Collab:** delivered question by question as `select` (plus `editor` for "Other") ui-requests `[source] extension-ui-controller.ts:929-1089`.

---

## 4. Launching omp in a herdr pane

### 4.1 Recommended recipe (verified)

```sh
herdr agent start <name> --kind omp --pane <paneId> [--timeout 30000] -- \
  --model <provider/id> --thinking <level> \
  [-e /path/to/tf-bridge.ts] \
  [--approval-mode always-ask|write|yolo] \
  [--config /path/overlay.yml]... \
  [--resume <id-prefix|path> | --continue | --fork <session.jsonl> | --goal "<objective>"] \
  [--no-title] ["<initial prompt>"]
```

- **Observed result:**
  ```
  {"result":{"agent":{agent:"omp", agent_session:{kind:"path", source:"herdr:omp", value:"<session.jsonl>"}, agent_status:"idle", interactive_ready:true, …}, argv:["omp","--model",…], type:"agent_started"}}
  ```
  - It took about 3 s. **`agent_session.value` already holds the session file path before the first prompt**, even though the file is not written to disk until the first entry is flushed (`[observed]` lab5: `ls` failed until the first prompt).
  - Verified variants: model + thinking (lab1), `--approval-mode always-ask --no-title` (lab2), `--resume 01a15b51` (lab3), `-e tf-bridge-probe.ts` (lab5).
- **The pane must be at an idle shell prompt** (herdr `agent start` contract). Use `herdr pane split <pane> --direction right|down` to make one.
- **cwd:** the pane's cwd, or `--cwd <dir>`. Starting in `~` auto-switches to a temp dir unless `--allow-home` is passed `[source] cli/startup-cwd.ts`.
- **Session name:** there is **no launch flag**. Set it after launch with the bridge's `pi.setSessionName` or inject `/rename <title>`. `--no-title` or `PI_NO_TITLE=1` disables auto titles.
- **Plan mode at start:** there is no plain flag. `--plan <id>` is the plan-role model. Either use `--config` with `plan: {defaultOnStartup: true}` (new sessions only), or inject `/plan` after start.
- **Initial prompt:** a positional message (`@file` attaches a file). It is not allowed together with `--goal` `[source] cli/args.ts:130-190`.
- **Config overrides:** repeatable `--config <yaml>` or `PI_CONFIG_FILES=a.yml:b.yml`. These are never persisted `[observed]` for `--config`. Use `--profile <name>` / `OMP_PROFILE` for a fully isolated agent dir. `PI_CODING_AGENT_DIR` relocates the default profile.
- **Env that herdr sets per pane:** `HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`, `HERDR_SESSION`. The herdr extension needs the first three (§8).
- **Tunables:** `HERDR_OMP_IDLE_DEBOUNCE_MS` (250) and `HERDR_OMP_RETRY_GRACE_MS` (2500).
- **omp's own launch of a fork in a new herdr pane** (`/fork pane`) `[observed]`:
  - Commands: `herdr pane split` + `herdr pane run <pane> "/tmp/omp-herdr-XXXX/launch"`.
  - Child argv: `omp --model … --thinking … --prompt-cache-key <parentId> --fork <parent.jsonl>`.
  - `[source] subprocess/terminal-launch/herdr.ts:37-133`.
  - Not supported on Windows.

### 4.2 Resume, continue and restore

| Flag | Meaning |
|---|---|
| `--resume <v>` / `-r <v>` / `--session <v>` | A value containing `/`, `\` or `.jsonl` is treated as a path. Otherwise it matches an id prefix, a filename prefix or an id suffix (case-insensitive, newest first). With no value it opens a picker (avoid). `[source] main.ts:1277-1327`, `session/session-listing.ts:928-1038`; `[observed]` `--resume 01a15b51`. |
| `--continue` / `-c` | First the terminal breadcrumb `~/.omp/agent/terminal-sessions/<terminal-id>`, otherwise the newest non-empty session in the cwd bucket. |
| `--restore <v>` | Resume, then continue the interrupted turn and its subagents. |
| `--fork <file>` | Copy the session into a new file and continue there. |

**⚠ Resuming a session that is live in another process forks it.** It does not attach.
- `[observed]` lab4 `--resume 01a15b4f` while lab2 was live: the new file `01a15b52…` had a header with `parentSession:"01a15b4f…"` and `providerPromptCacheKey`.
- The TUI warns: "Session X is open for writing in another omp process, so this session now saves to Y…".
- Mechanism `[source] session/session-manager.ts:1090-1125,1260-1284`, `session/session-storage.ts:518-643`: an ownership lease (Linux abstract socket / Windows mutex / flock), then `#moveOffSessionFile("open-elsewhere")`.
- **TeleFlock must check `herdr agent list` → `agent_session.value` (and `omp collab list`) before offering "resume" on a session that is already live.**

---

## 5. Sessions

### 5.1 Layout `[observed]` + `[source]`

```
~/.omp/agent/sessions/<cwd-bucket>/<ISO-ts with :.→->_<uuidv7>.jsonl
~/.omp/agent/sessions/<cwd-bucket>/<same stem>/            # artifacts dir
    __advisor.<slug>.jsonl      # advisor transcripts (read-only peers)
    btw-history/entry-<id>.json # {question, answer, status, createdAt, updatedAt, id, leafId}
    <subagent-id>.jsonl / .md   # task subagent transcripts + outputs
~/.omp/agent/blobs/<sha256>     # image blobs
~/.omp/agent/history.db         # prompt history (FTS), session_titles, session_recaps
~/.omp/stats.db                 # usage/cost (§7)
```

**Cwd bucket encoding:**
- Under `$TMPDIR`: `-tmp-<rel>`, e.g. `/tmp/tf-lab-omp/work` → `-tmp-tf-lab-omp-work`.
- Under home: `-<rel>`.
- Anything else: `--<abs with / → ->--`.

`[source] session/session-paths.ts:45-119`

### 5.2 File format and entry types

- **Line 1** is a fixed 256-byte **title slot**, rewritten in place: `{"type":"title","v":1,"title":"…","source":"user"|"auto","updatedAt":"…","pad":"   "}`.
- **Line 2** is the header: `{"type":"session","version":3,"id":"<uuidv7>","timestamp","cwd", parentSession?, providerPromptCacheKey?, title?, titleSource?}`.
- After that come the tree entries `{type, id(8 hex), parentId, timestamp, runtime:{version}}` `[observed]`.

The `SessionEntry` union has 16 types `[source] session/session-entries.ts:227-338`:

| type | Key fields | Seen in lab |
|---|---|---|
| `message` | `message: {role:"user"\|"assistant"\|"toolResult"\|"developer"\|"custom"…, content[], …}`. Assistant messages carry `api, provider, model, usage{input,output,cacheRead,cacheWrite,totalTokens,cost{…,total}}, stopReason`. A user steer carries `steering:true`. | ✓ |
| `model_change` | `model:"provider/id", role?, resolvedModelIsFallback` | ✓ |
| `thinking_level_change` | `thinkingLevel, configured` | ✓ |
| `service_tier_change` | `serviceTier: {openai:"priority"} \| null` | ✓ |
| `mode_change` | `mode:"plan"\|"plan_paused"\|"goal"\|"goal_paused"\|"vibe"\|"none", data?` | ✓ |
| `title_change` | `title, source, previousTitle?, trigger?` | ✓ |
| `custom` | `customType`: `system-prompt-digest`, `tool_execution_start{toolCallId,toolName,startedAt,args,intent}`, `user_todo_edit{phases}`, `goal-completed`, `session_exit`, `vibe-session-lifecycle`, … | ✓ |
| `custom_message` | `customType` (`goal-mode-context`, `async-result`, collab prompts), `content, display, details?, attribution?` | ✓ |
| `credential_pin` | `provider, hash` | ✓ |
| `compaction` | `summary, shortSummary?, firstKeptEntryId, tokensBefore, tokensAfter?, method` | — |
| `branch_summary` | `fromId, summary` | — |
| `model_usage` | Out-of-transcript LLM calls (title, advisor…): `purpose, role?, api, provider, model, usage, stopReason` | — |
| `label` `ttsr_injection` `session_init` `reset_boundary` | See the source. `session_init` is the first entry of subagent transcripts. | — |

Samples: `omp-samples/session-lab1-main.jsonl`, covering the model/thinking/fast/plan/goal/todo/steer/abort/ask/async-result/title entries. Also `session-lab2-approval.jsonl` and `session-lab5-bridge.jsonl`.

Entry counts in lab1:
- messages: 17 assistant, 6 user, 5 developer, 4 toolResult
- 5 `model_change`, 5 `thinking_level_change`
- `mode_change`: 3 goal, 2 none, 1 plan, 1 plan_paused
- 2 `service_tier_change`, 1 `title_change`

**Todos are not a standalone entry.** Their state comes from the latest `todo` toolResult `details.phases` or `custom user_todo_edit` on the active branch. The type is `TodoPhase{name, tasks:[{content, status:"pending"|"in_progress"|"completed"|"abandoned"|"blocked", blocker?, details?, notes?}]}` `[source] pi-tui/src/tools/todo.ts:17-55`.

### 5.3 Listing past sessions (over SSH)

There is no `omp sessions` command. `omp session` exists, but it is `pack|unpack|moved` (a transfer tool) `[observed]`. Scan the files instead:

1. `find ~/.omp/agent/sessions -maxdepth 2 -name '*.jsonl' -printf '%T@ %s %p\n'`. Skip artifact subdirectories (depth 3+).
2. Per file:
   - `head -c 256`: the title slot gives `title` and `source`.
   - Line 2: the header gives `id`, `cwd`, `parentSession`.
   - The tail: the last assistant `stopReason` and timestamp give the status. omp itself reads a 4 KiB prefix plus a 32 KiB tail; its statuses are `complete|interrupted|aborted|error|pending|unknown` `[source] session/session-listing.ts:17-110`.
3. Faster titles: `sqlite3 -readonly ~/.omp/agent/history.db 'select session_id,title,updated_at from session_titles'` `[source]`.
4. Mark live sessions:
   - `herdr agent list` gives `agent_session.value` for each omp pane `[observed]`.
   - `omp collab list --json` gives `{version:1, hosts:[{instanceId, pid, sessionId, sessionName, cwd, model:{provider,id}, participants, relayConnected, inputRequired, busy, access}]}` `[observed]`, sample `collab-list.json`.

### 5.4 Tree, branch and fork semantics `[source]` + `[observed]`

- Entries form an append-only tree (`id`/`parentId`). The **leaf is not persisted.** It is reconstructed on load from the last self-selecting entry.
- `/tree` and `/branch` move the leaf within the **same file**. The next append becomes a child of the new leaf. They optionally add `branch_summary` (when `branchSummary.enabled` is set).
  - `[observed]` The bridge's `navigateTree("647bf9fc")` set `leafId` to that entry and the TUI printed "Navigated to selected point".
- `/fork`, `--fork` and `SessionManager.fork()` create a **new file** with all entries, `parentSession:<old id>` and the inherited `providerPromptCacheKey` `[observed]` (sample `session-lab3-fork-header.jsonl`).
- `createBranchedSession(leaf)` (the tree "branch to new session") writes only the root→leaf path, with `parentSession` set to the old *path*.
- `/handoff` writes a `compaction` with `method:"handoff"` in the same file. It does **not** create a new session.
- `/new` creates a new file and emits `session_switch`.

### 5.5 Names and titles

- **Auto titles** use the "fork" generator by default. They are generated after the first assistant block, are prefixed with a "card" icon, and never override a user title.
- **`setSessionName(name, "user")`** updates the slot, the header, a `title_change` entry, and `history.db.session_titles` `[source] session/session-manager.ts:3336-3373`.
- **herdr:** `terminal_title` changes to `"π > <title>"` `[observed]`, which gives TeleFlock a cheap live title.

---

## 6. Remote observability and control

| Area | Observe | Control | Best path |
|---|---|---|---|
| **Subagents (task tool)** | Collab `AgentSnapshot{id, displayName, kind:"main"\|"sub", parentId, status:"running"\|"idle"\|"parked"\|"aborted", hasSessionFile, createdAt, lastActivity}` and the task lifecycle and progress channels (`AgentProgress{status, task, lastIntent, currentTool…}`) `[source] pi-wire/src/index.ts:238-280`. Transcripts are `<artifacts>/<id>.jsonl` (fetchable via collab `fetch-transcript`). | Collab `agent-cmd{cmd:"chat"\|"kill"\|"revive", agentId, text?}`; advisors are rejected `[source] collab/host.ts:1150-1197`. RPC has `steer_subagent` and `cancel_subagent`. | Collab |
| **Agent Hub** | TUI only (`/hub`, Alt+A) | — | Rebuild it in TeleFlock from collab data. |
| **Todos** | Entries (§5.2). RPC `get_state.todoPhases`. Collab replicates the entries but has no todo state field. | `/todo append\|start\|done\|drop\|rm` injection `[observed]`. RPC `set_todos{phases}`. | Read the entries; inject `/todo` commands. |
| **IRC** | Message shape `IrcMessage{id, from, to, body, ts, replyTo?, wakeRelay?, broadcast?}` (pi-tui `tools/irc.ts`). Inbound to an agent: `custom_message` `irc:incoming` with `details{id, from, message, replyTo?, wakeRelay?, broadcast?, fromParent?}` (entry + `message_start/end`, `session/irc-bridge.ts` `deliver`); from the parent mid-turn instead a steering user message `[Wait interrupted by message]\n<irc from="parent" agent="…">…</irc>` (`prompts/steering/parent-irc.md`); consumed by `wait`: tool result `details{op:"wait", from, waited}`. Outbound: `write` to `agent://<id>` / `agent://all`, result `details.message{op:"send", from, to, receipts[{to, outcome: injected\|woken\|revived\|failed, error?}]}` (`internal-urls/agent-protocol.ts`, `irc/messaging.ts`). RPC/session event `irc_message` and the display-only `irc:relay` / `irc:workpool` cards are **not** mirrored by collab and never persisted `[source + observed, samples 18/18b]`. | **No external endpoint.** The bus is in-process (`irc/bus.ts`). An external client must use collab `agent-cmd chat` (a user message into that agent, not IRC), or `prompt` for the main agent. | Collab; the replica maps all of the above to `TranscriptItem::Irc` / `ToolView::Irc` |
| **Advisor** | `__advisor.<slug>.jsonl` in artifacts; `byAgentType advisor` in stats. RPC events `advisor_cost_changed`, `advisor_yielded`. | `/advisor on\|off\|status` injection; `--advisor` at launch. | Inject |
| **Memory** | Backend `off\|local\|hindsight\|mnemopi\|sharpshooter` (default off). Local files under `~/.omp/agent/memories/<project>/`. | `/memory view\|stats\|sync\|…`; the output is a panel (I4). | Inject, plus read the files over SSH. |
| **MCP** | `/mcp list` (config), `/session info` "MCP Servers" panel `[observed]`. Config lives in `.omp/mcp.json` and `~/.omp/agent/mcp.json`. **Live connection status is not in collab or RPC state.** | `/mcp enable\|disable\|reload` | Read the config over SSH; inject. |
| **Skills** | Dirs `.omp/skills/<n>/SKILL.md` and `~/.omp/agent/skills/`. RPC `get_available_commands` lists `/skill:*`. | `/skill:<name> args` | Inject. Collab `prompt` does **not** expand skills `[inferred from 1.1]`. |
| **Extensions** | `~/.omp/agent/extensions/`, `.omp/extensions/`, `-e`. `/extensions` is a TUI dashboard. | `--no-extensions`, `-e` at launch; `/reload keep` (`/reload-plugins` before omp 19.7.1) | Launch flags |
| **Background jobs** | Status line "⚙ 1"; `/jobs` panel `[observed]` | `/jobs kill <id>\|all` | Inject |
| **Tool cards and thinking blocks** | Collab `message_update` / `tool_execution_*` events and replicated entries. Thinking content arrives in assistant content blocks. | — | Collab |
| **Context meter** | Collab `SessionState.contextUsage{tokens, contextWindow, percent}`; bridge `ctx.getContextUsage()` `[observed]` | `/compact` | Collab |
| **tok/s** | RPC `get_state.tokensPerSecond`; stats `avgTokensPerSecond` | — | Derive from collab `message_update` timing, or stats. |

---

## 7. Usage and cost

1. **Per message (live):** every assistant `message` entry carries `usage{input, output, cacheRead, cacheWrite, totalTokens, cost{input,output,cacheRead,cacheWrite,total}}` and `model`/`provider` `[observed]`. Sum these per session to get session cost. The TUI status line shows `0.00 + ⟦⟧0.08`, i.e. the running cost for the main session and its subagents/advisors.
2. **`omp stats --json`** `[observed]`. It **first syncs session files into `~/.omp/stats.db`**, which is a write to omp's own DB and normal omp behavior, then prints:
   - `overall` (`totalRequests`, `failedRequests`, `errorRate`, token totals, `cacheRate`, `cacheSavings`, `totalCost`, `avgDuration`, `avgTtft`, `avgTokensPerSecond`, first/last timestamps)
   - `byModel`, `byFolder` (the cwd bucket), `byAgentType` (`main`/`subagent`/`advisor`)
   - `timeSeries` and `modelSeries`/`modelPerformanceSeries` (**hourly** buckets)
   - `costSeries` (**daily**, midnight UTC)

   Sample: `stats-json.trimmed.json`. `omp stats --summary` prints text. Plain `omp stats` starts a dashboard on `127.0.0.1:3847`.
3. **Direct SQL over SSH** (read-only, current up to the last sync):

   ```sh
   sqlite3 -readonly ~/.omp/stats.db "select date(timestamp/1000,'unixepoch') d, agent_type, model, sum(cost_total), sum(total_tokens), count(*) from messages group by 1,2,3"
   sqlite3 -readonly ~/.omp/stats.db "select session_file, requests, cost_total, total_tokens, models, tool_calls, started_at, ended_at from session_rollup"
   ```

   - Tables: `messages` (one row per request: `session_file, entry_id, folder, model, provider, timestamp, duration, ttft, stop_reason, *_tokens, cost_*, agent_type, service_tier`), `session_rollup`, `message_rollup` (bucket = hourly ms), `tool_calls`, `tool_rollup`, `user_messages`, `file_offsets` `[observed schema]`.
   - **Per-agent dashboard:** join `messages.session_file` to herdr's `agent_session.value`. Subagent rows have their own `session_file` under the parent's artifacts dir.
   - Observed on this host: 4171 rows (main 426 / subagent 3422 / advisor 323).
4. **Provider quota:** `omp usage --json --redact` `[observed]` returns `{generatedAt, reports:[{provider, limits:[{id, label, window:{durationMs, resetsAt}, amount:{used, limit, remaining, usedFraction, unit}, status}], metadata}], accountsWithoutUsage, disabledCredentials, capacity}`. Sample: `usage-json.redacted.json`. Good for a "plan limits" widget.
5. **Per-session panel:** `/session info` (tokens, cost, auth) is TUI only. RPC `get_session_stats` returns `SessionStats{tokens{…}, cost, premiumRequests, contextUsage}`.

---

## 8. herdr integration extension (`~/.omp/agent/extensions/herdr-omp-agent-state.ts`, integration v9)

`[source]`, read in full; behavior `[observed]` in the lab.

- **Activation:** only if `HERDR_ENV==="1"`, `HERDR_SOCKET_PATH` and `HERDR_PANE_ID` are set, **and** `ctx.hasUI===true` (the root TUI session only; never subagents).
- **Transport:** raw newline-JSON over the herdr unix socket (a named pipe on Windows). The first attempt has a 500 ms timeout, then one retry at 1500 ms; requests are serialized.
- **Reports:**
  1. `pane.report_agent_session {pane_id, source:"herdr:omp", agent:"omp", seq, session_start_source, agent_session_path | agent_session_id}`. Sent on `session_start` ("startup"), `session_switch` (the reason, or "resume"), and every `agent_start`.
  2. `pane.report_agent {pane_id, source, agent, state:"working"|"blocked"|"idle", message?, seq, agent_session_path|id}`. It is deduplicated (sent only when the state or message changes).
- **State machine:**
  - **`working`** on `agent_start`.
  - **`idle`** 250 ms after a final `agent_end`. The `idle` transition is skipped when `willContinue:true` or for duplicate end events.
  - **`blocked`** while a tool approval is pending (`tool_approval_requested` → `_resolved`). The message is the reason, or "`<tool>` approval".
  - **`blocked`** while the `ask` tool runs (`tool_execution_start/end` with `toolName:"ask"`). The message is the first question.
  - **Retryable provider errors** (a regex over rate limit, 429, 5xx, network…) hold `working` for 2.5 s, then switch to `blocked` with the error text.
  - **Third-party extensions** can drive blocked through `pi.events.emit("herdr:blocked", {active, label})`. **No omp core code emits this** (grep, `[source]`).
  - **`done` is never reported.** herdr derives `done` itself.
- **Not reported as blocked:** plan review, the "Exit plan mode?" confirm, the goal menu, `/btw` and info overlays, and selectors that were opened by injection. TeleFlock must detect these from collab, the bridge, or the pane screen.
- `[observed]` `agent_status` went `idle → working → blocked` (ask) `→ idle`, and `blocked` during the bash approval. `herdr agent prompt` was refused with `agent_blocked` while blocked.

---

## 9. RPC alternative and recommendation

### 9.1 RPC mode summary (`omp://rpc.md`, `modes/rpc/*`)

- **Launch:** `omp --mode rpc|rpc-ui [--no-ui] [normal flags]`. Communication is JSONL on stdin/stdout.
- **Handshake:** `ready{protocolVersion:1, supportedProtocolVersions:[1,2], maxFrameBytes:1048576, maxReassembledFrameBytes:67108864}`. v2 (`negotiate_protocol`) chunks large outbound frames `[observed]`.
- **About 70 commands**, covering:
  - prompting: `prompt{streamingBehavior}`, `steer`, `follow_up`, `abort`, `abort_and_prompt`, queue edits
  - model and thinking: `set_model`, `set_thinking_level`
  - modes: `set_fast_mode`, `set_slow_mode`, `goal{op}`, `set_todos`, `set_auto_compaction`
  - session: `compact`, `handoff`, `branch{entryId}`, `fork`, `get_tree`, `get_entries{since}`, `switch_session`, `new_session`, `set_session_name`, `export_html`, `get_session_stats`
  - subagents: `get_subagents`, `steer_subagent`, `cancel_subagent`
  - side questions: `btw`
  - discovery: `get_available_commands`, `get_available_models`
  - auth: `login`
  - voice: `live_*`

  Full union in the RpcObserve notes (`modes/rpc/rpc-types.ts:35-158`).
- **Events:** all session events plus `queue_update`, `goal_updated`, `todo_reminder`, `irc_message`, `thinking_level_changed`, `auto_compaction_*`, `auto_retry_*`, subagent frames, and `prompt_result`/`session_settled`.
- **UI:** `extension_ui_request{method: select|confirm|input|editor|ask|notify|setStatus|setWidget|setTitle|set_editor_text|open_url}` ↔ `extension_ui_response`. Tool UI (ask) needs `rpc-ui` + `set_ask_dialog`.
- **Slash commands:**
  - Text builtins work via `prompt` and return `command_output`.
  - `[observed]` `prompt "/fast status"` → `command_output{"Fast mode is off."}` and `response{agentInvoked:false}`.
  - Selector-only TUI commands are unavailable.
- `[observed]` `get_state` keys: `model, thinkingLevel, isStreaming, isCompacting, steeringMode, followUpMode, interruptMode, sessionId, autoCompactionEnabled, queuedMessageCount, queuedMessages{steering, followUp, liveSteered}, hasPendingAsyncWork, isSettled, todoPhases, fastModeEnabled, fastModeActive, slowMode*, tokensPerSecond, messageCount, systemPrompt, dumpTools, contextUsage, goal`. Sample: `rpc-probe.jsonl`.

### 9.2 Honest comparison

| Criterion | Collab guest (TUI in a herdr pane) | RPC process | Companion extension (`-e tf-bridge`) |
|---|---|---|---|
| **Coverage** | Transcript, live events, state, subagents (chat/kill/revive), approvals and ask (select/editor), images in prompts. **Missing:** model, thinking, fast, follow-up, todos, tree, branch, compact, rename. Prompts are always steer. Slash commands aren't run. | **Most complete structured API**, including tree, branch, todos and queue. | Everything the ExtensionAPI offers: model, thinking, tiers, name, follow-up/steer/aside, abort, compact, `navigateTree`/`branch`/`newSession`/`switchSession` (after one `/tf-attach`), plan review, context usage, async jobs, and all events. **No ui-request answering** for ask/approval; leave those to collab. |
| **Persistence across disconnects** | The session lives in omp. A guest re-joins (relay) and gets a snapshot plus replicated entries. | **The RPC process dies with its stdio pipe.** Over SSH an exec channel drop kills the session unless it is wrapped (tmux/herdr pane + fifo). | omp owns the socket and survives disconnects. TeleFlock reconnects to `/tmp/omp-<pid>.sock` through an SSH `direct-streamlocal` channel. |
| **TUI coexistence** | ✓ Same process as the TUI. | ✗ **Cannot attach to a live TUI session.** The ownership lease makes it fork into a sibling file (§4.2). There is no TUI in the pane. | ✓ Same process; the TUI updates live `[observed]`. |
| **herdr state tracking** | ✓ The extension runs (`hasUI`). | ✗ Not a TUI. In a pane, herdr would see a non-interactive process. | ✓ Unchanged. |
| **Install footprint** | None. `/collab` with a local relay (see the collab doc). | None. | One file passed with `-e` per launch. No global config needed. Optional install to `~/.omp/agent/extensions/` (like herdr's own integration) to cover sessions the user starts manually; **needs user consent**. |
| **Risk** | Protocol owned by omp (versioned wire). | Stable, documented. | ExtensionAPI is public and documented, but runs in-process: an uncaught error kills the session (use `ctx.setTimeout`, try/catch). |

### 9.3 Bridge proof `[observed]` (`omp-samples/tf-bridge-probe.ts`, `session-lab5-bridge.jsonl`)

Over `/tmp/omp-<pid>.sock`, with no TUI keystrokes except one `/tf-attach`:

| Request | Result |
|---|---|
| `state` | `{model, thinking, idle, sessionName, sessionFile, leafId, context{tokens, contextWindow, percent}, serviceTiers}` |
| `thinking medium` | `thinking_level_change` entry; the TUI icon updated |
| `rename` | Instant `title_change` + slot |
| `fast priority` / `off` | `service_tier_change` entries |
| `send` | Starts a turn. Events `agent_start`, `turn_end` and `agent_end` were streamed to the socket client |
| `tree` (after `/tf-attach`) | Leaf moved; "Navigated to selected point" |
| `abort` | Aborted a running bash call |

**Caveat:** a `send{deliverAs:"followUp"}` queued during streaming was **not shown in the TUI queue chip, and was dropped by `ctx.abort()`**. If a follow-up must survive an abort, use RPC-style restore semantics (TUI Esc) or re-send it.

### 9.4 Recommendation

- **Use collab as the data plane.** It carries entries, events, approvals/ask ui-requests, the subagent roster and `agent-cmd`, and plain prompts with images.
- **Use the `tf-bridge` extension as the structured control plane** for every session TeleFlock launches (`herdr agent start … -- … -e <tf-bridge.ts>`). It covers model, thinking, fast/slow, follow-up, rename, compact, abort, tree, branch, new and switch session, plan review, and todos (via injected `/todo` or a bridge op).
- **Fall back to herdr injection,** using the I1–I10 rules, for sessions without the bridge.
- **Use RPC only for headless helpers:** catalogs (`get_available_commands`, `get_available_models`, thinking levels), stats, and future "background agents". Never for the user's interactive sessions.

---

## 10. Capability mapping table

**Status values**
- **proven:** exercised in the lab.
- **documented:** read in the source or docs, not run.
- **gap:** no clean remote path.

**Mechanism abbreviations:** C = collab guest · B = tf-bridge extension · I = herdr injection (`agent prompt` / `send-keys`) · F = file read over SSH · R = RPC (not for live TUI sessions).

| Capability | Mechanism (preferred → fallback) | Status |
|---|---|---|
| Prompt (idle) | C `prompt` → B `send` → I `agent prompt` | B, I proven; C documented (collab doc) |
| Steer while streaming | C `prompt` (always steer) → B `send{deliverAs:"steer"}` → I Enter | I proven (`steering:true`); B documented |
| Follow-up queue | B `send{deliverAs:"followUp"}` → I `send-text` + `ctrl+q` → I `/queue <msg>` | I proven ("After yield · 1"); B proven queued but not shown in the TUI chip and dropped on abort |
| Dequeue / edit the queue | I Alt+Up; R `remove_queued_message` | documented |
| Stop / abort | C `abort` → B `abort` → I `esc` | B, I proven; queued follow-ups are restored to the composer (I) |
| Model | B `setModel` → I `/switch provider/id[:lvl]` | B, I proven |
| Thinking level | B `setThinkingLevel` → I `/effort <lvl>` / `/switch …:lvl` | B, I proven |
| Fast / slow | B `setServiceTier` → I `/fast on\|off`, `/slow on\|off` | B, I proven (fast) |
| Plan mode on/off | I `/plan` (3-state) | proven; ⚠ swaps to the plan-role model |
| Plan review approve/refine | B `resolvePlanReview` / `plan_review_requested` | documented; **not** via C or I text |
| Goal set/pause/resume/drop/budget | I `/goal …`; R `goal{op}` | proven (set → complete) |
| Builtin slash commands with args | I (rules I1–I4); R `prompt` text | proven (switch, effort, fast, slow, plan, goal, todo, rename, export, btw, compact, fork pane, session info) |
| Selector-only commands (`/model`, `/tree`, `/branch`, `/settings`, `/hub`, `/agents`, `/resume` without args) | B (`navigateTree`, `branch`, `switchSession`) or rebuild the UI from data | tree proven via B; others **gap** (TUI only) |
| `@file` mentions | Typed text through C/I (`@path` is expanded by the host TUI editor/prompt pipeline); a positional `@file` at launch | documented `[inferred]` for C (C uses `promptCustomMessage`, so expansion is unverified) |
| Images | C `prompt{images}` (base64 ImageContent) → B `sendUserMessage([…image])` | documented; I can't send images |
| Voice | `/live`, push-to-talk and STT run on the **host's** audio devices | **gap**: do speech-to-text in TeleFlock and send text |
| Ask (questions) | C ui-request select/editor → I `send-keys` (arrows/enter) | I proven; C documented |
| Approvals | C ui-request select (exact labels) → I `ctrl+q` approve / `esc` deny | I proven; C documented |
| Todos view | F/C entries (`todo` toolResult `details.phases`, `user_todo_edit`); R `get_state.todoPhases` | proven (entries) |
| Todos edit | I `/todo append\|start\|done\|drop\|rm` | proven |
| Subagents list / transcript | C `AgentSnapshot` + `fetch-transcript`; F `<artifacts>/<id>.jsonl` | documented |
| Subagent steer / cancel | C `agent-cmd chat\|kill\|revive` | documented |
| Tool cards | C `tool_execution_*` + entries `custom tool_execution_start` + `toolResult` | entries proven; events documented |
| Thinking blocks | C `message_update` thinking deltas + assistant content; display toggle only via Ctrl+T | documented |
| Context meter | C `SessionState.contextUsage`; B `getContextUsage()` | B proven |
| Compaction (manual / auto) | B `compact()` → I `/compact [mode] [focus]`; auto events via C | I proven (fails when the session is too small); auto documented |
| Cost | Entries `usage.cost`; `omp stats --json`; `stats.db` SQL; `omp usage --json` | proven |
| tok/s | Stats `avgTokensPerSecond`; R `tokensPerSecond`; derive from C stream timing | proven (stats) |
| Session tree view | F JSONL (`id`/`parentId`) | proven |
| Fork | I `/fork` / `/fork pane` (native herdr) → launch with `--fork <file>` | proven |
| Branch / rewind / navigate | B `navigateTree` / `branch` | proven (navigateTree) |
| Rename | B `setSessionName` → I `/rename <t>` (async) | proven |
| Export | I `/export <path>` → `omp --export <file> [out]` (CLI, no session needed) | proven (`/export`) |
| Handoff | I `/handoff [focus]` (idle only); R `handoff` | documented |
| New / resume | I `/new`, `/resume <id>`; new pane: `agent start … -- --resume <id>` | resume in a new pane proven; ⚠ resuming a live session auto-forks it |
| BTW side question | I `/btw <q>`, then `esc`; F `btw-history/entry-*.json`; B `runEphemeralTurn` | proven |
| Changed files / diff / commit / PR | Not in omp's structured state. Use git over SSH exec (`git status --porcelain`, `git diff`), `omp commit`, `gh`; `/git` is a TUI | **gap in omp**; use git directly (documented) |
| Agent working/blocked state | herdr `agent_status` (+ C `isStreaming`) | proven |
| Live session discovery | `herdr agent list` (`agent_session.value`), `omp collab list --json` | proven |
| Model / role catalog | `omp models --json`, `omp config get modelRoles --json`, R `get_available_*` | proven |

## 11. MCP servers (omp 18.13.3 source, 18.13.2 binary)

Paths relative to `pi-coding-agent/package/src`; pi-utils / pi-ai / pi-natives 18.13.3 from npm and the `can1357/oh-my-pi` tag. `[observed]` = run against omp 18.13.2 with a temp `PI_CODING_AGENT_DIR`.

- **No CLI.** `cli-commands.ts` registers no `mcp` command; management is the `/mcp` slash command (`slash-commands/builtin-session.ts:744-790`, TUI controller `modes/controllers/mcp-command-controller.ts`, ACP/text subset `slash-commands/helpers/mcp.ts:570-636`: `list`, `enable|disable`, `remove [--scope]`, `reload`, `test`, `reauth`, `add`, `smithery-search`; `unauth`, `reconnect`, `smithery-login|logout` TUI only). No `--json` output anywhere.
- **Files and scopes.** Native provider (`discovery/builtin.ts:234-260`, priority 100): `<cwd>/.omp/mcp.json`, `<cwd>/.omp/.mcp.json`, `<agent dir>/mcp.json`, `<agent dir>/.mcp.json`, in that order, first name wins (`capability/index.ts:150-300`). `getMCPConfigPath("user") = <getAgentDir()>/mcp.json`, `("project", cwd) = <cwd>/.omp/mcp.json` (pi-utils `dirs.ts:1190-1195`); the agent dir honours `PI_CODING_AGENT_DIR` and profiles. Imported providers (priority 90…5): omp plugins, Claude Code (`~/.claude.json`, `.claude/.mcp.json`), Agent/Claude plugins (`plugin:server` names), Codex `config.toml`, Gemini, OpenCode (JSONC), Cursor, Windsurf, VS Code (`.vscode/mcp.json`), standalone `<cwd>/mcp.json` / `.mcp.json`; foreign *user* roots are opt-in (`enabledProviders`, `capability/index.ts:344-382`).
- **Format.** `MCPConfigFile {$schema?, mcpServers?, disabledServers?, enabledServers?}` (`mcp/types.ts:156-164`); entries `{type?: stdio|http|sse, command, args, env, cwd | url, headers; enabled, timeout (ms, default 30 000, 0 = none), requestIdFormat, instructions, auth {type, credentialId, tokenUrl, clientId, clientSecret, resource}, oauth {clientId, clientSecret, scope, redirectUri, callbackPort, callbackPath, prompt}}` (`mcp/types.ts:53-149`). Missing `type`: `command` → stdio, `url` → http (`mcp/config.ts:40-94`). `${VAR}` / `${VAR:-default}` expanded at discovery (`discovery/helpers.ts:573-592`); env values may be `!command`. Reader `JSON.parse` (no comments); writer `JSON.stringify(withSchema(config), null, 2)`, `$schema` first, unique `0600` temp + rename, folders `0700`, read-modify-write under `withFileLock(file)` (`mcp/config-writer.ts:16-80,112-200`). The lock (pi-utils `file-lock.ts`, pi-natives `file_lock/{mod,linux,unix,windows}.rs`): `<path.resolve(file)>.lock` → Linux abstract datagram socket `omp-file-lock-{xxh64(p, 0x4f4d502d4c4f434b):016x}{xxh64(p, 0x50492d46494c454c):016x}`, Windows named mutex `Global\<same>`, else `flock` on the sidecar; 50 × 100 ms. `[observed]` tf-hostd holding that socket makes omp's `tryAcquireFileLock` fail.
- **Enable/disable** (`mcp/config-writer.ts:296-379`, `mcp/config.ts:108-152`): `enabled` on the row's writable file, else project, else user; otherwise user-level `disabledServers` (always wins) / `enabledServers` (overrides a foreign `enabled: false`); lists sorted, removed when empty; each switch cleans the opposite list. `mcp.enableProjectConfig: false` drops project entries (`mcp/settings.ts:8-19`). Exa servers are always filtered (native integration, its key reused) unless they request extra tools; browser-automation servers are filtered while omp's own browser prelude is available (`mcp/config.ts:185-466`, `sdk.ts:2622-2661`).
- **Runtime.** `MCPManager(cwd, toolCache, loader)` (`mcp/manager.ts:354-359`): `setAuthStorage`, `discoverAndConnect`, `waitForStartup(ms) → {connected, pending, failed[{name, error}]}`, `getTools()` (`MCPTool.mcpServerName/mcpToolName/description`), `getConnection(name).serverInfo` (`mcp/manager.ts:1178-1360`, `mcp/tool-bridge.ts:740-760`). Sessions wait `mcp.startupTimeoutMs` (250 ms) and keep connecting. Tool names `mcp__<server>_<tool>` (`mcp/tool-bridge.ts:461-535`). No config watcher: external edits need `/mcp reload` (disconnect, rediscover, reconnect, refresh tools; `mcp-command-controller.ts:1833-1870`) or a restart. Restricted sessions (`--no-tools`) never start MCP (`sdk.ts:2629-2630`). Extensions get no `ctx.mcp`; the extension API exposes the whole package as `pi.pi` (`discoverAuthStorage`, `getMCPConfigPath`, `Settings`), and `@oh-my-pi/pi-coding-agent/mcp/*`, `/discovery`, `/capability/mcp` import fine from an `-e` extension `[observed]` (literal specifiers only; omp awaits the extension factory, so a one-shot extension needs no model).
- **OAuth.** `findMcpServerForAuth(name, cwd)` + `reauthorizeMcpServer(name, found, {authStorage, signal, onAuth, onProgress, onManualCodeInput})` (`mcp/oauth-reauth.ts:195-235,729-877`): anonymous probe, RFC 9728 resource metadata (`<origin>/.well-known/oauth-protected-resource<path>`) → RFC 8414 / OIDC metadata (`mcp/oauth-discovery.ts:241-610`), client id precedence configured > persisted > stored > DCR (`{client_name: "oh-my-pi", redirect_uris, token_endpoint_auth_method: "none"}`), PKCE S256, `runMcpOAuthFlow` (5 min) stores `{type: "oauth", access, refresh, expires, tokenUrl, clientId, clientSecret, resource}` under `mcp_oauth:profile:<profile>:<serverUrl>` in `<agent dir>/agent.db`, then writes `auth`/`oauth.clientId` back unless the entry relies on the URL-keyed credential (`mcp/oauth-flow.ts:16-34`, `mcp/oauth-reauth.ts:495-682,838-875`). Callback server (pi-ai `registry/oauth/callback-server.ts`): `localhost` = `127.0.0.1` + `::1` on `oauth.callbackPort` / the redirect URI's port / 3000, path `/callback`, random-port fallback only without a pinned client id or redirect URI (`mcp/oauth-flow.ts:96-247`); it validates `state`, answers 200 on success, 500 otherwise, and races `onManualCodeInput` (a pasted URL or `code[#state]`, `parseCallbackInput`). Sign-out: remove the credential rows (auth block id + URL-keyed ids) and strip `auth` (`mcp-command-controller.ts:1584-1640`). `[observed]` the whole flow runs headless in a one-shot extension against a local OAuth server (tf-hostd's `mcp.authStart`).
- **Smithery** (`mcp/smithery-registry.ts`): `GET https://registry.smithery.ai/servers?q=&pageSize=` (no key needed `[observed]`), details per entry, config `http` (hosted, no settings) or `bunx -y @smithery/cli run <name> --config {}` with schema inputs; key from `SMITHERY_API_KEY` or `<agent dir>/smithery.json` (`mcp/smithery-auth.ts`).

## 12. Login providers, credentials and accounts (omp 18.13.3 source, 18.13.2 binary)

pi-ai / pi-utils 18.13.3 from npm; `[observed]` = run against omp 18.13.2 with a temp `PI_CODING_AGENT_DIR`. Provider records come from compiled `@oh-my-pi/pi-catalog` auth rules (`registry/registry.ts:1-33`, `registry/build.ts:52-74`), so exact callback ports and paste flags per provider are not in the source; TeleFlock reads them at run time from what `omp login` prints.

- **Agent dir.** `PI_CODING_AGENT_DIR` overrides the whole agent dir (`agent.db`, `config.yml`, `models.yml`) unless a named profile is active (`OMP_PROFILE` > `PI_PROFILE` → `<config root>/profiles/<p>/agent`); `PI_CONFIG_DIR` renames the config root. Default-profile XDG data dirs can move `agent.db` when they exist (pi-utils `dirs.ts:360-470,600-642`). Labs: `PI_CODING_AGENT_DIR=/tmp/…` and an empty dir gives `omp models --json` → `{"models":[]}` `[observed]`: no credential, no model.
- **Store.** `agent.db` table `auth_credentials (id, provider, credential_type 'oauth'|'api_key', data JSON, disabled_cause, identity_key, created_at, updated_at)`, rows in `id` order, active = `disabled_cause IS NULL`; no default/priority column (`auth/sqlite-credential-store.ts:455-468,787-807`). OAuth `data` holds the tokens plus identity (`email`, `accountId`, `projectId`, `orgId`, `orgName`, `enterpriseUrl`); `identity_key` is `account:…`, `email:<lowercased>`, `project:…` (org-scoped providers add `|org:…`). A login with the same identity updates the row in place; a different identity adds a row (several accounts per provider); an OAuth login soft-disables API keys of the provider (`replaced by oauth login`). Causes: `deleted by user`, `logged out by user`, `replaced by …`, `oauth refresh failed: …` (`auth/pool.ts:631-648`, `auth/refresh.ts`). There is no re-enable: a new login of the identity replaces the tombstone. Session pins: cache key `session:sticky:<provider>:<sessionId>` → `{credentialId, …}` (30-day TTL; `auth/affinity.ts`).
- **Ranking, no default.** omp spreads sessions over a provider's accounts (session hash start, usage/limits ranking, reserves); `auth.accountPolicies[] {provider, account {email|accountId|projectId|orgId}, priority, reservePct, …}` in `config.yml` boosts an account after the hard checks (`auth/select.ts:512-630`, `auth/rank.ts:74-160`); `/session pin` is per session. TeleFlock's "preferred" = priority 100 for one exact identity.
- **`omp login [provider]`** (`cli/login-cli.ts`, `cli/oauth-terminal.ts`): one readline over piped stdio (`[observed]` works without a TTY). Prints `Open this URL in your browser:` + URL, optional `Local shortcut (this machine only): http://localhost:<port>/launch`, provider instructions, blank line; progress lines; questions `<message> (<placeholder>): `; for paste-code providers `Paste the authorization code (or full redirect URL): ` racing the loopback callback (first valid wins; a pasted URL needs no matching host, a code without state is accepted; `registry/oauth/callback-server.ts:609-690`). Success `\nLogged in to <name>[ as <who>]` then `Credentials saved to <db>`; `Login failed: <msg>` on stderr, exit 1; `No credentials were stored for <name>.`. `openBrowser: true` opens the URL on the machine running omp (`xdg-open`/`open`/PowerShell). The readline is closed in `finally` and model discovery for the provider is refreshed after a login.
- **Mechanisms.** Loopback code flow: `OAuthCallbackFlow` binds `localhost` (127.0.0.1 + ::1) on the preferred port, falls back to a random port (`Preferred port X unavailable, using port Y`) unless an exact `redirectUri` forbids it; `redirect_uri = http://<host>:<port><path>`; 5 min timeout; `/launch` 302s to the auth URL. Device code (GitHub Copilot, Kilo, OpenAI Codex device, generic RFC 8628): `onAuth(verification URL, "Enter code: …")`, polling, no callback. API-key logins: optional `onAuth(url, instructions)` then a key prompt, optional validation (`registry/engine/api-key.ts`). Native-scheme callbacks (GitLab Duo `vscode://`, Z.ai `zcode://`) fall back to paste.
- **Other surfaces.** `omp auth-broker list --json` → `[{id, name}]` login providers (not credentials). RPC (`--mode rpc`): `get_login_providers`, `login` (UI requests `open_url`/`notify`/`input`; refuses secret prompts and prompts before the URL; no cancel), `get_logout_accounts` → `{credentialId, provider, label, detail, type, active}`, `logout {providerId, credentialId}` (one row). `omp usage --json` → `reports[]` (limits, no row id), `accountsWithoutUsage[]`, `disabledCredentials[]` (actionable OAuth tombstones with row id and cause). `omp auth export` dumps secrets (never used). Auth broker: `OMP_AUTH_BROKER_URL` / `auth.broker.url` (+ token) switch storage to the broker; logins still work, credential rows live there.
- **Remote login.** omp's own `omp auth-broker login <provider> --via=user@host` is `ssh -L <port>:127.0.0.1:<port>`: the same-port forwarding TeleFlock does with `tunnel.open {localPort}` (architecture §3.14), plus the paste fallback when the port is taken on the device.

## 13. Choosing an account per model (omp 19.0.1 binary, `omp://` docs)

Problem: a provider whose accounts differ in which models they may use (Anthropic serves Claude Mythos to some organizations only). A request for such a model on an account without access gets HTTP 404 `{"type":"error","error":{"type":"not_found_error","message":"model: <id>"}}`. Evidence: sessions on omp 18.20.0 whose requests on one credential 404 for the model while requests on another credential answer, each assistant message naming its `credentialId`; `strings` of the omp 19.0.1 binary; `omp --help`, `omp usage --help`, `omp token --help`, `omp dry-balance --help`; `omp://auth-broker-gateway.md`, `omp://session.md`, `omp://settings.md`, `omp://rpc.md`.

- **What omp 19 does with the 404** `[source: binary]`. pi-ai's classifier turns it into an account-policy error only for provider `anthropic` and only when the model id matches the request's (`error.type === "not_found_error"`, `message.startsWith("model: ")`). The request then fails over before anything is written (the pre-stream retry loop around the key resolver): the credential gets block scope `model-policy:<id>` until now + 60 s (`auth/blocks.ts`, `Fn = 60000`, persisted in `agent.db` `auth_credential_blocks`, `updated_at` in seconds) and the request goes again on a sibling not blocked for that scope. So in 19 a refusal usually costs one extra request and is visible only as that block row; it reaches the transcript when no sibling can take the request (all refused, or the ones with access blocked for usage), as a failed assistant message with the refusing `credentialId`.
- **A pin on the refusing account goes** `[source: binary]`. On that failover omp's `rotate` clears the session's affinity when it points at the failing credential (`affinity.clear` unless the session's pin is another account), the user's explicit `/session pin` included, and the request goes on on a sibling. So a pin only holds an account while it serves the model; the next selection ranks again.
- **Blocked accounts are skipped, pinned or not** `[observed: lab]`. After a usage-limit 429 omp blocks the account (`auth_credential_blocks`, scope `''`/`shared`, until the reset or retry-after) and sends the session's requests elsewhere, an explicit pin notwithstanding, while `omp usage` keeps serving its cached report (still showing room) for minutes.
- **No pin API for a subagent** `[source: binary]`. `/session pin` (`pinCurrentProviderOAuthAccount`) is a method of one AgentSession; extensions get only the main session. TeleFlock reaches a subagent's session through omp's internal agent registry and lifecycle manager (as for its other subagent controls), so a subagent can move only where those internals load; upstream ask: a supported per-session pin (by session id) for extensions.
- **Why it repeats.** Ranking (`auth/rank.ts`: blocked, plan gate, allowance, reserve, priority, usage) has no notion of model access beyond that one-minute block, and the usage report has no per-account model list. Once the block lapses, a cold or blocked session pin re-ranks and may pick the refusing account again; a session whose accounts with access are out of usage stops on the 404 although the refusing accounts show room.
- **Levers that exist.**
  - `/session pin <number|email|account id>` (TUI; `pinCurrentProviderOAuthAccount` on `AgentSession`, present since at least 18.20): an explicit pin "is never moved by ranking, reserve or reclaim", is saved with the session (`credential_pin` entries, `session:sticky:<provider>:<session>` with `explicit: true`), and a revived subagent takes an explicit parent pin. Limits: OAuth accounts only, refused while the session streams, keyed by the session's current provider; a blocked pinned account still falls through to a sibling (which may be a refusing one). The safest per-session lever; not wired by TeleFlock yet (it needs a bridge op calling `pinCurrentProviderOAuthAccount(credentialId)` for the main session and live subagents, then omp's F5).
  - `authStorage.sessions.restrict(provider, sessionId, identityKeys)` (SDK; `omp://auth-broker-gateway.md` "Per-agent and per-session pools"): the session uses only the listed accounts and fails rather than borrow another. In-memory, per provider (not per model), the caller must lift it; stricter than needed.
  - `task.agentAccountPools` (settings, per subagent name) and `OMP_AUTH_BROKER_ACCOUNT_POOL_FILE` (broker clients): account pools by agent or process, not by model.
  - `auth.accountPolicies[].priority`: one global ranking per account, not per model.
  - Writing `model-policy:<id>` blocks with a long expiry into `auth_credential_blocks`: exactly the wanted effect across omp processes, but it writes omp's private store (triggers, cleanup at start) and is no supported interface: rejected.
  - Not levers: `retry.fallbackChains` (switches the model, not the account); `omp usage --json` / `omp usage accounts` (identities and quota windows, no model access); `omp dry-balance` (dry-runs the ranking; `--bench` sends a live request per account, which would test access but spends quota); `omp token --list` and the RPC `get_logout_accounts` (accounts only).
- **What omp would need** (upstream issue): remember a model refusal per credential for longer than a minute (hours, cleared by a successful request on that credential and model) and rank it out for that model in session selection, not only in the failover; expose model access per account (`omp usage --json`, `omp usage accounts`); a per-model account preference (`auth.accountPolicies[].models` allow/deny) or a session pool keyed by model; optionally an extension event when a request fails over to another credential (credential, model, reason), so a host learns refusals without reading `agent.db`.

---

## Open risks

1. **Injection fragility (I2, I4, I7).** Mitigate with the bridge. Where injection is still used, always read the pane after injecting and verify that the composer is empty.
2. **Bridge `/tf-attach` requires one injection.** The command context captured from that invocation was still valid on later calls `[observed]`. Whether it survives `/new` or `/resume` (a session switch) is untested `[inferred: re-attach on session_switch to be safe]`.
3. **`sendUserMessage(followUp)` is invisible and abort-dropped** (§9.3).
4. **The stats sync is a side effect** of `omp stats --json`. It writes `~/.omp/stats.db`, which is omp's own DB, not config, so it is acceptable.
5. **Keybindings may be remapped** per host (`~/.omp/agent/keybindings.yml`).
6. **`@oh-my-pi/omp-stats` source is not in `.research`.** The bucket semantics in this doc are observed (hourly/daily), not read in code.

---

## Samples index (`docs/research/omp-samples/`)

| File | What |
|---|---|
| `session-lab1-main.jsonl` | Full lab session: model, thinking, fast, plan, goal, todo, steer, abort, async-result, ask, title |
| `session-lab2-approval.jsonl` | `--approval-mode always-ask` run (approval not journaled) |
| `session-lab3-fork-header.jsonl` | Fork header with `parentSession` and `providerPromptCacheKey` |
| `session-lab5-bridge.jsonl` | Entries produced through the bridge extension |
| `tf-bridge-probe.ts` | The companion-extension probe (unix socket, newline JSON) |
| `rpc-probe.jsonl` | RPC `ready`, `get_state` (trimmed), thinking levels, command list (names), `command_output` |
| `models.json` | `omp models --json` |
| `stats-json.trimmed.json` | `omp stats --json` (first 2 items per list) |
| `usage-json.redacted.json` | `omp usage --json --redact` |
| `collab-list.json` | `omp collab list --json` |
| `herdr-agent-get-omp.json` | `herdr agent get` for an omp pane |
| `btw-history-entry.json` | BTW sidecar record |

---

## omp 19.4.9 – 19.7.1 (review for TeleFlock 0.10.0)

`bun scripts/omp-watch.ts` 19.4.8 → 19.7.1 (installed omp 19.7.1), read in `.research/omp-src/` and the 19.4.9 – 19.7.1 packages from npm. Bridge changes: `docs/bridge-protocol.md` "Bridge 2.10.0" › "omp 19.7.0".

| omp change | Version | TeleFlock | Why |
|---|---|---|---|
| `/reload [tree] [keep]` replaces `/reload-plugins` (`/refresh` stays as its alias); `/wrapped [year]` | 19.7.1 | matched | Both catalogs gate them by omp version (`SINCE`); `/reload-plugins` and `/wrapped` left them with 0.10.3 (omp ≥ 19.8.4 has neither: they would reach the model as a prompt). The plugins and rules reloads send `/reload keep` to a 19.7.1 session and `/reload-plugins` to an older one (`ops/mcp/reload.rs` `Reload::command`, by the version the session's bridge reports). `/mcp reload` is unchanged. |
| `/perf [days]`, `/precise [prompt]`, `/refresh` | 19.4.10, 19.6.0, 19.7.0 | matched | Both catalogs (`ompCommands.ts`, hostd `inject::CATALOG`), gated by omp version (`SINCE`): on an older omp the name would reach the model as a prompt. `/precise <task>` is a Dispatch first command that replaces plan mode (`sessionMode`). |
| `/branch` and `/handoff` reworded; `/handoff --local`; `/modelpreset clear`; `/resume @agy`; `/secrets rm #<n>`; `/compact spotlight\|shake\|smolscan` | 19.4.9 – 19.6.1 | matched | Catalog descriptions, argument hints and choices; `/compact <method>` goes to omp, other text stays TeleFlock's compact focus. |
| Precise mode (`SessionModeState.precise`, exclusive with plan, vibe, goal) | 19.6.0 | matched | Bridge `state.precise` (latest `mode_change`), replica journal, `SessionMeta.precise`; the session header's Plan chip shows "Precise on" and leaves it (`/precise`); `setPlan` refuses with a clear reason while it is on. Vibe and loop modes have no chip in TeleFlock, so none for them. |
| Extension widgets and `onTerminalInput` scoped to a conversation (Breaking) | 19.4.10 | nothing to redo | The bridge registers neither; its status line entry (`setStatus`) survives a switch, its keystroke watch is the interactive mode's `interceptInput`, its dialog wrappers sit on the shared UI context. |
| `cfgDisabledExtensions` read-only effective list; `cfgDisabledExtensionList` writes; project / `--config` `disabledExtensions` append; `enabledExtensions` (Breaking) | 19.4.11 | reads unchanged; switch caveat noted | `teleflock-plugins.ts` only reads `cfgDisabledExtensions.get(settings)` (still a handle with `get`, now the effective list: exactly what the skill rows want). Skill switches still write the global `disabledExtensions` through `omp config set`: a skill a project layer disables, or one a global `enabledExtensions` re-enables, can't be switched there; the re-read list shows the state omp applies. Not changed in this release. |
| `/modelpreset switch` sets `modelPreset`, sessions remember their preset, presets override only their roles (Breaking) | 19.6.1 | matched | `host.models` applies the default preset (`ModelCatalog.roles`, `preset`): Dispatch's `@role` menu and the launch forms' host defaults show the models a new agent runs. `getRoleModels` keeps preset roles on the host side (`SessionRoleModels.preset`); the session's own roles are the runtime layer's entries only, so "Save for this session" never copies a preset into overrides. Host sync copies `modelPreset` / `modelPresets` as ordinary settings. |
| `ctx.ui.searchSelect`, the `/review` and `/annotate code-review` pickers | 19.6.1, 19.7.0 | matched | The bridge races omp's live selector against omp's own dialog fallback offered to TeleFlock (pages, Load more, Search). |
| `approval` dialog option; RPC / collab `approval: true` on permission selects | 19.5.1 (collab ≤ 19.4.8) | matched | Tool approvals, `cfg://` approvals, the report_tool_issue consent and `approval` selects carry it to hostd, which makes any flagged select an approval (`UiRequestFrame::Select.approval` → `NeedsKind::Approval`): decide for me only declines it, whatever its labels read. |
| MCP elicitation (`declinableFormDialog`) checks the schema's `default` | 19.4 | matched | A declinable form's checked options get no ★ (they are the server's defaults, not the agent's recommendation), so decide for me never answers an MCP server's form with them. |
| `video_read` tool, `VideoReadToolDetails` | 19.4.10 | matched (row title) | The replica titles it as omp labels it: "Video read <video> <start>–<end> s", "metadata of …" (`replica/tools.rs`); its result shows in the generic tool card. |
| `out://` replies, `BashToolDetails.replies` / `EvalToolDetails.replies` removed | 19.6.1 | unchanged | Still read when an older omp sends them; nothing reads them as required. |
| `ensurePersistedRoster(registry, sessionFile?, storage?)` | 19.7.0 | unchanged | An added optional parameter; the restore calls it as before. |
| `shell-viz` `shellVisualization`, `context-viewer` "stale" imports | 19.4.8, 19.7.0 | unchanged | Guarded dynamic imports with fallbacks, as on 19.4.8 (the script view uses `attachedShellVisualization`, the context overview the bridge's own attribution). |
| `edit` default mode `sloppy`, unknown `@@:` headers rejected (Breaking) | 19.5.0, 19.7.0 | not needed | Edit cards render the result's diff, not the patch text. |
| Bash `async` argument, `async.enabled`, `bash.autoBackground.*`, `eval.autoBackground.*`, `bash.reapBackground`, `encourageEdits`, `provider.appendOnlyContext`, `out.enabled` removed | 19.4.9 – 19.7.0 | not needed | Settings come from omp's own schema; no TeleFlock feature sets them. |
| `@int:` replaces `@mcp:` mentions (Breaking) | 19.5.0 | not needed | TeleFlock's composer offers no `@mcp:` mentions. |
| New settings (`task.maxIdleAgents`, `task.pendingJobs`, `wait.watchdog`, `display.stepSummaries`, `display.usage.*`, `composer.*`, `images.evictionStep`, `live.*`, `computer.*`, `providers.*`, `dev.perfSampling`, …) | 19.4.9 – 19.7.0 | by itself | Settings → omp renders every key of omp's schema. Step captions in the session tree: TreeSecrets' `getTree` labels. |
| `ctx.startAsyncJob`, `ctx.startAgent`, `AgentProgress.currentToolCommands`, `SessionState.isRetrying`, TSP / Tern / computer use / `/live` devices, `omp spot`, `omp render-system`, RPC events | 19.4.9 – 19.7.0 | not needed | Extension, Tern, terminal or RPC surfaces TeleFlock does not drive; subagent rows keep their tool labels. |

---

## omp 19.7.1 – 19.8.14 (review for TeleFlock 0.10.3)

`bun scripts/omp-watch.ts` 19.7.1 → 19.8.14 (installed omp 19.8.14), read in `.research/omp-src/`. Bridge changes: `docs/bridge-protocol.md` "Bridge 2.13.0"; what the transcript shows: `docs/architecture.md` §3.4 "omp 19.8's transcript additions", §3.5 "Compacting".

| omp change | Version | TeleFlock | Why |
|---|---|---|---|
| omp's compaction divider: method, tokens before and after or freed, trigger, fallback, warning, the whole summary | 19.5 – 19.6 (missed in the last review) | matched | `CompactionItem` carries all of it (`replica/compaction.rs`), the row says it in the same words; the shake and spotlight marker is a row too. |
| The exact method and trigger of a running compaction (a symbol on the event object) | 19.7.1 | matched | `state.compaction.mode` / `trigger` (bridge 2.13.0). omp names no method for a plain `/compact` until it is done. |
| `/wrapped`, `omp wrapped` removed | 19.8.4 | matched | Gone from both catalogs, `/reload-plugins` with it. TeleFlock's own Flock Wrapped has nothing to do with it. |
| `/dose`, `/text-tools`, `/usage reset <provider>/<credential>[:<credit>]`, `/prewalk` arguments, `/subagents` (alias of `/hub`), `/memory reset\|rebuild` | 19.7.1 – 19.8.13 | matched | Both catalogs, new names gated by omp version (`SINCE`). |
| `thinkingTitles` | 19.8.9 | matched | `ThinkingItem.title`; Claude's `narration` blocks (18.12) are part of the reply now, as in omp's TUI. |
| MCP servers over `mcp.namespaceThreshold` as one `mcp-<server>` command and an eval namespace | 19.8.2 | matched | Tool commands and `ToolItem.label` say `server/tool`; an eval cell a server failed offers the MCP fixes. |
| `mcp://` resources | 19.4.6 | matched (label) | A `read` of one is "MCP resource". No fixes on a failed one: omp's result doesn't name the server. |
| Background jobs an eval cell leaves running (`EvalToolDetails.backgroundJobs`; bash calls' since 19.7) | 19.8 | matched | `ToolItem.jobs`, linked to the Jobs panel. |
| `BashToolDetails.job`, `terminalId` removed | 19.8 | not needed | `job` names the foreground run a call still waits on; nothing read `terminalId`. |
| Eval results: `isError` for `hasError` (Breaking) | 19.8.13 | nothing to redo | The replica reads the message's own `isError`, which says the same. |
| `CfgWriteDetails.sessionEdit`, `modelRoleStorage: session` | 19.8.7 | matched | A `cfg://` write is a setting card, "this session" for a session edit; TeleFlock's per-session roles stay the runtime layer's. |
| Todos changed outside the `todo` tool; a `todo` call that only looks | 19.8.7 | matched | The `user_todo_edit` entry holds until the next `todo` call that changes the list. `todo_updated` is RPC's and ACP's. |
| Usage unit `kwh`, balances without a limit, debts, windows past their limit | 19.8.9, 19.8.10 | matched | `LimitWindow.remaining`; "0.35 / 1 kWh", "$9.20 left", "$1.50 overdrawn", "107% used". |
| New sign-ins (Neuralwatt, Sarvam, SubQ, Fireworks Nexus, Stencil's omp pass, …); `factory-droid` removed (Breaking) | 19.8.0 – 19.8.10 | matched | Names and marks in `accounts/providers.ts`, which every provider id shown goes through now (`amazon-bedrock` → Amazon Bedrock). |
| Tool calls a model writes as text no longer run; omp asks once per model (Breaking) | 19.8.12 | matched | The consent is answered in the app through the bridge's dialog race, "Dangerously …" as the dangerous choice, "(recommended)" as ★. |
| omp asks once when an update changed the default of a setting the user had set | 19.8.13 | matched | Its fullscreen page is offered as a question (bridge 2.13.0). |
| `steeringTarget: aside`, asides, `/btw`'s `<inject>` | 19.8.2 – 19.8.13 | matched | "Asked aside" and "A side answer's message for the agent" (bridge 2.13.0). |
| A stalled request is explained after a minute (`display.requestStatusDelaySeconds`) | 19.8.5 | matched | The session's strip waits a minute without a sign of life. |
| Models that can't stop thinking offer no Off | 19.8.8 | matched | `ModelInfo.thinking` has no `off` for them (`thinking.requiresEffort` without `suppressWhenOff`). |
| The meter counts anew after a model switch; Fast state of models that always use it; limits that fail when the auth broker does | 19.8.3 – 19.8.10 | by itself | Read from omp: its context usage, its fast state, `omp usage`'s error. |
| 19 new settings, 4 changed | 19.8 | by itself | Settings → omp renders omp's schema. |
| Audio attachments for more models; the whole output of a truncated `!` command kept | 19.8.0, 19.8.13 | was supported | Any file attaches by its path on the host; the log is among the session's artifacts. |
| Automatic compaction prefers a background handoff without server compaction | 19.8.13 | was supported | A handoff beside the turns shows as such while it runs, its row after. |
| `EditToolDetails.editedPaths`, `ReadToolDetails.readTarget`, stage and estimate of vibe workers | 19.8 | not needed | Cards read paths from the arguments and the diff; TeleFlock's subagent rows show omp's `AgentProgress`, which vibe workers don't use. |
| Collab guests run no turns of their own; `set_host_tools` refuses `mcp__` names; `pi-utils` exports moved (Breaking) | 19.8.7, 19.8.13 | not needed | tf-hostd's guest never ran one, its tools are `teleflock_*`, and no extension of TeleFlock imports those names. |
| Extension API for model providers (`supportsCatalogRule`, `optionalRules`, `sideTurnCache`, `omitMaxOutputTokens`) | 19.8.11 – 19.8.13 | not needed | TeleFlock's extensions register no provider. |
| RPC, ACP and Tern (`/loop`, `/plan on`, `/goal` over RPC, `dictation_levels`, `<omp-tool-view>`, agent cursors, link schemes), `/live` on Stencil, OpenTelemetry, `omp plugin doctor`, Nix, `--resume-prefix` | 19.8 | not needed | Surfaces TeleFlock doesn't drive, or omp's own terminal. |
