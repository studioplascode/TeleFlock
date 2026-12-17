// Bridge 2.10.0 `caps.unreachable` (docs/bridge-protocol.md "Bridge 2.10.0", architecture §3.23): what
// hostd declines because no TeleFlock app was connected for decide for me's whole wait reaches the
// model with why (the result of the bridge's own tool that asked, else a TeleFlock note after omp's
// own dialog), and `note` is TeleFlock's message in the session. The extension runs against a fake
// hostd over its real socket, with a fake omp whose dialogs nobody answers in the terminal.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, {
	agentToolResult,
	APPROVAL_CHOICES,
	BrowserLink,
	type BrowserSettings,
	browserToolText,
	type CallReply,
	DialogHub,
	noteDelivery,
	runAgentTool,
	secretToolText,
	TELEFLOCK_NOTE,
} from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");
const SID = "019b0c2e-7a1f-7e55-9d3e-aa01bb02cc03";
const WHY = "TeleFlock declined it: no TeleFlock app was connected for 20 min, so the user could not be reached. The user did not say no.";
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

async function until(pred: () => boolean, ms = 3_000): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

describe("the dialog hub", () => {
	test("a decline tells the tool that asked, settles the dialog, and says whether anyone listened", async () => {
		const frames: Json[] = [];
		let id = 0;
		const hub = new DialogHub(
			() => ++id,
			f => frames.push(f),
		);
		const heard: string[] = [];
		const asked = hub.request({ kind: "select", title: "Allow?", options: [...APPROVAL_CHOICES] }, undefined, why => heard.push(why));
		const omps = hub.request({ kind: "select", title: "Allow tool: bash", options: ["Approve", "Deny"] });
		expect(hub.decline(1, undefined, WHY)).toBe(true);
		expect(await asked).toEqual({ kind: "answered", value: undefined });
		expect(heard).toEqual([WHY]);
		expect(hub.decline(2, undefined, WHY)).toBe(false);
		expect(await omps).toEqual({ kind: "answered", value: undefined });
		expect(hub.decline(1, undefined, WHY)).toBeUndefined();
		expect(frames.filter(f => f.t === "ui-request-end").map(f => f.reqId)).toEqual([1, 2]);
	});
});

describe("the reason reaches the model", () => {
	test("an agent tool declined while nobody could be reached ends with hostd's words, no second call", async () => {
		const calls: Json[] = [];
		const port = {
			call: (method: string, _params: Json, opts: Json): Promise<CallReply> => {
				calls.push({ method, approve: opts.approve });
				return Promise.resolve({ ok: false, error: { code: "approval_required", message: "needs the user", ask: { question: "Allow ana to notify your devices: hi?", group: "notify" } } });
			},
			ask: () => Promise.resolve({ unreachable: WHY }),
		};
		const reply = await runAgentTool(port, "notify", { message: "hi" }, { kind: "main" });
		expect(calls).toEqual([{ method: "notify", approve: undefined }]);
		expect(agentToolResult(reply)).toEqual({ content: [{ type: "text", text: WHY }], details: { allowed: false, code: "unreachable" } });
	});

	test("request_secret and use_user_browser say why, not that the user said no", () => {
		expect(secretToolText({ kind: "unreachable", name: "TOKEN", why: WHY })).toBe(WHY);
		const settings: BrowserSettings = {
			store: () => ({}),
			cdpUrl: { get: () => undefined, override() {}, clearOverride() {} },
			relay: { get: () => false, override() {}, clearOverride() {} },
		};
		const events: Array<[string, Json]> = [];
		const link = new BrowserLink({ settings: () => settings, emit: (e, d) => events.push([e, d]), linked: () => true, env: {}, log: () => {} });
		const asked = link.ask("to read my invoices");
		const id = String(events.find(([e]) => e === "browser_request")?.[1].id);
		link.answer({ id, allow: false, unavailable: true, unreachable: true, message: WHY });
		return asked.then(out => {
			expect(out).toMatchObject({ allow: false, unavailable: true, unreachable: true, attached: false });
			expect(browserToolText(out)).toBe(WHY);
			// A bridge's answer without `unreachable` (a phone only): the plain unavailable text.
			expect(browserToolText({ ...out, unreachable: undefined, message: "No TeleFlock app with a browser is connected" })).toStartWith("The user's TeleFlock Browser is not available");
		});
	});

	test("a TeleFlock note lands at the next step boundary while the agent works; idle, it wakes it or waits for its next prompt", () => {
		expect(noteDelivery(true, false)).toEqual({ deliverAs: "aside" });
		expect(noteDelivery(false, false)).toEqual({ deliverAs: "nextTurn" });
		expect(noteDelivery(true, true)).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(noteDelivery(false, true)).toEqual({ deliverAs: "aside", triggerTurn: true });
	});
});

interface FakeHostd {
	lines: Json[];
	/** hostd's request to the bridge; resolves with the bridge's `res`. */
	req(op: string, params: Json): Promise<Json>;
	onCall: (frame: Json) => Json | undefined;
}

async function startHostd(caps: Json): Promise<FakeHostd> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-unreachable-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ab".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	let conn: net.Socket | undefined;
	let seq = 0;
	const waiting = new Map<string, (res: Json) => void>();
	const hostd: FakeHostd = {
		lines: [],
		onCall: () => undefined,
		req: (op, params) => {
			const id = `h${++seq}`;
			const { promise, resolve } = Promise.withResolvers<Json>();
			waiting.set(id, resolve);
			conn?.write(`${JSON.stringify({ t: "req", id, op, params })}\n`);
			return promise;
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
				hostd.lines.push(frame);
				if (frame.t === "hello") {
					c.write(`${JSON.stringify({ t: "welcome", v: 2, hostd: "0.10.0", caps })}\n`);
					c.write(`${JSON.stringify({ t: "req", id: "welcomed", op: "ping", params: {} })}\n`);
				}
				if (frame.t === "res" && typeof frame.id === "string") waiting.get(frame.id)?.(frame);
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
	process.env.TF_BRIDGE_SOCK = sock;
	process.env.TF_HOSTD_HOME = dir;
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return hostd;
}

/** omp's `pi.zod`, as far as the tools' parameters go: every builder chains. */
const chain = (): unknown => new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : () => chain()) });

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Json }> };

/** A fake omp whose terminal dialogs nobody answers, and what the bridge told the model. */
async function bridgedOmp(hostd: FakeHostd) {
	const sm = { getSessionId: () => SID, getSessionFile: () => `/tmp/${SID}.jsonl`, getLeafId: () => "e1", getEntries: () => [], getBranch: () => [], getCwd: () => "/w", getArtifactsDir: () => null, getEntry: () => undefined, isSessionOnDisk: () => true };
	const session: Json = { sessionManager: sm, settings: {}, isStreaming: false, isRetrying: false, model: { name: "Lab Mock", id: "mock-1" }, agent: { state: {} }, subscribe: () => () => {} };
	const main = { id: "Main", kind: "main", status: "running", session, sessionFile: `/tmp/${SID}.jsonl` };
	const ns: Json = { VERSION: "19.7.0", AgentRegistry: class { static global() { return { get: (id: string) => (id === "Main" ? main : undefined), list: () => [main], onChange: () => () => {} }; } } };
	const never = () => new Promise<undefined>(() => {});
	const ui = { setStatus() {}, notify() {}, theme: { fg: (_c: string, s: string) => s }, select: never, input: never, confirm: never };
	const ctx: Json = { mode: "tui", hasUI: true, ui, cwd: "/w", sessionManager: sm, agent: { kind: "main", id: "Main", name: "main", depth: 0 }, model: { provider: "mocklab", id: "mock-1" }, isIdle: () => true, getContextUsage: () => undefined, setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearTimer: (t: Timer) => clearInterval(t), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), abort: () => {}, hasPendingMessages: () => false, getPendingPlanReview: () => undefined };
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const tools = new Map<string, Tool>();
	const sent: Array<[Json, Json | undefined]> = [];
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
		sendMessage: (m: Json, o?: Json) => sent.push([m, o]),
	};
	const fire = (name: string, event: Json) => (handlers.get(name) ?? []).map(fn => fn(event, ctx));
	await teleflockBridge(pi as never);
	fire("session_start", { type: "session_start" });
	cleanups.push(() => fire("session_shutdown", { type: "session_shutdown" }));
	await until(() => hostd.lines.some(l => l.t === "res" && l.id === "welcomed"), 5_000);
	const run = (name: string, params: Json) => tools.get(name)!.execute("call-1", params, new AbortController().signal, undefined, ctx);
	/** The dialog the bridge offered last (its `reqId`, counted in the process slot). */
	const lastDialog = () => Number((globalThis as Record<symbol, { uiReqSeq?: number }>)[SLOT]?.uiReqSeq ?? 0);
	return { ui: ctx.ui as Record<string, (...a: unknown[]) => Promise<unknown>>, run, sent, lastDialog };
}

describe("extension against a fake hostd", () => {
	test("hello says it carries why; a declined approval and a declined secret request say so in their results", async () => {
		const hostd = await startHostd({ progress: true, agentTools: 1, secretDialogs: true });
		const omp = await bridgedOmp(hostd);
		expect(hostd.lines.find(l => l.t === "hello")?.caps).toMatchObject({ unreachable: true });

		// A TeleFlock tool asks to be allowed; nobody answers in the terminal; hostd declines it.
		hostd.onCall = () => ({ ok: false, error: { code: "approval_required", message: "needs the user", ask: { question: "Allow main to notify your devices: hi?", group: "notify" } } });
		const call = omp.run("teleflock_notify", { message: "hi" });
		await until(() => omp.lastDialog() === 1);
		expect(await hostd.req("uiResponse", { reqId: 1, value: null, unreachable: WHY })).toMatchObject({ ok: true });
		expect(await call).toEqual({ content: [{ type: "text", text: WHY }], details: { allowed: false, code: "unreachable" } });
		expect(hostd.lines.filter(l => l.t === "call")).toHaveLength(1);

		// The agent asks for a secret; nobody gives it; hostd declines it.
		const asked = omp.run("request_secret", { name: "STAGING_TOKEN", reason: "to deploy" });
		await until(() => omp.lastDialog() === 2);
		await hostd.req("uiResponse", { reqId: 2, value: null, unreachable: WHY });
		const res = await asked;
		expect(res.content[0]?.text).toBe(WHY);
		expect(res.details).toMatchObject({ name: "STAGING_TOKEN", outcome: "unreachable" });
		expect(omp.sent, "the tools said it: no note").toEqual([]);
	});

	test("omp's own dialog gets the plain decline and a TeleFlock note; `note` wakes the agent", async () => {
		const hostd = await startHostd({ progress: true });
		const omp = await bridgedOmp(hostd);
		const confirmed = omp.ui.confirm("Delete the build cache?", "It is 2 GB");
		await until(() => omp.lastDialog() === 1);
		await hostd.req("uiResponse", { reqId: 1, value: "No", unreachable: WHY });
		expect(await confirmed).toBe(false);
		expect(omp.sent).toEqual([[{ customType: TELEFLOCK_NOTE, content: WHY, display: true }, { deliverAs: "nextTurn" }]]);

		const back = "TeleFlock: the user is reachable again (TeleFlock on Desk connected). If you still need any of it, ask again now.";
		expect(await hostd.req("note", { text: back })).toMatchObject({ ok: true });
		expect(omp.sent[1]).toEqual([{ customType: TELEFLOCK_NOTE, content: back, display: true }, { deliverAs: "aside", triggerTurn: true }]);
		// A plain answer is still a plain answer.
		const again = omp.ui.confirm("Delete it now?");
		await until(() => omp.lastDialog() === 2);
		await hostd.req("uiResponse", { reqId: 2, value: "Yes" });
		expect(await again).toBe(true);
		expect(omp.sent).toHaveLength(2);
	});
});
