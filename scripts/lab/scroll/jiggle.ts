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
 *               nothing overshoots and comes back;
 *   below-card  scrolled up, the live task card just above the view: the row at the top of the view
 *               stays where it is (±0.5 px);
 *   in-card     scrolled up into the live task card: the same;
 *   history     scrolled up into older rows: the same;
 *   older       scrolled up to the first loaded rows: the reader scrolls into the band where older
 *               rows page in, on a little, and back up through the page that came in (a wheel's
 *               worth a frame) into the band again, while live rows come in at the bottom; two pages
 *               must come in, and the row at the view's top holds still between the reader's steps
 *               (after each, the row at the top then).
 * One PASS/FAIL line per engine and mode, exit status 1 on any FAIL.
 * `--churn ms`: besides, every `ms` a row above the view, across its top edge, on screen (follow) or
 * below it changes size by a fractional amount (a spacer in or out): the scroll logic alone must
 * hold the view, whatever the rows do.
 *
 * Usage: bun scripts/lab/scroll/jiggle.ts [--engines chromium,webkit] [--modes follow,below-card,in-card,older]
 *          [--seconds 60] [--busy 24] [--churn 0] [--width 1400] [--height 900] [--url http://127.0.0.1:1461/]
 *          [--out results.json] [--trace] [--dpr 1]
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
const modes = arg("modes", "follow,below-card,in-card,older").split(",");
const seconds = Number(arg("seconds", "60"));
const busy = Number(arg("busy", "24"));
const churn = Number(arg("churn", "0"));
const trace = process.argv.includes("--trace");
/** The busy session; `older` pages older rows in, so the session needs more of them than its first page holds. */
const sessionUrl = (base: string, mode: string) => `${base}?demo&busy=${busy}${mode === "older" ? "&long=400" : ""}#/agent/forge/pool`;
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

async function chromium(base: string, mode: string): Promise<Json> {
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
    await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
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
    const result = (await evaluate(`window.__scrollLab.run(${runOpts(mode)})`)) as Json;
    cdp.close();
    return { engine: "chromium", userAgent: ua, ...result };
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
  const p = spawn(["python3", path.join(here, "webkit.py"), sessionUrl(base, mode), String(width), String(height), path.join(here, "probe.js"), runOpts(mode)], {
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
  if (r.mode === "quantum") return { ok: true, why: `${JSON.stringify(r.quantum)}; ${limitWhy(r.quantum)}` };
  if (!r.kept) return { ok: false, why: "the list did not stay in the mode it was put in" };
  if (r.mode === "follow") return { ok: r.downMoves === 0, why: `${r.downMoves} frames moved rows down by more than the limit (max ${r.maxDown} px), ${r.cameBack} came back (${limitWhy(r.quantum)})` };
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
    const r = await (engine === "webkit" ? webkit(base, mode) : chromium(base, mode)).catch((e: Error) => ({ engine, mode, error: e.message }));
    results.push(r);
    const v = verdict(r);
    if (!v.ok) failures++;
    console.log(
      `${v.ok ? "PASS" : "FAIL"} ${engine} ${mode} ${seconds}s${churn ? ` churn ${churn}ms` : ""} — ${v.why}; ${r.frames ?? 0} painted frames, ${r.scrollEvents ?? 0} scroll events${r.pages ? `, ${r.pages} pages` : ""}${r.afterFrame ? `; sampled in a task after each frame: ${JSON.stringify(r.afterFrame)}` : ""}${r.events?.length ? `; first: ${JSON.stringify(r.events.slice(0, 3))}` : ""}`,
    );
  }
}
if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
for (const c of children) c.kill();
process.exit(failures ? 1 : 0);
