#!/usr/bin/env bun
/**
 * MCP failures lab driver (architecture §3.15 "Failed calls"): plays the TeleFlock app against the lab
 * tf-hostd (setup.sh) through `tf-hostd attach`, with an omp agent hostd starts on the real omp and
 * the working tree's bridge, the mock provider scripting its calls of the lab MCP server (mock.ts)
 * and the server switched between failures (mcp_server.py's control port).
 *
 *   signed out   the server wants an OAuth sign-in: the call's tool command is `signedOut` (401);
 *                Sign in (`mcp.authStart`, the authorization page approved, its redirect handed to
 *                omp's callback server on the host) finishes; "Tell the agent to retry" (the app's
 *                own message, `src/features/mcp/fix.ts`) makes the agent call the tool again: it answers
 *   unreachable  the server's port is closed: `unreachable` (ECONNREFUSED, retryable); Test says it
 *                can't connect; the server comes back; Test connects; Reload MCP in this session
 *                (`mcp.reloadSession`) runs now; the retry answers
 *   timed out    the server hangs: `timeout` after the server's 4 s
 *   tool error   the tool answers isError: `toolError` with the server's text
 *   login gone   every token revoked: the stored sign-in's refresh is refused: `signedOut` again
 *   sign-ins     each sign-in tf-hostd completed is announced in `HostInfo.mcpSignIns` (server, file,
 *                scope, time); an `auth` block written into the config says `signedIn` in the
 *                list but announces nothing
 *   cut output   a bash call whose output omp kept only in part (its tail: the real block cut away, a
 *                look-alike kept): its MCP command is a plain tool error, never the look-alike's class
 *   held retry   "Tell the agent to retry" while a turn runs: tf-hostd holds it in the session's queue
 *                (`QueueInfo.afterReload`); Stop and a cancel (`agent.dequeue {afterReload}`) drop it,
 *                the reload still running; left alone it follows the reload and answers
 * Every row the app got is checked for its class; the session file is kept as `<logs>/session.jsonl`.
 *
 * Usage (inside the lab's network namespace; setup.sh prints the command):
 *   scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/mcpfix/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Exit 0: every check held; 2: a check failed; 1: error. The lab keeps running.
 */
import { appendFileSync, copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "bun";
import { type FixHow, retryMessage } from "../../../src/features/mcp/fix";

type Json = Record<string, any>;
const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { LAB, ROOT, HOSTD, HOSTD_HOME, SESSION, RELAY_PORT, WORK, LOGS, OMP_AGENT, CONTROL_PORT } = L as Record<string, string>;
if (!LAB || !HOSTD || !ROOT?.startsWith("/tmp/tf-lab-") || process.env.TF_LAB !== LAB) {
	console.error("drive: run inside scripts/lab/run <lab> with --lab-env of that lab (setup.sh writes it)");
	process.exit(1);
}
const CWD = `${WORK}/commands`;
const t0 = Date.now();
const logFile = `${LOGS}/drive-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.log`;
const failures: string[] = [];
let passed = 0;
function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
function check(ok: boolean, what: string, detail?: unknown): void {
	if (ok) passed++;
	else failures.push(what);
	note(ok ? "ok" : "FAIL", `${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 600)}`}`);
}
async function until<T>(what: string, ms: number, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${(ms / 1000).toFixed(0)}s waiting for ${what}`);
		await sleep(250);
	}
}
const control = (path: string, body?: Json) =>
	fetch(`http://127.0.0.1:${CONTROL_PORT}${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {}).then((r) => r.json() as Promise<Json>);

/** The app's link: `tf-hostd attach`, JSON lines. */
class Link {
	readonly proc = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
	readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
	readonly welcome = Promise.withResolvers<void>();
	host: Json = { agents: [] };
	/** The watched session's meta (its queue). */
	meta: Json = {};
	rows = new Map<string, Json>();
	order: string[] = [];
	watching = "";
	nextId = 1;
	constructor() {
		void this.read();
	}
	private async read(): Promise<void> {
		const decoder = new TextDecoder();
		let buf = "";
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
	}
	private upsert(item: Json): void {
		if (!this.rows.has(item.id)) this.order.push(item.id);
		this.rows.set(item.id, item);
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
		else if (m.t === "session" && m.agentId === this.watching) {
			const ev = m.ev;
			if (ev.k === "reset") {
				this.rows.clear();
				this.order = [];
				this.meta = ev.snapshot?.meta ?? {};
				for (const it of ev.snapshot?.items ?? []) this.upsert(it);
			} else if (ev.k === "meta") this.meta = ev.meta;
			else if (ev.k === "upsert") this.upsert(ev.item);
			else if (ev.k === "append") {
				const it = this.rows.get(ev.id);
				if (it) it[ev.field === "output" ? "output" : "text"] = (it[ev.field === "output" ? "output" : "text"] ?? "") + ev.text;
			}
		} else if (m.t === "res") {
			const p = this.pending.get(m.id);
			this.pending.delete(m.id);
			if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
			else p?.resolve(m.result);
		}
	}
	call(method: string, params: Json): Promise<Json> {
		const id = this.nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<Json>();
		this.pending.set(id, { resolve, reject });
		this.proc.stdin.write(`${JSON.stringify({ t: "req", id, method, params })}\n`);
		this.proc.stdin.flush();
		return promise;
	}
	async hello(): Promise<void> {
		this.proc.stdin.write(`${JSON.stringify({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "mcpfix-driver" }, herdrSession: SESSION })}\n`);
		this.proc.stdin.flush();
		await Promise.race([this.welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	}
	agent(id: string): Json {
		return (this.host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	}
	list(): Json[] {
		return this.order.map((id) => this.rows.get(id)!).filter(Boolean);
	}
}

/** The failure TeleFlock typed on a call row: its own (`ToolItem.mcp`) or its tool command's. */
const failureOf = (row: Json | undefined): Json | undefined => row?.mcp ?? row?.view?.toolCommands?.find((c: Json) => c.mcp)?.mcp;

const link = new Link();
let agentId = "";
/** Sign in (`mcp.authStart`): the authorization page approved (the lab server approves at once), its redirect handed to omp's callback server. */
async function signIn(what: string): Promise<void> {
	const flow = await link.call("mcp.authStart", { cwd: CWD, name: "labmcp" });
	const flowId: string = flow.flowId;
	const waiting = await until("the sign-in's authorization page", 60_000, async () => {
		const w = await link.call("auth.wait", { flowId, afterRev: 0, waitMs: 2000 });
		return w.url ? w : undefined;
	});
	check(Boolean(waiting.callbackPort), `${what}: omp's authorization page with its loopback callback`, { url: String(waiting.url).slice(0, 120), port: waiting.callbackPort });
	const consent = await fetch(waiting.url, { redirect: "manual" });
	await fetch(consent.headers.get("location") ?? "").catch(() => undefined);
	const done = await until("the sign-in to finish", 60_000, async () => {
		const w = await link.call("auth.wait", { flowId, afterRev: 0, waitMs: 2000 });
		return ["done", "failed", "cancelled", "expired"].includes(w.state) ? w : undefined;
	});
	check(done.state === "done", `${what} finishes on the host`, { state: done.state, message: done.message });
}
/** The sign-ins tf-hostd announced (`HostInfo.mcpSignIns`). */
const announced = (): Json[] => link.host.info?.mcpSignIns ?? [];
const userFile = `${OMP_AGENT}/mcp.json`;
try {
	await link.hello();
	await control("/mode", { mode: "up" });
	const t1 = Date.now();
	await signIn("Sign in before the session starts");
	const first = await until("the sign-in announced on the board", 10_000, () => announced().find((s) => s.name === "labmcp"));
	check(first.scope === "user" && first.path === userFile && first.at >= t1 - 5_000, "tf-hostd announces the sign-in it completed: server, file, scope and time", first);
	const started = await link.call("agent.start", { target: { kind: "cwd", cwd: CWD, label: "mcpfix-lab" }, spec: { kind: "omp", name: `mcpfix-${t0.toString(36).slice(-4)}`, model: "mock/lab-1", plan: false } });
	agentId = started.agentId ?? (await until("the started agent on the board", 120_000, () => (link.host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id));
	const a = await until("the agent's bridge to go live", 180_000, () => (link.agent(agentId).omp?.link === "live" && link.agent(agentId).omp?.bridge ? link.agent(agentId) : undefined));
	note("agent", `${agentId}: omp ${a.omp.version}, session ${a.omp.sessionId}`);
	link.watching = agentId;
	const snap = await link.call("session.open", { agentId, limit: 200 });
	for (const it of snap.items ?? []) if (!link.rows.has(it.id)) link.rows.set(it.id, it), link.order.push(it.id);

	/** Sends `text` and waits for the turn's answer `MCPFIX-LAB <tag> done: …`; the call rows of that turn. */
	async function turn(text: string, tag: string): Promise<{ rows: Json[]; answer: string }> {
		const before = link.order.length;
		await link.call("agent.prompt", { agentId, text, images: [], delivery: "auto" });
		const answer = await until(`the agent's ${tag} answer`, 90_000, () =>
			link.list().slice(before).find((r) => r.kind === "assistant" && String(r.text).includes(`MCPFIX-LAB ${tag} done`))?.text as string | undefined,
		);
		await until("the agent to be idle", 30_000, () => link.agent(agentId).column !== "running");
		return { rows: link.list().slice(before).filter((r) => r.kind === "tool"), answer };
	}
	async function failing(mode: string, tag: string): Promise<Json | undefined> {
		await control("/mode", { mode });
		const { rows } = await turn(`MCPFIX-LAB CALL ${tag}`, tag);
		const row = rows.find((r) => failureOf(r));
		note("row", `${tag}: ${row?.tool} ${row?.status} ${JSON.stringify(failureOf(row))}`);
		if (!row) note("rows", JSON.stringify(rows.map((r) => ({ tool: r.tool, status: r.status, error: r.error, mcp: r.mcp, cmds: r.view?.toolCommands }))).slice(0, 1500));
		return row;
	}
	const retry = async (how: FixHow) => (await turn(retryMessage("labmcp", [{ tool: "whoami", fn: "mcp__labmcp_whoami" }], how), "retry")).answer;

	// ── signed out → Sign in → retry ──────────────────────────────────────────────────────────────
	// The session started signed in (a server that wants a sign-in at the start has no tools to call);
	// every token revoked: omp's refresh is refused and the next call is signed out.
	await control("/revoke", {});
	let row = await failing("up", "s1");
	let f = failureOf(row);
	check(f?.kind === "signedOut" && f?.server === "labmcp" && f?.tool === "whoami" && f?.retryable === false, "the sign-in revoked: signed out", f);
	check(row?.status === "error" && row?.error !== "MCP failure" && String(row?.error).includes("log in again"), "the call row's error says what failed", row?.error);
	await signIn("Sign in again");
	let answer = await retry("signedIn");
	check(answer.includes("lab user (signed in through OAuth)"), "Tell the agent to retry: the call answers after the sign-in", answer);
	const again = announced().filter((s) => s.name === "labmcp");
	check(again.length === 1 && again[0]!.at > first.at, "a sign-in again replaces its definition's announcement", again);

	// ── an `auth` block written into the config: `signedIn` in the list, nothing announced ───────
	{
		const config = readFileSync(userFile, "utf8");
		const edited = JSON.parse(config) as Json;
		edited.mcpServers.labcopy = { ...edited.mcpServers.labmcp, auth: { type: "oauth", credentialId: "mcp_oauth:lab-forged" } };
		writeFileSync(userFile, JSON.stringify(edited, null, 2));
		const list = await link.call("mcp.list", { cwd: CWD });
		const copy = (list.servers ?? []).find((s: Json) => s.name === "labcopy");
		check(copy?.signedIn === true && !announced().some((s) => s.name === "labcopy"), "a config edit says signed in, and tf-hostd announces no sign-in for it", { signedIn: copy?.signedIn, announced: announced() });
		writeFileSync(userFile, config);
		await link.call("mcp.list", { cwd: CWD });
	}

	// ── unreachable → Test fails → server back → Test connects → Reload → retry ──────────────────
	row = await failing("down", "u1");
	f = failureOf(row);
	check(f?.kind === "unreachable" && f?.code === "ECONNREFUSED" && f?.retryable === true, "refused connection: unreachable", f);
	let tested = await link.call("mcp.test", { cwd: CWD, name: "labmcp" });
	check(tested.status === "failed" && /ECONNREFUSED|connect/i.test(String(tested.error)), "Test says it can't connect", tested);
	await control("/mode", { mode: "up" });
	tested = await link.call("mcp.test", { cwd: CWD, name: "labmcp" });
	check(tested.status === "connected" && tested.tools?.length === 2, "the server is back: Test connects", { status: tested.status, tools: tested.tools?.length, error: tested.error });
	const reloaded = await link.call("mcp.reloadSession", { agentId });
	check(reloaded.now === true, "Reload MCP in this session: reloaded now (idle)", reloaded);
	answer = await retry("reloaded");
	check(answer.includes("lab user (signed in through OAuth)"), "Tell the agent to retry: the call answers after the reload", answer);

	// ── hangs: timed out ─────────────────────────────────────────────────────────────────────────
	row = await failing("hang", "h1");
	f = failureOf(row);
	check(f?.kind === "timeout" && /timeout after 4000ms/i.test(String(f?.message)), "no answer within the server's 4 s: timed out", f);

	// ── the tool's own error ─────────────────────────────────────────────────────────────────────
	row = await failing("toolerror", "t1");
	f = failureOf(row);
	check(f?.kind === "toolError" && String(f?.message).startsWith("whoami failed:"), "the tool answered isError: tool error with its text", f);

	// ── a bash call whose output omp kept only in part ───────────────────────────────────────────
	await control("/mode", { mode: "down" });
	{
		const { rows } = await turn("MCPFIX-LAB LONG l1", "l1");
		const call = rows.find((r) => r.view?.toolCommands?.some((c: Json) => c.tool === "mcp__labmcp_whoami"));
		const cmd = call?.view?.toolCommands?.find((c: Json) => c.tool === "mcp__labmcp_whoami");
		note("row", `l1: exit ${cmd?.exitCode} ${JSON.stringify(cmd?.mcp)}`);
		check(cmd?.exitCode !== 0 && cmd?.mcp?.kind === "toolError" && String(cmd?.mcp?.message).startsWith("omp kept only part of the call's output"), "omp kept the output's tail: the MCP command is a plain tool error pointing at Raw error, not the look-alike's signed out", cmd?.mcp);
		// How omp marked it, in its own record of the call.
		const file = readdirSync(join(OMP_AGENT!, "sessions"), { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".jsonl")).map((d) => join(d.parentPath, d.name));
		const result = file
			.flatMap((p) => readFileSync(p, "utf8").split("\n"))
			.map((l) => (l.includes('"toolu_l1-') && l.includes('"toolResult"') ? (JSON.parse(l) as Json) : undefined))
			.find(Boolean)?.message;
		const text: string = result?.content?.[0]?.text ?? "";
		note("omp", `l1: details.meta ${JSON.stringify(result?.details?.meta)}; text ends ${JSON.stringify(text.slice(-200))}`);
		check(result?.details?.meta?.truncation != null && /\n\[Showing lines [^\n]*Read local:\/\/[^\n]*\.log for full output\]$/.test(text) && text.includes("server: labmcp"), "omp's record marks the cut: meta.truncation, its notice ending the text, the look-alike kept", result?.details?.meta);
	}
	await control("/mode", { mode: "up" });

	// ── "Tell the agent to retry" while a turn runs: held for the reload ─────────────────────────
	const heldText = retryMessage("labmcp", [{ tool: "whoami", fn: "mcp__labmcp_whoami" }], "reloadQueued");
	const held = (): string[] => link.meta?.queue?.afterReload ?? [];
	const reloadsRan = () => (readFileSync(`${HOSTD_HOME}/hostd.log`, "utf8").match(/queued \/mcp reload ran/g) ?? []).length;
	/** A slow turn runs and "Tell the agent to retry" goes with the reload it holds up. */
	async function held_behind(tag: string): Promise<number> {
		const before = link.order.length;
		await link.call("agent.prompt", { agentId, text: `MCPFIX-LAB SLOW ${tag}`, images: [], delivery: "auto" });
		await until(`the ${tag} turn's slow call`, 30_000, () => link.list().slice(before).some((r) => r.kind === "tool" && r.status === "running"));
		const r = await link.call("mcp.reloadSession", { agentId, followUp: heldText });
		check(r.now === false, `${tag}: the reload waits for the turn`, r);
		await until(`${tag}: the held retry in the session's queue`, 10_000, () => held().includes(heldText));
		check((link.agent(agentId).omp?.queue?.afterReload ?? []).includes(heldText), `${tag}: the card's queue lists it too, after omp's`, link.agent(agentId).omp?.queue);
		return before;
	}
	/** The turn ended: the reload ran, and no retry reached the agent. */
	async function reload_alone(tag: string, before: number, ran: number): Promise<void> {
		await until(`${tag}: the agent idle`, 60_000, () => link.agent(agentId).column !== "running");
		await until(`${tag}: the queued reload to run`, 15_000, () => reloadsRan() > ran);
		await sleep(5_000);
		check(!link.list().slice(before).some((r) => r.kind === "user" && r.text === heldText) && held().length === 0, `${tag}: the reload ran and no retry followed it`, held());
	}
	let ran = reloadsRan();
	let before = await held_behind("b1");
	await link.call("agent.abort", { agentId });
	await until("b1: Stop drops the held retry", 10_000, () => held().length === 0);
	await reload_alone("b1 (Stop)", before, ran);

	ran = reloadsRan();
	before = await held_behind("b2");
	const pulled = await link.call("agent.dequeue", { agentId, afterReload: true });
	check(pulled.text === heldText, "b2: the strip's cancel takes the held retry back", pulled);
	await until("b2: the held retry gone from the session's queue", 10_000, () => held().length === 0);
	await reload_alone("b2 (cancelled)", before, ran);

	before = await held_behind("b3");
	const retried = await until("b3: the retry after the reload", 90_000, () =>
		link.list().slice(before).find((r) => r.kind === "assistant" && String(r.text).includes("MCPFIX-LAB retry done"))?.text as string | undefined,
	);
	const order = link.list().slice(before).filter((r) => r.kind === "user").map((r) => r.text);
	check(retried.includes("lab user (signed in through OAuth)") && order.at(-1) === heldText, "b3: left alone, the held retry follows the reload and the call answers", { order, retried });
	await until("b3: the sent retry gone from the session's queue", 10_000, () => held().length === 0);
	await until("the agent to be idle", 30_000, () => link.agent(agentId).column !== "running");

	// The session file, for the recorded fixtures.
	const dirs = readdirSync(join(OMP_AGENT!, "sessions")).map((d) => join(OMP_AGENT!, "sessions", d));
	const files = dirs.flatMap((d) => readdirSync(d).map((x) => join(d, x))).filter((p) => p.endsWith(".jsonl"));
	const newest = files.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs)[0];
	if (newest) copyFileSync(newest, `${LOGS}/session.jsonl`);
	note("kept", `${newest} → ${LOGS}/session.jsonl`);
} catch (e) {
	failures.push(String(e));
	note("ERROR", String(e instanceof Error ? e.stack : e));
} finally {
	await control("/mode", { mode: "up" }).catch(() => undefined);
	link.proc.kill();
}
note("done", `${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
process.exit(failures.length ? 2 : 0);
