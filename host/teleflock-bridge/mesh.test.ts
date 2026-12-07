// Tests for the bridge's 2.9.0 agent mesh (`caps.mesh`, docs/bridge-protocol.md "Bridge 2.9.0"):
// omp's roster read through its `agent://peers` handler (omp 19.4's JSON, omp 19.3's Markdown),
// whether this omp is in the room (a send to pid 0 past the IRC tap), the `mesh` event against a
// fake hostd, and the `fromLabel` an `irc` leg from another instance carries.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { installIrcTap, ircLegOf, type IrcLeg, type MeshKit, type MeshRoom, meshRoom, meshRosterOf, readMesh } from "./teleflock-bridge";

type Json = Record<string, unknown>;

const SLOT = Symbol.for("teleflock.bridge.slot");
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

/** Polls `pred`: the fake hostd's lines arrive over a socket, so there is no event to await. */
async function until(pred: () => boolean, ms = 5_000): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await Bun.sleep(5);
	}
}

/** A roster row as omp 19.4.8's `agent://peers?json` lists it (`peerJson`). */
const ROW = {
	pid: 5894,
	project: "/home/u/code/app",
	cwd: "/home/u/code/app/web",
	sessionId: "01JSESSION5894",
	sessionFile: "/home/u/.omp/agent/sessions/app/5894.jsonl",
	status: "running",
	lastActivity: 1_793_568_124_000,
	title: "UI rework",
	agents: [{ id: "Scout", status: "idle", sessionFile: "/home/u/.omp/agent/sessions/app/5894/Scout.jsonl" }],
};

type MeshState = { state: "none" | "out" | "in" };

/**
 * A class shaped like omp's IRC bus for the mesh probe: a send to another instance (`<pid>`, not
 * local) goes the way omp 19.4.8's `#deliver` sends it, per `mesh`: `none` (no `agentMesh()`:
 * unknown agent), `out` (not connected), `in` (in the room: pid 0 is nobody).
 */
function meshBusClass(mesh: MeshState) {
	return class IrcBus {
		sent: Json[] = [];
		async send(msg: Json): Promise<Json> {
			this.sent.push(msg);
			await Promise.resolve();
			const to = String(msg.to);
			if (!/^\d+$/.test(to)) return { to, outcome: "injected" };
			if (mesh.state === "none") return { to, outcome: "failed", error: `Unknown agent "${to}" — check the subagent roster or read history:// for known peers.` };
			if (mesh.state === "out") return { to, outcome: "failed", error: "Not connected to the agent mesh." };
			return { to, outcome: "failed", error: `No live omp instance with pid ${to}.` };
		}
	};
}

describe("omp's roster (agent://peers?all&json)", () => {
	test("omp 19.4's JSON: every field it lists, nulls left out, subagents; omp 19.3's Markdown: pid, status, title, project", () => {
		const json = JSON.stringify([ROW, { pid: 6001, project: "/srv/ops", cwd: null, sessionId: null, sessionFile: null, status: "idle", lastActivity: null, title: null, agents: [] }], null, 2);
		expect(meshRosterOf(json)).toEqual([
			{
				pid: 5894,
				title: "UI rework",
				sessionId: "01JSESSION5894",
				sessionFile: "/home/u/.omp/agent/sessions/app/5894.jsonl",
				cwd: "/home/u/code/app/web",
				project: "/home/u/code/app",
				status: "running",
				lastActivity: 1_793_568_124_000,
				subagents: [{ id: "Scout", status: "idle", sessionFile: "/home/u/.omp/agent/sessions/app/5894/Scout.jsonl" }],
			},
			{ pid: 6001, project: "/srv/ops", status: "idle" },
		]);
		const markdown = "## /home/u/code/app (this project)\n- agent://5894 (running): UI rework\n- agent://6010 (idle)\n\n## /srv/ops\n- agent://6001 (parked): Nightly report\n\nRead agent://<pid>/<id> for a subagent's output; write agent://<pid> to message its main agent.\n";
		expect(meshRosterOf(markdown)).toEqual([
			{ pid: 5894, status: "running", title: "UI rework", project: "/home/u/code/app" },
			{ pid: 6010, status: "idle", project: "/home/u/code/app" },
			{ pid: 6001, status: "parked", title: "Nightly report", project: "/srv/ops" },
		]);
		// No other instance; anything that is not a roster.
		expect(meshRosterOf("No other omp instances.\n")).toEqual([]);
		expect(meshRosterOf("[]\n")).toEqual([]);
		expect(meshRosterOf('{"pid": 1}')).toEqual([]);
		expect(meshRosterOf("[not json")).toBeUndefined();
		expect(meshRosterOf(undefined)).toBeUndefined();
	});
});

describe("is this omp in the room", () => {
	test("a send to pid 0 tells, in omp's words: in the room, not connected, no mesh in the session", async () => {
		const mesh: MeshState = { state: "in" };
		const bus = new (meshBusClass(mesh))();
		expect(await meshRoom(bus)).toEqual({ in: "joined" });
		mesh.state = "out";
		expect(await meshRoom(bus)).toEqual({
			in: "unjoined",
			note: "Not connected to the agent mesh. omp's daemon has no agents room (an older omp started it) or none runs. Restart the agent to try again.",
		});
		mesh.state = "none";
		expect(await meshRoom(bus)).toEqual({ in: "absent", note: "This omp session runs no agent mesh (omp joins it in its TUI and RPC modes)." });
		expect(bus.sent.map(m => [m.from, m.to])).toEqual([
			["Main", "0"],
			["Main", "0"],
			["Main", "0"],
		]);
		// An answer the bridge does not know says nothing.
		expect(await meshRoom({ send: async () => ({ to: "0", outcome: "failed", error: "something else" }) })).toBeUndefined();
		expect(await meshRoom({ send: async () => ({ to: "0", outcome: "injected" }) })).toBeUndefined();
		expect(await meshRoom({})).toBeUndefined();
	});

	test("the probe goes past the IRC tap: hostd hears no leg of it, the agents' own sends still go out", async () => {
		const Bus = meshBusClass({ state: "in" });
		const legs: IrcLeg[] = [];
		expect(installIrcTap(Bus.prototype, leg => legs.push(leg))).toBe(true);
		const bus = new Bus();
		expect(await meshRoom(bus)).toEqual({ in: "joined" });
		expect(legs).toEqual([]);
		await bus.send({ from: "Main", to: "Orch", body: "go" });
		expect(legs.map(l => [l.to, l.outcome ?? null])).toEqual([
			["Orch", null],
			["Orch", "injected"],
		]);
	});
});

describe("what the bridge reads of omp's mesh (readMesh)", () => {
	const kit = (o: { enabled?: boolean; roster?: Json[]; room?: MeshRoom | "none" }): MeshKit => ({
		enabled: () => o.enabled,
		roster: async () => (o.roster ? meshRosterOf(JSON.stringify(o.roster)) : undefined),
		room: o.room === "none" ? undefined : async () => (o.room === "none" ? undefined : o.room),
	});

	test("joined with the other instances, off, unavailable with omp's reason, unsupported, unknown", async () => {
		expect(await readMesh(kit({ enabled: true, roster: [ROW], room: { in: "joined" } }))).toMatchObject({ state: "joined", peers: [{ pid: 5894, title: "UI rework" }] });
		// Alone in the room.
		expect(await readMesh(kit({ enabled: true, roster: [], room: { in: "joined" } }))).toEqual({ state: "joined", peers: [] });
		// A roster row proves the room even when the probe can't tell.
		expect(await readMesh(kit({ enabled: true, roster: [ROW], room: "none" }))).toMatchObject({ state: "joined", peers: [{ pid: 5894 }] });
		expect(await readMesh(kit({ enabled: false, roster: [ROW], room: { in: "joined" } }))).toEqual({ state: "off", peers: [] });
		expect(await readMesh(kit({ enabled: true, roster: [], room: { in: "unjoined", note: "Not connected to the agent mesh." } }))).toEqual({
			state: "unavailable",
			note: "Not connected to the agent mesh.",
			peers: [],
		});
		expect(await readMesh(undefined)).toEqual({ state: "unsupported", peers: [] });
		expect(await readMesh(kit({ enabled: undefined, roster: undefined, room: "none" }))).toEqual({ state: "unknown", peers: [] });
	});
});

test("an irc leg from another instance carries omp's fromLabel", () => {
	const leg = ircLegOf({ from: "5894/Scout", fromLabel: "UI rework/Scout", to: "Main", body: "7420", localOnly: true }, { tag: "t", seq: 0 });
	expect(leg).toMatchObject({ id: "t.1", from: "5894/Scout", fromLabel: "UI rework/Scout", to: "Main", body: "7420" });
	expect(ircLegOf({ from: "Main", to: "5894", body: "hi" }, { tag: "t", seq: 0 })).not.toHaveProperty("fromLabel");
});

// ─── against a fake hostd ───────────────────────────────────────────────────────────────────────

async function startHostd() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-mesh-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ef".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let conn: net.Socket | undefined;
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
	let id = 0;
	return {
		sock,
		lines,
		events: (name: string) => lines.filter(l => l.t === "event" && l.event === name),
		/** A request and its `res`: control frames are ordered, so every event sent before it is in. */
		async request(op: string): Promise<Json> {
			const reqId = ++id;
			conn?.write(`${JSON.stringify({ t: "req", id: reqId, op, params: {} })}\n`);
			await until(() => lines.some(l => l.t === "res" && l.id === reqId));
			return lines.find(l => l.t === "res" && l.id === reqId)!;
		},
	};
}

/**
 * A fake omp 19.4 (rpc mode) whose root exports carry what the mesh reader uses: omp's `agent://`
 * handler (its `peers` resolution, gated by `task.crossInstance` as omp gates it), the setting's
 * handle and the live Settings, and the Agent Hub runtime holding the IRC bus. The bridge's ticks
 * run through `tick()` only.
 */
async function bridgedOmp(hostd: { sock: string; lines: Json[] }) {
	process.env.TF_BRIDGE_SOCK = hostd.sock;
	const store = { crossInstance: true };
	const cfgTaskCrossInstance = { get: (s: typeof store) => s.crossInstance };
	const roster: { rows: Json[] } = { rows: [ROW] };
	const mesh: MeshState = { state: "in" };
	const bus = new (meshBusClass(mesh))();
	class AgentProtocolHandler {
		async resolve(url: URL, context: { settings?: typeof store }) {
			const host = url.hostname;
			if (host !== "peers" || !context.settings || !cfgTaskCrossInstance.get(context.settings)) throw new Error(`Agent "${host}" not found`);
			return { url: url.href, content: `${JSON.stringify(mesh.state === "in" ? roster.rows : [], null, 2)}\n`, contentType: "application/json" };
		}
	}
	const sm = {
		getSessionId: () => "S1",
		getSessionFile: () => "/tmp/S1.jsonl",
		getLeafId: () => null,
		getEntries: () => [],
		getBranch: () => [],
		getCwd: () => "/w",
		getArtifactsDir: () => null,
		getEntry: () => undefined,
		isSessionOnDisk: () => true,
	};
	const session = { isStreaming: false, sessionManager: sm, agent: { state: { messages: [] as unknown[] } }, subscribe: () => () => {} };
	const refs: Record<string, Json> = { Main: { id: "Main", kind: "main", status: "idle", session, sessionFile: "/tmp/S1.jsonl" } };
	const registry = { get: (id: string) => refs[id], list: () => Object.values(refs), onChange: () => () => {} };
	const ns: Json = {
		VERSION: "19.4.8",
		AgentRegistry: class {
			static global() {
				return registry;
			}
		},
		Settings: { instance: store },
		cfgTaskCrossInstance,
		AgentProtocolHandler,
		createAgentHubRuntime: () => ({ irc: bus }),
	};
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const ticks: Array<() => void> = [];
	const ctx: Json = {
		mode: "rpc",
		hasUI: false,
		cwd: "/w",
		sessionManager: sm,
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		model: undefined,
		isIdle: () => true,
		getContextUsage: () => undefined,
		setInterval: (fn: () => void) => {
			ticks.push(fn);
			return undefined;
		},
		clearTimer: () => {},
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		abort: () => {},
		hasPendingMessages: () => false,
		getPendingPlanReview: () => undefined,
	};
	const field = (type: string) => {
		const f: Json = { type };
		f.optional = () => f;
		f.describe = () => f;
		return f;
	};
	const pi = {
		pi: ns,
		zod: { object: (shape: Json) => ({ type: "object", shape }), string: () => field("string"), enum: () => field("enum") },
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on(name: string, fn: (e: Json, c: object) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		registerCommand() {},
		registerTool() {},
		getServiceTiers: () => ({}),
		getThinkingLevel: () => "low",
		getSessionName: () => undefined,
		getCommands: () => [],
		sendUserMessage() {},
		sendMessage() {},
	};
	const fire = (name: string, event: Json = { type: name }) => (handlers.get(name) ?? []).map(fn => fn(event, ctx));
	await teleflockBridge(pi as never);
	fire("session_start");
	cleanups.push(() => fire("session_shutdown"));
	await until(() => hostd.lines.some(l => l.t === "hello"));
	return { store, roster, mesh, bus, tick: () => ticks.at(-1)?.() };
}

describe("the mesh event (caps.mesh) against a fake hostd", () => {
	test("hello says caps.mesh; where this omp stands goes out at the first tick, then each change read every other tick", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp(hostd);
		expect((hostd.lines.find(l => l.t === "hello")!.caps as Json).mesh).toBe(true);
		const meshes = () => hostd.events("mesh").map(e => e.data as Json);
		omp.tick();
		await until(() => meshes().length === 1);
		expect(hostd.events("mesh")[0]!.sessionId).toBe("S1");
		expect(meshes()[0]).toMatchObject({ state: "joined", peers: [{ pid: 5894, title: "UI rework", sessionId: "01JSESSION5894", subagents: [{ id: "Scout" }] }] });
		// Another instance joins: read at the second tick from the last reading, not at the first.
		omp.roster.rows = [ROW, { pid: 6001, project: "/srv/ops", status: "idle", title: "Nightly report", agents: [] }];
		omp.tick();
		await hostd.request("ping");
		expect(meshes()).toHaveLength(1);
		omp.tick();
		await until(() => meshes().length === 2);
		expect(meshes()[1]!.peers).toHaveLength(2);
		// Nothing changed: no event.
		omp.tick();
		omp.tick();
		await hostd.request("ping");
		expect(meshes()).toHaveLength(2);
		// The user turns cross-instance messaging off.
		omp.store.crossInstance = false;
		omp.tick();
		omp.tick();
		await until(() => meshes().length === 3);
		expect(meshes()[2]).toEqual({ state: "off", peers: [] });
		// On again, but omp lost its daemon's room.
		omp.store.crossInstance = true;
		omp.mesh.state = "out";
		omp.tick();
		omp.tick();
		await until(() => meshes().length === 4);
		expect(meshes()[3]).toEqual({
			state: "unavailable",
			note: "Not connected to the agent mesh. omp's daemon has no agents room (an older omp started it) or none runs. Restart the agent to try again.",
			peers: [],
		});
		// No probe reached hostd as an agent's message.
		expect(hostd.events("irc")).toEqual([]);
	});
});
