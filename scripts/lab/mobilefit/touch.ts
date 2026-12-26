#!/usr/bin/env bun
/**
 * A finger on a phone (390×844, Android user agent): sideways pans on what is wider than the screen, and the swipes
 * around it. Touch input goes in over the DevTools protocol and Chromium makes the pans of it by its own rules
 * (`touch-action` from the touched element to the nearest scroller, its rails, scroll chains), as Android's WebView does.
 *
 * On each kind of block the demo's sessions show (fenced code, in a list, in a tab and while it streams, a table, a diff,
 * a tool call's input, a formula, a row of tabs, the composer's suggested replies, code on an ask's card and in a sheet):
 *   - a pan to the left scrolls it, and neither the session pager, the card nor the list around it moves;
 *   - flicks at its end stay its own: nothing swipes to another agent;
 *   - up and down over it, with a thumb's sideways drift, scrolls the list around it;
 *   - a long press on it selects text.
 * And the swipes that must go on working: text pages to the next agent, a card's text throws the card, the left edge goes
 * back (iPhone); swiping an expanded picture stays in the session.
 *
 *   bun scripts/lab/mobilefit/touch.ts [--only transcript,streaming] [--shots /tmp/tf-touch] [--url http://127.0.0.1:1420/]
 * One PASS/FAIL line per case, exit status 1 on any FAIL; `--shots`: a screenshot of each block before and at the end of
 * its pan. Without --url it serves the working tree (harness.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { chromium, cleanup, type Engine, initScript, type Json, type Page, prepare, type Scene, serve } from "./harness";
import { FLOCK, SESSION } from "./scenes.js";

const PHONE = { w: 390, h: 844 };
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/** What a pan moves, read in the page. */
interface State {
  /** How far the held block is scrolled sideways, and can be. */
  left: number;
  max: number;
  /** The list (or sheet) around it: its scroll position, and where its left edge is (the pager moves it). */
  top: number;
  edge: number;
  route: string;
}

/** A finger's place on the held block. */
interface Spot {
  x: number;
  y: number;
}

/** In the page (`window.__touch`): holds a block in the middle of the list around it and says what a finger moved. */
function install() {
  const page = window as unknown as { __mf: { h: Json }; __touch: object };
  const { h } = page.__mf;
  const scrollsSideways = (el: Element | null) => {
    for (let s = el; s; s = s.parentElement) if (/auto|scroll/.test(getComputedStyle(s).overflowX) && s.scrollWidth > s.clientWidth + 1) return s;
    return null;
  };
  let block: Element | null = null;
  let list: Element | null = null;
  /** Where a finger lands on `el`: on the right half (there is more to come), on nothing that lies over it. */
  const spot = (el: Element) => {
    const r = el.getBoundingClientRect();
    const middle = (r.top + r.bottom) / 2;
    for (let d = 0; d < r.height / 2; d += 3)
      for (const y of [middle + d, middle - d])
        for (const x of [Math.min(r.right - 30, 310), 230, 120]) {
          const hit = y > 0 && y < innerHeight ? document.elementFromPoint(x, y) : null;
          if (hit && el.contains(hit)) return { x, y };
        }
    return null;
  };
  /** Holds `el`: in the middle of `around`'s view, still for a moment; its sideways scroller is the block. */
  const hold = async (el: Element, around: Element | null) => {
    block = scrollsSideways(el) ?? el;
    list = around;
    el.scrollIntoView({ block: "center" });
    let last = "";
    for (let same = 0, i = 0; same < 8 && i < 180; i++) {
      await h.frames(1);
      const { top, height } = block.getBoundingClientRect();
      const now = `${Math.round(top)} ${Math.round(height)}`;
      same = now === last ? same + 1 : 0;
      last = now;
    }
    const at = spot(block);
    if (!at) throw new Error(`nothing of ${block.tagName} "${(el.textContent ?? "").slice(0, 40)}" is on top`);
    return at;
  };
  page.__touch = {
    /** What matches in the transcript, found upwards from where it is. */
    transcript: async (sel: string, text: string) => hold(await h.scrollTo(sel, text), h.transcript()),
    /** What matches anywhere else, `around` its list (or what must not move with it). */
    anywhere: async (sel: string, text: string | null, around: string) => hold(await h.waitFor(sel, text), document.querySelector(around)),
    /** The fence being written, once it is wider than the screen: under the finger as it stands, the list follows its end. */
    streaming: async () => {
      for (const end = Date.now() + 30_000; Date.now() < end; await h.frames(1)) {
        const fence = [...h.transcript().querySelectorAll("pre")].at(-1);
        if (!fence?.parentElement?.textContent?.includes("writing…") || fence.scrollWidth < fence.clientWidth + 30 || fence.clientHeight < 60) continue;
        block = fence;
        list = h.transcript();
        const at = spot(fence);
        if (at) return at;
      }
      throw new Error("no fence wider than the screen came in");
    },
    /** Where a finger lands on the held block as it stands now. */
    spot: () => block && spot(block),
    state: () => ({
      left: Math.round(block?.scrollLeft ?? 0),
      max: block ? block.scrollWidth - block.clientWidth : 0,
      top: Math.round(list?.scrollTop ?? 0),
      edge: Math.round(list?.getBoundingClientRect().left ?? 0),
      route: location.hash,
    }),
    /** The block at one end of its scroll. */
    scroll: (to: "start" | "middle" | "end") => {
      if (block) block.scrollLeft = to === "start" ? 0 : to === "end" ? block.scrollWidth : (block.scrollWidth - block.clientWidth) / 2;
    },
    /** The middle of a word of the block (scrolled to its start), for a long press. */
    word: () => {
      if (!block) return null;
      block.scrollLeft = 0;
      getSelection()?.removeAllRanges();
      const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
        const m = /[A-Za-z]{4,}/.exec(n.data);
        if (!m) continue;
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const r = range.getBoundingClientRect();
        const at = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        if (r.width > 8 && at.x > 24 && at.x < innerWidth - 24 && block.contains(document.elementFromPoint(at.x, at.y))) return { ...at, word: m[0] };
      }
      return null;
    },
    selected: () => String(getSelection()),
  };
}

/** One case under a finger: the page, and what went wrong so far. */
class Touch {
  readonly problems: string[] = [];
  constructor(
    readonly page: Page,
    private readonly name: string,
    private readonly shots?: string,
  ) {}

  /** Calls `window.__touch[fn]` with `args`. */
  call<T>(fn: string, ...args: unknown[]): Promise<T> {
    return this.page.run(`return await __touch.${fn}(${args.map((a) => JSON.stringify(a)).join(", ")});`);
  }
  state(): Promise<State> {
    return this.call("state");
  }
  async finger(at: Spot, dx: number, dy: number, opts?: { steps?: number; ms?: number; resting?: () => Promise<unknown> }): Promise<void> {
    await this.page.finger?.(at.x, at.y, dx, dy, opts);
  }
  async shot(what: string): Promise<void> {
    if (this.shots) await this.page.shot(path.join(this.shots, `${this.name}-${what}.png`.replace(/[^\w.-]+/g, "-")));
  }
  check(ok: boolean, problem: string): void {
    if (!ok) this.problems.push(problem);
  }

  /** A pan to the left on the held block scrolls it, and nothing else moves. */
  async pans(what: string, at: Spot, { follows = false } = {}): Promise<void> {
    const was = await this.state();
    this.check(was.max >= 25, `${what}: fits the screen, there is nothing to pan`);
    await this.shot(`${what} 1 before`);
    let now = was;
    // (a list that follows its end has taken the block along meanwhile)
    await this.finger((follows && (await this.call<Spot | null>("spot"))) || at, -170, 4, {
      resting: async () => {
        now = await this.state();
        await this.shot(`${what} 2 panned`);
      },
    });
    this.check(now.left - was.left >= Math.min(100, was.max - was.left - 2), `${what}: a pan of 170 px scrolled it from ${was.left} to ${now.left} of ${was.max}`);
    this.check(Math.abs(now.edge - was.edge) <= 1, `${what}: the pan moved the session's pager by ${now.edge - was.edge} px`);
    this.check(follows || Math.abs(now.top - was.top) <= 1, `${what}: the pan scrolled the list around it by ${now.top - was.top} px`);
    await this.stays(what, "a pan", was.route);
  }

  /**
   * All of it: a pan, up and down over it, flicks at the end. `hold` puts it back under the finger. (The flicks come last:
   * in a sheet Radix's scroll lock cancels their moves, and Chromium then drops the next vertical pan, on any page.)
   */
  async block(what: string, hold: () => Promise<Spot>): Promise<void> {
    await this.pans(what, await hold());
    // up or down, whichever way the list has room, the thumb drifting sideways
    const over = await hold();
    const was = await this.state();
    const dy = was.top > 160 ? 120 : -120;
    let now = was;
    await this.finger(over, -20, dy, { steps: 12, resting: async () => void (now = await this.state()) });
    this.check(Math.abs(now.top - was.top) >= 60, `${what}: ${Math.abs(dy)} px ${dy < 0 ? "up" : "down"} over it scrolled the list by ${now.top - was.top} px`);
    const at = await hold();
    await this.call("scroll", "end");
    for (let i = 0; i < 2; i++) await this.finger(at, -190, 3, { steps: 5, ms: 50 });
    await this.stays(what, "a flick at its end", was.route);
  }

  /** The same session a moment later: a swipe would have settled on the next agent by then. */
  async stays(what: string, gesture: string, route: string): Promise<void> {
    await Bun.sleep(600);
    const now = await this.page.run("return location.hash;");
    if (now === route) return;
    this.problems.push(`${what}: ${gesture} left the session for ${now}`);
    await this.page.run(`await __mf.h.go(${JSON.stringify(route)}); await __mf.h.waitFor(${JSON.stringify(SESSION)}); await __mf.settle(500);`);
  }
}

export interface TouchCase extends Scene {
  ua?: string;
  check(t: Touch): Promise<void>;
}

const DOCS = "?demo#/agent/forge/docs";
const CARD = '[role="group"][aria-label^="Card:"]';

export const TOUCH: TouchCase[] = [
  {
    name: "transcript",
    surface: "Transcript: code, tables, diffs, formulas and tabs wider than the phone",
    url: DOCS,
    ready: SESSION,
    prepare: async (h) => {
      const call = await h.scrollTo("button[aria-expanded]", "search_code");
      if (call.getAttribute("aria-expanded") === "false") await h.click(call);
    },
    async check(t) {
      // from the end of the session up, as a reader goes
      const blocks: [what: string, sel: string, text: string][] = [
        ["a tool call's input", "pre", '"sort": "indexed"'],
        ["a formula", '[role="math"]', "W_{99}"],
        ["code in a tab", "pre", "ExecStart"],
        ["a row of tabs", '[role="tablist"]', "By hand"],
        ["code in a list", "pre", "teleflock-bridge.ts"],
        ["a table", "table", "Tested on"],
        ["code", "pre", "TELEFLOCK_CHANNEL"],
        ["a diff", "table", "requests per second at utilisation"],
      ];
      for (const [what, sel, text] of blocks) await t.block(what, () => t.call("transcript", sel, text));
      const press = await t.call<(Spot & { word: string }) | null>("word");
      if (press) await t.page.hold?.(press.x, press.y, 1000);
      const selected = await t.call<string>("selected");
      t.check(!!press && selected === press.word, `a long press on "${press?.word}" in a diff selected "${selected}"`);
    },
  },
  {
    name: "text",
    surface: "Transcript: a swipe on text pages to the next agent; an expanded picture keeps its swipes",
    url: DOCS,
    ready: SESSION,
    async check(t) {
      const { route } = await t.state();
      await t.finger(await t.call("transcript", "p", "Next I look for pages"), -170, 4);
      await Bun.sleep(900);
      const next = (await t.state()).route;
      t.check(next !== route, "a swipe on text did not page to the next agent");
      await t.page.run(`await __mf.h.go(${JSON.stringify(route)}); await __mf.h.waitFor(${JSON.stringify(SESSION)}); await __mf.settle(900); await __mf.h.click(await __mf.h.scrollTo('button[aria-label="Expand mermaid"]')); await __mf.settle(600);`);
      await t.finger({ x: 300, y: 420 }, -190, 3);
      await t.stays("an expanded picture", "a swipe", route);
    },
  },
  {
    name: "streaming",
    surface: "Transcript: code while it is written",
    url: "?demo#/agent/forge/hero",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "Write a commit message for this");
      await h.click('button[aria-label="Send"]');
      (document.activeElement as HTMLElement | null)?.blur();
    },
    async check(t) {
      const at = await t.call<Spot>("streaming");
      await t.pans("code while it is written", at, { follows: true });
    },
  },
  {
    name: "composer",
    surface: "Composer: suggested replies that don't fit",
    url: "?demo#/agent/forge/purge",
    ready: '[data-testid="reply-strip"]',
    async check(t) {
      await t.pans("the suggested replies", await t.call("anywhere", '[data-testid="reply-strip"]', null, '[role="log"]'));
    },
  },
  {
    name: "card",
    surface: "Ask cards: code on a card pans, the card's text throws it",
    url: "?demo#/agent/forge/triage",
    ready: `${CARD} pre`,
    async check(t) {
      const question = () => t.page.run(`return document.querySelector(${JSON.stringify(CARD)})?.getAttribute("aria-label");`);
      const was = await question();
      const code = () => t.call<Spot>("anywhere", `${CARD} pre`, "aws_s3_bucket_versioning", CARD);
      await t.pans("code on a card", await code());
      for (let i = 0; i < 2; i++) await t.finger(await code(), -190, 3, { steps: 4, ms: 30 });
      await Bun.sleep(900);
      t.check((await question()) === was, "a flick on a card's code answered it");
      await t.finger(await t.call("anywhere", `${CARD} li`, "Fix:", CARD), -190, 3);
      await Bun.sleep(1800);
      t.check((await question()) !== was, "a swipe on a card's text did not throw it");
    },
  },
  {
    name: "sheet",
    surface: "A bottom sheet: code in a side question's answer, again and again",
    url: "?demo#/agent/forge/kanban",
    ready: SESSION,
    prepare: async (h) => {
      await h.click('button[aria-label="Inspector"]');
      await h.click('[role="tab"]', "btw");
      await h.waitFor('[role="dialog"] pre', "forge::reconnect");
    },
    async check(t) {
      const hold = () => t.call<Spot>("anywhere", '[role="dialog"] pre', "forge::reconnect", '[role="dialog"] .overflow-y-auto');
      await t.block("code in a sheet", hold);
      await t.call("scroll", "start");
      await t.pans("code in a sheet, once more", await hold());
    },
  },
  {
    name: "row",
    surface: "Flock: a flick on a command in a row opens nothing, a swipe beside it opens the row's actions",
    url: "?demo#/",
    ready: FLOCK,
    async check(t) {
      const offset = `new DOMMatrix(getComputedStyle(document.querySelector("[data-swipe-row] pre").closest("[data-swipe-row]").lastElementChild).transform).m41`;
      await t.finger(await t.call("anywhere", "[data-swipe-row] pre", null, "main"), -150, 3, { steps: 4, ms: 30 });
      await Bun.sleep(700);
      t.check(Math.abs(await t.page.run(`return ${offset};`)) < 1, "a flick on a command opened its row's actions");
      const beside = await t.page.run(`const r = document.querySelector("[data-swipe-row] pre").getBoundingClientRect(); return { x: 300, y: r.top - 12 };`);
      await t.finger(beside, -150, 3);
      await Bun.sleep(700);
      t.check((await t.page.run(`return ${offset};`)) < -60, "a swipe beside it did not open the row's actions");
    },
  },
  {
    name: "slots",
    surface: "Flock: the page moves under a finger on a card, and every card stays in its place",
    url: "?demo#/",
    ready: FLOCK,
    async check(t) {
      // The touched card and the one above it are the first two in Review, whose data stands still. `__turn(on)`: the
      // one above gains or loses a line. (The module is the page's own: only the page can load it.)
      await t.page.run(`
        const { coreStore } = await import("/src/core/store/store.ts");
        const [above, touched] = [...document.querySelectorAll('section[aria-label="Review"] [data-swipe-row]')];
        window.__touched = touched;
        window.__turn = (on) => coreStore.setState((s) => ({ agents: { ...s.agents, [above.dataset.swipeRow]: { ...s.agents[above.dataset.swipeRow], title: on ? "A title that takes both of the lines a card on a phone has for it" : "Short" } } }));
        __turn(false);`);
      const hold = (): Promise<Spot> =>
        t.page.run(`
          __touched.scrollIntoView({ block: "center" });
          await __mf.settle(400);
          const r = __touched.getBoundingClientRect();
          return { x: 200, y: r.top + r.height / 2 };`);
      const placed = async (gesture: string) => {
        await Bun.sleep(700);
        const off: number[] = await t.page.run(`return [...document.querySelectorAll("[data-swipe-row]")].map((r) => Math.round(r.lastElementChild.getBoundingClientRect().top - r.getBoundingClientRect().top));`);
        t.check(off.length > 4, `the Flock shows ${off.length} cards`);
        t.check(off.every((y) => y === 0), `after ${gesture} cards are off their places by ${off.filter((y) => y !== 0).join(", ")} px`);
      };
      const at = await hold();
      await t.finger(at, 30, 2, { steps: 4, ms: 80, resting: () => t.page.run("__turn(true); await __mf.h.frames(4);") });
      await placed("a swipe the page moved under");
      await t.page.run("__turn(false);");
      // a scroll: the page moves right after the first move the page hears of, before the browser takes the finger
      const over = await hold();
      await t.page.run(`addEventListener("pointermove", () => requestAnimationFrame(() => __turn(true)), { once: true, capture: true });`);
      await t.finger(over, 2, -140);
      await placed("a scroll the page moved under");
    },
  },
  {
    name: "menu",
    surface: "Flock: a scroll that starts on a card's ⋯ scrolls, a tap on it opens the menu",
    url: "?demo#/",
    ready: FLOCK,
    async check(t) {
      const more = `document.querySelectorAll('section[aria-label="Review"] button[aria-label^="More actions"]')[1]`;
      const hold = (): Promise<Spot> =>
        t.page.run(`
          const b = ${more};
          b.scrollIntoView({ block: "center" });
          await __mf.settle(600);
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
      const seen = `return { menus: document.querySelectorAll('[role="menu"]').length, top: Math.round(${more}.getBoundingClientRect().top) };`;
      const at = await hold();
      const was = await t.page.run(seen);
      let now = was;
      // the finger rests until the list has followed it, two seconds at most
      const followed = `for (let i = 0; i < 120 && ${more}.getBoundingClientRect().top > ${was.top - 80}; i++) await __mf.h.frames(1); ${seen}`;
      await t.finger(at, 0, -140, { resting: async () => void (now = await t.page.run(followed)) });
      t.check(now.menus === 0, "a scroll that started on ⋯ opened the card's menu");
      t.check(was.top - now.top >= 80, `a scroll of 140 px that started on ⋯ moved the list by ${was.top - now.top} px`);
      const tap = async (spot: Spot) => {
        await t.finger(spot, 0, 0, { steps: 1, ms: 50 });
        await Bun.sleep(400);
        return (await t.page.run(seen)).menus;
      };
      await Bun.sleep(700);
      t.check((await tap(await hold())) === 1, "a tap on ⋯ did not open the card's menu");
      await t.shot("open");
      t.check((await tap({ x: 30, y: 60 })) === 0, "a tap beside the menu did not close it");
    },
  },
  {
    name: "edge",
    surface: "iPhone: the left edge goes back, but not from code scrolled to its middle",
    url: "?demo#/",
    ready: FLOCK,
    ua: IPHONE,
    prepare: async (h) => {
      await h.go("#/agent/forge/docs");
      await h.waitFor('[role="log"][aria-label="Transcript"] [data-row-id]');
      await h.sleep(900);
    },
    async check(t) {
      const { y } = await t.call<Spot>("transcript", "pre", "TELEFLOCK_CHANNEL");
      const { route } = await t.state();
      await t.call("scroll", "middle");
      const was = await t.state();
      await t.finger({ x: 20, y }, 160, 3);
      t.check((await t.state()).left < was.left - 60, "code scrolled to its middle did not pan back from the edge");
      await t.stays("code scrolled to its middle", "a pan from the edge", route);
      await t.finger({ x: 6, y: (await t.call<Spot>("transcript", "p", "What runs where")).y }, 160, 3);
      await Bun.sleep(700);
      t.check((await t.page.run("return location.hash;")) !== route, "a swipe from the edge did not go back");
    },
  },
];

/** Runs `c` in a page of its own: what went wrong. */
export async function touch(engine: Engine, base: string, c: TouchCase, shots?: string): Promise<string[]> {
  const page = await engine.open(PHONE, initScript(c), { ua: c.ua });
  const t = new Touch(page, c.name, shots);
  try {
    await prepare(page, base, c);
    await page.run(`(${install.toString()})();`);
    await c.check(t);
  } finally {
    await page.close();
  }
  return t.problems;
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const only = arg("only")?.split(",");
  const shots = arg("shots");
  if (shots) fs.mkdirSync(shots, { recursive: true });
  let failed = 0;
  const [base, engine] = await Promise.all([serve(arg("url")), chromium()]);
  try {
    for (const c of TOUCH) {
      if (only && !only.includes(c.name)) continue;
      const problems = await touch(engine, base, c, shots).catch((e: Json) => [String(e.message ?? e)]);
      if (problems.length) failed++;
      console.log(`${problems.length ? "FAIL" : "PASS"} ${c.name}: ${c.surface}${problems.map((p) => `\n     ${p}`).join("")}`);
    }
  } finally {
    await engine.stop();
    cleanup();
  }
  process.exit(failed ? 1 : 0);
}
