import type { AppEvent, TailnetState, TailnetStatus } from "@/core/gen";
import { apiError } from "../errors";
import type { DemoClock } from "./clock";

/*
 * Tailscale in TeleFlock (`tailnet.*`, the Android app core's own Tailscale node) in a page that looks like a
 * phone (an Android user agent). Signed out at first. Sign in with Tailscale gets a sign-in page; the app opening
 * it (`app.openExternal`) plays the user signing in there and coming back. An auth key (`tskey-…`) signs in
 * straight away: one with "tag" in it acts as `tag:teleflock`, one with "approve" waits for an admin, anything
 * that isn't a key fails like a wrong one. While it runs, the demo's hosts connect through it (`appTailnet`).
 * Demo knob `?demo&tailnet=running|expired|approval|error|unavailable` starts it in that state.
 */

export type DemoTailnetKnob = "running" | "expired" | "approval" | "error" | "unavailable" | null;

export interface DemoTailnetEnv {
  clock: DemoClock;
  emit(e: AppEvent): void;
  /** This device's name in Settings (the node's name derives from it until one is chosen). */
  device(): string;
  /** Read from the page URL when absent. */
  knob?: DemoTailnetKnob;
}

const TAILNET = "ana@example.com";
const DNS_SUFFIX = "tail4e7a2.ts.net";
const IPS = ["100.84.12.73", "fd7a:115c:a1e0::6b01:c49"];
const DAY = 24 * 3600_000;
/** A new device's key lasts this long (Tailscale's default). */
const KEY_LIFE = 180 * DAY;
/** The user signing in on the sign-in page, after the app opened it. */
const BROWSER_MS = 4000;
const KEY_HINT = "Check that the key is valid, not used up (one-off keys work once) and not expired; create a new one under Settings → Keys in the Tailscale admin console.";

/** A tailnet host name as the app core makes one: lowercase letters, digits and single hyphens, at most 63. */
function hostName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

export class DemoTailnet {
  private state: TailnetState = "signedOut";
  /** The name the user chose; absent: from the device's name. */
  private name: string | null = null;
  private controlUrl: string | null = null;
  private authUrl: string | null = null;
  private tagged = false;
  private expired = false;
  private error: string | null = null;
  private keyExpiry: number | null = null;
  /** The pending steps of the sign-in, start or rename under way. */
  private timers: (() => void)[] = [];
  /** Operations waiting for their next step; a newer operation lets them go (they then see `op` moved on). */
  private waiters: (() => void)[] = [];
  /** The operation under way: a sign-in or sign-out supersedes the one before. */
  private op = 0;
  private seq = 0;

  constructor(private readonly env: DemoTailnetEnv) {
    const knob = env.knob === undefined ? readKnob() : env.knob;
    if (knob === "unavailable") {
      this.state = "unavailable";
      this.error = "the Tailscale library couldn't be loaded on this device";
    } else if (knob) {
      this.state = knob === "running" ? "running" : knob === "expired" ? "needsLogin" : knob === "approval" ? "needsApproval" : "error";
      this.expired = knob === "expired";
      this.keyExpiry = env.clock.now() + 150 * DAY;
      if (knob === "error") this.error = "couldn't reach the coordination server: the network is unreachable";
    }
  }

  /** Hosts connect through the node now. */
  get carriesHosts(): boolean {
    return this.state === "running";
  }

  call(method: string, p: Record<string, unknown>): Promise<TailnetStatus> | TailnetStatus {
    switch (method) {
      case "tailnet.status":
        return this.status();
      case "tailnet.signIn":
        return this.signIn(p);
      case "tailnet.signOut":
        return this.signOut();
      case "tailnet.setDeviceName":
        return this.rename(String(p.deviceName ?? ""));
      default:
        throw apiError("unknown_method", `Unknown app method ${method}`);
    }
  }

  /** `app.openExternal` of the sign-in page: the user signs in there, and TeleFlock finishes once they are back. */
  opened(url: string): boolean {
    if (this.state !== "needsLogin" || url !== this.authUrl) return false;
    this.later(BROWSER_MS, () => {
      this.authUrl = null;
      this.expired = false;
      this.tagged = false;
      this.keyExpiry = this.env.clock.now() + KEY_LIFE;
      this.set("starting");
      this.later(900, () => this.set("running"));
    });
    return true;
  }

  dispose(): void {
    this.stop();
  }

  private status(): TailnetStatus {
    const deviceName = this.name ?? (hostName(`teleflock-${this.env.device()}`) || "teleflock-android");
    const on = this.state === "running";
    const s: TailnetStatus = { state: this.state, deviceName, ips: on ? IPS : [], tags: on && this.tagged ? ["tag:teleflock"] : [], expired: this.expired && this.state === "needsLogin" };
    if (this.state === "needsLogin" && this.authUrl) s.authUrl = this.authUrl;
    if (on || this.state === "needsApproval" || s.expired) s.tailnet = TAILNET;
    if (on) {
      s.dnsName = `${deviceName}.${DNS_SUFFIX}`;
      if (!this.tagged) s.user = TAILNET;
      if (this.keyExpiry !== null) s.keyExpiry = this.keyExpiry;
    }
    if (this.error) s.error = this.error;
    if (this.controlUrl) s.controlUrl = this.controlUrl;
    return s;
  }

  private async signIn(p: Record<string, unknown>): Promise<TailnetStatus> {
    if (this.state === "unavailable") throw apiError("transport.tailnetUnavailable", `Tailscale in TeleFlock is unavailable: ${this.error}`);
    const name = typeof p.deviceName === "string" && p.deviceName.trim() ? hostName(p.deviceName) : undefined;
    if (name === "") throw apiError("invalid_params", "the device name needs letters or digits");
    const control = typeof p.controlUrl === "string" ? p.controlUrl.trim() : undefined;
    if (control && !/^https?:\/\/\S+$/.test(control)) throw apiError("invalid_params", "the control server must be an http(s) address");
    const key = typeof p.authKey === "string" ? p.authKey.trim() : "";
    if (/\s/.test(key) || key.length > 512) throw apiError("invalid_params", "that doesn't look like an auth key");
    this.stop();
    const op = this.op;
    if (name) this.name = name;
    if (control !== undefined) this.controlUrl = control.replace(/\/+$/, "") || null;
    this.error = null;
    this.authUrl = null;
    this.set("stopped");
    if (key) return this.withKey(key, op);
    // The sign-in page, once the node has one (the core waits for it before answering).
    if (!(await this.step(op, 300))) return this.status();
    this.set("starting");
    if (!(await this.step(op, 700))) return this.status();
    const hex = (++this.seq).toString(16).padStart(4, "0") + Math.floor(this.env.clock.now() % 0xffff).toString(16);
    this.authUrl = this.controlUrl ? `${this.controlUrl}/register/demo${hex}` : `https://login.tailscale.com/a/demo${hex}`;
    this.set("needsLogin");
    return this.status();
  }

  private async withKey(key: string, op: number): Promise<TailnetStatus> {
    if (!(await this.step(op, 300))) return this.status();
    this.set("starting");
    if (!(await this.step(op, 1200))) return this.status();
    if (!key.startsWith("tskey-")) {
      this.error = "Signing in with that auth key failed: invalid key";
      this.set("signedOut");
      throw apiError("tailnet_sign_in_failed", this.error, { hint: KEY_HINT });
    }
    this.expired = false;
    this.tagged = key.includes("tag");
    this.keyExpiry = this.tagged ? null : this.env.clock.now() + KEY_LIFE;
    this.set(key.includes("approve") ? "needsApproval" : "running");
    return this.status();
  }

  private async signOut(): Promise<TailnetStatus> {
    if (this.state === "unavailable") throw apiError("transport.tailnetUnavailable", `Tailscale in TeleFlock is unavailable: ${this.error}`);
    this.stop();
    if (!(await this.step(this.op, 400))) return this.status();
    this.authUrl = null;
    this.error = null;
    this.expired = false;
    this.tagged = false;
    this.keyExpiry = null;
    this.set("signedOut");
    return this.status();
  }

  private rename(raw: string): TailnetStatus {
    const name = hostName(raw);
    if (!name) throw apiError("invalid_params", "the device name needs letters or digits");
    this.name = name;
    // Applies at the node's next start: a running node restarts.
    if (this.state === "running") {
      this.set("starting");
      this.later(800, () => this.set("running"));
    } else this.emit();
    return this.status();
  }

  private set(state: TailnetState): void {
    this.state = state;
    this.emit();
  }

  private emit(): void {
    this.env.emit({ type: "tailnet", status: this.status() });
  }

  private later(ms: number, fn: () => void): void {
    this.timers.push(this.env.clock.after(ms, fn));
  }

  /** Waits `ms` within operation `op`: true when it is still the one under way, false when a newer one took over. */
  private step(op: number, ms: number): Promise<boolean> {
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    return new Promise((resolve) => {
      const done = () => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(op === this.op);
      };
      this.waiters.push(done);
      this.later(ms, done);
    });
  }

  /** Ends the operation under way: its pending steps are dropped and whoever waits for one goes on, superseded. */
  private stop(): void {
    this.op++;
    for (const cancel of this.timers) cancel();
    this.timers = [];
    for (const done of this.waiters) done();
  }
}

function readKnob(): DemoTailnetKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("tailnet");
    return v === "running" || v === "expired" || v === "approval" || v === "error" || v === "unavailable" ? v : null;
  } catch {
    return null;
  }
}
