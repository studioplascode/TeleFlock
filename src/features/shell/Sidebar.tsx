import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Bot,
  ChevronRight,
  Columns2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Globe,
  History,
  type LucideIcon,
  MessageSquareReply,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RotateCw,
  Sparkles,
  Square,
  SquareTerminal,
  SquareX,
  StickyNote,
  Undo2,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Badge,
  Button,
  cn,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
  CountBadge,
  IconButton,
  isAndroid,
  Kbd,
  ScrollArea,
  Shimmer,
  spring,
  type Status,
  StatusOrb,
  Tooltip,
  useMediaQuery,
} from "@/design";
import {
  type AgentView,
  navigate,
  parentRoute,
  type Route,
  useAgent,
  useAgentKeys,
  useCore,
  useHostIds,
  useHosts,
  useHostStale,
  useInbox,
  useNotifications,
  useRoute,
  useSettings,
  useUi,
  useWorkspaces,
} from "@/core";
import { routeKey } from "@/app/routes";
import type { HerdrState, PaneInfo, Workspace } from "@/core/gen";
import { useDecisions } from "@/features/autoAnswer/hooks";
import { inboxBadge } from "@/features/autoAnswer/review";
import { archiveWithUndo, openAnswerHud, runBulk, setArchived } from "@/features/board/agentActions";
import { useBoard } from "@/features/board/boardStore";
import { type BulkId, bulkActions } from "@/features/board/selection";
import { typing } from "@/features/board/useBoardKeys";
import { useRenameAgain } from "@/features/board/renameAgain";
import { useBrowserLendItem } from "@/features/browser/agentMenu";
import { openNote, takesNote, useTakesNote } from "@/features/notes/editor";
import { usePullsNav } from "@/features/pulls/SetRow";
import { PeekLayer } from "@/features/peek/PeekLayer";
import { usePeekRow } from "@/features/peek/store";
import { retryTurn } from "@/features/session/resume/actions";
import { f5Offer } from "@/features/session/resume/words";
import { lastMessageOffer, undoLastMessage } from "@/features/session/takeback/actions";
import { openNewAgent } from "@/features/workspace/NewAgentDialog";
import { closePane, WorkspaceActionsMenu } from "@/features/workspace/workspaceActions";
import { paneDetail, paneName } from "@/features/terminal/panes";
import { foldedPaneLabel, soleRow } from "./sidebarTree";
import { agentTier, COLUMN_STATUS } from "./status";
import { SIDEBAR_DEFAULT_W, SIDEBAR_LABELS_W, SIDEBAR_RAIL_QUERY, toggleSidebar, useSidebarPeek, useSidebarWidth } from "./sidebarState";
import { ACTIONS, type ActionDef, agentStateId, STATE_SHORT, type ViewDef, VIEWS } from "./vocab";

const ROLLUP_STATUS: Record<HerdrState, Status> = {
  working: "running",
  blocked: "needs-you",
  idle: "idle",
  done: "review",
  unknown: "idle",
};

const COLLAPSED_W = 64;

/** Tooltip body for an action or view: its label, then its one-line description. */
function ActionTip({ def }: { def: ActionDef }) {
  return (
    <span className="flex max-w-60 flex-col">
      <span className="font-bold">{def.label}</span>
      {def.description && <span className="text-mute">{def.description}</span>}
    </span>
  );
}

/**
 * Monitoring views in the nav; Hosts and Settings live in the HOSTS header and the footer, Flock Wrapped in Usage (which
 * stays lit while it is open). The browser runs on a computer only.
 */
const NAV = ["board", "inbox", "pulls"] as const;
/** The rarely-used views: one row of icon buttons under the nav rows (a column in the rail). */
const NAV_ICONS = ["activity", "usage", "automations", "wall", "browser"] as const;

/** `badge`: a count (sunset: something needs you; `calm`: only decided-for-you questions to review). */
function NavItem({ id, collapsed, active, badge, calm = false, unread }: { id: (typeof NAV)[number]; collapsed: boolean; active: boolean; badge?: number; calm?: boolean; unread?: number }) {
  const def: ViewDef = VIEWS[id];
  const Icon = def.icon;
  const dot = !!unread && (
    <span className={cn("size-1.5 rounded-full bg-accent-hi shadow-[0_0_8px_color-mix(in_srgb,var(--color-accent)_90%,transparent)]", collapsed ? "absolute top-1.5 left-2" : "relative")} aria-label={`${unread} unread update${unread === 1 ? "" : "s"}`} />
  );
  return (
    <Tooltip content={<ActionTip def={def} />} shortcut={def.shortcut} side="right">
      <button
        type="button"
        onClick={() => navigate({ name: id } as Route)}
        aria-current={active ? "page" : undefined}
        className={cn(
          "relative flex h-9 w-full items-center gap-3 rounded-md px-2.5 text-sm font-bold transition-colors focus-ring",
          active ? "text-ink" : "text-mute hover:bg-ink/4 hover:text-ink",
          collapsed && "justify-center px-0",
        )}
      >
        {active && <motion.span layoutId="tf-nav-active" transition={spring.snappy} className="absolute inset-0 rounded-md bg-ink/7 shadow-[inset_0_0_0_1px_var(--color-line-2)]" aria-hidden />}
        {active && <motion.span layoutId="tf-nav-bar" transition={spring.snappy} className="absolute top-2 bottom-2 -left-2 w-[3px] rounded-full bg-omp shadow-[0_0_10px_color-mix(in_srgb,var(--color-accent)_90%,transparent)]" aria-hidden />}
        <Icon className={cn("relative size-4 shrink-0", active && "text-accent-hi")} />
        {!collapsed && <span className="relative flex-1 truncate text-left">{def.label}</span>}
        {dot}
        {badge !== undefined &&
          badge > 0 &&
          (collapsed ? (
            <span className={cn("absolute top-1 right-2 size-2 rounded-full", calm ? "bg-ink/45" : "bg-sun-2 shadow-glow-sun")} />
          ) : (
            <CountBadge count={badge} className={cn("relative", calm && "bg-tile-5 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)]")} />
          ))}
      </button>
    </Tooltip>
  );
}

/** A view as an icon-only button (tinted pill when active; its own pill, so none flies between a row and an icon). */
function NavIcon({ id, active }: { id: (typeof NAV_ICONS)[number]; active: boolean }) {
  const def: ViewDef = VIEWS[id];
  const Icon = def.icon;
  return (
    <Tooltip content={<ActionTip def={def} />} shortcut={def.shortcut} side="right">
      <button
        type="button"
        onClick={() => navigate({ name: id } as Route)}
        aria-label={def.label}
        aria-current={active ? "page" : undefined}
        className={cn(
          "grid size-9 place-items-center rounded-md transition-colors pressable focus-ring",
          active ? "bg-accent/18 text-accent-hi shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "text-mute hover:bg-ink/6 hover:text-ink",
        )}
      >
        <Icon className="size-4" />
      </button>
    </Tooltip>
  );
}

/**
 * A workspace's only row folded into its line: the pane's row carries the workspace's name (and its dirty count),
 * and its right-click menu is the workspace's with the pane's own actions first.
 */
interface Fold {
  hostId: string;
  ws: Workspace;
  /** The workspace's name in the tree: branch, else label. */
  branch: string;
  nested: boolean;
  /** This workspace's review screen is open. */
  reviewActive: boolean;
}

/** Left padding of a pane row: hung below its workspace row, or (folded) at the workspace row's own indent. */
function rowIndent(depth: number, fold?: Fold): number {
  return fold ? (fold.nested ? 22 : 8) : 8 + depth * 14;
}

/** The pane's own context menu; folded, the workspace menu with the pane's items on top (long-press on touch alike). */
function PaneMenu({ fold, paneId, items, bulk = false, children }: { fold?: Fold; paneId: string; items: ReactNode; bulk?: boolean; children: ReactNode }) {
  if (fold)
    return (
      <WorkspaceActionsMenu hostId={fold.hostId} workspace={fold.ws} mode="context" leading={items} leadingPanes={[paneId]} leadingOnly={bulk}>
        {children}
      </WorkspaceActionsMenu>
    );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>{items}</ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * Name part of a folded row: the workspace's name, then the pane's own name unless that repeats it, then uncommitted
 * files. The pane's name (an agent's, a shell's) keeps its width, up to 40% of the row, and the workspace's name gives way first.
 */
function FoldedName({ fold, paneLabel }: { fold: Fold; paneLabel: string }) {
  const second = foldedPaneLabel(fold.branch, paneLabel);
  const dirty = fold.ws.repo?.dirty ?? 0;
  return (
    <>
      <span className={cn("min-w-0 truncate font-mono text-[11px]", !second && "flex-1")}>{fold.branch}</span>
      {second && <span className="mr-auto max-w-[40%] shrink-0 truncate text-[10.5px] font-semibold text-mute-2">{second}</span>}
      {dirty > 0 && (
        <Tooltip content={`${dirty} uncommitted file${dirty === 1 ? "" : "s"}`}>
          <span className="shrink-0 font-mono text-[10px] text-warn">●{dirty}</span>
        </Tooltip>
      )}
    </>
  );
}

function AgentMenuItems({ a, open }: { a: AgentView; open: () => void }) {
  const { setSplit } = useUi();
  const rename = useRenameAgain(a.key);
  const canNote = useTakesNote(a.key);
  const browser = useBrowserLendItem(a);
  // omp's F5 without opening the session: its stopped turn, or a request that sends nothing
  const f5 = f5Offer(a, Date.now());
  const f5Def = f5 === "restart" ? ACTIONS.restartRequest : ACTIONS.resumeTurn;
  return (
    <>
      <ContextMenuItem icon={<Bot />} shortcut={ACTIONS.openSession.shortcut} onSelect={open}>
        {ACTIONS.openSession.label}
      </ContextMenuItem>
      {a.column === "needs" && (
        <ContextMenuItem icon={<MessageSquareReply />} onSelect={() => openAnswerHud(a.key)}>
          {ACTIONS.answer.label}
        </ContextMenuItem>
      )}
      {f5 && (
        <ContextMenuItem icon={<RotateCw />} shortcut={f5Def.shortcut} title={f5Def.description} onSelect={() => void retryTurn(a.key)}>
          {f5Def.label}
        </ContextMenuItem>
      )}
      {lastMessageOffer(a) && (
        <ContextMenuItem icon={<Undo2 />} title={ACTIONS.undoMessage.description} onSelect={() => void undoLastMessage(a.key)}>
          {ACTIONS.undoMessage.label}
        </ContextMenuItem>
      )}
      <ContextMenuItem icon={<SquareTerminal />} onSelect={() => navigate({ name: "terminal", hostId: a.hostId, agentId: a.id })}>
        {ACTIONS.terminal.label}
      </ContextMenuItem>
      <ContextMenuItem icon={<Columns2 />} onSelect={() => setSplit({ kind: "session", key: a.key })}>
        Open beside
      </ContextMenuItem>
      <ContextMenuItem icon={<Columns2 />} shortcut={ACTIONS.terminalBeside.shortcut} onSelect={() => setSplit({ kind: "terminal", hostId: a.hostId, agentId: a.id })}>
        {ACTIONS.terminalBeside.label}
      </ContextMenuItem>
      {browser && (
        <ContextMenuItem icon={<Globe />} title={browser.description} onSelect={browser.run}>
          {browser.label}
        </ContextMenuItem>
      )}
      {canNote && (
        <ContextMenuItem icon={<StickyNote />} title={ACTIONS.addNote.description} onSelect={() => openNote([a.key])}>
          {(a.note ? ACTIONS.editNote : ACTIONS.addNote).label}
        </ContextMenuItem>
      )}
      {rename.available && (
        <ContextMenuItem icon={<Sparkles />} disabled={rename.busy} title={ACTIONS.renameAgain.description} onSelect={rename.run}>
          {rename.busy ? "Naming…" : ACTIONS.renameAgain.label}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      {a.archived ? (
        <ContextMenuItem icon={<ArchiveRestore />} onSelect={() => void setArchived(a.key, false).catch(() => {})}>
          {ACTIONS.reopen.label}
        </ContextMenuItem>
      ) : (
        <ContextMenuItem icon={<Archive />} onSelect={() => void archiveWithUndo([a.key])}>
          {ACTIONS.markDone.label}
        </ContextMenuItem>
      )}
    </>
  );
}

/** The sidebar's agent rows in the order they show (collapsed repos and folded-away rows are not in the DOM). */
function visibleAgentKeys(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-agent]"), (el) => el.dataset.sidebarAgent ?? "");
}

/** The sidebar's bulk menu items: icon, tooltip, and whether the selection clears once the agents moved lanes. */
const BULK_ITEM: Record<BulkId, { icon: ReactNode; description: string; clears: boolean }> = {
  markDone: { icon: <Archive />, description: ACTIONS.markDone.description, clears: true },
  reopen: { icon: <ArchiveRestore />, description: ACTIONS.reopen.description, clears: true },
  resume: { icon: <RotateCw />, description: ACTIONS.resumeTurn.description, clears: false },
  stop: { icon: <Square />, description: ACTIONS.stopTurn.description, clears: false },
  note: { icon: <StickyNote />, description: ACTIONS.addNote.description, clears: false },
  mute: { icon: <BellOff />, description: ACTIONS.mute.description, clears: false },
  unmute: { icon: <Bell />, description: ACTIONS.unmute.description, clears: false },
};

/**
 * Right-click menu over a multi-selection (`useBoard.picked`, shared with the board): the same bulk actions as the board's
 * SelectionBar (`bulkActions`), on the selected rows that are on screen. A split shows one session, so there is no
 * "open in split" here.
 */
function BulkMenuItems() {
  const picked = useBoard((s) => s.picked);
  const shown = new Set(visibleAgentKeys());
  const keys = picked.filter((k) => shown.has(k));
  const agents = useCore(useShallow((s) => keys.map((k) => s.agents[k])));
  const notable = useCore(useShallow((s) => keys.filter((k) => takesNote(s, k))));
  const muted = useSettings((s) => s.mutedAgents);
  const clear = () => useBoard.getState().clearPicked();
  const actions = bulkActions(agents.filter((a) => a !== undefined), muted ?? [], Date.now(), notable);
  return (
    <>
      <ContextMenuLabel>{keys.length} agents selected</ContextMenuLabel>
      {actions.map((a) => {
        const item = BULK_ITEM[a.id];
        return (
          <ContextMenuItem
            key={a.id}
            icon={item.icon}
            title={item.description}
            onSelect={() => {
              runBulk(a);
              if (item.clears) clear();
            }}
          >
            {a.label}
          </ContextMenuItem>
        );
      })}
      <ContextMenuSeparator />
      <ContextMenuItem icon={<X />} shortcut="Esc" onSelect={clear}>
        Clear selection
      </ContextMenuItem>
    </>
  );
}

/**
 * Ctrl/⌘-click toggles a row in the selection, Shift-click selects the range from the anchor to it in the sidebar's order
 * (with Ctrl/⌘ it adds the range); a plain click clears the selection and opens the agent. Returns whether the click was
 * a selection gesture (so the row does not open).
 */
function selectByClick(e: Pick<ReactMouseEvent, "ctrlKey" | "metaKey" | "shiftKey">, key: string): boolean {
  const board = useBoard.getState();
  const mod = e.ctrlKey || e.metaKey;
  if (e.shiftKey) board.pickRange(key, { order: visibleAgentKeys(), additive: mod });
  else if (mod) board.togglePick(key);
  else {
    board.clickAnchor(key);
    return false;
  }
  return true;
}

/** `index` is the row's place in its workspace: the only thing that moves it, so the only thing that makes it measure its layout. */
function AgentRow({ agentKey: key, depth, index, fold }: { agentKey: string; depth: number; index: number; fold?: Fold }) {
  const a = useAgent(key);
  const route = useRoute();
  const selected = useBoard((s) => s.picked.includes(key));
  const bulk = useBoard((s) => s.picked.length > 1 && s.picked.includes(key));
  // its hover card (desktop): everything about the agent and omp's tiny model's summary of what it does
  const peek = usePeekRow({ kind: "agent", key }, "right");
  if (!a) return null;
  const active = route.name === "agent" && route.hostId === a.hostId && route.agentId === a.id;
  const status = COLUMN_STATUS[a.column];
  const open = () => navigate({ name: "agent", hostId: a.hostId, agentId: a.id });
  return (
    <PaneMenu fold={fold} paneId={a.paneId} bulk={bulk} items={bulk ? <BulkMenuItems /> : <AgentMenuItems a={a} open={open} />}>
      <motion.button
        layout="position"
        layoutDependency={index}
        type="button"
        data-sidebar-agent={key}
        onClick={(e) => {
          if (!selectByClick(e, key)) open();
        }}
        onMouseDown={(e) => {
          // Shift-click must not start a text selection across rows
          if (e.shiftKey) e.preventDefault();
        }}
        onContextMenu={() => {
          // Right-click outside the selection replaces it with that row (OS convention); inside it, the bulk menu opens.
          const board = useBoard.getState();
          if (board.picked.length > 0 && !board.picked.includes(key)) board.pickOnly(key);
        }}
        {...peek}
        aria-selected={selected}
        aria-current={active ? "page" : undefined}
        // the hover card says all of it where there is one
        title={peek ? undefined : [fold && `${fold.branch} · ${fold.ws.cwd}`, a.name, a.live.line ?? a.title].filter(Boolean).join("\n")}
        className={cn(
          "group relative flex h-7 w-full items-center gap-2 rounded-sm pr-1.5 text-left text-xs font-semibold transition-colors focus-ring",
          selected
            ? "bg-accent/22 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
            : active
              ? "bg-accent/14 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]"
              : fold?.reviewActive
                ? "bg-ink/7 text-ink"
                : "text-ink-2 hover:bg-ink/4",
        )}
        style={{ paddingLeft: rowIndent(depth, fold) }}
      >
        <StatusOrb status={status} activity={agentTier(a)} size={7} label={status === "needs-you" ? "Needs you" : null} />
        {fold ? <FoldedName fold={fold} paneLabel={a.name} /> : <span className="min-w-0 flex-1 truncate">{a.name}</span>}
        {a.column === "running" && a.live.tool && <span className="max-w-16 truncate font-mono text-[10px] text-tool">{a.live.tool.name}</span>}
        <Badge tone={status} className="h-4 shrink-0 px-1.5 text-[8.5px]">
          {STATE_SHORT[agentStateId(a)]}
        </Badge>
      </motion.button>
    </PaneMenu>
  );
}

/** Shell rows shown under a workspace before "N more". */
const SHELLS_SHOWN = 3;

function ShellMenuItems({ hostId, pane, open }: { hostId: string; pane: PaneInfo; open: () => void }) {
  const { setSplit } = useUi();
  return (
    <>
      <ContextMenuItem icon={<SquareTerminal />} onSelect={open}>
        Open terminal
      </ContextMenuItem>
      <ContextMenuItem icon={<Columns2 />} onSelect={() => setSplit({ kind: "terminal", hostId, paneId: pane.id })}>
        Open beside
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem icon={<SquareX />} danger onSelect={() => void closePane(hostId, pane)}>
        Close
      </ContextMenuItem>
    </>
  );
}

/** A pane no agent owns (a shell, or whatever runs in it): opens its terminal; nothing is created. */
function ShellRow({ hostId, pane, tabLabel, depth, fold }: { hostId: string; pane: PaneInfo; tabLabel: string; depth: number; fold?: Fold }) {
  const route = useRoute();
  const active = route.name === "terminal" && route.hostId === hostId && route.paneId === pane.id;
  const open = () => navigate({ name: "terminal", hostId, paneId: pane.id });
  const name = paneName(pane);
  const detail = paneDetail(pane);
  // One Close (§3.5 "Closing"): asks only when something runs there; a main checkout's worktrees stay open.
  return (
    <PaneMenu fold={fold} paneId={pane.id} items={<ShellMenuItems hostId={hostId} pane={pane} open={open} />}>
      <div className="group/shell relative">
      <button
        type="button"
        onClick={open}
        aria-current={active ? "page" : undefined}
        aria-label={`Shell ${name}`}
        title={[fold && `${fold.branch} · ${fold.ws.cwd}`, name, `tab ${tabLabel}`, detail].filter(Boolean).join(" · ")}
        className={cn(
          "flex w-full items-center gap-2 rounded-sm pr-1.5 text-left font-semibold transition-colors focus-ring group-hover/shell:pr-7 group-focus-within/shell:pr-7",
          fold ? "h-7 text-xs" : "h-6 text-[11px]",
          active
            ? "bg-accent/14 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]"
            : fold?.reviewActive
              ? "bg-ink/7 text-ink"
              : "text-mute hover:bg-ink/4 hover:text-ink-2",
        )}
        style={{ paddingLeft: rowIndent(depth, fold) }}
      >
        <SquareTerminal className={cn("size-3 shrink-0", active ? "text-accent-hi" : "text-mute-2")} />
        {fold ? <FoldedName fold={fold} paneLabel={name} /> : <span className="min-w-0 flex-1 truncate font-mono">{name}</span>}
      </button>
      <button
        type="button"
        aria-label={`Close ${name}`}
        title={`Close ${name}`}
        onClick={() => void closePane(hostId, pane)}
        className="absolute top-1/2 right-1 grid size-5 -translate-y-1/2 place-items-center rounded-sm text-mute-2 opacity-0 transition-opacity focus-ring group-hover/shell:opacity-100 group-focus-within/shell:opacity-100 hover:bg-ink/8 hover:text-ink [@media(hover:none)]:opacity-100"
      >
        <X className="size-3" />
      </button>
      </div>
    </PaneMenu>
  );
}

function WorkspaceRow({ hostId, ws, nested }: { hostId: string; ws: Workspace; nested: boolean }) {
  const keys = useAgentKeys({ hostId, workspaceId: ws.id });
  const [allShells, setAllShells] = useState(false);
  const route = useRoute();
  const active = route.name === "review" && route.hostId === hostId && route.workspaceId === ws.id;
  const branch = ws.worktree?.branch ?? ws.repo?.branch ?? ws.label;
  const Icon = ws.worktree ? GitBranch : ws.repo ? FolderGit2 : FolderOpen;
  const dirty = ws.repo?.dirty ?? 0;
  const shells = ws.tabs.flatMap((t) => t.panes.filter((p) => !p.agentId).map((pane) => ({ pane, tabLabel: t.label })));
  const sole = soleRow({ agents: keys, shells });
  if (sole) {
    const fold: Fold = { hostId, ws, branch, nested, reviewActive: active };
    return (
      <li>
        {sole.kind === "agent" ? (
          <AgentRow agentKey={sole.agent} depth={0} index={0} fold={fold} />
        ) : (
          <ShellRow hostId={hostId} pane={sole.shell.pane} tabLabel={sole.shell.tabLabel} depth={0} fold={fold} />
        )}
      </li>
    );
  }
  const shown = allShells ? shells : shells.slice(0, SHELLS_SHOWN);
  const depth = nested ? 2 : 1;
  return (
    <li>
      <WorkspaceActionsMenu hostId={hostId} workspace={ws} mode="context">
        <button
          type="button"
          onClick={() => ws.repo && navigate({ name: "review", hostId, workspaceId: ws.id })}
          // Plain folders have no review screen: the row only carries the right-click menu, so no pointer.
          className={cn(
            "flex h-7 w-full items-center gap-2 rounded-sm pr-1.5 text-left text-xs font-bold transition-colors focus-ring",
            active ? "bg-ink/7 text-ink" : "text-mute hover:bg-ink/4 hover:text-ink-2",
            !ws.repo && "cursor-default",
          )}
          style={{ paddingLeft: nested ? 22 : 8 }}
          title={`${branch} · ${ws.label} · ${ws.cwd}`}
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{branch}</span>
          {dirty > 0 && (
            <Tooltip content={`${dirty} uncommitted file${dirty === 1 ? "" : "s"}`}>
              <span className="font-mono text-[10px] text-warn">●{dirty}</span>
            </Tooltip>
          )}
          <StatusOrb status={ROLLUP_STATUS[ws.rollup]} size={6} label={null} />
        </button>
      </WorkspaceActionsMenu>
      {keys.length > 0 && (
        <ul className="flex flex-col gap-px">
          {keys.map((k, i) => (
            <li key={k}>
              <AgentRow agentKey={k} depth={depth} index={i} />
            </li>
          ))}
        </ul>
      )}
      {shells.length > 0 && (
        <ul className="flex flex-col gap-px" aria-label={`Shells in ${ws.label}`}>
          {shown.map(({ pane, tabLabel }) => (
            <li key={pane.id}>
              <ShellRow hostId={hostId} pane={pane} tabLabel={tabLabel} depth={depth} />
            </li>
          ))}
          {shells.length > SHELLS_SHOWN && (
            <li>
              <button
                type="button"
                onClick={() => setAllShells((v) => !v)}
                aria-expanded={allShells}
                className="flex h-5 w-full items-center rounded-sm pr-1.5 text-left text-[10.5px] font-bold text-mute-2 transition-colors focus-ring hover:text-ink-2"
                style={{ paddingLeft: 8 + depth * 14 + 20 }}
              >
                {allShells ? "Fewer shells" : `${shells.length - SHELLS_SHOWN} more shell${shells.length - SHELLS_SHOWN === 1 ? "" : "s"}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

interface RepoGroup {
  key: string;
  name: string;
  root?: string;
  items: Workspace[];
}

function groupWorkspaces(list: Workspace[]): RepoGroup[] {
  const groups = new Map<string, RepoGroup>();
  const byId = new Map(list.map((w) => [w.id, w]));
  for (const ws of [...list].sort((a, b) => a.order - b.order)) {
    const primary = ws.worktree?.primaryWorkspaceId ? byId.get(ws.worktree.primaryWorkspaceId) : undefined;
    const root = primary?.repo?.root ?? ws.repo?.root;
    const key = root ?? `ws:${ws.id}`;
    const g = groups.get(key) ?? { key, name: primary?.repo?.name ?? ws.repo?.name ?? ws.label, root, items: [] };
    g.items.push(ws);
    groups.set(key, g);
  }
  for (const g of groups.values()) g.items.sort((a, b) => Number(!!a.worktree) - Number(!!b.worktree) || a.order - b.order);
  return [...groups.values()];
}

function RepoTree({ hostId, group }: { hostId: string; group: RepoGroup }) {
  const [open, setOpen] = useState(true);
  const { openDialog } = useUi();
  const multi = group.items.length > 1 || !!group.root;
  if (!multi) {
    const only = group.items[0];
    return only ? <WorkspaceRow hostId={hostId} ws={only} nested={false} /> : null;
  }
  return (
    <li>
      <div className="group/repo flex h-7 items-center gap-1 rounded-sm pr-1 hover:bg-ink/3">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={group.root ? `${group.name} · ${group.root}` : group.name} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm pl-1 text-left text-xs font-extrabold text-ink focus-ring">
          <motion.span animate={{ rotate: open ? 90 : 0 }} transition={spring.snappy} className="grid place-items-center">
            <ChevronRight className="size-3.5 text-mute-2" />
          </motion.span>
          <span className="truncate">{group.name}</span>
        </button>
        <IconButton
          label={`${ACTIONS.newWorktree.label} in ${group.name}`}
          size="sm"
          className="size-5.5 opacity-0 group-hover/repo:opacity-100 focus-visible:opacity-100"
          onClick={() => openDialog({ kind: "newWorktree", hostId, cwd: group.root })}
        >
          <Plus />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.ul initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring.smooth} className="flex flex-col gap-px overflow-hidden">
            {group.items.map((ws) => (
              <WorkspaceRow key={ws.id} hostId={hostId} ws={ws} nested />
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </li>
  );
}

function HostTree({ hostId, showHeader }: { hostId: string; showHeader: boolean }) {
  const workspaces = useWorkspaces(hostId);
  const stale = useHostStale(hostId);
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const groups = groupWorkspaces(workspaces);
  return (
    <section className={cn("flex flex-col gap-0.5 transition-[filter,opacity] duration-500", stale && "opacity-70 saturate-[0.35]")} aria-label={`${name} workspaces`}>
      {(showHeader || stale) && (
        <div className="flex items-center gap-2 px-2 pt-2 pb-1">
          {showHeader && <span className="kicker">{name}</span>}
          {stale && <Shimmer className="text-2xs font-bold">stale · reconnecting</Shimmer>}
        </div>
      )}
      {groups.length === 0 ? (
        <p className="px-2 py-1 text-xs text-mute-2">No workspaces yet.</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {groups.map((g) => (
            <RepoTree key={g.key} hostId={hostId} group={g} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** One start-work launcher: icon + label (wrapping row) from 240 px, icon only below; tooltip = label, key, description. */
function Launcher({ def, icon: Icon, onClick, collapsed, labelled }: { def: ActionDef; icon: LucideIcon; onClick: () => void; collapsed: boolean; labelled: boolean }) {
  return (
    <Tooltip content={<ActionTip def={def} />} shortcut={def.shortcut} side={collapsed ? "right" : "top"}>
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "flex items-center gap-2 rounded-md text-xs font-bold text-mute transition-colors pressable focus-ring hover:bg-ink/6 hover:text-ink",
          labelled ? "h-8 px-2" : collapsed ? "size-9 justify-center" : "size-8 justify-center",
        )}
        aria-label={def.label}
      >
        <Icon className="size-4 shrink-0" />
        {labelled && <span className="truncate">{def.label}</span>}
      </button>
    </Tooltip>
  );
}

/** Drag handle on the expanded sidebar's right edge (double-click resets the width). */
function ResizeHandle({ width, onDragging }: { width: number; onDragging: (on: boolean) => void }) {
  const setWidth = useSidebarWidth((s) => s.set);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const startX = e.clientX;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    onDragging(true);
    const move = (ev: PointerEvent) => setWidth(width + ev.clientX - startX);
    const up = () => {
      onDragging(false);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onDoubleClick={() => setWidth(SIDEBAR_DEFAULT_W)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") setWidth(width - 16);
        if (e.key === "ArrowRight") setWidth(width + 16);
      }}
      className="group absolute inset-y-0 -right-0.5 z-raised w-2 cursor-col-resize focus-visible:outline-none"
    >
      <span className="absolute inset-y-0 right-0.5 w-px bg-transparent transition-colors group-hover:bg-accent/50 group-focus-visible:bg-accent" aria-hidden />
    </div>
  );
}

/** Collapsible desktop sidebar: New task, launchers, views, hosts with health, the live workspace tree, Settings. */
export function Sidebar() {
  const { sidebarCollapsed, openDialog } = useUi();
  const rail = useMediaQuery(SIDEBAR_RAIL_QUERY);
  const peek = useSidebarPeek((s) => s.open);
  const setPeek = useSidebarPeek((s) => s.set);
  const width = useSidebarWidth((s) => s.width);
  const [dragging, setDragging] = useState(false);
  const collapsed = rail ? !peek : sidebarCollapsed;
  const overlay = rail && peek;
  const route = useRoute();
  const ids = useHostIds();
  const { filter, status } = useHosts();
  const inbox = inboxBadge(useInbox().length, useDecisions().length);
  /** Sets waiting for review; `undefined` hides Pull requests (no connected host has it). */
  const pulls = usePullsNav();
  const unread = useNotifications((s) => s.unread);
  const onlineIds = ids.filter((id) => status[id]?.phase === "online" || status[id]?.phase === "reconnecting");
  const treeIds = filter === "all" ? ids : ids.filter((id) => id === filter);
  const host = filter === "all" ? onlineIds[0] : filter;
  const labelled = !collapsed && width >= SIDEBAR_LABELS_W;

  // The multi-selection: Esc clears it (before the session's stop-turn Esc), agents that vanished leave it.
  const selecting = useBoard((s) => s.picked.length > 0);
  const gone = useCore(useShallow((s) => useBoard.getState().picked.filter((k) => !s.agents[k])));
  useEffect(() => {
    if (gone.length > 0) useBoard.setState((s) => ({ picked: s.picked.filter((k) => !gone.includes(k)) }));
  }, [gone]);
  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || typing(e.target)) return;
      const ui = useUi.getState();
      if (ui.focusMode || ui.paletteOpen || ui.answerNextOpen || ui.dialog) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [cmdk-root]')) return;
      e.preventDefault();
      useBoard.getState().clearPicked();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selecting]);

  // The peek overlay closes on navigation, Escape, or when the window grows out of rail mode.
  const routeId = routeKey(route, false);
  useEffect(() => setPeek(false), [routeId, rail, setPeek]);
  useEffect(() => {
    if (!overlay) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPeek(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlay, setPeek]);

  const launchers: { def: ActionDef; icon: LucideIcon; run: () => void }[] = [
    { def: ACTIONS.newWorktree, icon: GitBranchPlus, run: () => openDialog({ kind: "newWorktree", hostId: host }) },
    { def: ACTIONS.newAgent, icon: Bot, run: () => openDialog({ kind: "newAgent", hostId: host }) },
    { def: ACTIONS.fanOut, icon: GitFork, run: () => openDialog({ kind: "fanOut", hostId: host }) },
    { def: ACTIONS.openFolder, icon: FolderOpen, run: () => openNewAgent({ hostId: host, openFolder: true }) },
    { def: ACTIONS.pastSessions, icon: History, run: () => openDialog({ kind: "pastSessions", hostId: host }) },
  ];
  const dispatching = route.name === "dispatch";
  const settingsActive = route.name === "settings";

  return (
    <div className="relative z-raised h-full shrink-0" style={rail ? { width: COLLAPSED_W } : undefined}>
      <AnimatePresence>
        {overlay && (
          <motion.div
            key="scrim"
            className="fixed inset-0 bg-scrim/50"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onPointerDown={() => setPeek(false)}
            aria-hidden
          />
        )}
      </AnimatePresence>
    <motion.aside
      initial={false}
      animate={{ width: collapsed ? COLLAPSED_W : width }}
      transition={dragging ? { duration: 0 } : spring.smooth}
      className={cn(
        "relative flex h-full shrink-0 flex-col overflow-hidden border-r border-line bg-chrome/55 [&_.touch-hit]:after:hidden",
        rail && "absolute inset-y-0 left-0",
        overlay && "bg-chrome/94 shadow-[var(--shadow-d3),1px_0_0_var(--color-line-2)]",
        dragging && "select-none",
      )}
      aria-label="Sidebar"
    >
      {/* Everything above the footer scrolls as one column on short windows, so nothing gets clipped;
          the workspace tree takes all remaining height and keeps its own scroller with a usable minimum. */}
      <div className="no-scrollbar flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain">
      <div className={cn("flex flex-col gap-1.5 p-2", collapsed && "items-center")}>
        <Tooltip content={<ActionTip def={ACTIONS.newTask} />} shortcut={ACTIONS.newTask.shortcut} side="right">
          {collapsed ? (
            <IconButton label={ACTIONS.newTask.label} variant="primary" onClick={() => navigate({ name: "dispatch" })} aria-current={dispatching ? "page" : undefined}>
              <Plus />
            </IconButton>
          ) : (
            <Button
              variant="primary"
              size="sm"
              icon={<Plus />}
              trailing={<Kbd className="ml-auto h-[18px] bg-on-accent/15 text-on-accent/85 shadow-none">{ACTIONS.newTask.shortcut}</Kbd>}
              onClick={() => navigate({ name: "dispatch" })}
              aria-current={dispatching ? "page" : undefined}
              className={cn("h-9 w-full justify-start text-sm", dispatching && "ring-2 ring-accent-hi/60")}
            >
              {ACTIONS.newTask.label}
            </Button>
          )}
        </Tooltip>
        <div className={cn("flex", collapsed ? "flex-col items-center gap-0.5" : labelled ? "flex-wrap gap-x-0.5" : "justify-between")}>
          {launchers.map((l) => (
            <Launcher key={l.def.label} def={l.def} icon={l.icon} onClick={l.run} collapsed={collapsed} labelled={labelled} />
          ))}
        </div>
      </div>

      <div className={cn("flex flex-col gap-0.5 border-t border-line p-2", collapsed && "items-center")}>
        {NAV.filter((id) => id !== "pulls" || pulls !== undefined).map((id) => (
          <NavItem
            key={id}
            id={id}
            collapsed={collapsed}
            active={route.name === id || parentRoute(route)?.name === id}
            badge={id === "inbox" ? inbox.count : id === "pulls" ? pulls : undefined}
            calm={id === "inbox" && inbox.calm}
            unread={id === "inbox" ? unread : undefined}
          />
        ))}
        <div className={cn("mt-0.5 flex", collapsed ? "flex-col items-center gap-0.5" : "justify-between")}>
          {NAV_ICONS.filter((id) => id !== "browser" || !isAndroid).map((id) => (
            <NavIcon key={id} id={id} active={route.name === id || parentRoute(route)?.name === id} />
          ))}
        </div>
      </div>

      {collapsed ? (
        <div className="flex-1" />
      ) : (
        <ScrollArea className="min-h-28 flex-1 border-t border-line" viewportClassName="px-2 py-2 overflow-x-hidden! [&>div]:block!" fade>
          <div className="flex items-center justify-between px-2 pb-1">
            <span className="kicker">Workspaces</span>
          </div>
          <div className="flex flex-col gap-2">
            {treeIds.map((id) => (
              <HostTree key={id} hostId={id} showHeader={treeIds.length > 1} />
            ))}
          </div>
        </ScrollArea>
      )}
      </div>

      <div className={cn("flex items-center gap-1 border-t border-line p-2", collapsed ? "flex-col" : "justify-between")}>
        <Tooltip content={<ActionTip def={VIEWS.settings} />} shortcut={VIEWS.settings.shortcut} side={collapsed ? "right" : "top"}>
          <button
            type="button"
            onClick={() => navigate({ name: "settings" })}
            aria-current={settingsActive ? "page" : undefined}
            aria-label={VIEWS.settings.label}
            className={cn(
              "flex h-8 items-center gap-2 rounded-md text-xs font-bold transition-colors focus-ring",
              settingsActive ? "bg-ink/7 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)]" : "text-mute hover:bg-ink/6 hover:text-ink",
              collapsed ? "w-9 justify-center" : "px-2",
            )}
          >
            <VIEWS.settings.icon className="size-4" />
            {!collapsed && <span>{VIEWS.settings.label}</span>}
          </button>
        </Tooltip>
        <IconButton label={collapsed ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)"} size="sm" onClick={toggleSidebar}>
          {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </IconButton>
      </div>
      {!collapsed && !rail && <ResizeHandle width={width} onDragging={setDragging} />}
      <PeekLayer />
    </motion.aside>
    </div>
  );
}
