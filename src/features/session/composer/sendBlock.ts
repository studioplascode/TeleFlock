import type { Agent, Capabilities, ConnPhase, HerdrHealth, OmpInfo } from "@/core/gen";
import { herdrDown, herdrNotRunning } from "@/features/hosts/herdrHealth";
import { PHASE_TEXT } from "@/features/shell/status";

/**
 * Who sends, and so which rules apply beyond the shared ones:
 * - `composer`: the session's own composer. A parked agent takes the message (the host resumes it
 *   first); the open session's capabilities decide; a pending question is the transcript's to
 *   answer, so it blocks only when the session takes nothing else.
 * - `form`: a presented page's form (`artifacts/formSend.ts`), as the composer, but an agent
 *   waiting on a question takes no form answer (the host refuses the prompt then).
 * - `board`: Queue for all (`board/queueAll.ts`), from what the board knows: a closed agent is left
 *   alone (a message would resume it), capabilities count only for a session that is open, and an
 *   agent waiting on a question is skipped.
 */
export type SendFrom = "composer" | "form" | "board";

/** What decides whether a message reaches the agent now. */
export interface SendGate {
  /** Undefined: the agent isn't on the board any more. */
  agent: Agent | undefined;
  hostName: string;
  phase: ConnPhase | undefined;
  /** herdr's health on the agent's host (only its being down counts). */
  herdr: HerdrHealth | undefined;
  /** The session's capabilities: undefined while it loads (on the board: while it isn't open). */
  caps: Capabilities | undefined;
  /** This app is resuming the parked agent. */
  resuming: boolean;
}

/** The link to omp isn't live: what stands in the way, in the words of the session's link gate. */
function linkBlock(omp: OmpInfo | undefined, host: string): string {
  switch (omp?.link) {
    case "notShared":
      if (omp.linkReason === "sharedElsewhere") return "Shared on another relay: Connect it first";
      if (omp.linkReason === "viewOnly") return "Shared read-only: Connect it again with control";
      return "Not connected to TeleFlock: Connect it first";
    case "connecting":
      return "Connecting to its session…";
    case "unsupported":
      return "This omp can't be driven natively";
    case "error":
      return omp.linkReason === "relayDown" ? `TeleFlock's relay isn't running on ${host}` : "Lost the link to its session";
    default:
      return "Not connected to this session";
  }
}

/**
 * Why a message can't reach the agent now, in a few words that read the same in the composer's
 * placeholder, a form's confirm sheet and a row of Queue for all; undefined when it can. The
 * shared rules come in this order: the agent is gone, its host isn't online, herdr isn't running
 * there (a parked agent the message resumes aside), it is parked, it isn't an omp agent, it is
 * restarting onto a newer omp, its link isn't live, then the sender's own (`from`, {@link SendFrom}).
 */
export function sendBlock(g: SendGate, from: SendFrom): string | undefined {
  const a = g.agent;
  if (!a) return "The agent isn't on the board any more";
  if (g.phase !== "online") return `${g.hostName} ${PHASE_TEXT[g.phase ?? "idle"]}`;
  const resumes = from !== "board";
  if (herdrDown(g.herdr) && !(a.parked && resumes)) return herdrNotRunning(g.hostName, g.herdr);
  if (a.parked) return !resumes ? "Closed: a message would resume it" : g.resuming ? "Resuming…" : undefined;
  if (a.kind !== "omp") return `${a.kind} agent: only its terminal takes input`;
  if (a.omp?.fresh?.restartingSince !== undefined) return "Restarting onto a newer omp: wait until it is back";
  if (a.omp?.link !== "live") return linkBlock(a.omp, g.hostName);
  const question = a.needs?.answerable === false ? "omp is showing a dialog only the terminal can answer" : "Answer its question first";
  if (from !== "composer" && a.column === "needs") return question;
  if (!g.caps) return from === "board" ? undefined : "Loading the session…";
  // While a turn runs a steer or a follow-up still reaches it when a prompt doesn't.
  const working = a.column === "running" || a.live.streaming || a.live.tool != null;
  if (!g.caps.prompt && !(working && (g.caps.steer || g.caps.followUp))) return a.needs ? question : "This session can't take messages right now";
  return undefined;
}
