import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { aiNamingEnabled, apiError, core, type DraftImage, getAgentViews, getHostStates, suggestBranch, toApiError, useSettings } from "@/core";
import { CHAT_TARGET, CHATS_NEED_UPDATE, chatsUnsupported, isChatRepo } from "@/core/chats";
import type { Agent, AgentSpec, AutoAnswer, BranchList, Column, ForgeIssue, StartTarget, ThinkingLevel, Workspace } from "@/core/gen";
import { discardUploads, getUpload, releaseUploads, retryUploads, startUploads, type UploadKind, whenUploaded, withUploadRefs } from "@/core/draftUploads";
import { classifyHerdrError, describeError, type HerdrFailure } from "@/features/workspace/shared/errors";
import { hostTakesRoles, launchOverrides } from "@/features/agentRoles/roles";
import { hostDecides, specAutoAnswer } from "@/features/autoAnswer/format";
import type { FirstCommand } from "./commands";
import { deleteEntryImages, loadEntryImages, saveEntryImages, sweepEntryImages } from "./images";
import { agentIssue, type DispatchIssue, issuePrompt, issueSlug } from "./issues";
import { type BranchSuggester, baseSlug, branchNamesTaken, commandSlug, commandTask, nameDispatch, resolveAgent, slimThreads, threadBase, uniqueSlug } from "./thread";

/*
 * Dispatch threads: every message fired at a repo becomes one `worktree.create` with an omp agent
 * spec; in a thread "In this folder" (`inPlace`: a repository, or a folder that is none) one
 * `agent.start` with the folder as its `cwd`, no worktree; in a chat thread (`CHAT_REPO`, "No
 * folder · chat") one `agent.start` with the chat target, whose folder the host makes. Entries
 * persist per target + repo (localStorage, capped) so the thread survives reloads; the live state
 * of each agent always comes from host state, `last` keeps a summary for agents that have since
 * been closed. A target is a host, or a host group in Auto mode (`auto.ts`), where each entry
 * records the host it went to.
 */

/** Entries kept per thread (oldest dropped first). */
export const MAX_ENTRIES = 200;
/** Creations (worktree.create, agent.start) running at once per thread; the rest wait in "queued". */
export const MAX_CONCURRENT = 3;
/**
 * Persisted budget (localStorage is ~5 MB per origin, shared with the rest of the app): prompts
 * are stored up to this many characters, and at most this many entries across all threads.
 */
export const MAX_STORED_PROMPT = 4000;
export const MAX_STORED_ENTRIES = 600;

const DEFAULT = "default";

/** Errors after which the host may still be creating the worktree / agent (the answer got lost). */
const UNCERTAIN_CODES: Record<string, true> = { timeout: true, not_connected: true, disconnected: true };

/** herdr refusing an agent name that is in use (`agent_name_taken: agent name … is already used`; the demo: "… already taken"). */
const NAME_TAKEN = /agent_name_taken|agent name .* already (taken|used)/i;

/** Per-dispatch agent options (`"default"` = the host's default for model / thinking). */
export interface DispatchOptions {
  templateId: string | null;
  /** `default`, `@<role>` (one of omp's model roles, hosts ≥ 0.9.6) or `provider/id`. */
  model: string;
  thinking: ThinkingLevel | "default";
  plan: boolean;
  /**
   * Goal mode: the task is the agent's goal (`/goal set <task>`, hosts ≥ 0.9.1), so it keeps working until it is met;
   * plan is off then. A task on issues starts no goal (`dispatchTask`). Absent = off.
   */
  goal?: boolean;
  /** The agent's own omp model roles; absent (options saved before them) = none. */
  roleModels?: Record<string, string>;
  /** The agent's own omp `retry.fallbackChains`; absent = none. */
  fallbackChains?: Record<string, string[]>;
  /** The agents' own decide-for-me policy; absent = the host default. Sent only to a host that has decide for me. */
  autoAnswer?: AutoAnswer;
}

/**
 * `naming` (omp's tiny model is naming the task; skipped when AI naming is off) → `uploading`
 * (only with files still on their way to the host) → `queued` → `creating` (worktree.create in
 * flight; in place or a chat: agent.start) → `started` (herdr answered; the agent's own progress
 * comes from host state), `failed` (herdr refused, or a file didn't upload), or `unknown` (the
 * request timed out or the connection dropped: the host may still be creating it, so the entry
 * keeps looking for its agent). A `queued`/`creating` entry that is no longer in flight was
 * interrupted by a reload; a `naming` one never reached the host and resumes under its fallback
 * name; an `uploading` one fails (the page that could read the file is gone).
 */
export type DispatchPhase = "naming" | "uploading" | "queued" | "creating" | "started" | "failed" | "unknown";

/** A file sent with a task (a video, a browser recording, any other file): uploaded to the entry's host, its path goes with the first prompt. */
export interface DispatchUpload {
  name: string;
  size: number;
  /** Absolute path on the host, once uploaded. */
  path?: string;
  /** The upload in this page (`@/core/draftUploads`) until it is done. */
  upload?: string;
  /** Its own reference text once uploaded (a browser recording: timeline, video, screenshots). */
  ref?: string;
  /** What it is when not a video (its chip and prompt line say so). */
  kind?: UploadKind;
}

export interface DispatchError {
  title: string;
  hint?: string;
  kind: HerdrFailure["kind"];
  /** herdr refused the agent's name on a retry: an agent of that name is on the host, maybe this entry's own, still coming up. */
  held?: boolean;
}

/** A retry's start refused because an agent called `name` is on the host already (`DispatchError.held`). */
function nameHeld(name: string): DispatchError {
  return { title: `The host already has an agent named ${name}`, kind: "other", held: true };
}

/** Last state seen in host state, shown once the agent is gone (archived and closed, pane killed…). */
export interface LastSeen {
  column: Column;
  title: string;
  turns: number;
  at: number;
}

export interface DispatchEntry {
  id: string;
  prompt: string;
  /**
   * The message is a command its agent runs (`AgentSpec.command`), this line (`FirstCommand.line`),
   * instead of getting the message as its prompt; `prompt` keeps the text as typed.
   */
  command?: string;
  createdAt: number;
  /**
   * The worktree's branch, `<slug>` like its name (while `naming`: the fallback, the prompt's slug;
   * entries from before: `dispatch/<slug>`, kept); empty in place and for a chat.
   */
  branch: string;
  /** Agent name and workspace label (`<slug>`). */
  name: string;
  /** The slug came from omp's tiny model. */
  aiNamed?: boolean;
  /** Base ref sent; absent = the host's default (`origin/<default>` on 0.5 hosts, HEAD before). */
  base?: string;
  /** What the base read as when sent (`origin/main`), for display. */
  baseLabel?: string;
  options: DispatchOptions;
  phase: DispatchPhase;
  /** When herdr answered (phase `started`). */
  startedAt?: number;
  workspaceId?: string;
  agentId?: string;
  paneId?: string;
  path?: string;
  error?: DispatchError;
  last?: LastSeen;
  /** The agent's omp session, captured while it is live: finds it again once resumed under a new id, or pruned. */
  sessionId?: string;
  /** Images sent with the prompt (kept in IndexedDB by id, `images.ts`). */
  images?: number;
  /** Files uploaded for the prompt (each a reference line with its host path). */
  uploads?: DispatchUpload[];
  /** The host it went to; absent (entries before 0.5) = the thread's host. */
  hostId?: string;
  /** That host's checkout root of the repository (in place: the folder it runs in); absent = the thread's repo (a chat has none). */
  repo?: string;
  /** Auto mode: why that host was picked (`explainPick`: "least busy of 2: idle · CPU 12% (studio-pc: 1 running)"). */
  placed?: string;
  /** A chat (a `CHAT_REPO` thread): an omp agent in a folder its host makes for it; no repository, branch or base. */
  chat?: boolean;
  /** Sent "In this folder": its agent runs in `repo` itself (a workspace opened there, no worktree), no branch or base. */
  inPlace?: boolean;
  /**
   * The issues it works on (`#142` picked or typed; hosts ≥ 0.10.0): its card's origin chips; their text and
   * comments are read when its agent is started and go with the first prompt (`issuePrompt`).
   */
  issues?: DispatchIssue[];
}

/** Persisted thread key: one thread per target (host id or `auto:<group>`) + repo (root, or Auto's repo id). */
export function threadKey(target: string, repo: string): string {
  return `${target}\u0000${repo}`;
}

/** The host an entry of thread `key` went to. */
export function entryHost(key: string, e: Pick<DispatchEntry, "hostId">): string {
  return e.hostId ?? key.split("\u0000")[0] ?? "";
}

/** The checkout root (in place: the folder) an entry of thread `key` was created in. */
export function entryRepo(key: string, e: Pick<DispatchEntry, "repo">): string {
  return e.repo ?? key.split("\u0000")[1] ?? "";
}

/** The entry's agent got a worktree of its own (not in place, not a chat). */
export function inWorktree(e: Pick<DispatchEntry, "chat" | "inPlace">): boolean {
  return !e.chat && !e.inPlace;
}

/**
 * An unsent task in a thread: a follow-up an agent left for later (`Draft in Dispatch`, Mark done's
 * "Keep as drafts"; architecture §6.31), sent as it stands or edited in the task box.
 */
export interface DispatchDraft {
  id: string;
  text: string;
  /** The agent that left it. */
  from?: string;
  createdAt: number;
}

/** Unsent drafts kept per thread (the oldest go first). */
export const MAX_DRAFTS = 50;

/** How a thread picked in the browser runs its messages: in the folder itself, and whether that is a folder and no repository root. */
export interface PickedPlace {
  inPlace: boolean;
  /** No repository root (a plain folder, or one inside a repository): its messages always run in place. */
  folder: boolean;
}

interface DispatchState {
  threads: Record<string, DispatchEntry[]>;
  /** Last target used (host id or `auto:<group>`), and the last repo per target. */
  lastHost: string | null;
  lastRepo: Record<string, string>;
  /** Base branch per thread (absent = the host's default base). */
  bases: Record<string, string>;
  /** Bases remembered before 0.5 (when the default was the local default branch): that name counts as the default. */
  legacyBases: Record<string, true>;
  /** Threads whose messages start their agent in the folder itself ("In this folder"); absent = a new worktree each ("New worktree"). */
  inPlace: Record<string, true>;
  /** Threads of a folder that is no repository root (single hosts only): their messages always run in place. */
  folders: Record<string, true>;
  /** Repositories trusted (`--trust-repository`), per host + checkout root. */
  trusted: Record<string, true>;
  /** Composer options of the last dispatch (null = Settings defaults). */
  options: DispatchOptions | null;
  /** Canonical remote per host + checkout root, learned from workspaces (Auto matches clones by it). */
  remotes: Record<string, string>;
  /** Unsent drafts per thread, oldest first. */
  drafts: Record<string, DispatchDraft[]>;
  /** Task box focus requests (a nonce, 0 = none; `openChat`), consumed by the Dispatch view. Not persisted. */
  composerFocus: number;
  /** The target, and its repo (`place`: picked in the browser, so how its thread runs too). */
  select(target: string, repo?: string | null, place?: PickedPlace): void;
  setInPlace(key: string, on: boolean): void;
  setBase(key: string, base: string | null): void;
  setOptions(options: DispatchOptions): void;
  trust(key: string): void;
  learnRemotes(found: Readonly<Record<string, string>>): void;
  add(key: string, entry: DispatchEntry): void;
  patch(key: string, id: string, patch: Partial<DispatchEntry>): void;
  remove(key: string, ids: readonly string[]): void;
  clear(key: string): void;
  addDrafts(key: string, drafts: readonly DispatchDraft[]): void;
  removeDraft(key: string, id: string): void;
  focusComposer(): void;
  consumeComposerFocus(): void;
}

type Persisted = Pick<DispatchState, "threads" | "lastHost" | "lastRepo" | "bases" | "legacyBases" | "inPlace" | "folders" | "trusted" | "options" | "remotes" | "drafts">;

/** `record` with `key` set, or left out. */
function flag(record: Record<string, true>, key: string, on: boolean): Record<string, true> {
  if (on === (record[key] === true)) return record;
  const out = { ...record };
  if (on) out[key] = true;
  else delete out[key];
  return out;
}

let warnedQuota = false;

/**
 * localStorage that never throws into zustand: a full quota first retries with a much smaller
 * thread history, then gives up on persisting (the in-memory thread keeps working).
 */
const safeLocalStorage: StateStorage = {
  getItem: (name) => localStorage.getItem(name),
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value);
      return;
    } catch {
      // quota: fall through to the slim copy
    }
    try {
      const parsed = JSON.parse(value) as { state: Persisted; version?: number };
      parsed.state = { ...parsed.state, threads: slimThreads(parsed.state.threads, 100, 500) };
      localStorage.setItem(name, JSON.stringify(parsed));
    } catch (e) {
      if (!warnedQuota) console.warn("dispatch: couldn't save threads (storage full)", e);
      warnedQuota = true;
    }
  },
  removeItem: (name) => localStorage.removeItem(name),
};

export const useDispatch = create<DispatchState>()(
  persist(
    (set, get) => ({
      threads: {},
      lastHost: null,
      lastRepo: {},
      bases: {},
      legacyBases: {},
      inPlace: {},
      folders: {},
      trusted: {},
      options: null,
      remotes: {},
      drafts: {},
      composerFocus: 0,
      select: (target, repo, place) =>
        set((s) => {
          if (repo === undefined) return { lastHost: target };
          const lastRepo = { ...s.lastRepo };
          if (repo) lastRepo[target] = repo;
          else delete lastRepo[target];
          if (!repo || !place) return { lastHost: target, lastRepo };
          const key = threadKey(target, repo);
          return { lastHost: target, lastRepo, inPlace: flag(s.inPlace, key, place.inPlace), folders: flag(s.folders, key, place.folder) };
        }),
      setInPlace: (key, on) => set((s) => ({ inPlace: flag(s.inPlace, key, on) })),
      setBase: (key, base) =>
        set((s) => {
          const bases = { ...s.bases };
          if (base) bases[key] = base;
          else delete bases[key];
          const legacyBases = { ...s.legacyBases };
          delete legacyBases[key];
          return { bases, legacyBases };
        }),
      setOptions: (options) => set({ options }),
      trust: (key) => set((s) => ({ trusted: { ...s.trusted, [key]: true } })),
      // Called on every update of any host. `persist` saves the whole store after each `set`, one that changes nothing too.
      learnRemotes: (found) => {
        const { remotes } = get();
        const changed = Object.entries(found).filter(([k, v]) => remotes[k] !== v);
        if (changed.length) set({ remotes: { ...remotes, ...Object.fromEntries(changed) } });
      },
      add: (key, entry) => set((s) => ({ threads: { ...s.threads, [key]: [...(s.threads[key] ?? []), entry].slice(-MAX_ENTRIES) } })),
      patch: (key, id, patch) =>
        set((s) => {
          const list = s.threads[key];
          if (!list?.some((e) => e.id === id)) return s;
          return { threads: { ...s.threads, [key]: list.map((e) => (e.id === id ? { ...e, ...patch } : e)) } };
        }),
      remove: (key, ids) =>
        set((s) => {
          const list = s.threads[key];
          if (!list) return s;
          return { threads: { ...s.threads, [key]: list.filter((e) => !ids.includes(e.id)) } };
        }),
      clear: (key) =>
        set((s) => {
          const threads = { ...s.threads };
          delete threads[key];
          return { threads };
        }),
      addDrafts: (key, drafts) => set((s) => ({ drafts: { ...s.drafts, [key]: [...(s.drafts[key] ?? []), ...drafts].slice(-MAX_DRAFTS) } })),
      removeDraft: (key, id) =>
        set((s) => {
          const list = s.drafts[key];
          if (!list?.some((d) => d.id === id)) return s;
          const drafts = { ...s.drafts };
          const rest = list.filter((d) => d.id !== id);
          if (rest.length) drafts[key] = rest;
          else delete drafts[key];
          return { drafts };
        }),
      focusComposer: () => set((s) => ({ composerFocus: s.composerFocus + 1 })),
      consumeComposerFocus: () => set((s) => (s.composerFocus ? { composerFocus: 0 } : s)),
    }),
    {
      name: "tf.dispatch",
      version: 3,
      storage: createJSONStorage<Persisted>(() => safeLocalStorage),
      partialize: (s): Persisted => ({
        threads: slimThreads(s.threads, MAX_STORED_ENTRIES, MAX_STORED_PROMPT),
        lastHost: s.lastHost,
        lastRepo: s.lastRepo,
        bases: s.bases,
        legacyBases: s.legacyBases,
        inPlace: s.inPlace,
        folders: s.folders,
        trusted: s.trusted,
        options: s.options,
        remotes: s.remotes,
        drafts: s.drafts,
      }),
      // v1 → v2: bases remembered back when the default base was the local default branch.
      // v2 → v3: an entry's uploads were `videos` while nothing else was uploaded.
      migrate: (state, version) => {
        const s = (state ?? {}) as Partial<Persisted>;
        if (version < 2) s.legacyBases = Object.fromEntries(Object.keys(s.bases ?? {}).map((k) => [k, true as const]));
        if (version < 3) {
          for (const list of Object.values(s.threads ?? {})) {
            for (const e of list as (DispatchEntry & { videos?: DispatchUpload[] })[]) {
              if (!e.videos) continue;
              e.uploads = e.videos;
              delete e.videos;
            }
          }
        }
        return s as Persisted;
      },
    },
  ),
);

/**
 * Images of entries that leave the threads (dismissed, cleared, cut by the cap, pruned) go too, and
 * so do their uploads that never reached the agent (dropped on the host as well).
 */
useDispatch.subscribe((s, prev) => {
  if (s.threads === prev.threads) return;
  const gone: string[] = [];
  const uploads: string[] = [];
  for (const [k, before] of Object.entries(prev.threads)) {
    const after = s.threads[k];
    if (after === before) continue;
    const kept = new Set(after?.map((e) => e.id));
    for (const e of before) {
      if (kept.has(e.id)) continue;
      if (e.images) gone.push(e.id);
      for (const u of e.uploads ?? []) if (u.upload && !u.path) uploads.push(u.upload);
    }
  }
  deleteEntryImages(gone);
  if (uploads.length) discardUploads(uploads);
});

// ---------------------------------------------------------------- running

/** Entry ids with a request (create, or a retry's check) queued or in flight in this tab. */
const inflight = new Set<string>();
const subscribers = new Set<() => void>();
const queues = new Map<string, { running: number; waiting: (() => void)[] }>();

/** False for a `queued`/`creating` entry whose request was lost to a reload. */
export function isInFlight(id: string): boolean {
  return inflight.has(id);
}

function slot(key: string): Promise<() => void> {
  let q = queues.get(key);
  if (!q) {
    q = { running: 0, waiting: [] };
    queues.set(key, q);
  }
  const queue = q;
  const release = () => {
    queue.running--;
    queue.waiting.shift()?.();
  };
  // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
  return new Promise((resolve) => {
    const start = () => {
      queue.running++;
      resolve(release);
    };
    if (queue.running < MAX_CONCURRENT) start();
    else queue.waiting.push(start);
  });
}

/**
 * omp's `/goal set <objective>` for a task: one line, its whitespace and line breaks folded into single spaces (omp's
 * composer takes one line). Never a task on issues: their quoted text says whose words each line is by its lines,
 * which folding would undo (`dispatchTask` leaves goal mode off for one).
 */
export function goalCommand(task: string): string {
  return `/goal set ${task.split(/\s+/).filter(Boolean).join(" ")}`;
}

/**
 * The text and comments of the issues a task works on, read now (`forge.issue`, hosts ≥ 0.10.0): where each was
 * found (`via`), else, or when that host can't read it now, on the task's own host in its checkout `cwd`. Each
 * answer must be of the repository the issue was found in: another checkout may be a fork's, where `#142` is
 * another issue.
 */
async function readIssues(issues: readonly DispatchIssue[], hostId: string, cwd: string | undefined): Promise<ForgeIssue[]> {
  const read = async (at: { hostId: string; cwd: string }, i: DispatchIssue): Promise<ForgeIssue> => {
    const got = await core.host(at.hostId).call("forge.issue", { cwd: at.cwd, number: i.number });
    if (got.repo.forge !== (i.forge ?? "github") || got.repo.name.toLowerCase() !== i.repo.toLowerCase()) {
      throw apiError("issue_elsewhere", `Can't read ${i.id} of ${i.repo}: that checkout is of ${got.repo.name}`, {
        hint: `Send it from a checkout of ${i.repo}`,
      });
    }
    return got;
  };
  return Promise.all(
    issues.map(async (i) => {
      const own = cwd ? { hostId, cwd } : null;
      const first = i.via ?? own;
      if (!first) throw apiError("invalid_params", `Can't read ${i.id}: the task has no checkout of ${i.repo}`);
      try {
        return await read(first, i);
      } catch (err) {
        if (!own || (first.hostId === own.hostId && first.cwd === own.cwd)) throw err;
        return read(own, i);
      }
    }),
  );
}

/**
 * The agent spec of an entry for `hostId`, the host it goes to: its images read back from storage
 * (an entry whose images are gone fails), a reference line per uploaded file after the task, the
 * text of the issues it works on, and its own decide-for-me policy only when that host has decide
 * for me (Auto: whichever host it got).
 */
async function specOf(e: DispatchEntry, hostId: string): Promise<AgentSpec> {
  const template = useSettings.getState().templates.find((t) => t.id === e.options.templateId);
  const uploads = e.uploads ?? [];
  if (uploads.some((u) => !u.path)) throw apiError("uploads_missing", "The task's files didn't reach the host", { hint: "Retry uploads them again" });
  const typed = withUploadRefs(e.prompt.trim(), uploads.map((u) => ({ name: u.name, size: u.size, path: u.path ?? "", ...(u.kind ? { kind: u.kind } : {}), ...(u.ref ? { ref: u.ref } : {}) })));
  // The issues it works on, read now (a retry reads them again): their text and comments follow the task,
  // and the host keeps them with the agent, so their later comments reach it (PR feedback).
  const read = e.issues?.length ? await readIssues(e.issues, hostId, e.repo) : [];
  const task = read.length ? issuePrompt(typed, read) : typed;
  const images = e.images ? await loadEntryImages(e.id) : null;
  if (e.images && !images) {
    throw apiError("images_missing", "The task's images are no longer stored on this device", { hint: "Dismiss it and send the task again with its images" });
  }
  const framed = template?.prompt.trim() ? (task ? `${template.prompt.trim()}\n\n${task}` : template.prompt.trim()) : task;
  // A task on issues never goes as a goal (`goalCommand`), whatever an entry from before says.
  const goalOn = !!e.options.goal && !e.command && !!framed && !read.length;
  return {
    kind: "omp",
    name: e.name,
    model: e.options.model === DEFAULT ? undefined : e.options.model,
    thinking: e.options.thinking === DEFAULT ? undefined : e.options.thinking,
    plan: e.options.plan && !goalOn,
    // A command runs as typed; a task gets a template's own instructions framing it (as in Fan out).
    // In goal mode the framed task is the goal (one line: omp's `/goal set` takes one), its images follow it.
    ...(e.command ? { command: e.command } : goalOn ? { command: goalCommand(framed) } : { prompt: framed }),
    ...(images ? { images } : {}),
    ...launchOverrides(e.options.roleModels, e.options.fallbackChains, hostTakesRoles(getHostStates()[hostId]?.info)),
    ...specAutoAnswer(e.options.autoAnswer, hostDecides(getHostStates()[hostId]?.info)),
    ...(read.length ? { issues: read.map(agentIssue) } : {}),
  };
}

/**
 * `uploads` once on `hostId`: those not started yet start, failed ones start over (a retry). Their
 * uploads in this page are forgotten then; a file this page no longer has fails the entry.
 */
async function uploadedFiles(hostId: string, uploads: readonly DispatchUpload[]): Promise<DispatchUpload[]> {
  if (uploads.some((u) => !u.path && !(u.upload && getUpload(u.upload)))) {
    throw apiError("uploads_missing", "The task's files are no longer on this device", { hint: "Dismiss it and send the task again with its files" });
  }
  const ids = uploads.flatMap((u) => (!u.path && u.upload ? [u.upload] : []));
  startUploads(ids, hostId);
  retryUploads(ids);
  await whenUploaded(ids);
  const out = uploads.map((u): DispatchUpload => {
    const up = u.upload ? getUpload(u.upload) : undefined;
    const path = u.path ?? up?.path;
    const ref = u.ref ?? up?.ref;
    return path ? { name: u.name, size: up?.size ?? u.size, path, ...(ref ? { ref } : {}), ...(u.kind ? { kind: u.kind } : {}) } : u;
  });
  releaseUploads(ids);
  return out;
}

/**
 * A failure → `failed`, or `unknown` when the host may have carried on regardless. A daemon older
 * than chats refusing one (`chatsUnsupported`) says to update it.
 */
function failurePatch(err: unknown): Partial<DispatchEntry> {
  if (chatsUnsupported(err)) return { phase: "failed", error: { ...CHATS_NEED_UPDATE, kind: "other" } };
  const uncertain = UNCERTAIN_CODES[toApiError(err).code] === true;
  return { phase: uncertain ? "unknown" : "failed", error: { ...describeError(err), kind: classifyHerdrError(err).kind } };
}

function settled(id: string): void {
  inflight.delete(id);
  for (const cb of subscribers) cb();
}

const find = (key: string, id: string) => useDispatch.getState().threads[key]?.find((x) => x.id === id);

/**
 * Sends entry `id` of thread `key` (after its files uploaded). `adopt`: a retry after a start whose
 * answer got lost; herdr refusing an in-place entry's name then means the first start's agent may
 * be coming up under it, so the entry stays unconfirmed (`DispatchError.held`) instead of failing.
 */
async function run(key: string, id: string, adopt = false): Promise<void> {
  const store = useDispatch.getState;
  inflight.add(id);
  let release: (() => void) | undefined;
  try {
    // Uploads first: the agent gets their paths on the host with its first prompt.
    const sending = find(key, id);
    if (sending?.uploads?.some((u) => !u.path)) {
      store().patch(key, id, { phase: "uploading", error: undefined });
      const uploads = await uploadedFiles(entryHost(key, sending), sending.uploads);
      // Dismissed while uploading: its uploads went with it.
      if (!find(key, id)) return;
      store().patch(key, id, { uploads });
    }
    store().patch(key, id, { phase: "queued", error: undefined });
    release = await slot(key);
    const e = find(key, id);
    if (!e) return;
    store().patch(key, id, { phase: "creating" });
    const hostId = entryHost(key, e);
    if (e.chat) {
      // The host makes its folder, opens it in its workspace for chats and keeps its name unique there.
      const started = await core.host(hostId).call("agent.start", { target: CHAT_TARGET, spec: await specOf(e, hostId) });
      store().patch(key, id, { phase: "started", startedAt: Date.now(), agentId: started.agentId, paneId: started.paneId, workspaceId: started.workspaceId });
      return;
    }
    const repo = entryRepo(key, e);
    if (e.inPlace) {
      // A workspace of its own in the folder itself, no worktree; herdr keeps agent names unique.
      const target: StartTarget = { kind: "cwd", cwd: repo, label: e.name };
      try {
        const started = await core.host(hostId).call("agent.start", { target, spec: await specOf(e, hostId) });
        store().patch(key, id, { phase: "started", startedAt: Date.now(), agentId: started.agentId, paneId: started.paneId, workspaceId: started.workspaceId });
      } catch (err) {
        // A retry of a start whose answer got lost: the agent holding the name may be that start's,
        // still coming up, or another's. Unconfirmed until it links (the thread promotes it then).
        if (!adopt || !NAME_TAKEN.test(toApiError(err).message)) throw err;
        store().patch(key, id, { phase: "unknown", error: nameHeld(e.name) });
      }
      return;
    }
    const created = await core.host(hostId).call("worktree.create", {
      cwd: repo,
      branch: e.branch,
      base: e.base,
      label: e.name,
      existing: false,
      trust: !!store().trusted[threadKey(hostId, repo)],
      agent: await specOf(e, hostId),
    });
    store().patch(key, id, {
      phase: "started",
      startedAt: Date.now(),
      workspaceId: created.agent?.workspaceId ?? created.workspaceId,
      agentId: created.agent?.agentId,
      paneId: created.agent?.paneId,
      path: created.path,
    });
  } catch (err) {
    store().patch(key, id, failurePatch(err));
  } finally {
    release?.();
    settled(id);
  }
}

/** Called after every finished send (worktree.create, an in-place or a chat's agent.start; e.g. to refresh the branch list). */
export function onDispatchSettled(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

/**
 * Names a new dispatch on this host must not use: every live entry of every thread that went to
 * the host. herdr agent names are unique per host, so an entry of another repo (or of an Auto
 * thread) that is still being created reserves its name too. `except` = the entry being retried.
 */
function reservedNames(hostId: string, taken: Iterable<string>, except?: string): Set<string> {
  const out = new Set(taken);
  for (const [k, list] of Object.entries(useDispatch.getState().threads)) {
    for (const e of list) if (e.id !== except && e.phase !== "failed" && entryHost(k, e) === hostId) out.add(e.name);
  }
  return out;
}

/** How long a just-started dispatch counts as "on its way" to its host (until its agent shows up as running). */
const PENDING_STARTED_MS = 60_000;

/**
 * Dispatches on their way to each host (Auto's workload): naming, uploading, queued or creating in
 * this tab, or started under a minute ago without a running agent yet (`runningAgentIds`).
 */
export function pendingByHost(threads: Readonly<Record<string, DispatchEntry[]>>, runningAgentIds: ReadonlySet<string>, now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, list] of Object.entries(threads)) {
    for (const e of list) {
      const onWay =
        e.phase === "naming" ||
        ((e.phase === "uploading" || e.phase === "queued" || e.phase === "creating") && inflight.has(e.id)) ||
        (e.phase === "started" && now - (e.startedAt ?? e.createdAt) < PENDING_STARTED_MS && !(e.agentId && runningAgentIds.has(e.agentId)));
      if (!onWay) continue;
      const h = entryHost(k, e);
      out[h] = (out[h] ?? 0) + 1;
    }
  }
  return out;
}

let seq = 0;

/** How long a send waits for omp's tiny model to name it (shown as "Naming…"). */
export const NAMING_TIMEOUT_MS = 10_000;

/**
 * The tiny model's slug for a task sent to `repo` (a repository or a folder; a chat, `CHAT_REPO`, is
 * named outside any folder). The composer prefetches through this same call while the user types,
 * so most sends find the answer in ai.ts's cache.
 */
export function suggestDispatchName(hostId: string, repo: string, prompt: string): Promise<string | null> {
  return suggestBranch(hostId, prompt, { timeoutMs: NAMING_TIMEOUT_MS, ...(isChatRepo(repo) ? {} : { cwd: repo }) });
}

/** What a task without text is named after. */
const IMAGE_TASK = "image task";
const VIDEO_TASK = "video task";
const FILE_TASK = "file task";

/** The text a task is named after: a command's task (`commandTask`), else its prompt, else what it carries (a video first). */
function taskText(e: Pick<DispatchEntry, "prompt" | "uploads" | "command">): string {
  if (e.command) return commandTask(e.command).text;
  if (e.prompt.trim()) return e.prompt;
  if (!e.uploads?.length) return IMAGE_TASK;
  return e.uploads.some((u) => u.kind !== "file") ? VIDEO_TASK : FILE_TASK;
}

/**
 * Its name without AI naming: the slug of the text it is named after; a command without a task: the command's own
 * words (`commandSlug`); a task on one issue: the issue's (`issue-142-login-crash`).
 */
function fallbackSlug(e: Pick<DispatchEntry, "prompt" | "uploads" | "command" | "issues">): string {
  if (e.command) return commandSlug(e.command);
  const [only, ...more] = e.issues ?? [];
  return only && more.length === 0 ? issueSlug(only) : baseSlug(taskText(e));
}

/** A thread's base choice, resolved against the branches of the host a task actually goes to. */
export interface BaseChoice {
  /** The thread's remembered base (absent = the host's default base). */
  stored?: string;
  /** Remembered before 0.5 (`legacyBases`). */
  legacy: boolean;
}

/**
 * Fire one task: append an entry to thread `key` (default: the host + repo thread) and create its
 * worktree + agent on `hostId` in the background, its branch named like the agent (`<slug>`).
 * `taken` = names that are not free (existing branches, live agent names); the host's own
 * dispatches are added here, so rapid sends (to any repo) never collide with each other. With
 * `resolveBase` (Auto, or a send before the view had the host's branch list) the host's branches
 * are fetched first: the name is deduped against them and the base is resolved there
 * (`threadBase`); `base`/`baseLabel` then only stand in until it is. With a namer (default: omp's
 * tiny model when AI naming is on and there is text; `null` = none) the entry first goes through
 * `naming`, holding the prompt's slug as its fallback name meanwhile. `inPlace`: its agent starts
 * in `repo` itself ("In this folder"), no branch, base or worktree: named the same way, then
 * `agent.start` with `repo` as its cwd. `repo` = `CHAT_REPO`: a chat (`chat`), no branch, base or
 * worktree either: `agent.start` with the chat target. Neither takes `resolveBase`. With `command`
 * the agent runs that instead of getting the prompt: named after the command's task (AI naming
 * only for one), and without the Plan option when the command picks the session's mode.
 */
export function dispatchTask(args: {
  key?: string;
  hostId: string;
  repo: string;
  prompt: string;
  images?: readonly DraftImage[];
  /** Files attached in the composer (`@/core/draftUploads` ids): uploaded to `hostId`, then sent as reference lines. */
  uploads?: readonly string[];
  base?: string;
  baseLabel?: string;
  placed?: string;
  options: DispatchOptions;
  taken: Iterable<string>;
  resolveBase?: BaseChoice;
  /** Its agent starts in `repo` itself, no worktree ("In this folder"). */
  inPlace?: boolean;
  /** The message is a command its agent runs; `prompt` is the text as typed. */
  command?: FirstCommand;
  suggest?: BranchSuggester | null;
  /** The issues it works on: their text goes with the first prompt; a task on one is named after it (no AI naming). */
  issues?: readonly DispatchIssue[];
}): DispatchEntry {
  const key = args.key ?? threadKey(args.hostId, args.repo);
  const chat = isChatRepo(args.repo);
  const inPlace = !chat && args.inPlace === true;
  const s = useDispatch.getState();
  const taken = [...args.taken];
  const uploads = (args.uploads ?? []).flatMap((upload): DispatchUpload[] => {
    const u = getUpload(upload);
    return u ? [{ name: u.name, size: u.size, ...(u.kind ? { kind: u.kind } : {}), ...(u.path && u.hostId === args.hostId ? { path: u.path, ...(u.ref ? { ref: u.ref } : {}) } : { upload }) }] : [];
  });
  const issues = args.command ? [] : [...(args.issues ?? [])];
  const named = { prompt: args.prompt, uploads, command: args.command?.line, issues };
  // A command that picks the mode goes without the Plan option. A task on issues starts no goal: omp's `/goal set`
  // takes one line, and their quoted text and comments, folded into it, would lose the lines that say whose words
  // each one is (an outsider's comment could pass for the team's). The composer keeps the user's options.
  const options = args.command?.replacesPlan ? { ...args.options, plan: false } : issues.length && !chat && args.options.goal ? { ...args.options, goal: false } : args.options;
  const name = uniqueSlug(fallbackSlug(named), reservedNames(args.hostId, taken));
  const suggest =
    args.suggest !== undefined
      ? args.suggest
      : issues.length !== 1 && (named.command ? commandTask(named.command).task : !!args.prompt.trim()) && aiNamingEnabled(args.hostId)
        ? (prompt: string) => suggestDispatchName(args.hostId, args.repo, prompt)
        : null;
  const images = args.images ?? [];
  const entry: DispatchEntry = {
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    prompt: args.prompt,
    ...(named.command ? { command: named.command } : {}),
    createdAt: Date.now(),
    branch: chat || inPlace ? "" : name,
    name,
    ...(chat ? { chat: true } : inPlace ? { inPlace: true } : { base: args.base, ...(args.baseLabel ? { baseLabel: args.baseLabel } : {}) }),
    options,
    phase: suggest ? "naming" : "queued",
    hostId: args.hostId,
    ...(chat ? {} : { repo: args.repo }),
    ...(images.length ? { images: images.length } : {}),
    ...(uploads.length ? { uploads } : {}),
    ...(args.placed ? { placed: args.placed } : {}),
    ...(issues.length && !chat ? { issues } : {}),
  };
  void saveEntryImages(entry.id, images);
  // Uploads start now (Auto: on the host just picked), alongside the naming.
  const uploading = uploads.flatMap((u) => (u.upload ? [u.upload] : []));
  if (uploading.length) startUploads(uploading, args.hostId);
  // Already uploaded (the composer started them on this host): nothing left to wait for here.
  releaseUploads((args.uploads ?? []).filter((id) => !uploading.includes(id)));
  s.add(key, entry);
  s.setOptions(args.options);
  const resolveBase = chat || inPlace ? undefined : args.resolveBase;
  void (suggest || resolveBase ? nameThenRun(key, entry.id, taken, suggest, resolveBase) : run(key, entry.id));
  return entry;
}

/** `repo`'s branches on `hostId` (undefined when the host can't say). */
async function branchList(hostId: string, repo: string): Promise<BranchList | undefined> {
  try {
    return await core.host(hostId).call("git.branches", { cwd: repo });
  } catch {
    return undefined;
  }
}

/** `naming` → the AI name (or the fallback) made unique the moment the answer is in → `run`. */
async function nameThenRun(key: string, id: string, taken: readonly string[], suggest: BranchSuggester | null, resolveBase: BaseChoice | undefined): Promise<void> {
  const store = useDispatch.getState;
  const e = find(key, id);
  if (!e) return;
  const phase = e.phase;
  const hostId = entryHost(key, e);
  inflight.add(id);
  const naming = suggest ? nameDispatch(taskText(e), suggest) : Promise.resolve({ slug: fallbackSlug(e), ai: false });
  const [{ slug, ai }, list] = resolveBase ? await Promise.all([naming, branchList(hostId, entryRepo(key, e))]) : [await naming, undefined];
  // Dismissed (or the thread cleared) while naming: nothing reached the host.
  if (find(key, id)?.phase !== phase) {
    settled(id);
    return;
  }
  // Dedupe and claim the name in one synchronous step: identical sends share one AI answer and
  // resume in the same tick, so each must see the name the previous one just took.
  const name = uniqueSlug(slug, reservedNames(hostId, [...taken, ...(list ? branchNamesTaken(list.branches) : [])], id));
  const base = resolveBase ? threadBase(list, resolveBase.stored, resolveBase.legacy) : undefined;
  store().patch(key, id, { name, ...(inWorktree(e) ? { branch: name } : {}), aiNamed: ai, ...(base ? { base: base.param, baseLabel: base.shown } : {}) });
  void run(key, id);
}

/** Waits between attempts to reach the host of an interrupted `naming` entry (backs off to the max). */
const RESUME_RETRY_MS = 5_000;
const RESUME_RETRY_MAX_MS = 60_000;

/**
 * A `naming` entry whose answer was lost to a reload: nothing reached the host yet, so it goes
 * ahead under the prompt's slug once the host answers, deduped against its branches (in place or
 * a chat: the agents in its state), its live agents and the host's other dispatches (as
 * `retryDispatch` does).
 */
async function resumeNaming(key: string, id: string): Promise<void> {
  const store = useDispatch.getState;
  const pending = () => {
    const e = find(key, id);
    return e?.phase === "naming" ? e : undefined;
  };
  inflight.add(id);
  let wait = RESUME_RETRY_MS;
  for (;;) {
    const first = pending();
    if (!first) {
      settled(id);
      return;
    }
    const hostId = entryHost(key, first);
    try {
      const taken = inWorktree(first)
        ? branchNamesTaken((await core.host(hostId).call("git.branches", { cwd: entryRepo(key, first) })).branches)
        : (await core.host(hostId).call("state.get", {})).agents.map((a) => a.name);
      const e = pending();
      if (!e) break;
      const live = getAgentViews()
        .filter((a) => a.hostId === hostId)
        .map((a) => a.name);
      const name = uniqueSlug(fallbackSlug(e), reservedNames(hostId, [...taken, ...live], id));
      store().patch(key, id, { name, ...(inWorktree(e) ? { branch: name } : {}), aiNamed: false });
      void run(key, id);
      return;
    } catch {
      // Host offline or still connecting: try again later.
      // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, RESUME_RETRY_MAX_MS);
    }
  }
  settled(id);
}

/**
 * Resume every `naming` entry a reload interrupted, in every thread (not just the one on screen).
 * Runs once the persisted threads are loaded; safe to call again (entries in flight are skipped).
 */
export function resumeInterruptedNaming(): void {
  for (const [k, list] of Object.entries(useDispatch.getState().threads)) {
    for (const e of list) if (e.phase === "naming" && !inflight.has(e.id)) void resumeNaming(k, e.id);
  }
}

/**
 * Startup: interrupted naming goes ahead; uploads cut short by the reload fail (only the page that
 * picked a file can read it); stored images of entries that are gone are dropped.
 */
function afterHydration(): void {
  resumeInterruptedNaming();
  const { threads, patch } = useDispatch.getState();
  for (const [k, list] of Object.entries(threads)) {
    for (const e of list) {
      if (e.phase !== "uploading" || inflight.has(e.id)) continue;
      patch(k, e.id, { phase: "failed", error: { title: "The app reloaded while the files were uploading", hint: "Dismiss it and send the task again with its files", kind: "other" } });
    }
  }
  const live = new Set(Object.values(useDispatch.getState().threads).flatMap((list) => list.filter((e) => e.images).map((e) => e.id)));
  void sweepEntryImages(live);
}

/**
 * The Quick capture window (`capture.html`) is a second webview on the same localStorage and imports this
 * module for its planning code only; its `inflight` is empty, so every persisted `naming`/`uploading` entry
 * would look interrupted to it while the main window is still working on it. Only the main window resumes.
 */
export const isCaptureWebview = (pathname: string): boolean => /(^|\/)capture(\.html)?\/?$/.test(pathname);

// localStorage is synchronous, so the threads are hydrated by now.
if (typeof location === "undefined" || !isCaptureWebview(location.pathname)) {
  if (useDispatch.persist.hasHydrated()) afterHydration();
  else useDispatch.persist.onFinishHydration(afterHydration);
}

const stripRef = (b: string | undefined) => b?.replace(/^refs\/heads\//, "");

/**
 * Run a failed, interrupted or unconfirmed entry of thread `key` again on its own host,
 * optionally trusting the repository first. The first attempt may have got further than it
 * reported (a timeout while the host kept going), so this checks before creating anything:
 * 1. its agent is in host state → link it (in place: remembering the host's spelling of its folder);
 * 2. its worktree exists (by the branch it recorded, `dispatch/<name>` for entries from before; not
 *    after `branch_exists`, which named someone else's branch) → start the agent there (herdr
 *    refusing the name or a busy pane leaves it unconfirmed: the agent may be coming up);
 * 3. otherwise create it again, under a fresh name if the old branch is left over.
 * A chat and an in-place entry have no worktree to find: unless their agent is there (1), they
 * start again, under their name while no other agent or dispatch holds it, else a fresh one. An
 * in-place entry whose start went unconfirmed always keeps its name: should that start have
 * brought its agent up after all, herdr refuses a second one under it, and the entry stays
 * unconfirmed with the name held (`DispatchError.held`) until that agent links, never a duplicate.
 * `taken` and `host` describe the entry's host.
 */
export async function retryDispatch(args: {
  key: string;
  id: string;
  trust?: boolean;
  taken: Iterable<string>;
  host: { agents: readonly Agent[]; workspaces: readonly Workspace[] };
}): Promise<void> {
  const { key } = args;
  const store = useDispatch.getState;
  const e = find(key, args.id);
  if (!e || inflight.has(e.id)) return;
  const hostId = entryHost(key, e);
  const repo = entryRepo(key, e);
  if (args.trust && inWorktree(e)) store().trust(threadKey(hostId, repo));

  const agent = resolveAgent({ ...e, phase: "started" }, args.host.agents, { repo, workspaces: args.host.workspaces });
  if (agent) {
    // In place: the host's own spelling of the folder, to find the agent again by it.
    const path = e.inPlace && agent.cwd ? { path: agent.cwd } : {};
    store().patch(key, e.id, { phase: "started", error: undefined, startedAt: e.startedAt ?? Date.now(), agentId: agent.id, paneId: agent.paneId, workspaceId: agent.workspaceId, ...path });
    return;
  }

  if (!inWorktree(e)) {
    const reserved = reservedNames(hostId, args.taken, e.id);
    const unconfirmed = e.inPlace === true && e.phase !== "failed";
    const name = unconfirmed || !reserved.has(e.name) ? e.name : uniqueSlug(e.aiNamed ? e.name : fallbackSlug(e), reserved);
    store().patch(key, e.id, { name, error: undefined, agentId: undefined, paneId: undefined, workspaceId: undefined, startedAt: undefined, last: undefined });
    void run(key, e.id, unconfirmed);
    return;
  }

  inflight.add(e.id);
  let recreate = false;
  try {
    store().patch(key, e.id, { phase: "queued", error: undefined });
    const host = core.host(hostId);
    const [worktrees, branches] = await Promise.all([host.call("worktree.list", { cwd: repo }), host.call("git.branches", { cwd: repo })]);
    // A first create that found the branch taken was refused for someone else's branch: no worktree of it is this entry's.
    const wt = e.error?.kind === "branchExists" ? undefined : worktrees.worktrees.find((w) => !w.primary && stripRef(w.branch) === e.branch);
    if (wt) {
      store().patch(key, e.id, { phase: "creating", path: wt.path });
      const target: StartTarget = wt.workspaceId ? { kind: "workspace", workspaceId: wt.workspaceId, split: null } : { kind: "cwd", cwd: wt.path, label: e.name };
      try {
        const started = await host.call("agent.start", { target, spec: await specOf(e, hostId) });
        store().patch(key, e.id, { phase: "started", startedAt: Date.now(), agentId: started.agentId, paneId: started.paneId, workspaceId: started.workspaceId });
      } catch (err) {
        // The first attempt's agent may be coming up under this name or in this worktree: unconfirmed
        // until it links (the thread promotes it then); Check & retry and Dismiss stay.
        const msg = toApiError(err).message;
        if (NAME_TAKEN.test(msg)) store().patch(key, e.id, { phase: "unknown", workspaceId: wt.workspaceId, error: nameHeld(e.name) });
        else if (/already exists|busy/i.test(msg)) store().patch(key, e.id, { ...failurePatch(err), phase: "unknown", workspaceId: wt.workspaceId });
        else throw err;
      }
      return;
    }
    const taken = reservedNames(hostId, args.taken, e.id);
    for (const n of branchNamesTaken(branches.branches)) taken.add(n);
    // An AI name stays the base (a left-over branch makes it `<name>-2`); else the prompt's slug.
    const name = uniqueSlug(e.aiNamed ? e.name : fallbackSlug(e), taken);
    store().patch(key, e.id, { name, branch: name, agentId: undefined, paneId: undefined, workspaceId: undefined, path: undefined, startedAt: undefined, last: undefined });
    recreate = true;
  } catch (err) {
    store().patch(key, e.id, failurePatch(err));
  } finally {
    // run() takes the entry over (and keeps it in flight) when it has to be created again.
    if (recreate) void run(key, e.id);
    else settled(e.id);
  }
}

/**
 * Agents whose omp session was deleted, and deleted chats (`HostInfo.pruned`), vanish from
 * Dispatch: every entry of theirs on that host goes (in per-host and Auto threads alike), matched
 * by agent id or omp session (the id changes when a parked agent resumes), and so do the images
 * sent with them.
 */
export function pruneAgents(hostId: string, agentIds: readonly string[], sessionIds: readonly string[] = []): void {
  const ids = new Set(agentIds);
  const sessions = new Set(sessionIds);
  const gone = (key: string, e: DispatchEntry) =>
    entryHost(key, e) === hostId && ((e.agentId !== undefined && ids.has(e.agentId)) || (e.sessionId !== undefined && sessions.has(e.sessionId)));
  const dropped: string[] = [];
  useDispatch.setState((s) => {
    let threads: Record<string, DispatchEntry[]> | null = null;
    for (const [key, list] of Object.entries(s.threads)) {
      if (!list.some((e) => gone(key, e))) continue;
      threads ??= { ...s.threads };
      threads[key] = list.filter((e) => {
        if (!gone(key, e)) return true;
        dropped.push(e.id);
        return false;
      });
    }
    return threads ? { threads } : s;
  });
  if (dropped.length) deleteEntryImages(dropped);
}
