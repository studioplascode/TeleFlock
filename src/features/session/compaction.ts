import { core, parseAgentKey, toApiError } from "@/core";
import { coreStore } from "@/core/store/store";
import { toast } from "@/design";
import { versionBelow } from "@/features/hosts/version";
import { inLane } from "./composer/outbox";
import { sessionOnPage } from "./context";

/*
 * Making room in a session: omp's compaction, and its handoff, which is one too. omp works on it for as long as it
 * takes, minutes at times. The session shows that meanwhile, whoever asked for it (`OmpInfo.compaction`), and the
 * transcript says how it ended. What is told here is whether omp took it on.
 */

/** Hosts from this version on answer once omp is at it, those before only once it is done. */
const ANSWERS_AT_START = "0.10.2";
/** What such an older host has not refused by then, omp is at. */
const REFUSED_WITHIN_MS = 4_000;

const COMPACT = { method: "agent.compact", going: "Compacting…", done: "Compacted", refused: "Not compacted" } as const;
const HANDOFF = { method: "agent.handoff", going: "Handing off…", done: "Handed off", refused: "Not handed off" } as const;

export interface CompactOptions {
  /** omp's `/handoff`: the summary is written for whoever goes on from it. */
  handoff?: boolean;
  /** What the summary should keep. */
  instructions?: string;
}

/**
 * Has omp compact the session, once the messages sent before are on the host. True: omp took it on. False: it did not,
 * and a toast says why; or nobody knows, because the answer never came.
 */
export function compactSession(key: string, opts: CompactOptions = {}): Promise<boolean> {
  const { hostId, agentId } = parseAgentKey(key);
  const words = opts.handoff ? HANDOFF : COMPACT;
  // Executor form: Promise.withResolvers is not in the ES2023 lib.
  const ask = () =>
    new Promise<boolean>((resolve) => {
      const { agents, hosts } = coreStore.getState();
      const older = versionBelow(hosts[hostId]?.state.info.hostdVersion, ANSWERS_AT_START);
      const tell = (title: string, status: "running" | "done") => toast({ title, description: agents[key]?.name, status, duration: 2600 });
      const unrefused = older
        ? setTimeout(() => {
            tell(words.going, "running");
            resolve(true);
          }, REFUSED_WITHIN_MS)
        : undefined;
      core
        .host(hostId)
        .call(words.method, { agentId, instructions: opts.instructions?.trim() || undefined })
        .then(
          (r) => {
            clearTimeout(unrefused);
            if (!r.running) tell(words.done, "done");
            // The open session shows it, as far as omp tells the host.
            else if (r.unseen || !sessionOnPage(key)) tell(words.going, "running");
            resolve(true);
          },
          (e: unknown) => {
            clearTimeout(unrefused);
            const err = toApiError(e);
            // The question or its answer got lost: omp may be at it all the same.
            const lost = err.code === "timeout" || err.code === "not_connected" || err.code === "io_error";
            const action = err.retryable ? { label: "Retry", onClick: () => void compactSession(key, opts) } : undefined;
            if (lost) toast({ title: "No answer from the host", description: "The session shows what came of it.", status: "idle", action });
            else toast({ title: words.refused, description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error", action });
            resolve(false);
          },
        );
    });
  return inLane(key, ask);
}

/** Stops the compaction omp is at (its Esc); the transcript says so once it has. False when it could not be asked to. */
export async function cancelCompaction(key: string): Promise<boolean> {
  const { hostId, agentId } = parseAgentKey(key);
  try {
    await core.host(hostId).call("agent.compactCancel", { agentId });
    return true;
  } catch (e) {
    const err = toApiError(e);
    // Over by the time the host was asked.
    if (err.code === "not_found") return true;
    toast({ title: "Couldn't cancel it", description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error" });
    return false;
  }
}
