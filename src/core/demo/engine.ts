import type { AppEvent, ConnStatus, DiagReport, ForwardSaveParams, HostProfile, HostSaveParams, HostStatusEntry, SecretStatus, Settings, TunnelInfo } from "@/core/gen";
import { apiError } from "../errors";
import { DemoBrowser, type DemoBrowserKnob, type DemoSignInKnob } from "./browser";
import { type DemoClock, realClock } from "./clock";
import { DemoDictation } from "./dictation";
import { DEMO_GROUP } from "./dispatchAuto";
import { DemoForwards } from "./forward";
import { type DemoDiskKnob, DemoHost, type HostVariant } from "./host";
import { NotifySync } from "./notifySync";
import { DemoPower } from "./power";
import { DemoRecordings } from "./recordings";
import { DemoTailnet } from "./tailnet";
import { DEMO_VERSION } from "./version";

export interface DemoEngineOptions {
  /** `backend`: the whole app runs on the demo (app methods too). `embedded`: only demo-kind hosts. */
  mode: "backend" | "embedded";
  /** Backend mode: start with no profiles (onboarding). */
  empty?: boolean;
  /** Extra seeded transcript rows for `forge::pool` (`?demo&long=N`). Default 0. */
  longTranscript?: number;
  clock?: DemoClock;
  seed?: number;
  /** Start hosts immediately (default true). Tests may defer. */
  autoStart?: boolean;
  /** The browser's demo knob (`?demo&browser=blocked`); read from the page URL when absent. */
  browser?: DemoBrowserKnob;
  /** Microsoft sign-in with the Windows account in Settings → Browser (`?demo&signin=…`); read from the page URL when absent. */
  signIn?: DemoSignInKnob;
  /** forge alone, or held connecting (`?demo&hosts=one|connecting`); read from the page URL when absent. */
  hosts?: DemoHostsKnob;
  /** forge low on disk (`?demo&disk=low`); read from the page URL when absent. */
  disk?: DemoDiskKnob;
}

/**
 * `?demo&hosts=one`: forge alone (studio-pc isn't added), so the Flock's host chip shows one host's name and latency.
 * `hosts=connecting`: forge alone and held connecting, its last snapshot shown stale (the chip says "Connecting").
 */
export type DemoHostsKnob = "one" | "connecting" | null;

function readHostsKnob(): DemoHostsKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("hosts");
    return v === "one" || v === "connecting" ? v : null;
  } catch {
    return null;
  }
}

const SETTINGS_KEY = "tf.demo.settings";

const NO_SECRETS: SecretStatus = { password: false, privateKey: false, passphrase: false };

/** The page looks like the Android app: Keep me posted and Tailscale in TeleFlock are there. */
const ANDROID = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

const DEFAULT_SETTINGS: Settings = {
  motion: "system",
  notifyNeeds: true,
  // a phone alerts only for what needs the user, as the app moves one there (tf-client `quiet_phone`)
  notifyFinished: !ANDROID,
  ...(ANDROID && { notifyPresented: false, phoneAlertsSet: true }),
  notifyErrors: true,
  notifySound: false,
  keepPosted: false,
  terminalFontSize: 13,
  defaultModel: "anthropic/claude-opus-5",
  defaultThinking: "high",
  defaultPlan: false,
  deviceName: "Demo browser",
  mutedAgents: [],
  autoUpdate: true,
  closeDone: true,
  modelPresets: [
    {
      // The "cyber review on one model" case: every chat role on Opus, and no fallback away from it.
      id: "mp-opus-everywhere",
      name: "Opus everywhere",
      model: "anthropic/claude-opus-5",
      thinking: "high",
      roleModels: Object.fromEntries(["smol", "slow", "vision", "plan", "commit", "tiny", "memory", "task", "advisor", "widget"].map((role) => [role, "anthropic/claude-opus-5:high"])),
      fallbackChains: { "anthropic/*": [] },
    },
    {
      id: "mp-cheap-subagents",
      name: "Cheap subagents",
      roleModels: { task: "openai-codex/gpt-6-luna:medium", smol: "openai-codex/gpt-6-luna:low" },
      fallbackChains: { "anthropic/*": ["openai/gpt-5.5:high"] },
    },
  ],
  templates: [
    {
      id: "tpl-careful-reviewer",
      name: "Careful reviewer",
      description: "Opus, high thinking, plans first and waits for approval",
      model: "anthropic/claude-opus-5",
      thinking: "high",
      plan: true,
      prompt: "Review the current branch against main. List risks, missing tests and edge cases before changing anything.",
    },
    {
      id: "tpl-fast-fixer",
      name: "Fast fixer",
      description: "Luna on low thinking for small, cheap fixes",
      model: "openai-codex/gpt-6-luna",
      thinking: "low",
      plan: false,
      prompt: "",
    },
    {
      id: "tpl-explorer",
      name: "Explorer",
      description: "GPT-5.5 on xhigh to map an unfamiliar codebase",
      model: "openai/gpt-5.5",
      thinking: "xhigh",
      plan: false,
      prompt: "Map this repository: entry points, data flow, build and test commands. Write the findings to docs/notes.md without changing code.",
    },
  ],
};

/** forge is the box for agents (Auto prefers it), studio-pc the daytime desktop (less often). */
export const DEMO_PROFILES: HostProfile[] = [
  { id: "forge", name: "forge", kind: "demo", herdrSession: "default", color: "#a99cc2", autoConnect: true, group: DEMO_GROUP, preference: "prefer" },
  { id: "studio-pc", name: "studio-pc", kind: "demo", herdrSession: "default", color: "#86b3aa", autoConnect: true, group: DEMO_GROUP, preference: "lessOften" },
];

/**
 * The in-process demo backend: answers every AppMethod (backend mode) and every HostMethod for
 * its simulated hosts, and emits AppEvents exactly like the real core.
 */
export class DemoEngine {
  readonly clock: DemoClock;
  private readonly listeners = new Set<(e: AppEvent) => void>();
  private readonly hosts = new Map<string, DemoHost>();
  private profiles: HostProfile[] = [];
  private settings: Settings;
  private tunnels: TunnelInfo[] = [];
  private nextTunnel = 1;
  /** Which sign-in secrets each host was saved with (`hosts.secretStatus`); never the secrets. */
  private readonly secretFlags = new Map<string, SecretStatus>();
  private readonly seed: number;
  private disposed = false;
  /** Host-to-host forwarding (`forward.*`): rules over the hosts above, with fake streams. */
  private readonly forwards: DemoForwards;
  /** The core's notification sync (needs-you resolution, read sync), applied to everything emitted. */
  private readonly notes = new NotifySync((e) => this.emit(e));
  /** Browser session recordings (`recording.*`), in memory, one there from the start. */
  private readonly recordings: DemoRecordings;
  /** This device's TeleFlock Browser (`browser.*`, backend mode): the fake Chromium, agents attached to it, one asking. */
  private readonly browser: DemoBrowser | null;
  /** On-device dictation (`dictation.*`, backend mode): the speech model catalog, downloads, sessions hearing a canned ramble. */
  private readonly dictation: DemoDictation | null;
  /** Tailscale in TeleFlock (`tailnet.*`, backend mode in a page that looks like the Android app); the hosts connect through it while it runs. */
  private readonly tailnet: DemoTailnet | null;
  /** The hosts' statuses last said they go through Tailscale in TeleFlock. */
  private carried = false;
  /** This device's power source (`app.power`, backend mode): a laptop on its charger that the Appearance row can unplug. */
  private readonly power: DemoPower | null;

  constructor(private readonly opts: DemoEngineOptions) {
    this.clock = opts.clock ?? realClock;
    this.seed = opts.seed ?? 0x7e1ef10c;
    this.settings = loadSettings();
    this.forwards = new DemoForwards({
      clock: this.clock,
      emit: (e) => this.emit(e),
      hosts: () => this.profiles.map((p) => ({ id: p.id, name: p.name, online: this.hosts.get(p.id)?.status.phase === "online" })),
    });
    this.recordings = new DemoRecordings({ clock: this.clock, emit: (e) => this.emit(e) });
    this.browser =
      opts.mode === "backend"
        ? new DemoBrowser({ clock: this.clock, emit: (e) => this.emit(e), hosts: () => this.hosts.values(), device: () => this.settings.deviceName, knob: opts.browser, signIn: opts.signIn })
        : null;
    this.dictation =
      opts.mode === "backend" ? new DemoDictation({ clock: this.clock, emit: (e) => this.emit(e), phone: ANDROID }) : null;
    this.tailnet = opts.mode === "backend" && ANDROID ? new DemoTailnet({ clock: this.clock, emit: (e) => this.emit(e), device: () => this.settings.deviceName }) : null;
    this.carried = this.tailnet?.carriesHosts ?? false;
    this.power = opts.mode === "backend" ? new DemoPower({ emit: (e) => this.emit(e) }) : null;
    if (opts.mode === "backend" && !opts.empty) {
      const hosts = opts.hosts === undefined ? readHostsKnob() : opts.hosts;
      for (const p of DEMO_PROFILES) if (!hosts || p.id === "forge") this.addHost(p, p.id === "studio-pc" ? "studio" : "forge", opts.autoStart !== false, hosts === "connecting");
      this.forwards.seed();
      this.recordings.seed();
      this.browser?.seed();
    }
  }

  subscribe(cb: (e: AppEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(event: AppEvent): void {
    if (this.disposed) return;
    const e = event.type === "hostStatus" && this.tailnet?.carriesHosts ? { ...event, status: this.routed(event.status) } : event;
    for (const l of this.listeners) l(e);
    this.notes.observe(e);
    if (e.type === "hostStatus") this.forwards.hostsChanged();
    if (e.type === "hostStatus" || e.type === "hostSnapshot" || e.type === "hostPatch") this.browser?.hostChanged(e.hostId);
    // The hosts go through Tailscale in TeleFlock from now on, or over the device's network again.
    if (e.type === "tailnet" && this.tailnet && this.tailnet.carriesHosts !== this.carried) {
      this.carried = this.tailnet.carriesHosts;
      for (const [hostId, host] of this.hosts) this.emit({ type: "hostStatus", hostId, status: host.status });
    }
  }

  /** A host's status as the app core reports it: carried by Tailscale in TeleFlock while that runs. */
  private routed(status: ConnStatus): ConnStatus {
    return this.tailnet?.carriesHosts ? { ...status, appTailnet: true } : status;
  }

  private addHost(profile: HostProfile, variant: HostVariant, start: boolean, connecting = false): DemoHost {
    const host = new DemoHost(
      {
        clock: this.clock,
        emit: (e) => this.emit(e),
        seed: this.seed,
        longTranscript: this.opts.longTranscript ?? 0,
        tunnelOpen: (hostId, port) => this.tunnels.some((t) => t.hostId === hostId && t.remotePort === port && t.localPort === port),
        notificationsRead: (hostId, ids) => this.notes.remoteRead(hostId, ids),
        device: () => this.settings.deviceName,
        disk: this.opts.disk,
        connecting,
      },
      profile,
      variant,
    );
    this.hosts.set(profile.id, host);
    if (this.opts.mode === "backend") this.profiles = [...this.profiles.filter((p) => p.id !== profile.id), profile];
    if (start) this.clock.after(0, () => host.start());
    return host;
  }

  /** Starts hosts created with `autoStart: false`. */
  startAll(): void {
    for (const h of this.hosts.values()) h.start();
  }

  host(id: string): DemoHost | undefined {
    return this.hosts.get(id);
  }

  /** Embedded mode: simulate a demo-kind profile from the real backend. */
  attachHost(profile: HostProfile): void {
    if (this.hosts.has(profile.id)) return;
    this.addHost(profile, "forge", true);
  }

  detachHost(id: string): void {
    this.hosts.get(id)?.dispose();
    this.hosts.delete(id);
    this.notes.forget(id);
    const before = this.tunnels.length;
    this.tunnels = this.tunnels.filter((t) => t.hostId !== id);
    if (before !== this.tunnels.length) this.emit({ type: "tunnels", tunnels: this.tunnels });
  }

  dispose(): void {
    this.forwards.dispose();
    this.browser?.dispose();
    this.dictation?.dispose();
    this.power?.dispose();
    this.tailnet?.dispose();
    for (const h of this.hosts.values()) h.dispose();
    this.hosts.clear();
    this.disposed = true;
  }

  termInput(hostId: string, termId: string, data: string): void {
    this.hosts.get(hostId)?.termInput(termId, data);
  }

  async callHost(hostId: string, method: string, params: unknown): Promise<unknown> {
    const host = this.hosts.get(hostId);
    if (!host) throw apiError("not_found", `Unknown host ${hostId}`);
    // An answer to an agent's browser request belongs to this device's browser (the app core's `route_answer`).
    const routed = method === "agent.answer" ? this.browser?.routeAnswer(hostId, (params ?? {}) as Record<string, unknown>) : undefined;
    return routed ?? host.call(method, params);
  }

  async callApp(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "app.info":
        return {
          version: DEMO_VERSION,
          platform: "web",
          hostdVersion: DEMO_VERSION,
          dataDir: "(demo: in-memory)",
          capabilities: { local: false, wsl: false, tunnels: true, notifications: typeof Notification !== "undefined", keepPosted: ANDROID, tailnet: this.tailnet !== null },
        };
      case "app.openExternal": {
        const url = String(p.url ?? "");
        if (this.tailnet?.opened(url)) return {};
        for (const h of this.hosts.values()) if (h.completeAuth(url) || h.auth.opened(url)) return {};
        if (typeof window !== "undefined" && /^https?:|^blob:/.test(url)) window.open(url, "_blank", "noopener");
        return {};
      }
      case "app.notifyTest": {
        const host = [...this.hosts.values()][0];
        this.emit({
          type: "notify",
          hostId: host?.id ?? "demo",
          notification: { id: `test-${this.clock.now()}`, at: this.clock.now(), kind: "info", agentId: "", title: "TeleFlock notifications work", body: "This is a test notification from the demo backend.", actions: [], waits: true },
        });
        return {};
      }
      case "app.presence":
        return {};
      case "app.power":
        if (!this.power) throw apiError("unsupported", "the demo answers app.power in backend mode only");
        return this.power.get();
      case "app.notifyRead": {
        const hostId = String(p.hostId ?? "");
        if (!this.hosts.has(hostId)) throw apiError("not_found", `Unknown host ${hostId}`);
        const ids = Array.isArray(p.ids) ? p.ids.filter((id): id is string => typeof id === "string") : undefined;
        this.notes.read(hostId, typeof p.agentId === "string" ? p.agentId : undefined, ids);
        return {};
      }
      case "hosts.list":
        return { profiles: this.profiles, statuses: this.statuses() };
      case "hosts.save":
        return this.saveProfile(p as unknown as HostSaveParams);
      case "hosts.remove": {
        const id = String(p.hostId ?? "");
        this.detachHost(id);
        this.profiles = this.profiles.filter((x) => x.id !== id);
        this.secretFlags.delete(id);
        this.forwards.hostsChanged();
        this.emit({ type: "profiles", profiles: this.profiles });
        return {};
      }
      case "hosts.connect":
      case "hosts.disconnect": {
        const id = String(p.hostId ?? "");
        const host = this.hosts.get(id);
        if (!host) {
          if (this.profiles.some((x) => x.id === id)) {
            throw apiError("unsupported", "The demo backend can't reach real hosts", { hint: "Use the desktop app or tf-devserver to connect to real hosts" });
          }
          throw apiError("not_found", `Unknown host ${id}`);
        }
        if (method === "hosts.connect") host.connect();
        else host.disconnect();
        return {};
      }
      case "hosts.trustKey": {
        const host = this.hosts.get(String(p.hostId ?? ""));
        if (!host) throw apiError("not_found", `Unknown host ${String(p.hostId)}`);
        host.trustKey(String(p.fingerprint ?? ""));
        return {};
      }
      case "hosts.test":
        return this.test(p as unknown as HostProfile);
      case "hosts.secretStatus": {
        const id = String(p.hostId ?? "");
        if (!this.profiles.some((x) => x.id === id)) throw apiError("not_found", `Unknown host ${id}`);
        return this.secretFlags.get(id) ?? NO_SECRETS;
      }
      case "wsl.distros":
        return {
          distros: [
            { name: "Ubuntu-24.04", isDefault: true, running: true, version: 2 },
            { name: "Debian", isDefault: false, running: false, version: 2 },
          ],
        };
      case "settings.get":
        return this.settings;
      case "settings.set": {
        this.settings = { ...this.settings, ...(p as Partial<Settings>) };
        saveSettings(this.settings);
        this.emit({ type: "settings", settings: this.settings });
        return this.settings;
      }
      case "tunnel.open":
        return this.openTunnel(String(p.hostId ?? ""), Number(p.port), typeof p.remoteHost === "string" ? p.remoteHost : "127.0.0.1", typeof p.localPort === "number" ? p.localPort : undefined);
      case "tunnel.close": {
        const t = this.tunnels.find((x) => x.tunnelId === p.tunnelId);
        if (!t) throw apiError("not_found", `Unknown tunnel ${String(p.tunnelId)}`);
        if (t.url.startsWith("blob:")) URL.revokeObjectURL(t.url);
        this.tunnels = this.tunnels.filter((x) => x !== t);
        this.emit({ type: "tunnels", tunnels: this.tunnels });
        return {};
      }
      case "tunnel.list":
        return { tunnels: this.tunnels };
      case "forward.list":
        return this.forwards.list();
      case "forward.save":
        return this.forwards.save((p as unknown as ForwardSaveParams).rule);
      case "forward.remove":
        return this.forwards.remove(String(p.id ?? ""));
      case "forward.stop":
        return this.forwards.stop(String(p.streamId ?? ""));
      default:
        if (method.startsWith("recording.")) return this.recordings.call(method, p);
        if (method.startsWith("browser.") && this.browser) return this.browser.call(method, p);
        if (method.startsWith("dictation.") && this.dictation) return this.dictation.call(method, p);
        if (method.startsWith("tailnet.")) {
          if (!this.tailnet) throw apiError("unsupported", "Tailscale in TeleFlock is only available in the Android app");
          return this.tailnet.call(method, p);
        }
        throw apiError("unknown_method", `Unknown app method ${method}`);
    }
  }

  private statuses(): HostStatusEntry[] {
    return this.profiles.map((p) => {
      const host = this.hosts.get(p.id);
      return { hostId: p.id, status: host ? this.routed(host.status) : { phase: "idle", since: this.clock.now(), attempt: 0 } };
    });
  }

  /** Like the app core: the secrets themselves are dropped here; only which ones were given is remembered. */
  private saveProfile({ secrets, ...input }: HostSaveParams): HostProfile {
    if (!input.name?.trim()) throw apiError("invalid_params", "Host name is required");
    if (input.kind === "tailscaleSsh" && !input.address?.trim()) throw apiError("invalid_params", "Address is required", { hint: "MagicDNS name or tailnet IP" });
    if (input.kind === "wsl" && !input.distro?.trim()) throw apiError("invalid_params", "Pick a WSL distro");
    const id = input.id?.trim() || `${input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${this.nextTunnel++}`;
    const profile: HostProfile = { ...input, id, herdrSession: input.herdrSession || "default" };
    const auth = profile.kind === "tailscaleSsh" ? (profile.auth ?? "tailscale") : "tailscale";
    if (auth === "tailscale") delete profile.auth;
    if (auth !== "key") delete profile.keyPath;
    // Auto's preference, as the app core keeps it: normal is absent, a known value only on a host in a group.
    const known = typeof profile.preference === "string" && ["prefer", "lessOften", "manualOnly"].includes(profile.preference);
    if (profile.preference === "normal" || (!profile.group?.trim() && known)) delete profile.preference;
    const prev = this.secretFlags.get(id) ?? NO_SECRETS;
    // absent = keep, empty = delete, text = replace; only what the method uses is kept
    const kept = (saved: boolean, update: string | undefined) => (update === undefined ? saved : update !== "");
    const flags: SecretStatus = {
      password: auth === "password" && kept(prev.password, secrets?.password),
      privateKey: auth === "key" && !profile.keyPath && kept(prev.privateKey, secrets?.privateKey),
      passphrase: auth === "key" && kept(prev.passphrase, secrets?.passphrase),
    };
    if (auth === "password" && !flags.password) throw apiError("invalid_params", "enter the password for password sign-in");
    if (auth === "key" && !profile.keyPath && !flags.privateKey) throw apiError("invalid_params", "choose a key file or import a private key for key sign-in");
    this.secretFlags.set(id, flags);
    const existing = this.hosts.get(id);
    if (this.opts.mode === "embedded") return profile;
    this.profiles = this.profiles.some((x) => x.id === id) ? this.profiles.map((x) => (x.id === id ? profile : x)) : [...this.profiles, profile];
    this.emit({ type: "profiles", profiles: this.profiles });
    if (profile.kind === "demo" && !existing) {
      this.addHost(profile, "forge", true);
    } else if (profile.kind !== "demo") {
      const now = this.clock.now();
      this.emit({ type: "hostStatus", hostId: id, status: { phase: "connecting", since: now, attempt: 1, message: `Connecting to ${profile.address ?? profile.distro ?? profile.name}…` } });
      this.clock.after(900, () =>
        this.emit({
          type: "hostStatus",
          hostId: id,
          status: {
            phase: "error",
            since: this.clock.now(),
            attempt: 1,
            error: { code: "unsupported", message: "The demo backend can't reach real hosts", hint: "Use the desktop app or tf-devserver to connect to real hosts", retryable: false },
          },
        }),
      );
    }
    return profile;
  }

  private test(profile: HostProfile): DiagReport {
    if (profile.kind === "demo") {
      return {
        steps: [
          { id: "resolve", label: "Resolve host", status: "ok", detail: "built-in demo", ms: 1 },
          { id: "ssh", label: "SSH session", status: "ok", detail: "simulated", ms: 12 },
          { id: "herdr", label: "herdr 0.9.0", status: "ok", ms: 8 },
          { id: "omp", label: "omp 18.12.3", status: "ok", ms: 9 },
          { id: "hostd", label: `tf-hostd ${DEMO_VERSION}`, status: "ok", ms: 21 },
          { id: "relay", label: "Collab relay :47466", status: "ok", ms: 3 },
          { id: "attach", label: "Attach session default", status: "ok", ms: 14 },
        ],
      };
    }
    return {
      steps: [
        { id: "resolve", label: `Resolve ${profile.address ?? profile.distro ?? profile.name}`, status: "skip", detail: "The demo backend runs in the browser and can't open network connections" },
        { id: "ssh", label: "SSH session", status: "fail", detail: "Unavailable in the demo backend. Use the desktop app or tf-devserver." },
      ],
    };
  }

  /** A flow's sign-in page (`app.openExternal` of it belongs to the demo, not the real core). */
  ownsAuthUrl(url: string): boolean {
    for (const h of this.hosts.values()) if (h.auth.ownsUrl(url)) return true;
    return false;
  }

  private openTunnel(hostId: string, port: number, remoteHost: string, wanted?: number): TunnelInfo {
    const host = this.hosts.get(hostId);
    if (!host) throw apiError("not_found", `Unknown host ${hostId}`);
    if (!host.online) throw apiError("not_connected", `${host.profile.name} is not online`, { retryable: true });
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw apiError("invalid_params", `Invalid port ${port}`);
    const existing = this.tunnels.find((t) => t.hostId === hostId && t.remotePort === port && t.remoteHost === remoteHost && (wanted === undefined || t.localPort === wanted));
    if (existing) return existing;
    if (wanted !== undefined) {
      const holder = this.tunnels.find((t) => t.localPort === wanted);
      // Port 8080 plays "taken by another program on this device" (a dev server), so the demo shows
      // the paste fallback of sign-ins whose callback can't be forwarded.
      if (holder || wanted === 8080)
        throw apiError("port_in_use", `port ${wanted} is not free on this device: ${holder ? `TeleFlock's tunnel to port ${holder.remotePort} of another host uses it` : "another program on this device uses it"}`, {
          hint: "Finish the sign-in by pasting the address the browser lands on, or free the port and try again.",
        });
    }
    const localPort = wanted ?? 49_000 + this.nextTunnel++;
    const html = `<!doctype html><meta charset="utf-8"><title>${remoteHost}:${port} · TeleFlock preview</title><body style="margin:0;font-family:system-ui;background:#0b0a12;color:#ece9ff;display:grid;place-items:center;min-height:100vh"><div style="text-align:center"><div style="font-size:13px;opacity:.6;letter-spacing:.08em;text-transform:uppercase">TeleFlock demo preview</div><h1 style="font-size:40px;margin:.3em 0;background:linear-gradient(90deg,#f053d0,#a15eef,#7fa2e7);-webkit-background-clip:text;color:transparent">${remoteHost}:${port}</h1><p style="opacity:.75">In the real app this tab shows the dev server on <b>${host.profile.name}</b>, tunnelled over SSH.</p></div></body>`;
    const url = typeof URL.createObjectURL === "function" && typeof Blob !== "undefined" ? URL.createObjectURL(new Blob([html], { type: "text/html" })) : `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    const t: TunnelInfo = { tunnelId: `tun-${localPort}`, hostId, remoteHost, remotePort: port, localPort, url, openedAt: this.clock.now() };
    this.tunnels = [...this.tunnels, t];
    this.emit({ type: "tunnels", tunnels: this.tunnels });
    return t;
  }
}

function loadSettings(): Settings {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_KEY);
    if (raw) {
      // `confirmArchive` was removed in 0.4.0; older saved demo settings still carry it.
      const { confirmArchive: _removed, ...stored } = JSON.parse(raw) as Partial<Settings> & { confirmArchive?: unknown };
      return { ...DEFAULT_SETTINGS, ...stored };
    }
  } catch {
    /* ignore corrupt / unavailable storage */
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(s: Settings): void {
  try {
    globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}
