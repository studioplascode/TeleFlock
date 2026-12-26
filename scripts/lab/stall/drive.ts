#!/usr/bin/env bun
/**
 * Stall lab driver (setup.sh starts the stack): plays the user in headless Chromium while the lab's tf-hostd is frozen
 * (SIGSTOP: the connection stands, nothing answers, as on a host with no CPU to spare) and times every action from its
 * input event to the first frame that shows it. Then the daemon runs again, and what was done has to have happened: each
 * message is in omp's session record exactly once, the turn stopped, the model changed, the agent is in Done, one agent
 * started. Last, with the daemon running and an agent writing, the board: an agent's update may not restyle the page.
 *
 *   open      a board card whose session this device holds: its transcript shows (twice the time: a whole view is built)
 *   openNew   a card never opened here: the session's header shows (its transcript may load)
 *   type      a key in the composer
 *   send      Enter to an idle agent: the message is in the transcript and out of the text box
 *   sendMore  a second message right behind it
 *   steer     Enter to a working agent: out of the text box, in the queue; its turn ends 20 s after it began and takes it
 *   stop      Stop turn: says it is stopping
 *   model     another model picked: the chip shows it
 *   done      Mark done on a board card: the card is in Done
 *   leave     New agent launched: the dialog can be left
 *   restart   a message sent while the daemon is frozen, which then dies: the next one gets it
 *   calm      an agent writes for five seconds: no style pass goes through more than half of the page
 *
 * Usage: bun scripts/lab/stall/drive.ts <lab> [--only a,b] [--max MS] [--out DIR]
 *   --max MS    the slowest an action may show (default 250: a loaded build machine, headless)
 *   --out DIR   evidence (default <repo>/target/evidence/stall): <lab>.json and a screenshot per action
 * Exit 0 when every action showed in time and happened, each message once, 2 when not, 1 on an error.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "./page.ts";

type Json = Record<string, any>;

const repo = path.resolve(import.meta.dir, "../../..");
const args = process.argv.slice(2);
const opt = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const only = opt("--only")?.split(",");
const MAX = Number(opt("--max") ?? 250);
const OUT = opt("--out") ?? `${repo}/target/evidence/stall`;
const lab = args[0] ?? "";
const envFile = `/tmp/tf-lab-${lab}/lab.env`;
if (!lab || !existsSync(envFile)) {
	console.error(`drive: no ${envFile}; run scripts/lab/stall/setup.sh first`);
	process.exit(66);
}
mkdirSync(OUT, { recursive: true });
const L: Record<string, string> = {};
for (const line of readFileSync(envFile, "utf8").split("\n")) {
	const m = /^([A-Z_]+)=(.*)$/.exec(line);
	if (m) L[m[1]!] = m[2]!;
}

// ─── the lab's daemon: frozen and running again ─────────────────────────────────────────────────

/** The lab's own tf-hostd, looked up right before every signal: PIDs get reused. */
function daemon(): number {
	const pid = Number(readFileSync(L.HOSTD_LOCK!, "utf8").trim());
	const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
	const env = readFileSync(`/proc/${pid}/environ`, "utf8");
	if (!cmd.includes("tf-hostd") || !env.includes(`TF_LAB=${lab}\0`)) throw new Error(`pid ${pid} is not this lab's tf-hostd: ${cmd}`);
	return pid;
}

// ─── wire: what the app's core speaks, for setting scenes ───────────────────────────────────────

const pending = new Map<number, PromiseWithResolvers<any>>();
let nextId = 1;
const ws = new WebSocket(L.WS!);
const opened = Promise.withResolvers<void>();
ws.onopen = () => opened.resolve();
ws.onerror = () => opened.reject(new Error(`cannot open ${L.WS}`));
await opened.promise;
ws.onmessage = m => {
	const msg = JSON.parse(String(m.data)) as Json;
	if (msg.event || typeof msg.id !== "number") return;
	const p = pending.get(msg.id);
	pending.delete(msg.id);
	if (msg.error) p?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
	else p?.resolve(msg.result);
};
function call(method: string, params: Json): Promise<any> {
	const id = nextId++;
	const p = Promise.withResolvers<any>();
	pending.set(id, p);
	ws.send(JSON.stringify({ id, hostId: "lab", method, params }));
	return p.promise;
}
async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined | null | false> | T | undefined | null | false): Promise<T> {
	let last = "";
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(250)) {
		try {
			const v = await probe();
			if (v) return v;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
	}
	throw new Error(`${what} within ${secs}s${last ? ` (last error: ${last})` : ""}`);
}
const agents = async (): Promise<Json[]> => (await call("state.get", {})).agents;
/** How often omp has `text` from the user on record, in any session of the lab. Its whole lines only: it may be writing. */
function delivered(text: string): number {
	const dir = `${L.ROOT}/omp-agent/sessions`;
	if (!existsSync(dir)) return 0;
	let n = 0;
	for (const file of new Bun.Glob("**/*.jsonl").scanSync(dir)) {
		for (const line of readFileSync(`${dir}/${file}`, "utf8").split("\n").slice(0, -1)) {
			if (!line.includes(text)) continue;
			const message = JSON.parse(line).message;
			if (message?.role === "user" && JSON.stringify(message.content).includes(text)) n++;
		}
	}
	return n;
}

await until("the lab host online", 60, async () => (await agents()) !== undefined);
for (const name of ["alpha", "beta", "gamma", "worker"]) {
	if ((await agents()).some(a => a.name === name && !a.parked)) continue;
	await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: name }, spec: { kind: "omp", name, model: "stall-lab/lab-claude", plan: false } });
}
const idOf = async (name: string) => (await agents()).find(a => a.name === name && !a.parked)?.id as string;
await until("every session live", 90, async () => (await agents()).filter(a => !a.parked).every(a => a.omp?.link === "live"));

// ─── the page ───────────────────────────────────────────────────────────────────────────────────

const { page, stop } = await chromium(repo, lab, L.ROOT!);
const card = (id: string) => `document.querySelector('[data-agent-key="lab::${id}"]')`;
const session = (id: string) => `document.querySelector('[data-session-root="lab::${id}"]')`;
const composer = "document.querySelector('[data-composer]')";
const button = (root: string, re: RegExp) => `[...${root}.querySelectorAll('button')].find(b => b.offsetParent && ${re}.test((b.getAttribute('aria-label') || '') + ' ' + b.innerText))`;
/** The transcript or the queue shows `text`, outside the text box. */
const shown = (id: string, text: string) => `[...${session(id)}.querySelectorAll('[data-row-id], [aria-label="Queued messages"], [data-pending]')].some(e => e.textContent.includes(${JSON.stringify(text)}))`;
async function goto(hash: string, ready: string): Promise<void> {
	await page.eval(`(location.hash = ${JSON.stringify(hash)}, true)`);
	await page.until(ready, 20);
	await Bun.sleep(700);
}
const board = () => goto("#/board", "document.querySelectorAll('[data-agent-key]').length >= 3");
const openSession = (id: string) => goto(`#/agent/lab/${id}`, `${session(id)} && ${composer}`);
async function write(text: string): Promise<void> {
	await page.click(composer, "the composer");
	await page.type(text);
}
async function working(id: string, seconds = 600): Promise<void> {
	const a = (await agents()).find(x => x.id === id);
	if (a?.column !== "running") await call("agent.prompt", { agentId: id, text: `STALL-LAB work ${seconds}`, images: [], delivery: "auto" });
	await until("the worker at work", 30, async () => (await agents()).find(x => x.id === id)?.column === "running");
}

await page.send("Page.navigate", { url: L.URL! });
await page.until("document.querySelectorAll('[data-agent-key]').length >= 3", 60);
const [alpha, beta, gamma, worker] = await Promise.all(["alpha", "beta", "gamma", "worker"].map(idOf)) as [string, string, string, string];

interface Step {
	name: string;
	prep(): Promise<void>;
	act(): Promise<void>;
	/** A page expression: the action shows. */
	test: string;
	/** It may take this many times `--max`. */
	slower?: number;
	/** Once the daemon runs again: it happened, once. Returns what is wrong. */
	after?(): Promise<string | null>;
	/** The frozen daemon doesn't go on: it is killed, and the app starts another. */
	dies?: true;
}
const run = Date.now().toString(36);
const once = async (text: string): Promise<string | null> => {
	await until(`"${text}" delivered`, 40, () => delivered(text) >= 1).catch(() => {});
	await Bun.sleep(1500);
	const n = delivered(text);
	return n === 1 ? null : `delivered ${n} times`;
};
const second = `second ${run}`;
const newcomer = `new-${run}`;
const dialog = "document.querySelector('[role=dialog][data-state=open]')";

const steps: Step[] = [
	{
		name: "open",
		prep: async () => {
			if (!delivered("warm the cache")) await call("agent.prompt", { agentId: beta, text: "warm the cache", images: [], delivery: "auto" });
			await openSession(beta);
			await page.until(shown(beta, "warm the cache"), 20);
			await board();
			await Bun.sleep(9000); // the page lets go of a session 8 s after it left it
		},
		act: () => page.click(card(beta), "beta's card"),
		test: `${session(beta)} && ${shown(beta, "warm the cache")}`,
		slower: 2,
	},
	{ name: "openNew", prep: board, act: () => page.click(card(gamma), "gamma's card"), test: `${session(gamma)} && ${composer}` },
	{ name: "type", prep: () => openSession(beta), act: async () => (await page.click(composer), page.type("x")), test: `${composer}.value.endsWith("x")`, after: async () => (await page.key("Backspace"), null) },
	{
		name: "send",
		prep: async () => (await openSession(alpha), write(`first ${run}`)),
		act: () => page.key("Enter"),
		test: `${composer}.value === "" && ${shown(alpha, `first ${run}`)}`,
		after: () => once(`first ${run}`),
	},
	{
		name: "sendMore",
		prep: async () => (await openSession(alpha), write(`one ${run}`)),
		act: async () => {
			await page.key("Enter");
			await Bun.sleep(120);
			await page.type(second);
			await page.eval("(window.__stall.t0 = 0, true)"); // timed from the second Enter
			await page.key("Enter");
		},
		test: `${composer}.value === "" && ${shown(alpha, second)}`,
		after: async () => (await once(`one ${run}`)) ?? (await once(second)),
	},
	{
		name: "steer",
		prep: async () => {
			// A turn left over from an earlier run goes on for minutes: this one has to end.
			await call("agent.stop", { agentId: worker, mode: "interrupt" }).catch(() => {});
			await until("the worker idle", 20, async () => (await agents()).find(a => a.id === worker)?.column !== "running");
			await working(worker, 20);
			await openSession(worker);
			await write(`steer ${run}`);
		},
		act: () => page.key("Enter"),
		test: `${composer}.value === "" && ${shown(worker, `steer ${run}`)}`,
		after: () => once(`steer ${run}`),
	},
	{
		name: "stop",
		prep: async () => (await working(worker), openSession(worker)),
		act: () => page.click(button(session(worker), /Stop turn \(Esc\)/), "Stop turn"),
		test: `/Stopping/i.test(${session(worker)}.innerText + [...${session(worker)}.querySelectorAll('[aria-label]')].map(e => e.getAttribute('aria-label')).join(' '))`,
		after: async () => ((await until("the worker stopped", 20, async () => (await agents()).find(a => a.id === worker)?.column !== "running").catch(() => null)) ? null : "still running"),
	},
	{
		name: "model",
		prep: async () => {
			await openSession(gamma);
			await page.click(button(session(gamma), /^Model/), "the model chip");
			await page.until("[...document.querySelectorAll('[role=option],[cmdk-item]')].some(e => /Other Lab/.test(e.innerText))", 15);
			await Bun.sleep(300);
		},
		act: () => page.click("[...document.querySelectorAll('[role=option],[cmdk-item]')].find(e => /Other Lab/.test(e.innerText))", "Other Lab"),
		test: `/Other Lab/.test(${button(session(gamma), /^Model/)}?.innerText ?? "")`,
		after: async () => ((await until("the model changed", 20, async () => /lab-other/.test(JSON.stringify((await agents()).find(a => a.id === gamma)?.omp?.model ?? ""))).catch(() => null)) ? null : "the model did not change"),
	},
	{
		name: "done",
		prep: async () => (await call("agent.archive", { agentId: gamma, archived: false }), board()), // an earlier run marked it done
		act: () => page.click(button(card(gamma), /^\s*Mark done/), "Mark done"),
		test: `${card(gamma)}?.closest('section')?.getAttribute('aria-label')?.startsWith('Done')`,
		after: async () => ((await until("gamma is done", 20, async () => (await agents()).find(a => a.name === "gamma")?.column === "done").catch(() => null)) ? null : "not marked done"),
	},
	{
		name: "leave",
		prep: async () => {
			await board();
			await page.key("k", 2);
			const newAgent = "[...document.querySelectorAll('[cmdk-item]')].find(e => /^New agent/.test(e.innerText))";
			await page.until(newAgent, 15);
			await Bun.sleep(300);
			await page.click(newAgent, "New agent");
			await page.until(`${dialog} && ${button(dialog, /Start agent/)}`, 15);
			await Bun.sleep(400);
			await page.click(`${dialog}.querySelector('input[placeholder]')`, "the name field");
			await page.type(newcomer);
		},
		act: () => page.click(button(dialog, /Start agent/), "Start agent"),
		test: button(dialog, /Keep working/),
		after: async () => {
			await page.click(button(dialog, /Keep working/), "Keep working");
			await until(`${newcomer} started`, 60, async () => (await agents()).some(a => a.name.startsWith(newcomer))).catch(() => {});
			await Bun.sleep(1500);
			const n = (await agents()).filter(a => a.name.startsWith(newcomer)).length;
			return n === 1 ? null : `${n} agents started`;
		},
	},
	{
		name: "restart",
		prep: async () => (await openSession(alpha), write(`through ${run}`)),
		act: () => page.key("Enter"),
		test: `${composer}.value === "" && ${shown(alpha, `through ${run}`)}`,
		dies: true,
		after: () => once(`through ${run}`),
	},
];

interface Result {
	name: string;
	ms: number | null;
	wrong: string | null;
	longTasks: number[];
}
const results: Result[] = [];
let failed = 0;
try {
	for (const s of steps) {
		if (only && !only.includes(s.name)) continue;
		await s.prep();
		await page.eval("(window.__stall.busy(), true)");
		process.kill(daemon(), "SIGSTOP");
		let ms: number | null = null;
		let busy: { tasks: number[] } = { tasks: [] };
		try {
			await Bun.sleep(150);
			ms = await page.time(s.test, s.act, 3000);
			await page.shot(`${OUT}/${lab}-${s.name}.png`);
			busy = await page.eval("window.__stall.busy()");
		} finally {
			process.kill(daemon(), s.dies ? "SIGKILL" : "SIGCONT");
		}
		const wrong = s.after ? await s.after() : null;
		const ok = ms !== null && ms <= MAX * (s.slower ?? 1) && !wrong;
		if (!ok) failed++;
		results.push({ name: s.name, ms, wrong, longTasks: busy.tasks });
		console.log(`${ok ? "ok  " : "FAIL"} ${s.name.padEnd(9)} ${ms === null ? "nothing shown for 3 s" : `${Math.round(ms)} ms`}${wrong ? ` · afterwards: ${wrong}` : ""}${busy.tasks.length ? ` · long tasks ${busy.tasks.join(", ")} ms` : ""}`);
	}
	if (!only || only.includes("calm")) {
		await until("the host back online", 60, async () => (await agents()).some(a => a.id === worker));
		await board();
		await working(worker);
		await Bun.sleep(2000);
		const { elements, passes, widest, wrong } = await page.updates(5000);
		if (wrong) failed++;
		results.push({ name: "calm", ms: null, wrong, longTasks: [] });
		console.log(`${wrong ? "FAIL" : "ok  "} calm      ${wrong ?? `${passes} style passes, the widest through ${widest} of ${elements} elements`}`);
	}
} finally {
	stop();
}
if (page.errors.length) console.log(`page errors: ${[...new Set(page.errors)].slice(0, 5).join(" | ")}`);
writeFileSync(`${OUT}/${lab}.json`, `${JSON.stringify({ lab, max: MAX, results }, null, 2)}\n`);
process.exit(failed ? 2 : 0);
