#!/usr/bin/env bun
/**
 * Agent mesh lab driver (architecture §3.34, docs/bridge-protocol.md "Agent mesh (`caps.mesh`)"):
 * plays the TeleFlock app against the lab tf-hostd (setup.sh) through `tf-hostd attach`, with three
 * agents hostd starts on the real omp and the working tree's bridge, the mock provider scripting
 * their turns (mock.ts):
 *
 *   start    alpha (work/api), bravo (work/web) and charlie (work/offline, whose project turns omp's
 *            `task.crossInstance` off) run the lab's pinned omp with the tree's bridge; each is renamed
 *            (`agent.rename`: omp's session title, which omp's roster shows in place of the pid)
 *   daemon   the omp daemon whose `agents` room they share is the lab's: one `omp
 *            __omp_worker_daemon` with the lab's environment, listening under the lab's HOME
 *   states   `host.agentMesh`: alpha and bravo in the mesh (`joined`), charlie `off`, every
 *            instance in the room a TeleFlock agent of the lab; `HostInfo.agentMesh.joined` 2
 *   ask      alpha writes bravo's main agent (`agent://<pid>`), bravo answers: each session's log
 *            (`session.agentChat`) holds the two messages once, by omp's address, and its `peers`
 *            name the other instance (TeleFlock agent, session, title); alpha's transcript rows
 *            carry omp's name of bravo (`IrcMessage.peerLabel`); `host.agentMesh` holds each once
 *            between the two instances; receipts as omp's transcripts hold them (`woken`);
 *            `HostInfo.agentMesh.count` follows
 *   busy     alpha writes bravo while bravo runs a 6 s command: omp queues it (`injected`); once
 *            bravo's transcript has it, alpha's log and the view say `received`
 *   off      alpha writes charlie: not delivered (omp: no live omp instance with that pid); alpha's
 *            log still names charlie (hostd knows the pid from charlie's bridge)
 *   sub      bravo's subagent Scout finished; alpha writes it (`agent://<pid>/Scout`): woken, its
 *            answer comes back as omp's wake relay; both logs name the other end, the view joins
 *            the relay to the question
 *   restart  tf-hostd stopped; meanwhile probe.ts stands in on the bridge socket and records what the
 *            bridges say when they reconnect (`caps.mesh` in each hello, each `mesh` event: alpha
 *            and bravo `joined` with the other in the roster by title, charlie `off`); tf-hostd
 *            started again: the view, rebuilt from the session files, holds the same messages once
 *            each with omp's receipts (Scout's relay, of which no file holds the sender's end,
 *            `received`), the same names and states
 *   ended    bravo's omp exits (`agent.archive` with close): alpha's log still names bravo, the view
 *            keeps the messages, bravo is no longer a live instance
 *
 * Usage (inside the lab's network namespace; setup.sh prints the command):
 *   scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/mesh/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env [--out DIR]
 *   --out DIR   also writes the evidence there: the run's log (mesh-lab.log), `host.agentMesh` and
 *               the logs of alpha and bravo after each phase (JSON), what the bridges said to the
 *               probe, omp's own panes as text, the mock's log
 * Writes <logs>/drive-<time>.log. Exit 0: every check held; 2: a check failed; 1: error. The lab
 * keeps running (stop it with scripts/lab/stop <lab> --purge).
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync } from "node:fs";
import { sleep } from "bun";

/** The working tree's bridge version: the bridge this lab's agents load. */
const BRIDGE_VERSION = /const BRIDGE_VERSION = "([^"]+)"/.exec(readFileSync(`${import.meta.dir}/../../../host/teleflock-bridge/teleflock-bridge.ts`, "utf8"))?.[1] ?? "?";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { LAB, ROOT, REPO, HOSTD, HOSTD_LOG_FILTER, SESSION, RELAY_PORT, HOSTD_HOME, OMP, OMP_HOME, WORK_A, WORK_B, WORK_C, LOGS } = L as Record<string, string>;
if (!LAB || !HOSTD || !ROOT?.startsWith("/tmp/tf-lab-") || !HOSTD_HOME?.startsWith(ROOT) || process.env.TF_LAB !== LAB) {
	console.error("drive: run inside scripts/lab/run <lab> with --lab-env of that lab (setup.sh writes it)");
	process.exit(1);
}
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
/** The version of the omp the lab pinned (`omp --version` prints `omp/<version>`). */
const PINNED_OMP = Bun.spawnSync([OMP, "--version"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim().replace(/^omp\//, "");
const MODEL = "mock/lab-1";

const t0 = Date.now();
const logFile = `${LOGS}/drive-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.log`;
const failures: string[] = [];
let passed = 0;
function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(8)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
function check(ok: boolean, what: string, detail?: unknown): boolean {
	if (ok) {
		passed++;
		note("ok", what);
	} else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
	return ok;
}
async function until<T>(what: string, ms: number, probe: () => T | undefined | false | Promise<T | undefined | false>, every = 250): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${(ms / 1000).toFixed(0)}s waiting for ${what}`);
		await sleep(every);
	}
}
const soft = <T>(p: Promise<T>): Promise<T | undefined> => p.catch((e) => (note("wait", String(e)), undefined));
const evidence = (name: string, value: unknown) => {
	if (!OUT) return;
	mkdirSync(OUT, { recursive: true });
	Bun.write(`${OUT}/${name}`, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};

// ── what the app holds of one agent session ─────────────────────────────────────────────────────
class Session {
	items = new Map<string, Json>();
	order: string[] = [];
	meta: Json = {};
	opening = true;
	buffered: Json[] = [];
	apply(ev: Json): void {
		if (this.opening) {
			this.buffered.push(ev);
			return;
		}
		switch (ev.k) {
			case "reset":
				this.load(ev.snapshot ?? {});
				break;
			case "meta":
				this.meta = ev.meta ?? this.meta;
				break;
			case "upsert":
				if (!this.items.has(ev.item.id)) this.order.push(ev.item.id);
				this.items.set(ev.item.id, ev.item);
				break;
			case "append": {
				const it = this.items.get(ev.id);
				if (it) {
					const f = ev.field === "output" ? "output" : "text";
					it[f] = (it[f] ?? "") + ev.text;
				}
				break;
			}
			case "remove":
				this.items.delete(ev.id);
				this.order = this.order.filter((x) => x !== ev.id);
				break;
		}
	}
	load(snapshot: Json): void {
		this.meta = snapshot.meta ?? {};
		this.items.clear();
		this.order = [];
		for (const it of snapshot.items ?? []) {
			this.order.push(it.id);
			this.items.set(it.id, it);
		}
	}
	opened(snapshot: Json): void {
		this.load(snapshot);
		this.opening = false;
		for (const ev of this.buffered.splice(0)) this.apply(ev);
	}
	rows(): Json[] {
		return this.order.map((id) => this.items.get(id)!).filter(Boolean);
	}
}

// ── the app's link: `tf-hostd attach`, JSON lines ──────────────────────────────────────────────
class Link {
	readonly proc = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
	readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
	readonly welcome = Promise.withResolvers<void>();
	readonly sessions = new Map<string, Session>();
	nextId = 1;
	host: Json = { agents: [] };
	pinger?: Timer;
	constructor() {
		void this.read();
	}
	private async read(): Promise<void> {
		const decoder = new TextDecoder();
		let buf = "";
		try {
			for await (const chunk of this.proc.stdout) {
				buf += decoder.decode(chunk, { stream: true });
				for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					let m: Json;
					try {
						m = JSON.parse(line);
					} catch {
						continue;
					}
					this.on(m);
				}
			}
		} finally {
			for (const p of this.pending.values()) p.reject(new Error("link closed"));
			this.pending.clear();
		}
	}
	private on(m: Json): void {
		if (m.t === "welcome") this.welcome.resolve();
		else if (m.t === "snapshot") this.host = m.state;
		else if (m.t === "patch")
			for (const op of m.ops ?? []) {
				if (op.op === "info") this.host.info = op.info;
				if (op.op !== "agent") continue;
				this.host.agents = (this.host.agents ?? []).filter((a: Json) => a.id !== op.id);
				if (op.value) this.host.agents.push(op.value);
			}
		else if (m.t === "session") this.sessions.get(m.agentId)?.apply(m.ev);
		else if (m.t === "res") {
			const p = this.pending.get(m.id);
			this.pending.delete(m.id);
			if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
			else p?.resolve(m.result);
		}
	}
	private send(msg: Json): void {
		this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
		this.proc.stdin.flush();
	}
	call(method: string, params: Json): Promise<Json> {
		const id = this.nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<Json>();
		this.pending.set(id, { resolve, reject });
		this.send({ t: "req", id, method, params });
		return promise;
	}
	async hello(): Promise<void> {
		this.send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.9.8", platform: "linux", device: "mesh-driver" }, herdrSession: SESSION });
		await Promise.race([this.welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
		this.pinger = setInterval(() => this.send({ t: "ping", ts: Date.now() }), 10_000);
	}
	async open(agentId: string): Promise<Session> {
		const session = new Session();
		this.sessions.set(agentId, session);
		session.opened(await this.call("session.open", { agentId, limit: 200 }));
		return session;
	}
	agent(id: string): Json {
		return (this.host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	}
	async close(): Promise<void> {
		clearInterval(this.pinger);
		try {
			this.send({ t: "bye" });
			this.proc.stdin.end();
		} catch {}
		await Promise.race([this.proc.exited, sleep(15_000)]);
	}
}

// ── the lab's processes ─────────────────────────────────────────────────────────────────────────
function proc(pid: number): { argv: string[]; env: string[] } {
	try {
		return {
			argv: readFileSync(`/proc/${pid}/cmdline`).toString().split("\0").filter(Boolean),
			env: readFileSync(`/proc/${pid}/environ`).toString().split("\0"),
		};
	} catch {
		return { argv: [], env: [] };
	}
}
const procGone = (pid: number) => !existsSync(`/proc/${pid}`);
const ofLab = (pid: number) => proc(pid).env.includes(`TF_LAB=${LAB}`);
function sh(...args: string[]): string {
	const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
	return r.stdout.toString() + r.stderr.toString();
}

/** omp's daemon of the lab: where its socket is (omp's `getDaemonDir`: $XDG_STATE_HOME/omp/run/daemon
 *  once $XDG_STATE_HOME/omp exists, else $HOME/.omp/run/daemon) and the processes listening on it
 *  (`ss` in the lab's network namespace: the lab's sockets only). */
function labDaemon(): { sock?: string; pids: number[] } {
	const sock = [`${process.env.XDG_STATE_HOME}/omp/run/daemon/daemon.sock`, `${OMP_HOME}/.omp/run/daemon/daemon.sock`].find(existsSync);
	if (!sock) return { pids: [] };
	const listing = sh("ss", "-xlpn");
	const pids = listing
		.split("\n")
		.filter((l) => l.includes(sock))
		.flatMap((l) => [...l.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])));
	return { sock, pids: [...new Set(pids)] };
}

// ── tf-hostd restart ────────────────────────────────────────────────────────────────────────────
function labHostd(pid: number): boolean {
	const { argv: a, env } = proc(pid);
	return a[0] === HOSTD && a.at(-1) === "daemon" && env.includes(`TF_LAB=${LAB}`) && env.includes(`TF_HOSTD_HOME=${HOSTD_HOME}`);
}
const lockPid = (): number => Number(readFileSync(`${HOSTD_HOME}/run/hostd.lock`, "utf8").trim()) || 0;
async function stopHostd(): Promise<number> {
	const pid = lockPid();
	if (!labHostd(pid)) throw new Error(`hostd.lock names pid ${pid}, which is not this lab's tf-hostd daemon (${proc(pid).argv.join(" ")})`);
	note("hostd", `stopping tf-hostd pid ${pid}: TERM`);
	process.kill(pid, "SIGTERM");
	if (!(await soft(until(`tf-hostd ${pid} to exit`, 20_000, () => procGone(pid))))) {
		if (!labHostd(pid)) throw new Error(`pid ${pid} is no longer the lab's tf-hostd; not signalling it again`);
		process.kill(pid, "SIGKILL");
		await until(`tf-hostd ${pid} to die`, 10_000, () => procGone(pid));
	}
	return pid;
}
async function startHostd(): Promise<number> {
	const out = Bun.file(`${LOGS}/hostd-restart.stderr`);
	// setsid: the daemon outlives this driver (scripts/lab/stop finds it by the lab's environment).
	const p = Bun.spawn(["setsid", "nohup", "env", `TF_HOSTD_LOG=${HOSTD_LOG_FILTER}`, HOSTD, "--relay-port", RELAY_PORT!, "daemon"], { stdin: "ignore", stdout: out, stderr: out });
	p.unref();
	const pid = await until("the new tf-hostd to take its lock", 30_000, () => {
		const pid = lockPid();
		return pid && labHostd(pid) ? pid : undefined;
	});
	await until("its client socket", 30_000, () => existsSync(`${HOSTD_HOME}/run/hostd.sock`));
	note("hostd", `tf-hostd started again: pid ${pid}`);
	return pid;
}
/** While tf-hostd is down: probe.ts stands in on the lab's bridge socket and records every frame the
 *  bridges send when they reconnect (every 5 s), until `done` holds for them. */
async function probeBridges(done: (frames: Json[]) => boolean): Promise<Json[]> {
	const file = `${LOGS}/probe-frames.jsonl`;
	const args = [`${REPO}/host/teleflock-bridge/probe.ts`, `${HOSTD_HOME}/run`, "--out", file];
	const probe = Bun.spawn(["bun", ...args], { stdin: "pipe", stdout: Bun.file(`${LOGS}/probe.out`), stderr: Bun.file(`${LOGS}/probe.err`) });
	const frames = () =>
		existsSync(file)
			? readFileSync(file, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Json)
			: [];
	try {
		return (await soft(until("the bridges' hellos and mesh events at probe.ts", 60_000, () => (done(frames()) ? frames() : undefined), 500))) ?? frames();
	} finally {
		// probe.ts runs until signalled: TERM only while the pid is still this probe (its argv).
		const a = proc(probe.pid).argv;
		if (/(^|\/)bun$/.test(a[0] ?? "") && JSON.stringify(a.slice(1)) === JSON.stringify(args)) {
			process.kill(probe.pid, "SIGTERM");
			await probe.exited;
		} else note("probe", `pid ${probe.pid} is no longer probe.ts (${a.join(" ") || "gone"}); not signalled`);
	}
}

// ── omp's own records ───────────────────────────────────────────────────────────────────────────
function entries(file: string): Json[] {
	if (!file || !existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.flatMap((l) => {
			try {
				return l ? [JSON.parse(l) as Json] : [];
			} catch {
				return [];
			}
		});
}
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((p) => (p?.type === "text" ? String(p.text ?? "") : "")).join("") : "";
}
/** Each `write agent://…` call in an omp session file, with what its result says: the receipts
 *  (omp's outcome per recipient) and omp's name of the recipient (`toLabel`). */
function ompSends(file: string): { path: string; content: string; receipts: Json[]; toLabel?: string; result: string }[] {
	const calls = new Map<string, Json>();
	const out: { path: string; content: string; receipts: Json[]; toLabel?: string; result: string }[] = [];
	for (const e of entries(file)) {
		const m = e.message;
		if (m?.role === "assistant")
			for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall" && String(b.arguments?.path ?? "").startsWith("agent://")) calls.set(b.id, b.arguments);
		if (m?.role === "toolResult" && calls.has(m.toolCallId)) {
			const args = calls.get(m.toolCallId)!;
			const msg = m.details?.message ?? {};
			out.push({ path: args.path, content: args.content, receipts: msg.receipts ?? [], toLabel: msg.toLabel, result: textOf(m.content) });
		}
	}
	return out;
}
/** The IRC messages an omp session file holds as delivered to it (`irc:incoming`): sender, omp's
 *  name of a sender in another instance (`fromLabel`), body. */
function ompInbound(file: string): Json[] {
	return entries(file)
		.map((e) => (e.customType === "irc:incoming" ? e : e.message?.customType === "irc:incoming" ? e.message : undefined))
		.filter(Boolean)
		.map((e) => e!.details ?? {});
}

// ── checks on the logs and the view ─────────────────────────────────────────────────────────────
const receipts = (m: Json | undefined) => (m?.receipts ?? []).map((r: Json) => `${r.to}:${r.outcome}`).join(" ");
const mesh = (msgs: Json[]) => msgs.filter((m) => String(m.text).includes("MESH "));
const one = (msgs: Json[], text: string) => msgs.filter((m) => String(m.text).includes(text));

function table(label: string, msgs: Json[]): void {
	note("log", `${label}:`);
	for (const m of msgs) {
		const flags = [m.broadcast && "broadcast", m.progress && "progress", m.wakeRelay && "wakeRelay", m.replyTo && `replyTo ${m.replyTo}`].filter(Boolean).join(", ");
		note("log", `  ${String(m.id).padEnd(5)} ${m.from} → ${m.to.join(", ")}${flags ? ` [${flags}]` : ""}: ${JSON.stringify(String(m.text).slice(0, 64))} {${receipts(m)}}`);
	}
}
function viewTable(view: Json): void {
	const who = (end: Json) => {
		const i = (view.instances ?? []).find((x: Json) => x.key === end.instance);
		return `${i?.title ?? end.instance}${end.agent === "Main" ? "" : `/${end.agent}`}`;
	};
	note("view", `host.agentMesh rev ${view.rev}, ${view.messages.length} message(s), ${view.instances.length} instance(s):`);
	for (const i of view.instances) note("view", `  instance ${i.title ?? "?"} (${i.key}): pid ${i.pid ?? "-"}, agent ${i.agentId ?? "-"}, ${i.mesh}${i.meshNote ? ` (${i.meshNote})` : ""}, status ${i.status ?? "-"}`);
	for (const m of view.messages) {
		const flags = [m.progress && "progress", m.wakeRelay && "wakeRelay", m.replyTo && `replyTo ${m.replyTo}`].filter(Boolean).join(", ");
		note("view", `  ${m.id}: ${who(m.from)} → ${who(m.to)}${flags ? ` [${flags}]` : ""}: ${JSON.stringify(String(m.text).slice(0, 60))} {${m.receipt.outcome}${m.receipt.error ? `: ${m.receipt.error}` : ""}}`);
	}
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────
interface Agent {
	name: string;
	title: string;
	id: string;
	pid: number;
	sessionId: string;
	sessionFile: string;
	session: Session;
}

async function main(): Promise<number> {
	note("setup", `agent mesh lab ${LAB}: hostd ${HOSTD}, omp ${OMP}, herdr session ${SESSION}`);
	let link = new Link();
	await link.hello();

	// ── start ──────────────────────────────────────────────────────────────────────────────────
	const startAgent = async (name: string, cwd: string): Promise<Agent> => {
		const started = await link.call("agent.start", { target: { kind: "cwd", cwd, label: `mesh-${name}` }, spec: { kind: "omp", name, model: MODEL, plan: false } });
		const id: string = started.agentId ?? (await until(`${name} on the board`, 120_000, () => (link.host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id));
		const a = await until(`${name}'s bridge to go live`, 180_000, () => (link.agent(id).omp?.link === "live" ? link.agent(id) : undefined));
		const exe = a.omp.pid ? readlinkSync(`/proc/${a.omp.pid}/exe`) : "";
		const connected = await until(`hostd.log to say ${name}'s bridge connected`, 15_000, () =>
			readFileSync(`${HOSTD_HOME}/hostd.log`, "utf8")
				.split("\n")
				.findLast((l) => l.includes("bridge connected") && l.includes(String(a.omp.sessionId))),
		).catch(() => "");
		check(!!PINNED_OMP && exe === OMP && String(a.omp.version).includes(PINNED_OMP) && connected.split(/\s+/).includes(`version=${BRIDGE_VERSION}`), `${name} runs the lab's omp ${PINNED_OMP} with the tree's bridge ${BRIDGE_VERSION}`, { exe, version: a.omp.version, connected });
		const title = `Mesh ${name}`;
		await link.call("agent.rename", { agentId: id, title });
		const session = await link.open(id);
		note("agent", `${name}: ${id} in pane ${a.paneId}, pid ${a.omp.pid}, session ${a.omp.sessionId}, cwd ${cwd}`);
		return { name, title, id, pid: a.omp.pid, sessionId: a.omp.sessionId, sessionFile: a.omp.sessionFile ?? "", session };
	};
	const alpha = await startAgent("alpha", WORK_A!);
	const bravo = await startAgent("bravo", WORK_B!);
	const charlie = await startAgent("charlie", WORK_C!);
	const agents = [alpha, bravo, charlie];
	const byKey = (key: string) => agents.find((a) => a.sessionId === key);

	/** The turn's closing line `MESH-LAB <what>` that came after `seen` in agent `a`'s session. */
	const turnEnd = async (a: Agent, what: string, seen: Set<string>, ms = 120_000): Promise<string> => {
		const row = await until(`${a.name}: "MESH-LAB ${what}"`, ms, () => a.session.rows().find((r) => !seen.has(r.id) && r.kind === "assistant" && !r.streaming && String(r.text ?? "").includes(`MESH-LAB ${what}`)));
		await soft(until(`${a.name} to settle`, 60_000, () => link.agent(a.id).state !== "working"));
		const line = String(row.text).split("\n").find((l: string) => l.includes("MESH-LAB"))!;
		note("turn", `${a.name}: ${line}`);
		return line;
	};
	const prompt = async (a: Agent, text: string): Promise<void> => {
		note("prompt", `${a.name}: ${text}`);
		await link.call("agent.prompt", { agentId: a.id, text, images: [], delivery: "auto" });
	};
	const seenOf = (a: Agent) => new Set(a.session.order);
	for (const a of agents) {
		const seen = seenOf(a);
		await prompt(a, `MESH-ROLE ${a.name}: you are ${a.name} of the agent mesh lab.`);
		await turnEnd(a, `${a.name} ready`, seen);
	}
	for (const a of agents) a.sessionFile = link.agent(a.id).omp?.sessionFile ?? a.sessionFile;

	// ── daemon ─────────────────────────────────────────────────────────────────────────────────
	const daemon = await until("omp's daemon of the lab", 30_000, () => {
		const d = labDaemon();
		return d.pids.length ? d : undefined;
	}).catch(() => labDaemon());
	const dProc = daemon.pids.map((pid) => ({ pid, ...proc(pid) }));
	note("daemon", `socket ${daemon.sock}; ${dProc.map((d) => `pid ${d.pid}: ${d.argv.join(" ")}`).join("; ") || "no process listens"}`);
	check(
		!!daemon.sock?.startsWith(`${ROOT}/`) && dProc.length === 1 && dProc[0]!.argv[0] === OMP && dProc[0]!.argv[1] === "__omp_worker_daemon" && dProc[0]!.env.includes(`TF_LAB=${LAB}`) && dProc[0]!.env.includes(`HOME=${OMP_HOME}`),
		"one omp daemon serves the lab: the lab's omp (`__omp_worker_daemon`), the lab's environment, its socket under the lab's HOME",
		{ sock: daemon.sock, procs: dProc.map((d) => d.argv) },
	);

	// ── states ─────────────────────────────────────────────────────────────────────────────────
	const view = () => link.call("host.agentMesh", {});
	const instanceOf = (v: Json, a: Agent) => (v.instances ?? []).find((i: Json) => i.agentId === a.id);
	const states = await until("alpha and bravo joined, charlie off", 60_000, async () => {
		const v = await view();
		return instanceOf(v, alpha)?.mesh === "joined" && instanceOf(v, bravo)?.mesh === "joined" && instanceOf(v, charlie)?.mesh === "off" ? v : undefined;
	}).catch(view);
	viewTable(states);
	evidence("view-0-states.json", states);
	check(instanceOf(states, alpha)?.mesh === "joined" && instanceOf(states, bravo)?.mesh === "joined", "host.agentMesh: alpha and bravo are in the mesh (joined)", agents.map((a) => instanceOf(states, a)?.mesh));
	check(instanceOf(states, charlie)?.mesh === "off", "host.agentMesh: charlie, whose project turns task.crossInstance off, is off", instanceOf(states, charlie));
	check(
		agents.every((a) => instanceOf(states, a)?.title === a.title && instanceOf(states, a)?.pid === a.pid && instanceOf(states, a)?.key === a.sessionId),
		"…each by its title, pid and omp session",
		states.instances,
	);
	const foreign = (states.instances ?? []).filter((i: Json) => !i.agentId);
	check(foreign.length === 0 && (states.instances ?? []).every((i: Json) => !i.pid || ofLab(i.pid)), "every instance in the room is an omp of the lab (no omp outside it joined)", foreign);
	check(!!instanceOf(states, alpha)?.status && !!instanceOf(states, bravo)?.status, "alpha's and bravo's roster status comes from the other's roster (each is in the other's roster)", agents.map((a) => instanceOf(states, a)?.status));
	const info = await until("HostInfo.agentMesh to count 2 joined", 10_000, () => (link.host.info?.agentMesh?.joined === 2 ? link.host.info.agentMesh : undefined)).catch(() => link.host.info?.agentMesh);
	check(info?.joined === 2, "HostInfo.agentMesh: 2 TeleFlock agents in the mesh", info);

	/** Both logs and the view, once every message `want` names is there and settled. */
	const chat = (a: Agent) => link.call("session.agentChat", { agentId: a.id });
	const settled = (msgs: Json[], texts: string[]) => texts.every((t) => one(msgs, t).length >= 1 && one(msgs, t).every((m) => (m.receipts ?? []).every((r: Json) => r.outcome !== "pending")));
	const snapshot = async (label: string, aTexts: string[], bTexts: string[]) => {
		const [la, lb] = await Promise.all([
			until(`alpha's log to hold ${aTexts.length} settled message(s)`, 60_000, async () => {
				const l = await chat(alpha);
				return settled(l.messages, aTexts) ? l : undefined;
			}).catch(() => chat(alpha)),
			until(`bravo's log to hold ${bTexts.length} settled message(s)`, 60_000, async () => {
				const l = await chat(bravo);
				return settled(l.messages, bTexts) ? l : undefined;
			}).catch(() => chat(bravo)),
		]);
		const v = await view();
		table(`alpha's log (${label})`, mesh(la.messages));
		table(`bravo's log (${label})`, mesh(lb.messages));
		viewTable(v);
		evidence(`alpha-log-${label}.json`, la);
		evidence(`bravo-log-${label}.json`, lb);
		evidence(`view-${label}.json`, v);
		return { la, lb, v };
	};
	const peer = (log: Json, address: string) => (log.peers ?? []).find((p: Json) => p.address === address);
	const named = (p: Json | undefined, a: Agent, subagent?: string) => !!p && p.pid === a.pid && p.agentId === a.id && p.sessionId === a.sessionId && p.title === a.title && p.subagent === subagent;
	const viewMsg = (v: Json, text: string) => (v.messages ?? []).filter((m: Json) => String(m.text).includes(text));
	const ends = (m: Json | undefined, from: [Agent, string], to: [Agent, string]) => !!m && m.from.instance === from[0].sessionId && m.from.agent === from[1] && m.to.instance === to[0].sessionId && m.to.agent === to[1];
	/** omp's outcome of the send whose body holds `text`, from the sender's own transcript. */
	const ompOutcome = (a: Agent, text: string) => ompSends(a.sessionFile).find((s) => s.content.includes(text));
	/** The session feed's IRC rows of agent `a` whose text holds `text`: its sends (`tool` rows,
	 *  view `irc`) and what reached it (`irc` rows), as the transcript's bubbles show them. */
	const ircRows = (a: Agent, text: string) =>
		a.session
			.rows()
			.map((r) => (r.kind === "irc" ? r.message : r.kind === "tool" && r.view?.type === "irc" ? r.view : undefined))
			.filter((m) => m && String(m.text ?? "").includes(text));

	// ── ask ────────────────────────────────────────────────────────────────────────────────────
	const Q = "MESH alpha→bravo: Which port";
	const R = "MESH bravo→alpha: The web client";
	{
		const [sa, sb] = [seenOf(alpha), seenOf(bravo)];
		await prompt(alpha, `MESH-ASK ${bravo.pid}: ask bravo which port the web client uses.`);
		await turnEnd(alpha, "alpha asked bravo", sa);
		await turnEnd(bravo, "bravo answered", sb);
		await turnEnd(alpha, "alpha got the answer", sa);
	}
	let { la, lb, v } = await snapshot("1-ask", [Q, R], [Q, R]);
	const pidA = String(alpha.pid);
	const pidB = String(bravo.pid);
	{
		const [q, r] = [one(la.messages, Q), one(la.messages, R)];
		const omp = ompOutcome(alpha, Q);
		note("omp", `alpha's transcript: write ${omp?.path} → ${JSON.stringify(omp?.receipts)} (toLabel ${omp?.toLabel}): ${JSON.stringify(omp?.result)}`);
		check(q.length === 1 && q[0].from === "Main" && JSON.stringify(q[0].to) === JSON.stringify([pidB]), "alpha's log: its question once, Main → bravo's pid", q.map((m) => `${m.from}→${m.to}`));
		check(r.length === 1 && r[0].from === pidB && JSON.stringify(r[0].to) === JSON.stringify(["Main"]), "alpha's log: bravo's answer once, bravo's pid → Main", r.map((m) => `${m.from}→${m.to}`));
		check(!!omp && q[0]?.receipts?.length === 1 && q[0].receipts[0].outcome === omp.receipts[0]?.outcome && omp.receipts[0]?.outcome === "woken", "…its receipt is omp's own (alpha's transcript: woken: bravo was idle)", { hostd: receipts(q[0]), omp: omp?.receipts });
		check(named(peer(la, pidB), bravo), "alpha's log names bravo's pid: bravo's agent, session and title (AgentChatLog.peers)", peer(la, pidB));
		check(omp?.toLabel === bravo.title, "…the title omp itself names bravo by (toLabel of alpha's write)", omp?.toLabel);
		const inbound = ompInbound(alpha.sessionFile).find((d) => String(d.message ?? "").includes(R));
		check(inbound?.from === pidB && inbound?.fromLabel === bravo.title, "…and omp's record of the answer in alpha's transcript: from bravo's pid, fromLabel bravo's title", inbound);
		const [sent, got] = [ircRows(alpha, Q)[0], ircRows(alpha, R)[0]];
		check(sent?.peer === pidB && sent?.peerLabel === bravo.title && got?.peer === pidB && got?.peerLabel === bravo.title, "alpha's transcript rows (the session feed): the bubbles of the question and the answer carry bravo's pid and omp's name of it (IrcMessage.peerLabel)", { sent, got });
	}
	{
		const [q, r] = [one(lb.messages, Q), one(lb.messages, R)];
		const omp = ompOutcome(bravo, R);
		check(q.length === 1 && q[0].from === pidA && JSON.stringify(q[0].to) === JSON.stringify(["Main"]), "bravo's log: alpha's question once, alpha's pid → Main", q.map((m) => `${m.from}→${m.to}`));
		check(r.length === 1 && r[0].from === "Main" && JSON.stringify(r[0].to) === JSON.stringify([pidA]), "bravo's log: its answer once, Main → alpha's pid", r.map((m) => `${m.from}→${m.to}`));
		check(!!omp && r[0]?.receipts?.[0]?.outcome === omp.receipts[0]?.outcome && omp.receipts[0]?.outcome === "woken", "…its receipt is omp's own (bravo's transcript: woken: alpha was idle again)", { hostd: receipts(r[0]), omp: omp?.receipts });
		check(named(peer(lb, pidA), alpha), "bravo's log names alpha's pid: alpha's agent, session and title", peer(lb, pidA));
	}
	{
		const [q, r] = [viewMsg(v, Q), viewMsg(v, R)];
		check(q.length === 1 && ends(q[0], [alpha, "Main"], [bravo, "Main"]) && q[0].receipt.outcome === "woken", "host.agentMesh: the question once, alpha → bravo, woken", q);
		check(r.length === 1 && ends(r[0], [bravo, "Main"], [alpha, "Main"]) && r[0].receipt.outcome === "woken", "host.agentMesh: the answer once, bravo → alpha, woken", r);
		check(mesh(v.messages).length === 2 && q[0]?.at <= r[0]?.at, "…and nothing else, oldest first", mesh(v.messages).map((m: Json) => m.text));
		const count = await until("HostInfo.agentMesh.count to follow", 10_000, () => (link.host.info?.agentMesh?.count === v.messages.length ? link.host.info.agentMesh : undefined)).catch(() => link.host.info?.agentMesh);
		check(count?.count === 2 && count?.rev === v.rev && count?.epoch === v.epoch, "HostInfo.agentMesh names the view: count 2, its revision and epoch", { info: count, view: { rev: v.rev, epoch: v.epoch } });
	}

	// ── busy ───────────────────────────────────────────────────────────────────────────────────
	const N = "MESH alpha→bravo: Heads-up";
	{
		const [sa, sb] = [seenOf(alpha), seenOf(bravo)];
		await prompt(bravo, "MESH-BUSY: build the web client.");
		await until("bravo's sleep to run", 60_000, () => bravo.session.rows().find((r) => !sb.has(r.id) && r.kind === "tool" && r.tool === "bash"));
		const outcomes: string[] = [];
		const watch = setInterval(async () => {
			const m = one((await chat(alpha).catch(() => ({ messages: [] }))).messages, N)[0];
			const o = m?.receipts?.[0]?.outcome;
			if (o && outcomes.at(-1) !== o) outcomes.push(o);
		}, 200);
		await prompt(alpha, `MESH-NOTE ${bravo.pid}: tell bravo the API moves to port 7431.`);
		await turnEnd(alpha, "alpha sent the heads-up", sa);
		await turnEnd(bravo, "bravo noted the heads-up", sb);
		await soft(until("alpha's log to say received", 30_000, async () => one((await chat(alpha)).messages, N)[0]?.receipts?.[0]?.outcome === "received"));
		clearInterval(watch);
		note("busy", `the heads-up's receipt in alpha's log went ${outcomes.join(" → ")}`);
		const omp = ompOutcome(alpha, N);
		check(omp?.receipts?.[0]?.outcome === "injected", "omp queued the heads-up for busy bravo (alpha's transcript: injected)", omp?.receipts);
		check(outcomes.includes("injected") && outcomes.at(-1) === "received", "alpha's log said injected, then received once bravo's transcript had it", outcomes);
	}
	({ la, lb, v } = await snapshot("2-busy", [Q, R, N], [Q, R, N]));
	{
		const inB = one(lb.messages, N);
		check(inB.length === 1 && inB[0].from === pidA && inB[0].receipts?.[0]?.outcome === "received", "bravo's log: the heads-up once, from alpha's pid, received", inB.map((m) => receipts(m)));
		const vn = viewMsg(v, N);
		check(vn.length === 1 && ends(vn[0], [alpha, "Main"], [bravo, "Main"]) && vn[0].receipt.outcome === "received", "host.agentMesh: the heads-up once, received", vn);
	}

	// ── off ────────────────────────────────────────────────────────────────────────────────────
	const O = "MESH alpha→charlie";
	const pidC = String(charlie.pid);
	{
		const sa = seenOf(alpha);
		await prompt(alpha, `MESH-OFF ${charlie.pid}: ask charlie whether it is there.`);
		await turnEnd(alpha, "alpha tried charlie", sa);
	}
	({ la, lb, v } = await snapshot("3-off", [Q, R, N, O], [Q, R, N]));
	{
		const o = one(la.messages, O);
		const omp = ompOutcome(alpha, O);
		const want = `No live omp instance with pid ${charlie.pid}.`;
		check(o.length === 1 && JSON.stringify(o[0].to) === JSON.stringify([pidC]) && o[0].receipts?.[0]?.outcome === "failed" && o[0].receipts[0].error === want, `alpha's log: the message to charlie failed with omp's words ("${want}")`, o.map((m) => m.receipts));
		check(omp?.receipts?.[0]?.outcome === "failed" && omp.receipts[0].error === want, "…as alpha's transcript has it", omp?.receipts);
		check(named(peer(la, pidC), charlie), "alpha's log names charlie's pid (charlie's agent, session, title) though charlie is not in the mesh", peer(la, pidC));
		const vo = viewMsg(v, O);
		check(vo.length === 1 && ends(vo[0], [alpha, "Main"], [charlie, "Main"]) && vo[0].receipt.outcome === "failed", "host.agentMesh: alpha → charlie once, not delivered", vo);
		check(instanceOf(v, charlie)?.mesh === "off", "…charlie still off", instanceOf(v, charlie));
	}

	// ── sub ────────────────────────────────────────────────────────────────────────────────────
	const S = "MESH alpha→scout";
	const SR = "MESH scout→alpha";
	const scoutAt = `${bravo.pid}/Scout`;
	{
		const sb = seenOf(bravo);
		await prompt(bravo, "MESH-SCOUT: have Scout check the web build.");
		await turnEnd(bravo, "bravo's scout reported", sb, 180_000);
		await sleep(2_000);
		const sa = seenOf(alpha);
		await prompt(alpha, `MESH-SUB ${bravo.pid}: ask bravo's Scout whether the web build is green.`);
		await turnEnd(alpha, "alpha asked scout", sa);
		await turnEnd(alpha, "alpha heard from scout", sa, 120_000);
	}
	({ la, lb, v } = await snapshot("4-sub", [Q, R, N, O, S, SR], [Q, R, N, S, SR]));
	{
		const [q, r] = [one(la.messages, S), one(la.messages, SR)];
		const omp = ompOutcome(alpha, S);
		check(q.length === 1 && JSON.stringify(q[0].to) === JSON.stringify([scoutAt]) && ["woken", "revived"].includes(q[0].receipts?.[0]?.outcome) && q[0].receipts[0].outcome === omp?.receipts?.[0]?.outcome, `alpha's log: its question to ${scoutAt} once, omp's receipt`, { hostd: q.map((m) => receipts(m)), omp: omp?.receipts });
		check(r.length === 1 && r[0].from === scoutAt && JSON.stringify(r[0].to) === JSON.stringify(["Main"]), "alpha's log: Scout's answer once, from bravo's Scout", r.map((m) => `${m.from}→${m.to}`));
		check(named(peer(la, scoutAt), bravo, "Scout"), `alpha's log names ${scoutAt}: subagent Scout of bravo (bravo's agent, session, title)`, peer(la, scoutAt));
		check(omp?.toLabel === `${bravo.title}/Scout`, "…as omp does (toLabel `<title>/Scout`)", omp?.toLabel);
		const [qb, rb] = [one(lb.messages, S), one(lb.messages, SR)];
		check(qb.length === 1 && qb[0].from === pidA && JSON.stringify(qb[0].to) === JSON.stringify(["Scout"]), "bravo's log: alpha's question once, alpha's pid → Scout", qb.map((m) => `${m.from}→${m.to}`));
		check(rb.length === 1 && rb[0].from === "Scout" && JSON.stringify(rb[0].to) === JSON.stringify([pidA]) && rb[0].wakeRelay && rb[0].replyTo === qb[0]?.id, "bravo's log: Scout's answer once, a wake relay to alpha's pid answering the question", rb.map((m) => ({ from: m.from, to: m.to, wakeRelay: m.wakeRelay, replyTo: m.replyTo })));
		const [vq, vr] = [viewMsg(v, S), viewMsg(v, SR)];
		check(vq.length === 1 && ends(vq[0], [alpha, "Main"], [bravo, "Scout"]), "host.agentMesh: the question once, alpha → bravo's Scout", vq);
		const got = ircRows(alpha, SR)[0];
		check(got?.peer === scoutAt && got?.peerLabel === `${bravo.title}/Scout`, "alpha's transcript row of Scout's answer: from bravo's Scout, omp's name `Mesh bravo/Scout`", got);
		check(vr.length === 1 && ends(vr[0], [bravo, "Scout"], [alpha, "Main"]) && vr[0].wakeRelay && vr[0].replyTo === vq[0]?.id, "host.agentMesh: the answer once, bravo's Scout → alpha, omp's wake relay answering it", vr);
	}
	const before = v;
	if (OUT) {
		for (const a of agents) {
			const pane = link.agent(a.id).paneId;
			if (pane) evidence(`omp-pane-${a.name}.txt`, sh("herdr", "--session", SESSION!, "pane", "read", pane, "--source", "recent", "--lines", "80").replace(/[ \t]+$/gm, ""));
		}
	}

	// ── restart ────────────────────────────────────────────────────────────────────────────────
	await link.close();
	await stopHostd();
	const sids = agents.map((a) => a.sessionId);
	/** Each bridge's last `mesh` event (`{t: "event", event: "mesh", sessionId, data}`), by session. */
	const reportsOf = (fs: Json[]) => new Map<string, Json>(fs.filter((f) => f.t === "event" && f.event === "mesh").map((f) => [f.sessionId, f.data]));
	const frames = await probeBridges((fs) => sids.every((s) => fs.some((f) => f.t === "hello" && f.sessionId === s) && reportsOf(fs).has(s)));
	if (OUT) copyFileSync(`${LOGS}/probe-frames.jsonl`, `${OUT}/probe-frames.jsonl`);
	{
		for (const a of agents) {
			const hello = frames.find((f) => f.t === "hello" && f.sessionId === a.sessionId);
			check(hello?.caps?.mesh === true && hello?.bridgeVersion === BRIDGE_VERSION, `${a.name}'s bridge says caps.mesh in its hello (bridge ${BRIDGE_VERSION})`, hello && { bridgeVersion: hello.bridgeVersion, mesh: hello.caps?.mesh });
		}
		const reports = reportsOf(frames);
		for (const a of agents) note("probe", `${a.name}'s mesh event: ${JSON.stringify(reports.get(a.sessionId))}`);
		const [ra, rb, rc] = agents.map((a) => reports.get(a.sessionId));
		check(ra?.state === "joined" && (ra.peers ?? []).some((p: Json) => p.pid === bravo.pid && p.title === bravo.title && p.sessionId === bravo.sessionId), "alpha's bridge: joined, bravo in its roster by title and session", ra);
		check(rb?.state === "joined" && (rb.peers ?? []).some((p: Json) => p.pid === alpha.pid && p.title === alpha.title && p.sessionId === alpha.sessionId), "bravo's bridge: joined, alpha in its roster by title and session", rb);
		check(rc?.state === "off" && (rc.peers ?? []).length === 0, "charlie's bridge: off, no roster", rc);
		const rostered = [...new Set([...reports.values()].flatMap((r) => (r?.peers ?? []).map((p: Json) => p.pid as number)))];
		check(rostered.length > 0 && rostered.every((p) => ofLab(p)) && !rostered.includes(charlie.pid), "every pid in the rosters is an omp of the lab, charlie's not among them", rostered);
	}
	await startHostd();
	link = new Link();
	await link.hello();
	for (const a of agents) {
		await until(`${a.name}'s bridge to come back`, 60_000, () => link.agent(a.id).omp?.link === "live");
		a.session = await link.open(a.id);
	}
	const after = await until("the view to name the states again", 60_000, async () => {
		const x = await view();
		return instanceOf(x, alpha)?.mesh === "joined" && instanceOf(x, bravo)?.mesh === "joined" && instanceOf(x, charlie)?.mesh === "off" && mesh(x.messages).length >= mesh(before.messages).length ? x : undefined;
	}).catch(view);
	viewTable(after);
	evidence("view-5-restart.json", after);
	{
		const shape = (x: Json, relayReceipt?: string) =>
			mesh(x.messages).map((m: Json) => `${byKey(m.from.instance)?.name}/${m.from.agent} → ${byKey(m.to.instance)?.name}/${m.to.agent}: ${String(m.text).slice(0, 40)} {${relayReceipt && String(m.text).includes(SR) ? relayReceipt : m.receipt.outcome}}`);
		// omp writes no record of a wake relay at its sender (omp sends it, not a `write` call) and its
		// mesh carries neither `wakeRelay` nor `replyTo` to the recipient: rebuilt from the files, the
		// relay is what alpha's transcript holds, a message that reached it (`received`).
		const was = shape(before, "received");
		const now = shape(after);
		note("restart", `before: ${JSON.stringify(shape(before))}`);
		note("restart", `after:  ${JSON.stringify(now)}`);
		check(after.epoch !== before.epoch, "the view after the restart is a new epoch", { before: before.epoch, after: after.epoch });
		check(JSON.stringify(now) === JSON.stringify(was), "…rebuilt from the session files: the same messages once each, same ends, omp's receipts (Scout's relay, which no file records at its sender: received), oldest first", { before: was, after: now });
		check(agents.every((a) => instanceOf(after, a)?.title === a.title && instanceOf(after, a)?.pid === a.pid), "…the same instances by title and pid", after.instances);
		const relay = viewMsg(after, SR)[0];
		note("restart", `Scout's relay after the restart: wakeRelay ${relay?.wakeRelay}, replyTo ${relay?.replyTo ?? "none"} (live: wakeRelay, replyTo the question)`);
		const lar = await chat(alpha);
		evidence("alpha-log-5-restart.json", lar);
		check(named(peer(lar, pidB), bravo) && named(peer(lar, scoutAt), bravo, "Scout") && named(peer(lar, pidC), charlie), "alpha's log after the restart names bravo, bravo's Scout and charlie again", lar.peers);
	}

	// ── ended ──────────────────────────────────────────────────────────────────────────────────
	await link.call("agent.archive", { agentId: bravo.id, archived: true, close: true });
	await until("bravo's omp to exit", 90_000, () => procGone(bravo.pid));
	note("ended", `bravo's omp (pid ${bravo.pid}) exited`);
	const gone = await until("alpha's roster to lose bravo", 30_000, async () => {
		const x = await view();
		const b = (x.instances ?? []).find((i: Json) => i.key === bravo.sessionId);
		return !b?.pid ? x : undefined;
	}).catch(view);
	viewTable(gone);
	evidence("view-6-ended.json", gone);
	const lae = await chat(alpha);
	evidence("alpha-log-6-ended.json", lae);
	check(named(peer(lae, pidB), bravo) && named(peer(lae, scoutAt), bravo, "Scout"), "after bravo's omp ended, alpha's log still names bravo's pid and its Scout (hostd remembers the pid)", [peer(lae, pidB), peer(lae, scoutAt)]);
	const b = (gone.instances ?? []).find((i: Json) => i.key === bravo.sessionId);
	check(!!b && !b.pid && !b.status && b.title === bravo.title && b.agentId === bravo.id && b.mesh !== "joined", "host.agentMesh: bravo is listed by title and agent without a pid or roster status, no longer in the mesh", b);
	check(mesh(gone.messages).length === mesh(after.messages).length, "…its messages stay in the view", mesh(gone.messages).length);
	check(instanceOf(gone, alpha)?.mesh === "joined", "alpha is still in the mesh", instanceOf(gone, alpha));

	await link.close();
	note("done", failures.length ? `${failures.length} of ${passed + failures.length} checks failed: ${failures.join("; ")}` : `all ${passed} checks held`);
	return failures.length ? 2 : 0;
}

const finish = (code: number) => {
	if (OUT) {
		mkdirSync(OUT, { recursive: true });
		copyFileSync(logFile, `${OUT}/mesh-lab.log`);
		if (existsSync(`${LOGS}/mock.log`)) copyFileSync(`${LOGS}/mock.log`, `${OUT}/mock.log`);
	}
	process.exit(code);
};
main()
	.then(finish)
	.catch((e) => {
		note("ERROR", String(e?.stack ?? e));
		finish(1);
	});
