import { Check, Clock, ListTodo, Moon } from "lucide-react";
import { animate, motion, useMotionValue } from "motion/react";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { AgentGlyph, cn, type FitMeasure, IconButton, ownPress, spring, startsSwipe, Tabs, TabsContent, TabsList, TabsTrigger, Tile, TiltCard, toast, useMinWidth, useStepFit } from "@/design";
import { clock } from "@/features/beforeYouGo/forecast";
import { openBeforeYouGo } from "@/features/beforeYouGo/store";
import { formatClock } from "@/features/session/resume/words";
import { ACTIONS } from "@/features/shell/vocab";
import { openAgent } from "../agentActions";
import { CardMenuButton } from "../CardMenu";
import { PrProbe } from "../worktreePr";
import { blockerOf } from "./actions";
import type { Entry } from "./entries";
import { type CardSize, HEADLINE, Words } from "./CardParts";
import { isQuiet, leadOf, linesOf, lineTime, textOf } from "./hours";
import { HoursSide, noHostWords } from "./HoursSide";
import { NextSide, OwnButton, PutOff, useAwayWords } from "./NextSide";
import { LATER_MS, type Side } from "./passOver";
import { putOffEntry, takeBack } from "./store";
import { type CardState, useCard } from "./useCard";
import { useHours } from "./useHours";
import { briefOf, factOf } from "./words";

/*
 * The card at the top right of the board, and under Needs you on the phone: one place, two sides. Next up shows one
 * finished or stuck agent at a time with the button for what is left to do on it; the next two hours show when it pays to
 * look again and what happens without the user. Which side shows: `useCard`.
 */

const NAME: Record<Side, string> = { next: "Next up", hours: "Next two hours" };
/** Dragged this far, or flicked, the card turns. */
const SWIPE_PX = 48;
const SWIPE_VELOCITY = 400;

/* ───────────────────────── the frame ───────────────────────── */

/** The card's root: watches for the hand on it, and asks about its agents' pull requests while it is on screen. */
function Root({ card, className, children }: { card: CardState; className: string; children: ReactNode }) {
  return (
    <section
      ref={card.root}
      aria-label={`${NAME.next} and the ${NAME.hours.toLowerCase()}`}
      className={cn("relative flex min-w-0", className)}
      {...card.hand}
      onKeyDown={ownPress}
    >
      {card.ask.map((key) => (
        <PrProbe key={key} agentKey={key} />
      ))}
      <Tabs value={card.side} defaultValue="next" activationMode="manual" variant="pill" onValueChange={(side) => card.turn(side as Side)} className="contents">
        {children}
      </Tabs>
    </section>
  );
}

/** Both sides by name, the one that shows lit; the arrow keys turn the card. `icons`: a short window's. */
function Switch({ card, short = false, icons = false, className }: { card: CardState; short?: boolean; icons?: boolean; className?: string }) {
  const count = card.entries.length;
  const clear = count === 0 && card.up.length > 0;
  const away = useAwayWords(card);
  const about = `${NAME.next}: ${clear ? "nothing waits for you" : count}${away ? ` · ${away}` : ""}`;
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Home") card.turn("next");
    else if (e.key === "End") card.turn("hours");
    // The focus goes to the other name (Radix moves it): the card turns with it.
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") card.turn((e.target as HTMLElement).dataset.side === "next" ? "hours" : "next");
  };
  const tab = cn("rounded-xs font-semibold", icons ? "size-6 justify-center p-0" : "h-6 gap-1.5 px-2 font-display text-2xs tracking-(--tracking-kicker) uppercase");
  return (
    <TabsList aria-label="What this card shows" onKeyDown={onKeyDown} className={cn("shrink-0 gap-0.5 rounded-[8px] p-0.5", className)}>
      <TabsTrigger value="next" data-side="next" aria-label={about} title={about} className={tab}>
        {icons ? <ListTodo /> : NAME.next}
        {!icons && (clear ? <Check className="text-done" /> : <span className="rounded-full bg-ink/8 px-1.5 font-sans font-bold tracking-normal tabular">{count}</span>)}
      </TabsTrigger>
      <TabsTrigger value="hours" data-side="hours" aria-label={NAME.hours} title={NAME.hours} className={tab}>
        {icons ? <Clock /> : short ? "2 hours" : NAME.hours}
      </TabsTrigger>
    </TabsList>
  );
}

/**
 * The side that shows. It slides in from where it lies, and follows a finger that swipes over it (a pan, not motion's
 * drag: what moves the card under the finger, a new question above it, would leave a dragged one off its place).
 */
function Panel({ card, className, children }: { card: CardState; className?: string; children: ReactNode }) {
  const x = useMotionValue(0);
  // What the press on the panel is: it may become a swipe, is one, or belongs to something else.
  const press = useRef<"open" | "swipe" | "other">("other");
  return (
    <motion.div
      style={{ x, touchAction: "pan-y" }}
      className={cn("flex min-h-0 min-w-0 flex-1", className)}
      onPointerDownCapture={(e) => {
        press.current = e.pointerType !== "mouse" && startsSwipe(e) && !(e.target as Element).closest("input, textarea") ? "open" : "other";
      }}
      onPan={(_, { offset }) => {
        if (press.current === "open") press.current = Math.abs(offset.x) > Math.abs(offset.y) ? "swipe" : "other";
        if (press.current === "swipe") x.set(offset.x * 0.4);
      }}
      onPanEnd={(e, { offset, velocity }) => {
        if (press.current !== "swipe") return;
        if (e.type === "pointercancel" || (Math.abs(offset.x) < SWIPE_PX && Math.abs(velocity.x) < SWIPE_VELOCITY)) {
          void animate(x, 0, spring.snappy);
          return;
        }
        x.jump(0);
        // Two sides in a ring: either way leads to the other one, which comes in from the side the finger left.
        card.turn(card.side === "next" ? "hours" : "next", (velocity.x || offset.x) < 0 ? 1 : -1);
      }}
      onClickCapture={(e) => {
        // The swipe may end over a button: that was no click on it.
        if (press.current === "swipe" && e.detail > 0) {
          e.preventDefault();
          e.stopPropagation();
        } else card.onClickCapture(e);
      }}
    >
      <motion.div key={card.side} initial={card.from !== 0 && { opacity: 0, x: card.from * 28 }} animate={{ opacity: 1, x: 0 }} transition={spring.smooth} className="flex min-w-0 flex-1">
        <TabsContent value={card.side} asChild className="flex min-w-0 flex-1 data-[state=active]:animate-none">
          <div ref={card.panel} tabIndex={-1}>
            {children}
          </div>
        </TabsContent>
      </motion.div>
    </motion.div>
  );
}

/* ───────────────────────── a tile, a phone's card ───────────────────────── */

function later(e: Entry): void {
  putOffEntry(e);
  toast({
    title: `${e.agent.name} is put off until ${clock(Date.now() + LATER_MS)}`,
    description: "Or until it has worked again.",
    status: "idle",
    action: { label: "Undo", onClick: () => takeBack([e.key]) },
  });
}

/** The header's two parts side by side, with a gap. (Its scroll width has the last button's hit area in it on a touch screen.) */
const sideBySide: FitMeasure = (el) => ({ room: el.clientWidth, need: Array.from(el.children, (c) => (c as HTMLElement).offsetWidth).reduce((a, b) => a + b, 8) });

/** The switch, and what the side that shows can do as a whole. The names go short where they don't fit. */
function Header({ card, size }: { card: CardState; size: CardSize }) {
  const ref = useRef<HTMLElement>(null);
  const short = useStepFit(ref, 1, sideBySide) === 1;
  const { front } = card;
  const quiet = "relative shrink-0 rounded-xs text-2xs font-bold text-mute touch-hit-tight focus-ring hover:text-ink";
  return (
    <header ref={ref} className="flex h-5 shrink-0 items-center gap-2">
      <Switch card={card} short={short} className="-ml-1.5" />
      {/* As in the panel: a second click right after the entry changed isn't meant for the next one. */}
      <span className="ml-auto flex shrink-0 items-center gap-2" onClickCapture={card.onClickCapture}>
        {card.side === "next" && front ? (
          <>
            <button type="button" className={quiet} title={`Hide ${front.agent.name} for 3 hours, or until it has worked again`} onClick={() => later(front)}>
              Later
            </button>
            <span className="-my-1.5 -mr-1.5">
              {/* An open menu closes with its entry, and never acts on the next one's agent. */}
              <CardMenuButton key={front.key} agentKey={front.key} lane="review" mobile={size === "phone"} />
            </span>
          </>
        ) : size === "wide" ? (
          <button type="button" className={cn(quiet, "inline-flex items-center gap-1.5")} title={ACTIONS.beforeYouGo.description} onClick={openBeforeYouGo}>
            <Moon className="size-3" aria-hidden />
            Going away…
          </button>
        ) : (
          <IconButton label="Going away…" size="sm" className="-my-1.5 -mr-1.5" onClick={openBeforeYouGo}>
            <Moon />
          </IconButton>
        )}
      </span>
    </header>
  );
}

/** Next up with nothing in it: what was put off, what waits on hosts that are offline, and the next two hours below. */
function NothingWaits({ card, size }: { card: CardState; size: CardSize }) {
  const away = useAwayWords(card);
  const online = card.up.length > 0;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <p className={cn(HEADLINE, size === "phone" && "text-lg")}>{online ? "Nothing waits for you" : noHostWords(card)}</p>
      <PutOff hidden={card.hidden} />
      {away && <p className="mt-1 truncate text-xs text-mute">{away}</p>}
      {online && (
        <div className="mt-2.5 flex min-h-0 flex-1 flex-col border-t border-line pt-2">
          <HoursSide card={card} size={size === "wide" ? "narrow" : size} rows={3} />
        </div>
      )}
    </div>
  );
}

function Body({ card, size }: { card: CardState; size: CardSize }) {
  if (card.side === "hours") return <HoursSide card={card} size={size} rows={size === "narrow" ? 6 : 5} />;
  return card.front ? <NextSide card={card} front={card.front} size={size} /> : <NothingWaits card={card} size={size} />;
}

/** The board's tile: two columns wide (`WIDE_PX` for its content) it draws bars and shows the next three beside the entry. */
const WIDE_PX = 420;

export function NextUpTile({ className }: { className?: string }) {
  const card = useCard();
  const size = useMinWidth(card.root, WIDE_PX) ? "wide" : "narrow";
  return (
    <TiltCard className={cn("rounded-tile", className)} maxTilt={2} disabled={card.typing}>
      <Tile asChild>
        <Root card={card} className="h-(--bento-h) flex-col overflow-hidden p-5">
          <Header card={card} size={size} />
          <Panel card={card} className="mt-3">
            <Body card={card} size={size} />
          </Panel>
        </Root>
      </Tile>
    </TiltCard>
  );
}

/** The phone's card. Nothing while no host is online and none is on its way back. */
export function NextUpPhone() {
  const card = useCard();
  if (card.up.length === 0 && card.entries.length === 0) return null;
  return (
    <Tile asChild>
      {/* one height for both sides: what lies below doesn't move when the card turns */}
      <Root card={card} className="min-h-67 flex-col overflow-hidden rounded-xl p-4">
        <Header card={card} size="phone" />
        <Panel card={card} className="mt-3">
          <Body card={card} size="phone" />
        </Panel>
      </Root>
    </Tile>
  );
}

/* ───────────────────────── a short window ───────────────────────── */

/** Two lines of the strip: what is, and what comes after it. */
function Lines({ top, below }: { top: ReactNode; below?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="min-w-0 truncate text-xs font-bold text-ink">{top}</span>
      {below && <span className="min-w-0 truncate text-2xs text-mute">{below}</span>}
    </span>
  );
}

function StripNext({ e, card }: { e: Entry; card: CardState }) {
  const more = card.entries.length - 1;
  return (
    <>
      <AgentGlyph name={e.agent.name} size={24} />
      <Lines
        top={
          <button type="button" className="max-w-full truncate rounded-xs focus-ring hover:underline" title={factOf(e)} onClick={() => openAgent(e.key)}>
            {e.left === "cutOff" ? "Cut off" : briefOf(e)}
          </button>
        }
        below={<Words whole name={e.agent.name} after={more > 0 ? ` · then ${more} more` : ""} />}
      />
      {!blockerOf(e) && <OwnButton e={e} card={card} short />}
    </>
  );
}

function StripHours({ card }: { card: CardState }) {
  const { hours, now } = useHours(card.up, card.watched);
  const online = card.up.length > 0;
  const lead = online ? leadOf(hours, now) : { after: noHostWords(card) };
  // Next up shows, with nothing in it.
  const empty = online && card.side === "next";
  const { automation, reset } = hours.next;
  const at = (t: number) => formatClock(t, now, { hourCycle: "h23" });
  const lines = linesOf(hours, now).map((l) => (l.at > now ? `${textOf(l)} ${lineTime(l, now)}` : textOf(l)));
  if (empty) lines.unshift(textOf(lead));
  else if (isQuiet(hours) && automation) lines.push(`${automation.name}, ${at(automation.at)}`);
  else if (isQuiet(hours) && reset) lines.push(`${reset.name} resets ${at(reset.at)}`);
  return (
    <>
      <Lines top={empty ? "Nothing waits for you" : <Words whole {...lead} />} below={lines.slice(0, 2).join(" · ")} />
      <IconButton label="Going away…" size="sm" onClick={openBeforeYouGo}>
        <Moon />
      </IconButton>
    </>
  );
}

/** The card's cell in the strip of a short window: one line and the button. */
export function NextUpCell() {
  const card = useCard();
  return (
    <Root card={card} className="h-full items-center gap-2 px-4">
      <Panel card={card} className="order-first">
        <div className={cn("flex min-w-0 flex-1 items-center gap-2.5", card.front && card.hosts.get(card.front.agent.hostId) !== "up" && "opacity-70 grayscale-[0.6]")}>
          {card.side === "next" && card.front ? <StripNext key={card.front.key} e={card.front} card={card} /> : <StripHours card={card} />}
        </div>
      </Panel>
      <Switch card={card} icons />
    </Root>
  );
}
