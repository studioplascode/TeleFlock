/**
 * What the desktop session header (`SessionHeader`) gives up as it narrows (a document or the Browser beside the
 * session, a turn's Stop button, a small window, large text), so what tells sessions apart stays readable: the agent's
 * name keeps 12 of its characters, all of a shorter name, and so does its task's title on the line below, while what
 * sits beside them gives way first, one part at a time (`useStepFit`), the part the user needs least to know the
 * session first. Only once all of it is gone does a name or title give up its 12 characters. Nothing else shrinks to
 * fit: a part shows as it is, or not at all.
 */

/** Characters of the name, and of the title, that stay readable before anything beside them cuts them. */
const READABLE_CHARS = 12;

/** The ellipsis after them, in characters: it is wider than a letter. */
const ELLIPSIS_CHARS = 2;

/**
 * The width (px) a text laid out `width` wide keeps: its share for 12 characters and the ellipsis after them, or all
 * of a text that short.
 */
export function readableWidth(text: string, width: number): number {
  const kept = READABLE_CHARS + ELLIPSIS_CHARS;
  const chars = [...text].length;
  return chars > kept ? (width * kept) / chars : width;
}

/** What shares the name's room, on its line and in the header's row beside it. */
export type NamePart = "esc" | "server" | "words" | "turn" | "heartbeat" | "costWord" | "finishWords" | "cost" | "pill";

/**
 * The order they give way in: the Stop button's Esc hint (its tooltip names the key), the dev server's name (its port
 * stays), the Focus, Terminal and Browser words (their icons stay), the heartbeat, the turn's clock, "session" after
 * the cost, a finished agent's Review and Mark done words (their icons stay too), then the cost and the state pill. The
 * pill outlasts the cost (a question waiting, a turn to review) unless a turn runs: its Stop button says as much then.
 */
const NAME_ORDER: readonly NamePart[] = ["esc", "server", "words", "heartbeat", "turn", "costWord", "finishWords", "cost", "pill"];
const NAME_ORDER_RUNNING: readonly NamePart[] = ["esc", "server", "words", "heartbeat", "turn", "costWord", "pill", "cost"];

/**
 * What shares the title's line, in the order it gives way: the pane, the repo and branch, the radar chip's words (its
 * symbol stays: a chip never shrinks below it), the radar chip, the host. The pane and the repo show only beside the
 * whole title, the rest beside its first 12 characters.
 */
export type TitlePart = "pane" | "repo" | "radarWords" | "radar" | "host";

const TITLE_ORDER: readonly TitlePart[] = ["pane", "repo", "radarWords", "radar", "host"];

export interface Fit<P extends string> {
  /** The parts on offer that still show. */
  shown: ReadonlySet<P>;
  /** The last step there is: every part on offer gone. */
  last: number;
}

/** At `step`, the first `step` parts on offer (in `order`) are gone. */
function fitOf<P extends string>(order: readonly P[], offered: ReadonlySet<P>, step: number): Fit<P> {
  const parts = order.filter((p) => offered.has(p));
  return { shown: new Set(parts.slice(Math.min(Math.max(step, 0), parts.length))), last: parts.length };
}

/** What shows beside the name at `step` of its fit; `running`: a turn runs and its Stop button shows. */
export function nameFit(step: number, offered: ReadonlySet<NamePart>, running: boolean): Fit<NamePart> {
  return fitOf(running ? NAME_ORDER_RUNNING : NAME_ORDER, offered, step);
}

/** What shows beside the title at `step` of its fit. */
export function titleFit(step: number, offered: ReadonlySet<TitlePart>): Fit<TitlePart> {
  return fitOf(TITLE_ORDER, offered, step);
}
