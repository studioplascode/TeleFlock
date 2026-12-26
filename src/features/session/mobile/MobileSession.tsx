import { CheckCheck, ChevronRight, GitCompare, MoreVertical, PanelBottomOpen } from "lucide-react";
import { AnimatePresence, animate, motion, useDragControls, useMotionValue, useTransform, type PanInfo } from "motion/react";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { shallow } from "zustand/shallow";
import { useShallow } from "zustand/react/shallow";
import { agentKey as makeKey, navigate, parseAgentKey, useAgent, useColumnKeys, useCore, useHosts, useHostStale, useInbox } from "@/core";
import { isChat } from "@/core/chats";
import { AgentGlyph, BottomSheet, Button, cn, IconButton, Skeleton, spring, startsSwipe, StatusPill, useCalmMotion, useIdleReady, useSideways, useStepFit } from "@/design";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { haptic } from "@/features/shell/haptics";
import { useFirstUse } from "@/features/shell/hints";
import { ACTIONS, agentStateId, agentStateWord } from "@/features/shell/vocab";
import { RecapLine } from "@/features/board/RecapLine";
import { ChatTag } from "@/features/chats/ChatTag";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { HostBadge, HostName, useMultiHost } from "@/features/hosts/HostBadge";
import { herdrAgentWord } from "@/features/hosts/herdrHealth";
import { useLastAgent, useShownStatus } from "../api";
import { BtwChip } from "../btw/BtwPanel";
import { ActionsMenu, type ChipCompact, FastToggle, GoalChip, ModelThinkingChip, PlanToggle } from "../header/Controls";
import { finishActions } from "../header/finish";
import { LiveOrb } from "../header/live";
import { ProgressLine } from "../header/ProgressLine";
import { InspectorTabs } from "../inspector/Inspector";
import { AutoResumeStrip } from "../resume/AutoResumeStrip";
import { RetryStrip } from "../resume/RetryStrip";
import { RadarChip } from "@/features/radar/RadarChip";
import { DevServerChip } from "@/features/preview/DevServerChip";
import { ResumeButton } from "../resume/ResumeButton";
import { SessionPane } from "../SessionPane";
import { useSessionUi } from "../state";
import { AgentWord } from "../stop";
import { comingUp, dotsFor, pagerKeys, pagerWindow } from "./pager";

const SWIPE_PX = 90;
const SWIPE_VELOCITY = 520;
/** Holding the pager dots this long opens the list of the pager's agents. */
const LONG_PRESS_MS = 450;

/** Route slide-in (spring.sheet) and sheet rise: heavy subtrees mount after these. */
const SLIDE_MS = 420;

/** Pager order: needs-you first (oldest first), then running, then to review; the open agent always included (`pagerKeys`). */
function usePagerKeys(current: string): string[] {
  const lanes = [useInbox(), useColumnKeys("running"), useColumnKeys("review")];
  const [before, setBefore] = useState<string[]>([]);
  const keys = pagerKeys(lanes, current, before);
  if (!shallow(keys, before)) setBefore(keys);
  return keys;
}

/** The host's name while there are several hosts (a lone host is the whole app), else "". */
function useHostLabel(hostId: string): string {
  return useHosts((s) => (s.profiles.length > 1 ? (s.profiles.find((p) => p.id === hostId)?.name ?? hostId) : ""));
}

function openKey(k: string) {
  const { hostId, agentId } = parseAgentKey(k);
  navigate({ name: "agent", hostId, agentId }, { replace: true });
}

function Peek({ agentKey, side }: { agentKey: string | undefined; side: "left" | "right" }) {
  const agent = useAgent(agentKey ?? "");
  const herdr = useHerdrDown(agent?.hostId ?? "");
  const status = useShownStatus(agent);
  if (!agent) return null;
  return (
    <div
      data-status={status}
      className={cn(
        "pointer-events-none absolute top-1/2 z-0 flex w-[120px] -translate-y-1/2 flex-col items-center gap-2 rounded-[22px] glass px-3 py-4 text-center",
        side === "left" ? "right-full mr-3" : "left-full ml-3",
      )}
      aria-hidden
    >
      <AgentGlyph name={agent.name} size={40} status={status} />
      <div className="w-full truncate font-display text-sm font-bold text-ink">{agent.name}</div>
      <StatusPill status={status} size="sm">
        {herdr ? herdrAgentWord(herdr) : <AgentWord agentKey={agent.key}>{agentStateWord(agent)}</AgentWord>}
      </StatusPill>
      {agent.live.line && !herdr && <div className="line-clamp-2 text-[10.5px] text-mute">{agent.live.line}</div>}
    </div>
  );
}

/** First-use caption under the dots (first 3 session opens with a pager); still under reduced motion. */
function SwipeHint({ doneRef }: { doneRef: RefObject<(() => void) | null> }) {
  const { show, done } = useFirstUse("session.pagerSwipe");
  const calm = useCalmMotion();
  useEffect(() => {
    doneRef.current = done;
  });
  if (!show) return null;
  return (
    <span className="flex items-center gap-1 rounded-full bg-chrome/72 px-2 py-0.5 text-2xs font-semibold whitespace-nowrap text-mute shadow-hairline">
      swipe for next agent
      <motion.span className="grid" animate={calm ? undefined : { x: [0, 5, 0] }} transition={{ duration: 0.9, repeat: 3, ease: "easeInOut" }}>
        <ChevronRight className="size-3" />
      </motion.span>
    </span>
  );
}

/**
 * Page indicator: a row of its own between the session's header and its transcript, so it never sits
 * over text. Every dot is a 32 px target; the row shows as many as it holds, around the open agent
 * (a smaller end dot where more go on). Holding the dots opens the list of all the pager's agents.
 */
function PagerDots({ keys, current, onList, hintDone }: { keys: string[]; current: string; onList: () => void; hintDone: RefObject<(() => void) | null> }) {
  const timer = useRef<number | undefined>(undefined);
  const held = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const paged = keys.length >= 2;
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    // the content box, as the observer reports it
    const cs = getComputedStyle(el);
    setWidth(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      // no width: the row steps aside for the keyboard, and comes back as it was
      if (entry?.contentRect.width) setWidth(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [paged]);
  if (!paged) return null;
  const cancel = () => window.clearTimeout(timer.current);
  const shown = pagerWindow(keys, current, dotsFor(width));
  return (
    // The hint sits beside the dots while they leave it room, else on a line of its own under them.
    <div ref={row} className="flex shrink-0 flex-wrap items-center justify-center gap-x-1.5 px-2 pb-0.5">
      <div
        className="flex items-center select-none"
        role="tablist"
        aria-label="Agents (hold for the list)"
        onPointerDown={() => {
          held.current = false;
          cancel();
          timer.current = window.setTimeout(() => {
            held.current = true;
            haptic("select");
            onList();
          }, LONG_PRESS_MS);
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onContextMenu={(e) => e.preventDefault()}
        onClickCapture={(e) => {
          // The press that opened the list is not also a tap on a dot.
          if (!held.current) return;
          held.current = false;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {shown.keys.map((k, i) => (
          <Dot key={k} k={k} on={k === current} end={(i === 0 && shown.before) || (i === shown.keys.length - 1 && shown.after)} />
        ))}
      </div>
      <SwipeHint doneRef={hintDone} />
    </div>
  );
}

function Dot({ k, on, end }: { k: string; on: boolean; end: boolean }) {
  const agent = useAgent(k);
  const status = useShownStatus(agent);
  return (
    <button type="button" role="tab" aria-selected={on} aria-label={agent?.name ?? k} onClick={() => openKey(k)} className="grid h-8 min-w-8 place-items-center focus-ring">
      <span
        data-status={status}
        className={cn("h-1.5 rounded-full transition-all duration-300", on ? "w-5 st-fill" : "w-1.5 bg-ink/20", !on && status === "needs-you" && "st-fill opacity-70", end && !on && "scale-[0.67]")}
      />
    </button>
  );
}

/** How much of each control chip shows at a step of the row's fit (`useStepFit`); past the last, the row scrolls. */
const CHIP_STEPS: readonly ChipCompact[] = [false, true, "icon"];

/** The session's control chips: they step back to icons before the row scrolls. `children`: chips after them. */
function ControlRow({ agentKey, className, children }: { agentKey: string; className: string; children?: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const compact = CHIP_STEPS[useStepFit(row, CHIP_STEPS.length - 1)];
  return (
    <div ref={row} className={cn("flex gap-1 scroll-row", className)}>
      <ModelThinkingChip agentKey={agentKey} />
      <PlanToggle agentKey={agentKey} compact={compact} />
      <FastToggle agentKey={agentKey} compact={compact} />
      <GoalChip agentKey={agentKey} compact={compact} />
      {children}
    </div>
  );
}

/** One agent in the pager list sheet. */
function PagerRow({ k, current, onPick }: { k: string; current: boolean; onPick: () => void }) {
  const agent = useAgent(k);
  const herdr = useHerdrDown(agent?.hostId ?? "");
  const host = useHostLabel(agent?.hostId ?? "");
  const status = useShownStatus(agent);
  if (!agent) return null;
  const what = agent.title || [agent.repo, agent.branch].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onPick}
      aria-current={current || undefined}
      className={cn(
        "flex min-h-14 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left pressable focus-ring",
        current ? "bg-accent/12 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/[0.035]",
      )}
    >
      <AgentGlyph name={agent.name} size={32} status={status} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-md font-bold text-ink">{agent.name}</span>
        <span className="block truncate text-xs text-mute">
          {host && <HostName name={host} />}
          {host && what && " · "}
          {what}
        </span>
      </span>
      <StatusPill status={status} size="sm">
        {herdr ? herdrAgentWord(herdr) : <AgentWord agentKey={agent.key}>{agentStateWord(agent)}</AgentWord>}
      </StatusPill>
    </button>
  );
}

/**
 * Docked above the composer, in thumb reach: Mark done and Review of an agent that finished, and "Next:", where to go
 * from here. That is who has waited for you the longest (phone needs-you toasts stay quiet on session routes; this chip
 * carries them), and while nobody waits, from one that finished to the next one to review. Nothing of agents whose host
 * is away: they can't be answered or finished now.
 */
function SessionDock({ agentKey, keys, onGo }: { agentKey: string; keys: string[]; onGo: (k: string) => void }) {
  const agent = useAgent(agentKey);
  const stale = useHostStale(agent?.hostId ?? "");
  const state = agent && agentStateId(agent);
  const inbox = useInbox();
  const [next, ...more] = useCore(
    useShallow((s) => {
      const here = (k: string) => k !== agentKey && s.status[s.agents[k]?.hostId ?? ""]?.phase === "online";
      const waiting = inbox.filter(here);
      if (waiting.length > 0 || (state !== "review" && state !== "done")) return waiting;
      return comingUp(keys, agentKey).filter((k) => here(k) && s.agents[k] && agentStateId(s.agents[k]) === "review");
    }),
  );
  const { review, markDone } = state === "review" && !stale ? finishActions(agent) : {};
  // Beside "Next:" Review is its icon alone, so who is next can be read.
  const button = cn("h-11 rounded-full text-[13px]", next ? "shrink-0 px-3.5" : "flex-1");
  return (
    // turned sideways its own open question has the room
    <div data-toast-anchor="" className={cn("flex shrink-0 gap-2 empty:hidden kb:hidden", state === "needs" && "sideways:hidden")}>
      {markDone && (
        <Button icon={<CheckCheck />} onClick={markDone} className={button}>
          {ACTIONS.markDone.label}
        </Button>
      )}
      {review && (
        <Button icon={<GitCompare />} onClick={review} aria-label={ACTIONS.review.label} className={button}>
          {!next && ACTIONS.review.label}
        </Button>
      )}
      <AnimatePresence initial={false}>{next && <NextUp key="next" agentKey={next} more={more.length} onGo={() => onGo(next)} />}</AnimatePresence>
    </div>
  );
}

function NextUp({ agentKey, more, onGo }: { agentKey: string; more: number; onGo: () => void }) {
  const agent = useAgent(agentKey);
  const status = useShownStatus(agent);
  const host = useHostLabel(agent?.hostId ?? "");
  if (!agent) return null;
  return (
    <motion.button
      type="button"
      data-status={status}
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0, transition: spring.snappy }}
      exit={{ opacity: 0, y: 8, transition: { duration: 0.15 } }}
      onClick={onGo}
      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-full px-4 text-left text-[13px] font-bold pressable st-soft st-ring focus-ring"
    >
      <span className="flex min-w-0 flex-1">
        <span className="min-w-0 truncate">
          Next: {agent.name}
          <span className="font-semibold"> · {agentStateWord(agent)}</span>
          {more > 0 && <span className="font-semibold"> · {more} more</span>}
        </span>
        {/* The host last, in the room that is left: a long name never hides what is asked or how many wait. */}
        {host && <span className="min-w-0 flex-1 truncate font-semibold">{`\u00a0· ${host}`}</span>}
      </span>
      <ChevronRight className="size-4 shrink-0" />
    </motion.button>
  );
}

/** Inspector tabs mount once the sheet has risen; skeleton bars until then. */
function InspectorBody({ agentKey }: { agentKey: string }) {
  const ready = useIdleReady(useCalmMotion() ? 0 : SLIDE_MS);
  if (ready) return <InspectorTabs agentKey={agentKey} />;
  return (
    <div className="flex flex-col gap-3 pt-1" aria-busy>
      <Skeleton className="h-9 rounded-full" />
      <Skeleton className="h-24 rounded-[16px]" />
      <Skeleton className="h-16 rounded-[16px]" />
    </div>
  );
}

/**
 * Phone session: top bar, horizontal pager between agents with neighbour peeks, inspector sheet. What isn't needed to
 * write leaves while the keyboard is up (`kb:`). Turned sideways the chips stand in the top bar, and the recap, the
 * progress and the pager's dots leave the height to the transcript.
 */
export function MobileSession({ hostId, agentId }: { hostId: string; agentId: string }) {
  const key = makeKey(hostId, agentId);
  const agent = useAgent(key);
  const last = useLastAgent(key);
  const sideways = useSideways();
  const keys = usePagerKeys(key);
  const idx = keys.indexOf(key);
  const prev = idx > 0 ? keys[idx - 1] : undefined;
  const next = idx < keys.length - 1 ? keys[idx + 1] : undefined;
  const sheet = useSessionUi((s) => s.sheet[key] === true);
  const [list, setList] = useState(false);
  const hintDone = useRef<(() => void) | null>(null);
  const x = useMotionValue(0);
  const fade = useTransform(x, [-220, 0, 220], [0.55, 1, 0.55]);
  const width = useRef(0);
  // The transcript rows mount after the slide-in (time-sliced), so the push animation stays smooth.
  const ready = useIdleReady(useCalmMotion() ? 0 : SLIDE_MS);
  const controls = useDragControls();

  // New agent slid in: settle at the centre.
  useEffect(() => {
    x.set(0);
  }, [key, x]);

  const go = (target: string | undefined, dir: 1 | -1) => {
    if (!target) {
      void animate(x, 0, { type: "spring", bounce: 0.3, visualDuration: 0.35 });
      return;
    }
    haptic("select");
    const w = width.current || window.innerWidth;
    void animate(x, -dir * w, { type: "spring", bounce: 0, visualDuration: 0.22 }).then(() => {
      openKey(target);
      x.set(dir * w * 0.35);
      void animate(x, 0, { type: "spring", bounce: 0.12, visualDuration: 0.35 });
    });
  };

  const onDragEnd = (_: unknown, info: PanInfo) => {
    const forward = info.offset.x < -SWIPE_PX || info.velocity.x < -SWIPE_VELOCITY;
    const back = info.offset.x > SWIPE_PX || info.velocity.x > SWIPE_VELOCITY;
    if ((forward && next) || (back && prev)) hintDone.current?.();
    if (forward) go(next, 1);
    else if (back) go(prev, -1);
    else void animate(x, 0, { type: "spring", bounce: 0.3, visualDuration: 0.35 });
  };

  const status = useShownStatus(agent);
  const omp = agent?.omp != null && agent.omp.link === "live";
  const multiHost = useMultiHost();
  // a chat has no repo or branch: the Chat tag, then its title
  const chat = isChat(agent);
  const where = agent ? (chat ? agent.title : [agent.repo, agent.branch].filter(Boolean).join(" · ") || agent.title) : undefined;
  const chips = (
    <>
      {omp && <BtwChip agentKey={key} />}
      <RadarChip agentKey={key} />
      <DevServerChip agentKey={key} />
    </>
  );
  return (
    <div className="flex h-full min-h-0 flex-col" data-status={status} data-session-root={key}>
      <MobileHeader
        back
        title={
          <span className="flex min-w-0 items-center gap-2 pl-1.5">
            <LiveOrb agentKey={key} status={status} label={null} />
            <span data-morph="name" data-morph-key={key} className="truncate">
              {(agent ?? last)?.name ?? agentId}
            </span>
          </span>
        }
        subtitle={
          agent && (multiHost || chat) ? (
            // The host chip keeps a floor of its own width; the repo and branch (or the chat's title) take the rest.
            <span className="flex min-w-0 items-center gap-1.5">
              {multiHost && <HostBadge hostId={hostId} className="max-w-[45%]" />}
              {chat && <ChatTag hostId={hostId} folder={agent.cwd} />}
              {where && <span className="min-w-0 truncate">{where}</span>}
            </span>
          ) : (
            where
          )
        }
        actions={
          omp ? (
            <>
              {sideways && (
                <ControlRow agentKey={key} className="max-w-[48vw] items-center">
                  {chips}
                </ControlRow>
              )}
              <ResumeButton agentKey={key} mobile />
              <IconButton label="Inspector" size="lg" onClick={() => useSessionUi.getState().setSheet(key, true)}>
                <PanelBottomOpen />
              </IconButton>
              <ActionsMenu
                agentKey={key}
                trigger={
                  <IconButton label="Session actions" size="lg">
                    <MoreVertical />
                  </IconButton>
                }
              />
            </>
          ) : undefined
        }
      />
      <div className="contents kb:hidden">
        <AutoResumeStrip agentKey={key} mobile />
        <RetryStrip agentKey={key} mobile />
        {!sideways && (
          <>
            {omp && <ControlRow agentKey={key} className="shrink-0 px-2 pb-1.5" />}
            {/* Text-sized chips under the control row's: 32 px hit areas, and on a touch screen 4 px more room above, so the
                areas end where the control row's chips do instead of reaching into them. */}
            <div className="mx-3 mb-1.5 flex flex-wrap gap-1.5 [--tf-hit:32px] empty:hidden [@media(hover:none)]:pt-1">{chips}</div>
            {agent && <RecapLine agent={agent} lines={2} className="mx-3 mb-1.5 shrink-0" />}
            <ProgressLine agentKey={key} className="mx-3 mb-1.5 shrink-0" />
            <PagerDots keys={keys} current={key} onList={() => setList(true)} hintDone={hintDone} />
          </>
        )}
      </div>
      <div
        ref={(el) => {
          if (el) width.current = el.clientWidth;
        }}
        className="relative min-h-0 flex-1 overflow-x-clip"
      >
        <motion.div
          drag="x"
          dragControls={controls}
          dragListener={false}
          dragDirectionLock
          dragConstraints={{ left: 0, right: 0 }}
          dragElastic={{ left: next ? 0.9 : 0.15, right: prev ? 0.9 : 0.15 }}
          onDragEnd={onDragEnd}
          style={{ x, opacity: fade }}
          // Sideways pans belong to the pager. With `dragListener={false}` motion doesn't set
          // touch-action itself, and a scroller re-enables every pan for what is in it, so the ones
          // that scroll up and down leave sideways pans out too, else the browser would claim the
          // swipe (pointercancel). Whatever scrolls sideways keeps its pans: code, tables, diffs,
          // formulas, rows of chips.
          className="relative flex h-full min-h-0 flex-col px-2 pb-1.5 touch-pan-y [&_.overflow-y-auto]:touch-pan-y"
          onPointerDown={(e) => {
            // Page from anywhere else except text inputs, so typing and selecting never swipe.
            if (!startsSwipe(e) || (e.target as Element).closest("textarea, input, [data-no-swipe]")) return;
            controls.start(e);
          }}
        >
          <Peek agentKey={prev} side="left" />
          <Peek agentKey={next} side="right" />
          <SessionPane key={key} agentKey={key} header={false} mobile ready={ready} dock={<SessionDock agentKey={key} keys={keys} onGo={(k) => go(k, keys.indexOf(k) < idx ? -1 : 1)} />} />
        </motion.div>
      </div>
      {omp && (
        <BottomSheet open={sheet} onOpenChange={(o) => useSessionUi.getState().setSheet(key, o)} title={agent?.name ?? "Session"} description="Note, context, btw, todos, subagents, files, agent chat and tree">
          <InspectorBody agentKey={key} />
        </BottomSheet>
      )}
      <BottomSheet open={list} onOpenChange={setList} title="Agents" description="Needs you first, then running, then to review. Swipe sideways to move between them.">
        <div className="flex flex-col gap-1">
          {keys.map((k) => (
            <PagerRow
              key={k}
              k={k}
              current={k === key}
              onPick={() => {
                setList(false);
                // A push, not the pager's replace: the sheet's back-button entry is still current
                // here, and replacing it would be undone when that entry is popped.
                if (k !== key) navigate({ name: "agent", ...parseAgentKey(k) });
              }}
            />
          ))}
        </div>
      </BottomSheet>
    </div>
  );
}
