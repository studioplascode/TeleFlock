#!/usr/bin/env bun
/**
 * Scroll lab: does the session transcript stay still while a big live session updates?
 *
 * Opens the demo's busy session (`?demo&busy=N`: a coordinator with N live subagents whose intent
 * lines come and go, meters and timers move, IRC, steady tool calls and streaming text) in real
 * Chromium (Chrome for Testing over the DevTools protocol; WebView2 and Android's WebView are
 * Chromium) and in WebKitGTK (TeleFlock's engine on Linux, WebKit like macOS's), puts the transcript
 * in each mode, records what every frame painted (probe.js) and checks:
 *   follow      following the bottom: no row on screen ever moves down (the view moving up), so
 *               nothing overshoots and comes back; and the view keeps up with the bottom: it never
 *               sits still above the content's end (3 frames or more), so what comes in comes into view;
 *   below-card  scrolled up, the live task card just above the view: the row at the top of the view
 *               stays where it is (±0.5 px);
 *   in-card     scrolled up into the live task card: the same;
 *   history     scrolled up into older rows: the same;
 *   older       scrolled up to the first loaded rows: the reader scrolls into the band where older
 *               rows page in, on a little, and back up through the page that came in (a wheel's
 *               worth a frame) into the band again, while live rows come in at the bottom; two pages
 *               must come in, and the row at the view's top holds still between the reader's steps
 *               (after each, the row at the top then).
 *   open        opening a long transcript lands on its last rows and stays there: no room in view below
 *               them once they are in, though the list was sized on estimates first, and never held in
 *               such room for a second, the list following the bottom; the host answering 900 ms late
 *               (`?demo&lag=900&long=400`). By the address, as the sidebar does (docs, reconnect and
 *               pricing, twice each), and by a click on the card (pool and ci), then again once the
 *               app closed them, the rows it held showing first and the host's replacing them; in
 *               Chromium on the desktop and again on a phone (390×844 at 3×, touch, Android's user
 *               agent: a tap on the Flock row);
 *   output      following the bottom while calls end that printed 300 lines, shown cut to the last few
 *               (`?demo&busy=N&output=300`): never more room in view below the last row than a quarter
 *               of it, not for one frame, and none of 40 px or more for a second. (A card that was its
 *               whole output tall for one layout left the view on an empty screen.)
 * One PASS/FAIL line per engine and mode, exit status 1 on any FAIL.
 * `--churn ms`: besides, every `ms` a row above the view, across its top edge, on screen (follow) or
 * below it changes size by a fractional amount (a spacer in or out): the scroll logic alone must
 * hold the view, whatever the rows do.
 * `--reduced-motion [both|os|app]`: the app with reduced motion, as the user gets it: `os` the
 * system's preference (Chromium: `prefers-reduced-motion: reduce` emulated; WebKitGTK: GTK's
 * animations off, which it reports as that preference), `app` the app's own setting (Settings →
 * Appearance → Animation depends on power, Reduced on battery, the laptop on battery), `both` (the
 * default) the two. Every line names the motion level the app ran at (html[data-motion]); a run
 * whose level is not the one asked for fails.
 *
 * Usage: bun scripts/lab/scroll/jiggle.ts [--engines chromium,webkit] [--modes follow,below-card,in-card,older,open,output]
 *          [--seconds 60] [--busy 24] [--churn 0] [--width 1400] [--height 900] [--url http://127.0.0.1:1461/]
 *          [--out results.json] [--trace] [--dpr 1] [--route agent/forge/pool] [--layouts] [--reduced-motion both]
 * Every line counts the "ResizeObserver loop completed with undelivered notifications" errors of the
 * recording (a box's size change the browser held to the next frame). `--layouts` (Chromium): the run
 * traced, its layouts and style recalculations per frame and which script forced them (`layoutWork`),
 * and which resize observers were told what in a loop's frame and the next (`RO_SPY`). `--route`: the
 * session to open (`agent/forge/kanban` is the demo's first).
 * `--modes quantum`: only what the engine keeps of a scroll position (written, read back) and the
 * limit that makes; every result carries it, and the limit in its line: half the scroll step the
 * engine keeps (the list goes to the nearest kept position, a fraction of a row's change is left
 * over) plus a layout unit. The reading modes also count moves there and back (`flips`).
 * `--trace`: the result also holds, for the first moves, every scroll write (with where from), floor
 * change, scroll event, churn and sample in the half second before.
 * Without --url it serves the working tree itself (vite on a free port) and stops it at the end.
 * Chromium: $CHROME or the newest ~/.cache/ms-playwright/chromium-*. WebKit: python3-gi with
 * WebKit2 4.1 and Xvfb.
 */
import { spawn, type Subprocess } from "bun";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

type Json = Record<string, any>;
const here = import.meta.dir;
const repo = path.resolve(here, "../../..");
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : def;
};
const engines = arg("engines", "chromium,webkit").split(",");
const modes = arg("modes", "follow,below-card,in-card,older,open,output").split(",");
const seconds = Number(arg("seconds", "60"));
const busy = Number(arg("busy", "24"));
const churn = Number(arg("churn", "0"));
const trace = process.argv.includes("--trace");
/** Chromium: trace the run for its layout work, and spy on resize observers (`layoutWork`, `RO_SPY`). */
const layouts = process.argv.includes("--layouts");
/** The session the lab opens (`#/…`); the busy one by default. */
const route = arg("route", "agent/forge/pool");
/** Reduced motion (`--reduced-motion`): from the system's preference, the app's own setting, or both; null: the app's default level. */
const reduced = (() => {
  const i = process.argv.indexOf("--reduced-motion");
  if (i < 0) return null;
  const v = process.argv[i + 1];
  return v === "os" || v === "app" || v === "both" ? v : "both";
})();
const reducedOs = reduced === "os" || reduced === "both";
const reducedApp = reduced === "app" || reduced === "both";
/**
 * In the page before the app (`--reduced-motion app`): Settings → Appearance → Animation depends on
 * power with Reduced on battery (the demo's saved settings), and the motion store as the app saved it
 * last (its first paint's level), the laptop on battery (`?power=battery`).
 */
const APP_REDUCED = `try {
  const saved = JSON.parse(localStorage.getItem("tf.demo.settings") || "{}");
  localStorage.setItem("tf.demo.settings", JSON.stringify({ ...saved, motion: "system", motionOnBattery: "reduced", motionSaver: true }));
  localStorage.setItem("tf.motion", JSON.stringify({ state: { preference: "system", onBattery: "reduced", saver: true, power: { hasBattery: true, onBattery: true, saver: false } }, version: 0 }));
} catch {}`;
/**
 * `open`: the host answers a session 900 ms late and a session opened before shows the rows the app
 * held of it first (`?demo&lag`, the device's session cache), the long pool session among them.
 */
const OPEN_QUERY = "long=400&lag=900";
/** The busy session; `older` pages older rows in, so the session needs more of them than its first page holds. */
const sessionUrl = (base: string, mode: string) =>
  `${base}?demo&${mode === "open" ? OPEN_QUERY : `busy=${busy}${mode === "older" ? "&long=400" : mode === "output" ? "&output=300" : ""}`}${reducedApp ? "&power=battery" : ""}#/${route}`;
/** `open` in Chromium runs again on a phone (Android's WebView is Chromium): its screen, touch and user agent. */
const PHONE = { width: 390, height: 844, dpr: 3, ua: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" };
/** What the probe runs. */
const runOpts = (mode: string) => JSON.stringify({ mode, seconds, churn, trace });
/** Device pixel ratio (WebKitGTK: GDK_SCALE, whole numbers only). */
const dpr = Number(arg("dpr", "1"));
const width = Number(arg("width", "1400"));
const height = Number(arg("height", "900"));
const out = arg("out", "");
const probe = fs.readFileSync(path.join(here, "probe.js"), "utf8");
const children: Subprocess[] = [];
process.on("exit", () => {
  for (const c of children) c.kill();
});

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
  return `http://127.0.0.1:${port}/`;
}

// ---------------------------------------------------------------- Chromium (DevTools protocol)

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
  /** Event handlers by method (one each). */
  readonly on = new Map<string, (params: Json) => void>();
  private constructor(private ws: WebSocket) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as Json;
      if (msg.method) this.on.get(msg.method)?.(msg.params as Json);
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

async function chromium(base: string, mode: string, phone = false): Promise<Json> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tf-scroll-chrome-"));
  const chrome = spawn(
    [
      chromeBinary(),
      "--headless=new",
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      "--force-device-scale-factor=1",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  children.push(chrome);
  try {
    // "DevTools listening on ws://…"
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
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method: string, params: Json = {}) => cdp.send(method, params, sessionId);
    if (phone) {
      await page("Emulation.setDeviceMetricsOverride", { width: PHONE.width, height: PHONE.height, deviceScaleFactor: PHONE.dpr, mobile: true });
      await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await page("Emulation.setUserAgentOverride", { userAgent: PHONE.ua });
    } else await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
    if (reducedOs) await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    if (layouts || reducedApp) await page("Page.enable");
    if (layouts) await page("Page.addScriptToEvaluateOnNewDocument", { source: RO_SPY });
    if (reducedApp) await page("Page.addScriptToEvaluateOnNewDocument", { source: APP_REDUCED });
    await page("Page.navigate", { url: sessionUrl(base, mode) });
    const evaluate = async (expression: string) => {
      const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600));
      return r.result.value;
    };
    for (let i = 0; i < 240; i++) {
      if (await evaluate(`!!document.querySelector('[role="log"][aria-label="Transcript"] [data-row-id]')`).catch(() => false)) break;
      await Bun.sleep(250);
    }
    await Bun.sleep(2500);
    const ua = await evaluate("navigator.userAgent");
    await evaluate(probe);
    if (!layouts) {
      const result = (await evaluate(`window.__scrollLab.run(${runOpts(mode)})`)) as Json;
      cdp.close();
      return { engine: "chromium", userAgent: ua, ...result };
    }
    // The run traced: layouts and style recalculations, and which of them JavaScript forced.
    const frame0 = await evaluate("window.__roSpy.frame");
    await page("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { includedCategories: ["devtools.timeline"], excludedCategories: ["*"] } });
    const result = (await evaluate(`window.__scrollLab.run(${runOpts(mode)})`)) as Json;
    const complete = Promise.withResolvers<Json>();
    cdp.on.set("Tracing.tracingComplete", complete.resolve);
    await page("Tracing.end");
    const { stream } = await complete.promise;
    let text = "";
    for (;;) {
      const chunk = await page("IO.read", { handle: stream, size: 1 << 22 });
      text += chunk.base64Encoded ? Buffer.from(chunk.data, "base64").toString() : chunk.data;
      if (chunk.eof) break;
    }
    await page("IO.close", { handle: stream });
    const spied = (await evaluate(`(${roSummary})(${frame0})`)) as Json;
    cdp.close();
    const parsed = JSON.parse(text) as Json;
    const work = layoutWork((Array.isArray(parsed) ? parsed : parsed.traceEvents) as Json[], spied.frames);
    return { engine: "chromium", userAgent: ua, ...result, layouts: { ...work, ...spied } };
  } finally {
    chrome.kill();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- WebKitGTK (python3-gi under Xvfb)

let xDisplay: string | null = null;
/** Mesa's GL for Xvfb and WebKit: a host with NVIDIA's EGL loaded by default crashes Xvfb's GLX. */
const mesa = { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", __GLX_VENDOR_LIBRARY_NAME: "mesa" };

async function xvfb(): Promise<string> {
  if (xDisplay) return xDisplay;
  for (let n = 140; n < 200; n++) {
    if (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) continue;
    const x = spawn(["Xvfb", `:${n}`, "-screen", "0", `${width + 200}x${height + 200}x24`, "-ac", "-nolisten", "tcp", "+extension", "GLX"], { env: { ...process.env, ...mesa }, stdout: "ignore", stderr: "ignore" });
    children.push(x);
    for (let i = 0; i < 50 && !fs.existsSync(`/tmp/.X11-unix/X${n}`); i++) await Bun.sleep(100);
    if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) return (xDisplay = `:${n}`);
    x.kill();
  }
  throw new Error("no Xvfb display");
}

async function webkit(base: string, mode: string): Promise<Json> {
  const display = await xvfb();
  // GTK's animations off: WebKitGTK reports `prefers-reduced-motion: reduce` then.
  const pageOpts = JSON.stringify({ animations: !reducedOs, script: reducedApp ? APP_REDUCED : null });
  const p = spawn(["python3", path.join(here, "webkit.py"), sessionUrl(base, mode), String(width), String(height), path.join(here, "probe.js"), runOpts(mode), pageOpts], {
    env: { ...process.env, ...mesa, DISPLAY: display, GDK_BACKEND: "x11", GDK_SCALE: String(dpr) },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(p);
  const text = await new Response(p.stdout).text();
  await p.exited;
  const line = text.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as Json;
  } catch {
    return { engine: "webkit", error: `no result: ${(await new Response(p.stderr).text()).slice(-800)}` };
  }
}

// ---------------------------------------------------------------- layout work (--layouts)

/**
 * In the page before the app (Chromium, `--layouts`): a frame count, and every resize observer's
 * deliveries (which observer, by the code that made it, and what it was told about) with the frame
 * they came in, and the frames the browser reported a resize observer loop in.
 */
const RO_SPY = `(() => {
  const spy = (window.__roSpy = { frame: 0, calls: [], errors: [], sites: [] });
  const tick = () => { spy.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  const label = (t) => t.dataset && t.dataset.rowId ? "row" : t.getAttribute && t.getAttribute("role") === "log" ? "transcript scroller" : t.parentElement && t.parentElement.getAttribute && t.parentElement.getAttribute("role") === "log" ? "transcript content" : (t.tagName + "." + String(t.className).split(" ")[0]).slice(0, 40);
  const Native = window.ResizeObserver;
  window.ResizeObserver = class extends Native {
    constructor(cb) {
      const line = (new Error().stack || "").split("\\n").slice(2).find((l) => /\\/src\\/|\\.vite\\/deps\\//.test(l)) || "?";
      const site = line.replace(/^.*?\\/(src\\/|\\.vite\\/deps\\/)/, "").replace(/\\?[^:]*/, "").replace(/\\)$/, "");
      let id = spy.sites.indexOf(site);
      if (id < 0) id = spy.sites.push(site) - 1;
      super((entries, obs) => {
        spy.calls.push([spy.frame, id, [...new Set(entries.map((e) => label(e.target)))].join("|")]);
        return cb(entries, obs);
      });
    }
  };
  window.addEventListener("error", (e) => { if (/ResizeObserver loop/.test(e.message || "")) spy.errors.push(spy.frame); });
})();`;

/** In the page after the run: frames since `from`, the resize observer loops, and who was told what in such a frame and the next. */
const roSummary = `(from) => {
  const spy = window.__roSpy;
  const at = (f) => spy.calls.filter((c) => c[0] === f).map((c) => spy.sites[c[1]] + ": " + c[2]);
  const errors = spy.errors.filter((f) => f > from);
  return { frames: spy.frame - from, roLoopFrames: errors.length, loops: errors.slice(0, 3).map((f) => ({ frame: f - from, inIt: at(f), next: at(f + 1) })) };
}`;

/**
 * Layouts and style recalculations on the renderer's main thread in a trace, per frame (`frames`),
 * and how many of them JavaScript forced (inside a script's run: a read after a write) rather than
 * the frame's own rendering doing them, by the script whose run forced them (the file of the
 * callback the browser called: a resize observer's, an animation frame's, React's scheduler; "lab"
 * for the probe's own reads).
 */
function layoutWork(events: Json[], frames: number): Json {
  const main = new Set(events.filter((e) => e.ph === "M" && e.name === "thread_name" && e.args?.name === "CrRendererMain").map((e) => `${e.pid}:${e.tid}`));
  const spans: { name: string; ts: number; end: number; from: string }[] = [];
  const open = new Map<string, Json[]>();
  const from = (e: Json) => String(e.args?.data?.url ?? "").replace(/\?.*$/, "").split("/").pop() || "lab";
  for (const e of events.filter((x) => main.has(`${x.pid}:${x.tid}`)).sort((a, b) => a.ts - b.ts)) {
    if (e.ph === "X") spans.push({ name: e.name, ts: e.ts, end: e.ts + (e.dur ?? 0), from: from(e) });
    else if (e.ph === "B") (open.get(e.name) ?? (open.set(e.name, []).get(e.name) as Json[])).push(e);
    else if (e.ph === "E") {
      const b = open.get(e.name)?.pop();
      if (b) spans.push({ name: e.name, ts: b.ts, end: e.ts, from: from(b) });
    }
  }
  const js = spans.filter((s) => /^(FunctionCall|EvaluateScript|FireAnimationFrame|TimerFire|EventDispatch|RunMicrotasks|v8\.callFunction|v8\.run)$/.test(s.name)).sort((a, b) => a.ts - b.ts);
  const starts = js.map((s) => s.ts);
  // The innermost script run around `s` (one that began before it, the nearest first, and ends after it), if any.
  const script = (s: { ts: number; end: number }) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((starts[mid] ?? Number.POSITIVE_INFINITY) <= s.ts) lo = mid + 1;
      else hi = mid - 1;
    }
    // The callback's own run (a function the browser called) names it; else the event or task around it.
    let around: string | null = null;
    for (let i = hi; i >= 0 && i > hi - 400; i--) {
      const run = js[i];
      if (!run || run.end < s.end) continue;
      if (run.name === "FunctionCall") return run.from;
      around ??= run.from;
    }
    return around;
  };
  const per = (n: number) => +(n / Math.max(1, frames)).toFixed(3);
  const forced = (list: { ts: number; end: number }[]) => {
    const by: Record<string, number> = {};
    for (const s of list) {
      const who = script(s);
      if (who !== null) by[who] = (by[who] ?? 0) + 1;
    }
    return Object.fromEntries(Object.entries(by).map(([k, n]) => [k, per(n)]));
  };
  const layouts = spans.filter((s) => s.name === "Layout");
  const styles = spans.filter((s) => s.name === "UpdateLayoutTree");
  return {
    layoutsPerFrame: per(layouts.length),
    forcedLayoutsPerFrame: forced(layouts),
    styleRecalcsPerFrame: per(styles.length),
    forcedStyleRecalcsPerFrame: forced(styles),
    layoutMsPerFrame: per(layouts.reduce((t, s) => t + s.end - s.ts, 0) / 1000),
  };
}

// ---------------------------------------------------------------- checks

/**
 * The limit, and why: half the scroll step this browser keeps (measured in the page: what a
 * fractional position written reads back as), as the list goes to the nearest kept position and a
 * fraction of a row's change is left over, plus one layout unit.
 */
function limitWhy(q: Json): string {
  const read = (q.read as [number, number][]).map(([v, r]) => `${v} reads back ${r}`).join(", ");
  return `limit ${q.limit} px: this engine ${q.how === "keeps any" ? "keeps any scroll position" : `keeps scroll positions ${q.step} px apart and ${q.how} (${read}), the list goes to the nearest one, so up to half a step of a row's change is left over`}, plus a layout unit of ${q.unit} px`;
}

function verdict(r: Json): { ok: boolean; why: string } {
  if (r.error) return { ok: false, why: r.error };
  // The run measured the motion level it was asked for.
  const level = r.motion?.level;
  if (reduced ? level !== "reduced" || (reducedOs && !r.motion.prefersReduced) : level === "reduced")
    return { ok: false, why: `the app ran at motion level ${level}${r.motion?.prefersReduced ? " (the page prefers reduced motion)" : ""}, not the one asked for (${reduced ? `reduced: ${reduced}` : "its default"})` };
  if (r.mode === "quantum") return { ok: true, why: `${JSON.stringify(r.quantum)}; ${limitWhy(r.quantum)}` };
  if (r.mode === "open")
    return {
      ok: r.ok,
      why: `room in view below the last rows (want ≤ 1 px at the end, never held 1 s, following; by the address at the content's end): ${(r.visits as Json[])
        .map((v) => `${v.layout ?? "desktop"} ${v.how} ${v.route.split("/").pop()} ${v.error ?? `${v.blank} px, ${v.fromEnd} px from the end, held ${v.heldMs} ms, ${v.roomyFrames} of ${v.frames} frames with room (max ${v.maxBlank} px)${v.following ? "" : ", not following"}`}`)
        .join("; ")}`,
    };
  if (!r.kept) return { ok: false, why: "the list did not stay in the mode it was put in" };
  if (r.mode === "output")
    return {
      ok: r.ended >= 2 && r.maxBlank <= r.most && r.heldMs < 1000,
      why: `${r.ended} calls ended with their output cut (2 wanted); room in view below the last rows at most ${r.maxBlank} px (limit ${r.most} px, a quarter of the view), 40 px or more for ${r.heldMs} ms at a stretch (limit 1000)`,
    };
  if (r.mode === "follow")
    return {
      ok: r.downMoves === 0 && r.stalls === 0,
      why:
        `${r.downMoves} frames moved rows down by more than the limit (max ${r.maxDown} px), ${r.cameBack} came back (${limitWhy(r.quantum)}); ` +
        `it stopped following ${r.stalls} times (held still above the content's end for ${r.stallFrames} frames or more: ${r.longestStall} frames, ${r.stalledBehind} px at most${r.stalled?.length ? `, from ${JSON.stringify(r.stalled.slice(0, 3))} ms/px` : ""})`,
    };
  if (r.mode === "older" && r.pages < 2) return { ok: false, why: `${r.pages} older pages came in (2 wanted)` };
  return {
    ok: r.maxAbsDev <= r.limit && r.missing === 0 && r.flips === 0,
    why:
      `the anchor (${r.anchor?.tag} in row ${r.anchor?.row}) moved up to ${r.maxAbsDev} px in ${r.excursions} excursions past the limit${r.missing ? `, unmounted in ${r.missing} samples` : ""}` +
      ` (${limitWhy(r.quantum)}); a fraction left over in ${r.carried} of ${r.frames} painted frames, ${r.flips} moves there and back`,
  };
}

const base = await serve();
const results: Json[] = [];
let failures = 0;
for (const engine of engines) {
  for (const mode of modes) {
    const run = (phone: boolean): Promise<Json> => (engine === "webkit" ? webkit(base, mode) : chromium(base, mode, phone)).catch((e: Error) => ({ engine, mode, error: e.message }));
    let r = await run(false);
    if (mode === "open" && engine === "chromium" && !r.error) {
      const p = await run(true);
      const tag = (x: Json, layout: string) => ((x.visits ?? []) as Json[]).map((v) => ({ layout, ...v }));
      r = { ...r, ok: r.ok && p.ok && !p.error, error: p.error, visits: [...tag(r, "desktop"), ...tag(p, "phone")] };
    }
    results.push(r);
    const v = verdict(r);
    if (!v.ok) failures++;
    console.log(
      `${v.ok ? "PASS" : "FAIL"} ${engine} ${mode} ${seconds}s${churn ? ` churn ${churn}ms` : ""}${reduced ? ` reduced motion (${reduced})` : ""} — ${v.why}; motion ${r.motion?.level ?? "?"}${r.motion?.prefersReduced ? " (prefers reduced)" : ""}; ${r.frames ?? 0} painted frames, ${r.scrollEvents ?? 0} scroll events${r.pages ? `, ${r.pages} pages` : ""}, ${r.roLoops ?? 0} resize observer loops${r.layouts ? `; layout work ${JSON.stringify(r.layouts)}` : ""}${r.afterFrame ? `; sampled in a task after each frame: ${JSON.stringify(r.afterFrame)}` : ""}${r.events?.length ? `; first: ${JSON.stringify(r.events.slice(0, 3))}` : ""}`,
    );
  }
}
if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
for (const c of children) c.kill();
process.exit(failures ? 1 : 0);
