// The bridge's TUI operations on omp ≥ 19.2, whose reactive UI extensions never reach through
// `ctx.ui.custom` (docs/bridge-protocol.md "Bridge 2.8.0", "omp ≥ 19.2's composer"): the interactive
// mode behind omp's ExtensionUiController (`ompController.ctx`) drives the composer, dequeue, the queue
// band, the /btw history sheet and the user-wait text; omp's ephemeral turns stream /btw. And the same
// operations on omp ≤ 19.1's pi-tui composer, found through `ctx.ui.custom`.
import { afterEach, describe, expect, jest, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, {
	type BtwTurnEvent,
	btwDraft,
	btwHistoryModel,
	installBtwTurnTap,
	legacyComposer,
	modeComposer,
	ompMode,
	queueBand,
	shownText,
	typedEvent,
	uiText,
	watchTyping,
} from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");
const cleanups: Array<() => void> = [];
afterEach(() => {
	jest.useRealTimers();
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
		await new Promise(r => setTimeout(r, 5));
	}
}

// ─── fakes shaped like omp 19.3 ───────────────────────────────────────────────────────────────

/** A pi-tui `UiNode`: kind, resolved props, children. */
function node(kind: string, props: Json = {}, children: unknown[] = []) {
	return { kind, props: () => props, children: () => children };
}

/** omp 19.3's Composer (ui/composer/composer.tsx): `text` an accessor, chips stand for atoms the
 *  draft's text names (setText keeps them, clearDraft/setDraft reset them), attachments changed in place. */
class FakeComposer {
	#text = "";
	atoms: Array<{ label: string; expansion: string }> = [];
	readonly pendingImages: unknown[] = [];
	readonly pendingImageLinks: Array<string | undefined> = [];
	onSubmit: ((text: string) => unknown) | undefined;
	readonly node = node("editor");
	relinks = 0;
	get text(): () => string {
		return () => this.#text;
	}
	setText(text: string): void {
		this.#text = text;
	}
	chips() {
		return this.atoms.filter(a => this.#text.includes(a.label));
	}
	expandedText(): string {
		let out = this.#text;
		for (const a of this.atoms) out = out.replaceAll(a.label, a.expansion);
		return out;
	}
	clearDraft(): void {
		this.#text = "";
		this.atoms = [];
		this.pendingImages.length = 0;
		this.pendingImageLinks.length = 0;
	}
	setDraft(text: string, images: readonly unknown[] = []): void {
		this.clearDraft();
		this.pendingImages.push(...images);
		this.pendingImageLinks.push(...images.map(() => undefined));
		this.#text = text.replace(/\[Image #(\d+)\]/g, marker => {
			const label = `🖼 #${marker.slice(8, -1)}`;
			this.atoms.push({ label, expansion: marker });
			return label;
		});
	}
	relinkImages(): void {
		this.relinks++;
	}
	/** The operator's draft: text with a paste chip and an image chip. */
	type(): void {
		this.setDraft("look at [Image #1] ", [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
		this.pendingImageLinks[0] = "/tmp/shot.png";
		this.atoms.push({ label: "📋 #1", expansion: "pasted text" });
		this.setText(`${this.#text}and 📋 #1`);
	}
}

describe("omp ≥ 19.2's composer (modeComposer)", () => {
	test("a submission runs omp's Enter handler without the draft's attachments, which come straight back; a cleared text comes back with its chips", async () => {
		const composer = new FakeComposer();
		composer.type();
		const draft = composer.text();
		const images = composer.pendingImages;
		const seen: Array<[string, number]> = [];
		const dispatched = Promise.withResolvers<void>();
		composer.onSubmit = text => {
			seen.push([text, composer.pendingImages.length]);
			// omp's `/fast`: `clearSubmittedText` clears the text once the command ran.
			return dispatched.promise.then(() => composer.setText(""));
		};
		const port = modeComposer({ composer });
		const hold = port.hold();
		expect(composer.pendingImages).toHaveLength(0);
		const run = port.enter("/fast on");
		hold.release();
		expect(seen).toEqual([["/fast on", 0]]);
		expect(composer.pendingImages).toBe(images);
		expect(composer.pendingImages).toHaveLength(1);
		dispatched.resolve();
		await run;
		expect(composer.text()).toBe("");
		hold.restore();
		expect(composer.text()).toBe(draft);
		expect(composer.chips().map(c => c.label)).toEqual(["🖼 #1", "📋 #1"]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
	});

	test("a draft omp reset wholesale (clearDraft) comes back from its expansion, images as chips; a newer draft stays", () => {
		const composer = new FakeComposer();
		composer.type();
		composer.onSubmit = () => composer.clearDraft();
		const port = modeComposer({ composer });
		const hold = port.hold();
		port.enter("/teleflock-control");
		hold.release();
		hold.restore();
		expect(composer.expandedText()).toBe("look at [Image #1] and pasted text");
		expect(composer.pendingImages).toHaveLength(1);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
		// The operator typed while the command ran: theirs wins.
		const hold2 = port.hold();
		port.enter("/queue later");
		hold2.release();
		composer.setText("newer");
		hold2.restore();
		expect(composer.text()).toBe("newer");
	});

	test("omp without its input loop yet refuses the submission", () => {
		expect(() => modeComposer({ composer: new FakeComposer() }).enter("/fast on")).toThrow("takes no input yet");
	});

	test("dequeue hands back what left omp's queue, the draft exactly as it was", () => {
		const composer = new FakeComposer();
		composer.type();
		const draft = composer.text();
		const queue = { steering: ["steer one"], followUp: ["after one", "after two"] };
		const mode: Json = {
			composer,
			session: { getQueuedMessages: () => ({ steering: [...queue.steering], followUp: [...queue.followUp] }) },
			compactionQueuedMessages: [],
			// omp's Alt+Up: steering first; a follow-up comes back as `=>` queue shorthand.
			handleDequeue() {
				const popped = queue.steering.pop() ?? queue.followUp.pop()!;
				composer.setText(`${queue.steering.length || !popped.startsWith("after") ? popped : `=> ${popped}`}\n\n${composer.text()}`);
				composer.pendingImages.push({ popped: true });
			},
		};
		const port = modeComposer(mode);
		expect(port.dequeue!()).toBe("steer one");
		expect(port.dequeue!()).toBe("after two");
		expect(composer.text()).toBe(draft);
		expect(composer.pendingImages).toHaveLength(1);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
		expect(queue).toEqual({ steering: [], followUp: ["after one"] });
		expect(modeComposer({ composer }).dequeue).toBeUndefined();
	});

	test("ompMode: the controller's interactive mode, only with omp ≥ 19.2's composer", () => {
		const composer = new FakeComposer();
		const mode = { composer };
		expect(ompMode({ ctx: mode })).toBe(mode);
		expect(ompMode({ ctx: { editor: {}, ui: {} } })).toBeUndefined();
		expect(ompMode(undefined)).toBeUndefined();
	});
});

describe("omp ≤ 19.1's composer (legacyComposer)", () => {
	test("attachments held back and restored, a cleared draft put back through setDraft, dequeue's merge undone", () => {
		const ed = {
			text: "my draft",
			pendingImages: [{ img: 1 }] as unknown[],
			pendingImageLinks: ["/a.png"] as unknown[],
			submitted: [] as Array<[string, number]>,
			getText() {
				return this.text;
			},
			setText(t: string) {
				this.text = t;
			},
			setDraft(t: string, images?: readonly unknown[]) {
				this.text = t;
				this.pendingImages = [...(images ?? [])];
			},
			onSubmit(t: string) {
				this.submitted.push([t, this.pendingImages.length]);
				this.text = "";
				this.pendingImages = [];
			},
			onDequeue() {
				this.text = `queued one\n\n${this.text}`;
			},
		};
		const port = legacyComposer(ed as never);
		const hold = port.hold();
		port.enter("/fast on");
		hold.release();
		hold.restore();
		expect(ed.submitted).toEqual([["/fast on", 0]]);
		expect([ed.text, ed.pendingImages]).toEqual(["my draft", [{ img: 1 }]]);
		expect(port.dequeue!()).toBe("queued one");
		expect(ed.text).toBe("my draft");
	});
});

describe("omp ≥ 19.2's UI nodes", () => {
	/** omp's interactive console (`ui/overlays/panels/pty-console.tsx`) in its overlay. */
	const console = node("overlay", { anchor: "bottom" }, [
		node("col", { role: "omp.overlay.console", term: { command: "read -r -p 'Word: ' w" } }, [
			node("row", { key: "head" }, [
				node("text", { spans: [{ s: "accent", t: "Console " }, { s: "muted", t: "read -r -p 'Word: ' w" }] }),
				node("text", { spans: [{ s: "dim", t: "[" }, { s: "pending", t: "running" }, { s: "dim", t: "]" }] }),
			]),
			node("ansi", { text: "Dialogs lab console\n\x1b[1mWord: \x1b[0m\n\n\n" }),
			node("row", { key: "footer" }, [node("text", { spans: [{ s: "dim", t: "Input forwarded to PTY" }] }), node("spacer"), node("button", { text: "Force kill", title: "Force kill  esc" })]),
		]),
	]);

	test("uiText reads what the nodes say: rows side by side, spans joined, silent nodes and hover tips left out, canvases painted", () => {
		expect(uiText(console, 120)).toEqual(["Console read -r -p 'Word: ' w [running]", "Dialogs lab console", "\x1b[1mWord: \x1b[0m", "", "", "", "Input forwarded to PTY Force kill"]);
		const widths: number[] = [];
		const canvas = node("canvas", { paint: (w: number) => (widths.push(w), ["╭──╮", "│ Pick a colour │", "╰──╯"]) });
		const picker = node("card", { title: "Pick" }, [node("picker", { title: "Colour", items: [{ id: "0", label: "Red" }, { id: "1", label: [{ t: "● " }, { t: "Blue" }] }] }), node("icon", { name: "x" })]);
		expect(uiText(node("col", {}, [canvas, picker]), 80)).toEqual(["╭──╮", "│ Pick a colour │", "╰──╯", "Pick", "Colour", "Red", "● Blue"]);
		expect(widths).toEqual([80]);
	});

	function reactiveMode(overlays: unknown[], column: unknown[], composerNode: unknown, approval?: unknown) {
		return {
			composer: { node: composerNode },
			shell: {
				size: () => ({ columns: 132, rows: 40 }),
				overlays: { nodes: () => overlays },
				dock: { slot: (name: string) => ({ view: () => (name === "composer" ? node("col", { key: "composer" }, column) : name === "approval" ? approval : undefined) }) },
			},
		};
	}

	test("shownText: the topmost overlay that says something, else what replaced the composer, else nothing", () => {
		const editor = node("editor");
		const status = node("row", {}, [node("text", { text: "gpt-6 · 12%" })]);
		expect(shownText(reactiveMode([console, node("overlay", {}, [node("toast", { text: "Copied" })])], [editor, status], editor))).toBe(
			"Console read -r -p 'Word: ' w [running]\nDialogs lab console\nWord:\nInput forwarded to PTY Force kill",
		);
		const login = node("col", {}, [node("text", { text: "Sign in to the MCP server" }), node("text", { text: "Paste the code:" })]);
		expect(shownText(reactiveMode([], [login, status], editor))).toBe("Sign in to the MCP server\nPaste the code:");
		// A tool approval leads the column with the composer still under it: covered by its offered dialog.
		const approval = node("col", {}, [node("text", { text: "Allow bash?" })]);
		expect(shownText(reactiveMode([], [approval, editor, status], editor, approval))).toBeUndefined();
		expect(shownText(reactiveMode([], [editor, status], editor))).toBeUndefined();
	});

	test("queueBand reads the band's groups; btwHistoryModel finds the sheet's model in an overlay's view", () => {
		const groups = [
			{ label: "Steering", messages: ["steer"] },
			{ label: "After yield", messages: ["later", "much later"] },
		];
		expect(queueBand({ hud: { queue: { groups: () => groups } } })).toEqual({ steering: ["steer"], followUp: ["later", "much later"] });
		expect(queueBand({ hud: {} })).toBeUndefined();
		const model = { records: [{ id: "r1" }], openFollowUp: () => true, showRecord: () => {}, setDraft: () => {}, submitFollowUp: async () => {} };
		const sheet = node("overlay", { size: "full" }, [node("col", { term: { model, rev: 3 } })]);
		const mode = { shell: { overlays: { nodes: () => [sheet, console] } } };
		expect(btwHistoryModel(mode)).toBe(model);
		expect(btwHistoryModel({ shell: { overlays: { nodes: () => [console] } } })).toBeUndefined();
	});

	test("typing on omp ≥ 19.2: an interceptor that notes keys, pastes and clicks and passes every event on", () => {
		const interceptors: Array<(event: unknown) => unknown> = [];
		const mode = { interceptInput: (h: (event: unknown) => unknown) => (interceptors.push(h), () => {}) };
		(globalThis as Record<symbol, unknown>)[SLOT] = { owners: {}, attachWaiters: [] };
		expect(watchTyping(mode)).toBe(true);
		expect(watchTyping(mode)).toBe(true);
		expect(interceptors).toHaveLength(1);
		const slot = (globalThis as Record<symbol, unknown>)[SLOT] as { typedAt?: number };
		expect(interceptors[0]!({ type: "focus", focused: true })).toBe(false);
		expect(slot.typedAt).toBeUndefined();
		expect(interceptors[0]!({ type: "key", key: { id: "a", kind: "press", raw: "a" } })).toBe(false);
		expect(slot.typedAt).toBeGreaterThan(0);
		expect([typedEvent({ type: "key", key: { kind: "release" } }), typedEvent({ type: "paste", paste: { text: "x" } }), typedEvent({ type: "mouse", mouse: { action: "move" } }), typedEvent({ type: "osc", raw: "" })]).toEqual([false, true, false, false]);
	});
});

describe("omp's /btw turns (installBtwTurnTap)", () => {
	function sessionClass() {
		return class Session {
			async runEphemeralTurn(args: Json): Promise<Json> {
				const onTextDelta = args.onTextDelta as (d: string) => void;
				for (const d of ["Side ", "answer."]) onTextDelta?.(d);
				const signal = args.signal as AbortSignal | undefined;
				if (signal?.aborted) throw new Error("aborted");
				if (args.promptText === "boom") throw new Error("provider down");
				return { replyText: "Side answer." };
			}
		};
	}

	test("each delta after omp's own, then the end; the topic and turn from omp's key and history; other side turns untouched", async () => {
		const Session = sessionClass();
		const seen: BtwTurnEvent[] = [];
		expect(installBtwTurnTap(Session.prototype, e => seen.push(e))).toBe(true);
		expect(installBtwTurnTap(Session.prototype, () => seen.push({} as BtwTurnEvent))).toBe(true);
		const s = new Session();
		const own: string[] = [];
		const history = [{ role: "user" }, { role: "assistant" }, { role: "user" }];
		expect(await s.runEphemeralTurn({ purpose: "btw", conversationKey: "btw:1234:0", history, onTextDelta: (d: string) => own.push(d) })).toEqual({ replyText: "Side answer." });
		await Promise.resolve();
		expect(own).toEqual(["Side ", "answer."]);
		const step = { session: s, id: "1234", turn: 2, call: seen[0]!.call };
		expect(seen).toEqual([step, { ...step, delta: "Side " }, { ...step, delta: "answer." }, { ...step, end: { status: "complete", answer: "Side answer." } }]);
		seen.length = 0;
		await s.runEphemeralTurn({ purpose: "extension", conversationKey: "btw:tf-btw-1:0", onTextDelta: () => {} });
		await s.runEphemeralTurn({ purpose: "teleflock-progress-probe" });
		expect(seen).toEqual([]);
		const ac = new AbortController();
		ac.abort();
		await expect(s.runEphemeralTurn({ purpose: "btw", conversationKey: "btw:9:1", signal: ac.signal })).rejects.toThrow("aborted");
		await expect(s.runEphemeralTurn({ purpose: "btw", conversationKey: "btw:9:1", promptText: "boom" })).rejects.toThrow("provider down");
		await Promise.resolve();
		expect(seen.filter(e => e.end).map(e => e.end)).toEqual([
			{ status: "cancelled", error: "aborted" },
			{ status: "error", error: "provider down" },
		]);
	});
});

// ─── the whole extension against a fake hostd, on a fake omp 19.3 TUI ────────────────────────

async function startHostd() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-composer-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "cd".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	const waiters = new Set<{ pred: (line: Json) => boolean; resolve: (line: Json) => void }>();
	let conn: net.Socket | undefined;
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = JSON.parse(buf.slice(0, i)) as Json;
				lines.push(line);
				for (const w of waiters) {
					if (!w.pred(line)) continue;
					waiters.delete(w);
					w.resolve(line);
				}
				buf = buf.slice(i + 1);
			}
		});
		c.write(`${JSON.stringify({ t: "auth", v: 1, secret })}\n`);
	});
	await new Promise<void>(r => server.listen(sock, r));
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	let id = 0;
	/** The next line that arrives and matches `pred` (driven by the socket alone, no timer). */
	const next = (pred: (line: Json) => boolean): Promise<Json> => {
		const { promise, resolve } = Promise.withResolvers<Json>();
		waiters.add({ pred, resolve });
		return promise;
	};
	return {
		dir,
		sock,
		lines,
		events: (name: string) => lines.filter(l => l.t === "event" && l.event === name).map(l => l.data as Json),
		next,
		request(op: string, params: Json = {}): Promise<Json> {
			const reqId = ++id;
			const answer = next(l => l.t === "res" && l.id === reqId);
			conn?.write(`${JSON.stringify({ t: "req", id: reqId, op, params })}\n`);
			return answer;
		},
	};
}
type Hostd = Awaited<ReturnType<typeof startHostd>>;

/** A fake omp 19.3 TUI: its interactive mode (composer and input loop, queue band, overlays, /btw
 *  with its history sheet) behind the ExtensionUiController the process slot names. The bridge looks
 *  every second, or every `tickMs`. */
async function bridgedOmp19(hostd: Hostd, tickMs?: number) {
	process.env.TF_BRIDGE_SOCK = hostd.sock;
	const artifacts = path.join(hostd.dir, "artifacts");
	fs.mkdirSync(path.join(artifacts, "btw-history"), { recursive: true });
	/** The conversation: what `lands` of the user's. */
	const branch: Json[] = [];
	const lands = (message: Json) => branch.push({ type: "custom_message", id: `e${branch.length + 1}`, timestamp: new Date().toISOString(), ...message });
	/** What omp was given as a prompt of its own kind, and why it drops the next one. */
	const prompts: Json[] = [];
	const drops: string[] = [];
	const sm = {
		id: "S19",
		getSessionId: () => sm.id,
		getSessionFile: () => path.join(hostd.dir, "S19.jsonl"),
		getLeafId: () => null,
		getEntries: () => [],
		getBranch: () => branch,
		getCwd: () => "/w",
		getArtifactsDir: () => artifacts,
		getEntry: () => undefined,
		isSessionOnDisk: () => true,
	};
	const queue = { steering: [] as string[], followUp: [] as string[] };
	const tiers: Record<string, string | undefined> = {};
	class Session {
		isStreaming = false;
		isCompacting = false;
		isBackgroundCompacting = false;
		sessionManager = sm;
		agent = { state: { messages: [] } };
		listeners = new Set<(event: Json) => void>();
		subscribe(fn: (event: Json) => void) {
			this.listeners.add(fn);
			return () => this.listeners.delete(fn);
		}
		emit(event: Json) {
			for (const fn of this.listeners) fn(event);
		}
		abortCompaction() {}
		getQueuedMessages() {
			return { steering: [...queue.steering], followUp: [...queue.followUp], liveSteered: 0 };
		}
		waitForUser<T>(dialog: () => Promise<T>): Promise<T> {
			return dialog();
		}
		/** While a turn runs the message waits in the steering queue; else it is a turn of its own, over when that is. */
		async promptCustomMessage(message: Json, options: Json): Promise<unknown> {
			prompts.push(message);
			const dropped = drops.shift();
			if (dropped !== undefined) throw new Error(dropped);
			if (this.isStreaming) return queue.steering.push(String(options.queueChipText));
			lands(message);
			return new Promise(() => {});
		}
		/** omp's ephemeral side turn: held until the test lets it answer, then a delta per word. */
		async runEphemeralTurn(args: Json): Promise<Json> {
			const onTextDelta = args.onTextDelta as (d: string) => void;
			const gate = Promise.withResolvers<string>();
			btwGates.push(gate);
			const replyText = await gate.promise;
			for (const d of replyText.split(/(?<= )/)) {
				onTextDelta(d);
				await Promise.resolve();
			}
			return { replyText };
		}
	}
	const btwGates: Array<PromiseWithResolvers<string>> = [];
	const session = new Session();
	const composer = new FakeComposer();
	const overlays: unknown[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	/** More of omp's own commands, by name: what running one does. */
	const builtins = new Map<string, () => Promise<void>>();
	const submitted: Array<[string, number]> = [];
	const newSessions: unknown[] = [];
	const btw = { records: [] as Json[], followUps: [] as string[] };
	const writeRecord = (rec: Json) => fs.writeFileSync(path.join(artifacts, "btw-history", `entry-${String(rec.id)}.json`), JSON.stringify(rec));
	let answering = new AbortController();
	const runBtw = async (rec: Json, turn: Json, history: unknown[]) => {
		answering = new AbortController();
		try {
			const reply = (await session.runEphemeralTurn({ purpose: "btw", conversationKey: `btw:${String(rec.id)}:0`, history, signal: answering.signal, onTextDelta: () => {} })) as { replyText: string };
			Object.assign(turn, { answer: reply.replyText, status: "complete", updatedAt: Date.now() });
		} catch (err) {
			if (turn.status === "running") Object.assign(turn, { status: "error", error: String(err), updatedAt: Date.now() });
		}
		writeRecord(rec);
	};
	/** omp 19.8.2's side conversation of the agent's run: one answer at a time, only the answered turns replayed. */
	const span = { rec: undefined as Json | undefined, answering: false, queue: [] as string[], replay: [] as Json[], ended: false };
	const askInSpan = async (question: string): Promise<void> => {
		span.answering = true;
		const now = Date.now();
		const turn: Json = { question, answer: "", status: "running", createdAt: now, updatedAt: now };
		if (span.rec) (span.rec.followUps as Json[]).push(turn);
		else btw.records.push((span.rec = Object.assign(turn, { id: "aside", leafId: null, followUps: [] })));
		writeRecord(span.rec);
		void runBtw(span.rec, turn, [...span.replay]).then(() => {
			if (turn.status === "complete") span.replay.push({ role: "user" }, { role: "assistant" });
			span.answering = false;
			const next = span.queue.shift();
			if (next !== undefined) void askInSpan(next);
		});
	};
	const startBtw = async (question: string) => {
		const now = Date.now();
		const rec: Json = { id: `t${btw.records.length + 1}`, leafId: null, question, answer: "", status: "running", createdAt: now, updatedAt: now, followUps: [] };
		btw.records.push(rec);
		writeRecord(rec);
		void runBtw(rec, rec, []);
	};
	// omp's BTW history sheet: the model its view's `term` holds.
	const sheetModel = {
		get records() {
			return btw.records;
		},
		composer: undefined as undefined | { recordId: string; draft: { text: string } },
		openFollowUp(id: string) {
			this.composer = { recordId: id, draft: { text: "" } };
			return true;
		},
		showRecord() {},
		setDraft(draft: { text: string }) {
			if (this.composer) this.composer.draft = draft;
		},
		async submitFollowUp() {
			const c = this.composer!;
			this.composer = undefined;
			const rec = btw.records.find(r => r.id === c.recordId)!;
			const now = Date.now();
			const turn: Json = { question: c.draft.text, answer: "", status: "running", createdAt: now, updatedAt: now };
			(rec.followUps as Json[]).push(turn);
			btw.followUps.push(c.draft.text);
			writeRecord(rec);
			void runBtw(rec, turn, [{ role: "user" }, { role: "assistant" }]);
		},
		options: {
			onCancel: (rec: Json) => {
				for (const turn of [rec, ...(rec.followUps as Json[])]) if (turn.status === "running") turn.status = "cancelled";
				answering.abort();
				btwGates.shift()?.reject(new Error("aborted"));
			},
			onClose: () => overlays.pop(),
		},
	};
	// omp 19.3's input loop (InputController.setupEditorSubmitHandler): the attachments are read
	// synchronously, the command runs after an await.
	composer.onSubmit = text => {
		submitted.push([text, composer.pendingImages.length]);
		return (async () => {
			await Promise.resolve();
			if (text === "/fast on" || text === "/fast off") {
				tiers.openai = text.endsWith("on") ? "priority" : undefined;
				composer.setText(""); // clearSubmittedText
			} else if (text.startsWith("/queue ")) {
				queue.followUp.push(text.slice(7));
				composer.setText("");
				composer.pendingImages.length = 0;
			} else if (text === "/btw") {
				overlays.push(node("overlay", { size: "full" }, [node("col", { term: { model: sheetModel } })]));
			} else if (text.startsWith("/btw ")) {
				await startBtw(text.slice(5));
			} else if (text.startsWith("/") && commands.has(text.slice(1))) {
				composer.setText("");
				await commands.get(text.slice(1))!("", cmdCtx);
			} else {
				await builtins.get(text.split(" ")[0]!)?.();
			}
		})();
	};
	const cmdCtx = {
		newSession: async () => {
			newSessions.push(true);
			return { cancelled: false };
		},
	};
	const mode = {
		composer,
		session,
		viewSession: session,
		compactionQueuedMessages: [],
		hud: {
			queue: {
				groups: () => [
					{ label: "Steering", messages: [...queue.steering] },
					{ label: "After yield", messages: [...queue.followUp] },
				],
			},
		},
		shell: {
			native: () => false,
			size: () => ({ columns: 120, rows: 40 }),
			overlays: { nodes: () => overlays },
			dock: { slot: () => ({ view: () => node("col", {}, [composer.node]) }) },
		},
		handleDequeue() {
			const popped = queue.steering.pop() ?? queue.followUp.pop();
			if (popped) composer.setText(`=> ${popped}\n\n${composer.text()}`);
		},
		hasActiveBtw: () => false,
		handleBtwEscape: () => false,
		/** omp's Alt+I: sends what the newest answer drafted, where the TUI shows it. */
		handleBtwInjectKey: () => false,
		askBtwWhileWorking: async ({ question }: { question: string }) => {
			if (span.ended) lands({ type: "message", message: { role: "user", content: question, timestamp: Date.now() } });
			else if (span.answering) span.queue.push(question);
			else await askInSpan(question);
			return true;
		},
	};
	// The process slot names omp's controller (its `setHookStatus` wrapper would).
	(globalThis as Record<symbol, unknown>)[SLOT] = { owners: {}, attachWaiters: [], ompController: { ctx: mode } };
	const registry = { get: () => ({ id: "Main", kind: "main", session }), list: () => [{ id: "Main", kind: "main", session }], onChange: () => () => {} };
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const custom: unknown[] = [];
	const ctx: Json = {
		mode: "tui",
		hasUI: true,
		ui: {
			setStatus: () => {},
			notify: () => {},
			theme: { fg: (_c: string, t: string) => t },
			// omp ≥ 19.2 hands a factory `{requestRender, size, suspend}`: no TUI there.
			custom: (factory: (...a: unknown[]) => unknown) => {
				custom.push(factory);
				return Promise.resolve(undefined);
			},
		},
		cwd: "/w",
		sessionManager: sm,
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		model: { provider: "openai", id: "gpt-6" },
		isIdle: () => true,
		getContextUsage: () => undefined,
		setInterval: (fn: () => void, ms: number) => setInterval(fn, tickMs ?? ms),
		clearTimer: (t: Timer) => clearInterval(t),
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		abort: () => {},
		hasPendingMessages: () => false,
		getPendingPlanReview: () => undefined,
	};
	const pi = {
		pi: { VERSION: "19.3.0", BTW_INJECT_MESSAGE_TYPE: "btw-inject", AgentRegistry: class {
			static global() {
				return registry;
			}
		} },
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on(name: string, fn: (e: Json, c: object) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, spec.handler);
		},
		getServiceTiers: () => ({ ...tiers }),
		getThinkingLevel: () => "low",
		getSessionName: () => undefined,
		getCommands: () => [],
		sendUserMessage() {},
	};
	await teleflockBridge(pi as never);
	(handlers.get("session_start") ?? []).forEach(fn => fn({ type: "session_start" }, ctx));
	cleanups.push(() => (handlers.get("session_shutdown") ?? []).forEach(fn => fn({ type: "session_shutdown" }, ctx)));
	await until(() => hostd.lines.some(l => l.t === "hello"), 5_000);
	/** Lets omp's waiting /btw turn answer, or fail. */
	const answerBtw = async (reply: string | Error = "The side answer.") => {
		await until(() => btwGates.length > 0);
		const gate = btwGates.shift()!;
		if (typeof reply === "string") gate.resolve(reply);
		else gate.reject(reply);
	};
	return { session, sm, ctx, composer, queue, overlays, submitted, builtins, newSessions, btw, custom, answerBtw, branch, lands, prompts, drops, mode, span };
}

describe("the TUI operations on omp 19.3", () => {
	test("slash, setFast, followUp, dequeue and newSession run through omp's composer; the operator's draft stays", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		omp.composer.type();
		const draft = omp.composer.text();
		expect((await hostd.request("slash", { command: "/fast on" })).result).toEqual({ settled: true });
		expect(omp.submitted.at(-1)).toEqual(["/fast on", 0]);
		await until(() => hostd.events("state").some(s => s.fast === true));
		expect([omp.composer.text(), omp.composer.pendingImages.length, omp.composer.chips().length]).toEqual([draft, 1, 2]);
		expect((await hostd.request("setFast", { on: false })).result).toMatchObject({ fast: false });
		const queued = await hostd.request("followUp", { text: "after this" });
		expect(queued.result).toEqual({ steering: [], followUp: ["after this"] });
		expect(omp.composer.text()).toBe(draft);
		expect((await hostd.request("dequeue")).result).toEqual({ text: "after this" });
		expect([omp.queue.followUp, omp.composer.text(), omp.composer.pendingImageLinks]).toEqual([[], draft, ["/tmp/shot.png"]]);
		// The command context through omp's composer: /teleflock-control ran as typed.
		expect((await hostd.request("newSession")).ok).toBe(true);
		expect(omp.submitted.at(-1)).toEqual(["/teleflock-control", 0]);
		expect(omp.newSessions).toHaveLength(1);
		expect(omp.composer.text()).toBe(draft);
		// Nothing borrowed `ctx.ui.custom`: omp ≥ 19.2's host is no TUI.
		expect(omp.custom).toHaveLength(0);
	});

	test("slash {idleOnly} types the command only while no turn runs and nothing is queued (2.10.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const before = omp.submitted.length;
		const exit = { command: "/exit", idleOnly: true };
		omp.ctx.isIdle = () => false;
		expect((await hostd.request("slash", exit)).error).toMatchObject({ code: "busy" });
		omp.ctx.isIdle = () => true;
		omp.queue.followUp.push("after this");
		expect((await hostd.request("slash", exit)).error).toMatchObject({ code: "busy" });
		omp.queue.followUp.length = 0;
		omp.ctx.hasPendingMessages = () => true;
		expect((await hostd.request("slash", exit)).error).toMatchObject({ code: "busy" });
		expect(omp.submitted).toHaveLength(before);
		// Without the flag a command goes through as before; with it, once the session is idle.
		expect((await hostd.request("slash", { command: "/fast on" })).result).toEqual({ settled: true });
		omp.ctx.hasPendingMessages = () => false;
		expect((await hostd.request("slash", { command: "/fast off", idleOnly: true })).result).toEqual({ settled: true });
		expect(omp.submitted.slice(before).map(([text]) => text)).toEqual(["/fast on", "/fast off"]);
	});

	test("a handoff is answered once omp is at it, beside the command; what omp refuses comes back in its words (2.12.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const { session } = omp;
		// Too few messages: omp's terminal says so, and nothing begins.
		expect((await hostd.request("handoff")).error).toMatchObject({ code: "omp_error" });
		// omp's /handoff is over at once, its compaction goes on beside it.
		const summary = Promise.withResolvers<void>();
		omp.builtins.set("/handoff", async () => {
			session.isBackgroundCompacting = true;
			session.emit({ type: "manual_compaction_start", mode: "handoff" });
			void summary.promise.then(() => {
				session.emit({ type: "manual_compaction_end", result: { summary: "…", tokensBefore: 9_000 }, aborted: false });
				session.isBackgroundCompacting = false;
			});
		});
		jest.useFakeTimers();
		const begun = hostd.next(l => l.event === "state" && (l.data as Json).compaction !== undefined);
		const answer = hostd.request("handoff", { focus: "the open bugs,\nnot the fixed ones" });
		expect(((await begun).data as Json).compaction).toEqual({ since: Date.now(), mode: "handoff", background: true });
		expect(omp.submitted.at(-1)).toEqual(["/handoff the open bugs, not the fixed ones", 0]);
		jest.advanceTimersByTime(1_500);
		expect((await answer).result).toEqual({ running: true });
		// Nothing else copies or ends the session meanwhile.
		for (const [op, params] of [["handoff", {}], ["fork", {}], ["slash", { command: "/exit", idleOnly: true }]] as const) {
			expect((await hostd.request(op, params)).error).toMatchObject({ code: "busy" });
		}
		summary.resolve();
		await hostd.next(l => l.event === "state" && (l.data as Json).compaction === undefined);

		// The same command typed in the app.
		omp.builtins.set("/compact", async () => {
			session.emit({ type: "manual_compaction_start", mode: "shake" });
			session.emit({ type: "manual_compaction_end", aborted: false, skipped: true, errorMessage: "Nothing to shake" });
		});
		expect((await hostd.request("slash", { command: "/compact shake" })).error).toEqual({ code: "nothing_to_compact", message: "Nothing to shake" });
	});

	test("fork and export answer when omp is done with them, however long that takes (2.12.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const out = path.join(hostd.dir, "session.html");
		const slow = [
			{ command: "/fork", op: "fork", params: {}, done: () => (omp.sm.id = "S20"), result: { sessionId: "S20" } },
			{ command: "/export", op: "export", params: { path: out }, done: () => fs.writeFileSync(out, "<html>"), result: { path: out } },
		];
		for (const { command, op, params, done, result } of slow) {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			omp.builtins.set(command, async () => {
				entered.resolve();
				await gate.promise;
				done();
			});
			jest.useFakeTimers();
			let answered = false;
			const answer = hostd.request(op, params).finally(() => (answered = true));
			await entered.promise;
			jest.advanceTimersByTime(5 * 60_000);
			await hostd.request("ping");
			expect(answered).toBe(false);
			gate.resolve();
			expect((await answer).result).toMatchObject(result);
			jest.useRealTimers();
		}
	});

	test("btw: omp's own /btw answers, streamed from its ephemeral turn; a follow-up goes through the history sheet's model", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const asked = await hostd.request("btw", { question: "What  is\nthis?" });
		expect(asked.result).toEqual({ btwId: "t1", turn: 0 });
		expect(omp.submitted.at(-1)).toEqual(["/btw What is this?", 0]);
		const answered = hostd.next(l => l.event === "btw_delta" && (l.data as Json).done === true);
		await omp.answerBtw();
		await answered;
		const deltas = hostd.events("btw_delta");
		expect(deltas[0]).toMatchObject({ btwId: "t1", turn: 0, question: "What is this?" });
		expect(deltas.filter(d => !d.done).map(d => d.text).join("")).toBe("The side answer.");
		expect(deltas.filter(d => !d.done).length).toBeGreaterThan(1);
		expect(deltas.at(-1)).toEqual({ btwId: "t1", turn: 0, text: "The side answer.", done: true });
		const more = await hostd.request("btw", { btwId: "t1", question: "And then?" });
		expect(more.result).toEqual({ btwId: "t1", turn: 1 });
		expect(omp.submitted.at(-1)).toEqual(["/btw", 0]);
		expect(omp.btw.followUps).toEqual(["And then?"]);
		const followed = hostd.next(l => l.event === "btw_delta" && (l.data as Json).turn === 1 && (l.data as Json).done === true);
		await omp.answerBtw();
		expect((await followed).data).toEqual({ btwId: "t1", turn: 1, text: "The side answer.", done: true });
	});

	test("btwDraft: the last closed block, as omp's splitBtwInject reads it", () => {
		expect(btwDraft("Yes.\n\n<inject>\nFix the logout too.\n</inject>")).toBe("Fix the logout too.");
		expect(btwDraft("<inject>one</inject> or <inject>two</inject> it is")).toBe("two");
		expect(btwDraft("<inject>\x1b[1mgo\x1b[0m\r\n</inject> then <inject>still writing")).toBe("go");
		for (const none of ["Yes.", "<inject>still writing", "<inject> \n</inject>", "</inject> nothing opened"]) expect(btwDraft(none)).toBeUndefined();
	});

	/** Asks a side question of `omp` and has it answered `reply`: the conversation's id. */
	async function answered(hostd: Hostd, omp: Awaited<ReturnType<typeof bridgedOmp19>>, reply: string): Promise<string> {
		const { btwId } = (await hostd.request("btw", { question: `Q${omp.btw.records.length + 1}` })).result as { btwId: string };
		const done = hostd.next(l => l.event === "btw_delta" && (l.data as Json).btwId === btwId && (l.data as Json).done === true);
		await omp.answerBtw(reply);
		await done;
		return btwId;
	}

	test("btwInject: what an answer drafted reaches the agent once, a steer while it works, a turn of its own when it rests (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		expect(hostd.lines.find(l => l.t === "hello")).toMatchObject({ caps: { btwInject: true, btwAside: true } });
		const draft = { customType: "btw-inject", content: "Fix the logout too.\nThen run the tests.", display: true, attribution: "user" };
		const steers = await answered(hostd, omp, "Easily.\n\n<inject>\nFix the logout too.\nThen run the tests.\n</inject>");
		omp.session.isStreaming = true;
		// Two devices at once, then a third while it waits in omp's queue, and one more once it landed.
		const send = () => hostd.request("btwInject", { btwId: steers, turn: 0 });
		expect((await Promise.all([send(), send()])).map(r => r.ok)).toEqual([true, true]);
		expect((await send()).ok).toBe(true);
		expect(omp.queue.steering).toEqual(["Fix the logout too.\nThen run the tests."]);
		omp.lands({ ...draft, content: omp.queue.steering.pop() });
		expect((await send()).ok).toBe(true);
		expect(omp.prompts).toEqual([draft]);

		// omp's promise lasts as long as the turn: the answer comes once the message is in the conversation.
		omp.session.isStreaming = false;
		const starts = await answered(hostd, omp, "<inject>Ship it.</inject>");
		expect((await hostd.request("btwInject", { btwId: starts, turn: 0 })).ok).toBe(true);
		expect(omp.branch.at(-1)).toMatchObject({ customType: "btw-inject", content: "Ship it." });
		expect(omp.prompts).toHaveLength(2);
	});

	test("btwInject: what omp drops comes back in its words and can be sent again; only the newest complete answer goes (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const btwId = await answered(hostd, omp, "<inject>Ship it.</inject>");
		omp.drops.push("Session switched");
		expect(await hostd.request("btwInject", { btwId, turn: 0 })).toMatchObject({ ok: false, error: { code: "omp_error", message: "Session switched" } });
		expect(await hostd.request("btwInject", { btwId, turn: 0 })).toMatchObject({ ok: true });
		expect(omp.branch).toHaveLength(1);

		const plain = await answered(hostd, omp, "It ships on Friday.");
		expect(await hostd.request("btwInject", { btwId: plain, turn: 0 })).toMatchObject({ ok: false, error: { code: "not_found" } });
		await hostd.request("btw", { btwId, question: "And then?" });
		expect(await hostd.request("btwInject", { btwId, turn: 0 })).toMatchObject({ ok: false, error: { code: "conflict" } });
		expect(await hostd.request("btwInject", { btwId, turn: 1 })).toMatchObject({ ok: false, error: { code: "conflict" } });
		expect(omp.prompts).toHaveLength(2);
	});

	test("btwInject: where omp's TUI offers to send the message, omp sends it (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		const older = await answered(hostd, omp, "<inject>One.</inject>");
		const newest = await answered(hostd, omp, "<inject>Two.</inject>");
		let keys = 0;
		omp.mode.handleBtwInjectKey = () => {
			keys++;
			omp.lands({ customType: "btw-inject", content: "Two.", attribution: "user" });
			return true;
		};
		expect((await hostd.request("btwInject", { btwId: newest, turn: 0 })).ok).toBe(true);
		expect([keys, omp.prompts.length]).toEqual([1, 0]);
		// omp's key would send the other one.
		expect((await hostd.request("btwInject", { btwId: older, turn: 0 })).ok).toBe(true);
		expect([keys, omp.prompts.map(p => p.content)]).toEqual([1, ["One."]]);
	});

	test("btw {aside}: while the agent works it is asked in the run's own side conversation, one answer at a time; once it rests it is a /btw (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		omp.session.isStreaming = true;
		const ask = async (question: string) => (await hostd.request("btw", { question, aside: true })).result;
		expect(await ask("Which port?")).toEqual({ btwId: "aside", turn: 0 });
		expect(await ask("And the host?")).toEqual({ btwId: "aside", turn: 0, queued: true });
		expect(omp.submitted).toEqual([]);
		const ends = (turn: number) => hostd.next(l => l.event === "btw_delta" && (l.data as Json).turn === turn && (l.data as Json).done === true);
		const [first, second] = [ends(0), ends(1)];
		await omp.answerBtw("7420.");
		expect((await first).data).toEqual({ btwId: "aside", turn: 0, text: "7420.", done: true });
		await omp.answerBtw(new Error("provider down"));
		expect((await second).data).toMatchObject({ turn: 1, done: true, error: expect.stringContaining("provider down") });
		// omp replays the answered turn alone: what it streams next is still the third turn's.
		expect(await ask("Which user?")).toEqual({ btwId: "aside", turn: 2 });
		const third = ends(2);
		await omp.answerBtw("The bot one.");
		await third;
		expect(hostd.events("btw_delta").filter(d => d.turn === 2 && !d.done).map(d => d.text).join("")).toBe("The bot one.");
		expect(hostd.events("btw_delta").filter(d => d.turn === 1).at(-1)).toMatchObject({ done: true });

		// The run ended while the question was on its way: omp gave it to the agent.
		omp.span.ended = true;
		expect(await ask("One more?")).toEqual({ btwId: "", turn: 0, toAgent: true });
		omp.session.isStreaming = false;
		expect(await ask("What is this?")).toEqual({ btwId: "t2", turn: 0 });
		expect(omp.submitted.at(-1)).toEqual(["/btw What is this?", 0]);
	});

	test("btwCancel: an aside has no panel in omp's TUI, so its history sheet opens for the cancel and closes again (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		omp.session.isStreaming = true;
		await hostd.request("btw", { question: "Which port?", aside: true });
		expect((await hostd.request("btwCancel", { btwId: "aside" })).ok).toBe(true);
		expect(hostd.events("btw_delta").at(-1)).toMatchObject({ btwId: "aside", turn: 0, done: true, error: "cancelled" });
		expect([omp.submitted.at(-1), omp.overlays.length]).toEqual([["/btw", 0], 0]);
	});

	test("a wait for the user reports the overlay omp shows", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd);
		omp.overlays.push(node("overlay", {}, [node("col", {}, [node("text", { spans: [{ t: "Console " }, { t: "./install.sh" }] }), node("ansi", { text: "Continue? [y/N] " })])]));
		// The bridge reports a wait 1.5 s after it began (its grace timer, on fake time here); the
		// socket stays real I/O, so the test waits on the frame hostd receives.
		jest.useFakeTimers();
		const answer = Promise.withResolvers<string>();
		const waited = omp.session.waitForUser(() => answer.promise);
		const shown = hostd.next(l => l.event === "state" && (l.data as Json).userWait !== undefined);
		jest.advanceTimersByTime(1_700);
		expect(((await shown).data as Json).userWait).toMatchObject({ text: "Console ./install.sh\nContinue? [y/N]" });
		jest.useRealTimers();
		answer.resolve("y");
		await waited;
	});

	test("omp's question about a changed default is hostd's to answer too; answered in the terminal, it is taken back (2.13.0)", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp19(hostd, 10);
		await hostd.request("liveSubscribe");
		/** omp 19.8.14's page (`ui/setup/scenes/changed-default.tsx`) in the frame of its setup wizard. */
		const picked: string[] = [];
		const page = (name: string) => {
			const role = (part: string) => ({ role: `omp.setup.changed-default${part}` });
			const card = (key: string, term: Json) => ({ ...node("col", { ...role(".card"), term }, [node("text", { text: String(term.tag) })]), key: () => key, handlers: { onAction: (act: string) => picked.push(`${name} ${key} ${act}`) } });
			const body = node("col", role(""), [
				node("col", role(".intro"), [node("text", { ...role(".title"), spans: [{ s: "strong", t: `${name} has a new default` }] }), node("text", { spans: [{ s: "muted", t: "What happens to a message you send while omp is working." }] })]),
				node("text", { ...role(".why"), spans: [{ s: "strong", t: "Why try it? " }, { t: "Every message reaches the task right away." }] }),
				node("row", role(".cards"), [
					card("keep", { tag: "Your setting", value: "Answer aside", detail: "omp answers on the side." }),
					card("new", { tag: "New default (was Answer aside)", value: "Steer the task", detail: "Your message goes straight into the task." }),
				]),
				node("row", role(".foot"), [node("text", { text: "You can change this any time in /settings." })]),
			]);
			return node("overlay", { size: "full", role: "omp.app.screen", page: { role: "omp.app.setup" } }, [node("col", { role: "omp.setup" }, [node("col", { role: "omp.setup.scene" }, [node("row", { role: "omp.setup.head" }), node("col", { role: "omp.setup.body" }, [body])])])]);
		};
		const live = (t: string) => hostd.lines.filter(l => l.t === "live" && (l.f as Json).t === t).map(l => l.f as Json);
		const asked = async (n: number): Promise<Json> => {
			await until(() => live("ui-request").length === n);
			return live("ui-request")[n - 1]!.request as Json;
		};
		omp.overlays.push(page("Steering target"));
		const first = await asked(1);
		expect(first).toEqual({
			kind: "select",
			reqId: first.reqId,
			title: "Steering target has a new default\nWhat happens to a message you send while omp is working.\nWhy try it? Every message reaches the task right away.",
			options: [
				{ label: "Keep my setting: Answer aside", description: "omp answers on the side." },
				{ label: "Try the new default: Steer the task", description: "Your message goes straight into the task." },
			],
			initialIndex: 0,
		});
		await hostd.request("uiResponse", { reqId: first.reqId, value: "Try the new default: Steer the task" });
		expect(picked).toEqual(["Steering target new confirm"]);
		// The next one, which hostd dismisses: the user's setting stays, as with Esc.
		omp.overlays[0] = page("Theme");
		const second = await asked(2);
		await hostd.request("uiResponse", { reqId: second.reqId, value: null });
		expect(picked.at(-1)).toBe("Theme keep confirm");
		// One answered in the terminal is over in TeleFlock as well.
		omp.overlays[0] = page("Fold");
		const third = await asked(3);
		omp.overlays.pop();
		await until(() => live("ui-request-end").some(f => f.reqId === third.reqId));
		expect([picked.length, live("ui-request").length]).toEqual([2, 3]);
	});
});

describe("the TUI operations on omp ≤ 19.1 (pi-tui)", () => {
	test("slash finds the composer through ctx.ui.custom and keeps the draft", async () => {
		const hostd = await startHostd();
		process.env.TF_BRIDGE_SOCK = hostd.sock;
		const editor = {
			text: "my draft",
			pendingImages: [{ img: 1 }] as unknown[],
			submitted: [] as string[],
			getText() {
				return this.text;
			},
			setText(t: string) {
				this.text = t;
			},
			async onSubmit(t: string) {
				this.submitted.push(t);
				this.text = "";
			},
		};
		const tui = { children: [{ children: [editor] }], getFocused: () => editor, setFocus: () => {} };
		const sm = { getSessionId: () => "S18", getSessionFile: () => undefined, getLeafId: () => null, getEntries: () => [], getBranch: () => [], getCwd: () => "/w", getArtifactsDir: () => null, getEntry: () => undefined, isSessionOnDisk: () => false };
		const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
		const ctx: Json = {
			mode: "tui",
			hasUI: true,
			ui: {
				setStatus: () => {},
				notify: () => {},
				theme: { fg: (_c: string, t: string) => t },
				custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (v: unknown) => void) => unknown) => {
					const { promise, resolve } = Promise.withResolvers<unknown>();
					factory(tui, {}, {}, resolve);
					return promise;
				},
			},
			cwd: "/w",
			sessionManager: sm,
			agent: { kind: "main", id: "Main", name: "main", depth: 0 },
			model: { provider: "openai", id: "gpt-6" },
			isIdle: () => true,
			getContextUsage: () => undefined,
			setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
			clearTimer: (t: Timer) => clearInterval(t),
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
			abort: () => {},
			hasPendingMessages: () => false,
			getPendingPlanReview: () => undefined,
		};
		const pi = {
			pi: { VERSION: "19.0.1" },
			logger: { debug: () => {} },
			events: { on: () => () => {}, emit: () => {} },
			on(name: string, fn: (e: Json, c: object) => unknown) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			registerCommand() {},
			getServiceTiers: () => ({}),
			getThinkingLevel: () => "low",
			getSessionName: () => undefined,
			getCommands: () => [],
			sendUserMessage() {},
		};
		await teleflockBridge(pi as never);
		(handlers.get("session_start") ?? []).forEach(fn => fn({ type: "session_start" }, ctx));
		cleanups.push(() => (handlers.get("session_shutdown") ?? []).forEach(fn => fn({ type: "session_shutdown" }, ctx)));
		await until(() => hostd.lines.some(l => l.t === "hello"), 5_000);
		expect((await hostd.request("slash", { command: "/export /tmp/x.html" })).result).toEqual({ settled: true });
		expect(editor.submitted).toEqual(["/export /tmp/x.html"]);
		expect([editor.text, editor.pendingImages]).toEqual(["my draft", [{ img: 1 }]]);
	});
});
