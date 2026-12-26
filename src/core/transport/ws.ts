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

/**
 * What the core gives a method beyond its 30 s, in seconds, arm by arm as in `tf-client`'s `link::timeout_for`, which
 * says why: change both. The host goes on with what it began however long the app waits, so this safety net must never
 * be the first to give up.
 */
const CORE_LIMITS: readonly [seconds: number, methods: readonly string[]][] = [
  [45, ["term.open"]],
  [
    300,
    [
      "agent.start",
      "agent.resume",
      "agent.archive",
      "agent.prompt",
      "host.resume",
      "pulls.send",
      "pulls.askChanges",
      "pulls.reviewStart",
      "prFeedback.send",
      "agent.answer",
      "agent.retry",
      "agent.autoResumeNow",
      "agent.useAccount",
      "move.abort",
    ],
  ],
  [610, ["worktree.create", "automation.run", "automation.save", "automation.delete"]],
  [300, ["git.commit", "git.push", "gh.prCreate", "gh.prMerge", "pulls.merge", "pulls.approve", "worktree.remove", "cleanup.remove"]],
  [300, ["accounts.link", "accounts.unlink", "accounts.prefer"]],
  [180, ["hostSync.export", "hostSync.plan", "hostSync.seal"]],
  [610, ["hostSync.apply"]],
  [
    300,
    [
      "skills.install",
      "skills.update",
      "skills.installArchive",
      "skills.remove",
      "skills.removeUploaded",
      "skills.setEnabled",
      "plugins.install",
      "plugins.remove",
      "plugins.setEnabled",
      "plugins.upgrade",
      "plugins.marketplaceAdd",
      "plugins.marketplaceRemove",
      "plugins.marketplaceUpdate",
    ],
  ],
  [
    180,
    [
      "rules.save",
      "rules.remove",
      "rules.setEnabled",
      "rules.setBuiltin",
      "mcp.save",
      "mcp.remove",
      "mcp.setEnabled",
      "mcp.signOut",
      "mcp.reload",
      "mcp.reloadSession",
      "plugins.reload",
      "omp.settingsSet",
      "omp.recommendApply",
      "omp.recommendDecline",
    ],
  ],
  [
    90,
    [
      "agent.undoMessage",
      "agent.stop",
      "agent.secretSend",
      "agent.slash",
      "agent.refusalRetry",
      "move.finish",
      "host.setupApply",
      "services.stop",
      "services.kill",
      "services.restart",
      "cleanup.idleShellsClose",
    ],
  ],
  [610, ["agent.compact", "agent.handoff", "agent.fork", "agent.branch", "agent.navigate", "agent.newSession", "agent.export"]],
  [
    180,
    [
      "git.status",
      "git.diff",
      "git.show",
      "git.branches",
      "gh.prStatus",
      "gh.authStatus",
      "glab.authStatus",
      "pulls.get",
      "pulls.diff",
      "pulls.image",
      "forge.refs",
      "forge.items",
      "forge.issue",
      "suggest.work",
      "session.vocabulary",
      "cleanup.plan",
      "cleanup.prunePlan",
      "move.check",
      "move.probe",
      "accounts.list",
      "host.limits",
      "host.models",
      "omp.settings",
      "skills.list",
    ],
  ],
];
const CORE_LIMIT_S = new Map(CORE_LIMITS.flatMap(([seconds, methods]) => methods.map((m) => [m, seconds] as const)));

/**
 * How long a request may take before the page gives up on it: 5 s more than the core gives it (`ordinary`: a method
 * without a limit of its own). `ai.complete` / `ai.wait`: the host holds the request for its own `timeoutMs` (default
 * 20 s, clamped to 2–60 s: `tf_proto::ai_request_ms`; a call that outlives it answers `pending`), the core's link allows
 * that plus 5 s (`link::host_request_timeout`). `ai.prewarm` and `ai.cancel` answer at once (the core allows 10 s).
 */
export function requestTimeout(method: string, params: unknown, ordinary = 35_000): number {
  if (method === "ai.prewarm" || method === "ai.cancel") return 15_000;
  if (method === "ai.complete" || method === "ai.wait") {
    const asked = (params as { timeoutMs?: unknown } | null | undefined)?.timeoutMs;
    return Math.min(Math.max(typeof asked === "number" ? asked : 20_000, 2_000), 60_000) + 10_000;
  }
  const limit = CORE_LIMIT_S.get(method);
  return limit === undefined ? ordinary : (limit + 5) * 1000;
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
        const timer = setTimeout(
          () => {
            pending.delete(id);
            reject(apiError("timeout", `${method} timed out`, { retryable: true }));
          },
          requestTimeout(method, params, opts.timeoutMs),
        );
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
