#!/usr/bin/env bun
/**
 * Secrets lab driver (architecture §3.38, docs/bridge-protocol.md "Secrets"): plays the TeleFlock app
 * against the lab tf-hostd (setup.sh) through `tf-hostd attach`, with an agent hostd starts on the
 * real omp and the working tree's bridge, the mock provider scripting its turns (mock.ts).
 *
 *   start    the agent runs the lab's pinned omp (the board names its version) with the working
 *            tree's bridge and the lab's TMPDIR; its session meta counts secrets; `agent.secrets`
 *            lists none, omp masks them
 *   send     `agent.secretSend`: the file holds exactly the value (0600, folders 0700), its metadata
 *            does not; the answer and the agent's message name the file and omp's placeholder, never
 *            the value; the agent's bash measures the file (size, sha256), `cat` shows the model the
 *            placeholder, the placeholder in a command's arguments runs as the value (same sha256);
 *            `agent.secrets` lists it without a value
 *   request  `request_secret`: a secret dialog (Needs you: confirm, no options, `secret` with name and
 *            reason; the dialog says where to answer for apps that cannot mask); answered with text:
 *            the file appears (0600 in 0700 folders), the tool result carries path and placeholder
 *            only, `cat` is masked
 *   decline  answered with a decline: the tool result says so, no file; a secret sent while that
 *            dialog waits (`followUp`): refused as agent_blocked, or stored and delivered after it
 *   again    asked again for a stored name: no dialog, the stored one comes back
 *   multi    a multi-line value given in the app: stored byte for byte, masked as a whole
 *   delete   `agent.secretDelete`: file and metadata gone, the count follows; again: not_found;
 *            the activity feed names the secrets given and declined, nothing more
 *   paste    omp's own TUI in a lab tmux server (a bridge deployed under a home no tf-hostd serves):
 *            several lines pasted (bracketed paste) into request_secret's masked one-line input;
 *            what it stores
 *   leaks    every value (each random part) searched in lab-owned paths only: omp's session files,
 *            tf-hostd's log at debug level, the mock's request bodies (what the model got), every
 *            frame tf-hostd sent this driver, then the whole lab dir (its TMPDIR, omp's logs,
 *            tf-hostd's state, herdr's state) but the secrets folders and the pinned binaries: none
 *            found; the same search finds the kept values in the secrets folders (it works)
 *
 * Usage (inside the lab's network namespace; setup.sh prints the command):
 *   scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/secrets/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env [--out DIR]
 *   --out DIR   also writes the run's log there (secrets-lab.log)
 * Writes <logs>/drive-<time>.log and <logs>/frames.jsonl (every frame tf-hostd sent). Never writes a
 * value anywhere and reads nothing outside the lab. Exit 0: every check held; 2: a check failed;
 * 1: error. The lab keeps running.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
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
const { LAB, ROOT, HOSTD, SESSION, RELAY_PORT, WORK, HOSTD_HOME, OMP, OMP_AGENT, OMP_HOME, BRIDGE, LOGS } = L as Record<string, string>;
if (!LAB || !HOSTD || !ROOT?.startsWith("/tmp/tf-lab-") || !HOSTD_HOME?.startsWith(ROOT) || process.env.TF_LAB !== LAB) {
	console.error("drive: run inside scripts/lab/run <lab> with --lab-env of that lab (setup.sh writes it)");
	process.exit(1);
}
const OUT = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
const MODEL = "mock/lab-1";
/** omp's TUI for the paste check: a bridge deployed under its own home, where no tf-hostd listens. */
const PASTE_HOME = `${ROOT}/paste-home`;

const t0 = Date.now();
const logFile = `${LOGS}/drive-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.log`;
const framesFile = `${LOGS}/frames.jsonl`;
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

// ── the values: random, never written by this driver, searched for at the end ──────────────────
const token = (tag: string) => `tfsl-${tag}-${randomBytes(18).toString("base64url")}`;
const SEND = token("send");
const ASKED = token("ask");
const KEY_LINES = [token("key1"), token("key2")];
const KEY = `-----BEGIN LAB KEY-----\n${KEY_LINES.join("\n")}\n-----END LAB KEY-----\n`;
const PASTE_LINES = [token("paste1"), token("paste2")];
const BUSY = token("busy");
/** What the leak search looks for, by label (a log names the label, never the value). */
const VALUES: Record<string, string> = { SEND, ASKED, KEY1: KEY_LINES[0]!, KEY2: KEY_LINES[1]!, PASTE1: PASTE_LINES[0]!, PASTE2: PASTE_LINES[1]!, BUSY };
const holds = (text: string, ...values: string[]) => values.some((v) => text.includes(v));
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const bytes = (v: string) => Buffer.byteLength(v);
const mode = (p: string) => (existsSync(p) ? statSync(p).mode & 0o777 : -1);

// ── what the app holds of one agent session ─────────────────────────────────────────────────────
class Session {
	items = new Map<string, Json>();
	order: string[] = [];
	meta: Json = {};
	ui: Json | null = null;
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
			case "ui":
				this.ui = ev.request ?? null;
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
		this.ui = snapshot.ui ?? null;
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

// ── the app's link: `tf-hostd attach`, JSON lines; every frame it gets goes to frames.jsonl ───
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
					appendFileSync(framesFile, `${line}\n`);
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
				if (op.op !== "agent") continue;
				this.host.agents = (this.host.agents ?? []).filter((a: Json) => a.id !== op.id);
				if (op.value) this.host.agents.push(op.value);
			}
		else if (m.t === "session") this.sessions.get(m.agentId)?.apply(m.ev);
		else if (m.t === "res") {
			const p = this.pending.get(m.id);
			this.pending.delete(m.id);
			if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code, hint: m.error.hint }));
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
	/** The error code a call fails with, or `ok`. */
	async failure(method: string, params: Json): Promise<{ code: string; message: string }> {
		return this.call(method, params).then(
			() => ({ code: "ok", message: "" }),
			(e) => ({ code: String(e.code ?? "?"), message: String(e.message) }),
		);
	}
	async hello(): Promise<void> {
		this.send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.9.8", platform: "linux", device: "secrets-driver" }, herdrSession: SESSION });
		await Promise.race([this.welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
		this.pinger = setInterval(() => this.send({ t: "ping", ts: Date.now() }), 10_000);
	}
	async open(agentId: string): Promise<{ session: Session; snapshot: Json }> {
		const session = new Session();
		this.sessions.set(agentId, session);
		const snapshot = await this.call("session.open", { agentId, limit: 200 });
		session.opened(snapshot);
		return { session, snapshot };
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

// ── what the model got (the mock's request bodies) ─────────────────────────────────────────────
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}
/** The newest request whose step (mock.ts) is `step`: a turn's last request holds all its calls. */
function lastBody(step: string): Json | undefined {
	const file = `${LOGS}/mock-bodies.jsonl`;
	if (!existsSync(file)) return undefined;
	const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const r = JSON.parse(lines[i]!);
		if (r.step === step) return r.body;
	}
	return undefined;
}
/** In request `body`: the call mock.ts made as `step` and the result the model got for it. */
function callIn(body: Json | undefined, step: string): { input?: Json; result?: string } {
	const out: { input?: Json; result?: string } = {};
	for (const m of body?.messages ?? [])
		for (const b of Array.isArray(m.content) ? m.content : []) {
			if (b?.type === "tool_use" && String(b.id).startsWith(`toolu_${step}_`)) out.input = b.input;
			if (b?.type === "tool_result" && String(b.tool_use_id).startsWith(`toolu_${step}_`)) out.result = textOf(b.content);
		}
	return out;
}

// ── the leak search ─────────────────────────────────────────────────────────────────────────────
interface Searched {
	files: number;
	bytes: number;
	/** `path: LABEL` for each value found. */
	hits: string[];
}
/** Every regular file under `dir` (a lab path; symlinks not followed) but those under `skip`,
 *  searched for every value of {@link VALUES}. */
function search(dir: string, skip: string[] = [], out: Searched = { files: 0, bytes: 0, hits: [] }): Searched {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of names) {
		const p = join(dir, name);
		if (skip.includes(p)) continue;
		let st;
		try {
			st = lstatSync(p);
		} catch {
			continue;
		}
		if (st.isDirectory()) search(p, skip, out);
		else if (st.isFile()) {
			let buf: Buffer;
			try {
				buf = readFileSync(p);
			} catch {
				continue;
			}
			out.files++;
			out.bytes += buf.length;
			for (const [label, value] of Object.entries(VALUES)) if (buf.includes(value)) out.hits.push(`${p}: ${label}`);
		}
	}
	return out;
}
const brief = (s: Searched) => `${s.files} files, ${(s.bytes / 1024).toFixed(0)} KiB`;

// ── omp's TUI in the lab's own tmux server ─────────────────────────────────────────────────────
function tmux(...args: string[]): string {
	const r = Bun.spawnSync(["tmux", "-L", "secrets", "-f", "/dev/null", ...args], { env: { ...process.env, TMUX_TMPDIR: `${ROOT}/run` }, cwd: WORK, stdout: "pipe", stderr: "pipe" });
	if (r.exitCode !== 0) throw new Error(`tmux ${args[0]}: ${r.stderr.toString().trim()}`);
	return r.stdout.toString();
}
const pane = () => tmux("capture-pane", "-p", "-J", "-t", "paste");

async function main(): Promise<number> {
	note("setup", `secrets lab ${LAB}: hostd ${HOSTD}, omp ${OMP}, bridge ${BRIDGE}`);
	const link = new Link();
	await link.hello();

	// ── start ──────────────────────────────────────────────────────────────────────────────────
	const started = await link.call("agent.start", { target: { kind: "cwd", cwd: WORK, label: "secrets-lab" }, spec: { kind: "omp", name: "secrets", model: MODEL, plan: false } });
	const agentId: string = started.agentId ?? (await until("the started agent on the board", 120_000, () => (link.host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id));
	const first = await until("the agent's bridge to go live", 180_000, () => (link.agent(agentId).omp?.link === "live" ? link.agent(agentId) : undefined));
	note("agent", `${agentId} in pane ${first.paneId}: omp ${first.omp.version}, pid ${first.omp.pid}, session ${first.omp.sessionId}`);
	const exe = first.omp.pid ? readlinkSync(`/proc/${first.omp.pid}/exe`) : "";
	check(exe === OMP, "the agent runs the lab's pinned omp", { exe, pinned: OMP });
	const tmpdir = first.omp.pid ? readFileSync(`/proc/${first.omp.pid}/environ`, "utf8").split("\0").find((e) => e.startsWith("TMPDIR="))?.slice(7) : undefined;
	check(tmpdir === `${ROOT}/tmp`, "its temporary files stay in the lab (TMPDIR)", tmpdir);
	// The pinned omp's own version (`omp --version` prints `omp/<version>`).
	const pinned = Bun.spawnSync([OMP, "--version"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim().replace(/^omp\//, "");
	check(!!pinned && String(first.omp.version).includes(pinned), `omp ${pinned} (the pinned one) on the board`, first.omp.version);
	const connected = await until("hostd.log to say the agent's bridge connected", 15_000, () =>
		(existsSync(`${HOSTD_HOME}/hostd.log`) ? readFileSync(`${HOSTD_HOME}/hostd.log`, "utf8") : "").split("\n").findLast((l) => l.includes("bridge connected") && l.includes(String(first.omp.sessionId))),
	).catch(() => "");
	check(first.omp.bridge === true && connected.split(/\s+/).includes(`version=${BRIDGE_VERSION}`), `its bridge ${BRIDGE_VERSION} connected (hostd.log)`, connected);
	const { session } = await link.open(agentId);
	const sid: string = session.meta.sessionId;
	const dir = `${HOSTD_HOME}/secrets/${sid}`;
	check(typeof sid === "string" && session.meta.secrets === 0, "its session meta counts secrets (0): this host keeps them", { sessionId: sid, secrets: session.meta.secrets });
	const list0 = await until("omp's masking in agent.secrets", 30_000, async () => {
		const l = await link.call("agent.secrets", { agentId });
		return l.masking === "omp" ? l : undefined;
	}).catch(() => link.call("agent.secrets", { agentId }));
	check(list0.masking === "omp" && list0.secrets?.length === 0 && list0.sessionId === sid && list0.dir === dir, "agent.secrets: none yet, omp masks them, their folder", list0);

	/** Rows of the session that arrived after `seen`. */
	const fresh = (seen: Set<string>) => session.rows().filter((r) => !seen.has(r.id));
	/** The turn's closing assistant line `SECRETS-LAB <what>` that came after `seen`. */
	const turnEnd = async (what: string, seen: Set<string>, ms = 120_000): Promise<string> => {
		const row = await until(`"SECRETS-LAB ${what}"`, ms, () => fresh(seen).find((r) => r.kind === "assistant" && !r.streaming && String(r.text ?? "").includes(`SECRETS-LAB ${what}`)));
		await until("the agent to settle", 60_000, () => link.agent(agentId).state !== "working" && !link.agent(agentId).needs).catch((e) => note("wait", String(e)));
		const line = String(row.text).split("\n").find((l: string) => l.includes("SECRETS-LAB"))!;
		note("turn", line);
		return line;
	};
	const prompt = async (text: string): Promise<Set<string>> => {
		const seen = new Set(session.order);
		note("prompt", text);
		await link.call("agent.prompt", { agentId, text, images: [], delivery: "auto" });
		return seen;
	};
	const secretDialog = (name: string, ms = 90_000) => until(`the secret dialog for ${name}`, ms, () => (link.agent(agentId).needs?.secret?.name === name ? link.agent(agentId) : undefined));
	/** A secret's file, its metadata and the modes along its path. */
	const fileFacts = (name: string) => {
		const file = `${dir}/${name}`;
		const metaFile = `${dir}/.meta/${name}.json`;
		const meta = existsSync(metaFile) ? readFileSync(metaFile, "utf8") : "";
		const folders = { root: mode(`${HOSTD_HOME}/secrets`), dir: mode(dir), meta: mode(`${dir}/.meta`) };
		return { file, exists: existsSync(file), mode: mode(file), metaMode: mode(metaFile), meta, folders, privateFolders: Object.values(folders).every((m) => m === 0o700) };
	};

	// ── send ───────────────────────────────────────────────────────────────────────────────────
	let seen = new Set(session.order);
	const sent = await link.call("agent.secretSend", { agentId, name: "LAB_TOKEN", value: SEND, note: "Registry token for the lab", deliver: "auto" });
	const placeholder: string = sent.placeholder ?? "";
	note("sent", `masking ${sent.masking}, placeholder ${placeholder}, path ${sent.secret?.path}, ${sent.secret?.size} bytes`);
	check(!holds(JSON.stringify(sent), SEND), "agent.secretSend's answer holds no value");
	check(sent.masking === "omp" && placeholder.length > 4 && !sent.replaced, "omp masks it: its placeholder comes back", { masking: sent.masking, placeholder, replaced: sent.replaced });
	check(sent.secret?.path === `${dir}/LAB_TOKEN` && sent.secret?.size === bytes(SEND) && sent.secret?.source === "sent" && sent.secret?.note === "Registry token for the lab", "…with its file, size, source and note", sent.secret);
	let f = fileFacts("LAB_TOKEN");
	check(f.exists && readFileSync(f.file, "utf8") === SEND && f.mode === 0o600, "the file holds exactly the value, mode 0600", { mode: f.mode.toString(8) });
	check(f.privateFolders && f.metaMode === 0o600, "…in 0700 folders (secrets, the session's, .meta), metadata 0600", f.folders);
	check(!holds(f.meta, SEND) && /"source":"sent"/.test(f.meta), "its metadata holds no value", f.meta);
	const sendEnd = await turnEnd("send LAB_TOKEN done", seen);
	// omp keeps its keyed placeholder in the session and the transcript, and shows the model a short
	// reference of its own per request (`$$SEC1$$`); the user's message reads the secret as `@s:<omp id>`.
	const told = String(fresh(seen).find((r) => r.kind === "user" && String(r.text ?? "").includes("the user sent you a secret, LAB_TOKEN"))?.text ?? "");
	const toldAs = told.includes(placeholder) ? placeholder : /tool output shows (\S+) in its place/.exec(told)?.[1];
	check(told.includes(f.file) && !!toldAs && !holds(told, SEND), `the agent's message in the transcript names the file and ${toldAs}, never the value`, told);
	const sendBody = lastBody("send-done");
	const asked1 = (sendBody?.messages ?? []).filter((m: Json) => m.role === "user").map((m: Json) => textOf(m.content)).find((t: string) => t.includes("the user sent you a secret, LAB_TOKEN")) ?? "";
	const alias = /tool output shows (\$\$\S+\$\$) in its place/.exec(asked1)?.[1] ?? "";
	check(asked1.includes(f.file) && !!alias && !holds(asked1, SEND), `the model got that message with the file and omp's placeholder (${alias}), never the value`, asked1);
	const measure = callIn(sendBody, "send-measure");
	check(measure.result?.split("\n")[0]?.trim() === String(bytes(SEND)) && !!measure.result?.includes(sha(SEND)), "its bash read the file: `wc -c` gives the size, `sha256sum` the value's hash", measure.result);
	const cat = callIn(sendBody, "send-cat");
	check(!!alias && !!cat.result?.includes(alias) && !holds(cat.result ?? "", SEND), "`cat FILE`: the model sees that placeholder, not the value", cat.result);
	const swap = callIn(sendBody, "send-swap");
	check(!!alias && !!swap.input?.command?.includes(alias) && !!swap.result?.includes(sha(SEND)), "that placeholder in a bash command's arguments runs as the value (same sha256)", { command: swap.input?.command, result: swap.result });
	note("send", sendEnd);
	// omp's own TUI in the agent's herdr pane (the lab's herdr): what the user's terminal shows of those calls.
	const tui = Bun.spawnSync(["herdr", "--session", SESSION!, "pane", "read", first.paneId, "--source", "recent", "--lines", "400"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
	check(tui.includes("Hashing the secret by its placeholder") && !holds(tui, SEND), "omp's own TUI (the agent's pane) shows those calls without the value", { lines: tui.split("\n").length });
	const list1 = await link.call("agent.secrets", { agentId });
	const one = (list1.secrets ?? []).find((s: Json) => s.name === "LAB_TOKEN") ?? {};
	check(!holds(JSON.stringify(list1), SEND) && !("value" in one) && one.size === bytes(SEND) && one.path === f.file, "agent.secrets lists it (name, path, size, source, note), no value", one);
	await until("the session meta to count it", 10_000, () => session.meta.secrets === 1).catch(() => {});
	check(session.meta.secrets === 1, "the session meta counts 1", session.meta.secrets);

	// ── request ────────────────────────────────────────────────────────────────────────────────
	seen = await prompt("SECRETS-LAB ASK LAB_DB_PASSWORD");
	const askA = await secretDialog("LAB_DB_PASSWORD");
	const needs = askA.needs;
	note("needs", JSON.stringify({ kind: needs.kind, title: needs.title, question: needs.question, detail: needs.detail, options: needs.options, answerable: needs.answerable, secret: needs.secret }));
	const reason = "The secrets lab needs LAB_DB_PASSWORD to finish its check.";
	check(needs.kind === "confirm" && needs.title === "Secret" && needs.options?.length === 0 && needs.answerable === true, "Needs you: a confirm titled Secret, no options, answerable", needs);
	check(needs.question === "The agent asks for the secret LAB_DB_PASSWORD" && needs.detail === reason && needs.secret?.reason === reason && !needs.secret?.multiline, "…asking for LAB_DB_PASSWORD with the agent's reason", needs.secret);
	const ui = await until("the session's dialog", 10_000, () => session.ui?.secret && session.ui).catch(() => session.ui);
	check(ui?.kind === "confirm" && ui?.secret?.name === "LAB_DB_PASSWORD" && (ui?.options ?? []).length === 0 && ui?.initial == null && /update TeleFlock/.test(ui?.message ?? ""), "the dialog: secret, no prefill, a message for apps that cannot mask it", ui);
	await link.call("agent.answer", { agentId, requestId: needs.requestId, answer: { choices: [], text: ASKED, cancel: false, chat: false } });
	// The value's file is renamed into place before its metadata's: wait for both.
	f = await until("the requested secret's file and metadata", 30_000, () => {
		const facts = fileFacts("LAB_DB_PASSWORD");
		return facts.exists && facts.meta ? facts : undefined;
	});
	check(readFileSync(f.file, "utf8") === ASKED && f.mode === 0o600 && f.privateFolders, "answered: the file holds the value, 0600 in 0700 folders", { mode: f.mode.toString(8), folders: f.folders });
	check(!holds(f.meta, ASKED) && /"source":"requested"/.test(f.meta) && f.meta.includes(reason), "its metadata: requested, the reason, no value", f.meta);
	await turnEnd("ask LAB_DB_PASSWORD done", seen);
	const askBody = lastBody("ask-done");
	const req = callIn(askBody, "ask-request");
	const askedPh = /tool output shows (\$\$\S+\$\$) in its place/.exec(req.result ?? "")?.[1] ?? "";
	check(!!req.result?.includes(`in the file ${f.file} (`) && !!askedPh && !holds(req.result ?? "", ASKED), `request_secret's result: the path and omp's placeholder (${askedPh}), never the value`, req.result);
	const reqRow = fresh(seen).find((r) => r.kind === "tool" && r.tool === "request_secret");
	check(!!reqRow && !holds(JSON.stringify(reqRow), ASKED), "its transcript row holds no value", reqRow && { status: reqRow.status, output: reqRow.output });
	const askMeasure = callIn(askBody, "ask-measure");
	const askCat = callIn(askBody, "ask-cat");
	check(askMeasure.result?.split("\n")[0]?.trim() === String(bytes(ASKED)) && !!askMeasure.result?.includes(sha(ASKED)), "its bash reads the file (size, sha256)", askMeasure.result);
	check(!!askedPh && !!askCat.result?.includes(askedPh) && !holds(askCat.result ?? "", ASKED), "`cat FILE` shows the model that placeholder", askCat.result);

	// ── decline, and a secret sent meanwhile ──────────────────────────────────────────────────
	seen = await prompt("SECRETS-LAB ASK LAB_DECLINED");
	const askD = await secretDialog("LAB_DECLINED");
	// The app keeps the composer's Send a secret… open while a dialog waits; hostd refuses only when
	// herdr reports the agent blocked (the message could land in the dialog on the terminal path).
	const busy = await link.failure("agent.secretSend", { agentId, name: "LAB_OTHER", value: BUSY, deliver: "followUp" });
	note("busy", `agent.secretSend while the dialog waits: ${busy.code}${busy.message ? ` (${busy.message})` : ""} (herdr state ${link.agent(agentId).state})`);
	check(busy.code === "ok" || busy.code === "agent_blocked", "a secret sent while the dialog waits: stored and queued after the turn, or refused as agent_blocked", busy);
	await link.call("agent.answer", { agentId, requestId: askD.needs.requestId, answer: { choices: [], cancel: true, chat: false } });
	const declined = await turnEnd("ask LAB_DECLINED declined", seen);
	check(declined.includes("The user declined to give LAB_DECLINED"), "a decline: the tool result says the user declined", declined);
	check(!fileFacts("LAB_DECLINED").exists, "…and no file");
	if (busy.code === "ok") {
		const otherEnd = await turnEnd("send LAB_OTHER done", seen);
		const otherBody = lastBody("send-done");
		const otherCat = callIn(otherBody, "send-cat");
		check(!!callIn(otherBody, "send-measure").result?.includes(sha(BUSY)) && !holds(otherCat.result ?? "", BUSY), "…the queued message reached the agent after the dialog: its bash used that file, `cat` masked", { end: otherEnd, cat: otherCat.result });
	}

	// ── again ──────────────────────────────────────────────────────────────────────────────────
	seen = await prompt("SECRETS-LAB ASK LAB_DB_PASSWORD");
	let dialogShown = false;
	const watch = setInterval(() => {
		if (link.agent(agentId).needs?.secret) dialogShown = true;
	}, 100);
	await turnEnd("ask LAB_DB_PASSWORD done", seen);
	clearInterval(watch);
	const again = callIn(lastBody("ask-done"), "ask-request");
	check(!dialogShown && !!again.result?.startsWith("The user gave LAB_DB_PASSWORD before.") && !holds(again.result ?? "", ASKED), "asked again: no dialog, the stored secret comes back", again.result);

	// ── multi ──────────────────────────────────────────────────────────────────────────────────
	seen = await prompt("SECRETS-LAB ASK LAB_KEY multiline");
	const askM = await secretDialog("LAB_KEY");
	check(askM.needs.secret?.multiline === true, "a multi-line request says so (secret.multiline)", askM.needs.secret);
	await link.call("agent.answer", { agentId, requestId: askM.needs.requestId, answer: { choices: [], text: KEY, cancel: false, chat: false } });
	f = await until("the key's file", 30_000, () => (fileFacts("LAB_KEY").exists ? fileFacts("LAB_KEY") : undefined));
	check(readFileSync(f.file, "utf8") === KEY && f.mode === 0o600, "a multi-line value given in the app is stored byte for byte (its trailing newline too)", { size: statSync(f.file).size, expected: bytes(KEY) });
	await turnEnd("ask LAB_KEY done", seen);
	const keyBody = lastBody("ask-done");
	const keyPh = /tool output shows (\$\$\S+\$\$) in its place/.exec(callIn(keyBody, "ask-request").result ?? "")?.[1] ?? "";
	const keyCat = callIn(keyBody, "ask-cat");
	check(!!keyPh && !!keyCat.result?.includes(keyPh) && !holds(keyCat.result ?? "", ...KEY_LINES), "`cat` of the key: masked as a whole", keyCat.result);
	check(!!callIn(keyBody, "ask-measure").result?.includes(sha(KEY)), "…and its file hashes to the value");

	// ── delete ─────────────────────────────────────────────────────────────────────────────────
	const afterDelete = await link.call("agent.secretDelete", { agentId, name: "LAB_TOKEN" });
	const names = (afterDelete.secrets ?? []).map((s: Json) => s.name).sort();
	f = fileFacts("LAB_TOKEN");
	const kept = busy.code === "ok" ? ["LAB_DB_PASSWORD", "LAB_KEY", "LAB_OTHER"] : ["LAB_DB_PASSWORD", "LAB_KEY"];
	check(JSON.stringify(names) === JSON.stringify(kept) && !f.exists && f.metaMode === -1, "agent.secretDelete: the file and its metadata are gone, the others listed", names);
	await until("the count to follow", 10_000, () => session.meta.secrets === kept.length).catch(() => {});
	check(session.meta.secrets === kept.length, `the session meta counts ${kept.length}`, session.meta.secrets);
	const twice = await link.failure("agent.secretDelete", { agentId, name: "LAB_TOKEN" });
	check(twice.code === "not_found", "deleting it again: not_found", twice);

	// ── activity: the feed names the secret only ───────────────────────────────────────────────
	const activity = ((await link.call("host.activity", { agentId, limit: 50 })).events ?? []).filter((e: Json) => /a secret$/.test(e.title)).map((e: Json) => ({ title: e.title, detail: e.detail }));
	note("activity", JSON.stringify(activity));
	check(activity.some((a: Json) => a.title === "Gave a secret" && a.detail === "LAB_DB_PASSWORD") && activity.some((a: Json) => a.title === "Declined to give a secret" && a.detail === "LAB_DECLINED"), "the activity feed: gave / declined, with the name only", activity);

	// ── paste: several lines into omp's own masked input ───────────────────────────────────────
	await paste();

	// ── leaks ──────────────────────────────────────────────────────────────────────────────────
	await link.close();
	const secretsDirs = [`${HOSTD_HOME}/secrets`, `${PASTE_HOME}/secrets`];
	const binaries = [`${ROOT}/bin`, `${ROOT}/pinned`, `${ROOT}/omp-natives`];
	const sessions = search(`${OMP_AGENT}/sessions`);
	check(sessions.files > 0 && sessions.hits.length === 0, `omp's session files (${brief(sessions)}): no value`, sessions.hits);
	const hostdLogs = [`${HOSTD_HOME}/hostd.log`, `${HOSTD_HOME}/hostd.log.1`, `${LOGS}/hostd.stderr`].filter(existsSync);
	const logHits = hostdLogs.flatMap((p) => Object.entries(VALUES).filter(([, v]) => readFileSync(p).includes(v)).map(([k]) => `${p}: ${k}`));
	check(hostdLogs.length > 0 && logHits.length === 0, `tf-hostd's log at debug level (${hostdLogs.map((p) => `${p.split("/").pop()} ${(statSync(p).size / 1024).toFixed(0)} KiB`).join(", ")}): no value`, logHits);
	const model = [`${LOGS}/mock.log`, `${LOGS}/mock-bodies.jsonl`].filter(existsSync);
	const modelHits = model.flatMap((p) => Object.entries(VALUES).filter(([, v]) => readFileSync(p).includes(v)).map(([k]) => `${p}: ${k}`));
	check(model.length === 2 && modelHits.length === 0, `what the model got (mock-bodies.jsonl, ${(statSync(`${LOGS}/mock-bodies.jsonl`).size / 1024).toFixed(0)} KiB): no value`, modelHits);
	const frames = readFileSync(framesFile);
	const frameHits = Object.entries(VALUES).filter(([, v]) => frames.includes(v)).map(([k]) => k);
	check(frames.length > 0 && frameHits.length === 0, `every frame tf-hostd sent the app (frames.jsonl, ${(frames.length / 1024).toFixed(0)} KiB): no value`, frameHits);
	const all = search(ROOT, [...secretsDirs, ...binaries]);
	check(all.hits.length === 0, `the whole lab dir, its TMPDIR included, but the secrets folders and binaries (${brief(all)}): no value`, all.hits);
	const control = search(`${HOSTD_HOME}/secrets`);
	const found = new Set(control.hits.map((h) => h.split(": ").pop()));
	check(found.has("ASKED") && found.has("KEY1") && found.has("KEY2") && !found.has("SEND") && found.has("BUSY") === (busy.code === "ok"), "the same search finds the kept values in their files (the deleted one is gone)", [...found]);

	note("done", failures.length ? `${failures.length} of ${passed + failures.length} checks failed: ${failures.join("; ")}` : `all ${passed} checks held`);
	return failures.length ? 2 : 0;
}

/** omp's TUI in the lab's tmux server, its bridge with no tf-hostd to reach (so omp's own masked
 *  input is the only one): `request_secret` with `multiline`, several lines pasted with bracketed
 *  paste, Enter; what it stored. */
async function paste(): Promise<void> {
	mkdirSync(`${PASTE_HOME}/ext`, { recursive: true });
	copyFileSync(BRIDGE, `${PASTE_HOME}/ext/teleflock-bridge.ts`);
	tmux("new-session", "-d", "-s", "paste", "-x", "160", "-y", "50", `${OMP} --model ${MODEL} -e ${PASTE_HOME}/ext/teleflock-bridge.ts`);
	await until("omp's TUI", 90_000, () => /lab-1|Secrets Lab Mock/.test(pane()), 500);
	await sleep(1500);
	tmux("send-keys", "-t", "paste", "-l", "SECRETS-LAB ASK PASTE_KEY multiline");
	await sleep(300);
	tmux("send-keys", "-t", "paste", "Enter");
	const asking = await until("omp's masked input", 90_000, () => {
		const p = pane();
		return p.includes("asks for the secret PASTE_KEY") ? p : undefined;
	}, 500);
	const frame = asking.split("\n").find((l) => l.includes("asks for the secret PASTE_KEY"))?.trim() ?? "";
	note("pane", `the input's frame: ${frame}`);
	check(frame.includes("Line breaks become spaces here"), "omp's input (its frame title: omp draws no placeholder) says line breaks become spaces there", frame);
	if (OUT) Bun.write(`${OUT}/secrets-lab-tui-input.txt`, asking.replace(/[ \t]+$/gm, ""));
	const text = PASTE_LINES.join("\n");
	tmux("set-buffer", "-b", "tfsl", "--", text);
	tmux("paste-buffer", "-p", "-d", "-b", "tfsl", "-t", "paste");
	await sleep(1000);
	const shown = pane();
	const bullets = Math.max(0, ...shown.split("\n").map((l) => (l.match(/•/g) ?? []).length));
	note("pane", `after the paste: ${bullets} bullets (the paste is ${text.length} characters, ${PASTE_LINES.length} lines)`);
	check(!holds(shown, ...PASTE_LINES), "omp's input shows bullets, never the pasted text", { bullets });
	tmux("send-keys", "-t", "paste", "Enter");
	const stored = await until("the pasted secret's file", 30_000, () => {
		for (const sid of existsSync(`${PASTE_HOME}/secrets`) ? readdirSync(`${PASTE_HOME}/secrets`) : []) {
			const p = `${PASTE_HOME}/secrets/${sid}/PASTE_KEY`;
			if (existsSync(p)) return p;
		}
		return undefined;
	}).catch(() => "");
	const value = stored ? readFileSync(stored, "utf8") : "";
	const what =
		value === PASTE_LINES.join(" ")
			? "the lines joined by spaces (omp's one-line input turns pasted line breaks into spaces)"
			: value === text
				? "the lines as pasted, line breaks kept"
				: value === PASTE_LINES[0]
					? "only the first line (Enter submitted it)"
					: value
						? `something else (${bytes(value)} bytes)`
						: "nothing";
	note("paste", `omp stored ${what}`);
	check(value === PASTE_LINES.join(" "), "several pasted lines reach omp's masked input as one line, joined by spaces, as its frame says", what);
	await until("the turn to end in the TUI", 60_000, () => pane().includes("SECRETS-LAB ask PASTE_KEY done"), 500).catch((e) => note("wait", String(e)));
	if (OUT) Bun.write(`${OUT}/secrets-lab-tui.txt`, pane().replace(/[ \t]+$/gm, ""));
	tmux("kill-server");
}

main()
	.then((code) => {
		if (OUT) {
			mkdirSync(OUT, { recursive: true });
			copyFileSync(logFile, `${OUT}/secrets-lab.log`);
		}
		process.exit(code);
	})
	.catch((e) => {
		note("ERROR", String(e?.stack ?? e));
		if (OUT) {
			mkdirSync(OUT, { recursive: true });
			copyFileSync(logFile, `${OUT}/secrets-lab.log`);
		}
		process.exit(1);
	});
