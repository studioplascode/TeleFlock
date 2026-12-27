import { Bot, ExternalLink, FolderGit2, GitBranch, GitPullRequest, Lock, Recycle, Trash2 } from "lucide-react";
import { navigate, useCore } from "@/core";
import { type ForgeWords, forgeWords, prForge } from "@/core/forge";
import type { CleanupOwner, CleanupWorktree, Forge, WorktreeUse } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, Chip, Tooltip, cn } from "@/design";
import type { Status } from "@/design/tokens";
import { openExternal } from "@/features/hosts/ConnStatusCard";
import { tildify } from "@/features/workspace/shared/paths";
import { HOLD_WORDS } from "./actions";
import { type Verdict, type WorktreeKind, ago } from "./classify";
import { OWNER_STATE, ownerLabel } from "./groups";
import { folderName, prunedLine, rebuildableBytes, showsRebuildable } from "./rebuild";

/** What `activeAt` was, for the "used" tooltip. */
const USE_WORDS: Record<WorktreeUse, string> = {
  agent: "an agent or one of its subagents worked in it",
  git: "a commit or checkout made in it",
  files: "its uncommitted changes were written",
};

type KindWords = Record<WorktreeKind, { label: string; tone: "neutral" | "accent" | "merged" | Status; about: string }>;

/** The chip of each kind, in the words of the worktree's forge (a GitLab repository's merge requests). */
function kindWords(w: ForgeWords): KindWords {
  return {
    merged: { label: "Merged", tone: "merged", about: `Its ${w.noun} is merged` },
    closed: { label: "Closed", tone: "idle", about: `Its ${w.noun} was closed without merging` },
    missing: { label: "Folder gone", tone: "idle", about: "The checkout folder no longer exists; only git's record of it is left" },
    stale: { label: "Stale", tone: "review", about: `No ${w.noun}, not open anywhere, untouched for a while` },
    open: { label: `${w.short} open`, tone: "accent", about: `Its ${w.noun} is open` },
    active: { label: "In use", tone: "neutral", about: "Open in herdr, an agent is in it, or it was used recently" },
    busy: { label: "Agent working", tone: "running", about: "An agent is working or waiting for you in it: it is never removed then" },
  };
}

const KIND: Record<Forge, KindWords> = { github: kindWords(forgeWords("github")), gitlab: kindWords(forgeWords("gitlab")) };

/**
 * The forge of the repository at `root` as the board knows it (`RepoInfo.forge` of a workspace in it, hosts
 * ≥ 0.10.0), so a worktree without a merge request still says MR on GitLab.
 */
export function useRepoForge(hostId: string, root: string | undefined): Forge | undefined {
  return useCore((s) => (root ? s.hosts[hostId]?.state.workspaces.find((x) => x.repo?.forge && x.repo.root === root)?.repo?.forge : undefined));
}

function prLine(w: CleanupWorktree, now: number, words: ForgeWords): { text: string; url?: string } {
  if (w.pr) {
    const when = w.pr.closedAt ? ` ${ago(now - w.pr.closedAt)}` : "";
    const state = w.pr.state === "MERGED" ? `merged${when}` : w.pr.state === "CLOSED" ? `closed${when}` : w.pr.draft ? "draft" : "open";
    return { text: `${words.ref(w.pr.number)} ${state}`, url: w.pr.url };
  }
  if (w.prError) return { text: `${words.short} unknown` };
  if (w.prCheckedAt !== undefined) return { text: `no ${words.short}` };
  return { text: w.branch ? `${words.short} …` : "detached" };
}

/** One linked worktree: what it is, its facts, and its own Delete. */
export function WorktreeRow({
  hostId,
  worktree: w,
  verdict,
  home,
  now,
  onDelete,
  removing,
  liveAgent,
  repo,
  inGroup,
  owner,
  wait,
  forgetOff,
  inAutomation,
  onPrune,
  pruneOff,
}: {
  hostId: string;
  worktree: CleanupWorktree;
  verdict: Verdict;
  home?: string;
  now: number;
  onDelete(): void;
  /** Its removal is in progress (its own, or a bulk action's). */
  removing: boolean;
  /** The agent the row names (its owner, else its last agent) is on the board: it can be opened. */
  liveAgent: boolean;
  /** Its repository's name, shown when worktrees of several repositories are listed together. */
  repo?: string;
  /** Listed under its agent: the row names the subagents that worked in it, not the agent. */
  inGroup?: boolean;
  /** The main agent it belongs to (hosts ≥ 0.9.0); older hosts name their last agent instead. */
  owner?: CleanupOwner;
  /** Why its Delete waits: the report shown is this device's copy from before the visit, or the host is offline. */
  wait?: string;
  /**
   * Why Forget is off for a folder that is gone: the host's tf-hostd predates `forget`, so it could delete a
   * folder that came back instead of forgetting it. `wait` comes first.
   */
  forgetOff?: string;
  /** Listed under the automation that made it: the row doesn't name it again, only marks its own worktree. */
  inAutomation?: boolean;
  /**
   * Prune its rebuildable folders (hosts ≥ 0.10.0): the row shows "4.2 GB rebuildable" with Prune while it is idle and
   * they are big, and what makes them again once pruned. Absent on older hosts.
   */
  onPrune?(): void;
  /** Why Prune waits: a prune runs on the host (one at a time). `wait` comes first. */
  pruneOff?: string;
}) {
  const repoForge = useRepoForge(hostId, w.repoRoot);
  const words = forgeWords(prForge(w.pr) ?? repoForge);
  const kind = KIND[words.forge][verdict.kind];
  const pr = prLine(w, now, words);
  const idle = w.activeAt ?? w.createdAt;
  const changes =
    w.dirty === undefined ? (w.missing ? null : "changes unknown") : w.dirty > 0 ? `${w.dirty} uncommitted change${w.dirty === 1 ? "" : "s"}` : "clean";
  const subagents = w.owner?.subagents ?? [];
  const agent = owner || inGroup ? undefined : w.lastAgent;
  const off = wait ?? (w.missing ? forgetOff : undefined);
  const canDelete = !w.busy && w.locked === undefined && off === undefined;
  const rebuildable = onPrune && showsRebuildable(w) ? w.rebuildable : undefined;
  const pruned = onPrune && !w.missing ? w.pruned : undefined;
  const why = w.busy ? HOLD_WORDS.busy : w.locked !== undefined ? `Locked${w.locked ? `: ${w.locked}` : ""}. Unlock it first (git worktree unlock).` : off;
  // Two lines at most, never cut to one: the folders and what makes them again are the point of it. Phones give it the
  // row's whole width (below), desktops its main column.
  const prunedNote = pruned && (
    <span
      className="flex min-w-0 items-start gap-1.5 text-xs text-mute"
      title={`Pruned ${ago(now - pruned.at)}: ${pruned.folders.map((f) => `${folderName(f.path)} (${formatBytes(f.bytes)}${f.rebuild ? `, ${f.rebuild} makes it again` : ""})`).join(", ")}`}
    >
      <Recycle className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="line-clamp-2 min-w-0">
        Pruned {formatBytes(pruned.bytes)} {ago(now - pruned.at)} · {prunedLine(pruned)}
      </span>
    </span>
  );
  return (
    <li className={cn("flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3 max-md:px-3.5", removing && "opacity-50")}>
      <Tooltip content={kind.about}>
        <span className="mt-0.5 flex w-[104px] shrink-0 max-md:w-auto">
          <Chip tone={kind.tone} className="justify-center">
            {kind.label}
          </Chip>
        </span>
      </Tooltip>
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="size-3.5 shrink-0 text-mute" aria-hidden />
          <span className="min-w-0 truncate font-mono text-sm font-bold text-ink">{w.branch ?? `detached at ${w.head ?? "?"}`}</span>
          {w.workspaceId && (
            <span className="shrink-0 rounded-full bg-ink/6 px-1.5 text-2xs font-semibold text-mute" title="Open as a herdr workspace">
              open
            </span>
          )}
          {repo && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ink/6 px-1.5 text-2xs font-semibold text-mute" title="Repository">
              <FolderGit2 className="size-3" aria-hidden />
              {repo}
            </span>
          )}
          {w.automationKind === "dedicated" && (
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 text-2xs font-semibold",
                w.automationInUse ? "bg-accent/14 text-accent-ink" : "bg-ink/6 text-mute",
              )}
              title={
                w.automationInUse
                  ? "The automation's own worktree: every run works in it, so bulk actions leave it alone. Deleted on its own, the next run makes it again."
                  : "The automation's own worktree before it switched to another mode or folder: no run uses it any more."
              }
            >
              {w.automationInUse ? "reused by every run" : "former own worktree"}
            </span>
          )}
        </div>
        <span className="min-w-0 truncate font-mono text-2xs text-mute-2" title={w.path}>
          {tildify(w.path, home)}
        </span>
        {inGroup
          ? subagents.length > 0 && (
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-mute" title="Subagents of this agent that worked in it">
                <Bot className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 truncate">
                  via subagent{subagents.length === 1 ? "" : "s"} <span className="font-semibold text-ink-2">{subagents.join(", ")}</span>
                </span>
              </div>
            )
          : owner && (
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-mute">
                <Bot className="size-3.5 shrink-0" aria-hidden />
                {liveAgent && owner.agentId ? (
                  <button
                    type="button"
                    className="relative flex min-w-0 shrink-0 touch-hit-tight rounded-sm text-left font-semibold text-ink-2 focus-ring hover:text-ink hover:underline"
                    onClick={() => navigate({ name: "agent", hostId, agentId: owner.agentId as string })}
                  >
                    <span className="truncate">{ownerLabel(owner)}</span>
                  </button>
                ) : (
                  <span className="min-w-0 truncate font-semibold text-ink-2">{ownerLabel(owner)}</span>
                )}
                {owner.name && owner.title && <span className="min-w-0 truncate">{owner.title}</span>}
                <span className="shrink-0 text-mute-2">
                  · {OWNER_STATE[owner.state]}
                  {subagents.length > 0 && ` · via ${subagents.join(", ")}`}
                </span>
              </div>
            )}
        {agent && (
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-mute">
            <Bot className="size-3.5 shrink-0" aria-hidden />
            {liveAgent && agent.agentId ? (
              <button
                type="button"
                className="relative flex min-w-0 touch-hit-tight rounded-sm text-left font-semibold text-ink-2 focus-ring hover:text-ink hover:underline"
                onClick={() => navigate({ name: "agent", hostId, agentId: agent.agentId as string })}
              >
                <span className="truncate">{agent.name}</span>
              </button>
            ) : (
              agent.name && <span className="shrink-0 font-semibold text-ink-2">{agent.name}</span>
            )}
            {agent.title && <span className="min-w-0 truncate">{agent.title}</span>}
            <span className="shrink-0 text-mute-2">· {ago(now - agent.at)}</span>
          </div>
        )}
        {w.automation && !inAutomation && (
          <span className="text-2xs text-mute-2">
            {w.automationKind === "dedicated" ? "own worktree of the automation" : "made by the automation"} “{w.automation}”
          </span>
        )}
        {prunedNote && <div className="max-md:hidden">{prunedNote}</div>}
      </div>
      {prunedNote && <div className="w-full md:hidden">{prunedNote}</div>}
      <div className="flex w-56 shrink-0 flex-col gap-0.5 text-xs text-mute max-md:w-full">
        <span className="flex min-w-0 items-center gap-1.5">
          <GitPullRequest className="size-3.5 shrink-0" aria-hidden />
          {pr.url ? (
            <button type="button" className="relative inline-flex min-w-0 touch-hit-tight items-center gap-1 rounded-sm font-semibold text-ink-2 focus-ring hover:underline" onClick={() => openExternal(pr.url as string)} title={w.pr?.title}>
              <span className="truncate">{pr.text}</span>
              <ExternalLink className="size-3 shrink-0" aria-hidden />
            </button>
          ) : (
            <span title={w.prError}>{pr.text}</span>
          )}
        </span>
        <span>
          {w.createdAt !== undefined && <>created {ago(now - w.createdAt)}</>}
          {idle !== undefined && w.activeAt !== undefined && (
            <span title={w.activeBy ? `Last use: ${USE_WORDS[w.activeBy]}` : undefined}>
              {w.createdAt !== undefined && " · "}used {ago(now - idle)}
            </span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5">
          {changes && <span className={cn((w.dirty ?? 0) > 0 && "font-semibold text-warn")}>{changes}</span>}
          {(w.unpushed ?? 0) > 0 && <span>· {w.unpushed} unpushed</span>}
          {w.orphanCommits && <span className="font-semibold text-warn">· commits on no branch</span>}
          {w.locked !== undefined && (
            <span className="inline-flex items-center gap-1 font-semibold text-ink-2" title={w.locked || undefined}>
              <Lock className="size-3" aria-hidden /> locked
            </span>
          )}
        </span>
        {rebuildable && (
          <span className="flex min-w-0 items-center gap-1.5">
            <Tooltip
              content={`${rebuildable.folders.map((f) => `${folderName(f.path)} ${formatBytes(f.bytes)}${f.rebuild ? ` (${f.rebuild})` : ""}`).join(", ")}${rebuildable.more > 0 ? `, ${rebuildable.more} more` : ""}: a build or an install makes them again.`}
            >
              <span className="inline-flex min-w-0 items-center gap-1 font-semibold text-ink-2">
                <Recycle className="size-3.5 shrink-0 text-accent-ink" aria-hidden />
                <span className="truncate tabular">
                  {rebuildable.partial ? "≥ " : ""}
                  {formatBytes(rebuildableBytes(w))} rebuildable
                </span>
              </span>
            </Tooltip>
            <button
              type="button"
              disabled={wait !== undefined || pruneOff !== undefined || removing}
              title={wait ?? pruneOff ?? "Delete just these folders, keep the worktree (shows exactly what goes first)"}
              onClick={onPrune}
              className="shrink-0 rounded-full bg-accent/12 px-2 py-px text-2xs font-bold text-accent-ink pressable focus-ring hover:bg-accent/20 disabled:opacity-45"
            >
              Prune…
            </button>
          </span>
        )}
      </div>
      <div className="flex w-[148px] shrink-0 items-center justify-end gap-2 max-md:w-full max-md:justify-between">
        <span className="font-mono text-xs text-ink-2 tabular" title={w.sizePartial ? "Still counting: at least this much" : "Space it takes on disk"}>
          {w.missing ? "—" : w.size !== undefined ? `${w.sizePartial ? "≥ " : ""}${formatBytes(w.size)}` : "…"}
        </span>
        <Tooltip content={why ?? (w.missing ? "Drop git's record of it (the branch stays)" : "Delete the checkout folder (asks first; the branch stays)")}>
          <span>
            <Button size="sm" variant="danger" icon={w.missing ? <FolderGit2 /> : <Trash2 />} disabled={!canDelete || removing} onClick={onDelete}>
              {w.missing ? "Forget" : "Delete"}
            </Button>
          </span>
        </Tooltip>
      </div>
    </li>
  );
}
