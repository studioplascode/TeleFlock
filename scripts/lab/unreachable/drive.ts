#!/usr/bin/env bun
/**
 * Unreachable lab (architecture §3.23 "Unreachable", bridge 2.10.0 `caps.unreachable`): requests
 * nobody could answer are declined once no app was connected for decide for me's wait, the agent
 * reads why, and it hears once an app connects again. Real omp with the working tree's bridge, a lab
 * herdr server and a real tf-hostd from the secrets lab's setup, with the agent tools lab's mock
 * model (`ATL-CALL` prompts make one tool call each) in place of the secrets mock:
 *
 *   scripts/lab/secrets/setup.sh --hostd <tf-hostd> sec-unr
 *   stop the secrets mock (pid in /tmp/tf-lab-sec-unr/logs/mock.pid) and start the agent tools mock
 *   in its place, in the lab's network namespace (NETNS in /tmp/tf-lab-sec-unr/lab.env):
 *     scripts/lab/run sec-unr -- nsenter --net=<ns> env MOCK_PORT=18797 \
 *       MOCK_DIR=/tmp/tf-lab-sec-unr/logs/mock MOCK_LOG=/tmp/tf-lab-sec-unr/logs/mock.log \
 *       bun scripts/lab/agenttools/mock.ts
 *   scripts/lab/run sec-unr -- nsenter --net=<ns> bun scripts/lab/unreachable/drive.ts
 *   scripts/lab/stop sec-unr --purge
 *
 * Steps (omp's `tools.commands` off, so `teleflock_notify` is a top-level tool; a decline reaches a
 * bash tool command as its output the same way): an app (`tf-hostd attach`) sets the host default to
 * 1 min and starts three agents: one calls `teleflock_notify` (its approval asks), one
 * `request_secret`, one asks a question without ★ (omp's form ask). Each request shows a decline
 * countdown standing while the app is connected. The app leaves: after the wait (plus decide for
 * me's 60 s start grace on a fresh tf-hostd) all are declined, and the model reads TeleFlock's words
 * in each tool result: the approval and the secret request hostd's text, the ask TeleFlock's note as
 * its typed answer when the question takes one. An app connects: each agent gets one TeleFlock
 * note, its activity "Told it you are back"; `HostInfo.declines` lists the three. A third app gets
 * no second note. Exit 0 when every check held.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const LAB = "sec-unr";
const ROOT = `/tmp/tf-lab-${LAB}`;
const SESSION = `tf-lab-${LAB}`;
const HOSTD = `${ROOT}/pinned/tf-hostd`;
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
		this.send({ t: "hello", protocol: 1, client: { app: "tf-lab-unreachable", version: "0", platform: "linux", device, features: [] }, herdrSession: SESSION });
	}
	send(m: Json) {
		this.child.stdin.write(`${JSON.stringify(m)}\n`);
	}
	async call(method: string, params: Json): Promise<Json> {
		const id = ++this.seq;
		const { promise, resolve } = Promise.withResolvers<Json>();
		this.waiting.set(id, resolve);
		this.send({ t: "req", id, method, params });
		const res = await promise;
		if (res.error) throw new Error(`${method}: ${JSON.stringify(res.error)}`);
		return res.result;
	}
	agent(id: string): Json | undefined {
		return (this.state.agents ?? []).find((a: Json) => a.id === id);
	}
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
			// keep the connection alive (hostd drops a client silent for 45 s)
			this.send({ t: "ping", ts: Date.now() });
		}
	}
	/** The agent's transcript items whose text starts with `prefix`. */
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
		this.send({ t: "bye" });
		this.child.stdin.end();
	}
}

const results = (): Json[] => (existsSync(RESULTS) ? readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
const result = (step: string) => results().find(r => r.step === `${step}-${TAG}`);

async function start(app: App, step: string, tool: string, args: Json): Promise<string> {
	const cwd = `${ROOT}/work/secrets-lab/${step}-${TAG}`;
	mkdirSync(cwd, { recursive: true });
	const prompt = `ATL-CALL ${JSON.stringify({ step: `${step}-${TAG}`, tool, args })}`;
	const r = await app.call("agent.start", { target: { kind: "cwd", cwd, label: `unr-${step}` }, spec: { kind: "omp", model: "mock/lab-1", plan: false, prompt } });
	return String(r.agentId);
}

// TeleFlock's tools as top-level tools (omp's `tools.commands` off) for the agents started below.
const cfg = readFileSync(CONFIG, "utf8");
const commands = /^ {2}commands: (true|false)$/m;
writeFileSync(CONFIG, commands.test(cfg) ? cfg.replace(commands, "  commands: false") : cfg.replace(/^tools:$/m, "tools:\n  commands: false"));

const desk = new App("lab-desk");
await desk.until("the snapshot", 60, () => desk.state.info !== undefined);
await desk.call("host.autoAnswerSet", { enabled: true, afterSecs: 60, onlyWhenNoApp: false });
const form = `<form><fieldset><legend>Which database should the lab use?</legend><label><input type="radio" name="db" value="sqlite"> SQLite</label><label><input type="radio" name="db" value="pg"> Postgres</label></fieldset></form>`;
const agents = {
	notify: await start(desk, "notify", "teleflock_notify", { message: "Nightly build is green" }),
	secret: await start(desk, "secret", "request_secret", { name: "LAB_TOKEN", reason: "to deploy the lab" }),
	ask: await start(desk, "ask", "ask", { html: form }),
};
const standing = (id: string) => {
	const a = desk.agent(id);
	const d = a?.autoAnswer?.decline;
	return d !== undefined && d.requestId === a?.needs?.requestId && d.status === "waitingForNoApp";
};
await desk.until("every request with a standing decline countdown", 240, () => Object.values(agents).every(standing));
const asked: Record<string, Json> = {};
for (const [step, id] of Object.entries(agents)) {
	asked[step] = desk.agent(id)?.needs ?? {};
	const n = asked[step];
	console.log(`     ${step} (${id}) asks: ${n.kind} ${JSON.stringify(n.question)} allowOther=${n.allowOther}; ${JSON.stringify(desk.agent(id)?.autoAnswer?.decline)}`);
}
check(asked.notify.kind === "approval", "the notify call asks to be allowed (an approval)", asked.notify);
check(asked.secret.secret?.name === "LAB_TOKEN", "the secret request waits", asked.secret);
check(asked.ask.kind === "ask", "the question without ★ waits", asked.ask);
await Bun.sleep(5_000);
check(Object.values(agents).every(id => (desk.agent(id)?.autoAnswer?.decline?.remainingMs ?? 0) >= 59_000), "the countdowns stand at the full wait while an app is connected");
desk.close();

// Nobody connected: every request declined after the wait.
const left = Date.now();
while (Date.now() - left < 240_000 && !Object.keys(agents).every(result)) await Bun.sleep(2_000);
console.log(`     declined after ${Math.round((Date.now() - left) / 1000)} s with no app connected`);
const reads = (step: string) => String(result(step)?.text ?? "");
// What the agent reads names the request by kind and time, never by its own words (§3.23).
const named: Record<string, [string, string]> = {
	notify: ["your approval request", "Nightly build"],
	secret: ["your request for a secret (asked at ", "LAB_TOKEN"],
	ask: ["your question (asked at ", "Which database"],
};
for (const step of ["notify", "secret"]) {
	const [kind, words] = named[step];
	console.log(`     ${step} result the model read: ${JSON.stringify(reads(step))}`);
	check(reads(step).startsWith(`TeleFlock declined ${kind}`) && reads(step).includes("no TeleFlock app was connected for 1 min") && reads(step).includes("The user did not say no"), `${step}: the model reads that nobody could be reached, and which kind of request it was`, result(step));
	check(!reads(step).includes(words), `${step}: none of the request's own words reach the model`, result(step));
}
console.log(`     ask result the model read: ${JSON.stringify(reads("ask"))}`);
if (asked.ask.allowOther) {
	check(reads("ask").includes("[TeleFlock] Nobody could be reached: no TeleFlock app was connected for 1 min, so the user did not answer."), "ask: TeleFlock's note is its typed answer", result("ask"));
} else {
	console.log("     (the form's question takes no typed answer: it was cancelled, the note follows)");
}

const back = new App("lab-desk-2");
await back.until("the snapshot", 60, () => back.state.info !== undefined);
const ours = new Set(Object.values(agents));
const declines: Json[] = (back.state.info?.declines ?? []).filter((d: Json) => ours.has(d.agentId));
check(declines.length === 3 && declines.every(d => d.declined === true), "HostInfo.declines lists the three, declined", declines);
const notes: Record<string, Json[]> = {};
const end = Date.now() + 90_000;
for (;;) {
	for (const [step, id] of Object.entries(agents)) notes[step] = await back.items(id, NOTE);
	if (Object.values(notes).every(n => n.length > 0) || Date.now() > end) break;
	await Bun.sleep(3_000);
	back.send({ t: "ping", ts: Date.now() });
}
for (const [step, id] of Object.entries(agents)) {
	console.log(`     ${step}: ${JSON.stringify(notes[step][0]?.text)}`);
	check(notes[step].length === 1 && notes[step][0].text.includes("(TeleFlock on lab-desk-2 connected)"), `${step}: one reconnect note in its session`, notes[step]);
	const [kind, words] = named[step];
	check(!!notes[step][0]?.text.includes(`TeleFlock declined ${kind}`) && !notes[step][0]?.text.includes(words), `${step}: the note names the request's kind, none of its words`, notes[step][0]?.text);
	const act = await back.activity(id);
	console.log(`     ${step} activity: ${JSON.stringify(act)}`);
	check(act.some(l => l.includes("Told it you are back")), `${step}: activity says "Told it you are back"`);
	check(!act.some(l => l.includes("you said no")), `${step}: no "you said no" in its activity`);
}
// Once only: another app connecting sends nothing more.
back.close();
const third = new App("lab-desk-3");
await third.until("the snapshot", 60, () => third.state.info !== undefined);
await Bun.sleep(10_000);
for (const [step, id] of Object.entries(agents)) check((await third.items(id, NOTE)).length === 1, `${step}: still one note after another app connected`);
for (const id of Object.values(agents)) await third.call("agent.stop", { agentId: id, mode: "closePane" }).catch(() => {});
await third.call("host.autoAnswerSet", { enabled: false, afterSecs: 60, onlyWhenNoApp: false });
third.close();
console.log(failures === 0 ? "== unreachable lab OK" : `== unreachable lab: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
