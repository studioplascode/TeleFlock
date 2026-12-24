import { Ban, Check, CircleDashed, ExternalLink, MinusCircle, X } from "lucide-react";
import type { CheckBucket, Forge, PullCheck, PullRequest } from "@/core/gen";
import { cn, formatElapsed } from "@/design";
import { openLink } from "@/core";
import { checksByStage, ciWords, sortChecks } from "./model";

const ICON: Record<CheckBucket, { icon: typeof Check; tone: string; label: string }> = {
  pass: { icon: Check, tone: "bg-done/14 text-done", label: "Passed" },
  fail: { icon: X, tone: "bg-error/14 text-error", label: "Failed" },
  pending: { icon: CircleDashed, tone: "bg-accent/14 text-accent-ink", label: "Running" },
  skipping: { icon: MinusCircle, tone: "bg-ink/8 text-mute", label: "Skipped" },
  cancel: { icon: Ban, tone: "bg-warn/14 text-warn", label: "Cancelled" },
};

function duration(c: PullCheck): string | undefined {
  if (!c.startedAt) return undefined;
  if (!c.completedAt) return "running";
  return formatElapsed(Math.max(0, c.completedAt - c.startedAt));
}

/** One check: its state, name and workflow (a GitLab job's stage), how long it took, a link to its log. */
function CheckRow({ c, stage = true }: { c: PullCheck; stage?: boolean }) {
  const meta = ICON[c.bucket];
  const Icon = meta.icon;
  const took = duration(c);
  return (
    <li className="flex min-w-0 items-center gap-2.5 py-1.5">
      <span className={cn("grid size-5 shrink-0 place-items-center rounded-[6px] [&_svg]:size-3", meta.tone, c.bucket === "pending" && "[&_svg]:animate-spin [&_svg]:[animation-duration:2.4s]")} title={`${meta.label} · ${c.state}`}>
        <Icon strokeWidth={3} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-semibold text-ink">{c.name}</span>
        {c.workflow && stage && <span className="truncate text-2xs text-mute-2">{c.workflow}</span>}
      </span>
      {took && <span className="shrink-0 text-2xs text-mute tabular">{took}</span>}
      {c.url && (
        <button type="button" onClick={() => openLink(c.url as string)} className="focus-ring relative flex shrink-0 touch-hit-tight items-center gap-1 rounded-xs px-1.5 py-0.5 text-2xs font-semibold text-accent-ink hover:bg-accent/10" title={c.url}>
          Log <ExternalLink className="size-3" />
        </button>
      )}
    </li>
  );
}

/**
 * A pull request's checks, failures first; `limit` shows that many and says how many more there
 * are. All of a GitLab merge request's pipeline jobs show by stage, in the pipeline's order.
 */
export function PullChecks({ pr, limit, onMore, forge }: { pr: PullRequest; limit?: number; onMore?: () => void; forge?: Forge }) {
  const all = sortChecks(pr.checks);
  if (!all.length) return <p className="text-xs text-mute">{forge === "gitlab" ? "No pipeline ran on this merge request's head." : "No checks ran on this pull request's head."}</p>;
  if (forge === "gitlab" && !limit)
    return (
      <div className="flex flex-col gap-3">
        {checksByStage(pr.checks).map((s) => (
          <section key={s.stage} className="flex flex-col" aria-label={s.stage || "Jobs"}>
            {s.stage && <span className="kicker">{s.stage}</span>}
            <ul className="flex flex-col divide-y divide-line">
              {s.checks.map((c) => (
                <CheckRow key={`${c.workflow ?? ""}\u0000${c.name}`} c={c} stage={false} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    );
  const shown = limit ? all.slice(0, limit) : all;
  return (
    <div className="flex flex-col">
      <ul className="flex flex-col divide-y divide-line">
        {shown.map((c) => (
          <CheckRow key={`${c.workflow ?? ""}\u0000${c.name}`} c={c} />
        ))}
      </ul>
      {shown.length < all.length && (
        <button type="button" onClick={onMore} className="focus-ring mt-1 self-start rounded-xs px-1 text-2xs font-semibold text-accent-ink hover:underline">
          {all.length - shown.length} more · {ciWords(pr)}
        </button>
      )}
    </div>
  );
}
