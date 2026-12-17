import { GitPullRequest } from "lucide-react";
import { navigate, useCore } from "@/core";
import { Chip, cn, formatAge, useNow } from "@/design";
import { collectSets, countWords, forgeWords, type HostSet, hostReviewsPulls, sameSets } from "./model";

/*
 * The light parts the Inbox, the sidebar and the transcript share with the Pull requests page:
 * every host's sets, and one set as a row.
 */

/** Every host's sets as the lists show them (`HostInfo.pulls`). */
export function useAllSets(): HostSet[] {
  return useCore((s) => collectSets(s.hosts, s.profiles.map((p) => p.id)), sameSets);
}

/**
 * The sidebar's Pull requests entry: how many sets wait for the user's review on every host, or
 * `undefined` (no entry) while no connected host reviews pull requests (TeleFlock before 0.10.0).
 */
export function usePullsNav(): number | undefined {
  return useCore((s) => {
    const ids = s.profiles.map((p) => p.id);
    // Reconnecting counts as connected (as the sidebar's host list has it): the entry doesn't blink.
    if (!ids.some((id) => (s.status[id]?.phase === "online" || s.status[id]?.phase === "reconnecting") && hostReviewsPulls(s.hosts[id]))) return undefined;
    return collectSets(s.hosts, ids).filter((x) => x.status === "review").length;
  });
}

export const STATUS_WORDS = { review: "Waiting for you", sent: "Sent to the agent", dismissed: "Put aside" } as const;

/** One set in a list: title, agent, repository, how many pull requests (merge requests), whose turn, how long. */
export function SetRow({ s, hostName, compact }: { s: HostSet; hostName?: string; compact?: boolean }) {
  const now = useNow(60_000);
  return (
    <button
      type="button"
      onClick={() => navigate({ name: "pulls", hostId: s.hostId, setId: s.id })}
      className={cn("card-surface focus-ring flex w-full min-w-0 items-center gap-3 rounded-xl text-left hover:bg-ink/[0.02]", compact ? "p-3" : "p-4")}
    >
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-md", s.status === "review" ? "bg-sun/14 text-sun-1" : "bg-ink/6 text-mute")}>
        <GitPullRequest className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-bold text-ink">
          {s.title}
          {s.version > 1 && <span className="ml-1.5 text-2xs font-semibold text-mute">v{s.version}</span>}
        </span>
        <span className="truncate text-2xs text-mute">
          {s.agentName} · {s.repo} · {countWords(forgeWords(s.forge), s.numbers.length)}
          {hostName ? ` · ${hostName}` : ""}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <Chip tone={s.status === "review" ? "needs-you" : s.status === "sent" ? "done" : "neutral"}>{STATUS_WORDS[s.status]}</Chip>
        <span className="text-2xs text-mute-2 tabular">
          {s.status === "review" ? `${s.reviewed}/${s.numbers.length} reviewed · ` : ""}
          {formatAge(now - s.updatedAt)}
        </span>
      </span>
    </button>
  );
}
