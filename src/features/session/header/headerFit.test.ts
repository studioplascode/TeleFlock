import { describe, expect, test } from "bun:test";
import { type NamePart, nameFit, readableWidth, type TitlePart, titleFit } from "./headerFit";

const ALL_NAME: ReadonlySet<NamePart> = new Set(["esc", "server", "words", "turn", "heartbeat", "costWord", "finishWords", "cost", "pill"]);
const ALL_TITLE: ReadonlySet<TitlePart> = new Set(["pane", "repo", "radarWords", "radar", "host"]);

/** The parts gone at each step, in the order they went. */
function goneOrder<P extends string>(fit: (step: number) => { shown: ReadonlySet<P>; last: number }, all: ReadonlySet<P>): P[] {
  const gone: P[] = [];
  for (let step = 1; step <= fit(0).last; step++) gone.push(...[...all].filter((p) => fit(step - 1).shown.has(p) && !fit(step).shown.has(p)));
  return gone;
}

describe("beside the name", () => {
  test("a header with room shows everything", () => {
    expect([...nameFit(0, ALL_NAME, false).shown].sort()).toEqual([...ALL_NAME].sort());
  });

  test("hints and words go first, then the heartbeat and the turn's clock, Mark done's words, the cost, the state pill last", () => {
    expect(goneOrder((s) => nameFit(s, ALL_NAME, false), ALL_NAME)).toEqual(["esc", "server", "words", "heartbeat", "turn", "costWord", "finishWords", "cost", "pill"]);
  });

  test("while a turn runs the pill goes before the cost: the Stop button says it runs", () => {
    const running = new Set([...ALL_NAME].filter((p) => p !== "finishWords"));
    expect(goneOrder((s) => nameFit(s, running, true), running)).toEqual(["esc", "server", "words", "heartbeat", "turn", "costWord", "pill", "cost"]);
  });

  test("steps exist only for what the header has: a split's compact header without cost or turn", () => {
    const offered = new Set<NamePart>(["pill", "server"]);
    expect(nameFit(0, offered, false)).toEqual({ shown: new Set(["server", "pill"]), last: 2 });
    expect(nameFit(1, offered, false).shown).toEqual(new Set(["pill"]));
    expect(nameFit(2, offered, false).shown).toEqual(new Set());
    expect(nameFit(9, offered, false).shown).toEqual(new Set());
  });
});

describe("beside the title", () => {
  test("the pane goes first, then the repo, then the radar chip's words (its symbol stays), then the chip, the host last", () => {
    expect(goneOrder((s) => titleFit(s, ALL_TITLE), ALL_TITLE)).toEqual(["pane", "repo", "radarWords", "radar", "host"]);
  });

  test("a radar chip never loses its symbol before its words: the symbol alone shows between them", () => {
    const offered = new Set<TitlePart>(["radarWords", "radar"]);
    expect(titleFit(1, offered).shown).toEqual(new Set(["radar"]));
    expect(titleFit(2, offered)).toEqual({ shown: new Set(), last: 2 });
  });
});

describe("readable width", () => {
  test("a text no longer than 12 characters and an ellipsis keeps all of its width", () => {
    expect(readableWidth("presenter", 92.6)).toBe(92.6);
    expect(readableWidth("fourteen-chars", 140)).toBe(140);
  });

  test("a longer text keeps the share 12 characters and the ellipsis after them take", () => {
    expect(readableWidth("weekly-report-presenter", 230)).toBeCloseTo(140);
  });

  test("characters, not UTF-16 units: an emoji counts once", () => {
    expect(readableWidth("🦊".repeat(14), 280)).toBe(280);
    expect(readableWidth("🦊".repeat(28), 560)).toBe(280);
  });
});
