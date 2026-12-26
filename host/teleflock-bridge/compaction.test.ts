// Bridge 2.12.0 `caps.compaction` (docs/bridge-protocol.md "Bridge 2.12.0"): `compact` answers once omp is
// at it, `state.compaction` stands for as long as omp compacts, whoever began it, `compactCancel` is omp's
// Esc, and omp's end event reaches the live feed. The whole extension against a fake hostd, with a session
// that compacts as omp 19.8.14's does; `handoff`, `fork` and `export` are in composer.test.ts.
import { afterEach, describe, expect, jest, test } from "bun:test";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");
const cleanups: Array<() => void> = [];
afterEach(() => {
	jest.useRealTimers();
	for (const c of cleanups.splice(0).reverse()) c();
	delete (globalThis as Record<symbol, unknown>)[SLOT];
	delete process.env.TF_BRIDGE_SOCK;
});

const sessionManager = {
	getSessionId: () => "S1",
	getSessionFile: () => "/tmp/S1.jsonl",
	getLeafId: () => null,
	getEntries: () => [],
	getBranch: () => [],
	getCwd: () => "/w",
	isSessionOnDisk: () => true,
};

/**
 * omp 19.8.14's AgentSession around a compaction (`session/session-maintenance.ts`): one somebody asked for holds
 * the turns up from the call on and tells its start a moment later; a handoff works beside them; the end is told
 * before the session lets go of it. The summary takes until the test settles `summary`.
 */
class FakeSession {
	isStreaming = false;
	isCompacting = false;
	isBackgroundCompacting = false;
	readonly sessionManager = sessionManager;
	summary = Promise.withResolvers<Json>();
	#listeners = new Set<(event: Json) => void>();
	#controller: AbortController | undefined;
	subscribe(fn: (event: Json) => void) {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}
	emit(event: Json) {
		for (const fn of [...this.#listeners]) fn(event);
	}
	async compact(_focus?: string, options?: { mode?: string }): Promise<Json> {
		if (this.#controller) throw new Error("Compaction already in progress");
		const controller = new AbortController();
		this.#controller = controller;
		if (options?.mode === "handoff") this.isBackgroundCompacting = true;
		else this.isCompacting = true;
		await Promise.resolve();
		this.emit({ type: "manual_compaction_start", ...options });
		const cancelled = Promise.withResolvers<never>();
		controller.signal.addEventListener("abort", () => cancelled.reject(new Error("Compaction cancelled")));
		let end: Json = {};
		try {
			const result = await Promise.race([this.summary.promise, cancelled.promise]);
			end = { result, aborted: false };
			return result;
		} catch (err) {
			const errorMessage = (err as Error).message;
			end = errorMessage.startsWith("Nothing to compact") ? { aborted: false, skipped: true, errorMessage } : { aborted: controller.signal.aborted, errorMessage };
			throw err;
		} finally {
			this.emit({ type: "manual_compaction_end", ...end });
			await Promise.resolve();
			this.#controller = undefined;
			this.isCompacting = this.isBackgroundCompacting = false;
		}
	}
	abortCompaction() {
		this.#controller?.abort();
	}
	/** The next one fails at once. */
	refuse(message: string) {
		this.summary = Promise.withResolvers();
		this.summary.promise.catch(() => {});
		this.summary.reject(new Error(message));
	}
}

async function startHostd() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-compaction-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ab".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let waiting: Array<{ pred: () => boolean; resolve: () => void }> = [];
	let conn: net.Socket | undefined;
	let id = 0;
	/** Once `pred` holds, looked at again with every line the bridge sends (no timer: the tests hold the clock). */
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
				lines.push(JSON.parse(buf.slice(0, i)) as Json);
				buf = buf.slice(i + 1);
			}
			waiting = waiting.filter(w => {
				if (!w.pred()) return true;
				w.resolve();
				return false;
			});
		});
		c.write(`${JSON.stringify({ t: "auth", v: 1, secret })}\n`);
	});
	server.listen(sock);
	await once(server, "listening");
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const hello = () => lines.find(l => l.t === "hello") as { caps: Json; state: Json } | undefined;
	return {
		sock,
		until,
		hello,
		/** `state.compaction` as the bridge said it last. */
		compaction: () => ((lines.findLast(l => l.t === "event" && l.event === "state")?.data ?? hello()?.state) as Json | undefined)?.compaction as Json | undefined,
		live: (type: string) => lines.filter(l => l.t === "live").map(l => (l.f as Json).event as Json | undefined).filter(e => e?.type === type),
		resync: () => lines.findLast(l => l.t === "resync") as { live: { frames: Json[] } } | undefined,
		async request(op: string, params: Json = {}): Promise<Json> {
			const reqId = ++id;
			const answered = () => lines.find(l => l.t === "res" && l.id === reqId);
			conn?.write(`${JSON.stringify({ t: "req", id: reqId, op, params })}\n`);
			await until(() => answered() !== undefined);
			return answered()!;
		},
	};
}

/** The extension in a main session that runs `session`; it ticks only when a test asks it something. */
async function bridgedOmp(sock: string, session: FakeSession) {
	process.env.TF_BRIDGE_SOCK = sock;
	const refs = [{ id: "Main", kind: "main", status: "idle", session }];
	const registry = { get: (id: string) => refs.find(r => r.id === id), list: () => refs, onChange: () => () => {} };
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const ctx = {
		mode: "rpc", hasUI: false, cwd: "/w", sessionManager, agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		isIdle: () => !session.isStreaming, getContextUsage: () => undefined, hasPendingMessages: () => false, getPendingPlanReview: () => undefined,
		setInterval: () => undefined, clearTimer: () => {}, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), abort: () => {},
		compact: async (o?: string | { mode?: string }) => void (await session.compact(typeof o === "string" ? o : undefined, typeof o === "object" ? o : undefined)),
	};
	const pi = {
		pi: { VERSION: "19.8.14", AgentRegistry: class { static global() { return registry; } } },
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

/** A bridge with its live feed on, the clock in the test's hands from here. */
async function bridged(session = new FakeSession()) {
	const hostd = await startHostd();
	await bridgedOmp(hostd.sock, session);
	await hostd.until(() => hostd.hello() !== undefined);
	jest.useFakeTimers();
	await hostd.request("liveSubscribe");
	return { hostd, session };
}

/** The bridge gave omp's reasons not to begin the time they need. */
const answerDue = () => jest.advanceTimersByTime(1_500);

describe("compactions against a fake hostd", () => {
	test("compact answers once omp is at it; the state stands however long the summary takes, omp's end takes it away", async () => {
		const { hostd, session } = await bridged();
		expect(hostd.hello()).toMatchObject({ caps: { compaction: true } });
		expect(hostd.compaction()).toBeUndefined();
		const asked = Date.now();
		const answer = hostd.request("compact", { instructions: "keep the API decisions" });
		await hostd.until(() => hostd.compaction() !== undefined);
		expect(hostd.compaction()).toEqual({ since: asked });
		answerDue();
		expect(await answer).toMatchObject({ ok: true, result: { running: true } });

		// Half an hour of it, longer than anybody waits for an answer.
		jest.advanceTimersByTime(30 * 60_000);
		expect((await hostd.request("compact")).error).toMatchObject({ code: "busy" });
		expect(hostd.compaction()).toEqual({ since: asked });
		expect(hostd.live("manual_compaction_end")).toEqual([]);

		session.summary.resolve({ summary: "Everything so far.", tokensBefore: 180_000, preserveData: { frames: ["…"] }, details: {} });
		await hostd.until(() => hostd.compaction() === undefined);
		// Its summary is the session file's to tell.
		expect(hostd.live("manual_compaction_end")).toEqual([{ type: "manual_compaction_end", result: { tokensBefore: 180_000 }, aborted: false }]);
		await hostd.request("ping");
		expect(hostd.compaction()).toBeUndefined();
	});

	test("omp's reason not to begin is the answer; how a longer one failed comes with its end", async () => {
		const { hostd, session } = await bridged();
		session.refuse("Nothing to compact (session too small)");
		expect((await hostd.request("compact")).error).toEqual({ code: "nothing_to_compact", message: "Nothing to compact (session too small)" });
		session.refuse("No model selected");
		expect((await hostd.request("compact")).error).toEqual({ code: "omp_error", message: "No model selected" });
		await hostd.request("ping");
		expect(hostd.compaction()).toBeUndefined();

		session.summary = Promise.withResolvers();
		const answer = hostd.request("compact");
		await hostd.until(() => hostd.compaction() !== undefined);
		answerDue();
		expect((await answer).ok).toBe(true);
		session.summary.reject(new Error("529 Overloaded"));
		await hostd.until(() => hostd.compaction() === undefined);
		expect(hostd.live("manual_compaction_end").at(-1)).toEqual({ type: "manual_compaction_end", aborted: false, errorMessage: "529 Overloaded" });
	});

	test("compactCancel is omp's Esc, whoever began it", async () => {
		const { hostd, session } = await bridged();
		expect((await hostd.request("compactCancel")).error).toMatchObject({ code: "not_found" });
		// `/compact` in omp's own terminal.
		const typed = session.compact().catch((err: Error) => err.message);
		await hostd.until(() => hostd.compaction() !== undefined);
		expect((await hostd.request("compactCancel")).ok).toBe(true);
		expect(await typed).toBe("Compaction cancelled");
		await hostd.until(() => hostd.compaction() === undefined);
		expect(hostd.live("manual_compaction_end")).toEqual([{ type: "manual_compaction_end", aborted: true, errorMessage: "Compaction cancelled" }]);
	});

	test("omp's own upkeep, one under way before the bridge connected, and a handoff that outlives the turn beside it", async () => {
		const session = new FakeSession();
		session.isCompacting = true;
		const { hostd } = await bridged(session);
		expect(hostd.hello()?.state.compaction ?? hostd.compaction()).toEqual({ since: expect.any(Number) });
		session.isCompacting = false;
		await hostd.request("ping");
		expect(hostd.compaction()).toBeUndefined();

		session.isCompacting = true;
		session.emit({ type: "auto_compaction_start", reason: "threshold", action: "remote" });
		await hostd.until(() => hostd.compaction() !== undefined);
		expect(hostd.compaction()).toEqual({ since: Date.now(), mode: "remote", auto: true });
		session.emit({ type: "auto_compaction_end", action: "remote", result: undefined, aborted: false, willRetry: false });
		// The session lets go of it a moment after it told the end.
		await hostd.until(() => hostd.compaction() === undefined);
		await hostd.request("ping");
		expect(hostd.compaction()).toBeUndefined();
		session.isCompacting = false;
		await hostd.request("ping");

		// The exact method and the reason are on omp's event object only, under a symbol (omp ≥ 19.7.1).
		const begun = async (start: Json): Promise<Json | undefined> => {
			session.isCompacting = true;
			session.emit(start);
			await hostd.until(() => hostd.compaction() !== undefined);
			const run = hostd.compaction();
			session.emit({ type: "auto_compaction_end", action: start.action, result: undefined, aborted: false, willRetry: false });
			await hostd.until(() => hostd.compaction() === undefined);
			session.isCompacting = false;
			await hostd.request("ping");
			return run;
		};
		const start = Object.defineProperty({ type: "auto_compaction_start", reason: "idle", action: "context-full" }, Symbol("compaction.presentation"), { value: { method: "soft", trigger: "cold-resume" } });
		expect(await begun(start)).toEqual({ since: Date.now(), mode: "soft", auto: true, trigger: "cold-resume" });
		expect(await begun({ type: "auto_compaction_start", reason: "idle", action: "handoff" })).toEqual({ since: Date.now(), mode: "handoff", auto: true, trigger: "idle-timer" });

		void session.compact(undefined, { mode: "handoff" });
		await hostd.until(() => hostd.compaction() !== undefined);
		expect(hostd.compaction()).toEqual({ since: Date.now(), mode: "handoff", background: true });
		session.emit({ type: "agent_start" });
		session.emit({ type: "agent_end", messages: [] });
		await hostd.request("ping");
		expect(hostd.compaction()).toBeDefined();
		// A hostd that subscribes meanwhile hears of it too.
		await hostd.request("liveSubscribe");
		expect(hostd.resync()?.live.frames.map(f => (f.event as Json | undefined)?.type)).toContain("manual_compaction_start");
		session.summary.resolve({ summary: "Handoff.", tokensBefore: 9_000 });
		await hostd.until(() => hostd.compaction() === undefined);
	});
});
