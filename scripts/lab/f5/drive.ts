#!/usr/bin/env bun
/**
 * F5 lab driver: plays the TeleFlock app against the lab tf-hostd (setup.sh) through `tf-hostd attach`
 * and presses omp's F5 the way the app does (`agent.retry`), never sending a prompt for it:
 *   stall   a prompt whose request stalls after message_start: F5 mid-request restarts it
 *           (`via: request`); the mock sees attempt 2 of the same prompt and the turn finishes.
 *   stop    a prompt stopped (`agent.abort`) before any text: the card says `retryable`, no row shows
 *           the stop; F5 (`via: retry`) asks again with the same user messages and the turn finishes.
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/f5/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { existsSync, readFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;
const argv = process.argv.slice(2);
const envFile = argv[argv.indexOf("--lab-env") + 1] ?? "";
const L: Record<string, string> = {};
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : []) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
if (!L.HOSTD || !L.SESSION || !L.RELAY_PORT || !L.WORK) {
	console.error("drive: need --lab-env (setup.sh writes it)");
	process.exit(1);
}
const t0 = Date.now();
const failures: string[] = [];
const note = (kind: string, text: string) => console.log(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`);
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures.push(what);
	note(ok ? "ok" : "FAIL", `${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
};
async function until<T>(what: string, ms: number, probe: () => T | undefined | false): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
	}
}

const attach = Bun.spawn([L.HOSTD, "--relay-port", L.RELAY_PORT, "attach", "--session", L.SESSION], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const pending = new Map<number, (m: Json) => void>();
const welcome = Promise.withResolvers<void>();
let nextId = 1;
let host: Json = { agents: [] };
const rows = new Map<string, Json[]>();
function call(method: string, params: Json, ms = 60_000): Promise<Json> {
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	const id = nextId++;
	const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), ms);
	pending.set(id, m => {
		clearTimeout(timer);
		if (m.error) reject(new Error(`${method}: ${m.error.code}: ${m.error.message}`));
		else resolve(m.result);
	});
	attach.stdin.write(`${JSON.stringify({ t: "req", id, method, params })}\n`);
	attach.stdin.flush();
	return promise;
}
(async () => {
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += new TextDecoder().decode(chunk);
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			let m: Json;
			try {
				m = JSON.parse(line);
			} catch {
				continue;
			}
			if (m.t === "welcome") welcome.resolve();
			else if (m.t === "snapshot") host = m.state;
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) if (op.op === "agent") host.agents = [...(host.agents ?? []).filter((a: Json) => a.id !== op.id), ...(op.value ? [op.value] : [])];
			} else if (m.t === "res") pending.get(m.id)?.(m);
			else if (m.t === "session") {
				const ev = m.ev;
				const list = rows.get(m.agentId) ?? [];
				if (ev.k === "reset") rows.set(m.agentId, [...(ev.snapshot?.items ?? [])]);
				else if (ev.k === "upsert") rows.set(m.agentId, [...list.filter(r => r.id !== ev.item.id), ev.item]);
				else if (ev.k === "append") {
					const r = list.find(x => x.id === ev.id);
					if (r && ev.field === "text") r.text = (r.text ?? "") + ev.text;
				} else if (ev.k === "remove") rows.set(m.agentId, list.filter(r => r.id !== ev.id));
			}
		}
	}
})();

const mockLines = () => (existsSync(`${L.LOGS}/mock.log`) ? readFileSync(`${L.LOGS}/mock.log`, "utf8").split("\n") : []);
const attemptsOf = (prompt: string) =>
	mockLines()
		.map(l => /attempt=(\d+) users=(\d+) msgs=(\d+) last-user="(.*)"$/.exec(l))
		.filter((m): m is RegExpExecArray => m !== null && m[4]!.startsWith(prompt.slice(0, 24)))
		.map(m => ({ attempt: Number(m[1]), users: Number(m[2]), msgs: Number(m[3]) }));

async function main(): Promise<number> {
	attach.stdin.write(`${JSON.stringify({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "f5-driver" }, herdrSession: L.SESSION })}\n`);
	attach.stdin.flush();
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => {
		attach.stdin.write(`${JSON.stringify({ t: "ping", ts: Date.now() })}\n`);
		attach.stdin.flush();
	}, 10_000);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "f5lab" }, spec: { kind: "omp", name: "f5lab", model: "f5-lab/lab-claude", plan: false } }, 180_000);
	const id: string = await until("the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	const agent = () => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	await until("a live link", 180_000, () => agent().omp?.link === "live");
	const snap = await call("session.open", { agentId: id, limit: 300 });
	rows.set(id, [...(snap.items ?? [])]);
	note("setup", `agent ${id} live, omp ${agent().omp?.version}, bridge ${agent().omp?.bridge}`);
	check(agent().omp?.requestRestart === true, "the card says F5 mid-request works (OmpInfo.requestRestart)", agent().omp?.requestRestart);

	// ── stall: F5 restarts the request in flight ──
	const run = Date.now() % 100_000;
	const stall = `F5-LAB stall ${run}: profile the cold start`;
	await call("agent.prompt", { agentId: id, text: stall, images: [], delivery: "auto" });
	await until("the stalled first attempt", 60_000, () => attemptsOf(stall).length === 1);
	await sleep(3000);
	check(agent().column === "running", "the agent works on the stalled request", agent().column);
	const r1 = await call("agent.retry", { agentId: id });
	note("F5", `agent.retry → ${JSON.stringify(r1)}`);
	check(r1.started === true && r1.via === "request", "F5 mid-request restarts the request (via: request)", r1);
	await until("the second attempt", 60_000, () => attemptsOf(stall).length >= 2);
	const [a1, a2] = attemptsOf(stall);
	check(a2!.users === a1!.users, "the request sent again carries no new user message", [a1, a2]);
	await until("the turn to end", 60_000, () => agent().column !== "running");
	check((rows.get(id) ?? []).some(r => r.kind === "assistant" && /Answered on attempt 2/.test(r.text ?? "")), "the restarted request's answer is in the transcript");

	// ── stop: Stop before any text, then F5 ──
	const stop = `F5-LAB stop ${run}: write the release notes`;
	await call("agent.prompt", { agentId: id, text: stop, images: [], delivery: "auto" });
	await until("the stop prompt's first attempt", 60_000, () => attemptsOf(stop).length === 1);
	await sleep(2000);
	await call("agent.abort", { agentId: id });
	await until("the stopped turn to end", 30_000, () => agent().column !== "running");
	await sleep(1500);
	const after = (rows.get(id) ?? []).filter(r => r.at >= 0);
	const userAt = after.find(r => r.kind === "user" && r.text?.includes(stop))?.at ?? 0;
	const shown = after.filter(r => r.at > userAt && r.kind === "assistant");
	note("rows", `after the stop prompt: ${JSON.stringify(after.filter(r => r.at >= userAt).map(r => `${r.kind}${r.stopReason ? `/${r.stopReason}` : ""}`))}`);
	check(shown.length === 0, "the stopped turn shows no assistant row (the gap the card's flag closes)", shown);
	check(agent().omp?.retryable === true, "the card says the stopped turn can be retried (OmpInfo.retryable)", agent().omp?.retryable);
	const r2 = await call("agent.retry", { agentId: id });
	note("F5", `agent.retry → ${JSON.stringify(r2)}`);
	check(r2.started === true && r2.via === "retry", "F5 after Stop retries the turn (via: retry)", r2);
	await until("the retried attempt", 60_000, () => attemptsOf(stop).length >= 2);
	const [s1, s2] = attemptsOf(stop);
	check(s2!.users === s1!.users, "the retry carries no new user message", [s1, s2]);
	await until("the retried turn to end", 60_000, () => agent().column !== "running" && (rows.get(id) ?? []).some(r => /Answered on attempt 2\./.test(r.text ?? "") && r.at > userAt));
	check(agent().omp?.retryable === false, "nothing left to retry once it answered", agent().omp?.retryable);
	for (const l of mockLines().filter(l => /#\d+ /.test(l))) note("mock", l.replace(/^\S+ /, ""));
	return failures.length ? 2 : 0;
}

main().then(
	code => {
		note(code ? "FAIL" : "PASS", code ? failures.join("; ") : "every check held");
		process.exit(code);
	},
	err => {
		note("ERROR", String(err));
		process.exit(1);
	},
);
