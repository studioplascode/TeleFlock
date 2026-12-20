import { calcGeneratorDuration, generateLinearEasing, type HTMLMotionProps, motion, spring as springCurve, supportsLinearEasing } from "motion/react";
import { Component, createContext, type ReactNode, useContext, useLayoutEffect, useRef } from "react";
import { spring } from "./springs";

export { AnimatePresence } from "motion/react";

/** One FlightGroup mount's cards: each CardFlight's element by flightId. */
type Cards = Map<string, HTMLElement>;

const CardsContext = createContext<Cards | null>(null);

/** A flight's Web Animations id: a new arrangement ends the flights under way before it measures. */
const FLIGHT = "tf-flight";

let timing: { duration: number; easing: string } | undefined;

/** `spring.flight` as Web Animations timing: the spring sampled into `linear()`, an overshooting ease where that is missing. */
function flightTiming(): { duration: number; easing: string } {
  if (!timing) {
    const { visualDuration, bounce } = spring.flight;
    const curve = springCurve({ keyframes: [0, 1], visualDuration, bounce });
    const duration = calcGeneratorDuration(curve);
    timing = supportsLinearEasing()
      ? { duration, easing: generateLinearEasing((p) => curve.next(duration * p).value, duration) }
      : { duration: visualDuration * 1000, easing: "cubic-bezier(0.22, 1.12, 0.36, 1)" };
  }
  return timing;
}

/** Every card that moved flies from where it was drawn (`from`) to where it lies now. */
function fly(cards: Cards, from: Map<string, DOMRect>): void {
  // a flight under way ends: the boxes read below are the cards' places, `from` included the flight's offset
  for (const el of cards.values()) for (const a of el.getAnimations()) if (a.id === FLIGHT) a.cancel();
  const moves: [HTMLElement, number, number][] = [];
  const h = window.innerHeight;
  for (const [id, el] of cards) {
    const a = from.get(id);
    if (!a || (a.width === 0 && a.height === 0)) continue;
    const b = el.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    // a card that stayed put, isn't laid out, or was off screen before and after doesn't fly
    if ((Math.abs(dx) < 1 && Math.abs(dy) < 1) || (b.width === 0 && b.height === 0) || ((a.bottom < 0 || a.top > h) && (b.bottom < 0 || b.top > h))) continue;
    moves.push([el, dx, dy]);
  }
  if (moves.length === 0) return;
  const { duration, easing } = flightTiming();
  for (const [el, dx, dy] of moves) el.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0px 0px" }], { id: FLIGHT, duration, easing });
}

interface FlightGroupProps {
  /**
   * Everything that moves a card, e.g. every lane's keys in order. Cards are measured only when it changes, so
   * a card that re-renders for its data costs no layout read.
   */
  arrangement: string;
  children: ReactNode;
}

/**
 * Lanes whose cards fly: wrap them in one FlightGroup and each card in a CardFlight. When `arrangement` changes,
 * every card's box is read right before React changes the DOM and again right after, and each card that moved
 * flies from where it was drawn to its new place: a card that changed lanes (a new element) from its old card's
 * place, its neighbours from theirs. A flight is a Web Animation of `translate` without fill: the browser runs it
 * and drops it when it ends, and nothing is written to the card's style, so no card is ever left away from its
 * slot, whatever happens to the page's frames meanwhile (motion's layout projection kept its offset until motion's
 * own frame loop came back to clear it). Flights stay within one mount of the group.
 */
export class FlightGroup extends Component<FlightGroupProps> {
  private readonly cards: Cards = new Map();

  override getSnapshotBeforeUpdate(prev: Readonly<FlightGroupProps>): Map<string, DOMRect> | null {
    if (prev.arrangement === this.props.arrangement || this.cards.size === 0) return null;
    // none under Reduced motion or while the window is inactive, as MotionProvider has motion's own animations jump
    const { motion: level, active } = document.documentElement.dataset;
    if (level === "reduced" || active === "false") return null;
    const from = new Map<string, DOMRect>();
    for (const [id, el] of this.cards) from.set(id, el.getBoundingClientRect());
    return from;
  }

  override componentDidUpdate(_prev: Readonly<FlightGroupProps>, _state: unknown, from: Map<string, DOMRect> | null): void {
    if (from) fly(this.cards, from);
  }

  override render(): ReactNode {
    return <CardsContext.Provider value={this.cards}>{this.props.children}</CardsContext.Provider>;
  }
}

export interface CardFlightProps extends HTMLMotionProps<"div"> {
  /** Agent id: the card that takes this one's place in another lane flies from where this one was. */
  flightId: string;
  /** No flight (e.g. while dnd-kit drags this card: dnd-kit draws it then). */
  grounded?: boolean;
}

/**
 * A card that flies when its FlightGroup's arrangement moves it (to another lane, or as its neighbours come and go).
 * Render each card exactly once, in its current lane. A motion.div otherwise (enter/exit props work); outside a
 * FlightGroup it never flies. The flight animates `translate`, so a `translate` of the card's own is lost meanwhile.
 */
export function CardFlight({ flightId, grounded = false, ...rest }: CardFlightProps) {
  const cards = useContext(CardsContext);
  const ref = useRef<HTMLDivElement>(null);
  // a layout effect: registered before the group's componentDidUpdate measures, gone before it measures again
  useLayoutEffect(() => {
    const el = ref.current;
    if (!cards || grounded || !el) return;
    cards.set(flightId, el);
    return () => {
      if (cards.get(flightId) === el) cards.delete(flightId);
    };
  }, [cards, flightId, grounded]);
  return <motion.div {...rest} ref={ref} />;
}
