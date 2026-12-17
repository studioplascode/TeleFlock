#!/usr/bin/env bun
/**
 * Away-until lab (architecture §3.23 "Away", `host.awaySet`, `HostInfo.away`): with an app connected
 * the whole time (the phone that stays connected overnight), decide for me acts only inside the
 * window. Real omp with the working tree's bridge, a lab herdr server and a real tf-hostd from the
 * secrets lab's setup, with the agent tools lab's mock model (`ATL-CALL` prompts make one tool call
 * each), as the unreachable lab runs it:
 *
 *   scripts/lab/secrets/setup.sh --hostd <copied tf-hostd> sec-away
 *   stop the secrets mock (pid in /tmp/tf-lab-sec-away/logs/mock.pid) and start the agent tools mock
 *   in its place, in the lab's network namespace (NETNS in /tmp/tf-lab-sec-away/lab.env):
 *     scripts/lab/run sec-away -- nsenter --net=<ns> env MOCK_PORT=18797 \
 *       MOCK_DIR=/tmp/tf-lab-sec-away/logs/mock MOCK_LOG=/tmp/tf-lab-sec-away/logs/mock.log \
 *       bun scripts/lab/agenttools/mock.ts
 *   scripts/lab/run sec-away -- nsenter --net=<ns> bun scripts/lab/away/drive.ts
 *   scripts/lab/stop sec-away --purge
 *
 * Every app here pings every 15 s whatever the drive waits on (hostd drops an app silent for 45 s:
 * its board would stand still and its requests go nowhere), and a request hostd does not answer
 * within 60 s fails the drive instead of hanging it.
 *
 * Steps (host default: 1 min, only while no app is connected): outside a window a ★ question and a
 * `teleflock_notify` approval stand at their full wait for 40 s with the app connected, nothing sent;
 * Away for 10 min: both count with the app still connected, the question is answered with ★ and the
 * approval declined (the model reads that the user is away, never a yes), review items with `away`
 * in the phone's board and in a fresh app's snapshot, the activity "Declined while you were away",
 * no "reachable again" note yet; tf-hostd restarts inside the window: the window is kept and a new ★
 * question is answered after its wait (no start grace holds it); the window is moved to end in 60 s
 * and ends by itself at `until` (no `endedBy`), the declined agent then gets its note, and a new ★
 * question stands again for 75 s; a 60 s window whose tf-hostd is down when it runs out is ended at
 * its `until` when tf-hostd starts. Exit 0 when every check held.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";

const LAB = "sec-away";
const ROOT = `/tmp/tf-lab-${LAB}`;
const SESSION = `tf-lab-${LAB}`;
const HOSTD = `${ROOT}/pinned/tf-hostd`;
const SOCK = `${ROOT}/teleflock/run/hostd.sock`;
const RESULTS = `${ROOT}/logs/mock/results.jsonl`;
const CONFIG = `${ROOT}/omp-agent/config.yml`;
const RELAY_PORT = "47797";
const TAG = Date.now().toString(36);
const NOTE = "TeleFlock: the user is reachable again";

type Json = Record<string, any>;
let failures = 0;
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail).slice(0, 1500)}` : ""}`);
};

class App {
	state: Json = {};
	private buf = "";
	private seq = 0;
	private waiting = new Map<number, (m: Json) => void>();
	private child;
	private listeners: Array<() => void> = [];
	constructor(readonly device: string) {
		this.child = spawn(HOSTD, ["--relay-port", RELAY_PORT, "attach", "--session", SESSION], { stdio: ["pipe", "pipe", "inherit"] });
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => {
			this.buf += chunk;
			for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
				const line = this.buf.slice(0, i);
				this.buf = this.buf.slice(i + 1);
				let m: Json;
				try {
					m = JSON.parse(line);
				} catch {
					continue;
				}
				if (m.t === "snapshot") this.state = m.state;
				if (m.t === "patch") {
					for (const op of m.ops ?? []) {
						if (op.op === "info") this.state.info = op.info;
						if (op.op === "agent") {
							this.state.agents = (this.state.agents ?? []).filter((a: Json) => a.id !== op.id);
							if (op.value) this.state.agents.push(op.value);
						}
					}
				}
				if (m.t === "res") this.waiting.get(m.id)?.(m);
				for (const l of this.listeners) l();
			}
		});
		// Pings as an app does, whatever the drive waits on: hostd drops a client silent for 45 s,
		// and a dropped app's board would stand still and its requests go nowhere.
		this.pinger = setInterval(() => this.send({ t: "ping", ts: Date.now() }), 15_000);
		this.child.on("exit", (code) => {
			clearInterval(this.pinger);
			console.log(`     (${device}'s tf-hostd attach exited: ${code})`);
			for (const resolve of this.waiting.values()) resolve({ error: { code: "lab_gone", message: `${device}'s tf-hostd attach exited (${code})` } });
			this.waiting.clear();
		});
		this.send({ t: "hello", protocol: 1, client: { app: "tf-lab-away", version: "0", platform: "linux", device, features: [] }, herdrSession: SESSION });
	}
	private pinger: Timer;
	send(m: Json) {
		if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(m)}\n`);
	}
	/** A request; one hostd does not answer within `secs` fails (every request must be answered). */
	async call(method: string, params: Json, secs = 60): Promise<Json> {
		const id = ++this.seq;
		const { promise, resolve } = Promise.withResolvers<Json>();
		this.waiting.set(id, resolve);
		const timer = setTimeout(() => resolve({ error: { code: "lab_timeout", message: `no answer within ${secs} s` } }), secs * 1000);
		const sent = Date.now();
		this.send({ t: "req", id, method, params });
		const res = await promise;
		clearTimeout(timer);
		this.waiting.delete(id);
		if (Date.now() - sent > 5_000) console.log(`     (${method} took ${Math.round((Date.now() - sent) / 1000)} s)`);
		if (res.error) throw new Error(`${method}: ${JSON.stringify(res.error)}`);
		return res.result;
	}
	agent(id: string): Json | undefined {
		return (this.state.agents ?? []).find((a: Json) => a.id === id);
	}
	/** Waits until `pred` holds, pinging so hostd keeps the connection (it drops one silent for 45 s). */
	async until(what: string, secs: number, pred: () => boolean): Promise<void> {
		const end = Date.now() + secs * 1000;
		while (!pred()) {
			if (Date.now() > end) throw new Error(`timed out after ${secs}s waiting for ${what}`);
			const { promise, resolve } = Promise.withResolvers<void>();
			const t = setTimeout(resolve, 1000);
			this.listeners.push(() => {
				clearTimeout(t);
				resolve();
			});
			await promise;
			this.listeners = [];
			this.send({ t: "ping", ts: Date.now() });
		}
	}
	/** Stays connected for `secs`, pinging. */
	async stay(secs: number): Promise<void> {
		const end = Date.now() + secs * 1000;
		await this.until(`${secs}s`, secs + 5, () => Date.now() >= end);
	}
	async items(id: string, prefix: string): Promise<Json[]> {
		const snap = await this.call("session.open", { agentId: id });
		await this.call("session.close", { agentId: id }).catch(() => {});
		return (snap.items ?? []).filter((i: Json) => typeof i.text === "string" && i.text.startsWith(prefix));
	}
	async activity(id: string): Promise<string[]> {
		const page = await this.call("host.activity", { limit: 50, agentId: id });
		return (page.events ?? []).map((e: Json) => `${e.kind} ${e.title}${e.detail ? ` — ${e.detail}` : ""}`);
	}
	close() {
		clearInterval(this.pinger);
		this.send({ t: "bye" });
		this.child.stdin.end();
	}
}

const results = (): Json[] => (existsSync(RESULTS) ? readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
// omp asks the model again 2 min into a still-pending tool call ("No result provided" in its place) and the
// mock keeps the first result of a step, so each request here is settled well within 2 min of its call.
const result = (step: string) => results().find((r) => r.step === `${step}-${TAG}` && r.text !== "No result provided");
const reads = (step: string) => String(result(step)?.text ?? "");

async function start(app: App, step: string, tool: string, args: Json): Promise<string> {
	const cwd = `${ROOT}/work/secrets-lab/${step}-${TAG}`;
	mkdirSync(cwd, { recursive: true });
	const prompt = `ATL-CALL ${JSON.stringify({ step: `${step}-${TAG}`, tool, args })}`;
	const r = await app.call("agent.start", { target: { kind: "cwd", cwd, label: `away-${step}` }, spec: { kind: "omp", model: "mock/lab-1", plan: false, prompt } });
	return String(r.agentId);
}

/** A question with ★ on SQLite (omp's form ask: the `checked` radio is the recommendation). */
const STAR = `<form><fieldset><legend>Which database should the lab use?</legend><label><input type="radio" name="db" value="sqlite" checked> SQLite</label><label><input type="radio" name="db" value="pg"> Postgres</label></fieldset></form>`;

const countdown = (app: App, id: string) => {
	const a = app.agent(id);
	const cd = a?.autoAnswer?.countdown ?? a?.autoAnswer?.decline;
	return cd && cd.requestId === a?.needs?.requestId ? cd : undefined;
};

async function waitResult(step: string, secs: number): Promise<boolean> {
	const end = Date.now() + secs * 1000;
	while (!result(step) && Date.now() < end) await Bun.sleep(2_000);
	return !!result(step);
}

function stopHostd() {
	spawnSync(HOSTD, ["--relay-port", RELAY_PORT, "stop", "--force"], { stdio: "inherit" });
	const end = Date.now() + 30_000;
	while (existsSync(SOCK) && Date.now() < end) Bun.sleepSync(250);
}

async function startHostd() {
	const log = openSync(`${ROOT}/logs/hostd-restart.stderr`, "a");
	spawn(HOSTD, ["--relay-port", RELAY_PORT, "daemon"], { detached: true, stdio: ["ignore", log, log], env: { ...process.env, TF_HOSTD_LOG: "info,tf_hostd=debug" } }).unref();
	const end = Date.now() + 30_000;
	while (!existsSync(SOCK) && Date.now() < end) await Bun.sleep(250);
}

async function connect(device: string): Promise<App> {
	const app = new App(device);
	await app.until("the snapshot", 60, () => app.state.info !== undefined);
	return app;
}

// TeleFlock's tools as top-level tools (omp's `tools.commands` off) for the agents started below.
const cfg = readFileSync(CONFIG, "utf8");
const commands = /^ {2}commands: (true|false)$/m;
writeFileSync(CONFIG, commands.test(cfg) ? cfg.replace(commands, "  commands: false") : cfg.replace(/^tools:$/m, "tools:\n  commands: false"));

// ── Outside a window, the phone connected: nothing is answered or declined ──
let phone = await connect("lab-phone");
check(phone.state.info.away !== undefined, "HostInfo.away is published", phone.state.info.info);
const left = (await phone.call("host.awaySet", {})).window;
check(left === undefined || left.endedAt !== undefined, "no window holds", left);
await phone.call("host.autoAnswerSet", { enabled: true, afterSecs: 60, onlyWhenNoApp: true });
const out = { ask: await start(phone, "ask-out", "ask", { html: STAR }), ok: await start(phone, "ok-out", "teleflock_notify", { message: "Nightly build is green" }) };
await phone.until("both requests with a standing countdown", 240, () => Object.values(out).every((id) => countdown(phone, id)?.status === "waitingForNoApp"));
check(phone.agent(out.ask)?.needs?.options?.some((o: Json) => o.recommended), "the question has a ★ option", phone.agent(out.ask)?.needs);
check(phone.agent(out.ok)?.needs?.kind === "approval", "the notify call asks for approval", phone.agent(out.ok)?.needs);
await phone.stay(40);
check(!result("ask-out") && !result("ok-out"), "outside the window, with the app connected for 40 s: nothing answered or declined");
check(Object.values(out).every((id) => countdown(phone, id)?.status === "waitingForNoApp" && countdown(phone, id)?.remainingMs >= 59_000), "both stand at their full wait", Object.values(out).map((id) => countdown(phone, id)));

// ── Away for 10 min, the phone still connected: the ★ question is answered, the approval declined ──
const plan = [{ kind: "prompt", agentId: out.ok, label: "ok-out waits on its approval", fixed: false }];
const w1 = (await phone.call("host.awaySet", { secs: 600, plan })).window;
check(!!w1 && w1.endedAt === undefined && w1.by === "lab-phone" && w1.plan?.length === 1 && w1.until - w1.since === 600_000, "the window holds, with its plan", w1);
await phone.until("both clocks counting with the app connected", 30, () => Object.values(out).every((id) => countdown(phone, id)?.status === "counting" && countdown(phone, id)?.away === true));
check(true, "both clocks count (away) with the app connected");
const inside = (await waitResult("ask-out", 150)) && (await waitResult("ok-out", 60));
check(inside, "inside the window both went within their wait");
console.log(`     ask-out read: ${JSON.stringify(reads("ask-out"))}`);
console.log(`     ok-out read: ${JSON.stringify(reads("ok-out"))}`);
check(reads("ask-out").includes("sqlite"), "the ★ question was answered with ★ SQLite");
check(reads("ok-out").startsWith("TeleFlock declined") && reads("ok-out").includes("the user is away for the next") && reads("ok-out").includes("The user did not say no"), "the approval was declined, never approved: the model reads the user is away");
await phone.until("the review items", 30, () => (phone.state.info.declines ?? []).some((d: Json) => d.agentId === out.ok)).catch(() => {});
check((phone.state.info.decisions ?? []).some((d: Json) => d.agentId === out.ask && d.away === true), "HostInfo.decisions: the pick, away", phone.state.info.decisions);
check((phone.state.info.declines ?? []).some((d: Json) => d.agentId === out.ok && d.away === true && d.declined === true), "HostInfo.declines: the decline, away", phone.state.info.declines);
const desk = await connect("lab-desk");
check((desk.state.info.declines ?? []).some((d: Json) => d.agentId === out.ok && d.away === true), "a fresh app's snapshot lists the decline", desk.state.info.declines);
check((desk.state.info.decisions ?? []).some((d: Json) => d.agentId === out.ask && d.away === true), "a fresh app's snapshot lists the pick", desk.state.info.decisions);
desk.close();
const okActivity = await phone.activity(out.ok);
console.log(`     ok-out activity: ${JSON.stringify(okActivity.slice(0, 3))}`);
check(okActivity.some((l) => l.includes("Declined while you were away")), "activity: Declined while you were away");
await phone.stay(10);
check((await phone.items(out.ok, NOTE)).length === 0, "no 'reachable again' note while the user is away, the app connected");

// ── tf-hostd restarts inside the window: kept, and a new ★ question is answered (no start grace) ──
phone.close();
stopHostd();
await startHostd();
phone = await connect("lab-phone");
const kept = phone.state.info.away?.window;
check(kept?.id === w1.id && kept?.until === w1.until && kept?.endedAt === undefined, "the window survived the restart", kept);
await start(phone, "ask-restart", "ask", { html: STAR });
check((await waitResult("ask-restart", 150)) && reads("ask-restart").includes("sqlite"), "after the restart, inside the window: a new ★ question was answered", reads("ask-restart"));

// ── The window ends by itself; afterwards nothing goes with the app connected ──
const w2 = (await phone.call("host.awaySet", { secs: 60 })).window;
check(w2?.id === w1.id && w2?.since === w1.since && w2?.until < w1.until, "set again: the same window, a new end", w2);
await phone.until("the window ended by itself", 120, () => phone.state.info.away?.window?.endedAt !== undefined);
const ended = phone.state.info.away.window;
check(ended.endedAt === w2.until && ended.endedBy === undefined, "it ended by itself at its until", ended);
const notes: Json[] = [];
for (let i = 0; i < 20 && notes.length === 0; i++) {
	notes.push(...(await phone.items(out.ok, NOTE)));
	if (notes.length === 0) await phone.stay(3);
}
check(notes.length === 1 && notes[0].text.includes("While the user was away or nobody was connected"), "after the window: one note to the declined agent", notes);
const after = await start(phone, "ask-after", "ask", { html: STAR });
await phone.until("the new question's countdown", 240, () => countdown(phone, after)?.status === "waitingForNoApp");
await phone.stay(75);
check(!result("ask-after") && countdown(phone, after)?.status === "waitingForNoApp", "outside the window again, the app connected: it stands", countdown(phone, after));

// ── A window that runs out while tf-hostd is down ends at its until ──
const w3 = (await phone.call("host.awaySet", { secs: 60 })).window;
check(w3?.id !== w1.id && w3?.endedAt === undefined, "a new window", w3);
phone.close();
stopHostd();
while (Date.now() < w3.until + 15_000) await Bun.sleep(1_000);
await startHostd();
phone = await connect("lab-phone");
const closed = phone.state.info.away?.window;
check(closed?.id === w3.id && closed?.endedAt === w3.until && closed?.endedBy === undefined, "it ended at its until while tf-hostd was down", closed);

for (const id of [out.ask, out.ok, after]) await phone.call("agent.stop", { agentId: id, mode: "closePane" }).catch(() => {});
await phone.call("host.autoAnswerSet", { enabled: false, afterSecs: 60, onlyWhenNoApp: true });
phone.close();
console.log(failures === 0 ? "== away lab OK" : `== away lab: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
