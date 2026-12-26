/**
 * Layouts at the sizes people use, in the suite: the demo's phone surfaces at 360×800, 390×844 and 412×915 (Android
 * user agent, touch; the Flock and the session also at Android's largest text, 1.3× on the narrowest) and its desktop
 * surfaces at 1280×720, 1366×768, 1440×900 and 1920×1080 (a mouse), in headless Chromium. Each is checked with
 * MobileFit's detection (page.js `detect()`: what is cut, past the screen or on top of something, text or a box drawn
 * outside the painted box it is in, text over other text or over a control, and on the boards each card inside its
 * own section). A failure lists every finding with its scene, size, text scale, kind, element, text and detail.
 * And what a finger does to the Flock's cards (touch.ts): each stays in its place, a scroll opens no menu.
 *
 *   bun test scripts/lab/mobilefit
 *   MOBILEFIT_URL=http://127.0.0.1:1437/ bun test scripts/lab/mobilefit    # against a demo server already running
 *
 * One vite (the working tree, warmed), one Chromium, three pages at a time (harness.ts, shared with audit.ts). Without
 * Chromium ($CHROME or ~/.cache/ms-playwright/chromium-*) it is skipped. audit.ts visits many more surfaces, at more
 * text sizes, in two engines, with a crop of each finding.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, cleanup, type Engine, findChrome, initScript, type Json, NO_CHROME, prepare, type Scene, serve, type Viewport } from "./harness";
import { FLOCK, SESSION, scenes } from "./scenes.js";
import { TOUCH, touch } from "./touch";

const PHONES: Viewport[] = [
  { w: 360, h: 800 },
  { w: 390, h: 844 },
  { w: 412, h: 915 },
];
const DESKTOPS: Viewport[] = [
  { w: 1280, h: 720 },
  { w: 1366, h: 768 },
  { w: 1440, h: 900 },
  { w: 1920, h: 1080 },
];
/** Android's largest system font size on most phones: its WebView's text zoom (page.js's scaler). */
const LARGE = 1.3;

interface Case extends Scene {
  /** A desktop (mouse, the desktop sizes); else a phone. */
  desktop?: boolean;
  /** The sizes it is checked at at text scale 1: every phone (or desktop) when absent. */
  sizes?: Viewport[];
  /** Also at text scale `LARGE` on the narrowest phone. */
  large?: boolean;
  /** After the first screen, each of these scrolled to the screen's top in turn, one look each (`scroll`: every screen). */
  focus?: string[];
}

/** One of audit.ts's scenes, visited here too. */
function scene(name: string): Scene {
  const s = (scenes as Scene[]).find((x) => x.name === name);
  if (!s) throw new Error(`scenes.js has no "${name}"`);
  return s;
}

/** The running chat `?demo&chat=running` adds on forge, and its Flock row. */
const CHAT = "agent/forge/heat-pump-or-gas-boiler";
const CHAT_ROW = '[data-morph-key="forge::heat-pump-or-gas-boiler"]';

/** The phone Flock with both demo hosts and every section open (Done too), the board checked. */
const FLOCK_OPEN: Omit<Case, "name" | "surface"> = {
  url: "?demo&chat=running#/",
  ready: FLOCK,
  board: true,
  prepare: async (h) => {
    await h.click("section header button", "Show");
  },
};

/**
 * The 0.10.0 report of a Flock card drawn far below its slot: with motion's frame loop stopped for good (a frame
 * callback throws; frames that never come do the same), the three cards above Review's last one go to the folded Done
 * and it moves up. Motion's layout projection kept it drawn at its old place; a flight (FlightGroup) ends on its own.
 * The board check then wants every card inside its section.
 */
const FLIGHT_STALLED: Omit<Case, "name" | "surface"> = {
  url: "?demo#/",
  ready: 'section[aria-label="Review"] [data-morph="surface"]',
  board: true,
  prepare: async (h) => {
    // runs in the page (prepare is serialized): the app's own module instances, by the URLs vite serves them at
    const { coreStore } = await import("/src/core/store/store.ts");
    // the demo's own changes stop: only the move below changes the lanes
    const apply = coreStore.setState.bind(coreStore);
    let ours = false;
    coreStore.setState = (next: unknown, replace?: boolean) => (ours ? apply(next, replace) : undefined);
    const url = (await (await fetch("/src/design/motion/MotionProvider.tsx")).text()).match(/\/node_modules\/[^"]*\/deps\/motion_react\.js\?v=\w+/)?.[0];
    if (!url) throw new Error("no motion module in the served app");
    const motion = await import(url);
    window.addEventListener("error", (e) => e.message.includes("flight-stalled") && e.preventDefault());
    motion.frame.update(() => {
      throw new Error("flight-stalled: a frame callback threw");
    });
    await h.sleep(300);
    const review = [...document.querySelectorAll<HTMLElement>('section[aria-label="Review"] [data-morph="surface"][data-morph-key]')].map((el) => el.dataset.morphKey as string);
    const last = document.querySelector(`[data-morph="surface"][data-morph-key="${review[review.length - 1]}"]`);
    last?.scrollIntoView({ block: "end" });
    await h.sleep(300);
    const s = coreStore.getState();
    const agents = { ...s.agents };
    for (const k of review.slice(-4, -1)) agents[k] = { ...agents[k], column: "done" };
    ours = true;
    apply({ ...s, agents }, true);
    ours = false;
    await h.sleep(1500);
  },
};

/**
 * The surfaces, each in the state that tests it hardest, the longest first (LANES of them run at once). The phone
 * Flock as the user's reports show it (both demo hosts; one host connecting; one online with its latency) with a
 * running chat row among running, review and done rows, every screen of it on the narrowest phone; a session (header
 * chips, the chat's chip, the composer); Inbox; Dispatch; pull request review (the list, a set's plan, telling the
 * agent, a sent and a finished set, a pull request's tabs, its verdict, the transcript's card), every screen of each;
 * a review request (the agent's findings, one under its line, what to change, approved); and their desktop twins.
 */
const CASES: Case[] = [
  { name: "flock", surface: "Flock: two hosts, every section open, every screen", ...FLOCK_OPEN, sizes: PHONES.slice(0, 1), scroll: true },
  { name: "flock-large", surface: "Flock: two hosts, every section open, every screen, largest text", ...FLOCK_OPEN, sizes: [], large: true, scroll: true },
  { name: "flock-wider", surface: "Flock: two hosts, every section open", ...FLOCK_OPEN, sizes: PHONES.slice(1), focus: [CHAT_ROW, 'section[aria-label="Review"]', 'section[aria-label="Done"]'] },
  { name: "flock-flight", surface: "Flock: a card moving up while motion's frames are stopped", ...FLIGHT_STALLED, sizes: PHONES.slice(1, 2) },
  { name: "inbox", surface: "Inbox", url: "?demo#/inbox", ready: '[data-morph="surface"], main section', focus: ['section[aria-label="Updates"]'] },
  { name: "inbox-desktop", surface: "Inbox", url: "?demo#/inbox", ready: "main section", desktop: true, focus: ['section[aria-label="Updates"]'] },
  { name: "board", surface: "Board: Kanban with a running chat", url: "?demo&chat=running#/", ready: "[data-agent-key]", desktop: true, board: true },
  { name: "flock-connecting", surface: "Flock: one host connecting", url: "?demo&hosts=connecting&chat=running#/", ready: FLOCK, large: true },
  { name: "flock-online", surface: "Flock: one host online", url: "?demo&hosts=one&chat=running#/", ready: FLOCK, large: true },
  { name: "session", surface: "Session: a running chat (header chips, its chip, composer)", url: `?demo&chat=running#/${CHAT}`, ready: SESSION, large: true },
  { name: "session-desktop", surface: "Session: a running chat (header, its chip, composer)", url: `?demo&chat=running#/${CHAT}`, ready: SESSION, desktop: true },
  { ...scene("pulls-set"), large: true },
  { ...scene("pulls-pr"), large: true },
  { ...scene("pulls"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-card"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-set-tell"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-set-sent"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-pr-verdict"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-pr-changes"), sizes: PHONES.slice(0, 1) },
  { ...scene("pulls-pr-checks"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("pulls-pr-merge-menu"), sizes: PHONES.slice(0, 1) },
  { ...scene("pulls-set-merged"), sizes: PHONES.slice(0, 1) },
  { ...scene("request"), large: true },
  { ...scene("request-finding"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("request-change"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("request-approve"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("request-approved"), sizes: PHONES.slice(0, 1), large: true },
  { ...scene("request"), name: "request-desktop", surface: "Review request: the agent's review beside the pull request", desktop: true, scroll: false },
  { ...scene("pulls"), name: "pulls-desktop", desktop: true, scroll: false },
  { ...scene("pulls-pr"), name: "pulls-pr-desktop", surface: "Pull request set: the plan beside a description with pictures", desktop: true, scroll: false },
  { ...scene("pulls-set-sent"), name: "pulls-set-sent-desktop", desktop: true, scroll: false },
  { name: "dispatch", surface: "Dispatch", url: "?demo#/dispatch", ready: 'textarea[aria-label="Task"]' },
  { name: "dispatch-desktop", surface: "Dispatch", url: "?demo#/dispatch", ready: 'textarea[aria-label="Task"]', desktop: true },
];

/** The gestures a phone's Flock is scrolled with all day; the others are run by hand (touch.ts). */
const GESTURES = TOUCH.filter((c) => c.name === "slots" || c.name === "menu");

/** Pages at a time: enough to keep one Chromium busy while vite answers. */
const LANES = 3;

/** The screen's main scroller (the page's), back at its top: how many screens cover it. */
const SCREENS = "const el = __mf.scroller(); if (!el) return 1; el.scrollTop = 0; return Math.min(20, Math.ceil(el.scrollHeight / (el.clientHeight * 0.9)));";

/** Brings position `at` (1…) on screen: the next screen, or the next `focus` element at the screen's top. */
const MOVE = (c: Case, at: number) =>
  c.scroll
    ? `const el = __mf.scroller(); if (el) el.scrollTop = ${at} * el.clientHeight * 0.9; await __mf.settle(50);`
    : `const el = document.querySelector(${JSON.stringify(c.focus?.[at - 1])}); if (!el) throw new Error("nothing matches the focus " + ${JSON.stringify(c.focus?.[at - 1])}); el.scrollIntoView({ block: "start" }); await __mf.settle(50);`;

const DETECT = (c: Case) => `return __mf.detect(${JSON.stringify({ desktop: !!c.desktop, board: !!c.board })});`;

/** A case's findings: one line each, with every size, text scale and position it was seen at. */
async function visit(engine: Engine, base: string, c: Case): Promise<string[]> {
  const sizes = c.sizes ?? (c.desktop ? DESKTOPS : PHONES);
  const runs = sizes.map((vp) => ({ vp, s: 1 }));
  if (c.large) runs.push({ vp: PHONES[0] as Viewport, s: LARGE });
  const seen = new Map<string, { line: string; where: string[] }>();
  const page = await engine.open((runs[0] as { vp: Viewport }).vp, initScript(c), { desktop: c.desktop });
  try {
    await prepare(page, base, c);
    let scale = 1;
    for (const { vp, s } of runs) {
      await page.viewport(vp);
      if (s !== scale) await page.scale((scale = s));
      await page.run("await __mf.settle(450);");
      const positions = (await page.run(SCREENS)) as number;
      const count = c.scroll ? positions : 1 + (c.focus?.length ?? 0);
      for (let at = 0; at < count; at++) {
        if (at > 0) await page.run(MOVE(c, at));
        let res = (await page.run(DETECT(c))) as Json;
        // A finding has to hold still: a row that steps back as the text grows takes a frame or two, and a demo agent
        // changes its card while it works. What a second look after a pause no longer finds was on its way.
        if (res.issues.length > 0) {
          const first = new Set((res.issues as Json[]).map((i) => `${i.kind}|${i.selector}`));
          await page.run("await __mf.settle(600);");
          res = (await page.run(DETECT(c))) as Json;
          res.issues = (res.issues as Json[]).filter((i) => first.has(`${i.kind}|${i.selector}`));
        }
        const where = `${vp.w}×${vp.h} @${s}${at === 0 ? "" : c.scroll ? ` (screen ${at + 1})` : ` (at ${c.focus?.[at - 1]})`}`;
        if (s !== 1) {
          const verify = (await page.run("return __mf.scaler.verify();")) as Json;
          if (verify.bad || verify.running) throw new Error(`the text scaler is off at ${where}: ${verify.bad} of ${verify.checked} sizes, ${verify.running} font transitions running`);
        }
        for (const i of res.issues as Json[]) {
          const key = `${i.kind}|${i.selector}|${String(i.text).replace(/\d+([.,:]\d+)*/g, "#")}`;
          let f = seen.get(key);
          if (!f) seen.set(key, (f = { line: `${c.name} · ${i.kind} · ${i.selector} · "${i.text}" · ${i.detail}`, where: [] }));
          f.where.push(where);
        }
      }
    }
  } finally {
    await page.close();
  }
  return [...seen.values()].map((f) => `${f.line} · at ${f.where.join(", ")}`);
}

const chrome = findChrome();
if (!chrome) console.warn(`scripts/lab/mobilefit/layout.test.ts skipped: ${NO_CHROME}`);

describe.skipIf(!chrome)("layout at common resolutions", () => {
  let engine: Engine | undefined;
  // each case's findings, which its test awaits; the cases run LANES at a time from the start, in this order
  const results = new Map([...CASES, ...GESTURES].map((c) => [c.name, Promise.withResolvers<string[]>()]));
  // handled here: a case can fail before its test awaits it
  for (const r of results.values()) r.promise.catch(() => undefined);

  beforeAll(async () => {
    try {
      const [base, browser] = await Promise.all([serve(process.env.MOBILEFIT_URL), chromium()]);
      engine = browser;
      const queue = [...CASES.map((c) => ({ name: c.name, run: () => visit(browser, base, c) })), ...GESTURES.map((c) => ({ name: c.name, run: () => touch(browser, base, c) }))];
      const lane = async (): Promise<void> => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const r = results.get(c.name) as PromiseWithResolvers<string[]>;
          await c.run().then(r.resolve, r.reject);
        }
      };
      void Promise.all(Array.from({ length: LANES }, lane));
    } catch (e) {
      for (const r of results.values()) r.reject(e);
    }
  }, 180_000);

  afterAll(async () => {
    await engine?.stop();
    cleanup();
  });

  for (const c of [...CASES, ...GESTURES]) {
    test(
      `${c.name}: ${c.surface}`,
      async () => {
        expect(await results.get(c.name)?.promise).toEqual([]);
      },
      240_000,
    );
  }
});
