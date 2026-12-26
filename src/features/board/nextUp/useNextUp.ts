import { useMemo } from "react";
import { type AgentView, useCore, useHosts } from "@/core";
import type { ConnStatus } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { useNow } from "@/design";
import { inboxGroups, type WaitingGroup } from "@/features/prFeedback/model";
import { waits } from "@/features/pulls/model";
import { useAllSets } from "@/features/pulls/SetRow";
import { isPaused, phaseBusy } from "@/features/shell/status";
import { useAgentPrs } from "../worktreePr";
import { type Entry, entriesOf, type Facts, leftOn } from "./entries";
import { listed } from "./passOver";
import { useNextUpMarks } from "./store";

/**
 * How the card sees a host: `up` online; `coming`: on its way for the first time, or back after a drop (its agents stay
 * where they are, their buttons wait); `away`: offline, its agents are only counted.
 */
type HostUse = "up" | "coming" | "away";

function useOf(status: ConnStatus | undefined): HostUse {
  if (status?.phase === "online") return "up";
  return isPaused(status) || (phaseBusy(status?.phase) && (status?.attempt ?? 0) < 2) ? "coming" : "away";
}

/** The hosts in view (the title bar's host filter). */
export function useHostUses(): ReadonlyMap<string, HostUse> {
  const packed = useHosts((h) =>
    h.profiles
      .filter((p) => h.filter === "all" || p.id === h.filter)
      .map((p) => `${useOf(h.status[p.id])} ${p.id}`)
      .join("\n"),
  );
  return useMemo(() => new Map(packed ? packed.split("\n").map((line) => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" ")) as HostUse]) : []), [packed]);
}

type Seen = Pick<Facts, "agent" | "dirty" | "ahead" | "cwd">;

/** The agents in Review on the hosts, with what is uncommitted and unpushed in their checkouts. */
function inReview(s: CoreState, hosts: ReadonlyMap<string, HostUse>): Seen[] {
  return Object.values(s.agents).flatMap((agent) => {
    if (agent.column !== "review" || !hosts.has(agent.hostId)) return [];
    const ws = s.hosts[agent.hostId]?.state.workspaces.find((w) => w.id === agent.workspaceId);
    return [{ agent, dirty: ws?.repo?.dirty ?? 0, ahead: ws?.repo?.ahead ?? 0, cwd: ws?.worktree?.path ?? ws?.cwd }];
  });
}

/**
 * What Next up reads of an agent. A patch brings every part of it anew, twice a second while a job of its runs: its
 * meters, its jobs' progress and its model are no news here.
 */
function readOf({ key, name, title, turns, stateSince, cwd, repo, chat, workspaceId, archived, autoResume, parked, replies, omp, live, diff }: AgentView): string {
  const { retryable, recap, link, bridge, subagents, jobs } = omp ?? {};
  return JSON.stringify([key, name, title, turns, stateSince, cwd, repo, chat, workspaceId, archived, autoResume, parked, replies, retryable, recap, link, bridge, !!subagents?.live, !!jobs?.running, live.line, diff?.files]);
}

const sameSeen = (a: readonly Seen[], b: readonly Seen[]) =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return !!y && x.dirty === y.dirty && x.ahead === y.ahead && x.cwd === y.cwd && (x.agent === y.agent || readOf(x.agent) === readOf(y.agent));
  });

/** Its pull request could be what is left to do on it. */
function prDecides(agent: AgentView): boolean {
  const left = leftOn({ agent, dirty: 0, ahead: 0, sets: [], sure: true });
  return left === "review" || left === "read";
}

export interface NextUp {
  hosts: ReadonlyMap<string, HostUse>;
  /** The online ones. */
  up: string[];
  /** What Next up shows, in its order. */
  entries: Entry[];
  /** What Later hides. */
  hidden: Entry[];
  /** What waits on hosts that are offline: only counted. */
  away: Entry[];
  /** The agents whose pull requests the card asks about while it is on screen. */
  ask: string[];
}

const NO_COMMENTS: ReadonlyMap<string, WaitingGroup> = new Map();

/** The pull request in the worktree of an agent that reviews it for the user: its author's to fix and to merge, so nothing of it is left to do here. */
const SOMEONES = { sure: true } as const;

/** Everything Next up holds, over the hosts in view. */
export function useNextUp(): NextUp {
  const hosts = useHostUses();
  const marks = useNextUpMarks();
  const now = useNow(30_000);
  const seen = useCore((s) => inReview(s, hosts), sameSeen);
  const keys = useMemo(() => seen.map((x) => x.agent.key), [seen]);
  const prs = useAgentPrs(keys);
  const sets = useAllSets();
  const feedback = useCore(
    (s) => [...hosts.keys()].map((id) => s.hosts[id]?.state.info.prFeedback),
    (a, b) => a.length === b.length && a.every((x, i) => x?.rev === b[i]?.rev),
  );
  const comments = useMemo(() => {
    if (!feedback.some((f) => f?.items.length)) return NO_COMMENTS;
    const agents = new Map(seen.map((x) => [`${x.agent.hostId}\n${x.agent.id}`, x.agent]));
    const groups = inboxGroups(
      [...hosts.keys()].map((hostId, i) => ({ hostId, info: feedback[i] })),
      (hostId, agentId) => agents.get(`${hostId}\n${agentId}`),
    );
    return new Map(groups.map((g) => [`${g.hostId}\n${g.agentId}`, g]));
  }, [hosts, feedback, seen]);

  return useMemo(() => {
    const all = entriesOf(
      seen.map((x): Facts => {
        const { hostId, id, key } = x.agent;
        const mine = sets.filter((s) => s.hostId === hostId && s.agentId === id);
        const pr = (mine.some((s) => s.request) ? SOMEONES : prs[key]) ?? { sure: false };
        return { ...x, ...pr, sure: pr.sure && hosts.get(hostId) === "up", comments: comments.get(`${hostId}\n${id}`), sets: mine.filter(waits) };
      }),
    );
    const away = all.filter((e) => hosts.get(e.agent.hostId) === "away");
    const { entries, hidden } = listed(
      all.filter((e) => hosts.get(e.agent.hostId) !== "away"),
      marks,
      now,
    );
    const off = new Set(hidden.map((e) => e.key));
    return {
      hosts,
      up: [...hosts].flatMap(([id, use]) => (use === "up" ? [id] : [])),
      entries,
      hidden,
      away,
      ask: seen.flatMap(({ agent }) => (!off.has(agent.key) && prDecides(agent) ? [agent.key] : [])),
    };
  }, [hosts, seen, prs, sets, comments, marks, now]);
}
