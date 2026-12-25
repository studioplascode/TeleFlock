import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { draftKey, drafts, getHostStates, navigate, type Route, toApiError, type UiDialog, useHostState, useHosts, useUi } from "@/core";
import { setDraftWorkBusy } from "@/core/draftFlush";
import type { Agent, ApiError, HostState, Started } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { dismissToast, toast, type ToastInput } from "@/design";
import { ACTIONS } from "@/features/shell/vocab";
import { describeError } from "./errors";

/*
 * What the launch dialogs (New agent, New worktree, Fan out, Past sessions) started. A host may take minutes to answer, so
 * a launch lives here and not in its dialog: the dialog shows it while it is open on it and can be left at any moment, the
 * launch goes on, and a toast then says how it went. In memory: after a reload the host still finishes what it was asked
 * for, and the text is still in the dialog's drafts.
 *
 * Forms: a dialog keeps its drafts per place (its host, workspace or repository). A launch holds the form it came from
 * until the host answered, so nothing is started from it twice, and the form's drafts stay until it worked. Another
 * launch from the same place is typed into another form there, with draft keys of its own (`nth`).
 */

type LaunchDialog = Extract<UiDialog, { kind: "newAgent" | "newWorktree" | "fanOut" | "pastSessions" }>;

/** What a dialog hands over: `F` is its form as it was sent, `R` the host's answer. */
export interface LaunchSpec<F, R> {
  place: string;
  /** The form at `place` it came from. */
  n: number;
  /** Opens its dialog again. */
  dialog: LaunchDialog;
  hostId: string;
  /** What goes on, said while it does: "Starting push". */
  label: string;
  /** Small print under it in the dialog. */
  detail?: string;
  /** What it starts, in a sentence: "push", "feat/login". */
  what: string;
  /** The title when it didn't work: "Couldn't start push". */
  failed: string;
  /** Names its agents get: no other launch on the host takes them meanwhile. */
  names: readonly string[];
  /** The form as it was sent: what its dialog shows of it, and comes back with. */
  form: F;
  /** Draft keys of the form, cleared once it worked. */
  drafts: readonly string[];
  run(): Promise<R>;
  /** The agent it started, if it started one. */
  agentOf(result: R): Started | undefined;
  /** The toast once it is up; one that started an agent gets the button that opens it. */
  up(result: R, agent: Agent | undefined): ToastInput;
  /** What it started, as the host's board shows it: found there, it worked although the answer never came. */
  find?(host: HostState): R | undefined;
  /** No dialog shows it (any more). May be called more than once. */
  alone?(): void;
}

type LaunchState<R> =
  | { phase: "working" }
  | { phase: "started"; at: number; result: R }
  /** `unsure`: the answer never came, so the host may have gone on with it. */
  | { phase: "failed"; at: number; error: ApiError; unsure: boolean };

/** `text`: what `drafts` held when it was sent. */
export type Launch<F = unknown, R = unknown> = LaunchSpec<F, R> & { id: number; since: number; text: readonly string[] } & LaunchState<R>;

export const useLaunches = create<{ launches: Record<string, Launch> }>()(() => ({ launches: {} }));

/** Key of the `n`th form's own thing (its launch, one of its drafts); form 0 has the plain key. */
export const nth = (key: string, n: number): string => (n === 0 ? key : draftKey(key, n));

/** How long after a dialog was left, or a launch no dialog shows ended, the toast comes: the dialog is gone from the screen by then. */
const SAY_AFTER_MS = 300;
/** A failure on show for less than this when its dialog was left is told once more: it may have come as the user left. */
const SEEN_MS = 1500;
/** How long a started agent may take to reach the board before its terminal is offered instead. */
export const AGENT_WAIT_MS = 15_000;
/** How long something whose start was never answered is looked for on the host's board. */
export const LOST_WAIT_MS = 10 * 60_000;
/** Forms per place looked through for text typed into them. */
const FORMS = 8;

/** Errors of a request whose answer didn't come. */
const LOST: Record<string, true> = { timeout: true, not_connected: true, disconnected: true };

/** The host may have gone on with a request that failed so: it was `online` when asked, and its answer never came. */
export function answerLost(e: unknown, online: boolean): boolean {
  return online && LOST[toApiError(e).code] === true;
}

export function hostOnline(hostId: string): boolean {
  return useHosts.getState().status[hostId]?.phase === "online";
}

export function hostName(hostId: string): string {
  return useHosts.getState().profiles.find((p) => p.id === hostId)?.name ?? hostId;
}

/** The agent `started` names, once the host's board has it. */
export function agentOn(host: HostState | undefined, started: Started): Agent | undefined {
  return (started.agentId ? host?.agents.find((a) => a.id === started.agentId) : undefined) ?? host?.agents.find((a) => a.paneId === started.paneId);
}

/** What `look` finds in the host's state, now or as soon as it is there; undefined after `ms`. */
export function whenHost<T>(hostId: string, look: (host: HostState) => T | undefined, ms: number): Promise<T | undefined> {
  // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
  return new Promise((resolve) => {
    const now = () => {
      const host = coreStore.getState().hosts[hostId]?.state;
      return host && look(host);
    };
    const hit = now();
    if (hit !== undefined) return resolve(hit);
    const end = (v: T | undefined) => {
      clearTimeout(timer);
      unsub();
      resolve(v);
    };
    const timer = setTimeout(() => end(undefined), ms);
    const unsub = coreStore.subscribe((s, prev) => {
      if (s.hosts[hostId] === prev.hosts[hostId]) return;
      const v = now();
      if (v !== undefined) end(v);
    });
  });
}

// ---------------------------------------------------------------- the launches

let ids = 0;

const get = (slot: string): Launch | undefined => useLaunches.getState().launches[slot];
const put = (slot: string, l: Launch): void => useLaunches.setState((s) => ({ launches: { ...s.launches, [slot]: l } }));

/** Changes what a launch says or shows of itself. */
export function patchLaunch(slot: string, change: Partial<Pick<Launch, "label" | "what" | "failed" | "names" | "form">>): void {
  const l = get(slot);
  if (l) put(slot, { ...l, ...change });
}

/** Forgets a launch that ended: its agent was opened, or its failure was read. */
export function dropLaunch(slot: string): void {
  hush(slot);
  useLaunches.setState((s) => {
    if (!s.launches[slot]) return s;
    const launches = { ...s.launches };
    delete launches[slot];
    return { launches };
  });
}

/** Starts what a form was filled in for, unless its launch is still on its way; one that failed is replaced. */
export function startLaunch<F, R>(spec: LaunchSpec<F, R>): void {
  const slot = nth(spec.place, spec.n);
  const before = get(slot);
  if (before && before.phase !== "failed") return;
  hush(slot);
  const id = ++ids;
  const online = hostOnline(spec.hostId);
  put(slot, { ...spec, id, since: Date.now(), text: spec.drafts.map((k) => drafts.get(k)), phase: "working" });
  spec.run().then(
    (result) => settle(slot, id, { phase: "started", at: Date.now(), result }),
    (e: unknown) => {
      // An earlier try whose answer never came may be what this one was refused for.
      const host = getHostStates()[spec.hostId];
      const up = host && spec.find?.(host);
      if (up !== undefined) return settle(slot, id, { phase: "started", at: Date.now(), result: up });
      const unsure = answerLost(e, online);
      settle(slot, id, { phase: "failed", at: Date.now(), error: toApiError(e), unsure });
      if (unsure && spec.find) void whenHost(spec.hostId, (h) => spec.find?.(h), LOST_WAIT_MS).then((r) => r !== undefined && cameUp(slot, id, r));
    },
  );
}

function settle(slot: string, id: number, state: LaunchState<unknown>): void {
  const l = get(slot);
  if (l?.id !== id) return;
  put(slot, { ...l, ...state });
  if (state.phase === "started") l.drafts.forEach((k, i) => drafts.get(k) === l.text[i] && drafts.clear(k));
  soon(slot, () => tell(slot));
}

/**
 * What launch `id` was given up on is up after all: the host had gone on with it. A form changed since is another task by
 * now: it stays as it is, and only the toast tells.
 */
export function cameUp(slot: string, id: number, result: unknown): void {
  const l = get(slot);
  if (l?.id !== id || l.phase !== "failed") return;
  if (l.drafts.every((k, i) => drafts.get(k) === l.text[i])) return settle(slot, id, { phase: "started", at: Date.now(), result });
  dropLaunch(slot);
  tellUp(l, result);
}

// The updater doesn't restart the app by itself while a launch is on its way: nobody would say how it went.
useLaunches.subscribe((s) => setDraftWorkBusy("launches", Object.values(s.launches).some((l) => l.phase === "working")));

/** Agent names a launch from `slot` can't use: those of the host's agents, and of other launches on their way there. */
function takenBy(agents: readonly Agent[], launches: Readonly<Record<string, Launch>>, hostId: string, slot: string): string[] {
  const coming = Object.entries(launches).flatMap(([k, l]) => (k !== slot && l.hostId === hostId && l.phase !== "failed" ? l.names : []));
  return [...agents.map((a) => a.name), ...coming];
}

export function namesTaken(hostId: string, slot: string): string[] {
  return takenBy(getHostStates()[hostId]?.agents ?? [], useLaunches.getState().launches, hostId, slot);
}

export function useNamesTaken(hostId: string, slot: string): string[] {
  const agents = useHostState(hostId)?.agents;
  const launches = useLaunches((s) => s.launches);
  return useMemo(() => takenBy(agents ?? [], launches, hostId, slot), [agents, launches, hostId, slot]);
}

// ---------------------------------------------------------------- telling how it went

/** Launches an open dialog shows (counted: a dialog opened again on one is there before the old one is gone). */
const watched = new Map<string, number>();
const timers = new Map<string, number>();
/** The toast each launch has, and what it says. */
const said = new Map<string, { id: number; phase: Launch["phase"] }>();

export const launchWatched = (slot: string): boolean => watched.has(slot);

/** `then` in a moment, unless a dialog shows the launch by then. */
function soon(slot: string, then: () => void): void {
  clearTimeout(timers.get(slot));
  timers.set(
    slot,
    setTimeout(() => {
      timers.delete(slot);
      if (!watched.has(slot)) then();
    }, SAY_AFTER_MS),
  );
}

function hush(slot: string): void {
  const t = said.get(slot);
  said.delete(slot);
  if (t) dismissToast(t.id);
}

/** The launch's one toast, until the next one: it stays while the launch goes on, and a failure until it was seen to. */
function say(slot: string, phase: Launch["phase"], input: ToastInput): void {
  if (said.get(slot)?.phase === phase) return;
  hush(slot);
  said.set(slot, { id: toast({ duration: Number.POSITIVE_INFINITY, ...input }), phase });
}

/** An open dialog shows the launch, so no toast does. The returned call ends that: the toast takes over, unless the user read in the dialog why it failed. */
export function watchLaunch(slot: string): () => void {
  watched.set(slot, (watched.get(slot) ?? 0) + 1);
  hush(slot);
  return () => {
    const left = (watched.get(slot) ?? 1) - 1;
    if (left > 0) {
      watched.set(slot, left);
      return;
    }
    watched.delete(slot);
    const l = get(slot);
    const read = l?.phase === "failed" && Date.now() - l.at >= SEEN_MS ? l : undefined;
    soon(slot, () => {
      if (!read) return tell(slot);
      read.alone?.();
      dropLaunch(slot);
    });
  };
}

/** Why a launch failed: the host's own reason and hint, or that its answer never came. */
export function whyFailed(l: Pick<Launch, "failed" | "what" | "hostId"> & { error: ApiError; unsure: boolean }): { title: string; reason: string; hint?: string } {
  if (l.unsure) return { title: `No answer from ${hostName(l.hostId)}`, reason: `Look on the board before you try again: ${l.what} may have come up there all the same.` };
  const { title, hint } = describeError(l.error);
  return { title: l.failed, reason: title, hint };
}

/** Goes there from a toast: closes the dialog that is open, if any (what was typed stays in its drafts). */
export function leaveTo(route: Route): void {
  useUi.getState().closeDialog();
  navigate(route);
}

/** The toast of a launch that worked, with its agent's session to open (its terminal while the board doesn't have it). */
function tellUp(l: Launch, result: unknown): void {
  const { hostId } = l;
  const started = l.agentOf(result);
  const agent = started && agentOn(getHostStates()[hostId], started);
  const action = agent
    ? { label: ACTIONS.openSession.label, onClick: () => leaveTo({ name: "agent", hostId, agentId: agent.id }) }
    : started && { label: "Open terminal", onClick: () => leaveTo({ name: "terminal", hostId, paneId: started.paneId }) };
  toast({ status: "done", duration: 8000, ...(action && { action }), ...l.up(result, agent) });
}

/** Says how a launch no dialog shows stands: on its way, up, or failed with its dialog to bring back. */
function tell(slot: string): void {
  const l = get(slot);
  if (!l) return;
  l.alone?.();
  if (l.phase === "failed") {
    const { title, reason, hint } = whyFailed(l);
    say(slot, "failed", { title, description: hint ? `${reason} — ${hint}` : reason, status: "error", action: { label: "Try again…", onClick: () => openLaunch(slot) } });
    return;
  }
  if (l.phase === "started") {
    const started = l.agentOf(l.result);
    if (!started || agentOn(getHostStates()[l.hostId], started) || Date.now() - l.at >= AGENT_WAIT_MS) {
      dropLaunch(slot);
      tellUp(l, l.result);
      return;
    }
    // Answered, but not on the board yet: it is up once there is a session to open.
    void whenHost(l.hostId, (h) => agentOn(h, started), AGENT_WAIT_MS).then(() => soon(slot, () => tell(slot)));
  }
  const what = l.label.includes(l.what) ? undefined : l.what;
  say(slot, "working", { title: `${l.label}…`, description: what, status: "running", action: { label: "Show", onClick: () => openLaunch(slot) } });
}

// ---------------------------------------------------------------- in the dialogs

/** The launch whose dialog was asked back, until that dialog took it. */
let wanted: string | null = null;

/** Brings a launch's dialog back on it: how far it is, or why it failed with the form as it was sent. */
function openLaunch(slot: string): void {
  const l = get(slot);
  if (!l) return;
  wanted = slot;
  useUi.getState().openDialog(l.dialog);
}

/**
 * What a dialog shows as it opens instead of a form to fill in: the launch it was asked back for, else the newest one
 * `mine` says it would offer again, while that is on its way or its failure wasn't read.
 */
export function useLaunchBack<F, R>(kind: LaunchDialog["kind"], mine: (l: Launch<F, R>) => boolean): Launch<F, R> | undefined {
  // Read in the initializer (pure), cleared after commit so StrictMode's double init sees the same value.
  const [back] = useState(() => {
    // Every launch of one dialog has that dialog's form and answer.
    const own = Object.entries(useLaunches.getState().launches).filter(([, l]) => l.dialog.kind === kind) as [string, Launch<F, R>][];
    const asked = own.find(([slot]) => slot === wanted)?.[1];
    return asked ?? own.flatMap(([, l]) => (l.phase !== "started" && mine(l) ? [l] : [])).sort((a, b) => b.since - a.since)[0];
  });
  useEffect(() => {
    wanted = null;
  }, []);
  return back;
}

/** The launch in `slot` as an open dialog shows it: no toast tells about it meanwhile. While the dialog closes, as it was last. */
export function useShownLaunch<F, R>(open: boolean, slot: string | null): Launch<F, R> | undefined {
  const now = useLaunches((s) => (slot === null ? undefined : s.launches[slot])) as Launch<F, R> | undefined;
  const [last, setLast] = useState(now);
  if (open && now !== last) setLast(now);
  const shown = open && now !== undefined;
  useEffect(() => (shown && slot !== null ? watchLaunch(slot) : undefined), [shown, slot]);
  return open ? now : last;
}

/** The form to fill in at `place`: of those no launch holds, the first with something `typed` into it, else the first. */
export function freeForm(place: string, typed: (n: number) => boolean): number {
  const { launches } = useLaunches.getState();
  let free: number | undefined;
  for (let n = 0; n < FORMS || free === undefined; n++) {
    const l = launches[nth(place, n)];
    if (l && l.phase !== "failed") continue;
    if (typed(n)) return n;
    free ??= n;
  }
  return free;
}

/**
 * The form a dialog shows at `place` (`n`, for its draft keys: `nth`) and the launch that came from it. It stays the same
 * while the dialog stays at that place, unless `another` goes on to a free one beside a launch on its way.
 */
export function useLaunchForm<F, R>(
  open: boolean,
  place: string,
  typed: (n: number) => boolean,
  back: Launch<F, R> | undefined,
): { n: number; slot: string; launch: Launch<F, R> | undefined; another(): void } {
  const [at, setAt] = useState(() => ({ place, n: back?.place === place ? back.n : freeForm(place, typed) }));
  const form = at.place === place ? at : { place, n: freeForm(place, typed) };
  if (form !== at) setAt(form);
  const slot = nth(place, form.n);
  return { n: form.n, slot, launch: useShownLaunch<F, R>(open, slot), another: () => setAt({ place, n: freeForm(place, typed) }) };
}
