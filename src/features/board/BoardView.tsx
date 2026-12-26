import { useEffect, useMemo, useRef } from "react";
import { useColumnKeys, useHosts, useUi } from "@/core";
import { cn, useMediaQuery, useMinWidth } from "@/design";
import { WhileAwayToast } from "@/features/activity/WhileAwayToast";
import { BentoStrip, FirstStepsTile, HostsTile, StatsTile } from "./BentoRow";
import { BoardToolbar } from "./BoardToolbar";
import { useBoard } from "./boardStore";
import { useFirstStepsView } from "./firstSteps";
import { useHeldLanes } from "./held";
import { Kanban, type LaneKeys, arrangementOf } from "./Kanban";
import { LANES } from "./lanes";
import { NextUpTile } from "./nextUp/NextUpCard";
import { RepoBoard, useRepoGroups } from "./RepoBoard";
import { BoardNotices } from "./Notices";
import { useBoardKeys } from "./useBoardKeys";
import { useBoardCommands } from "./useBoardCommands";
import { SelectionBar } from "./SelectionBar";

/** No lanes to group while the board shows the status lanes. */
const UNGROUPED: LaneKeys = { needs: [], running: [], review: [], done: [] };

/** Desktop home: bento summary row (one strip on short windows) above the four-lane kanban. */
export function BoardView() {
  const hostId = useHosts((s) => s.filter);
  const repo = useBoard((s) => s.repo);
  const q = useBoard((s) => s.q);
  const groupBy = useBoard((s) => s.groupBy);
  const sort = useBoard((s) => s.sort);
  const selectedKey = useUi((s) => s.selectedKey);
  const searchRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const roomy = useMinWidth(rootRef, 1130);
  // Three equal tiles still fit in less.
  const three = useMinWidth(rootRef, 900);
  // Beside an open split the board gets narrow: the bento row steps aside so the lanes keep their height.
  const bento = useMinWidth(rootRef, 760);
  // Short windows (the `short:` variant: ≤ 820 px tall, e.g. 1280×720) get the same facts in one ~72 px strip.
  const short = useMediaQuery("(min-width: 768px) and (max-height: 820px)");
  const firstSteps = useFirstStepsView();
  const nextUp = roomy || (three && !firstSteps);

  const filter = { hostId, repo: repo ?? undefined, q: q.trim() || undefined, sort };
  const running = useColumnKeys("running", filter);
  const needs = useColumnKeys("needs", filter);
  const review = useColumnKeys("review", filter);
  const done = useColumnKeys("done", filter);
  const lanes = useHeldLanes(useMemo<LaneKeys>(() => ({ running, needs, review, done }), [running, needs, review, done]));

  const byRepo = useRepoGroups(groupBy === "repo" ? lanes : UNGROUPED);
  // the keyboard's columns, as drawn
  const order = useMemo(
    () => (groupBy === "repo" ? byRepo.map((g) => LANES.flatMap((l) => g.lanes[l.column])) : LANES.map((l) => lanes[l.column])),
    [groupBy, byRepo, lanes],
  );
  useBoardKeys(order, searchRef);
  useBoardCommands(review, searchRef);
  // Shift-click ranges follow what's on screen
  useEffect(() => useBoard.getState().setOrder(order.flat()), [order]);
  useEffect(() => () => useBoard.getState().clearPicked(), []);

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-col gap-3 p-4 [--bento-h:212px] short:gap-2.5 short:p-3">
      <BoardToolbar searchRef={searchRef} />
      <BoardNotices />
      {bento && short && <BentoStrip firstSteps={firstSteps} next={nextUp} />}
      {bento && !short && (
        // minmax(0,…): a long line must never push a tile wider than its share.
        <div
          className={cn(
            "grid shrink-0 gap-3",
            firstSteps
              ? roomy
                ? "grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,1.25fr)]"
                : "grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.1fr)]"
              : roomy
                ? "grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,1.7fr)] min-[2400px]:grid-cols-[minmax(0,440px)_minmax(0,520px)_minmax(0,1fr)]"
                : nextUp
                  ? "grid-cols-3"
                  : "grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]",
          )}
        >
          {firstSteps && <FirstStepsTile view={firstSteps} />}
          <StatsTile />
          <HostsTile />
          {nextUp && <NextUpTile />}
        </div>
      )}
      {groupBy === "repo" ? (
        <RepoBoard groups={byRepo} selectedKey={selectedKey} arrangement={arrangementOf(lanes)} />
      ) : (
        <Kanban lanes={lanes} selectedKey={selectedKey} />
      )}
      <WhileAwayToast />
      <SelectionBar />
    </div>
  );
}
