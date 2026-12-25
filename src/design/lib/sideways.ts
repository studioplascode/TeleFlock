/*
 * Sideways swipes (the session pager, swipe rows, cards to throw, back from the edge) and what scrolls sideways under
 * them (code, tables, diffs, formulas, rows of chips and tabs): a pan that starts on such a block is the block's, to its
 * end and past it, and no swipe starts.
 */

/**
 * Whether a press may start the sideways swipe of the element that handles it. Not where the browser takes the pan, by
 * its own rule: the nearest scroller has it when `touch-action` allows it from the pressed element up to that scroller.
 * That holds whether or not there is more to scroll to: the browser cancels the pointer once it takes the pan, and the
 * few px the swipe saw by then read as a flick. Nor for a press that React brings from what the element's content opened
 * over the page (a sheet, the image viewer).
 */
export function startsSwipe({ target, currentTarget }: { target: EventTarget | null; currentTarget: Element }): boolean {
  if (!(target instanceof Element) || !currentTarget.contains(target)) return false;
  for (let el: Element | null = target; el && el !== currentTarget; el = el.parentElement) {
    const { touchAction, overflowX } = getComputedStyle(el);
    if (touchAction !== "auto" && !/pan-x|manipulation/.test(touchAction)) return true;
    if (overflowX === "auto" || overflowX === "scroll") return false;
  }
  return true;
}

/** Whether something around `target` is scrolled to the right: a drag to the right brings its start back. */
export function scrolledSideways(target: EventTarget | null): boolean {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) if (el.scrollLeft > 0) return true;
  return false;
}
