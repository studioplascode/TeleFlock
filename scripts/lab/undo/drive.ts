#!/usr/bin/env bun
/**
 * Undo lab driver: plays the TeleFlock app against the lab tf-hostd (setup.sh) through `tf-hostd attach`
 * and takes messages back the way the app does (`agent.undoMessage` on `OmpInfo.undo`). After each, the
 * next request the mock gets must hold nothing of the message:
 *   first     the session's first message, its turn cut off: an empty conversation;
 *   idle      a message to a resting agent, its turn cut off: it rests as before, no turn counted or
 *             announced; two devices at once: one takes it back, the other finds it gone;
 *   ran       a finished turn that ran a command: asked about first, the command's file stays;
 *   steer     a message into a running turn: that turn goes on from where the message found it;
 *   build     an agent waiting for a background command: it waits on, and the command's end wakes it; one
 *             that ended meanwhile wakes it right after;
 *   server    a background command the message started stops with it;
 *   question  the question the message led to goes away;
 *   twice     two messages, one after the other;
 *   race      an undo at any moment around the end of a short turn;
 *   image     the image comes back with the text;
 *   done      a message to an agent in Done (pane closed): omp starts again on the session file, which
 *             brings none of the above back, and the agent returns to Done.
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/undo/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env [case…]
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { sleep } from "bun";
import type { UndoResult } from "../../../src/core/gen";

type Json = Record<string, any>;
const argv = process.argv.slice(2);
const at = argv.indexOf("--lab-env");
const envFile = argv[at + 1] ?? "";
const only = argv.filter((_, i) => i !== at && i !== at + 1);
const L: Record<string, string> = {};
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : []) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
if (at < 0 || !L.HOSTD || !L.SESSION || !L.RELAY_PORT || !L.WORK || !L.LOGS) {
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
		await sleep(50);
	}
}

// ── the app's end ──

const attach = Bun.spawn([L.HOSTD, "--relay-port", L.RELAY_PORT, "attach", "--session", L.SESSION], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const pending = new Map<number, (m: Json) => void>();
const welcome = Promise.withResolvers<void>();
let nextId = 1;
let host: Json = { agents: [] };
const rows = new Map<string, Json[]>();
const asked = new Map<string, Json | null>();
const notified: Json[] = [];
const send = (m: Json) => {
	attach.stdin.write(`${JSON.stringify(m)}\n`);
	attach.stdin.flush();
};
function call<T = Json>(method: string, params: Json, ms = 90_000): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const id = nextId++;
	const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), ms);
	pending.set(id, m => {
		clearTimeout(timer);
		if (m.error) reject(new Error(`${method}: ${m.error.code}: ${m.error.message}`));
		else resolve(m.result);
	});
	send({ t: "req", id, method, params });
	return promise;
}
function onSession(agentId: string, ev: Json) {
	const list = rows.get(agentId) ?? [];
	if (ev.k === "reset") {
		rows.set(agentId, [...(ev.snapshot?.items ?? [])]);
		asked.set(agentId, ev.snapshot?.ui ?? null);
	} else if (ev.k === "upsert") {
		const i = list.findIndex(r => r.id === ev.item.id);
		rows.set(agentId, i < 0 ? [...list, ev.item] : list.with(i, ev.item));
	} else if (ev.k === "append") {
		const r = list.find(x => x.id === ev.id);
		if (r && ev.field === "text") r.text = (r.text ?? "") + ev.text;
	} else if (ev.k === "remove") rows.set(agentId, list.filter(r => r.id !== ev.id));
	else if (ev.k === "ui") asked.set(agentId, ev.request ?? null);
}
(async () => {
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += new TextDecoder().decode(chunk);
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (!line.startsWith("{")) continue;
			const m = JSON.parse(line) as Json;
			if (m.t === "welcome") welcome.resolve();
			else if (m.t === "snapshot") host = m.state;
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) {
					if (op.op === "agent") host.agents = [...(host.agents ?? []).filter((a: Json) => a.id !== op.id), ...(op.value ? [op.value] : [])];
				}
			} else if (m.t === "res") {
				pending.get(m.id)?.(m);
				pending.delete(m.id);
			} else if (m.t === "session") onSession(m.agentId, m.ev);
			else if (m.t === "notify") notified.push(m.n ?? m.notification ?? m);
		}
	}
})();

// ── the model's end ──

interface Request {
	n: number;
	script: string;
	step: number;
	text: string;
}
function requests(after = 0): Request[] {
	return readdirSync(`${L.LOGS}/requests`)
		.map(f => Number(f.replace(".json", "")))
		.filter(n => n > after)
		.sort((a, b) => a - b)
		.map(n => {
			const text = readFileSync(`${L.LOGS}/requests/${n}.json`, "utf8");
			const { script, step } = JSON.parse(text) as Json;
			return { n, script, step, text };
		});
}
const latest = () => requests().at(-1)?.n ?? 0;
/** The first request after `after` that follows `script`, at `step`. */
const request = (after: number, script: string, step: number, ms = 60_000) =>
	until(`request ${script}/${step}`, ms, () => {
		try {
			return requests(after).find(r => r.script === script && r.step === step);
		} catch {
			return undefined; // half written
		}
	});

// ── the agent ──

let id = "";
const agent = (): Json => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};
const shown = (): Json[] => rows.get(id) ?? [];
const said = (): string[] => shown().filter(r => r.kind === "user" && !r.synthetic).map(r => r.text);
const answered = (text: string) => shown().some(r => r.kind === "assistant" && r.text?.includes(text) && !r.streaming);
const rests = () => agent().column === "review" && agent().state !== "working";
/** Texts taken back so far: none may reach the model again. */
const gone: string[] = [];

/** Sends `text` and returns its row once it is the message that can be taken back. */
async function say(text: string, images: Json[] = []): Promise<string> {
	await call("agent.prompt", { agentId: id, text, images, delivery: "auto" });
	const row = await until(`“${text}” to land`, 60_000, () => shown().findLast(r => r.kind === "user" && r.text === text));
	await until("the undo to be offered", 15_000, () => agent().omp?.undo?.id === row.id);
	return row.id;
}
/** The agent rests after a turn that ended since `since`. */
const ended = (since: number) => rests() && (agent().omp?.lastTurnEndedAt ?? 0) >= since;
/** A whole turn, to its end. */
async function turn(text: string, answer: string): Promise<string> {
	const row = await say(text);
	await until(`“${answer}”`, 90_000, () => answered(answer));
	await until("the turn to end", 30_000, () => ended(shown().find(r => r.id === row)?.at));
	return row;
}
async function undo(row: string, text: string, confirm: Partial<UndoResult["ran"]> | "maybe" | null = null): Promise<UndoResult> {
	const t = Date.now();
	let r = await call<UndoResult>("agent.undoMessage", { agentId: id, messageId: row });
	if (r.outcome === "confirm") {
		if (confirm !== "maybe") {
			check(confirm !== null && Object.entries(confirm).every(([k, v]) => Reflect.get(r.ran ?? {}, k) === v), `asked about what stays: ${JSON.stringify(r.ran)}`, confirm);
			check(shown().some(x => x.id === row), "nothing is gone before the answer");
		}
		r = await call<UndoResult>("agent.undoMessage", { agentId: id, messageId: row, confirmed: true });
	} else if (confirm && confirm !== "maybe") check(false, "asks about what stays", r);
	note("undo", `${JSON.stringify({ ...r, images: r.images?.length })} in ${Date.now() - t} ms`);
	check(r.outcome === "removed" && r.text === text, "the message is removed, its text handed back", r);
	await until("the row to go", 3_000, () => !shown().some(x => x.id === row)).catch(() => {});
	check(!said().includes(text) && !shown().some(x => x.id === row), `its row is gone from the transcript ${Date.now() - t} ms after the tap`, said());
	gone.push(text);
	return r;
}
const clean = (r: Request, what: string, ...kept: string[]) => {
	const back = gone.filter(t => r.text.includes(JSON.stringify(t).slice(1, -1)));
	check(back.length === 0, `${what}: the model reads nothing of what was taken back`, back);
	const missing = kept.filter(t => !r.text.includes(t));
	check(missing.length === 0, `${what}: and all of the rest`, missing);
};
/** The next prompt of a resting agent, to its answer. */
async function goesOn(name: string, ...kept: string[]) {
	const before = latest();
	await turn(`UNDO-LAB ${name}: go on`, `Answered ${name}.`);
	clean(await request(before, name, 0), `after ${name}`, ...kept);
}

const cases: Record<string, () => Promise<void>> = {
	async first() {
		check(!agent().omp?.undo, "nothing to take back in a new session", agent().omp?.undo);
		const text = "UNDO-LAB slow: the first message, by accident";
		const row = await say(text);
		await until("its answer to stream", 30_000, () => shown().some(r => r.kind === "assistant" && r.text));
		const r = await undo(row, text);
		check(!r.resumed, "nothing to go on with", r);
		await until("nothing more to take back", 1_000, () => !agent().omp?.undo).catch(() => {});
		check(shown().filter(x => x.kind !== "notice" && x.kind !== "mode").length === 0 && !agent().omp?.undo, "the conversation is empty again", { rows: shown(), undo: agent().omp?.undo });
		check(agent().turns === 0, "no turn is counted", agent().turns);
		// At once: the card has not even moved on.
		await goesOn("hello");
	},
	async idle() {
		const { turns, stateSince, column, omp } = agent();
		const before = shown().map(r => r.id);
		const news = notified.length;
		const text = "UNDO-LAB slow: drop the database";
		const row = await say(text);
		await until("its answer to stream", 30_000, () => shown().at(-1)?.kind === "assistant" && shown().at(-1)?.text);
		const [a, b] = await Promise.all([undo(row, text), sleep(5).then(() => call<UndoResult>("agent.undoMessage", { agentId: id, messageId: row }))]);
		check(!a.resumed && b.outcome === "gone", "a second tap finds it gone", b);
		await until("the card to be as before", 10_000, rests).catch(() => {});
		const now = agent();
		check(now.turns === turns && now.column === column, "the card is where it was, the cut-off turn not counted", { turns: [turns, now.turns], column: now.column });
		check(Math.abs(now.stateSince - stateSince) < 5000, "resting since its last turn", { was: stateSince, is: now.stateSince });
		await until("the next offer", 2_000, () => agent().omp?.undo?.id === omp?.undo?.id).catch(() => {});
		check(agent().omp?.undo?.id === omp?.undo?.id, "the message before it is the newest again", agent().omp?.undo);
		check(JSON.stringify(shown().map(r => r.id)) === JSON.stringify(before), "the transcript is as before", shown().map(r => r.id));
		await sleep(1500);
		check(notified.length === news, "nothing was announced", notified.slice(news));
		await goesOn("after-idle", "UNDO-LAB");
	},
	async ran() {
		const text = "UNDO-LAB mess: make a mess";
		const { turns } = agent();
		const row = await turn(text, "Made a mess.");
		await undo(row, text, { commands: 1, files: 0, background: 0 });
		await until("the count to go back", 10_000, () => agent().turns === turns).catch(() => {});
		check(agent().turns === turns, "its turn is not counted any more", [turns, agent().turns]);
		check(existsSync(`${L.WORK}/mess.txt`), "what the command wrote stays");
		check(!answered("Made a mess."), "its answer is gone too");
		await goesOn("after-ran");
	},
	async steer() {
		const start = latest();
		await call("agent.prompt", { agentId: id, text: "UNDO-LAB job: the long job", images: [], delivery: "auto" });
		await until("its first command", 30_000, () => shown().findLast(r => r.kind === "tool")?.status === "running" && agent().column === "running");
		const text = "UNDO-LAB steer: use tabs instead";
		const row = await say(text);
		const steered = await request(start, "steer", 0);
		check(steered.text.includes("part-one"), "the message steered the turn after its first command");
		check(shown().find(r => r.id === row)?.steering === true, "the row says so");
		const before = latest();
		const r = await undo(row, text, "maybe");
		check(r.resumed === true, "the agent goes on without it", r);
		const next = await request(before, "job", 1);
		clean(next, "the same turn", "UNDO-LAB job: the long job", "part-one");
		check(agent().column === "running", "its card runs on", agent().column);
		await until("the turn to end", 60_000, () => answered("Job done.") && ended(shown().findLast(r => r.kind === "user")?.at));
		const steeredWork = (list: Json[]) => list.filter(x => x.kind === "tool" && JSON.stringify(x.args).includes("steered"));
		check(steeredWork(shown()).length === 0, "nothing of the steered work shows", steeredWork(shown()));
		const fresh = await call("session.open", { agentId: id, limit: 300 });
		check(steeredWork(fresh.items).length === 0, "nor to a device that opens the session now", steeredWork(fresh.items));
		check(requests(start).filter(x => x.script === "job" && x.step === 1).length === 1, "the turn picked up once");
		await goesOn("after-steer", "part-one", "part-two");
	},
	async build() {
		for (const [k, ms] of [
			["waits", 0],
			["ended", 13_000],
		] as const) {
			const start = latest();
			const name = `UNDO-LAB build: start the build, ${k}`;
			await say(name);
			const since = shown().findLast(r => r.text === name)?.at;
			await until("the wait", 30_000, () => shown().findLast(r => r.kind === "tool")?.tool === "wait" && agent().live?.tool);
			const text = `UNDO-LAB slow: never mind the build, ${k}`;
			const row = await say(text);
			// `ended`: the build ends while the message's answer still streams.
			await sleep(ms);
			const r = await undo(row, text);
			check(r.resumed === true, `the agent goes on with its turn (${k})`, r);
			const woken = await request(start, "build", 2, 60_000);
			clean(woken, `the build's end (${k})`, "build-finished", name);
			check(!woken.text.includes("interrupted by message"), `nothing tells the model of an interruption (${k})`);
			await until("its answer", 30_000, () => answered("The build is done.") && ended(since));
			check(requests(start).filter(x => x.script === "build" && x.step === 2).length === 1, `the build's end is told once (${k})`);
		}
	},
	async server() {
		const text = "UNDO-LAB server: start the server";
		const row = await say(text);
		await until("its answer", 60_000, () => answered("Started the server."));
		const alive = () => Bun.spawnSync(["pgrep", "-fx", "sleep 321"]).exitCode === 0;
		check(alive(), "the server runs");
		await undo(row, text, { commands: 1, background: 1 });
		await until("the server to stop", 15_000, () => !alive()).catch(() => {});
		check(!alive(), "the server stopped with the message that started it");
		await until("the agent to rest", 15_000, rests);
		await goesOn("after-server");
	},
	async question() {
		const text = "UNDO-LAB question: pick a color";
		const row = await say(text);
		await until("its question", 60_000, () => agent().column === "needs" && asked.get(id));
		await undo(row, text);
		await until("the question to go", 10_000, () => agent().column === "review" && !asked.get(id)).catch(() => {});
		check(agent().column === "review" && !agent().needs && !asked.get(id), "the question is gone, the agent rests", { column: agent().column, needs: agent().needs, ui: asked.get(id) });
		await goesOn("after-question");
	},
	async twice() {
		const first = "UNDO-LAB two-a: one thing";
		const second = "UNDO-LAB two-b: another thing";
		const a = await turn(first, "Answered two-a.");
		const b = await turn(second, "Answered two-b.");
		await undo(b, second);
		check(agent().omp?.undo?.id === a || (await until("the next one", 5_000, () => agent().omp?.undo?.id === a).catch(() => false)), "the one before it is offered next", agent().omp?.undo);
		await undo(a, first);
		await until("the agent to rest", 10_000, rests);
		await goesOn("after-twice");
	},
	async race() {
		for (const ms of [0, 60, 120, 200, 350, 600]) {
			const text = `UNDO-LAB quick-${ms}: quick`;
			const row = await say(text);
			await sleep(ms);
			const r = await undo(row, text);
			check(!r.resumed, `undone ${ms} ms after it landed: the agent rests`, r);
			await until("the agent to rest", 15_000, rests);
		}
		await goesOn("after-race");
	},
	async image() {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAE0lEQVR4nGP8z4AXMOGXHigSAQA3kQEPc5V6nAAAAABJRU5ErkJggg==";
		const text = "UNDO-LAB slow: what is this";
		const row = await say(text, [{ mime: "image/png", data: png }]);
		const r = await undo(row, text);
		check(r.images?.length === 1 && !!(r.images[0]?.data || r.images[0]?.blob), "its image is handed back", r.images);
		await until("the agent to rest", 10_000, rests);
		await goesOn("after-image");
	},
	async done() {
		const session = agent().omp?.sessionId;
		const live = () => (host.agents ?? []).find((a: Json) => a.omp?.sessionId === session && !a.parked);
		const parked = () => (host.agents ?? []).find((a: Json) => a.omp?.sessionId === session && a.parked && a.column === "done");
		await call("agent.archive", { agentId: id, archived: true, close: true });
		const card = await until("its pane to close", 60_000, parked);
		const doneSince = card.stateSince;
		const before = latest();
		const text = "UNDO-LAB slow: oops, that one was done";
		await call("agent.prompt", { agentId: card.id, text, images: [], delivery: "auto" }, 180_000);
		id = (await until("the resumed agent", 120_000, () => live()?.omp?.link === "live" && live())).id;
		const snap = await call("session.open", { agentId: id, limit: 300 });
		rows.set(id, [...(snap.items ?? [])]);
		const row = await until("the message", 60_000, () => shown().findLast(r => r.text === text && r.kind === "user"));
		await until("the undo to be offered", 15_000, () => agent().omp?.undo?.id === row.id);
		clean(await request(before, "slow", 0), "omp started again on the session file", "UNDO-LAB hello: go on");
		await undo(row.id, text);
		const back = await until("the agent back in Done, its pane closed", 60_000, parked).catch(() => undefined);
		check(back !== undefined, "the agent is back in Done, its pane closed", live());
		note("done", `was done since ${doneSince}, is since ${back?.stateSince}`);
		const again = latest();
		await call("agent.prompt", { agentId: back?.id ?? id, text: "UNDO-LAB after-done: go on", images: [], delivery: "auto" }, 180_000);
		clean(await request(again, "after-done", 0, 120_000), "after done", "UNDO-LAB hello: go on");
	},
};

async function main(): Promise<number> {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.1", platform: "linux", device: "undo-driver" }, herdrSession: L.SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "undolab" }, spec: { kind: "omp", name: "ana", model: "undo-lab/lab-claude", plan: false } }, 180_000);
	id = await until("the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	await until("a live link", 180_000, () => agent().omp?.link === "live");
	const snap = await call("session.open", { agentId: id, limit: 300 });
	rows.set(id, [...(snap.items ?? [])]);
	note("setup", `agent ${id} live, omp ${agent().omp?.version}, bridge ${agent().omp?.bridge}`);
	for (const [name, run] of Object.entries(cases)) {
		if (only.length && !only.includes(name)) continue;
		note("case", name);
		await run();
	}
	return failures.length ? 2 : 0;
}

main().then(
	code => {
		note(code ? "FAIL" : "PASS", code ? failures.join("; ") : "every check held");
		process.exit(code);
	},
	err => {
		note("ERROR", err instanceof Error ? (err.stack ?? err.message) : String(err));
		note("state", JSON.stringify({ agent: agent(), last: shown().slice(-4) }).slice(0, 3000));
		process.exit(1);
	},
);
