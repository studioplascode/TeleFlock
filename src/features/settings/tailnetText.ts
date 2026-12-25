import type { Status } from "@/design";
import type { TailnetStatus } from "@/core/gen";

/** Tailscale's admin console page of the tailnet's devices (approve, remove, key expiry). */
export const TAILSCALE_MACHINES = "https://login.tailscale.com/admin/machines";

/** A key that expires sooner than this says how to keep the device signed in. */
const SOON_MS = 14 * 24 * 3600_000;

/**
 * Which part of Settings → Connections → Tailscale fits: signing in (`signedOut`; `expired`, with Sign out too), a sign-in
 * in the browser (`signingIn`: reopen its page, or Cancel), an auth key being used (`working`), signed in
 * (`signedIn`: device name, Sign out), or nothing to do here (`unavailable`).
 */
export type TailnetMode = "unavailable" | "signedOut" | "signingIn" | "working" | "expired" | "signedIn";

export interface TailnetView {
  mode: TailnetMode;
  /** The status row's label. */
  title: string;
  /** On the tailnet: this device's address and MagicDNS name (`100.101.102.103`, `teleflock-pixel-9.tail1234.ts.net`). */
  address?: string[];
  /** The lines under it. */
  lines: string[];
  tone: Status;
}

export interface TailnetViewOptions {
  now: number;
  /**
   * A `tailnet.signIn` this page made is still answering: in the browser (until the core has the sign-in
   * page) or with an auth key (until the device is on the tailnet). Meanwhile the core passes through
   * signed out, stopped and starting, which mean something else outside a sign-in.
   */
  pending: "browser" | "key" | null;
  /** A date as the device's locale writes it ("14 Jun 2027"). */
  date: (ms: number) => string;
}

/** What Settings → Connections says about the app core's Tailscale node. */
export function tailnetView(s: TailnetStatus, o: TailnetViewOptions): TailnetView {
  const tailnet = s.tailnet ?? "your tailnet";
  const server = s.controlUrl ? [`Control server: ${s.controlUrl}`] : [];
  const early = s.state === "signedOut" || s.state === "stopped" || s.state === "starting" || s.state === "needsLogin";
  if (o.pending === "key" && early && !s.authUrl) {
    return { mode: "working", title: "Signing in…", lines: ["With the auth key. This takes a few seconds."], tone: "running" };
  }
  if ((o.pending === "browser" && early) || (s.state === "needsLogin" && (!s.expired || !!s.authUrl))) {
    return {
      mode: "signingIn",
      title: "Finish signing in in your browser",
      lines: [s.authUrl ? "Sign in on the Tailscale page, then come back: TeleFlock finishes on its own." : "Getting the sign-in page…"],
      tone: "needs-you",
    };
  }
  switch (s.state) {
    case "unavailable":
      return { mode: "unavailable", title: "Not available on this device", lines: [s.error ? sentence(s.error) : "This TeleFlock can't run Tailscale."], tone: s.error ? "error" : "idle" };
    case "signedOut":
      return {
        mode: "signedOut",
        title: "Not signed in",
        lines: ["Hosts connect over this device's own network, or through the Tailscale app if you use it.", ...(s.error ? [sentence(s.error)] : [])],
        tone: "idle",
      };
    case "needsLogin":
      return {
        mode: "expired",
        title: "Sign in again",
        lines: [`This device's key expired, so it is no longer on ${tailnet}.`, `To stop that, turn off key expiry for ${s.deviceName} in the Tailscale admin console.`],
        tone: "needs-you",
      };
    case "needsApproval":
      return {
        mode: "signedIn",
        title: "Waiting for approval",
        lines: [`An admin of ${tailnet} approves ${s.deviceName} in the Tailscale admin console (Machines). TeleFlock connects once it's approved.`],
        tone: "needs-you",
      };
    case "starting":
      return { mode: "signedIn", title: "Connecting…", lines: server, tone: "running" };
    case "stopped":
      return { mode: "signedIn", title: "Signed in", lines: ["Starts when TeleFlock connects a host through it.", ...server], tone: "idle" };
    case "error":
      return {
        mode: "signedIn",
        title: "Couldn't connect",
        lines: [s.error ? sentence(s.error) : "Tailscale in TeleFlock stopped with an error.", "TeleFlock tries again the next time a host connects through it."],
        tone: "error",
      };
    case "running": {
      const address = [s.ips[0], s.dnsName].filter((a): a is string => !!a);
      return { mode: "signedIn", title: s.tailnet ? `Connected to ${s.tailnet}` : "Connected", ...(address.length ? { address } : {}), lines: [...runningLines(s, o), ...server], tone: "done" };
    }
  }
}

/** This device on the tailnet: whom it acts as, when its key expires. */
function runningLines(s: TailnetStatus, o: TailnetViewOptions): string[] {
  const lines: string[] = [];
  if (s.user) lines.push(`Signed in as ${s.user}`);
  else if (s.tags.length) lines.push(`Acts as ${s.tags.join(", ")}. Tailscale SSH needs a rule for ${s.tags.length > 1 ? "these tags" : "this tag"}; check mode doesn't work for tagged devices.`);
  if (s.keyExpiry === undefined) lines.push("Key expiry is off");
  else if (s.keyExpiry - o.now < SOON_MS) lines.push(`Key expires ${o.date(s.keyExpiry)}. Sign in again then, or turn off key expiry for ${s.deviceName} in the admin console.`);
  else lines.push(`Key expires ${o.date(s.keyExpiry)}`);
  return lines;
}

/** A message of the app core or the node ("couldn't reach the coordination server") as a sentence of its own. */
export function sentence(message: string): string {
  return message.charAt(0).toUpperCase() + message.slice(1);
}

/** An auth key as pasted: line breaks and spaces a copy picked up removed (a key has none). */
export function cleanAuthKey(raw: string): string {
  return raw.replace(/\s+/g, "");
}
