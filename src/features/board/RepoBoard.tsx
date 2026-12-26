import { FolderOpen, MessagesSquare } from "lucide-react";
import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useCore } from "@/core";
import type { Column } from "@/core/gen";
import { AgentGlyph, CardFlight, EmptyState, FlightGroup, StatusOrb, cn } from "@/design";
import { useScrollMemory } from "@/features/shell/scrollMemory";
import { AgentCard } from "./AgentCard";
import { useBoard } from "./boardStore";
import { FilterChip } from "./FilterChip";
import { type LaneKeys, onCardClick } from "./Kanban";
import { LANES } from "./lanes";
import { CHATS, groupByRepo, NO_REPO, type RepoGroup, repoColumnOf } from "./repoGroups";

type Lane = (typeof LANES)[number];

function RepoCard({ agentKey, lane: drawnIn, selected }: { agentKey: string; lane: Column; selected: boolean }) {
  const picked = useBoard((s) => s.picked.includes(agentKey));
  // its own lane, as on the status lanes (Kanban's DraggableCard)
  const lane = useCore((s) => s.agents[agentKey]?.column) ?? drawnIn;
  return (
    <CardFlight flightId={agentKey}>
      <div
        role="button"
        tabIndex={-1}
        aria-pressed={picked}
        data-agent-key={agentKey}
        onClick={(e) => onCardClick(e, agentKey)}
        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        className="cursor-pointer rounded-xl"
      >
        <AgentCard agentKey={agentKey} lane={lane} selected={selected} picked={picked} />
      </div>
    </CardFlight>
  );
}

/** The lanes the board shows, by repository (`groupByRepo`). */
export function useRepoGroups(lanes: LaneKeys): RepoGroup[] {
  const keys = useMemo(() => LANES.flatMap((l) => lanes[l.column]), [lanes]);
  const columns = useCore(useShallow((s) => keys.map((k) => repoColumnOf(s.agents[k]))));
  return useMemo(() => {
    const at = new Map(keys.map((k, i) => [k, columns[i] ?? null]));
    return groupByRepo(lanes, (k) => at.get(k) ?? null);
  }, [lanes, keys, columns]);
}

function RepoLaneSection({ keys, column, selectedKey }: { keys: string[]; column: Lane; selectedKey: string | null }) {
  if (keys.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5 px-1 text-2xs font-bold text-mute">
        <StatusOrb status={column.status} size={6} label={null} />
        {column.title}
        <span className="text-mute-2 tabular">{keys.length}</span>
      </div>
      {keys.map((k) => (
        <RepoCard key={k} agentKey={k} lane={column.column} selected={k === selectedKey} />
      ))}
    </div>
  );
}

function RepoColumn({ repo, lanes, selectedKey }: RepoGroup & { selectedKey: string | null }) {
  // room under the last card for the floating selection bar (same as the status lanes)
  const selecting = useBoard((s) => s.picked.length > 0);
  const scroller = useRef<HTMLDivElement>(null);
  useScrollMemory(scroller, `repo:${repo}`);
  const title = repo === CHATS ? "Chats" : repo === NO_REPO ? "No repository" : repo;
  const Icon = repo === CHATS ? MessagesSquare : repo === NO_REPO ? FolderOpen : null;
  return (
    <section aria-label={Icon ? title : `Repo ${title}`} className="flex min-h-0 max-w-[440px] min-w-[280px] flex-[1_0_300px] flex-col rounded-tile bg-ink/[0.018] shadow-hairline">
      <header className="flex items-center gap-2 px-4 pt-3.5 pb-2.5">
        {Icon ? <Icon className="size-[18px] shrink-0 text-mute" aria-hidden /> : <AgentGlyph name={title} size={18} />}
        <h3 className="min-w-0 truncate font-display text-sm font-bold text-ink">{title}</h3>
      </header>
      <div
        ref={scroller}
        className={cn(
          "no-scrollbar -mt-2 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-b-tile px-2.5 pt-2 pb-3 [mask-image:linear-gradient(to_bottom,transparent,#000_8px,#000_calc(100%-14px),transparent)]",
          selecting && "pb-[calc(var(--tf-selbar-h,48px)+24px)]",
        )}
      >
        {LANES.map((l) => (
          <RepoLaneSection key={l.column} keys={lanes[l.column]} column={l} selectedKey={selectedKey} />
        ))}
      </div>
    </section>
  );
}

/**
 * Group-by-repo: one column per repository, status sections inside (archive via card actions); after them the agents
 * in folders outside any repository, then the chats. `arrangement`: see FlightGroup.
 */
export function RepoBoard({ groups, selectedKey, arrangement }: { groups: readonly RepoGroup[]; selectedKey: string | null; arrangement: string }) {
  const q = useBoard((s) => s.q.trim());
  const columns = useRef<HTMLDivElement>(null);
  useScrollMemory(columns, "repos");
  if (groups.length === 0)
    return q ? (
      <EmptyState title="No matches" description={`No agent matches “${q}”.`} action={<FilterChip />} className="flex-1" />
    ) : (
      <EmptyState title="No agents yet" description="They are grouped here by the repository they work in." className="flex-1" />
    );
  return (
    <FlightGroup arrangement={arrangement}>
      {/* Bleeds into the board padding like the status lanes, so scrolled columns reach the window edge. */}
      <div ref={columns} className="-mx-4 flex min-h-0 flex-1 gap-3 overflow-x-auto px-4 pb-1 short:-mx-3 short:px-3">
        {groups.map((g) => (
          <RepoColumn key={g.repo ?? "chats:"} {...g} selectedKey={selectedKey} />
        ))}
      </div>
    </FlightGroup>
  );
}
