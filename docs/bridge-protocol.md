# TeleFlock bridge protocol

The wire between **tf-hostd** (`crates/tf-hostd/src/bridge.rs`) and the omp companion extension
**teleflock-bridge** (`host/teleflock-bridge/teleflock-bridge.ts`). Architecture: §4.

The control plane (ops on the live TUI session, `state` events) is protocol `v: 1` from bridge 1.0.
Bridge **2.0.0** adds the **data plane** without changing `v`: a live feed of the session in omp's
collab frame shapes, prompts with images, the session's dialogs and subagent control. A bridge
announces it in [`hello.caps`](#hello); see [Data plane](#data-plane-bridge--200).

## Transport

| Platform | Endpoint | Notes |
|---|---|---|
| Linux / macOS / WSL | `<home>/run/bridge.sock` | Unix socket, mode `0600`, dir `0700`. hostd replaces a stale file on start. |
| Windows | `\\.\pipe\teleflock-bridge-<USERNAME>` | For a home other than `%USERPROFILE%\.teleflock`: `…-<USERNAME>-<fnv1a32(home) as 8 hex>`. Remote clients rejected. Every pipe instance carries a protected DACL granting `GENERIC_ALL` to the current user's SID and SYSTEM only. |

The extension resolves `<home>` in this order:
1. `TF_BRIDGE_SOCK`, which overrides the whole endpoint verbatim.
2. Its own location, when deployed as `<home>/ext/teleflock-bridge.ts`. omp inherits the herdr pane's env, which usually lacks `TF_HOSTD_HOME`, so this is what makes app-deployed lab and real homes work.
3. `TF_HOSTD_HOME`.
4. `~/.teleflock`.

- hostd is the **server**; every omp process running the extension is a **client**: one connection per process (per hostd endpoint), even when the process loads several copies of the extension (see [One bridge per omp process](#one-bridge-per-omp-process-bridge--140)).
- Framing: **JSON lines**: one UTF-8 JSON object per `\n`-terminated line. Lines over 64 MiB close the connection.
- Every frame has a string `t` (frame type). Unknown `t` values and unknown fields are ignored by both sides.
- All keys are camelCase. Enum values are camelCase strings (`planPaused`, `xhigh`, `inPlace`).

### Authentication (`bridge.secret`)

On Windows another local user can create the pipe name before hostd does (the extension cannot check who owns a pipe), so every connection starts with hostd proving it knows a per-start secret. The handshake runs on every platform.

- At every start, before it listens, hostd writes 32 random bytes as **64 lowercase hex characters** (no newline) to `<home>/run/bridge.secret`. The file is replaced atomically (tmp file + rename) and is readable by the current user only: mode `0600` inside the `0700` run dir on unix, a protected DACL (current user + SYSTEM) on Windows.
- The extension reads the secret from `<home>/run/bridge.secret`, using the same `<home>` resolution as the endpoint. With a unix `TF_BRIDGE_SOCK`, it reads `bridge.secret` next to that socket instead. It reads the file fresh on every connection attempt, because hostd rotates it on restart.
- hostd's **first frame** on every connection is [`auth`](#auth). The extension sends nothing, not even `hello`, until it has verified that frame. It hex-decodes both values and compares them with `crypto.timingSafeEqual`.
- On a missing or unreadable file, a malformed or mismatched secret, a first frame that is not `auth`, more than 4 KiB before `auth`, or no `auth` within 5 s, the extension closes the connection, logs to the omp debug log, and retries on the normal 5 s schedule.
- The Rust clients of the **hostd** pipe (`tf-hostd attach`/`stop`) don't need the secret. After connecting, they check that the pipe's server process (`GetNamedPipeServerProcessId` → process token `TokenUser`) runs as the current user's SID. If it doesn't, they refuse with an error.

### Connection lifecycle (extension)
1. On `session_start` the copy claims the process slot (see below). Only the owner starts a 1 s managed ticker (`ctx.setInterval`) and connects; the other copies stay silent.
2. If not connected, it connects when the endpoint exists. After any failure or close it retries **every 5 s**.
3. On connect it waits for hostd's `auth` frame and verifies it (see [Authentication](#authentication-bridgesecret)). Only then does it send `hello` (`reason: "connect"`), once its probe of the omp internals behind `caps` finished (a few module imports, normally done long before).
4. Each tick (and right after every request and relevant omp event) it compares the live state with the last one it sent and pushes `state` / `queue_update` deltas.
5. When the omp session changes inside the same process (`/new`, `/resume`, `/fork`, `branch`), it sends a fresh `hello` with `reason: "switch"` and `previousSessionId`. A live feed ends there (2.0.0).
6. On `session_shutdown` it sends `bye` and closes.

Only the **main** agent session is bridged. A subagent's binding of the extension (`ctx.agent.kind === "sub"`) never connects; from 2.0.0 it hands its session's task bus to the owner copy (see [Subagents](#subagents)).

The TUI shows exactly one thing: a dim `⇄ teleflock` status-line notice while the owning copy is connected (copies share the status key; a copy only ever clears the notice it set).

### One bridge per omp process (bridge ≥ 1.4.0)

An omp process can load the extension more than once: the global install in `~/.omp/agent/extensions/` (the "TeleFlock bridge for every session" setup fix) is ambient and loads first, TeleFlock's launch recipe adds `-e <home>/ext/teleflock-bridge.ts`, and the two can be different versions. Before 1.4.0 each copy connected on its own, so hostd saw two connections per pid, routed requests to whichever said `hello` last, and `navigateTree` / `branch` / `newSession` failed with "could not capture the session command context" whenever that was not the copy omp runs `/teleflock-attach` in (omp's `getCommand` returns the **last** loaded extension's command).

1.4.0 copies coordinate through a process-wide slot, `globalThis[Symbol.for("teleflock.bridge")]`:

```ts
interface BridgeSlot {
  owners: Record<string, {version: string; stop(): void;  // active copy per hostd endpoint (socket path / pipe name)
                          relay?(frame: {channel: string; data: unknown; from?: string}): void}>; // 2.0.0
  cmdCtx?: ExtensionCommandContext;                        // stored by whichever copy's /teleflock-control ran
  attachWaiters: Array<() => void>;                        // called and removed by that handler
  uiReqSeq?: number;                                       // 2.0.0: last dialog reqId handed out in the process
}
```

- **Election.** On every main-session `session_start` / switch a copy claims `owners[endpoint]`: it becomes the owner when the slot is empty or the owner's `version` is lower (numeric `x.y.z` comparison). The highest version wins; on equal versions the first claimant (the global install) stays. A copy that takes over calls the previous owner's `stop()`, which closes its socket, stops its ticker and clears its status notice; the new owner then connects and says `hello`. Copies that do not own the slot never connect, tick or touch the status line. The owner releases the slot on `session_shutdown`.
- **Endpoints.** Copies resolve their endpoint independently (a global copy cannot use its location, see the resolution order above). They only end up with different endpoints when `TF_HOSTD_HOME` / `TF_BRIDGE_SOCK` disagree with the deployed copy's home; each of those hostds then still gets exactly one connection.
- **Command context.** 1.4.0+ copies capture it through their own hidden command `/teleflock-control`; older copies keep registering `/teleflock-attach` and keep the context to themselves. omp dispatches a command name to just one of its registrants, and in the lab (omp 18.13.1) that was the legacy global copy, not the `-e` copy, in the first omp started after the extension file changed, so a shared name could never be relied on. Every 1.4.0+ copy's handler stores the context in `cmdCtx` and resolves `attachWaiters`, so the owner finds it whichever 1.4.0+ copy omp ran the command in. `state.attached` reads the slot.
- **Compatibility contract.** The slot is shared across versions: later versions keep these fields and their meaning and only add optional ones. Copies older than 1.4.0 do not know the slot; hostd arbitrates them (see `hello`).
- **2.0.0 additions.** An owner's `relay` takes the task-bus frames that copies loaded in subagent sessions see (see [Subagents](#subagents)); an owner without it (1.4.x) simply gets none. `uiReqSeq` keeps dialog request ids unique for the process lifetime, also across a takeover, so a late `uiResponse` can never answer an unrelated dialog.
- **2.13.0 additions.** Each of omp's worker threads has a `globalThis`, and with it a slot, of its own, in which a stand-in passes on to the owner ([Subagents on worker threads](#subagents-on-worker-threads-no-flag)). For it owners have the optional `notice`, `limitFailed`, `join` and `leave`, and `askSecret` takes the asking subagent as its third argument.

## Frames: extension → hostd

### `hello`
```json
{"t":"hello","v":1,"reason":"connect","previousSessionId":null,
 "pid":254512,"sessionId":"01a15b7f-298b-7641-aa67-c71874a55647",
 "sessionFile":"/root/.omp/agent/sessions/-tmp-w/2026-…_01a15b7f-….jsonl","cwd":"/tmp/w",
 "ompVersion":"18.13.2","bridgeVersion":"2.0.0","tui":true,
 "caps":{"live":1,"dialogs":true,"subagentCtl":true,"prompt":true},
 "state":{ …CtlState… }}
```
- `reason`: `connect` (new connection) or `switch` (same connection, new omp session).
- `tui`: omp runs the interactive TUI (`ctx.mode === "tui"`). Ops marked **TUI** below need it.
- `bridgeVersion`: omp loads the extension once per process, so a session keeps the bridge it started with. 1.1.0 runs `btw` through omp's own `/btw` (follow-ups, `getBtwHistory`); hostd refuses a `btwId` follow-up to an older bridge with `unsupported` and the hint to restart the agent. 1.2.0 adds the schema-dump mode (see "Schema dump"); 1.3.0 the settings-write mode (see "Settings write"); 1.4.0 the process slot ([One bridge per omp process](#one-bridge-per-omp-process-bridge--140)); 2.0.0 the [data plane](#data-plane-bridge--200).
- `caps` (2.0.0; absent before): `live` is the live-feed version (1); `prompt` that the `prompt` op exists; `dialogs` that the dialog wrappers sit on omp's UI context (false without a UI, e.g. print mode); `subagentCtl` that omp's `AgentLifecycleManager` (the instance omp runs) was found, so `agentCmd` works. hostd serves a session from the bridge, without collab, when `caps.live ≥ 1`. 2.1.0 adds one flag per feature: see [Bridge 2.1.0](#bridge-210).
- hostd keys sessions by `sessionId`. When two connections claim the same id, the latest `hello` wins, with one exception for two connections of the **same pid** (several copies in one process, at least one older than 1.4.0): only the copy with the highest `bridgeVersion` (semver) is routed. An older copy's `hello` is answered with `welcome` but registers nothing (it drops a session it was still routed for), its events are ignored and no request reaches it. Equal versions fall back to "latest `hello` wins". A different pid always takes the session over (a new process resumed it).

### `event`
```json
{"t":"event","event":"<name>","sessionId":"…","data":{…}}
```
hostd attributes events to the connection's current session (from its last `hello`).

| `event` | `data` | When |
|---|---|---|
| `state` | `CtlState` | Any field changed: model, thinking, fast, mode, goal, title, idle, context, leaf, queue, plan review, attached. Covers architecture §4's `model` / `thinking` change events. Checked once per second and after events. |
| `queue_update` | `{steering:string[], followUp:string[]}` | The session's queue changed. Since 2.4.0 it is omp's own queue (`AgentSession.getQueuedMessages`), sent the moment omp's `queue_update` event says it changed (a steer queued, taken by the model, pulled back); before, the TUI queue band, read on the 1 s tick, which lagged steers the agent took by itself (omp before 18.13) and collab-guest steers. hostd merges its own list of prompts it queued (listed before it sends one, kept until its user row lands) into `meta.queue` / `omp.queue`. |
| `plan_review_requested` | `PlanReviewInfo` | omp opened its interactive plan review. |
| `plan_review_resolved` | `{reviewId, choice: string\|null, by:"local"\|"extension"}` | The review closed. `choice` is `null` when it was dismissed or cancelled. |
| `btw_delta` | `{btwId, turn, question?, text, done, error?}` | Side-question stream, per turn of a `/btw` conversation (`turn` 0 is the question, then one per follow-up; older bridges omit it). `question` comes with the turn's first frame. While `done:false`, `text` is a **delta**. The single `done:true` frame carries the **full final reply** in `text`, or `error` (`cancelled`, `interrupted`, or the failure). Sent for side questions asked through TeleFlock **and** for `/btw` typed in omp's TUI. |

### `res`
```json
{"t":"res","id":7,"ok":true,"result":{…}}
{"t":"res","id":7,"ok":false,"error":{"code":"busy","message":"handoff needs the agent to be idle"}}
```

### `bye`
`{"t":"bye","sessionId":"…"}`: sent on `session_shutdown`, just before closing.

### `live` (2.0.0)
`{"t":"live","seq":17,"f":<frame>}`: one frame of the [live feed](#live-feed). `f` is shaped exactly like an omp collab host→guest frame (`event`, `state`, `bus`, `agents`, `ui-request`, `ui-request-end`).

### `resync` (2.0.0)
`{"t":"resync","seq":1,"sessionId","sessionFile","leafId","lastEntryId","live":{"streaming":bool,"frames":[<frame>…]}}`: the snapshot that starts a live feed and replaces one that overflowed. See [Live feed](#live-feed).

## Frames: hostd → extension

### `auth`
`{"t":"auth","v":1,"secret":"<64 lowercase hex>"}`: always the first frame on a connection, sent before the extension says anything. The extension must verify `secret` against `<home>/run/bridge.secret` before it serves any request or sends `hello`. It does not check `v`.

### `welcome`
`{"t":"welcome","v":2,"hostd":"0.9.5","caps":{"progress":true}}`: sent after every `hello`. Until bridge 2.6.0 the extension ignored it (hostd before 0.9.5 sends `{"t":"welcome","v":1,"hostd":"…"}`). Bridge ≥ 2.6.0 reads `caps`: `progress` means hostd reads `state.progress` ([Main-agent progress](#main-agent-progress-welcomecapsprogress)), and only then does the bridge ask the agent for estimates, so an older hostd costs the session nothing. Bridge ≥ 2.11.0 reads `requestTrace` the same way: hostd reads `state.request` ([The provider request in flight](#the-provider-request-in-flight-capsrequesttrace-welcomecapsrequesttrace)).

### `req`
```json
{"t":"req","id":7,"op":"setModel","params":{"model":"anthropic/claude-haiku-5-5","thinking":"low"}}
```
`id` is a positive integer, unique per hostd. Every `req` gets exactly one `res`, unless the connection drops first. `null` param values count as absent.

## Shared shapes

```ts
type CtlState = {
  model?: {provider: string; id: string; label?: string};
  thinking?: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"|"auto";
  fast: boolean;                         // any service tier is priority/ultrafast
  mode: "normal"|"plan"|"planPaused";    // from the branch's last plan mode_change entry
  goal?: {objective: string; status: string; tokensUsed?: number; budget?: number}; // active/paused/budget-limited only
  title?: string;
  idle: boolean;
  context?: {tokens: number; window: number; pct: number};
  leafId?: string;
  queue: {steering: string[]; followUp: string[]};
  planReview?: PlanReviewInfo;           // open review, if any
  compaction?: {since: number; mode?: string; auto?: true; background?: true}; // omp compacts the session now ("Bridge 2.12.0")
  attached: boolean;                     // command context captured (see "TUI mechanics")
};
type PlanReviewInfo = {
  reviewId: string; title: string|null; planPath: string|null; content: string;
  choices: {id: "execute"|"compact"|"keep"|"refine"|"save"; label: string; disabled: boolean}[];
  tiers: {role: string; provider: string; model: string; thinkingLevel: string|null}[];
};
type TreeInfo = {                        // = tf_proto::TreeInfo
  nodes: {id: string; parentId: string|null; kind: "user"|"assistant"|"summary"|"compaction"|"other";
          label: string; at: number; onPath: boolean; children: number}[];
  leafId: string|null;
};
```

`getTree` includes only conversational entries: user and assistant messages, branch summaries, compactions and custom messages. Housekeeping entries (model, thinking, title and mode changes, custom state) are folded into their nearest conversational ancestor, so `parentId`, `children` and `leafId` refer to visible nodes only. `label` is whitespace-collapsed and cut to 120 characters. An assistant node's label is, in order (bridge ≥ 2.10.0): omp's step caption when the session has one (omp ≥ 19.4.11, `display.stepSummaries`: a `model_usage` entry with `purpose: "step-summary"` whose `parentId` falls in the step, the step being the latest assistant message at or before it; the caption is `completion.reply` normalized like omp's `normalizeStepSummary`); else its first non-blank text block; else its tool calls' intents (omp's intent argument `i`), deduplicated and joined with ` · `; else the calls' names with a short primary argument (`read docs/x.md`, `bash git log`; the argument is the first of `command`, `pattern`, `query`, `path`, `file_path`, `url`, `name` the call has, else its first string argument, one line, 60 characters); else `[image]`. Bridges before 2.10.0 label a tool-call-only message `[tool calls]` (hostd relabels those from its replica, architecture §3.3 "Session tree labels").

## Ops

**TUI** marks ops that need `tui: true`; otherwise they fail with `unsupported`. The hostd timeout is what `BridgeHandle` waits before returning `Timeout`.

| op | params | result | Mechanism | TUI | hostd timeout |
|---|---|---|---|---|---|
| `ping` | – | `{pong: ms}` | – | | 10 s |
| `getState` | – | `CtlState` | read | | 10 s |
| `setModel` | `model` (`provider/id`, bare id or `@role`), `thinking?` | `CtlState` | `ctx.models.resolve` + `pi.setModel` (+ `pi.setThinkingLevel`) | | 10 s |
| `setThinking` | `level` | `CtlState` | `pi.setThinkingLevel` (omp clamps per model) | | 10 s |
| `setFast` | `on` | `CtlState` | `/fast on\|off`. Without the TUI: `pi.setServiceTier(family, "priority"\|undefined)`. Fails `unsupported` if the tier doesn't stick. | | 30 s |
| `setPlan` | `on` | `CtlState` | Walks `/plan` (off → on → paused → off) until the mode matches | ✓ | 30 s |
| `goal` | `op`: `set\|pause\|resume\|drop\|budget`, `objective?`, `budget?` | `{}` | `/goal set <objective>` (then `/goal budget N`), `/goal pause\|resume\|drop`, `/goal budget <N\|off>` | ✓ | 30 s |
| `compact` | `instructions?` | `{running?}` | `ctx.compact`, answered once omp is at it (`running: true`) or with its reason not to begin (`nothing_to_compact`), [Bridge 2.12.0](#bridge-2120). Before 2.12.0: `{}` or a failure once omp is done. | | 30 s; before 2.12.0 none (hostd answers its app after 2 s) |
| `compactCancel` (2.12.0) | – | `{}` | omp's Esc while it compacts; `not_found`: it doesn't | | 10 s |
| `rename` | `title` | `{title}` | `pi.setSessionName` | | 10 s |
| `followUp` | `text` | `{steering, followUp}` | TUI: `/queue <text>` (visible "After yield" chip, restored on Esc; starts at once when idle). Otherwise `sendUserMessage(deliverAs: followUp)`. | | 30 s |
| `navigateTree` | `entryId`, `summarize?` (false) | `{leafId}` | `cmdCtx.navigateTree` (omp first waits for the running turn's tools to stop) | ✓ | 600 s |
| `branch` | `entryId` (a user message; it and everything after are dropped) | `{sessionId, sessionFile}` | `cmdCtx.branch`, then `hello{reason:"switch"}` | ✓ | 600 s |
| `fork` | `entryId?`, `placement`: `inPlace\|pane` | `{sessionId, sessionFile}` | Optional `navigateTree(entryId)`, then `/fork` or `/fork pane`, answered when omp is done with it. Needs the agent idle. | ✓ | 600 s |
| `newSession` | – | `{sessionId, sessionFile}` | `cmdCtx.newSession` | ✓ | 600 s |
| `resolvePlanReview` | `reviewId`, `choice`, `feedback?` (required for `refine`), `role?` (approvals only; a `tiers[].role`) | `{}` | `ctx.resolvePlanReview` | | 10 s |
| `btw` | `question`, `btwId?` (follow up on that conversation), `aside?` (2.13.0: [asked aside](#asked-aside-capsbtwaside)) | `{btwId, turn}` once omp started the turn; the answer arrives as `btw_delta` events | omp's own `/btw` (see "Side questions") | | 30 s |
| `btwInject` | `btwId`, `turn` (2.13.0) | `{}` once the agent has the message the answer drafted (see [below](#a-side-answers-message-for-the-agent-capsbtwinject)) | omp's "Send as steer", else `promptCustomMessage` | | 30 s |
| `btwCancel` | `btwId` | `{}` once omp marked the turn cancelled (its final `btw_delta` carries `error: "cancelled"`) | omp's Esc on the `/btw` panel | | 10 s |
| `getBtwHistory` | – | `{threads:[{btwId, at, turns:[{question, answer, status, error?, at}]}]}`, oldest first; `status` `running\|complete\|cancelled\|error\|interrupted` | the session's BTW history files, overlaid with live turns | | 10 s |
| `export` | `path?` (default `<artifacts dir>/teleflock-export-<sessionId>-<ms>.html`; no whitespace) | `{path}` | `/export <path>`; once omp is done with it, up to 15 s for the file to show | ✓ | 600 s |
| `handoff` | `focus?` | `{running?}`; before 2.12.0 `{settled}` | `/handoff [focus]`, answered as `compact` is. Needs the agent idle. | ✓ | 30 s |
| `slash` | `command` (single line, starts with `/`), `idleOnly?` (2.10.0) | `{settled}` | Any slash command through the composer. omp runs builtins (e.g. hostd's `/collab ws://127.0.0.1:<port>` for `agent.connect`) at once even while the agent streams. `idleOnly: true`: `busy` instead, before anything is typed, while a turn runs or a message is queued ("Bridge 2.10.0"). | ✓ | 30 s |
| `abort` | – | `{}` | `ctx.abort()` | | 10 s |
| `getTree` | – | `TreeInfo` | `sessionManager.getEntries()` | | 10 s |
| `getQueue` | – | `{steering, followUp}` | omp's queue (`getQueuedMessages`, 2.4.0); while omp compacts and without the AgentSession, the TUI queue band (empty without the TUI) | | 10 s |
| `getCommands` | – | `{commands:[{name, description?, source}]}` | `pi.getCommands()`: extension, prompt-template and skill commands (`source` `extension`/`prompt`/`skill`; builtins excluded; the bridge's own `teleflock-control` and older copies' `teleflock-attach` filtered out) | | 10 s |
| `dequeue` | – | `{text?}` | TUI `editor.onDequeue()` (Alt+Up) pops the last queued message (steer first, then follow-up); the popped text is returned and the operator's draft and images are restored. Tried when omp's queue lists something or `ctx.hasPendingMessages()`; `{}` when nothing was popped (hostd then drops the prompts it listed itself: they reached the turn). Popped images are dropped | ✓ | 10 s |
| `undoMessage` (2.11.0) | `at` (ms) | `{resumed, stoppedJobs}` | Takes the newest message back ("Take a message back" under [Bridge 2.11.0](#bridge-2110)): stop, `cmdCtx.navigateTree`, go on with the turn it steered | ✓ | 60 s |

`{settled:false}` means that after 15 s the command was still waiting on a TUI dialog (for example "Exit plan mode?"). The operator must answer it in the terminal.

Data-plane ops (`liveSubscribe`, `liveUnsubscribe`, `prompt`, `uiResponse`, `agentCmd`; bridge ≥ 2.0.0): see [Data plane](#data-plane-bridge--200).

## Errors

| `code` | Meaning | `ApiError` (hostd) |
|---|---|---|
| `invalid_params` | missing or ill-typed param, unknown level, choice or placement | `invalid_params` |
| `not_found` | unknown model, entry id, plan review, btw conversation, or no running btw | `not_found` |
| `unsupported` | not in the TUI, no ephemeral turns, fast tier unavailable, plan mode refused, a btw that only omp's TUI can cancel, `agentCmd` without omp's agent lifecycle manager | `unsupported` |
| `busy` | needs idle, plan mode is waiting for a terminal confirmation, another `/btw` is still answering (omp runs one at a time), omp is compacting while the command context is still to be captured, or is compacting at all (2.12.0: `compact`, `handoff`, `fork`, `slash {idleOnly}`) | `busy` (retryable) |
| `auth_required` | model has no credentials | `auth_required` |
| `nothing_to_compact` | the session is too small or already compacted | `omp_error` (message kept) |
| `cancelled` | an extension hook cancelled the navigation, branch or new session; somebody the compaction (2.12.0) | `omp_error` |
| `conflict` | the message can't be taken back (2.11.0 `undoMessage`), the side answer isn't the newest or not complete (2.13.0 `btwInject`); the message says why | `conflict` |
| `not_ready` | request arrived before `session_start` | `not_connected` (retryable) |
| `unknown_op` | older extension | `unsupported` + update hint |
| `omp_error` | anything omp threw | `omp_error` |

hostd-side failures: `NotConnected` → `not_connected` (retryable, hint: start via TeleFlock or install the extension). `Timeout` → `timeout` (retryable). `Disconnected` → `not_connected` (retryable). An undecodable result → `omp_error`.

## Data plane (bridge ≥ 2.0.0)

Everything here is announced by [`hello.caps`](#hello); a bridge without `caps` has none of it, and hostd keeps using collab for its session.

### Ops

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `liveSubscribe` | – | `{}` | Starts (or restarts) the [live feed](#live-feed) on this connection: anything still queued for an earlier feed is dropped, a `resync` goes out first, **before** this request's `res`, then `live` frames. | 10 s |
| `liveUnsubscribe` | – | `{}` | Ends the feed; queued live frames are dropped. | 10 s |
| `prompt` | `text`, `images?: [{data: base64, mimeType: "image/…", type?: "image"}]`, `delivery?: "auto"\|"steer"\|"followUp"` (default `auto`) | `{queued}` | `pi.sendUserMessage(text \| [{type:"text",text}, …images])`. Idle: starts a turn whatever `delivery` says (`queued: false`). Streaming: `auto` / `steer` steer the running turn, `followUp` waits for its end (`queued: true`); a steer first sets the session to take every queued steer at once (2.4.0, see [below](#queued-steers-land-together-no-flag)). Never slash-dispatched. `text` may be empty when images are given. | 30 s |
| `uiResponse` | `reqId`, `value: string\|null` (`null` or absent = cancel), `note?: string` (bridge ≥ 2.13.0, a deck's card only) | `{}` | Answers the pending dialog `reqId` with collab's `ui-response` value semantics (see [Dialogs](#dialogs)). An unknown or already settled `reqId` is no error: the `res` is ok and a `ui-request-end` for it follows on the live feed, as omp's collab host does. | 10 s |
| `agentCmd` | `cmd: "chat"\|"kill"\|"revive"`, `agentId`, `text?` (chat) | `{}` | omp's collab host `#handleAgentCmd`. `chat`: `AgentLifecycleManager.global().ensureLive(agentId)` (revives a parked subagent), then `session.prompt(text, {streamingBehavior: "steer"})`; returns once the prompt is dispatched (a failure within 1.5 s is reported, later ones are logged). `kill`: aborts a running subagent (`USER_INTERRUPT_LABEL`), then `release(agentId, ref, {tombstone: true})`. `revive`: `ensureLive`. Advisors are refused (`invalid_params`). Without `caps.subagentCtl`: `unsupported`. | 30 s |

### Live feed

- Frames: `{"t":"live","seq":N,"f":<frame>}` and `{"t":"resync","seq":N,…}`. `seq` starts at 1 on each connection and grows by one per live / resync frame. It is assigned when the frame is written, so it is contiguous on the wire; a gap is a bug (re-subscribe).
- `f` is an omp collab host→guest frame (`crates/tf-collab/src/frame.rs` `HostFrame`), so hostd feeds it to its `Replica` unchanged:
  - `{"t":"event","event":{…}}`: the session's agent events, the set and shape omp's collab host mirrors (`agent_start`, `agent_end`, `turn_start`, `turn_end`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `notice`, `auto_compaction_start` / `_end`, `manual_compaction_start` / `_end` (2.12.0), `auto_retry_start` / `_end`, `thinking_level_changed`). `message_update` carries the cumulative `message`. Payloads that repeat other frames are left out: `assistantMessageEvent.partial` / `.message` (= `message`), `agent_end.messages`, `turn_end.message` / `.toolResults` (= the turn's `message_end` frames), and (2.12.0) a compaction's summary (= its `compaction` entry; a shake or a spotlight, which write none, keep theirs).
  - `{"t":"state","state":{isStreaming, isAborting, queuedMessageCount, sessionName?, cwd, model, thinkingLevel, contextUsage: {tokens, contextWindow, percent}, participants: []}}`: collab's `#buildState`, debounced 100 ms and sent only when it changed (checked after state-changing events, after every request and every second). `model` holds `id, name, api, provider, baseUrl, reasoning, input, contextWindow, maxTokens` (no provider headers).
  - `{"t":"bus","channel":"task:subagent:progress"|"task:subagent:lifecycle","data":…}`: the task bus at every depth (see [Subagents](#subagents)).
  - `{"t":"agents","agents":[AgentSnapshot…]}`: collab's roster plus `sessionFile` (absolute path, or `null`) on every agent, main included. Debounced 100 ms after an agent-registry change, sent only when it changed.
  - `{"t":"ui-request","request":…}` / `{"t":"ui-request-end","reqId":N}`: see [Dialogs](#dialogs).
- Source: the extension finds omp's own `AgentSession` of the main session (`pi.pi.AgentRegistry.global().get(ctx.agent.id).session`) and subscribes to it as omp's collab host does, so it sees every event synchronously and in order, `notice` and `thinking_level_changed` included. Until it is found, extension events stand in (without those two; `message_update` / `tool_execution_update` only on an omp without the registry, since any handler for them makes omp build an extension context per streamed token).
- Ordering quirk (omp's, the same in collab): the ask tool's `ui-request` can come before its `tool_execution_start`. The assistant `message_end` before it already carries the tool call.

#### `resync`

```json
{"t":"resync","seq":1,"sessionId":"…","sessionFile":"/…/….jsonl","leafId":"…","lastEntryId":"…",
 "live":{"streaming":true,"frames":[{"t":"state",…},{"t":"agents",…},{"t":"event","event":{"type":"message_update",…}},…]}}
```

Taken synchronously when it is written (between two omp events). hostd applies the session file through `lastEntryId`, then `live.frames` in order, then the `live` frames with a higher `seq`. Live frames that reach hostd after it sent `liveSubscribe` but before the resync were written for the subscription it replaced: hostd drops them.
- `lastEntryId`: the newest entry already in the session file (`getEntries()` order; `title_change` entries are skipped, omp writes those asynchronously). `null` only while omp has never written the session to disk (it materializes a fresh session with its first assistant message; the extension remembers per session id that it saw the file, checked at every resync and every second); `frames` then starts with that session's entries as collab `entry` frames (`message`, `custom_message`, `compaction`, `branch_summary`, `model_change`, `thinking_level_change`). A session omp wrote keeps naming its last entry even while its file is not at `sessionFile`: omp's `moveTo` renames the file before it points the session at the new path. hostd then finds the file gone and subscribes again after a pause, until a resync names the file where it is.
- An entry can still be on its way to the file when a resync is taken (omp queues a message's persistence before it emits `message_end` and writes it after the event), while its event is already behind the resync's seq: hostd gets it from its file tail.
- `frames` order: [`entry`…] → `state` → `agents` → in-flight `event`s (`auto_compaction_start` / `manual_compaction_start` / `auto_retry_start` while running; the streaming assistant message as one `message_update` with omp's live `streamMessage`, which can be ahead of the last update sent; per running tool its `tool_execution_start`, then its latest `tool_execution_update`) → per subagent (least recently active first) its latest lifecycle, then its latest progress `bus` frame → one `ui-request` per pending dialog, oldest first.
- `streaming`: the AgentSession's `isStreaming`.
- `leafId`: where the conversation ends. hostd ≥ 0.10.1 shows the branch that ends there and leaves out what the session file holds of others. The `entry` frames of a session omp never wrote are that branch's alone (bridge ≥ 2.11.0).

#### Flow control

The extension never blocks omp and never fails because hostd is slow.
- **Source throttles.** `message_update` at most once per 50 ms per message, `tool_execution_update` once per 100 ms per tool call, the newest kept as the trailing call. No update follows its message's / tool call's end frame (a held one is dropped at the end).
- **One ordered writer per connection.** Every frame, control frames (`res`, `event`, `hello`, `bye`) included, goes through it, so nothing overtakes anything. While the socket holds more than **1 MiB** unsent (`writableLength`), frames wait in the writer's queue, where a queued `message_update` (per message), `tool_execution_update` (per tool call), subagent progress (per subagent), `state` or `agents` frame is **replaced** by its newest version: the stale one is dropped and the new one appended, so what arrives is always a subsequence of what omp produced. Starts, ends, lifecycle and dialog frames are never dropped. The queue drains on the socket's `drain` event (and every tick).
- **Overflow.** When the queued non-replaceable live frames pass **16 MiB**, every queued live frame is dropped and one `resync` takes their place, built when it is written; live frames produced while it waits are covered by it and skipped. Control frames stay.
- **Stall.** Queued control frames past 64 MiB mean hostd stopped reading: the extension drops the connection and reconnects on the 5 s schedule.
- **Frame size.** A live frame over 8 MiB of JSON is clipped (long strings and arrays cut with a marker, like omp's collab shrink), else replaced by a collab-style `notice` naming what was omitted; a `resync` is bounded at 48 MiB, and one still too large after clipping goes out without its in-flight frames (still a `resync`: a notice in its place left hostd waiting for one). hostd's line limit is 64 MiB.
- **Well-formed JSON** (bridge 2.1.0; no caps flag, hostd copes with older bridges). omp cuts text by UTF-16 index (its completion probe's 80-character subagent `stage`, `truncate()` for job labels, the 8 KiB `recentOutput` tail), so a string can end in half a surrogate pair, which `JSON.stringify` writes as a `\udXXX` escape that serde_json refuses. Every frame the writer sends has such escapes replaced by `\ufffd` (`wellFormedJson`); hostd decodes lines that still carry one (an older bridge, omp's session file) the same way (`lossy_json.rs`). Before, hostd dropped each such frame, and every resync while the value stayed in flight (a running `wait` repeats its jobs' stages every 500 ms, the resync replays each subagent's last progress): the session stopped updating while it looked live.
- **Lab knob.** `TF_BRIDGE_LIVE_LIMITS=<highWater>,<overflow>` (bytes) in omp's environment lowers the two limits, so a paused fake hostd (`probe.ts` `pause`) shows backpressure and an overflow with an ordinary turn.

#### Session switch

A `hello{reason:"switch"}` ends the feed: queued live frames are dropped and no live frame follows the hello until hostd sends `liveSubscribe` again (whose resync describes the new session). A dropped connection ends the feed too. Pending dialogs survive both and come back in the next resync.

### Dialogs

The extension wraps the dialog members of omp's **shared** extension UI context: `askDialog`, `formDialog` (2.5.0, omp ≥ 18.18), `approve`, `select`, `editor`, `confirm`, `input`. It reaches that object through the handler context's prototype (`Object.getPrototypeOf(ctx).ui`, omp's `trackUserWaits` proxy) and defines each wrapper on the proxy's target, so everything that reads the member on each call (the ask tool and approvals through their own proxies over the same object, extensions, commands) calls the wrapper. A mode re-init that hands out a new UI object is wrapped again on the next tick; another bridge copy's wrapper stays underneath and passes straight through once that copy stopped bridging.

Each call races omp's own dialog against hostd, exactly as omp races its collab guests (`modes/controllers/extension-ui-controller.ts` `#raceCollabDialog`, `showAskDialog`): the request is offered at once (a `ui-request` live frame, or in the next `resync` while hostd is not subscribed or not connected), the **first answer wins**, and the loser is cancelled through its abort signal (the TUI dialog closes, hostd gets `ui-request-end`). A request that can no longer be answered remotely (the caller's signal aborted, the bridge stood down or shut down) leaves the decision to the TUI. At most 64 requests are pending; beyond that dialogs stay local.

What hostd sees (collab's `ui-request` kinds) and how its `value` maps back:

| member | `ui-request` | `value` → result |
|---|---|---|
| `select` | `{kind:"select", title, options, initialIndex?, selectionMarker?, checkedIndices?, markableCount?, helpText?}` (omp's own mirroring) | the label; cancel → `undefined` |
| `editor` | `{kind:"editor", title, prefill?}` | the text; cancel → `undefined` |
| `approve` | `{kind:"select", title: prompt.full, options: approvalChoiceLabels(prompt)}`: title `Allow tool: <tool>\n<details>`, options grant labels, `Approve` (or `Approve Once` beside grants), the session label, `Deny` | omp's `approvalAnswerForChoice`: once / session / grant; anything else or a cancel denies |
| `askDialog` | one select per question, in order: radio `[…options, "Other (type your own)", "Chat about this"]` with `initialIndex` = `recommended`, or (multi) a checkbox loop that toggles one label per round and offers `"Next →"` once something is checked; `"Other"` is followed by `{kind:"editor", title:"Custom answer: <question>"}` (cancelling that reopens the question). 2.2.0: every request of a multi-question ask carries `nav`, whose `back` value goes back a question ([Bridge 2.2.0](#bridge-220)) | omp's ask result `{kind:"submit", results:[{id, question, options, multi, selectedOptions, customInput?}]}`; `"Chat about this"` → `{kind:"chat"}`; a cancel → `undefined`. Labels that collide with the sentinels (and with `nav.back`) get a ` (2)` suffix and map back. |
| `formDialog` (2.5.0) | omp ≥ 18.18's ask: one HTML form, offered field by field ([Bridge 2.5.0](#the-ask-tools-html-form-no-flag)) | omp's `{data}`; a cancel → `undefined` |
| `confirm` | `{kind:"select", title:"<title>\n<message>", options:["Yes","No"]}` (omp keeps it local for collab) | `"Yes"` → true, else false |
| `input` | `{kind:"editor", title}` (omp keeps it local for collab) | the text; cancel → `undefined` |

`reqId`s are positive integers, unique for the omp process's lifetime (never reused, also across a bridge takeover).

The ask dialog's select carries the question's ★ recommendation only as `initialIndex` (0 also without one), exactly as omp's collab mirroring does; hostd reads it from the ask call's `questions[].recommended` instead (decide for me, architecture §3.23). No op or caps flag is involved. omp ≥ 18.18's form ask has no `recommended`: the bridge marks the preselected options in their labels instead ([Bridge 2.5.0](#the-ask-tools-html-form-no-flag)).

### Subagents

- **Bus.** omp emits `task:subagent:progress` / `task:subagent:lifecycle` for a subagent on its spawner's session bus (that session's `pi.events`) and on a root observability bus that extensions cannot reach. The main session's binding mirrors its bus (direct subagents). Every subagent session loads the extension too: that binding hands its own bus (its children, which no bus an extension sees otherwise carries) to the owner copy through `owners[endpoint].relay`, at every depth. The owner sends each payload object once (two copies in one session relay the same object) as a collab `bus` frame; progress is replaceable per `progress.id` and, from 2.13.0 on, comes without what repeats in it ([below](#what-costs-omp-less-no-flag)).
- **Roster.** From omp's `AgentRegistry.global()` (`list()`, advisors excluded; `onChange` → `agents` frame). Without the registry: the main agent plus every subagent a lifecycle frame named (`started` → running, `completed` → idle, else aborted; `parentId` = the relaying session's agent id).
- **Transcripts.** Every roster entry carries `sessionFile`; hostd reads subagent transcripts from those files.
- **Control.** `agentCmd` (above) uses omp's `AgentLifecycleManager`, imported from `@oh-my-pi/pi-coding-agent/registry/agent-lifecycle` and used only when it is the instance omp runs (its `AgentRegistry` module is the one behind `pi.pi.AgentRegistry`).

## Bridge 2.1.0

TeleFlock 0.7.0. Every 2.1.0 feature has its own `hello.caps` flag (absent or `false` = off), and hostd keeps serving 2.0.0 bridges: a session keeps the bridge its omp process loaded, so a request for a feature the session's bridge lacks gets `unsupported` with the hint to restart the agent (Mark done, then Resume).

| flag | ops / events | |
|---|---|---|
| `roleModels` | `getRoleModels`, `setRoleModels` | [Session model roles](#session-model-roles-capsrolemodels) |
| `notices` | `notice` live events (`level`, `message`, `source`, `key?`) | [Notices](#notices-capsnotices) |
| `retry` | `retry` (main session) | [Resume](#resume-capsretry-capsresumetree-capsturnerror-capslimitguard) |
| `resumeTree` | `retry {agentId}` for subagents, `resumeTree`, `failedTails` | [Resume](#resume-capsretry-capsresumetree-capsturnerror-capslimitguard) |
| `turnError` | `turn_error` events | [Resume](#resume-capsretry-capsresumetree-capsturnerror-capslimitguard) |
| `limitGuard` | `setAutoResume`, the `context` limit guard | [Resume](#resume-capsretry-capsresumetree-capsturnerror-capslimitguard) |
| `context` | `context` | [Context breakdown](#context-breakdown-capscontext) |
| `jobs` | `jobs`, `jobCancel`; `jobs` events | [Background jobs](#background-jobs-capsjobs) |
| `restore` | `restorable`, `restore` | [Restore](#restore-capsrestore-capsrestoreselect) |
| `restoreSelect` | `restore {turn?, subagentIds?}`: only the listed parts | [Restore](#restore-capsrestore-capsrestoreselect) |

### Restore (`caps.restore`, `caps.restoreSelect`)

Continue where it stopped (architecture §3.25): omp's own `--restore` for the live session, so hostd can continue a session a restart cut off without restarting omp. Uses `@oh-my-pi/pi-coding-agent/task/restore` (`restoreSession`) and `session/exit-diagnostics` (`hasRestorableTurn`), feature-detected (omp ≥ 18.10.3); the flag is set when both load and the main session has `restoreInterruptedTurn`.

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `restorable` | – | `{turn, subagents: string[]}` | (subagent transcripts: only their last 4 MiB are read) `hasRestorableTurn` over the main session's branch (false while it streams), and over every non-running subagent's transcript without a `.tombstone`; the session's persisted subagents are put into omp's registry first (`ensurePersistedRoster` when found, as omp's restore does), so a freshly `--resume`d omp lists them too | 30 s |
| `restore` | – | `{turn, subagents}` (omp's `RestoreOutcome`) | `restoreSession(mainSession, {eventBus: pi.events})`: the cut-off subagents go on as background jobs of their parents (parents first), then the session's own interrupted turn (closed first when no exit was recorded, then retried as F5 does). `busy` while it streams | 30 s |
| `restore` (`restoreSelect`) | `turn?: bool`, `subagentIds?: string[]` (either one makes it a selection) | `{turn, subagents: string[], skipped: [{agentId, reason}]}` | Only the listed parts ([Selection](#selection-capsrestoreselect)). `busy` when `turn` is set while the session streams (before anything goes on) | 30 s |

#### Selection (`caps.restoreSelect`)

omp's restore runs every cut-off tool call again as it was (the session's own turn and every cut-off subagent's), which is unsafe for `bash`, `edit` and the like. With a selection hostd restores only the parts whose cut-off calls are read-only (architecture §3.25) and continues the rest another way.
- **Flag.** Set when `restore` is, and omp's `ensurePersistedRoster` (`@oh-my-pi/pi-coding-agent/registry/persisted-agents`; a root export of that name wins), the task internals `resumeTree` uses (`runSubagentFollowUpTurn`, `formatTaskResultSummary`, `extractSessionInit`), omp's agent registry and the main session's `asyncJobManager` were found. hostd sends a selection only to a bridge with the flag; otherwise `restore {}`, and only when everything it would restore is safe. `restore` without `turn` and `subagentIds` (or both `null`) is the op above, unchanged.
- **Subagents.** First `ensurePersistedRoster(registry, sessionFile)`, as omp's restore does: a freshly `--resume`d omp has not read its persisted subagents into the registry yet. Then each listed id once, parents before their children (depth by registry `parentId`), exactly as omp 18.13.3 `restoreSubagents` revives one: `asyncJobManager.register("task", id, run, {id, agentId: id, ownerId: parentId})`, `run` = `runSubagentFollowUpTurn({id, agent: persistedAgentDefinition(displayName, init), message: init.task, restore: true, structured: init.tools includes "yield", workPoolYieldItems, outputSchema, outputSchemaMode, signal, eventBus: pi.events, artifactsDir: dirname(sessionFile), maxRuntimeMs})` from its `session_init`. The subagent goes on through omp's own `restoreInterruptedTurn()` (no `armRetry`, unlike `retry`), and its parent receives omp's task summary (a failed run: `AsyncJobError` with its structured output). `subagents` lists them in that order.
- **Cut-off reply.** A listed subagent that `hasRestorableTurn` rejects but whose transcript ends in a reply cut off while it streamed (its last message an assistant reply without `toolCall` parts, `stopReason: "aborted"`, `errorMessage` not exit recovery's `INTERRUPTED_TURN_ERROR`: omp saves it with no exit record, so its restore leaves it alone) goes on through omp's retry, exactly as `retry {agentId}` resumes one, after the same tombstone, running and `session_init` checks; it is listed in `subagents` like the others, and an error of that retry is its skip reason. hostd lists such a subagent only when its parent was busy when omp ended.
- **Skipped** (`reason`, one line), checked in this order: `omp does not know this agent`, `it is not a subagent`, `it has no transcript`, `it is running` (registry status `running`, or a running job of that agent, so a repeated `restore` never runs one twice), `it was killed` (`<transcript>.tombstone`), `its transcript cannot be read`, `its turn was not cut off` (`hasRestorableTurn` over its entries, the header left out, and no cut-off reply; also a cut-off reply omp's retry finds nothing to retry in), `its transcript has no session_init to revive it from`, `it ran isolated; its worktree is gone`; `the session has no file` for every listed one of a session without a file; omp's own message when it refuses the job (its running-job cap). A subagent that is not listed is never restored.
- **Turn.** Only with `turn: true`: the main session's `restoreInterruptedTurn()`, after the subagents (the order `restoreSession` uses); `turn` is its answer. Subagents alone go on while the session streams.

### Background jobs (`caps.jobs`)

The session's async background jobs and those of every subagent below it, as omp's own jobs sheet (`/jobs`, the status line's jobs pill) lists them: background `bash` / `eval` commands and subagents running as `task` jobs (hostd `jobs.*`, architecture "Background jobs and services"). Read from the main AgentSession: `getAsyncJobTree({recentLimit: 10})` (the whole tree), `inspectAsyncJob(id)`, `cancelAsyncJob(id)`, `getRunningJobWidgets()`, `wakeSources` (omp ≥ 18.13, each feature-detected); without them the public `ctx.getAsyncJobSnapshot()` (the main agent's own jobs: no output, nothing cancels). The flag is set when either is there.

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `jobs` | `inspect?: string[]` (≤ 64 ids), `inspectAll?` | `JobsView` | the job tree; inspected jobs add omp's inspection | 10 s |
| `jobCancel` | `id` | `JobsView` (after the cancel) | the owner's session `cancelAsyncJob` (omp checks the owner: the main session for its own and its `task` jobs, a subagent's session for a subagent's), else `asyncJobManager.cancel(id, {ownerId})`. A job that is not running: `not_found`; no cancel API: `unsupported` | 10 s |

```ts
type JobsView = { jobs: Job[]; waiting: boolean; at: number };   // running (oldest first), then ≤ 10 settled (newest first)
type Job = {
  id: string; kind: "bash" | "eval" | "task"; status: "running" | "completed" | "failed" | "cancelled";
  label: string; command?: string;                // command ≤ 4000 characters
  startedAt: number; endedAt?: number;
  agentId?: string; agentName?: string;           // the subagent a task job runs
  ownerId?: string; ownerName?: string;           // a subagent that started the job (absent: the main agent)
  cancellable: boolean;                           // running, and a cancel path exists
  widget?: { title: string; glance?: Glance; stage?: string; progress?: number; progressText?: string;
             state: "authoring" | "live" | "fallback"; updatedAt: number };
  // inspected jobs only:
  output?: string; outputCut?: true;              // ≤ 16 KiB, the newest part from a line start; ANSI removed, `\r` redraws collapsed
  pids?: number[]; exitCode?: number; cwd?: string; artifactId?: string;
};
type Glance = { text: string; label?: string; trend?: string; trendTone?: string }; // omp's jobWidgetGlance
```

- **`jobs` event** (`data: {running, recent, waiting, glance?, glanceJob?}`; since 2.3.0 `running`, `recent` and the glance count background commands only: `task` jobs are subagents, which the roster carries; `waiting` still covers them): checked on every 1 s tick, sent when it changed (and right after a `jobCancel`); never sent while there are no jobs after a `hello` (each hello starts from "none"). `glance` is omp's `jobWidgetGlance` of the running job whose `live` widget saw data last (`latestJobWidget`, the figure omp's status line appends, e.g. `140/190` `tests`), `glanceJob` that job's label.
- **`waiting`**: omp's own async wait ("Waiting for background jobs"): not streaming, and omp goes on by itself once something comes in, which `wakeSources` says (omp ≥ 19.0: a job, a subagent or a queued result will wake the agent; a process the agent left running wakes nobody, and a wait for a subagent's message has no job, so `running` can be 0). On omp 18.13 to 18.22 it is `hasPendingAsyncWork()`; without either, not streaming with a running job of the main agent. herdr keeps such an agent `working` (omp's `agent_end` carries `willContinue`), so hostd shows the wait instead of "quiet" and sends no quiet notification.
- **Widgets** are read only when omp runs its TUI: its status line reads them anyway, and reading a running job's widget is what lets omp's cheap model write that widget's rules. Inspection (`inspectAsyncJob`) reads the inspected job's widget, as omp's jobs sheet does for its selected job.

### Context breakdown (`caps.context`)

What fills the session's context window; hostd's `session.context` (architecture §3.20, `ops/xray.rs`). Every 2.1.0 bridge has the op; the answer's `source` says what it rests on:
- `omp`: omp's own `/context` data: `buildSessionContextView(session)` (`@oh-my-pi/pi-coding-agent/session/context-view`, omp ≥ 18.13.2; a root export of that name wins) on the main AgentSession, and the overview's attribution `allocateUsage` / `overviewLabel` (`@oh-my-pi/pi-tui/overlays/context-viewer-overview`, else the bridge's copy of the same largest-remainder split). The numbers are what omp's `/context` overview lists at that moment.
- `estimate`: no such module: every system prompt block, tool definition (`hasBuiltInTool` splits built-in from custom) and message part counted with the session's tokenizer (else 4 characters a token), and `ctx.getContextUsage().tokens` split by those counts; no auto-compaction buffer.
- `usage`: no AgentSession: `ctx.getContextUsage()` totals only, no categories.

The modules load on the first request (literal subpath imports), never at hello. omp tokenizes the whole history for this, as its `/context` does.

| op | params | result | hostd timeout |
|---|---|---|---|
| `context` | – | `{source, model?, window, used, buffer, free, threshold?, categories, images, dropImages, snapcompactSaved?, at}` | 30 s |

`categories` in omp's order (`system-prompt`, `skills`, `built-in-tools`, `custom-tools`, `user-messages`, `assistant-messages`, `assistant-thinking`, `tool-calls`, `tool-output`): `{id, label (the overview's), tokens? (the attributed share of used; absent where omp shows "—"), weight (omp's estimate), entries, children: [{label, tokens?, weight, entries}] (tool output per tool), top: [{id, label, info?, tokens, preview (≤ 240 chars, one line), chars, at?, callId?}] (5 biggest; tool output 10; one message's thinking blocks count once, as their group)}`. `images`: image blocks in the context messages; `dropImages`: the AgentSession has `dropImages` (omp's `/shake images`). hostd caps every list and string and clamps numbers to whole tokens.

### Session model roles (`caps.roleModels`)

One session's own omp model roles (`modelRoles`) and retry fallback chains (`retry.fallbackChains`); architecture §3.7. The flag is set when the extension found omp's live `Settings` (`@oh-my-pi/pi-coding-agent/config/settings`, the same class as the root export `Settings`, so the module instance omp runs) and the `cfgModelRoles` / `cfgRetryFallbackChains` setting handles (`config/model-settings`, `session/settings`).

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `getRoleModels` | – | `RoleModels` | read (below) | 10 s |
| `setRoleModels` | `roles: {role: selector}`, `fallbackChains: {key: selector[]}`, `overlay?` (absolute path) | `RoleModels` with `warning?` | below | 30 s |

```ts
type RoleModels = {
  session: Record<string, string>;         // roles the session's own layers set: omp runtime overrides
                                           // (--model, PI_SMOL_MODEL…, setRoleModels) and --config overlays
  host: Record<string, string>;            // what the host's config assigns (project, else global)
  sessionChains: Record<string, string[]>; // effective chains that differ from the host's chain of that key
  hostChains: Record<string, string[]>;    // global chains, project keys over them
  active?: string;                         // the session's model now (provider/id)
  overlays: string[];                      // the --config files omp was started with
  warning?: string;                        // setRoleModels: why the session did not follow a changed default
};
```

- **Read.** Roles: omp's 16 built-in roles plus every role a layer names. A role is the session's when `settings.getModelRoleProvenance(role)` is `runtime` or `overlay`; `host[role]` is `getProjectModelRole(role) ?? getGlobalModelRole(role)`. Chains: `cfgRetryFallbackChains.get(settings)` against the global and project layers (`getGlobalSettings()` / `getProjectSettings()`); a session chain equal to the host's chain of the same key reads as the host's.
- **Write.** `roles` and `fallbackChains` are the session's complete maps: a role or key left out uses the host's again ("host default"). In order:
  1. when `overlay` is one of the files omp was started with (`settings.getConfigFiles()`), `settings.reloadFromDisk()`: hostd rewrote that per-agent overlay with the same maps (omp's config watcher would read it too, later);
  2. `cfgModelRoles.override(settings, roles)` and `cfgRetryFallbackChains.override(settings, fallbackChains)` replace omp's runtime override of each (an empty map: `clearOverride`). That layer outranks every config file, so it also replaces `--model` / `PI_*_MODEL` overrides of the roles;
  3. when the effective `default` role changed, the session switches to it like `setModel` (session only): `ctx.models.resolve("@default")`, `pi.setModel`, and the selector's `:thinking` through `pi.setThinkingLevel`. A model omp cannot resolve or has no credentials for leaves the session on its model and comes back as `warning`.
- **Scope.** omp keeps one `Settings` per process: the maps hold for the agent's pane (also after `/new`); subagents spawned later inherit them (the task tool resolves `@task` through them), running ones keep what they started with. Nothing is written to the host's omp config.
- **Checks.** Role names `^[A-Za-z][A-Za-z0-9_-]{0,31}$`; selectors `provider/rest` without whitespace, ≤ 256 characters (role values may be comma lists of them); chain keys a role name or a selector (`provider/model[:thinking]`, `provider/*`, `provider/prefix/*`). Anything else is `invalid_params`; without the flag, `unsupported`.

### Notices (`caps.notices`)

Warnings omp's TUI shows by itself reach the live feed as collab `notice` events (`{"type":"notice","level":"info"|"warning"|"error","message","source","key"?}`), the shape omp's own `AgentSession.emitNotice` notices have (those were already on the feed):
- **`source: "extension"`**: `ctx.ui.notify(message, type)` of any extension or command. The bridge wraps `notify` on omp's shared UI context the way it wraps the dialogs ([Dialogs](#dialogs)); the wrapper sends the notice (ANSI stripped) and calls omp's own, so the TUI still shows it. Footer status, working messages and widgets stay out.
- **`source: "fallback"`**: omp's `retry_fallback_applied` (`warning`, `Fallback: <from> → <to>`, the reason on a second line) and `retry_fallback_succeeded` (`info`, `Fallback succeeded on <model>`), as omp's TUI words them.
- **`source: "config"`, with `key`**: every entry of `session.configWarnings` (fallback-chain validation, model registry) and of `getAdvisorConfigWarnings()` (`WATCHDOG.yml: …`), `key` `config:<sha-256 of the text, 16 hex>`. Sent when the extension attaches to the session, on `config_warnings_changed`, and in every `resync` (after `agents`). hostd shows one row per key (`n:<key>`), however often they come.

hostd keeps warning and error notices as live rows across resyncs and restarts (architecture §3.4); omp's `xd://` mount notices (`source: "xdev"`, info) are no rows. A 2.0.0 bridge sends none of these, and its sessions work as before.

### Refusals on the live feed (no flag)

An Anthropic refusal (omp `stopReason: "error"`, `stopDetails.type` `refusal` / `sensitive`) hands omp a fallback credit: `message.fallbackCreditHandle` (the token, the frozen request body, the refused content) and `stopDetails.fallback_credit_token` / `fallback_has_prefill_claim`. 2.1.0 bridges send assistant messages (`message_start` / `message_update` / `message_end`, also in a `resync`) without them (`withoutFallbackCredit`), omp's own object untouched; `stopDetails.type`, `category` and `explanation` stay. hostd never needed them (the replica reads only those three fields and `errorMessage`, `errorStatus`), so this changes nothing a 2.0.0 bridge's session relies on.

### Resume (`caps.retry`, `caps.resumeTree`, `caps.turnError`, `caps.limitGuard`)

omp's F5 for TeleFlock (`agent.retry`) and the bridge half of auto-resume after provider limits (architecture §3.22). Every retry is omp's own `AgentSession.retry()` (`session/turn-recovery.ts`): it removes the failed or aborted assistant tail and its synthetic tool results (or, for a fully failed tool batch, re-runs the calls), resets the retry budget and continues **without a new prompt**. Never `sendUserMessage`, `sendMessage(triggerTurn)` or `Agent.continue()`.

- **Flags.** `retry`: the main AgentSession (registry ref) has `retry()`. `resumeTree`: additionally omp's `AgentLifecycleManager`, the task internals (`runSubagentFollowUpTurn`, `formatTaskResultSummary`, `extractSessionInit`: root exports first, else `task/executor`, `task/result-summary`, `session/session-manager`; `task/persisted-revive`, `async` `AsyncJobError` and `task/settings` `cfgTaskMaxRuntimeMs` when importable) and the main session's `asyncJobManager` (omp's `async.enabled`). `turnError`: the agent registry. `limitGuard`: always. The classifier is pi-ai's (`@oh-my-pi/pi-ai/error` `classifyMessage` / `Flag.UsageLimit` / `parseRateLimitReason`, `utils/retry-after` `extractProviderRetryHint`; all import in omp 18.13.3), else a status/text fallback.

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `retry` | `agentId?` (absent or the main agent's id: the main session) | `{started}` | Main: `AgentSession.retry()` (`false`: streaming, compacting, retrying, or no failed/aborted tail). Subagent (needs `resumeTree`): omp's persisted roster first (`ensurePersistedRoster` when found, as for `restore`: a freshly `--resume`d omp's registry lacks its subagents), then `ensureLive`; when its tail (live state, else the display transcript as omp's `retry()` reads it) failed or was stopped, a background job `register("task", id, …, {id, agentId: id, ownerId: parentId})` runs omp's `runSubagentFollowUpTurn({restore: true, …from its session_init})` with the session's next `restoreInterruptedTurn()` armed to be omp's `retry()` (that call ends in `retry()` for an interrupted turn, but `hasRestorableTurn` leaves a terminal failure alone). The parent receives the ordinary `async-result` under the subagent's id, as after `omp --restore`, once: omp's own monitor of a kept-alive subagent (`attachIrcWakeTurnMonitor`) also sees the retried turn and, when it yields, hands the result to the parent as a job of its own (same agent and owner, started during the run); the bridge's job then acknowledges its own delivery (`acknowledgeDeliveries`, when omp's job manager has it and `getAllJobs`). A run that never reached the retry (omp parked and revived the session meanwhile) runs once more. `false`: running, or nothing to retry; `not_found`; `invalid_params` (not a subagent); `unsupported` (no session contract, isolated, internals missing). | 30 s |
| `resumeTree` | `subagentIds: string[]`, `root: bool` | `{root, subagents: [{agentId, started, error?}]}` | The subagents as `retry` does them, parents before children (a child's result goes to its parent's session), a failure in its own entry; then `retry()` of the main session when `root` and its own tail failed or was stopped. | 60 s |
| `failedTails` | – | `{mainId, tails: [TailInfo & {status}]}` | The main session and every subagent whose last turn failed or was stopped: live sessions from their state (or display transcript), parked ones from the last 256 KiB of their transcript file (read-only). `status`: the registry status (`retrying`: the main session is in omp's retry saga). For hostd's reconcile after a restart. | 10 s |
| `setAutoResume` | `on` | `{}` | Process-wide (`BridgeSlot.autoResume`, optional): the `context` guard of every copy and session reads it. Off until a hostd said so; cleared when the socket drops, a newer copy takes over or the main session shuts down (hostd says it again at every hello and session switch), so a guard never promises a resume nobody will do. The `context` handler itself is with omp only while there may be something to leave out (bridge ≥ 2.13.0, [below](#what-costs-omp-less-no-flag); before, from the first `on: true` on): omp structured-clones a session's messages on every model call as soon as any `context` handler exists. | 10 s |

- **`turn_error` event** (`turnError`): `TailInfo` = `{agentId, parentId|null, main, sessionId, sessionFile, stopReason: "error", kind: "usageLimit"|"rateLimit"|"other", reason|null (pi-ai rate-limit reason, e.g. `QUOTA_EXHAUSTED`), provider, model, errorStatus|null, message (≤ 500 chars), retryAt|null (the failed message's time + omp's parsed retry-after/reset; null for a hint beyond 30 days; errorStatus null outside 0–65535), at}`. Sent once per failed message when a turn of the main session or any subagent ends on an `error` tail that omp settled: after `agent_end` the binding awaits `AgentSession.waitForIdle()` (which waits out omp's own auto-retry saga); still not streaming, not `isRetrying`, tail still that failed message → terminal. Each binding watches its own session; a subagent's copies hand it to the owner through `owners[endpoint].report` (`BridgeSlot`, optional), which deduplicates by message and sends it under the main session id. Aborted turns (Esc) send nothing.
- **`context` guard** (`limitGuard`, while `setAutoResume {on: true}`): registered, once auto-resume is on, in every binding (main and subagent sessions, every copy), on omp's per-request copy only; the session and its file are never changed. Assistant turns with `stopReason: "error"` that classify as a usage or rate limit go, together with every tool result paired to their tool calls (pairing stays valid); in tool results and custom messages (`async-result`), a `<task-result … status="failed …">` whose `<error>` (else its output, ≤ 1 000 chars: omp shows the stderr there when the run printed nothing) is such a limit becomes `status="interrupted"` with one line: "This work was interrupted by a temporary provider limit and is resumed automatically; its result arrives as a new background job result." Other errors, aborted turns, successful results and all other text stay. Idempotent: the line is no limit phrase and `interrupted` is not `failed`.

## Bridge 2.2.0

TeleFlock 0.8.0. No `hello.caps` flag: what changed is what the ask dialog's requests carry. hostd keeps serving 2.1.0 and 2.0.0 bridges; their questions carry no `nav`, so the app offers no Back for them (restarting the agent loads the new bridge: Mark done, then Resume).

### Back in the ask dialog

omp's TUI goes back a question in a multi-question ask (←; `tools/ask.ts`: the question reopens with its answer), while omp's guest flow for collab rooms only goes forward. The guest flow the bridge offers hostd (`runGuestAsk`, [Dialogs](#dialogs)) now goes back too:
- **`nav`.** Every request of a multi-question ask (each select, each round of a checkbox loop, the "Other" editor) carries `nav: {index, total, back?, answer?}`: the question's 0-based `index` of `total`; `back`, from the second question on, the `ui-response` value that goes back a question (`"\u0000back"`; no option shows it, since it is a reserved label like the sentinels, and nobody types it; hostd sends `nav.back` as given); `answer`, what the question has so far: `choices` (its options' labels as shown) and `text` (its "Other" text). A single-question ask carries no `nav`.
- **Back.** Answering `nav.back` ends the request (`ui-request-end`) and offers the previous question again: a radio select on its answer (`initialIndex` on the picked row, or on "Other" for a typed answer), a checkbox loop with its ticks (`checkedIndices`); the "Other" editor comes `prefill`ed with the question's text; `nav.answer` says the same. Every question keeps its answer while the guest goes back and forth, so going forward reopens later questions the same way, as in omp's TUI. A multi-select's earlier "Other" text only prefills: its result carries text again only when it is submitted through "Other" again (new ticks alone drop it).
- **Unchanged.** The race (`raceAsk`): omp's own dialog and the guest flow each keep their own place in the ask, and the first to finish wins. Single-question asks, a cancel (→ `undefined`), "Chat about this" and the result (`{kind:"submit", results}`, one item per question, in order) are as before; `nav.back` sent to a question without one is an unknown label, as any other.

### Forwarded tools on PATH

At load the extension puts `<hostd home>/forward/bin` at the front of the omp process's `PATH` (`preferForwardedTools`), so an agent calls a tool forwarded from another host by its plain name. No op, frame or flag is involved. omp's bash tool (bash on Unix) runs commands with the PATH `~/.bashrc` ends with when sourced with that environment, so an rc that sets PATH outright drops the entry (architecture §3.30).

## Bridge 2.3.0

TeleFlock 0.9.0. hostd keeps serving 2.2.0 and older bridges; a session keeps the bridge its omp process loaded, so a session started before the update has none of this until the agent restarts (Mark done, then Resume).

### The `jobs` event counts commands only (no flag)

The `jobs` event ([Background jobs](#background-jobs-capsjobs)) counts background commands only: `task` jobs are subagents, which the card's subagent meter and the Subagents panel show already, so they no longer count in `running` or `recent` and no longer supply the glance. `waiting` still covers them (omp resumes the turn when one reports back). The `jobs` op's list is unchanged. A 2.2.0 or older bridge still counts subagents in its summary, so the card's jobs meter of an agent that has not restarted does too; the app's Jobs panel recounts from the list.

### Presented artifacts (`present` tool, no flag)

The extension registers an omp tool, `present` (label "Present", `loadMode: "essential"`, so it stays in the model's top-level tool list), with which the agent shows the user a document: a report it built as an HTML page, a Markdown write-up, an SVG or image, code, a CSV table, JSON, plain text. Nothing crosses the socket for it: the tool writes a snapshot into the calling session's `local://` root and returns; the transcript row is the message (hostd types it: `ToolItem.artifact`, architecture §3.20).

- **Parameters.** `title` (required, 1–200 characters; presenting the same title again adds a version), exactly one of `path` (a file: relative to the session's cwd, absolute, `~/…`, or `local://<name>` in the session's `local://` root) or `content` (inline text, up to 4 MiB), `kind` (`html`, `markdown`, `svg`, `image`, `code`, `csv`, `json`, `text`; bridge 2.5.0 adds `mermaid`, `pdf`, `audio`, `video` and `file`, see [More kinds for `present`](#more-kinds-for-present-no-flag); omitted → from the file's extension, else sniffed from inline content: `<!doctype html`/`<html` → html, `<svg` → svg, a JSON document → json, else markdown), `language` (for `code`; else from the extension).
- **Checks.** A file must be a regular file; `image` needs a `path` with an image extension (`png`, `jpg`, `jpeg`, `gif`, `webp`, `bmp`, `ico`, `avif`) and at most 8 MiB (2.5.0: also `apng`, 16 MiB); every other kind at most 4 MiB of valid UTF-8 (what `session.artifact` answers whole; 2.5.0's binary kinds have their own bounds). A failure is a tool error whose message says what to fix.
- **Snapshot.** `<local root>/presented/<slug>-v<n>.<ext>`: `slug` is the title in lowercase ASCII (accents dropped, other characters → `-`, at most 48), or `artifact-<6 hex of the title's SHA-1>` when nothing is left; `n` is one past the highest version of that slug already in `presented/` (any extension); `ext` follows the kind (`html`, `md`, `svg`, the image's own, `csv`/`tsv`, `json`, `txt`; code keeps its extension or takes the language's). The file is created 0600 with `O_EXCL` (a version taken meanwhile moves on to the next) in a 0700 directory, so every version stays as it was presented whatever happens to the source.
- **Referenced files.** For `html`, `markdown` and `svg` (and the stylesheets a page links, two levels of `@import`), relative references to files in the document's folder or below (`src`, `srcset`, `poster`, `<link href>`, SVG `href`/`xlink:href`, CSS `url()`/`@import`, Markdown images; inline content resolves against the session's cwd) are copied to `presented/<slug>-v<n>.files/<the same relative path>`: at most 64 files, 4 MiB each, 16 MiB together. References that leave the folder, absolute paths, other schemes and missing files are skipped; the result text names what was skipped and why.
- **Result.** `content`: `Presented "<title>" (<kind>, version <n>) to the user: local://presented/…`, the skipped references (the first 10, then how many more), and, when hostd is not connected, that the user sees it once they open the session in TeleFlock. `details`: `{title, kind, name: "presented/<slug>-v<n>.<ext>", url: "local://…", slug, version, size, language?, source?, assets, skipped?: [{ref, reason}], skippedCount?}`: `skipped` lists the first 50, `skippedCount` says how many there were when there were more. Languages, extensions and entity names are looked up among the tables' own entries only (`constructor` or `__proto__` is none). The reference scan is linear in the document: a tag ends before the next `<` outside quotes, comments are cut in one pass, an unquoted CSS `url()` holds no `(`, a Markdown image's text no `[`, its `<destination>` no `<`, `>` or line break, its bare destination and `(title)` no parenthesis.
- **Where.** Every session the extension is loaded in registers it (main and subagents, every copy; omp keeps the last registration of a name). A subagent shares its parent's `local://` root (omp passes its `localProtocolOptions` down), so its snapshots are the main session's artifacts too. The root is omp's `resolveLocalRoot`: `ctx.localProtocolOptions`, else the session manager's artifacts dir `+ /local` (Windows: `%TEMP%/omp-local/<session id>` from 180 UTF-16 units on).
- **Notification** (hostd ≥ 0.9.1, still nothing on the socket). hostd notifies the agent's apps when a call finishes live (kind `presented`, architecture §3.21): the main session's from its transcript, a subagent's from the subagent's transcript in the artifacts dir. A session opened again, a resync or a restarted hostd notifies nothing.

### Refusal fallback (`caps.refusals`)

The bridge half of refusal fallback (architecture §3.22): after a provider refusal, hostd switches the session to another model and goes on with the refused turn. A refusal ends a turn as `stopReason: "error"` with `stopDetails.type` `refusal` / `sensitive` (pi-agent-core `isProviderRefusalMessage`). omp ≥ 18.13 drops that message from the session's context when it settles the turn and never writes it (`AgentSession.#prunedTerminalFailure`, reported by `getLastAssistantMessage()` until the next run starts), so before 2.3.0 the turn watch never reported one, and omp's own `retry()` (F5, `retry`) finds nothing to retry after one ("Nothing to retry").
- **Flag.** Set when the agent registry was found and the main AgentSession has `resumeAfterAskReanswer()` (omp ≥ 18.13; a bare `scheduleAgentContinue` of the context as it stands) or `resume()` (omp ≥ 18.14, the `.`/`c` continue).
- **`turn_error`.** Also sent for such a refusal, under the rules of [Resume](#resume-capsretry-capsresumetree-capsturnerror-capslimitguard): after `agent_end`, once `waitForIdle()` resolved (omp's own fallback chain walk included), not streaming, not retrying, and `getLastAssistantMessage()` still that refusal; once per message. `kind` is `other`. Every `TailInfo` (also in `failedTails`) gains `refusal: {kind, category?, explanation?} | null` (the `stopDetails` fields, ≤ 64 / 500 characters, never the fallback credit), `modelName: string | null` (omp's registry name of `provider/model`) and `promptAt: number | null`: when the turn began, the time of the failing session's last message that started a turn: a `user` message, or a custom message omp starts one with (omp 18.15: `async-result`, `launch-completion`, `irc:incoming`, `goal-continuation`, `session-stop-continuation`, `autoresearch-resume`, and a user's `skill-prompt` / `collab-prompt` with `attribution: "user"`). What omp adds within a turn (notes, reminders, the advisor's comments, synthetic `developer` prompts) does not count, and going on after a fallback adds no message, so hostd's one fallback per turn holds while a turn a background job, an IRC message or goal mode started gets its own.

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `retryRefused` | `model` (`provider/id`, omp's resolver), `thinking?`, `agentId?` (a subagent; absent or the main agent's id: the main session), `notice?` | `{started, model?, modelName?, previous?: {model, name, thinking}}` | When the session's last turn ended on a refusal and nothing ran since (`getLastAssistantMessage()`, or the failed tail of an omp that keeps it) and it is idle: the model switches (main: `pi.setModel`, `false` → `auth_required`; subagent: the live session's `setModel`), the thinking level is `thinking` or the level the refused turn ran (omp's `setModel` re-applies a model default otherwise), and omp goes on without a prompt: `retry()` for a refused failed tail, else `resumeAfterAskReanswer()` (the prompt or the tool results the refused reply answered are the context's end), else `resume()`. A subagent goes on as a job of its parent exactly as `retry {agentId}` resumes one, its armed `restoreInterruptedTurn()` running that continuation (the job is registered after the switch: omp runs a job's function as it registers it). `notice` goes out as a live `notice` event (`level: "warning"`, `source: "refusal"`) once omp went on (a subagent: once its job's continuation did), never for a turn that did not. `started: false`: no such refusal (any more), or it runs; with `previous`, the switch happened but omp did not go on (hostd decides about going back). A continuation that throws, or a job omp refuses (`Background job limit reached`), puts back the model and thinking level the turn ran and fails the op with omp's message; if putting them back fails too, the answer is `started: false` with `previous`. Unknown model: `not_found`; an omp without the continuation or (subagent) `setModel`: `unsupported` | 30 s |

### omp's own dialogs and waits (`caps.ompDialogs`, `caps.userWaits`)

omp opens some dialogs past the UI context the [Dialogs](#dialogs) wrappers cover, so before 2.3.0 they waited in the terminal unseen (omp 18.12–18.15, identical texts):
- the `cfg://` settings approval, ``⚙️ Your agent wants to change `<path>` for this session.`` or ``💾 Your agent wants to save `<path>` to your config.``, then `<previous> → <value>` and omp's shadowing warning, choices `Always for this session` / `Allow once` / `Deny` (`initialIndex: 1`), and the report_tool_issue consent (one of ten headline/body pairs, `Yes` / `No`): interactive-mode `#promptCfgChange` / `#promptAutoQaConsent` call `ExtensionUiController.showCollabAwareSelector` directly, which races collab guests only;
- `showHookConfirm` (`<title>\n<message>`, `Yes` / `No`: the coding-plan reserve question, the startup worktree question, the confirmations of commands such as `/plan`'s "Exit plan mode?"), `showHookSelector`, `showHookInput`, `showHookEditor`.

**Dialogs (`ompDialogs`).** The extension imports `@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller` and wraps `showCollabAwareSelector`, `showCollabAwareEditor`, `showHookSelector`, `showHookInput` and `showHookEditor` on `ExtensionUiController.prototype` once per process, marked (`Symbol.for("teleflock.bridge.ompDialogs")`), whichever copy comes first: a copy that finds the wrappers uses them, so a reload stacks nothing and no wrapper holds a copy. Each call goes to the bridging copies (the process slot's owners, `ompDialog`) and runs omp's dialog alone when none races it. Each call is offered through the same hub, race and request shapes as the UI context's `select` / `editor` / `input` (first answer wins, the loser is aborted, `uiResponse` values as there): collab-aware ones always (omp shows them to its collab guests too); hook ones only while omp waits for the user (below), while a command TeleFlock submitted through the composer still runs, or after 15 s without a keystroke in the TUI (`typedAt`, from one `TUI.addInputListener` per TUI; terminal reports do not count), so a dialog the operator opens from the TUI stays theirs. Never offered, here or through the UI context (an extension's `ctx.ui.input(…, {secret: true})`, `ctx.ui.select(…, {disabledIndices})`): a dialog's own local side (the hook selector a collab-aware selector runs; the process slot's `offering` count makes every copy pass it through), `secret` inputs, selectors with `disabledIndices`. The flag is on once omp's `setHookStatus` ran through the wrapper on a live controller (kept as the slot's `ompController`; the extension writes `undefined` under the status key `teleflock-probe` once per UI context until then): the module the import gave is the one omp runs. hostd maps the cfg approval's exact three choices to an approval (`Allow once` primary, `Deny` danger) and a plain `Yes` / `No` select to a confirmation; decide for me answers neither.

**Waits (`userWaits`).** omp brackets every dialog that waits for the user with `AgentSession.waitForUser(dialog)` (the UI context's dialogs without a deadline, tool approvals, the cfg, consent, reserve and MCP sign-in prompts). The extension wraps that method on omp's AgentSession prototype once per process (the slot's `userWaits {count, since, typedAtStart, listeners}`); same arguments, same promise. While a wait is open and for 1.5 s nothing offered covers it (no pending request, no plan review; counted from the wait's start, or from when what covered it ended, whichever is later), `state` carries `userWait {since, text?}`: `text` is what omp's TUI shows where the user answers, ANSI and box borders stripped, ≤ 40 rows / 4 000 characters (what replaced the composer: its first rows; an overlay: its first row and its last ones, where the console's program asks and its footer is): the topmost visible overlay of its TUI (pi-tui's `overlayStack`: the interactive console of a `bash` call with `pty`, a custom dialog shown as an overlay), rendered at exactly the width omp renders it at (the console resizes its PTY to the width it is rendered at), else the rows that replaced the composer in its container; absent when only the composer is there, e.g. an MCP OAuth wait. A wait the operator opened from the TUI (a keystroke within 15 s before it, the agent idle, no TeleFlock command running) is not reported. hostd shows `userWait` as Needs you, `blocked`, `answerable: false`, the text's first row as the question (architecture §3.5). A wait's start goes out once the grace showed whether a dialog covers it (a timer 1.6 s after the wait began, and after an offered dialog ended while it stays open), its end at once. A copy's listener and timer go when its session shuts down or a newer copy takes over.

### TeleFlock Browser (`caps.browser`)

The bridge half of the TeleFlock Browser (architecture §3.33): omp's own `browser` tool drives the user's browser in the TeleFlock app through a DevTools endpoint tf-hostd serves on this host's loopback (`http://127.0.0.1:<port>/<secret>`; on Linux the port lets in only this omp and what it started, elsewhere every program could reach it, so the app answers only requests with the secret it made for this agent; its proxy shows the agent its own tabs first, then the user's own while the app shares them, `browser.configSet {shareTabs}`, on by default, never another agent's). Nothing about the browser crosses the socket but the URL: omp connects to it with Puppeteer `browserURL`.
- **Flag.** Set when omp's live `Settings` and its `browser.cdpUrl` / `browser.relay` setting handles were found: omp's root exports (`Settings`, `cfgBrowserCdpUrl`, `cfgBrowserRelay`), else the literal subpath imports `@oh-my-pi/pi-coding-agent/config/settings` and `…/tools/browser/settings` (accepted only when their `Settings` is the root export's, as for `roleModels`). hostd refuses `agent.browserAttach` for a session without it ("runs a TeleFlock bridge older than 2.3.0"). `caps.browserSecret` (2.13.0): the override takes an address with a secret; without it hostd refuses an app that sends one, which every app from 0.10.3 on does ("runs a TeleFlock bridge older than 2.13.0, …").
- **The override.** `browser.cdpUrl` goes into omp's runtime override layer (`Setting.override`, the layer `--model` uses), above every config file; nothing is written to disk and other omp processes are unaffected. omp's browser relay wins over `browser.cdpUrl` (setting `browser.relay` or `PI_BROWSER_RELAY=1`), so the extension overrides `browser.relay` to `false` too and, when the process has `PI_BROWSER_RELAY`, sets it to `0`. It keeps what it replaced (the session's own runtime overrides of both settings, the variable) from the first override and puts exactly that back when the override ends; a second override (another app took the attachment over) replaces only the URL and scope.
- **When it ends.** `browserOverride {cdpUrl: null}` (hostd ended the attachment: a detach, the lending app gone, another app's attach); hostd's connection going (every attachment of the session ends with it on hostd's side); a newer bridge copy taking the process over, or the main session ending (`session_shutdown`). A `turn` override also ends with the turn of the session that asked for it: the sessions whose `use_user_browser` calls the request it answered had (a subagent's copy tells the owner when its session's run ended, the slot owner's `browserTurnEnded`), else the turns of the override it took over from, else (an attach nobody asked for) the main session's; on each one's `agent_end`, once that session's `waitForIdle()` resolved (omp's own retries and fallback chain walk belong to the turn), and once all of them ended, unless a newer override replaced it meanwhile; then, and only then, the extension tells hostd with `browser_released {reason: "turnEnded"}`, and tells each session it served (those, and any that found it attached meanwhile and were told it lasts another agent's turn) with a hidden note delivered with its next prompt (that session's `sendMessage`, `customType: "teleflock-browser"`, `display: false`, `deliverAs: "nextTurn"`): the browser was allowed for one turn only and is no longer connected, its tabs there no longer respond, and `use_user_browser` asks again. Without it, omp's browser tool only fails on the old tab with Puppeteer's "Attempted to use detached Frame", which names no cause. Ends hostd starts, and a lost hostd connection, send the model nothing.
- **The tool.** `use_user_browser {reason}` (label "Use my browser", `loadMode: "essential"`), registered in every session the extension is loaded in (main and subagents, every copy; omp keeps the last registration). A call asks through the owner copy of the hostd endpoint (the slot owner's `askBrowser`, 2.3.0), whose override covers the whole omp process. `reason` is required (whitespace collapsed, ≤ 500 characters; empty → a tool error). It answers at once, without asking, when omp's browser is already the user's (`already`), when this omp lacks the settings above or has `browser.enabled` off (unavailable), or when hostd is not connected (unavailable). Otherwise it sends `browser_request {id, reason, at}` and waits for `browserAnswer`, however long; a second call while one waits shares the request. omp aborting the call (Esc) ends the request once no other call waits on it (`browser_request_end`). A pending request goes out again after every `hello` (reconnect, session switch), so hostd's card follows it; a newer copy taking over or the session ending answers it as unavailable.
- **Result.** `details: {allowed, scope?, unavailable?}`. Allowed, the text says for how long (until the turn ends, or for the session until the user detaches it), to use the `browser` tool now with `browser.open({name, url})` and no `app` (which would pick another browser), that it is the user's own profile with their logins and cookies shared and sites taking its actions as the user's, that the user sees its tabs and can take one over or detach it, and not to sign out (that signs the user out everywhere), switch accounts, change account or security settings, or make payments, purchases or other irreversible changes without asking. Denied: that the user declined, to go on without it (its own browser still works for public pages) and not to ask again unless the user asks. Unavailable: why, and that the user can lend it from TeleFlock on their computer. An allow whose override is gone again by then says so.

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `browserOverride` | `cdpUrl` (`http://127.0.0.1:<1–65535>` only, else `invalid_params`; from 2.13.0 on with `/<secret>` behind it, at least 16 of `[A-Za-z0-9_-]`, and for omp before 19.3.0, which drops a path, with `tf:<secret>@` before it too; `null` drops it), `scope?` (`session` default, `turn`) | `{}` | as above; `unsupported` without the flag | 10 s |
| `browserAnswer` | `id`, `allow`, `scope?` (with `allow`), `cdpUrl?` (ignored), `unavailable?`, `message?` (≤ 500 characters, for the agent) | `{}` | ends the pending request (`browser_request_end`) and the tool call; `not_found` when `id` is not the pending one | 10 s |

Events: `browser_request {id, reason, at}`, `browser_request_end {id}` (answered, cancelled or given up: the card's question goes), `browser_released {reason}` (the bridge ended a turn's override itself).

### Agent chat (`caps.agentChat`)

The bridge half of the message board (architecture §3.34): every message the agents of the omp process send each other over omp's IRC, main session and subagents at any depth, as it happens. omp's IRC bus (`irc/bus.ts` `IrcBus`) is one per process and calls `send` once per recipient; before 2.3.0 nothing watched it, and the session's transcript held only the main agent's own sends and what reached it.
- **Flag.** Set when omp's bus was found and tapped: `createAgentHubRuntime` from omp's root exports, else the literal subpath import `@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime` (omp 18.15 exports no bus; it maps the subpath to its own loaded module), called with a stand-in activity index (`{activity: {}}`, so it builds nothing else); its `irc` is the process's bus (`IrcBus.global()`), and the tap wraps `send` on the bus's prototype. Without it (an omp without that module, a bus not found, a prototype that cannot be changed) the flag is false and hostd reads the session's transcripts alone.
- **The tap.** One wrapper per process, marked (`Symbol.for("teleflock.bridge.ircTap")`): a copy that finds it in place uses it. Same arguments, same `this`, the same promise back; a report can never change or fail a send. A call that carries no message (`from`, `to`, a string `body`) passes unreported.
- **What omp sends through it.** A `write agent://<id>` (one leg); `agent://all` (one leg per running or idle agent of the process except the sender and advisors, `broadcast`); omp's wake relays (the answer of an agent a message woke, sent to whoever woke it, never to its own parent: `wakeRelay`, `replyTo` omp's id of that message); `?progress` notes (`progress`). A send to an agent omp does not know is a leg that fails (`Unknown agent "<id>" …`). What omp refuses before delivery (a send to itself, an empty message, `agent://all?progress`) never reaches the bus; hostd reads it from the sender's transcript.
- **Event.** `irc {id, from, to, body, ts, replyTo?, broadcast?, wakeRelay?, progress?}` when a leg starts, and the same again with `outcome` (omp's receipt: `injected`, `woken`, `revived`, `failed`; a send that rejects: `failed` with its message) and `error?` (≤ 2 000 characters) once omp settled it. `id` is `<process tag>.<n>`, unique in the process; `ts` is when the send started (omp stamps the message and gives it its id inside `send`, so the event carries no omp message id); `body` longer than 256 KiB is cut and ends with `\n\n…`. The owner copy of the hostd endpoint (`owners[endpoint].irc`) sends both for every leg of the process; a leg while no hostd is connected is not sent later (the transcripts have it).

No op belongs to it: what the user sends a subagent from the board is `agentCmd {cmd: "chat"}` as before ([Subagents](#subagents)).

## Bridge 2.4.0

TeleFlock 0.9.1. hostd keeps serving 2.3.0 and older bridges; a session keeps the bridge its omp process loaded, so a session started before the update keeps omp's own steering mode until the agent restarts.

### Queued steers land together (no flag)

omp hands the model one queued steer per boundary by default (`steeringMode: one-at-a-time`), so with two steers queued the model works on after the first before it sees the second. The bridge sets the sessions it serves to take every queued steer at the next boundary: `AgentSession.setSteeringMode("all", false)`, a runtime setting of that omp process that omp never writes to its config. It does so for the main session at each `hello` (and when it finds the session after one), before every steer the `prompt` op queues, and for a subagent before `agentCmd` `chat` steers it. Follow-ups keep omp's `followUpMode`.

- **The user's choice wins.** omp's `steeringMode` handle (`cfgSteeringMode`: a root export of that name, else the literal subpath import `@oh-my-pi/pi-coding-agent/modes/settings`) says whether a settings layer or the environment sets `steeringMode` (`isConfigured(session)`). If one does, the bridge leaves the mode alone, and a session it had switched gets the configured mode back at the next check. Without the handle the bridge cannot tell, and the mode is `all`.
- **Checked again.** omp re-applies its configured mode when its config changes; the next steer TeleFlock sends sets `all` again unless the user set `steeringMode`.
- **Sessions without the bridge** (shared through collab only, or driven through the terminal) keep omp's own steering mode: TeleFlock never writes omp's config. Installing the bridge for every session (Host setup) covers them.

### The queue is omp's own (no flag)

`state.queue`, `queue_update` and `getQueue` read `AgentSession.getQueuedMessages()` (omp ≥ 18.12: the chip texts of queued user messages, a live-steered one until the transcript records it) instead of the TUI queue band; while omp compacts, the band (it also lists what the TUI holds for after the compaction), and without the AgentSession as before. omp's `queue_update` session event triggers a sync at once, so hostd hears that the model took the queued steers when it takes them. The band stays the source of the `/teleflock-control` check while omp compacts.

## Bridge 2.5.0

TeleFlock 0.9.4. hostd keeps serving 2.4.0 and older bridges; a session keeps the bridge its omp process loaded, so a session started before the update keeps none of this until the agent restarts (Mark done, then Resume). With omp 18.18 or later such a session's asks wait in the terminal ("Answer in terminal"), as the older bridge doesn't know omp's form dialog.

### The ask tool's HTML form (no flag)

omp 18.18 replaced the ask tool's questions with one HTML `<form>` (`ask {html}`, `tools/ask.ts`), which it shows through the UI context's `formDialog` (radio groups, checkboxes, selects, text inputs and areas, with the form's own text) and mirrors to its collab guests one field at a time. The bridge wraps `formDialog` and offers the form the same way, shaped like the ask dialog's questions so every TeleFlock surface answers it as one; omp's dialog races it, as for every dialog.

- **Parsing and answers are omp's.** The form is read with omp's own `parseHtmlForm` (`@oh-my-pi/pi-tui/html-form/parse`) and answered with its `fieldQuestions`, `choiceValue`, `textValue` and `fieldError` (`…/html-form/data`), loaded once at startup. Without them the form stays in the TUI.
- **One dialog per named field**, in order (a choice with nothing to pick and nothing to type is skipped, as omp does). A choice: a radio select of its option labels (whitespace collapsed, colliding labels ` (2)`-suffixed), plus `"Other (type your own)"` where omp lets the user type their own (a radio or checkbox group of two or more options without an "Other…" option of its own, never a `<select>`), followed by `{kind:"editor", title:"Custom answer: <question>"}` (cancelled or blank: the select again; the text ends the question). Checkboxes: a checkbox loop that toggles one label per round, with `"Next →"` once the field may end (not required, or something ticked). A text field: `{kind:"editor", title: <question>, prefill: <its value>}`; omp's `fieldError` on the answer (a number input's "Enter a number", "Required", …) asks again with `<question> (<error>)` and the typed text.
- **★.** The checked options of a radio or checkbox group are the agent's recommendation (omp tells the model to preselect it) and carry omp's ` (Recommended)` mark, which hostd shows as ★ and decide for me answers with (a single choice its first, a multi-select all of them); they are not ticked for the user. A single choice opens on its preselected option (`initialIndex`), a `<select>` too, without the mark: omp preselects a `<select>`'s first option when the form names none.
- **`nav`** on every dialog of a form with more than one field, exactly as for an ask's questions ([Back in the ask dialog](#back-in-the-ask-dialog)): a field keeps its answer while the user goes back and forth.
- **`about`** (new, on `select` and `editor` requests, Markdown): the form's text that leads to the field: what came after the previous field (the form's intro for the first), its section's title (a fieldset's legend, a heading) unless that is the field's question, and, for the last field, the text after it. Paragraphs keep bold, italics and code, lists stay lists, tables become Markdown tables, `<pre>` a code block, images and SVGs their alt text. hostd shows it after the agent's explanation (`UiRequest.context`, `NeedsYou.context`, bounded to its end).
- **Result.** omp's `{data}`: the hidden inputs, then each answered field under its `name` (an object without a prototype, so a field named `__proto__` is a field like any other); omp formats the tool result (`User answers:` and the data as JSON, `details.answers` with each field's question and answer). A cancel is omp's Esc: the ask ends as cancelled.

### More kinds for `present` (no flag)

`present` also shows Mermaid diagrams (`mermaid`: `.mmd`, `.mermaid`, or inline content that opens with a diagram keyword such as `flowchart LR` or `sequenceDiagram`; snapshot `.mmd`), PDFs (`pdf`: a `.pdf` with a `%PDF-` header), audio (`audio`: `mp3`, `wav`, `ogg`, `oga`, `opus`, `m4a`, `flac`, `aac`), video (`video`: `mp4`, `m4v`, `webm`, `mov`, `ogv`) and any other file the user should open or save (`file`: also what an unknown extension holding non-UTF-8 bytes presents as; the snapshot keeps the extension when it is 1–10 lowercase letters and digits, else `bin`). Images add `apng`. Binary kinds come from `path` only and keep their bytes as they are; their bound: 16 MiB per image, 32 MiB per PDF or audio file, 64 MiB per video or other file. Text kinds stay at 4 MiB. The app reads a big snapshot in ranges (`session.artifact {offset}`, hostd ≥ 0.9.4); a hostd before 0.9.4 ignores `offset`, so the app reads such a snapshot whole, up to 8 MiB, and says a larger one needs a host update.

### `use_user_browser` prefers the agent's own browser (no flag)

The tool's description says that it interrupts the user, that the agent's own `browser` tool (no permission needed) is the one for public pages, documentation, search results, local dev servers, screenshots and UI tests, and to ask for the user's browser only when the task cannot be done without the user's signed-in session (a site or account that needs their login, an internal site of their organization) or when the user says so, never because a public page failed in its own browser. Allowed, the result also says that TeleFlock gives the agent a tab of its own, listed first, to open pages in; that it may see the user's own open tabs (when the app shares them: `browser.targets()` lists them, `browser.open({name, app: {target}})` works in one) and browse and work in one when the task is about it, never closing them; and that a tab the user locked stays on its page: TeleFlock refuses navigating it, and the error names the agent's own tab to open again under a new name (architecture §3.33).

### Quick commands (`caps.shell`)

omp's TUI runs a line `!<cmd>` as a shell command whose output goes into the context, `!!<cmd>` without, `$ <code>` as Python in its eval kernel (unless the code's first line reads as a shell command: `git …`, `./x`, pipes, redirects, …; then it is a message) and `$$ <code>` without; an empty command is a message (input-controller.ts).

| op | params | result | Mechanism | hostd timeout |
|---|---|---|---|---|
| `shell` **TUI** | `text`: the quick command as typed (trimmed, starts with `!` or `$`) | `{settled}` | submitted through the main composer's Enter handler (as `slash`, [TUI mechanics](#tui-mechanics-why-some-ops-need-the-tui)), so omp runs it exactly as if typed there (a TTY, `cd`, its warnings); `settled: false` after 15 s while it still runs. `invalid_params`: not a quick command; `busy`: a shell command (or a Python run) of the session is still going; `unsupported` without the TUI | 30 s |

- **Flag.** `caps.shell` is `tui` (the op needs the composer).
- **Every run on the live feed.** omp records each run as a session message (`{role:"bashExecution", command, output, exitCode?, cancelled, truncated, images?, meta?, timestamp, excludeFromContext?}` or `{role:"pythonExecution", code, …}`) without an event, and while the agent works only once the turn ends. The bridge wraps `executeBash` / `executePython` on omp's AgentSession prototype (one wrapper per process, its `onRecorded` after omp's own) and sends every run of the session it serves, typed in the TUI or submitted by `shell`, at once as a live `{type:"message_end", message}` event; the session file later has the identical message (same `timestamp`).

## Bridge 2.6.0

TeleFlock 0.9.5. hostd keeps serving 2.5.0 and older bridges; a session keeps the bridge its omp process loaded, so a session started before the update shows no main-agent progress until the agent restarts (Mark done, then Resume).

### Main-agent progress (`welcome.caps.progress`)

omp's completion probe (`task/completion-probe.ts`) asks a running subagent how far along it is; the main agent gets no such question. The bridge asks the main agent the same way, while a run lasts:

- **The run.** It starts at `agent_start` and ends at an `agent_end` without `willContinue`; an end with `willContinue` (a retry, a compaction that goes on, a wait for background jobs) keeps it, unless omp then stays idle for 5 s with no retry, compaction or pending job.
- **The question.** Through `ctx.runEphemeralTurn`, the side turn `/btw` uses (the session's system prompt, tools and history, its prompt cache; the transcript is never touched), on omp's schedule counted from the run's start: 2, 5, 10, 30 and 60 minutes, the last repeating. Questions never overlap and are skipped while the agent is idle and, from 2.13.0 on, while it has replied nothing since its last estimate and writes no call either (one long tool call, a wait). The prompt is omp's subagent prompt (`prompts/system/subagent-completion-probe.md`) with "the user's current request" instead of the assigned task: the same phase anchors (0–15 % exploring … 90–99 % final review), the previous estimate and how long ago, and the tool calls the agent is still writing. A question in flight is aborted when the run ends, the session switches, the bridge shuts down or another copy takes over. `TF_BRIDGE_PROGRESS_DELAYS=<ms,…>` replaces the schedule (tests only).
- **The reply** is parsed by omp's rules (`parseCompletionEstimate`): `{"pct": 40, "stage": "…"}` (`pct` or `percent`, a number or a numeric string, clamped to 0–100 and rounded; `stage` one line of at most 80 characters), also inside a code fence or prose, else a plain `NN%`.
- **Billing.** Each side turn is journaled as `appendModelUsage({purpose: "teleflock-progress-probe", …})`, so session spend and omp's `/usage` count it (omp ≥ 18.20 reports it through `onUsage`; older omp from the reply's message).
- **Off.** No question while omp's `task.completionProbe` is off, nor without `welcome.caps.progress`.
- **To hostd.** `CtlState.progress?: {pct: number, stage?: string, at: number, since: number}` in `hello.state` and `state` events: `at` when the agent answered, `since` the run's `agent_start` (epoch ms on the omp host); absent before the first answer and after the run ends. hostd exposes it as `OmpInfo.progress` while the board's turn runs (docs/architecture.md §4) and drops it when the turn ends, a background wait nobody resumed ends, or the bridge goes away.

## Bridge 2.7.0

TeleFlock 0.9.6. hostd keeps serving 2.6.0 and older bridges: it moves a session only where `caps.pinAccount` says so, and learns the refusing account from the transcript where `turn_error` has no `credentialId`; a session keeps the bridge its omp process loaded, so a session started before the update is not moved until the agent restarts (Mark done, then Resume).

### Pin an account (`caps.pinAccount`)

An account can have usage left and no access to a model (Anthropic answers with a 404 `not_found_error` "model: …"; architecture §3.22 "Model access"). hostd moves a session off such an account through omp's own `/session pin`.

|op|params|result|Mechanism|hostd timeout|
|---|---|---|---|---|
|`pinAccount`|`credentialId` (omp's stored credential, `auth_credentials.id`); `agentId`: a subagent (its own session, from omp's agent registry, revived with `ensureLive` if parked; needs `caps.subagentCtl`), else the main session|`{provider, label}`|The main AgentSession's `pinCurrentProviderOAuthAccount(credentialId)` (omp ≥ 18.20, what `/session pin` runs): an explicit pin omp's ranking, reserve and reclaim never move, saved with the session (`credential_pin`), taken by a revived subagent; omp still skips it while it is blocked. Refused with `busy` while the session streams, `invalid_params` for an API key ("omp pins signed-in accounts only") or a credential that is no signed-in account of the provider of the session's model (`listCurrentProviderOAuthAccounts`), `unavailable` when omp does not pin it. `label`: omp's label of the account.|10 s|

- **Flag.** `caps.pinAccount`: the main session has `pinCurrentProviderOAuthAccount` and `listCurrentProviderOAuthAccounts`.
- **`turn_error`** (no flag): `credentialId|null`, the stored credential omp wrote on the failed message.
- **Tests:** `bun test host/teleflock-bridge/pin.test.ts` (the pin, and each refusal with its reason).

## Bridge 2.8.0

TeleFlock 0.9.7. hostd keeps serving 2.7.0 and older bridges (their bash frames carry no script; the rows built from session files still get one, see "Script view"). A session keeps the bridge its omp process loaded until the agent restarts.

### Loads in omp 19.3 (no flag)

omp 19.3's extension loader refuses an extension that names an `@oh-my-pi/pi-tui/<subpath>` omp lacks, and omp 19.2.0 took the html-form modules and the context overview out of pi-tui (the form's moved to pi-coding-agent), so 2.7.0 and older do not load in omp 19.3 at all, and on omp 19.2 their forms stayed in the TUI. The bridge names none: the ask form's functions come from `@oh-my-pi/pi-coding-agent/tools/html-form/{parse,data}` (omp ≥ 19.2.0; forms of omp 18.18–19.1, which kept them in pi-tui, stay in the TUI), the `context` overview's attribution from omp 19's `ui/overlays/panels/context-viewer` `allocateUsage` when an omp serves it, else the bridge's own copy, and each category's label from its `overviewLabel`, else a root `overviewLabel` function, else the bridge's table.

### omp ≥ 19.2's composer (no flag)

omp 19.2 replaced pi-tui's component tree with a reactive node tree extensions never reach: `ctx.ui.custom` hands its factory a `{requestRender, size, suspend}` host instead of the TUI, so 2.8.0 builds before this change failed every TUI operation with `could not locate the TUI composer`. The bridge now drives the interactive mode behind omp's ExtensionUiController (the instance the `setHookStatus` wrapper names, its TS-private `ctx`), detected at runtime; omp ≤ 19.1 keeps the pi-tui walk:

- **Composer.** Submissions call the input loop's `composer.onSubmit(text)` (the promise of omp's dispatch), so commands run exactly as typed: `slash`, `setFast`, `setPlan`, `goal`, `followUp` (`/queue`), `fork`, `export`, `handoff`, `shell`, `/btw` and the `/teleflock-control` capture behind `navigateTree`, `branch` and `newSession`. The draft's attachments (`pendingImages` / `pendingImageLinks`, arrays omp owns, changed in place) are held back from the submission; a text a command cleared comes back through `setText`, which keeps what its chips stand for, and a draft omp reset wholesale (`clearDraft`, e.g. a command queued during compaction) from its expansion through `setDraft`.
- **Dequeue.** omp's `handleDequeue` (Alt+Up); the text is what left omp's queues (the viewed session's, the compaction queue, a queued `/compact`), and the draft is put back exactly.
- **Queue band.** `hud.queue.groups()` ("Steering" / "After yield"), read for `readQueue`'s fallback and the compaction check of the command-context capture.
- **`/btw`.** Follow-ups through the BTW history sheet's model (`openFollowUp`, `setDraft`, `submitFollowUp`; the model its view keeps in its `term` prop), the sheet opened with `/btw` when closed; cancel through the sheet's cancel when it is open, else omp's `/btw` Esc handler (`handleBtwEscape`) while the inline panel shows. Streaming: see "Side questions".
- **Waits for the user.** `state.userWait.text` is what the topmost overlay that says something shows (`shell.overlays.nodes()`: the interactive console, a custom view shown as an overlay, a sheet), else what replaced the composer in the dock's composer column (omp's editor-area dialog), read from the nodes' text (spans, `ansi`, labels; a canvas painted at the terminal's width), not omp's painters, which no extension may import. Typing is noted through `interceptInput`.

### Script view (`caps.shellViz`)

omp ≥ 18.17 traces every bash call its embedded shell runs (`display.shellVisualization`, on by default) into `details.trace` (`ShellTrace`: up to 20k history records, 2 MiB of output, 8 MiB in all), repeated in each throttled update and in the result. The bridge presents it the way omp's transcript does (its shell engine's pseudo view, every layer on: `tools/shell-viz` `readShellPresentation` over the run's native `RunTrace`, else the trace restored) and sends the presentation compacted to tf-proto's `ShellScript` instead of the trace:

- **Frames.** `tool_execution_update` (`partialResult.details`), `tool_execution_end` (`result.details`), `message_end` of a bash `toolResult` (`message.details`) and the `entry` frames of a resync (a session omp has not written yet) carry `details.shellViz` and never `details.trace`. `tool_execution_start` carries `shellViz` (top level) with the command as omp's engine parses it (`traced: false`, no outcomes), while omp's `display.shellVisualization` is on. A result message repeating its end's trace (`seq`) reuses the end's script. Wire copies only: omp's objects are never changed. A presentation that fails, or a script over 256 KiB, is a frame without `shellViz` (still without the trace); bash traces never go on the wire, also without `caps.shellViz`.
- **`ShellScript`.** `{rows, running?, executing?, traced, message?}`, a row `{depth, active?, state?, segments, effects?, meta?, annotations?}`, a segment `{text, style?, state?, active?, tip?}`, an effect `{kind, glyph, label}` (`label`: omp's `why`, else its `label`), an annotation `{name, value, truncated?}` (`truncated`: omp kept only the start, `fullLength` over the value's UTF-8 length). Node ids, ranges, details, the output, the split pane, the watch list, preferences and the timeline stay behind. omp's failure marks are resolved in the bridge, since the row's role and the segments' execution nodes stay behind: a row keeps `state: "fail"` only where omp draws its gutter × (a failed statement; never a compound statement's head, mid or tail row) or next to its inline marks, a segment keeps `fail` only where omp draws an inline × (the first failed span of each command). Other segment states are sent where they differ from the row's; `active: false` only inside an active row; `running` / `executing` only when true.
- **Draw** (the app's `ShellScriptView.tsx`, after omp's terminal `ui/styles/tools/shell-viz.ts`): rows indented two spaces per `depth`; gutter `×` when the row's state is `fail` and no segment's own state is, `▶` while `running` on a row with an active segment; the effects' glyphs lead the row after the indent (2.9.0's app; before, they followed the spans), each with `kind: label` as its tooltip (the kind alone when `label` is the kind), wrapped lines hanging under the text; an inline `× ` before each segment whose own state is `fail` (a row's first failed span takes the gutter instead when no glyph leads the row); spans dim while `running` unless `segment.active ?? row.active`, and when `segment.state ?? row.state` is `skipped`; the active spans bold; `meta` dim after them (error colour on a failed row); annotations last, as `‹ name = "value"… · … ›`. omp ≥ 19.3 hoists a leading `cd <dir> &&` (or `;`) out of the command: the card's header shows the view's `cwd` (from `details.cwd`) as `in <dir>`, and the rows start with what follows it (`details.cdSeparator` is not on the wire). Raw in the header shows the command as written; Find counts the rows, and a match only the command holds once.
- **`shellPresent`.**

|op|params|result|Mechanism|hostd timeout|
|---|---|---|---|---|
|`shellPresent`|`traces`: up to 64 `ShellTrace`s (a session file's `details.trace`)|`{scripts: (ShellScript \| null)[]}`, one per trace|Each trace restored and presented (omp keeps the restored engine on the object), one per macrotask so omp's event loop runs between them; `null` where omp's engine refuses one. `unsupported` without omp's shell visualization, `invalid_params` over 64|60 s|

- **Flag.** `caps.shellViz`: omp's `tools/shell-viz` (and the native `RunTrace` for start frames) loaded.
- **Tests:** `bun test host/teleflock-bridge/shellviz.test.ts`; lab `scripts/lab/shellviz/run.sh svd-<name>` (real omp, the fake hostd, a mock provider).

## Bridge 2.9.0
TeleFlock 0.9.8, for omp 19.4. hostd keeps serving 2.8.0 and older bridges; a session keeps the bridge its omp process loaded until the agent restarts.

### Secrets (`caps.secrets`)

A value the user gives an omp agent (architecture §3.38) lives in a file only the user can read, never in the transcript. One layout, written by tf-hostd (`agent.secretSend`) and by the bridge (`request_secret`): `<hostd home>/secrets/<omp session id>/<NAME>` (mode 0600, the value byte for byte), metadata in `.meta/<NAME>.json` (`{"source":"sent"|"requested","created":<ms>,"note"?}`, never the value), folders 0700, every file written to `.tmp-<NAME>-<random>` and renamed into place. On Windows the modes mean nothing: tf-hostd creates the folders and files with a protected DACL (current user + SYSTEM); the bridge, which cannot set one through Node, gives each of the three folders that DACL with `icacls <dir> /inheritance:r /grant:r *<user SID>:(OI)(CI)F *S-1-5-18:(OI)(CI)F` (the SID from `whoami /user`) before it writes, so its files inherit it, and stores nothing when either command fails. Names are `[A-Za-z0-9][A-Za-z0-9._-]{0,47}`, unique per session regardless of case.

- `secretRegister {sessionId, name}` → `{masking: "omp"|"off"|"unsupported", placeholder?}`: the bridge reads the file itself (the value crosses no socket again) and registers it with omp's secret masking (`AgentSession.registerNamedSecret`, omp ≥ 19.4) in the main session and its live subagents, as id `tf.<name in lower case>` (`.2`, `.3`, … while that id holds another value, so a replaced value stays masked). `session_changed` when the bridge follows another session by now. omp masks the value in tool output and the model's context and puts it back for the placeholder in its own tools' arguments; `off` when omp's `secrets.enabled` is `off`, `unsupported` before omp 19.4.
- omp drops registered secrets when it starts and when it switches to another session: the bridge registers the session's stored secrets again on `session_start` and on every session change (once per session and AgentSession).
- `state.secretMasking`: whether omp masks them now.
- The `request_secret {name, reason, multiline?, replace?}` tool (`loadMode: essential`, every session): a secret stored under that name comes back at once (unless `replace`); else `ui.input(title, placeholder, {secret: true})`, masked in omp's TUI. The bridge stores the answer in the layout above, registers it, sends `secret_stored {name}` (no value) and returns the path and placeholder; a decline says so. The title names the secret and the reason. omp's masked input takes one line (a pasted value's line breaks become spaces there, lab with omp 19.4.8), so for a `multiline` request the title also says that line breaks become spaces there and to give the value in TeleFlock, whose field keeps them; hostd reads name and reason from `secret`, so this line stays in the terminal.
- An input with `secret: true` (this tool's, omp's own `/secrets add`) goes to hostd only when hostd's `welcome` says `caps.secretDialogs`: a `ui-request` editor with `secret: {name?, reason?, multiline?}`. hostd (§3.38) shows it as a confirm without options to apps that predate it, passes the answer on without keeping, logging or showing it, and decide for me never answers it. Without `secretDialogs` it stays in the TUI, as before.
- **Script view.** Every text of a bash call's script view (`caps.shellViz`: segments, tips, meta, effect labels, values, omp's message) goes out through the session's secret masking (omp's obfuscator, the way omp masks its tools' output): a script presented from the live run holds the values omp put back for a placeholder. Fail-safe: when the masking throws, the call goes out without a script. Saved traces (`shellPresent`, the present mode) carry omp's placeholders already: omp masks a tool result's `details`, a bash call's trace included, before the result leaves the tool.


### Agent tools (`caps.agentTools`, `welcome.caps.agentTools`)

Agents use TeleFlock on their own host through seven tools the bridge registers in every session, subagents included: `teleflock_agents` (the board, or one agent), `teleflock_dispatch` (start an agent in a new worktree, a folder or a chat), `teleflock_automations` and `teleflock_automation` (list; create, update, enable, disable, run, delete), `teleflock_usage` (spend, tokens and subscription limits), `teleflock_activity` (the activity feed) and `teleflock_notify` (a notification on the user's devices). They are `loadMode: "discoverable"`: omp ≥ 19.3 with `tools.commands` on (its default) mounts them as bash commands (`teleflock_agents --state needs`, full help with `--help`); with it off they are ordinary tools. Approval tiers: `teleflock_dispatch` exec, `teleflock_automation` exec for `run` and write otherwise, the others read. Bridge 2.9.0 had an eighth, `teleflock_message`; 2.9.1 dropped it (below).

- **Flags.** `hello.caps.agentTools: true` when the tools are registered. hostd ≥ 0.9.8 says `welcome.caps.agentTools: 1` (the version of its methods); the bridge sends `call`s only to a hostd that says so. Against an older hostd a tool answers that the host needs TeleFlock 0.9.8.
- **`call`** (bridge → hostd): `{"t":"call","id":<n>,"method":<tool without the prefix>,"params":{…},"agent":{"kind":"main","id"} | {"kind":"sub","id","name"},"approve":"once"|"session"|"deny"}`. The owner copy sends the calls of every session in its process; `agent` names the subagent that called. `approve` is a frame field, so a model's parameters can never carry it.
- **`ret`** (hostd → bridge): `{"t":"ret","id","ok":true,"result":{"text","details"}}` or `{"t":"ret","id","ok":false,"error":{"code","message","hint"?,"ask"?}}`. `text` is written for the model; `details` carries the same facts as JSON. `agents` also tells the user's note on an agent (hosts ≥ 0.10.2), as theirs: "the user's note: …", `userNote` in `details`. Before `hello`, hostd answers `not_ready`; without its call server, `unsupported`.
- **Policy and approval.** hostd decides: per host, each group (read, dispatch, automations, notify) is `allow`, `ask` or `off` (default: reads allow, the rest ask; Settings → Agents, `host.agentTools` / `host.agentToolsSet`). A call that must ask returns `approval_required` with `ask.question`, worded by hostd. The bridge asks the user with the main session's select (raced against TeleFlock, so the terminal or any app can answer): **Allow once**, **Allow for this session**, **Deny**. Then it sends the call again with `approve`. A dismissed question denies. Nobody to ask (no UI, no app subscribed) answers `unanswered`. "Allow for this session" lasts for that agent, that group and that omp session, until hostd restarts. `off` refuses without asking.
- **Results.** A refusal (`denied`, `off`, `unanswered`) is the tool's text, so the model reads why. Other failures fail the tool call with message and hint. Every action and every refusal goes into the calling agent's activity feed (by subagent X when a subagent called). A dispatch and every automation change also notify the user's devices.
- **Time limits.** The bridge gives up after 315 s for dispatch and automation, 30 s for notify and 105 s for the rest; hostd's own budgets are 15 s shorter. Calls in flight fail with `not_connected` when the connection closes. An aborted tool call ends at once. hostd serves at most 32 calls at a time (`busy`).
- **Tests:** `bun test host/teleflock-bridge/tools.test.ts`; `cargo test -p tf-hostd --lib agent_tools`; `cargo test -p tf-proto --lib agenttools`; `probe.ts --calls` (answer with `ret <json>`).

### Script view on omp 19.4 (no flag; `caps.shellViz`)

omp 19.4 took `shellVisualization` out of `tools/shell-viz`, so bridge 2.8.0 found no kit on omp 19.4 (`caps.shellViz: false`, bash frames without scripts). Its replacement binds each live snapshot to its run weakly (`attachedShellVisualization(trace)`: the native `RunTrace` while something holds it) and restores a stored trace asynchronously (`restoreShellVisualization`). 2.9.0 reads both shapes (omp ≤ 19.3's `shellVisualization` keeps working):

- **Frames.** A trace bound to its run is presented from the run (`present` with `omitOutput`). The presenter holds each call's run from its first presented frame (`tool_execution_update`, else `tool_execution_end`) until the call's result message (`message_end`, or a resync's entry), at most 64 calls, as omp's own cards hold theirs: the end and the result message show the values the run bound. A trace without its run (a copy omp rewrote, a run nothing held) is restored with the natives' sync `new ShellVisualization(JSON.stringify(trace))`, once per trace object (a refused one is not restored again).
- **Saved traces.** `shellPresent` and the present mode restore each trace with `restoreShellVisualization` and present it with `presentAsync` on omp's native worker, one trace per macrotask as before.
- **Values.** omp 19.4 saves a result's trace without the values the run bound (`persistedShellTrace`: no argv, assignments, redirect targets or loop values, history trimmed to 256 KiB): a call whose script comes from its saved trace (rows rebuilt from the session file, past sessions, a restart of tf-hostd) shows no `‹ name = "value" ›` annotations, while the same call seen live keeps them. A trace over omp's 1 MiB structure limit, or one that ran script text read at run time (`eval "$x"`, `. file`), is not saved at all: such a call shows its plain command once read back.
- **Nested scripts.** omp 19.4 draws a script argument (`ssh host '<script>'`, `bash -c '…'`) as a chip (`⟦script ↓⟧`, style `chip emb`) and its statements one level deeper, framed by `┌ remote/untraced: no per-command remote outcomes` and `└` (style `frame`); inline ones as `‹…›` (style `emb`) with their own tokens. They arrive as ordinary rows and segments; the app draws effect glyphs before a row's text, as omp does (`⇅ × ssh …`).
- **Tests:** `bun test host/teleflock-bridge/shellviz.test.ts` (fake modules shaped like omp 19.4.8's exports, a real WeakRef and garbage collection); lab `scripts/lab/shellviz/run.sh svd-<name>` (fake hostd, `SVZ-SSH`: a call like the user's, omp's pane in `omp-pane.txt`) and `setup-hostd.sh` + `drive-hostd.ts` (step `2 ssh`).

### Ask forms keep the user's answers (no flag)

Before 2.9.0 the only way out of a form's question was a cancel, which omp reads as Esc for the whole form (`Ask tool was cancelled by the user`, the turn aborted). 2.9.0 adds to the form flow of 2.5.0 (`runGuestForm`; hostd ≥ 0.9.8 reads all of it, older hostds ignore the new `nav` fields):

- **Skip.** Every question of a form of several (fields and cards) carries `nav.skip` (`"\u0000skip"`, reserved like `nav.back`). Answering with it leaves the question unanswered and moves on; omp's `data` then lacks it, as omp leaves out any unanswered field. A **required** field can be skipped too: the user is never stuck between losing the rest and answering what they can't; the agent sees the field missing and can ask again. Skipping a question that had an answer (Back reopened it) clears that answer. Back reaches a skipped question like any other; it reopens unanswered.
- **Send answers so far.** Once a question has an answer, every question carries `nav.finish` (`"\u0000finish"`): answering with it ends the form at once with the answers given and the form's hidden inputs (questions not reached are left out, defaults included). `nav.answered` counts the questions with an answer now (the current one's included): what `finish` sends, and what a cancel would throw away.
- **Cancel** stays omp's Esc for the whole form. hostd ≥ 0.9.8 shows the above as `step.canSkip`, `step.canFinish`, `step.answered` (answered with `Answer.skip` / `finish`); apps ask before a dismiss throws answers away.
- **Cards.** omp ≥ 19.4's `<booldeck>` cards (`HtmlForm.cards`, `SwipeCard {name, blocks, yes, no}`) follow the fields, one `select` each: its title is the card's question (omp's `cardQuestion`), its options the card's two sides (`yes`, then `no`, kept apart as omp's labels are), and `card: {yes, no, content?}` says which is which and carries the card's other blocks as Markdown. `yes` gives `true`, `no` `false`, `nav.skip` leaves the card out (omp's own guest flow); a card always carries `nav`, a lone card too. Back on a card is undo: the previous card reopens on the side it had. A form of cards only puts the form's text in the first card's `about`. Unnamed cards are not asked (omp refuses such decks). hostd: `step.card`.
- **Declinable forms.** omp ≥ 19.4's `declinableFormDialog` (an MCP server's form elicitation) is raced like `formDialog`: every question, a lone one too, carries `nav.decline` (`"\u0000decline"`); answering with it resolves `"decline"`, a cancel `"cancel"`, a submit `{data}`. hostd: `step.canDecline`, `Answer.decline`.
- **Form text.** `about` (and a card's `content`) carries Mermaid diagrams as ` ```mermaid ` fences, `<mark>` as `==…==`, and the form's pictures as `![alt](media:<n>)`, the dialog's `media[n]` a `data:image/…` URL: an inline `<svg>` (sized from its viewBox), a `data:` image, a picture from the web (fetched as omp's TUI fetches it, 4 s at most, an image type the app shows) or a file (`file:` URL, or a path from the session's folder). A picture over 512 KiB, or past 2 MiB of one dialog's media, reads as its alt text; one from the web that did not load as a link. hostd passes `media` on in the session's `UiRequest.media` only (never in `NeedsYou`). Text between a group's own options (omp's `optionsEnd`) stays with that group.
- **A message sent instead.** omp ≥ 19.4 closes an ask form when the user sends a message (`steeringSignal`, reason `user`) and gives the model what was answered (`onAbandon`: `Ask interrupted by message. Answers the user gave before it: {…}`). The bridge reports the answers given from TeleFlock the same way, together with the TUI's (TeleFlock's over the TUI's where both answered); a dialog closed by hostd's answer reports nothing.
- Option notes and pasted images (`acceptImages`) stay with omp's TUI: the field-by-field flow has no place for them, as omp's own collab guests have none. (2.13.0 takes the notes on a deck's cards.)
- **Tests:** `bun test host/teleflock-bridge/form.test.ts`; `cargo test -p tf-collab --lib replica::ui`; lab `scripts/lab/askforms/run.sh afm-<name>` (real omp 19.4.8, the fake hostd: a 4-field form with one question skipped, the answers so far, a deck, a message sent instead; evidence in `target/shots/AskForms/lab/`). The probe answers with a dialog's `nav` values: `skip`, `finish`, `back`, `decline`.

### Agent mesh (`caps.mesh`)

omp ≥ 19.3 lets the top-level omp instances of one machine message each other's agents (architecture §3.34): `write agent://<pid>` reaches that instance's main agent, `agent://<pid>/<id>` one of its subagents, through the `agents` room of omp's per-user daemon (`irc/mesh-link.ts`, `daemon/modules/agents.ts`), while omp's `task.crossInstance` is on (its default). omp joins the room in its TUI and RPC modes. omp's compiled builds serve extensions no `irc/*` module, so the bridge reads the mesh through modules they do serve (root exports first, else the literal subpath imports, which omp maps to its own loaded modules):

- **Roster.** omp's own `agent://` handler (`internal-urls/agent-protocol` `AgentProtocolHandler`) resolves `agent://peers?all&json` with the live `Settings`: `agentMesh().peers({allProjects: true})`, every other instance in the room, as a JSON array of omp's `peerJson` (`pid`, `title`, `sessionId`, `sessionFile`, `cwd`, `project`, `status`, `lastActivity`, `agents[] {id, status, sessionFile}`; `null` for what omp lacks). omp 19.3 has no `json` and answers Markdown, `## <project>` over `- agent://<pid> (<status>): <title>` lines, read for pid, status, title and project. Only the room fills the roster, so a row proves this instance is in it.
- **On or off.** `task/settings` `cfgTaskCrossInstance` against the live `Settings.instance`: every layer counts, a project's `.omp/config.yml` too.
- **In the room?** A send to pid 0 through omp's IRC bus (`IrcBus.global()`), past the tap: hostd hears no leg of it and no transcript records it, since omp refuses it before delivering anything. Its error tells the cases apart: `No live omp instance with pid 0.` (the instance is in the room), `Not connected to the agent mesh.` (it is not: its daemon offers no `agents` room, a daemon an older omp started and omp could not upgrade, or none runs, and omp does not try again until it restarts; for a moment also while it joins), `Unknown agent "0" …` (the session runs no mesh: omp joins it in its TUI and RPC modes only). This rests on omp's wording (`irc/mesh-link.ts`, `irc/bus.ts`, the same in 19.3.0 and 19.4.8): any other answer reads as none, and the state then rests on the roster alone (`joined` when it lists anyone, else `unknown`).
- **Event.** `mesh {state, note?, peers}`: `joined` (`peers`: the other instances, every project; none when alone in the room), `off` (`task.crossInstance` off), `unavailable` (on, but not in the room; `note`: omp's words, then what they mean: `Not connected to the agent mesh. omp's daemon has no agents room (an older omp started it) or none runs. Restart the agent to try again.`, or `This omp session runs no agent mesh (omp joins it in its TUI and RPC modes).`), `unsupported` (omp before 19.3: no `agent://` handler or no setting), `unknown` (nothing could be read). A peer: `{pid, title?, sessionId?, sessionFile?, cwd?, project?, status?, lastActivity?, subagents?: [{id, status?, sessionFile?}]}`. The owner copy reads it on the first tick after each `hello` and then every 2 s (each reading given up after 2 s), and sends it when it differs from the last one sent on this connection, so every connection hears it once at least.
- **`fromLabel`** (no flag). A send to another instance is a leg to `<pid>` or `<pid>/<id>` with the recipient's receipt, which omp brings back through the room. An `irc` leg from another instance (`from` `<pid>` or `<pid>/<id>`) carries omp's `fromLabel`: the sending instance's session title (`<title>/<id>` for a subagent), as omp's mesh hands the message to the recipient's bus (`localOnly`). omp's room carries neither `wakeRelay` nor `replyTo` across: a wake relay arrives as a plain message, while the sender's leg has both.
- **Flag.** `caps.mesh: true`: the bridge sends `mesh` events (`unsupported` for an omp without the mesh). hostd shows a session whose bridge lacks it as `unknown`, "restart the agent to update it".
- **Tests:** `bun test host/teleflock-bridge/mesh.test.ts` (the roster in both shapes, the pid-0 probe's answers past the tap, the states, `fromLabel`, the event against a fake hostd); lab `scripts/lab/mesh/` (real omp 19.4.8 with tf-hostd: three agents in one lab herdr, their hellos and `mesh` events recorded by `probe.ts` while tf-hostd is down).

## Bridge 2.9.1

TeleFlock 0.9.9. `teleflock_message` is gone, and with it the `message` group of the agent tools' policy: agents message each other through omp's own agent messages (`agent://<pid>`, the agent mesh of `caps.mesh`), which wake the recipient and bring its reply back. hostd ≥ 0.9.9 answers a `message` call from an older bridge `unknown_method`; a stored policy that still names `message` loads without it.

## Bridge 2.10.0

TeleFlock 0.10.0.

- **Pull requests for review (`present_pull_requests`, no flag).** Registered in every session (subagents too), `loadMode: essential`: `{pulls: number[] (≤ 20, one repository), repo?: "owner/name" | folder, order?: number[], depends_on?: [{pull, after: number[]}], title?, note? (Markdown), set? (present that set again), reviews? (2.14.0)}`. The owner copy sends it as the agent-tool call `pulls` (same `call` / `ret` path, timeouts and `agent` field as "Agent tools"), with the tool call's id as `params.callId` (the model cannot set it: a `callId` in its arguments is dropped). hostd ≥ 0.10.0 checks it, reads every pull request through gh, records the set (architecture §3.40) and answers what the user sees; its policy group is `read` (no approval by default, like `present`). An older hostd answers `unknown_method`: the tool returns words for the model ("give the user the pull requests' links instead", `details.presented: false`) instead of failing. Tests: `bun test host/teleflock-bridge/pulls.test.ts`.
- **Session tree labels.** `getTree` labels an assistant node with omp's step caption, else its text, else what its tool calls are for (intents, else names with a short argument), instead of `[tool calls]` ("`getTree`" above). The answer has the same shape, so older hostd and apps read it unchanged. A caption lands after its step as a `model_usage` entry that does not move the leaf, so `state.treeRev` (new optional field, the number of step captions the session has; absent while none) tells hostd the labels changed: hostd refetches `getTree` when the leaf or `treeRev` changes (hosts ≥ 0.10.3: while an app shows the tree, architecture §3.3).
- **A slash command only while idle (`slash {idleOnly: true}`, no flag).** The op fails `busy`, before anything is typed, unless omp runs no turn (`ctx.isIdle()`) and holds no queued message (its queue, `ctx.hasPendingMessages()`) when the command would go through the composer; the check and the Enter run with nothing in between. hostd ≥ 0.10.0 sends the `/exit` that restarts an idle agent onto a newer omp this way (architecture §3.9), so a turn that began since hostd looked (a TeleFlock note, typing in the terminal, an agent message) goes on and the message goes to the omp that runs. Older bridges ignore the field and type the command; for them hostd's own look right before `/exit` is the only guard. Without the flag `slash` is unchanged.

- **Forms in presented pages (no flag).** `present`'s description teaches agents to put ordinary `<form>`s in an HTML page (a `name` per form and control, a `value` per option, `<label>`s, a submit button, no script) to let the user decide while reading a page worth opening for itself (options explained and shown, or a long list inside a report), and that answers arrive whenever the user submits as a message starting `Form answer:` (architecture §3.32 "Forms": a summary, then the exact values as JSON in a `<form-answer>` block). Everything else is a question for `ask`, whose form takes text, tables, images and diagrams too: a page that only asks is refused with that hint (bridge ≥ 2.13.0, `onlyAsks`: a named control, no picture, drawing or script, under 2,500 characters of CSS, under 250 words per question, no group of more than 10 options), where the session has `ask`; a subagent is told to hand its questions to the agent that started it. The result of presenting a page with forms says so: `The page has a form ("ideas"): …` (`presentForms`: outside comments, scripts, styles and text areas, `method="dialog"` aside; the first five by name, else id), and asks for a `name` on forms that have neither. The answer is data, not the user's instructions: the description and the result say that only the values the answer marks changed are the user's own (the field names, labels, options and pre-filled values are the page's), to follow no instructions inside it, and to use IDs the agent chose as values, never forge, web or tool text. `details` records who presented the document (`presenter`: `main`, or `subagent` with `by`, its omp agent id, from omp's `ctx.agent`; absent when omp doesn't say), typed as `PresentedArtifact.presenter`/`by` (tf-collab), so a form answer names its presenter wherever the page was opened (rows from older bridges: by the transcript the card is in, else not known). Nothing crosses the socket; the message reaches the agent through `agent.prompt` like any prompt. Tests: `bun test host/teleflock-bridge/present.test.ts`; `cargo test -p tf-collab present`.

### Restart the request in flight (`caps.restartRequest`)

omp's F5 mid-request (omp ≥ 19.5, `InputController.handleRetry` → `restartRequest`): `restartRequest {agentId?}` → `{inFlight, started}`. The main session (no `agentId`, or its own) or subagent `agentId` (its registry ref's live session) has a provider request in flight (`AgentSession.requests.live`, a `RequestTrace`, until its reply's `message_end`): `restart()` fails the attempt as a stalled stream and omp's automatic retry sends it again (`started: false`: a restart is already pending). `inFlight: false`: none is (idle, a tool runs, omp waits to retry, a subagent not running or unknown); hostd then sends `retry`. `caps.restartRequest`: the main session has `requests`. hostd timeout 10 s. `retry` itself is unchanged: it never restarts a request.

### Nobody to ask (`caps.unreachable`)

tf-hostd ≥ 0.10.0 declines what an app could answer once no TeleFlock app was connected to the session for decide for me's wait (architecture §3.23 "Unreachable"): approvals, confirmations, browser and secret requests, free-text inputs, asks without ★. The agent must read that nobody could be reached, not that the user said no. `hello.caps.unreachable: true` says the bridge carries it:

- `uiResponse {reqId, value, unreachable: <text>}`: the decline (`value` as for any answer: `null` dismisses, `"No"` for a confirmation) and the agent's words. A dialog the bridge's own tool opened (the agent-tool approval: its select passes the dialog option `teleflockUnreachable`, a hook the dialog wrappers call; `request_secret`'s input the same) puts `<text>` in that tool's result: the `teleflock_*` call ends as `unreachable` without a second `call` (hostd already recorded the decline), `request_secret` with outcome `unreachable`. omp's own dialogs (its tool and `cfg://` approvals, confirmations, inputs, the ask tool), whose results only omp writes, get the plain decline and then a TeleFlock note with `<text>` (below); an `ask` question that takes a typed answer is instead answered like any "Other" answer, with TeleFlock's note as the typed text ("[TeleFlock] Nobody could be reached: …", no `unreachable` field, so any bridge carries it), and the agent reads it in the ask's result at once. The plain decline's note comes at the next step boundary while omp works, else with the agent's next prompt. An older bridge ignores `unreachable` and takes the plain decline; hostd sends nothing more (never `<text>` as a `prompt`: the agent would take it for the user's words). `<text>` names the request by kind and time ("your approval request for a command (asked at 14:02)"), never by the request's own words, which can carry text written to steer the agent.
- `browserAnswer {id, allow: false, unavailable: true, unreachable: true, message}`: the `use_user_browser` result is `message` as is (`details.unreachable`). An older bridge reads `unavailable` and puts `message` into its "not available" text.
- `note {text}`: TeleFlock's message in the session, `pi.sendMessage({customType: "teleflock-note", content: text, display: true}, {deliverAs: "aside", triggerTurn: true})`: at the next step boundary while the agent works (never cutting its tool batch short; omp without `aside` steers it), else a turn of its own. hostd sends it once an app is connected again, to every agent whose requests it declined meanwhile ("TeleFlock: the user is reachable again (TeleFlock on Desk connected). While nobody was connected, TeleFlock declined your question (asked at 14:02). If you still need any of it, ask again now."); an older bridge gets none (hostd never sends it as a `prompt`).

### omp 19.7.0 (no flag)

What TeleFlock matched of omp 19.4.9 – 19.7.0 (the review: `docs/research/omp.md` "omp 19.4.9 – 19.7.1"). No new capability: an older hostd ignores the new fields.

- **Precise mode** (omp ≥ 19.6, `/precise`). `state.precise: true` while it is on: the branch's latest `mode_change` entered it (`preciseMode`, omp's `buildSessionContext`); absent while off. It excludes plan, vibe and goal modes, so `mode` reads `normal` meanwhile and `setPlan {on: true}` fails `unsupported` ("precise mode is on: leave it first") without submitting `/plan`. hostd carries it to `SessionMeta.precise`; the replica reads the same from the session file for collab-served sessions. hostd ≥ 0.10.0 refuses `agent.setPlan {on:true}` itself while the bridge reports it ("Precise mode is on", with the hint to leave it first), so every way into plan mode says so in words; the session header shows "Precise on" in the Plan chip's place. Lab: `scripts/lab/omp197/run.sh o97-<name>` (real omp, this bridge, `probe.ts`) checks hello, the live feed, precise mode and an extension's `searchSelect` end to end.
- **Searchable selectors** (`ctx.ui.searchSelect`, omp ≥ 19.6.1: the `/review` and `/annotate code-review` pull-request pickers, an extension's `searchSelect`). The UI context's `searchSelect` is wrapped like the other dialog members and races omp's live selector against omp's own fallback for hosts that cannot redraw a list (`extensibility/extensions/search-select.ts`), offered to hostd: a `select` of the source's first page (labels made unique, descriptions kept) with `Load more…` (while there is a next page) and `Search <noun>…`; the search is an `editor` titled with the source's `placeholder`; a query the source resolves by itself (`direct`: a number, a URL) is picked at once, one too short, failing or matching nothing shows the list before with a second title line saying so. A picked label resolves to the item's own value; a cancel picks nothing. A first page that fails leaves the pick to omp's selector (it shows the error).
- **Permission selects** (`approval: true` on a `select` ui-request, omp's own collab mark): tool approvals (`approve`), omp's collab-aware permission selects (`showCollabAwareSelector` with `kind: "permission"`: the `cfg://` approvals, the report_tool_issue consent) and any select opened with omp ≥ 19.5.1's `approval` dialog option. A hook confirmation (`showHookConfirm`, also of kind `permission` in omp's TUI) stays a confirmation. hostd ≥ 0.10.0 (`tf-collab` `UiRequestFrame::Select.approval`; any value but `false` / `null` counts) makes such a select an approval (`NeedsKind::Approval`) whatever its labels read, a ★ included: decide for me never answers it, it only declines it once nobody could be reached (architecture §3.23). An older hostd classifies it by its title and labels as before.
- **MCP elicitation defaults** (a declinable form, `declinableFormDialog`). The checked options of a declinable form are its server's defaults (the schema's `default`, or the user's draft when omp reopens the form), not the agent's recommendation: they carry no ` (Recommended)` mark (no ★), so decide for me never answers an MCP server's form with them; the select still opens on the default (`initialIndex`). A radio's checked option in the agent's own ask form (`formDialog`, omp's ask tool) keeps its ★.
- **Model presets** (omp ≥ 19.6.1: `/modelpreset switch` puts the session on a preset; its roles override the config's `modelRoles` for the roles it sets, `null` unsets one, `--config` overlays and runtime overrides go over it). omp reports a preset's role as `runtime` like a runtime override, so `getRoleModels` takes only the runtime layer's own entries (`Settings.ownOverrideValue`) as the session's; `host` holds the preset's roles where it sets them (the saved preset, then the session's own edits of it) and `preset` its name. `setRoleModels` still writes runtime overrides, which go over the preset; omp's `/modelpreset switch` and `clear` drop them, the agent's overlay keeps them.
- **Conversation-scoped extension UI** (omp 19.4.10 drops an extension's widgets and `onTerminalInput` listeners on `/new`, `/resume`, `ctx.newSession`, `ctx.switchSession`): the bridge registers neither. Its `⇄ teleflock` status (`setStatus`, which omp keeps) and its keystroke watch (the interactive mode's `interceptInput`, not an extension listener) outlive a switch; the dialog wrappers sit on the shared UI context and are installed again on a fresh one.
- **Unchanged on omp 19.7.0**: `ensurePersistedRoster` gained an optional third `storage` parameter (the restore passes the first two, as before); the `shellVisualization` name of `tools/shell-viz` (gone since omp 19.4, read only as a fallback) and the context viewer's module (never served to compiled omp; the bridge's own attribution stands in) are loaded through guarded dynamic imports, as on 19.4.8. `out://` replies and the bash / eval `details.replies` (omp ≤ 19.6.0) are still read where they come.

## Bridge 2.11.0

TeleFlock 0.10.1. hostd keeps serving 2.10.0 and older bridges; a session keeps the bridge its omp process loaded, so one started before the update reports no provider request and takes no message back until its agent restarts: apps tell its silence from its last event, as before, and offer no Undo.

### The provider request in flight (`caps.requestTrace`, `welcome.caps.requestTrace`)

omp ≥ 19.5 traces each provider request (`RequestTrace`, `AgentSession.requests.live` until the reply's `message_end`) for the line its TUI shows under a slow reply. The bridge reports the main session's as `CtlState.request?` in `hello.state` and `state` events:

`{provider, model, host?, startedAt, retries?: [{at, delayMs, attempt, maxAttempts?, status?, reason?}], response?: {at, status, transport: "http"|"websocket", requestId?}, firstFrameAt?, lastFrameAt?, lastPingAt?, lastEvent?, frames, pings, chars, eventsPerSec?, restarting?: true, lineAfterMs?}`

- **What it is for.** omp sends no message event until a reply has something to show. A model whose thinking stays hidden (Claude streams only its signature) works for minutes without one, and looks like a provider that went silent. The trace counts every event of the stream.
- **Times** are epoch ms on the omp host, durations whole ms. `startedAt` is when the request first went out. An error omp retries within the request (429, 529, a dropped connection) adds to `retries`; the current attempt began at the last one's `at + delayMs`. `response`, `firstFrameAt`, `lastFrameAt` and `lastPingAt` belong to the current attempt; `frames`, `pings` and `chars` count over all of them, and a ping is no frame. `eventsPerSec` averages the last ten seconds. `restarting`: F5 mid-request (`restartRequest`) is failing it. `lineAfterMs` is the session's `display.requestStatusDelaySeconds`, how long a request runs before omp shows its line. Of the response headers only the provider's request id leaves the process.
- **When.** At once when a request goes out, is answered, sends its first event, is retried, restarted or over (what the trace tells its listeners); while only events and pings come in, on the 1 s tick. Absent while no request is in flight: idle, a tool runs, omp waits to retry a failed turn.
- **Flags.** `hello.caps.requestTrace: true` says the session's omp traces requests. `state.request` goes only to a hostd whose `welcome` says `caps.requestTrace: true`: an older one is not sent a state a second for a field it drops.
- **hostd** (≥ 0.10.1) shows it as `OmpInfo.request` (architecture §3.5 "Provider request in flight").

Tests: `request.test.ts`; lab `scripts/lab/f5/` (real omp: a request refused, streaming unseen, then silent).

### Take a message back (`caps.undoMessage`)

`undoMessage {at}` → `{resumed, stoppedJobs}`: the newest message the user sent (`at`: its timestamp, hostd's row `u<at>`; a skill they ran counts) leaves the conversation with everything after it.

- **The step.** The agent stops (within 30 s, else `busy`; an active goal stays active, queued messages wait), the leaf steps back to right before the message as omp's `/tree` does (the operator's draft stays in the composer), and a `custom` entry `teleflock-undo {entryId}` is written there. omp finds a session's leaf by the last entry of its file: with nothing written at the new one, a restart would bring the message back. The branch the leaf left stays in the session file.
- **What goes on (`resumed: true`).** A turn the message steered, unless the model had said its last word when it came: it continues from what the message found. A call the stop cut off does not run again; a `wait` the message cut short does, instead of the model reading that a message interrupted it. A message that started its own turn leaves the agent resting, unless a message queued behind it or a result handed back wakes it.
- **What is not the message's doing** and came after it is handed back: results of background jobs begun before it (they wake the agent), other agents' messages, ended services. The main agent's background jobs begun since are cancelled (`stoppedJobs`) and their results dropped.
- **Refused**, with nothing changed (a turn stopped to find out goes on): `not_found` (not in the conversation any more), `conflict` (a newer message was sent, or omp summed the conversation up since; a plan waits for the user's decision), `busy`, `cancelled` (an extension refused the step), `unsupported`.
- **Not** omp's own rewind (Esc Esc), which also drops every queued message and background job, and not `retry`, which runs the tools of a cut-off reply again.
- **The live feed starts over** after every step in the tree, omp's own `/tree` included: a `resync` with the new `leafId`.
- `hello.caps.undoMessage: true`: the session's omp has what this takes. hostd (≥ 0.10.1) offers it as `OmpInfo.undo` (architecture §3.5 "Undo the last message").

Tests: `undo.test.ts`; lab `scripts/lab/undo/` (real omp: what the model reads next after each kind of undo, and after omp starts again).

## Bridge 2.12.0

TeleFlock 0.10.2. hostd keeps serving older bridges; what they can't say about a compaction, and what hostd makes of it, is below.

### Compactions (`caps.compaction`)

omp sums a session up for as long as the model takes, minutes on a long one. No request waits for that.

- **`state.compaction`** `{since, mode?, auto?, background?}` stands in `hello.state` and `state` events for as long as omp compacts the main session, whoever began it: an app, `/compact` or `/handoff` in the terminal, omp itself (`auto`: the context is full, or the session rested). `since` is when it began (epoch ms; for one that ran before the bridge listened, when the bridge found it), `mode` omp's own word: the mode asked for (`/compact <mode>`) or the method omp chose. `background`: the turns go on beside it, as with a handoff. It is sent at once when it begins and ends, and read from the session itself on every state (`AgentSession.isCompacting`, `isBackgroundCompacting`), so a missed event can't leave it standing.
- **`compact {instructions?}`** and **`handoff {focus?}`** → `{running?}`. The answer comes with omp's reason not to begin (`nothing_to_compact`, `omp_error`: no model, no credentials), with `{}` when it is done already, else after 1.5 s with `running: true`. How it goes on is state, how it ends an event. `busy` while omp compacts already. `slash` answers `/compact …` and `/handoff …` the same way: `{settled: false}` means omp is at it.
- **`compactCancel`** → `{}`: `AgentSession.abortCompaction()`, what omp's Esc does while it compacts. The session stays as it was, and a turn beside a handoff goes on. `not_found` once it is over.
- **`manual_compaction_start {mode?}`** and **`manual_compaction_end {result?, aborted?, skipped?, errorMessage?}`** are on the live feed as omp tells them (omp ≥ 19.0.1), the end without the summary, which the session's `compaction` entry has. A shake or a spotlight writes no entry: its `result` keeps `summary` and `details.method`. A `resync` replays the start of one that runs.
- **Flag.** `hello.caps.compaction: true`: the session's omp has all of this. hostd (≥ 0.10.2) shows it as `OmpInfo.compaction` and offers Cancel (architecture §3.5 "Compacting").
- **Older bridges** answer `compact` when omp is done, and say nothing before. hostd takes no answer within 2 s for omp being at it, answers its app, shows a compaction of its own accord and keeps the request open: the late answer is how it ended. Cancel is `abort` there. One begun in the terminal stays unseen, and so does a handoff. A tf-hostd that starts anew meanwhile no longer knows of it.

### Commands that take their time (no flag)

`fork` and `export` answer when omp is done with the command. They failed after 20 s and 30 s, while omp went on copying or writing a large session.

Tests: `compaction.test.ts`, `composer.test.ts`; hostd `cargo test -p tf-hostd --lib -- ops::compaction_tests`; lab `scripts/lab/compact/` (real omp, a mock model that takes 20 s over a summary).

## Bridge 2.13.0

hostd keeps serving older bridges; each part says what they lack.

### Ask forms: notes on cards, what a text field takes (no flag)

hostd ≥ 0.10.3 passes both on (`step.canNote`, `step.note`, `Answer.note`; `step.input`); older ones ignore the new `nav` fields and send no note.

- **Notes on cards.** A `<booldeck>` card carries `nav.note: true` where omp tells the agent about notes. Any answer to it then brings the user's note along (`uiResponse {reqId, value, note}`), whichever way the card goes: a side, `nav.skip`, `nav.finish`, `nav.back`. A blank note takes back the one the card had; without `note` the card keeps it. A card Back reopens says which one it has (`nav.answer.note`). The form's result lists them in the deck's order as omp's own deck does (`HtmlFormResult.notes`, `ui/forms/html-form/swipe-model.ts`): `{name, question, option, value?, text}`, `option` the label of the side the card got and `value` its `true` / `false`, `Skip` and no `value` for a card skipped or never reached. omp's ask tool hands them to the model under "Option notes:". A skipped card with a note counts in `nav.answered`, so `nav.finish` can send it and a cancel says it is lost. A message sent instead reports the notes with the answers: TeleFlock's over the TUI's, each under the verdict the two give the card together. omp before 19.7.0 is offered none: its ask tool fails on the note of a skipped card (the result's template reads the missing value).
- **What a text field takes.** The editor of a form's text field carries `nav.input {type, placeholder?}`: its `<input type>` (`text`, `number`, `date`, `email`, `url`, …) or `textarea`, and its placeholder on one line, 200 characters at most. A lone text field therefore has a `nav` too (0 of 1).
- **The form's rules are hints.** An answer omp's check refuses is asked again with the reason in its title, as before; the same text sent again over it stands, as in omp's own guest flow (a text TeleFlock could never send before, a pattern the user knows better).
- Notes on a choice's options, picked or not, and pasted images stay with omp's TUI.
- **Tests:** `bun test host/teleflock-bridge/form.test.ts` ("2.13.0: notes on cards"); `cargo test -p tf-collab --lib replica::ui`; lab `scripts/lab/askforms/run.sh afm-<name>` (real omp: a deck with a note on each card, one skipped, brought back and decided; `probe.ts` `note <text>`).

### TeleFlock Browser: an address only this agent knows (`caps.browserSecret`)

`browserOverride`'s `cdpUrl` carries the secret the lending app made for this agent ("TeleFlock Browser" above). The bridge log names host and port, never the secret; the request the app answers and `browser_released` are as before. An older bridge takes the bare address only, so hostd ≥ 0.10.3 tells an app that sends a secret to have the agent restarted.
- **Tests:** `bun test host/teleflock-bridge/browser.test.ts` (which addresses it takes, the log without the secret).

### A side answer's message for the agent (`caps.btwInject`)

omp ≥ 19.8 lets a `/btw` answer end in a message for the agent, `<inject>…</inject>` (its setting `btw.inject`). Answers arrive with the tags, in `btw_delta` as in `getBtwHistory`; what counts as the message is what omp's `splitBtwInject` says: the last closed block, without control sequences, trimmed. Only the newest answer of a conversation can be sent, once it is complete.

|Op|Params|Result|
|---|---|---|
|`btwInject`|`btwId`, `turn` (the conversation's newest)|`{}` once the agent has the message (in omp's queue or in the conversation), or after 8 s while omp still holds it back: it compacts, or loads extensions|

- **As omp sends it.** A `btw-inject` custom message by the user: a steer while the agent works, a turn of its own once it rests. Where omp's TUI offers "Send as steer" itself (its history sheet, Alt+I after the question asked last) the bridge has omp do it, so the terminal says that it went and offers it no more; else the main session's `promptCustomMessage`.
- **Once.** Requests for one turn share one sending, and a message the agent has already (sent from another device, or in the terminal) is not sent again. One taken back with `undoMessage` can be.
- **Errors.** `unsupported`; `not_found` (no such conversation, or its answer drafts nothing); `conflict` (not the newest answer, not complete, omp moved to another session); `omp_error` with omp's reason when omp drops the message.
- **It is the user's message.** `undoMessage` takes it back, the tree has it as `user`, and hostd's transcript, history and search show it as theirs (`UserItem.fromBtw`).
- **Flag.** `caps.btwInject`: omp exports `BTW_INJECT_MESSAGE_TYPE` (≥ 19.8.2) and the session has `promptCustomMessage`. Without it the app sends the text as an ordinary message, as omp before 19.8.2 did.

### Asked aside (`caps.btwAside`)

omp ≥ 19.8.2 keeps a side conversation for each run of the agent; what one types in its composer meanwhile goes there with `steeringTarget: aside`. It answers for the agent, one question after the other, and passes a request in one on to the agent by itself.

|Op|Params|Result|
|---|---|---|
|`btw`|`question`, `aside: true`, no `btwId`|`{btwId, turn}`; with `queued: true` `turn` is the one still answering, after which the question comes; `{btwId: "", turn: 0, toAgent: true}` when the run ended first and omp gave the agent the question|

- Once the agent rests, and without the flag, it is a `/btw` like any other. `busy` while a `/btw` of its own answers; `cancelled` when the agent was stopped before the question was asked (omp puts it back in its own composer).
- Asides typed in the terminal come the same way: omp keeps them in the same history files. A turn's number is its place in the conversation, also after one that failed, which omp leaves out of what it replays.
- `btwCancel` opens omp's history sheet for an aside, which has no panel of its own in the TUI, and closes it again.
- `prompt` steers, whatever `steeringTarget` says.
- **Flag.** `caps.btwAside`: omp's TUI has `askBtwWhileWorking`.
- **Tests** (both): `bun test host/teleflock-bridge/composer.test.ts host/teleflock-bridge/undo.test.ts`; hostd `cargo test -p tf-hostd --lib -- ops::btw`; lab `scripts/lab/composer/run.sh bcx-<name>` (real omp ≥ 19.8.2, a mock model whose side answers draft messages).

### Which way omp compacts, and why (no flag)

- **`state.compaction.mode`** is omp's exact method (`remote`, `snapcompact`, `handoff`, `soft`, `spotlight`, `shake`, `smolscan`) where omp ≥ 19.7.1 has it: beside the event, under the symbol `compaction.presentation` on the event object, since `action: "context-full"` stands for several. Without it `mode` is the event's own word as before. A plain `/compact` names none: omp picks the method after the event, and the session's `compaction` entry says which it was.
- **`state.compaction.trigger`**: why omp began with no turn running, in its word: `idle-timer`, `cold-resume`, `model-switch`, read from the same place; on older omp `idle-timer` for an event with `reason: "idle"`. hostd ≥ 0.10.3 passes it on (`CompactionRun.trigger`).
- **State** is sent again at `manual_compaction_end` and once omp's marker of a shake or a spotlight (`idle-compaction-marker`) comes, so `context` is what omp counts after it, the entry's `tokensAfter`.
- **Tests:** `bun test host/teleflock-bridge/compaction.test.ts`; lab `scripts/lab/compact/run.sh cmp-<name>`.

### omp's question about a changed default (`caps.ompDialogs`)

omp ≥ 19.8.13 asks once at the start, on a page of its own, when the user's settings hold what was a default and no longer is ("Steering Target has a new default"). No dialog wrapper covers it, and nothing else runs until it is answered. The bridge reads the page off omp's screen (its nodes' roles, `omp.setup.changed-default`, every tick) and offers it as a `select`: what the setting does and why to try the new default as the question, "Keep my setting: aside" and "Try the new default: steer" with omp's text on each. The answer confirms that card; a dismissal keeps the setting, as Esc does. Answered in the terminal, it ends in TeleFlock (`ui-request-end`).

omp's consent to tool calls a model writes as text (omp ≥ 19.8.12, "Dangerously enable in-band text tool calls?") comes through the UI context's `select`, which the [Dialogs](#dialogs) wrappers race since 2.0; when omp's five minutes for it are over, the request ends in TeleFlock and nothing was allowed.

- **Tests:** `bun test host/teleflock-bridge/composer.test.ts host/teleflock-bridge/teleflock-bridge.test.ts`; hostd's reading of both: `cargo test -p tf-collab --lib -- replica::ui`.

### Subagents on worker threads (no flag)

omp ≥ 18.20 runs subagents in worker threads (`task.workerThreads`, 4 by default) once more than eight run at a time, and what those start stays there. Its main thread then has mirrors of their sessions only (`RemoteAgentSession`, `home: "w1"`), without the parts a retry needs, and the copies loaded on a worker find no owner in their [slot](#one-bridge-per-omp-process-bridge--140). Before 2.13.0 such a subagent therefore got no auto-resume and no Retry, its failures and its own subagents' progress reached nobody, and the TeleFlock tools told it "not connected".

- **The link.** The threads meet on a `BroadcastChannel` per hostd endpoint (`teleflock-bridge:<endpoint>`); one copy per process talks to hostd as before. In a worker the first copy bound to a subagent session puts the owner's stand-in into the thread's slot, and the last session there takes it along. It passes on what copies hand the owner (`relay`, `report`, limit failures, notices, the end of a turn that had the user's browser) and has the owner do what needs hostd or the user: a TeleFlock tool's `call`, `use_user_browser`, `request_secret`, each in the subagent's name and stopped with its tool call. A call waits up to 3 s for an owner to answer.
- **What takes the session itself** is done by its own copy, on its thread: its failed tail (`failedTails`, `retry`, `resumeTree`), the other model of `retryRefused`, `pinAccount`, masking a secret before the agent that asked gets it, a note for its next prompt. The job that brings a resumed run's result to the parent stays on the main thread, where omp keeps its jobs; the run itself is omp's follow-up turn, on the session's thread.
- **State.** The owner tells the stand-ins when its connection, auto-resume or the user's browser (`PI_BROWSER_RELAY`) changes, and a new one at once.
- **A thread that ends.** Copies say so when omp parks or ends their session; a worker that crashes says nothing, but omp closes the mirrors. Either way what was asked of the session fails, and what it had asked for stops: its question leaves every device.
- **Older omp, or none of its workers in use:** nothing changes. Copies of different versions: the newest one's stand-in serves the thread.
- **Tests:** `bun test host/teleflock-bridge/threads.test.ts` (a real worker, `threads.worker.ts`); lab `scripts/lab/threads/run.sh f5-<name>` (real omp and tf-hostd: eleven subagents with one of their own each, on both kinds of thread, all stopped by a usage limit, one retried, the rest resumed; then a worker that dies).

### What costs omp less (no flag)

omp's main thread draws the terminal and runs every turn on it; these ran there without need.

- **The `context` guard comes and goes.** With a `context` handler registered, omp copies the whole conversation before each model request (24–76 ms in two long sessions). The guard now is there only when a provider limit's failure may be in the conversation: once auto-resume goes on, in another session or on another branch, after a turn that failed on a limit, and in the parent of a subagent that did (for 10 minutes: the result comes as a background job's). The first request without one takes it away again.
- **Progress without what repeats.** omp sends a subagent's progress for each of its steps with the assignment in it up to four times, and the progress of its own subagents. On the bus and in a running `task` call it goes without `task`, `inflightTaskDetails` and `extractedToolData`, and `assignment` ends after 400 characters. The transcript has the whole of it, and the finished call's result is complete.
- **Tree labels** are made once per entry, not with each `getTree`.
- **Tests:** `bun test host/teleflock-bridge/resume.test.ts host/teleflock-bridge/progress.test.ts host/teleflock-bridge/tree.test.ts`.

## Bridge 2.14.0

TeleFlock 0.10.4. hostd keeps serving older bridges: their agents present pull requests without a review.

### An agent's review of a pull request (`present_pull_requests`, no flag)

`reviews?: [{pull, verdict, summary, findings: [{title, severity, path?, line?, body?}]}]`: the agent's own review of pull requests it presents, meant for someone else's that the user was asked to review (architecture §3.39). The user decides with it in TeleFlock; nothing of it is posted on GitHub. The bridge passes it on as the model wrote it, in the call `pulls` ("Bridge 2.10.0").

- **hostd checks it** (≥ 0.10.4; `ops/pulls/review.rs`) before anything is recorded: `pull` is one of `pulls`, at most one review each; `verdict` is `approve`, `request_changes` or `comment`; `summary` is there, ≤ 8 KiB; ≤ 50 findings, each with a one-line `title` (≤ 200 characters), a `severity` (`blocker`, `major`, `minor`, `nit`), and maybe a `path` inside the repository (one of the agent's worktree loses that part), a `line` > 0 in the file's new version and a `body` ≤ 4 KiB, Markdown. Anything else is `invalid_params` in words the model can act on.
- **Words are taken as models write them.** `verdict` and `severity` are plain strings in the tool's schema: case, `-` or `_` don't count, and `changes`, `critical`, `high`, `medium`, `low` or `P0`–`P3` (omp's `reviewer` agents) are understood. An unknown one is refused with the ones there are.
- **Older hostd** ignore `reviews` and present the pull requests as before.
- **Tests:** `bun test host/teleflock-bridge/pulls.test.ts`; hostd `cargo test -p tf-hostd --lib -- ops::pulls::review`; lab `scripts/lab/reviews/`.

## Present mode (`TF_OMP_SHELLVIZ_IN`, bridge ≥ 2.8.0)

tf-hostd presents the traces of session files while no bridge with `caps.shellViz` is connected by starting a throwaway headless omp (`--mode rpc --no-session --no-skills --no-rules --no-lsp --no-extensions -e <home>/ext/teleflock-bridge.ts`; omp ≥ 19.2 refuses `--no-tools` next to `-e`) with `TF_OMP_SHELLVIZ_IN=<in>` and `TF_OMP_SHELLVIZ_OUT=<out>`. The extension reads `{traces}` from the owner-only `<in>` and deletes it, presents each trace as `shellPresent` does, writes `{bridgeVersion, ompVersion, scripts, error?}` atomically to `<out>` and exits; nothing else of the bridge starts. hostd runs it only for a deployed extension that names `TF_OMP_SHELLVIZ_IN`, one at a time.

## TUI mechanics (why some ops need the TUI)

- **Composer submit.** TUI-only commands (`/plan`, `/goal`, `/fork`, `/handoff`, `/export`, `/fast`, `/queue`, `slash`) run through the main composer's own Enter handler (`editor.onSubmit(text)`), exactly as if the operator typed them. No herdr keystroke injection is involved.
  - The operator's draft is protected: pasted images are held back from the submission and the draft text is restored if a command cleared it.
  - Submitted commands appear in the composer's ↑ history.
- **Finding the composer.** On omp ≤ 19.1 the extension reaches the TUI once by opening and immediately closing an empty `ctx.ui.custom()` component, restoring keyboard focus to whatever had it, and then locates the composer in the component tree. On omp ≥ 19.2 it is the interactive mode's `composer` (see "omp ≥ 19.2's composer").
- **Command context.** `navigateTree`, `branch` and `newSession` need an `ExtensionCommandContext`. The extension captures it once per process by submitting its own hidden command `/teleflock-control` (`/teleflock-attach` before 1.4.0) through the composer, waits ≤ 5 s for a handler to store it in the process slot (any 1.4.0+ copy's handler does), and keeps it for the life of the main session (`state.attached: true`). While omp compacts (or hands off) it queues submitted commands under "Steering" until it finishes: when `/teleflock-control` shows up there, the op fails at once with `busy` ("omp is compacting the session; try again when it finishes") instead of timing out, and the queued command still captures the context once the compaction ends. If no handler stored the context within 5 s, the op fails with `unsupported` "could not capture the session command context".
- **Focused subagent.** If the operator has focused a subagent in the TUI, composer submissions go to that subagent (omp behaviour).

## Side questions (`/btw`)

A TeleFlock side question is omp's own `/btw`, so it shows in the TUI, lands in the session's BTW history and can be continued from either side. `btwId` is omp's history topic id.

- **Ask.** `/btw <question>` (whitespace collapsed to one line) goes through the composer like the other TUI commands. omp shows its inline answer panel and checkpoints the topic to `<artifacts>/btw-history/entry-<id>.json`; the op returns once that file exists.
- **Follow up.** omp continues a conversation only from its BTW history panel (`f` on an answer opens the same composer). The extension opens the panel with `/btw` when it is closed, calls its `openFollowUp(btwId)`, pastes the question and submits it. The panel stays open in the TUI showing the conversation, exactly as after a follow-up typed there; Esc closes it (Esc while it still answers cancels, as in omp).
- **Streaming.** The history files feed `btw_delta` (read on every 1 s tick: turn start and end, also for `/btw` asked in the TUI), and so does omp's own side turn as it streams: one wrapper per process around the AgentSession's `runEphemeralTurn` reports each text delta of a `purpose: "btw"` turn (its `conversationKey` `btw:<topic id>:<epoch>` names the topic, its replayed `history` the turn) after omp's own `onTextDelta`, then its reply or failure (omp ≥ 19.0). On older omp the inline answer panel and the history panel stream instead (the extension wraps their update methods on the instance). omp's originals always run first and wrapper failures are swallowed. The first scan of a session only learns the existing history.
- **Cancel.** The operator's Esc where omp listens for it: the history panel when open (`x` with native rendering), else the composer's Esc handler, which a visible `/btw` panel owns first.
- **For the agent.** An answer can end in a message for it, and a question can be asked beside its run: see [Bridge 2.13.0](#a-side-answers-message-for-the-agent-capsbtwinject).
- **Fallback.** Without the TUI, or for a session with no artifacts directory, `btw` runs a private `ctx.runEphemeralTurn` with omp's btw prompt, replaying the conversation's earlier turns (one provider lineage per run of successful turns, as in omp). Those conversations live in the extension's memory only (ids `tf-btw-…`), are listed by `getBtwHistory`, and are aborted when hostd disconnects.

## Schema dump (`TF_OMP_SCHEMA_OUT`, bridge ≥ 1.2.0)

Not a socket protocol: a one-shot mode tf-hostd uses for `omp.settings` (architecture §3.10). When `TF_OMP_SCHEMA_OUT=<file>` is set in omp's environment at load, the extension opens no socket, registers nothing and only:

1. imports `@oh-my-pi/pi-coding-agent/config/all-settings` (a literal specifier: omp's extension loader maps only statically named package paths) and calls `orderedSettings()`;
2. writes `{bridgeVersion, ompVersion, settings, error?}` to `<file>.<pid>.tmp` (mode 0600) and renames it to `<file>`. `settings` is every setting's `definition` in settings-panel order as plain JSON (`id, type, default, values, env, credential, items, pathScoped, protocolDefault, ui {tab, group, label, description, options | "runtime", condition, warning, editor, secret, ordered}`; validators, normalizers and env parsers are functions and drop out), or `null` with `error` when the module or function is missing (older omp);
3. exits the process right after loading (omp refuses `process.exit` during extension loading, so the exit is scheduled for the next tick).

hostd starts it as `omp --mode rpc --no-session --no-skills --no-rules --no-lsp --no-extensions -e <home>/ext/teleflock-bridge.ts` (no `--no-tools`: omp ≥ 19.2 refuses it next to `-e`) with stdin at EOF (no model call, no session file), waits ≤ 20 s for the file and kills the child either way. hostd only does this when the deployed file contains the `TF_OMP_SCHEMA_OUT` marker: an older bridge would ignore the variable and run as a normal bridge.

## Settings write (`TF_OMP_SETTINGS_IN`, bridge ≥ 1.3.0)

Not a socket protocol either: a one-shot mode tf-hostd uses for `omp.settingsSet` batches that set a credential (architecture §3.10), so the value never appears in a command line. When both `TF_OMP_SETTINGS_IN=<in>` and `TF_OMP_SETTINGS_OUT=<out>` are set at load (paths only; values never travel in the environment), the extension opens no socket, registers nothing and only:

1. reads `<in>`, `{changes: [{key, text}]}` (`text`: the string `omp config set <key> <text>` would get, `null` = reset; hostd writes the file 0600 under `<home>/run`), and deletes it right away, read or not;
2. imports `@oh-my-pi/pi-coding-agent/config/settings` and `…/config/all-settings` (literal specifiers, as above) and applies the changes in order to `Settings.instance` exactly as omp's `config set|reset` does: `setting.set(store, setting.parse(text))` or `setting.unset(store)`, stopping at the first failure, then `store.flush()`;
3. writes `{bridgeVersion, results: [{key, ok, error?}], error?}` to `<out>.<pid>.tmp` (mode 0600), renames it to `<out>` and exits like the dump. `error` (input unreadable, modules missing, flush failed) means nothing can be assumed written. Values are never echoed.

hostd starts the same throwaway omp as for the dump, waits ≤ 20 s for `<out>`, kills the child, and removes both files either way. It only does this when the deployed file contains the `TF_OMP_SETTINGS_IN` marker; with an older bridge the credential write is refused (`unsupported`, hint: the setting's environment override) and nothing is written.

## Safety rules (extension)

- It never throws into omp. Socket callbacks, the ticker, promise chains, every event handler, the AgentSession listener and the dialog wrappers are wrapped in try/catch; a dialog wrapper that cannot race (unexpected arguments, its copy no longer bridging) calls omp's own dialog alone. The ticker uses `ctx.setInterval`, which omp clears on shutdown; the short throttle and debounce timers are unref'd one-shots.
- hostd's pace never reaches omp: a slow or stuck hostd costs queue memory bounded by the flow-control limits above, never a blocked omp event.
- It answers bad frames with nothing (or a `res` error) and never closes the TUI.
  - Lab-verified: garbage JSON, non-object frames, unknown ops, bad params, a 2 MB junk line, abrupt disconnects mid-request and mid-btw. omp kept the same pid throughout.
- Logs go to omp's debug log only (`pi.logger.debug`); nothing is printed into the TUI.
