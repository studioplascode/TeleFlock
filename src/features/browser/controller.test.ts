import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEMO_BROWSER_WS, DEMO_PASS, DEMO_TRANSLATE, triggerDemoExtensionAction } from "@/core/demo/browserTabs";
import { ManualClock } from "@/core/demo/clock";
import type { BrowserStatus } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { CdpConnection } from "./cdp/connection";
import type { KeyEventParams, MouseType } from "./cdp/protocol";
import { BrowserController, type Surface } from "./controller";
import { configureDemoBrowser, demoSocket, resetDemoBrowser } from "./demo/fakeBrowser";
import { approxMeasure, defaultMemory, type FrameRequest, findHit, freshState, layoutPage, type Page, pageFor, popupPage, storeUrl } from "./demo/pages";
import { type BrowserEvent, measureElements, observeBrowser } from "./observe";

const MAIL = "https://mail.example.com/";
const STATUS = { state: "running", headed: false, wsUrl: DEMO_BROWSER_WS, profileDir: "/tmp/profile", cap: 1, shareTabs: true, attachments: [], requests: [], tabs: [] } satisfies BrowserStatus;

/** Lets the fake browser's answers (microtasks) and what the controller does with them through. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await flush();
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}

/** The centre of an element of a canned page in viewport px, as the fake lays it out in `viewport`. */
function centre(page: Page, id: string, viewport = { width: 1280, height: 800 }): { x: number; y: number } {
  const hit = findHit(layoutPage(page, freshState(page), viewport, approxMeasure), id);
  if (!hit) throw new Error(`no ${id}`);
  return { x: hit.rect.x + hit.rect.width / 2, y: hit.rect.y + hit.rect.height / 2 };
}

/** The centre of a field of the mail sign-in page. */
function spot(id: string): { x: number; y: number } {
  return centre(pageFor(MAIL, defaultMemory()), id);
}

function click(ctl: BrowserController, tabId: string, at: { x: number; y: number }): void {
  for (const type of ["mousePressed", "mouseReleased"] as const) ctl.mouse(tabId, { type, ...at, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1, modifiers: 0 });
}

/** The fake browser's clock: its pages' timers (a popup closing itself) run when a test moves it on. */
let clock = new ManualClock();

/** Like `until`, with the fake browser's clock moving on 20 ms a step. */
async function untilTicking(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) {
    clock.advance(20);
    await flush();
  }
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}

function startFake(): void {
  resetDemoBrowser();
  clock = new ManualClock();
  configureDemoBrowser({ clock, measure: approxMeasure, paint: async () => "AAAA", icon: async (site) => `ICON-${site.host}` });
}

beforeEach(startFake);

afterEach(() => {
  coreStore.setState({ browser: null });
  resetDemoBrowser();
});

describe("input observed for a recording", () => {
  test("keys and a paste name the field they went into, also right after the focus moved (Tab, a click); events keep the input's order", async () => {
    coreStore.setState({ browser: STATUS });
    const ctl = new BrowserController();
    const events: BrowserEvent[] = [];
    const off = observeBrowser({ elements: true, event: (e) => events.push(e) });
    try {
      await until("the connection", () => ctl.state.phase === "open");
      await ctl.newTab(MAIL);
      await until("the tab", () => ctl.state.tabs.byId[ctl.state.tabs.active ?? ""]?.url === MAIL);
      const tab = ctl.state.tabs.active ?? "";
      const mouse = (type: MouseType, at: { x: number; y: number }) => ctl.mouse(tab, { type, ...at, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1, modifiers: 0 });
      const click = (id: string) => {
        mouse("mousePressed", spot(id));
        mouse("mouseReleased", spot(id));
      };
      const key = (k: string, more: Partial<KeyEventParams> = {}) => ctl.key(tab, { type: "keyDown", key: k, code: "", text: k, modifiers: 0, windowsVirtualKeyCode: 0, ...more });
      // All within a second, as fast as input goes.
      click("email");
      for (const c of "alice") key(c);
      key("Tab", { type: "rawKeyDown", code: "Tab", text: undefined, windowsVirtualKeyCode: 9 });
      for (const c of "hunter2") key(c);
      click("email");
      key("x");
      click("password");
      ctl.insertText(tab, "Winter2026!", "paste");
      await until("the paste", () => events.some((e) => e.type === "text"));

      const seen = events.flatMap((e) => {
        if (e.type === "pointer") return [`${e.action}${e.element ? ` ${e.element.selector}` : ""}`];
        if (e.type === "key") return [`${e.key} ${e.element?.selector}`];
        if (e.type === "text") return [`${e.via} ${e.element?.selector}`];
        return [];
      });
      const typed = (text: string, field: string) => [...text].map((c) => `${c} ${field}`);
      expect(seen).toEqual(["down #email", "up", ...typed("alice", "#email"), "Tab #email", ...typed("hunter2", "#password"), "down #email", "up", "x #email", "down #password", "up", "paste #password"]);
      const pasted = events.find((e) => e.type === "text");
      expect(pasted?.type === "text" && pasted.element).toMatchObject({ type: "password", sensitive: true });

      // The field is measured again where it is now, by the ref its lookup gave.
      const ref = pasted?.type === "text" ? (pasted.element?.ref ?? "") : "";
      const measured = await measureElements(tab, [ref, "gone-1"]);
      expect(measured?.rects).toEqual([pasted?.type === "text" ? (pasted.element?.rect ?? null) : null, null]);
    } finally {
      off();
    }
  });
});

/**
 * One panel for the tests below, shown in one surface throughout: a released surface keeps its
 * controller connected for a while, and a second controller would show its own tab in the next
 * test's fake browser (closing a popup there, as Chrome does when its window shows another tab).
 */
let shared: { ctl: BrowserController; surface: Surface } | null = null;
function panel(): BrowserController {
  if (!shared) {
    const ctl = new BrowserController();
    const surface = ctl.addSurface();
    surface.setSize({ width: 1280, height: 800, dpr: 1 });
    shared = { ctl, surface };
  }
  return shared.ctl;
}

async function openTab(ctl: BrowserController, url: string): Promise<string> {
  coreStore.setState({ browser: STATUS });
  await until("the connection", () => ctl.state.phase === "open");
  await ctl.newTab(url);
  await until("the tab", () => ctl.state.tabs.byId[ctl.state.tabs.active ?? ""]?.url === url);
  return ctl.state.tabs.active ?? "";
}

/** The panel's click on an extension's toolbar button: it awaits the popup, the core clicks the button for the tab. */
async function openPopup(ctl: BrowserController, ext: typeof DEMO_PASS, tabId: string): Promise<string> {
  expect(ctl.expectPopup({ id: ext.id, name: ext.name, page: ext.popup?.page ?? "" }, tabId)).toBe(true);
  expect(triggerDemoExtensionAction({ extensionId: ext.id, targetId: tabId })).toBe(true);
  await until(`${ext.name}'s popup`, () => !!ctl.state.popup?.targetId);
  return ctl.state.popup?.targetId ?? "";
}

describe("a panel left", () => {
  test("stays connected until a running download ended and an open dialog is answered", async () => {
    const billing = "https://dashboard.example.com/billing";
    // Its downloads are told only with a folder for them.
    coreStore.setState({ browser: { ...STATUS, downloadDir: "/home/demo/Downloads" } });
    const ctl = new BrowserController();
    // An observer keeps the connection like the open panel does, without the panel's 20 s of grace.
    const watch = () => observeBrowser({ event: () => {} });
    let off = watch();
    await until("the connection", () => ctl.state.phase === "open");
    await ctl.newTab(billing);
    await until("the tab", () => ctl.state.tabs.byId[ctl.state.tabs.active ?? ""]?.url === billing);
    const tab = ctl.state.tabs.active ?? "";
    click(ctl, tab, centre(pageFor(billing, defaultMemory()), "export-csv"));
    await until("the download", () => ctl.state.downloads[0]?.state === "inProgress");
    off();
    await flush();
    expect(ctl.state.phase).toBe("open");
    await untilTicking("its end", () => ctl.state.downloads[0]?.state === "completed");
    await until("the disconnect", () => ctl.state.phase === "idle");

    off = watch();
    await until("the connection", () => ctl.state.phase === "open");
    await until("the tab again", () => ctl.state.tabs.active === tab);
    click(ctl, tab, centre(pageFor(billing, defaultMemory()), "restart-gateway"));
    await until("the dialog", () => ctl.state.dialogs[tab] !== undefined);
    off();
    await flush();
    expect(ctl.state.dialogs[tab]?.message).toContain("Restart api-gateway now?");
    ctl.answerDialog(tab, true);
    await until("the disconnect", () => ctl.state.phase === "idle");
  });
});

describe("the shown tab", () => {
  test("comes back after a relaunch: found by its address among the tabs the browser brings back", async () => {
    const saved = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem"> = { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) };
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
    try {
      const ctl = panel();
      coreStore.setState({ browser: STATUS });
      await until("the tabs", () => ctl.state.phase === "open" && !!ctl.state.tabs.byId["demo-tab-mail"] && !!ctl.state.tabs.active);
      // Nothing remembered: the first tab shows.
      expect(ctl.state.tabs.active).toBe("demo-tab-start");
      ctl.activate("demo-tab-mail");
      expect(JSON.parse(saved.get("tf.browser.shownTab") ?? "null")).toEqual({ ws: DEMO_BROWSER_WS, id: "demo-tab-mail", url: "https://mail.example.com/inbox", nth: 0 });

      // The browser is started again (a new address, new tab ids); the panel showed the start tab last in this one, the mail tab in the browser before.
      ctl.activate("demo-tab-start");
      coreStore.setState({ browser: null });
      startFake();
      saved.set("tf.browser.shownTab", JSON.stringify({ ws: "ws://127.0.0.1:9222/devtools/browser/before", id: "gone", url: "https://mail.example.com/inbox", nth: 0 }));
      coreStore.setState({ browser: STATUS });
      await until("the mail tab shown again", () => ctl.state.phase === "open" && ctl.state.tabs.active === "demo-tab-mail");
      expect(JSON.parse(saved.get("tf.browser.shownTab") ?? "null")).toMatchObject({ ws: DEMO_BROWSER_WS, id: "demo-tab-mail" });
    } finally {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});

describe("a preview tab", () => {
  test("keeps to its tunnel's origin: a navigation elsewhere is refused before it leaves and the bar names it; the user's own address takes the tab anywhere", async () => {
    const ctl = panel();
    coreStore.setState({ browser: STATUS });
    await until("the connection", () => ctl.state.phase === "open");
    const preview = "http://127.0.0.1:49152/";
    expect(await ctl.openPreview(preview)).toBe(true);
    const tabId = ctl.state.tabs.active ?? "";
    await untilTicking("the preview", () => ctl.state.tabs.byId[tabId]?.url === preview);
    // The page tries to leave (another client drives the tab here, as the dev server's redirect or script would).
    const page = await CdpConnection.open(DEMO_BROWSER_WS, { socket: demoSocket });
    try {
      const { sessionId } = await page.send("Target.attachToTarget", { targetId: tabId, flatten: true });
      await page.send("Page.navigate", { url: "https://example.com/r?token=1" }, sessionId);
      await untilTicking("the bar", () => !!ctl.state.leftPreview[tabId]);
      expect(ctl.state.leftPreview[tabId]).toMatchObject({ url: "https://example.com/r?token=1", origin: "https://example.com" });
      clock.advance(1000);
      await flush();
      expect(ctl.state.tabs.byId[tabId]?.url).toBe(preview);
      // Within its origin it goes on.
      await page.send("Page.navigate", { url: "http://127.0.0.1:49152/next" }, sessionId);
      await untilTicking("the page within the origin", () => ctl.state.tabs.byId[tabId]?.url === "http://127.0.0.1:49152/next");
    } finally {
      page.close();
    }
    // The bar's Open in a new tab: a tab of the user's like any other, kept to nothing.
    const left = ctl.state.leftPreview[tabId]?.url ?? "";
    ctl.dismissLeftPreview(tabId);
    await ctl.newTab(left);
    await until("the new tab", () => ctl.state.tabs.active !== tabId && ctl.state.tabs.byId[ctl.state.tabs.active ?? ""]?.url === left);
    // The user's own address in the preview tab takes it anywhere: its lock ends first.
    ctl.activate(tabId);
    ctl.navigate(tabId, MAIL);
    await untilTicking("the user's navigation", () => ctl.state.tabs.byId[tabId]?.url === MAIL);
    expect(ctl.state.leftPreview[tabId]).toBeUndefined();
  });
});

describe("an extension's popup", () => {
  test("is no tab: it opens over the shown tab, is cast and driven like one, acts on that tab and closes itself", async () => {
    const paints: FrameRequest[] = [];
    configureDemoBrowser({
      paint: async (req) => {
        paints.push(req);
        return "AAAA";
      },
    });
    const ctl = panel();
    const tab = await openTab(ctl, MAIL);
    const order = [...ctl.state.tabs.order];
    const popup = await openPopup(ctl, DEMO_PASS, tab);
    expect(ctl.state.tabs.order).toEqual(order);
    expect(ctl.state.tabs.active).toBe(tab);
    expect(ctl.state.popup).toMatchObject({ extensionId: DEMO_PASS.id, tabId: tab });

    // Its frames go to what shows the popup, and size its box (the size the extension's page asks for).
    const frames = new Set<string>();
    const off = ctl.onFrame(
      () => popup,
      (f) => {
        frames.add(f.tabId);
        f.ack();
      },
    );
    try {
      await until("the popup's frames", () => frames.size > 0 && ctl.state.popup?.size?.width === 360);
      expect([...frames]).toEqual([popup]);
      expect(ctl.state.popup?.size).toEqual({ width: 360, height: 420 });

      // Fill, clicked in the popup, fills the tab's form; the popup closes itself.
      const email = defaultMemory().email;
      const texts = (p: FrameRequest) => p.scene.items.flatMap((i) => (i.k === "text" ? [i.text] : []));
      const tabShows = (text: string) => paints.some((p) => texts(p).includes("to continue to Example Mail") && texts(p).includes(text));
      expect(tabShows(email)).toBe(false);
      const fill = centre(popupPage(DEMO_PASS, `chrome-extension://${DEMO_PASS.id}/popup.html`, MAIL, defaultMemory()), "fill", { width: 360, height: 420 });
      click(ctl, popup, fill);
      await untilTicking("the popup closing itself", () => ctl.state.popup === null);
      await until("the login in the tab's form", () => tabShows(email));
      expect(ctl.state.tabs.order).toEqual(order);
      expect(ctl.state.tabs.active).toBe(tab);
    } finally {
      off();
    }
  });

  test("closes on Esc, on its button clicked again, and when another tab is shown", async () => {
    const ctl = panel();
    const tab = await openTab(ctl, MAIL);
    await openPopup(ctl, DEMO_PASS, tab);
    // Esc (or a click outside it): closed. The button clicked right after that leaves it closed, as in Chrome.
    ctl.closePopup();
    expect(ctl.state.popup).toBeNull();
    expect(ctl.expectPopup({ id: DEMO_PASS.id, name: DEMO_PASS.name, page: "popup.html" }, tab)).toBe(false);
    expect(ctl.state.popup).toBeNull();

    // Its button clicked again while it is open: closed.
    await openPopup(ctl, DEMO_TRANSLATE, tab);
    expect(ctl.expectPopup({ id: DEMO_TRANSLATE.id, name: DEMO_TRANSLATE.name, page: "popup.html" }, tab)).toBe(false);
    expect(ctl.state.popup).toBeNull();

    // Another tab shown: closed. (The button closed last is the other extension's: this one opens.)
    await openPopup(ctl, DEMO_PASS, tab);
    const other = ctl.state.tabs.order.find((id) => id !== tab && ctl.ownerOf(id).kind === "user") ?? "";
    ctl.activate(other);
    expect(ctl.state.popup).toBeNull();
  });
});

describe("the Chrome Web Store", () => {
  test("its own Add to Chrome names the extension to the panel (for the Add dialog)", async () => {
    const ctl = panel();
    const url = storeUrl(DEMO_TRANSLATE);
    const tab = await openTab(ctl, url);
    const add = centre(pageFor(url, defaultMemory()), "add-to-chrome");
    // Clicked again while the panel's hook is not in the page yet, as a user would.
    for (let i = 0; i < 40 && !ctl.state.storeInstall; i++) {
      click(ctl, tab, add);
      for (let j = 0; j < 5; j++) await flush();
    }
    expect(ctl.state.storeInstall).toMatchObject({ id: DEMO_TRANSLATE.id, tabId: tab });
    ctl.takeStoreInstall();
    expect(ctl.state.storeInstall).toBeNull();
  });
});
