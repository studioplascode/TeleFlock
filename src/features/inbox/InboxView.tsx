import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCore, useInbox, useUi } from "@/core";
import { AnimatePresence, Button, CardFlight, EmptyState, FlightGroup, Kbd, PageHeader, StatusOrb, cn, fadeRise, useInView, useIsMobile, useWindowEvent } from "@/design";
import { DecidedSection } from "@/features/autoAnswer/DecidedForYou";
import { PullsInboxSection, useWaitingSets } from "@/features/pulls/InboxSection";
import { PrFeedbackInboxSection, useFeedbackGroups } from "@/features/prFeedback/InboxSection";
import { useDecisions } from "@/features/autoAnswer/hooks";
import { openAgent, openAnswerHud, openTerminal, wantsBeside } from "@/features/board/agentActions";
import { QuickAnswer } from "@/features/board/QuickAnswer";
import { typing } from "@/features/board/useBoardKeys";
import { UpdatesActions, UpdatesList, useUpdates } from "@/features/notify/NotificationCenter";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { ACTIONS, LANE_TITLE } from "@/features/shell/vocab";
import { SETTLE_MS } from "./hudRound";
import { keyedQuestion } from "./keyed";
import { LastAssistantText, NeedsHeader, NeedsQuestion } from "./NeedsContext";
import { SectionHeader } from "./SectionHeader";

/** The Inbox's keys (computers): number keys answer one question, the one that shows its numbers (`keyedQuestion`); J / K go to another. */
interface InboxKeys {
  keyed: string | undefined;
  /** The one J / K went to. */
  selected: string | null;
  /** Another question got the keys a moment ago: they answer nothing yet. */
  settling: boolean;
  onSeen(agentKey: string, seen: boolean): void;
  onFocus(agentKey: string | null): void;
  /** The focus is in this question no more. */
  onLeft(agentKey: string): void;
}

function useInboxKeys(keys: readonly string[], on: boolean): InboxKeys {
  const selected = useUi((s) => s.selectedKey);
  const [focused, onFocus] = useState<string | null>(null);
  const onLeft = useCallback((key: string) => onFocus((f) => (f === key ? null : f)), []);
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const onSeen = useCallback((key: string, is: boolean) => {
    setSeen((s) => {
      if (s.has(key) === is) return s;
      const next = new Set(s);
      if (is) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const keyed = on ? keyedQuestion(keys, { focused, selected, seen }) : undefined;
  const [held, setHeld] = useState(keyed);
  const [settling, setSettling] = useState(false);
  if (keyed !== held) {
    setHeld(keyed);
    setSettling(held !== undefined);
  }
  useEffect(() => {
    if (!settling) return;
    const t = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(t);
  }, [settling, keyed]);
  useWindowEvent(
    "keydown",
    (e) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      const d = e.key === "j" || e.key === "J" ? 1 : e.key === "k" || e.key === "K" ? -1 : 0;
      if (d === 0) return;
      // From where they went last (its card may still be scrolling in), else from the question that has the keys.
      const from = [focused, selected, keyed].find((k) => k != null && keys.includes(k));
      const next = keys[from == null ? 0 : Math.max(0, Math.min(keys.length - 1, keys.indexOf(from) + d))];
      if (next === undefined) return;
      e.preventDefault();
      // The keys go where J / K went, not back to the card the focus was left in.
      onFocus(null);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      useUi.getState().select(next);
      document.querySelector(`[data-inbox-question="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    },
    { on },
  );
  return { keyed, selected, settling, onSeen, onFocus, onLeft };
}

function InboxItem({ agentKey, index, mobile, keys }: { agentKey: string; index: number; mobile: boolean; keys: InboxKeys }) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useInView(ref, "200px");
  const controls = useRef<HTMLDivElement>(null);
  const { onSeen, onFocus, onLeft } = keys;
  const asks = useCore((s) => s.agents[agentKey]?.needs?.requestId);
  useEffect(() => {
    // A field that leaves with its question takes the focus along, and no blur says so.
    if (!ref.current?.contains(document.activeElement)) onLeft(agentKey);
  }, [agentKey, asks, onLeft]);
  useEffect(() => () => onLeft(agentKey), [agentKey, onLeft]);
  useEffect(() => {
    const el = controls.current;
    if (mobile || !el) return;
    // On screen: all of the answers, or, where they are taller than that, half a window of them.
    const io = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) onSeen(agentKey, entry.intersectionRatio > 0.98 || entry.intersectionRect.height > window.innerHeight / 2);
    }, { threshold: [0, 0.25, 0.5, 0.75, 0.99] });
    io.observe(el);
    return () => {
      io.disconnect();
      onSeen(agentKey, false);
    };
  }, [agentKey, mobile, onSeen]);
  const keyed = keys.keyed === agentKey;
  return (
    <CardFlight flightId={agentKey} {...fadeRise}>
      <article
        ref={ref}
        data-status="needs-you"
        data-inbox-question={agentKey}
        aria-label={`Waiting ${index + 1}`}
        onFocus={() => onFocus(agentKey)}
        onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && onFocus(null)}
        className={cn(
          "card-surface st-border-grad flex scroll-my-5 flex-col rounded-xl",
          mobile ? "gap-3 p-3.5" : "gap-3.5 p-5",
          keyed && keys.selected === agentKey && "outline-2 outline-offset-2 outline-accent/70",
        )}
      >
        <NeedsHeader agentKey={agentKey} />
        <LastAssistantText agentKey={agentKey} enabled={visible} />
        <NeedsQuestion agentKey={agentKey} />
        <div ref={controls}>
          <QuickAnswer agentKey={agentKey} appearance={mobile ? "big" : "card"} full numbered={keyed} hotkeys={keyed} paused={keys.settling} mobile={mobile} />
        </div>
        <div className={cn("flex flex-wrap gap-1.5 border-t border-line", mobile ? "-mb-1 pt-2" : "pt-3")}>
          <Button size="sm" variant="ghost" onClick={() => openAgent(agentKey)}>
            {ACTIONS.openSession.label}
          </Button>
          <Button size="sm" variant="ghost" onClick={(e) => openTerminal(agentKey, wantsBeside(e))}>
            {ACTIONS.terminal.label}
          </Button>
          {!mobile && (
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => openAnswerHud(agentKey)} trailing={<Kbd>{ACTIONS.answerNext.shortcut}</Kbd>}>
              Answer in HUD
            </Button>
          )}
        </div>
      </article>
    </CardFlight>
  );
}

/**
 * Inbox: everything waiting on you (oldest first, full question context), then what decide for me
 * answered for you that nobody reviewed yet, then unread updates. On computers one question has the
 * number keys, and shows them (`useInboxKeys`).
 */
export function InboxView() {
  const keys = useInbox();
  const decided = useDecisions().length;
  const reviews = useWaitingSets();
  const feedback = useFeedbackGroups().reduce((n, g) => n + g.items.length, 0);
  const updates = useUpdates();
  const mobile = useIsMobile();
  const inboxKeys = useInboxKeys(keys, !mobile);
  const setAnswerNext = useUi((s) => s.setAnswerNext);
  const subtitle = [
    keys.length > 0 ? `${keys.length} waiting` : "Nothing waiting",
    ...(reviews > 0 ? [`${reviews} pull request set${reviews === 1 ? "" : "s"} to review`] : []),
    ...(feedback > 0 ? [`${feedback} comment${feedback === 1 ? "" : "s"} for agents`] : []),
    ...(decided > 0 ? [`${decided} decided for you`] : []),
    updates.length > 0 ? `${updates.length} update${updates.length === 1 ? "" : "s"}` : "no updates",
  ].join(" · ");

  const body = (
    <div className={cn("flex flex-col", mobile ? "gap-6" : "gap-8")}>
      <section aria-label={LANE_TITLE.needs} className={cn("flex flex-col", mobile ? "gap-3" : "gap-3.5")}>
        <SectionHeader
          title={LANE_TITLE.needs}
          meta={keys.length > 0 ? `${keys.length} · oldest first` : undefined}
          actions={
            !mobile &&
            keys.length > 0 && (
              <span className="flex items-center gap-1 text-2xs font-semibold text-mute-2">
                <Kbd>1</Kbd>–<Kbd>9</Kbd> answer · <Kbd>J</Kbd> <Kbd>K</Kbd> move
              </span>
            )
          }
        />
        <FlightGroup arrangement={keys.join(" ")}>
          <AnimatePresence mode="popLayout" initial={false}>
            {keys.map((k, i) => (
              <InboxItem key={k} agentKey={k} index={i} mobile={mobile} keys={inboxKeys} />
            ))}
          </AnimatePresence>
        </FlightGroup>
        {keys.length === 0 && (
          <motion.div {...fadeRise} className="card-surface rounded-xl">
            <EmptyState
              compact
              icon={
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="size-6 text-done" aria-hidden>
                  <path d="M4 13.5 9 18.5 20 6.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              }
              title="Nobody is waiting on you"
              description="Questions and approvals land here, oldest first."
            />
          </motion.div>
        )}
      </section>

      <PullsInboxSection mobile={mobile} />

      <PrFeedbackInboxSection mobile={mobile} />

      <DecidedSection mobile={mobile} />

      <section aria-label="Updates" className="flex flex-col gap-2">
        <SectionHeader title="Updates" meta={updates.length > 0 ? `${updates.length} unread · newest first` : undefined} actions={<UpdatesActions />} />
        <UpdatesList items={updates} className={cn("card-surface rounded-xl", mobile ? "p-1.5" : "p-2")} />
      </section>
    </div>
  );

  if (mobile) {
    return (
      <div className="flex min-h-full flex-col">
        <MobileHeader title="Inbox" subtitle={subtitle} />
        <div className="px-3 pt-1 pb-5">{body}</div>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-[820px] flex-col gap-6 px-8 pt-7 pb-12">
      <PageHeader
        title="Inbox"
        meta={
          <>
            <StatusOrb status={keys.length > 0 ? "needs-you" : decided > 0 ? "review" : "done"} size={7} label={null} />
            {subtitle}
          </>
        }
        actions={
          keys.length > 0 && (
            <Button variant="sunset" size="sm" onClick={() => setAnswerNext(true)} trailing={<Kbd>{ACTIONS.answerNext.shortcut}</Kbd>}>
              {ACTIONS.answerNext.label}
            </Button>
          )
        }
      />
      {body}
    </div>
  );
}
