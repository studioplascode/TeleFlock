import type {
  ActivityEvent,
  ActivityPage,
  Agent,
  ApiError,
  AppEvent,
  BrowserStatus,
  ConnStatus,
  ForwardList,
  HistoryPage,
  HostProfile,
  HostState,
  HostsListResult,
  Notification,
  SessionMeta,
  Settings,
  TranscriptItem,
  TunnelInfo,
  UiRequest,
} from "@/core/gen";
import type { Backend } from "@/core/transport/types";
import type { Expected } from "./expected";

/** An agent with its host attached. `key` = `${hostId}::${id}`. */
export type AgentView = Agent & { hostId: string; key: string };

/**
 * `read`: seen or acted on (here, in the OS, or by opening the agent). `resolved`: the needs-you
 * request it asked about was handled (anywhere); its answers are no longer offered.
 */
export type HostNotification = Notification & { hostId: string; read: boolean; resolved?: boolean };

export type HostActivityEvent = ActivityEvent & { hostId: string };

export interface HostEntry {
  /** Last applied revision; `null` = unknown (accept and adopt the next patch's rev). */
  rev: number | null;
  state: HostState;
}

export type SessionStatus = "idle" | "loading" | "live" | "ended" | "error";

/** One turn of a side conversation as streamed (`question` arrives with its first event). */
export interface BtwTurnView {
  question?: string;
  text: string;
  done: boolean;
}

/** One `/btw` side conversation: the question, then its follow-ups. Turns never seen live are holes. */
export interface BtwEntry {
  turns: (BtwTurnView | undefined)[];
}

export interface SessionEntry {
  status: SessionStatus;
  /** As shown: the host's (`said`) with what the user just did laid over (`CoreState.expected`). */
  meta?: SessionMeta;
  /** As the host says it. */
  said?: SessionMeta;
  /** Transcript row ids, oldest first. Replaced only when order/membership changes. */
  itemIds: string[];
  items: Record<string, TranscriptItem>;
  /** `undefined` until loaded, then the pending dialog or `null`. */
  ui?: UiRequest | null;
  hasMore: boolean;
  cursor?: string;
  error?: ApiError;
  endedReason?: string;
  btw: Record<string, BtwEntry>;
}

export interface ActivityEntry {
  events: HostActivityEvent[];
  hasMore: boolean;
  loaded: boolean;
}

export interface CoreState {
  backend: Backend;
  profiles: HostProfile[];
  profilesLoaded: boolean;
  status: Record<string, ConnStatus>;
  hosts: Record<string, HostEntry>;
  /** As shown: the hosts' agents with what the user just did laid over (`expected`). `hosts` keeps what they say. */
  agents: Record<string, AgentView>;
  /** What the user just did to agents and their host doesn't say yet, oldest first (`showAtOnce`). */
  expected: Record<string, Expected[]>;
  sessions: Record<string, SessionEntry>;
  notifications: HostNotification[];
  activity: Record<string, ActivityEntry>;
  settings: Settings | null;
  tunnels: TunnelInfo[];
  /** Host-to-host forwarding rules, their status and active streams; null until the first `forward.list` answers (or on a core without forwarding). */
  forwards: ForwardList | null;
  /** This device's TeleFlock Browser (`browser.status`, kept live by `AppEvent::Browser`); null until known (or on a core without it). */
  browser: BrowserStatus | null;
  /**
   * Parked agents resumed under a new id: old key → new key (follow with `resolveSuccessor`).
   * Views showing the old key redirect to the new one.
   */
  successors: Record<string, string>;
  /** Parked agents that just left their host's list, waiting for the agent resuming their session. */
  departed: Departed[];
}

/** A parked agent gone from host state; matched by session to the agent that resumed it (≤ 30 s). */
export interface Departed {
  key: string;
  hostId: string;
  sessionId?: string;
  sessionFile?: string;
  at: number;
}

/** Synthetic events the client feeds through the same ordered pipeline as AppEvents. */
export type InternalEvent =
  | { type: "$hostsList"; result: HostsListResult }
  /** `state.get` result (resync / refresh). Keeps the tracked revision. */
  | { type: "$stateGet"; hostId: string; state: HostState }
  | { type: "$history"; hostId: string; agentId: string; page: HistoryPage }
  | { type: "$sessionLoading"; hostId: string; agentId: string }
  | { type: "$sessionError"; hostId: string; agentId: string; error: ApiError }
  | { type: "$sessionDrop"; hostId: string; agentId: string }
  | { type: "$activity"; hostId: string; page: ActivityPage; append: boolean }
  /** `showAtOnce`: shown from now on; its call succeeded; no longer (the call failed, or the host took too long to tell it). */
  | { type: "$expect"; key: string; expected: Expected }
  | { type: "$expectMet"; key: string; id: number }
  | { type: "$expectOver"; key: string; id: number }
  /** `agent.resume` answered: the parked agent `from` lives on as `to` (`Started.agentId`). */
  | { type: "$successor"; hostId: string; from: string; to: string };

export type CoreEvent = AppEvent | InternalEvent;

/** Side effects the reducer asks the client to perform after a flush. */
export type Effect =
  | { kind: "resync"; hostId: string }
  /** A host became online again: reopen its live sessions. */
  | { kind: "hostOnline"; hostId: string }
  /** Agents changed lanes on this host (activity refresh trigger). */
  | { kind: "lanes"; hostId: string }
  | { kind: "openAgent"; hostId: string; agentId: string }
  /** An agent's collab link became live while its open session is in error: reopen it. */
  | { kind: "relink"; hostId: string; agentId: string }
  | { kind: "answerNext" };

export function initialCoreState(backend: Backend): CoreState {
  return {
    backend,
    profiles: [],
    profilesLoaded: false,
    status: {},
    hosts: {},
    agents: {},
    expected: {},
    sessions: {},
    notifications: [],
    activity: {},
    settings: null,
    tunnels: [],
    forwards: null,
    browser: null,
    successors: {},
    departed: [],
  };
}

export function emptySession(status: SessionStatus): SessionEntry {
  return { status, itemIds: [], items: {}, hasMore: false, btw: {} };
}
