// Bridge 2.11.0 `caps.undoMessage` (docs/bridge-protocol.md "Bridge 2.11.0"): a message the user sent taken
// back. What may go and what the agent does then, the step against omp 19.8.14's AgentSession, and the op
// of the whole extension against a fake hostd.
import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { arrivals, type BranchEntry, planUndo, UNDO_MARK, type UndoKit, type UndoSession, undoMessage } from "./teleflock-bridge";

type Json = Record<string, unknown>;
type Entry = BranchEntry & { parentId: string | null; data?: unknown };
const SLOT = Symbol.for("teleflock.bridge");
const T0 = 1_797_500_000_000;

/** omp's session tree (`SessionManager`): each entry a child of the leaf, which moves onto it; a step back
 *  leaves the rest in the file. */
class Tree {
	entries: Entry[] = [];
	leaf: string | null = null;
	at = T0;
	add(body: Omit<BranchEntry, "id">): Entry {
		this.at += 1_000;
		const entry = { timestamp: new Date(this.at).toISOString(), ...body, id: `e${this.entries.length + 1}`, parentId: this.leaf } as Entry;
		this.entries.push(entry);
		this.leaf = entry.id;
		return entry;
	}
	/** A user message, sent `before` ms before it reached the session (a steer waits in the queue). */
	user(text: string, extra: Json = {}, before = 0): number {
		const at = this.at + 1_000 - before;
		this.add({ type: "message", message: { role: "user", content: text, timestamp: at, ...extra } });
		return at;
	}
	steer(text: string): number {
		return this.user(text, { steering: true }, 400);
	}
	/** A reply; `calls`: the tools it calls (id → name). */
	reply(text: string, calls: Record<string, string> = {}, stopReason = Object.keys(calls).length > 0 ? "toolUse" : "stop"): Entry {
		const content = [{ type: "text", text }, ...Object.entries(calls).map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} }))];
		return this.add({ type: "message", message: { role: "assistant", content, stopReason } });
	}
	result(toolCallId: string, toolName: string, details?: Json): Entry {
		return this.add({ type: "message", message: { role: "toolResult", toolCallId, toolName, content: [], details } });
	}
	branch(): Entry[] {
		const by = new Map(this.entries.map(e => [e.id, e]));
		const out: Entry[] = [];
		for (let e = by.get(this.leaf ?? ""); e; e = by.get(e.parentId ?? "")) out.unshift(e);
		return out;
	}
	/** What the model reads. */
	context(): Json[] {
		return this.branch().flatMap(e => (e.type === "message" ? [e.message as Json] : e.type === "custom_message" ? [{ role: "custom", customType: e.customType, content: e.content }] : []));
	}
}

/** A turn that runs `make`, up to its result. */
function working(): Tree {
	const t = new Tree();
	t.user("build it");
	t.reply("On it.", { c1: "bash" });
	t.result("c1", "bash");
	return t;
}

const plan = (t: Tree, at: number) => planUndo(t.branch(), at);

const code = (fn: () => unknown): unknown => {
	try {
		fn();
		return undefined;
	} catch (err) {
		return err instanceof Error && "code" in err ? err.code : err;
	}
};

describe("what taking a message back does (planUndo)", () => {
	test("a steer's turn goes on; a message that began a turn, or came after the turn's last word, leaves the agent at rest", () => {
		const steered = working();
		const at = steered.steer("wrong agent");
		steered.reply("What do you mean?");
		// It reached the session later than it was sent: what began in between is the turn's own.
		expect(plan(steered, at)).toMatchObject({ entryId: "e4", goesOn: true, since: at + 400, waitedIn: undefined });

		const began = working();
		began.reply("Built.");
		expect(plan(began, began.user("wrong agent")).goesOn).toBe(false);
		// A steer omp delivered only after the reply that ended the turn, its image's source between them.
		const late = working();
		late.reply("Built.");
		late.add({ type: "custom_message", customType: "image-attachment", display: false });
		expect(plan(late, late.steer("[Image #1] this?")).goesOn).toBe(false);
		// A steer that waited while the user stopped the turn.
		const stopped = working();
		stopped.reply("", {}, "aborted");
		expect(plan(stopped, stopped.steer("wrong agent")).goesOn).toBe(false);
		// The results of a reply that failed mid-call are omp's placeholders.
		const failed = new Tree();
		failed.user("build it");
		failed.reply("", { c1: "bash" }, "error");
		failed.result("c1", "bash");
		expect(plan(failed, failed.steer("wrong agent")).goesOn).toBe(false);
		// Two steers in a row: the first still waits for its answer.
		const two = working();
		two.steer("also run the tests");
		expect(plan(two, two.steer("wrong agent")).goesOn).toBe(true);
		// A message sent on from a side answer: omp doesn't note on it that it steered.
		const fromBtw = { type: "custom_message", customType: "btw-inject", attribution: "user", display: true, content: "Also fix the logout." };
		for (const mid of [true, false]) {
			const t = working();
			if (!mid) t.reply("Built.");
			expect(plan(t, Date.parse(t.add(fromBtw).timestamp!)).goesOn).toBe(mid);
		}
	});

	test("only the newest message the user sent, while it is part of the conversation", () => {
		const t = working();
		const first = t.steer("one");
		const second = t.steer("two");
		expect(code(() => plan(t, first))).toBe("conflict");
		expect(code(() => plan(t, second))).toBeUndefined();
		expect(code(() => plan(t, second + 1))).toBe("not_found");
		// What omp or another agent wrote in the user's name does not count; a skill the user ran does.
		t.user("continue", { synthetic: true });
		t.user("from the parent", { attribution: "agent" });
		expect(code(() => plan(t, second))).toBeUndefined();
		const skill = t.add({ type: "custom_message", customType: "skill-prompt", attribution: "user", display: true });
		expect(code(() => plan(t, second))).toBe("conflict");
		expect(plan(t, Date.parse(skill.timestamp!)).entryId).toBe(skill.id);
		for (const type of ["compaction", "reset_boundary"]) {
			const gone = working();
			const at = gone.steer("wrong agent");
			gone.add({ type });
			expect(code(() => plan(gone, at))).toBe("conflict");
		}
	});

	test("a wait the message cut short runs again, unless its reply did more", () => {
		const cut = (calls: Record<string, string>, interrupted = true) => {
			const t = new Tree();
			t.user("build it");
			const reply = t.reply("Waiting.", calls);
			for (const [id, name] of Object.entries(calls)) t.result(id, name, name === "wait" ? { op: "wait", interrupted } : undefined);
			return { plan: plan(t, t.steer("wrong agent")), reply };
		};
		const waited = cut({ c1: "wait" });
		expect(waited.plan.waitedIn).toBe(waited.reply.id);
		expect(cut({ c1: "wait", c2: "bash" }).plan.waitedIn).toBeUndefined();
		expect(cut({ c1: "wait" }, false).plan.waitedIn).toBeUndefined();
	});
});

describe("what reached the agent meanwhile (arrivals)", () => {
	const result = (...jobs: Json[]) => ({ type: "custom_message", id: "r", timestamp: new Date(T0 + 60_000).toISOString(), customType: "async-result", content: "done", display: true, details: { jobs } });
	const irc = (from: string) => ({ type: "custom_message", id: "i", customType: "irc:incoming", content: `from ${from}`, details: { from } });
	const kept = (after: BranchEntry[], started: Record<string, number> = {}, born: Record<string, number> = {}) =>
		arrivals({ after, since: T0 + 30_000 }, id => started[id], id => born[id]).map(a => [a.message.content, a.wakes]);

	test("results of jobs begun before the message come back and wake the agent, its own do not", () => {
		expect(kept([result({ jobId: "bg_1" })], { bg_1: T0 })).toEqual([["done", true]]);
		expect(kept([result({ jobId: "bg_1" })], { bg_1: T0 + 40_000 })).toEqual([]);
		// omp forgot the job: how long it ran says when it began.
		expect(kept([result({ jobId: "bg_1", durationMs: 50_000 })])).toEqual([["done", true]]);
		expect(kept([result({ jobId: "bg_1", durationMs: 5_000 })])).toEqual([]);
	});

	test("messages of agents that were there before the message come back without waking it", () => {
		expect(kept([irc("old"), irc("new")], {}, { old: T0, new: T0 + 40_000 })).toEqual([["from old", false]]);
	});
});

/** omp 19.8.14's AgentSession and the extension's side as `undoMessage` drives them; `log`: what it did, in order. */
class FakeOmp {
	log: string[] = [];
	isStreaming = false;
	messages: Json[] = [];
	held = 0;
	/** Runs as the turn unwinds. */
	onAbort: () => void = () => {};
	jobs: Array<{ id: string; status: string; ownerId?: string; startTime: number }> = [];
	refuse = false;
	constructor(readonly tree: Tree) {}
	readonly session = this.#session();
	#session(): UndoSession {
		const omp = this;
		return {
			get isStreaming() {
				return omp.isStreaming;
			},
			subscribe: () => () => {},
			retry: async () => false,
			async abort(options?: Json) {
				omp.log.push(`abort ${JSON.stringify(options)}`);
				omp.tree.reply("", {}, "aborted");
				omp.onAbort();
				omp.messages = omp.tree.context();
				omp.isStreaming = false;
			},
			waitForIdle: async () => {},
			async withQueueDrainPaused(work: () => Promise<void>) {
				omp.held++;
				try {
					await work();
				} finally {
					omp.held--;
				}
			},
			resumeAfterAskReanswer: () => void omp.log.push(`go on${omp.held ? "" : " (queue open)"}`),
			async sendCustomMessage(m: Json) {
				omp.log.push(`hand back ${String(m.content)}`);
				omp.tree.add({ type: "custom_message", ...m });
			},
			navigateTree: async () => ({}),
			cancelAsyncJob(id: string) {
				omp.log.push(`cancel ${id}`);
				return true;
			},
			asyncJobManager: {
				register: () => "",
				getAllJobs: () => omp.jobs,
				acknowledgeDeliveries: (ids: string[]) => {
					if (ids.length > 0) omp.log.push(`forget ${ids.join(" ")}`);
					return ids.length;
				},
			},
			sessionManager: { branch: (id: string) => void (omp.tree.leaf = id) },
			agent: {
				get state() {
					return { messages: omp.messages };
				},
				replaceMessages: (m: unknown[]) => void (omp.messages = m as Json[]),
			},
		} as unknown as UndoSession;
	}
	get kit(): UndoKit {
		return {
			branch: () => this.tree.branch(),
			stepBack: async id => {
				if (this.refuse) throw new Error("refused");
				this.log.push(`back before ${id}`);
				this.tree.leaf = this.tree.entries.find(e => e.id === id)!.parentId;
				this.messages = this.tree.context();
			},
			mark: data => {
				this.log.push("mark");
				this.tree.add({ type: "custom", customType: UNDO_MARK, details: data });
			},
			born: () => T0,
			main: "Main",
		};
	}
	undo(at: number) {
		return undoMessage(this.session, at, this.kit);
	}
}

describe("taking a message back (undoMessage)", () => {
	test("a running turn it steered stops, steps back and goes on without it", async () => {
		const omp = new FakeOmp(working());
		const at = omp.tree.steer("wrong agent");
		omp.isStreaming = true;
		expect(await omp.undo(at)).toEqual({ resumed: true, stoppedJobs: 0 });
		// Not the user's Stop (no `reason`): results that come later still wake the agent, a goal stays active.
		expect(omp.log).toEqual(['abort {"goalReason":"internal"}', "back before e4", "mark", "go on"]);
		expect(omp.tree.context().map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
		// The mark is what omp finds the leaf by when it opens the file.
		expect(omp.tree.entries.at(-1)).toMatchObject({ customType: UNDO_MARK, parentId: "e3" });
		expect(omp.held).toBe(0);
	});

	test("a message that began a turn: the agent rests where it was, nothing is stopped twice", async () => {
		const omp = new FakeOmp(working());
		const last = omp.tree.reply("Built.");
		const at = omp.tree.user("wrong agent");
		omp.tree.reply("Hello.");
		expect(await omp.undo(at)).toEqual({ resumed: false, stoppedJobs: 0 });
		expect(omp.log).toEqual(["back before e5", "mark"]);
		expect(omp.tree.entries.at(-1)!.parentId).toBe(last.id);
	});

	test("background jobs begun since stop unheard; the result of an earlier one is handed back and goes on", async () => {
		const omp = new FakeOmp(working());
		omp.jobs.push({ id: "bg_1", status: "completed", ownerId: "Main", startTime: T0 });
		omp.tree.reply("Built.");
		const at = omp.tree.user("wrong agent");
		const since = omp.tree.at;
		omp.jobs.push({ id: "bg_2", status: "running", ownerId: "Main", startTime: since + 500 }, { id: "bg_3", status: "running", ownerId: "Scout", startTime: since + 600 });
		omp.tree.add({ type: "custom_message", customType: "async-result", content: "bg_1 done", display: true, details: { jobs: [{ jobId: "bg_1" }] } });
		omp.tree.reply("bg_1 is done.");
		// A subagent's own job is the subagent's.
		expect(await omp.undo(at)).toEqual({ resumed: true, stoppedJobs: 1 });
		expect(omp.log).toEqual(["forget bg_2", "cancel bg_2", "back before e5", "mark", "hand back bg_1 done", "go on"]);
	});

	test("a wait it cut short goes on waiting: the call runs again, its interrupted result is gone", async () => {
		const tree = new Tree();
		tree.user("build it");
		const reply = tree.reply("Waiting for the build.", { c1: "wait" });
		tree.result("c1", "wait", { op: "wait", interrupted: true });
		const omp = new FakeOmp(tree);
		const at = tree.steer("wrong agent");
		tree.reply("I keep waiting.", { c2: "wait" });
		omp.isStreaming = true;
		expect((await omp.undo(at)).resumed).toBe(true);
		expect(tree.entries.at(-1)).toMatchObject({ customType: UNDO_MARK, parentId: reply.id });
		expect(omp.messages.map(m => m.role)).toEqual(["user", "assistant"]);
	});

	test("a message that cannot go changes nothing: a turn stopped meanwhile goes on, a call it was in not run again", async () => {
		const omp = new FakeOmp(working());
		const at = omp.tree.steer("wrong agent");
		omp.isStreaming = true;
		// Another device's message lands while the turn stops.
		omp.onAbort = () => {
			omp.tree.leaf = omp.tree.entries.at(-1)!.parentId;
			omp.tree.steer("another one");
			omp.tree.reply("", {}, "aborted");
		};
		await expect(omp.undo(at)).rejects.toMatchObject({ code: "conflict" });
		expect(omp.log).toEqual(['abort {"goalReason":"internal"}', "go on"]);
		expect(omp.messages.at(-1)).toMatchObject({ role: "user", content: "another one" });
		expect(omp.held).toBe(0);

		// An extension refuses the step back.
		const refused = new FakeOmp(working());
		const sent = refused.tree.steer("wrong agent");
		refused.isStreaming = true;
		refused.refuse = true;
		await expect(refused.undo(sent)).rejects.toThrow("refused");
		expect(refused.log.at(-1)).toBe("go on");
		// Nothing stops for a message that is gone already.
		const gone = new FakeOmp(working());
		gone.isStreaming = true;
		await expect(gone.undo(1)).rejects.toMatchObject({ code: "not_found" });
		expect(gone.log).toEqual([]);
	});
});

// ─── the extension against a fake hostd ───────────────────────────────────────────────────────

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
	delete (globalThis as Record<symbol, unknown>)[SLOT];
	delete process.env.TF_BRIDGE_SOCK;
});

async function startHostd() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-undo-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ab".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let waiting: Array<{ pred: (l: Json) => boolean; resolve: (l: Json) => void }> = [];
	let conn: net.Socket | undefined;
	let id = 0;
	const next = (pred: (l: Json) => boolean): Promise<Json> => {
		const { promise, resolve } = Promise.withResolvers<Json>();
		waiting.push({ pred, resolve });
		return promise;
	};
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = JSON.parse(buf.slice(0, i)) as Json;
				buf = buf.slice(i + 1);
				lines.push(line);
				if (line.t === "hello") c.write(`${JSON.stringify({ t: "welcome", v: 2, hostd: "0.10.1", caps: {} })}\n`);
				waiting = waiting.filter(w => {
					if (!w.pred(line)) return true;
					w.resolve(line);
					return false;
				});
			}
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
	return {
		sock,
		lines,
		hello: next(l => l.t === "hello"),
		async request(op: string, params: Json = {}): Promise<Json> {
			const reqId = ++id;
			const res = next(l => l.t === "res" && l.id === reqId);
			conn?.write(`${JSON.stringify({ t: "req", id: reqId, op, params })}\n`);
			return await res;
		},
	};
}

/** The extension in omp 19.8.14's TUI: its composer (the operator's draft in it), `/teleflock-control`, and the
 *  command context's `navigateTree`, which puts the message it steps back over into an empty composer. */
async function bridgedTui(sock: string, tree: Tree, draft: string, without?: keyof UndoSession) {
	process.env.TF_BRIDGE_SOCK = sock;
	const omp = new FakeOmp(tree);
	const composer = {
		value: draft,
		pendingImages: [] as unknown[],
		pendingImageLinks: [] as unknown[],
		get text() {
			return () => this.value;
		},
		setText(t: string) {
			this.value = t;
		},
		setDraft(t: string) {
			this.value = t;
		},
		onSubmit: (_text: string): unknown => undefined,
	};
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const fire = (name: string) => {
		for (const fn of handlers.get(name) ?? []) fn({ type: name }, ctx);
	};
	const cmdCtx = {
		navigateTree: async (id: string) => {
			await omp.kit.stepBack(id);
			fire("session_tree");
			if (!composer.text().trim()) composer.setDraft("wrong agent");
			return { cancelled: false };
		},
	};
	composer.onSubmit = text => commands.get(text.slice(1))?.("", cmdCtx);
	const sessionManager = {
		getSessionId: () => "S1", getSessionFile: () => "/tmp/S1.jsonl", isSessionOnDisk: () => true, getCwd: () => "/w",
		getLeafId: () => tree.leaf, getEntries: () => tree.entries, getBranch: () => tree.branch(), branch: (id: string) => void (tree.leaf = id),
	};
	const session = Object.defineProperty(Object.create(omp.session), "sessionManager", { value: sessionManager });
	if (without) Object.defineProperty(session, without, { value: undefined });
	const refs = [{ id: "Main", kind: "main", status: "running", session, createdAt: T0 }];
	const registry = { get: (id: string) => refs.find(r => r.id === id), list: () => refs, onChange: () => () => {} };
	(globalThis as Record<symbol, unknown>)[SLOT] = { owners: {}, attachWaiters: [], ompController: { ctx: { composer, session } } };
	const ctx = {
		mode: "tui", hasUI: true, cwd: "/w", sessionManager, agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, t: string) => t }, custom: async () => undefined },
		isIdle: () => !omp.isStreaming, getContextUsage: () => undefined, hasPendingMessages: () => false, getPendingPlanReview: () => undefined as unknown,
		setInterval: () => undefined, clearTimer: () => {}, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), abort: () => {},
	};
	const pi = {
		pi: { VERSION: "19.8.14", AgentRegistry: class { static global() { return registry; } } },
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on: (name: string, fn: (e: Json, c: object) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, spec.handler),
		appendEntry: (customType: string, data: Json) => tree.add({ type: "custom", customType, details: data }),
		getServiceTiers: () => ({}), getThinkingLevel: () => "low", getSessionName: () => undefined, getCommands: () => [], sendUserMessage() {},
	};
	await teleflockBridge(pi as never);
	fire("session_start");
	cleanups.push(() => fire("session_shutdown"));
	return { omp, composer, ctx };
}

describe("the undoMessage op", () => {
	test("steps back through omp's /tree with the operator's draft kept, and the feed starts over at the new leaf", async () => {
		for (const draft of ["", "my half-typed thought"]) {
			const hostd = await startHostd();
			const tree = working();
			const at = tree.steer("wrong agent");
			const { omp, composer } = await bridgedTui(hostd.sock, tree, draft);
			expect((await hostd.hello).caps).toMatchObject({ undoMessage: true });
			await hostd.request("liveSubscribe");
			omp.isStreaming = true;
			expect((await hostd.request("undoMessage", { at })).result).toEqual({ resumed: true, stoppedJobs: 0 });
			expect(omp.log.at(-1)).toBe("go on");
			expect(composer.text()).toBe(draft);
			const feeds = hostd.lines.filter(l => l.t === "resync");
			// The file keeps the message (e4) and the stopped reply after it; the conversation ends at e3.
			expect(feeds.at(-1)).toMatchObject({ leafId: "e3", lastEntryId: "e5" });
			expect(feeds.map(l => l.seq)).toEqual([1, 2]);
			// A second tap finds it gone.
			expect(await hostd.request("undoMessage", { at })).toMatchObject({ ok: false, error: { code: "not_found" } });
			for (const c of cleanups.splice(0).reverse()) c();
			delete (globalThis as Record<symbol, unknown>)[SLOT];
		}
	});

	test("an agent that waits for a decision on its plan is not taken out of it", async () => {
		const hostd = await startHostd();
		const tree = working();
		const at = tree.steer("wrong agent");
		const { omp, ctx } = await bridgedTui(hostd.sock, tree, "");
		await hostd.hello;
		ctx.getPendingPlanReview = () => ({ reviewId: "r1" });
		expect(await hostd.request("undoMessage", { at })).toMatchObject({ ok: false, error: { code: "conflict" } });
		expect(omp.log).toEqual([]);
	});

	test("an omp that cannot hold its queue meanwhile does not offer it", async () => {
		const hostd = await startHostd();
		const tree = working();
		const at = tree.steer("wrong agent");
		await bridgedTui(hostd.sock, tree, "", "withQueueDrainPaused");
		expect((await hostd.hello).caps).toMatchObject({ undoMessage: false, retry: true });
		expect(await hostd.request("undoMessage", { at })).toMatchObject({ ok: false, error: { code: "unsupported" } });
	});
});
