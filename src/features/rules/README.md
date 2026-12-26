# Rules (`#/rules[/:hostId]`)

omp's rules on one host (architecture §3.43 and §6.32; wire types `tf_proto::rules`, hostd
`crates/tf-hostd/src/ops/rules/`, helper `host/teleflock-plugins/teleflock-plugins.ts` op `rules` /
`check`; hosts ≥ 0.10.0): every rule a session in no project ("Global") or in a project folder
loads, from omp's own folders (`<agent dir>/rules`, `<project>/.omp/rules`, the folders omp's
`/omfg` saves to), `.agent(s)/rules`, plugins and the rules built into omp. TeleFlock writes the
files of omp's two folders itself (same folders, same format as `/omfg`: no second store) and
switches any rule off and on the way omp's `/extensions` dashboard does. Entry points like the
plugins page's: the omp area strip (`OmpAreaNav`, after Skills & plugins), More, Settings, host
cards and menus, the palette ("rules", "omfg", "ttsr", "AGENTS.md", …), and "Make a rule from
this" on the user's messages in a live session.

| File | Role |
|---|---|
| `RulesView.tsx` | Page: host picker (route host → last shown, `tf.rules` → first online → first), project picker (Global / the host's project folders, `projectFolders`; a folder gone from the host is forgotten with a toast), states (no hosts, offline, older tf-hostd `unknown_method` → the outdated-host state, omp too old with its update row, list error with Retry / Show Global, skeleton), "New rule"; groups with counts: This project, Global, Other places (read-only), Built into omp (collapsed, with the `ttsr.builtinRules` switch); teaching empty states (`/omfg`, the folders); the "Trigger rules are off" notice (omp settings at `ttsr.enabled`); omp's discovery warnings; "Also shaping agents here" (context files, memory, auto-learn); delete (confirm naming the file), the editor and Duplicate to… |
| `RuleRow.tsx` | One rule (memoized): name, "when" chip (Trigger with its pattern / ast-grep / judge question and streams, Always, On request with globs, Never applies), source chip for read-only rules, off reason, "Hidden by this project's rule of the same name" (dimmed), omp's problem; switch (every rule of that name on the host, blocked with the reason for `enabled: false` files and built-in rules while they are off); ⋯ and right-click / long-press: Edit or View, Duplicate to…, Delete; expands to the rendered text (the session's Markdown) and every field omp reads |
| `RuleEditor.tsx` | Desktop dialog, phone full-height sheet: name (checked like tf-hostd, omp's slug offered), place (Global / This project for a new rule; fixed when editing, a new name renames with `from`), "When it applies" (Always · On request · Trigger) with description, files (globs), patterns (checked as omp compiles them, `(?i)` flags and file-glob shorthand included), judge question, streams (scope tokens), and under More ast-grep patterns, agents, interrupt and repeat modes; the text with Write / Preview; the whole file as text ("File"). Save: omp's refusal under the editor, a taken name on the name field, "Changed on <host> since you opened it" with Load theirs / Overwrite, "It's gone" with Save as new; the text stays in every error case. Delete from its footer |
| `Duplicate.tsx` | "Duplicate to…": this host's Global and projects, then every other online host whose tf-hostd answers `rules.*` (asked once per run, older hosts say why); picking one opens the editor there with the copy (the file as written, or one composed from a read-only rule's fields): how a rule gets to another host |
| `MakeRule.tsx` | "Make a rule from this" on the user's own messages of a live omp session (hover, always shown on touch screens; not in subagent or past transcripts, nor where the session can't take a command): the message, editable, sent as `/omfg <text>` on one line (≤ 2000 characters) through `agent.slash`; omp shows the rule and asks where to save it |
| `useRules.ts` | `rules.list` per host + folder ordered by `AnswerOrder`; every change through `change` (busy rows, one quiet toast: omp's warnings first, then `reloadNote` and the host's `note`; a "Show" action for a rule saved where the page isn't), optimistic switches with rollback (by name), the built-in switch |
| `model.ts` | Pure helpers (`model.test.ts`): groups, row keys and list sharing for memoized rows, "when" summaries and stream words, off reasons, source chips, shadowing note, name checks and omp's slug, condition / scope checks, the editor's modes and the fields each writes, places, `/omfg` command text |
| `@/core/ruleFrontmatter.ts` | Pure, shared with the demo (`ruleFrontmatter.test.ts`): reads the YAML subset rule files use into the fields omp reads (plain / quoted scalars, booleans, numbers, `[…]` and `- ` lists, `|` / `>` blocks, kebab-case keys) and writes a changed field back in omfg's style, keeping every other line as written (unknown keys such as omfg's `name:`, unchanged fields, blank lines, body spacing, CRLF, BOM). Comments, anchors, nested values or values omp would ignore open the raw file with a one-line note |
| `fields.tsx` | Chips input (globs, streams, agents) and pattern list |
| `parts.tsx` | When chip, source chip, group hint, inline code |
| `store.ts` | `tf.rules`: last host, picked folder per host |

## Behaviour

- **Lists** run a throwaway omp on the host (2–4 s: skeletons). A user rule shows in every
  folder's list; a project's rule only in its folder's; omp loads one rule per name (a project's
  beats the global one, every rule beats a built-in one), the others are listed as hidden.
- **Changes** (4–8 s) name the content hash the file was listed with: another device's save in
  between answers `conflict`. Running sessions get file changes through omp's `/reload keep`
  (`/reload-plugins` before omp 19.7.1; trigger rules at once, the others at a session's next prompt rebuild:
  the host's `note`); switches through omp's config watcher.
- **Drafts.** What the editor holds is kept per host, folder and rule (a new rule and a copy have
  their own) with the version of the file it began from: closing it or a restart loses nothing, and
  text begun on an older version opens with the "Changed on <host>" banner.
- **Errors.** `invalid_params` under the editor (a `name:` one on the name field), `already_exists`
  on the name field, `conflict` / `not_found` as banners; `unsupported` offers omp's update;
  `busy` and retryable errors Try again; `unknown_method` is the outdated-host state.

## Demo (`src/core/demo/rules.ts`, tests `src/core/demo/rules.test.ts`)

forge: Global `no-force-push` (omfg's file, a trigger), `use-pnpm` (always), `api-errors` (on
request with globs; another device saves it right after it is listed, so its first change answers
`conflict`), `no-emoji` (switched off), `testing`; `~/code/teleflock`: `no-edit-generated` (a trigger
in omp's file-glob shorthand), `testing` (hides the global one), `old-release-flow` (`enabled:
false`); read-only `.agents/rules/commit-messages`, the `omp-git-tools` plugin's `stacked-prs`, five
built-in rules; context files, memory off, auto-learn off. Files keep their real SHA-256; saves are
checked as tf-hostd's helper checks them. `/omfg …` in a demo session asks where to save the forged
rule and saves it there. studio-pc answers `unknown_method`. Knobs: `?demo&rules=empty` (built-in
rules only), `rules=error` (the list fails), `rules=ttsr-off`.
