import { Channel, invoke } from "@tauri-apps/api/core";
import { toApiError } from "../errors";
import { failureReporter } from "../failures";
import { animationFrameScheduler } from "../store/batcher";
import type { AppEvent } from "@/core/gen";
import type { CoreTransport } from "./types";

const listenerFailed = failureReporter("core event listener (tauri)");

/** How long a batch the shell asks about may still be on its way: large ones are fetched, not pushed. */
const LATE_MS = 1000;

/** True inside the Tauri webview (desktop or Android). */
export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Tauri bridge (TauriShell): `core_call`, `core_term_input`, `core_events(channel, overdue)`, `core_events_taken`.
 * One `core_events` subscription per page load; the shell replays current state to each new subscriber.
 * Events arrive in order as batches (one webview eval per batch, not per event). Each listener call
 * is isolated: one that throws is reported, and every other listener and later event of the batch
 * is still delivered.
 *
 * The shell sends two batches ahead at most, so the page says which it has taken, after the frame that applied them: a
 * page busy with a long render gets the rest in one batch, not a pile of evals that clicks wait behind. Asked about
 * batches it hasn't said that of for long, it says it again; one that is missing got lost on its way and holds up every
 * later one in the channel, so the page subscribes anew.
 */
export function createTauriTransport(): CoreTransport {
  const listeners = new Set<(e: AppEvent) => void>();
  /** The subscription's channel; what an older one still brings is from before the last replay. */
  let current: Channel<AppEvent[]> | null = null;

  const start = () => {
    const overdue = new Channel<number>();
    const channel = new Channel<AppEvent[]>();
    current = channel;
    let taken = 0;
    let telling = false;
    const tell = () => {
      telling = false;
      invoke("core_events_taken", { channel: channel.id, taken }).catch((err: unknown) => {
        console.warn("[core] core_events_taken failed", err);
      });
    };
    channel.onmessage = (batch) => {
      if (current !== channel) return;
      for (const e of batch) {
        for (const l of listeners) {
          try {
            l(e);
          } catch (err) {
            listenerFailed(err);
          }
        }
      }
      taken++;
      if (telling) return;
      telling = true;
      // The store asked for its frame first, while the listeners ran: by this one it has applied the batch.
      animationFrameScheduler(tell);
    };
    overdue.onmessage = (sent) => {
      setTimeout(() => {
        if (current !== channel) return;
        if (taken < sent) start();
        else tell();
      }, LATE_MS);
    };
    invoke("core_events", { channel, overdue }).catch((err: unknown) => {
      if (current === channel) current = null;
      console.error("[core] core_events failed", err);
    });
  };

  return {
    kind: "tauri",
    async call(hostId, method, params) {
      try {
        return await invoke("core_call", { hostId, method, params: params ?? {} });
      } catch (e) {
        throw toApiError(e);
      }
    },
    termInput(hostId, termId, data) {
      invoke("core_term_input", { hostId, termId, data }).catch((err: unknown) => {
        console.warn("[core] core_term_input failed", err);
      });
    },
    subscribe(onEvent) {
      listeners.add(onEvent);
      if (!current) start();
      return () => listeners.delete(onEvent);
    },
  };
}
