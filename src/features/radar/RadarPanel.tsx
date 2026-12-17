import { ArrowDownToLine, EyeOff, GitMerge, MessageSquareShare, SquareArrowOutUpRight } from "lucide-react";
import { useMemo, useState } from "react";
import { type AgentView, type CoreState, core, parseAgentKey, useCore } from "@/core";
import { coreStore } from "@/core/store/store";
import { Button, cn, Spinner, toast } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { queueBlock } from "@/features/board/queueAll";
import { fixKey, startFix, useFixRuns } from "@/features/review/fix";
import { type DiffFile, parsePatch } from "@/features/review/diff/parse";
import { FileDiffView } from "@/features/session/tools/DiffBody";
import { describeError } from "@/features/workspace/shared/errors";
import { useHostQuery } from "@/features/workspace/shared/useHostQuery";
import type { AgentRadar, Collision, RadarEnd } from "./match";
import { fileRuns, hunksToShow, patchOf, type Range } from "./overlap";
import { tellText } from "./tell";

/*
 * The radar's popover (a bottom sheet on phones): a pair's files, both agents' hunks of the picked one
 * side by side, Tell both, Ignore this pair, Open the other agent; "main moved under you" with Rebase now.
 */

/** The agent a side stands for: its first agent still on the board. */
export function sideAgent(s: Pick<CoreState, "agents">, side: RadarEnd): AgentView | undefined {
  for (const key of side.agents) {
    const a = s.agents[key];
    if (a) return a;
  }
  return undefined;
}

/** A side's name: its agent's, else its folder's. */
export function sideName(s: Pick<CoreState, "agents">, side: RadarEnd): string {
  return sideAgent(s, side)?.name ?? side.path.split(/[\\/]/).filter(Boolean).pop() ?? side.path;
}

/** One side's change of the file: parsed, loading, or why it can't be read. */
interface SideDiff {
  file?: DiffFile;
  loading: boolean;
  error?: string;
}

/** One side's diff of the file, parsed (`git.diff` on its host, against its merge base as the radar reads it). */
function useSideDiff(side: RadarEnd, path: string): SideDiff {
  const q = useHostQuery(side.hostId, "git.diff", { cwd: side.path, path, context: 3 });
  const file = useMemo(() => {
    if (!q.data) return undefined;
    const files = parsePatch(q.data.patch);
    return files.find((f) => f.path === path || f.oldPath === path) ?? files[0];
  }, [q.data, path]);
  return { file, loading: q.loading && !q.data, error: q.error ? describeError(q.error).title : undefined };
}

function Side({ who, sub, diff, keep }: { who: string; sub?: string; diff: SideDiff; keep: number[] }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 items-baseline gap-1.5 px-0.5">
        <span className="truncate text-xs font-extrabold text-ink">{who}</span>
        {sub && <span className="truncate font-mono text-2xs text-mute-2">{sub}</span>}
      </div>
      <div className="min-h-16 overflow-hidden rounded-md well">
        {diff.file ? (
          diff.file.hunks.length > 0 ? (
            <FileDiffView file={{ path: diff.file.path, patch: patchOf(diff.file, keep), added: diff.file.added, removed: diff.file.removed, status: diff.file.status }} />
          ) : (
            <p className="p-3 text-2xs text-mute">{diff.file.binary ? "A binary file: it counts whole." : "No lines to show (a new or renamed file)."}</p>
          )
        ) : diff.loading ? (
          <div className="grid min-h-16 place-items-center">
            <Spinner size={14} />
          </div>
        ) : (
          <p className="p-3 text-2xs text-mute">{diff.error ?? "Its change isn't there any more."}</p>
        )}
      </div>
    </div>
  );
}

/** Sends one factual steer to each agent of the pair (`agent.prompt`, delivered after its current step). */
async function tellBoth(sends: { key: string; name: string; text: string }[]): Promise<void> {
  const state = coreStore.getState();
  const results = await Promise.all(
    sends.map(async (s) => {
      const blocked = queueBlock(state, s.key);
      if (blocked) return { ...s, error: blocked };
      const { hostId, agentId } = parseAgentKey(s.key);
      try {
        await core.host(hostId).call("agent.prompt", { agentId, text: s.text, images: [], delivery: "auto" });
        return { ...s, error: undefined };
      } catch (e) {
        return { ...s, error: describeError(e).title };
      }
    }),
  );
  const failed = results.filter((r) => r.error);
  if (failed.length === 0) toast({ title: `Told ${results.map((r) => r.name).join(" and ")}`, description: "Each got a note of what the other changes there.", status: "done", duration: 3200 });
  else
    toast({
      title: failed.length === results.length ? "Couldn't tell them" : `Told ${results.filter((r) => !r.error).map((r) => r.name).join(" and ")}`,
      description: failed.map((r) => `${r.name}: ${r.error}`).join(" · "),
      status: "error",
    });
}

function CollisionView({ agentKey, c }: { agentKey: string; c: Collision }) {
  const [picked, setPicked] = useState(c.files[0]?.path ?? "");
  const file = c.files.some((f) => f.path === picked) ? picked : (c.files[0]?.path ?? "");
  const hit = c.files.find((f) => f.path === file);
  const self = useCore((s) => s.agents[agentKey]);
  const other = useCore((s) => sideAgent(s, c.other));
  const otherName = useCore((s) => sideName(s, c.other));
  const otherHost = useCore((s) => (c.crossHost ? (s.profiles.find((p) => p.id === c.other.hostId)?.name ?? c.refs[1].host) : undefined));
  const selfHost = useCore((s) => (c.crossHost ? (s.profiles.find((p) => p.id === c.self.hostId)?.name ?? c.refs[0].host) : undefined));
  const mine = useSideDiff(c.self, file);
  const theirs = useSideDiff(c.other, file);
  const mineRuns = mine.file ? fileRuns(mine.file) : undefined;
  const theirRuns = theirs.file ? fileRuns(theirs.file) : undefined;
  const [busy, setBusy] = useState<"tell" | "ignore" | null>(null);
  const lines = c.kind === "lines";

  const tell = async () => {
    if (!self) return;
    const others = c.files.filter((f) => f.path !== file).map((f) => f.path);
    // the function around the change the note describes: its first hunk that meets the recipient's
    const section = (d: DiffFile | undefined, against: readonly Range[] | undefined) => (d ? d.hunks[hunksToShow(d, against, 1)[0] ?? 0]?.section : undefined);
    const otherKey = other?.key;
    if (!otherKey || !other) {
      toast({ title: `${otherName} isn't on the board any more`, status: "error" });
      return;
    }
    setBusy("tell");
    await tellBoth([
      {
        key: agentKey,
        name: self.name,
        text: tellText({ about: { name: other.name, branch: other.branch, host: otherHost }, kind: c.kind, file, ranges: theirRuns, section: section(theirs.file, mineRuns), others, more: c.more }),
      },
      {
        key: otherKey,
        name: other.name,
        text: tellText({ about: { name: self.name, branch: self.branch, host: selfHost }, kind: c.kind, file, ranges: mineRuns, section: section(mine.file, theirRuns), others, more: c.more }),
      },
    ]);
    setBusy(null);
  };

  const ignore = async () => {
    setBusy("ignore");
    const params = { a: c.refs[0], b: c.refs[1], kind: c.kind };
    const hosts = c.crossHost ? [c.self.hostId, c.other.hostId] : [c.self.hostId];
    const out = await Promise.allSettled(hosts.map((h) => core.host(h).call("radar.ignore", params)));
    setBusy(null);
    const failed = out.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed && out.every((r) => r.status === "rejected")) toast({ title: "Couldn't ignore the pair", description: describeError(failed.reason).title, status: "error" });
    else
      toast({
        title: `Ignoring ${self?.name ?? "this agent"} and ${otherName}`,
        description: lines ? "For every device, for 30 days or until a worktree is gone." : "For every device; it shows again if their lines meet.",
        status: "done",
        duration: 3600,
      });
  };

  return (
    <section className="flex flex-col gap-2.5">
      <header className="flex min-w-0 flex-col gap-0.5">
        <h3 className={cn("text-sm font-extrabold", lines ? "text-error-ink" : "text-warn-ink")}>
          {lines ? "⚠ Same lines as " : "≈ Same file as "}
          {otherName}
        </h3>
        <p className="text-2xs text-mute">
          {[other?.branch && `branch ${other.branch}`, otherHost ? `on ${otherHost}` : "another worktree here"].filter(Boolean).join(" · ")}
          {c.basesDiffer && " · forked from another commit, so its line numbers compare roughly"}
        </p>
      </header>
      {c.files.length > 1 && (
        <div className="flex flex-wrap gap-1" role="listbox" aria-label="Files both change">
          {c.files.map((f) => (
            <button
              key={f.path}
              type="button"
              role="option"
              aria-selected={f.path === file}
              onClick={() => setPicked(f.path)}
              className={cn(
                "focus-ring max-w-full truncate rounded-full px-2 py-0.5 font-mono text-2xs",
                f.path === file ? "bg-ink/12 text-ink" : "text-mute hover:bg-ink/6 hover:text-ink",
                f.lines && "font-bold",
              )}
            >
              {f.lines ? "⚠ " : "≈ "}
              {f.path}
            </button>
          ))}
          {c.more > 0 && <span className="px-1 py-0.5 text-2xs text-mute-2">+{c.more} more</span>}
        </div>
      )}
      {c.files.length === 1 && <p className="truncate font-mono text-xs text-ink-2">{file}</p>}
      <div className="flex flex-col gap-2 md:flex-row">
        <Side who={self?.name ?? "This agent"} sub={selfHost} diff={mine} keep={mine.file ? hunksToShow(mine.file, theirRuns) : []} />
        <Side who={otherName} sub={otherHost} diff={theirs} keep={theirs.file ? hunksToShow(theirs.file, mineRuns) : []} />
      </div>
      {hit && !hit.lines && lines && <p className="text-2xs text-mute">Their lines meet in another file; pick a ⚠ file to see where.</p>}
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" icon={<MessageSquareShare />} loading={busy === "tell"} disabled={busy !== null || !self} onClick={() => void tell()}>
          Tell both
        </Button>
        <Button size="sm" icon={<EyeOff />} loading={busy === "ignore"} disabled={busy !== null} onClick={() => void ignore()}>
          Ignore this pair
        </Button>
        {other && (
          <Button size="sm" variant="ghost" icon={<SquareArrowOutUpRight />} onClick={() => openAgent(other.key)}>
            Open {other.name}
          </Button>
        )}
      </div>
    </section>
  );
}

function UpstreamView({ agentKey, up }: { agentKey: string; up: NonNullable<AgentRadar["upstream"]> }) {
  const agent = useCore((s) => s.agents[agentKey]);
  const run = useFixRuns((s) => s.runs[fixKey(up.hostId, up.path)]);
  const n = up.files.length + up.more;
  const sending = run?.step === "sending" || run?.step === "resuming";
  return (
    <section className="flex flex-col gap-1.5 rounded-md bg-warn/8 p-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]">
      <h3 className="flex items-center gap-1.5 text-sm font-extrabold text-warn-ink">
        <ArrowDownToLine className="size-3.5" aria-hidden />
        Main moved under you
      </h3>
      <p className="text-xs text-ink-2">
        {n} of your file{n === 1 ? "" : "s"} changed upstream: {up.base} has {up.commits} new commit{up.commits === 1 ? "" : "s"} since this branch forked from it.
      </p>
      <p className="truncate font-mono text-2xs text-mute">
        {up.files.join(" · ")}
        {up.more > 0 && ` · +${up.more} more`}
      </p>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          icon={<GitMerge />}
          loading={sending}
          disabled={!agent || sending}
          onClick={() => agent && void startFix(up.hostId, up.path, "rebase", agent, undefined, { onto: up.base, why: "upstream", files: up.files })}
        >
          Rebase now
        </Button>
        {run?.step === "sent" && <span className="text-2xs text-mute">Asked {run.agentName} to rebase onto {up.base}</span>}
        {run?.step === "failed" && <span className="text-2xs text-error-ink">{run.error}</span>}
      </div>
    </section>
  );
}

/** Everything the radar has for one agent. */
export function RadarPanel({ agentKey, radar }: { agentKey: string; radar: AgentRadar }) {
  const [at, setAt] = useState(0);
  const names = useCore((s) => radar.collisions.map((c) => sideName(s, c.other)).join("\u0000"));
  const c = radar.collisions[Math.min(at, radar.collisions.length - 1)];
  return (
    <div className="flex flex-col gap-3">
      {radar.collisions.length > 1 && (
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Agents changing the same files">
          {radar.collisions.map((x, i) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              aria-selected={x === c}
              onClick={() => setAt(i)}
              className={cn("focus-ring rounded-full px-2 py-0.5 text-2xs font-bold", x === c ? "bg-ink/12 text-ink" : "text-mute hover:bg-ink/6 hover:text-ink")}
            >
              {x.kind === "lines" ? "⚠ " : "≈ "}
              {names.split("\u0000")[i]}
            </button>
          ))}
        </div>
      )}
      {c && <CollisionView key={c.id} agentKey={agentKey} c={c} />}
      {radar.upstream && <UpstreamView agentKey={agentKey} up={radar.upstream} />}
      <p className="text-2xs leading-snug text-mute-2">
        Live changes in both worktrees since each branch forked from the default branch, not pull requests. Lockfiles and generated files are left out (Settings → Collision radar).
      </p>
    </div>
  );
}
