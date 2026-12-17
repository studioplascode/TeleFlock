#!/usr/bin/env bun
/**
 * MobileFit: does every phone surface hold its layout when the text grows?
 *
 * Android's WebView scales text with the system font size: a WebView whose app never calls
 * `setTextZoom` takes `fontScale × 100` as its text zoom, and Blink multiplies every font size and line
 * height by it while boxes keep their size (page.js has the details and the sources). This audit visits
 * the demo's phone surfaces (scenes.js: the Flock, sessions running and idle, the composer in its
 * states, transcript cards, Inbox, Dispatch, Settings, Hosts, Cleanup, Pull requests, MCP, Rules,
 * Skills, sheets, dialogs, toasts) at phone sizes with an Android user agent and touch input, at each
 * text scale, in two engines:
 *   chromium  Chrome for Testing over the DevTools protocol, the text zoom emulated by page.js's scaler
 *             (CDP has no setting for it);
 *   webkit    WebKitGTK (python3-gi, WebKit2 4.1) under Xvfb with its own text-only zoom.
 * and reports what doesn't fit: an element past the screen or cut by its container (outside sideways
 * scrollers made for it), a page that scrolls sideways, text cut without an ellipsis, a control
 * outside its container's rounded box or on top of another, a floating control over text, a tap
 * target under 32 px, a sideways row with no edge fade.
 *
 * The scaler checks itself on every run (Chromium): with each detection `scaler.verify()` holds every
 * element's and pseudo-element's font size and line height to its value at scale 1 × the scale, and
 * once per scene `scaler.selftest()` churns a fixture of its own (classes, attributes, inline sizes,
 * moved subtrees, transitions) against sizes its CSS fixes. A failure fails the run.
 *
 * Usage: bun scripts/lab/mobilefit/audit.ts [--engines chromium,webkit] [--viewports 360x800,393x852,412x915]
 *          [--scales 1,1.15,1.3] [--scenes name,prefix*] [--out /tmp/tf-mobilefit] [--jobs 2] [--full]
 *          [--url http://127.0.0.1:1420/] [--desktop 1440x900 [--audit]] [--crosscheck]
 * Writes <out>/report.html, report.json and the crops; exit status 1 when anything was found.
 * `--full`: also a screenshot of the whole screen at each size and scale (<out>/full/…).
 * `--desktop WxH`: the scenes at a desktop size, scale 1, screenshots only (layouts there must not change);
 * with `--audit`, the audit at that size with a desktop user agent and a mouse (no tap-target check) at
 * each `--scales` value: desktop text scaling (Windows' text size, GNOME's text scaling factor).
 * `--crosscheck`: instead of the audit, each scene's font sizes in both engines at the first viewport and
 * each scale, compared element by element (Chromium's emulated text zoom against WebKit's own); writes
 * <out>/crosscheck.json, exit status 1 when an element's size differs by more than 0.5 px.
 * `--eval 'js'`: instead of the audit, runs `js` (an async function body; `__mf` is there) in each scene at the
 * first viewport and scale and prints what it returns (to look into a finding).
 * Without --url it serves the working tree (vite on a free port, no hot reload) and stops it at the end.
 * Chromium: $CHROME or the newest ~/.cache/ms-playwright/chromium-*. WebKit: python3-gi with WebKit2 4.1 and Xvfb.
 */
import { spawn, type Subprocess } from "bun";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { scenes as allScenes } from "./scenes.js";

type Json = Record<string, any>;
interface Scene {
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
}
interface Viewport {
  w: number;
  h: number;
}

const here = import.meta.dir;
const repo = path.resolve(here, "../../..");
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : def;
};
const engines = arg("engines", "chromium,webkit").split(",").filter(Boolean);
const viewports: Viewport[] = arg("viewports", "360x800,393x852,412x915")
  .split(",")
  .map((v) => {
    const [w, h] = v.split("x").map(Number);
    return { w: w as number, h: h as number };
  });
const scales = arg("scales", "1,1.15,1.3").split(",").map(Number);
const only = arg("scenes", "")
  .split(",")
  .filter(Boolean);
const outDir = path.resolve(arg("out", "/tmp/tf-mobilefit"));
const jobs = Math.max(1, Number(arg("jobs", "2")));
const full = process.argv.includes("--full");
const desktop = arg("desktop", "");
const desktopAudit = desktop !== "" && process.argv.includes("--audit");
const crossMode = process.argv.includes("--crosscheck");
const evalBody = arg("eval", "");
const UA = "Mozilla/5.0 (Linux; Android 15; NX809J Build/AQ3A.240812.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.34 Mobile Safari/537.36";
const DESKTOP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const pageJs = fs.readFileSync(path.join(here, "page.js"), "utf8");
const children: Subprocess[] = [];
const cleanup = () => {
  for (const c of children) c.kill();
};
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

const scenes = (allScenes as Scene[]).filter((s) => only.length === 0 || only.some((o) => (o.endsWith("*") ? s.name.startsWith(o.slice(0, -1)) : s.name === o)));
if (scenes.length === 0) {
  console.error(`no scene matches ${only.join(",")}; scenes: ${(allScenes as Scene[]).map((s) => s.name).join(", ")}`);
  process.exit(64);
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

async function serve(): Promise<string> {
  const given = arg("url", "");
  if (given) return given.endsWith("/") ? given : `${given}/`;
  const port = await freePort();
  children.push(spawn(["bunx", "vite", "--config", path.join(here, "vite.config.ts"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], { cwd: repo, stdout: "ignore", stderr: "ignore" }));
  await waitPort(port, 60_000);
  // the first request compiles the app; later page loads are fast
  await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
  return `http://127.0.0.1:${port}/`;
}

// ---------------------------------------------------------------- engines

/** One page in an engine: what the audit does to it. */
interface Page {
  /** Runs `body` as an async function in the page and returns its JSON-able result. */
  run(body: string): Promise<any>;
  load(url: string): Promise<void>;
  viewport(v: Viewport): Promise<void>;
  /** Text scale (1 = the system default). */
  scale(s: number): Promise<void>;
  shot(file: string, clip?: { x: number; y: number; w: number; h: number }): Promise<void>;
  close(): Promise<void>;
}

interface Engine {
  name: string;
  open(v: Viewport, init: string, opts: { desktop?: boolean }): Promise<Page>;
  stop(): Promise<void>;
}

function chromeBinary(): string {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)) : [];
  dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const d of dirs) {
    const bin = path.join(cache, d, "chrome-linux64/chrome");
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error("no Chromium: set CHROME or install Chrome for Testing (bunx playwright install chromium)");
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private constructor(private ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as Json;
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

async function chromium(): Promise<Engine> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-mobilefit-chrome-"));
  const chrome = spawn(
    [
      chromeBinary(),
      "--headless=new",
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--hide-scrollbars",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--font-render-hinting=none",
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
      const mobile = !opts.desktop;
      const metrics = (vp: Viewport) => send("Emulation.setDeviceMetricsOverride", { width: vp.w, height: vp.h, deviceScaleFactor: mobile ? 2 : 1, mobile, screenWidth: vp.w, screenHeight: vp.h });
      await metrics(v);
      if (mobile) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await send("Emulation.setUserAgentOverride", { userAgent: mobile ? UA : DESKTOP_UA, platform: mobile ? "Linux armv8l" : "Linux x86_64" });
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
        async close() {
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

/** Mesa's GL for Xvfb and WebKit: a host with NVIDIA's EGL loaded by default crashes Xvfb's GLX. */
const mesa = { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", __GLX_VENDOR_LIBRARY_NAME: "mesa" };
let xDisplay: string | null = null;

async function xvfb(): Promise<string> {
  if (xDisplay) return xDisplay;
  for (let n = 160; n < 230; n++) {
    if (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) continue;
    const x = spawn(["Xvfb", `:${n}`, "-screen", "0", "1600x1200x24", "-ac", "-nolisten", "tcp", "+extension", "GLX"], { env: { ...process.env, ...mesa }, stdout: "ignore", stderr: "ignore" });
    children.push(x);
    for (let i = 0; i < 50 && !fs.existsSync(`/tmp/.X11-unix/X${n}`); i++) await Bun.sleep(100);
    if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) return (xDisplay = `:${n}`);
    x.kill();
  }
  throw new Error("no Xvfb display");
}

async function webkit(): Promise<Engine> {
  const display = await xvfb();
  const p = spawn(["python3", path.join(here, "webkit.py")], {
    env: { ...process.env, ...mesa, DISPLAY: display, GDK_BACKEND: "x11", GDK_SCALE: "1", WEBKIT_DISABLE_DMABUF_RENDERER: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  children.push(p);
  const waiting = new Map<number, (m: Json) => void>();
  let id = 0;
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of p.stdout) {
      buf += dec.decode(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        try {
          const m = JSON.parse(line) as Json;
          waiting.get(m.id)?.(m);
          waiting.delete(m.id);
        } catch {
          /* a stray line */
        }
      }
    }
  })();
  const call = (cmd: string, params: Json = {}, ms = 120_000): Promise<Json> => {
    const n = ++id;
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    const t = setTimeout(() => {
      waiting.delete(n);
      reject(new Error(`webkit ${cmd} timed out`));
    }, ms);
    waiting.set(n, (m) => {
      clearTimeout(t);
      if (m.error) reject(new Error(m.error));
      else resolve(m);
    });
    p.stdin.write(`${JSON.stringify({ id: n, cmd, ...params })}\n`);
    p.stdin.flush();
    return promise;
  };
  return {
    name: "webkit",
    async open(v, init, opts) {
      await call("open", { ua: opts.desktop ? DESKTOP_UA : UA, w: v.w, h: v.h, init: opts.desktop ? init : `${init}\n;window.__mf.touch.install();` });
      const page: Page = {
        async run(body) {
          return (await call("run", { body })).value;
        },
        async load(url) {
          await call("load", { url });
        },
        async viewport(vp) {
          await call("viewport", { w: vp.w, h: vp.h });
        },
        async scale(s) {
          await call("zoom", { s });
        },
        async shot(file, clip) {
          await call("shot", { path: file, clip });
        },
        async close() {},
      };
      return page;
    },
    async stop() {
      await call("quit", {}, 5000).catch(() => undefined);
      p.kill();
    },
  };
}

// ---------------------------------------------------------------- audit

interface Finding {
  engine: string;
  scene: string;
  surface: string;
  kind: string;
  selector: string;
  text: string;
  detail: string;
  where: string[];
  crop?: string;
}

const findings = new Map<string, Finding>();
/** What page.js's exemptions (EXEMPT) let through: exemption → its reason and each element it let through, by engine and scene. */
const exempted = new Map<string, { id: string; why: string; items: Map<string, { engine: string; scene: string; kind: string; text: string; other?: string; where: string[] }> }>();
const errors: string[] = [];
/** The scaler's self-test: what failed, and how many element sizes it checked. */
const selfTest: string[] = [];
let selfTestChecked = 0;
const keyOf = (engine: string, scene: string, i: Json) => `${engine}|${scene}|${i.kind}|${i.selector}|${String(i.text).replace(/\d+([.,:]\d+)*/g, "#")}`;

function initScript(scene: Scene): string {
  const storage = JSON.stringify(scene.storage ?? {});
  return `${pageJs}\n;try { if (!sessionStorage.getItem("__mfInit")) { const s = ${storage}; for (const k in s) localStorage.setItem(k, s[k]); sessionStorage.setItem("__mfInit", "1"); } } catch {}`;
}

async function prepare(page: Page, base: string, scene: Scene): Promise<void> {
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

const pad = (r: Json, vp: Viewport, extra?: Json) => {
  let x0 = r.x;
  let y0 = r.y;
  let x1 = r.x + r.w;
  let y1 = r.y + r.h;
  if (extra) {
    x0 = Math.min(x0, extra.x);
    y0 = Math.min(y0, extra.y);
    x1 = Math.max(x1, extra.x + extra.w);
    y1 = Math.max(y1, extra.y + extra.h);
  }
  // context around the element, the whole width where the row is narrow
  x0 = Math.max(0, Math.min(x0 - 24, vp.w - 1));
  y0 = Math.max(0, Math.min(y0 - 28, vp.h - 1));
  x1 = Math.min(vp.w, Math.max(x1 + 24, x0 + 160));
  y1 = Math.min(vp.h, Math.max(y1 + 28, y0 + 90));
  if (y1 - y0 > 420) y1 = y0 + 420;
  return { x: Math.round(x0), y: Math.round(y0), w: Math.max(1, Math.round(x1 - x0)), h: Math.max(1, Math.round(y1 - y0)) };
};

async function audit(engine: Engine, base: string, scene: Scene, log: (s: string) => void): Promise<void> {
  const sizes = desktopAudit ? [desktopSize()] : viewports;
  const page = await engine.open(sizes[0] as Viewport, initScript(scene), { desktop: desktopAudit });
  const chromium = engine.name === "chromium";
  try {
    await prepare(page, base, scene);
    for (const vp of sizes) {
      await page.viewport(vp);
      for (const s of scales) {
        await page.scale(s);
        await page.run("await __mf.settle(450);");
        const where = `${vp.w}×${vp.h} @${s}`;
        const positions = scene.scroll ? ((await page.run("const el = __mf.scroller(); if (!el) return 1; el.scrollTop = 0; return Math.min(10, Math.ceil(el.scrollHeight / (el.clientHeight * 0.8)));")) as number) : 1;
        const issues: Json[] = [];
        let layer = "page";
        for (let at = 0; at < positions; at++) {
          if (at > 0) await page.run(`const el = __mf.scroller(); if (el) el.scrollTop = ${at} * el.clientHeight * 0.8; await __mf.settle(350);`);
          // the scaler's self-test on exactly what the detection saw
          const res = (await page.run(`const d = __mf.detect(${desktopAudit ? "{ desktop: true }" : ""});${chromium ? " d.verify = __mf.scaler.verify();" : ""} return d;`)) as Json;
          if (res.verify) {
            selfTestChecked += res.verify.checked;
            if (res.verify.bad || res.verify.running) selfTest.push(`${scene.name} ${where}${positions > 1 ? ` (scrolled ${at})` : ""}: ${res.verify.bad} of ${res.verify.checked} sizes off, ${res.verify.running} font transitions running; ${JSON.stringify(res.verify.worst.slice(0, 3))}`);
          }
          layer = res.layer;
          for (const i of res.issues as Json[]) issues.push({ ...i, at });
          for (const x of (res.exempt ?? []) as Json[]) {
            let e = exempted.get(x.id);
            if (!e) exempted.set(x.id, (e = { id: x.id, why: x.why, items: new Map() }));
            const k = keyOf(engine.name, scene.name, x);
            let item = e.items.get(k);
            if (!item) e.items.set(k, (item = { engine: engine.name, scene: scene.name, kind: x.kind, text: x.text, other: x.other, where: [] }));
            if (!item.where.includes(where)) item.where.push(where);
          }
          if (full) {
            const dir = path.join(outDir, "full", engine.name, scene.name);
            fs.mkdirSync(dir, { recursive: true });
            await page.shot(path.join(dir, `${vp.w}x${vp.h}@${s}${positions > 1 ? `-${at}` : ""}.png`));
          }
        }
        for (const i of issues) {
          const k = keyOf(engine.name, scene.name, i);
          let f = findings.get(k);
          if (!f) {
            f = { engine: engine.name, scene: scene.name, surface: scene.surface, kind: i.kind, selector: i.selector, text: i.text, detail: i.detail, where: [] };
            findings.set(k, f);
            const file = path.join(outDir, "crops", `${engine.name}-${scene.name}-${findings.size}.png`);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // back where it was seen, outlined
            if (positions > 1) await page.run(`const el = __mf.scroller(); if (el) el.scrollTop = ${i.at} * el.clientHeight * 0.8; await __mf.settle(300);`);
            const now = ((await page.run(`return __mf.detect().issues.find((x) => x.kind === ${JSON.stringify(i.kind)} && x.selector === ${JSON.stringify(i.selector)})?.rect ?? null;`)) as Json | null) ?? i.rect;
            await page.run(`__mf.mark(${JSON.stringify(now)}); await __mf.h.frames(2);`);
            await page.shot(file, pad(now, vp, i.clip ?? i.other));
            await page.run("__mf.unmark();");
            f.crop = path.relative(outDir, file);
          }
          f.where.push(`${where}: ${i.detail}`);
        }
        if (positions > 1) await page.run("const el = __mf.scroller(); if (el) el.scrollTop = 0;");
        // the scaler against churn the scene may not do, once per scene at the largest scale
        if (chromium && vp === sizes[0] && s === Math.max(...scales) && s !== 1) {
          const failed = (await page.run("return await __mf.scaler.selftest();")) as Json[];
          for (const f of failed) selfTest.push(`${scene.name} ${where} fixture, ${f.step}: ${JSON.stringify(f.worst)}`);
        }
        log(`${engine.name} ${scene.name} ${where}: ${issues.length} findings${positions > 1 ? ` at ${positions} scroll positions` : ""}${layer !== "page" ? ` (layer ${layer})` : ""}`);
      }
    }
  } finally {
    await page.close();
  }
}

async function evaluate(engine: Engine, base: string, scene: Scene, log: (s: string) => void): Promise<void> {
  const page = await engine.open(desktop ? desktopSize() : (viewports[0] as Viewport), initScript(scene), { desktop: desktop !== "" });
  try {
    await prepare(page, base, scene);
    await page.scale(scales[0] as number);
    await page.run("await __mf.settle(450);");
    log(`${engine.name} ${scene.name}: ${JSON.stringify(await page.run(evalBody), null, 1)}`);
  } finally {
    await page.close();
  }
}

/** scene → engine → scale → each text element's sizes by its place in the tree (`__mf.fonts()`). */
const crossFonts = new Map<string, Record<string, Record<number, Json>>>();

async function crossRead(engine: Engine, base: string, scene: Scene, log: (s: string) => void): Promise<void> {
  const page = await engine.open(viewports[0] as Viewport, initScript(scene), {});
  try {
    await prepare(page, base, scene);
    const byScale: Record<number, Json> = {};
    for (const s of scales) {
      await page.scale(s);
      await page.run("await __mf.settle(600);");
      byScale[s] = (await page.run("return __mf.fonts();")) as Json;
    }
    crossFonts.set(scene.name, { ...crossFonts.get(scene.name), [engine.name]: byScale });
    log(`${engine.name} ${scene.name}: ${Object.keys(byScale[scales[0] as number] ?? {}).length} text elements`);
  } finally {
    await page.close();
  }
}

/**
 * The engines side by side, on the elements both have (same place, same text). At the first scale their
 * computed font sizes must agree. At each larger one, what is on screen must have grown alike: WebKit
 * reports its sizes unzoomed (Blink zoomed), so the measure is the rendered advance of each text set on
 * one line at both scales, its growth from the first scale, Chromium's against WebKit's (within 3 %).
 * Text with letter spacing is listed apart: WebKit zooms a spacing in em, Blink doesn't. Returns the
 * mismatches.
 */
function crossReport(): number {
  const out: Json[] = [];
  let mismatches = 0;
  const s0 = scales[0] as number;
  for (const [scene, by] of crossFonts) {
    const c = by.chromium;
    const w = by.webkit;
    if (!c || !w) continue;
    const c0 = c[s0] ?? {};
    const w0 = w[s0] ?? {};
    const same = (a: Json, b: Json, k: string) => a[k] && b[k] && a[k].text === b[k].text;
    let base = 0;
    const baseOff: Json[] = [];
    for (const k in c0) {
      if (!same(c0, w0, k)) continue;
      base++;
      if (Math.abs(c0[k].fs - w0[k].fs) > 0.5) baseOff.push({ path: k, text: c0[k].text, chromium: c0[k].fs, webkit: w0[k].fs });
    }
    mismatches += baseOff.length;
    console.log(`  ${scene} @${s0}: ${base} elements in both, ${baseOff.length} computed font sizes differ by > 0.5 px`);
    for (const o of baseOff.slice(0, 6)) console.log(`      ${o.chromium} vs ${o.webkit} px  "${o.text}"  ${o.path.slice(-90)}`);
    out.push({ scene, scale: s0, matched: base, off: baseOff });
    for (const s of scales.filter((v) => v !== s0)) {
      const c1 = c[s] ?? {};
      const w1 = w[s] ?? {};
      const grown = (a0: Json, a1: Json, k: string) => a1[k].adv / a0[k].adv;
      const rows: Json[] = [];
      for (const k in c1) {
        if (!same(c0, c1, k) || !same(w0, w1, k) || !same(c1, w1, k)) continue;
        // one line at both scales in both engines, and long enough to measure
        if (c0[k].chars < 4 || [c0, c1, w0, w1].some((m) => m[k].lines !== 1 || m[k].adv < 8)) continue;
        rows.push({ path: k, text: c1[k].text, fs: c0[k].fs, tracked: c1[k].tracked || w1[k].tracked, chromium: grown(c0, c1, k), webkit: grown(w0, w1, k) });
      }
      const off = rows.filter((r) => !r.tracked && Math.abs(r.chromium - r.webkit) > 0.03);
      const tracked = rows.filter((r) => r.tracked && Math.abs(r.chromium - r.webkit) > 0.03);
      const range = (k: "chromium" | "webkit") => `${Math.min(...rows.map((r) => r[k])).toFixed(3)}–${Math.max(...rows.map((r) => r[k])).toFixed(3)}`;
      mismatches += off.length;
      out.push({ scene, scale: s, measured: rows.length, off, tracked, rows, growth: { chromium: range("chromium"), webkit: range("webkit") } });
      console.log(`  ${scene} @${s}: ${rows.length} one-line texts measured; rendered growth chromium ${range("chromium")}, webkit ${range("webkit")}; ${off.length} differ by > 3 %, ${tracked.length} more with letter spacing`);
      for (const o of [...off, ...tracked].slice(0, 8)) console.log(`      ×${o.chromium.toFixed(3)} vs ×${o.webkit.toFixed(3)}${o.tracked ? " (letter spacing)" : ""}  "${o.text}"  ${o.path.slice(-80)}`);
    }
  }
  fs.writeFileSync(path.join(outDir, "crosscheck.json"), JSON.stringify(out, null, 2));
  return mismatches;
}

function desktopSize(): Viewport {
  const [w, h] = desktop.split("x").map(Number);
  return { w: w as number, h: h as number };
}

async function desktopShots(engine: Engine, base: string, scene: Scene, vp: Viewport, log: (s: string) => void): Promise<void> {
  const page = await engine.open(vp, initScript(scene), { desktop: true });
  try {
    await prepare(page, base, scene);
    const dir = path.join(outDir, "desktop", engine.name);
    fs.mkdirSync(dir, { recursive: true });
    await page.shot(path.join(dir, `${scene.name}.png`));
    log(`${engine.name} ${scene.name} desktop ${vp.w}×${vp.h}`);
  } finally {
    await page.close();
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
}

/** The exemptions that let something through, each with what it let through (in the order the audit first met them). */
function exemptList(): Json[] {
  return [...exempted.values()].map((e) => {
    const items = [...e.items.values()].sort((a, b) => a.scene.localeCompare(b.scene) || a.engine.localeCompare(b.engine));
    return { id: e.id, kinds: [...new Set(items.map((i) => i.kind))], why: e.why, count: items.length, items };
  });
}

function report(started: number): void {
  const list = [...findings.values()].sort((a, b) => a.scene.localeCompare(b.scene) || a.kind.localeCompare(b.kind) || a.engine.localeCompare(b.engine));
  const exempt = exemptList();
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ engines, viewports: desktopAudit ? [desktopSize()] : viewports, scales, scenes: scenes.map((s) => s.name), errors, selfTest: { checked: selfTestChecked, failures: selfTest }, findings: list, exempt }, null, 2));
  const exemptHtml = exempt
    .map(
      (e) =>
        `<h3>${esc(e.id)} <small>(${esc(e.kinds.join(", "))}: ${e.count})</small></h3><p>${esc(e.why)}</p><ul>${(e.items as Json[])
          .map((i) => `<li>${esc(i.scene)} · ${esc(i.engine)} · ${esc(i.kind)}: ${esc(i.text || "(no text)")}${i.other ? ` → ${esc(i.other)}` : ""} <small>${esc(i.where.join(", "))}</small></li>`)
          .join("")}</ul>`,
    )
    .join("\n");
  const rows = list
    .map(
      (f) =>
        `<tr><td>${esc(f.surface)}<br><small>${esc(f.scene)}</small></td><td>${esc(f.engine)}</td><td><b>${esc(f.kind)}</b><br>${esc(f.detail)}</td><td><code>${esc(f.selector)}</code><br><small>${esc(f.text)}</small></td><td><small>${f.where.map((w) => esc(w.split(":")[0] as string)).join("<br>")}</small></td><td>${f.crop ? `<a href="${esc(f.crop)}"><img src="${esc(f.crop)}" loading="lazy"></a>` : ""}</td></tr>`,
    )
    .join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>MobileFit</title><style>body{font:13px system-ui;background:#111;color:#ddd;margin:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #333;padding:6px;vertical-align:top;text-align:left}img{max-width:420px;max-height:260px;border:1px solid #444}code{color:#9cf;word-break:break-all}small{color:#999}</style>
<h1>MobileFit: ${list.length} findings</h1><p>${esc(engines.join(", "))} · ${(desktopAudit ? [desktopSize()] : viewports).map((v) => `${v.w}×${v.h}`).join(", ")} · text ${scales.join(", ")} · ${scenes.length} scenes · ${Math.round((Date.now() - started) / 1000)} s</p>
<p>Scaler self-test: ${selfTest.length ? `<b>${selfTest.length} failures</b>` : "passed"} (${selfTestChecked} sizes checked)</p>
${selfTest.length ? `<h2>Scaler self-test failures</h2><ul>${selfTest.map((e) => `<li><code>${esc(e)}</code></li>`).join("")}</ul>` : ""}
${errors.length ? `<h2>Scene errors</h2><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
<table><tr><th>Surface</th><th>Engine</th><th>Problem</th><th>Element</th><th>Where</th><th>Crop</th></tr>${rows}</table>
${exempt.length ? `<h2>Let through on purpose (page.js EXEMPT)</h2>${exemptHtml}` : ""}`;
  fs.writeFileSync(path.join(outDir, "report.html"), html);
}

const started = Date.now();
fs.rmSync(path.join(outDir, "crops"), { recursive: true, force: true });
fs.rmSync(path.join(outDir, "full"), { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const base = await serve();
const t0 = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${s}`);

await Promise.all(
  engines.map(async (name) => {
    const workers: Engine[] = [];
    for (let i = 0; i < (name === "webkit" ? Math.min(jobs, 2) : 1); i++) workers.push(await (name === "webkit" ? webkit() : chromium()));
    const queue = scenes.filter((s) => !s.engines || s.engines.includes(name));
    const lanes = name === "chromium" ? jobs : workers.length;
    await Promise.all(
      Array.from({ length: lanes }, async (_, lane) => {
        const engine = workers[lane % workers.length] as Engine;
        for (let scene = queue.shift(); scene; scene = queue.shift()) {
          try {
            if (evalBody) {
              await evaluate(engine, base, scene, log);
            } else if (crossMode) {
              await crossRead(engine, base, scene, log);
            } else if (desktop && !desktopAudit) {
              await desktopShots(engine, base, scene, desktopSize(), log);
            } else {
              await audit(engine, base, scene, log);
            }
          } catch (e) {
            const msg = `${name} ${scene.name}: ${(e as Error).message.split("\n")[0]}`;
            errors.push(msg);
            log(`ERROR ${msg}`);
          }
        }
      }),
    );
    for (const w of workers) await w.stop();
  }),
);

if (crossMode) {
  const off = crossReport();
  console.log(`${off} font sizes differ between the engines, ${errors.length} scene errors; ${path.join(outDir, "crosscheck.json")}`);
  cleanup();
  process.exit(off || errors.length ? 1 : 0);
}
const shots = desktop !== "" && !desktopAudit;
if (!shots && !evalBody) report(started);
const total = findings.size;
const byScene = new Map<string, number>();
for (const f of findings.values()) byScene.set(`${f.engine} ${f.scene}`, (byScene.get(`${f.engine} ${f.scene}`) ?? 0) + 1);
for (const [k, n] of [...byScene].sort()) console.log(`  ${k}: ${n}`);
for (const f of selfTest) console.log(`  SELF-TEST ${f}`);
if (!evalBody && !crossMode && !shots) for (const e of exemptList()) console.log(`  exempt ${e.id} (${e.kinds.join(", ")}): ${e.count}`);
console.log(`${total} findings, ${errors.length} scene errors, scaler self-test ${selfTest.length ? `FAILED (${selfTest.length})` : "passed"} (${selfTestChecked} sizes checked)${shots ? "" : `; report: ${path.join(outDir, "report.html")}`}`);
cleanup();
process.exit(total || errors.length || selfTest.length ? 1 : 0);
