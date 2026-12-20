import { AnimatePresence, motion } from "motion/react";
import { Eraser, FolderGit2, FolderOpen, FolderSearch, Lightbulb, MessagesSquare, MoreHorizontal, Send, Server, Shuffle, Split } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type DraftImage, drafts, navigate, useHostIds, useHostStates, useHosts, useSettings, useUi } from "@/core";
import { CHAT_REPO, isChatRepo } from "@/core/chats";
import { pickHost, pickReason, rankHosts } from "@/core/workload";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  StatusPill,
  cn,
  spring,
  toast,
  useIsMobile,
} from "@/design";
import { PrefillBanner } from "@/features/capture/PrefillBanner";
import { hostGroups } from "@/features/hosts/kinds";
import { ACTIONS } from "@/features/shell/vocab";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { basename, tildify } from "@/features/workspace/shared/paths";
import { useHostQuery } from "@/features/workspace/shared/useHostQuery";
import { canonicalRemote, findGroupRepo, groupHosts, groupRepos, localRepoIds, remoteKey } from "./auto";
import type { FirstCommand } from "./commands";
import { DispatchComposer, type DispatchComposerHandle } from "./DispatchComposer";
import { DispatchItem, type ThreadContext, ThreadCtx } from "./DispatchItem";
import { DraftsStrip } from "./DraftsStrip";
import { BasePicker, type BrowsePick, type ChatChoice, type GroupChoice, HostPicker, type LaunchChoice, RepoBrowser, type RepoChoice, RepoPicker } from "./RepoBar";
import {
  type DispatchEntry,
  entryHost,
  entryRepo,
  inWorktree,
  isInFlight,
  onDispatchSettled,
  retryDispatch,
  threadKey,
  useDispatch,
} from "./store";
import {
  autoRefusal,
  chatHostsOf,
  chatRefusal,
  dispatchBranches,
  dispatchDraftKey,
  dispatchOptions,
  dispatchTarget,
  dispatchedRepos,
  loadsOf,
  manualOnly,
  planSpread,
  sendTask,
  threadLaunch,
} from "./send";
import { type DispatchIssue, issueOfBranch } from "./issues";
import { useAutoQuotas } from "./quota";
import { SuggestPanel } from "./SuggestPanel";
import {
  busyBranches,
  hostSuggests,
  placeKey,
  rememberSuggestHost,
  showSuggestions,
  type SuggestPlace,
  suggestHost,
  suggestionIssue,
  suggestionRequests,
  suggestionsWentOut,
  underWay,
  useSuggest,
} from "./suggest";
import type { Suggestion } from "@/core/gen";
import { draftSent, forgetTaken, type Taken, takenIn, takeTask, useTaken } from "./taken";
import { TaskListPanel } from "./TaskListPanel";
import { progressWords, type TaskItem, taskItemsSent, useTaskLists } from "./taskList";
import { CHAT_CHOICE, recentFolders, recentRepos, resolveAgent, threadBase } from "./thread";

const EMPTY: DispatchEntry[] = [];
const NO_HOSTS: string[] = [];
/** Entries rendered before "Show earlier". */
const PAGE = 60;
const COUNT_LABEL = { needs: "need you", running: "running", review: "to review" } as const;
/** The header's line under "Dispatch" for a thread "In this folder". */
const IN_PLACE_ABOUT = "Type a task: an agent works on it in this folder, named for you";
/** Why Auto offers no folder that is no repository. */
const AUTO_NO_FOLDERS = "Single hosts only: Auto needs a repository";

/**
 * `#/dispatch`: pick a repo, then every message creates a fresh worktree (on a branch named like
 * its agent) with an omp agent running it, or, "In this folder", starts its agent in the repository
 * or folder itself, no worktree; or pick "No folder · chat" (`CHAT_REPO`), and every message starts
 * a chat (an omp agent in a folder its host makes for it). The thread shows each message with its
 * agent's live reply card. The target is one host, or a host group in Auto mode (each task goes to
 * the host Auto picks by load and the hosts' Auto preferences).
 */
export function DispatchView() {
  const mobile = useIsMobile();
  const hostIds = useHostIds();
  const profiles = useHosts((s) => s.profiles);
  const status = useHosts((s) => s.status);
  const states = useHostStates();
  const threads = useDispatch((s) => s.threads);
  const remotes = useDispatch((s) => s.remotes);
  const folders = useDispatch((s) => s.folders);
  const lastHost = useDispatch((s) => s.lastHost);
  const select = useDispatch((s) => s.select);
  const nameOf = useCallback((id: string) => profiles.find((p) => p.id === id)?.name ?? id, [profiles]);

  // Target: the last host or group used, else the first host.
  const groups = useMemo(() => hostGroups(profiles), [profiles]);
  const { target, group: auto } = dispatchTarget(profiles, hostIds, lastHost);
  const members = useMemo(() => (auto ? groupHosts(profiles, auto).map((p) => p.id) : NO_HOSTS), [auto, profiles]);
  const repo = useDispatch((s) => (target ? (s.lastRepo[target] ?? null) : null));
  const chat = isChatRepo(repo);
  const key = target && repo ? threadKey(target, repo) : null;
  const entries = useDispatch((s) => (key ? (s.threads[key] ?? EMPTY) : EMPTY));
  // How the thread's messages start their agent: a new worktree each, or in the folder itself (a folder that is no repository root always).
  const inPlace = useDispatch((s) => !!key && !chat && threadLaunch(s, key).inPlace);
  const folder = useDispatch((s) => !!key && !chat && threadLaunch(s, key).folder);

  // Clones are matched across hosts by their origin remote, learned from workspaces.
  useEffect(() => {
    const found: Record<string, string> = {};
    for (const [h, st] of Object.entries(states)) {
      for (const ws of st.workspaces) {
        const id = canonicalRemote(ws.repo?.remoteUrl);
        if (ws.repo && id) found[remoteKey(h, ws.repo.root)] = id;
      }
    }
    useDispatch.getState().learnRemotes(found);
  }, [states]);

  // Repos dispatched to, per host (single-host and Auto threads alike; folders that are no repository apart).
  const dispatched = useMemo(() => dispatchedRepos(threads, folders), [threads, folders]);

  // Single host: its recent repos. Auto: the union over the group, one row per repository.
  const hostId = auto ? null : (target ?? null);
  const single = hostId ? states[hostId] : undefined;
  const home = single?.info.home;
  const recents = useMemo(() => (hostId ? recentRepos(single, dispatched[hostId] ?? {}) : []), [hostId, single, dispatched]);
  const pooled = useMemo(
    () => (auto ? groupRepos(members.map((h) => ({ hostId: h, recents: recentRepos(states[h], dispatched[h] ?? {}) })), remotes) : []),
    [auto, members, states, dispatched, remotes],
  );
  // A thread keeps the repo id it was started under (a host-local one until the remote was known).
  const autoRepo = auto && repo && !chat ? findGroupRepo(pooled, repo) : undefined;
  // Auto chats go to the group's hosts that start chats.
  const chatHosts = useMemo(() => (auto ? chatHostsOf(states, members) : NO_HOSTS), [auto, states, members]);
  // The group's hosts that could take the thread's tasks: with the repo (a chat: that start chats).
  const pool = useMemo(() => (chat ? chatHosts : autoRepo ? members.filter((h) => autoRepo.roots[h]) : NO_HOSTS), [chat, chatHosts, autoRepo, members]);
  // The ones Auto picks from: no Manual-only host.
  const candidates = useMemo(() => pool.filter((h) => !manualOnly(profiles, h)), [pool, profiles]);
  const repoChoices = useMemo<RepoChoice[]>(
    () =>
      auto
        ? pooled.map((r) => ({ id: r.id, name: r.name, detail: members.filter((h) => r.roots[h]).map(nameOf).join(" · ") }))
        : recents.map((r) => ({ id: r.root, name: r.name, detail: tildify(r.root, home) })),
    [auto, pooled, members, nameOf, recents, home],
  );
  const folderChoices = useMemo<RepoChoice[]>(
    () => (hostId ? recentFolders(threads, folders, hostId).map((f) => ({ id: f.root, name: basename(f.root), detail: tildify(f.root, home) })) : []),
    [hostId, threads, folders, home],
  );

  // Composer options: last used, else the Settings defaults.
  const { templates, defaultModel, defaultThinking, defaultPlan } = useSettings();
  const stored = useDispatch((s) => s.options);
  const options = useMemo(
    () => dispatchOptions(stored, { templates, defaultModel, defaultThinking, defaultPlan }),
    [stored, templates, defaultModel, defaultThinking, defaultPlan],
  );

  // Workload: each group's hosts for the picker; the repo's hosts for Auto sends (`preview` = the
  // host the next send would go to; its branches and naming stand in for the group's). The chosen
  // model's quota window on each of the repo's hosts counts too (`quota.ts`), and each host's Auto
  // preference.
  const quotas = useAutoQuotas(candidates, options.model);
  const groupChoices = useMemo<GroupChoice[]>(
    () => groups.map((g) => ({ group: g, loads: rankHosts(loadsOf(groupHosts(profiles, g).map((p) => p.id), { profiles, states, status, quotas }, threads)) })),
    [groups, profiles, states, status, threads, quotas],
  );
  const ranked = useMemo(() => rankHosts(loadsOf(candidates, { profiles, states, status, quotas }, threads)), [candidates, profiles, states, status, threads, quotas]);
  const preview = pickHost(ranked);
  // Why the next send goes where it goes ("preferred, about as busy as studio-pc"); before a repo is picked, among the group's hosts.
  const next = useMemo(() => {
    if (!auto) return null;
    const pool = repo ? ranked : (groupChoices.find((g) => g.group === auto)?.loads ?? []).filter((l) => l.preference !== "manualOnly");
    const pick = pickHost(pool);
    return pick ? { hostId: pick.hostId, why: pickReason(pick, pool, nameOf) } : null;
  }, [auto, repo, ranked, groupChoices, nameOf]);
  const workHost = hostId ?? preview?.hostId ?? candidates[0];
  const workRepo = chat ? undefined : hostId ? repo : workHost ? autoRepo?.roots[workHost] : undefined;

  // Base branch (new worktrees only): remembered per thread, else the host's default base
  // (`origin/<default>`). Auto resolves it again on the host each send goes to (as does a send
  // before the list is in). The base menu leaves out Dispatch's own worktrees' branches.
  const branches = useHostQuery(workHost, "git.branches", workRepo && !inPlace ? { cwd: workRepo } : null);
  const reloadBranches = branches.reload;
  useEffect(() => onDispatchSettled(reloadBranches), [reloadBranches]);
  const storedBase = useDispatch((s) => (key ? s.bases[key] : undefined));
  const legacyBase = useDispatch((s) => (key ? s.legacyBases[key] === true : false));
  const base = threadBase(branches.data, storedBase, legacyBase);
  const ownBranches = useMemo(() => (workHost && workRepo && !inPlace ? dispatchBranches(threads, workHost, workRepo) : new Set<string>()), [threads, workHost, workRepo, inPlace]);

  const statesRef = useRef(states);
  statesRef.current = states;

  // Link entries to their agents on each entry's own host, only ever inside the entry's own
  // worktree or folder (the id can arrive after `worktree.create` returns; reloads and timeouts lose it).
  const { resolved, counts } = useMemo(() => {
    const ids: Record<string, string> = {};
    const c = { running: 0, needs: 0, review: 0 };
    if (!key) return { resolved: ids, counts: c };
    for (const e of entries) {
      const st = states[entryHost(key, e)];
      if (!st) continue;
      const a = resolveAgent(e, st.agents, { repo: entryRepo(key, e), workspaces: st.workspaces });
      if (!a) continue;
      ids[e.id] = a.id;
      if (a.column === "running" || a.column === "needs" || (a.column === "review" && a.turns > 0)) c[a.column]++;
    }
    return { resolved: ids, counts: c };
  }, [entries, states, key]);
  useEffect(() => {
    if (!key) return;
    const { patch } = useDispatch.getState();
    for (const e of entries) {
      const a = resolved[e.id] ? states[entryHost(key, e)]?.agents.find((x) => x.id === resolved[e.id]) : undefined;
      if (!a || e.phase === "failed" || isInFlight(e.id)) continue;
      // Interrupted by a reload, or unconfirmed after a timeout (or a held name): the agent turned up after all.
      const recovered = e.phase === "queued" || e.phase === "creating" || e.phase === "unknown";
      // In place: the host's own spelling of the folder (a symlink, a typed path), to find the agent again by it.
      const path = e.inPlace && a.cwd ? a.cwd : e.path;
      if (e.agentId === a.id && e.paneId === a.paneId && e.workspaceId === a.workspaceId && e.path === path && !recovered) continue;
      patch(key, e.id, {
        agentId: a.id,
        paneId: a.paneId,
        workspaceId: a.workspaceId,
        ...(path !== e.path ? { path } : {}),
        ...(recovered ? { phase: "started" as const, error: undefined, startedAt: e.startedAt ?? Date.now() } : {}),
      });
    }
  }, [key, entries, states, resolved]);

  const repoName = chat ? CHAT_CHOICE : repo ? ((auto ? autoRepo?.name : recents.find((r) => r.root === repo)?.name) ?? basename(repo)) : null;

  const composer = useRef<DispatchComposerHandle>(null);
  /** One task into the thread: its entry, or null when it is refused (a toast says why). */
  const dispatchOne = (prompt: string, images: readonly DraftImage[], uploads: readonly string[], command?: FirstCommand, issues?: DispatchIssue[]) => {
    if (!target || !repo || !key) return null;
    // The view's branch list is the single host's (Auto's is the preview host's, the stand-in base).
    const sent = sendTask(
      { profiles, status, states, dispatch: useDispatch.getState(), quotas },
      { target, repo, prompt, images, uploads, command, options, branches: auto ? undefined : branches.data, baseHint: base, ...(issues?.length ? { issues } : {}) },
    );
    if (!sent.ok) {
      toast({ title: sent.title, description: sent.description, status: "error" });
      return null;
    }
    // Suggest work's panel goes away on a send (the task list stays: it is worked through item by item).
    setSuggesting(null);
    return sent.entry;
  };
  // The composer's send. A suggestion's task or a task list's item put in its draft goes out with it (`taken.ts`): the
  // suggestion no longer offered while under way, the item sent; an issue's with the issue while the text names it, its
  // text and comments too before the composer resolved `#146` (or when it can't; a command carries no issue).
  const send = (prompt: string, images: readonly DraftImage[], uploads: readonly string[], command?: FirstCommand, issues?: DispatchIssue[]): boolean => {
    const { taken, issue } = takenIn(draft, prompt);
    const carried = issue && !command && !issues?.some((i) => i.number === issue.number) ? [...(issues ?? []), issue] : issues;
    const entry = dispatchOne(prompt, images, uploads, command, carried);
    if (entry) draftSent(draft, taken, entry.id);
    return !!entry;
  };

  // Issues checked in the `#` picker: one task each, after a confirm step that says where each goes (Auto spreads them).
  const startIssues = async (issues: DispatchIssue[], note: string) => {
    if (!target || !repo || !key) return;
    const reqs = issues.map((i) => ({ target, repo, prompt: note ? `${i.id} ${note}` : i.id, images: [], uploads: [], options, issues: [i], branches: auto ? undefined : branches.data, baseHint: base }));
    const world = () => ({ profiles, status, states, dispatch: useDispatch.getState(), quotas });
    const plans = planSpread(world(), reqs);
    const hosts = new Map<string, number>();
    for (const p of plans) if (p.ok) hosts.set(p.hostId, (hosts.get(p.hostId) ?? 0) + 1);
    // An agent already on a branch named after the issue (on any host).
    const working = (n: number) => Object.values(states).some((st) => st.agents.some((a) => issueOfBranch(a.branch) === n));
    const ok = await confirmAction({
      title: issues.length === 1 ? `Start an agent on ${issues[0]?.id}?` : `Start ${issues.length} agents, one per issue?`,
      body: (
        <div className="flex flex-col gap-2 text-sm">
          <ul className="flex flex-col gap-1">
            {issues.map((i, n) => {
              const p = plans[n];
              return (
                <li key={i.id} className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0 font-mono text-xs font-bold text-accent-hi">{i.id}</span>
                  <span className="min-w-0 flex-1 truncate">{i.title}</span>
                  <span className={cn("shrink-0 text-xs font-semibold", p?.ok ? "text-mute" : "text-error")}>{p?.ok ? `→ ${nameOf(p.hostId)}` : p?.title}</span>
                  {working(i.number) && <span className="shrink-0 text-xs font-semibold text-warn">an agent works on it</span>}
                </li>
              );
            })}
          </ul>
          {auto && hosts.size > 0 && (
            <p className="text-xs text-mute">
              Auto · {auto}: {[...hosts].map(([h, n]) => `${n} on ${nameOf(h)}`).join(" · ")}
            </p>
          )}
          <p className="text-xs text-mute">
            {issues.length === 1 ? "It gets its own" : "Each gets its own"} {inPlace ? "agent in the folder" : "worktree and agent"}, named after its issue; its text, comments and image links are read when it starts.
            {note ? ` ${issues.length === 1 ? "The task" : "Every task"} also says: “${note}”.` : ""}
          </p>
        </div>
      ),
      confirmLabel: issues.length === 1 ? "Start" : `Start ${issues.length}`,
    });
    if (!ok) return;
    let started = 0;
    for (const req of reqs) {
      const sent = sendTask(world(), req);
      if (sent.ok) started++;
      else toast({ title: sent.title, description: sent.description, status: "error" });
    }
    // The note went with them.
    if (started && note && drafts.get(dispatchDraftKey(target, repo)).trim() === note) drafts.set(dispatchDraftKey(target, repo), "");
  };

  const retry = useCallback(
    (id: string, trust: boolean) => {
      if (!key) return;
      const e = useDispatch.getState().threads[key]?.find((x) => x.id === id);
      if (!e) return;
      const st = statesRef.current[entryHost(key, e)];
      const host = { agents: st?.agents ?? [], workspaces: st?.workspaces ?? [] };
      void retryDispatch({ key, id, trust, taken: host.agents.map((a) => a.name), host });
    },
    [key],
  );
  const dismiss = useCallback((id: string) => key && useDispatch.getState().remove(key, [id]), [key]);
  const homes = useMemo(() => Object.fromEntries(Object.entries(states).map(([h, st]) => [h, st.info.home])), [states]);
  const online = useMemo(() => Object.fromEntries(Object.entries(status).map(([h, s]) => [h, s.phase === "online"])), [status]);
  const ctx = useMemo<ThreadContext | null>(
    () => (key && target ? { threadKey: key, auto: !!auto, homes, online, hostName: nameOf, mobile, retry, dismiss } : null),
    [key, target, auto, homes, online, nameOf, mobile, retry, dismiss],
  );

  // After a repo pick the task box gets focus (not the chip or button that picked it, where a
  // typed `n` would open the New worktree wizard).
  const focusComposer = useCallback(() => composer.current?.focus(), []);
  const focusAfterPick = useRef(false);
  const pickRepo = (id: string) => {
    if (!target) return;
    focusAfterPick.current = true;
    // Auto: back to the thread started under the repo's host-local id, if that's where it is.
    const picked = auto ? pooled.find((r) => r.id === id) : undefined;
    const ids = picked ? [id, ...localRepoIds(picked)] : [id];
    select(target, ids.find((x) => x === repo || (threads[threadKey(target, x)]?.length ?? 0) > 0) ?? id);
  };
  // Browse…: the repository or folder, and how its messages run (a folder that is no repository root: in place).
  const browsed = (p: BrowsePick) => {
    if (!target) return;
    focusAfterPick.current = true;
    select(target, p.path, { inPlace: p.inPlace, folder: p.folder });
  };
  useEffect(() => {
    if (!repo || !focusAfterPick.current) return;
    focusAfterPick.current = false;
    requestAnimationFrame(focusComposer);
  }, [repo, focusComposer]);
  // "New chat" (`openChat`) asks for the task box from outside the view.
  const focusRequest = useDispatch((s) => s.composerFocus);
  useEffect(() => {
    if (!focusRequest) return;
    useDispatch.getState().consumeComposerFocus();
    requestAnimationFrame(focusComposer);
  }, [focusRequest, focusComposer]);
  const refocusAfterPick = useCallback(() => {
    focusAfterPick.current = false;
    focusComposer();
  }, [focusComposer]);
  const [browsing, setBrowsing] = useState(false);

  // Suggest work (`suggest.ts`): a host scans the thread's repository when asked (its base, or the folder itself in
  // place); the panel sits above the composer until a send or its close, and only for the thread it was opened in.
  // Its place is fixed when it opens: the host the thread read on last while it can, else (Auto) the host the next
  // send would go to when it can, else another online one with the repository; only the user's base or launch mode
  // changes it while it shows.
  const roots = useMemo<Record<string, string>>(() => (!repo || chat || folder ? {} : hostId ? { [hostId]: repo } : (autoRepo?.roots ?? {})), [repo, chat, folder, hostId, autoRepo]);
  const lastSuggestHost = useSuggest((s) => (key ? s.hosts[key] : undefined));
  const suggestOn = suggestHost(lastSuggestHost, hostId ? [hostId] : [preview?.hostId, ...candidates, ...pool], (h) => !!roots[h] && !!online[h] && hostSuggests(profiles.find((p) => p.id === h), states[h]));
  // The base the user picked (untouched: each host's own default base).
  const suggestBase = inPlace || base.untouched ? undefined : base.param;
  const [suggesting, setSuggesting] = useState<{ thread: string; place: SuggestPlace } | null>(null);
  const suggestAt = suggesting && suggesting.thread === key ? suggesting.place : null;
  const listKey = suggestAt ? placeKey(suggestAt) : null;
  // The thread's task list (`taskList.ts`) shows in the same place, one of the two at a time.
  const [listing, setListing] = useState<string | null>(null);
  const tasksOpen = !!key && listing === key;
  useEffect(() => {
    setSuggesting(null);
    setListing(null);
  }, [key]);
  // The user picked another base or launch mode while it shows: the same host's list for them (a branch list loading
  // never moves it).
  const followChoice = useEffectEvent(() =>
    setSuggesting((cur) =>
      cur && (cur.place.inPlace !== inPlace || cur.place.base !== suggestBase)
        ? { ...cur, place: { hostId: cur.place.hostId, cwd: cur.place.cwd, inPlace, ...(suggestBase ? { base: suggestBase } : {}) } }
        : cur,
    ),
  );
  useEffect(() => followChoice(), [inPlace, storedBase]);
  // Each place it shows: its kept list, else a scan, told the work agents do now and the suggestions under way.
  useEffect(() => {
    if (!suggestAt || !key) return;
    const { threads: all } = useDispatch.getState();
    showSuggestions(suggestAt, busyBranches(statesRef.current, all), false, underWay(key, all, statesRef.current));
  }, [suggestAt, key]);
  const suggestBlocked = suggestOn
    ? null
    : hostId
      ? online[hostId]
        ? `Update ${nameOf(hostId)} to TeleFlock 0.10 first`
        : `${nameOf(hostId)} is offline`
      : pool.some((h) => online[h])
        ? `Update a host of ${auto} with ${repoName} to TeleFlock 0.10 first`
        : `No host of ${auto} with ${repoName} is online`;
  // The composer's ⋯ and an empty thread both open it.
  const openSuggest =
    repo && !chat && !folder && repoName && key
      ? () => {
          if (!suggestOn) return;
          rememberSuggestHost(key, suggestOn);
          setListing(null);
          setSuggesting({ thread: key, place: { hostId: suggestOn, cwd: roots[suggestOn] ?? repo, inPlace, ...(suggestBase ? { base: suggestBase } : {}) } });
        }
      : null;
  const closeSuggest = () => {
    setSuggesting(null);
    requestAnimationFrame(focusComposer);
  };
  // A list's task into the composer (`t`: a suggestion's or a task list's item), what it took before forgotten; the
  // draft and what it held come back with Undo (or Ctrl+Z). It goes out with the draft's next send (`send`).
  const fillDraft = (t: Taken, replaced: string) => {
    const before = drafts.get(draft);
    const held = useTaken.getState().drafts[draft];
    drafts.set(draft, t.task);
    takeTask(draft, t);
    if (!before.trim() || before.trim() === t.task.trim()) return;
    toast({
      title: replaced,
      action: {
        label: "Undo",
        onClick: () => {
          drafts.set(draft, before);
          if (held) takeTask(draft, held);
          else forgetTaken(draft);
        },
      },
    });
  };
  // A suggestion's task: an issue's goes with the issue.
  const putSuggestion = (s: Suggestion, task: string) => {
    if (!suggestAt || !listKey || !key) return;
    const issue = suggestionIssue(s, useSuggest.getState().lists[listKey]?.result?.repo, { hostId: suggestAt.hostId, cwd: suggestAt.cwd });
    fillDraft({ kind: "suggestion", id: s.id, listKey, thread: key, task, ...(issue ? { issue } : {}) }, "The suggestion replaced your draft");
    closeSuggest();
  };
  const suggestRequests = (list: readonly Suggestion[]) => {
    if (!target || !repo || !suggestAt || !listKey) return [];
    const kept = useSuggest.getState().lists[listKey];
    return suggestionRequests(list, kept?.edits ?? {}, { target, repo, options, branches: auto ? undefined : branches.data, baseHint: base }, kept?.result?.repo, { hostId: suggestAt.hostId, cwd: suggestAt.cwd });
  };
  // Where ticked suggestions would go, as the sends will spread them (Auto: over the group's hosts).
  const suggestSpread = (list: Suggestion[]): { ok: boolean; text: string } => {
    const plans = planSpread({ profiles, status, states, dispatch: useDispatch.getState(), quotas }, suggestRequests(list));
    const refused = plans.find((p) => !p.ok);
    if (refused && !refused.ok) return { ok: false, text: refused.title };
    const hosts = new Map<string, number>();
    for (const p of plans) if (p.ok) hosts.set(p.hostId, (hosts.get(p.hostId) ?? 0) + 1);
    // A task on an issue starts no goal (`dispatchTask`): said where it would.
    const goalOff = options.goal && list.some((s) => s.issue !== undefined) ? " · a task on an issue starts without Goal mode" : "";
    if (auto) return { ok: true, text: `Auto · ${auto}: ${[...hosts].map(([h, n]) => `${n} on ${nameOf(h)}`).join(" · ")}${goalOff}` };
    const one = list.length === 1;
    const where = inPlace ? `${one ? "An agent" : "Agents"} in ${repoName} itself on ${nameOf(hostId ?? "")}` : `${one ? "Its own worktree" : "Each in its own worktree"} on ${nameOf(hostId ?? "")}`;
    return { ok: true, text: `${where}${goalOff}` };
  };
  // Each ticked suggestion is a Dispatch task of its own, sent one after another (Auto spreads them as it goes). All
  // sent, the panel closes; a refusal keeps it open, those left still ticked.
  const sendSuggestions = (list: Suggestion[]) => {
    if (!listKey || !key) return;
    const went: { id: string; entry: string }[] = [];
    let refused: { title: string; description?: string } | null = null;
    for (const s of list) {
      const req = suggestRequests([s])[0];
      if (!req) continue;
      const r = sendTask({ profiles, status, states, dispatch: useDispatch.getState(), quotas }, req);
      if (r.ok) went.push({ id: s.id, entry: r.entry.id });
      else refused ??= r;
    }
    if (refused) toast({ title: refused.title, description: refused.description, status: "error" });
    suggestionsWentOut(listKey, key, went);
    if (went.length && !refused) setSuggesting(null);
  };

  // The task list: the composer's ⋯ opens it (Suggest work's panel goes), ✕ or Esc closes it; sends leave it open.
  const taskItems = useTaskLists((s) => (key ? s.lists[key]?.items : undefined));
  const openTasks = () => {
    setSuggesting(null);
    setListing(key);
  };
  const closeTasks = () => {
    setListing(null);
    requestAnimationFrame(focusComposer);
  };
  // An item into the task box, which takes the focus; the list stays open and shows it there.
  const putItem = (item: TaskItem) => {
    if (!key) return;
    fillDraft({ kind: "item", id: item.id, thread: key, task: item.text }, "The task replaced your draft");
    requestAnimationFrame(focusComposer);
  };
  // An item as it is, a task of its own; a refusal toasts and keeps it. The task box gives the item up when it holds it
  // unchanged, so it doesn't go out twice.
  const sendItem = (item: TaskItem): boolean => {
    if (!key) return false;
    const entry = dispatchOne(item.text, [], []);
    if (!entry) return false;
    taskItemsSent(key, [{ id: item.id, entry: entry.id }]);
    const held = useTaken.getState().drafts[draft];
    if (held?.kind === "item" && held.id === item.id && drafts.get(draft).trim() === item.text.trim()) {
      drafts.set(draft, "");
      forgetTaken(draft);
    }
    return true;
  };

  // Why the target can't start a chat (an older daemon, not known yet): the chip's choice says so.
  const chatBlock = target ? chatRefusal({ profiles, status, states }, target) : null;
  const chatChoice: ChatChoice = chatBlock ? { unavailable: chatBlock.title, hint: chatBlock.description } : {};
  // Why Auto can't send now; when that is about Manual-only hosts, what to do goes where the hint goes.
  const refusal = auto && repo ? autoRefusal({ profiles, status, states, dispatch: useDispatch.getState() }, auto, repo) : null;
  const manualHint = refusal?.manual ? (refusal.description ?? null) : null;
  const disabledReason = !target
    ? "Add a host first"
    : !repo
      ? "Pick a repository first"
      : auto
        ? (refusal?.title ?? null)
        : hostId && !online[hostId]
          ? `${nameOf(hostId)} is offline`
          : chat
            ? (chatBlock?.title ?? null)
            : null;

  // Where the thread's messages run: the repo chip offers both for a repository, in place only for a folder that is none.
  const place = repo && !chat && !auto ? tildify(repo, home) : null;
  const launch: LaunchChoice | undefined =
    key && !chat
      ? { inPlace, folder, where: place ? `Agents work in ${place} itself` : "Agents work in each host's own checkout", onChange: (on) => useDispatch.getState().setInPlace(key, on) }
      : undefined;

  const pickers = target && (
    <>
      {(hostIds.length > 1 || groups.length > 0) && (
        <HostPicker
          target={target}
          hostIds={hostIds}
          groups={groupChoices}
          next={next ? `${nameOf(next.hostId)}: ${next.why}` : undefined}
          onChange={(t) => select(t)}
          className={mobile ? "max-w-[30%]" : undefined}
        />
      )}
      <RepoPicker
        browseHostId={hostId}
        repo={autoRepo?.id ?? repo}
        repos={repoChoices}
        folders={folderChoices}
        chat={chatChoice}
        launch={launch}
        folderRefusal={auto ? AUTO_NO_FOLDERS : undefined}
        emptyHint={auto ? `No repositories on ${auto}'s hosts yet. Pick a single host to browse for one; once it has a worktree or dispatch there, Auto offers it.` : undefined}
        onChange={pickRepo}
        onBrowse={browsed}
        onFocusAfterPick={refocusAfterPick}
        className={mobile ? "min-w-0 flex-1" : "max-w-[min(440px,50%)]"}
      />
      {repo && !chat && !inPlace && (
        <BasePicker
          value={base.shown}
          branches={branches.data}
          own={ownBranches}
          onChange={(b) => key && useDispatch.getState().setBase(key, b)}
          className={mobile ? "max-w-[32%]" : undefined}
        />
      )}
    </>
  );

  const menu = key && entries.length > 0 && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="Thread actions" size="sm">
          <MoreHorizontal />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          icon={<Eraser />}
          disabled={!entries.some((e) => e.phase === "failed")}
          onSelect={() => useDispatch.getState().remove(key, entries.filter((e) => e.phase === "failed").map((e) => e.id))}
        >
          Remove failed
        </DropdownMenuItem>
        <DropdownMenuItem
          icon={<Eraser />}
          danger
          onSelect={async () => {
            const ok = await confirmAction({
              title: chat ? "Clear this chat thread?" : `Clear the ${repoName} thread?`,
              body: chat
                ? "Only the messages here are removed. The chats keep running; find them on the board."
                : entries.some(inWorktree)
                  ? "Only the messages here are removed. Agents and worktrees keep running; find them on the board."
                  : "Only the messages here are removed. The agents keep running; find them on the board.",
              confirmLabel: "Clear thread",
              danger: true,
            });
            if (ok) useDispatch.getState().clear(key);
          }}
        >
          Clear thread…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // The thread before its first message: what each message will do, and (a repository) a way to find work in it.
  const suggestAction = openSuggest ? (
    <div className="flex flex-col items-center gap-1">
      <Button size="sm" icon={<Lightbulb />} onClick={openSuggest} disabled={!!suggestBlocked}>
        Suggest work
      </Button>
      <span className="text-[11px] font-semibold text-mute-2">{suggestBlocked ?? `TODOs, issues and failing checks in ${repoName}`}</span>
    </div>
  ) : undefined;
  const threadEmpty = chat
    ? {
        icon: <MessagesSquare />,
        title: "No chats here yet",
        description: `Each message starts a chat${auto ? ` on a host of ${auto} that starts chats` : hostId ? ` on ${nameOf(hostId)}` : ""}: an omp agent in a new folder of its own, no repository.${auto ? " Auto picks the host by load and your Auto preferences." : ""} Ask it anything; it has omp's tools.`,
      }
    : inPlace
      ? {
          icon: <FolderOpen />,
          title: `Nothing dispatched to ${repoName ?? ""} yet`,
          description: `Each message starts an omp agent right in ${place ?? `each host's checkout of ${repoName}`}, no worktree or branch${folder ? "" : ": agents sent here share its files and see each other's changes"}.${auto ? " Auto sends each one to a host with the repository, picked by load and your Auto preferences." : ""}`,
          action: suggestAction,
        }
      : {
          icon: auto ? <Shuffle /> : <Send />,
          title: `Nothing dispatched to ${repoName ?? ""} yet`,
          description: `Each message gets its own worktree on a new branch from ${base.shown}, named after the task, with an omp agent working on it.${auto ? " Auto sends each one to a host with the repository, picked by load and your Auto preferences." : ""} To have agents work in the checkout itself, pick “In this folder” in the repository menu.`,
          action: suggestAction,
        };

  const thread = !target ? (
    <EmptyState
      className="flex-1"
      icon={<Server />}
      title="No host yet"
      description="Dispatch creates worktrees and agents on one of your hosts."
      action={<Button onClick={() => navigate({ name: "hosts" })}>Add a host</Button>}
    />
  ) : !repo || !ctx ? (
    <EmptyState
      className="flex-1"
      icon={auto ? <Shuffle /> : <Send />}
      title={auto ? `Fire tasks at ${auto}` : "Fire tasks at a repository"}
      description={`${
        auto
          ? `Pick a repository. Each message goes to an online host of ${auto} that has it, picked by load and your Auto preferences, in a fresh worktree with its own omp agent.`
          : "Pick a repository. Every message you send here gets a fresh worktree with its own omp agent — send as many as you like, they run side by side. Browse… also takes any folder, for agents that work right in it."
      }${chatBlock ? "" : ` No repository needed? “${CHAT_CHOICE}” starts each message as an agent in a new folder of its own.`}`}
      action={
        <div className="flex max-w-md flex-wrap justify-center gap-2">
          {repoChoices.slice(0, 4).map((r) => (
            <Button key={r.id} size="sm" icon={<FolderGit2 />} onClick={() => pickRepo(r.id)}>
              {r.name}
            </Button>
          ))}
          {hostId && (
            <>
              <Button size="sm" variant={repoChoices.length > 0 ? "ghost" : "primary"} icon={<FolderSearch />} onClick={() => setBrowsing(true)}>
                {repoChoices.length > 0 ? "Browse…" : "Browse for a repository…"}
              </Button>
              <RepoBrowser hostId={hostId} repo={repo} inPlace={inPlace} folder={folder} open={browsing} onOpenChange={setBrowsing} onPick={browsed} onFocusAfterPick={refocusAfterPick} />
            </>
          )}
          {!chatBlock && (
            <Button size="sm" icon={<MessagesSquare />} onClick={() => pickRepo(CHAT_REPO)}>
              {CHAT_CHOICE}
            </Button>
          )}
        </div>
      }
    />
  ) : (
    <Thread key={key} entries={entries} resolved={resolved} ctx={ctx} empty={{ ...threadEmpty, hidden: !!suggestAt || tasksOpen }} mobile={mobile} />
  );

  // Fan out (beside Send; on phones under the composer, so the footer keeps its model pill readable): a repository
  // thread's task, handed to the Fan out dialog on the work host (a chat or a folder has no repository to branch).
  // The draft it took is cleared once the variants launch.
  const draft = dispatchDraftKey(target ?? "", repo ?? "");
  const fanOut =
    workHost && repo && !chat && !folder
      ? () => {
          const prompt = composer.current?.text().trim() || undefined;
          useUi.getState().openDialog({ kind: "fanOut", hostId: workHost, cwd: workRepo ?? undefined, prompt, ...(prompt ? { handoff: { draftKey: draft, text: drafts.get(draft) } } : {}) });
        }
      : undefined;
  const composerEl = (
    <DispatchComposer
      ref={composer}
      hostId={workHost}
      repo={chat ? CHAT_REPO : workRepo}
      folder={folder}
      draftKey={draft}
      uploadHost={hostId}
      options={options}
      onOptionsChange={useDispatch.getState().setOptions}
      onSend={send}
      onIssues={chat || folder ? undefined : (issues, note) => void startIssues(issues, note)}
      disabledReason={disabledReason}
      onFanOut={mobile ? undefined : fanOut}
      suggest={openSuggest ? { open: openSuggest, about: `TODOs, issues and failing checks in ${repoName}`, blocked: suggestBlocked } : undefined}
      tasks={key ? { open: openTasks, about: taskItems ? progressWords(taskItems) : "Paste a list, send it item by item" } : undefined}
      overlay={
        suggestAt && listKey && key ? (
          <SuggestPanel
            key="suggest"
            listKey={listKey}
            place={suggestAt}
            repoName={repoName ?? ""}
            hostName={nameOf(suggestAt.hostId)}
            mobile={mobile}
            onClose={closeSuggest}
            onRefresh={() => {
              const { threads: all } = useDispatch.getState();
              showSuggestions(suggestAt, busyBranches(states, all), true, underWay(key, all, states));
            }}
            onUse={putSuggestion}
            onSend={sendSuggestions}
            spread={suggestSpread}
          />
        ) : tasksOpen && key ? (
          <TaskListPanel
            key="tasks"
            thread={key}
            draftKey={draft}
            repoName={repoName ?? ""}
            mobile={mobile}
            blocked={disabledReason}
            onClose={closeTasks}
            onUse={putItem}
            onSend={sendItem}
          />
        ) : undefined
      }
      placeholder={
        chat
          ? "Ask anything: each message starts a new chat (/ for commands; paste or drop images and files)"
          : repo
            ? `Describe a task for ${repoName}${inPlace ? " (no worktree)" : ""}… (/ for commands; paste or drop images and files)`
            : "Pick a repository to dispatch to"
      }
      mobile={mobile}
    />
  );

  // The other launcher, for when Dispatch's one-message flow isn't what's needed (a chat or a folder has no repository to branch).
  const link = "font-bold text-accent-hi rounded-[3px] hover:underline focus-ring";
  const alternatives = workHost && !chat && !folder && (
    <p className={cn("text-[11px] font-semibold text-mute-2", mobile ? "min-w-0 flex-1 leading-relaxed" : "mt-1.5 truncate px-2")}>
      Need a specific branch or model?{" "}
      <button type="button" className={link} title={ACTIONS.newWorktree.description} onClick={() => useUi.getState().openDialog({ kind: "newWorktree", hostId: workHost, cwd: workRepo ?? undefined })}>
        {ACTIONS.newWorktree.label}
      </button>
    </p>
  );

  const chatsDir = single?.info.chats;
  // "(next: forge)": why is the Auto chip's (its tooltip and menu) and the card's.
  const nextHint = preview && <> (next: {nameOf(preview.hostId)})</>;
  const hint =
    repo &&
    (chat ? (
      auto ? (
        <>
          Each message → a chat on Auto's pick of <span className="font-semibold text-mute">{candidates.map(nameOf).join(", ") || "no host"}</span>
          {nextHint} · an omp agent in a new folder of its own, no repository
        </>
      ) : (
        hostId && (
          <>
            Each message → a chat on <span className="font-semibold text-mute">{nameOf(hostId)}</span> · an omp agent in a new folder
            {chatsDir && (
              <>
                {" "}
                under <span className="font-mono">{tildify(chatsDir, home)}</span>
              </>
            )}
            , no repository
          </>
        )
      )
    ) : inPlace ? (
      auto ? (
        <>
          Each message → Auto's pick of <span className="font-semibold text-mute">{candidates.map(nameOf).join(", ") || "no host"}</span>
          {nextHint} · an omp agent in its own checkout, no worktree
        </>
      ) : (
        home && (
          <>
            Each message → an omp agent in <span className="font-mono">{tildify(repo, home)}</span> itself · no worktree
          </>
        )
      )
    ) : auto ? (
      <>
        Each message → Auto's pick of <span className="font-semibold text-mute">{candidates.map(nameOf).join(", ") || "no host"}</span>
        {nextHint} · from <span className="font-mono">{base.shown}</span> + an omp agent
      </>
    ) : (
      home && (
        <>
          Each message → a worktree of <span className="font-mono">{tildify(repo, home)}</span> from <span className="font-mono">{base.shown}</span> + an omp agent
        </>
      )
    ));
  const about = chat ? ACTIONS.newChat.description : inPlace ? IN_PLACE_ABOUT : ACTIONS.newTask.description;

  if (mobile) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex min-h-12 min-w-0 shrink-0 items-center gap-1.5 bg-chrome/72 px-3 py-1.5 backdrop-blur-xl">
          {pickers}
          <span className="shrink-0">{menu}</span>
        </header>
        {thread}
        {/* toasts (a persistent needs-you one included) sit above the composer, never over it */}
        <div data-toast-anchor="" className="shrink-0 px-2 pt-1 pb-2">
          <DraftsStrip threadKey={key} draftKey={draft} onSend={(t) => !!dispatchOne(t, [], [])} onEdited={focusComposer} disabled={!!disabledReason} mobile />
          <PrefillBanner target={target} repo={repo} mobile />
          {manualHint && <p className="px-2 pb-1.5 text-[11px] leading-snug font-semibold text-mute-2">{manualHint}</p>}
          {composerEl}
          {((entries.length === 0 && alternatives) || fanOut) && (
            <div className="mt-1 flex items-center gap-2 px-2">
              {entries.length === 0 && alternatives}
              {fanOut && (
                <Button size="sm" icon={<Split />} onClick={fanOut} disabled={!!disabledReason} title={ACTIONS.fanOut.description} className="ml-auto h-7 shrink-0 rounded-full px-2.5 text-2xs">
                  {ACTIONS.fanOut.label}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col items-center gap-3 p-4 pt-3">
      <header className="flex w-full max-w-[920px] min-w-0 flex-wrap items-center gap-2">
        <span className="mr-1 flex min-w-0 shrink-0 items-center gap-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent/18 text-accent-hi shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]">
            <Send className="size-4" />
          </span>
          <span className="flex min-w-0 flex-col">
            <h1 className="font-display text-lg leading-tight font-bold tracking-[-0.01em] text-ink">Dispatch</h1>
            <p className="max-w-[340px] truncate text-[11px] font-semibold text-mute-2" title={about}>
              {about}
            </p>
          </span>
        </span>
        {pickers}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <AnimatePresence initial={false}>
            {(["needs", "running", "review"] as const).map(
              (col) =>
                counts[col] > 0 && (
                  <motion.span
                    key={col}
                    title={`${counts[col]} ${COUNT_LABEL[col]}`}
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.8 }}
                    transition={spring.snappy}
                  >
                    <StatusPill status={col === "needs" ? "needs-you" : col} size="sm">
                      {counts[col]}
                      <span className="max-xl:hidden">{COUNT_LABEL[col]}</span>
                    </StatusPill>
                  </motion.span>
                ),
            )}
          </AnimatePresence>
          {menu}
        </span>
      </header>
      <div className="flex min-h-0 w-full max-w-[920px] flex-1 flex-col overflow-hidden rounded-tile glass">{thread}</div>
      <div data-toast-anchor="" className="w-full max-w-[920px] shrink-0">
        {manualHint ? (
          <p className="mb-1.5 truncate px-2 text-[11px] font-semibold text-mute-2" title={manualHint}>
            {manualHint}
          </p>
        ) : (
          hint && <p className="mb-1.5 truncate px-2 text-[11px] font-semibold text-mute-2 [@media(max-height:700px)]:hidden">{hint}</p>
        )}
        <DraftsStrip threadKey={key} draftKey={draft} onSend={(t) => !!dispatchOne(t, [], [])} onEdited={focusComposer} disabled={!!disabledReason} mobile={false} />
        <PrefillBanner target={target} repo={repo} mobile={false} />
        {composerEl}
        {alternatives}
      </div>
    </div>
  );
}

/** The scrolling thread: oldest → newest, pinned to the newest while you're at the bottom. */
function Thread({
  entries,
  resolved,
  ctx,
  empty,
  mobile,
}: {
  entries: readonly DispatchEntry[];
  resolved: Readonly<Record<string, string>>;
  ctx: ThreadContext;
  /** What the thread says before its first message (`action`: Suggest work, for a repository; `hidden` while a panel above the composer covers the thread). */
  empty: { icon: ReactNode; title: string; description: string; action?: ReactNode; hidden?: boolean };
  mobile: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const pinned = useRef(true);
  const [limit, setLimit] = useState(PAGE);
  const visible = entries.length > limit ? entries.slice(-limit) : entries;
  const count = entries.length;
  const hasItems = count > 0;
  const newest = entries[count - 1];
  const newestId = newest?.id;
  const newestAt = newest?.createdAt ?? 0;

  // Start at the newest; a new message always scrolls to it. Keyed on the newest entry (the count
  // stops growing at the cap); dismissing the newest one doesn't count as a new message.
  const prevNewest = useRef<{ id?: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const prev = prevNewest.current;
    if (!prev || (newestId !== prev.id && newestAt >= prev.at)) {
      pinned.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: prev ? "smooth" : "auto" });
    }
    prevNewest.current = { id: newestId, at: newestAt };
  }, [newestId, newestAt]);

  // Cards grow as agents report in: stay pinned to the bottom while the reader is there.
  useEffect(() => {
    const el = scroller.current;
    const inner = list.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [hasItems]);

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain", mobile ? "px-3 py-3" : "px-6 py-5")}
    >
      {count === 0 ? (
        <EmptyState className={cn("h-full", empty.hidden && "invisible")} icon={empty.icon} title={empty.title} description={empty.description} action={empty.action} />
      ) : (
        <ThreadCtx.Provider value={ctx}>
          {entries.length > visible.length && (
            <div className="mb-4 flex justify-center">
              <Button size="sm" variant="ghost" onClick={() => setLimit((l) => l + PAGE)}>
                Show {Math.min(PAGE, entries.length - visible.length)} earlier
              </Button>
            </div>
          )}
          <ul ref={list} className={cn("flex flex-col", mobile ? "gap-5" : "gap-6")}>
            {visible.map((e, i) => (
              <DispatchItem key={e.id} entry={e} agentId={resolved[e.id]} index={i} />
            ))}
          </ul>
        </ThreadCtx.Provider>
      )}
    </div>
  );
}
