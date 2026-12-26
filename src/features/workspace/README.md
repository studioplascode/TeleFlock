# features/{worktree,workspace,review,preview,history} (owner: FrontOps)

herdr actions and the ship flow. Everything talks to the host through `@/core` (`core.host(id).call`)
and renders with `@/design`.

## Public API (stable)

```ts
// Dialogs — mount once (the shell does); each renders while useUi().dialog.kind matches.
// @/features/worktree/NewWorktreeDialog   kind "newWorktree" { hostId?, cwd? }
export function NewWorktreeDialog(): JSX.Element | null;
// @/features/workspace/NewAgentDialog     kind "newAgent" { hostId?, workspaceId? } — also hosts the confirm/rename overlays
export function NewAgentDialog(): JSX.Element;
export function openNewAgent(opts?: { hostId?: string; workspaceId?: string; mode?: "workspace" | "folder"; openFolder?: boolean }): void;
//   "Open folder" = openNewAgent({ hostId, openFolder: true })  (folder browser, agent off → workspace.create)
// @/features/history/PastSessionsDialog   kind "pastSessions" { hostId? }
export function PastSessionsDialog(): JSX.Element | null;
export function openPastSessions(opts?: { hostId?: string; cwd?: string; workspaceId?: string }): void;

// @/features/workspace/workspaceActions
export interface WorkspaceAction {
  id: "review" | "newAgent" | "newShell" | "newWorktree" | "pastSessions" | "rename" | "close" | "removeWorktree"
    | `renameTab:${string}` | `closeTab:${string}` | `closePane:${string}`;
  label: string; icon: LucideIcon; description?: string /* menu tooltip, from ACTIONS */; danger?: boolean; group: "create" | "manage" | "tabs" | "danger";
  section?: string;                     // tab label for per-tab actions
  run(): Promise<void>;                 // owns its confirms/toasts/errors; never rejects
}
export function workspaceActions(hostId: string, ws: Workspace): WorkspaceAction[];   // pure
export function WorkspaceActionsMenu(props: { hostId: string; workspace: Workspace; children: ReactNode; mode?: "dropdown" | "context"; home?: string; leading?: ReactNode; leadingPanes?: readonly string[] }): JSX.Element;
// context mode: `leading` items first (the sidebar's folded one-pane row puts its pane's own actions there), then the workspace's under a "Worktree · label" heading; `leadingPanes` pane ids' openPane/closePane entries are dropped as already covered.
export function openReview / newAgentIn / newWorktreeFrom / revealPastSessions / newShell / renameWorkspace / closeWorkspace / removeWorktree: (hostId: string, ws: Workspace) => Promise<void>;
export function renameTab(hostId: string, tab: Tab): Promise<void>;
export function closeTab(hostId: string, ws: Workspace, tab: Tab): Promise<void>;   // group-close refusal → toast with "Close workspace…"
export function closePane(hostId: string, pane: PaneInfo): Promise<void>;
export function useGoingAway(hostId: string, id: string | undefined): boolean;   // this pane, tab or workspace is being closed from here, or the worktree in this folder (`id`: its path) removed: its row or button says so
// The cards a removed worktree takes off the board (hostd ≥ 0.9.6, else none): agents in the workspace that closes, parked Done
// cards that ran in it (not ended or moving ones); removeWorktree's confirm and Cleanup's removeOne name them (workspaceActions.test.ts).
export function cardsLeaving(hostId: string, t: { workspaceId?: string; path: string }): AgentView[];
export function cardsLeaveSentence(cards: readonly { id: string; name: string; kind: string }[]): string | null;   // Past sessions named only for omp cards

// @/features/worktree/FanOutDialog       kind "fanOut" { hostId?, cwd?, prompt?, handoff?: { draftKey, text } }
export function FanOutDialog(): JSX.Element | null;   // N worktrees fanout/<slug>/<variant>, agents <slug>-<variant>; finishes on the board with q = slug
// "Use the best of these" (hosts with HostInfo.bestOf, ≥ 0.10.0; remembered per host with the judge's model and thinking, draft
// "fanOut.bestOf"): once every variant runs, `fanout.bestOf` with their branches, folders, agents and models; tf-hostd waits for
// them, then starts the judge in fanout/<slug>/best (named by worktree/bestOf.ts judgeName, tf-hostd's rule). With variants failed
// it waits for a retry, "Compare N" or any way out of the dialog (board button, Esc, ✕, backdrop), which all register it over the
// variants running (a refusal: a toast); variants retried after Compare join it once they run. Its row shows tf-hostd's answer
// (waiting with Cancel, a judge that already started, failed, cancelled) and names variants that ran too late to be judged.
// `handoff` (Dispatch's Fan out button): that draft's text is cleared once a variant got the task, if it still holds `text`.
export function parseFanOutBranch(branch?: string): { slug: string; variant: string } | null;

// @/features/workspace/shared — what every feature uses while a host takes its time
export function confirmAction(words: ConfirmWords, later?: Promise<Partial<ConfirmWords>>): Promise<boolean>;   // `later` rewords the open confirm once the host said more (`confirmLabel: null`: nothing to confirm after all); it may be confirmed before
export function useHostQuery(hostId, method, params, opts?: { keep?: boolean }): HostQuery<Result>;   // `keep`: the last answer (24 kept in memory) shows at once when a view asks the same again, and stays beside the error when that fails (hostAnswers.ts, tested)
export function RefreshNote(props: { query: HostQuery<unknown>; polled?: boolean; className?: string }): JSX.Element | null;   // beside a kept answer: "From 4m ago · refreshing…", or "Couldn't refresh" with Retry

// Templates (Settings.templates): picker + "Save as template" live inside AgentFields (New worktree / New agent);
// helpers in workspace/shared/templates.tsx (applyTemplate, matchingTemplate, saveDraftAsTemplate).
// Agent options (workspace/shared/AgentOptions.tsx): <AgentOptions summary={chips} defaultOpen?>{<AgentOptionsSection title note? action?>…}</AgentOptions>,
// a collapsed "Agent options" box whose header shows each section's chip; in AgentFields (New worktree / New agent),
// each Fan out variant and the automation editor (Dispatch: "More agent options" dialog). Sections: model presets
// (features/agentRoles ModelPresetsSection, below); the agent's own
// model roles + fallback chains (features/agentRoles AgentRolesSection → AgentSpec.roleModels / fallbackChains; the
// launch preview then adds `--config <tf-hostd home>/agent-config/<this agent>.yml`, and an own `default` role replaces
// `--model` / `--thinking`); decide for me (features/autoAnswer AutoAnswerSection: Host default · Off · On with the wait
// and "only while no app is connected" → AgentSpec.autoAnswer / AutomationDraft.autoAnswer; `toAgentSpec(draft, decides)`
// sends it only when set and the host has decide for me (`HostInfo.autoAnswer`), an older tf-hostd's section says to update).
// Templates carry neither roles nor decide for me: applying one keeps them, Save as template leaves them out.
// Model presets (Settings.modelPresets, saved on this device; features/agentRoles presets.ts + ModelPresets.tsx): the main
// model, thinking, own roles and fallback chains under a name. ModelPresetsSection {hostId, value, onApply, session?}: the
// saved presets as chips (click applies all four through `withPreset`, which also clears a selected template; ⋯ Rename… /
// Delete with Undo), "Save as preset…" (name prefilled by `suggestPresetName`, e.g. "opus-5 everywhere"; off at 32 presets,
// with nothing set, when the fields already are a preset, or while a role or chain is invalid), "One model for every
// role…" (a model + level: the main model and every chat role the host or the launch names, `everyRole`; model kinds and
// chains stay) and, beside the heading, "Reset all" (the empty preset plus the host's decide for me; plan mode stays). A
// change that replaced something of the user's toasts with Undo. The AgentFields header chip names the matching preset
// instead of the roles count. Settings → New agents (features/settings/ModelPresets.tsx) lists them with what they set
// (roles grouped by model, chains), Rename and Delete. Tests: `bun test src/features/agentRoles` (presets.test.ts).
// Demo (`src/core/demo/engine.ts` settings): "Opus everywhere" (opus-5 · high for the main model and every chat role, no
// fallback away from Anthropic: the one-model cyber review) and "Cheap subagents" (task / smol on luna, Anthropic falls
// back to GPT-5.5).
// Branch/agent slugs from free text: workspace/shared/slug.ts (slugify, slugFromPrompt), used by Fan out and Dispatch.
// AI naming (omp's tiny model via @/core ai.ts; marks/buttons in workspace/shared/ai.tsx), each with its deterministic fallback:
//   New worktree: "Name it from the task" (new branch, empty name) → suggestBranch at Create (worktree/autoName.ts dedupes
//   vs existing branches; fallback baseSlug), agent name → suggestAgentName (fallback: from the branch);
//   New agent: suggestAgentName placeholder, used on Start (≤ 2 s wait); Fan out: suggestBranch for the untouched slug;
//   Rename workspace / session: "✨ Suggest" → suggestTitle; Save as template: name prefilled by suggestTemplateName.
//   promptText({ suggest?, prefill? }) in shared/overlays.tsx carries the last two.
// Review shows a "Compare" sibling switcher (review/FanOutSiblings.tsx) for fanout/* branches, with the fan-out's best of
// (worktree/BestOfChip.tsx: useBestOfs lists them, again every 10 s while one waits; Cancel while it waits; the trophy only on a
// worktree tf-hostd made for a judge).

// @/features/review/ReviewView           route #/review/:hostId/:workspaceId[?file=<path>]
export function ReviewView(props: { hostId: string; workspaceId: string; file?: string }): JSX.Element;

// @/features/preview
export function PreviewButton(props: { hostId: string; port: number; label?: string; size?: "sm" | "md"; className?: string }): JSX.Element;
export function PreviewList(props: { className?: string }): JSX.Element;
export function PreviewSheet(props: { tunnel: TunnelInfo | null; onClose(): void }): JSX.Element;   // phone-sized layout's in-app preview (iframe)
// Android app: its own window (plugin open_preview, no IPC); phone-sized layout: sets the sheet's tunnel; desktop: system browser.
export function showPreview(tunnel: TunnelInfo, mobile: boolean, sheet: (t: TunnelInfo) => void): void;

// @/features/worktree/FolderBrowser       remote folder picker (fs.home / fs.list, git badges, keyboard); its filter goes with it (key it by host)
export function FolderBrowser(props: { hostId: string; mode: "repo" | "folder"; value?: string; onSelect(p: FolderPick): void; onConfirm?(p: FolderPick): void; initialPath?: string; autoFocus?: boolean; className?: string }): JSX.Element;
```

## Behaviour notes
- Worktree failures map to fixes (`shared/errors.ts`, tf-hostd codes `untrusted_repo`, `branch_in_use`,
  `branch_exists`, `path_exists`, `dirty_worktree`, `group_close_required`, plus raw herdr/git messages):
  trust-repository confirm, "use existing branch", "branch off it instead", another path, open the existing checkout.
- One Close (`runClose`, `closeShell`/`closePane`, `closeTab`, `closeWorkspace`; architecture §3.5 "Closing"): `*.closeOrAsk` closes
  at once when nothing runs, else one plain confirm naming what runs ("npm run dev is running here" / "Stop it and close
  bash?"), then `stop`. A main checkout closes alone; its worktrees stay. Hosts before 0.10.0 (`unknown_method`) get the
  older confirm-then-close; their group refusal says it needs TeleFlock 0.10.0 or newer on the host.
- Base of a new worktree branch (`worktree/base.tsx`, New worktree + Fan out): the untouched Base select shows the
  host's `defaultBase` (`origin/main`) and sends no `base` (hostd fetches it, forks, drops the upstream); the preview
  shows the fetch and `--base`. Explicit picks (local `main`, HEAD, any branch) are sent. Older hosts without
  `defaultBase` get the shown ref (default branch, else HEAD).
- Keyboard (`shared/useWizardKey.ts`): Ctrl/⌘+Enter does what the primary button of the step does, from any field, in New
  worktree, Fan out and New agent; a held key counts once. A step opens with the focus in its first field (New worktree's
  agent step: in the prompt).
- Long forms say when they open on text from before, and how to begin again (`shared/KeptNote.tsx`).
- Launches (`shared/launches.ts`: New agent, New worktree, Fan out, Past sessions). A launch lives in one store, not in its
  dialog: `startLaunch(spec)`; the dialog shows it (`useLaunchForm` / `useShownLaunch`) and can be left at any moment ("Keep
  working", Esc, ✕, the backdrop). While it stays open: progress, then a success burst and the new agent's session as soon as
  it appears in host state (the pane's terminal after 15 s). Left: a running toast ("Show"), then the outcome, up ("Open
  session") or failed with the host's reason and hint ("Try again…" brings the dialog back with the form as it was sent).
  - A form's drafts are cleared once its launch worked, unless they were changed since. The form is held while its launch is on
    its way, so it can't be sent twice: opening the dialog there again shows the launch, "Start another" goes on to the next
    form of that place (`nth`: draft keys of its own), and its agent names count as taken (`useNamesTaken`).
  - An answer that never came (timeout, connection lost after asking) is no plain failure: the toast says to look on the
    board, and the launch counts as up once the board shows what it asked for (`find`, 10 min).
  - Fan out (`worktree/fanOutLaunch.ts`): one launch for all variants; with some failed it is a failed launch whose retry
    starts only those. Tests: `shared/launches.test.ts`, `worktree/fanOutLaunch.test.ts`.
- An action whose menu or dialog is gone says that it is under way (`toastWhile`: closing, renaming, removing a worktree);
  a second go at the same one only says so again.
- Review: `git.status` + `git.diff` (opened again, the last ones show while the host reads the worktree anew); virtualized diff (unified/split, wrap, per-file collapse, pinned file header,
  intra-line change spans, line-level syntax highlighting in `review/diff/highlight.ts`), refreshes when an agent in
  the workspace finishes a turn. Ship pipeline: commit (or ask the omp agent to write the message via `agent.prompt`
  and read its reply) → push → `gh.prCreate` → checks (polled) → `gh.prMerge` → archive agents / remove worktree.
