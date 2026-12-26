import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { navigate, useAgent, useCore, useInbox, useUi } from "@/core";
import { Dialog, DialogContent, Kbd, NumberTicker, cn, spring, useIsMobile } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { QuickAnswer } from "@/features/board/QuickAnswer";
import { VIEWS } from "@/features/shell/vocab";
import { isTyping } from "./AnswerParts";
import { needsOptions } from "./answers";
import { useGivenAnswers } from "./given";
import { type HudRound, follow, hudQueue, moved, onScreen, SETTLE_MS, startRound } from "./hudRound";
import { LastAssistantText, NeedsHeader, NeedsQuestion } from "./NeedsContext";
import { earlierChoices, useTicks } from "./ticks";

type Dir = 1 | -1 | 0;

const slide = {
  enter: (dir: Dir) => ({ opacity: 0, x: dir === 0 ? 0 : dir * 70, y: dir === 0 ? 46 : 0, scale: dir === 0 ? 0.94 : 1, filter: "blur(4px)" }),
  center: { opacity: 1, x: 0, y: 0, scale: 1, filter: "blur(0px)" },
  exit: (dir: Dir) =>
    dir === 0
      ? { opacity: 0, y: -60, scale: 0.9, filter: "blur(6px)", transition: { duration: 0.38, ease: [0.4, 0, 0.2, 1] as const } }
      : { opacity: 0, x: -dir * 70, filter: "blur(4px)", transition: { duration: 0.2 } },
};

/** Burst ring when an answer lands. */
function AnswerBurst() {
  return (
    <motion.span
      aria-hidden
      className="pointer-events-none absolute top-1/2 left-1/2 z-raised size-24 rounded-full border-2 border-done"
      style={{ x: "-50%", y: "-50%" }}
      initial={{ scale: 0.3, opacity: 0.9 }}
      animate={{ scale: 4, opacity: 0 }}
      transition={{ duration: 0.8, ease: "easeOut" }}
    />
  );
}

/**
 * Ctrl+J "answer next" overlay: cycles blocked agents oldest-first with their context. An answer moves on
 * at once; one that doesn't get through brings its question back, next in line (`hudRound.ts`).
 * 1…N answer, or tick on a multi-select, whose ticks Enter sends (Other is N+1) · ← previous question of a multi-question
 * ask · S skips a form's question · Tab/J/K move · Enter opens the session · Esc closes.
 */
export function AnswerNextHud() {
  const open = useUi((s) => s.answerNextOpen);
  const setOpen = useUi((s) => s.setAnswerNext);
  const inbox = useInbox();
  const requests = useCore(useShallow((s) => Object.fromEntries(inbox.map((k) => [k, s.agents[k]?.needs?.requestId]))));
  const given = useGivenAnswers((s) => s.byAgent);
  const selected = useUi((s) => (s.answerNextOpen ? s.selectedKey : null));
  const mobile = useIsMobile();
  const queue = hudQueue(inbox, (k) => requests[k], given);
  const [round, setRound] = useState<HudRound>(() => startRound([], null));
  const [dir, setDir] = useState<Dir>(1);
  // an answer moved on a moment ago
  const [settling, setSettling] = useState(false);
  const [shown, setShown] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const cur = onScreen(round, queue);
  const agent = useAgent(cur ?? "");

  // Set during render: the card leaves and the next one comes on the very frame the answer is given.
  if (open !== shown) {
    // opening: start at the board selection when it needs you, else the oldest
    setShown(open);
    setSettling(false);
    if (open) {
      setRound(startRound(queue, selected));
      setDir(1);
    }
  } else if (open) {
    const next = follow(round, queue, (k) => requests[k]);
    if (next !== round) setRound(next);
    if (next.gone > round.gone || (round.picked === null && next.picked !== null)) {
      setDir(0);
      setSettling(true);
    }
  }

  useEffect(() => {
    if (!settling) return;
    // the field or button the answer was given with leaves with its card
    stage.current?.closest<HTMLElement>("[role='dialog']")?.focus({ preventScroll: true });
    const t = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(t);
  }, [settling, cur]);

  // all clear: celebrate briefly, then close
  const clear = queue.length === 0;
  const answered = round.gone - round.back;
  useEffect(() => {
    if (!open || !clear) return;
    const t = window.setTimeout(() => setOpen(false), answered > 0 ? 1600 : 2600);
    return () => clearTimeout(t);
  }, [open, clear, answered, setOpen]);

  const move = (d: 1 | -1) => {
    if (queue.length < 2) return;
    setDir(d);
    setRound(moved(round, queue, d));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (k === "Tab" || k === "j" || k === "J" || k === "ArrowDown") move(e.shiftKey && k === "Tab" ? -1 : 1);
    else if (k === "k" || k === "K" || k === "ArrowUp") move(-1);
    else if (k === "Enter" && cur && !settling && !e.repeat && !(e.target instanceof HTMLButtonElement)) {
      setOpen(false);
      openAgent(cur);
    } else return;
    e.preventDefault();
  };

  const needs = agent?.needs;
  const [ticked] = useTicks(cur ?? "", needs?.requestId ?? "", needs?.multi ? earlierChoices(needs) : []);
  // number keys: the options plus Other (N+1); none for input requests, terminal-only prompts or a secret
  const keyCount = needs?.answerable && !needs.secret ? needsOptions(needs).length + (needs.allowOther ? 1 : 0) : 0;
  const index = cur ? queue.indexOf(cur) : -1;
  // answers given here that the host doesn't have yet
  const sending = inbox.filter((k) => given[k]?.taken === false && given[k].requestId === requests[k]).length;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        width={720}
        onKeyDown={onKeyDown}
        aria-describedby={undefined}
        icon={
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
            <path d="M10 2.5 3.5 11H10l-1 6.5L16.5 9H10z" strokeLinejoin="round" />
          </svg>
        }
        title={
          <span className="flex items-baseline gap-2">
            Answer next
            {!clear && (
              <span className="text-md font-semibold text-mute tabular">
                <NumberTicker value={Math.max(1, index + 1)} /> of <NumberTicker value={queue.length} />
              </span>
            )}
          </span>
        }
        description={mobile ? undefined : `Oldest question first. ${needs?.multi ? "Number keys tick, Enter sends the ticks, Tab moves." : "Number keys answer, Tab moves, Enter opens the session."}`}
        className={cn(mobile && "p-5")}
      >
        <div ref={stage} className={cn("relative min-h-72 overflow-hidden", settling && "pointer-events-none")}>
          {round.gone > 0 && <AnswerBurst key={round.gone} />}
          <AnimatePresence mode="popLayout" custom={dir} initial={false}>
            {cur && agent?.needs ? (
              <motion.div
                key={cur}
                custom={dir}
                variants={slide}
                initial="enter"
                animate="center"
                exit="exit"
                transition={spring.smooth}
                className="flex flex-col gap-3.5"
              >
                <NeedsHeader agentKey={cur} />
                <LastAssistantText agentKey={cur} />
                <NeedsQuestion agentKey={cur} />
                <QuickAnswer agentKey={cur} appearance={mobile ? "big" : "card"} full numbered={!mobile} hotkeys={!mobile} paused={settling} mobile={mobile} />
              </motion.div>
            ) : (
              <motion.div
                key="clear"
                className="grid min-h-72 place-items-center text-center"
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                transition={spring.bouncy}
              >
                <div className="flex flex-col items-center gap-3">
                  <motion.span
                    data-status="done"
                    className="grid size-16 place-items-center rounded-full st-bg"
                    initial={{ rotate: -120, scale: 0.4 }}
                    animate={{ rotate: 0, scale: 1 }}
                    transition={spring.bouncy}
                  >
                    <svg viewBox="0 0 24 24" className="size-8" aria-hidden>
                      <path d="M5 12.5 10 17.5 19 7.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </motion.span>
                  <p className="font-display text-2xl font-bold text-ink">All clear</p>
                  <p className="text-sm text-mute">
                    {sending > 0 ? `${sending === 1 ? "An answer is" : `${sending} answers are`} still on the way.` : answered > 0 ? `${answered} answered — everyone is back to work.` : "Nobody is waiting on you."}
                  </p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {(!clear || !mobile) && (
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3 text-2xs font-semibold text-mute-2">
            {!mobile && !clear && (
              <>
                {keyCount > 0 && (
                  <span>
                    <Kbd>1</Kbd>
                    {keyCount > 1 && (
                      <>
                        –<Kbd>{Math.min(keyCount, 9)}</Kbd>
                      </>
                    )}{" "}
                    {needs?.multi ? "tick" : "answer"}
                  </span>
                )}
                {needs?.answerable && needs.step?.canBack && (
                  <span>
                    <Kbd>←</Kbd> previous question
                  </span>
                )}
                {needs?.answerable && needs.step?.canSkip && (
                  <span>
                    <Kbd>S</Kbd> {needs.step.card ? "skip card" : "skip question"}
                  </span>
                )}
                <span>
                  <Kbd>Tab</Kbd> <Kbd>J</Kbd> <Kbd>K</Kbd> move
                </span>
                <span>
                  <Kbd>↵</Kbd> {ticked.length > 0 ? `send ${ticked.length}` : "open session"}
                </span>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                navigate({ name: "inbox" });
              }}
              className="ml-auto flex items-center gap-1.5 rounded-xs font-bold text-accent-ink hover:text-ink focus-ring"
            >
              All in {VIEWS.inbox.label}
              {!mobile && <span className="font-semibold text-mute-2">· {VIEWS.inbox.shortcut}</span>}
            </button>
            {!mobile && (
              <span>
                <Kbd>Esc</Kbd> close
              </span>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
