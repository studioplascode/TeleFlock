# features/terminal (owner: FrontTerminal)

The real terminal escape hatch: xterm.js (WebGL, falls back to DOM) attached to herdr panes through
`term.open` / `term.resize` / `term.scroll` / `term.close`, frames from `termBus`, input via `core.termInput`.

## Public API (stable)

```ts
// src/features/terminal/TerminalPane.tsx — embeddable (split view, session, Wall tile)
export function TerminalPane(props: {
  hostId: string;
  target: TermTarget;            // from @/core/gen
  mode?: TermMode;               // "control" (default) | "observe" (read-only, shows the driver's grid, never resizes)
  compact?: boolean;             // Wall tiles: tiny font, no chrome, no banners, no input
  takeover?: boolean;            // initial open evicts another client's input lease (default false)
  autoFocus?: boolean;           // focus xterm as it opens (default: !compact && mode === "control"); attaching again never takes the focus from a text field
  className?: string;
  onOpened?: (opened: TermOpened | null) => void; // termId/paneId once open; null on close
  onPhase?: (phase: TermPhase) => void; // idle | opening(held keys) | live(silent?) | closed(reason) | error(ApiError)
  handleRef?: Ref<TerminalHandle>;
  onModeChange?: (mode: TermMode) => void; // enables "Watch" on the busy/taken-over banner and "Take control" on the observe ribbon
}): JSX.Element;

export interface TerminalHandle {
  send(data: string): void;      // raw input (respects observe mode)
  focus(): void;
  fit(): void;
  reopen(takeover: boolean): void;
  readonly termId: string | null;
}

// src/features/terminal/TerminalView.tsx — the full route view (#/terminal/:hostId[/:target]).
// Desktop: a "Running panes" list (PaneList.tsx) beside the terminal — every pane of the host, by workspace and tab.
// Phones: the bare route (no pane or agent) is the Terminal tab's "Attach to…" chooser (TerminalChooser.tsx):
// agents in lane order with status orbs, then shell panes of online hosts.
export function TerminalView(props: { hostId: string; paneId?: string; agentId?: string }): JSX.Element;

// src/features/terminal/panes.ts — how every pane list (terminal, sidebar, palette, workspace menus, chooser) names panes
export interface PaneRef { ws: Workspace; tab: Tab; pane: PaneInfo }
export function hostPanes(workspaces: readonly Workspace[]): PaneRef[]; // workspace order, then tabs, then panes
export function paneName(pane: PaneInfo): string;   // a program (`vim`, `bun`) unless the title names it, else title, shell, folder, id
export function paneDetail(pane: PaneInfo, home?: string, base?: string): string; // hidden process · folder (`~`, `./sub` under `base`, nothing at `base`)

// src/features/terminal/lastTerminal.ts — what the phone Terminal tab reopens (persisted, `tf.terminal.last`)
export const useLastTerminal: UseBoundStore<{ last: TermSpot | null; lastSession: { hostId; agentId } | null; tabRoot: string | null; … }>;
export function terminalTabTarget(): TerminalRoute | null; // last terminal (agent preferred) → last session's agent → null (chooser); stale memory falls through
export function terminalRouteKey(r: { hostId; agentId?; paneId? }): string;

// src/features/terminal/useLocalhostUrls.ts — for PreviewButton (FrontOps)
export interface LocalhostUrl { url: string; host: string; port: number; seenAt: number }
export function useLocalhostUrls(hostId: string, termId: string | null | undefined): LocalhostUrl[]; // newest first, ≤ 6
```

Everything is also re-exported from `src/features/terminal/index.ts`.

## Behaviour notes
- `scrollback: 0`; wheel / PageUp / PageDown → `term.scroll` (herdr host scrollback; `docs/research/herdr.md` §6).
- `closed` events show a banner with the reason and **Reattach** / **Take over** (+ **Watch** with `onModeChange`) actions;
  a busy lease offers **Take over** / **Watch** / **Retry**.
- Reopens automatically when the host goes back to `online`.
- Keys typed (or pasted) while it attaches are kept in order, up to 64 KB, and go in once it is attached; the overlay
  counts them. When it doesn't attach, or it was more than that, none of them goes in (half of it could be another
  command) and a toast says so (`session.ts`, `session.test.ts`).
- Something typed or scrolled that no frame comes back for: after 0.7 s the pane is asked to repaint (a resize to the size it has,
  which herdr answers with a full frame also at a prompt that echoes nothing); still nothing after 1.5 s, the chip says
  "forge isn't answering" until the next frame. A pane left alone is never called silent.
- A box too small for a usable grid (< 10 cols or < 2 rows: a closing split's exit animation squeezes it to zero
  width) keeps the current grid and never resizes the pane. A control resize sizes the real PTY and herdr keeps it
  after the client lets go, so a collapsed size would leave the agent re-wrapped at 2 columns for every later viewer
  (observers, such as a Wall tile, show the pane at its driver's size).
- Observe: frames come at the pane's own PTY grid (hostd attaches at it and re-attaches when the driver resizes the
  pane), and the view only scales that grid (`observeScale.ts`): the full view shows all of it (shrunk to fit, centred,
  never above the font size), a Wall tile fills its width and keeps the bottom rows (latest output, an agent's editor).
  Window, sidebar or DPR changes never reopen the observer or reach herdr.
- Font size comes from `useSettings().terminalFontSize`; pinch-zoom (mobile) and Ctrl +/−/0 (desktop) persist it.
- Font (every surface, `TERM_FONT_FAMILY` in `theme.ts`): bundled Fira Code (`@fontsource-variable/fira-code`, OFL,
  `src/assets/fonts/fira-code/LICENSE`), then bundled Symbols Nerd Font Mono (Nerd Fonts v3.5.1 symbols-only, MIT + icon-set
  licenses in `src/assets/fonts/symbols-nerd-font/`) restricted by `unicode-range` to the Nerd Font Private Use Area, so
  omp's `symbolPreset: nerd` icons render; other symbols fall back to system symbol fonts. Ligatures are off (the WebGL
  renderer draws cell by cell; the DOM renderer matches). All faces of both fonts are loaded up front (`loadTermFonts`);
  the first paint waits ≤ 120 ms for them, and any terminal-font face that lands later re-measures the cells and clears
  the WebGL texture atlas so fallback glyphs (tofu) never stay cached. WebGL draws box drawing / block elements itself
  (`customGlyphs`) and squeezes over-wide fallback symbols (`rescaleOverlappingGlyphs`).
- Renderer: WebGL by default; the context menu switches to xterm's DOM renderer (per device, `localStorage["tf.terminal.renderer"]`). Board tiles (`compact`) always use the DOM renderer.
- Keys inside the terminal go to the pane, except Ctrl+K, Ctrl+1…8, Ctrl+\ (closes the terminal beside a session, which it
  opened) and Ctrl+Shift+(not C/V), which are the app's (`leavesTerminal`, `features/shell/keyboard.ts`).
- Mode is always visible: control = purple liveness, observe = cyan liveness + a "Read-only" ribbon (it replaces the
  mobile extra keys). Phones label the toggle "Type" / "Watch". The status chip collapses to its orb while live and re-expands on every state change / hover;
  the orb's activity pulse is the only output indicator (no per-frame flash: frames arrive ~10×/s while omp streams).
- Phone Terminal tab: reopens the last terminal attached (remembered when a pane goes live), else the agent of the last
  session viewed, else the chooser; tapping it again on a terminal returns to the chooser. The screen the tab opened has
  no back chevron (it is the tab's root; `tabRoot` clears once you leave the terminal routes).
- "New shell" everywhere (the chooser's row per online host, the pane list, a workspace's menu and the palette):
  `openNewShell` pushes `#/terminal/<host>?shell=<nonce>` at once (the router ignores the query) and TerminalView opens the
  shell from the in-memory request, so the terminal shows, and takes keys, while the host still makes it. Attached again
  (reconnect, mode toggle) it is that same shell. Back returns where it came from, a reload shows the bare route.
- Keyboard focus draws an inset accent ring.
- `localhost:PORT` links in the output are clickable: they open a preview tunnel (`@/features/preview` store), then the
  browser (desktop) or the in-app preview sheet (mobile).
- Mobile extra keys: Esc/Ctrl/Alt pinned, the rest scrolls with edge fades; Ctrl/Alt tap = next key, double-tap or
  long-press = lock (haptic tick/select/heavy). Dimmed while detached. The row ends with Paste and an image button
  (picker for `image/*` and `video/*`, several at once) that pastes the picked files' host paths (below).
- Input-method commits on Linux (`imeCommit.ts`): WebKitGTK inserts text an input method commits without a
  preedit (an IBus/Fcitx engine such as a voice-input one, an emoji spelled for a synthetic keystroke) with a
  `compositionend` but no `compositionstart`, and xterm then sent the commit followed by its textarea's stale
  contents. Such a commit is taken in the capture phase: sent once through `term.input`, the textarea put back as
  it was. Compositions that start as usual stay with xterm.
- Images and videos reach the pane as their **host paths**, the way a native terminal pastes a dropped file
  (control mode only; any pane). Sources: a paste whose clipboard has image/video files or a bitmap and no text
  (Ctrl+V and the webview's own paste are caught in the capture phase before xterm's listener; the context menu's and
  the extra keys' Paste read `navigator.clipboard.read()`, falling back to `readText()`), a drop (overlay
  "Drop to upload…"; other files are refused with a toast and never open in the webview; observe shows a no-drop
  cursor), and the phone image button. Each paste / drop / pick is one batch (`termUploads.ts`): its files go to
  the host one after another through `@/core/upload` (`upload.*`, `<hostd home>/uploads/<day>/<name>`), a pill top
  right shows the name (or "N files") and percent, × cancels every batch (nothing is pasted). Then the paths go in as
  ONE bracketed paste (`mediaPaste.ts`): bare when plain, `'…'` otherwise, `"…"` (with `\ " $ `` ` escaped) when the
  path has a `'`; space-separated, plus a trailing space so the next drop stays apart. That is what both POSIX shells
  and omp's paste parser (pi-tui `extractImagePastePathsFromText`) read back, so omp attaches the images (a chip
  `#1`, a contact sheet for a video) and a shell gets the text. The paste goes straight to the session, not through
  `term.paste()`: herdr's re-rendered frames never carry the pane's DEC 2004 state, so xterm's own paste always sends
  bare keystrokes; herdr unwraps a complete bracketed paste from an attached client and wraps it again only when the
  pane's program turned bracketed paste on. Text on the clipboard keeps the plain text paste. Empty files and files
  over 2 GiB are left out (toast); a failed upload ends its batch (toast) and the files that arrived are pasted; not
  attached at the start → toast; detached by the end → toast with **Copy path**. A new attachment (pane, mode,
  host) or unmount cancels running uploads.
- TerminalView shortcuts: Ctrl+Shift+M mode, Ctrl+Shift+T new shell, Ctrl+Shift+[ / ] previous/next pane, ←/→ in the pane tabs.
- Existing panes are never hidden behind "New shell": the desktop view lists every running pane of the host (shells and
  agents, including panes opened in herdr's own TUI; agents show their name, orb and state) grouped by workspace and tab,
  with a host picker when there are several hosts. Picking one attaches to it (`TermTarget{kind:"pane"}`); only the
  per-workspace `+` and the list's "New shell in …" button create panes. The list toggles from the tab row (per device,
  `localStorage["tf.terminal.paneList"]`) and is always open on the bare route, which attaches the pane used last on that
  host while it still runs, else herdr's focused pane. Ctrl+Shift+[ / ] step through every pane of the host.
- Pane names come from `PaneInfo.process` (hostd: herdr `pane.process_info` once per pane terminal, then `/proc` on Linux,
  see `crates/tf-hostd/src/state/procs.rs`): a program in the foreground (`vim`, `top`) names the pane unless its title
  already does; an idle shell goes by its title, else the shell name. The same naming is used by the sidebar shell rows
  (under each workspace, three then "N more"; a ✕ on hover; right-click: Open terminal / Open beside / Close), the workspace
  menus ("Open shell …" / "Open <agent>'s terminal" per tab), the palette ("Shell · <name> · <workspace>") and the phone
  chooser (workspace › tab · process · folder; a ✕ per shell).
- Search: Ctrl+F (or context menu / palette "Terminal: Find on screen" / `handle.openSearch()`) opens a find bar (`@xterm/addon-search`): Enter / Shift+Enter next/prev, match count, case toggle, Esc closes. It searches the visible screen (scrollback is 0); scroll to bring older output into view.
- Tab strip: right-click / long-press a tab → Rename tab… (`tab.rename`), Close tab, Close shell <name> (shell panes only).
- What is being closed (`useGoingAway`, `features/workspace/workspaceActions.tsx`) says so in the pane list, the tab strip
  and the chooser until the host has answered.
- Close (sidebar shell rows, tab strip, phone chooser) is the one Close of `features/workspace/workspaceActions.tsx`
  (architecture §3.5 "Closing"): it closes at once when nothing runs there, else asks once naming what runs ("npm run dev
  is running here" / "Stop it and close?"), and never shows herdr's worktree groups: a repository's main checkout closes
  alone, its worktrees stay open. An agent's own pane is closed from its card (Stop, Mark done), never here.
- herdr's server is not there (`features/hosts/herdrHealth.ts`): when the host's `herdrHealth` is not up, or the attach error
  matches `failed to connect to server` / `Is herdr server running` / `server_not_running` / `no herdr server is reachable`,
  `PaneOverlay` says "herdr isn't running on forge" with the status text ("Starting it again in 12s"), **Restart herdr** and
  **Retry**, never the raw socket error (a server that only does not answer leaves an attached pane alone). The chip reads
  "herdr down". The pane reattaches by itself when a server instance answers again (`herdrHealth.epoch` changes while `up`).
