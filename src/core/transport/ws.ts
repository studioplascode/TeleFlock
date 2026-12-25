import { apiError, toApiError } from "../errors";
import { failureReporter } from "../failures";
import type { ApiError, AppEvent } from "@/core/gen";
import type { CoreTransport } from "./types";

/** Devserver frames (architecture §5.3). */
type ServerFrame = { id: number; result?: unknown; error?: ApiError | null } | { event: AppEvent };

type Pending = { resolve(v: unknown): void; reject(e: unknown): void; timer: ReturnType<typeof setTimeout> };

export interface WsTransportOptions {
  url: string;
  /** Per-request timeout (ms) for ordinary calls. Default 35 s (the core itself times out host calls at 30 s). */
  timeoutMs?: number;
  /** Called once if the very first connection attempt fails (used for the demo fallback). */
  onFirstFailure?: () => void;
  /** tf-devserver per-launch token; sent as `?token=` on every (re)connect. */
  token?: string;
}

const TERM_OPEN_TIMEOUT = 20_000;
/**
 * Methods the core gives 180 s (`tf-client` `link::timeout_for`), so this safety net sits just
 * above it: those that may launch an omp agent wait for it on the host (a slow pane shell, omp
 * becoming interactive), account changes for omp's logout and a fresh quota report, and copying a
 * host's omp setup (`hostSync.*`: several omp commands on each host).
 */
const LONG_METHODS: Record<string, true> = {
  "agent.start": true,
  "agent.resume": true,
  "agent.archive": true,
  "agent.prompt": true,
  "host.resume": true,
  "worktree.create": true,
  "automation.run": true,
  "agent.autoResumeNow": true,
  "accounts.unlink": true,
  "accounts.prefer": true,
  "hostSync.export": true,
  "hostSync.plan": true,
  "hostSync.seal": true,
  "hostSync.apply": true,
  // The core gives rule changes 90 s: omp checks the file and lists the rules again on the host.
  "rules.save": true,
  "rules.remove": true,
  "rules.setEnabled": true,
  "rules.setBuiltin": true,
  // 90 s too: the agent stops what it runs before the message goes.
  "agent.undoMessage": true,
};
const LONG_TIMEOUT = 185_000;
/**
 * Skill and plugin installs the core gives 300 s (`link::timeout_for`): omp downloads from the
 * registry, npm or git, clones marketplaces, and a package plugin's removal or switch can run bun.
 */
const PLUGIN_METHODS: Record<string, true> = {
  "skills.install": true,
  "skills.update": true,
  "skills.installArchive": true,
  "plugins.install": true,
  "plugins.remove": true,
  "plugins.setEnabled": true,
  "plugins.upgrade": true,
  "plugins.marketplaceAdd": true,
  "plugins.marketplaceUpdate": true,
};
const PLUGIN_TIMEOUT = 305_000;
/** What omp does to a whole session, which the core gives 610 s (`link::timeout_for`): it answers when omp is done. */
const SESSION_WORK_METHODS: Record<string, true> = {
  "agent.compact": true,
  "agent.handoff": true,
  "agent.fork": true,
  "agent.branch": true,
  "agent.navigate": true,
  "agent.newSession": true,
  "agent.export": true,
};
const SESSION_WORK_TIMEOUT = 615_000;

/**
 * `ai.complete` / `ai.wait`: the host holds the request for its own `timeoutMs` (default 20 s, clamped to 2–60 s:
 * `tf_proto::ai_request_ms`; a call that outlives it answers `pending`), the core's link allows that plus 5 s
 * (`link::host_request_timeout`), and this safety net another 5 s. `ai.prewarm` and `ai.cancel` answer at once (the
 * core allows 10 s). Undefined for every other method.
 */
export function aiRequestTimeout(method: string, params: unknown): number | undefined {
  if (method === "ai.prewarm" || method === "ai.cancel") return 15_000;
  if (method !== "ai.complete" && method !== "ai.wait") return undefined;
  const asked = (params as { timeoutMs?: unknown } | null | undefined)?.timeoutMs;
  return Math.min(Math.max(typeof asked === "number" ? asked : 20_000, 2_000), 60_000) + 10_000;
}

const listenerFailed = failureReporter("core event listener (ws)");
const linkListenerFailed = failureReporter("link listener (ws)");

/**
 * WebSocket transport to `tf-devserver` `/ws`. Reconnects with backoff (0.5 s → 8 s); requests
 * issued while disconnected wait for the next connection, and in-flight requests reject with
 * `not_connected` (retryable) when the socket drops. Each event and link listener call is
 * isolated: one that throws is reported, the other listeners (and the reconnect) still run.
 */
export function createWsTransport(opts: WsTransportOptions): CoreTransport {
  const listeners = new Set<(e: AppEvent) => void>();
  let url = opts.url;
  if (opts.token) {
    const u = new URL(opts.url, typeof location === "undefined" ? undefined : location.href);
    u.searchParams.set("token", opts.token);
    url = u.href;
  }
  const linkListeners = new Set<(up: boolean) => void>();
  const pending = new Map<number, Pending>();
  const outbox: string[] = [];
  let ws: WebSocket | null = null;
  let nextId = 1;
  let attempt = 0;
  let everOpened = false;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const send = (frame: string) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(frame);
    else outbox.push(frame);
  };

  const tellLink = (up: boolean) => {
    for (const l of linkListeners) {
      try {
        l(up);
      } catch (err) {
        linkListenerFailed(err);
      }
    }
  };

  const connect = () => {
    if (closed) return;
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      attempt = 0;
      everOpened = true;
      for (const f of outbox.splice(0)) sock.send(f);
      tellLink(true);
    };
    sock.onmessage = (msg) => {
      let frame: ServerFrame;
      try {
        frame = JSON.parse(typeof msg.data === "string" ? msg.data : "") as ServerFrame;
      } catch {
        console.warn("[core/ws] bad frame", msg.data);
        return;
      }
      if ("event" in frame) {
        for (const l of listeners) {
          try {
            l(frame.event);
          } catch (err) {
            listenerFailed(err);
          }
        }
        return;
      }
      const p = pending.get(frame.id);
      if (!p) return;
      pending.delete(frame.id);
      clearTimeout(p.timer);
      if (frame.error) p.reject(toApiError(frame.error));
      else p.resolve(frame.result ?? {});
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      // Requests already sent can't be answered by a new connection.
      for (const [id, p] of pending) {
        clearTimeout(p.timer);
        p.reject(apiError("not_connected", "Lost connection to the TeleFlock devserver", { retryable: true }));
        pending.delete(id);
      }
      tellLink(false);
      if (!everOpened && attempt === 0) opts.onFirstFailure?.();
      if (closed) return;
      const delay = Math.min(8000, 500 * 2 ** attempt) * (0.85 + Math.random() * 0.3);
      attempt++;
      retryTimer = setTimeout(connect, delay);
    };
  };

  connect();

  return {
    kind: "ws",
    call(hostId, method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timeout =
          method === "term.open"
            ? TERM_OPEN_TIMEOUT
            : Object.hasOwn(LONG_METHODS, method)
              ? LONG_TIMEOUT
              : Object.hasOwn(PLUGIN_METHODS, method)
                ? PLUGIN_TIMEOUT
                : Object.hasOwn(SESSION_WORK_METHODS, method)
                  ? SESSION_WORK_TIMEOUT
                  : (aiRequestTimeout(method, params) ?? opts.timeoutMs ?? 35_000);
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(apiError("timeout", `${method} timed out`, { retryable: true }));
        }, timeout);
        pending.set(id, { resolve, reject, timer });
        const frame: Record<string, unknown> = { id, method, params: params ?? {} };
        if (hostId !== null) frame.hostId = hostId;
        send(JSON.stringify(frame));
      });
    },
    termInput(hostId, termId, data) {
      send(JSON.stringify({ termIn: { hostId, termId, data } }));
    },
    subscribe(onEvent) {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    onLink(cb) {
      linkListeners.add(cb);
      return () => linkListeners.delete(cb);
    },
    close() {
      closed = true;
      clearTimeout(retryTimer ?? undefined);
      ws?.close();
    },
  };
}
