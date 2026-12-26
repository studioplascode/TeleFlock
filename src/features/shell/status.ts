import type { ActivityTier, Status } from "@/design";
import type { AgentView } from "@/core";
import type { Column, ConnPhase, ConnStatus } from "@/core/gen";

/** Board column → design status (orb/pill colour). */
export const COLUMN_STATUS: Record<Column, Status> = {
  running: "running",
  needs: "needs-you",
  review: "review",
  done: "done",
};

/** Connection phase → orb status: healthy is lime, in-flight is animated purple, auth needs you. */
export const PHASE_STATUS: Record<ConnPhase, Status> = {
  idle: "idle",
  connecting: "running",
  authenticating: "running",
  authRequired: "needs-you",
  hostKey: "needs-you",
  deploying: "running",
  starting: "running",
  online: "done",
  reconnecting: "running",
  offline: "idle",
  error: "error",
};

export const PHASE_LABEL: Record<ConnPhase, string> = {
  idle: "Not connected",
  connecting: "Connecting",
  authenticating: "Authenticating",
  authRequired: "Sign-in required",
  hostKey: "Verify host key",
  deploying: "Deploying tf-hostd",
  starting: "Starting",
  online: "Online",
  reconnecting: "Reconnecting",
  offline: "Offline",
  error: "Error",
};

/**
 * A host the app core parked while TeleFlock is in the background (Android, Keep me posted off;
 * `ConnStatus.paused`, phase `offline`). Not a failure: it connects again as soon as TeleFlock is back on screen.
 */
export function isPaused(status: ConnStatus | undefined): boolean {
  return status?.paused === true;
}

/** The phase a host's orb shows: one that stopped answering is on its way back or down, not healthy (`ConnStatus.silentSince`). */
export function orbPhase(status: ConnStatus | undefined): ConnPhase {
  return status?.phase === "online" && status.silentSince !== undefined ? "reconnecting" : (status?.phase ?? "idle");
}

/** The phase's label, "Paused" for a parked host, "Not answering" for a connected one that went silent. */
export function phaseLabel(status: ConnStatus | undefined): string {
  if (isPaused(status)) return "Paused";
  return orbPhase(status) !== "online" && status?.phase === "online" ? "Not answering" : PHASE_LABEL[status?.phase ?? "idle"];
}

/** "about 40 s left", "about 3 min left". */
function leftWords(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? "a few seconds left" : s <= 90 ? `about ${Math.ceil(s / 10) * 10} s left` : `about ${Math.round(s / 60)} min left`;
}

/** How far this app's tf-hostd is on its way to the host (`ConnStatus.hostdUpdate`); undefined while none is, or nothing is known of it. */
export function hostdProgress(status: ConnStatus | undefined): { share: number; percent: string; words: string } | undefined {
  const u = status?.hostdUpdate;
  if (!u || u.error || u.total <= 0) return undefined;
  const share = Math.min(1, u.sent / u.total);
  const percent = `${Math.floor(share * 100)}%`;
  return { share, percent, words: u.leftMs !== undefined && share < 1 ? `${percent} · ${leftWords(u.leftMs)}` : percent };
}

/** "<host> …" for a host that isn't online (board notice, a session shown from its saved copy). */
export const PHASE_TEXT: Record<ConnPhase, string> = {
  idle: "is not connected",
  connecting: "is connecting…",
  authenticating: "is authenticating…",
  authRequired: "needs Tailscale sign-in",
  hostKey: "needs you to verify its host key",
  deploying: "is updating tf-hostd…",
  starting: "is starting…",
  online: "is online",
  reconnecting: "is reconnecting…",
  offline: "is offline",
  error: "couldn't connect",
};

/** Phases where a connection attempt is in flight (show progress). */
export function phaseBusy(phase: ConnPhase | undefined): boolean {
  return phase === "connecting" || phase === "authenticating" || phase === "deploying" || phase === "starting" || phase === "reconnecting";
}

/**
 * Hosts in view → one orb: the worst phase wins (sign-in/key > error > connecting > degraded > online).
 * Degraded = some host offline/idle while another is online, so it is never green over a dead host.
 */
export function hostsHealth(phases: readonly ConnPhase[]): { orb: Status; degraded: boolean; online: number; total: number } {
  const online = phases.filter((p) => p === "online").length;
  const degraded = online > 0 && phases.some((p) => p === "offline" || p === "idle");
  const orb: Status =
    phases.includes("authRequired") || phases.includes("hostKey")
      ? "needs-you"
      : phases.includes("error")
        ? "error"
        : phases.some(phaseBusy)
          ? "running"
          : online > 0 && !degraded
            ? "done"
            : "idle";
  return { orb, degraded, online, total: phases.length };
}

/** Two-word reasons for the stable connection error codes ("Error · unreachable"). */
const ERROR_REASON: Record<string, string> = {
  not_connected: "unreachable",
  timeout: "timed out",
  auth_required: "sign-in needed",
  permission_denied: "login refused",
  version_mismatch: "version mismatch",
  herdr_error: "herdr not answering",
  io_error: "I/O error",
  "transport.tailnetNotReady": "Tailscale not ready",
  "transport.tailnetUnknownHost": "not on the tailnet",
  "transport.tailnetDial": "unreachable",
  "transport.tailnetUnavailable": "Tailscale unavailable",
};

/** Short latency/phase text for pills: "14 ms" online, "Not answering", "Updating 42%", "Error · unreachable", "Paused" for a parked host, otherwise the phase label. */
export function connSummary(status: ConnStatus | undefined): string {
  if (!status) return PHASE_LABEL.idle;
  if (orbPhase(status) === "online" && status.latencyMs !== undefined) return `${Math.round(status.latencyMs)} ms`;
  const progress = status.phase === "deploying" ? hostdProgress(status) : undefined;
  if (progress) return `Updating ${progress.percent}`;
  const reason = status.phase === "error" && status.error ? ERROR_REASON[status.error.code] : undefined;
  return reason ? `${PHASE_LABEL.error} · ${reason}` : phaseLabel(status);
}

/** Breath speed for an agent orb from its liveness and its beat's `tps` (cheap, state-derived; no pulse subscription). */
export function agentTier(agent: AgentView | undefined, tps = 0): ActivityTier {
  if (agent?.column !== "running") return "calm";
  if (tps > 45) return "frantic";
  if (tps > 15 || agent.live.streaming) return "busy";
  if (agent.live.tool || agent.live.thinking) return "steady";
  return "calm";
}
