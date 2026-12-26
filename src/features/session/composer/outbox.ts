import { type CoreError, type CoreState, core, draftKey, drafts, isResuming, markResuming, onAgentMoved, onAgentsPruned, parseAgentKey, toApiError, useDrafts } from "@/core";
import { setDraftWorkBusy } from "@/core/draftFlush";
import { getDraftImages, hydrateDraftImages, setDraftImages, updateDraftImages } from "@/core/draftImages";
import type { Delivery } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { toast } from "@/design";
import { errorText, type PendingImage } from "../api";
import { sessionOnPage } from "../context";
import { composerDraftKey, useSessionUi } from "../state";
import { agentWorks, type PendingSend, type QueueKind, queueKey, reconcileAgent, useOutbox, userRowsWithText } from "./queue";
import { reachBlock, type SendBlock } from "./sendBlock";

/*
 * What the user sent, on its way to its agent. The composer hands a message over and is free again at once. From here it
 * goes to the host in the order it was written, one at a time per agent; it waits while the agent can't be reached, is
 * asked for again when no answer came (the host delivers a `sendId` once), and stays for the user to decide when the host
 * refuses it. What hasn't gone out is kept on this device: after a restart of the app it is offered again, never sent
 * by itself.
 */

/** Refused for now (the agent is busy): asked again after this long, this often, before the user is told. */
const PAUSE_MS = 2_000;
const MAX_REFUSALS = 5;
/** A message that waited this long for its agent is the user's to send: the agent has moved on, or the user has. */
const STALE_MS = 30 * 60_000;

/** The unsent messages as kept on this device (one draft, for all agents); their images by message. */
const STORE = draftKey("outbox");
const imagesKey = (id: string) => draftKey("outbox.images", id);
type Kept = Pick<PendingSend, "id" | "text" | "kind" | "at" | "before" | "asked"> & { key: string };

/** A command for the agent (`inLane`): it goes once the messages in `after`, sent before it, are gone. */
interface Command {
  after: ReadonlySet<string>;
  running: boolean;
  start(): void;
}

const commands = new Map<string, Command[]>();
/** Who waits to hear whether a message went out. */
const outcomes = new Map<string, (delivered: boolean) => void>();
/** Refusals of a message so far, and when it may be asked for again. */
const refused = new Map<string, { times: number; until: number }>();
/** Every message this page has had in hand: a stored copy read later doesn't bring one back. */
const known = new Set<string>();

// ---------------------------------------------------------------- the store

function find(id: string): { key: string; send: PendingSend } | undefined {
  for (const [key, sends] of Object.entries(useOutbox.getState().byAgent)) {
    const send = sends.find((p) => p.id === id);
    if (send) return { key, send };
  }
  return undefined;
}

/** Replaces the messages of one agent; those no longer there are over (`delivered`: they reached it). */
function put(key: string, sends: PendingSend[], delivered: boolean): void {
  const cur = useOutbox.getState().byAgent;
  const gone = (cur[key] ?? []).filter((p) => !sends.some((q) => q.id === p.id));
  const byAgent = { ...cur, [key]: sends };
  if (sends.length === 0) delete byAgent[key];
  useOutbox.setState({ byAgent });
  for (const p of gone) over(p.id, delivered);
  keep();
  watch();
}

function patch(id: string, change: Partial<PendingSend>): void {
  const at = find(id);
  if (at) put(at.key, (useOutbox.getState().byAgent[at.key] ?? []).map((p) => (p.id === id ? { ...p, ...change } : p)), true);
}

function over(id: string, delivered: boolean): void {
  refused.delete(id);
  setDraftImages(imagesKey(id), []);
  outcomes.get(id)?.(delivered);
  outcomes.delete(id);
}

/** Writes what hasn't gone out to the device (debounced by the draft store). */
function keep(): void {
  const kept: Kept[] = [];
  for (const [key, sends] of Object.entries(useOutbox.getState().byAgent))
    for (const { id, text, kind, at, before, asked, state } of sends) if (state !== "sent") kept.push({ key, id, text, kind, at, before, asked });
  drafts.set(STORE, JSON.stringify(kept), "[]");
}

// ---------------------------------------------------------------- delivery

/** Why the agent can't be reached now (`reachBlock`), from the store. */
function blockOf(s: CoreState, key: string): SendBlock | undefined {
  const { hostId } = parseAgentKey(key);
  return reachBlock({
    agent: s.agents[key],
    hostName: s.profiles.find((p) => p.id === hostId)?.name ?? hostId,
    phase: s.status[hostId]?.phase,
    herdr: s.hosts[hostId]?.state.info.herdrHealth,
    resuming: isResuming(key),
  });
}

/** How the host is asked to deliver it: a steer into an agent that takes only follow-ups now is one. */
function deliveryOf(s: CoreState, key: string, p: PendingSend): Delivery {
  const caps = s.sessions[key]?.meta?.caps;
  return p.kind === "follow" || (agentWorks(s, key) && caps && !caps.steer && caps.followUp) ? "followUp" : "auto";
}

/** The first message of the agent that hasn't gone out; undefined while a failed one before it holds it back. */
function nextOf(key: string): PendingSend | undefined {
  let failedAt = 0;
  for (const p of useOutbox.getState().byAgent[key] ?? []) {
    if (p.state === "sent" || p.landed !== undefined) continue;
    // Written before the one ahead of it failed, it may build on it. Written after, the user knew.
    if (p.state === "failed") failedAt = Math.max(failedAt, p.sentAt ?? 0);
    else return p.at < failedAt ? undefined : p;
  }
  return undefined;
}

/** Sends the agent's next message, or runs its next command, when it is its turn. */
function pump(key: string): void {
  const next = nextOf(key);
  if (next?.state === "sending") return;
  const command = commands.get(key)?.[0];
  if (command?.running) return;
  const s = coreStore.getState();
  if (command && (!next || !command.after.has(next.id) || blockOf(s, key))) {
    command.running = true;
    command.start();
    return;
  }
  if (!next) return;
  const now = Date.now();
  if (now - next.at > STALE_MS) {
    fail(next.id, { title: "Not sent yet", hint: `It waited since ${new Date(next.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Send it if it still fits.` });
    return;
  }
  if (now < (refused.get(next.id)?.until ?? 0) || blockOf(s, key)) return;
  void deliver(s, key, next);
}

async function deliver(s: CoreState, key: string, p: PendingSend): Promise<void> {
  const { hostId, agentId } = parseAgentKey(key);
  // The host resumes a parked agent with the message; the view follows it to its new id.
  const parked = s.agents[key]?.parked !== undefined;
  if (parked) markResuming(key, true);
  patch(p.id, { state: "sending", asked: true });
  let failure: CoreError | undefined;
  try {
    const images = p.images.map(({ mime, data }) => ({ mime, data }));
    await core.host(hostId).call("agent.prompt", { agentId, text: p.text, images, delivery: deliveryOf(s, key, p), sendId: p.id });
  } catch (e) {
    failure = toApiError(e);
  }
  if (failure && parked) markResuming(find(p.id)?.key ?? key, false);
  if (!failure) {
    setDraftImages(imagesKey(p.id), []);
    patch(p.id, { state: "sent", sentAt: Date.now() });
    outcomes.get(p.id)?.(true);
    outcomes.delete(p.id);
  } else if (failure.code === "not_connected" || failure.code === "timeout") {
    // Whether it got there is open: the same id again answers that, or delivers it.
    patch(p.id, { state: "waiting" });
  } else {
    const times = (refused.get(p.id)?.times ?? 0) + 1;
    if (failure.retryable && times < MAX_REFUSALS) {
      refused.set(p.id, { times, until: Date.now() + PAUSE_MS });
      patch(p.id, { state: "waiting", asked: false });
    } else {
      patch(p.id, { asked: false });
      fail(p.id, errorText(failure));
    }
  }
  pump(find(p.id)?.key ?? key);
}

function fail(id: string, error: NonNullable<PendingSend["error"]>): void {
  refused.delete(id);
  patch(id, { state: "failed", sentAt: Date.now(), error });
  const at = find(id);
  // Where its session shows, the message says so itself.
  if (!at || sessionOnPage(at.key)) return;
  const { hostId, agentId } = parseAgentKey(at.key);
  toast({
    title: `Not sent to ${coreStore.getState().agents[at.key]?.name ?? "the agent"}`,
    description: [error.title, error.hint].filter(Boolean).join(" — "),
    status: "error",
    action: { label: "Open", onClick: () => (window.location.hash = `#/agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`) },
  });
}

// ---------------------------------------------------------------- while something is on its way

let unwatch: (() => void) | null = null;

/**
 * Whether a message can still go out by itself. For half an hour at most (`STALE_MS`), however long its host stays away:
 * then it is the user's to send, and so are those written behind it.
 */
export function goingOut(): boolean {
  return Object.keys(useOutbox.getState().byAgent).some((key) => nextOf(key) !== undefined);
}

// The updater doesn't restart the app by itself while one can: the next run would only offer it (`adopt`).
useOutbox.subscribe(() => setDraftWorkBusy("outbox", goingOut()));

/** Follows the store (and the clock: pauses, ages) while any message or command is on its way. */
function watch(): void {
  const busy = Object.keys(useOutbox.getState().byAgent).length > 0 || commands.size > 0;
  if (busy === (unwatch !== null)) return;
  if (!busy) {
    unwatch?.();
    unwatch = null;
    return;
  }
  const off = coreStore.subscribe(check);
  const timer = setInterval(check, 1000);
  unwatch = () => {
    off();
    clearInterval(timer);
  };
}

/** Lets go of the messages that arrived, and sends what can go now. */
function check(): void {
  const s = coreStore.getState();
  const now = Date.now();
  const { byAgent } = useOutbox.getState();
  for (const [key, sends] of Object.entries(byAgent)) {
    const { keep: left } = reconcileAgent(s, key, now);
    if (left.length !== sends.length || left.some((p, i) => p !== sends[i])) put(key, left, true);
  }
  for (const key of new Set([...Object.keys(byAgent), ...commands.keys()])) pump(key);
}

// ---------------------------------------------------------------- the composer's side

export interface OutgoingMessage {
  text: string;
  images?: PendingImage[];
  /** After the running turn instead of into it. */
  followUp?: boolean;
}

/**
 * Sends a message to an agent: shown at once (`useQueue`), delivered from here. Resolves true once the agent's host took
 * it, however long that takes, false when the user took it back or discarded it instead.
 */
export function sendMessage(key: string, { text, images = [], followUp = false }: OutgoingMessage): Promise<boolean> {
  const s = coreStore.getState();
  const id = crypto.randomUUID();
  const kind: QueueKind | "turn" = !agentWorks(s, key) || !text.trim() ? "turn" : followUp ? "follow" : "steer";
  known.add(id);
  if (images.length > 0) setDraftImages(imagesKey(id), images);
  // Executor form: Promise.withResolvers is not in the ES2023 lib.
  const outcome = new Promise<boolean>((resolve) => outcomes.set(id, resolve));
  put(key, [...(useOutbox.getState().byAgent[key] ?? []), { id, text, images, kind, at: Date.now(), before: userRowsWithText(s, key, text), state: "waiting", seen: false }], true);
  pump(key);
  return outcome;
}

/**
 * Runs a command for the agent (`work`) in the order the user wrote it: after the messages sent before it, before those
 * sent after it. While the agent can't be reached it runs at once, to fail with the reason.
 */
export function inLane<T>(key: string, work: () => Promise<T>): Promise<T> {
  const after = new Set((useOutbox.getState().byAgent[key] ?? []).filter((p) => p.state === "waiting" || p.state === "sending").map((p) => p.id));
  return new Promise<T>((resolve) => {
    const command: Command = {
      after,
      running: false,
      start: () => {
        const run = work();
        resolve(run);
        const done = () => {
          const left = (commands.get(key) ?? []).filter((c) => c !== command);
          if (left.length > 0) commands.set(key, left);
          else commands.delete(key);
          watch();
          pump(key);
        };
        run.then(done, done);
      },
    };
    commands.set(key, [...(commands.get(key) ?? []), command]);
    watch();
    pump(key);
  });
}

/** Send again: a message that failed, or was left over from an earlier run of the app. */
export function retrySend(id: string): void {
  const at = find(id);
  if (!at) return;
  // Asked for now: what made it stale or refused starts over.
  refused.delete(id);
  patch(id, { state: "waiting", at: Date.now(), error: undefined, sentAt: undefined });
  pump(at.key);
}

/** Takes a message that hasn't gone out off the outbox (discarded, or to be edited) and returns it. */
export function withdrawSend(id: string): PendingSend | undefined {
  const at = find(id);
  if (!at || at.send.state === "sending" || at.send.state === "sent") return undefined;
  put(at.key, (useOutbox.getState().byAgent[at.key] ?? []).filter((p) => p.id !== id), false);
  pump(at.key);
  return at.send;
}

/** Edit: the message goes back into its agent's composer, in front of what is typed there. */
export function editSend(id: string): void {
  const key = find(id)?.key;
  const send = withdrawSend(id);
  if (!key || !send) return;
  const draft = composerDraftKey(key);
  const typed = drafts.get(draft);
  drafts.set(draft, typed.trim() ? `${send.text}\n\n${typed}` : send.text);
  if (send.images.length > 0) updateDraftImages(draft, (cur) => [...send.images, ...cur]);
  useSessionUi.getState().focusComposer(key);
}

/** The host pulled a queued message with this text back: the newest one like it is no longer on its way. */
export function forgetQueued(key: string, text: string): void {
  const sends = useOutbox.getState().byAgent[key] ?? [];
  const i = sends.findLastIndex((p) => p.landed === undefined && p.asked === true && queueKey(p.text) === queueKey(text));
  if (i >= 0) put(key, sends.filter((_, j) => j !== i), true);
}

/** omp had nothing left to pull back: what the host took and never listed reached the agent. */
export function settleQueued(key: string): void {
  const sends = useOutbox.getState().byAgent[key] ?? [];
  put(key, sends.filter((p) => p.state !== "sent" || p.landed !== undefined), true);
}

/** This device just sent the agent a message that its host neither lists as queued nor shows as delivered yet. */
export function sendOnItsWay(key: string, withinMs: number): boolean {
  return (useOutbox.getState().byAgent[key] ?? []).some((p) => p.landed === undefined && !p.seen && (p.state === "sending" || (p.state === "sent" && Date.now() - (p.sentAt ?? 0) < withinMs)));
}

// ---------------------------------------------------------------- across restarts

/** Takes in the messages an earlier run of the app kept: shown as not sent, for the user to send or drop. */
function adopt(): void {
  let kept: Kept[];
  try {
    kept = JSON.parse(drafts.get(STORE, "[]")) as Kept[];
  } catch {
    return;
  }
  for (const { key, ...send } of kept) {
    if (known.has(send.id)) continue;
    known.add(send.id);
    const failed: PendingSend = { ...send, images: [], state: "failed", sentAt: Date.now(), seen: false, error: { title: "Not sent yet", hint: "TeleFlock closed before it went out." } };
    put(key, [...(useOutbox.getState().byAgent[key] ?? []), failed].sort((a, b) => a.at - b.at), true);
    void hydrateDraftImages(imagesKey(send.id)).then(() => patch(send.id, { images: getDraftImages(imagesKey(send.id)) }));
  }
}

let started = false;

/** Reads what an earlier run left, and lets messages follow a resumed agent to its new id. Idempotent. */
export function startOutbox(): void {
  if (started) return;
  started = true;
  adopt();
  // The draft store may still find a newer copy of itself.
  useDrafts.subscribe((s, prev) => {
    if (s.drafts[STORE]?.v !== prev.drafts[STORE]?.v) adopt();
  });
  onAgentMoved((from, to) => {
    const { byAgent } = useOutbox.getState();
    const sends = byAgent[from];
    if (!sends) return;
    const next = { ...byAgent, [to]: [...sends, ...(byAgent[to] ?? [])] };
    delete next[from];
    useOutbox.setState({ byAgent: next });
    keep();
    pump(to);
  });
  onAgentsPruned((gone) => {
    for (const key of gone.flatMap((g) => g.keys)) if (useOutbox.getState().byAgent[key]) put(key, [], false);
  });
}
