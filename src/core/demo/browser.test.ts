import { afterEach, describe, expect, test } from "bun:test";
import type { AppEvent, BrowserConfig, BrowserExtensionOffer, BrowserExtensions, BrowserStatus, SessionSnapshot, ToolItem } from "../gen";
import { agentKey } from "../keys";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import type { DemoBrowserKnob, DemoSignInKnob } from "./browser";
import { DEMO_EXTENSIONS, DEMO_NIGHT_MODE, DEMO_PASS, DEMO_TRANSLATE, type DemoBrowserTab, type DemoExtensionAction, demoAgentTabs, onDemoExtensionAction, resetDemoAgentTabs } from "./browserTabs";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

/**
 * Engine + manual clock + a store fed through the real reducer; calls get 2 s (a browser start
 * takes 1.2). `browser` plays `?demo&browser=…`, `signIn` `?demo&signin=…`. `quiet`: the hosts'
 * agents don't start working, so demo time that passes runs only the browser (15 minutes in a few
 * milliseconds instead of seconds of scripted agents).
 */
function rig(browser: DemoBrowserKnob = null, signIn: DemoSignInKnob = null, { quiet = false } = {}) {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock, browser, signIn, autoStart: !quiet });
  const events: AppEvent[] = [];
  let state: CoreState = initialCoreState("demo");
  engine.subscribe((e) => {
    events.push(e);
    state = reduceEvents(state, [e as CoreEvent]).state;
  });
  const call = async <T = BrowserStatus>(hostId: string | null, method: string, params: unknown = {}): Promise<T> => {
    const p = hostId === null ? engine.callApp(method, params) : engine.callHost(hostId, method, params);
    clock.advance(2000);
    return (await p) as T;
  };
  clock.advance(2000);
  const status = () => call(null, "browser.status");
  const agent = (id: string) => state.agents[agentKey("forge", id)];
  return { clock, engine, events, call, status, agent, get state() { return state; } };
}

const ownerOf = (s: BrowserStatus, targetId: string) => s.tabs.find((t) => t.targetId === targetId);

afterEach(() => resetDemoAgentTabs());

describe("demo browser", () => {
  test("runs on the fake browser with quota and ci attached to their tabs, and expenses asking", async () => {
    const r = rig();
    const s = await r.status();
    expect(s).toMatchObject({ state: "running", wsUrl: "demo:browser", downloadDir: "/home/demo/Downloads", cap: 4 });
    expect(s.attachments.map((a) => [a.agentId, a.scope, a.connections])).toEqual([
      ["quota", "session", 1],
      ["ci", "session", 1],
    ]);
    expect(s.tabs.map((t) => [t.targetId, t.agentId, t.detached])).toEqual([
      ["demo-tab-ci", "ci", false],
      ["demo-tab-quota", "quota", false],
    ]);
    expect(s.requests).toHaveLength(1);
    const req = s.requests[0];
    expect(req).toMatchObject({ hostId: "forge", agentId: "expenses", waiting: false });
    // On the board: a needs-you with the browser's options, the request on the card, and who drives whose browser.
    expect(r.agent("expenses")).toMatchObject({ column: "needs", browser: { request: { id: req?.id, reason: req?.reason } } });
    expect(r.agent("expenses")?.needs).toMatchObject({ kind: "confirm", browser: true, requestId: req?.id, question: req?.reason });
    expect(r.agent("expenses")?.needs?.options.map((o) => o.id)).toEqual(["session", "turn", "deny"]);
    expect(r.agent("quota")?.browser?.attached).toMatchObject({ device: "Demo browser", scope: "session" });
    // While they work, attached agents drive their tabs: the status says when they last did.
    r.clock.advance(30_000);
    const later = await r.status();
    expect(later.attachments.some((a) => a.activeAt != null && later.tabs.some((t) => t.agentId === a.agentId && t.activeAt === a.activeAt))).toBe(true);
  });

  test("Allow once through agent.answer: the agent attaches, opens its own tab, goes on, and its turn's end detaches it", async () => {
    const r = rig();
    const requestId = (await r.status()).requests[0]?.id as string;
    const opened: DemoBrowserTab[] = [];
    demoAgentTabs((t) => opened.push(t));
    await r.call("forge", "agent.answer", { agentId: "expenses", requestId, answer: { choices: ["turn"], cancel: false, chat: false } });
    let s = await r.status();
    expect(s.requests).toEqual([]);
    expect(s.attachments.find((a) => a.agentId === "expenses")).toMatchObject({ scope: "turn", agentName: "expenses" });
    expect(r.agent("expenses")).toMatchObject({ column: "running", browser: { attached: { scope: "turn", device: "Demo browser" } } });
    expect(r.agent("expenses")?.needs).toBeUndefined();
    // Its first tab, in a window of its own, is the agent's.
    r.clock.advance(1000);
    expect(opened).toEqual([{ targetId: "demo-tab-expenses-1", url: "https://mail.example.com/inbox", window: 10, owner: { hostId: "forge", agentId: "expenses" } }]);
    s = await r.status();
    expect(ownerOf(s, "demo-tab-expenses-1")).toMatchObject({ agentId: "expenses", lent: false, detached: false });
    // The tool call returned what the bridge says on Allow once.
    const snap = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "expenses" });
    const tool = snap.items.find((i): i is ToolItem & { kind: "tool" } => i.kind === "tool" && i.tool === "use_user_browser");
    expect(tool).toMatchObject({ status: "ok", output: "The user allowed you to use their TeleFlock Browser until this turn ends." });
    // The turn ends: "Allow once" ends with it, the tab stays (detached).
    r.clock.advance(90_000);
    expect(r.agent("expenses")?.column).toBe("review");
    expect(r.agent("expenses")?.browser).toBeUndefined();
    s = await r.status();
    expect(s.attachments.map((a) => a.agentId)).toEqual(["quota", "ci"]);
    expect(ownerOf(s, "demo-tab-expenses-1")?.detached).toBe(true);
  });

  test("Deny tells the agent no; answering again is stale", async () => {
    const r = rig();
    const requestId = (await r.status()).requests[0]?.id as string;
    const s = await r.call(null, "browser.answer", { requestId, allow: false });
    expect(s.requests).toEqual([]);
    expect(s.attachments.map((a) => a.agentId)).toEqual(["quota", "ci"]);
    expect(r.agent("expenses")?.needs).toBeUndefined();
    expect(r.agent("expenses")?.browser).toBeUndefined();
    const snap = await r.call<SessionSnapshot>("forge", "session.open", { agentId: "expenses" });
    const tool = snap.items.find((i): i is ToolItem & { kind: "tool" } => i.kind === "tool" && i.tool === "use_user_browser");
    expect(tool?.output?.startsWith("The user declined")).toBe(true);
    await expect(r.call(null, "browser.answer", { requestId, allow: true })).rejects.toMatchObject({ code: "stale" });
  });

  test("at the cap an allowed request waits; detaching an agent lets it in, and the detached agent's tabs stay", async () => {
    const r = rig();
    const config = await r.call<BrowserConfig>(null, "browser.configSet", { headed: false, cap: 2 });
    expect(config.cap).toBe(2);
    const requestId = (await r.status()).requests[0]?.id as string;
    let s = await r.call(null, "browser.answer", { requestId, allow: true, scope: "session" });
    expect(s.requests[0]).toMatchObject({ id: requestId, waiting: true, scope: "session" });
    expect(r.agent("expenses")?.column).toBe("needs");
    // Attaching another agent at the cap is refused with what to do.
    await expect(r.call(null, "browser.attach", { hostId: "forge", agentId: "kanban" })).rejects.toMatchObject({ code: "browser_busy", message: "2 agents use the browser" });
    await r.call(null, "browser.detach", { hostId: "forge", agentId: "ci" });
    // The oldest waiting request takes the free slot.
    s = await r.status();
    expect(s.attachments.map((a) => a.agentId)).toEqual(["quota", "expenses"]);
    expect(s.requests).toEqual([]);
    expect(r.agent("ci")?.browser).toBeUndefined();
    expect(ownerOf(s, "demo-tab-ci")).toMatchObject({ agentName: "ci", detached: true });
    expect(r.agent("expenses")?.column).toBe("running");
  });

  test("Allow anyway attaches over the cap", async () => {
    const r = rig();
    await r.call<BrowserConfig>(null, "browser.configSet", { cap: 2 });
    const requestId = (await r.status()).requests[0]?.id as string;
    await r.call(null, "browser.answer", { requestId, allow: true });
    const s = await r.call(null, "browser.answer", { requestId, allow: true, scope: "session", overCap: true });
    expect(s.attachments.map((a) => a.agentId)).toEqual(["quota", "ci", "expenses"]);
    expect(s.requests).toEqual([]);
  });

  test("take over and hand back an agent's tab; lend one of the user's and take it back; detaching ends a loan", async () => {
    const r = rig();
    let s = await r.call(null, "browser.takeOver", { targetId: "demo-tab-quota" });
    expect(ownerOf(s, "demo-tab-quota")).toMatchObject({ takenOver: true, lent: false });
    s = await r.call(null, "browser.handBack", { targetId: "demo-tab-quota" });
    expect(ownerOf(s, "demo-tab-quota")?.takenOver).toBe(false);
    s = await r.call(null, "browser.lendTab", { targetId: "demo-tab-mail", hostId: "forge", agentId: "ci" });
    expect(ownerOf(s, "demo-tab-mail")).toMatchObject({ agentId: "ci", lent: true });
    await expect(r.call(null, "browser.lendTab", { targetId: "demo-tab-quota", hostId: "forge", agentId: "ci" })).rejects.toMatchObject({ code: "invalid_params" });
    s = await r.call(null, "browser.takeOver", { targetId: "demo-tab-mail" });
    expect(ownerOf(s, "demo-tab-mail")).toBeUndefined();
    await r.call(null, "browser.lendTab", { targetId: "demo-tab-start", hostId: "forge", agentId: "ci" });
    s = await r.call(null, "browser.detach", { hostId: "forge", agentId: "ci" });
    expect(ownerOf(s, "demo-tab-start")).toBeUndefined();
    await expect(r.call(null, "browser.takeOver", { targetId: "demo-tab-start" })).rejects.toMatchObject({ code: "not_found" });
  });

  test("lock one of the user's tabs or a lent one for agents, never an agent's own; unlock it; a stop forgets the locks", async () => {
    const r = rig();
    let s = await r.call(null, "browser.lockTab", { targetId: "demo-tab-mail", locked: true });
    expect(s.lockedTabs).toEqual(["demo-tab-mail"]);
    await expect(r.call(null, "browser.lockTab", { targetId: "demo-tab-quota", locked: true })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(r.call(null, "browser.lockTab", { targetId: "demo-tab-mail" })).rejects.toMatchObject({ code: "invalid_params" });
    await r.call(null, "browser.lendTab", { targetId: "demo-tab-start", hostId: "forge", agentId: "ci" });
    s = await r.call(null, "browser.lockTab", { targetId: "demo-tab-start", locked: true });
    expect(s.lockedTabs).toEqual(["demo-tab-mail", "demo-tab-start"]);
    // Taken back, a lent tab stays locked; unlocking one leaves the other.
    s = await r.call(null, "browser.takeOver", { targetId: "demo-tab-start" });
    expect(s.lockedTabs).toEqual(["demo-tab-mail", "demo-tab-start"]);
    s = await r.call(null, "browser.lockTab", { targetId: "demo-tab-mail", locked: false });
    expect(s.lockedTabs).toEqual(["demo-tab-start"]);
    expect(r.state.browser?.lockedTabs).toEqual(["demo-tab-start"]);
    s = await r.call(null, "browser.stop");
    expect(s.lockedTabs).toBeUndefined();
    await expect(r.call(null, "browser.lockTab", { targetId: "demo-tab-mail", locked: true })).rejects.toMatchObject({ code: "not_running" });
  });

  test("Let an agent use it from its menu, then stop: its host knows, and a claude agent can't", async () => {
    const r = rig();
    let s = await r.call(null, "browser.attach", { hostId: "forge", agentId: "kanban" });
    expect(s.attachments.find((a) => a.agentId === "kanban")).toMatchObject({ scope: "session", agentName: "kanban" });
    r.clock.advance(300);
    expect(r.agent("kanban")?.browser?.attached).toMatchObject({ device: "Demo browser", scope: "session" });
    s = await r.call(null, "browser.detach", { hostId: "forge", agentId: "kanban" });
    expect(s.attachments.some((a) => a.agentId === "kanban")).toBe(false);
    expect(r.agent("kanban")?.browser).toBeUndefined();
    await expect(r.call(null, "browser.attach", { hostId: "forge", agentId: "copy" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(r.call(null, "browser.attach", { hostId: "nowhere", agentId: "kanban" })).rejects.toMatchObject({ code: "not_found" });
  });

  test("stop detaches every agent; start brings it back without them", async () => {
    const r = rig();
    let s = await r.call(null, "browser.stop");
    expect(s).toMatchObject({ state: "off", attachments: [] });
    expect(s.wsUrl).toBeUndefined();
    expect(r.agent("quota")?.browser).toBeUndefined();
    s = await r.call(null, "browser.start", { headed: true });
    expect(s).toMatchObject({ state: "running", headed: true, wsUrl: "demo:browser", attachments: [] });
  });

  test("in its own window an agent's first tab opens as a tab of the user's window (headless: a window of its own, as Allow once shows)", async () => {
    const r = rig();
    const opened: DemoBrowserTab[] = [];
    demoAgentTabs((t) => opened.push(t));
    await r.call(null, "browser.start", { headed: true });
    await r.call(null, "browser.attach", { hostId: "forge", agentId: "kanban" });
    r.clock.advance(3000);
    expect(opened.map((t) => [t.owner?.agentId, t.window])).toEqual([["kanban", 1]]);
  });

  test("settings: the config is replaced as a whole and checked; Chrome for Testing downloads with progress and joins the engines", async () => {
    const r = rig();
    await expect(r.call(null, "browser.configSet", { enginePath: "chrome", cap: 4 })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(r.call(null, "browser.configSet", { cap: 0 })).rejects.toMatchObject({ code: "invalid_params" });
    let config = await r.call<BrowserConfig>(null, "browser.configSet", { enginePath: "/opt/brave.com/brave/brave", headed: true, cap: 6, shareTabs: false });
    expect(config).toMatchObject({ enginePath: "/opt/brave.com/brave/brave", headed: true, cap: 6, shareTabs: false });
    expect((await r.status()).shareTabs).toBe(false);
    config = await r.call<BrowserConfig>(null, "browser.configSet", { cap: 3 });
    expect(config).toMatchObject({ headed: false, cap: 3, shareTabs: true });
    expect(config.enginePath).toBeUndefined();
    expect(config.download).toEqual({ version: "156.0.7531.40", available: true, installed: false, size: 201_329_937 });
    const p = r.engine.callApp("browser.installEngine", {}) as Promise<BrowserStatus>;
    expect((await p).install).toEqual({ version: "156.0.7531.40" });
    r.clock.advance(1200);
    const progress = (await r.status()).install?.progress ?? 0;
    expect(progress).toBeGreaterThan(0);
    expect(progress).toBeLessThan(100);
    r.clock.advance(6000);
    expect((await r.status()).install).toBeUndefined();
    config = await r.call<BrowserConfig>(null, "browser.config");
    expect(config.download.installed).toBe(true);
    expect(config.engines.map((e) => e.name)).toEqual(["Google Chrome", "Chromium", "Chrome for Testing"]);
  });

  test("signin: Microsoft sign-in with the Windows account, as on Windows: off until turned on and saved with the config; the organization's policy and the profile go first", async () => {
    expect((await rig().call<BrowserConfig>(null, "browser.config")).microsoftSignIn).toBeUndefined();
    const r = rig(null, "windows");
    expect((await r.call<BrowserConfig>(null, "browser.config")).microsoftSignIn).toEqual({ on: false, active: false });
    let config = await r.call<BrowserConfig>(null, "browser.configSet", { cap: 4, microsoftSignIn: true });
    expect(config.microsoftSignIn).toEqual({ on: true, active: true });
    // The config is replaced as a whole: left out, it is off again.
    config = await r.call<BrowserConfig>(null, "browser.configSet", { cap: 4 });
    expect(config.microsoftSignIn).toEqual({ on: false, active: false });
    config = await rig(null, "org-off").call<BrowserConfig>(null, "browser.configSet", { microsoftSignIn: true });
    expect(config.microsoftSignIn).toEqual({ on: true, active: false, decidedBy: "organization" });
    expect((await rig(null, "org-on").call<BrowserConfig>(null, "browser.config")).microsoftSignIn).toEqual({ on: false, active: true, decidedBy: "organization" });
    config = await rig(null, "profile").call<BrowserConfig>(null, "browser.configSet", { microsoftSignIn: true });
    expect(config.microsoftSignIn).toEqual({ on: true, active: false, decidedBy: "profile" });
    // A browser that can't use it: never active, whatever the choice.
    config = await rig(null, "edge").call<BrowserConfig>(null, "browser.configSet", { microsoftSignIn: true });
    expect(config.microsoftSignIn).toEqual({ on: true, active: false, unavailable: "edge" });
    config = await rig(null, "other").call<BrowserConfig>(null, "browser.configSet", { microsoftSignIn: true });
    expect(config.microsoftSignIn).toEqual({ on: true, active: false, unavailable: "browser" });
  });

  test("browser=blocked: the policy blocks its browsers; Use TeleFlock's browser downloads it (Cancel stops that), chooses it and starts it; a blocked engine chosen again makes way for it", async () => {
    const r = rig("blocked");
    let s = await r.status();
    expect(s).toMatchObject({ state: "error", attachments: [], blocked: { fallback: "offer", engine: { name: "Google Chrome", blocked: true }, download: { installed: false, size: 201_329_937 } } });
    expect(s.wsUrl).toBeUndefined();
    // expenses still asks; allowing it starts the browser, which the policy blocks too.
    const requestId = s.requests[0]?.id as string;
    await expect(r.call(null, "browser.answer", { requestId, allow: true })).rejects.toMatchObject({ code: "browser_blocked" });
    s = await r.status();
    expect(s).toMatchObject({ state: "error", blocked: { fallback: "offer", engine: { name: "Chromium" } } });
    expect(s.requests.map((q) => q.id)).toEqual([requestId]);

    s = await r.call(null, "browser.installEngine", { start: true });
    expect(s.install).toEqual({ version: "156.0.7531.40" });
    r.clock.advance(1200);
    expect((await r.status()).install?.progress).toBeGreaterThan(0);
    s = await r.call(null, "browser.cancelInstall");
    expect(s).toMatchObject({ state: "error", blocked: { fallback: "offer" } });
    expect(s.install).toBeUndefined();

    await r.call(null, "browser.installEngine", { start: true });
    r.clock.advance(8000);
    // The start the download ended in goes on once the clock's timers ran.
    await Promise.resolve();
    s = await r.status();
    expect(s).toMatchObject({ state: "running", wsUrl: "demo:browser", engine: { name: "Chrome for Testing", builtin: true } });
    expect(s.blocked).toBeUndefined();
    let config = await r.call<BrowserConfig>(null, "browser.config");
    expect(config.enginePath).toBe(s.engine?.path);
    expect(config.engines.map((e) => [e.name, e.blocked ?? false])).toEqual([
      ["Google Chrome", true],
      ["Chromium", true],
      ["Chrome for Testing", false],
    ]);
    // Now the request can be allowed.
    s = await r.call(null, "browser.answer", { requestId, allow: true });
    expect(s.attachments.map((a) => a.agentId)).toEqual(["expenses"]);

    await r.call(null, "browser.stop");
    await r.call<BrowserConfig>(null, "browser.configSet", { enginePath: "/usr/bin/google-chrome-stable" });
    s = await r.call(null, "browser.start");
    expect(s).toMatchObject({ state: "running", engine: { builtin: true }, blocked: { fallback: "switched", engine: { name: "Google Chrome" } } });
    expect(s.message).toBeDefined();
    config = await r.call<BrowserConfig>(null, "browser.config");
    expect(config.enginePath).toBe(s.engine?.path);
  });
});

const HOUR = 3_600_000;
const OWN_WINDOW = "This extension was installed in the browser's own window: remove it there (Open in its own window, then chrome://extensions)";

/** The extensions need no working agents: a quiet demo world (`browser` plays `?demo&browser=…`). */
const quiet = (browser: DemoBrowserKnob = null) => rig(browser, null, { quiet: true });

describe("demo browser extensions", () => {
  test("TeleFlock's Example Pass with an update held for wanting more, then the browser's own Night Mode; ids as the store gives them", async () => {
    const started = new ManualClock().now();
    const r = quiet();
    expect((await r.status()).extensionsRev).toBe(1);
    const list = await r.call<BrowserExtensions>(null, "browser.extensions");
    expect(list.supported).toBe(true);
    expect(list.message).toBeUndefined();
    expect(list.items.map((e) => [e.id, e.name, e.source, e.version, e.action, e.popup, e.enabled])).toEqual([
      [DEMO_PASS.id, "Example Pass", "teleflock", "3.2.1", true, "popup.html", true],
      [DEMO_NIGHT_MODE.id, "Night Mode", "browser", "4.9.2", true, undefined, true],
    ]);
    expect(list.items[0]).toMatchObject({ checked: started - 3 * HOUR, held: { version: "3.3.0", added: ["Read your browsing history"], at: started - HOUR } });
    expect(list.items.every((e) => e.icon?.startsWith("data:image/svg+xml,"))).toBe(true);
    expect(DEMO_EXTENSIONS.every((e) => /^[a-p]{32}$/.test(e.id))).toBe(true);
  });

  test("inspect takes a store address in its forms or an id; anything else is refused, an id the store doesn't have fails", async () => {
    const r = quiet();
    const id = DEMO_TRANSLATE.id;
    const sources = [
      id,
      `https://chromewebstore.google.com/detail/example-translate/${id}`,
      `chromewebstore.google.com/detail/example-translate/${id}?hl=en#details`,
      ` https://chromewebstore.google.com/detail/${id} `,
      `https://chrome.google.com/webstore/detail/example-translate/${id}`,
    ];
    const hashes = new Set<string>();
    for (const source of sources) {
      const offer = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source });
      expect(offer).toMatchObject({ id, name: "Example Translate", version: "2.0.4", permissions: ["Read and change your data on docs.example.com and mail.example.com"] });
      expect(offer.installed).toBeUndefined();
      expect(offer.added).toBeUndefined();
      expect(offer.hash).toMatch(/^[0-9a-f]{64}$/);
      hashes.add(offer.hash);
    }
    expect(hashes.size).toBe(1);
    for (const source of [`https://example.com/detail/example-translate/${id}`, "https://chromewebstore.google.com/category/extensions", `https://chrome.google.com/detail/example-translate/${id}`, id.toUpperCase(), "example translate"]) {
      await expect(r.call(null, "browser.extensionInspect", { source })).rejects.toMatchObject({
        code: "invalid_params",
        message: "Paste the address of the extension's page in the Chrome Web Store (chromewebstore.google.com/detail/…) or its id",
      });
    }
    await expect(r.call(null, "browser.extensionInspect", { source: "a".repeat(32) })).rejects.toMatchObject({ code: "browser_failed", message: "the Chrome Web Store has no extension with that id for this browser" });
    // In the profile already: one of TeleFlock's says what its newer version wants beyond what the user approved.
    const pass = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_PASS.id });
    expect(pass).toMatchObject({ version: "3.3.0", installed: "teleflock", added: ["Read your browsing history"] });
    expect(pass.hash).not.toBe([...hashes][0]);
    const night = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_NIGHT_MODE.id });
    expect(night).toMatchObject({ installed: "browser" });
    expect(night.added).toBeUndefined();
  });

  test("add takes the package the user reviewed, within 15 minutes; it is TeleFlock's then, and the status counts the change", async () => {
    const r = quiet();
    const rev = (await r.status()).extensionsRev ?? 0;
    const id = DEMO_TRANSLATE.id;
    await expect(r.call(null, "browser.extensionAdd", { id, version: "2.0.4", hash: "0".repeat(64) })).rejects.toMatchObject({ code: "stale" });
    let offer = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: id });
    await expect(r.call(null, "browser.extensionAdd", { id, version: "2.0.5", hash: offer.hash })).rejects.toMatchObject({ code: "invalid_params", message: "That isn't the package you reviewed: check the extension again" });
    await expect(r.call(null, "browser.extensionAdd", { id, version: offer.version, hash: "0".repeat(64) })).rejects.toMatchObject({ code: "invalid_params" });
    r.clock.advance(15 * 60_000);
    await expect(r.call(null, "browser.extensionAdd", { id, version: offer.version, hash: offer.hash })).rejects.toMatchObject({
      code: "stale",
      message: "This offer expired: TeleFlock checks the extension again before adding it",
    });
    offer = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: id });
    let list = await r.call<BrowserExtensions>(null, "browser.extensionAdd", { id, version: offer.version, hash: offer.hash });
    expect(list.items.map((e) => [e.name, e.source, e.version])).toEqual([
      ["Example Pass", "teleflock", "3.2.1"],
      ["Example Translate", "teleflock", "2.0.4"],
      ["Night Mode", "browser", "4.9.2"],
    ]);
    expect(r.state.browser?.extensionsRev).toBe(rev + 1);
    // An offer adds once.
    await expect(r.call(null, "browser.extensionAdd", { id, version: offer.version, hash: offer.hash })).rejects.toMatchObject({ code: "stale" });
    // Adding the held version of Example Pass updates it: the user approved what it wants now.
    const pass = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_PASS.id });
    list = await r.call<BrowserExtensions>(null, "browser.extensionAdd", { id: pass.id, version: pass.version, hash: pass.hash });
    expect(list.items[0]).toMatchObject({ name: "Example Pass", source: "teleflock", version: "3.3.0" });
    expect(list.items[0]?.held).toBeUndefined();
    expect((await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_PASS.id })).added).toBeUndefined();
    expect((await r.status()).extensionsRev).toBe(rev + 2);
  });

  test("remove and keep only TeleFlock's: keep drops the held update; the browser's own, added from TeleFlock, is TeleFlock's to remove", async () => {
    const r = quiet();
    for (const method of ["browser.extensionRemove", "browser.extensionKeep"]) {
      await expect(r.call(null, method, { id: DEMO_NIGHT_MODE.id })).rejects.toMatchObject({ code: "invalid_params", message: OWN_WINDOW });
      await expect(r.call(null, method, { id: DEMO_TRANSLATE.id })).rejects.toMatchObject({ code: "not_found", message: "no such extension" });
    }
    const rev = (await r.status()).extensionsRev ?? 0;
    let list = await r.call<BrowserExtensions>(null, "browser.extensionKeep", { id: DEMO_PASS.id });
    expect(list.items[0]).toMatchObject({ name: "Example Pass", version: "3.2.1" });
    expect(list.items[0]?.held).toBeUndefined();
    expect((await r.status()).extensionsRev).toBe(rev + 1);
    list = await r.call<BrowserExtensions>(null, "browser.extensionRemove", { id: DEMO_PASS.id });
    expect(list.items.map((e) => e.name)).toEqual(["Night Mode"]);
    expect((await r.status()).extensionsRev).toBe(rev + 2);
    const offer = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_NIGHT_MODE.id });
    list = await r.call<BrowserExtensions>(null, "browser.extensionAdd", { id: offer.id, version: offer.version, hash: offer.hash });
    expect(list.items.map((e) => [e.name, e.source])).toEqual([["Night Mode", "teleflock"]]);
    list = await r.call<BrowserExtensions>(null, "browser.extensionRemove", { id: DEMO_NIGHT_MODE.id });
    expect(list.items).toEqual([]);
  });

  test("a button goes to the fake browser for a tab it has, while the browser runs; adding works while it is off", async () => {
    const r = quiet();
    const clicked: DemoExtensionAction[] = [];
    onDemoExtensionAction((a) => {
      clicked.push(a);
      return a.targetId !== "demo-tab-gone";
    });
    expect(await r.call(null, "browser.extensionAction", { id: DEMO_PASS.id, targetId: "demo-tab-mail" })).toEqual({});
    expect(clicked).toEqual([{ extensionId: DEMO_PASS.id, targetId: "demo-tab-mail" }]);
    await expect(r.call(null, "browser.extensionAction", { id: DEMO_PASS.id, targetId: "demo-tab-gone" })).rejects.toMatchObject({ code: "not_found", message: "that tab is not open in the browser" });
    await expect(r.call(null, "browser.extensionAction", { id: DEMO_TRANSLATE.id, targetId: "demo-tab-mail" })).rejects.toMatchObject({ code: "not_found", message: "no such extension" });
    await r.call(null, "browser.stop");
    await expect(r.call(null, "browser.extensionAction", { id: DEMO_PASS.id, targetId: "demo-tab-mail" })).rejects.toMatchObject({ code: "not_running" });
    expect(clicked).toHaveLength(2);
    const offer = await r.call<BrowserExtensionOffer>(null, "browser.extensionInspect", { source: DEMO_TRANSLATE.id });
    const list = await r.call<BrowserExtensions>(null, "browser.extensionAdd", { id: offer.id, version: offer.version, hash: offer.hash });
    expect(list.items.map((e) => e.name)).toContain("Example Translate");
  });

  test("browser=old: Chromium 142 runs, too old for extensions from TeleFlock: the list says so, inspect, add and buttons fail; TeleFlock's own browser takes them", async () => {
    const why = "Chromium 142 is too old for extensions in TeleFlock: they need version 149 or newer. Update Chromium, or use TeleFlock's own browser.";
    const r = quiet("old");
    const s = await r.status();
    expect(s).toMatchObject({ state: "running", engine: { name: "Chromium", version: "142.0.7300.50" } });
    let list = await r.call<BrowserExtensions>(null, "browser.extensions");
    expect(list).toMatchObject({ supported: false, message: why });
    expect(list.items.map((e) => [e.name, e.enabled])).toEqual([
      ["Example Pass", false],
      ["Night Mode", true],
    ]);
    await expect(r.call(null, "browser.extensionInspect", { source: DEMO_TRANSLATE.id })).rejects.toMatchObject({ code: "browser_failed", message: why });
    await expect(r.call(null, "browser.extensionAdd", { id: DEMO_TRANSLATE.id, version: "2.0.4", hash: "0".repeat(64) })).rejects.toMatchObject({ code: "browser_failed", message: why });
    await expect(r.call(null, "browser.extensionAction", { id: DEMO_PASS.id, targetId: "demo-tab-mail" })).rejects.toMatchObject({ code: "browser_failed", message: why });

    await r.call(null, "browser.installEngine", {});
    r.clock.advance(7000);
    const own = (await r.call<BrowserConfig>(null, "browser.config")).engines.find((e) => e.builtin);
    await r.call<BrowserConfig>(null, "browser.configSet", { enginePath: own?.path });
    // The running Chromium still can't; the browser that starts next can.
    expect((await r.call<BrowserExtensions>(null, "browser.extensions")).supported).toBe(false);
    await r.call(null, "browser.stop");
    const started = await r.call(null, "browser.start");
    expect(started.engine?.builtin).toBe(true);
    expect(started.extensionsRev).toBe((s.extensionsRev ?? 0) + 1);
    list = await r.call<BrowserExtensions>(null, "browser.extensions");
    expect(list.supported).toBe(true);
    expect(list.items.every((e) => e.enabled)).toBe(true);
  });
});
