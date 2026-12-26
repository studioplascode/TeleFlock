# omp-watch: keeping TeleFlock level with omp

omp ships several releases a week. `scripts/omp-watch.ts` lists what changed between the omp version TeleFlock was last reviewed against (the baseline) and a newer one, ranks each change by how likely TeleFlock should match it or is broken by it, and says for each whether TeleFlock already mentions it. It reads omp's published packages, never the user's omp install or config.

## Usage

```sh
bun scripts/omp-watch.ts                                  # baseline → latest omp on npm, Markdown to stdout
bun scripts/omp-watch.ts --out target/omp-watch.md        # to a file
bun scripts/omp-watch.ts --json --out target/omp-watch.json
bun scripts/omp-watch.ts --since 18.16.0 --to 19.0.1      # any range
bun scripts/omp-watch.ts --offline                        # cache only, no registry
bun scripts/omp-watch.ts --mark-reviewed [<version>]      # move the baseline (default: --to, else the latest)
```

- **Versions.** `--since` defaults to the baseline in `docs/research/omp-baseline.json`; `--to` to the `latest` dist-tag of `@oh-my-pi/pi-coding-agent` on npm (offline: the installed `omp --version` if cached, else the newest cached version). Versions may carry a `v`. The header also shows the installed omp.
- **Cache.** Each package of each compared version is fetched once into `.research/omp-src/v<version>/` (gitignored), the same layout as the older research trees: `oh-my-pi-<package>-<version>.tgz` (integrity checked against the registry) and `oh-my-pi-<package>-<version>/` unpacked beside it. An existing directory or tarball is reused; unpacking goes through a temporary directory, so an interrupted run (or another agent's at the same time) leaves no half tree. With the registry unreachable the run continues from the cache and says so; a version that is not cached then fails with the path it looked for.
- **Packages.** The coding agent (`pi-coding-agent`), `pi-agent-core`, `pi-ai`, `pi-tui` and `pi-wire` for their CHANGELOGs; the coding agent, `pi-tui`, `pi-wire`, `pi-natives` and `pi-utils` for source structure and declarations; and every package `host/` imports (today `pi-coding-agent`, `pi-tui`, `pi-ai`) in both versions for the usage checks.
- **Speed.** About 6 s with a warm cache (reading and parsing both coding-agent trees and indexing TeleFlock dominate); the first run of a version also downloads its tarballs (the coding agent's is 20 MB).
- **Exit codes.** 0 report written, 1 failure (unknown version, registry unreachable and nothing cached), 2 bad arguments. Progress and a one-line summary go to stderr.
- **Dependencies.** Bun, `tar` on the PATH, and the repository's `node_modules` (`@babel/parser` 7, which `@babel/core` brings, parses TypeScript). Without `node_modules` Bun would install the newest parser on the fly (Babel 8 shapes its AST differently), so the script stops and says to run `bun install`.

The pure parts (CHANGELOG parsing, extraction, diffs, cross-reference, scoring, Markdown) are in `scripts/omp-watch-lib.ts`, the I/O in `scripts/omp-watch.ts`; `bun test scripts/omp-watch.test.ts` covers the former.

## The report

Every finding carries: its change (a CHANGELOG kind, or `added`, `removed`, `changed`, `extended` for a union or schema that only grew, `reworded` for label or description only, `uncovered`, `stale`, `missing`, `mismatch`, `fatal`, `signature`, `retyped`, `reshaped`, `unwatched`), an area, an audience (`user`; `api` for extension, SDK, RPC and wire changes; `internal`), `gap` or `risk` where that applies, a score, where in omp it is, and the TeleFlock cross-reference. The JSON has the same findings with their identifiers and every hit.

### Worth matching first

The best 40 findings of all sections in one table. A structural finding whose identifier a CHANGELOG entry names (a setting key, a `/command`, a camelCase member) is folded into that entry: the entry gets +1 and an `also:` list, the structural finding stays in its own section only. Additions TeleFlock already references (`matched?`) are left out of the table.

### Changelog

Entries between the two versions (`since` excluded, `to` included) of each package's `CHANGELOG.md` in the newer tree, one list per package and release, grouped by kind (Breaking, Added, Changed, Deprecated, Removed, Security, Fixed, Other) and sorted by score. PR and issue credits are dropped. The coding agent's file keeps a few months of releases; the report notes when the range starts before its oldest one (older entries are archived upstream, linked at the end of the file).

### Slash commands

omp's builtin registry (`src/slash-commands/builtin-*.ts`: object literals, consts, spreads and factory calls such as `speedToggle("fast", …)`) and its bundled custom commands (`/review`, `/green`, `/annotate`), diffed between the versions (names, aliases, subcommands, descriptions), then checked against TeleFlock's catalog (`src/core/ompCommands.ts` `OMP_COMMANDS`) and hostd's `inject::CATALOG`: omp builtins the catalog lacks (`uncovered`, whatever their age), catalog names omp no longer has (`stale`), and names only one of TeleFlock's two catalogs lists (`mismatch`). TeleFlock runs only what both catalogs list.

### Settings

Every `register({ id, type, default, values, ui })` call in the coding agent, diffed by key: added, removed, changed (type, default, enum values, whether `/settings` shows it) and reworded. Each shows type, values, default, tab › group and description. TeleFlock's omp settings page renders every `omp config` key from omp's own schema (the bridge's schema dump), so a new key appears there without code; "not found" means no TeleFlock feature reads the key itself.

### Tools and tool details

Tool names (tool classes with `readonly name` beside a `label`, tool object literals, `BUILTIN_TOOL_NAMES`), and the fields of tool details types: `*ToolDetails` anywhere and `*Details` under a `tools/` directory (not `ui/`) of the coding agent and pi-tui, matched by name because they move (omp 19.0.1 kept them in pi-tui, 19.3.0 in the coding agent's `src/tools/details/`). These are what a tool result's `details` carries in session files and collab frames, which TeleFlock's tool cards read. `--since 18.16.0 --to 19.0.1`, for instance, shows `BashToolDetails.trace?: ShellTrace` added.

### Extension API

The declarations of the extension API's types file (`dist/types/extensibility/extensions/types.d.ts`, found by `interface ExtensionAPI` if it moves): members and `on("…")` events of `ExtensionAPI`, `ExtensionContext`, `ExtensionCommandContext` and `ExtensionUIContext` first, then the other types' fields and declarations. An interface also has the members and events it inherits from interfaces of the files its file imports (omp 19.4 moved `ExtensionCommandContext`'s `waitForIdle`, `newSession`, `branch` and `navigateTree` into `SessionControlContext` of `session-handler-types`: no change, only its `extends` grew); a base declared in the types file itself keeps its own findings. TeleFlock's bridge programs against these. A member of those four that `host/` code calls or reads by name (`ui.custom(…)`, `ui.theme`) counts as referenced even where its name is a common word, so a changed `ExtensionUIContext.custom` is a risk.

### TeleFlock's use of omp: imports, signatures, command lines

What can break TeleFlock without a CHANGELOG line, each checked against both versions.

- **omp modules TeleFlock imports.** Every `@oh-my-pi/…` module `host/` imports (bridge, MCP and plugin extensions), statically or with `import()`, resolved the way compiled and bundled omp serve extensions: the packages and root-wildcard rules of the coding agent's `scripts/legacy-pi-virtual-module.ts` (`BUNDLED_PACKAGES`), each package's `exports` (explicit keys, and wildcard patterns expanded over its files: a `.js` pattern takes `.ts` and `.tsx`, a `.ts` pattern only `.ts`, no tests or `_`/`.` folders) and the loader's `PI_SUBPATH_REMAPS` (`extensibility/plugins/legacy-pi-compat.ts`). A module on disk that isn't served (a `.tsx` UI module, say) says so. The module must also export the names the importing code reads, following re-exports and `export *` chains. Names are attributed from `(await load(import(x)))?.name`, `const m = await import(x)` then `m.name`, `Promise.all` destructuring, `.then((m) => m.name)`, `.catch()`, `as { name: … }`, `need(() => import(x), …, ["name"])`, `need<Shape>(…)` of an interface or type literal declared in the file, `const { name } = m ?? {}`, aliases, and the parameter of a function of the file that the module is passed to. `fatal`: an `@oh-my-pi/pi-tui/…` subpath the newer omp doesn't serve when its loader refuses such an extension outright (omp ≥ 19.3, `assertHostPiTuiSubpathResolved`: the whole extension fails to load, even for a guarded dynamic or a type-only import), or a static value import the newer omp doesn't serve. `missing`: served in the older version, gone in the newer one (module or name); `stale`: absent in both. Names the bridge reads through omp's root export (`ns.X`) are not attributed. A package without the build script (it is there since 18.13 at least) is checked by module files alone.
- **Declared signatures of what TeleFlock uses.** For every attributed name, its declaration in each version's `dist/types` (the export's `types` file, else the `.d.ts` mirror of its source; through re-exports into other packages, `pi-utils` included): a function's overloads, a const's type, a class's constructor, and the class members that the importing files call, read or `in`-test by name. `signature`: the parameters differ (names, count, optionality, rests; types ignored), scored next to `missing`; `retyped`: only types differ. Each shows both declarations (the differing stretch of long ones) with file and line, and TeleFlock's uses (`file:line`, `new` or call with its argument count). `--since 19.0.1 --to 19.3.0` shows `MCPManager`'s constructor going from `(cwd, toolCache?, loadConfigs?, reconnectPolicy?)` to `(cwd, loadConfigs?, idleMs?, hostAccess?)`.
- **tf-hostd's omp command lines.** Each Rust function in `crates/tf-hostd/src` (test files, `#[test]` functions and `#[cfg(test)]` modules left out) whose doc comment or body names omp and that passes two or more flags omp's root parser knows, its flag-shaped string literals (comments and strings lexed out; `--name=value` cut at `=`). They are checked against the newer omp's `src/cli/args.ts` and `src/cli/flag-tables.ts`: the flags it compares or keeps setters for, and the pairs its `CliUsageError` messages refuse (`--a cannot be combined with --b, -c …`, `--a and --b cannot be combined`, `--a requires … (not --b or --c)`). A refused pair, or a flag the newer omp no longer knows, is `fatal` (omp exits before loading anything). `--since 19.0.1 --to 19.3.0` against the tf-hostd of before the 0.9.7 fix shows `--no-tools` with `-e` in `ops/mcp/helper.rs` and `ops/omp_config.rs`. The check is per function and lexical: a flag added under a condition counts as always passed, and argv built from runtime values (`omp_args`' `--model`) shows only its literals.

### omp's JSON that tf-hostd parses

tf-hostd reads several omp commands' `--json` output: `omp ps` (Services), `omp config list` and `config get` (omp settings, host sync), `omp usage` (limits), `omp auth-broker list` (accounts), `omp models`, `omp gc` (cleanup). Nothing in a CHANGELOG has to say when their shape changes, and omp 19 replaced `omp ps --json`'s array of broker scopes with a board of daemon units without TeleFlock noticing until the Services section failed. `JSON_OUTPUTS` in `scripts/omp-watch-lib.ts` lists each command with what shapes its output in omp and the tf-hostd file that parses it; the section compares those between the two versions.

- **Declarations.** An entry's `types` (`PsBoard` in `src/cli/ps-model.ts`, pi-ai's `UsageReport`) and every type their fields, variants and aliases name, resolved in the declaring file, then through its relative imports, re-exports and `export *` (types of other packages and of the platform are not followed: name them as roots of their own).
- **Printed shapes.** An entry's `printers` are functions printing an object literal rather than a declared type (`printEntries` for `config list`, `runUsageCommand`'s payloads): each `JSON.stringify(…)` in it is a pseudo-declaration `fn() JSON` (`#2`, `#3` in source order) whose members are the keys of the object printed (an object literal, both branches of a conditional, `xs.map(x => ({…}))`, a local variable by its annotation or initializer), else the keys of the object it returns (`fn() returns`).
- **Findings.** A removed or retyped field, or a removed literal variant, is a risk when tf-hostd's parser names it (as written, or snake_case in Rust; the parser file only, not the whole corpus), informational otherwise; an added field breaks nothing (scored −3 beneath other additions). A root or printer the older omp lacks is `reshaped` (the output has a new shape: tf-hostd must read both), one the newer omp lacks is `missing`, one neither has is `stale` (fix the entry).
- **Coverage.** Every `"--json"` literal in a tf-hostd function naming omp is a call site; its omp subcommand is the first omp command name (`src/commands/*.ts`) in the bracketed argv holding it, else the last before it in the function, plus the next plain word (`config list`, `ps info`). A call site no entry covers is `unwatched` (add an entry); an entry no call site uses is `stale` (drop it).

When tf-hostd starts parsing another omp command's JSON, add its entry to `JSON_OUTPUTS` in the same change; `bun test scripts/omp-watch.test.ts` covers the extraction and the section.

### Wire: pi-wire and the RPC schema

pi-wire's exports (collab host and guest frames, agent snapshots, shell traces, TSP), which TeleFlock's collab replica speaks: added and removed declarations, interface fields, union variants such as a new `GuestFrame` `t: "deliver-queue"`, changed constants (`COLLAB_PROTO`) and function signatures. Then omp's RPC schema (`src/modes/rpc/wire/rpc-wire.schema.json`): commands of `x-rpc.commands` and the properties, enums and variants of its `$defs`. TeleFlock doesn't drive omp's RPC mode, so these score low; they show what omp exposes to programs.

### Source areas and pi-natives

Directories added or removed in the coding agent's `src/` (two levels, with file counts), `omp` CLI subcommands (`src/commands/*.ts`), and pi-natives' exported declarations.

## The TeleFlock cross-reference

The corpus is every `.ts`, `.tsx`, `.rs` and `.md` file under `src/`, `crates/` and `host/` (tests included, `node_modules` and `target` not), plus `docs/coverage.md` and `docs/research/omp.md`. It is tokenized once: identifiers, dotted and kebab compounds with their parts (`task.completionProbe` gives `task.completionProbe`, `task`, `completionProbe`), and URL schemes (`xd://`).

- **Identifiers.** A CHANGELOG entry's come from its code spans: `/commands`, URL schemes, compounds whole plus a distinctive last part (`ctx.cancelAsyncJob(id)` → `ctx.cancelAsyncJob`, `cancelAsyncJob`), flags without dashes (`--no-tools` → `no-tools`), other words of three letters or more; package paths are left to the imports check. A structural finding uses its own key (setting key, command, tool, member, event, type).
- **Forms.** camelCase is also looked up as snake_case (Rust) and the other way round; `/name` is looked up in the two catalogs, not the text.
- **Strength.** Code-shaped identifiers (dots, underscores, dashes, slashes, inner capitals, CONSTANTS, `/commands`) are strong; plain words of eight letters or more are plain; shorter plain words are weak. Strong identifiers decide when an entry has any, plain ones only without them, weak ones never. A field is looked up only in files that also name its tool or type, which makes a weak field name count.
- **Statuses.** `referenced` (every deciding identifier found, up to three files shown), `partial` (some), `not found` (none), `common` (found only in more than max(40, 1.5 %) of the files), `n/a` (no identifiers).

## Scoring

score = change (Breaking and Added 4, Removed 3, Changed, Deprecated and Security 2, Fixed and Other 1, reworded 0; `fatal` 12, `missing` 9, `signature` and `reshaped` 8, `unwatched` 6, `retyped`, `stale` and `mismatch` 3, `uncovered` and `extended` 2) + area weight + audience (user and api +1, internal −3) + the CHANGELOG's package (coding agent and pi-wire 0, pi-agent-core and pi-ai −2, pi-tui −3) + cross-reference:

- an addition TeleFlock doesn't mention yet is a **gap**: +3 not found, +2 partial, −2 referenced (`matched?`);
- a change or removal of something TeleFlock mentions is a **risk**: +3 referenced, +2 partial, −1 not found; `fatal`, `missing`, `signature`, `retyped`, `reshaped`, `unwatched`, `stale` and `mismatch` are risks whatever the cross-reference;
- a fix of something TeleFlock mentions +1;
- a structural addition −2: the CHANGELOG names what matters, the rest is the long tail; a field added to JSON tf-hostd parses another −3.

Areas by weight: 3 slash commands, TUI/transcript/tool cards, tools/details, ask/approvals/plan review, jobs/subagents/IRC, RPC/collab/wire, extension API; 2 sessions/compaction, models/auth/usage, settings, browser, MCP/plugins/skills; 1 eval/notebooks, voice/dictation, git/worktrees/GitHub, RPC mode, other; 0 install/startup/platform. An entry's area is the best of keyword hits (strong 2, weak 1), its bold lead-in (`**Terminal:**`, counted three times) and the code spans omp's own structures know (a setting key, a builtin command, a tool name, an eval helper namespace such as `archive.`). The tables and weights are at the top of `scripts/omp-watch-lib.ts`.

## Reviewing a release and moving the baseline

1. Run `bun scripts/omp-watch.ts --out target/omp-watch.md` (and `--json` for tooling).
2. Read "Worth matching first", then the risks in each section: `fatal` imports and command lines, `missing` imports, changed `signature`s, `reshaped` or changed JSON outputs and `unwatched` call sites, `stale` catalog commands, removed settings or details fields TeleFlock references, Breaking entries. Follow the omp location into `.research/omp-src/v<version>/` to read the change itself.
3. Match what TeleFlock wants, or decide not to; the report is a checklist, not a verdict.
4. When the release is done (the integrator does this after a TeleFlock release), move the baseline: `bun scripts/omp-watch.ts --mark-reviewed <version>`. It records the version, the date and TeleFlock's version from `package.json`, and appends to `history`; moving it backwards is allowed and logged. Commit `docs/research/omp-baseline.json`.

## When omp changes a default TeleFlock depends on

The report's Settings › Changed lists every default omp changed in the range (`default: 2 → 1`), Breaking entries and the changelog name some of them too. Most are omp's own trade-offs. When one works against how TeleFlock runs agents (long and unattended, many at once, supervised from a phone), the fix may be a **recommendation** rather than code: every host then offers the user TeleFlock's value once, with Apply or Keep omp's default, on the board, in Host setup and on the setting's row in omp settings (architecture §3.10 "Recommendations"). TeleFlock never changes omp's config by itself.

1. **Decide.** Recommend a value only when omp's default breaks or clearly worsens a TeleFlock workflow and TeleFlock's value is what most TeleFlock users want. A default that only moves omp's own trade-off stays omp's.
2. **Add the entry** to `REGISTRY` in `crates/tf-hostd/src/ops/omp_recommend.rs`: `key`, `value` (JSON, as `omp config set` takes it), `title` (what the value gives, a few words, e.g. "Subagents can start their own subagents"), `why` (one or two sentences: what omp's default does to TeleFlock, and since which omp), and `omp_from` when it only applies from some omp version on. The registry's order is the order apps list them in.
3. **Mirror it in the demo**: `REGISTRY` in `src/core/demo/ompRecommend.ts` (same title and why), and the setting in the demo's omp settings when `ompSettingsFixture.ts` lacks it (`MAX_RECURSION_DEPTH` is the example).
4. **Check**: `cargo test -p tf-hostd --lib omp_recommend` (`the_registry_holds_values_omp_takes` checks key and value against omp's schema in `ops/testdata`; a key newer than it goes into the test's `NEWER` with omp's type) and `bun test src/core/demo/ompRecommend.test.ts`.

Changing an entry's value later offers it again on every host, those that kept the old one included; a decline otherwise holds until omp changes the default again on a host that runs on it. Removing an entry withdraws it everywhere.

Reviewed for 19.4.8 → 19.7.0: `task.maxRecursionDepth` (omp 19.4.8 lowered it from 2 to 1: subagents can no longer start their own, so an agent can't fan a swarm out through them) is recommended as `-1`. Reviewed at 19.8.14 against how a busy host's omp was set up: `startup.setupWizard` (`false`), `task.softRequestBudget` (`0`), `task.isolation.enabled` (`true`) and `title.refreshAfterPrompts` (`10`) joined the standard; `bash.gitGuard` and `compaction.thresholdTokens` stay omp's. Left to omp: `edit.mode` (`hashline` → `sloppy`, the edit tool variant omp gives its models; TeleFlock's edit cards show the result's diff whatever the variant), `compaction.idleEnabled` (`false` → `true`: a session over 200K tokens compacts before the next prompt once its cache went cold, which makes coming back to an agent hours later cheaper), `providers.anthropic.cacheKeepalive` (`false` → `true`, omp's trade-off between keepalive requests and cache hits for Claude subscriptions) and `live.voice` (voice sessions).

## Limits

- **The CHANGELOG is omp's own summary.** Changes it doesn't mention show only where the structural diffs look, and behaviour changes behind an unchanged declaration don't show at all: since 19.1 omp's MCP host answers `discover` and `tools/list` from its catalog cache without starting the server, which no declaration says. A changed declaration shows only as such: `ExtensionUIContext.custom` taking an `ExtensionCustomFactory` is the whole hint that `ctx.ui.custom` factories get a `{ requestRender, size, suspend }` host instead of the TUI since 19.2.
- **Areas, audience and scores are keyword heuristics.** Expect some misfiled entries (a "transcript" in an eval helper's description, a library API entry in pi-agent-core) and read past the top table.
- **The cross-reference is lexical.** "Referenced" means the identifier appears in TeleFlock, not that TeleFlock implements it (`fullscreen` is also TeleFlock's own browser panel word); "not found" means TeleFlock doesn't name it, though it may cover it generically (the settings page) or under another name. Weak and common words never decide.
- **Extraction follows omp's current code shapes:** `register({…})` for settings, `BUILTIN_*_SLASH_COMMANDS` arrays, `readonly name`/`label` tool classes, `*Details` types. A refactor of those shapes shows as many removals and additions at once; that is the signal to update the extractors (and their fixtures in the tests).
- **The JSON check reads declarations and printers, not output.** A field omp fills differently under the same declaration, or JSON assembled away from the listed printers, doesn't show; the labs that run real omp catch those (`docs/coverage.md`).
- **The usage checks are static.** They follow omp's build script and loader rules as of 19.3 (compiled and bundled omp; a source checkout resolves subpaths with Bun instead), attribute names heuristically, compare declarations rather than behaviour, compare class members by name only, and read tf-hostd's command lines per function, lexically.
- **Only published versions.** Pre-releases and unreleased upstream commits aren't on npm until they ship.
