// TeleFlock's agent tools (2.9.0, `caps.agentTools`): the `call` / `ret` path to hostd, the approval
// question, and the tools' results, against a fake hostd over the extension's real socket.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { AGENT_TOOLS, agentToolResult, APPROVAL_CHOICES, type CallReply, callFailure, HostdCalls, runAgentTool } from "./teleflock-bridge";
import { TELEFLOCK_TOOL_LABELS } from "../../src/features/session/tools/teleflockTools";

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
});

async function until(pred: () => boolean, ms = 3_000): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

const ok = (text: string, details: Json = {}): CallReply => ({ ok: true, result: { text, details } });
const ask = (question: string): CallReply => ({ ok: false, error: { code: "approval_required", message: "needs the user", ask: { question, group: "notify" } } });

describe("calls to hostd", () => {
	test("each call goes out once with its own id and settles on its ret; a late ret finds nothing", async () => {
		const sent: Json[] = [];
		const calls = new HostdCalls(f => (sent.push(f), true));
		const a = calls.call("agents", {}, { timeoutMs: 1_000, agent: { kind: "main", id: "Main" } });
		const b = calls.call("notify", { message: "hi" }, { timeoutMs: 1_000, approve: "once" });
		expect(sent).toEqual([
			{ t: "call", id: 1, method: "agents", params: {}, agent: { kind: "main", id: "Main" } },
			{ t: "call", id: 2, method: "notify", params: { message: "hi" }, approve: "once" },
		]);
		expect(calls.ret({ t: "ret", id: 2, ok: false, error: { code: "off", message: "off here", hint: "Settings" } })).toBe(true);
		expect(calls.ret({ t: "ret", id: 1, ok: true, result: { text: "board" } })).toBe(true);
		expect(await a).toEqual({ ok: true, result: { text: "board" } });
		expect(await b).toEqual({ ok: false, error: { code: "off", message: "off here", hint: "Settings" } });
		expect(calls.ret({ t: "ret", id: 1, ok: true, result: {} })).toBe(false);
		expect(calls.size).toBe(0);
	});

	test("a call ends on its timeout, its abort, a lost connection, or no connection at all", async () => {
		const calls = new HostdCalls(() => true);
		expect(await calls.call("usage", {}, { timeoutMs: 20 })).toMatchObject({ ok: false, error: { code: "timeout" } });
		const ac = new AbortController();
		const aborted = calls.call("usage", {}, { timeoutMs: 5_000, signal: ac.signal });
		ac.abort();
		expect(await aborted).toMatchObject({ ok: false, error: { code: "aborted" } });
		const lost = [calls.call("agents", {}, { timeoutMs: 5_000 }), calls.call("usage", {}, { timeoutMs: 5_000 })];
		calls.fail("not_connected", "closed");
		for (const r of await Promise.all(lost)) expect(r).toEqual(callFailure("not_connected", "closed"));
		expect(await new HostdCalls(() => false).call("agents", {}, { timeoutMs: 5_000 })).toMatchObject({ ok: false, error: { code: "not_connected" } });
	});
});

describe("approval", () => {
	const port = (replies: CallReply[], choice: string | null | undefined) => {
		const seen: Json[] = [];
		const questions: string[] = [];
		return {
			seen,
			questions,
			port: {
				call: (method: string, params: Json, opts: Json) => {
					seen.push({ method, params, approve: opts.approve });
					return Promise.resolve(replies.shift() ?? ok("done"));
				},
				ask: (question: string) => (questions.push(question), Promise.resolve(choice)),
			},
		};
	};

	test("a call hostd asks about goes again with the user's answer; a dismissed question denies", async () => {
		const once = port([ask("Allow ana to notify your devices: Build is green?")], APPROVAL_CHOICES[1]);
		expect(await runAgentTool(once.port, "notify", { message: "Build is green" }, { kind: "main" })).toEqual(ok("done"));
		expect(once.questions).toEqual(["Allow ana to notify your devices: Build is green?"]);
		expect(once.seen.map(s => s.approve)).toEqual([undefined, "session"]);

		const dismissed = port([ask("Allow?"), { ok: false, error: { code: "denied", message: "You denied it" } }], null);
		const r = await runAgentTool(dismissed.port, "notify", { message: "x" }, undefined);
		expect(dismissed.seen.map(s => s.approve)).toEqual([undefined, "deny"]);
		expect(agentToolResult(r)).toEqual({ content: [{ type: "text", text: "You denied it." }], details: { allowed: false, code: "denied" } });
	});

	test("nobody to ask: no second call, and the model reads why", async () => {
		const nobody = port([ask("Allow?")], undefined);
		const r = await runAgentTool(nobody.port, "dispatch", { task: "x" }, undefined);
		expect(nobody.seen).toHaveLength(1);
		expect(agentToolResult(r).details).toEqual({ allowed: false, code: "unanswered" });
	});

	test("results: hostd's text and details; other failures fail the tool call with the hint", () => {
		expect(agentToolResult(ok("2 agents", { agents: 2 }))).toEqual({ content: [{ type: "text", text: "2 agents" }], details: { agents: 2 } });
		expect(() => agentToolResult({ ok: false, error: { code: "not_found", message: "No agent named bob", hint: "Run teleflock_agents for the names" } })).toThrow("No agent named bob. Run teleflock_agents for the names.");
	});
});

interface FakeHostd {
	sock: string;
	lines: Json[];
	/** hostd's answer to a `call` (`undefined`: no answer). */
	onCall: (frame: Json) => Json | undefined;
	drop(): void;
}

async function startHostd(caps: Json): Promise<FakeHostd> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tools-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ab".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	let conn: net.Socket | undefined;
	const hostd: FakeHostd = { sock, lines: [], onCall: () => undefined, drop: () => conn?.destroy() };
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const frame = JSON.parse(buf.slice(0, i)) as Json;
				buf = buf.slice(i + 1);
				hostd.lines.push(frame);
				if (frame.t === "hello") {
					c.write(`${JSON.stringify({ t: "welcome", v: 2, hostd: "0.9.8", caps })}\n`);
					// Frames are read in order: this request's `res` says the bridge has read the welcome.
					c.write(`${JSON.stringify({ t: "req", id: "welcomed", op: "ping", params: {} })}\n`);
				}
				if (frame.t === "call") {
					const answer = hostd.onCall(frame);
					if (answer) c.write(`${JSON.stringify({ t: "ret", id: frame.id, ...answer })}\n`);
				}
			}
		});
		c.write(`${JSON.stringify({ t: "auth", v: 1, secret })}\n`);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(sock, () => listening.resolve());
	await listening.promise;
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return hostd;
}

/** omp's `pi.zod`, as far as the tools' parameters go: every builder chains. */
const chain = (): unknown => new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : () => chain()) });

type Tool = { name: string; loadMode: string; approval: unknown; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Json }> };

/** A fake omp: a main session with a UI whose select answers `choice`, and the tools it registered. */
async function bridgedOmp(hostd: FakeHostd, choice: string) {
	process.env.TF_BRIDGE_SOCK = hostd.sock;
	const sm = { getSessionId: () => "S1", getSessionFile: () => "/tmp/S1.jsonl", getLeafId: () => "e1", getEntries: () => [], getBranch: () => [], getCwd: () => "/w", getArtifactsDir: () => null, getEntry: () => undefined, isSessionOnDisk: () => true };
	const session: Json = { sessionManager: sm, settings: {}, isStreaming: false, isRetrying: false, model: { name: "Lab Mock", id: "mock-1" }, agent: { state: {} }, subscribe: () => () => {} };
	const main = { id: "Main", kind: "main", status: "running", session, sessionFile: "/tmp/S1.jsonl" };
	const ns: Json = { VERSION: "19.4.8", AgentRegistry: class { static global() { return { get: (id: string) => (id === "Main" ? main : undefined), list: () => [main], onChange: () => () => {} }; } } };
	const questions: Array<{ title: string; options: unknown }> = [];
	const ui = { setStatus() {}, notify() {}, theme: { fg: (_c: string, s: string) => s }, select: (title: string, options: unknown) => (questions.push({ title, options }), Promise.resolve(choice)) };
	const ctx: Json = { mode: "tui", hasUI: true, ui, cwd: "/w", sessionManager: sm, agent: { kind: "main", id: "Main", name: "main", depth: 0 }, model: { provider: "mocklab", id: "mock-1" }, isIdle: () => true, getContextUsage: () => undefined, setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearTimer: (t: Timer) => clearInterval(t), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), abort: () => {}, hasPendingMessages: () => false, getPendingPlanReview: () => undefined };
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const tools = new Map<string, Tool>();
	const pi = {
		pi: ns,
		zod: chain(),
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on(name: string, fn: (e: Json, c: object) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		registerTool: (t: Tool) => tools.set(t.name, t),
		registerCommand() {},
		getServiceTiers: () => ({}),
		getThinkingLevel: () => "low",
		getSessionName: () => undefined,
		getCommands: () => [],
		sendUserMessage() {},
	};
	const fire = (name: string, event: Json) => (handlers.get(name) ?? []).map(fn => fn(event, ctx));
	await teleflockBridge(pi as never);
	fire("session_start", { type: "session_start" });
	cleanups.push(() => fire("session_shutdown", { type: "session_shutdown" }));
	await until(() => hostd.lines.some(l => l.t === "res" && l.id === "welcomed"), 5_000);
	const run = (name: string, params: Json, agent: Json = ctx.agent as Json) => tools.get(name)!.execute("call-1", params, new AbortController().signal, undefined, { ...ctx, agent });
	return { tools, questions, run };
}

describe("extension against a fake hostd", () => {
	test("registers the tools discoverable with tiers; an older hostd never gets a call", async () => {
		const hostd = await startHostd({ progress: true });
		const omp = await bridgedOmp(hostd, "Deny");
		expect([...omp.tools.keys()].filter(name => name.startsWith("teleflock_"))).toEqual(AGENT_TOOLS.map(t => t.name));
		expect(omp.tools.get("teleflock_dispatch")).toMatchObject({ loadMode: "discoverable", approval: "exec" });
		expect(hostd.lines.find(l => l.t === "hello")?.caps).toMatchObject({ agentTools: true });
		await expect(omp.run("teleflock_agents", {})).rejects.toThrow("tf-hostd 0.9.8) has no agent tools");
		expect(hostd.lines.some(l => l.t === "call")).toBe(false);
	});

	test("a call reaches hostd naming its agent; a question goes to the user and the call again with the answer", async () => {
		const hostd = await startHostd({ progress: true, agentTools: 1 });
		const omp = await bridgedOmp(hostd, "Allow for this session");
		hostd.onCall = f => {
			if (f.method === "agents") return { ok: true, result: { text: "Board: 1 agent", details: { agents: 1 } } };
			if (f.approve === undefined) return { ok: false, error: { code: "approval_required", message: "needs the user", ask: { question: "Allow main to notify your devices: hi?", group: "notify" } } };
			return { ok: true, result: { text: "Sent to your devices." } };
		};
		expect(await omp.run("teleflock_agents", {})).toEqual({ content: [{ type: "text", text: "Board: 1 agent" }], details: { agents: 1 } });
		expect((await omp.run("teleflock_notify", { message: "hi" })).content[0]?.text).toBe("Sent to your devices.");
		expect(omp.questions).toEqual([{ title: "Allow main to notify your devices: hi?", options: [...APPROVAL_CHOICES] }]);
		await omp.run("teleflock_agents", { state: "needs" }, { kind: "sub", id: "3", name: "Explorer" });
		const calls = hostd.lines.filter(l => l.t === "call").map(({ method, params, agent, approve }) => ({ method, params, agent, approve }));
		expect(calls).toEqual([
			{ method: "agents", params: {}, agent: { kind: "main", id: "Main" }, approve: undefined },
			{ method: "notify", params: { message: "hi" }, agent: { kind: "main", id: "Main" }, approve: undefined },
			{ method: "notify", params: { message: "hi" }, agent: { kind: "main", id: "Main" }, approve: "session" },
			{ method: "agents", params: { state: "needs" }, agent: { kind: "sub", id: "3", name: "Explorer" }, approve: undefined },
		]);
	});

	test("a call in flight fails when the connection goes", async () => {
		const hostd = await startHostd({ progress: true, agentTools: 1 });
		const omp = await bridgedOmp(hostd, "Deny");
		const pending = omp.run("teleflock_usage", {});
		await until(() => hostd.lines.some(l => l.t === "call"));
		hostd.drop();
		await expect(pending).rejects.toThrow("closed during the call");
	});
});

describe("the app", () => {
	test("labels each tool's card as omp does (src/features/session/tools/teleflockTools.ts)", () => {
		expect(Object.fromEntries(AGENT_TOOLS.map(t => [t.name, t.label]))).toEqual({ ...TELEFLOCK_TOOL_LABELS });
	});
});
