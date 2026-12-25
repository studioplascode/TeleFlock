import { core, drafts, getHostStates, toApiError } from "@/core";
import type { AgentSpec, ApiError, BestOf, BestOfVariant, Started, WorktreeCreateParams } from "@/core/gen";
import { toast } from "@/design";
import { useBoard } from "@/features/board/boardStore";
import { describeError } from "../workspace/shared/errors";
import { AGENT_WAIT_MS, agentOn, answerLost, cameUp, hostOnline, type Launch, type LaunchSpec, launchWatched, leaveTo, LOST_WAIT_MS, nth, patchLaunch, startLaunch, useLaunches, whenHost } from "../workspace/shared/launches";
import { joining, runningVariants, unjudged } from "./bestOf";
import { cancelBestOf } from "./BestOfChip";
import { createdOn } from "./createdOn";
import type { FolderPick } from "./FolderBrowser";

/*
 * A fan-out from its launch on, as one of the launches (`workspace/shared/launches.ts`): a worktree with an agent per
 * variant, then the best of over them (`fanout.bestOf`). It worked once every variant runs; with some failed it is a
 * failed launch whose retry starts only those.
 */

/** Fewest variants of a fan-out, and fewest running ones a best of compares. */
export const MIN_VARIANTS = 2;
/** Between two launches: the rows visibly start one after another, and herdr isn't hit all at once. */
const STAGGER_MS = 180;

export type RowPhase = "queued" | "creating" | "starting" | "running" | "failed";

export interface Row {
  key: string;
  phase: RowPhase;
  params: WorktreeCreateParams;
  started?: Started;
  path?: string;
  error?: ApiError;
  /** Its answer never came: it may be up all the same, and runs once the host's board shows it. */
  lost?: boolean;
  /** What the variant runs (`provider/id`, `@role`; absent: the host default), for the best of's judge. */
  model?: string;
}

/** The best of: waiting for the variants to launch, being registered, registered, or refused. */
export interface BestState {
  judge: AgentSpec;
  phase: "waiting" | "registering" | "registered" | "failed";
  error?: string;
  /** tf-hostd's answer: the best of as it recorded it (waiting, or one recorded earlier as it is now). */
  best?: BestOf;
  /** Variants sent that it does not compare (its judge started before they ran). */
  left?: string[];
  /** The variant keys the last `fanout.bestOf` sent: a variant retried after Compare is sent once more, to join. */
  sent: string[];
}

export interface FanOutSent {
  repo: FolderPick;
  /** The fan-out's name: its branches, agents and board filter go by it. */
  slug: string;
  task: string;
  /** The Base select as it was; `base`: what is sent for it. */
  picked: string;
  base?: string;
  trust: boolean;
  rows: Row[];
  best: BestState | null;
  /** The host's workspaces before it: none of them is a variant's. */
  known: ReadonlySet<string>;
  /** The Dispatch draft the task came from, and its text then. */
  handoff?: { draftKey: string; text: string };
}

type FanOutLaunch = Launch<FanOutSent, null>;

const fanOutIn = (slot: string) => useLaunches.getState().launches[slot] as FanOutLaunch | undefined;

/** Changes the fan-out `slug` in `slot`, unless another took its place there. */
function change(slot: string, slug: string, next: (f: FanOutSent) => Partial<FanOutSent>): void {
  const f = fanOutIn(slot)?.form;
  if (f?.slug === slug) patchLaunch(slot, { form: { ...f, ...next(f) } });
}

/** Launches the `queued` rows of `form`. */
export function launchFanOut({ hostId, place, n, dialog, drafts: keys }: Pick<LaunchSpec<FanOutSent, null>, "hostId" | "place" | "n" | "dialog" | "drafts">, form: FanOutSent): void {
  const slot = nth(place, n);
  const { slug, rows, best } = form;
  const starting = rows.filter((r) => r.phase === "queued").length;
  startLaunch<FanOutSent, null>({
    hostId,
    place,
    n,
    dialog,
    drafts: keys,
    label: `Starting ${starting} agent${starting === 1 ? "" : "s"}`,
    what: slug,
    failed: `Couldn't start ${slug}`,
    names: rows.flatMap((r) => r.params.agent?.name ?? []),
    form,
    run: () => launchRows(slot, hostId, slug),
    agentOf: () => undefined,
    up: () => ({
      title: `All ${rows.length} agents of ${slug} are running`,
      description: best ? "Once they are done, a judge compares them." : undefined,
      action: { label: "Open the board", onClick: () => openFanOut(slug) },
    }),
    alone: () => compareRunning(slot),
  });
}

/** Launches the variants that failed again; `trust`: trusting the repository. */
export function retryFanOut(slot: string, trust: boolean): void {
  const l = fanOutIn(slot);
  if (l?.phase !== "failed") return;
  const trusted = l.form.trust || trust;
  const rows = l.form.rows.map((r): Row => (r.phase === "failed" ? { ...r, phase: "queued", params: { ...r.params, trust: trusted } } : r));
  launchFanOut(l, { ...l.form, trust: trusted, rows });
}

/** To the board, filtered to the fan-out's agents (its judge's branch included, once that starts). */
export function openFanOut(slug: string): void {
  useBoard.getState().setQ(slug);
  leaveTo({ name: "board" });
}

// ---------------------------------------------------------------- the variants

function setRow(slot: string, slug: string, key: string, patch: Partial<Row>): void {
  change(slot, slug, (f) => ({ rows: f.rows.map((r) => (r.key === key ? { ...r, ...patch } : r)) }));
  if (patch.phase === "running") keepBest(slot);
}

async function launchRows(slot: string, hostId: string, slug: string): Promise<null> {
  const queued = fanOutIn(slot)?.form.rows.filter((r) => r.phase === "queued") ?? [];
  await Promise.all(
    queued.map(async (row, i) => {
      await new Promise((r) => setTimeout(r, i * STAGGER_MS));
      await launchRow(slot, hostId, slug, row);
    }),
  );
  const f = fanOutIn(slot)?.form;
  if (!f) return null;
  const failed = f.rows.filter((r) => r.phase === "failed");
  // The Dispatch draft the task came from is out once a variant got it (the fan-out keeps its own until all run).
  if (failed.length < f.rows.length && f.handoff && drafts.get(f.handoff.draftKey) === f.handoff.text) drafts.clear(f.handoff.draftKey);
  const why = failed.find((r) => !r.lost) ?? failed[0];
  if (!why) return null;
  patchLaunch(slot, { failed: failed.length === f.rows.length ? `None of the ${f.rows.length} agents of ${slug} started` : `${failed.length} of ${f.rows.length} agents of ${slug} didn't start` });
  throw toApiError(why.error);
}

async function launchRow(slot: string, hostId: string, slug: string, row: Row): Promise<void> {
  const set = (patch: Partial<Row>) => setRow(slot, slug, row.key, patch);
  const online = hostOnline(hostId);
  const known = fanOutIn(slot)?.form.known ?? new Set<string>();
  set({ phase: "creating", error: undefined, lost: false });
  try {
    const { agent, path } = await core.host(hostId).call("worktree.create", row.params);
    if (!agent) return set({ phase: "running", path });
    set({ phase: "starting", started: agent, path });
    const up = await whenHost(hostId, (h) => agentOn(h, agent), AGENT_WAIT_MS);
    set({ phase: "running", started: { ...agent, agentId: up?.id ?? agent.agentId } });
  } catch (e) {
    // An earlier try whose answer never came may be what this one was refused for.
    const host = getHostStates()[hostId];
    const up = host && createdOn(host, row.params, known);
    if (up) return set({ phase: "running", started: up.agent, path: up.path });
    const lost = answerLost(e, online);
    set({ phase: "failed", error: toApiError(e), lost });
    if (!lost) return;
    void whenHost(hostId, (h) => createdOn(h, row.params, known), LOST_WAIT_MS).then((late) => {
      const l = fanOutIn(slot);
      if (!late || l?.form.slug !== slug || l.form.rows.find((r) => r.key === row.key)?.phase !== "failed") return;
      set({ phase: "running", started: late.agent, path: late.path, error: undefined, lost: false });
      if (fanOutIn(slot)?.form.rows.every((r) => r.phase === "running")) cameUp(slot, l.id, null);
    });
  }
}

// ---------------------------------------------------------------- the best of

/** Best ofs being registered, by host and fan-out: a second go joins the first. */
const registering = new Set<string>();

function setBest(slot: string, slug: string, next: (b: BestState) => BestState): void {
  change(slot, slug, (f) => ({ best: f.best && next(f.best) }));
}

/** Variants running now that the best of doesn't have yet and wasn't sent. */
export function joinsOf({ rows, slug, best }: Pick<FanOutSent, "rows" | "slug" | "best">): BestOfVariant[] {
  return best ? joining(runningVariants(rows, slug), best.best).filter((v) => !best.sent.includes(v.key)) : [];
}

/** The best of registers by itself once every variant runs, and again once variants retried after Compare run too, which tf-hostd adds to it while it waits. */
function keepBest(slot: string): void {
  const f = fanOutIn(slot)?.form;
  if (!f?.best) return;
  if (f.best.phase === "waiting" ? f.rows.every((r) => r.phase === "running") : f.best.phase === "registered" && joinsOf(f).length > 0) registerBest(slot);
}

/** No dialog shows the fan-out (any more): a best of still waiting for variants that failed compares the ones running, as its row said. */
export function compareRunning(slot: string): void {
  const l = fanOutIn(slot);
  if (l && l.phase !== "working" && l.form.best?.phase === "waiting") registerBest(slot);
}

/**
 * Registers the best of over the variants running now (`fanout.bestOf`). Its row shows what tf-hostd answered; a refusal
 * no dialog shows is a toast.
 */
export function registerBest(slot: string): void {
  const l = fanOutIn(slot);
  if (!l?.form.best) return;
  const { hostId } = l;
  const { repo, slug, task, base, trust, rows, best } = l.form;
  const key = `${hostId}\n${slug}`;
  const variants = runningVariants(rows, slug);
  if (registering.has(key) || variants.length < MIN_VARIANTS) return;
  registering.add(key);
  setBest(slot, slug, (b) => ({ ...b, phase: "registering", error: undefined, sent: variants.map((v) => v.key) }));
  core
    .host(hostId)
    .call("fanout.bestOf", { cwd: repo.path, slug, task, base, variants, trust, judge: best.judge })
    .then(
      (answer) => setBest(slot, slug, (b) => ({ ...b, phase: "registered", best: answer, left: unjudged(variants, answer) })),
      (e: unknown) => {
        const error = describeError(e).title;
        // A join refused (its judge is starting now) leaves the recorded best of without the retried variants.
        setBest(slot, slug, (b) => (b.best ? { ...b, phase: "registered", error, left: unjudged(variants, b.best) } : { ...b, phase: "failed", error }));
        if (!launchWatched(slot) || fanOutIn(slot)?.form.slug !== slug) toast({ title: `Best of ${slug} not started`, description: error, status: "error" });
      },
    )
    .finally(() => {
      registering.delete(key);
      keepBest(slot);
    });
}

export function cancelBest(slot: string): void {
  const l = fanOutIn(slot);
  const best = l?.form.best?.best;
  if (!best) return;
  void cancelBestOf(l.hostId, best).then((now) => now && setBest(slot, l.form.slug, (b) => ({ ...b, best: now })));
}
