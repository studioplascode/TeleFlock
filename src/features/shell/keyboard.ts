import { openDialogs, toast, useWindowEvent } from "@/design";
import { getRoute, navigate, parseAgentKey, type Route, type UiState, useUi } from "@/core";
import { toggleSidebar } from "./sidebarState";
import { ACTIONS, SEND_KEYS, VIEWS } from "./vocab";

export interface ShortcutDef {
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutDef[];
}

/** Ctrl+1…8 view order: the sidebar's views (Board · Inbox · Activity · Usage), Hosts, Settings, then Automations and omp settings. */
export const VIEW_KEYS = (["board", "inbox", "activity", "usage", "hosts", "settings", "automations", "omp"] as const).map((name) => ({ route: { name } as Route, label: VIEWS[name].label }));

/** "Ctrl J" → ["Ctrl", "J"] for the sheet's key caps. */
const caps = (shortcut: string): string[] => shortcut.split(" ");

/** Everything the `?` sheet lists (spec §6). Labels and keys come from the vocabulary. */
export const SHORTCUTS: readonly ShortcutGroup[] = [
  {
    title: "Global",
    items: [
      { keys: ["Ctrl", "K"], label: "Command palette" },
      { keys: caps(ACTIONS.answerNext.shortcut), label: ACTIONS.answerNext.label },
      { keys: caps(ACTIONS.newTask.shortcut), label: ACTIONS.newTask.label },
      { keys: caps(ACTIONS.newWorktree.shortcut), label: ACTIONS.newWorktree.label },
      { keys: caps(ACTIONS.terminalBeside.shortcut), label: "Split view (terminal beside)" },
      { keys: ["Ctrl", "Click"], label: "On a Terminal button: open the terminal beside" },
      { keys: ["Ctrl", "B"], label: "Toggle sidebar" },
      { keys: ["?"], label: "Keyboard shortcuts" },
      { keys: ["Esc"], label: "Close overlay → leave focus mode → stop turn" },
    ],
  },
  {
    title: "Views",
    items: VIEW_KEYS.map((v, i) => ({ keys: ["Ctrl", String(i + 1)], label: v.label })),
  },
  {
    title: "Typing",
    items: [
      { keys: caps(SEND_KEYS.send), label: "Send / steer" },
      { keys: caps(SEND_KEYS.newline), label: "New line" },
      { keys: caps(SEND_KEYS.followUp), label: "Follow-up (while the agent works)" },
      { keys: caps(SEND_KEYS.submitForm), label: "Submit forms (wizards, commit, pull request)" },
    ],
  },
  {
    title: "Board",
    items: [
      { keys: ["J"], label: "Next card" },
      { keys: ["K"], label: "Previous card" },
      { keys: ["H"], label: "Previous lane" },
      { keys: ["L"], label: "Next lane" },
      { keys: caps(ACTIONS.openSession.shortcut), label: ACTIONS.openSession.label },
      { keys: caps(ACTIONS.answer.shortcut), label: "Answer the selected card" },
      { keys: caps(ACTIONS.terminal.shortcut), label: ACTIONS.terminal.label },
      { keys: caps(ACTIONS.select.shortcut), label: ACTIONS.select.label },
      { keys: caps(ACTIONS.resumeTurn.shortcut), label: "Resume the selected card's stopped turn" },
      { keys: ["Ctrl", "Click"], label: "Add card to selection" },
    ],
  },
  {
    title: "Inbox",
    items: [
      { keys: ["1", "…", "9"], label: "Answer the question that shows the numbers" },
      { keys: ["J"], label: "Next question" },
      { keys: ["K"], label: "Previous question" },
    ],
  },
  {
    title: "Session",
    items: [
      { keys: caps(ACTIONS.stopTurn.shortcut), label: ACTIONS.stopTurn.label },
      { keys: caps(ACTIONS.resumeTurn.shortcut), label: `${ACTIONS.resumeTurn.description}, or restart a stalled request (also Alt R)` },
      { keys: ["1", "…", "9"], label: "Pick an answer" },
      { keys: ["N+1"], label: "Other… (the number after the last option)" },
      { keys: caps(ACTIONS.sendDraft.shortcut), label: ACTIONS.sendDraft.description },
      { keys: caps(ACTIONS.focusMode.shortcut), label: ACTIONS.focusMode.label },
      { keys: caps(ACTIONS.olderAgentMessage.shortcut), label: ACTIONS.olderAgentMessage.label },
      { keys: caps(ACTIONS.newerAgentMessage.shortcut), label: ACTIONS.newerAgentMessage.label },
      { keys: caps(ACTIONS.olderOwnMessage.shortcut), label: ACTIONS.olderOwnMessage.label },
      { keys: caps(ACTIONS.newerOwnMessage.shortcut), label: ACTIONS.newerOwnMessage.label },
    ],
  },
  {
    title: "Settings",
    items: [{ keys: ["/"], label: "Search settings" }],
  },
  {
    title: "Review",
    items: [
      { keys: ["J"], label: "Next file" },
      { keys: ["K"], label: "Previous file" },
      { keys: ["X"], label: "Collapse / expand file" },
      { keys: ["V"], label: "Mark viewed, jump to next" },
      { keys: ["S"], label: "Split / unified diff" },
      { keys: ["W"], label: "Wrap lines" },
      { keys: ["R"], label: "Reload diff" },
      { keys: ["["], label: "Toggle file tree" },
      { keys: ["]"], label: "Toggle ship panel" },
      { keys: ["/"], label: "Filter files" },
    ],
  },
];

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Something a key opens, toggles or goes to (a view). */
export type AppKey = "palette" | "answerNext" | "sidebar" | "split" | Route;

/** What a press with Ctrl (⌘) asks of the app, wherever the focus is. */
export function appKey(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): AppKey | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return null;
  const key = e.key.toLowerCase();
  if (key === "k") return "palette";
  if (key === "j") return "answerNext";
  if (key === "b") return "sidebar";
  if (key === "\\") return "split";
  return VIEW_KEYS[Number(key) - 1]?.route ?? null;
}

/** In a terminal the keys are the shell's, but for these: the palette, the views, and Ctrl+\, which closes the terminal it opened beside. */
export function leavesTerminal(e: KeyboardEvent): boolean {
  const key = appKey(e);
  return key !== null && key !== "answerNext" && key !== "sidebar";
}

/**
 * Whether a key of the page (a view, the split, the sidebar) works under what is open over it. The palette and Answer next
 * (`quick`) close for it; a viewer (a subagent, a picture) goes with its page; any other dialog keeps the page as it is.
 */
export function reachesPage(key: AppKey, open: { quick: boolean; dialogs: number; viewers: number }): boolean {
  return open.dialogs - (open.quick ? 1 : 0) - (typeof key === "object" ? open.viewers : 0) <= 0;
}

function onAppKey(key: AppKey): void {
  const u = useUi.getState();
  if (key === "palette") {
    u.setAnswerNext(false);
    u.setPalette(!u.paletteOpen);
    return;
  }
  if (key === "answerNext") {
    u.setPalette(false);
    u.setAnswerNext(!u.answerNextOpen);
    return;
  }
  const quick = u.paletteOpen || u.answerNextOpen;
  const dialogs = openDialogs(document);
  if (!reachesPage(key, { quick, dialogs: dialogs.length, viewers: dialogs.filter((d) => "viewer" in d.dataset).length })) return;
  if (quick) {
    u.setPalette(false);
    u.setAnswerNext(false);
  }
  if (key === "sidebar") toggleSidebar();
  else if (key === "split") toggleSplit(u, getRoute());
  else navigate(key);
}

/** What letters are typed into (a menu goes to the item that starts with them). */
const TAKES_LETTERS = ["dialog", "alertdialog", "menu", "listbox"].map((role) => `[role="${role}"][data-state="open"]`).join();

/**
 * Install the global keyboard map (desktop, bubble phase). Single-key shortcuts are ignored while
 * typing or while a dialog, a popover or a menu is open. A terminal keeps every key its shell takes (`leavesTerminal`).
 */
export function useGlobalShortcuts(): void {
  useWindowEvent("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const asked = appKey(e);
    if (asked) {
      e.preventDefault();
      onAppKey(asked);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
    if (document.querySelector(TAKES_LETTERS)) return;
    const u = useUi.getState();
    const key = e.key.toLowerCase();
    if (e.key === "?") {
      e.preventDefault();
      u.openDialog({ kind: "shortcuts" });
    } else if (key === "n" && !e.shiftKey) {
      e.preventDefault();
      u.openDialog({ kind: "newWorktree" });
    } else if (key === "d" && !e.shiftKey && getRoute().name !== "dispatch") {
      e.preventDefault();
      navigate({ name: "dispatch" });
    }
  });
}

/** Ctrl+\ : close the split, or open the most useful one for where you are. */
export function toggleSplit(u: UiState, r: Route): void {
  if (u.split) {
    u.setSplit(null);
    return;
  }
  if (r.name === "agent") {
    u.setSplit({ kind: "terminal", hostId: r.hostId, agentId: r.agentId });
    return;
  }
  if (u.selectedKey) {
    const { hostId, agentId } = parseAgentKey(u.selectedKey);
    if (r.name === "terminal") u.setSplit({ kind: "session", key: u.selectedKey });
    else u.setSplit({ kind: "terminal", hostId, agentId });
    return;
  }
  toast({ title: "Nothing to split yet", description: "Open an agent or select a card first, then press Ctrl+\\." });
}
