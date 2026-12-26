# features/review (owner: FrontOps)

Review and ship a worktree: route `#/review/:hostId/:workspaceId` (`ReviewView`), the diff viewer
(`diff/`), the file tree and the ship panel (commit → push → PR → merge → done, `ShipPanel.tsx`). A chat's
workspace (an agent in it is a chat, or its folder is under `HostInfo.chats`) gets a short "nothing to review"
note instead, without any git or gh call. `?file=<path>` (a file of the session's Changed files, by its place on
the host) opens Review at that file once the diff and the repository's root are in (`openAt.ts` `diffPathOf`: its
path under the root; desktop scrolls its header to the top, phones open it); a file the diff does not hold (outside
the repository, or its changes gone) leaves Review at its top with "Not in this diff". The diff keeps room below a
last file shorter than the view (`DiffViewer` `endRoom`), so a jump to it (the file tree, `j`, `?file=`) brings its
header to the top and the file tree follows; without it the scroll stopped short and the tree stayed on an earlier file.

Opened again, Review shows the last status, diff and pull request it had (`useHostQuery` with `keep`) while the host reads
the worktree anew: "Refreshing…" or "From 4m ago · refreshing…" beside the branch, and "Couldn't refresh · this is from 4m
ago" with Retry when that fails. Nothing on the page waits for it. Committing, pushing, creating and merging each hold only
their own button; a commit message written while a commit is on its way stays.

## Shared with Pull requests (`DiffPane.tsx`)

Review's diff review is also how a presented pull request's changes show (`features/pulls/PullChanges.tsx`,
architecture §6.29): `useDiffReview(files, mobile)` (tree order, noisy files folded, viewed marks that hold while a
file's diff is unchanged, layout, wrap, the file filter, which goes with the page, jump to a file: the desktop viewer
scrolls, phones drill in with a history entry), `useDiffKeys` (j / k / x / v / s / w, plus the view's own keys), `DiffControls`, `DiffFilesRail`, `DiffBody`,
`MobileFilePage`, `BaseRef`, `ViewedProgress`, `DiffSkeleton`. A diff whose new side is a revision rather than the
working tree passes it as `MediaView.head` (media previews read it with `git.show`) and to `useRenderedDocs(…, rev)`
(Rendered Markdown reads the file at that revision).

## Public API (ship panel parts)

```ts
// src/features/review/ShipPanel.tsx
export function shipState(status: GitStatusResult, pr: PrInfo | undefined, forge?: Forge): ShipState; // stage, dirty, unpushed, merged, blocked?, next, forge? (the PR's, else `forge`: PrStatusResult.forge ?? RepoInfo.forge)
export function shipStages(forge?: Forge): readonly ShipStage[];                        // Commit, Push, PR ("MR" on GitLab), Merge, Done
export function usePrStatus(hostId, cwd): HostQuery<PrStatusResult>;                    // gh.prStatus, asked again 4 s after each answer while checks run / mergeability is computed (`mergeChecking`), else 15 s
export function ShipPanel(props: ShipPanelProps): JSX.Element; export function ShipStepper(…, forge?); export function ShipStrip(…);

// src/features/review/fix.ts — Make it green / rebase and resolve (pure parts tested in fix.test.ts)
export function fixOffer(pr): { green: boolean; rebase?: "conflicts" | "behind" }; // failing checks; mergeable false / mergeState DIRTY, or BEHIND
export function prNext(pr): string;                    // "PR #7 closed" | "#7 checks running" | "Make #7 green" | "Rebase #7" | "Merge #7" (stepper, board cards); GitLab: "MR !7 closed", "Merge !7"
export function mergeChecking(pr): boolean;            // the forge still works out mergeability: GitHub's mergeable unknown, GitLab's `checking` (its other blocks leave mergeable out but are known)
export function rebaseOnto(pr, defaultBranch): string; // origin/<pr.baseRef ?? default ?? main>
export function rebasePrompt(onto, why, forge?): string; // fetch, rebase, resolve keeping both sides' intent, test, push --force-with-lease, ask on product decisions (GitLab's words with forge gitlab)
export function worktreeAgent(agents, ws): Agent | undefined; // live omp agent of the workspace (idle first), else the latest parked one in its checkout
export function fixBlocker(agent, kind, forge?): string | undefined;  // why the button is disabled (busy, needs you, not connected, no bridge for /green; GitLab needs none)
export function startFix(hostId, cwd, kind, agent: AgentView, forge, rebase?): Promise<void>; // GitLab's "Make it green" sends PIPELINE_PROMPT (glab) instead of /green
export function fixPhase(run, agent, pr, now): FixPhase;      // resuming | sending | failed | starting | working | needsYou | checksRunning | recheck | done | stopped
export const useFixRuns; export function fixKey(hostId, cwd); export function dismissFix(key); export function noteWorking(key);

// src/features/review/FixPanel.tsx
export function FixActions(props: { hostId; cwd; workspace; pr; defaultBranch? }): JSX.Element | null; // inside the PR card
```

## GitLab merge requests

A repository on GitLab (`PrStatusResult.forge` / `PrInfo.forge` `gitlab`, else the workspace's `RepoInfo.forge`;
hosts ≥ 0.10.0 answer `gh.prStatus`, `gh.prCreate` and `gh.prMerge` through glab) ships through a merge request in
GitLab's words: the stage reads "MR", "Create MR", "MR title", "Opened MR !7" with "Open on GitLab", "!7" as the
card's title, "Draft — mark it ready on GitLab to merge", "GitLab reports conflicts". Reduced where GitLab differs:
only **Merge** and **Squash** (no Rebase: the project's merge method decides the rest), the switch is "Delete source
branch", checks are the head pipeline's jobs. Both forges merge pinned to the head the panel showed
(`gh.prMerge {head: pr.headSha}`). Rebase and resolve works the same (GitLab's merge status arrives as GitHub's
`mergeState` words); GitLab's other blocks (approvals, a running pipeline, a draft) leave `mergeable` out without
being "still checking" (`mergeChecking`). Make it green can't use omp's `/green` there (its prompt watches GitHub's
workflow runs with `gh`): the agent gets `PIPELINE_PROMPT` with `agent.prompt` instead (watch the pipeline with
`glab ci status --live`, read the failing jobs with `glab ci trace`, fix, push, repeat), which needs no bridge.

## Markdown files: Diff | Rendered

`.md`, `.markdown` and `.mdx` files carry a `Diff | Rendered` switch in their header (icons only on phones; one
choice for every Markdown file, remembered on this device: `tf.review.markdown`, `diff/mdMode.ts`). Rendered replaces
the hunks with the document in the transcript's own renderer (`features/session/markdown`, so Mermaid, math and code
highlighting are the same): the working-tree text of an added or modified file (`fs.read` of `<repo root>/<path>`,
`diff/useRenderedDocs.ts`, read only while Rendered is on, at most 40 files, files over 400 KB stay a diff with a
note), the old text of a deleted file (the patch carries it whole; "Showing the deleted version"). For a modified file
the document is cut into chunks at blank lines outside code fences (`diff/markdown.ts`): chunks that contain a line the
diff adds or changes get the diff's green edge and tint, a note counts them; removed text shows only in Diff. Chunks are
virtualized and measured rows like the rest of the viewer (only chunks in view render), so a long document stays fast.
Tests: `bun test src/features/review/diff/markdown.test.ts`.

## Binary files: images, video, audio, PDF

A binary file's row shows the file instead of hunks (`diff/MediaPreview.tsx`): images (png, jpg, gif, webp, avif, bmp,
ico, an svg git calls binary) on a transparency checkerboard, fit to the width (small ones enlarged by a whole factor,
crisp), pixel size and file size under them, a click opens the lightbox (zoom, pan); video (mp4, m4v, webm, mov, ogv)
and audio (mp3, wav, ogg, oga, opus, m4a, flac, aac) with native controls, never autoplaying; PDFs drawn by pdf.js
(`diff/PdfView.tsx`, legacy build, loaded with the first PDF, its worker bundled; CMaps, standard fonts, ICC profiles and
image decoders under `pdfjs/`, `vite.config.ts` `pdfjsAssets`) in a scrolling frame whose pages are drawn near the view
and dropped far from it, a page opening full size in the lightbox. A format a webview can't play says so with the size.
Anything else binary is one "Binary file · 1.2 MB" line; a file named nothing media is told apart by its first bytes
(`sniffMedia`). Which files (`isBinaryLike`): those git calls binary, and media files whatever git calls them (a PDF of
uncompressed streams diffs as text, a Git LFS file as its pointer), except an SVG with lines, which stays a text diff.

- **Versions** (`mediaSides`): a modified file shows Before (the diff's base) and After (the working tree) side by side,
  stacked on phones; a deleted one its base version; an added, untracked or renamed one the working tree's.
- **Bytes** (`diff/mediaLoad.ts`, one loader per Review): the working tree through `fs.read` of `<repo root>/<path>`,
  the base through `git.show {cwd, rev, path}` at the base's sha; read only while the row is expanded and within a screen
  above to two below the view, three files at a time, in ranges (`readMedia`: a first read of 1 MiB, then 2 MiB each).
  Kept as object URLs until Review closes (`close()` revokes them; past 192 MiB the least recently shown go first). A
  working-tree file is read again when its blob id in the patch changes, and when an untracked file's diff reloads; bytes
  that did not change keep their URL, so a playing video goes on.
- **Sizes** (`sizeVerdict`): up to 32 MiB at once; larger: "Too large to preview (48 MB)" with **Load anyway** up to
  256 MiB.
- **Older hosts** (tf-hostd before 0.9.1): `git.show` answers `unknown_method`, so only the working tree's version shows,
  with a note to update TeleFlock on the host; `fs.read` there reads from the start only, so files over 8 MB are not shown.
- Demo: the kanban agent's worktree has an untracked PNG with transparency, a modified PNG, a deleted one, a WebM video, a
  WAV sound, a two-page PDF and a SQLite file (`src/core/demo/media.ts`).

Tests: `bun test src/features/review/diff/media.test.ts src/features/review/diff/mediaLoad.test.ts`.

## Make it green, rebase and resolve

- Failing checks on the open pull request: **Make it green** next to "merge anyway". The worktree's
  agent runs omp's bundled `/green` through `agent.slash` (omp's composer runs the command: it
  watches the CI runs of HEAD, reads the failing logs, fixes, pushes and repeats until they pass).
  `agent.prompt` is not used: it would send the text `/green` to the model. Needs TeleFlock's bridge
  in that omp (it lists `green` among the session's commands).
- GitHub reports conflicts (`mergeable: false`, `mergeState: DIRTY`) or the branch behind its base
  (`BEHIND`, where the repo requires up-to-date branches; hosts ≥ 0.7.0 send `mergeState`/`baseRef`):
  **Rebase onto origin/<base> and resolve** sends `rebasePrompt` with `agent.prompt`. A GitLab merge
  request's status arrives in the same words (hosts ≥ 0.10.0), so the same offers hold, worded for GitLab.
- The agent: a live omp agent of the workspace, an idle one first; else the most recently parked omp
  agent whose worktree (or cwd) is this checkout. A parked agent is resumed first (`resumeAgent`),
  then asked once it is connected, idle and (for `/green`) has its bridge (`whenAgent`, 2 min).
- Progress (one strip in the PR card, per worktree, in memory on this device): Resuming… → Sending… →
  starting → working (with its live line, Watch) / asking you (Answer) → checks running after its push
  / GitHub (GitLab) re-checking after a rebase → All checks pass / up to date (✓, dismiss), or stopped with
  checks still failing / still not mergeable, or the error. A sent request whose turn never shows up
  counts as stopped after 30 s. Buttons come back once a run is done, stopped or failed.
- Demo host: the hero branch's first CI run fails after its PR is created (Make it green runs a
  scripted `/green` turn, then CI passes), and reconnect's draft PR #142 conflicts with main (the
  rebase prompt runs a scripted rebase turn, then it is mergeable).
