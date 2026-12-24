// Bridge 2.11.0 `caps.requestTrace` (docs/bridge-protocol.md "Bridge 2.11.0"): omp's trace of the provider
// request in flight as `state.request`: the snapshot, when a new one is due, and the whole extension against
// a fake hostd that reads it, or does not.
import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { REQUEST_EVERY_MS, requestInfo, RequestWatch } from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");

interface Retry {
	attempt: number;
	maxAttempts?: number;
	status?: number;
	reason?: string;
	delayMs: number;
}

/**
 * omp 19.8.14's `RequestTrace` as the bridge reads it (`session/request-trace.ts`): its fields are getters of the
 * class; an answer, the first event of an attempt, a retry, a restart and the end tell its listeners, later
 * events and pings do not; a retry forgets what the failed attempt received, but not the counts.
 */
class FakeTrace {
	provider = "anthropic";
	model = "claude-opus-5";
	host = "api.anthropic.com";
	retries: Array<Retry & { at: number }> = [];
	#listeners = new Set<() => void>();
	#response: Json | undefined;
	#first: number | undefined;
	#last: number | undefined;
	#ping: number | undefined;
	#event: string | undefined;
	#frames = 0;
	#pings = 0;
	#chars = 0;
	#seconds = new Map<number, number>();
	#ended: number | undefined;
	#restarting = false;
	constructor(
		readonly now: () => number,
		readonly startedAt = now(),
	) {}
	get response() {
		return this.#response;
	}
	get firstFrameAt() {
		return this.#first;
	}
	get lastFrameAt() {
		return this.#last;
	}
	get lastPingAt() {
		return this.#ping;
	}
	get lastEvent() {
		return this.#event;
	}
	get frames() {
		return this.#frames;
	}
	get pings() {
		return this.#pings;
	}
	get chars() {
		return this.#chars;
	}
	get endedAt() {
		return this.#ended;
	}
	get restarting() {
		return this.#restarting;
	}
	rate(secs: number, now: number): number[] {
		const last = Math.floor(now / 1000);
		return Array.from({ length: secs }, (_, i) => this.#seconds.get(last - secs + 1 + i) ?? 0);
	}
	subscribe(fn: () => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}
	get listeners(): number {
		return this.#listeners.size;
	}
	#tell(): void {
		for (const fn of [...this.#listeners]) fn();
	}
	answer(status = 200): void {
		this.#response = { at: this.now(), status, requestId: "req_1", transport: "http", headers: { "x-secret": "kept back" } };
		this.#tell();
	}
	event(type = "content_block_delta", chars = 100): void {
		this.#frames++;
		this.#chars += chars;
		this.#event = type;
		this.#last = this.now();
		const sec = Math.floor(this.now() / 1000);
		this.#seconds.set(sec, (this.#seconds.get(sec) ?? 0) + 1);
		if (this.#first === undefined) {
			this.#first = this.now();
			this.#tell();
		}
	}
	ping(): void {
		this.#pings++;
		this.#chars += 16;
		this.#ping = this.now();
	}
	retry(r: Retry): void {
		this.retries.push({ ...r, at: this.now() });
		this.#response = this.#first = this.#last = this.#ping = undefined;
		this.#tell();
	}
	restart(): boolean {
		if (this.#ended !== undefined || this.#restarting) return false;
		this.#restarting = true;
		this.#tell();
		return true;
	}
	end(): void {
		this.#ended = this.now();
		this.#tell();
		this.#listeners.clear();
	}
}

/** omp's `RequestMonitor`: `live` is the request in flight, its listeners hear of each new one. */
class FakeRequests {
	#live: FakeTrace | undefined;
	#listeners = new Set<(t: FakeTrace) => void>();
	get live() {
		return this.#live;
	}
	begin(now: () => number = Date.now): FakeTrace {
		this.#live?.end();
		const trace = new FakeTrace(now);
		this.#live = trace;
		for (const fn of this.#listeners) fn(trace);
		return trace;
	}
	/** Its reply's `message_end`: gone, then ended. */
	finish(): void {
		const trace = this.#live;
		this.#live = undefined;
		trace?.end();
	}
	subscribe(fn: (t: FakeTrace) => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}
	get listeners(): number {
		return this.#listeners.size;
	}
}

/** A clock the test moves. */
function clock(at = 1_798_143_178_000) {
	const c = { at, now: () => c.at, pass: (ms: number) => (c.at += ms) };
	return c;
}

describe("requestInfo", () => {
	test("omp's trace in whole milliseconds, its phases by what is there; no response headers", () => {
		const c = clock();
		const t = new FakeTrace(c.now);
		expect(requestInfo(t, c.now(), 60_000)).toEqual({
			provider: "anthropic", model: "claude-opus-5", host: "api.anthropic.com", startedAt: 1_798_143_178_000,
			frames: 0, pings: 0, chars: 0, lineAfterMs: 60_000,
		});
		// omp's delays are fractions (its jitter); hostd reads integers.
		t.retry({ attempt: 1, maxAttempts: 11, status: 529, reason: "529 Overloaded", delayMs: 996.3507471995312 });
		expect(requestInfo(t, c.now())?.retries).toEqual([{ at: 1_798_143_178_000, delayMs: 996, attempt: 1, maxAttempts: 11, status: 529, reason: "529 Overloaded" }]);
		// A dropped connection has no status.
		t.retry({ attempt: 2, reason: "socket hang up", delayMs: 10 });
		expect(requestInfo(t, c.now())?.retries?.[1]).toEqual({ at: 1_798_143_178_000, delayMs: 10, attempt: 2, reason: "socket hang up" });
		c.pass(2_000);
		t.answer();
		expect(requestInfo(t, c.now())?.response).toEqual({ at: 1_798_143_180_000, status: 200, transport: "http", requestId: "req_1" });
		for (let i = 0; i < 6; i++) {
			t.event();
			c.pass(500);
		}
		t.ping();
		expect(requestInfo(t, c.now())).toMatchObject({
			firstFrameAt: 1_798_143_180_000, lastFrameAt: 1_798_143_182_500, lastPingAt: 1_798_143_183_000,
			lastEvent: "content_block_delta", frames: 6, pings: 1, chars: 616, eventsPerSec: 2,
		});
		// Silent since: the rate runs down, everything else stands.
		c.pass(7_000);
		expect(requestInfo(t, c.now())).toMatchObject({ frames: 6, lastFrameAt: 1_798_143_182_500, eventsPerSec: 0.6 });
		t.restart();
		expect(requestInfo(t, c.now())?.restarting).toBe(true);
	});

	test("nothing for a request that ended, or for something else than a trace", () => {
		const t = new FakeTrace(Date.now);
		t.end();
		expect(requestInfo(t, Date.now())).toBeUndefined();
		for (const v of [undefined, null, 3, {}, { provider: "p", model: "m" }, { provider: "p", model: "m", startedAt: Number.NaN }]) expect(requestInfo(v, 0)).toBeUndefined();
	});
});

describe("RequestWatch", () => {
	test("each phase is told at once; events alone tell nothing and move the snapshot at most once an interval", () => {
		const c = clock();
		const requests = new FakeRequests();
		let told = 0;
		const watch = new RequestWatch(() => told++, () => 60_000, c.now);
		watch.follow({ requests });
		expect(watch.read()).toBeUndefined();

		const t = requests.begin(c.now);
		expect(told).toBe(1);
		expect(watch.read()).toMatchObject({ startedAt: c.at, frames: 0, lineAfterMs: 60_000 });
		c.pass(100);
		t.answer();
		expect(told).toBe(2);
		expect(watch.read()?.response?.status).toBe(200);
		t.event();
		expect(told).toBe(3);
		const first = watch.read();
		expect(first).toMatchObject({ frames: 1, lastFrameAt: c.at });

		// The provider streams at 100 events a second for five seconds, the state is read after each: one new
		// snapshot an interval, the same object in between.
		const taken = new Set([first]);
		for (let i = 0; i < 500; i++) {
			c.pass(10);
			t.event();
			taken.add(watch.read());
		}
		expect(told).toBe(3);
		expect(taken.size - 1).toBe(Math.floor(5_000 / REQUEST_EVERY_MS));

		// Between two of them, a phase goes out as it is now.
		c.pass(10);
		t.event();
		t.restart();
		expect(told).toBe(4);
		expect(watch.read()).toMatchObject({ restarting: true, frames: 502, lastFrameAt: c.at });
		requests.finish();
		expect(told).toBe(5);
		expect(watch.read()).toBeUndefined();
	});

	test("the next request replaces one still open; another session, or none, leaves no listener behind", () => {
		const c = clock();
		const requests = new FakeRequests();
		const watch = new RequestWatch(() => {}, undefined, c.now);
		watch.follow({ requests });
		const a = requests.begin(c.now);
		watch.read();
		expect(a.listeners).toBe(1);
		c.pass(5);
		const b = requests.begin(c.now);
		expect(watch.read()?.startedAt).toBe(b.startedAt);
		watch.follow({ requests: new FakeRequests() });
		expect([requests.listeners, b.listeners]).toEqual([0, 0]);
		expect(watch.read()).toBeUndefined();
		// omp before 19.5 traces nothing.
		watch.follow({});
		expect(watch.read()).toBeUndefined();
	});
});

// ─── the extension against a fake hostd ───────────────────────────────────────────────────────

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
	delete (globalThis as Record<symbol, unknown>)[SLOT];
	delete process.env.TF_BRIDGE_SOCK;
});

/** A hostd whose `welcome` carries `caps`. */
async function startHostd(caps: Json) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-request-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ef".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let waiting: Array<{ pred: () => boolean; resolve: () => void }> = [];
	let conn: net.Socket | undefined;
	let id = 0;
	const send = (frame: Json) => conn?.write(`${JSON.stringify(frame)}\n`);
	/** Once `pred` holds, looked at again with every line the bridge sends. */
	const until = async (pred: () => boolean): Promise<void> => {
		if (pred()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		waiting.push({ pred, resolve });
		await promise;
	};
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = JSON.parse(buf.slice(0, i)) as Json;
				lines.push(line);
				buf = buf.slice(i + 1);
				if (line.t === "hello") send({ t: "welcome", v: 2, hostd: "0.10.1", caps });
			}
			waiting = waiting.filter(w => {
				if (!w.pred()) return true;
				w.resolve();
				return false;
			});
		});
		send({ t: "auth", v: 1, secret });
	});
	server.listen(sock);
	await once(server, "listening");
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return {
		sock,
		until,
		hello: () => lines.find(l => l.t === "hello") as Json | undefined,
		/** The `request` of every `state` so far. */
		requests: () => lines.filter(l => l.t === "event" && l.event === "state").map(l => (l.data as Json).request as Json | undefined),
		/** Any op: the bridge reads its state again after each. */
		async ping(): Promise<void> {
			const reqId = ++id;
			send({ t: "req", id: reqId, op: "ping", params: {} });
			await until(() => lines.some(l => l.t === "res" && l.id === reqId));
		},
	};
}

/** The extension in a main session whose AgentSession has `requests`; it ticks only when the test says so. */
async function bridgedOmp(sock: string, requests: FakeRequests, delay: object | undefined) {
	process.env.TF_BRIDGE_SOCK = sock;
	const sessionManager = {
		getSessionId: () => "S1",
		getSessionFile: () => "/tmp/S1.jsonl",
		getLeafId: () => null,
		getEntries: () => [],
		getBranch: () => [],
		getCwd: () => "/w",
		isSessionOnDisk: () => true,
	};
	const session = { isStreaming: true, sessionManager, requests, subscribe: () => () => {}, retry: async () => false };
	const refs = [{ id: "Main", kind: "main", status: "running", session }];
	const registry = { get: (id: string) => refs.find(r => r.id === id), list: () => refs, onChange: () => () => {} };
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const ctx = {
		mode: "rpc", hasUI: false, cwd: "/w", sessionManager, agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		isIdle: () => false, getContextUsage: () => undefined, hasPendingMessages: () => false, getPendingPlanReview: () => undefined,
		setInterval: () => undefined, clearTimer: () => {}, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), abort: () => {},
	};
	const pi = {
		pi: { VERSION: "19.8.14", AgentRegistry: class { static global() { return registry; } }, cfgDisplayRequestStatusDelaySeconds: delay },
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on: (name: string, fn: (e: Json, c: object) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerCommand() {}, getServiceTiers: () => ({}), getThinkingLevel: () => "low", getSessionName: () => undefined, getCommands: () => [], sendUserMessage() {},
	};
	const fire = (name: string) => (handlers.get(name) ?? []).map(fn => fn({ type: name }, ctx));
	await teleflockBridge(pi as never);
	fire("session_start");
	cleanups.push(() => fire("session_shutdown"));
}

describe("state.request against a fake hostd", () => {
	test("sent, answered, streaming, retried and over: each at once, with the session's own line delay; reading the state while events move adds none", async () => {
		const hostd = await startHostd({ requestTrace: true });
		const requests = new FakeRequests();
		await bridgedOmp(hostd.sock, requests, { get: () => 20 });
		await hostd.until(() => hostd.hello() !== undefined);
		expect(hostd.hello()?.caps).toMatchObject({ requestTrace: true, restartRequest: true });
		await hostd.ping(); // its welcome is in

		const t = requests.begin();
		await hostd.until(() => hostd.requests().at(-1) !== undefined);
		expect(hostd.requests().at(-1)).toMatchObject({ provider: "anthropic", model: "claude-opus-5", startedAt: t.startedAt, frames: 0, lineAfterMs: 20_000 });
		t.retry({ attempt: 1, maxAttempts: 11, status: 429, reason: "429 Slow down", delayMs: 12_000.4 });
		await hostd.until(() => (hostd.requests().at(-1)?.retries as Json[] | undefined)?.length === 1);
		t.answer();
		t.event("message_start");
		await hostd.until(() => hostd.requests().at(-1)?.frames === 1);
		expect(hostd.requests().at(-1)).toMatchObject({ response: { status: 200 }, lastFrameAt: t.lastFrameAt, lastEvent: "message_start" });

		// Between two ticks the state is read after every op, and events alone make none of it.
		const before = hostd.requests().length;
		for (let i = 0; i < 5; i++) {
			t.event();
			await hostd.ping();
		}
		expect(hostd.requests().length).toBe(before);

		requests.finish();
		await hostd.until(() => hostd.requests().at(-1) === undefined);
	});

	test("a hostd that does not read it gets no state for a request", async () => {
		const hostd = await startHostd({ progress: true });
		const requests = new FakeRequests();
		await bridgedOmp(hostd.sock, requests, undefined);
		await hostd.until(() => hostd.hello() !== undefined);
		await hostd.ping();
		const before = hostd.requests().length;
		const t = requests.begin();
		t.answer();
		t.event();
		await hostd.ping();
		requests.finish();
		await hostd.ping();
		expect(hostd.requests().length).toBe(before);
	});
});
