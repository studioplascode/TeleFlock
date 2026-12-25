/**
 * MobileFit's harness, shared by the audit (audit.ts) and the layout test (layout.test.ts): the working tree
 * served by vite with this folder's config (no hot reload, on a free port), Chromium over the DevTools protocol
 * with a phone's or a desktop's metrics, user agent and input (page.js's touch or mouse media), page.js and a
 * scene's storage injected, and a scene loaded, made ready, prepared and settled.
 */
import { spawn, type Subprocess } from "bun";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export type Json = Record<string, any>;

export interface Scene {
  name: string;
  surface: string;
  url: string;
  ready?: string;
  storage?: Record<string, string>;
  prepare?: (h: Json) => Promise<unknown>;
  /** Engines the scene needs a feature of (e.g. Chromium's ClipboardEvent with files). */
  engines?: string[];
  /** Audit the screen's main scroller (the page's, or the open sheet's) a screen at a time, not only its first screen. */
  scroll?: boolean;
  /** Also check the board (`__mf.detect({ board: true })`): each Flock or Kanban card inside its own section, no two sections overlapping. */
  board?: boolean;
}

export interface Viewport {
  w: number;
  h: number;
}

/** One page in an engine: what the audit and the test do to it. */
export interface Page {
  /** Runs `body` as an async function in the page and returns its JSON-able result. */
  run(body: string): Promise<any>;
  load(url: string): Promise<void>;
  viewport(v: Viewport): Promise<void>;
  /** Text scale (1 = the system default). */
  scale(s: number): Promise<void>;
  shot(file: string, clip?: { x: number; y: number; w: number; h: number }): Promise<void>;
  /**
   * A finger that goes down at (x, y), moves by (dx, dy) in `steps` over about `ms`, and lifts (Chromium): touch input
   * the browser itself makes a tap, a pan or a scroll of. `resting` runs before it lifts, the finger at rest.
   */
  finger?(x: number, y: number, dx: number, dy: number, opts?: { steps?: number; ms?: number; resting?: () => Promise<unknown> }): Promise<void>;
  /** A finger held still for `ms`: a long press (Chromium). */
  hold?(x: number, y: number, ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface Engine {
  name: string;
  /** `ua`: a phone's user agent other than the Android one. */
  open(v: Viewport, init: string, opts: { desktop?: boolean; ua?: string }): Promise<Page>;
  stop(): Promise<void>;
}

const here = import.meta.dir;
const repo = path.resolve(here, "../../..");

export const UA = "Mozilla/5.0 (Linux; Android 15; NX809J Build/AQ3A.240812.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.34 Mobile Safari/537.36";
export const DESKTOP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const pageJs = fs.readFileSync(path.join(here, "page.js"), "utf8");

/** What the harness and its user started (vite, browsers, Xvfb): `cleanup()` kills them. */
export const children: Subprocess[] = [];
export function cleanup(): void {
  for (const c of children.splice(0)) c.kill();
}

// ---------------------------------------------------------------- server

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => {
    const port = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(port));
  });
  s.on("error", reject);
  return promise;
}

async function waitPort(port: number, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const c = net.connect(port, "127.0.0.1", () => {
      c.end();
      resolve(true);
    });
    c.on("error", () => resolve(false));
    if (await promise) return;
    await Bun.sleep(200);
  }
  throw new Error(`nothing listens on ${port}`);
}

/**
 * Has vite compile the app's whole module graph (static and dynamic imports), 24 requests at a time. vite compiles a
 * module when it is first asked for, and the React Compiler's Babel pass makes that most of a cold start; a page asks
 * a few at a time, import after import (its first load took two minutes on a cold server, 35 s here, then 2 s).
 */
async function warm(base: string): Promise<void> {
  const html = await (await fetch(base)).text();
  const queue = [...html.matchAll(/<script[^>]*\ssrc="(\/[^"]+)"/g)].map((m) => m[1] as string);
  const seen = new Set(queue);
  let active = 0;
  const { promise, resolve } = Promise.withResolvers<void>();
  const pump = () => {
    while (active < 24 && queue.length > 0) {
      const url = queue.shift() as string;
      active++;
      fetch(new URL(url, base))
        .then((r) => r.text())
        .then((code) => {
          // vite's output names every import by its absolute URL; prebundled dependencies are files already
          for (const m of code.matchAll(/(?:\bimport|\bfrom)\s*\(?\s*["'](\/[^"']+)["']/g)) {
            const dep = m[1] as string;
            if (/^\/node_modules\/\.vite[^/]*\/deps\//.test(dep) || seen.has(dep)) continue;
            seen.add(dep);
            queue.push(dep);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          active--;
          if (active === 0 && queue.length === 0) resolve();
          else pump();
        });
    }
  };
  pump();
  if (active === 0) resolve();
  await promise;
}

/** The app's root URL: `given` (a server already running), else the working tree served by vite on a free port, warmed, until `cleanup()`. */
export async function serve(given = ""): Promise<string> {
  if (given) return given.endsWith("/") ? given : `${given}/`;
  const port = await freePort();
  // NODE_ENV as a plain `vite` has it (bun test sets "test"): vite hashes it into its prebundled dependencies, and
  // another value bundles them again, under the feet of any server using them
  const env = { ...process.env, NODE_ENV: "development" };
  children.push(spawn(["bunx", "vite", "--config", path.join(here, "vite.config.ts"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], { cwd: repo, env, stdout: "ignore", stderr: "ignore" }));
  await waitPort(port, 60_000);
  const base = `http://127.0.0.1:${port}/`;
  await warm(base);
  return base;
}

// ---------------------------------------------------------------- Chromium

/** Chromium: `$CHROME`, else the newest Chrome for Testing playwright installed (`~/.cache/ms-playwright/chromium-*`); null when there is none. */
export function findChrome(): string | null {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)) : [];
  dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const d of dirs) {
    const bin = path.join(cache, d, "chrome-linux64/chrome");
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

export const NO_CHROME = "no Chromium: set CHROME or install Chrome for Testing (bunx playwright install chromium)";

class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  /** Event handlers, by `<session>/<method>`. */
  readonly on = new Map<string, (params: Json) => void>();
  private constructor(private ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as Json;
      if (msg.method) this.on.get(`${msg.sessionId}/${msg.method}`)?.(msg.params as Json);
      const p = msg.id != null ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result as Json);
    };
  }
  static open(url: string): Promise<Cdp> {
    const { promise, resolve, reject } = Promise.withResolvers<Cdp>();
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(new Cdp(ws));
    ws.onerror = () => reject(new Error(`cannot reach ${url}`));
    return promise;
  }
  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = ++this.id;
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    this.pending.set(id, { resolve, reject });
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return promise;
  }
  close(): void {
    this.ws.close();
  }
}

/** Headless Chromium; each `open` is a page in a context of its own: a phone (Android user agent, touch, 2× pixels) or, with `desktop`, a desktop with a mouse. */
export async function chromium(): Promise<Engine> {
  const bin = findChrome();
  if (!bin) throw new Error(NO_CHROME);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-mobilefit-chrome-"));
  const chrome = spawn(
    [
      bin,
      "--headless=new",
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--hide-scrollbars",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--font-render-hinting=none",
      // desktop Chromium goes back in history when a finger pans past the end of what scrolls; no webview the app runs in does
      "--disable-features=OverscrollHistoryNavigation",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  children.push(chrome);
  let log = "";
  const reader = chrome.stderr.getReader();
  const dec = new TextDecoder();
  while (!/DevTools listening on (ws:\S+)/.test(log)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Chromium exited: ${log}`);
    log += dec.decode(value);
  }
  reader.releaseLock();
  const cdp = await Cdp.open(/DevTools listening on (ws:\S+)/.exec(log)?.[1] as string);
  return {
    name: "chromium",
    async open(v, init, opts) {
      const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const send = (method: string, params: Json = {}) => cdp.send(method, params, sessionId);
      await send("Page.enable");
      await send("Runtime.enable");
      // The page's requests are answered from here: where network interfaces come and go (containers, a VPN), Chromium gives
      // up every request in flight (ERR_NETWORK_CHANGED), those to 127.0.0.1 too, and a page that lost a module never gets ready.
      cdp.on.set(`${sessionId}/Fetch.requestPaused`, ({ requestId, request }) => {
        void fetch(request.url, { method: request.method, headers: request.headers, body: request.postData, redirect: "manual" })
          .then(async (r) => ({
            responseCode: r.status,
            responseHeaders: [...r.headers].filter(([name]) => !/^(content-(encoding|length)|transfer-encoding)$/.test(name)).map(([name, value]) => ({ name, value })),
            body: Buffer.from(await r.arrayBuffer()).toString("base64"),
          }))
          .then((answer) => send("Fetch.fulfillRequest", { requestId, ...answer }))
          // (a page closed meanwhile takes no answer)
          .catch(() => send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => undefined));
      });
      await send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] });
      const mobile = !opts.desktop;
      const metrics = (vp: Viewport) => send("Emulation.setDeviceMetricsOverride", { width: vp.w, height: vp.h, deviceScaleFactor: mobile ? 2 : 1, mobile, screenWidth: vp.w, screenHeight: vp.h });
      await metrics(v);
      if (mobile) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await send("Emulation.setUserAgentOverride", { userAgent: opts.ua ?? (mobile ? UA : DESKTOP_UA), platform: mobile ? "Linux armv8l" : "Linux x86_64" });
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      // headless Chromium has no pointing device (hover: none): a desktop page gets a mouse's media features
      await send("Page.addScriptToEvaluateOnNewDocument", { source: mobile ? init : `${init}\n;window.__mf.touch.install("mouse");` });
      const page: Page = {
        async run(body) {
          const r = await send("Runtime.evaluate", { expression: `(async () => {\n${body}\n})()`, awaitPromise: true, returnByValue: true });
          if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)).slice(0, 800));
          return r.result.value;
        },
        async load(url) {
          await send("Page.navigate", { url });
          // the document's load: the app then renders on its own
          for (let i = 0; i < 200; i++) {
            const r = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }).catch(() => null);
            if (r?.result?.value === "complete") break;
            await Bun.sleep(100);
          }
        },
        viewport: async (vp) => {
          await metrics(vp);
          await Bun.sleep(150);
        },
        async scale(s) {
          await page.run(`__mf.scaler.set(${s});`);
        },
        async shot(file, clip) {
          const r = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: 1 } } : {}) });
          fs.writeFileSync(file, Buffer.from(r.data as string, "base64"));
        },
        async finger(x, y, dx, dy, { steps = 14, ms = 220, resting } = {}) {
          const at = (i: number) => [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }];
          await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
          for (let i = 1; i <= steps; i++) {
            await Bun.sleep(ms / steps);
            await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
          }
          if (resting) {
            await Bun.sleep(80);
            await resting();
          }
          await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        },
        async hold(x, y, ms) {
          // Chromium makes no long press of dispatched touches; of a mouse it turns into touches itself it does. Such a
          // mouse event can stay unanswered, so neither is waited for.
          const mouse = (type: string) => void send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }).catch(() => undefined);
          await send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
          mouse("mousePressed");
          await Bun.sleep(ms);
          mouse("mouseReleased");
          await Bun.sleep(200);
          await send("Emulation.setEmitTouchEventsForMouse", { enabled: false });
        },
        async close() {
          cdp.on.delete(`${sessionId}/Fetch.requestPaused`);
          await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
          await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
        },
      };
      return page;
    },
    async stop() {
      cdp.close();
      chrome.kill();
      await chrome.exited;
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- scenes

/** What a page of `scene` runs before the app: page.js, and the scene's local storage on its first load. */
export function initScript(scene: Scene): string {
  const storage = JSON.stringify(scene.storage ?? {});
  return `${pageJs}\n;try { if (!sessionStorage.getItem("__mfInit")) { const s = ${storage}; for (const k in s) localStorage.setItem(k, s[k]); sessionStorage.setItem("__mfInit", "1"); } } catch {}`;
}

/** Loads `scene` in `page`, waits until it is ready, runs its `prepare` and settles. */
export async function prepare(page: Page, base: string, scene: Scene): Promise<void> {
  const ready = scene.ready ?? "#root > *";
  const wait = `for (let i = 0; i < 600; i++) { if (document.querySelector(${JSON.stringify(ready)})) return true; await new Promise((r) => setTimeout(r, 100)); } return false;`;
  // a page that never got ready (a busy machine, an edit in flight) gets one more load
  let ok = false;
  for (let attempt = 0; attempt < 2 && !ok; attempt++) {
    // (a URL that differs only in its hash would not load again)
    if (attempt > 0) await page.load("about:blank");
    await page.load(base + scene.url);
    ok = await page.run(wait);
  }
  if (!ok) {
    const why = (await page.run("return [...(window.__mfErrors ?? []), document.body?.innerText.slice(0, 160)].join(' | ');").catch(() => "")) as string;
    throw new Error(`not ready: nothing matches ${ready} (${why})`);
  }
  await page.run("await __mf.settle(900);");
  if (scene.prepare) await page.run(`return await (${scene.prepare.toString()})(window.__mf.h);`);
  await page.run("await __mf.settle(500);");
}
