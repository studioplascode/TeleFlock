#!/usr/bin/env bun
/**
 * Threads lab driver: plays the TeleFlock app against the lab's tf-hostd through `tf-hostd attach` and checks that
 * subagents omp runs on a worker thread get what those on its main thread get (docs/bridge-protocol.md "Subagents on
 * worker threads"). run.sh sets the lab up and runs this; mock.ts has the agents' script.
 *
 *   tools      eleven leads at once, the last ones on a worker: every `teleflock_agents` call is answered
 *   progress   each lead's own child shows its running call and token count while it works
 *   failures   every lead, and the last two leads' children, stop on a usage limit: the card's ticket names each
 *   retry      `agent.retry` of one on the worker: it goes on there, and its result reaches the main agent
 *   auto       the rest comes back by itself once the limit is over, on both threads; every parent gets each result
 *              and never reads of the limit, and the ticket is gone
 *   crash      ten more, whose worker ends (probe.ts) while a lead on it waits for the user's browser: the question
 *              goes with it, and subagents on the next worker have their tools again
 *
 * Usage (run.sh does this): scripts/lab/run <lab> -- bun scripts/lab/threads/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { existsSync, readFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

const L: Record<string, string> = {};
for (const line of readFileSync(process.argv[process.argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const LEADS = 11;
const t0 = Date.now();
const failures: string[] = [];
const note = (kind: string, text: string) => console.log(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(8)} ${text}`);
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures.push(what);
	note(ok ? "ok" : "FAIL", `${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 1200)}`}`);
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
/** Whether it came within `ms`: the check that follows says which part did not. */
const settled = (ms: number, probe: () => boolean) => until("", ms, probe).then(() => true, () => false);

const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
/** The thread each agent started on last (probe.ts). */
const threads = () => new Map(lines(`${L.LOGS}/threads.log`).filter(l => l.startsWith("start ")).map(l => [l.split(" ")[1]!, l.split(" ").slice(2).join(" ")]));
const onWorker = (id: string) => threads().get(id)?.startsWith("worker") === true;
const seen = (): Json[] => lines(`${L.LOGS}/mock-seen.jsonl`).map(l => JSON.parse(l));

// ── the app's end of the wire ──────────────────────────────────────────────────────────────────
const attach = Bun.spawn([L.HOSTD!, "--relay-port", L.RELAY_PORT!, "attach", "--session", L.SESSION!], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const pending = new Map<number, (m: Json) => void>();
const welcome = Promise.withResolvers<void>();
let nextId = 1;
let agents: Json[] = [];
let subagents: Json[] = [];
/** Subagents seen at work with a call or tokens to show. */
const showed = new Map<string, string>();
function onMeta(meta: Json | undefined) {
	if (!meta?.subagents) return;
	subagents = meta.subagents;
	for (const s of subagents) if (s.status === "running" && s.toolCount >= 1 && s.tokens > 0) showed.set(s.id, `${s.toolCount} calls, ${s.tokens} tokens: ${s.line}`);
}
function send(m: Json) {
	attach.stdin.write(`${JSON.stringify(m)}\n`);
	attach.stdin.flush();
}
async function call(method: string, params: Json): Promise<Json> {
	const { promise, resolve } = Promise.withResolvers<Json>();
	const id = nextId++;
	pending.set(id, resolve);
	send({ t: "req", id, method, params });
	const m = await promise;
	if (m.error) throw new Error(`${method}: ${m.error.code}: ${m.error.message}`);
	return m.result;
}
(async () => {
	let buf = "";
	const text = new TextDecoder();
	for await (const chunk of attach.stdout) {
		buf += text.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (!line.startsWith("{")) continue;
			const m = JSON.parse(line) as Json;
			if (m.t === "welcome") welcome.resolve();
			else if (m.t === "snapshot") agents = m.state.agents ?? [];
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) if (op.op === "agent") agents = [...agents.filter(a => a.id !== op.id), ...(op.value ? [op.value] : [])];
			} else if (m.t === "res") pending.get(m.id)?.(m);
			else if (m.t === "session" && m.ev.k === "reset") onMeta(m.ev.snapshot?.meta);
			else if (m.t === "session" && m.ev.k === "meta") onMeta(m.ev.meta);
		}
	}
})();

async function main(): Promise<number> {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.3", platform: "linux", device: "threads-driver", features: ["browser"] }, herdrSession: L.SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "threads" }, spec: { kind: "omp", name: "threads", model: "f5-lab/lab-claude", plan: false } });
	const id: string = await until("the agent", 120_000, () => started.agentId || agents.find(a => a.paneId === started.paneId)?.id);
	const agent = () => agents.find(a => a.id === id) ?? {};
	await until("a live link", 180_000, () => agent().omp?.link === "live");
	onMeta((await call("session.open", { agentId: id, limit: 50 })).meta);
	note("setup", `agent ${id} live, omp ${agent().omp?.version}, bridge ${agent().omp?.bridge}`);
	const prompt = (text: string) => call("agent.prompt", { agentId: id, text, images: [], delivery: "auto" });
	const leads = Array.from({ length: LEADS }, (_, i) => `Lead${i + 1}`);
	const kids = leads.map(l => `${l}.Kid`);

	// ── tools and progress ──
	await prompt(`THR-MAIN first ${LEADS}`);
	const calls = () => seen().filter(s => s.tool === "teleflock_agents");
	await settled(90_000, () => calls().length >= LEADS);
	const away = leads.filter(onWorker);
	note("threads", [...threads()].map(([a, t]) => `${a}: ${t}`).join(", "));
	check(away.length > 0 && away.length < LEADS, `omp ran ${away.length} of ${LEADS} leads on a worker thread (${away.join(", ")})`);
	const answered = calls().filter(c => !c.error).map(c => Number(c.who.split(" ")[2]));
	check(answered.length === LEADS, `teleflock_agents answered ${answered.length} of ${LEADS} leads`, calls().filter(c => c.error));
	await settled(60_000, () => kids.every(k => showed.has(k)));
	check(kids.every(k => showed.has(k)), `${kids.filter(k => showed.has(k)).length} of ${LEADS} children showed their progress (${kids.filter(k => onWorker(k)).length} on a worker)`, kids.filter(k => !showed.has(k)));
	note("progress", `${kids.at(-1)}: ${showed.get(kids.at(-1)!)}`);

	// ── failures ──
	const stopped = [...leads, ...kids.slice(-2)];
	const ticket = (): Json | undefined => agent().autoResume;
	await settled(60_000, () => stopped.every(s => ticket()?.subagentIds?.includes(s)));
	check(ticket()?.kind === "usageLimit" && stopped.every(s => ticket()?.subagentIds?.includes(s)), `the ticket names all ${stopped.length} that stopped`, ticket());
	check(ticket()?.status === "waiting" && ticket()?.basis === "hint", `it waits for the provider's own time (${Math.round(((ticket()?.resumeAt ?? 0) - Date.now()) / 1000)} s)`, ticket());

	// ── retry ──
	/** The results `who` (the mock's name for a conversation) got, by subagent. */
	const got = (who: string) => seen().filter(s => s.who === who && s.result);
	const doneFor = (who: string, sub: string) => got(who).filter(s => /status="?completed/.test(s.result) && new RegExp(`\\b${sub}\\b`).test(s.result)).length;
	const [first] = away;
	const r = await call("agent.retry", { agentId: id, subagentId: first });
	check(r.started === true && r.via === "retry", `agent.retry of ${first} on its worker starts`, r);
	await settled(30_000, () => doneFor(`main first ${LEADS}`, first!) === 1);
	check(doneFor(`main first ${LEADS}`, first!) === 1, `its result reaches the main agent`, got(`main first ${LEADS}`));

	// ── auto-resume ──
	const results = () => leads.map(l => doneFor(`main first ${LEADS}`, l));
	const kidResults = () => [LEADS - 1, LEADS].map(n => doneFor(`lead first ${n}`, "Kid"));
	await settled(150_000, () => results().every(n => n > 0) && kidResults().every(n => n > 0) && !ticket());
	check(results().every(n => n === 1), `the main agent got each of the ${LEADS} leads' results once`, results());
	check(kidResults().every(n => n === 1), "and the last two leads those of their children", kidResults());
	check(!ticket(), "the ticket is gone", ticket());
	const read = seen().filter(s => /usage limit/.test(s.result ?? ""));
	check(read.length === 0 && seen().some(s => /status="?interrupted/.test(s.result ?? "")), "no agent read that a limit stopped another, only that it goes on by itself", read);
	check(subagents.every(s => s.status === "done"), `all ${subagents.length} subagents are done`, subagents.filter(s => s.status !== "done").map(s => [s.id, s.status]));

	// ── a worker that dies ──
	await until("the agent to rest", 60_000, () => agent().column !== "running");
	await prompt("THR-MAIN crash 10");
	const question = () => agent().browser?.request;
	const crashed = () => lines(`${L.LOGS}/threads.log`).some(l => l.startsWith("crash"));
	check(await settled(60_000, () => question() !== undefined), "the browser question of a lead on the worker is on the card", agent().browser);
	await settled(60_000, () => crashed() && !question());
	check(crashed() && !question(), "its worker ended, and the question with it", { crashed: crashed(), question: question() });
	await settled(60_000, () => agent().column !== "running");
	const ended = got("main crash 10").map(s => /status="(\w+)/.exec(s.result)?.[1]);
	check(ended.filter(s => s === "completed").length === 8 && ended.length === 10, "omp reports the two on it as failed and the other eight as done", ended);
	await prompt(`THR-MAIN after ${LEADS}`);
	const later = () => calls().filter(c => c.who.startsWith("lead after"));
	await settled(90_000, () => later().length >= LEADS);
	check(later().filter(c => !c.error).length === LEADS, `on the next worker, teleflock_agents answered ${later().filter(c => !c.error).length} of ${LEADS} leads`, later().filter(c => c.error));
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
