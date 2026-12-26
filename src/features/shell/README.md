# features/shell (owner: FrontShell)

The app frame: desktop chrome (title bar, sidebar, split view, ambient glow), mobile shell
(bottom nav, sheets, edge-swipe back, pull to refresh), global keyboard map and the shortcuts sheet.
`src/app/App.tsx` mounts it; routing is FrontCore's `navigate`/`useRoute` from `@/core`.

## Public API (stable)

```ts
// @/features/shell/haptics
export type HapticKind = "tick" | "select" | "success" | "warning" | "heavy";
export function haptic(kind?: HapticKind): void;           // Android plugin via core when present, else navigator.vibrate, else no-op

// @/features/shell/PullToRefresh
export function PullToRefresh(props: { page: string; onRefresh?: () => Promise<unknown>; children: ReactNode; className?: string }): JSX.Element;
// default onRefresh = refreshAll(); `page` opens again where it was left (scrollMemory.ts). The shell already wraps scrolling phone screens; only use it for your own nested scrollers.

// @/features/shell/MobileHeader
export function MobileHeader(props: { title: ReactNode; subtitle?: ReactNode; back?: boolean; actions?: ReactNode }): JSX.Element;
// sticky, safe-area aware top bar for mobile screens (back = `goBack`, also the edge swipe's: history back, else the
// page's parent (`parentRoute` from `@/core`: Flock Wrapped → Usage) or the board).

// @/features/shell/MoreView
export function LinkRow(props: { id: keyof typeof VIEWS }): JSX.Element; // a phone row opening a page (icon, label, description from VIEWS): More's list, Usage's Flock Wrapped

// @/features/palette/registry
export interface PaletteCommand { id: string; title: string; group?: string; keywords?: string[]; icon?: ReactNode; shortcut?: string; hint?: string; run(): void | Promise<unknown> }
export function usePaletteCommands(commands: PaletteCommand[]): void; // contribute contextual commands while mounted

// @/features/shell/sheets
export function openSheet(sheet: { title: ReactNode; description?: ReactNode; content: ReactNode; footer?: ReactNode }): void; // bottom sheet on phones, dialog on desktop
export function closeSheet(): void;

// @/features/shell/vocab — one word per lane, state and action; `VIEWS`: label, shortcut, description and icon of
// every page, read by each way to it (sidebar, More, palette, Settings, host cards, the omp area strip, Usage's
// Flock Wrapped entry); `OMP_PAGES`: the omp area's pages (omp settings, MCP servers, Skills & plugins, Accounts) in order.

// @/features/shell/Ticks
export function Ticks(props: { text: string; className?: string }): JSX.Element; // `backticked` spans as inline code (hostd's commands, omp's setting descriptions)
export function splitTicks(text: string): { text: string; code: boolean }[];     // an unpaired backtick or an empty pair stays literal (Ticks.test.ts)

// @/features/shell/OmpArea
export function OmpAreaNav(props: { current: OmpAreaPage; hostId?: string; className?: string }): JSX.Element; // the strip linking omp settings, MCP servers, Skills & plugins, Accounts; with ≥ 2 hosts it ends with "Copy from host…" (src/features/hostSync)
export function OmpAreaFrame(props: { current: OmpAreaPage; hostId?: string; mobile: boolean; children: ReactNode }): JSX.Element;
// the frame each omp-area page renders in (strip + one width, padding and gap), so the strip never moves between them
```

## Layout contract
- Routes are FrontCore's (`navigate`/`useRoute`); `src/app/routes.tsx` maps them to screens.
- Full-bleed screens (session, terminal, review, desktop board and wall, browser) get an `h-full` box and manage their own scroll.
- Focus mode (the session's and the wall's `F`) hides the sidebar and split on desktop; the title bar stays.
- A panel beside the page (`SplitHeaderRow {agentKey}`) names the agent it belongs to: it stays when the page goes on to
  another one, and the name then stands out and leads back. Full screen the name follows the title (`FullTitle`).
- Every other screen is wrapped in the shell's scroll container (phones: `PullToRefresh`, default `refreshAll`;
  desktop: a stable scrollbar gutter, so a page that scrolls sits exactly where one that doesn't would).
  Don't add your own outer scroller or pull-to-refresh; render `MobileHeader` yourself on phones.
- Lists open where they were left, at the same cards, for as long as the app runs (`scrollMemory.ts`). A page is drawn anew
  each time it opens: the shell's containers remember their place by route (`PageScroll`, `PullToRefresh`), and what scrolls
  inside a full-bleed page calls `useScrollMemory(ref, key)` itself (the board's lanes and columns). Coming back keeps up
  with a list that is still filling, until somebody else scrolls it (the person, a link to a row). On phones a tap on the
  tab one is on goes back to its top.
- A phone's soft keyboard (`softKeyboard.ts`) is on `<html>` as `data-kb="open"`, and `data-composing` while it types into a
  session's composer: `kb:` and `composing:` styles step aside for it (`src/design/README.md`). Tests: `softKeyboard.test.ts`.
- The phone bottom nav is in-flow below the view (never overlaps content). Pushed screens keep their parent tab
  lit: everything opened from More (Hosts, Settings, Usage and its Flock Wrapped, Activity, Automations and the omp
  area) lights More. A sub-page (`parentRoute`: Flock Wrapped in Usage, a page of Settings) lights its parent in the
  desktop sidebar, and phones slide to it as a push and back from it as a pop.
- `prefetchViews` (`src/app/routes.tsx`) warms the screens a tap away once the first one is up, one per idle
  period: session, board / Flock, inbox, Dispatch, terminal, Settings, then the omp area (MCP servers, Skills & plugins, Accounts, omp settings).
- Toasts keep clear of `[data-toast-anchor]` elements (`src/design/ui/Toast.tsx`): on phones anything along the
  bottom (tab bar, Flock "+", a session's composer dock, Dispatch's composer); on desktop only what runs under the
  stack's column (a session's composer and its open question, Dispatch's composer). An anchor that appears without
  a resize or route change calls `toastAnchorsChanged()`; floating bars may instead publish `--tf-toast-lift`.

Mounted once globally by the shell: FrontOps dialogs (`NewWorktreeDialog`, `NewAgentDialog`,
`PastSessionsDialog`), FrontBoard `AnswerNextHud`, the command palette, the notification center,
the host editor (`useUi().dialog.kind === "hostEditor"`), the "make this host like another" dialog (`kind: "hostSync"`,
`src/features/hostSync`), the shortcuts sheet (`kind: "shortcuts"`) and the toaster.

## Desktop sidebar
Top to bottom: **＋ New task** (`D`, opens Dispatch) · Open folder and Past sessions, side by side at every width (in the 64 px
rail their icons, one above the other; drag the right edge to resize, double-click resets) · nav rows
Board · Inbox (badge = needs plus decided-for-you count, sunset while something needs
you, calm neutral with only decisions; dot = unread updates) · Pull requests (when a host has them) · one row of icon-only
buttons under them: Activity · Usage (Flock Wrapped opens from it, and Usage stays lit while it is open) · Automations · Wall ·
Browser (not on Android), evenly spread across the width (fits at the 220 px minimum; each has the view's tooltip with its key,
`aria-label` = the view's label, `aria-current` and a tinted accent pill when active; in the 64 px rail they stack in a column
like the other icons) · WORKSPACES tree (all remaining height) · footer ⚙ Settings + collapse. Labels, keys and
tooltips come from `vocab.ts`. New worktree (`N`) and New agent start from the palette, a repository's + and a worktree's menu.
Hosts are not in the sidebar: the title bar's host pill (`HostPill`, `TitleBarParts.tsx`) is the one
place for them. Its menu has a row per host (colour swatch · name · latency, with CPU, RAM and disk while online; ✓ when
the flock is filtered to it): clicking filters to that host (again: back to all hosts), a host that isn't online shows its
phase and verb (Connect / Retry / Sign in / Verify) and clicking runs it; below: Connect/Disconnect and Edit for the filtered host,
Add host…, Manage hosts (Ctrl 5).

**Live host load in the title bar** (`BarStatus`, `TitleBarParts.tsx`): the free room between the host pill and the actions
(`TitleBar`'s `room`, a query container `/bar`) shows how loaded the hosts are, then the global heartbeat. Per online host a
colour swatch and its metrics in their order (`features/hosts` `hostMetrics`: cpu, ram, disk, load, swap, io, traffic,
temperature), as many as fit its share of the room; what doesn't is in its tooltip with everything else. Filtered to a host:
that host; "All hosts": the first online one plus "+k", three side by side where there is room (hosts keep their own order so
numbers never swap places). `BESIDE` says from which width the meters, the heartbeat and its words show beside the numbers:
CPU, memory and disk of every host shown come first. Figures keep the room of their widest: no layout shift. A host that isn't
online shows no numbers (a filtered one that is down says "‹name› offline"). Click opens Hosts. The sparkline and bars animate
only in Lively with the window active (the design system's motion gates), so reduced motion / Calm just jump. What the metrics
leave free drags the window.

**Multi-selection.** Ctrl/⌘-click on an agent row toggles it in the selection (the board's `useBoard.picked`, so the board's
cards and its floating SelectionBar show the same set) without opening it; Shift-click selects the range from the anchor
(the row last clicked plainly or toggled) to the row in the sidebar's visible order (`visibleAgentKeys`: the rows in the DOM, so
collapsed repos are skipped), replacing the selection; Ctrl/⌘+Shift-click adds the range. A plain click clears the selection
and opens the agent. Esc clears it (capture phase, so it wins over the session's stop-turn Esc; not while typing or an overlay
is open). Selected rows are accent-tinted with `aria-selected`; panes and workspace rows never join. Right-click on a selected
row with 2+ selected opens the bulk menu ("N agents selected": Mark N done with the Undo toast, Reopen N, Stop N turns, Mute/Unmute N,
Clear selection; no "open in split", the split shows one session); right-click on a row outside a selection replaces the
selection with that row and shows the single-agent menu. Agents that vanish leave the selection. The pure range/toggle logic is
`src/features/board/selection.ts`.

**Hover cards.** Resting the pointer (or keyboard focus, or Ctrl/⌘+I) on an agent row opens its hover card beside the
sidebar: everything about the agent and omp's tiny model's summary (`features/peek`, architecture §6.30). Agent rows
leave out their native tooltip where the card is.

**WORKSPACES tree.** Repo → worktree/folder → its agents and shells. A worktree or folder with exactly one row (one agent,
or one shell: `soleRow` in `sidebarTree.ts`) takes one line: an agent's name, or for a shell the worktree's (branch, else
label), with the other muted after it (left out when both say the same, `sameName`), the uncommitted count
●N, and the pane's state; clicking opens the pane. Two or more rows keep the worktree row with its panes under it (the
worktree row's click opens Review, as before). What is muted takes the room that is left and goes first (`SpareText`); an
agent's name gives way in its middle (`CutName`: "harden-ssh… -careful"), since the names of related tasks differ at their ends.

**Right-click menus** (long-press on touch): every option is on the row of what it applies to, and nowhere else.
- A repository's folder (`RepoActionsMenu`): New task (its Dispatch thread), New worktree, New agent here, New shell here (both
  in the main checkout, opened when it isn't), Past sessions….
- A worktree or plain folder (`WorkspaceActionsMenu`): New agent here, New shell here, Review, Past sessions…, Rename…, Remove
  worktree…, Close workspace; with two or more tabs also each tab's Rename tab… and Close tab (a tab has no row).
- An agent or a shell: its own (open, answer, beside, Review, Mark done / Close). Where it shares its worktree's row, that one's
  are its last entry, the submenu Worktree (Workspace for a checkout that is no worktree).

Elsewhere a right-click opens nothing: the web view's own menu (Back, Refresh, Save as, Print) shows only on text fields, selected
text, links, pictures, players and terminals (`guardNativeMenu`, `nativeMenu.ts`; in the desktop app's builds, not in a browser
or `tauri dev`).

## Keyboard (desktop, spec §6)
`SHORTCUTS` in `keyboard.ts` feeds the `?` sheet and is built from `vocab.ts` (`ACTIONS`, `VIEWS`, `SEND_KEYS`);
the sheet ends with the glossary's Terms.
Global: `Ctrl+K` palette · `Ctrl+J` answer next · `Ctrl+1…8` board/inbox/activity/usage/hosts/settings/automations/omp
settings · `Ctrl+\` split · `Ctrl+B` sidebar · `D` new task · `N` new worktree · `?` shortcuts · `Esc` close overlay →
leave focus mode → stop turn. Message boxes: `Enter` send/steer · `Shift+Enter` newline · `Alt+Enter`
follow-up while the agent works; multi-field forms submit with `Ctrl+Enter`.
Where a global key works (`keyboard.ts`, tested): Ctrl+K and Ctrl+J everywhere. The views', the split's and the sidebar's
close the palette or Answer next and do their work; under any other dialog they do nothing, so the page stays put behind it
(a full-screen viewer goes with its page: the views' work there). A terminal leaves Ctrl+K, Ctrl+1…8 and Ctrl+\ to the app
(`leavesTerminal`); everything else is its shell's.
Board-local keys (`J/K`, `H/L`, `Enter`, `A`, `T`, `X`) belong to the board; session keys (`Esc` stop turn,
`1…9`, Other = N+1, `Alt+↑/↓` the agent's previous / next message, `Alt+Shift+↑/↓` the user's) to the session. Global
single-key shortcuts are ignored while typing in inputs and while a menu or a list is open, which takes letters itself. A
control inside a card keeps `Enter` and `Space` from the card and lets every other key through (`ownPress`, `@/design`).
