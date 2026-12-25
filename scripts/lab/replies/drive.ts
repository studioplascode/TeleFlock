#!/usr/bin/env bun
/**
 * Suggested replies lab (architecture §3.42): real omp with the working tree's bridge, a lab herdr
 * server and a real tf-hostd from the secrets lab's setup, with this folder's mock model (mock.ts) in
 * place of the secrets mock; run.sh sets it up, swaps the mock and runs this. Plays the TeleFlock app
 * over `tf-hostd attach` (stdio) and checks, against the hostd's state, its notifications and the
 * mock's log of every model request:
 *
 *   1. hosts ≥ 0.10.0 report the switch (`HostInfo.replies`), on by default.
 *   2. A turn that ends on a prose yes/no question ("Shall I also update the docs to match?") is
 *      sorted once by the tiny role (one sorting call): the agent rests in Review with the replies on
 *      offer, request `reply:<turn>` (its two replies, own words allowed, nothing recommended), the
 *      question in the agent's words, and its named next steps as follow-ups. It never needs the user:
 *      no `needs`, never in Needs you.
 *   3. One notification for that turn: "finished", like any turn's.
 *   4. Decide for me, on at 1 min while an app is connected, never counts down on it or answers it.
 *   5. Two taps on "Yes, go ahead" at once: one goes out, the other is `stale`; the agent gets
 *      exactly one "Yes, go ahead".
 *   6. A finished report costs no model call: no sorting call, no replies, one "finished" notification.
 *   7. A turn that ends on options: its replies on offer in Review, no `needs`, one notification.
 *   8. Switching replies off takes the offered replies away; back on.
 * Exit 0 when every check held.
 *
 * Usage (run.sh does this): scripts/lab/run sec-rpl -- nsenter --net=<ns> bun scripts/lab/replies/drive.ts --lab-env /tmp/tf-lab-sec-rpl/lab.env
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

type Json = Record<string, any>;

const envPath = process.argv[process.argv.indexOf("--lab-env") + 1] ?? "/tmp/tf-lab-sec-rpl/lab.env";
const LAB: Record<string, string> = Object.fromEntries(
	readFileSync(envPath, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const CALLS = `${LAB.LOGS}/mock-calls.jsonl`;
const TAG = Date.now().toString(36);

let failures = 0;
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail).slice(0, 1500)}` : ""}`);
};
const note = (what: string) => console.log(`     ${what}`);

class App {
	state: Json = {};
	notifications: Json[] = [];
	private buf = "";
	private seq = 0;
	private waiting = new Map<number, (m: Json) => void>();
	private child;
	private listeners: Array<() => void> = [];
	constructor(readonly device: string) {
		this.child = spawn(LAB.HOSTD!, ["--relay-port", LAB.RELAY_PORT!, "attach", "--session", LAB.SESSION!], { stdio: ["pipe", "pipe", "inherit"] });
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
				if (m.t === "notify") this.notifications.push({ ...m.notification, receivedAt: Date.now() });
				if (m.t === "res") this.waiting.get(m.id)?.(m);
				for (const l of this.listeners) l();
			}
		});
		this.send({ t: "hello", protocol: 1, client: { app: "tf-lab-replies", version: "0", platform: "linux", device, features: [] }, herdrSession: LAB.SESSION });
	}
	send(m: Json) {
		this.child.stdin.write(`${JSON.stringify(m)}\n`);
	}
	/** The raw response: `{result}` or `{error}`. */
	async request(method: string, params: Json): Promise<Json> {
		const id = ++this.seq;
		const { promise, resolve } = Promise.withResolvers<Json>();
		this.waiting.set(id, resolve);
		this.send({ t: "req", id, method, params });
		return promise;
	}
	async call(method: string, params: Json): Promise<Json> {
		const res = await this.request(method, params);
		if (res.error) throw new Error(`${method}: ${JSON.stringify(res.error)}`);
		return res.result;
	}
	agent(id: string): Json | undefined {
		return (this.state.agents ?? []).find((a: Json) => a.id === id);
	}
	/** Notifications about agent `id`. */
	about(id: string): Json[] {
		return this.notifications.filter(n => n.agentId === id);
	}
	/** Waits (keeping the connection alive) until `pred` holds, calling `each` on every update. */
	async until(what: string, secs: number, pred: () => boolean, each?: () => void): Promise<void> {
		const end = Date.now() + secs * 1000;
		for (;;) {
			each?.();
			if (pred()) return;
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
	/** Keeps the connection alive for `secs`, calling `each` on every update. */
	async hold(secs: number, each?: () => void): Promise<void> {
		const end = Date.now() + secs * 1000;
		await this.until(`${secs}s to pass`, secs + 5, () => Date.now() >= end, each);
	}
	/** The agent's transcript user rows. */
	async userRows(id: string): Promise<string[]> {
		const snap = await this.call("session.open", { agentId: id });
		await this.call("session.close", { agentId: id }).catch(() => {});
		return (snap.items ?? []).filter((i: Json) => i.kind === "user" && typeof i.text === "string").map((i: Json) => i.text as string);
	}
	close() {
		this.send({ t: "bye" });
		this.child.stdin.end();
	}
}

const calls = (): Json[] => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
const sorts = (needle: string) => calls().filter(c => c.kind === "sort" && String(c.message).includes(needle));
const turnsSaying = (text: string) => calls().filter(c => c.kind?.startsWith("turn-") && c.user === text);

async function start(app: App, step: string, prompt: string): Promise<string> {
	const cwd = `${LAB.WORK}/${step}-${TAG}`;
	mkdirSync(cwd, { recursive: true });
	const r = await app.call("agent.start", { target: { kind: "cwd", cwd, label: `rpl-${step}` }, spec: { kind: "omp", model: "mock/lab-1", plan: false, prompt } });
	return String(r.agentId);
}
/** The agent's turn is over: it rests in Review. */
const resting = (a: Json | undefined) => a?.column === "review";

const desk = new App("lab-desk");
await desk.until("the snapshot", 60, () => desk.state.info !== undefined);

// 1. The switch.
check(desk.state.info?.replies?.enabled === true, "HostInfo.replies: suggested replies are on by default", desk.state.info?.replies);
await desk.call("host.autoAnswerSet", { enabled: true, afterSecs: 60, onlyWhenNoApp: false });

// 2. A prose yes/no question.
const ask = await start(desk, "ask", "RPL-ASK add retries to the proxy");
note(`ask agent ${ask}`);
/** The ask agent in Needs you, should it ever be. */
let needed: Json | undefined;
const watchNeeds = () => {
	const card = desk.agent(ask);
	if (card?.column === "needs" || card?.needs) needed ??= { column: card.column, needs: card.needs };
};
await desk.until("the ask agent's replies", 240, () => desk.agent(ask)?.replies !== undefined, watchNeeds);
const sortedAt = Date.now();
let a = desk.agent(ask)!;
note(`column=${a.column} replies=${JSON.stringify(a.replies)}`);
note(`followUps=${JSON.stringify(a.followUps)}`);
const offered: Json = a.replies.ask ?? {};
const requestId = String(offered.requestId ?? "");
check(a.replies.kind === "continue" && requestId.startsWith("reply:"), "the yes/no question is sorted as continue, its replies on offer as reply:<turn>", a.replies);
check(a.column === "review" && a.needs === undefined, "the agent rests in Review and needs nobody", { column: a.column, needs: a.needs });
check(
	JSON.stringify((offered.options ?? []).map((o: Json) => o.label)) === JSON.stringify(["Yes, go ahead", "No, stop here"]) && offered.options.every((o: Json) => !o.recommended) && offered.allowOther === true,
	"its replies are the yes and the no, own words allowed, nothing recommended",
	offered.options,
);
check(String(offered.question ?? "").endsWith("Shall I also update the docs to match?"), "the question is quoted in the agent's words", offered.question);
const fu = (a.followUps ?? []).map((f: Json) => f.text);
check(fu.includes("Expose the retry budget in the admin API") && fu.includes("Add a metric for retried requests"), "the named next steps are follow-ups", a.followUps);
check(sorts("Shall I also update the docs").length === 1, "one sorting call for the turn", sorts("Shall I also update the docs"));

// 3. + 4. One notification; decide for me (1 min, app connected) leaves it alone.
let countdown: Json | undefined;
await desk.hold(100, () => {
	watchNeeds();
	const c = desk.agent(ask)?.autoAnswer;
	if (c?.countdown?.requestId === requestId || c?.decline?.requestId === requestId) countdown ??= c;
});
a = desk.agent(ask)!;
const told = desk.about(ask);
note(`notifications about the ask agent: ${JSON.stringify(told.map(n => ({ kind: n.kind, title: n.title, body: n.body, requestId: n.requestId, actions: n.actions?.map((x: Json) => x.label) })))}`);
check(told.length === 1 && told[0]?.kind === "finished", "exactly one notification for the turn: finished", told);
check(needed === undefined, "it was never in Needs you", needed);
check(countdown === undefined, "decide for me never counted down on the replies", countdown);
check(a.column === "review" && a.replies?.ask?.requestId === requestId && turnsSaying("Yes, go ahead").length === 0, `after ${Math.round((Date.now() - sortedAt) / 1000)} s with decide for me on at 1 min, the replies are still on offer in Review, unanswered`, { column: a.column, replies: a.replies, autoAnswer: a.autoAnswer });

// 5. Two taps at once.
const taps = await Promise.all([1, 2].map(() => desk.request("agent.answer", { agentId: ask, requestId, answer: { choices: ["r1"] } })));
note(`taps: ${JSON.stringify(taps.map(t => t.error ?? "ok"))}`);
check(taps.filter(t => !t.error).length === 1 && taps.some(t => t.error?.code === "stale"), "two taps at once: one goes out, the other is stale", taps);
await desk.until("the answered turn to end", 120, () => turnsSaying("Yes, go ahead").length > 0 && resting(desk.agent(ask)) && desk.agent(ask)?.replies === undefined);
await desk.hold(8);
const rows = await desk.userRows(ask);
note(`user rows: ${JSON.stringify(rows)}`);
check(rows.filter(r => r === "Yes, go ahead").length === 1 && turnsSaying("Yes, go ahead").length === 1, "the agent got exactly one \"Yes, go ahead\"", { rows, turns: turnsSaying("Yes, go ahead") });
a = desk.agent(ask)!;
check(a.replies === undefined, "the replies are gone once answered", a.replies);

// 6. A finished report.
const sortsBefore = calls().filter(c => c.kind === "sort").length;
const done = await start(desk, "done", "RPL-DONE fix the CSV parser");
note(`done agent ${done}`);
await desk.until("the finished turn", 240, () => resting(desk.agent(done)) && calls().some(c => c.kind === "turn-done"));
await desk.hold(25);
const d = desk.agent(done)!;
const sortsAfter = calls().filter(c => c.kind === "sort");
check(sortsAfter.length === sortsBefore && sorts("CSV parser").length === 0, "a finished report costs no model call (no sorting call in the mock's log)", sortsAfter.slice(sortsBefore));
check(d.replies === undefined && d.needs === undefined && d.column === "review", "it rests in Review with no replies", { column: d.column, replies: d.replies, needs: d.needs });
const doneTold = desk.about(done);
note(`notifications about the done agent: ${JSON.stringify(doneTold.map(n => ({ kind: n.kind, title: n.title })))}`);
check(doneTold.length === 1 && doneTold[0]?.kind === "finished", "one finished notification", doneTold);

// 7. A turn that ends on options.
const opts = await start(desk, "opts", "RPL-OPTIONS clear the old cache keys");
note(`options agent ${opts}`);
await desk.until("the options agent's replies", 240, () => desk.agent(opts)?.replies !== undefined);
await desk.hold(25);
const o = desk.agent(opts)!;
note(`column=${o.column} replies=${JSON.stringify(o.replies)}`);
check(o.replies.kind === "options" && o.column === "review" && o.needs === undefined, "options: replies on offer in Review, it needs nobody", { column: o.column, replies: o.replies, needs: o.needs });
check(JSON.stringify((o.replies.ask?.options ?? []).map((x: Json) => x.label)) === JSON.stringify(["Purge everything tonight", "Let them expire", "Purge only the tenants that collided"]), "the three ways are the replies, as the message names them", o.replies.ask?.options);
const optsTold = desk.about(opts);
check(optsTold.length === 1 && optsTold[0]?.kind === "finished", "one notification: finished", optsTold);

// 8. Off and on again.
const off = await desk.call("host.repliesSet", { enabled: false });
await desk.until("the replies to go", 20, () => desk.agent(opts)?.replies === undefined);
check(off.enabled === false && desk.state.info?.replies?.enabled === false, "switched off: HostInfo.replies says so and the offered replies are gone", off);
await desk.call("host.repliesSet", { enabled: true });
await desk.until("the switch back on", 20, () => desk.state.info?.replies?.enabled === true);
check(true, "switched back on");

desk.close();
console.log(failures ? `${failures} check(s) failed` : "every check held");
process.exit(failures ? 1 : 0);
