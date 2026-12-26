import { BellOff, Focus, GitBranch, Globe, Square, SquareTerminal } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { type AgentView, parseAgentKey, useAgent, useCore, useHostStale, useSession, useUi } from "@/core";
import { isChat } from "@/core/chats";
import { AgentGlyph, Button, cn, type FitMeasure, formatUsd, isAndroid, Kbd, NumberTicker, Swarm, Tooltip, useStepFit } from "@/design";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { HostBadge, useMultiHost } from "@/features/hosts/HostBadge";
import { herdrAgentWord } from "@/features/hosts/herdrHealth";
import { ChatTag } from "@/features/chats/ChatTag";
import { Term } from "@/features/shell/Term";
import { openTerminal } from "@/features/board/agentActions";
import { RecapLine } from "@/features/board/RecapLine";
import { StateTime } from "@/features/board/StateTime";
import { ACTIONS, agentStateId, agentStateWord, VIEWS } from "@/features/shell/vocab";
import { useMute, useShownStatus } from "../api";
import { stopTurn, useStopping } from "../stop";
import { AutoResumeStrip } from "../resume/AutoResumeStrip";
import { RetryStrip } from "../resume/RetryStrip";
import { ResumeButton } from "../resume/ResumeButton";
import { CostTooltip } from "../spend";
import { BtwChip } from "../btw/BtwPanel";
import { ActionsMenu, type ChipCompact, FastToggle, GoalChip, ModelPicker, PlanToggle, ThinkingPicker } from "./Controls";
import { RadarChip, useHasRadar } from "@/features/radar/RadarChip";
import { DevServerChip } from "@/features/preview/DevServerChip";
import { FinishButtons } from "./FinishButtons";
import { type NamePart, nameFit, readableWidth, type TitlePart, titleFit } from "./headerFit";
import { LimitsChip } from "./LimitsChip";
import { LiveBeat, LivePill } from "./live";
import { ProgressLine } from "./ProgressLine";

/** The header pill's words: the state ("Question", "Running", "To review"), plus the wait while it needs you (when it was last seen, while its host is away). */
export function StateWord({ agent }: { agent: AgentView }) {
  const stale = useHostStale(agent.hostId);
  return (
    <>
      {agentStateWord(agent)}
      {agent.needs && (
        <span className="font-semibold">
          {" · "}
          <StateTime agent={agent} state="needs" stale={stale} />
        </span>
      )}
    </>
  );
}

/**
 * The control chips after the model and thinking pickers (`lead`): on a full row (a narrow window,
 * large text: Windows' text size, GNOME's text scaling) they step back to compact, then to icons
 * (`useStepFit`), before the row scrolls.
 */
function ControlChips({ agentKey, compact, children: lead }: { agentKey: string; compact: boolean; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const steps: readonly ChipCompact[] = compact ? [true, "icon"] : [false, true, "icon"];
  const chips = steps[useStepFit(row, steps.length - 1)];
  return (
    <div ref={row} className="flex min-w-0 flex-1 items-center gap-1.5 scroll-row">
      {lead}
      <PlanToggle agentKey={agentKey} compact={chips} />
      <FastToggle agentKey={agentKey} compact={chips} />
      <GoalChip agentKey={agentKey} compact={chips} />
    </div>
  );
}

/** Whether an element is laid out (not hidden, nor inside something hidden). */
const laidOut = (el: Element) => el.getClientRects().length > 0;

/** The gap a flex row leaves between its items. */
const gapOf = (row: Element) => parseFloat(getComputedStyle(row).columnGap) || 0;

/**
 * An item's width in its flex row (px), margins in: its layout box, not its painted one, which the transform of an
 * animation around it (the session column's layout) scales.
 */
function widthOf(el: Element): number {
  const cs = getComputedStyle(el);
  return parseFloat(cs.width) + parseFloat(cs.marginLeft) + parseFloat(cs.marginRight);
}

/**
 * What a line of the identity needs (px): all of it as wide as it is (nothing else in it shrinks) but its name or title
 * (`data-fit="keep"`), which keeps 12 characters, or all of itself beside what shows only in room to spare (`data-fit="spare"`).
 */
function lineNeed(line: Element): number {
  const items = [...line.children].filter(laidOut);
  const whole = items.some((item) => item.matches("[data-fit=spare]"));
  let need = Math.max(items.length - 1, 0) * gapOf(line);
  for (const item of items) {
    if (!item.matches("[data-fit=keep]")) need += widthOf(item);
    else need += whole ? item.scrollWidth : readableWidth(item.textContent ?? "", item.scrollWidth);
  }
  return need;
}

/**
 * The name's line is as wide as the identity column, which takes what the header's row leaves: what gives way in the
 * row (`data-fit="give"`) hands the column its width (and its gap) as it goes. Counted in the room and the need
 * alike, so the room stays what it is from step to step, as `fitStep` needs.
 */
const nameRoom: FitMeasure = (row) => {
  const id = row.querySelector("[data-fit=id]");
  const line = row.querySelector("[data-fit=line]");
  if (!id || !line) return { room: 0, need: 0 };
  let given = 0;
  for (const part of row.querySelectorAll("[data-fit=give]"))
    if (laidOut(part) && part.parentElement && !part.parentElement.closest("[data-fit=give]")) given += widthOf(part) + gapOf(part.parentElement);
  return { room: widthOf(id) + given, need: lineNeed(line) + given };
};

const titleRoom: FitMeasure = (line) => ({ room: widthOf(line), need: lineNeed(line) });

/**
 * Desktop session header: identity, liveness, and every mode control. `inspector`: the inspector
 * rail is on screen beside it, so the session cost and the turn's progress live there instead of here.
 * As it narrows, what sits beside the name and the title gives way first (`headerFit`).
 */
export function SessionHeader({ agentKey, compact = false, inspector = false }: { agentKey: string; compact?: boolean; inspector?: boolean }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  // herdr is down: the agent isn't running whatever its cached column says; the pill says what herdr does
  const herdr = useHerdrDown(hostId);
  const stale = useHostStale(hostId);
  const status = useShownStatus(agent);
  const { muted } = useMute(agentKey);
  const online = useCore((s) => s.status[hostId]?.phase === "online");
  const multiHost = useMultiHost();
  const radar = useHasRadar(agentKey);
  // Controls need the host (offline, the session is the copy saved on this device).
  const live = agent?.omp?.link === "live" && online && !herdr;
  const working = agent?.column === "running" && !herdr;
  const stoppable = working && live;
  const stopping = useStopping(agentKey);
  const cost = meta?.cost ?? agent?.omp?.cost;
  const chat = isChat(agent);
  const finished = agent !== undefined && online && agentStateId(agent) === "review";
  // What gives way beside the name and beside the title: only what this header has.
  const nameParts = new Set<NamePart>(["pill"]);
  if (stoppable) nameParts.add("esc");
  if (agent?.omp?.devServers?.length) nameParts.add("server");
  if (working) nameParts.add("turn");
  if (!compact) nameParts.add("words");
  if (!compact && !stale) nameParts.add("heartbeat");
  if (finished) nameParts.add("finishWords");
  if (cost && !inspector) for (const p of ["costWord", "cost"] as const) nameParts.add(p);
  const titleParts = new Set<TitlePart>();
  if (agent?.paneId) titleParts.add("pane");
  if (!chat && (agent?.repo || agent?.branch)) titleParts.add("repo");
  if (radar) for (const p of ["radarWords", "radar"] as const) titleParts.add(p);
  if (multiHost) titleParts.add("host");
  // What the lines hold, beyond what grows (a clock, the cost): another name, state or dev server fits them afresh.
  const nameContent = [agent?.name, herdr ? herdrAgentWord(herdr) : agent && agentStateWord(agent), muted, agent?.omp?.devServers?.map((s) => `${s.name}:${s.ports[0]}`).join(" "), stoppable, stopping, ...nameParts].join("|");
  const titleContent = [agent?.title, agent?.repo, agent?.branch, ...titleParts].join("|");
  const row = useRef<HTMLDivElement>(null);
  const titleLine = useRef<HTMLDivElement>(null);
  const beside = nameFit(useStepFit(row, nameFit(0, nameParts, stoppable).last, nameRoom, nameContent), nameParts, stoppable).shown;
  const besideTitle = titleFit(useStepFit(titleLine, titleFit(0, titleParts).last, titleRoom, titleContent), titleParts).shown;
  if (!agent) return null;
  const subs = meta?.subagents.filter((s) => s.status === "running").length ?? agent.omp?.subagents?.live ?? 0;
  return (
    <header
      data-status={status}
      data-morph="surface"
      data-morph-key={agent.key}
      className={cn("@container/hdr relative flex flex-col gap-2 rounded-[22px] glass px-3.5 py-2.5", compact && "rounded-[18px] px-3 py-2")}
    >
      <div ref={row} className="flex min-w-0 items-center gap-3">
        <Swarm count={subs} size={44}>
          <span className="shrink-0" data-morph="glyph" data-morph-key={agent.key}>
            <AgentGlyph name={agent.name} size={36} status={status} />
          </span>
        </Swarm>
        {/* Its own container, the room the name and the title share with what gives way beside them. */}
        <div data-fit="id" className="@container/id -my-1.5 min-w-0 flex-1 overflow-hidden py-1.5">
          <div data-fit="line" className="flex min-w-0 items-center gap-2.5">
            <h2 data-fit="keep" data-morph="name" data-morph-key={agent.key} className="min-w-[3.5rem] truncate font-display text-[19px] font-bold tracking-[-0.02em] text-ink">
              {agent.name}
            </h2>
            {beside.has("pill") && (
              <LivePill agentKey={agentKey} status={status}>
                {herdr ? herdrAgentWord(herdr) : stopping ? "Stopping…" : <StateWord agent={agent} />}
              </LivePill>
            )}
            {muted && (
              <Tooltip content="Notifications muted for this agent">
                <BellOff tabIndex={0} className="focus-ring size-3.5 shrink-0 rounded-xs text-mute" aria-label="Notifications muted" />
              </Tooltip>
            )}
            {working && beside.has("turn") && <StateTime agent={agent} state="running" stale={stale} className="shrink-0 text-[11px] font-bold whitespace-nowrap text-mute tabular" />}
            {/* Live state beside the name (line two is full in a narrow column): `▶ :5173`, its server's name too while there is
                room; never cut off (last in the row, its hover ground doesn't reach past it: mr-0), gone only from a column
                too narrow for the name's floor beside it. */}
            <DevServerChip
              agentKey={agentKey}
              className={cn("mr-0 shrink-0", muted ? "@max-[8.5rem]/id:hidden" : "@max-[7rem]/id:hidden")}
              nameClassName={beside.has("server") ? undefined : "hidden"}
            />
          </div>
          {/* Nothing here shrinks but the title: the rest shows as it is or gives way (`headerFit`), the repo and the pane to any of the title. */}
          <div ref={titleLine} className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-mute">
            {besideTitle.has("host") && <HostBadge hostId={hostId} className="max-w-[9rem] shrink-0" />}
            {agent.title && agent.title !== agent.name && (
              <span data-fit="keep" title={agent.title} className="min-w-0 truncate font-sans text-xs font-semibold text-ink-2">
                {agent.title}
              </span>
            )}
            {/* a chat has no repo or branch: the Chat tag stands where they go */}
            {chat && <ChatTag hostId={hostId} folder={agent.cwd} />}
            {besideTitle.has("repo") && (
              <span data-fit="spare" title={[agent.repo, agent.branch].filter(Boolean).join(" · ")} className="flex max-w-[16rem] shrink-0 items-center gap-1">
                <GitBranch className="size-3 shrink-0" />
                {/* its own box: a flex row's text gets no ellipsis */}
                <span className="min-w-0 truncate">
                  {agent.repo}
                  {agent.repo && agent.branch && " · "}
                  {agent.branch}
                </span>
              </span>
            )}
            {besideTitle.has("radar") && <RadarChip agentKey={agentKey} symbol={!besideTitle.has("radarWords")} className="shrink-0" />}
            {besideTitle.has("pane") && (
              <span data-fit="spare" className="shrink-0">
                <Term id="pane" className="text-mute-2">
                  pane {agent.paneId}
                </Term>
              </span>
            )}
          </div>
          <RecapLine agent={agent} className="mt-0.5 max-w-[72ch]" />
          {!inspector && <ProgressLine agentKey={agentKey} className="mt-1 max-w-[72ch]" />}
        </div>
        {beside.has("heartbeat") && (
          <div data-fit="give" className="hidden w-[112px] shrink-0 @min-[36rem]/hdr:block">
            <LiveBeat agentKey={agentKey} status={status} height={26} />
          </div>
        )}
        {cost && beside.has("cost") && (
          <Tooltip content={<CostTooltip cost={cost} />}>
            <span data-fit="give" tabIndex={0} className="focus-ring flex shrink-0 items-baseline gap-1 rounded-full px-2 py-1 font-display text-sm font-bold text-ink-2 tabular">
              <NumberTicker value={cost.usd} format={formatUsd} />
              <span data-fit="give" className={cn("font-sans text-[11px] font-semibold text-mute", !beside.has("costWord") && "hidden")}>
                session
              </span>
            </span>
          </Tooltip>
        )}
        {!compact && (
          <Tooltip content={ACTIONS.focusMode.description} shortcut={ACTIONS.focusMode.shortcut}>
            <Button size="sm" variant="ghost" icon={<Focus />} onClick={() => useUi.getState().setFocusMode(true)} aria-label={ACTIONS.focusMode.label} className="shrink-0">
              <span data-fit="give" className={cn("hidden", beside.has("words") && "@min-[46rem]/hdr:inline")}>
                Focus
              </span>
            </Button>
          </Tooltip>
        )}
        <Tooltip content={ACTIONS.terminalBeside.description} shortcut={ACTIONS.terminalBeside.shortcut}>
          <Button
            size="sm"
            variant="ghost"
            icon={<SquareTerminal />}
            // a parked agent resumes first, then its new pane opens beside
            onClick={() => (agent.parked ? openTerminal(agent.key, false) : useUi.getState().setSplit({ kind: "terminal", hostId, agentId, paneId: agent.paneId }))}
            aria-label={ACTIONS.terminalBeside.label}
            className="shrink-0"
          >
            <span data-fit="give" className={cn("hidden", beside.has("words") && "@min-[46rem]/hdr:inline")}>
              {ACTIONS.terminal.label}
            </span>
          </Button>
        </Tooltip>
        {!isAndroid && (
          <Tooltip content={agent.browser?.attached ? `${agent.name} can use your browser (${agent.browser.attached.device})` : ACTIONS.browserBeside.description}>
            <Button size="sm" variant="ghost" icon={<Globe className={cn(agent.browser?.attached && "text-accent-hi")} />} onClick={() => useUi.getState().setSplit({ kind: "browser", key: agent.key })} aria-label={ACTIONS.browserBeside.label} className="shrink-0">
              <span data-fit="give" className={cn("hidden", beside.has("words") && "@min-[46rem]/hdr:inline")}>
                {VIEWS.browser.label}
              </span>
            </Button>
          </Tooltip>
        )}
        {stoppable && (
          <Tooltip content={ACTIONS.stopTurn.description} shortcut={ACTIONS.stopTurn.shortcut}>
            <Button
              size="sm"
              variant="danger"
              icon={<Square className="fill-current" />}
              loading={stopping}
              onClick={() => void stopTurn(agentKey)}
              trailing={
                <Kbd data-fit="give" className={cn("hidden", beside.has("esc") && "@min-[40rem]/hdr:inline-flex")}>
                  Esc
                </Kbd>
              }
              className="shrink-0"
            >
              {stopping ? "Stopping…" : ACTIONS.stopTurn.label}
            </Button>
          </Tooltip>
        )}
        {finished && <FinishButtons agent={agent} words={beside.has("finishWords")} />}
        <ResumeButton agentKey={agentKey} />
      </div>
      <AutoResumeStrip agentKey={agentKey} />
      <RetryStrip agentKey={agentKey} />
      {live && (
        <div className="flex min-w-0 items-center gap-1.5">
          <ControlChips agentKey={agentKey} compact={compact}>
            <ModelPicker agentKey={agentKey} />
            <ThinkingPicker agentKey={agentKey} />
            <span className="mx-0.5 h-4 w-px shrink-0 bg-line-2" aria-hidden />
          </ControlChips>
          {!compact && <BtwChip agentKey={agentKey} />}
          <LimitsChip agentKey={agentKey} />
          <ActionsMenu agentKey={agentKey} />
        </div>
      )}
    </header>
  );
}
