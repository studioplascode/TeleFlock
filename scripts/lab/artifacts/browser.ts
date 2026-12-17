/**
 * Browsers for the artifacts lab's form walk (drive.ts), each started inside the lab
 * (scripts/lab/run) with its profile, logs and screenshots in the lab's directory:
 * - **Chromium** (Chrome for Testing) over the DevTools protocol: headless, 1440×900 (or a phone,
 *   `phone`: 390×844, Android's user agent, touch input: taps and holds instead of clicks), site
 *   isolation off, so the presented page's frames live in the app's process and
 *   `DOM.getDocument({pierce})` reaches into them. It writes a NetLog of all it does on the network,
 *   and resolves `forms.example.com` to the sink's TCP port and every other name to nothing
 *   (`--host-resolver-rules`): nothing leaves the machine, and a connection to that host would be
 *   logged by the sink.
 * - **WebKitGTK** (webkit.py: python3-gi WebKit2 4.1 on an Xvfb screen), the engine of TeleFlock on
 *   Linux. Clicks and keys are X events from xdotool; the presented page's controls are found from
 *   the page's own report (mock.ts's FORM_PAGE posts where they are to the app's window).
 * Both give drive.ts the same actions ({@link Engine}).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

type Json = Record<string, any>;

export interface Point {
	x: number;
	y: number;
}

/** What the lab knows about a browser: where it runs and where it writes. */
export interface Lab {
	/** The lab's name, for scripts/lab/run. */
	lab: string;
	/** scripts/lab/run. */
	run: string;
	/** The lab's directory (/tmp/tf-lab-<lab>). */
	root: string;
	/** Where screenshots go. */
	shots: string;
}

export interface Engine {
	readonly name: string;
	/** What the browser says it is. */
	readonly version: string;
	/** Exceptions the app's document threw (Chromium only). */
	readonly errors: string[];
	/** Input is touch (a phone): `click` taps. */
	readonly touch: boolean;
	/** Evaluates `expr` in the app's document (a promise is awaited): its JSON value. */
	top<T>(expr: string): Promise<T>;
	/** A real click at a point of the app's viewport (a tap on a phone). */
	click(p: Point): Promise<void>;
	/** A press held `ms` at a point (a touch on a phone, else the mouse button). */
	hold(p: Point, ms: number): Promise<void>;
	/** The presented page's `[data-lab="<key>"]` as a point of the app's viewport, undefined while the page doesn't show it. */
	inPage(key: string): Promise<Point | undefined>;
	/** A mark inside the page on its form (a `data-tf-sent` the app would have put there: it never does); null when it has none, undefined while the page isn't there. */
	mark(form: string): Promise<string | null | undefined>;
	/** What the page's notes field holds. */
	notes(): Promise<string | undefined>;
	/** Types at the focus, key by key (a newline is Enter). */
	type(text: string): Promise<void>;
	/** Presses a key chord, as `ctrl+End`. */
	key(chord: string): Promise<void>;
	/** The viewport as `<shots>/<name>.png`; its path. */
	shot(name: string): Promise<string>;
	close(): Promise<void>;
}

/**
 * Installed in the app's document once it has loaded: records each form message a presented page's
 * prelude posts (`{tfArtifact: 1, form}`) with what the app's gate reads from the same event (the
 * user's activation, the focus in that page's frame), and the lab page's own report (`{lab}`:
 * where its controls are, its forms' marks) with its frame's place in the app's viewport.
 */
export const RECORDER = `(() => {
  if (window.__lab) return true;
  const lab = (window.__lab = { submits: [], page: null });
  addEventListener("message", (e) => {
    const d = e.data;
    if (!d || typeof d !== "object") return;
    const frame = [...document.querySelectorAll("iframe")].find((f) => { try { return f.contentWindow && f.contentWindow.frames[0] === e.source; } catch { return false; } });
    if (d.tfArtifact === 1 && d.form && typeof d.form === "object") {
      lab.submits.push({ form: String(d.form.name), at: Date.now(), active: navigator.userActivation ? navigator.userActivation.isActive : null, focused: document.hasFocus() && !!frame && document.activeElement === frame });
    }
    if (d.lab && frame) {
      const r = frame.getBoundingClientRect();
      lab.page = Object.assign({}, d.lab, { frame: { x: r.x, y: r.y, w: r.width, h: r.height }, t: Date.now() });
    }
  }, true);
  return true;
})()`;

async function exists(path: string, secs: number): Promise<boolean> {
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(100)) if (existsSync(path)) return true;
	return existsSync(path);
}

/** Waits for a process to exit, at most `secs`; true when it did. */
async function exited(p: Subprocess, secs: number): Promise<boolean> {
	return Promise.race([p.exited.then(() => true), Bun.sleep(secs * 1000).then(() => false)]);
}

// ─── Chromium ───────────────────────────────────────────────────────────────────────────────────

/** `CHROME`, else the newest Chrome for Testing Playwright installed. */
export function chromeBinary(): string {
	if (process.env.CHROME) return process.env.CHROME;
	const cache = join(homedir(), ".cache/ms-playwright");
	const dirs = existsSync(cache) ? readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)) : [];
	dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
	for (const d of dirs) {
		const bin = join(cache, d, "chrome-linux64/chrome");
		if (existsSync(bin)) return bin;
	}
	throw new Error("no Chromium: set CHROME or install Chrome for Testing (bunx playwright install chromium)");
}

/** A DevTools protocol connection (flat sessions). */
class Cdp {
	private seq = 0;
	private readonly pending = new Map<number, PromiseWithResolvers<Json>>();
	private readonly listeners: Array<(m: Json) => void> = [];

	private constructor(private readonly sock: WebSocket) {
		sock.onmessage = m => {
			const msg = JSON.parse(String(m.data));
			if (typeof msg.id !== "number") {
				for (const l of this.listeners) l(msg);
				return;
			}
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			if (msg.error) p?.reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else p?.resolve(msg.result ?? {});
		};
		sock.onclose = () => {
			for (const p of this.pending.values()) p.reject(new Error("Chromium closed its DevTools connection"));
			this.pending.clear();
		};
	}

	static async connect(url: string): Promise<Cdp> {
		const sock = new WebSocket(url);
		const open = Promise.withResolvers<void>();
		sock.onopen = () => open.resolve();
		sock.onerror = () => open.reject(new Error(`cannot open ${url}`));
		await open.promise;
		return new Cdp(sock);
	}

	async send(method: string, params: Json = {}, sessionId?: string, timeoutMs = 30_000): Promise<Json> {
		const id = ++this.seq;
		const answer = Promise.withResolvers<Json>();
		this.pending.set(id, answer);
		const timer = setTimeout(() => {
			if (this.pending.delete(id)) answer.reject(new Error(`${method}: no answer within ${timeoutMs / 1000}s`));
		}, timeoutMs);
		this.sock.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
		try {
			return await answer.promise;
		} finally {
			clearTimeout(timer);
		}
	}

	on(listener: (m: Json) => void) {
		this.listeners.push(listener);
	}

	close() {
		this.sock.close();
	}
}

/** Windows virtual key codes of the keys {@link Chromium.key} presses. */
const KEYS: Record<string, number> = { End: 35, Home: 36, Enter: 13, Tab: 9, Escape: 27, Backspace: 8 };

export interface ChromiumOptions extends Lab {
	/** The Chrome for Testing binary. */
	chrome: string;
	/** A name for this browser's files: `<root>/<tag>-profile`, `<root>/logs/<tag>-netlog.json`, `<root>/logs/<tag>.log`. */
	tag: string;
	/** `--host-resolver-rules`. */
	resolverRules: string;
	/** A phone: 390×844 at 2×, Android's user agent, touch input. */
	phone?: boolean;
}

/** What Chromium on an Android phone says it is (the app's `isAndroid`; outside the Android app, scripts still run). */
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";

export class Chromium implements Engine {
	readonly name: string;
	readonly errors: string[] = [];
	private shots = 0;

	private constructor(
		private readonly proc: Subprocess,
		private readonly cdp: Cdp,
		private readonly session: string,
		readonly version: string,
		readonly netlog: string,
		private readonly dir: string,
		private readonly tag: string,
		readonly touch: boolean,
	) {
		this.name = touch ? "Chromium (phone)" : "Chromium";
		cdp.on(m => {
			if (m.sessionId === session && m.method === "Runtime.exceptionThrown") {
				const d = m.params.exceptionDetails;
				this.errors.push(String(d.exception?.description ?? d.text).slice(0, 300));
			}
		});
	}

	static async launch(o: ChromiumOptions): Promise<Chromium> {
		const profile = join(o.root, `${o.tag}-profile`);
		const netlog = join(o.root, "logs", `${o.tag}-netlog.json`);
		rmSync(profile, { recursive: true, force: true });
		mkdirSync(profile, { recursive: true });
		rmSync(netlog, { force: true });
		const flags = [
			"--headless=new",
			"--no-sandbox",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"--hide-scrollbars",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-sync",
			"--disable-site-isolation-trials",
			"--disable-features=IsolateOrigins,site-per-process,Translate,MediaRouter,OptimizationHints",
			`--host-resolver-rules=${o.resolverRules}`,
			`--log-net-log=${netlog}`,
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--window-size=1440,900",
			"about:blank",
		];
		const proc = Bun.spawn([o.run, o.lab, "--", o.chrome, ...flags], { stdout: "ignore", stderr: Bun.file(join(o.root, "logs", `${o.tag}.log`)), stdin: "ignore" });
		const portFile = join(profile, "DevToolsActivePort");
		if (!(await exists(portFile, 30))) {
			proc.kill();
			throw new Error(`Chromium wrote no ${portFile} within 30 s (log: ${join(o.root, "logs", `${o.tag}.log`)})`);
		}
		const [port, path] = readFileSync(portFile, "utf8").split("\n");
		const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
		const { product } = await cdp.send("Browser.getVersion");
		const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
		for (const domain of ["Page", "DOM", "Runtime", "Accessibility"]) await cdp.send(`${domain}.enable`, {}, sessionId);
		if (o.phone) {
			await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
			await cdp.send("Emulation.setUserAgentOverride", { userAgent: ANDROID_UA }, sessionId);
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
		} else await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
		mkdirSync(o.shots, { recursive: true });
		return new Chromium(proc, cdp, sessionId, String(product), netlog, o.shots, o.tag, o.phone === true);
	}

	private s(method: string, params: Json = {}, timeoutMs?: number): Promise<Json> {
		return this.cdp.send(method, params, this.session, timeoutMs);
	}

	/** Navigates the tab and waits for its document to load; `record`: then installs {@link RECORDER}. */
	async open(url: string, record = true): Promise<void> {
		await this.s("Page.navigate", { url });
		for (let i = 0; i < 120 && (await this.top<string>("document.readyState").catch(() => "")) !== "complete"; i++) await Bun.sleep(250);
		if (record) await this.top(RECORDER);
	}

	async top<T>(expr: string): Promise<T> {
		const r = await this.s("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
		if (r.exceptionDetails) throw new Error(`in the app's document: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
		return r.result?.value as T;
	}

	async click(p: Point): Promise<void> {
		if (this.touch) return this.hold(p, 60);
		await this.s("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
		await this.s("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
		await this.s("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
	}

	async hold(p: Point, ms: number): Promise<void> {
		if (this.touch) {
			await this.s("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
			await Bun.sleep(ms);
			await this.s("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			return;
		}
		await this.s("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
		await this.s("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
		await Bun.sleep(ms);
		await this.s("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
	}

	/** The first element matching `selector` in a frame's document, deepest frames first (the presented page is the wrapper's frame). */
	private async pageNode(selector: string): Promise<number | undefined> {
		const { root } = await this.s("DOM.getDocument", { depth: -1, pierce: true });
		const docs: number[] = [];
		const walk = (n: Json) => {
			for (const c of n.children ?? []) walk(c);
			if (n.contentDocument) {
				docs.push(n.contentDocument.nodeId);
				walk(n.contentDocument);
			}
		};
		walk(root);
		for (const doc of docs.reverse()) {
			const { nodeId } = await this.s("DOM.querySelector", { nodeId: doc, selector });
			if (nodeId) return nodeId;
		}
		return undefined;
	}

	async inPage(key: string): Promise<Point | undefined> {
		const nodeId = await this.pageNode(`[data-lab="${key}"]`);
		if (!nodeId) return undefined;
		await this.s("DOM.scrollIntoViewIfNeeded", { nodeId });
		await Bun.sleep(120);
		const q: number[] | undefined = (await this.s("DOM.getBoxModel", { nodeId }).catch(() => ({})))?.model?.border;
		return q ? { x: (q[0]! + q[4]!) / 2, y: (q[1]! + q[5]!) / 2 } : undefined;
	}

	/** An attribute of the page's element; null when it hasn't one, undefined when there is no such element. */
	async pageAttr(selector: string, name: string): Promise<string | null | undefined> {
		const nodeId = await this.pageNode(selector);
		if (!nodeId) return undefined;
		const { attributes } = await this.s("DOM.getAttributes", { nodeId });
		const i = (attributes as string[]).findIndex((a, k) => k % 2 === 0 && a === name);
		return i >= 0 ? (attributes[i + 1] as string) : null;
	}

	mark(form: string): Promise<string | null | undefined> {
		return this.pageAttr(`form[name="${form}"]`, "data-tf-sent");
	}

	/** How often the page's own script submitted form `auto` (its `#auto-status[data-calls]`). */
	async autoCalls(): Promise<number> {
		return Number((await this.pageAttr("#auto-status", "data-calls")) ?? 0);
	}

	async notes(): Promise<string | undefined> {
		const nodeId = await this.pageNode('textarea[name="notes"]');
		if (!nodeId) return undefined;
		const { object } = await this.s("DOM.resolveNode", { nodeId });
		const r = await this.s("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { return this.value; }", returnByValue: true });
		return r.result?.value;
	}

	async type(text: string): Promise<void> {
		for (const ch of text) {
			if (ch === "\n") {
				await this.s("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
				await this.s("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
				continue;
			}
			await this.s("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
			await this.s("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
		}
	}

	async key(chord: string): Promise<void> {
		const parts = chord.split("+");
		const key = parts.pop()!;
		const code = KEYS[key];
		if (code === undefined) throw new Error(`Chromium.key: no key ${key}`);
		const modifiers = (parts.includes("alt") ? 1 : 0) | (parts.includes("ctrl") ? 2 : 0) | (parts.includes("shift") ? 8 : 0);
		await this.s("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: code, modifiers });
		await this.s("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code, modifiers });
	}

	async shot(name: string): Promise<string> {
		const { data } = await this.s("Page.captureScreenshot", { format: "png" });
		const file = join(this.dir, `${this.tag}-${String(++this.shots).padStart(2, "0")}-${name}.png`);
		writeFileSync(file, Buffer.from(data, "base64"));
		return file;
	}

	/** Closes the browser (its NetLog is complete once it has exited). */
	async close(): Promise<void> {
		await this.cdp.send("Browser.close", {}, undefined, 10_000).catch(() => undefined);
		this.cdp.close();
		if (!(await exited(this.proc, 15))) {
			this.proc.kill();
			await exited(this.proc, 5);
		}
	}
}

// ─── WebKitGTK ──────────────────────────────────────────────────────────────────────────────────

/** Mesa's GL for Xvfb and WebKit (as scripts/lab/scroll does): a host whose default EGL is NVIDIA's crashes Xvfb's GLX. */
const MESA = ["__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json", "__GLX_VENDOR_LIBRARY_NAME=mesa"];
const WIDTH = 1440;
const HEIGHT = 900;

export interface WebKitOptions extends Lab {
	/** webkit.py. */
	script: string;
	/** The page to load. */
	url: string;
}

export class WebKit implements Engine {
	readonly name = "WebKitGTK";
	readonly touch = false;
	readonly errors: string[] = [];
	private seq = 0;
	private shots = 0;
	private readonly pending = new Map<number, PromiseWithResolvers<unknown>>();

	private constructor(
		private readonly o: WebKitOptions,
		private readonly xvfb: Subprocess,
		private readonly view: Subprocess<"pipe", "pipe", "inherit" | "pipe" | "ignore">,
		private readonly display: string,
		private window: string,
		public version: string,
	) {}

	/** Runs a command on the lab's X screen, inside the lab; its stdout. */
	private static async x(o: Lab, display: string, cmd: string[]): Promise<string> {
		const p = Bun.spawn([o.run, o.lab, "--", "env", `DISPLAY=${display}`, ...cmd], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}: ${err.trim().slice(0, 300)}`);
		return out;
	}

	static async launch(o: WebKitOptions): Promise<WebKit> {
		// Xvfb picks a free display and writes its number once it accepts clients (-displayfd).
		const xvfb = Bun.spawn([o.run, o.lab, "--", "env", ...MESA, "Xvfb", "-displayfd", "1", "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp", "+extension", "GLX"], {
			stdout: "pipe",
			stderr: Bun.file(join(o.root, "logs", "webkit-xvfb.log")),
			stdin: "ignore",
		});
		const firstLine = async () => {
			let text = "";
			const decoder = new TextDecoder();
			for await (const chunk of xvfb.stdout) {
				text += decoder.decode(chunk, { stream: true });
				if (text.includes("\n")) break;
			}
			return text.trim();
		};
		const number = await Promise.race([firstLine(), Bun.sleep(15_000).then(() => "")]);
		if (!/^\d+$/.test(number)) {
			xvfb.kill();
			throw new Error(`Xvfb did not come up (log: ${join(o.root, "logs", "webkit-xvfb.log")})`);
		}
		const display = `:${number}`;
		// Without compositing: on Xvfb, WebKitGTK's accelerated compositing leaves the window as it was
		// until the next input event, so screenshots would show old frames (the page behaves the same).
		const env = [`DISPLAY=${display}`, "GDK_BACKEND=x11", "GDK_SCALE=1", "NO_AT_BRIDGE=1", "WEBKIT_DISABLE_COMPOSITING_MODE=1", ...MESA];
		const view = Bun.spawn([o.run, o.lab, "--", "env", ...env, "python3", o.script, o.url, String(WIDTH), String(HEIGHT)], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: Bun.file(join(o.root, "logs", "webkit-view.log")),
		});
		const wk = new WebKit(o, xvfb, view, display, "", "");
		const ready = Promise.withResolvers<Json>();
		wk.read(ready);
		const first = await Promise.race([ready.promise, Bun.sleep(60_000).then(() => undefined)]);
		if (!first) {
			await wk.close();
			throw new Error(`webkit.py never loaded the page (log: ${join(o.root, "logs", "webkit-view.log")})`);
		}
		wk.version = String(first.userAgent ?? "");
		wk.window = (await WebKit.x(o, display, ["xdotool", "search", "--sync", "--name", "^tf-lab-webkit$"])).trim().split("\n")[0] ?? "";
		await WebKit.x(o, display, ["xdotool", "windowfocus", "--sync", wk.window]);
		mkdirSync(o.shots, { recursive: true });
		await wk.top(RECORDER);
		return wk;
	}

	/** Reads webkit.py's JSON lines: the first (`ready`) resolves `ready`, the rest answer commands. */
	private async read(ready: PromiseWithResolvers<Json>) {
		const decoder = new TextDecoder();
		let buf = "";
		for await (const chunk of this.view.stdout) {
			buf += decoder.decode(chunk, { stream: true });
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const msg = JSON.parse(line) as Json;
				if (msg.ready) {
					ready.resolve(msg);
					continue;
				}
				const p = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				if (msg.error !== undefined) p?.reject(new Error(`in WebKitGTK: ${msg.error}`));
				else p?.resolve(msg.value);
			}
		}
		for (const p of this.pending.values()) p.reject(new Error("webkit.py exited"));
		this.pending.clear();
	}

	private command(cmd: Json, timeoutMs = 30_000): Promise<unknown> {
		const id = ++this.seq;
		const answer = Promise.withResolvers<unknown>();
		this.pending.set(id, answer);
		const timer = setTimeout(() => {
			if (this.pending.delete(id)) answer.reject(new Error(`webkit.py: no answer within ${timeoutMs / 1000}s`));
		}, timeoutMs);
		this.view.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`);
		this.view.stdin.flush();
		return answer.promise.finally(() => clearTimeout(timer));
	}

	async top<T>(expr: string): Promise<T> {
		return (await this.command({ js: `return (${expr});` })) as T;
	}

	async click(p: Point): Promise<void> {
		await WebKit.x(this.o, this.display, ["xdotool", "mousemove", "--sync", "--window", this.window, String(Math.round(p.x)), String(Math.round(p.y)), "click", "1"]);
	}

	async hold(p: Point, ms: number): Promise<void> {
		const at = [String(Math.round(p.x)), String(Math.round(p.y))];
		await WebKit.x(this.o, this.display, ["xdotool", "mousemove", "--sync", "--window", this.window, ...at, "mousedown", "1", "sleep", String(ms / 1000), "mouseup", "1"]);
	}

	/** The page's newest report (posted every 300 ms) with its frame's place. */
	private page(): Promise<Json | null> {
		return this.top<Json | null>("window.__lab && window.__lab.page && Date.now() - window.__lab.page.t < 2000 ? window.__lab.page : null");
	}

	async inPage(key: string): Promise<Point | undefined> {
		const p = await this.page();
		const at: [number, number] | undefined = p?.at?.[key];
		if (!p || !at || at[1] < 0 || at[1] > p.frame.h) return undefined;
		return { x: p.frame.x + at[0], y: p.frame.y + at[1] };
	}

	async mark(form: string): Promise<string | null | undefined> {
		const p = await this.page();
		return p ? (p.sent?.[form] ?? null) : undefined;
	}

	async notes(): Promise<string | undefined> {
		return (await this.page())?.notes;
	}

	async type(text: string): Promise<void> {
		await WebKit.x(this.o, this.display, ["xdotool", "type", "--delay", "60", "--", text]);
	}

	async key(chord: string): Promise<void> {
		await WebKit.x(this.o, this.display, ["xdotool", "key", chord]);
	}

	async shot(name: string): Promise<string> {
		const file = join(this.o.shots, `webkit-${String(++this.shots).padStart(2, "0")}-${name}.png`);
		await WebKit.x(this.o, this.display, ["import", "-window", "root", `png:${file}`]);
		return file;
	}

	async close(): Promise<void> {
		await this.command({ quit: true }, 5_000).catch(() => undefined);
		if (!(await exited(this.view, 10))) this.view.kill();
		this.xvfb.kill();
		await exited(this.xvfb, 5);
	}
}
