import type { ApiError, ConnPhase, ConnStatus } from "@/core/gen";
import { connSummary, isPaused, orbPhase } from "@/features/shell/status";

/** The route of a host the Android app's own Tailscale node carries (`ConnStatus.appTailnet`). */
export const APP_TAILNET = "Tailscale (in TeleFlock)";

/** What the connection through it is doing, after "Tailscale (in TeleFlock): ". */
const DOING: Partial<Record<ConnPhase, string>> = {
  online: "connected",
  authRequired: "signing in",
  connecting: "connecting",
  authenticating: "connecting",
  deploying: "connecting",
  starting: "connecting",
  reconnecting: "reconnecting",
};

/**
 * A host card's state line: "Tailscale (in TeleFlock): connected · 41 ms" while the app's own node carries
 * the connection, `connSummary` otherwise (and for errors, a paused, a stopped or a silent connection,
 * which say what happened rather than the route).
 */
export function hostConnLine(status: ConnStatus | undefined): string {
  const doing = status?.appTailnet && !isPaused(status) && orbPhase(status) === status.phase ? DOING[status.phase] : undefined;
  if (!status || !doing) return connSummary(status);
  // A no-break space keeps the unit with its number when the line wraps.
  const latency = status.phase === "online" && status.latencyMs !== undefined ? ` · ${Math.round(status.latencyMs)}\u00a0ms` : "";
  return `${APP_TAILNET}: ${doing}${latency}`;
}

/** Where a connection error of Tailscale in TeleFlock is fixed: Settings → Connections, or the host's own settings. */
export type TailnetFixAction = "tailscale" | "editHost";

export interface TailnetFix {
  /** The core's hint, or ours when it sent none. */
  hint: string;
  /** The button that leads to the fix; null when retrying is the fix (TeleFlock does it on its own). */
  action: TailnetFixAction | null;
}

/** Said when the app core's error came without a hint (it gives one for everything but an unavailable node). */
const FALLBACK: Record<string, string> = {
  "transport.tailnetNotReady": "Check Tailscale in TeleFlock under Settings → Connections.",
  "transport.tailnetUnknownHost": "Use the host's MagicDNS name or Tailscale IP as `tailscale status` shows it. The host must be in the tailnet TeleFlock is signed in to, or shared with it.",
  "transport.tailnetDial": "Check that the host is online in the tailnet (`tailscale status`) and that the tailnet policy lets this device reach it.",
  "transport.tailnetUnavailable": "Tailscale in TeleFlock can't run on this device right now. Sign it out under Settings → Connections to connect through the Tailscale app instead.",
};

/**
 * The fix for a connection error of Tailscale in TeleFlock, or null for any other error. Not signed in, a
 * key that expired, a device waiting for approval and a node that can't run are fixed in Settings →
 * Connections; a name the tailnet doesn't know in the host's settings. A tailnet that is still connecting or
 * a host it couldn't reach is retried (`retryable`), so no button.
 */
export function tailnetFix(err: ApiError | undefined): TailnetFix | null {
  const fallback = err ? FALLBACK[err.code] : undefined;
  if (!err || fallback === undefined) return null;
  const hint = err.hint ?? fallback;
  switch (err.code) {
    case "transport.tailnetNotReady":
      return { hint, action: err.retryable ? null : "tailscale" };
    case "transport.tailnetUnavailable":
      return { hint, action: "tailscale" };
    case "transport.tailnetUnknownHost":
      return { hint, action: "editHost" };
    default:
      return { hint, action: null };
  }
}
