import { ChevronRight, GitPullRequest } from "lucide-react";
import { type ReactNode, useContext } from "react";
import { navigate, useCore } from "@/core";
import type { ToolItem } from "@/core/gen";
import { cn } from "@/design";
import { SessionCtx } from "@/features/session/context";
import { forgeWords, SET_WORDS, setOfCall, setState } from "./model";
import { adviceLine } from "./request";
import { useAllSets } from "./SetRow";

/** The pull request numbers a `present_pull_requests` call named (numbers, `#12`, `!12`, or URLs). */
function namedPulls(args: unknown): number[] {
  const list: unknown = args && typeof args === "object" && "pulls" in args ? args.pulls : undefined;
  if (!Array.isArray(list)) return [];
  return list.map((p) => (typeof p === "number" ? p : Number(/(\d+)\/?$/.exec(String(p))?.[1]))).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * A finished `present_pull_requests` call (bridge 2.10.0) in the transcript: the set it presented
 * (of someone else's pull request: what the agent says of it), whose turn it is now (or that it is
 * merged), and Review, which opens it. A call whose set this app doesn't know (a host before 0.10.0,
 * the set gone) shows as the call it is (`fallback`).
 */
export function PullsCard({ item, fallback }: { item: ToolItem; fallback: ReactNode }) {
  const session = useContext(SessionCtx);
  const sessionId = useCore((s) => (session ? s.agents[session.key]?.omp?.sessionId : undefined));
  const sets = useAllSets();
  const set = session ? setOfCall(sets, { hostId: session.hostId, agentId: session.agentId, sessionId, callId: item.callId, pulls: namedPulls(item.args) }) : undefined;
  if (!set) return <>{fallback}</>;
  const state = setState(set);
  const waiting = state === "review";
  const w = forgeWords(set.forge);
  const numbers = set.numbers.map((n) => `${w.sigil}${n}`).join(" ");
  return (
    <button
      type="button"
      onClick={() => navigate({ name: "pulls", hostId: set.hostId, setId: set.id })}
      aria-label={`Review ${set.title}: ${set.numbers.length} ${w.noun}s`}
      className={cn(
        "group focus-ring pressable flex w-full min-w-0 items-center gap-3 rounded-[16px] bg-[linear-gradient(135deg,color-mix(in_srgb,var(--color-accent)_9%,var(--color-bg-deep)),color-mix(in_srgb,var(--color-bg-deep)_92%,transparent))] px-3 py-2.5 text-left shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_24%,var(--color-line))] hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_45%,var(--color-line))] max-md:gap-2.5 max-md:px-2.5 max-md:py-2",
      )}
    >
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-[12px] max-md:size-9", waiting ? "bg-sun/14 text-sun-1" : "bg-accent/14 text-accent-ink")} aria-hidden>
        <GitPullRequest className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-bold text-ink">{set.title}</span>
        <span className="block truncate text-[11.5px] font-semibold text-mute-2 tabular">
          {set.repo} · {set.request ? `by @${set.request.author} · ${adviceLine(set) ?? ""}` : numbers}
          {set.version > 1 ? ` · v${set.version}` : ""}
        </span>
      </span>
      <span className={cn("flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-bold", waiting ? "bg-sun/14 text-sun-1" : "bg-ink/[0.06] text-ink-2 group-hover:bg-accent/15 group-hover:text-accent-hi")}>
        {waiting ? "Review" : SET_WORDS[state]}
        <ChevronRight className="size-3.5" />
      </span>
    </button>
  );
}
