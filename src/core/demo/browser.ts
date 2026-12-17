/**
 * The demo's TeleFlock Browser, the app core's side (`?demo`; tf-client's `browser` module,
 * docs/architecture.md §5.2): `browser.*` answered over the in-process fake Chromium (`wsUrl`
 * `demo:browser`, `src/features/browser/demo`). It runs from the start with quota and ci on forge
 * attached, each driving its own tab in bursts while it works, and expenses asking for it
 * (`./browserAgents`). Allow attaches the agent (it opens a tab of its own a moment later), Deny
 * tells it no; an `agent.answer` of a request is answered here, as on a computer with the browser.
 * The cap queues allowed requests; detach, take over, hand back and lending change the tab owners
 * it reports; locking one of the user's tabs (or a lent one) for agents adds it to `lockedTabs`
 * until it is unlocked or the browser stops or relaunches; an "Allow once" attachment ends with
 * the agent's turn. Engines, the Chrome for Testing download (with Cancel), clearing data and the
 * config are simulated: nothing touches this computer.
 *
 * Extensions (`browser.extension*`) come from the demo's Chrome Web Store (`DEMO_EXTENSIONS`):
 * TeleFlock's Example Pass (its popup fills the mail sign-in form; a newer version that wants the
 * browsing history is held) and the browser's own Night Mode (a button without a popup). Inspecting
 * one "downloads and checks" it for a moment and stages the offer; adding takes exactly that offer
 * (version and hash) within 15 minutes. A button for a tab goes to the fake browser
 * (`triggerDemoExtensionAction`), which opens the popup over that tab.
 *
 * Demo knob (the page's URL): `?demo&browser=blocked`: this computer's policy blocks remote control
 * of its browsers (Google Chrome and Chromium; Chrome for Testing reads a policy of its own). It
 * opens on the block the app found when it started the browser: TeleFlock's own browser is not
 * downloaded, so it is offered; nothing is attached and expenses still asks. "Use TeleFlock's
 * browser" downloads it, chooses it and starts it; once it is there, a start of a blocked engine
 * runs it instead. `?demo&browser=old`: the browser found is Chromium 142, too old for extensions
 * from TeleFlock (149 or newer): the list says so, and inspecting, adding and buttons fail.
 *
 * `?demo&signin=…` shows Settings → Browser as on a Windows computer, with "Sign in to Microsoft
 * with your Windows account" (`BrowserConfig.microsoftSignIn`, off until turned on): `windows` the
 * user's choice decides; `org-off` / `org-on` the organization's policy turns it off / on (the
 * switch can't change it); `profile` the browser's profile has it off, set there by someone else
 * than TeleFlock, so turning it on changes nothing; `edge` / `other` the browser it runs can't use
 * it (Microsoft Edge with its own sign-in, a browser without Chrome's integration).
 */
import type {
  AppEvent,
  BrowserBlocked,
  BrowserConfig,
  BrowserDownload,
  BrowserEngine,
  BrowserExtension,
  BrowserExtensionHeld,
  BrowserExtensionOffer,
  BrowserExtensionSource,
  BrowserExtensions,
  BrowserFallback,
  BrowserInstall,
  BrowserMicrosoftSignIn,
  BrowserRequest,
  BrowserScope,
  BrowserState,
  BrowserStatus,
  BrowserTabOwner,
} from "@/core/gen";
import { apiError, type CoreError } from "../errors";
import { formatBytes } from "../upload";
import type { AgentSim } from "./agent";
import { DEMO_BROWSER_TABS, DEMO_BROWSER_WS, DEMO_EXTENSIONS, DEMO_NIGHT_MODE, DEMO_PASS, type DemoExtension, demoExtension, openDemoAgentTab, triggerDemoExtensionAction } from "./browserTabs";
import type { DemoClock } from "./clock";
import type { DemoHost } from "./host";
import { hash } from "./rng";

/** `?demo&browser=blocked` / `?demo&browser=old`. */
export type DemoBrowserKnob = "blocked" | "old" | null;

/** `?demo&signin=…`: Microsoft sign-in with the Windows account, as on a Windows computer. */
export type DemoSignInKnob = "windows" | "org-off" | "org-on" | "profile" | "edge" | "other" | null;

export interface DemoBrowserEnv {
  clock: DemoClock;
  emit(e: AppEvent): void;
  hosts(): Iterable<DemoHost>;
  /** This device's name (Settings): hosts show it as whose browser an agent drives. */
  device(): string;
  /** Demo knob (`?demo&browser=…`); read from the page URL when absent. */
  knob?: DemoBrowserKnob;
  /** Demo knob (`?demo&signin=…`); read from the page URL when absent. */
  signIn?: DemoSignInKnob;
}

type Run = "off" | "starting" | "running" | "error";

interface Attached {
  hostId: string;
  agentId: string;
  name: string;
  since: number;
  hostPort: number;
  scope: BrowserScope;
  activeAt?: number;
}

/** A tab that isn't plainly the user's (the proxy's registry). */
interface Owned {
  hostId: string;
  agentId: string;
  lent: boolean;
  takenOver: boolean;
  activeAt?: number;
}

/** An allowed request at the cap. */
interface Waiting {
  requestId: string;
  hostId: string;
  agentId: string;
  scope: BrowserScope;
}

/** One of the profile's extensions (`browser.extensions`). */
interface ExtensionItem {
  readonly ext: DemoExtension;
  version: string;
  readonly source: BrowserExtensionSource;
  /** TeleFlock's: what the user approved adding it; a newer version that wants more is held. */
  approved?: readonly string[];
  held?: BrowserExtensionHeld;
  checked?: number;
}

/** An inspected extension waiting for `browser.extensionAdd`: the package the user reviews. */
interface Staged {
  ext: DemoExtension;
  version: string;
  hash: string;
  at: number;
}

const DATA_DIR = "/home/demo/.local/share/dev.teleflock.app/browser";
const DOWNLOAD_DIR = "/home/demo/Downloads";
const CDP_PORT = 39_222;
const CAP_DEFAULT = 4;
const CAP_MAX = 16;
const CFT_VERSION = "156.0.7531.40";
const CFT_SIZE = 201_329_937;
/** The browsers this computer has. */
const FOUND: readonly BrowserEngine[] = [
  { name: "Google Chrome", path: "/usr/bin/google-chrome-stable", version: "156.0.7531.42" },
  { name: "Chromium", path: "/usr/bin/chromium", version: "155.0.7489.118" },
];
const CFT: BrowserEngine = { name: "Chrome for Testing", path: `${DATA_DIR}/engine/chrome-linux64/chrome`, version: CFT_VERSION, builtin: true };
/** `?demo&browser=old`: the only browser found. */
const OLD_CHROMIUM: BrowserEngine = { name: "Chromium", path: "/usr/bin/chromium", version: "142.0.7300.50" };
/** The first Chromium that loads extensions for TeleFlock and opens their popups. */
const EXTENSIONS_MAJOR = 149;
/** Inspecting an extension downloads and checks its package, about this long. */
const INSPECT_MS = 900;
/** An inspected extension waits this long for `browser.extensionAdd`. */
const STAGED_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
const EXTENSION_ID = /^[a-p]{32}$/;
/** Launching, as a real Chromium takes about this long. */
const START_MS = 1200;
/** A browser the organization's policy blocks says so about this soon; the core stops it at once. */
const BLOCK_MS = 500;
/** Agents' activity reaches the status at most this often (the core's ~2 s). */
const DRIVE_MS = 2000;
/** A working agent drives for two bursts of this length, then rests for one. */
const BURST_MS = 12_000;
/** A newly attached agent opens its first tab after this long. */
const OPEN_TAB_MS = 2500;
/** The user's window (`DEMO_BROWSER_TABS`): an agent's first tab opens there while the browser has its own window. */
const USER_WINDOW = 1;
const INSTALL_TICK_MS = 400;
/** The page each agent opens first; others read the docs. */
const FIRST_PAGE: Record<string, string> = { expenses: "https://mail.example.com/inbox" };

const keyOf = (hostId: string, agentId: string) => `${hostId}::${agentId}`;

function str(p: Record<string, unknown>, k: string): string {
  const v = p[k];
  if (typeof v !== "string" || !v) throw apiError("invalid_params", `missing ${k}`);
  return v;
}

/**
 * The extension a source names: its id, or the address of its page in the Chrome Web Store
 * (`chromewebstore.google.com/detail/<name>/<id>`, the older `chrome.google.com/webstore/detail/…`),
 * with or without `https://`, query and fragment.
 */
function extensionIdOf(source: string): string | undefined {
  const s = source.trim();
  if (EXTENSION_ID.test(s)) return s;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return undefined;
  }
  const parts = u.pathname.split("/").filter(Boolean);
  const path = u.hostname === "chromewebstore.google.com" ? parts : u.hostname === "chrome.google.com" && parts[0] === "webstore" ? parts.slice(1) : [];
  return path[0] === "detail" ? path.slice(1).find((p) => EXTENSION_ID.test(p)) : undefined;
}

/** The SHA-256 the demo gives a package: 64 hex digits, the same for an extension's version every time. */
function packageHash(id: string, version: string): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += hash(`${id}@${version}#${i}`).toString(16).padStart(8, "0");
  return out;
}

/** Toolbar icons: each extension's letter on a rounded square in its colour. */
const ICONS: ReadonlyMap<string, string> = new Map(
  DEMO_EXTENSIONS.map((e) => [
    e.id,
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${e.color}"/><text x="16" y="22.5" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="18" font-weight="700" fill="#ffffff">${e.letter}</text></svg>`)}`,
  ]),
);

/** What the demo takes for a program: a known engine, or an absolute path to a file. */
function runnable(path: string): boolean {
  return FOUND.some((e) => e.path === path) || path === CFT.path || (/^(\/|[A-Za-z]:[\\/])/.test(path) && !/[\\/]$/.test(path));
}

function readKnob(): DemoBrowserKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("browser");
    return v === "blocked" || v === "old" ? v : null;
  } catch {
    return null;
  }
}

function readSignInKnob(): DemoSignInKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("signin");
    return v === "windows" || v === "org-off" || v === "org-on" || v === "profile" || v === "edge" || v === "other" ? v : null;
  } catch {
    return null;
  }
}

/** What the core's `signin` module says (`browser.config`): a browser that can't use it first, then the organization's policy, then a value in the profile TeleFlock didn't set, then the user's choice. */
function signInState(on: boolean, knob: Exclude<DemoSignInKnob, null>): BrowserMicrosoftSignIn {
  if (knob === "edge" || knob === "other") return { on, active: false, unavailable: knob === "edge" ? "edge" : "browser" };
  if (knob === "org-off" || knob === "org-on") return { on, active: knob === "org-on", decidedBy: "organization" };
  if (knob === "profile") return on ? { on, active: false, decidedBy: "profile" } : { on, active: false };
  return { on, active: on };
}

export class DemoBrowser {
  private run: Run = "off";
  private headed = false;
  /** The engine it runs (`running`). */
  private engine: BrowserEngine | undefined;
  private config: { enginePath?: string; headed: boolean; cap: number; shareTabs: boolean; microsoftSignIn: boolean } = { headed: false, cap: CAP_DEFAULT, shareTabs: true, microsoftSignIn: false };
  /** `?demo&signin=…`: Settings → Browser shows Microsoft sign-in with the Windows account. */
  private readonly signIn: Exclude<DemoSignInKnob, null> | null;
  private cftInstalled = false;
  private install: BrowserInstall | undefined;
  /** The running download's Cancel, and whether it starts the browser when done (`installEngine {start}`). */
  private download: { cancel(): void; start: boolean } | null = null;
  /** `?demo&browser=blocked`: this computer's policy blocks remote control of the browsers it has (not of Chrome for Testing). */
  private readonly policy: boolean;
  /** The browsers this computer has (`?demo&browser=old`: an old Chromium only). */
  private readonly found: readonly BrowserEngine[];
  /** Engines a start found blocked here (paths); Automatic passes over them. */
  private readonly blockedPaths = new Set<string>();
  /** The last start found an engine blocked (until the next start or stop), and what the status says. */
  private blocked: BrowserBlocked | undefined;
  private message: string | undefined;
  private attached: Attached[] = [];
  /** Being attached (counted against the cap until the host answered). */
  private readonly attaching = new Set<string>();
  private waiting: Waiting[] = [];
  private readonly owners = new Map<string, Owned>();
  /** Tabs the user locked for agents (`browser.lockTab`): the proxy's locks. */
  private readonly locked = new Set<string>();
  /** Every agent's last known name: a detached agent's tabs keep showing it. */
  private readonly names = new Map<string, string>();
  private starting: Promise<boolean> | null = null;
  /** Bumped by every stop: a launch in flight from before it doesn't come up. */
  private gen = 0;
  private sent = "";
  private nextWindow = 10;
  private tabSeq = 0;
  private readonly stopDrive: () => void;
  /** TeleFlock's extensions in the order they were added, and the browser's own. */
  private ours: ExtensionItem[];
  private theirs: ExtensionItem[];
  private readonly staged = new Map<string, Staged>();
  /** `BrowserStatus.extensionsRev`, and the `browser.extensions` answer it counts. */
  private extensionsSeen = { rev: 1, key: "" };

  constructor(private readonly env: DemoBrowserEnv) {
    const knob = env.knob === undefined ? readKnob() : env.knob;
    this.policy = knob === "blocked";
    this.found = knob === "old" ? [OLD_CHROMIUM] : FOUND;
    this.signIn = env.signIn === undefined ? readSignInKnob() : env.signIn;
    this.stopDrive = env.clock.every(DRIVE_MS, () => this.drive());
    // Example Pass checked the store 3 hours ago and found a version that also wants the browsing history.
    const now = env.clock.now();
    const added = ["Read your browsing history"];
    this.ours = [{ ext: DEMO_PASS, version: "3.2.1", source: "teleflock", approved: DEMO_PASS.permissions.filter((p) => !added.includes(p)), held: { version: DEMO_PASS.version, added, at: now - HOUR_MS }, checked: now - 3 * HOUR_MS }];
    this.theirs = [{ ext: DEMO_NIGHT_MODE, version: DEMO_NIGHT_MODE.version, source: "browser" }];
  }

  dispose(): void {
    this.stopDrive();
  }

  /**
   * `?demo` with its hosts: it runs, quota and ci drive their tabs, expenses asks (`DemoBrowserAgents.seed`).
   * `?demo&browser=blocked`: the start the app made found Google Chrome blocked; nothing is attached, expenses asks.
   */
  seed(): void {
    if (this.policy) {
      for (const h of this.env.hosts()) h.browser.seed(this.env.device(), false);
      const engine = this.preferred();
      if (engine) this.refused(engine);
      return;
    }
    this.run = "running";
    this.engine = this.preferred();
    for (const h of this.env.hosts()) {
      for (const s of h.browser.seed(this.env.device())) {
        const sim = h.agentSims().find((x) => x.agent.id === s.agentId);
        if (!sim) continue;
        this.attached.push({ hostId: h.id, agentId: s.agentId, name: sim.agent.name, since: s.since, hostPort: s.port, scope: "session" });
        this.names.set(keyOf(h.id, s.agentId), sim.agent.name);
      }
    }
    for (const t of DEMO_BROWSER_TABS) if (t.owner && this.isAttached(t.owner.hostId, t.owner.agentId)) this.owners.set(t.targetId, { ...t.owner, lent: false, takenOver: false });
  }

  // ---------------------------------------------------------------- status

  private engines(): BrowserEngine[] {
    return (this.cftInstalled ? [...this.found, CFT] : [...this.found]).map((e) => (this.blockedPaths.has(e.path) ? { ...e, blocked: true } : e));
  }

  /** The engine `browser.start` would run: the configured one, else the first found that isn't blocked. */
  private preferred(): BrowserEngine | undefined {
    const path = this.config.enginePath;
    const engines = this.engines();
    if (!path) return engines.find((e) => !e.blocked) ?? engines[0];
    return engines.find((e) => e.path === path) ?? { name: path.split(/[\\/]/).pop() || path, path, ...(this.blockedPaths.has(path) ? { blocked: true } : {}) };
  }

  private ownDownload(): BrowserDownload {
    return { version: CFT_VERSION, available: true, installed: this.cftInstalled, size: CFT_SIZE };
  }

  status(): BrowserStatus {
    const running = this.run === "running";
    const state: BrowserState = this.run;
    return {
      state,
      engine: running ? this.engine : this.preferred(),
      headed: this.run === "off" ? this.config.headed : this.headed,
      cdpPort: running ? CDP_PORT : undefined,
      wsUrl: running ? DEMO_BROWSER_WS : undefined,
      profileDir: `${DATA_DIR}/profile`,
      downloadDir: DOWNLOAD_DIR,
      message: this.message,
      blocked: this.blocked,
      install: this.install,
      cap: this.config.cap,
      shareTabs: this.config.shareTabs,
      attachments: this.attached.map((a) => ({ hostId: a.hostId, agentId: a.agentId, agentName: a.name, since: a.since, hostPort: a.hostPort, scope: a.scope, connections: running ? 1 : 0, activeAt: a.activeAt })),
      requests: this.requests(),
      tabs: this.tabs(),
      lockedTabs: this.locked.size > 0 ? [...this.locked].sort() : undefined,
      extensionsRev: this.extensionsRev(),
    };
  }

  /** One more whenever `browser.extensions` would answer differently than at the status before. */
  private extensionsRev(): number {
    const key = JSON.stringify(this.extensions());
    const seen = this.extensionsSeen;
    if (key !== seen.key) this.extensionsSeen = { rev: seen.key ? seen.rev + 1 : seen.rev, key };
    return this.extensionsSeen.rev;
  }

  private requests(): BrowserRequest[] {
    const out: BrowserRequest[] = [];
    for (const h of this.env.hosts()) {
      if (!h.online) continue;
      for (const q of h.browser.requests()) {
        const w = this.waiting.find((x) => x.requestId === q.id);
        out.push({ id: q.id, hostId: h.id, agentId: q.agentId, agentName: q.agentName, reason: q.reason, at: q.at, waiting: !!w, scope: w?.scope });
      }
    }
    return out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  private tabs(): BrowserTabOwner[] {
    return [...this.owners]
      .map(([targetId, o]) => ({
        targetId,
        hostId: o.hostId,
        agentId: o.agentId,
        agentName: this.names.get(keyOf(o.hostId, o.agentId)) ?? o.agentId,
        lent: o.lent,
        takenOver: o.takenOver,
        detached: !this.isAttached(o.hostId, o.agentId),
        activeAt: o.activeAt,
      }))
      .sort((a, b) => keyOf(a.hostId, a.agentId).localeCompare(keyOf(b.hostId, b.agentId)) || a.targetId.localeCompare(b.targetId));
  }

  /** `AppEvent::Browser` when the status changed since the last one sent. */
  private emit(): void {
    const status = this.status();
    const json = JSON.stringify(status);
    if (json === this.sent) return;
    this.sent = json;
    this.env.emit({ type: "browser", status });
  }

  // ---------------------------------------------------------------- methods

  async call(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "browser.status":
        return this.status();
      case "browser.start":
        await this.start(typeof p.headed === "boolean" ? p.headed : this.config.headed);
        break;
      case "browser.stop":
        this.stop();
        break;
      case "browser.attach":
        await this.attach(str(p, "hostId"), str(p, "agentId"), "session", p.overCap === true);
        break;
      case "browser.detach":
        this.detach(str(p, "hostId"), str(p, "agentId"));
        break;
      case "browser.answer":
        await this.answer(p);
        break;
      case "browser.config":
        return this.configView();
      case "browser.configSet":
        return this.configSet(p);
      case "browser.installEngine":
        this.installEngine(p.start === true);
        break;
      case "browser.cancelInstall":
        this.download?.cancel();
        break;
      case "browser.clearData":
        await this.clear(p.what);
        break;
      case "browser.stageFile":
        return { path: `${DATA_DIR}/staged/${String(p.name ?? "file").split(/[\\/]/).pop() || "file"}` };
      case "browser.revealDownload":
      case "browser.revealProfile":
        throw apiError("unsupported", "The demo can't open folders on this computer", { hint: "TeleFlock on your computer shows it in the file manager" });
      case "browser.takeOver":
        this.takeOver(str(p, "targetId"));
        break;
      case "browser.handBack":
        this.handBack(str(p, "targetId"));
        break;
      case "browser.lendTab":
        this.lend(str(p, "targetId"), str(p, "hostId"), str(p, "agentId"));
        break;
      case "browser.lockTab":
        this.lock(str(p, "targetId"), p.locked);
        break;
      case "browser.extensions":
        return this.extensions();
      case "browser.extensionInspect":
        return this.inspectExtension(str(p, "source"));
      case "browser.extensionAdd":
        return this.addExtension(str(p, "id"), str(p, "version"), str(p, "hash"));
      case "browser.extensionRemove":
        return this.removeExtension(str(p, "id"));
      case "browser.extensionKeep":
        return this.keepExtension(str(p, "id"));
      case "browser.extensionAction":
        this.extensionAction(str(p, "id"), str(p, "targetId"));
        return {};
      default:
        throw apiError("unknown_method", `Unknown app method ${method}`);
    }
    this.emit();
    return this.status();
  }

  /**
   * An `agent.answer` of a browser request goes to `browser.answer` (tf-client `route_answer`);
   * `undefined`: not one, for the host to answer.
   */
  routeAnswer(hostId: string, p: Record<string, unknown>): Promise<unknown> | undefined {
    const host = this.hostOf(hostId);
    const requestId = typeof p.requestId === "string" ? p.requestId : "";
    const sim = host?.browser.asker(requestId);
    if (!sim || sim.agent.id !== p.agentId || !sim.agent.needs?.browser) return undefined;
    const a = (p.answer ?? {}) as { choices?: unknown; cancel?: unknown };
    const choice = a.cancel === true ? "deny" : Array.isArray(a.choices) ? a.choices[0] : undefined;
    if (choice !== "session" && choice !== "turn" && choice !== "deny") return undefined;
    return this.call("browser.answer", choice === "deny" ? { requestId, allow: false } : { requestId, allow: true, scope: choice }).then(() => ({}));
  }

  /** A host's state changed: agents' names, "Allow once" turns that ended, requests answered or withdrawn there. */
  hostChanged(hostId: string): void {
    const host = this.hostOf(hostId);
    if (host?.online) {
      const ended: Attached[] = [];
      for (const a of this.attached) {
        if (a.hostId !== hostId) continue;
        const sim = this.simOf(host, a.agentId);
        if (sim && sim.agent.name !== a.name) {
          a.name = sim.agent.name;
          this.names.set(keyOf(a.hostId, a.agentId), a.name);
        }
        // "Allow once": the bridge ends it with the agent's turn.
        if (a.scope === "turn" && (!sim || (sim.agent.state !== "working" && sim.agent.state !== "blocked"))) ended.push(a);
      }
      for (const a of ended) this.detach(a.hostId, a.agentId);
    }
    if (this.waiting.length) {
      const pending = new Set(this.requests().map((r) => r.id));
      this.waiting = this.waiting.filter((w) => pending.has(w.requestId));
    }
    this.emit();
  }

  // ---------------------------------------------------------------- lifecycle

  private async start(headed: boolean): Promise<void> {
    if (this.run === "running" && this.headed === headed) return;
    const gen = ++this.gen;
    this.run = "starting";
    this.headed = headed;
    // A new browser process: its tabs' locks are gone (tf-client's proxy forgets them).
    this.locked.clear();
    this.blocked = undefined;
    this.message = undefined;
    this.emit();
    const launched = this.launch(gen);
    this.starting = launched.then((r) => r === "running");
    const r = await launched;
    if (gen === this.gen) this.starting = null;
    if (r === "stopped") throw apiError("browser_failed", "The browser was stopped while it started");
    if (r !== "running") throw r;
  }

  /**
   * One start (tf-client `run::start`): the preferred engine. One the policy blocks says so a moment
   * later and is marked; TeleFlock's own browser then runs instead when it is downloaded, chosen from
   * now on, else the start fails with the offer.
   */
  private async launch(gen: number): Promise<"running" | "stopped" | CoreError> {
    // After `ms`: whether this start is still the current one. Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    const current = (ms: number) => new Promise<boolean>((resolve) => this.env.clock.after(ms, () => resolve(gen === this.gen)));
    const engine = this.preferred();
    const refusing = engine && this.policy && this.found.some((e) => e.path === engine.path) ? engine : undefined;
    // One wait for the refusal and TeleFlock's own browser starting right after (a demo clock fires timers, not what they lead to).
    if (!(await current(refusing ? BLOCK_MS + (this.cftInstalled ? START_MS : 0) : START_MS))) return "stopped";
    if (refusing && this.refused(refusing) === "offer") return apiError("browser_blocked", this.message ?? "");
    this.run = "running";
    this.engine = refusing ? CFT : engine;
    if (refusing) {
      this.config = { ...this.config, enginePath: CFT.path };
      this.say(refusing, "switched");
    }
    this.emit();
    return "running";
  }

  /**
   * The policy blocked `engine` (tf-client `on_blocked`): it is marked, and TeleFlock's own browser
   * takes over when it is downloaded; else it is offered and the browser stays down.
   */
  private refused(engine: BrowserEngine): BrowserFallback {
    this.blockedPaths.add(engine.path);
    if (this.cftInstalled) return "switched";
    this.run = "error";
    this.say(engine, "offer");
    this.emit();
    return "offer";
  }

  /** What the status says about a block (tf-client `notice`); this computer's policy leaves Chrome for Testing alone. */
  private say(engine: BrowserEngine, fallback: "switched" | "offer"): void {
    this.blocked = { engine: { ...engine, blocked: true }, fallback, download: fallback === "offer" ? this.ownDownload() : undefined, at: this.env.clock.now() };
    this.message =
      fallback === "switched"
        ? `${engine.name} is blocked for remote control by your organization; TeleFlock uses its own browser.`
        : `${engine.name} is blocked for remote control by your organization. TeleFlock can use its own browser instead (Chrome for Testing, ${formatBytes(CFT_SIZE)}).`;
  }

  private async ensureRunning(): Promise<void> {
    if (this.run === "running") return;
    if (this.starting && (await this.starting)) return;
    await this.start(this.config.headed);
  }

  private stop(): void {
    this.gen++;
    this.starting = null;
    this.waiting = [];
    this.locked.clear();
    for (const a of [...this.attached]) this.detach(a.hostId, a.agentId);
    this.run = "off";
    this.engine = undefined;
    this.blocked = undefined;
    this.message = undefined;
  }

  private async clear(what: unknown): Promise<void> {
    if (what !== "cookies" && what !== "cache" && what !== "everything") throw apiError("invalid_params", "what: cookies, cache or everything");
    if (what !== "everything" || (this.run !== "running" && this.run !== "starting")) return;
    // The whole profile goes: the browser restarts with a new one (attachments stay).
    const headed = this.headed;
    this.gen++;
    this.run = "off";
    this.emit();
    await this.start(headed);
  }

  // ---------------------------------------------------------------- agents

  private hostOf(hostId: string): DemoHost | undefined {
    for (const h of this.env.hosts()) if (h.id === hostId) return h;
    return undefined;
  }

  private simOf(host: DemoHost, agentId: string): AgentSim | undefined {
    return host.agentSims().find((s) => s.agent.id === agentId);
  }

  /** The agent's host, when it can attach an agent now (tf-client `browser_link`). */
  private link(hostId: string): DemoHost {
    const h = this.hostOf(hostId);
    if (!h) throw apiError("not_found", `unknown host \`${hostId}\``);
    if (!h.online) throw apiError("not_connected", `${h.profile.name} is not connected`, { hint: "Connect the host and try again", retryable: true });
    if (!h.browser.available) {
      throw apiError("unsupported", `${h.profile.name} runs a tf-hostd older than 0.9.0, without the TeleFlock Browser`, { hint: "TeleFlock updates it when it connects to the host again" });
    }
    return h;
  }

  private isAttached(hostId: string, agentId: string): boolean {
    return this.attached.some((a) => a.hostId === hostId && a.agentId === agentId);
  }

  /** Agents attached or being attached. */
  private inUse(): number {
    return this.attached.length + [...this.attaching].filter((k) => !this.attached.some((a) => keyOf(a.hostId, a.agentId) === k)).length;
  }

  private admits(key: string, overCap: boolean): boolean {
    return overCap || this.attaching.has(key) || this.attached.some((a) => keyOf(a.hostId, a.agentId) === key) || this.inUse() < this.config.cap;
  }

  /** Attaches an agent: a slot under the cap (unless `overCap`), the browser started, then its host told. */
  private async attach(hostId: string, agentId: string, scope: BrowserScope, overCap: boolean): Promise<void> {
    const host = this.link(hostId);
    const sim = this.simOf(host, agentId);
    if (!sim) throw apiError("not_found", `unknown agent \`${agentId}\``);
    const key = keyOf(hostId, agentId);
    if (!this.admits(key, overCap)) {
      const n = this.attached.length;
      throw apiError("browser_busy", `${n} agent${n === 1 ? "" : "s"} use the browser`, { hint: "Detach one of them, or attach anyway" });
    }
    this.attaching.add(key);
    let port: number;
    try {
      await this.ensureRunning();
      port = host.browser.attach(agentId, scope, this.env.device());
    } finally {
      this.attaching.delete(key);
    }
    const before = this.attached.find((a) => keyOf(a.hostId, a.agentId) === key);
    const a: Attached = { hostId, agentId, name: sim.agent.name, since: before?.since ?? this.env.clock.now(), hostPort: port, scope, activeAt: before?.activeAt };
    this.attached = before ? this.attached.map((x) => (x === before ? a : x)) : [...this.attached, a];
    this.names.set(key, sim.agent.name);
    this.waiting = this.waiting.filter((w) => keyOf(w.hostId, w.agentId) !== key);
    if (!this.ownsTab(hostId, agentId)) this.openTabSoon(hostId, agentId);
    this.emit();
  }

  private ownsTab(hostId: string, agentId: string): boolean {
    for (const o of this.owners.values()) if (o.hostId === hostId && o.agentId === agentId && !o.lent) return true;
    return false;
  }

  /**
   * The agent opens a tab of its own (its browser tool's first `open`): headless in a window of its
   * own, in its own window (headed) as a tab of the user's window, in front.
   */
  private openTabSoon(hostId: string, agentId: string): void {
    this.env.clock.after(OPEN_TAB_MS, () => {
      if (this.run !== "running" || !this.isAttached(hostId, agentId) || this.ownsTab(hostId, agentId)) return;
      const targetId = `demo-tab-${agentId}-${++this.tabSeq}`;
      this.owners.set(targetId, { hostId, agentId, lent: false, takenOver: false, activeAt: this.env.clock.now() });
      openDemoAgentTab({ targetId, url: FIRST_PAGE[agentId] ?? "https://docs.example.com/guide", window: this.headed ? USER_WINDOW : this.nextWindow++, owner: { hostId, agentId } });
      this.emit();
    });
  }

  /** Ends an attachment here and on its host: its own tabs stay (detached), lent ones go back to the user. */
  private detach(hostId: string, agentId: string): void {
    const key = keyOf(hostId, agentId);
    this.attached = this.attached.filter((a) => keyOf(a.hostId, a.agentId) !== key);
    for (const [id, o] of this.owners) if (o.lent && o.hostId === hostId && o.agentId === agentId) this.owners.delete(id);
    this.waiting = this.waiting.filter((w) => keyOf(w.hostId, w.agentId) !== key);
    this.hostOf(hostId)?.browser.detach(agentId);
    this.admitWaiting();
  }

  /** Allowed requests that fit under the cap now attach, oldest first. */
  private admitWaiting(): void {
    while (this.waiting.length > 0 && (this.run === "running" || this.run === "starting") && this.inUse() < this.config.cap) {
      const w = this.waiting.shift() as Waiting;
      void this.attach(w.hostId, w.agentId, w.scope, true).catch(() => this.emit());
    }
  }

  /** `browser.answer`: deny, attach, or wait for a free slot at the cap. */
  private async answer(p: Record<string, unknown>): Promise<void> {
    const requestId = str(p, "requestId");
    let found: { host: DemoHost; sim: AgentSim } | undefined;
    for (const host of this.env.hosts()) {
      const sim = host.online ? host.browser.asker(requestId) : undefined;
      if (sim) found = { host, sim };
    }
    if (!found) throw apiError("stale", "this request was already answered", { hint: "The agent may have stopped asking" });
    const { host, sim } = found;
    if (p.allow !== true) {
      this.waiting = this.waiting.filter((w) => w.requestId !== requestId);
      host.browser.deny(requestId);
      return;
    }
    const scope: BrowserScope = p.scope === "turn" ? "turn" : "session";
    const overCap = p.overCap === true;
    const key = keyOf(host.id, sim.agent.id);
    if (!this.admits(key, overCap)) {
      const w: Waiting = { requestId, hostId: host.id, agentId: sim.agent.id, scope };
      const i = this.waiting.findIndex((x) => keyOf(x.hostId, x.agentId) === key);
      this.waiting = i < 0 ? [...this.waiting, w] : this.waiting.map((x, j) => (j === i ? w : x));
      return;
    }
    await this.attach(host.id, sim.agent.id, scope, overCap);
  }

  /** Working agents drive their tabs in bursts (the proxy's `activeAt`, every ~2 s). */
  private drive(): void {
    if (this.run !== "running" || this.attached.length === 0) return;
    const now = this.env.clock.now();
    for (const a of this.attached) {
      const host = this.hostOf(a.hostId);
      const sim = host ? this.simOf(host, a.agentId) : undefined;
      if (sim?.agent.state !== "working" || Math.floor((now + hash(keyOf(a.hostId, a.agentId))) / BURST_MS) % 3 === 2) continue;
      a.activeAt = now;
      for (const o of this.owners.values()) if (o.hostId === a.hostId && o.agentId === a.agentId && !o.lent && !o.takenOver) o.activeAt = now;
    }
    this.emit();
  }

  // ---------------------------------------------------------------- tabs

  private mustRun(): void {
    if (this.run !== "running") throw apiError("not_running", "the browser is not running");
  }

  /** An agent's tab is the user's until handed back; a lent tab goes back to the user for good. */
  private takeOver(targetId: string): void {
    this.mustRun();
    const o = this.owners.get(targetId);
    if (!o) throw apiError("not_found", `No agent uses tab ${targetId}.`);
    if (o.lent) this.owners.delete(targetId);
    else o.takenOver = true;
  }

  private handBack(targetId: string): void {
    this.mustRun();
    const o = this.owners.get(targetId);
    if (!o) throw apiError("not_found", `No agent tab ${targetId}.`);
    o.takenOver = false;
  }

  private lend(targetId: string, hostId: string, agentId: string): void {
    this.mustRun();
    if (!this.isAttached(hostId, agentId)) throw apiError("not_found", "that agent is not attached to the browser");
    const o = this.owners.get(targetId);
    if (o) {
      if (o.hostId !== hostId || o.agentId !== agentId) throw apiError("invalid_params", "This tab belongs to another agent.");
      o.takenOver = false;
      return;
    }
    this.owners.set(targetId, { hostId, agentId, lent: true, takenOver: false });
  }

  /** A tab no agent opened (the user's, or one they lent) stays on its page for agents, or (`locked` false) no longer. */
  private lock(targetId: string, locked: unknown): void {
    this.mustRun();
    if (typeof locked !== "boolean") throw apiError("invalid_params", "missing locked");
    if (!locked) {
      this.locked.delete(targetId);
      return;
    }
    const o = this.owners.get(targetId);
    if (o && !o.lent) throw apiError("invalid_params", "An agent opened this tab: only your own tabs, and the ones you lend, can be locked.");
    this.locked.add(targetId);
  }

  // ---------------------------------------------------------------- engines and config

  private configView(): BrowserConfig {
    const microsoftSignIn = this.signIn ? signInState(this.config.microsoftSignIn, this.signIn) : undefined;
    return { enginePath: this.config.enginePath, headed: this.config.headed, cap: this.config.cap, shareTabs: this.config.shareTabs, microsoftSignIn, engines: this.engines(), download: this.ownDownload() };
  }

  /** `browser.configSet` replaces the saved config: absent fields are the defaults. */
  private configSet(p: Record<string, unknown>): BrowserConfig {
    const enginePath = typeof p.enginePath === "string" && p.enginePath.trim() ? p.enginePath.trim() : undefined;
    if (enginePath && !runnable(enginePath)) throw apiError("invalid_params", `${enginePath} is not a program on this computer`);
    const cap = typeof p.cap === "number" ? p.cap : CAP_DEFAULT;
    if (!Number.isInteger(cap) || cap < 1 || cap > CAP_MAX) throw apiError("invalid_params", `cap: 1 to ${CAP_MAX} agents`);
    this.config = { enginePath, headed: p.headed === true, cap, shareTabs: p.shareTabs !== false, microsoftSignIn: p.microsoftSignIn === true };
    this.admitWaiting();
    this.emit();
    return this.configView();
  }

  /**
   * Chrome for Testing "downloads" in about six seconds (Cancel stops it), then joins the engines.
   * `start` ("Use TeleFlock's browser"): then it is the chosen engine and the browser starts with it.
   */
  private installEngine(start: boolean): void {
    if (this.download) {
      this.download.start ||= start;
      return;
    }
    if (this.cftInstalled) {
      if (start) this.useOwn();
      return;
    }
    this.install = { version: CFT_VERSION };
    let progress = 0;
    const stop = this.env.clock.every(INSTALL_TICK_MS, () => {
      progress = Math.min(100, progress + 7);
      if (progress < 100) {
        this.install = { version: CFT_VERSION, progress };
        this.emit();
        return;
      }
      const then = this.download?.start === true;
      stop();
      this.download = null;
      this.install = undefined;
      this.cftInstalled = true;
      this.emit();
      if (then) this.useOwn();
    });
    const cancel = () => {
      stop();
      this.download = null;
      this.install = undefined;
    };
    this.download = { cancel, start };
  }

  /** TeleFlock's own browser becomes the chosen engine, and the browser starts with it (when it isn't running). */
  private useOwn(): void {
    this.config = { ...this.config, enginePath: CFT.path };
    void this.start(this.config.headed).catch(() => this.emit());
  }

  // ---------------------------------------------------------------- extensions

  /** `browser.extensions`: TeleFlock's in the order they were added, then the browser's own by name. */
  private extensions(): BrowserExtensions {
    const why = this.tooOld();
    const theirs = [...this.theirs].sort((a, b) => a.ext.name.localeCompare(b.ext.name));
    const items = [...this.ours, ...theirs].map((x): BrowserExtension => ({
      id: x.ext.id,
      name: x.ext.name,
      version: x.version,
      source: x.source,
      icon: ICONS.get(x.ext.id),
      action: true,
      popup: x.ext.popup?.page,
      // An engine too old doesn't load TeleFlock's; the browser's own are its business.
      enabled: !why || x.source === "browser",
      held: x.held,
      checked: x.checked,
    }));
    return { supported: !why, message: why, items };
  }

  /** Why the engine that runs (or would run) can't take extensions from TeleFlock: a Chromium before 149. */
  private tooOld(): string | undefined {
    const e = this.run === "running" ? this.engine : this.preferred();
    const major = Number.parseInt(e?.version ?? "", 10);
    if (!e || !(major < EXTENSIONS_MAJOR)) return undefined;
    return `${e.name} ${major} is too old for extensions in TeleFlock: they need version ${EXTENSIONS_MAJOR} or newer. Update ${e.name}, or use TeleFlock's own browser.`;
  }

  private mustTakeExtensions(): void {
    const why = this.tooOld();
    if (why) throw apiError("browser_failed", why);
  }

  /** One of TeleFlock's extensions; else what removing it says: the browser's own are removed in its own window. */
  private teleflockExtension(id: string): ExtensionItem {
    const item = this.ours.find((x) => x.ext.id === id);
    if (item) return item;
    if (this.theirs.some((x) => x.ext.id === id)) throw apiError("invalid_params", "This extension was installed in the browser's own window: remove it there (Open in its own window, then chrome://extensions)");
    throw apiError("not_found", "no such extension");
  }

  /**
   * `browser.extensionInspect`: the store's extension a page address or id names, downloaded and
   * checked (a moment), with Chrome's install-prompt words; the offer waits for `browser.extensionAdd`.
   */
  private async inspectExtension(source: string): Promise<BrowserExtensionOffer> {
    const id = extensionIdOf(source);
    if (!id) throw apiError("invalid_params", "Paste the address of the extension's page in the Chrome Web Store (chromewebstore.google.com/detail/…) or its id");
    this.mustTakeExtensions();
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    await new Promise<void>((resolve) => this.env.clock.after(INSPECT_MS, resolve));
    const ext = demoExtension(id);
    if (!ext) throw apiError("browser_failed", "the Chrome Web Store has no extension with that id for this browser");
    const have = this.ours.find((x) => x.ext.id === id) ?? this.theirs.find((x) => x.ext.id === id);
    const approved = have?.approved;
    const added = approved ? ext.permissions.filter((p) => !approved.includes(p)) : [];
    const offer: Staged = { ext, version: ext.version, hash: packageHash(id, ext.version), at: this.env.clock.now() };
    this.staged.set(id, offer);
    return { id, name: ext.name, version: offer.version, description: ext.description, icon: ICONS.get(id), permissions: [...ext.permissions], installed: have?.source, hash: offer.hash, added: added.length > 0 ? added : undefined };
  }

  /**
   * `browser.extensionAdd`: exactly the package the user reviewed (the staged offer, under 15
   * minutes old) joins TeleFlock's extensions, or updates the one it is. The browser need not run:
   * it loads at its next start.
   */
  private addExtension(id: string, version: string, hash: string): BrowserExtensions {
    this.mustTakeExtensions();
    const offer = this.staged.get(id);
    if (!offer || this.env.clock.now() - offer.at >= STAGED_MS) {
      this.staged.delete(id);
      throw apiError("stale", "This offer expired: TeleFlock checks the extension again before adding it");
    }
    if (offer.version !== version || offer.hash !== hash) throw apiError("invalid_params", "That isn't the package you reviewed: check the extension again");
    this.staged.delete(id);
    const now = this.env.clock.now();
    const have = this.ours.find((x) => x.ext.id === id);
    if (have) {
      have.version = version;
      have.approved = offer.ext.permissions;
      have.held = undefined;
      have.checked = now;
    } else {
      // One the browser installed itself is TeleFlock's from now on.
      this.theirs = this.theirs.filter((x) => x.ext.id !== id);
      this.ours.push({ ext: offer.ext, version, source: "teleflock", approved: offer.ext.permissions, checked: now });
    }
    this.emit();
    return this.extensions();
  }

  /** `browser.extensionRemove`: one of TeleFlock's leaves the profile. */
  private removeExtension(id: string): BrowserExtensions {
    this.teleflockExtension(id);
    this.ours = this.ours.filter((x) => x.ext.id !== id);
    this.emit();
    return this.extensions();
  }

  /** `browser.extensionKeep`: one of TeleFlock's stays at the version the user approved; the update that wants more is dropped. */
  private keepExtension(id: string): BrowserExtensions {
    this.teleflockExtension(id).held = undefined;
    this.emit();
    return this.extensions();
  }

  /** `browser.extensionAction`: the extension's toolbar button for the tab whose page is `targetId` (the fake browser opens its popup over it). */
  private extensionAction(id: string, targetId: string): void {
    this.mustRun();
    if (!this.ours.some((x) => x.ext.id === id) && !this.theirs.some((x) => x.ext.id === id)) throw apiError("not_found", "no such extension");
    this.mustTakeExtensions();
    if (!triggerDemoExtensionAction({ extensionId: id, targetId })) throw apiError("not_found", "that tab is not open in the browser");
  }
}
