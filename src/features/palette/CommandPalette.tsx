import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Bell,
  BellOff,
  Bot,
  Check,
  CornerDownLeft,
  FolderGit2,
  FolderOpen,
  GitBranchPlus,
  GitFork,
  History,
  Keyboard,
  ListPlus,
  Columns2,
  MessageSquareReply,
  MessagesSquare,
  PanelLeft,
  Plug,
  PlugZap,
  RotateCw,
  Send,
  Server,
  Sparkles,
  Square,
  SquareTerminal,
  StickyNote,
  Undo2,
  Zap,
} from "lucide-react";
import { motion } from "motion/react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  isAndroid,
  Kbd,
  Spinner,
  spring,
  StatusOrb,
  toast,
  useMediaQuery,
  useMotionPreference,
} from "@/design";
import {
  agentKey,
  core,
  getAgentViews,
  getBeat,
  getHostStates,
  getWorkspacesSnapshot,
  navigate,
  useAgent,
  useHosts,
  useRoute,
  useSettings,
  useUi,
  type AgentView,
  type Route,
} from "@/core";
import type { AgentNote, MotionPref, ThinkingLevel } from "@/core/gen";
import { noteFound, noteLine } from "@/core/notes";
import { providerName } from "@/features/accounts/providers";
import { archiveWithUndo, openAnswerHud, openTerminal, setArchived, setMuted } from "@/features/board/agentActions";
import { openQueueAll } from "@/features/board/QueueAllDialog";
import { openChat } from "@/features/dispatch/openChat";
import { connect } from "@/features/hosts/ConnStatusCard";
import { openNote } from "@/features/notes/editor";
import type { SettingsDevice } from "@/features/settings/catalog";
import { foundSettings, settingCommands } from "@/features/settings/commands";
import { useSettingsDevice } from "@/features/settings/device";
import { MOTION_COPY } from "@/features/settings/parts";
import { openNewAgent } from "@/features/workspace/NewAgentDialog";
import { toggleSplit } from "@/features/shell/keyboard";
import { toggleSidebar } from "@/features/shell/sidebarState";
import { COLUMN_STATUS, PHASE_STATUS } from "@/features/shell/status";
import { ACTIONS, type ActionDef, type ViewDef, VIEWS } from "@/features/shell/vocab";
import { paneDetail, paneName } from "@/features/terminal/panes";
import { openWhatsNew } from "@/features/updates/releaseNotes";
import { fetchModels, useModels } from "@/features/session/header/useModels";
import { retryTurn } from "@/features/session/resume/actions";
import { f5Offer } from "@/features/session/resume/words";
import { stopTurn } from "@/features/session/stop";
import { lastMessageOffer, undoLastMessage } from "@/features/session/takeback/actions";
import { NAMED, rankItem } from "./fuzzy";
import { type PaletteCommand, useContributed, useRecents } from "./registry";
import { hostCall, type PalettePage, sessionCommands } from "./sessionCommands";
import { runPick, SessionsGroup, usePaletteSessions } from "./SessionHits";
import { SECTION_RANK } from "./sessions";

/** One row in the palette. */
interface Entry {
  id: string;
  title: string;
  group: string;
  keywords: string[];
  icon: ReactNode;
  hint?: string;
  shortcut?: string;
  /** The user's note on the agent this opens: found by its words, never by scattered letters. */
  note?: AgentNote;
  /** One of many alike, listed only for a query that matches this. */
  only?: RegExp;
  /** A place in Settings: listed only for a query, when the search of Settings finds it (`foundSettings`). */
  setting?: string;
  /** Runs and closes, or opens a sub-page. */
  run?: () => void | Promise<unknown>;
  page?: PalettePage;
}

/** The commands for the agent on screen; the heading names it. */
const SESSION_GROUP = "This session";
const GROUP_ORDER = ["Recent", SESSION_GROUP, "Actions", "Views", "Agents", "Workspaces", "Shells", "Hosts", "Contributed"];
const THINKING: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
const MAX_RESULTS = 60;
/** A note with the query's words ranks as a keyword that holds them (`fuzzy.ts`). */
const NOTE_RANK = 450;

function noteEntry(a: AgentView, id: string, group: string): Entry {
  const { label, description } = a.note ? ACTIONS.editNote : ACTIONS.addNote;
  return {
    id,
    title: `${label.replace("…", "")} ${a.note ? "on" : "to"} ${a.name}…`,
    group,
    keywords: ["note", "sticky", "remark", "memo", a.name],
    icon: <StickyNote />,
    hint: a.note ? noteLine(a.note) : description,
    run: () => openNote([a.key]),
  };
}

/** Build the full entry list once per open (agents/workspaces are a snapshot taken on open), and the name of the agent `SESSION_GROUP` is about. */
function useEntries(device: SettingsDevice): { entries: Entry[]; session?: string } {
  const ui = useUi();
  const route = useRoute();
  const { profiles, status, setFilter } = useHosts();
  const settings = useSettings();
  const setMotion = useMotionPreference((s) => s.setPreference);
  const contributed = useContributed((s) => s.sources);
  const [agents] = useState(getAgentViews);
  const [workspaces] = useState(getWorkspacesSnapshot);
  const [noteHosts] = useState(() => new Set(Object.entries(getHostStates()).flatMap(([id, h]) => (h.info.agentNotes ? [id] : []))));

  const byKey = (key: string | null) => agents.find((a) => a.key === key);
  const selected = byKey(ui.selectedKey);
  // The session or terminal on screen, or the board's selected card. Elsewhere that card is out of sight, and what is done to it would be too.
  const ctxAgent = route.name === "board" ? selected : (route.name === "agent" || route.name === "terminal") && route.agentId ? byKey(agentKey(route.hostId, route.agentId)) : undefined;
  const [lastEventAt] = useState(() => ctxAgent && getBeat(ctxAgent.key)?.lastEventAt);
  const hostName = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;
  const firstOnline = profiles.find((p) => status[p.id]?.phase === "online")?.id;
  const defaultHost = ("hostId" in route ? route.hostId : selected?.hostId) ?? firstOnline;

  const entries: Entry[] = [];

  if (ctxAgent) {
    const name = ctxAgent.name;
    for (const c of sessionCommands(ctxAgent.hostId, ctxAgent)) {
      entries.push({ id: `session:${c.id}`, title: c.title, group: SESSION_GROUP, keywords: [...c.keywords, name], icon: c.icon, hint: c.hint, run: c.run, page: c.page });
    }
    if (ctxAgent.column === "needs") {
      entries.push({ id: "session:answer", title: `${ACTIONS.answer.label} ${name}`, group: SESSION_GROUP, keywords: ["answer", "question", "reply", "approve"], icon: <MessageSquareReply />, hint: ACTIONS.answer.description, run: () => openAnswerHud(ctxAgent.key) });
    }
    if (ctxAgent.column === "running") {
      entries.push({ id: "session:stop", title: ACTIONS.stopTurn.label, group: SESSION_GROUP, keywords: ["stop", "interrupt", "cancel", "esc", name], icon: <Square />, hint: ACTIONS.stopTurn.description, run: () => stopTurn(ctxAgent.key) });
    }
    // omp's F5: resume a stopped turn, or restart a request the provider sends nothing on.
    const f5 = f5Offer(ctxAgent, lastEventAt, Date.now());
    if (f5) {
      const def = f5 === "resume" ? ACTIONS.resumeTurn : ACTIONS.restartRequest;
      entries.push({ id: "session:resume", title: `${def.label} ${name}`, group: SESSION_GROUP, keywords: ["resume", "retry", "f5", "restart", "stalled", name], icon: <RotateCw />, shortcut: def.shortcut, hint: def.description, run: () => retryTurn(ctxAgent.key) });
    }
    if (lastMessageOffer(ctxAgent)) {
      entries.push({ id: "session:undo-message", title: ACTIONS.undoMessage.label, group: SESSION_GROUP, keywords: ["undo", "message", "take back", "remove", "delete", "unsend", name], icon: <Undo2 />, hint: ACTIONS.undoMessage.description, run: () => undoLastMessage(ctxAgent.key) });
    }
    if (noteHosts.has(ctxAgent.hostId)) entries.push(noteEntry(ctxAgent, "session:note", SESSION_GROUP));
    const muted = (settings.mutedAgents ?? []).includes(ctxAgent.key);
    const muteDef = muted ? ACTIONS.unmute : ACTIONS.mute;
    entries.push({ id: "session:mute", title: muteDef.label, group: SESSION_GROUP, keywords: ["mute", "unmute", "silence", "quiet", "notifications", name], icon: muted ? <Bell /> : <BellOff />, hint: muteDef.description, run: () => setMuted([ctxAgent.key], !muted) });
    entries.push(
      {
        id: "session:terminal",
        title: `${ACTIONS.terminal.label}: ${name}`,
        group: SESSION_GROUP,
        keywords: ["terminal", "pane", "tty"],
        icon: <SquareTerminal />,
        shortcut: ACTIONS.terminal.shortcut,
        hint: ACTIONS.terminal.description,
        // The full Terminal view (`openTerminal`'s phone form); a parked agent resumes first, then its new pane opens.
        run: () => openTerminal(ctxAgent.key, true),
      },
      ctxAgent.archived
        ? {
            id: "session:reopen",
            title: `${ACTIONS.reopen.label} ${name}`,
            group: SESSION_GROUP,
            keywords: ["unarchive", "reopen", "restore"],
            icon: <ArchiveRestore />,
            hint: ACTIONS.reopen.description,
            run: () => setArchived(ctxAgent.key, false),
          }
        : {
            id: "session:mark-done",
            title: `${ACTIONS.markDone.label}: ${name}`,
            group: SESSION_GROUP,
            keywords: ["archive", "done", "hide", "finish"],
            icon: <Archive />,
            hint: ACTIONS.markDone.description,
            run: () => archiveWithUndo([ctxAgent.key]),
          },
    );
  }

  const action = (id: string, def: ActionDef, icon: ReactNode, keywords: string[], run: () => void | Promise<unknown>): Entry => ({
    id,
    title: def.label,
    group: "Actions",
    keywords,
    icon,
    shortcut: def.shortcut,
    hint: def.description,
    run,
  });
  entries.push(
    action("act:new-task", ACTIONS.newTask, <Send />, ["task", "start", "branch", "dispatch", "send", "worktree", "quick"], () => navigate({ name: "dispatch" })),
    action("act:new-chat", ACTIONS.newChat, <MessagesSquare />, ["chat", "ask", "question", "no folder", "no repo"], openChat),
    action("act:new-worktree", ACTIONS.newWorktree, <GitBranchPlus />, ["task", "start", "branch", "create", "git", "agent"], () => ui.openDialog({ kind: "newWorktree", hostId: defaultHost })),
    action("act:new-agent", ACTIONS.newAgent, <Bot />, ["start", "omp", "spawn"], () => ui.openDialog({ kind: "newAgent", hostId: defaultHost })),
    action("act:fan-out", ACTIONS.fanOut, <GitFork />, ["parallel", "compare", "many agents", "models", "worktrees"], () => ui.openDialog({ kind: "fanOut", hostId: defaultHost })),
    action("act:answer-next", ACTIONS.answerNext, <Zap />, ["answer", "question", "needs you", "reply", "unblock", "inbox"], () => ui.setAnswerNext(true)),
    action("act:past", ACTIONS.pastSessions, <History />, ["history", "resume"], () => ui.openDialog({ kind: "pastSessions", hostId: defaultHost })),
    action("act:open-folder", ACTIONS.openFolder, <FolderOpen />, ["folder", "workspace", "directory", "browse"], () => openNewAgent({ hostId: defaultHost, openFolder: true })),
    { id: "act:split", title: ui.split ? "Close split view" : "Split view", group: "Actions", keywords: ["side by side", "terminal", "pane"], icon: <Columns2 />, shortcut: ACTIONS.terminalBeside.shortcut, hint: ACTIONS.terminalBeside.description, run: () => toggleSplit(ui, route) },
    { id: "act:sidebar", title: "Toggle sidebar", group: "Actions", keywords: ["panel", "show", "hide"], icon: <PanelLeft />, shortcut: "Ctrl B", run: toggleSidebar },
    { id: "act:add-host", title: "Add a host…", group: "Actions", keywords: ["connect", "tailscale", "ssh", "wsl", "local"], icon: <Server />, hint: "Connect a machine over Tailscale SSH, locally or in WSL", run: () => ui.openDialog({ kind: "hostEditor" }) },
    { id: "act:shortcuts", title: "Keyboard shortcuts", group: "Actions", keywords: ["keys", "help", "?", "terms", "glossary"], icon: <Keyboard />, shortcut: "?", hint: "Every key, and what TeleFlock's words mean", run: () => ui.openDialog({ kind: "shortcuts" }) },
    { id: "act:whats-new", title: "What's new", group: "Actions", keywords: ["changelog", "release notes", "version", "update", "changes"], icon: <Sparkles />, hint: "The release notes of this version", run: () => openWhatsNew() },
  );
  if (agents.some((a) => a.column === "running")) {
    entries.push({
      id: "act:queue-all",
      title: "Queue a message for all running agents",
      group: "Actions",
      keywords: ["broadcast", "everyone", "all agents", "follow-up", "queue", "message", "steer", "send", "running"],
      icon: <ListPlus />,
      hint: "Each running agent in the board's filter gets it after its current turn",
      run: openQueueAll,
    });
  }
  for (const m of ["system", "full", "reduced"] as const satisfies readonly MotionPref[]) {
    if (m === settings.motion) continue;
    entries.push({
      id: `act:motion-${m}`,
      title: `Motion: ${MOTION_COPY[m].label}`,
      group: "Actions",
      keywords: ["animation", "reduced motion", "accessibility", "settings", "calm", "lively"],
      icon: <Sparkles />,
      hint: MOTION_COPY[m].description,
      run: () => {
        setMotion(m);
        return settings.update({ motion: m });
      },
    });
  }

  // Icon, label, shortcut and description from VIEWS: the same as every other way to a page.
  const views: { id: Route["name"] & keyof typeof VIEWS; keys: string[] }[] = [
    { id: "board", keys: ["home", "kanban", "flock", "lanes"] },
    { id: "dispatch", keys: ["send", "fire", "tasks", "many agents", "worktree", "quick"] },
    { id: "inbox", keys: ["needs you", "questions", "updates", "notifications"] },
    { id: "activity", keys: ["timeline", "feed", "history"] },
    { id: "usage", keys: ["cost", "tokens", "spend", "limits", "subscription"] },
    { id: "wrapped", keys: ["wrapped", "week", "weekly", "digest", "recap", "summary", "share", "stats", "image"] },
    { id: "hosts", keys: ["machines", "connections"] },
    { id: "forward", keys: ["forwarding", "forward", "tf-forward", "relay", "shell", "ssh", "agent-browser", "browser", "cdp", "port", "tunnel", "tools", "another host", "headed"] },
    ...(isAndroid ? [] : [{ id: "browser" as const, keys: ["browser", "web", "chrome", "chromium", "tabs", "sign in", "logins", "cookies", "use my browser", "agent browser", "cdp", "screencast"] }]),
    { id: "settings", keys: ["preferences", "options"] },
    { id: "automations", keys: ["schedule", "cron", "recurring", "timer", "nightly"] },
    { id: "omp", keys: ["omp config", "models", "roles", "model roles", "harness", "tools", "approval", "compaction"] },
    { id: "mcp", keys: ["mcp", "tools", "servers", "model context protocol", "integrations", "oauth"] },
    { id: "plugins", keys: ["skills", "plugins", "marketplace", "claude code plugins", "skill registry", "skillshare", "install", "extensions", "npm", "commands", "hooks"] },
    { id: "rules", keys: ["rules", "omfg", "ttsr", "AGENTS.md", "CLAUDE.md", "RULES.md", "guidelines", "instructions", "conventions", "always apply", "cursor rules", "trigger"] },
    { id: "accounts", keys: ["accounts", "login", "sign in", "subscription", "provider", "claude", "chatgpt", "codex", "link account"] },
    { id: "cleanup", keys: ["janitor", "worktrees", "disk", "space", "prune", "merged", "stale", "gc", "storage", "delete worktrees", "free space"] },
    { id: "wall", keys: ["grid", "monitor", "big screen", "tiles", "2x2", "3x3", "split", "side by side", "transcripts"] },
    { id: "pulls", keys: ["pull requests", "prs", "github", "merge requests", "mrs", "gitlab", "review", "merge", "merge order", "checks", "ci", "pipelines"] },
  ];
  for (const v of views) {
    const def: ViewDef = VIEWS[v.id];
    entries.push({ id: `view:${v.id}`, title: def.label, group: "Views", keywords: v.keys, icon: <def.icon />, shortcut: def.shortcut, hint: def.description, run: () => navigate({ name: v.id } as Route) });
  }
  if (defaultHost) {
    entries.push({ id: "view:terminal", title: "Terminal", group: "Views", keywords: ["shell", "tty", "herdr"], icon: <SquareTerminal />, run: () => navigate({ name: "terminal", hostId: defaultHost }) });
  }

  for (const a of agents) {
    entries.push({
      id: `agent:${a.key}`,
      title: a.name,
      group: "Agents",
      keywords: [a.title, a.repo ?? "", a.branch ?? "", a.kind, hostName(a.hostId), a.column],
      icon: <StatusOrb status={COLUMN_STATUS[a.column]} size={9} label={null} />,
      hint: [a.note && `“${noteLine(a.note, 60)}”`, a.title, a.repo && a.branch ? `${a.repo} · ${a.branch}` : a.repo].filter(Boolean).join(" — "),
      note: a.note,
      run: () => navigate({ name: "agent", hostId: a.hostId, agentId: a.id }),
    });
    if (noteHosts.has(a.hostId) && a !== ctxAgent) entries.push({ ...noteEntry(a, `note:${a.key}`, "Notes"), only: /\bnotes?\b/i });
  }

  for (const { hostId, ws } of workspaces) {
    const repo = ws.repo?.name;
    const branch = ws.worktree?.branch ?? ws.repo?.branch;
    entries.push({
      id: `ws:${hostId}:${ws.id}`,
      title: ws.label,
      group: "Workspaces",
      keywords: [repo ?? "", branch ?? "", ws.cwd, hostName(hostId)],
      icon: ws.worktree ? <FolderGit2 /> : <FolderOpen />,
      hint: [repo, branch].filter(Boolean).join(" · ") || ws.cwd,
      run: () => (ws.repo ? navigate({ name: "review", hostId, workspaceId: ws.id }) : ui.openDialog({ kind: "newAgent", hostId, workspaceId: ws.id })),
    });
  }

  // Existing panes no agent owns: attaching never creates a pane.
  for (const { hostId, ws } of workspaces) {
    for (const tab of ws.tabs) {
      for (const pane of tab.panes) {
        if (pane.agentId) continue;
        const name = paneName(pane);
        entries.push({
          id: `pane:${hostId}:${pane.id}`,
          title: `Shell · ${name} · ${ws.label}`,
          group: "Shells",
          keywords: ["shell", "terminal", "pane", tab.label, pane.process ?? "", pane.title ?? "", pane.cwd ?? "", hostName(hostId)],
          icon: <SquareTerminal />,
          hint: [profiles.length > 1 ? hostName(hostId) : null, `tab ${tab.label}`, paneDetail(pane, undefined, ws.cwd)].filter(Boolean).join(" · "),
          run: () => navigate({ name: "terminal", hostId, paneId: pane.id }),
        });
      }
    }
  }

  for (const p of profiles) {
    const phase = status[p.id]?.phase ?? "idle";
    const online = phase === "online";
    entries.push({
      id: `host:${p.id}`,
      title: online ? `Show only ${p.name}` : `Connect ${p.name}`,
      group: "Hosts",
      keywords: ["host", "filter", "connect", p.address ?? "", p.kind],
      icon: online ? <StatusOrb status={PHASE_STATUS[phase]} size={9} label={null} /> : <Plug />,
      hint: phase,
      run: () => (online ? setFilter(p.id) : connect(p.id)),
    });
  }
  if (profiles.length > 1) {
    entries.push({ id: "host:all", title: "Show all hosts", group: "Hosts", keywords: ["filter", "everything"], icon: <PlugZap />, run: () => setFilter("all") });
  }

  for (const cmds of Object.values(contributed)) {
    for (const c of cmds as PaletteCommand[]) {
      entries.push({ id: `c:${c.id}`, title: c.title, group: c.group ?? "Contributed", keywords: c.keywords ?? [], icon: c.icon ?? <Sparkles />, hint: c.hint, shortcut: c.shortcut, run: c.run });
    }
  }
  entries.push(...settingCommands(device));
  return { entries, session: ctxAgent?.name };
}

/**
 * Rank and group entries for a query, each group with its best score (the fuzzy scale of
 * `fuzzy.ts`). Empty query: recents first, then every group in order.
 */
function arrange(entries: Entry[], query: string, recents: string[], device: SettingsDevice): [string, Entry[], number][] {
  const q = query.trim();
  if (!q) {
    const byId = new Map(entries.map((e) => [e.id, e]));
    const recent = recents.map((id) => byId.get(id)).filter((e): e is Entry => !!e);
    const groups = new Map<string, Entry[]>();
    if (recent.length) groups.set("Recent", recent);
    for (const e of entries) {
      if (e.only || e.setting || recent.includes(e)) continue;
      const list = groups.get(e.group) ?? [];
      list.push(e);
      groups.set(e.group, list);
    }
    const rank = (g: string) => {
      const i = GROUP_ORDER.indexOf(g);
      return i < 0 ? GROUP_ORDER.length - 1 : i;
    };
    return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0])).map(([g, list]) => [g, list, 0]);
  }
  const scored: { e: Entry; s: number }[] = [];
  const settings = foundSettings(q, device);
  for (const e of entries) {
    if ((e.only && !e.only.test(q)) || (e.setting && !settings.has(e.setting))) continue;
    const found = Math.max(rankItem(q, e.title, e.keywords) ?? 0, noteFound(e.note, q) ? NOTE_RANK : 0);
    // A setting comes after whatever can be done or opened here that has the words, and before what only has the letters. One the words name comes right after the commands they name.
    const s = e.setting ? Math.min(Math.max(found, NOTE_RANK), found < NAMED ? SECTION_RANK : NAMED - 1) : found;
    if (s === 0) continue;
    // recently used entries float up a little
    const r = recents.indexOf(e.id);
    scored.push({ e, s: s + (r >= 0 ? 60 - r * 6 : 0) });
  }
  scored.sort((a, b) => b.s - a.s);
  const top = scored.slice(0, MAX_RESULTS);
  const groups = new Map<string, { best: number; list: Entry[] }>();
  for (const { e, s } of top) {
    const g = groups.get(e.group) ?? { best: s, list: [] };
    g.list.push(e);
    groups.set(e.group, g);
  }
  return [...groups.entries()].sort((a, b) => b[1].best - a[1].best).map(([g, v]) => [g, v.list, v.best]);
}

/** The rows of a page of choices, the one that is set now on top until something is typed: a second Enter changes nothing. */
function setFirst<T>(rows: readonly T[], query: string, isSet: (row: T) => boolean): readonly T[] {
  return query.trim() ? rows : [...rows.filter(isSet), ...rows.filter((r) => !isSet(r))];
}

/** A choice on a page, marked when it is the one set now (as the session header's menus do). */
function ChoiceItem({ value, current, icon, onSelect, children }: { value: string; current: boolean; icon: ReactNode; onSelect(): void; children: ReactNode }) {
  return (
    <CommandItem value={value} icon={current ? <Check className="text-accent-hi" /> : icon} aria-current={current || undefined} onSelect={onSelect}>
      {children}
      {current && <span className="ml-2 rounded-full bg-accent/20 px-1.5 text-[9.5px] font-bold tracking-wider text-accent-hi uppercase">current</span>}
    </CommandItem>
  );
}

function ModelPage({ hostId, agentId, query, done }: { hostId: string; agentId: string; query: string; done: () => void }) {
  const { catalog, error } = useModels(hostId);
  const model = useAgent(agentKey(hostId, agentId))?.omp?.model;
  const current = model && `${model.provider}/${model.id}`;
  if (!catalog) {
    return error ? (
      <CommandGroup heading="Models">
        <CommandItem value="retry" icon={<RotateCw />} onSelect={() => void fetchModels(hostId).catch(() => undefined)}>
          Couldn't load the models: retry
          <span className="ml-2 text-xs font-medium text-mute-2">{error}</span>
        </CommandItem>
      </CommandGroup>
    ) : (
      <div className="flex items-center justify-center gap-2 py-8 text-sm text-mute">
        <Spinner /> Loading models…
      </div>
    );
  }
  const ranked = catalog.models
    .map((m) => ({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) }))
    .map((m) => ({ m, s: rankItem(query, m.label, [m.value, m.hint]) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => (b.s ?? 0) - (a.s ?? 0));
  return (
    <CommandGroup heading="Models">
      {setFirst(ranked, query, ({ m }) => m.value === current).map(({ m }) => (
        <ChoiceItem
          key={m.value}
          value={m.value}
          current={m.value === current}
          icon={<Bot />}
          onSelect={() => {
            done();
            void hostCall(`Switching to ${m.label}`, `Switched to ${m.label}`, () => core.host(hostId).call("agent.setModel", { agentId, model: m.value }));
          }}
        >
          {m.label} <span className="ml-1 text-xs text-mute-2">{m.hint}</span>
        </ChoiceItem>
      ))}
    </CommandGroup>
  );
}

function ThinkingPage({ hostId, agentId, query, done }: { hostId: string; agentId: string; query: string; done: () => void }) {
  const current = useAgent(agentKey(hostId, agentId))?.omp?.thinking;
  const levels = THINKING.filter((t) => rankItem(query, t) !== null);
  return (
    <CommandGroup heading="Thinking level">
      {setFirst(levels, query, (t) => t === current).map((level) => (
        <ChoiceItem
          key={level}
          value={level}
          current={level === current}
          icon={<Sparkles />}
          onSelect={() => {
            done();
            void hostCall(`Setting thinking to ${level}`, `Thinking: ${level}`, () => core.host(hostId).call("agent.setThinking", { agentId, level }));
          }}
        >
          {level}
        </ChoiceItem>
      ))}
    </CommandGroup>
  );
}

/** Where the palette is: in the list of everything, or in the page a command opened, and what is typed there. */
interface Place {
  page: PalettePage | null;
  query: string;
}
const START: Place = { page: null, query: "" };

/**
 * The command palette (Ctrl+K): ranked fuzzy search over agents, workspaces, shells (existing panes), hosts, views and
 * actions; commands for the session on screen with argument pages (Esc goes back from one); recents first. From two
 * characters on, the sessions of every connected host too (their session indexes, `./SessionHits`), as a Sessions group
 * ranked among the others.
 */
export function CommandPalette() {
  const { paletteOpen, setPalette } = useUi();
  const [open, setOpen] = useState(paletteOpen);
  const [place, setPlace] = useState(START);
  const [selected, select] = useState("");
  const go = (to: Place) => {
    setPlace(to);
    // Another list starts on its first row.
    if (to.page !== place.page) select("");
  };
  // Every time it opens it starts anew.
  if (open !== paletteOpen) {
    setOpen(paletteOpen);
    setPlace(START);
    select("");
  }
  return (
    <CommandDialog
      open={paletteOpen}
      onOpenChange={setPalette}
      commandProps={{ shouldFilter: false, loop: true, value: selected, onValueChange: select }}
      onEscapeKeyDown={(e) => {
        if (!place.page) return;
        e.preventDefault();
        go(START);
      }}
    >
      {paletteOpen && <PaletteBody place={place} go={go} close={() => setPalette(false)} />}
    </CommandDialog>
  );
}

function PaletteBody({ place: { page, query }, go, close }: { place: Place; go(to: Place): void; close(): void }) {
  const device = useSettingsDevice();
  const { entries, session } = useEntries(device);
  const recents = useRecents((s) => s.ids);
  const pushRecent = useRecents((s) => s.push);
  const listRef = useRef<HTMLDivElement>(null);
  const sessionHosts = usePaletteSessions(page ? "" : query);
  // On a touch screen (More's Search) the list first; the keyboard comes up once the field is tapped.
  const touch = useMediaQuery("(pointer: coarse)");

  // cmdk scrolls the newly selected first result into view before React re-orders the ranked list,
  // which left the list scrolled deep into the old order with the top match out of sight.
  useEffect(() => {
    const raf = requestAnimationFrame(() => listRef.current?.scrollTo({ top: 0 }));
    return () => cancelAnimationFrame(raf);
  }, [query, page]);

  const choose = (e: Entry) => {
    pushRecent(e.id);
    if (e.page) {
      go({ page: e.page, query: "" });
      return;
    }
    close();
    const r = e.run?.();
    if (r instanceof Promise) r.catch((err: unknown) => toast({ title: `${e.title} failed`, description: String(err), status: "error" }));
  };

  const placeholder = page
    ? page.kind === "text"
      ? page.placeholder
      : page.kind === "model"
        ? "Search models…"
        : "Pick a thinking level…"
    : "Search agents, sessions, workspaces, shells, hosts, or run a command…";

  const groups = page ? [] : arrange(entries, query, recents, device);
  // The Sessions group goes above the groups whose best command matched only weakly.
  const sessionsAt = groups.findIndex(([, , best]) => best < SECTION_RANK);
  const sessionsGroup = (
    <SessionsGroup
      hosts={sessionHosts}
      onPick={(p) => {
        close();
        runPick(p);
      }}
    />
  );

  return (
    <>
      <CommandInput
        autoFocus={!touch}
        value={query}
        onValueChange={(typed) => go({ page, query: typed })}
        placeholder={placeholder}
        onKeyDown={(e) => {
          if (!page || e.key !== "Backspace" || query !== "") return;
          e.preventDefault();
          go(START);
        }}
      />
      {page && (
        <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={spring.snappy} className="flex items-center gap-2 border-b border-line px-4 py-2 text-xs text-mute">
          <button type="button" onClick={() => go(START)} className="inline-flex items-center gap-1 rounded-xs font-bold text-ink-2 focus-ring hover:text-ink">
            <ArrowLeft className="size-3.5" /> Back
          </button>
          <span className="kicker">{page.kind === "text" ? page.title : page.kind === "model" ? "Switch model" : "Thinking"}</span>
        </motion.div>
      )}
      <CommandList ref={listRef}>
        {page?.kind === "model" && <ModelPage hostId={page.hostId} agentId={page.agentId} query={query} done={close} />}
        {page?.kind === "thinking" && <ThinkingPage hostId={page.hostId} agentId={page.agentId} query={query} done={close} />}
        {page?.kind === "text" && (
          <CommandGroup heading={page.title}>
            <CommandItem
              value="submit"
              icon={<CornerDownLeft />}
              disabled={!page.allowEmpty && !query.trim()}
              onSelect={() => {
                close();
                void page.run(query.trim());
              }}
            >
              {query.trim() ? `${page.submitLabel}: “${query.trim()}”` : page.allowEmpty ? page.submitLabel : `Type to ${page.submitLabel.toLowerCase()}`}
            </CommandItem>
          </CommandGroup>
        )}
        {!page && (
          <>
            <CommandEmpty>No matches. Try an agent name, a repo, a word from a session, or “new”.</CommandEmpty>
            {groups.map(([group, list], i) => (
              <Fragment key={group}>
                {i === sessionsAt && sessionsGroup}
                <CommandGroup heading={group === SESSION_GROUP && session ? `${group} · ${session}` : group}>
                  {list.map((e) => (
                    <CommandItem key={`${group}:${e.id}`} value={`${group}:${e.id}`} icon={e.icon} shortcut={e.shortcut} onSelect={() => choose(e)}>
                      {e.title}
                      {e.hint && <span className="ml-2 text-xs font-medium text-mute-2">{e.hint}</span>}
                    </CommandItem>
                  ))}
                </CommandGroup>
              </Fragment>
            ))}
            {sessionsAt < 0 && sessionsGroup}
          </>
        )}
      </CommandList>
      <div className="flex items-center gap-3 border-t border-line px-4 py-2 text-2xs text-mute-2">
        <span className="flex items-center gap-1">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd> run
        </span>
        <span className="flex items-center gap-1">
          <Kbd>Esc</Kbd> {page ? "back" : "close"}
        </span>
        <span className="ml-auto">fuzzy · recents first</span>
      </div>
    </>
  );
}
