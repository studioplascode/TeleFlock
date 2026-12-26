# omp settings (`#/omp[/:hostId]`, owner: OmpSettings)

Every setting `omp config` knows, for one host, with omp's own tabs, groups, labels, descriptions
and choices (architecture §3.10). Entry points: Settings → omp → omp settings, host card ⋯ /
"omp settings" button, the omp area strip, palette / Ctrl+8, mobile More (label, icon and description from `VIEWS.omp`).

| File | Role |
|---|---|
| `OmpSettingsView.tsx` | Page: host picker (route host → last shown → first online), search (label, description, key, group), tab rail (desktop) / tab chips (phone), sections, states (offline, older hostd → update hint, `source: "cli"` banner, errors) |
| `controls.tsx` | `SettingRow` + one control per editor kind; modified dot, reset to default, warning, condition hint, `$ENV` override hint, key. omp's descriptions, warnings and option descriptions go through `Ticks` (`shell/Ticks.tsx`): their `backticked` flags and keys render as inline code |
| `ModelRoles.tsx` | `modelRoles` editor at the top of the Model tab: built-in chat roles, model-kind roles, custom roles (add/remove); searchable model picker from `host.models` (typed `provider/id` allowed) + thinking level; `--model @name` help as inline code. Exports the picker pieces the per-agent editors share (`features/agentRoles`): `ModelCombobox` (search, typed selector, optional `provider/*` wildcards, disabled entries) and `ThinkingSelect` |
| `FallbackChainsSetting.tsx` | `retry.fallbackChains` (Retry & Fallback group): a local draft in the shared `FallbackChainsEditor` (`features/agentRoles`), Save / Revert once valid, "Edit as JSON" (the JSON control), a line on when omp walks the chains from the sibling `retry.*` settings (a warning with "Turn fallback on" while `retry.modelFallback` is off), and `RefusalFallbackLink` (`features/refusal`): refusals no chain takes over are Settings → Agents → Refusal fallback's, with this host's rule count and a button that opens it |
| `model.ts` | Pure helpers: omp's tab/group order (`OMP_TABS`, from pi-tui `settings-defs`), `buildTabs`, search, `editorFor`, number/JSON parsing, conditions, role selectors (`keepThinking`), `applyLocal` (tested in `model.test.ts`) |
| `useOmpSettings.ts` | `omp.settings` per host + queued `omp.settingsSet` writes (optimistic; the host's answer is applied once the queue drains; a failure toasts and reloads) |
| `recommend.ts` | TeleFlock's recommended omp settings (`HostInfo.ompRecommendations`, architecture §3.10 "Recommendations"): open ones, the one for a key, values in omp's words (`Single (1) → Unlimited (-1)`), which button leads (Apply for omp's default; Keep my setting for the user's own value) (tested in `recommend.test.ts`) |
| `recommendActions.ts` | `omp.recommendApply` / `omp.recommendDecline` with their toasts (omp's validation message on a refusal), and `showSetting`: Details opens this page at the setting |
| `RecommendNotice.tsx` | Board notice (`noticeRank("recommend")`, once per host while one is open): "TeleFlock recommends 1 omp setting on forge", Apply, Keep omp's default / Keep my setting, Details; with several open, Apply all, keep all, and One by one (Host setup) |
| `RecommendMarker.tsx` | "Recommended by TeleFlock" on the setting's row: open (why, Apply, keep), declined (what was kept, Apply), in place (a check, why on hover) |
| `RecommendedSettings.tsx` | Host setup: one card per open recommendation (why, the change, Apply, keep, Details) under the checklist rows |

## Editors

| Kind | When | Saves |
|---|---|---|
| `roles` | `modelRoles` | whole record on each change |
| `chains` | `retry.fallbackChains`: guided cards (key type Role · Exact model · Provider wildcard · Id-prefixed wildcard, ordered fallbacks with an optional thinking level; wildcards inherit the failing turn's) or JSON | Save button, once valid; "Edit as JSON" saves like `json` |
| `secret` | credential (`credential`, `ui.secret`) | write-only field; Clear = reset. Values never come back from the host |
| `switch` | boolean | on toggle |
| `choice` | enum: segmented (≤ 3 short choices) or select with option descriptions | on pick |
| `number` | number; presets (omp's options) + Custom… | after a typing pause, blur or Enter, when valid |
| `text` | string; presets when omp has options; `runtime` options (themes …) as free text | after a typing pause, blur or Enter |
| `members` | array with omp options or an item vocabulary (`statusLine.*Segments`): ordered list + Add menu | on each change |
| `list` | array of strings (declared by its item schema, or a non-empty value / default of strings) | on each change |
| `json` | record, `editor: json`, arrays of objects, empty arrays without an item schema | Save button, once valid (array / object shape checked) |

Settings without `ui` (≈ 140 in omp 18.12) are on the **Other** tab, grouped by key prefix, so every
key is editable. Conditions (`macOS`, `vimModeEnabled`, …) never hide a row: they show as a hint and
dim the row when they don't hold for the current values / host OS.

Recommendations: the page lists the open ones atop the settings (a button per setting jumps to its row) and
marks every recommended row; hosts that don't send `ompRecommendations` (older tf-hostd) show nothing.

Demo: `src/core/demo/ompSettings.ts` (+ `ompSettingsFixture.ts`, a trimmed real schema dump with
omp 18.13's Retry & Fallback group), validated like `omp config set`; `host.models` roles follow
`modelRoles`; `retry.fallbackChains` starts with two chains, which `agent.getRoleModels` reports as the host's.
