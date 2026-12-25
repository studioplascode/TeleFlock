# Collision radar (`src/features/radar`)

Agents on one repository, on one host or several, that change the same files or lines while they
still work. Host side: architecture §3.44 (`crates/tf-hostd/src/radar/`); app: §6.33.

- **Chip** (`RadarChip.tsx`): beside the diff meter on board cards (`AgentCard`), phone rows
  (`FlockHome` `RowMeta`), Wall tile headers and session headers (desktop and phone). `≈ fix-auth`:
  the same file; `⚠ fix-auth`: the same or adjacent lines (git's merge conflicts there); `+N` more
  agents; `↓ main moved`: the default branch got commits that change files this worktree changes.
  Nothing shows otherwise.
- **Popover** (`RadarPanel.tsx`, a bottom sheet on phones): the files both change, both agents'
  hunks of the picked file side by side (`git.diff` on each host), **Tell both**, **Ignore this
  pair**, **Open <agent>**; for main moved, **Rebase now** (`review/fix.ts` `startFix`, reason
  `upstream`).
- **Matching** (`match.ts`, pure): the hosts' own pairs (`HostInfo.radar.pairs`) and pairs across
  hosts from their indexes (`radar.get`), matched by `canonicalRemote`; a pair ignored on either
  host is left out until it gets stronger.
- **Rules** (`overlap.ts`, pure): tf-hostd's `radar/overlap.rs` in TypeScript, plus the popover's
  hunk ranges (`hunkRuns`, `hunksToShow`, `patchOf`).
- **Store** (`store.ts`): one core-store subscription, started by the first chip; reads `radar.get`
  only from hosts that share a remote with another connected host, again when `rev` moves.
- **Tell both** (`tell.ts`): one factual steer per agent from a template (no model call).
- **Settings → Agents → More → Collision radar** (`IgnoreSettings.tsx`): the host's ignore list (gitignore-style,
  TeleFlock's default leaves out lockfiles and generated files) and its ignored pairs.

```ts
// overlap.ts
export function meet(a: Range, b: Range): boolean;                       // overlap or touch
export function linesMeet(a?: readonly Range[], b?: readonly Range[]): boolean; // undefined = whole file, [] = no lines
export function overlap(a: RadarFile[], b: RadarFile[]): Overlap | null; // by base path; lines first; 20 listed
export function hunkRuns(h: Hunk): Range[];                              // one range per run of changes
export function hunksToShow(f: DiffFile, theirs?: readonly Range[], fallback = 2): number[];
// match.ts
export function radarByAgent(hosts: RadarHost[]): Record<string, AgentRadar>;
export function hostsToRead(hosts: RadarHost[]): string[];
// tell.ts
export function tellText(t: TellInput): string;
```

Tests: `bun test src/features/radar src/core/demo/radar.test.ts src/features/review/fix.test.ts`.
Demo (`?demo`): forge pairs push ⚠ reconnect on `crates/tf-client/src/lib.rs`, and main moved under push.
