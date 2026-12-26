// Tests for the bridge's 2.13.0 link between omp's threads (docs/bridge-protocol.md "Subagents on worker threads"): the
// whole extension in the main session of a fake omp against a fake hostd, and in subagent sessions on a real worker
// thread (threads.worker.ts), of which the main thread has mirrors only, as omp ≥ 18.20 runs them.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { type LinkPort, ThreadLink } from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");
const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) {
		try {
			c();
		} catch {
			// best effort
		}
	}
	delete (globalThis as Record<symbol, unknown>)[SLOT];
	delete process.env.TF_BRIDGE_SOCK;
	delete process.env.TF_HOSTD_HOME;
});

/** Frames cross a socket and threads, so the condition is polled, not timed. */
async function until(pred: () => boolean | Promise<boolean>, ms = 4_000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await pred())) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

/** Why `p` failed. (`expect(p).rejects` lets no message of another thread in while it waits.) */
const failure = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (err: unknown) => err);

interface FakeHostd {
	dir: string;
	lines: Json[];
	/** hostd's answer to a `call` (`undefined`: none yet). */
	onCall(frame: Json): Json | undefined;
	events(name: string): Json[];
	/** The bus frames of the live feed. */
	bus(): Json[];
	request(op: string, params?: Json): Promise<Json>;
}

async function startHostd(): Promise<FakeHostd> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-threads-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "cd".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let conn: net.Socket | undefined;
	let seq = 0;
	const hostd: FakeHostd = {
		dir,
		lines,
		onCall: () => undefined,
		events: name => lines.filter(l => l.t === "event" && l.event === name).map(l => l.data as Json),
		bus: () => lines.filter(l => l.t === "live").map(l => l.f as Json).filter(f => f.t === "bus"),
		async request(op, params = {}) {
			const id = ++seq;
			conn?.write(`${JSON.stringify({ t: "req", id, op, params })}\n`);
			await until(() => lines.some(l => l.t === "res" && l.id === id));
			return lines.find(l => l.t === "res" && l.id === id)!;
		},
	};
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const frame = JSON.parse(buf.slice(0, i)) as Json;
				buf = buf.slice(i + 1);
				lines.push(frame);
				if (frame.t === "hello") c.write(`${JSON.stringify({ t: "welcome", v: 2, hostd: "0.10.3", caps: { agentTools: 1 } })}\n`);
				const answer = frame.t === "call" ? hostd.onCall(frame) : undefined;
				if (answer) c.write(`${JSON.stringify({ t: "ret", id: frame.id, ...answer })}\n`);
			}
		});
		c.write(`${JSON.stringify({ t: "auth", v: 1, secret })}\n`);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(sock, () => listening.resolve());
	await listening.promise;
	process.env.TF_BRIDGE_SOCK = sock;
	process.env.TF_HOSTD_HOME = dir;
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return hostd;
}

interface WorkerThread {
	/** Has threads.worker.ts do `op`. */
	ask(op: string, p?: Json): Promise<unknown>;
	terminate(): void;
}

function startWorker(): WorkerThread {
	// A thread starts with the environment its process did: the test's own changes are passed on.
	const worker = new Worker(new URL("./threads.worker.ts", import.meta.url).href, { env: { ...process.env } } as WorkerOptions);
	const waiting = new Map<number, PromiseWithResolvers<unknown>>();
	let seq = 0;
	worker.onmessage = ({ data }: MessageEvent<{ seq: number; value?: unknown; error?: string }>) => {
		const p = waiting.get(data.seq);
		waiting.delete(data.seq);
		if (data.error === undefined) p?.resolve(data.value);
		else p?.reject(new Error(data.error));
	};
	cleanups.push(() => worker.terminate());
	return {
		terminate: () => worker.terminate(),
		ask(op, p = {}) {
			const id = ++seq;
			const answer = Promise.withResolvers<unknown>();
			waiting.set(id, answer);
			worker.postMessage({ seq: id, op, p });
			return answer.promise;
		},
	};
}

const SID = "01a2b3c4-0000-7000-8000-00000000cd01";

interface Question {
	title: string;
	signal?: AbortSignal;
	answer(v: string): void;
}

/** omp's main thread: the main session, mirrors of the subagents on `worker`, and omp's jobs. */
async function startOmp(hostd: FakeHostd, worker: WorkerThread) {
	const sm = { getSessionId: () => SID, getSessionFile: () => `/tmp/${SID}.jsonl`, getLeafId: () => null, getEntries: () => [], getBranch: () => [], getCwd: () => "/w", getArtifactsDir: () => null, getEntry: () => undefined, isSessionOnDisk: () => true, buildSessionContext: () => ({ messages: [] }) };
	const jobs: Array<{ id: string; ownerId: unknown; result: Promise<unknown> }> = [];
	const asyncJobManager = {
		register(_type: string, _label: string, run: (ctx: { jobId: string; signal: AbortSignal }) => Promise<unknown>, options: Json) {
			const id = String(options.id);
			jobs.push({ id, ownerId: options.ownerId, result: run({ jobId: id, signal: new AbortController().signal }) });
			return id;
		},
	};
	const mainSecrets: string[] = [];
	const session = { isStreaming: false, isRetrying: false, sessionManager: sm, settings: {}, agent: { state: { messages: [] } }, subscribe: () => () => {}, retry: async () => false, asyncJobManager, registerNamedSecret: async (id: string) => (mainSecrets.push(id), { placeholder: `<${id}>` }) };
	const refs = new Map<string, Json>([["Main", { id: "Main", kind: "main", status: "idle", session }]]);
	const changed = new Set<() => void>();
	const questions: Question[] = [];
	const ui = {
		setStatus() {},
		notify() {},
		theme: { fg: (_c: string, s: string) => s },
		select(title: string, _options: string[], opts: { signal?: AbortSignal }) {
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			opts.signal?.addEventListener("abort", () => resolve(undefined));
			questions.push({ title, signal: opts.signal, answer: resolve });
			return promise;
		},
	};
	const ns: Json = {
		VERSION: "19.8.14",
		AgentRegistry: class {
			static global() {
				return { get: (id: string) => refs.get(id), list: () => [...refs.values()], onChange: (fn: () => void) => (changed.add(fn), () => changed.delete(fn)) };
			}
		},
		AgentLifecycleManager: class {
			static global() {
				return { ensureLive: async (id: string) => refs.get(id)?.session, release: async () => true };
			}
		},
		// omp routes a follow-up turn to the thread the session lives on.
		runSubagentFollowUpTurn: async (o: Json) => ((await worker.ask("restore", { id: o.id })) ? { exitCode: 0, durationMs: 5 } : { exitCode: 1, error: "still failed", durationMs: 5 }),
		formatTaskResultSummary: (r: Json) => `<task-result status="${r.exitCode === 0 ? "completed" : "failed"}"></task-result>`,
		persistedAgentDefinition: () => ({}),
		extractSessionInit: (entries: Json[]) => entries.find(e => e.type === "session_init") ?? null,
		AsyncJobError: Error,
	};
	const ctx: Json = {
		mode: "rpc",
		hasUI: true,
		ui,
		cwd: "/w",
		sessionManager: sm,
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		model: { provider: "mocklab", id: "mock-1" },
		models: { resolve: (spec: string) => ({ provider: spec.split("/")[0], id: spec.split("/")[1], name: `Model ${spec}` }) },
		isIdle: () => true,
		getContextUsage: () => undefined,
		setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
		clearTimer: (t: Timer) => clearInterval(t),
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		abort() {},
		hasPendingMessages: () => false,
		getPendingPlanReview: () => undefined,
	};
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const setting = (get: () => unknown) => ({ path: "p", get, override() {}, clearOverride() {}, provenance: () => "default" });
	const pi = {
		pi: { ...ns, Settings: { instance: {} }, cfgBrowserCdpUrl: setting(() => undefined), cfgBrowserRelay: setting(() => true) },
		logger: { debug() {} },
		events: { on: () => () => {}, emit() {} },
		on: (name: string, fn: (e: Json, c: object) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerCommand() {},
		getServiceTiers: () => ({}),
		getThinkingLevel: () => "low",
		getSessionName: () => undefined,
		getCommands: () => [],
		sendUserMessage() {},
	};
	const fire = (name: string) => (handlers.get(name) ?? []).forEach(fn => fn({ type: name }, ctx));
	await teleflockBridge(pi as never);
	fire("session_start");
	cleanups.push(() => fire("session_shutdown"));
	await until(() => hostd.lines.some(l => l.t === "hello"));
	return {
		jobs,
		questions,
		mainSecrets,
		shutdown: () => fire("session_shutdown"),
		/** omp runs subagent `id` on the worker: its session starts there, then the main thread gets a mirror of it. */
		async subagent(id: string, p: Json = {}) {
			await worker.ask("start", { id, ...p });
			const mirror = { home: "w1", closed: false, isStreaming: false, subscribe: () => () => {}, retry: async () => fail("the mirror's own retry"), sessionManager: { getSessionId: () => `sid-${id}`, getEntries: () => [] }, agent: { state: { messages: [] } } };
			refs.set(id, { id, kind: "sub", parentId: p.parentId ?? "Main", displayName: id, status: "idle", session: mirror });
			for (const fn of changed) fn();
		},
		/** omp notices that the worker is gone: it closes the mirrors and drops them. */
		died(...ids: string[]) {
			for (const id of ids) refs.set(id, { ...refs.get(id)!, status: "parked", session: null });
			for (const fn of changed) fn();
		},
	};
}

const fail = (why: string): never => {
	throw new Error(why);
};

/** A hostd, an omp and its worker with subagent `explore` on it. */
async function threads(p: Json = {}) {
	const hostd = await startHostd();
	const worker = startWorker();
	const omp = await startOmp(hostd, worker);
	await hostd.request("liveSubscribe");
	await omp.subagent("explore", p);
	const did = () => worker.ask("did", { id: "explore" });
	return { hostd, worker, omp, did };
}

describe("a subagent on a worker thread", () => {
	test("its tools reach hostd as its own; the question a call raises goes to the user, also a second one", async () => {
		const { hostd, worker, omp } = await threads();
		hostd.onCall = f => {
			if (f.method === "agents") return { ok: true, result: { text: "Board: 2 agents" } };
			if (f.approve === undefined) return { ok: false, error: { code: "approval_required", message: "needs the user", ask: { question: "Allow explore to notify your devices?", group: "notify" } } };
			return { ok: true, result: { text: `Sent (${String(f.approve)}).` } };
		};
		expect(await worker.ask("tool", { id: "explore", tool: "teleflock_agents", params: {} })).toMatchObject({ content: [{ text: "Board: 2 agents" }] });
		expect(hostd.lines.find(l => l.t === "call")).toMatchObject({ method: "agents", agent: { kind: "sub", id: "explore", name: "explore" } });
		const notify = worker.ask("tool", { id: "explore", tool: "teleflock_notify", params: { message: "hi" } });
		await until(() => omp.questions.length === 1);
		omp.questions[0]!.answer("Allow once");
		expect(await notify).toMatchObject({ content: [{ text: "Sent (once)." }] });
	});

	test("a cancelled call stops on the main thread too, and so does its question", async () => {
		const { hostd, worker, omp } = await threads();
		hostd.onCall = () => ({ ok: false, error: { code: "approval_required", message: "needs the user", ask: { question: "Allow?", group: "notify" } } });
		const call = worker.ask("tool", { id: "explore", tool: "teleflock_notify", params: { message: "hi" }, call: "n1" });
		await until(() => omp.questions.length === 1);
		await worker.ask("abort", { call: "n1" });
		expect(await failure(call)).toMatchObject({ message: "The operation was aborted." });
		await until(() => omp.questions[0]!.signal?.aborted === true);
	});

	test("its failure and its own subagents' progress reach hostd once, whatever copies its session has", async () => {
		const { hostd, worker } = await threads({ ended: "limit", copies: 2 });
		await worker.ask("fire", { id: "explore", name: "agent_end" });
		await until(() => hostd.events("turn_error").length > 0);
		const progress = { id: "explore.Kid", status: "running", task: "x".repeat(20_000), lastIntent: "Reading" };
		await worker.ask("bus", { id: "explore", channel: "task:subagent:progress", data: { index: 0, agent: "kid", task: "x", assignment: "Read it", progress } });
		await worker.ask("bus", { id: "explore", channel: "task:subagent:lifecycle", data: { id: "explore.Kid", status: "completed" } });
		await until(() => hostd.bus().length >= 2);
		await hostd.request("ping");
		expect(hostd.events("turn_error")).toMatchObject([{ agentId: "explore", parentId: "Main", main: false, kind: "usageLimit", sessionId: "sid-explore", retryAt: 122_000 }]);
		expect(hostd.bus()).toEqual([
			{ t: "bus", channel: "task:subagent:progress", data: { index: 0, agent: "kid", assignment: "Read it", progress: { id: "explore.Kid", status: "running", lastIntent: "Reading" } } },
			{ t: "bus", channel: "task:subagent:lifecycle", data: { id: "explore.Kid", status: "completed" } },
		]);
	});

	test("Retry resumes its real session and its parent gets the result; one that ended well is left alone", async () => {
		const { hostd, omp, did } = await threads({ ended: "limit" });
		expect((await hostd.request("failedTails")).result).toMatchObject({ tails: [{ agentId: "explore", kind: "usageLimit", status: "idle" }] });
		expect(await hostd.request("resumeTree", { subagentIds: ["explore"] })).toMatchObject({ ok: true, result: { subagents: [{ agentId: "explore", started: true }] } });
		expect(omp.jobs.map(j => [j.id, j.ownerId])).toEqual([["explore", "Main"]]);
		expect(await omp.jobs[0]!.result).toBe('<task-result status="completed"></task-result>');
		expect(await did()).toEqual(["retry", "mock-1:low"]);
		expect((await hostd.request("retry", { agentId: "explore" })).result).toEqual({ started: false });
		expect((await hostd.request("failedTails")).result).toMatchObject({ tails: [] });
	});

	test("a refusal fallback switches its model there and goes on; the notice reaches the live feed", async () => {
		const { hostd, omp, did } = await threads({ ended: "refused" });
		const res = await hostd.request("retryRefused", { agentId: "explore", model: "mocklab/mock-2", thinking: "high", notice: "Went on with Mock 2" });
		expect(res.result).toEqual({ started: true, model: "mocklab/mock-2", modelName: "Model mocklab/mock-2", previous: { model: "mocklab/mock-1", name: "Lab Mock", thinking: "low" } });
		await omp.jobs[0]!.result;
		expect(await did()).toEqual(["went on as mock-2:high", "mock-2:high"]);
		await until(() => hostd.lines.some(l => ((l.f as Json | undefined)?.event as Json | undefined)?.message === "Went on with Mock 2"));
	});

	test("an account is pinned to it, and the reason comes back when it cannot be", async () => {
		const { hostd, did } = await threads();
		expect((await hostd.request("pinAccount", { agentId: "explore", credentialId: 5 })).result).toEqual({ provider: "mocklab", label: "team@example.test" });
		expect(await did()).toEqual(["pin 5", "mock-1:low"]);
		expect(await hostd.request("pinAccount", { agentId: "explore", credentialId: 9 })).toMatchObject({ ok: false, error: { code: "invalid_params", message: expect.stringContaining("not a signed-in mocklab account") } });
	});

	test("a secret it asks for is masked in its session before it gets to use it, and in the others", async () => {
		const { hostd, worker, omp, did } = await threads();
		await omp.subagent("other");
		const dir = path.join(hostd.dir, "secrets", SID);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "TOKEN"), "s3cret-value", { mode: 0o600 });
		const got = (await worker.ask("tool", { id: "explore", tool: "request_secret", params: { name: "TOKEN", reason: "to deploy" } })) as { content: Array<{ text: string }> };
		expect(got.content[0]!.text).toContain(path.join(dir, "TOKEN"));
		expect(got.content[0]!.text).toContain("<tf.token of explore>");
		expect(await did()).toContain("secret tf.token=s3cret-value");
		expect(await worker.ask("did", { id: "other" })).toContain("secret tf.token=s3cret-value");
		expect(omp.mainSecrets).toEqual(["tf.token"]);
	});

	test("while hostd's auto-resume is on, its requests leave provider limits out", async () => {
		const { hostd, worker } = await threads({ ended: "limit" });
		const messages = [{ role: "user", content: "explore" }, { role: "assistant", content: [], stopReason: "error", errorMessage: "429 You have hit your usage limit.", errorStatus: 429 }];
		expect(await worker.ask("request", { id: "explore", messages })).toEqual({ copied: false, sent: messages });
		await hostd.request("setAutoResume", { on: true });
		await until(async () => Bun.deepEquals(await worker.ask("request", { id: "explore", messages }), { copied: true, sent: messages.slice(0, 1) }));
		// One that starts there later knows it from the start.
		await worker.ask("start", { id: "later" });
		expect(await worker.ask("request", { id: "later", messages })).toEqual({ copied: true, sent: messages.slice(0, 1) });
	});

	test("the user's browser: allowed for one turn, the subagent learns when it is gone", async () => {
		const { hostd, worker, did } = await threads();
		const ask = worker.ask("tool", { id: "explore", tool: "use_user_browser", params: { reason: "to read your invoices" } });
		await until(() => hostd.events("browser_request").length === 1);
		const { id } = hostd.events("browser_request")[0]!;
		await hostd.request("browserOverride", { cdpUrl: "http://127.0.0.1:9222/0123456789abcdef0123", scope: "turn" });
		await hostd.request("browserAnswer", { id, allow: true, scope: "turn" });
		expect(await ask).toMatchObject({ details: { allowed: true, scope: "turn" } });
		await worker.ask("fire", { id: "explore", name: "agent_end" });
		await until(() => hostd.events("browser_released").length === 1);
		await until(async () => ((await did()) as string[]).includes("note TeleFlock: the user's TeleFloc"));
	});

	test("a worker that dies takes its questions along, and what is asked of its subagent fails", async () => {
		const { hostd, worker, omp } = await threads({ ended: "limit" });
		void worker.ask("tool", { id: "explore", tool: "use_user_browser", params: { reason: "to read your invoices" } }).catch(() => {});
		await until(() => hostd.events("browser_request").length === 1);
		worker.terminate();
		omp.died("explore");
		await until(() => hostd.events("browser_request_end").length === 1);
		expect(await hostd.request("retry", { agentId: "explore" })).toMatchObject({ ok: false });
	});

	test("the last session of a thread takes the owner's stand-in along; the next one brings a new one", async () => {
		const { hostd, worker, omp } = await threads({ copies: 2 });
		await omp.subagent("other");
		await worker.ask("end", { id: "explore" });
		expect(await worker.ask("owners")).toBe(1);
		await worker.ask("end", { id: "other" });
		expect(await worker.ask("owners")).toBe(0);
		omp.died("explore", "other");
		await omp.subagent("explore");
		hostd.onCall = () => ({ ok: true, result: { text: "Board: 1 agent" } });
		expect(await worker.ask("tool", { id: "explore", tool: "teleflock_agents", params: {} })).toMatchObject({ content: [{ text: "Board: 1 agent" }] });
	});

	test("a question open when the owner copy stops is answered: nobody can be asked any more", async () => {
		const { hostd, worker, omp } = await threads();
		const ask = worker.ask("tool", { id: "explore", tool: "use_user_browser", params: { reason: "to read your invoices" } });
		await until(() => hostd.events("browser_request").length === 1);
		omp.shutdown();
		expect(await ask).toMatchObject({ details: { allowed: false, unavailable: true } });
	});
});

describe("the link between threads", () => {
	const port = (over: Partial<LinkPort> = {}): LinkPort => ({ said() {}, asked: async () => undefined, log() {}, ...over });
	const link = (over?: Partial<LinkPort>) => {
		const end = new ThreadLink("/tmp/threads-test.sock", port(over));
		cleanups.push(() => end.close(new Error("over") as never));
		return end;
	};

	test("a call answers with its value, its error with the code, and in time or not at all", async () => {
		const stopped: string[] = [];
		const there = link({
			async asked(op, data, signal) {
				if (op === "echo") return data;
				if (op !== "never") throw new Error("no such thing");
				signal.addEventListener("abort", () => stopped.push("never"));
				return Promise.withResolvers<unknown>().promise;
			},
		});
		const here = link();
		// A function cannot cross; the rest of what it came with does.
		expect(await here.call("echo", { a: 1, f: () => 1 }, there.id)).toEqual({ a: 1 });
		expect(await failure(here.call("what", {}, there.id))).toMatchObject({ code: "omp_error", message: "no such thing" });
		expect(await failure(here.call("never", {}, there.id, { ms: 30 }))).toMatchObject({ code: "timeout" });
		await until(() => stopped.length === 1);
	});

	test("an end that is gone fails the calls to it and stops what it asked for, one subagent's or all", async () => {
		const asked: string[] = [];
		const stopped: string[] = [];
		const there = link({
			asked(_op, _data, signal, _from, agent = "") {
				const { promise, reject } = Promise.withResolvers<unknown>();
				asked.push(agent);
				signal.addEventListener("abort", () => {
					stopped.push(agent);
					reject(new Error("stopped"));
				});
				return promise;
			},
		});
		const here = link();
		const [a, b] = ["a", "b"].map(agent => failure(here.call("wait", {}, there.id, { agent })));
		await until(() => asked.length === 2);
		const gone = Object.assign(new Error("gone"), { code: "unavailable" }) as never;
		here.lost(gone, there.id, "a");
		expect(await a).toMatchObject({ message: "gone" });
		there.lost(gone, here.id, "a");
		expect(stopped).toEqual(["a"]);
		there.lost(gone, here.id);
		expect(stopped).toEqual(["a", "b"]);
		expect(await b).toMatchObject({ message: "stopped" });
	});
});
