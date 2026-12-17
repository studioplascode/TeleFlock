#!/usr/bin/env bun
/**
 * Services lab (architecture §3.18): `services.*` against real omp ≥ 19 in the agent tools lab's
 * stack (herdr, the mock provider, omp, tf-devserver, tf-hostd; scripts/lab/agenttools/setup.sh).
 * An omp agent starts a named `bash` service through the mock (`ATL-CALL` with the `bash` tool's
 * `name` and `ready`), then this does over the devserver's /ws what the app's Hosts → Services does:
 * lists it (scope, repository, agent, ports, generation), reads its log, fetches it, restarts it,
 * is refused a stop naming the generation before the restart (`service_changed`), stops it with
 * the current one, stops it the way an older app names it (scope and name, no id), kills it, and
 * leaves it running for a look at the page. An `eval` call gives the agent's session a kernel
 * (omp's `external` units, "Session processes" in the app).
 *
 *   scripts/lab/agenttools/setup.sh --hostd <tf-hostd> --devserver <tf-devserver> atl-svc
 *   bun scripts/lab/services/drive.ts atl-svc
 *   scripts/lab/stop atl-svc --purge
 *
 * Log: <LOGS>/services-<time>.log. Exit 0 when every check held, 1 otherwise.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

type Json = Record<string, any>;

const lab = process.argv[2];
if (!lab || lab.startsWith("-")) {
	console.error("usage: bun scripts/lab/services/drive.ts <lab>");
	process.exit(64);
}
const envFile = `/tmp/tf-lab-${lab}/lab.env`;
if (!existsSync(envFile)) {
	console.error(`drive: no ${envFile}; run scripts/lab/agenttools/setup.sh ${lab} first`);
	process.exit(66);
}
const env = Object.fromEntries(
	readFileSync(envFile, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const HOST = "lab";
const PORT = Number(process.env.SVC_PORT) || 47811;
const NAME = "lab-web";
/** This run's mark on the mock's step names (it records each step once). */
const RID = Date.now().toString(36).slice(-5);
const logFile = `${env.LOGS}/services-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;

const t0 = Date.now();
function out(line: string): void {
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
const say = (line: string) => out(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`);
const failures: string[] = [];
function check(what: string, ok: boolean, detail: unknown = ""): void {
	const d = typeof detail === "string" ? detail : JSON.stringify(detail);
	out(`${ok ? "ok  " : "FAIL"} ${what}${d ? `: ${d}` : ""}`);
	if (!ok) failures.push(what);
}

async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined> | T | undefined, everyMs = 500): Promise<T> {
	let last = "";
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(everyMs)) {
		try {
			const v = await probe();
			if (v !== undefined) return v;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
	}
	throw new Error(`${what} within ${secs}s${last ? ` (last error: ${last})` : ""}`);
}

// ─── wire ───────────────────────────────────────────────────────────────────────────────────────

let sock: WebSocket;
const pending = new Map<number, PromiseWithResolvers<Json>>();
let nextId = 1;

/** A call the host refused, with its `ApiError`. */
class Refused extends Error {
	constructor(readonly api: Json) {
		super(`${api.code}: ${api.message}`);
	}
}

async function connect(): Promise<void> {
	sock = new WebSocket(env.WS!);
	const opened = Promise.withResolvers<void>();
	sock.onopen = () => opened.resolve();
	sock.onerror = () => opened.reject(new Error(`cannot open ${env.WS}`));
	sock.onmessage = m => {
		const msg = JSON.parse(String(m.data));
		if (msg.event || typeof msg.id !== "number") return;
		const p = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) p?.reject(new Refused(msg.error));
		else p?.resolve(msg.result);
	};
	sock.onclose = () => {
		for (const p of pending.values()) p.reject(new Error("devserver closed the connection"));
		pending.clear();
	};
	await opened.promise;
}

/** One host method on host `lab`; its answer as the app gets it. */
async function call(method: string, params: Json, timeoutMs = 30_000): Promise<Json> {
	if (sock?.readyState !== WebSocket.OPEN) await connect();
	const id = nextId++;
	const answer = Promise.withResolvers<Json>();
	pending.set(id, answer);
	const timer = setTimeout(() => {
		pending.delete(id);
		answer.reject(new Error(`${method}: no answer within ${timeoutMs / 1000}s`));
	}, timeoutMs);
	sock.send(JSON.stringify({ id, hostId: HOST, method, params }));
	try {
		return await answer.promise;
	} finally {
		clearTimeout(timer);
	}
}

/** The host's `ApiError` a call was refused with. */
async function refusal(method: string, params: Json): Promise<Json | undefined> {
	try {
		await call(method, params, 40_000);
		return undefined;
	} catch (e) {
		return e instanceof Refused ? e.api : { code: "?", message: String(e) };
	}
}

// ─── the lab's agent ────────────────────────────────────────────────────────────────────────────

const agents = async (): Promise<Json[]> => (await call("state.get", {}, 10_000)).agents ?? [];

function results(): Json[] {
	const file = `${env.MOCK_DIR}/results.jsonl`;
	return existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(l => JSON.parse(l))
		: [];
}

/** One scripted tool call of the agent (the mock's `ATL-CALL`), and what the model read back. */
async function toolCall(agentId: string, step: string, tool: string, args: Json): Promise<Json> {
	const id = `${RID}:${step}`;
	say(`${step}: ${tool} ${JSON.stringify(args)}`);
	await call("agent.prompt", { agentId, text: `ATL-CALL ${JSON.stringify({ step: id, tool, args })}`, images: [], delivery: "auto" }, 60_000);
	const r = await until(`${step}: no tool result`, 180, () => results().find(x => x.step === id));
	say(`${step}: ${r.mode}${r.isError ? " ERROR" : ""} ${JSON.stringify(String(r.text).slice(0, 300))}`);
	return r;
}

// ─── services ───────────────────────────────────────────────────────────────────────────────────

interface Found {
	scope: Json;
	service: Json;
}

async function find(refresh = true): Promise<Found | undefined> {
	const list = await call("services.list", { refresh });
	for (const scope of list.scopes ?? []) for (const service of scope.services ?? []) if (service.name === NAME) return { scope, service };
	return undefined;
}

const ref = ({ scope, service }: Found, generation?: string) => ({ id: service.id, name: service.name, dir: scope.projectDir, ...(generation ? { generation } : {}) });
const isLive = (s: Json) => s.state !== "exited" && s.state !== "failed";
const answers = async () => (await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(3_000) }).catch(() => undefined))?.status;

async function main(): Promise<void> {
	out(`services lab ${lab}: ${env.URL}`);
	const host = await until("host lab never answered state.get", 180, () => call("state.get", {}, 10_000), 1000);
	say(`host lab: ${host.agents?.length ?? 0} agents`);

	// An agent of the lab starts the service the way agents do: a named bash command.
	const params = { target: { kind: "cwd", cwd: env.WORK, label: "svc-boss" }, spec: { kind: "omp", name: "svc-boss", model: "mock/lab-1", plan: false } };
	const started = await call("agent.start", params, 180_000);
	const agentId: string = started.agentId ?? (await until("the started agent never showed", 120, async () => (await agents()).find(a => a.paneId === started.paneId)?.id, 1000));
	const boss = await until("the agent's link never went live", 180, async () => (await agents()).find(a => a.id === agentId && a.omp?.link === "live"), 1000);
	say(`agent svc-boss (${agentId}): omp ${boss.omp.version}, session ${boss.omp.sessionId}`);
	const launched = await toolCall(agentId, "web", "bash", { command: `python3 -m http.server ${PORT} --bind 127.0.0.1`, name: NAME, ready: { port: PORT } });
	check("the agent's bash tool started a named service", !launched.isError, launched.text.slice(0, 200));
	const kernel = await toolCall(agentId, "eval", "eval", { language: "js", code: "6 * 7" }).catch(e => ({ isError: true, text: String(e) }));
	say(`eval: ${kernel.isError ? "no kernel" : "a kernel"} (${String(kernel.text).slice(0, 120)})`);

	// The list: the service under its project, with its agent, ports and generation.
	const first = await until(`${NAME} never listed live with its port`, 60, async () => {
		const f = await find();
		return f && isLive(f.service) && f.service.ports?.includes(PORT) ? f : undefined;
	});
	const s = first.service;
	check("listed under its project scope, named by repository", first.scope.kind === "project" && first.scope.repo === "tools-lab" && first.scope.runtimeDir === `project:${first.scope.projectDir}`, { kind: first.scope.kind, repo: first.scope.repo, worktree: first.scope.worktree, projectDir: first.scope.projectDir, key: first.scope.runtimeDir });
	check("a proc unit with an id, a generation, its pids and the agent's command", s.kind === "proc" && !!s.id && !!s.generation && s.pid === s.pids?.[0] && s.command === `python3 -m http.server ${PORT} --bind 127.0.0.1`, { kind: s.kind, id: s.id, generation: s.generation, pid: s.pid, pids: s.pids, command: s.command });
	check("started by the lab's agent", s.owner === boss.omp.sessionId && s.agentId === agentId, { owner: s.owner, agentId: s.agentId });
	check("listens on its port (Preview)", s.ports.includes(PORT) && (await answers()) === 200, s.ports);
	const list = await call("services.list", {});
	const own = (list.scopes ?? []).flatMap((x: Json) => (x.ompUnits ?? []).map((u: Json) => `${x.kind}/${u.kind}/${u.label ?? u.name}/${u.state}`));
	check("omp's own units come apart from the commands", (list.scopes ?? []).every((x: Json) => (x.services ?? []).every((u: Json) => u.kind === "proc")), own);
	say(`daemon ${JSON.stringify(list.daemon)}; omp's own units: ${own.join(", ") || "none"}`);

	// Its log.
	const logs = await call("services.logs", { id: s.id, name: s.name, lines: 50 });
	check("the log: what the service printed, and its state", logs.text.includes(`Serving HTTP on 127.0.0.1 port ${PORT}`) && logs.state === s.state, { text: logs.text.slice(0, 160), state: logs.state });

	// Restart: a new generation; a stop naming the old one leaves it running.
	const restarted = await call("services.restart", ref(first), 40_000);
	check("restart: a new generation", restarted.id === s.id && !!restarted.generation && restarted.generation !== s.generation && isLive(restarted), { state: restarted.state, generation: restarted.generation });
	const stale = await refusal("services.stop", ref(first, s.generation));
	check("a stop naming the generation before the restart is refused in plain words", stale?.code === "service_changed" && stale.message === `${NAME} was restarted since the list was read, so it was left running`, stale);
	const still = await find();
	check("…and the service still runs", !!still && isLive(still.service) && (await answers()) === 200, still?.service.state);

	// Stop with the current generation.
	const stopped = await call("services.stop", ref(first, restarted.generation), 40_000);
	check("stop with the listed generation: exited", stopped.state === "exited" && stopped.pid === undefined, { state: stopped.state, exitCode: stopped.exitCode, exitReason: stopped.exitReason });
	check("…its port is closed", (await answers()) === undefined);
	const ended = await find();
	check("…listed as ended", !!ended && ended.service.state === "exited" && ended.service.ports.length === 0, ended?.service.state);

	// An older app names it by scope and name only.
	const again = await call("services.restart", { dir: first.scope.projectDir, name: NAME }, 40_000);
	check("an older app's restart (scope and name, no id) finds it", isLive(again) && again.id === s.id, { state: again.state, id: again.id });
	await until("the restarted service never answered", 30, async () => ((await answers()) === 200 ? true : undefined));
	const oldStop = await call("services.stop", { dir: first.scope.projectDir, name: NAME }, 40_000);
	check("an older app's stop", oldStop.state === "exited", oldStop.state);

	// Kill.
	const live = await call("services.restart", ref(first), 40_000);
	const t = Date.now();
	const killed = await call("services.kill", ref(first, live.generation), 40_000);
	check("kill: ended within omp's 100 ms grace (plus omp's start)", !isLive(killed) && Date.now() - t < 10_000, { state: killed.state, exitCode: killed.exitCode, ms: Date.now() - t });
	const gone = await refusal("services.logs", { id: "0198a1b2-0000-7000-8000-000000000000", name: "nothing" });
	check("an id omp doesn't know: not_found", gone?.code === "not_found", gone);

	// Running again for a look at Hosts → Services.
	await call("services.restart", ref(first), 40_000);
	const shown = await until(`${NAME} never came back`, 30, async () => {
		const f = await find();
		return f && isLive(f.service) && f.service.ports.includes(PORT) ? f : undefined;
	});
	say(`left running: ${NAME} ${shown.service.state}, pid ${shown.service.pid}, ports ${shown.service.ports}; page ${env.URL}`);
	out(failures.length ? `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}` : "\nevery check held");
	out(`log: ${logFile}`);
}

await main().catch(e => {
	check("the lab ran to its end", false, e instanceof Error ? e.message : String(e));
	out(`log: ${logFile}`);
});
sock?.close();
process.exit(failures.length ? 1 : 0);
