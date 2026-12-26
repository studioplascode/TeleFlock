import { Bell, BellRing, Bot, CloudSync, Globe, Info, Keyboard, type LucideIcon, Mic, Network, Palette, UsersRound } from "lucide-react";
import type { SettingsPage } from "@/core";
import { isAndroid } from "@/design";
import { ACTIONS, VIEWS } from "@/features/shell/vocab";

/*
 * Every setting TeleFlock has, once: the page it is on, its label, the line under it and the words people look for.
 * The pages' rows (`SettingRow`), the search, the palette and every link to a setting (`openSetting`) read it from
 * here, so a setting that moves to another page takes all of them along.
 *
 * `{device}` in a label or a line is "computer" or "phone".
 */

/** This device's settings, kept by the app; or one host's, kept there for every device and agent. */
export type SettingsGroup = "device" | "host";

/** What decides which settings a device has. */
export interface SettingsDevice {
  /** The Android app. */
  phone: boolean;
  /** The installed app, not a page in a browser. */
  app: boolean;
  windows: boolean;
  /** What its app core can do (`AppCapabilities`). */
  notifications: boolean;
  keepPosted: boolean;
  tailnet: boolean;
  /** It reports a battery. */
  battery: boolean;
  /** Its app core runs speech models. */
  speechModels: boolean;
}

export interface PageDef {
  group: SettingsGroup;
  label: string;
  /** What is on it, in a few words. */
  about: string;
  icon: LucideIcon;
  /** Offered on this device; absent: on every one. */
  on?: (d: SettingsDevice) => boolean;
}

export const PAGES: Readonly<Record<SettingsPage, PageDef>> = {
  sync: { group: "device", label: "Sync", about: "The same settings on your other devices", icon: CloudSync },
  appearance: { group: "device", label: "Appearance", about: "Theme, animation, terminal text", icon: Palette },
  notifications: { group: "device", label: "Notifications", about: "What alerts you here, sound, quiet hours", icon: Bell },
  "new-agents": { group: "device", label: "New agents", about: "Model, thinking, names, templates", icon: Bot },
  dictation: { group: "device", label: "Dictation", about: "Speech recognition, your words, Rambler", icon: Mic },
  browser: { group: "device", label: "Browser", about: "The TeleFlock Browser and its recordings", icon: Globe, on: (d) => !d.phone },
  shortcuts: { group: "device", label: "Shortcuts", about: "Quick capture from any app, and every key", icon: Keyboard, on: (d) => !d.phone },
  connections: { group: "device", label: "Connections", about: "Device name, hosts, forwarding", icon: Network },
  updates: { group: "device", label: "Updates and help", about: "New versions, what's new, hints", icon: Info },
  agents: { group: "host", label: "Agents", about: "What they may do, and what happens when they stop or wait", icon: UsersRound },
  "pull-requests": { group: "host", label: "Pull requests", about: "Feedback that reaches your agents, reviews you are asked for", icon: VIEWS.pulls.icon },
  alerts: { group: "host", label: "Alerts and push", about: "Which device first, and push services for when no app is open", icon: BellRing },
  cleanup: { group: "host", label: "Cleanup", about: "Idle shells, worktrees, disk space", icon: VIEWS.cleanup.icon },
  omp: { group: "host", label: "omp", about: "Its settings, tool servers, skills, rules and accounts", icon: VIEWS.omp.icon },
};

export interface Setting {
  page: SettingsPage;
  label: string;
  /** The line under the label, in a row and in search results; a row may say its state instead. */
  about: string;
  /** What people call it, phrases separated by commas. */
  words: string;
  /** Host settings: the TeleFlock a host needs for it. */
  since?: string;
  /** A row that leads to a page of its own. */
  opens?: "hosts" | "forward" | "cleanup" | "omp" | "mcp" | "plugins" | "rules" | "accounts";
  /** Nothing of it is saved: a button, a permission, a list. */
  action?: true;
  /** Offered on this device; absent: wherever its page is. */
  on?: (d: SettingsDevice) => boolean;
}

const TABLE = {
  syncSettings: {
    page: "sync",
    label: "Sync settings",
    about: "Your devices share their settings, saved on a host of yours.",
    words: "synchronise, synchronize, share settings, same settings, other devices, computer and phone, cloud, backup, copy settings, new computer, new phone",
  },

  theme: {
    page: "appearance",
    label: "Theme",
    about: "Colours for the whole app, or your own in CSS.",
    words: "dark mode, light mode, night mode, colour, color, look, skin, css, custom theme, high contrast, accessibility, daylight, nord, dracula, gruvbox, catppuccin, import theme, export theme",
  },
  animation: {
    page: "appearance",
    label: "Animation",
    about: "How much moves on screen.",
    words: "motion, reduce motion, reduced motion, calm, lively, effects, performance, slow, accessibility",
  },
  animationPower: {
    page: "appearance",
    label: "Depends on power",
    about: "One level of animation while plugged in, another on battery.",
    words: "battery, power saver, energy saver, low power mode, laptop, unplugged, animation, motion",
    on: (d) => d.battery,
  },
  terminalText: {
    page: "appearance",
    label: "Terminal text size",
    about: "How big text is in terminals.",
    words: "font size, text size, bigger text, smaller text, zoom, font, terminal font, shell",
  },
  resetTheme: {
    page: "appearance",
    label: "Reset theme",
    about: "Back to TeleFlock's own; your themes stay.",
    words: "default theme, restore theme, broken theme, unreadable, escape",
    action: true,
  },

  notifyNeeds: {
    page: "notifications",
    label: "Needs you",
    about: "Questions, approvals, plans and sign-ins.",
    words: "notify, alert, ask, question, approval, permission, plan review, waiting",
  },
  notifyErrors: {
    page: "notifications",
    label: "Errors",
    about: "An agent stopped with an error and waits for you.",
    words: "notify, alert, failed, failure, crash, stopped",
  },
  notifyFinished: {
    page: "notifications",
    label: "Finished turns",
    about: "An agent finished and is ready for review.",
    words: "notify, alert, done, complete, ready, review",
  },
  notifyPresented: {
    page: "notifications",
    label: "Presented documents",
    about: "An agent showed you a report, a page or another document.",
    words: "notify, alert, report, artifact, shown",
  },
  notifySound: {
    page: "notifications",
    label: "Sound",
    about: "A short sound with a notification.",
    words: "sound, chime, ring, beep, tone, volume, loud, mute, silent, audio, noise",
  },
  quietHours: {
    page: "notifications",
    label: "Quiet hours",
    about: "Notifications make no sound in these hours.",
    words: "do not disturb, dnd, night, sleep, silence, silent, schedule",
  },
  mutedAgents: {
    page: "notifications",
    label: "Muted agents",
    about: "No sound or notification from these; their cards still show.",
    words: "mute, unmute, silence an agent, noisy agent, ignore",
  },
  tellHosts: {
    page: "notifications",
    label: "Tell hosts when I'm using this {device}",
    about: "They alert the device you're at first. Off: every alert comes here too.",
    words: "alert the device i'm using, presence, in use, active, away, which device, routing",
  },
  deviceKind: {
    page: "notifications",
    label: "This {device} counts as",
    about: "Alerts nobody looked at go to phones next.",
    words: "device type, device kind, desktop, phone, tablet, escalate",
  },
  idleAfter: {
    page: "notifications",
    label: "Counts as not in use after",
    about: "No typing, clicking or touching for this long.",
    words: "idle after, idle time, away, timeout, minutes, inactive",
  },
  testNotification: {
    page: "notifications",
    label: "Send a test",
    about: "A sample notification through the system.",
    words: "test notification, try, check, not arriving, not working",
    action: true,
    on: (d) => d.notifications,
  },
  notificationPermission: {
    page: "notifications",
    label: "Notification permission",
    about: "Android asks you before TeleFlock may show notifications.",
    words: "allow notifications, grant, blocked, android permission",
    action: true,
    on: (d) => d.phone && d.app,
  },
  keepPosted: {
    page: "notifications",
    label: "Keep me posted",
    about: "Stay connected in the background, so alerts arrive with TeleFlock closed.",
    words: "background, push, when closed, app closed, always on, stay connected, disconnects, battery optimisation, doze",
    on: (d) => d.keepPosted,
  },

  defaultModel: {
    page: "new-agents",
    label: "Model",
    about: "What agents you start from TeleFlock run on.",
    words: "default model, llm, claude, opus, sonnet, gpt, codex, provider",
  },
  defaultThinking: {
    page: "new-agents",
    label: "Thinking",
    about: "How long the model reasons before it answers.",
    words: "thinking level, reasoning, effort, high, xhigh, max, low",
  },
  planMode: {
    page: "new-agents",
    label: "Start in plan mode",
    about: "The agent proposes a plan before touching files.",
    words: "plan first, approve plan",
  },
  aiNaming: {
    page: "new-agents",
    label: "AI naming",
    about: "omp's tiny model names agents and branches, and drafts commit messages.",
    words: "names, auto name, rename, titles, branch name, commit message, pull request text, tiny model, drafts",
  },
  closeDone: {
    page: "new-agents",
    label: "Mark done closes the pane",
    about: "Once the agent is idle. It comes back when you need it again.",
    words: "close panes of done agents, archive, done, finish, resume later, worktree workspace",
  },
  templates: {
    page: "new-agents",
    label: "Templates",
    about: "A model, thinking level, plan mode and first prompt, saved under a name.",
    words: "agent template, presets, saved prompt, prompt library, reuse",
  },
  modelPresets: {
    page: "new-agents",
    label: "Model presets",
    about: "A model with its roles and fallbacks, picked in one go.",
    words: "preset, model roles, subagent models, fallback chain, cheap subagents",
  },

  speechRecognition: {
    page: "dictation",
    label: "Speech recognition",
    about: "What turns your speech into text.",
    words: "voice, dictate, dictation, speak, talk, speech to text, microphone access, offline, private, android recognizer",
  },
  speechModels: {
    page: "dictation",
    label: "Speech models",
    about: "Downloaded once, then they work offline.",
    words: "voice, voice model, download, whisper, parakeet, canary, moonshine, offline",
    on: (d) => d.speechModels,
  },
  dictationLanguage: {
    page: "dictation",
    label: "Language",
    about: "The language you dictate in.",
    words: "voice, speech language, spoken language, english, german, deutsch",
    on: (d) => d.speechModels,
  },
  microphone: {
    page: "dictation",
    label: "Microphone",
    about: "What dictation and browser recordings listen to.",
    words: "voice, mic, input device, headset, audio input",
    on: (d) => d.speechModels && !d.phone,
  },
  rambler: {
    page: "dictation",
    label: "Rambler",
    about: "A model on the host turns what you said into one clear prompt. It is told the session's newest messages, or in Dispatch what the repository is.",
    words: "voice, tidy, clean up dictation, rewrite, filler words, prompt from speech",
  },
  ramblerModel: {
    page: "dictation",
    label: "Rambler's model",
    about: "Which of omp's model roles rewrites it.",
    words: "tiny, smol, model role, rambler role, faster, smarter",
  },
  yourWords: {
    page: "dictation",
    label: "Your words",
    about: "How dictation writes your names and terms.",
    words: "dictionary, vocabulary, spelling, names, replace words, misheard, custom words",
  },
  learnWords: {
    page: "dictation",
    label: "Learn from corrections",
    about: "Fix a dictated word before you send it, and it is remembered.",
    words: "learning, remember, dictionary, corrections, vocabulary",
  },

  teleflockBrowser: {
    page: "browser",
    label: "TeleFlock Browser",
    about: "Your own browser inside TeleFlock, signed in as you.",
    words: "start browser, stop browser, web, chrome, chromium, restart browser",
  },
  browserWindow: {
    page: "browser",
    label: "Open in its own window",
    about: "Some sign-ins and passkeys need it. Applies the next time it starts.",
    words: "browser window, headed, passkey, separate window",
  },
  browserTabs: {
    page: "browser",
    label: "Agents can use your tabs",
    about: "Agents you let in see your open tabs and browse in them, but can't close them.",
    words: "share tabs, lend tabs, lock tab, browser access, agent browser",
  },
  browserAgents: {
    page: "browser",
    label: "Agents at once",
    about: "More wait until one is done, or until you let them in anyway.",
    words: "browser limit, how many agents, browser at the same time",
  },
  browserEngine: {
    page: "browser",
    label: "Which browser",
    about: "Chrome, Chromium, Edge or Brave on this computer, or TeleFlock's own.",
    words: "engine, browser engine, chrome, chromium, edge, brave, program path, executable, organization, blocked by policy",
  },
  browserDownload: {
    page: "browser",
    label: "TeleFlock's own browser",
    about: "For when yours can't be used, or you have none.",
    words: "download browser, chrome for testing, install browser",
  },
  browserProfile: {
    page: "browser",
    label: "Profile folder",
    about: "Cookies, logins and history live here.",
    words: "browser data, browser folder, user data",
  },
  browserDownloads: {
    page: "browser",
    label: "Downloads folder",
    about: "Where files downloaded in the browser go.",
    words: "downloaded files, download location",
  },
  browserMicrosoft: {
    page: "browser",
    label: "Sign in to Microsoft with your Windows account",
    about: "Microsoft sites sign in by themselves, for agents you let use the browser too.",
    words: "windows account, microsoft sign-in, single sign-on, sso, office, entra, azure",
    on: (d) => d.windows,
  },
  browserClear: {
    page: "browser",
    label: "Clear browsing data",
    about: "Clearing cookies signs you out of every site there.",
    words: "cookies, cache, history, delete data, sign out of sites, privacy",
  },
  recordings: {
    page: "browser",
    label: "Recordings",
    about: "Walkthroughs recorded in the browser, on this computer until you send one.",
    words: "screen recording, video, walkthrough, record browser",
  },

  quickCapture: {
    page: "shortcuts",
    label: ACTIONS.quickCapture.label,
    about: "A key that opens a small box over any app.",
    words: "global shortcut, system-wide shortcut, hotkey, keybinding, capture, screenshot to agent, tray",
    on: (d) => d.app && !d.phone,
  },
  keyboardShortcuts: {
    page: "shortcuts",
    label: "Keyboard shortcuts",
    about: "Every key TeleFlock knows.",
    words: "keys, hotkeys, keybindings, keyboard, cheat sheet",
    action: true,
  },

  deviceName: {
    page: "connections",
    label: "Device name",
    about: "Your other devices see it beside the prompts you send.",
    words: "rename computer, rename phone, name of this device, author",
  },
  hosts: {
    page: "connections",
    label: VIEWS.hosts.label,
    about: "The machines your agents run on: add, edit, set up.",
    words: "add host, server, machine, ssh, tailscale, wsl, connect, host setup, auto-update omp, herdr updates, update omp",
    opens: "hosts",
  },
  tailscale: {
    page: "connections",
    label: "Tailscale",
    about: "Reach your hosts through Tailscale inside TeleFlock, without a VPN.",
    words: "vpn, tailnet, sign in, auth key, headscale, magicdns",
    on: (d) => d.tailnet,
  },
  forwarding: {
    page: "connections",
    label: "Forwarding between hosts",
    about: "Let one host's agents use another: its shell, tools and ports.",
    words: "forward, tunnel, port, relay, tf-forward, remote browser",
    opens: "forward",
  },

  update: {
    page: "updates",
    label: "Check for updates",
    about: "New versions come from TeleFlock's GitHub releases.",
    words: "update teleflock, upgrade, new version, latest version, install, download",
    action: true,
    on: (d) => d.app,
  },
  autoUpdate: {
    page: "updates",
    label: "Automatic updates",
    about: "Checked at launch, hourly and when you come back to TeleFlock.",
    words: "auto update, upgrade by itself, background update",
    on: (d) => d.app,
  },
  whatsNew: {
    page: "updates",
    label: "What's new",
    about: "The release notes of this version.",
    words: "changelog, release notes, changes, news",
    action: true,
  },
  hints: {
    page: "updates",
    label: "Hints",
    about: "A line beside a control the first few times you see it.",
    words: "tips, captions, tutorial, help, explain, show hints again, onboarding",
  },
  about: {
    page: "updates",
    label: "About TeleFlock",
    about: "Version, platform and where its data is.",
    words: "version, build, platform, data folder, data directory, hostd, backend, info",
    action: true,
  },

  toolsRead: {
    page: "agents",
    label: "Look at TeleFlock",
    about: "The board, usage and limits, the activity feed and automations.",
    words: "agent tools, permissions, allow, ask, read, what agents may do, teleflock commands",
    since: "0.9.8",
  },
  toolsDispatch: {
    page: "agents",
    label: "Start other agents",
    about: "In a worktree, a folder or a chat.",
    words: "agent tools, permissions, allow, ask, dispatch, agents start agents, what agents may do",
    since: "0.9.8",
  },
  toolsAutomations: {
    page: "agents",
    label: "Change automations",
    about: "Create, change, run, switch and delete them.",
    words: "agent tools, permissions, allow, ask, schedule, cron, what agents may do",
    since: "0.9.8",
  },
  toolsNotify: {
    page: "agents",
    label: "Notify you",
    about: "Send your devices a notification.",
    words: "agent tools, permissions, allow, ask, agents send notifications, what agents may do",
    since: "0.9.8",
  },
  decideForMe: {
    page: "agents",
    label: "Decide for me",
    about: "The ★ recommended option is picked when a question waits too long.",
    words: "auto answer, auto-answer, automatic answer, answer questions, unanswered, away, unattended, overnight, recommended option, timeout",
    since: "0.7.0",
  },
  suggestedReplies: {
    page: "agents",
    label: "Suggested replies",
    about: "One-tap answers when an agent ends its turn with a question.",
    words: "quick replies, smart replies, follow-ups, tiny model, one tap",
    since: "0.10.0",
  },
  limitResume: {
    page: "agents",
    label: "Resume after usage limits",
    about: "Agents stopped by a limit go on once usage is back.",
    words: "auto-resume, auto resume, rate limit, quota, provider limit, continue by itself, wait for limit",
    since: "0.7.0",
  },
  bringBack: {
    page: "agents",
    label: "Bring agents back after a reboot",
    about: "Agents that were running come back when the host starts again.",
    words: "restart host, reboot, boot service, start at login, startup, systemd, launchd, power cut",
    since: "0.7.0",
  },
  freshOmp: {
    page: "agents",
    label: "Restart idle agents onto the newest omp",
    about: "When you message one that still runs an older omp.",
    words: "update omp, omp version, stale agent, new omp, upgrade agents",
    since: "0.10.0",
  },
  refusalFallback: {
    page: "agents",
    label: "Refusal fallback",
    about: "Another model goes on with a turn the provider refused.",
    words: "refused, refusal, cyber, safety, classifier, switch model, opus, sonnet, blocked request",
    since: "0.9.0",
  },
  radarFiles: {
    page: "agents",
    label: "Collision radar",
    about: "Files it leaves out when it compares what agents change.",
    words: "conflict, same files, overlap, ignore list, ignore patterns, gitignore, lockfiles, ignored pairs, merge conflict",
    since: "0.10.0",
  },

  prFeedback: {
    page: "pull-requests",
    label: "Pull request feedback",
    about: "Reviews and comments reach the agent that opened the pull request.",
    words: "pr feedback, pr comments, review comments, merge request, issue comments, review bots, coderabbit, auto-send, github, gitlab, repositories to watch",
    since: "0.10.0",
  },
  reviewRequests: {
    page: "pull-requests",
    label: "Review requests",
    about: "Asked to review a pull request, an agent reviews it first and shows you what it found.",
    words: "requested review, review request, reviewer, code review, ai review, auto review, review agent, approve pull request, requested changes, github",
    since: "0.10.4",
  },

  alertRoute: {
    page: "alerts",
    label: "Alert the device you're using first",
    about: "Off: every connected device gets every alert.",
    words: "routing, which device, alert the device in use, all devices, duplicate notifications",
    since: "0.7.0",
  },
  escalateAfter: {
    page: "alerts",
    label: "Alert more devices after",
    about: "When nobody looked at an alert in this time.",
    words: "escalate, escalation, unseen, delay, minutes, nobody saw it",
    since: "0.7.0",
  },
  escalateTo: {
    page: "alerts",
    label: "Which devices then",
    about: "Phones are the devices you carry.",
    words: "escalate to, escalation, phones, all devices",
    since: "0.7.0",
  },
  pushServices: {
    page: "alerts",
    label: "Push services",
    about: "Reach you with no app open: ntfy, Pushover or your own webhook.",
    words: "push, push channels, push notifications, ntfy, pushover, webhook, slack, telegram, iphone, when closed, no app",
    since: "0.7.0",
  },
  devicesNow: {
    page: "alerts",
    label: "Devices now",
    about: "Apps connected to this host, and which one counts as in use.",
    words: "connected devices, clients, presence, who is connected",
    since: "0.7.0",
  },
  testAlert: {
    page: "alerts",
    label: "Send a test alert",
    about: "It goes the way a real one does.",
    words: "test, try, check alerts, not arriving",
    since: "0.7.0",
  },

  idleShells: {
    page: "cleanup",
    label: "Close idle shells",
    about: "Shells nobody uses, closed by the host itself.",
    words: "terminals, panes, unused shells, janitor, auto close, idle shell",
    since: "0.9.0",
  },
  idleShellsAfter: {
    page: "cleanup",
    label: "A shell is idle after",
    about: "No agent, nothing running and no input or output for this long.",
    words: "idle shell, threshold, hours, timeout",
    since: "0.9.0",
  },
  worktrees: {
    page: "cleanup",
    label: "Worktrees and disk space",
    about: "Delete merged or stale worktrees, clear omp's storage.",
    words: "cleanup, clean up, disk full, free space, prune, delete worktrees, merged, stale, storage",
    opens: "cleanup",
  },

  ompSettings: {
    page: "omp",
    label: VIEWS.omp.label,
    about: "Models, roles, tools, approvals and everything else omp can be set to.",
    words: "omp config, model roles, default model, approvals, compaction, harness, advisor",
    opens: "omp",
  },
  ompMcp: {
    page: "omp",
    label: VIEWS.mcp.label,
    about: "Tool servers: add, sign in, test, turn on or off.",
    words: "mcp, tools, model context protocol, integrations, oauth, connectors",
    opens: "mcp",
  },
  ompPlugins: {
    page: "omp",
    label: VIEWS.plugins.label,
    about: "Install, update, turn on or off.",
    words: "skills, plugins, marketplace, extensions, commands, hooks",
    opens: "plugins",
  },
  ompRules: {
    page: "omp",
    label: VIEWS.rules.label,
    about: "What agents should follow, everywhere or in one project.",
    words: "agents.md, claude.md, instructions, guidelines, conventions",
    opens: "rules",
  },
  ompAccounts: {
    page: "omp",
    label: VIEWS.accounts.label,
    about: "Subscriptions and API keys omp signs in with.",
    words: "login, sign in, api key, subscription, claude, chatgpt, link account",
    opens: "accounts",
  },
} as const satisfies Record<string, Setting>;

export type SettingId = keyof typeof TABLE;
export const SETTINGS: Readonly<Record<SettingId, Setting>> = TABLE;
/** Every setting, in the order of the pages and of the rows on them. */
export const SETTING_IDS = Object.keys(TABLE) as SettingId[];

/** Whether this device has the setting: its page is there, and nothing about the device rules it out. */
export function isOffered(id: SettingId, d: SettingsDevice): boolean {
  const s = SETTINGS[id];
  return (PAGES[s.page].on?.(d) ?? true) && (s.on?.(d) ?? true);
}

/** A label or line of the catalog as this device says it. */
export function worded(text: string, phone = isAndroid): string {
  return text.replaceAll("{device}", phone ? "phone" : "computer");
}
