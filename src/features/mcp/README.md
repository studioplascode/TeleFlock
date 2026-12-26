# MCP servers (`#/mcp[/:hostId]`, owner: McpServers)

omp's MCP servers on one host (architecture §3.15): the ones in omp's own config files (user
`~/.omp/agent/mcp.json`, project `<folder>/.omp/mcp.json`), editable here, and the ones omp imports
from other tools (Claude Code, Cursor, …), read-only but switchable for omp. Status and tools come
from omp itself: tf-hostd connects every server the way a session would. Entry points: the omp area
strip (`OmpAreaNav`), host card, palette, More, Settings (UxPolish).

| File | Role |
|---|---|
| `McpView.tsx` | Page: host picker (route host → last shown, `tf.mcp` → first online → first), project selector (All projects / a workspace folder), states (no hosts, offline, older tf-hostd, load error, skeleton, empty, list), check line, banners (`check.error`, `fileErrors`), groups "omp" / "From other tools", live-session footer with "Reload them now", row tests, revealing a row (scroll, expand, highlight) |
| `ServerRow.tsx` | One server (memoized): transport glyph, name, scope / source tag, summary, status chip, inline Sign in (only when it asks for one), switch, ⋯ menu (Edit/View, Test, Sign in/out, Remove); expands to error, tools, definition, server info, file, checked age, Test outcome |
| `ServerEditor.tsx` | Add / edit sheet (`ResponsiveDialog`): chooser (Popular / Custom), form, Test, Save (closes on the saved server's row), read-only view of imported servers |
| `editorDraft.ts` | What is typed into it until it is saved (`editorDraft.test.ts`): whole while the app runs; on disk without env and header values, secret inputs, the OAuth client secret, and a command line, URL or input that looks as if it held one. After a restart the form says what it left out |
| `EditorForm.tsx` | Name, scope, Command / URL (a command line pasted or typed into Command splits into the program and its arguments: a paste that replaces the whole field replaces the arguments, otherwise its words go first; typed text splits once the field is left), arguments line, working folder, env / header rows (secret toggle, "Unchanged" stored secrets, "Add bearer token"), Advanced (timeout, legacy SSE, OAuth app); template inputs; the "same server" note under the URL / arguments |
| `Chooser.tsx` | Recommended grid (`templates.ts`); cards of servers the host already has carry "✓ Added · Open" |
| `Browse.tsx` | Browse section (the page's "Servers · Browse" switch, `tf.mcp` section): search as you type, sort, filter chips with counts (remote, runs on the host, no key, verified domain, works on this host), the recommended servers (filtered by the query), the MCP Registry's servers from the host's copy (`mcp.catalog`) as cards (publisher as the registry verified it, ways, key, Deprecated, Recommended, "✓ Added · Open" / Set up / Manual setup), "Show more", the copy's state (copying, updated, couldn't update, Update now), servers left out for omp's own tools; a server's details sheet (publisher note, links, every way with the host's runner, what it asks for, what runs) |
| `registry.ts` | Registry entry → template (`model.test`-style tests in `registry.test.ts`): ways (remote, npm → `npx -y pkg@v`, PyPI → `uvx pkg@v`, OCI → `docker run -i --rm … image` with env passed by name, NuGet → `dnx pkg@v --yes`; manual otherwise, with why), the preferred way, inputs (env, headers, `{variables}`, arguments, switches, choices, repeated paths), "already added" / "recommended" marks, names and letter marks |
| `RegistryParts.tsx` | Publisher line and note, way / key chips, `WhatRuns` (the exact command, secrets masked, and the warning that it runs with the user's rights; or the URL) |
| `useCatalog.ts` | `mcp.catalog` per host: debounced query, filters, sort, pages, asking again while the host copies or updates the registry |
| `SignIn.tsx` | OAuth sign-in through the shared `useRemoteAuth` / `RemoteAuthPanel` (`@/features/auth`), in a sheet |
| `parts.tsx` | Status chip, transport glyph, banners, "same server" note, outdated-host state, tool list (folds after 8, filter past 12), definition summary, test outcome (full, or its verdict line under a row), error text with the start hint under it (`ErrorText`), letter marks |
| `useMcp.ts` | `mcp.list` per host + folder with the `waitMs` long-poll while a check runs (stops on unmount / host or folder change; newest request wins), changes (`mutate(run, title, change)`) with one quiet toast, optimistic switch, `mcp.reload` |
| `answers.ts` | `AnswerOrder`: the newest request's answer is shown; a long-poll step asks again after a dropped answer or while a check runs; a change's answer that lost to a later read is followed by a fresh read (never just dropped) |
| `store.ts` | Device-local prefs: last host, project folder per host (a folder gone from the host — `not_found` — is forgotten: back to All projects, with a toast; the error state keeps the project picker and "Show all projects") |
| `model.ts` | Pure helpers (`model.test.ts`): `SECRET_MASK`, secret-looking names, name rules, shell-like argument line (lossless round trip), template inputs, form ⇄ draft (masks kept; `splitCommandLine`: a whole line left in Command goes out split, a path stays whole unless quoted), `startHint` (what to do when omp can't start the program: not on PATH, a whole line in Command, a missing file or `#!` interpreter), hostd error → field, reload notes per change (add / change / remove), the last good check, a row's state after its test (`rowState`), the same server twice (`endpointKey`, `findSame`), list sharing for memo |
| `templates.ts` | Recommended servers, each URL / package checked when added (see its header); a template's inputs fill `{id}` placeholders of its `fill` (argument groups, env, headers, URL) |
| `store.ts` | `tf.mcp`: last host, picked folder per host |

## Behaviour

- **Row actions** (`rowActions`): a hidden imported server has no working switch and no Test (omp switches other tools' servers through user-level lists keyed by name: that would switch the server hiding it too); Sign in / out only for omp's own `mcp.json` servers over HTTP that are on (omp's sign-in never reads `.mcp.json`). Test and sign-in always address the row's own definition (`scope`).
- **Secrets** never leave the host: listed as `••••••••`. A stored secret shows as a password field
  reading "Unchanged" and goes back as the mask unless something is typed; new env / header names
  that look like credentials start as secret. Masked URL query values and arguments stay in their
  text and are kept when sent back unchanged.
- **Auth scheme of a header**: "Add bearer token", the templates and an edited server's
  `Authorization` header (listed as `Bearer ••••••••`, or with a visible value) all show the scheme
  (`Bearer`, `Basic`, `Token`) as a fixed start of the field with the credential after it
  (`headerRow`). Typing keeps the scheme; typing or pasting `Bearer xyz` / `Basic xyz` there sets
  that scheme and keeps `xyz` (`typeValue`); the × on the scheme drops it, so the value goes as typed
  (`dropScheme`; a hidden credential has to be typed again). Untouched, a stored secret goes back as
  the scheme and the mask. A hidden credential stays only under the scheme it was listed with (any
  case): another scheme or other spacing empties the field ("Unchanged" goes), and hostd refuses a
  mask under a scheme the credential was not saved with. A scheme without a credential is not sent.
- **Checks**: the first read starts one (`check.running`, rows "Checking…"); the page long-polls
  `mcp.list { waitMs: 20000 }` until it ends. "Check again" = `refresh: true` (earlier results stay
  visible while it runs). After a failed check the check line reads "Check failed 1m ago · last good
  one 2h ago" (the newest `checkedAt`, when there is one) and the failure banner holds the only
  "Check again" (the header leaves its own out; an empty list has none).
- **Tests** of a saved server (its row's Test) stand in for its status until a check ends later:
  chip, error, tools and "Checked now" come from the test while the row's `checkedAt` hasn't moved
  since it started (no clock comparison: host and device clocks differ). The error shows once (in
  the row); under the buttons only the verdict ("Couldn't connect (0.2 s)") is added.
- **The same server twice**: a URL (scheme / host case, default port, trailing slash and credential
  query values aside; http and sse alike), a package however its runner starts it (`npx -y pkg@1` ≈
  `bunx pkg`, `uvx pkg==1` ≈ `pipx run pkg`; a Smithery server by its id) or else the whole command
  line and folder. Popular cards of servers the host has (omp's, a project's or another
  tool's) carry "✓ Added · Open"; the form warns under the URL / arguments, naming the server, and
  saving stays possible as "Add a second copy". Open closes the sheet on that server's row.
- **Changes** answer `McpChanged`: the list is replaced (unless a newer answer arrived first) and
  one toast names the change and says what reached running sessions ("Added “x”" · "Applied to 2
  running sessions · …"; a removal: "Dropped by 2 running sessions · 1 session keeps it until
  restarted"), nothing when no session ran. The footer says how many running sessions get changes
  without a restart; "Reload them now" is for config files edited by hand. The switch flips at once
  and rolls back with a toast on failure.
- **Saving** closes the sheet on the saved server's row (scrolled to, expanded, lit up, focused):
  it shows "Checking…", then its status, with Sign in when it asks for one.
- **Sign-in** (hostd: omp's own HTTP servers that are on): inline only on "Sign in needed", always in
  the menu. Unmounting the panel cancels the flow.
- **Errors**: hostd prefixes `invalid_params` with the field (`name:`, `url:`, `headers:`,
  `oauth.clientSecret:` …); the editor shows them under that field.
- An `unknown_method` answer means the host's tf-hostd predates MCP servers.

- **Browse** (`mcp.catalog`, architecture §3.15 "Catalog"): Set up opens the add sheet filled in
  for review (never a silent install): the registry header with the way (another can be picked),
  the exact command that will run on the host (secrets masked) and the warning that local servers
  run with the user's rights, the inputs as Settings, the definition below. Arguments edited by hand
  stay as typed; the inputs keep filling env, headers and URL. Hosts before 0.10.0 answer
  `unknown_method`: Browse shows "Needs TeleFlock 0.10.0 or newer" under the recommended servers.
  `WhatRuns` lists the env variables the command starts with (values the registry fixed shown as
  they are, secrets the user typed masked, invisible characters escaped), warns about variables
  that point a package manager, runtime or Docker elsewhere (`NPM_CONFIG_REGISTRY`, `UV_INDEX_URL`,
  `NODE_OPTIONS`, `DOCKER_HOST`, …) and about secret arguments visible in the process list.
  Registry entries holding the secret mask, `${VAR}` or bidi / invisible characters get no template
  (tf-hostd doesn't list them either). Test sends `previousName` only when editing: hostd fills
  masked values from that saved server alone and refuses the mask in a new server's draft.

## Fixing a failed call in the session (`FixStrip.tsx`, `fix.ts`, `fixStore.ts`)

A failed MCP call's tool card (`ToolItem.mcp` / `ToolCommand.mcp`, hosts ≥ 0.10.0) shows one line,
`github MCP · signed out`, and the fixes that apply: Sign in (this page's `SignInPanel` in a sheet),
Test (`mcp.test`, outcome inline), Reload MCP in this session (`mcp.reloadSession`, labelled
`keeps cache` / `may break cache`), Open server (this page at the session's folder, the row opened
and lit through `useMcpPrefs.focusServer`; the folder's list is read again when the cards come
back). The fixes show from the first frame, disabled while the folder's list is on its way, so the
row keeps its height (`session/transcript/estimate.ts` sizes it the same way). After a fix, the
newest card of the server in the session's own transcript offers "Tell the agent to retry" (one
follow-up, `retryMessage`; `retryOffer` decides how): after a reload still waiting for the turn it
goes with that reload (`mcp.reloadSession {followUp}`), a call that may already have run asks the
agent to check first, and an omp older than 19.6 restarts onto the host's newer omp before it
(it reads a sign-in only when it starts). A retry that goes with a waiting reload is held by
tf-hostd: the composer's Queued strip shows it last, as "after reload", with a cancel
(`agent.dequeue {afterReload}`), and Stop, Mark done, another message or 15 minutes drop it (the
reload itself still runs). The card follows it (`heldRetry`): "retries after the reload" while it
waits, "asked the agent to retry" once its row is in the transcript, the button again once it was
dropped. Several failures of one server in one turn put their fixes on the newest card (a tool error
joins none); a fix updates every card of that server in the session, and a sign-in or a connected
Test also the host's other loaded sessions whose folders load the same definition (file, scope and
definition, shadowing honoured; unknown folders keep their own fixes). A sign-in made elsewhere (the
MCP page, another device) counts only when TeleFlock completed it: tf-hostd announces each one in
`HostInfo.mcpSignIns` (server, file and scope, time), and it fixes the signed-out calls made before
it in the sessions whose folders load that definition (`loadsSignedIn`). A server's `signedIn`
turning true in a later list counts for nothing: an `auth` block written into the config says that.
A bash call whose output omp kept only in part (`details.meta.truncation`, a spill) gets no class
for its MCP commands: a plain tool error pointing at Raw error. omp's raw error stays under a fold.
Architecture §3.15 "Failed calls", §6.38.

## Demo (`src/core/demo/mcp.ts`)

forge: context7 (connected), github (OAuth app, sign-in needed), filesystem (14 tools), postgres
(`spawn uvx ENOENT`), sentry (signed in), figma (Figma's Dev Mode server on 127.0.0.1:3845,
connected; the `pricing` agent's call failed while it was down, `src/core/demo/mcpFailures.ts`),
sequential-thinking (still starting on the first check),
a project server for `~/code/teleflock`, and imports from Claude Code (linear, off) and Cursor
(playwright, skipped; context7, hidden by omp's). Validation, masking, rename, user-level lists,
checks on the demo clock, reload counts from the live omp agents, scripted
sign-in through `DemoHost.auth`. studio-pc answers `unknown_method`. Knobs: `?demo&mcp=empty`
(no servers), `mcp=broken` (every check fails and keeps its error until one succeeds, the statuses
of a good check two hours earlier stay; an unreadable import file), `mcp=error` (`mcp.list` fails).
`mcp.catalog` (`src/core/demo/mcpCatalog.ts`, fixture `mcpCatalogFixture.ts`: 43 real registry
entries): `?demo&catalog=copying` (the first copy grows A–Z, the registry's name search answers
meanwhile), `catalog=offline` (updates fail, a 3-day-old copy), `catalog=old` (`unknown_method`).
