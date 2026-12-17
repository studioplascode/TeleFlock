import { create } from "zustand";
import { core, toApiError } from "@/core";
import type { ApiError, ForgeRepoRef, HostProfile, HostState, Suggestion, SuggestionSource, SuggestWorkParams, WorkSuggestions } from "@/core/gen";
import { versionBelow } from "@/features/hosts/version";
import { scanRefs } from "@/features/refs/tokens";
import type { DispatchIssue } from "./issues";
import type { SendRequest } from "./send";
import { type DispatchEntry, entryHost, entryRepo, inWorktree } from "./store";
import { APPEAR_GRACE_MS, resolveAgent } from "./thread";

/*
 * Suggest work (architecture §6.39, host side §3.49): Dispatch's ⋯ asks the work host for a few
 * concrete tasks in the thread's repository (`suggest.work`, hosts ≥ 0.10.0). The answer, with the
 * user's edits and ticks, is kept per place for a while, so the panel opens again as it was left.
 * What went out is remembered while it is under way, so it isn't offered again. Nothing is asked
 * for without the user, and nothing is stored on disk.
 */

/** Hosts before this answer `suggest.work` with `unknown_method`. */
export const SUGGEST_MIN_HOSTD = "0.10.0";
/** Branches the scan is told agents work on, at most (`tf_proto::SUGGEST_BUSY_MAX`). */
const BUSY_MAX = 400;
/** Suggestions the scan is told are under way, at most (`tf_proto::SUGGEST_SKIP_MAX`). */
const SKIP_MAX = 100;
/** A place's list, its edits and ticks are kept this long after it was last shown. */
const KEEP_MS = 15 * 60_000;
/** Places kept. */
const PLACES_MAX = 12;
/** Suggestions that went out, remembered at most. */
const SENT_MAX = 200;

/** The host can suggest work: its daemon is known to be 0.10.0 or newer (the demo host always is). */
export function hostSuggests(profile: Pick<HostProfile, "kind"> | undefined, state: Pick<HostState, "info"> | undefined): boolean {
  if (profile?.kind === "demo") return true;
  const v = state?.info.hostdVersion;
  return !!v && !versionBelow(v, SUGGEST_MIN_HOSTD);
}

/**
 * A Dispatch task still on its way to its agent: not failed, and not started yet, or started too
 * recently for its host to show the agent (after that, the agent itself counts).
 */
function onItsWay(e: Pick<DispatchEntry, "phase" | "startedAt">, now: number): boolean {
  return e.phase !== "failed" && (e.phase !== "started" || now - (e.startedAt ?? 0) < APPEAR_GRACE_MS);
}

/**
 * Branches agents work on now, on any host (not done), and those of Dispatch's tasks on their way:
 * their pull requests and the issues they are named after are not suggested again. A task whose agent
 * is done no longer counts, so its red pull request is suggested.
 */
export function busyBranches(states: Readonly<Record<string, Pick<HostState, "agents">>>, threads: Readonly<Record<string, readonly DispatchEntry[]>>, now = Date.now()): string[] {
  const out = new Set<string>();
  for (const st of Object.values(states)) {
    for (const a of st.agents) if (a.branch && a.column !== "done" && !a.archived) out.add(a.branch);
  }
  for (const entries of Object.values(threads)) {
    for (const e of entries) if (inWorktree(e) && e.branch && onItsWay(e, now)) out.add(e.branch);
  }
  return [...out].slice(0, BUSY_MAX);
}

/**
 * The suggestions that went out into thread `thread` and are still under way: their tasks on their
 * way, or their agents at work (not done; a host whose state isn't known yet counts them at work). A
 * scan leaves them out (`skip`), so the next best take their places.
 */
export function underWay(
  thread: string,
  threads: Readonly<Record<string, readonly DispatchEntry[]>>,
  states: Readonly<Record<string, Pick<HostState, "agents" | "workspaces">>>,
  now = Date.now(),
): string[] {
  const entries = threads[thread] ?? [];
  const ids = new Set<string>();
  for (const s of useSuggest.getState().sent) {
    const e = s.thread === thread && !ids.has(s.id) ? entries.find((x) => x.id === s.entry) : undefined;
    if (!e || e.phase === "failed") continue;
    const st = states[entryHost(thread, e)];
    const agent = st && !onItsWay(e, now) ? resolveAgent(e, st.agents, { repo: entryRepo(thread, e), workspaces: st.workspaces }) : undefined;
    if (onItsWay(e, now) || !st || (agent && agent.column !== "done" && !agent.archived)) ids.add(s.id);
  }
  return [...ids].slice(0, SKIP_MAX);
}

/**
 * The host a thread's Suggest work reads on: the one it read on last (`last`), while it can, so the
 * panel opens again as it was left; else the first of `preferred` that can (Auto: the host the next
 * send would go to, then the group's other hosts with the repository).
 */
export function suggestHost(last: string | undefined, preferred: readonly (string | undefined)[], can: (hostId: string) => boolean): string | undefined {
  return [last, ...preferred].find((h): h is string => !!h && can(h));
}

/** Where a scan reads: the work host's checkout, the thread's base (a pick), or its working tree. */
export interface SuggestPlace {
  hostId: string;
  cwd: string;
  base?: string;
  inPlace: boolean;
}

export function placeKey(p: SuggestPlace): string {
  return [p.hostId, p.cwd, p.inPlace ? "@here" : (p.base ?? "")].join("\u0000");
}

export function suggestParams(p: SuggestPlace, busy: readonly string[], refresh: boolean, skip: readonly string[] = []): SuggestWorkParams {
  return {
    cwd: p.cwd,
    ...(p.inPlace ? { inPlace: true } : p.base ? { base: p.base } : {}),
    ...(busy.length ? { busy: [...busy] } : {}),
    ...(skip.length ? { skip: [...skip] } : {}),
    ...(refresh ? { refresh: true } : {}),
  };
}

/** The issue an issue suggestion works on, as Dispatch carries it: its text and comments go with the task. */
export function suggestionIssue(s: Suggestion, repo: ForgeRepoRef | undefined, via: { hostId: string; cwd: string }): DispatchIssue | undefined {
  const src = s.sources.find((x) => x.kind === "issue" && x.number === s.issue);
  if (s.issue === undefined || !repo || !src?.url) return undefined;
  return { id: `#${s.issue}`, number: s.issue, title: s.title, url: src.url, repo: repo.name, ...(repo.forge === "gitlab" ? { forge: repo.forge } : {}), via };
}

/** The task a suggestion sends: the user's edit, else the host's draft. */
export function taskOf(s: Suggestion, edits: Readonly<Record<string, string>>): string {
  const edited = edits[s.id];
  return edited !== undefined && edited.trim() ? edited.trim() : s.prompt;
}

/**
 * One Dispatch send per suggestion, in the list's order: its task (as edited), and for an issue the issue
 * itself, so its text and comments go with the task and the task is named after it.
 */
export function suggestionRequests(
  list: readonly Suggestion[],
  edits: Readonly<Record<string, string>>,
  base: Omit<SendRequest, "prompt" | "images" | "uploads" | "issues">,
  repo: ForgeRepoRef | undefined,
  via: { hostId: string; cwd: string },
): SendRequest[] {
  return list.map((s) => {
    const issue = suggestionIssue(s, repo, via);
    return { ...base, prompt: taskOf(s, edits), images: [], uploads: [], ...(issue ? { issues: [issue] } : {}) };
  });
}

/** A source chip's words for its kind. */
export function sourceTitle(src: SuggestionSource, forge: ForgeRepoRef["forge"] | undefined): string {
  const where = forge === "gitlab" ? "GitLab" : forge === "github" ? "GitHub" : "the forge";
  switch (src.kind) {
    case "file":
      return src.note ? `${src.path}:${src.line} · ${src.note}` : `${src.path}:${src.line}`;
    case "issue":
      return `Issue ${src.label}${src.note ? `: ${src.note}` : ""}`;
    case "pull":
      return `${forge === "gitlab" ? "Merge request" : "Pull request"} ${src.label}${src.note ? `: ${src.note}` : ""}`;
    case "check":
      return `Failed check ${src.label}${src.note ? ` (${src.note})` : ""}${src.url ? `: its log on ${where}` : ""}`;
    case "commit":
      return `Commit ${src.label}${src.note ? `: ${src.note}` : ""}`;
  }
}

/** What the scan looked at, in words, for an answer without suggestions. */
export function lookedWords(r: Pick<WorkSuggestions, "looked" | "repo" | "skipped">): string {
  const { todos, issues, pulls, ci } = r.looked;
  const forgeRead = !!r.repo && !r.skipped.some((s) => s.what === "forge" && s.code !== "partial");
  const pr = r.repo?.forge === "gitlab" ? "merge request" : "pull request";
  const parts = [todos === 0 ? "no TODO comments" : todos === 1 ? "1 TODO comment" : `${todos} TODO comments`];
  if (forgeRead) {
    parts.push(issues === 0 ? "no open issues" : issues === 1 ? "1 open issue" : `${issues} open issues`);
    parts.push(pulls === 0 ? `none of your ${pr}s` : pulls === 1 ? `your one open ${pr}` : `your ${pulls} open ${pr}s`);
  }
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  return `Looked at ${list}${forgeRead && ci ? "; the default branch's checks pass" : ""}.`;
}

/**
 * The lines under the list: each part that wasn't read, or was read only in part (`partial`: a sample of the TODO
 * comments, a forge's answer that left something out), in words; the lack of a remote only beside suggestions.
 */
export function skipWords(r: Pick<WorkSuggestions, "skipped" | "repo">, any: boolean): string[] {
  const pr = r.repo?.forge === "gitlab" ? "merge" : "pull";
  return r.skipped.flatMap((s) => {
    if (s.code === "no_remote") return any ? ["Only TODO comments: the repository has no remote on GitHub or GitLab."] : [];
    if (s.what === "forge" && s.code !== "partial") return [`Issues and ${pr} requests weren't read: ${s.message}.${s.hint ? ` ${s.hint}` : ""}`];
    return [`${s.message}.`];
  });
}

// ───────────────────────────── the panel's memory ─────────────────────────────

export interface SuggestList {
  phase: "loading" | "ready" | "error";
  result?: WorkSuggestions;
  error?: ApiError;
  /** The user's own words for a suggestion's task, by id. */
  edits: Record<string, string>;
  /** Ticked for a batch, in the list's order of ticking. */
  ticked: string[];
  /** When it was last shown. */
  seen: number;
  /** Suggestions of this answer that went out since it was read. */
  gone: number;
  /** Suggestions under way that the ask left out (`skip`). */
  under: number;
}

/** A suggestion that went out: the thread it went to, as which Dispatch entry. */
export interface SentSuggestion {
  id: string;
  thread: string;
  entry: string;
}

interface SuggestStore {
  lists: Record<string, SuggestList>;
  /** Suggestions that went out, the oldest first: left out of their thread's scans while under way (`underWay`). */
  sent: SentSuggestion[];
  /** The host each thread's Suggest work read on last (`suggestHost`). */
  hosts: Record<string, string>;
}

export const useSuggest = create<SuggestStore>()(() => ({ lists: {}, sent: [], hosts: {} }));

let seq = 0;
const asked = new Map<string, number>();

function patch(key: string, f: (l: SuggestList) => Partial<SuggestList>): void {
  useSuggest.setState((s) => {
    const cur = s.lists[key];
    return cur ? { lists: { ...s.lists, [key]: { ...cur, ...f(cur) } } } : s;
  });
}

/** `l` without the suggestions `ids` (they went out): their edits and ticks go with them, and they count as gone. */
function without(l: SuggestList, ids: readonly string[]): Partial<SuggestList> {
  const out = new Set(ids);
  const all = l.result?.suggestions ?? [];
  const left = all.filter((x) => !out.has(x.id));
  if (!l.result || left.length === all.length) return {};
  return {
    result: { ...l.result, suggestions: left },
    edits: Object.fromEntries(Object.entries(l.edits).filter(([id]) => !out.has(id))),
    ticked: l.ticked.filter((id) => !out.has(id)),
    gone: l.gone + all.length - left.length,
  };
}

/**
 * Shows the place's list: the one kept (younger than `KEEP_MS`), else a scan; `refresh` scans again,
 * keeping the edits and ticks of suggestions that are still there. `skip`: the thread's suggestions
 * under way (`underWay`), left out.
 */
export function showSuggestions(place: SuggestPlace, busy: readonly string[], refresh = false, skip: readonly string[] = []): void {
  const key = placeKey(place);
  const now = Date.now();
  const kept = useSuggest.getState().lists[key];
  if (!refresh && kept && kept.phase !== "error" && now - kept.seen < KEEP_MS) {
    patch(key, (l) => ({ seen: now, ...without(l, skip) }));
    return;
  }
  const n = ++seq;
  asked.set(key, n);
  useSuggest.setState((s) => {
    const lists: Record<string, SuggestList> = {
      ...s.lists,
      [key]: {
        phase: "loading",
        ...(kept?.result ? { result: kept.result } : {}),
        edits: kept?.edits ?? {},
        ticked: kept?.ticked ?? [],
        seen: now,
        gone: kept?.gone ?? 0,
        under: kept?.under ?? 0,
      },
    };
    // The oldest places go.
    const keys = Object.keys(lists).sort((a, b) => (lists[b]?.seen ?? 0) - (lists[a]?.seen ?? 0));
    for (const k of keys.slice(PLACES_MAX)) delete lists[k];
    return { lists };
  });
  core
    .host(place.hostId)
    .call("suggest.work", suggestParams(place, busy, refresh, skip))
    .then(
      (result) => {
        if (asked.get(key) !== n) return;
        const ids = new Set(result.suggestions.map((x) => x.id));
        patch(key, (l) => ({
          phase: "ready",
          result,
          error: undefined,
          edits: Object.fromEntries(Object.entries(l.edits).filter(([id]) => ids.has(id))),
          ticked: l.ticked.filter((id) => ids.has(id)),
          gone: 0,
          under: skip.length,
        }));
      },
      (e: unknown) => {
        if (asked.get(key) !== n) return;
        patch(key, () => ({ phase: "error", error: toApiError(e), result: undefined }));
      },
    );
}

/** The list was shown until now: its `KEEP_MS` count from here. */
export function seenSuggestions(key: string): void {
  patch(key, () => ({ seen: Date.now() }));
}

/** The thread's Suggest work read on `hostId`: it reads there again while it can (`suggestHost`). */
export function rememberSuggestHost(thread: string, hostId: string): void {
  useSuggest.setState((s) => (s.hosts[thread] === hostId ? s : { hosts: { ...s.hosts, [thread]: hostId } }));
}

export function editSuggestion(key: string, id: string, text: string | null): void {
  patch(key, (l) => {
    const edits = { ...l.edits };
    if (text === null) delete edits[id];
    else edits[id] = text;
    return { edits };
  });
}

export function tickSuggestion(key: string, id: string, on?: boolean): void {
  patch(key, (l) => {
    const has = l.ticked.includes(id);
    const want = on ?? !has;
    return { ticked: want ? (has ? l.ticked : [...l.ticked, id]) : l.ticked.filter((x) => x !== id) };
  });
}

export function clearTicks(key: string): void {
  patch(key, () => ({ ticked: [] }));
}

/**
 * Suggestions of list `key` sent into thread `thread`, each as Dispatch entry `entry`: gone from the
 * list (their edits and ticks too), and left out of the thread's scans while under way.
 */
export function suggestionsWentOut(key: string, thread: string, went: readonly { id: string; entry: string }[]): void {
  if (!went.length) return;
  patch(key, (l) => without(l, went.map((w) => w.id)));
  useSuggest.setState((s) => ({ sent: [...s.sent, ...went.map((w) => ({ id: w.id, thread, entry: w.entry }))].slice(-SENT_MAX) }));
}

// ───────────────────────────── a suggestion in the composer ─────────────────────────────

/** A suggestion's task put in a composer's draft: it goes out with the draft's next send. */
export interface TakenSuggestion {
  id: string;
  /** Its place's list (`placeKey`) and its thread. */
  listKey: string;
  thread: string;
  task: string;
  /** An issue suggestion's issue: its text and comments go with the task. */
  issue?: DispatchIssue;
}

const taken = new Map<string, TakenSuggestion>();

/** Suggestion `t`'s task is now draft `draftKey`'s text. */
export function takeSuggestion(draftKey: string, t: TakenSuggestion): void {
  taken.set(draftKey, t);
}

/** The draft went back to what it was (Undo): no suggestion is in it. */
export function forgetTaken(draftKey: string): void {
  taken.delete(draftKey);
}

/**
 * Draft `draftKey` going out as `prompt`: the suggestion taken into it, while the text still holds its
 * task's first line or names its issue, and that issue while the text names it outside TeleFlock's quoted
 * blocks, so its text and comments go with the task even before the composer resolved the reference.
 */
export function takenIn(draftKey: string, prompt: string): { suggestion?: TakenSuggestion; issue?: DispatchIssue } {
  const t = taken.get(draftKey);
  if (!t) return {};
  const issue = t.issue && scanRefs(prompt, { bang: t.issue.forge === "gitlab", message: true, skipQuoted: true }).some((r) => r.id === t.issue?.id) ? t.issue : undefined;
  const lead = t.task.split("\n", 1)[0]?.trim();
  return { ...(issue || (lead && prompt.includes(lead)) ? { suggestion: t } : {}), ...(issue ? { issue } : {}) };
}

/** Draft `draftKey` went out as Dispatch entry `entry`, with suggestion `went` in it (`takenIn`). */
export function draftSent(draftKey: string, went: TakenSuggestion | undefined, entry: string): void {
  taken.delete(draftKey);
  if (went) suggestionsWentOut(went.listKey, went.thread, [{ id: went.id, entry }]);
}

export const suggestTesting = {
  reset(): void {
    useSuggest.setState({ lists: {}, sent: [], hosts: {} });
    asked.clear();
    taken.clear();
  },
};
