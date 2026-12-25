/**
 * Stall lab: headless Chromium over the DevTools protocol, and the probe that times one action from the input event
 * the page got to the first frame that shows its effect.
 */
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type Json = Record<string, any>;

function chromeBinary(): string {
	if (process.env.CHROME) return process.env.CHROME;
	const cache = path.join(os.homedir(), ".cache/ms-playwright");
	const dirs = existsSync(cache) ? readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)) : [];
	dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
	for (const d of dirs) {
		const bin = path.join(cache, d, "chrome-linux64/chrome");
		if (existsSync(bin)) return bin;
	}
	throw new Error("no Chromium: set CHROME or install Chrome for Testing (bunx playwright install chromium)");
}

/**
 * In the page: `__stall.arm(test)` waits for the next real input event, then looks at `test()` once per frame.
 * `__stall.result()` is `{ms}` once it held (from the event's own timestamp to the frame after the one that showed
 * it), `{ms: null}` while it does not. Long tasks and slow input events are kept in `__stall.busy()`.
 */
const PROBE = `(() => {
	// A fresh profile would open "What's new" over the page.
	try { localStorage.setItem("tf.whatsNew", JSON.stringify({ state: { seen: "999.0.0", failedStarts: 0 }, version: 0 })); } catch {}
	const s = (window.__stall = { t0: 0, ms: null, test: null, tasks: [], events: [] });
	const start = (e) => { if (s.test && !s.t0 && e.isTrusted) { s.t0 = e.timeStamp; requestAnimationFrame(look); } };
	for (const t of ["pointerdown", "keydown", "beforeinput"]) window.addEventListener(t, start, true);
	const look = () => {
		if (!s.test) return;
		let ok = false;
		try { ok = !!s.test(); } catch {}
		if (ok) { requestAnimationFrame(() => { s.ms = performance.now() - s.t0; s.test = null; }); return; }
		requestAnimationFrame(look);
	};
	s.arm = (test) => { s.t0 = 0; s.ms = null; s.test = test; };
	s.result = () => ({ ms: s.ms, started: s.t0 > 0, waited: s.t0 ? performance.now() - s.t0 : 0 });
	s.busy = () => { const r = { tasks: s.tasks, events: s.events }; s.tasks = []; s.events = []; return r; };
	try { new PerformanceObserver((l) => { for (const e of l.getEntries()) s.tasks.push(Math.round(e.duration)); }).observe({ type: "longtask" }); } catch {}
	try { new PerformanceObserver((l) => { for (const e of l.getEntries()) s.events.push([e.name, Math.round(e.duration)]); }).observe({ type: "event", durationThreshold: 40 }); } catch {}
})();`;

/** How far the style passes of a recording went (`Page.updates`). */
export interface Restyles {
	/** The page's elements. */
	elements: number;
	passes: number;
	/** Elements the widest pass went through; one that is styled twice in a pass counts twice. */
	widest: number;
	/** A pass through more than half of the page, or no pass at all, in words. */
	wrong: string | null;
}

export class Page {
	private id = 0;
	private waiting = new Map<number, PromiseWithResolvers<Json>>();
	private session = "";
	readonly errors: string[] = [];
	/** What to do with a DevTools event, by its name. */
	readonly on = new Map<string, (params: Json) => void>();
	private constructor(private ws: WebSocket) {
		ws.onmessage = ev => {
			const msg = JSON.parse(String(ev.data)) as Json;
			const p = msg.id != null ? this.waiting.get(msg.id) : undefined;
			if (p) {
				this.waiting.delete(msg.id);
				if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
				else p.resolve(msg.result as Json);
			} else if (msg.method === "Runtime.exceptionThrown") this.errors.push(String(msg.params?.exceptionDetails?.exception?.description ?? "").split("\n")[0]!);
			else this.on.get(msg.method)?.(msg.params as Json);
		};
	}
	static async open(browserWs: string): Promise<Page> {
		const ws = new WebSocket(browserWs);
		const opened = Promise.withResolvers<void>();
		ws.onopen = () => opened.resolve();
		ws.onerror = () => opened.reject(new Error(`cannot reach ${browserWs}`));
		await opened.promise;
		const page = new Page(ws);
		const { targetId } = await page.send("Target.createTarget", { url: "about:blank" });
		page.session = (await page.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
		await page.send("Page.enable");
		await page.send("Runtime.enable");
		await page.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
		return page;
	}
	send(method: string, params: Json = {}): Promise<Json> {
		const id = ++this.id;
		const p = Promise.withResolvers<Json>();
		this.waiting.set(id, p);
		this.ws.send(JSON.stringify({ id, method, params, ...(this.session ? { sessionId: this.session } : {}) }));
		return p.promise;
	}
	async eval<T = any>(expression: string): Promise<T> {
		const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 400));
		return r.result.value as T;
	}
	async until(expression: string, secs: number, what = expression): Promise<void> {
		for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(50)) if (await this.eval<boolean>(`!!(${expression})`).catch(() => false)) return;
		throw new Error(`${what} within ${secs}s`);
	}
	async key(key: string, mods = 0): Promise<void> {
		const named: Record<string, number> = { ArrowDown: 40, ArrowUp: 38, Escape: 27, Enter: 13, Tab: 9, Backspace: 8 };
		const vk = named[key] ?? key.toUpperCase().charCodeAt(0);
		const text = mods & 3 ? undefined : key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
		const base = { key, code: key in named ? key : `Key${key.toUpperCase()}`, windowsVirtualKeyCode: vk, modifiers: mods };
		await this.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text, unmodifiedText: text } : {}) });
		await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
	}
	/** Text typed into what has the focus. */
	async type(text: string): Promise<void> {
		for (const c of text) await this.send("Input.dispatchKeyEvent", { type: "keyDown", text: c, unmodifiedText: c, key: c }).then(() => this.send("Input.dispatchKeyEvent", { type: "keyUp", key: c }));
	}
	/** A real click at the middle of what `expr` finds, scrolled into view. */
	async click(expr: string, what = expr, button: "left" | "right" = "left"): Promise<void> {
		const box = await this.eval<{ x: number; y: number } | null>(`(() => {
			const el = ${expr};
			if (!el) return null;
			el.scrollIntoView({ block: "nearest", inline: "nearest" });
			const r = el.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`);
		if (!box) throw new Error(`no ${what} to click`);
		await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
		await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button, clickCount: 1 });
		await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button, clickCount: 1 });
	}
	/**
	 * Whether what changes on the page during `ms` milliseconds restyles only what shows it. Judged by how much of the page
	 * each style pass went through, never by time: a busy machine gives the same answer. A view that opens, a stylesheet
	 * or a font that arrives rightly restyles much of the page once: the recording starts when the page has come to rest,
	 * and one in which something loaded all the same is repeated before a wide pass counts.
	 */
	async updates(ms: number): Promise<Restyles> {
		const look = () => this.eval<{ elements: number; loaded: number }>("({ elements: document.querySelectorAll('*').length, loaded: document.styleSheets.length + [...document.fonts].filter(f => f.status === 'loaded').length })");
		// At rest: ten looks in a row, 0.3 s apart, find nothing loaded and the page no more than 5 % larger or smaller.
		const rest = async () => {
			let from = await look();
			for (let still = 0, looks = 0; still < 10 && looks < 200; looks++) {
				await Bun.sleep(300);
				const now = await look();
				const same = now.loaded === from.loaded && Math.abs(now.elements - from.elements) <= from.elements * 0.05;
				still = same ? still + 1 : 0;
				if (!same) from = now;
			}
		};
		for (let recording = 1; ; recording++) {
			await rest();
			const before = await look();
			const passes = await this.restyles(ms);
			const after = await look();
			const elements = Math.max(before.elements, after.elements);
			const wide = passes.filter(n => n > elements / 2).length;
			const loading = before.loaded !== after.loaded || Math.min(before.elements, after.elements) < elements * 0.9;
			if (wide > 0 && loading && recording < 6) continue;
			const widest = Math.max(0, ...passes);
			const wrong = passes.length === 0 ? `nothing on the page changed for ${ms / 1000} s` : wide > 0 ? `${wide} of ${passes.length} style passes went through more than half of the page, the widest through ${widest} of ${elements} elements` : null;
			return { elements, passes: passes.length, widest, wrong };
		}
	}
	/** How many elements each style pass of the next `ms` milliseconds went through. */
	async restyles(ms: number): Promise<number[]> {
		const passes: number[] = [];
		const done = Promise.withResolvers<void>();
		this.on.set("Tracing.dataCollected", p => {
			for (const e of p.value) if (e.name === "UpdateLayoutTree" && e.args?.elementCount) passes.push(e.args.elementCount);
		});
		this.on.set("Tracing.tracingComplete", () => done.resolve());
		await this.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] } });
		await Bun.sleep(ms);
		await this.send("Tracing.end");
		await done.promise;
		return passes;
	}
	async shot(file: string): Promise<void> {
		const { data } = await this.send("Page.captureScreenshot", { format: "png" });
		writeFileSync(file, Buffer.from(data, "base64"));
	}
	/** Runs `act` and times it: ms from the page's input event until `test` (a page expression) holds; null after `waitMs`. */
	async time(test: string, act: () => Promise<void>, waitMs: number): Promise<number | null> {
		await this.eval(`(window.__stall.arm(() => ${test}), true)`);
		await act();
		for (const end = Date.now() + waitMs; Date.now() < end; await Bun.sleep(20)) {
			const r = await this.eval<{ ms: number | null }>("window.__stall.result()");
			if (r.ms !== null) return r.ms;
		}
		await this.eval("(window.__stall.test = null, true)");
		return null;
	}
	close(): void {
		this.ws.close();
	}
}

/** Headless Chromium started inside lab `lab` (`scripts/lab/run`), its profile in the lab's directory. */
export async function chromium(repo: string, lab: string, root: string): Promise<{ page: Page; stop(): void }> {
	const profile = mkdtempSync(`${root}/tmp/chrome-`);
	const flags = ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1440,900", "--force-device-scale-factor=1", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"];
	const proc = Bun.spawn([`${repo}/scripts/lab/run`, lab, "--", chromeBinary(), ...flags, "about:blank"], { stdout: "ignore", stderr: "pipe" });
	let log = "";
	const reader = proc.stderr.getReader();
	const dec = new TextDecoder();
	while (!/DevTools listening on (ws:\S+)/.test(log)) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`Chromium exited: ${log.slice(-600)}`);
		log += dec.decode(value);
	}
	reader.releaseLock();
	void proc.stderr.pipeTo(new WritableStream());
	const page = await Page.open(/DevTools listening on (ws:\S+)/.exec(log)![1]!);
	return {
		page,
		stop() {
			page.close();
			proc.kill();
		},
	};
}
