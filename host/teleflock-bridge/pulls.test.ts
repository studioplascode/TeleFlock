// `present_pull_requests` (2.10.0, architecture §3.40): the agent-tool call `pulls` with the tool
// call's id, and what the model reads back, against a fake hostd over the extension's real socket.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { pullsToolResult } from "./teleflock-bridge";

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

/** Polls for frames over the extension's real socket (as tools.test.ts): no event marks their arrival. */
async function until(pred: () => boolean, ms = 3_000): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

interface FakeHostd {
	sock: string;
	lines: Json[];
	onCall: (frame: Json) => Json | undefined;
}

async function startHostd(caps: Json): Promise<FakeHostd> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-pulls-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "cd".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	let conn: net.Socket | undefined;
	const hostd: FakeHostd = { sock, lines: [], onCall: () => undefined };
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
					c.write(`${JSON.stringify({ t: "welcome", v: 2, hostd: "0.10.0", caps })}\n`);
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

type Tool = { name: string; loadMode: string; description: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Json }> };

/** A fake omp with one main session, and the tools it registered. */
async function bridgedOmp(hostd: FakeHostd) {
	process.env.TF_BRIDGE_SOCK = hostd.sock;
	const sm = { getSessionId: () => "S1", getSessionFile: () => "/tmp/S1.jsonl", getLeafId: () => "e1", getEntries: () => [], getBranch: () => [], getCwd: () => "/w", getArtifactsDir: () => null, getEntry: () => undefined, isSessionOnDisk: () => true };
	const session: Json = { sessionManager: sm, settings: {}, isStreaming: false, isRetrying: false, model: { name: "Lab Mock", id: "mock-1" }, agent: { state: {} }, subscribe: () => () => {} };
	const main = { id: "Main", kind: "main", status: "running", session, sessionFile: "/tmp/S1.jsonl" };
	const ns: Json = { VERSION: "19.4.8", AgentRegistry: class { static global() { return { get: (id: string) => (id === "Main" ? main : undefined), list: () => [main], onChange: () => () => {} }; } } };
	const ui = { setStatus() {}, notify() {}, theme: { fg: (_c: string, s: string) => s }, select: () => Promise.resolve("Deny") };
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
	const run = (params: Json, agent: Json = ctx.agent as Json) => tools.get("present_pull_requests")!.execute("toolu_42", params, new AbortController().signal, undefined, { ...ctx, agent });
	return { tools, run };
}

describe("present_pull_requests against a fake hostd", () => {
	test("is always offered, and goes to hostd as `pulls` with this call's id, never the model's", async () => {
		const hostd = await startHostd({ progress: true, agentTools: 1 });
		hostd.onCall = f => (f.method === "pulls" ? { ok: true, result: { text: "Presented 2 pull requests of o/r", details: { set: "ps1" } } } : undefined);
		const omp = await bridgedOmp(hostd);
		expect(omp.tools.get("present_pull_requests")).toMatchObject({ loadMode: "essential" });
		// GitLab merge requests go through the same tool: the model learns how to name them.
		const description = omp.tools.get("present_pull_requests")?.description ?? "";
		expect(description).toContain("GitLab merge requests");
		expect(description).toContain("7 for !7");
		const r = await omp.run({ pulls: [12, 13], order: [13, 12], title: "Board polish", callId: "forged" });
		expect(r).toEqual({ content: [{ type: "text", text: "Presented 2 pull requests of o/r" }], details: { set: "ps1" } });
		// A review goes as the model wrote it: hostd reads its words.
		const reviews = [{ pull: 14, verdict: "Approve", summary: "Sound.", findings: [{ title: "Leaks the timer", severity: "critical", path: "src/a.ts", line: 3 }] }];
		await omp.run({ pulls: [14], reviews }, { kind: "sub", id: "3", name: "Explorer" });
		const calls = hostd.lines.filter(l => l.t === "call").map(({ method, params, agent }) => ({ method, params, agent }));
		expect(calls).toEqual([
			{ method: "pulls", params: { pulls: [12, 13], order: [13, 12], title: "Board polish", callId: "toolu_42" }, agent: { kind: "main", id: "Main" } },
			{ method: "pulls", params: { pulls: [14], reviews, callId: "toolu_42" }, agent: { kind: "sub", id: "3", name: "Explorer" } },
		]);
	});

	test("a hostd before 0.10.0 answers in words the model reads; its other failures fail the call", async () => {
		const hostd = await startHostd({ progress: true, agentTools: 1 });
		hostd.onCall = () => ({ ok: false, error: { code: "unknown_method", message: "TeleFlock has no agent tool method `pulls`" } });
		const omp = await bridgedOmp(hostd);
		const r = await omp.run({ pulls: [1] });
		expect(r.details).toEqual({ presented: false, code: "unknown_method" });
		expect(r.content[0]?.text).toContain("give the user the pull requests' links instead");
		expect(() => pullsToolResult({ ok: false, error: { code: "not_found", message: "#9 is not a pull request of o/r" } })).toThrow("#9 is not a pull request of o/r.");
	});
});
