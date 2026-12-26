import { GitPullRequest, ScanSearch } from "lucide-react";
import { navigate, useCore } from "@/core";
import { Chip, cn, formatAge, useNow } from "@/design";
import { collectSets, endedWords, forgeWords, type HostSet, hostReviewsPulls, openWords, sameSets, SET_TONE, SET_WORDS, setState, waits } from "./model";
import { adviceLine } from "./request";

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
    return collectSets(s.hosts, ids).filter(waits).length;
  });
}

/**
 * One set in a list: title, agent, repository, how many pull requests (merge requests), whose turn
 * (or how it ended), how long; a pull request the user was asked to review: who made it, and what the
 * agent says of it. `compact` (phones): one column, so nothing beside it cuts the title.
 */
export function SetRow({ s, hostName, compact }: { s: HostSet; hostName?: string; compact?: boolean }) {
  const now = useNow(60_000);
  const state = setState(s);
  const total = s.numbers.length;
  const ended = s.ended ?? 0;
  const { request } = s;
  const count = request ? (adviceLine(s) ?? "someone else's") : s.finished ? endedWords(s.finished.merged, total - s.finished.merged) : openWords(forgeWords(s.forge), total, ended);
  const from = `${request ? `@${request.author} asks · ` : ""}${s.agentName} · ${s.repo}`;
  const host = hostName ? ` · ${hostName}` : "";
  const chip = <Chip tone={SET_TONE[state]}>{SET_WORDS[state]}</Chip>;
  const progress = `${state === "review" && !request ? `${s.reviewed}/${total - ended} reviewed · ` : ""}${formatAge(now - (s.finished?.at ?? s.updatedAt))}`;
  const Icon = request ? ScanSearch : GitPullRequest;
  return (
    <button
      type="button"
      onClick={() => navigate({ name: "pulls", hostId: s.hostId, setId: s.id })}
      className={cn("card-surface focus-ring flex w-full min-w-0 gap-3 rounded-xl text-left hover:bg-ink/[0.02]", compact ? "items-start p-3" : "items-center p-4")}
    >
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-md", state === "review" ? "bg-sun/14 text-sun-1" : "bg-ink/6 text-mute")}>
        <Icon className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("text-sm font-bold text-ink", compact ? "[overflow-wrap:anywhere]" : "truncate")}>
          {s.title}
          {s.version > 1 && <span className="ml-1.5 text-2xs font-semibold text-mute">v{s.version}</span>}
        </span>
        {compact ? (
          <>
            <span className="text-2xs text-mute [overflow-wrap:anywhere]">
              {from}
              {host}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              {chip}
              <span className="text-2xs text-mute-2 tabular">
                {count} · {progress}
              </span>
            </span>
          </>
        ) : (
          <span className="truncate text-2xs text-mute">
            {from} · {count}
            {host}
          </span>
        )}
      </span>
      {!compact && (
        <span className="flex shrink-0 flex-col items-end gap-1">
          {chip}
          <span className="text-2xs text-mute-2 tabular">{progress}</span>
        </span>
      )}
    </button>
  );
}
