#!/usr/bin/env bun
/**
 * Shell visualization lab driver, hostd half (bridge ≥ 2.8.0 `caps.shellViz`, docs/bridge-protocol.md
 * "Script view", "Script view on omp 19.4"): plays the TeleFlock app against the lab tf-hostd
 * (setup-hostd.sh) through `tf-hostd attach`, with agents hostd starts on the real omp and the
 * working tree's bridge, the keyless mock provider answering `SVZ-RUN` and `SVZ-SSH` with one bash
 * call each (mock.ts).
 *
 *   1 bridge    an agent hostd starts connects its bridge: the tree's on omp ≥ 19.4 (hostd.log), its hello
 *               says `caps.shellViz: true` (captured by host/teleflock-bridge/probe.ts on the lab's
 *               bridge socket while step 3 has tf-hostd down), and omp's logs have no "Failed to load
 *               extension"
 *   2 live      the session as the app holds it (`session.open`): the bash row runs as omp's script
 *               (`running`, an active `sleep` row), then settles (no running/active flags), with
 *               `timeoutS` (the call's `timeout`, then `details.timeoutSeconds`) and `cwd` /tmp (omp
 *               ≥ 19.3 hoists the command's leading `cd /tmp && ` into `details.cwd`)
 *   2 ssh       `SVZ-SSH`, a call shaped like one a user reported: the ssh's script argument shows as
 *               omp's nested script (`┌ remote/untraced: …`, its statements one level in, `└`) while
 *               it runs and once it ended, with the values the run bound (`w`, `c`)
 *   2 sub       a subagent of the agent (`SVZ-SUB`: omp's task tool; the subagent runs the same bash
 *               call): its transcript as the app's subagent viewer polls it (`session.subagentTranscript`,
 *               rows read from the subagent's file) shows the call plain while it runs and with its
 *               settled script from the first read after it finished (presented through the
 *               session's own bridge, once; later reads have it from the cache)
 *   3 restart   tf-hostd stopped by pid (its /proc cmdline and environment checked first) and started
 *               again: the finished bash rows come back from the resync and get their scripts through
 *               the feed → `shellviz::enrich` → the bridge's `shellPresent` (hostd.log "bash scripts
 *               presented", "bridge request … shellPresent"): the scripts they had live, without the
 *               values omp ≥ 19.4 leaves out of saved traces
 *   4 past      agents marked done the way the app does (`agent.archive` with `close`; omp exits),
 *               read as past sessions (`search.read`) and parked (`session.open`, `session.history`):
 *               with another ≥ 2.8.0 bridge connected the first read has the script (the ssh call's
 *               nested one too); with none, the one-shot omp in the bridge's present mode may miss
 *               the first read, the next has it; after a presentation that fails (the deployed
 *               extension away for one read) the file's reads answer from the cache at once for 60 s,
 *               then a read asks again
 *   5 settings  `omp.settings` (the schema dump of a throwaway omp) and one `omp.settingsSet` of a
 *               credential (the settings-write mode) into the lab's omp agent dir
 *
 * Usage (inside the lab's network namespace, setup-hostd.sh prints the command):
 *   scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/shellviz/drive-hostd.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Writes <logs>/drive-hostd-<time>.log. Exit 0: every check held; 2: a check failed; 1: error.
 * The lab keeps running (stop it with scripts/lab/stop <lab>).
 */
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { sleep } from "bun";

/** The working tree's bridge version: the bridge this lab's agents load. */
const BRIDGE_VERSION = /const BRIDGE_VERSION = "([^"]+)"/.exec(readFileSync(`${import.meta.dir}/../../../host/teleflock-bridge/teleflock-bridge.ts`, "utf8"))?.[1] ?? "?";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const labEnvFile = argv[argv.indexOf("--lab-env") + 1];
const L: Record<string, string> = {};
for (const line of readFileSync(labEnvFile ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { LAB, REPO, HOSTD, HOSTD_LOG_FILTER, SESSION, RELAY_PORT, WORK, HOSTD_HOME, OMP_AGENT, OMP_HOME, LOGS } = L as Record<string, string>;
if (!LAB || !HOSTD || !HOSTD_HOME?.startsWith("/tmp/tf-lab-") || !OMP_AGENT?.startsWith("/tmp/tf-lab-") || process.env.TF_LAB !== LAB) {
	console.error("drive-hostd: run inside scripts/lab/run <lab> with --lab-env of that lab (setup-hostd.sh writes it)");
	process.exit(1);
}
const MODEL = "mock/lab-1";
const HOSTD_LOG = `${HOSTD_HOME}/hostd.log`;

const logFile = `${LOGS}/drive-hostd-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const t0 = Date.now();
const failures: string[] = [];
function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(9)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
function check(ok: boolean, what: string, detail?: unknown): boolean {
	if (ok) note("ok", what);
	else {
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

// ── what the app holds of one agent session ─────────────────────────────────────────────────────
class Session {
	items = new Map<string, Json>();
	order: string[] = [];
	/** Every version of each bash row (by call id) the app was shown, oldest first. */
	bash = new Map<string, { at: number; via: string; item: Json }[]>();
	opening = true;
	buffered: Json[] = [];
	resets = 0;
	/** The session's meta (its subagents among it). */
	meta: Json = {};
	load(items: Json[], via: string): void {
		this.items.clear();
		this.order = [];
		for (const it of items) this.put(it, via);
	}
	put(item: Json, via: string): void {
		if (!this.items.has(item.id)) this.order.push(item.id);
		this.items.set(item.id, item);
		if (item.kind === "tool" && item.tool === "bash") {
			const list = this.bash.get(item.callId) ?? [];
			list.push({ at: Date.now(), via, item: structuredClone(item) });
			this.bash.set(item.callId, list);
		}
	}
	apply(ev: Json): void {
		if (this.opening) {
			this.buffered.push(ev);
			return;
		}
		switch (ev.k) {
			case "reset":
				this.resets++;
				this.meta = ev.snapshot?.meta ?? this.meta;
				this.load(ev.snapshot?.items ?? [], "reset");
				break;
			case "meta":
				this.meta = ev.meta;
				break;
			case "upsert":
				this.put(ev.item, "upsert");
				break;
			case "remove":
				this.items.delete(ev.id);
				this.order = this.order.filter((x) => x !== ev.id);
				break;
			case "append": {
				const it = this.items.get(ev.id);
				if (it) {
					const f = ev.field === "output" ? "output" : "text";
					it[f] = (it[f] ?? "") + ev.text;
				}
				break;
			}
		}
	}
	opened(snapshot: Json): void {
		this.meta = snapshot.meta ?? {};
		this.load(snapshot.items ?? [], "snapshot");
		this.opening = false;
		for (const ev of this.buffered.splice(0)) this.apply(ev);
	}
	bashRows(): Json[] {
		return this.order.map((id) => this.items.get(id)!).filter((it) => it?.kind === "tool" && it.tool === "bash");
	}
}

// ── one `tf-hostd attach` link (the app's connection) ───────────────────────────────────────────
class Link {
	readonly proc;
	readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
	nextId = 1;
	host: Json = { agents: [] };
	readonly welcome = Promise.withResolvers<void>();
	readonly sessions = new Map<string, Session>();
	readonly ended = Promise.withResolvers<void>();
	pinger?: Timer;
	constructor(readonly tag: string) {
		this.proc = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive-hostd.${tag}.stderr`) });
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
			for (const p of this.pending.values()) p.reject(new Error(`${this.tag}: link closed`));
			this.pending.clear();
			this.ended.resolve();
		}
	}
	private on(m: Json): void {
		if (m.t === "welcome") this.welcome.resolve();
		else if (m.t === "snapshot") this.host = m.state;
		else if (m.t === "patch")
			for (const op of m.ops ?? []) {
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
		this.send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.9.7", platform: "linux", device: "shellviz-hostd-driver" }, herdrSession: SESSION });
		await Promise.race([this.welcome.promise, sleep(60_000).then(() => Promise.reject(new Error(`${this.tag}: no welcome within 60 s`)))]);
		this.pinger = setInterval(() => this.send({ t: "ping", ts: Date.now() }), 10_000);
	}
	/** `session.open` as the app does: the snapshot, then the live events of the subscription. */
	async open(agentId: string, limit = 200): Promise<{ session: Session; snapshot: Json }> {
		const session = new Session();
		this.sessions.set(agentId, session);
		try {
			const snapshot = await this.call("session.open", { agentId, limit });
			session.opened(snapshot);
			return { session, snapshot };
		} catch (e) {
			this.sessions.delete(agentId);
			throw e;
		}
	}
	agent(id: string): Json {
		return (this.host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	}
	/** Ends the link the way the app's connection ends: `bye`, then EOF on attach's stdin; attach
	 *  exits by itself (never signalled). */
	async close(): Promise<void> {
		clearInterval(this.pinger);
		try {
			this.send({ t: "bye" });
			this.proc.stdin.end();
		} catch {}
		const code = await Promise.race([this.proc.exited, sleep(15_000).then(() => undefined)]);
		note("link", code === undefined ? `${this.tag}: attach (pid ${this.proc.pid}) has not exited 15 s after EOF` : `${this.tag}: attach exited (${code})`);
	}
}

// ── scripts ─────────────────────────────────────────────────────────────────────────────────────
const scriptOf = (item: Json | undefined): Json | undefined => (item?.view?.type === "bash" ? item.view.script : undefined);
const rowText = (r: Json): string => (r.segments ?? []).map((g: Json) => g.text).join("");
const activeRows = (s: Json | undefined): Json[] => (s?.rows ?? []).filter((r: Json) => r.active === true || (r.segments ?? []).some((g: Json) => g.active === true));
const runsSleep = (s: Json | undefined): boolean => s?.running === true && activeRows(s).some((r) => /\bsleep\b/.test(rowText(r)));
const settled = (s: Json | undefined): boolean => !!s && (s.rows ?? []).length > 0 && s.running !== true && s.executing !== true && activeRows(s).length === 0;
const brief = (s: Json | undefined): string =>
	s ? `${s.traced ? "traced" : "parsed"}${s.running ? " running" : ""}${s.executing ? " executing" : ""} rows=[${(s.rows ?? []).map((r: Json) => `${r.active ? "▶" : ""}${rowText(r)}${r.state ? `:${r.state}` : ""}`).join(" | ")}]` : "none";
const finished = (item: Json | undefined): boolean => ["ok", "error", "aborted", "denied"].includes(item?.status);
/** The rows of the ssh call's nested script as `depth:text` (the rows after the `ssh` row, up to its `└`). */
function sshBody(s: Json | undefined): string[] {
	const rows: Json[] = s?.rows ?? [];
	const at = rows.findIndex((r) => /^ssh /.test(rowText(r)));
	if (at < 0) return [];
	const end = rows.findIndex((r, i) => i > at && r.depth === rows[at]!.depth + 1 && rowText(r) === "└");
	return rows.slice(at + 1, end < 0 ? rows.length : end + 1).map((r) => `${r.depth}:${rowText(r)}`);
}
/** What omp 19.4 draws for SVZ-SSH's `ssh … '<script>'` body once it ran (lab, real omp's pane). */
const SSH_BODY = ["1:┌ remote/untraced: no per-command remote outcomes", "1:hostname", "1:docker --version", '1:for c in ["ci-1", "ci-2"]:', '2:print("%s\\\\n", f"{c}")', "1:└"];
/** The values a script's rows show (`name=value`). */
const valuesOf = (s: Json | undefined): string[] => (s?.rows ?? []).flatMap((r: Json) => (r.annotations ?? []).map((w: Json) => `${w.name}=${w.value}`));
/** A script without the values its rows show (what omp ≥ 19.4's saved traces leave out). */
const withoutValues = (s: Json | undefined): Json | undefined => s && { ...s, rows: (s.rows ?? []).map(({ annotations: _values, ...r }: Json) => r) };
/** Where two JSON values differ (`path: a → b`), the first 20 places. */
function jsonDiff(a: unknown, b: unknown, path = "$", out: string[] = []): string[] {
	if (out.length >= 20) return out;
	if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
		const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
		for (const k of keys) jsonDiff((a as Json)[k], (b as Json)[k], `${path}.${k}`, out);
	} else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
	return out;
}

// ── what tf-hostd, omp and the mock say ─────────────────────────────────────────────────────────
const logSize = (): number => (existsSync(HOSTD_LOG) ? statSync(HOSTD_LOG).size : 0);
function hostdLog(from: number, re: RegExp): string[] {
	if (!existsSync(HOSTD_LOG)) return [];
	const buf = readFileSync(HOSTD_LOG);
	return buf
		.subarray(Math.min(from, buf.length))
		.toString("utf8")
		.split("\n")
		.filter((l) => re.test(l));
}
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
function mockSteps(): string[] {
	const file = `${LOGS}/mock.log`;
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}
function ompLogFailures(): { files: number; hits: string[] } {
	const dir = `${OMP_HOME}/.omp/logs`;
	const files = existsSync(dir) ? readdirSync(dir).map((f) => `${dir}/${f}`) : [];
	const hits = files.flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => l.includes("Failed to load extension")));
	return { files: files.length, hits };
}
/** The bash calls omp saved in a session file (call id → its arguments and its result's details), oldest first. */
function savedBash(file: string): Map<string, { args?: Json; details?: Json }> {
	const calls = new Map<string, { args?: Json; details?: Json }>();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.includes('"bash"')) continue;
		let e: Json;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		const m = e.message;
		if (m?.role === "assistant")
			for (const c of m.content ?? []) if (c?.name === "bash" && c.id) calls.set(c.id, { ...calls.get(c.id), args: c.arguments ?? c.input });
		if (m?.role === "toolResult" && m.toolName === "bash") calls.set(m.toolCallId, { ...calls.get(m.toolCallId), details: m.details });
	}
	return calls;
}
const procGone = (pid: number): boolean => {
	try {
		return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return true;
	}
};

// ── agents ──────────────────────────────────────────────────────────────────────────────────────
interface Agent {
	id: string;
	sid: string;
	file: string;
	pid?: number;
}
async function startAgent(link: Link, name: string): Promise<Agent> {
	const started = await link.call("agent.start", { target: { kind: "cwd", cwd: WORK, label: name }, spec: { kind: "omp", name, model: MODEL, plan: false } });
	const id: string = await until(`${name} on the board`, 120_000, () => started.agentId || (link.host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	await until(`${name}'s link to go live through its bridge`, 180_000, () => link.agent(id).omp?.link === "live" && link.agent(id).omp?.linkVia === "bridge" && link.agent(id).omp?.sessionFile);
	const omp = link.agent(id).omp;
	note("agent", `${name}: ${id}, omp ${omp.version ?? "?"} pid ${omp.pid}, session ${omp.sessionId}, file ${omp.sessionFile}`);
	return { id, sid: omp.sessionId, file: omp.sessionFile, pid: omp.pid };
}
/** Runs `SVZ-<KIND>` in the agent and waits for the turn's end (the mock answered the result). */
async function runBash(link: Link, a: Agent, session?: Session, kind = "run"): Promise<void> {
	const done = new RegExp(` → ${kind}-done`);
	const prompt = `SVZ-${kind.toUpperCase()} please`;
	const before = mockSteps().filter((l) => done.test(l)).length;
	await link.call("agent.prompt", { agentId: a.id, text: prompt, images: [], delivery: "auto" });
	note("PROMPT", `${a.id}: ${prompt}`);
	await until("the mock to answer the bash result", 120_000, () => mockSteps().filter((l) => done.test(l)).length > before);
	await until("the turn to end", 60_000, () => (["idle", "done"].includes(link.agent(a.id).state) || link.agent(a.id).column === "review") && (!session || session.bashRows().every((r) => finished(r))));
}
/** Mark done as the app does (`agent.archive` with `close`): after the undo window hostd parks the
 *  agent and closes its pane, and its omp exits. */
async function markDone(link: Link, a: Agent): Promise<void> {
	await link.call("agent.archive", { agentId: a.id, archived: true, close: true });
	note("done", `marked ${a.id} done (close)`);
	await until(`${a.id} to be parked`, 90_000, () => link.agent(a.id).parked);
	await until(`${a.id}'s omp (pid ${a.pid}) to exit`, 30_000, () => a.pid === undefined || procGone(a.pid));
	note("done", `${a.id} parked, omp pid ${a.pid} gone`);
}

// ── tf-hostd restart ────────────────────────────────────────────────────────────────────────────
function labHostd(pid: number): { ok: boolean; argv: string[] } {
	try {
		const argv = readFileSync(`/proc/${pid}/cmdline`).toString().split("\0").filter(Boolean);
		const env = readFileSync(`/proc/${pid}/environ`).toString().split("\0");
		const ok = argv[0] === HOSTD && argv.at(-1) === "daemon" && env.includes(`TF_LAB=${LAB}`) && env.includes(`TF_HOSTD_HOME=${HOSTD_HOME}`);
		return { ok, argv };
	} catch {
		return { ok: false, argv: [] };
	}
}
const lockPid = (): number => Number(readFileSync(`${HOSTD_HOME}/run/hostd.lock`, "utf8").trim()) || 0;
async function stopHostd(): Promise<number> {
	const pid = lockPid();
	const who = labHostd(pid);
	if (!who.ok) throw new Error(`hostd.lock names pid ${pid}, which is not this lab's tf-hostd daemon (${who.argv.join(" ")})`);
	note("hostd", `stopping tf-hostd pid ${pid} (${who.argv.join(" ")}): TERM`);
	process.kill(pid, "SIGTERM");
	const gone = await soft(until(`tf-hostd ${pid} to exit`, 20_000, () => procGone(pid)));
	if (!gone) {
		if (!labHostd(pid).ok) throw new Error(`pid ${pid} is no longer the lab's tf-hostd; not signalling it again`);
		note("hostd", `tf-hostd ${pid} still running after TERM: KILL`);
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
		return pid && labHostd(pid).ok ? pid : undefined;
	});
	await until("its client socket", 30_000, () => existsSync(`${HOSTD_HOME}/run/hostd.sock`));
	note("hostd", `tf-hostd started again: pid ${pid} (TF_HOSTD_LOG=${HOSTD_LOG_FILTER})`);
	return pid;
}
/** While tf-hostd is down: probe.ts stands in on the lab's bridge socket and records the hello the
 *  agent's bridge says when it reconnects (every 5 s). */
async function captureHello(sid: string): Promise<Json | undefined> {
	const frames = `${LOGS}/probe-frames.jsonl`;
	const args = [`${REPO}/host/teleflock-bridge/probe.ts`, `${HOSTD_HOME}/run`, "--out", frames];
	const probe = Bun.spawn(["bun", ...args], { stdin: "pipe", stdout: Bun.file(`${LOGS}/probe.out`), stderr: Bun.file(`${LOGS}/probe.err`) });
	try {
		return await soft(
			until("the bridge's hello at probe.ts", 30_000, () => {
				if (!existsSync(frames)) return undefined;
				return readFileSync(frames, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Json)
					.find((f) => f.t === "hello" && f.sessionId === sid);
			}),
		);
	} finally {
		// probe.ts runs until signalled: TERM only while the pid is still this probe (its argv).
		let argv: string[] = [];
		try {
			argv = readFileSync(`/proc/${probe.pid}/cmdline`).toString().split("\0").filter(Boolean);
		} catch {}
		if (/(^|\/)bun$/.test(argv[0] ?? "") && JSON.stringify(argv.slice(1)) === JSON.stringify(args)) {
			process.kill(probe.pid, "SIGTERM");
			await probe.exited;
		} else note("probe", `pid ${probe.pid} is no longer probe.ts (${argv.join(" ") || "gone"}); not signalled`);
	}
}

// ── the checks ──────────────────────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
	note("setup", `shell visualization lab (hostd half): ${HOSTD}, herdr session ${SESSION}, omp agent dir ${OMP_AGENT}`);
	let link = new Link("attach-1");
	await link.hello();

	// 1 bridge (hostd.log part; the hello itself is captured in 3)
	let mark = logSize();
	const a = await startAgent(link, "svl-a");
	const connected = await soft(until("hostd.log to say the bridge connected", 15_000, () => hostdLog(0, new RegExp(`bridge connected.*session_id=${esc(a.sid)}`)).at(-1)));
	note("hostd", connected ?? "no \"bridge connected\" line");
	check(!!connected && connected.split(/\s+/).includes(`version=${BRIDGE_VERSION}`), `1 bridge: hostd.log says the agent's bridge ${BRIDGE_VERSION} connected`, connected);
	// What this lab checks (the script view, values left out of saved traces) is omp ≥ 19.4's.
	const ompVersion: string | undefined = link.agent(a.id).omp?.version;
	const [ompMajor = 0, ompMinor = 0] = String(ompVersion ?? "").split(".").map(Number);
	check(ompMajor > 19 || (ompMajor === 19 && ompMinor >= 4), "1 bridge: the agent runs omp ≥ 19.4", ompVersion);

	// 2 live
	const live = await link.open(a.id);
	await runBash(link, a, live.session);
	const callId = await until("the bash row", 10_000, () => live.session.bashRows().at(-1)?.callId);
	const versions = live.session.bash.get(callId) ?? [];
	for (const v of versions) note("row", `${v.via} ${v.item.status} timeoutS=${v.item.view?.timeoutS ?? "-"} cwd=${v.item.view?.cwd ?? "-"} script: ${brief(scriptOf(v.item))}`);
	const running = versions.find((v) => runsSleep(scriptOf(v.item)));
	check(!!running, "2 live: the bash row ran as a script (running, its `sleep` row active)", versions.map((v) => brief(scriptOf(v.item))));
	check(running?.item.view?.timeoutS === 60, "2 live: the running row has timeoutS 60 (the call's `timeout`)", running?.item.view);
	const final = live.session.items.get(`t:${callId}`) ?? versions.at(-1)?.item;
	const finalScript = scriptOf(final);
	check(finished(final) && settled(finalScript) && finalScript?.traced === true, "2 live: the finished row has the settled script (traced, no running/executing/active)", { status: final?.status, script: brief(finalScript) });
	const saved = savedBash(a.file).get(callId) ?? {};
	note("file", `call args ${JSON.stringify(saved.args)}; result details: timeoutSeconds=${saved.details?.timeoutSeconds} cwd=${saved.details?.cwd} trace=${saved.details?.trace ? `${JSON.stringify(saved.details.trace).length} B` : "none"} shellViz=${saved.details?.shellViz ? "yes" : "no"}`);
	check(final?.view?.timeoutS === 60 && saved.details?.timeoutSeconds === 60, "2 live: the finished row has timeoutS 60 (details.timeoutSeconds)", { timeoutS: final?.view?.timeoutS, timeoutSeconds: saved.details?.timeoutSeconds });
	check(final?.view?.cwd === "/tmp" && saved.details?.cwd === "/tmp", "2 live: cwd /tmp (omp hoisted `cd /tmp && ` into details.cwd)", { cwd: final?.view?.cwd, detailsCwd: saved.details?.cwd, command: final?.view?.command });

	// 2 ssh: a call shaped like one a user reported; omp draws the ssh's script argument as a nested script
	await runBash(link, a, live.session, "ssh");
	const sshId: string = await until("the ssh bash row", 10_000, () => live.session.bashRows().find((r) => r.callId !== callId)?.callId);
	const sshVersions = live.session.bash.get(sshId) ?? [];
	for (const v of sshVersions) note("row", `${v.via} ${v.item.status} script: ${brief(scriptOf(v.item))}`);
	const sshRunning = sshVersions.find((v) => scriptOf(v.item)?.running === true && sshBody(scriptOf(v.item)).length > 0);
	check(!!sshRunning && jsonDiff(sshBody(scriptOf(sshRunning.item)), SSH_BODY).length === 0, "2 ssh: while it runs, the ssh's script shows as omp's nested script", sshRunning && sshBody(scriptOf(sshRunning.item)));
	const sshFinal = scriptOf(live.session.items.get(`t:${sshId}`) ?? sshVersions.at(-1)?.item);
	note("row", `ssh settled body: ${JSON.stringify(sshBody(sshFinal))}; values: ${JSON.stringify(valuesOf(sshFinal))}`);
	check(settled(sshFinal) && jsonDiff(sshBody(sshFinal), SSH_BODY).length === 0, "2 ssh: once it ended, the nested script is still there (settled)", sshBody(sshFinal));
	check(valuesOf(sshFinal).some((v) => /^w=\/dev\/shm\/x\./.test(v)) && valuesOf(sshFinal).includes("c=c"), "2 ssh: the ended script shows the values the run bound (omp 19.4 binds the run weakly; the bridge holds it)", valuesOf(sshFinal));

	// 2 sub: a subagent of the agent runs the same bash call; the app's subagent viewer polls its
	// transcript (`session.subagentTranscript`, rows read from the subagent's file)
	mark = logSize();
	const subDone = mockSteps().filter((l) => / → sub-done/.test(l)).length;
	await link.call("agent.prompt", { agentId: a.id, text: "SVZ-SUB please", images: [], delivery: "auto" });
	note("PROMPT", `${a.id}: SVZ-SUB please`);
	const sub: Json = await until("the subagent in the session's meta", 90_000, () => (live.session.meta.subagents ?? []).find((s: Json) => `${s.id} ${s.name}`.includes("SvzSub")));
	note("sub", `subagent ${sub.id} (${sub.name}), ${sub.status}`);
	const polls: { status: string; script?: Json }[] = [];
	const subRow: Json = await until(
		"the subagent's bash call to finish in its transcript",
		120_000,
		async () => {
			const page = await link.call("session.subagentTranscript", { agentId: a.id, subagentId: sub.id }).catch(() => ({ items: [] }) as Json);
			const row = (page.items as Json[]).find((i) => i.kind === "tool" && i.tool === "bash");
			if (row) polls.push({ status: row.status, script: scriptOf(row) });
			return finished(row) ? row : undefined;
		},
		500,
	);
	const whileRunning = polls.filter((p) => !finished(p));
	note("sub", `transcript reads with its bash call unfinished: ${whileRunning.length} (${[...new Set(whileRunning.map((p) => p.status))].join(", ") || "-"}), with a script: ${whileRunning.filter((p) => p.script).length}`);
	note("sub", `first read after it finished: ${subRow.status}, script: ${brief(scriptOf(subRow))}`);
	check(settled(scriptOf(subRow)) && scriptOf(subRow)?.traced === true, "2 sub: the first subagent transcript read after its bash call finished has the settled script", brief(scriptOf(subRow)));
	check(whileRunning.every((p) => !p.script), "2 sub: while the call runs it stays plain (its result and trace are not in the file yet)", whileRunning);
	await until(
		"the subagent to end and the agent to be idle again",
		120_000,
		() => mockSteps().filter((l) => / → sub-done/.test(l)).length > subDone && (live.session.meta.subagents ?? []).every((s: Json) => s.status !== "running") && ["idle", "done"].includes(link.agent(a.id).state),
	);
	const again = await link.call("session.subagentTranscript", { agentId: a.id, subagentId: sub.id });
	const againScript = scriptOf((again.items as Json[]).find((i) => i.kind === "tool" && i.tool === "bash"));
	const subPresented = hostdLog(mark, /bash scripts presented.*owner="[^"]*\.jsonl".*scripts=1/).filter((l) => !l.includes(a.file));
	const subAsked = hostdLog(mark, new RegExp(`bridge request.*session_id="?${esc(a.sid)}"?.*op="?shellPresent`));
	for (const l of [...subAsked, ...subPresented]) note("hostd", l);
	check(subAsked.length >= 1 && subPresented.length === 1, "2 sub: presented through the session's own bridge (shellPresent), once", { asked: subAsked.length, presented: subPresented.length });
	check(jsonDiff(againScript, scriptOf(subRow)).length === 0, "2 sub: a later read has the same script (cached by file and call)", brief(againScript));

	// 3 restart
	await link.close();
	mark = logSize();
	const oldPid = await stopHostd();
	const hello = await captureHello(a.sid);
	if (hello) note("hello", `pid ${hello.pid} session ${hello.sessionId} bridge ${hello.bridgeVersion} omp ${hello.ompVersion} caps ${JSON.stringify(hello.caps)}`);
	check(hello?.bridgeVersion === BRIDGE_VERSION && hello?.caps?.shellViz === true && hello?.pid === a.pid, `1 bridge: the agent's bridge says hello ${BRIDGE_VERSION} with caps.shellViz: true (probe.ts)`, hello && { bridgeVersion: hello.bridgeVersion, pid: hello.pid, caps: hello.caps });
	const newPid = await startHostd();
	check(newPid !== oldPid, "3 restart: a new tf-hostd runs", { oldPid, newPid });
	link = new Link("attach-2");
	await link.hello();
	// Opened as soon as hostd has the session (the app's reconnect): the resync's reset follows.
	const reopened = await until(
		"session.open after the restart",
		120_000,
		async () => {
			if (!link.agent(a.id).omp?.sessionId) return undefined;
			return link.open(a.id).catch(() => undefined);
		},
		100,
	);
	const back = await soft(until("the bash row to come back with its script", 60_000, () => scriptOf(reopened.session.items.get(`t:${callId}`))));
	const seen = reopened.session.bash.get(callId) ?? [];
	for (const v of seen) note("row", `${v.via} ${v.item.status} script: ${brief(scriptOf(v.item))}`);
	check(seen.length > 0 && finished(seen.at(-1)?.item), "3 restart: the finished bash row came back from the session file", seen.map((v) => [v.via, v.item.status]));
	// omp ≥ 19.4 saves a result's trace without the values the run bound (`persistedShellTrace`).
	const differs = jsonDiff(back, withoutValues(finalScript));
	for (const d of differs) note("diff", `restart vs live (values left out): ${d}`);
	check(!!back && settled(back) && differs.length === 0 && valuesOf(back).length === 0, "3 restart: it got its script again (the settled one it had live, without the values omp 19.4 leaves out of saved traces)", { back: brief(back), live: brief(finalScript), values: valuesOf(back) });
	const sshBack = await soft(until("the ssh row to come back with its script", 30_000, () => scriptOf(reopened.session.items.get(`t:${sshId}`))));
	check(settled(sshBack) && jsonDiff(sshBody(sshBack), SSH_BODY).length === 0 && valuesOf(sshBack).length === 0, "3 restart: the ssh row came back with its nested script, without values", { body: sshBody(sshBack), values: valuesOf(sshBack) });
	if (seen.length && !scriptOf(seen[0]!.item)) note("row", `first shown without a script (${seen[0]!.via}), the script came in a later ${seen.find((v) => scriptOf(v.item))?.via ?? "-"}`);
	else note("row", "the app's first view after the reconnect already had the script (the presentation beat the subscription)");
	const presented = await soft(until("hostd.log \"bash scripts presented\" for the session", 15_000, () => hostdLog(mark, new RegExp(`bash scripts presented.*owner="?${esc(a.sid)}"?.*scripts=[1-9]`)).at(-1)));
	const asked = hostdLog(mark, new RegExp(`bridge request.*session_id="?${esc(a.sid)}"?.*op="?shellPresent`)).at(-1);
	// In order: the bridge back, the resync's file read (rows without scripts), the trace sent to it, the scripts in.
	for (const l of hostdLog(mark, new RegExp(`(bridge connected|session file read|bridge request.*shellPresent|bash scripts presented).*${esc(a.sid)}`))) note("hostd", l);
	check(!!presented && !!asked, "3 restart: hostd presented the trace through the session's own bridge (shellPresent)", { presented, asked });

	// 4 past
	const b = await startAgent(link, "svl-b");
	await runBash(link, b);
	await markDone(link, a);
	check(realpathSync(a.file) === a.file, "4 past: the parked record's file is its canonical path (search.read's key)", { file: a.file, real: realpathSync(a.file) });
	mark = logSize();
	let t = Date.now();
	const parkedA = await link.call("session.open", { agentId: a.id, limit: 200 });
	const parkedAMs = Date.now() - t;
	const parkedRow = (parkedA.items as Json[]).find((i) => i.callId === callId);
	note("read", `parked session.open ${a.id}: ${parkedAMs} ms, script: ${brief(scriptOf(parkedRow))}`);
	check(settled(scriptOf(parkedRow)), "4 past: with another bridge connected, the parked session's first read has the script", brief(scriptOf(parkedRow)));
	const parkedSsh = scriptOf((parkedA.items as Json[]).find((i) => i.callId === sshId));
	check(settled(parkedSsh) && jsonDiff(sshBody(parkedSsh), SSH_BODY).length === 0, "4 past: the parked session's ssh call has its nested script", sshBody(parkedSsh));
	t = Date.now();
	const readA = await link.call("search.read", { file: a.file });
	const readAMs = Date.now() - t;
	const readRow = (readA.items as Json[]).find((i) => i.callId === callId);
	note("read", `search.read ${a.file}: ${readAMs} ms, script: ${brief(scriptOf(readRow))}`);
	check(settled(scriptOf(readRow)), "4 past: search.read of it has the script", brief(scriptOf(readRow)));
	const viaB = hostdLog(mark, new RegExp(`bridge request.*session_id="?${esc(b.sid)}"?.*op="?shellPresent`));
	const pastA = hostdLog(mark, new RegExp(`bash scripts presented.*owner="?${esc(a.file)}"?`));
	for (const l of [...viaB, ...pastA]) note("hostd", l);
	check(viaB.length >= 1, "4 past: the trace went to the other agent's bridge (shellPresent)", viaB);
	check(pastA.length === 1, "4 past: presented once for both reads (one cache key for the parked record and search.read)", pastA);
	const page1 = await link.call("session.open", { agentId: a.id, limit: 1 });
	const older = page1.cursor ? await link.call("session.history", { agentId: a.id, cursor: page1.cursor, limit: 100 }) : { items: [] };
	const historyRow = (older.items as Json[]).find((i) => i.callId === callId);
	check(settled(scriptOf(historyRow)), "4 past: parked session.history has the script", brief(scriptOf(historyRow)));
	// The parked session's find counts its bash row as the app shows it: `print(f"{a}")` is in the
	// script's rows only (the command reads `echo "$a"`).
	const found = await link.call("session.find", { agentId: a.id, query: 'print(f"{a}")' });
	note("find", `parked session.find 'print(f"{a}")': ${JSON.stringify(found.hits)} of ${found.rows} rows`);
	check((found.hits as Json[]).some((h) => h.id === `t:${callId}` && h.count === 1), "4 past: the parked session's find counts the bash row with its script (session.find)", found);

	const bCall = [...savedBash(b.file).keys()].at(-1);
	await markDone(link, b);
	await until("hostd.log to say b's bridge is gone", 15_000, () => hostdLog(0, new RegExp(`bridge disconnected.*session_id=${esc(b.sid)}`)).length > 0);
	const liveBridges = (link.host.agents ?? []).filter((x: Json) => x.omp?.linkVia === "bridge" && x.omp?.link === "live");
	check(liveBridges.length === 0, "4 past: no bridge is connected now", liveBridges.map((x: Json) => x.id));
	mark = logSize();
	t = Date.now();
	const first = await link.call("search.read", { file: b.file });
	const firstMs = Date.now() - t;
	const firstRow = (first.items as Json[]).find((i) => i.callId === bCall);
	note("read", `search.read ${b.file} (no bridge): ${firstMs} ms, script: ${brief(scriptOf(firstRow))}`);
	const presentedB = await soft(until("the one-shot omp to present b's trace", 60_000, () => hostdLog(mark, new RegExp(`bash scripts presented.*owner="?${esc(b.file)}"?.*scripts=1`)).at(-1)));
	note("hostd", presentedB ?? "no \"bash scripts presented\" line for b's file");
	for (const l of hostdLog(mark, /bash scripts not presented/)) note("hostd", l);
	t = Date.now();
	const next = await link.call("search.read", { file: b.file });
	const nextMs = Date.now() - t;
	const nextRow = (next.items as Json[]).find((i) => i.callId === bCall);
	note("read", `search.read again: ${nextMs} ms, script: ${brief(scriptOf(nextRow))}`);
	check(settled(scriptOf(nextRow)), "4 past: with no bridge connected the next read has the script (one-shot present mode)", { first: brief(scriptOf(firstRow)), next: brief(scriptOf(nextRow)) });
	check(hostdLog(mark, /bridge request.*op="?shellPresent/).length === 0, "4 past: no bridge was asked (the one-shot omp presented it)", hostdLog(mark, /bridge request.*op="?shellPresent/));
	const parkedB = await link.call("session.open", { agentId: b.id, limit: 200 });
	check(settled(scriptOf((parkedB.items as Json[]).find((i) => i.callId === bCall))), "4 past: b's parked session.open has the script", undefined);
	// A presentation that fails is no answer, but it is not asked for again at once: the file's reads
	// answer from the cache (without waiting) for 60 s, then a read asks again. The deployed companion
	// extension is away for one read (as while it is replaced), on a past session never read before.
	const unread = `${dirname(b.file)}/${new Date().toISOString().replace(/[:.]/g, "-")}_svl-unread.jsonl`;
	copyFileSync(b.file, unread);
	const ext = `${HOSTD_HOME}/ext/teleflock-bridge.ts`;
	mark = logSize();
	renameSync(ext, `${ext}.away`);
	const failedAt = Date.now();
	const failed = await link.call("search.read", { file: unread }).finally(() => renameSync(`${ext}.away`, ext));
	const failedRow = (failed.items as Json[]).find((i) => i.callId === bCall);
	for (const l of hostdLog(mark, /bash scripts not presented/)) note("hostd", l);
	note("read", `search.read ${unread} (extension away): script: ${brief(scriptOf(failedRow))}`);
	const reads: { after: number; ms: number; script?: Json }[] = [];
	const retried = await soft(
		until(
			"a read after the back-off to have the script",
			90_000,
			async () => {
				const started = Date.now();
				const script = scriptOf(((await link.call("search.read", { file: unread })).items as Json[]).find((i) => i.callId === bCall));
				reads.push({ after: started - failedAt, ms: Date.now() - started, script });
				return script;
			},
			5_000,
		),
	);
	const backingOff = reads.filter((r) => !r.script);
	note("read", `extension back: ${backingOff.length} read(s) without the script (${backingOff.map((r) => `+${(r.after / 1000).toFixed(0)}s ${r.ms} ms`).join(", ")}), then +${((reads.at(-1)?.after ?? 0) / 1000).toFixed(0)}s: ${brief(retried)}`);
	// One presentation per attempt ("bash scripts presented", also after a failure): the failed one, then the one after the back-off.
	const attempts = hostdLog(mark, new RegExp(`bash scripts presented.*${esc(unread)}`));
	const warnings = hostdLog(mark, new RegExp(`bash scripts not presented.*${esc(unread)}`));
	for (const l of attempts) note("hostd", l);
	check(!scriptOf(failedRow) && warnings.length === 1 && backingOff.length > 0 && backingOff.every((r) => r.ms < 1000), "4 past: after a failed presentation the file's reads answer from the cache at once", { warnings: warnings.length, reads: backingOff });
	check(settled(retried) && attempts.length === 2 && (reads.at(-1)?.after ?? 0) >= 59_000, "4 past: nothing is asked again until the 60 s back-off is over; then a read asks again and has the script", { attempts: attempts.length, after: reads.at(-1)?.after, retried: brief(retried) });

	// 5 settings
	t = Date.now();
	const settings = await link.call("omp.settings", { refresh: true });
	note("settings", `omp.settings: ${Date.now() - t} ms, source ${settings.source}, omp ${settings.version}, ${settings.settings?.length} settings, config ${settings.configPath}`);
	check(settings.source === "schema" && !!ompVersion && settings.version === ompVersion && settings.settings?.length > 100, `5 settings: omp.settings reads the agents' omp ${ompVersion}'s schema (dump mode)`, { source: settings.source, version: settings.version, n: settings.settings?.length });
	const creds = (settings.settings as Json[]).filter((s) => s.credential && s.type === "string");
	const key = (["searxng.token", "hindsight.apiToken"].find((k) => creds.some((s) => s.id === k)) ?? creds[0]?.id) as string | undefined;
	const secret = `svl-lab-secret-${crypto.randomUUID()}`;
	if (!key) check(false, "5 settings: the schema names a credential setting");
	else {
		mark = logSize();
		t = Date.now();
		const after = await link.call("omp.settingsSet", { changes: [{ key, value: secret }] }).catch((e) => ({ error: String(e) }) as Json);
		const entry = (after.settings as Json[] | undefined)?.find((s) => s.id === key);
		note("settings", `omp.settingsSet ${key}: ${Date.now() - t} ms, ${after.error ?? `answer: credential=${entry?.credential} redacted=${entry?.redacted} value=${entry?.value === undefined ? "absent" : "PRESENT"}`}`);
		const config = readFileSync(`${OMP_AGENT}/config.yml`, "utf8");
		const leaked = readFileSync(HOSTD_LOG, "utf8").includes(secret);
		check(!after.error && entry?.redacted === true && entry?.value === undefined, "5 settings: omp.settingsSet of a credential answers it set and redacted", after.error ?? entry);
		check(config.includes(secret), `5 settings: the value is in the lab's ${OMP_AGENT}/config.yml`, undefined);
		check(!leaked && hostdLog(mark, /omp config write.*via="?bridge/).length === 1, "5 settings: written through the settings-write mode, the value not in hostd.log", hostdLog(mark, /omp config write/));
	}

	// 1 bridge (omp's logs, after every omp of the lab ran)
	const omp = ompLogFailures();
	note("omp", `${omp.files} omp log file(s) under ${OMP_HOME}/.omp/logs, "Failed to load extension": ${omp.hits.length}`);
	check(omp.files > 0 && omp.hits.length === 0, "1 bridge: no \"Failed to load extension\" in omp's logs", omp.hits.slice(0, 3));

	note("done", failures.length ? `${failures.length} check(s) failed: ${failures.join("; ")}` : "every check held");
	await link.close();
	return failures.length ? 2 : 0;
}

main()
	.then((code) => process.exit(code))
	.catch((e) => {
		note("ERROR", String(e?.stack ?? e));
		process.exit(1);
	});
