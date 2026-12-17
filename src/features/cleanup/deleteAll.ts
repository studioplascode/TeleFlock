import { forgeWords, prForge } from "@/core/forge";
import type { ApiError, CleanupDiscard, CleanupExpect, CleanupPlan, CleanupPlanAgent, CleanupReport, CleanupWorktree, HerdrState } from "@/core/gen";
import { expectOf } from "./background";

/*
 * A group's "Delete all" (hosts ≥ 0.10.0, `CleanupReport.deleteAll`): every worktree of an agent, an automation or a
 * repository, whatever its state. The host says what each one is right now (`cleanup.plan`); this turns that into
 * what the confirm lists (what goes with each worktree, and the totals) and what each removal sends (`expect`, and
 * `discard`: what the user confirmed losing). Pure, so the page and its tests agree.
 */

/** The host deletes a whole group whatever its state: `cleanup.plan`, and `cleanup.remove` with `discard`. */
export function deletesAll(report: CleanupReport | undefined): boolean {
  return report?.deleteAll === true;
}

/** Something that goes with a worktree, as the confirm says it. */
export interface Loss {
  kind: "agent" | "dirty" | "orphan" | "locked" | "missing" | "ignored" | "unpushed" | "workspace" | "cards" | "reused" | "pr";
  text: string;
  /** Lost for good, or someone's work stops: the confirm asks a second time for these. */
  grave: boolean;
}

/** One worktree a "Delete all" removes. */
export interface Doomed {
  /** Its row as the host saw it just now. */
  worktree: CleanupWorktree;
  /** The agents on the board in it: stopped first. */
  agents: CleanupPlanAgent[];
  /** What goes with it, the gravest first. */
  losses: Loss[];
}

export interface DeleteAllTotals {
  worktrees: number;
  /** Bytes of the ones whose size is known. */
  bytes: number;
  /** A size is unknown or a lower bound. */
  partial: boolean;
  /** Uncommitted changes and the worktrees that have them; worktrees whose changes git couldn't tell. */
  dirty: number;
  dirtyIn: number;
  dirtyUnknown: number;
  /** Commits not pushed and the worktrees that have them (they stay on the branches). */
  unpushed: number;
  unpushedIn: number;
  /** Detached HEADs whose commits are on no branch. */
  orphans: number;
  /** Worktrees with files git ignores in them. */
  ignoredIn: number;
  /** Agents stopped first. */
  agents: number;
  locked: number;
  /** Folders already gone: only git's records go. */
  missing: number;
  /** herdr workspaces that close with them. */
  workspaces: number;
}

export interface DeleteAllPlan {
  items: Doomed[];
  /** Asked for but not deleted here, and why: a main checkout, no linked worktree, another repository's checkout now. */
  left: { path: string; why: string }[];
  /** Already gone: git no longer lists them. */
  gone: string[];
  totals: DeleteAllTotals;
  /** Something is lost for good or someone's work stops ({@link Loss.grave}): the confirm asks twice. */
  grave: boolean;
}

/** A worktree as the page names it: its branch, else its folder. */
export function worktreeName(w: Pick<CleanupWorktree, "branch" | "path">): string {
  return w.branch ?? w.path.split(/[\\/]/).filter(Boolean).pop() ?? w.path;
}

/** "1 worktree", "3 worktrees". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const STATE_WORDS: Record<HerdrState, string> = { working: "working", blocked: "waiting for you", idle: "idle", done: "done", unknown: "running" };

/**
 * What goes with one worktree, the gravest first: its agents stopped, uncommitted changes, commits on no branch, its
 * lock, git's record of a folder already gone; then files git ignores (`ignored`: the host's first few, `more` beyond;
 * undefined: unknown), commits not pushed (they stay on its branch), its herdr workspace, done cards that ran in it
 * (`cards`: their names), an automation's own worktree, an open pull request.
 */
export function lossesOf(w: CleanupWorktree, agents: readonly CleanupPlanAgent[], ignored?: readonly string[], more = 0, cards: readonly string[] = []): Loss[] {
  const out: Loss[] = [];
  for (const a of agents) out.push({ kind: "agent", text: `stops ${a.name} (${STATE_WORDS[a.state]})`, grave: true });
  if (!w.missing) {
    if (w.dirty === undefined) out.push({ kind: "dirty", text: "uncommitted changes unknown (git didn't answer in time)", grave: true });
    else if (w.dirty > 0) out.push({ kind: "dirty", text: plural(w.dirty, "uncommitted change"), grave: true });
  }
  if (w.orphanCommits) out.push({ kind: "orphan", text: `commits on no branch (detached at ${w.head ?? "?"})`, grave: true });
  if (w.locked !== undefined) out.push({ kind: "locked", text: w.locked ? `locked: ${w.locked}` : "locked", grave: true });
  if (w.missing) out.push({ kind: "missing", text: "folder already gone: git's record of it goes", grave: true });
  if (ignored && ignored.length > 0) out.push({ kind: "ignored", text: `files git ignores: ${ignored.join(", ")}${more > 0 ? ` +${more}` : ""}`, grave: false });
  if ((w.unpushed ?? 0) > 0) out.push({ kind: "unpushed", text: `${plural(w.unpushed ?? 0, "commit")} not pushed (kept on ${w.branch ?? "its branch"})`, grave: false });
  if (w.workspaceId) out.push({ kind: "workspace", text: "its herdr workspace closes", grave: false });
  if (cards.length > 0) out.push({ kind: "cards", text: `${cards.join(", ")} leave${cards.length === 1 ? "s" : ""} Done`, grave: false });
  if (w.automationInUse && w.automation) out.push({ kind: "reused", text: `“${w.automation}” makes it again on its next run`, grave: false });
  if (w.pr?.state === "OPEN") {
    const f = forgeWords(prForge(w.pr));
    out.push({ kind: "pr", text: `${f.short} ${f.ref(w.pr.number)} stays open`, grave: false });
  }
  return out;
}

/**
 * The host's plan of a group (`cleanup.plan`) as the confirm lists it: what goes, what is left out and why, what is gone
 * already, and the totals. `cardsOf` names the done cards that leave the board with a worktree.
 */
export function planDeleteAll(plan: CleanupPlan, cardsOf: (w: CleanupWorktree) => string[] = () => []): DeleteAllPlan {
  const items: Doomed[] = [];
  const left: DeleteAllPlan["left"] = [];
  const gone: string[] = [];
  const t: DeleteAllTotals = { worktrees: 0, bytes: 0, partial: false, dirty: 0, dirtyIn: 0, dirtyUnknown: 0, unpushed: 0, unpushedIn: 0, orphans: 0, ignoredIn: 0, agents: 0, locked: 0, missing: 0, workspaces: 0 };
  for (const p of plan.worktrees) {
    if (p.error) {
      left.push({ path: p.path, why: whyNot(p.path, p.error) });
      continue;
    }
    if (p.gone || !p.worktree) {
      gone.push(p.path);
      continue;
    }
    const w = p.worktree;
    items.push({ worktree: w, agents: p.agents, losses: lossesOf(w, p.agents, p.ignored, p.ignoredMore, cardsOf(w)) });
    t.worktrees += 1;
    t.bytes += w.size ?? 0;
    if ((w.size === undefined && !w.missing) || w.sizePartial) t.partial = true;
    if (!w.missing && w.dirty === undefined) t.dirtyUnknown += 1;
    if ((w.dirty ?? 0) > 0) {
      t.dirty += w.dirty ?? 0;
      t.dirtyIn += 1;
    }
    if ((w.unpushed ?? 0) > 0) {
      t.unpushed += w.unpushed ?? 0;
      t.unpushedIn += 1;
    }
    if (w.orphanCommits) t.orphans += 1;
    if ((p.ignored?.length ?? 0) > 0) t.ignoredIn += 1;
    t.agents += p.agents.length;
    if (w.locked !== undefined) t.locked += 1;
    if (w.missing) t.missing += 1;
    if (w.workspaceId) t.workspaces += 1;
  }
  return { items, left, gone, totals: t, grave: items.some((d) => d.losses.some((l) => l.grave)) };
}

/**
 * The totals as the confirm's lead says them: what is lost for good or stops (`grave`, the gravest first), then what
 * else goes or stays (`also`).
 */
export function totalsWords(t: DeleteAllTotals): { grave: string[]; also: string[] } {
  const grave: string[] = [];
  const also: string[] = [];
  if (t.agents > 0) grave.push(`${plural(t.agents, "agent")} stopped`);
  if (t.dirty > 0) grave.push(`${plural(t.dirty, "uncommitted change")} in ${plural(t.dirtyIn, "worktree")}`);
  if (t.dirtyUnknown > 0) grave.push(`unknown changes in ${plural(t.dirtyUnknown, "worktree")}`);
  if (t.orphans > 0) grave.push(`commits on no branch in ${plural(t.orphans, "detached worktree")}`);
  if (t.locked > 0) grave.push(plural(t.locked, "locked worktree"));
  if (t.missing > 0) grave.push(`${plural(t.missing, "folder")} already gone (git's record goes)`);
  if (t.ignoredIn > 0) also.push(`files git ignores in ${plural(t.ignoredIn, "worktree")}`);
  if (t.workspaces > 0) also.push(`${plural(t.workspaces, "herdr workspace")} closed`);
  if (t.unpushed > 0) also.push(`${plural(t.unpushed, "commit")} not pushed stay on their branches`);
  return { grave, also };
}

/** What one removal of a "Delete all" confirms losing (`CleanupRemoveParams.discard`). */
export function discardOf(d: Doomed): CleanupDiscard {
  const w = d.worktree;
  return { dirty: w.missing ? undefined : w.dirty, orphanCommits: w.orphanCommits, locked: w.locked !== undefined, missing: w.missing, agents: d.agents.map((a) => a.agentId) };
}

/** What the confirm showed of a worktree (`expect`); it was not chosen for a pull request or as stale, so neither is asked again. */
export function expectForAll(w: CleanupWorktree): CleanupExpect {
  return { ...expectOf(w), pr: undefined };
}

/**
 * Why the host did not delete a worktree, for a line that names it already: "changed since you confirmed: …" (its path
 * left out), else the host's words and hint.
 */
export function whyNot(path: string, err: ApiError): string {
  const rest = err.message.startsWith(path) ? err.message.slice(path.length) : undefined;
  const message = rest !== undefined && /^(:| changed since)/.test(rest) ? rest.replace(/^[\s:]+/, "") : err.message;
  return err.code === "worktree_changed" || err.code === "not_missing" || !err.hint ? message : `${message} — ${err.hint}`;
}

/** One worktree's result of a "Delete all". */
export interface DeleteAllResult {
  doomed: Doomed;
  /** Gone (deleted, or its record dropped); else why not. */
  ok: boolean;
  why?: string;
}

export interface DeleteAllOutcome {
  results: DeleteAllResult[];
  left: DeleteAllPlan["left"];
  gone: string[];
}

/** The outcome in a line: "Deleted all 7 worktrees, 4.2 GB freed", "Deleted 5 of 7 worktrees". `size` formats bytes. */
export function outcomeTitle(o: DeleteAllOutcome, size: (bytes: number) => string): string {
  const done = o.results.filter((r) => r.ok);
  const freed = done.reduce((n, r) => n + (r.doomed.worktree.missing ? 0 : (r.doomed.worktree.size ?? 0)), 0);
  const tail = freed > 0 ? `, ${size(freed)} freed` : "";
  if (done.length === o.results.length) return `Deleted ${o.results.length === 1 ? "the worktree" : `all ${o.results.length} worktrees`}${tail}`;
  return `Deleted ${done.length} of ${plural(o.results.length, "worktree")}${tail}`;
}
