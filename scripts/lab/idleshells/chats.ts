#!/usr/bin/env bun
/**
 * IdleShells lab, the shells chats leave behind (architecture §3.17 "Idle shells"): plays the app
 * against the lab of chats.sh through `tf-hostd attach` and checks what herdr's `Chats` workspace
 * holds, with real herdr, omp and tf-hostd:
 *
 *   exit     a chat's omp exits and its shell stays; the next chat's start leaves only its own tab,
 *            also when it starts right after the exit
 *   restart  the same with the lab's herdr server killed in between: herdr restores the shell. The
 *            chats that ran then come back by themselves, with no restored shell beside them
 *   ended    herdr is killed with auto-resume off: the restored shells of the ended chats go as a
 *            chat starts; Continue on a card opens a new tab
 *   hand     what people opened stays, over a chat's start and the janitor's checks: a terminal, a
 *            split of a chat's tab, a shell running something, one open in a TeleFlock terminal
 *   janitor  without another start a chat's shell goes after 2 minutes beside a live chat, also when
 *            the chat and its folder were deleted; the last one goes with the workspace, which the
 *            next chat makes again
 *   off      with "close idle shells" off all of them stay
 *
 * Usage: scripts/lab/run <lab> -- bun scripts/lab/idleshells/chats.ts [<scenario>…]   (default: all, ~15 min)
 * Writes <logs>/chats-<time>.log. Exit 0: every check held; 2: one failed; 1: error.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

const lab = process.env.TF_LAB ?? "";
const L = Object.fromEntries(
	readFileSync(`/tmp/tf-lab-${lab}/lab.env`, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
) as Record<"HOSTD" | "SESSION" | "RELAY_PORT" | "LOGS", string>;
const wanted = process.argv.slice(2);

// ── output ─────────────────────────────────────────────────────────────────────────────────────
const logFile = `${L.LOGS}/chats-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const t0 = Date.now();
const failures: string[] = [];
let checks = 0;

function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(8)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}

function check(ok: boolean, what: string, detail?: unknown): void {
	checks++;
	if (!ok) failures.push(what);
	note(ok ? "ok" : "FAIL", ok || detail === undefined ? what : `${what} — ${JSON.stringify(detail)}`);
}

async function until<T>(what: string, ms: number, probe: () => T | Promise<T>): Promise<T> {
	for (const end = Date.now() + ms; ; await sleep(250)) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
	}
}

// ── the host ───────────────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([L.HOSTD, "--relay-port", L.RELAY_PORT, "attach", "--session", L.SESSION], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${L.LOGS}/chats.attach.stderr`) });
const pending = new Map<number, PromiseWithResolvers<Json>>();
const notifications: Json[] = [];
let nextId = 1;
let host: Json = {};

function send(obj: Json): void {
	attach.stdin.write(`${JSON.stringify(obj)}\n`);
	attach.stdin.flush();
}

function call(method: string, params: Json = {}): Promise<Json> {
	const p = Promise.withResolvers<Json>();
	pending.set(nextId, p);
	send({ t: "req", id: nextId++, method, params });
	return p.promise;
}

(async () => {
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += decoder.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const m = JSON.parse(buf.slice(0, nl) || "{}") as Json;
			buf = buf.slice(nl + 1);
			if (m.t === "snapshot") host = m.state;
			else if (m.t === "notify") notifications.push(m.notification);
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) {
					if (op.op === "info") host.info = op.info;
					else if (op.op === "agent") host.agents = [...host.agents.filter((a: Json) => a.id !== op.id), ...(op.value ? [op.value] : [])];
				}
			} else if (m.t === "res") {
				const p = pending.get(m.id);
				pending.delete(m.id);
				if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`));
				else p?.resolve(m.result);
			}
		}
	}
})();

async function herdr(...args: string[]): Promise<Json> {
	const out = await Bun.spawn(["herdr", "--session", L.SESSION, ...args], { stdout: "pipe", stderr: "ignore" }).stdout.text();
	return out.trim() ? (JSON.parse(out).result ?? {}) : {};
}

interface Tab {
	id: string;
	label: string;
	panes: Json[];
}

/** herdr's tabs of the workspace for chats. */
async function tabs(): Promise<Tab[]> {
	const [ws, ts, ps] = await Promise.all([herdr("workspace", "list"), herdr("tab", "list"), herdr("pane", "list")]);
	const chats = ws.workspaces?.find((w: Json) => w.label === "Chats")?.workspace_id;
	return (ts.tabs ?? []).filter((t: Json) => t.workspace_id === chats).map((t: Json) => ({ id: t.tab_id, label: t.label, panes: ps.panes.filter((p: Json) => p.tab_id === t.tab_id) }));
}

/**
 * Those tabs as `beta: omp`, `alpha: shell`, `gamma: shell + shell`; `unnamed: shell` for one without a name, which
 * herdr labels with its number (another one once a tab before it closes).
 */
const shown = async () => (await tabs()).map(t => `${/^\d+$/.test(t.label) ? "unnamed" : t.label}: ${t.panes.map(p => p.agent ?? "shell").join(" + ")}`);
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Waits until the workspace for chats holds exactly these tabs. */
async function holds(what: string, want: string[], ms: number): Promise<void> {
	const from = Date.now();
	let now = await shown();
	while (!same(now, want) && Date.now() - from < ms) {
		await sleep(250);
		now = await shown();
	}
	check(same(now, want), `${what}: [${want.join(", ")}]${same(now, want) ? ` after ${((Date.now() - from) / 1000).toFixed(1)} s` : ""}`, now);
}

const live = (name: string): Json | undefined => host.agents.find((a: Json) => a.name === name && !a.parked);
/** The live agent `name`, else its card. */
const agent = (name: string): Json | undefined => live(name) ?? host.agents.find((a: Json) => a.name === name);
const paneOf = async (label: string): Promise<string> => (await tabs()).find(t => t.label === label)?.panes[0]?.pane_id ?? "";

/** Starts chat `name`; it answers one prompt, so omp has saved its session. */
async function chat(name: string): Promise<void> {
	const at = Date.now();
	await call("agent.start", { target: { kind: "chat" }, spec: { kind: "omp", name, plan: false, prompt: `hello from ${name}` } });
	note("chat", `${name} started in ${((Date.now() - at) / 1000).toFixed(1)} s`);
}

const answered = (name: string) => until(`${name}'s answer`, 60_000, () => live(name)?.omp?.sessionFile && live(name)!.turns > 0 && live(name)!.state !== "working");

/** `/exit` in chat `name`: its shell is left at its prompt. */
async function exit(name: string): Promise<void> {
	await answered(name);
	await call("agent.stop", { agentId: agent(name)!.id, mode: "exit" });
	await until(`${name}'s omp to exit`, 30_000, async () => !agent(name) && (await shown()).includes(`${name}: shell`));
	note("chat", `${name}'s omp exited`);
}

/** Longer than a chat's start wants a shell unused (12 s). */
const settle = () => sleep(14_000);

/** Kills the lab's herdr server; tf-hostd starts it again and herdr restores its panes. */
async function killHerdr(): Promise<void> {
	const pid = host.info.herdrHealth.pid as number;
	const mine = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(L.SESSION) && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`TF_LAB=${lab}`);
	if (!mine) throw new Error(`pid ${pid} is not this lab's herdr server`);
	process.kill(pid, "SIGKILL");
	await until("herdr to run again", 60_000, async () => host.info.herdrHealth.state === "up" && host.info.herdrHealth.pid !== pid && (await tabs()).length > 0);
	note("herdr", `killed pid ${pid}; pid ${host.info.herdrHealth.pid} restored [${(await shown()).join(", ")}]`);
}

async function closedShells(since: number): Promise<string[]> {
	const { events } = await call("host.activity", { limit: 100 });
	return events.filter((e: Json) => e.kind === "shellClosed" && e.at >= since).map((e: Json) => `${e.agentName}: ${e.title} — ${e.detail}`);
}

/** Closes every tab of the workspace for chats and deletes the cards of its chats. */
async function clear(): Promise<void> {
	await until("an empty board", 120_000, async () => {
		for (const t of await tabs()) await herdr("tab", "close", t.id);
		// Refused (`busy`) while a card is being brought back.
		for (const a of host.agents.filter((a: Json) => a.parked)) await call("chat.delete", { agentId: a.id }).catch(() => {});
		await sleep(2_000);
		return host.agents.length === 0 && (await tabs()).length === 0;
	});
}

// ── scenarios ──────────────────────────────────────────────────────────────────────────────────
const scenarios: Record<string, () => Promise<void>> = {
	async exit() {
		await chat("alpha");
		await exit("alpha");
		await holds("alpha's shell stays", ["alpha: shell"], 1_000);
		await settle();
		await chat("beta");
		await holds("beta's start leaves only its own tab", ["beta: omp"], 10_000);
		await exit("beta");
		await chat("gamma");
		await holds("so does gamma's right after beta's exit", ["gamma: omp"], 25_000);
	},

	async restart() {
		await chat("alpha");
		await exit("alpha");
		await sleep(10_000); // the agent ledger saw it exit
		await killHerdr();
		await holds("alpha's shell is restored", ["alpha: shell"], 10_000);
		await settle();
		await chat("beta");
		await holds("beta's start leaves only its own tab", ["beta: omp"], 10_000);
		await chat("gamma");
		await answered("beta");
		await answered("gamma");
		await sleep(4_000); // the agent ledger has both
		await killHerdr();
		await until("both to come back", 60_000, () => ["beta", "gamma"].every(n => live(n) && !live(n)!.autoResume));
		await holds("both came back, without their old shells", ["beta: omp", "gamma: omp"], 30_000);
	},

	async ended() {
		await call("host.autoResumeSet", { enabled: false });
		await chat("alpha");
		await chat("beta");
		await answered("alpha");
		await answered("beta");
		await sleep(4_000); // the agent ledger has both
		await killHerdr();
		await until("both cards to have ended", 60_000, () => ["alpha", "beta"].every(n => agent(n)?.parked?.ended && agent(n)?.autoResume?.status === "manual"));
		await holds("their shells are restored", ["alpha: shell", "beta: shell"], 10_000);
		await settle();
		await chat("gamma");
		await holds("gamma's start closes both", ["gamma: omp"], 10_000);
		await call("agent.autoResumeNow", { agentId: agent("alpha")!.id });
		await holds("Continue opens a new tab for alpha", ["gamma: omp", "alpha: omp"], 20_000);
		check(!!live("alpha") && !!agent("beta")?.parked?.ended, "alpha is live again, beta's card still waits");
		await call("host.autoResumeSet", { enabled: true });
	},

	async hand() {
		for (const name of ["split", "busy", "viewed"]) await chat(name);
		for (const name of ["split", "busy", "viewed"]) await exit(name);
		await herdr("pane", "split", await paneOf("split"), "--direction", "right", "--no-focus");
		await herdr("pane", "run", await paneOf("busy"), "sleep 3600");
		const view = await call("term.open", { target: { kind: "pane", paneId: await paneOf("viewed") }, cols: 80, rows: 24, mode: "observe", takeover: false });
		const workspaceId = (await tabs())[0]!.panes[0].workspace_id;
		const opened = await call("term.open", { target: { kind: "shell", workspaceId, split: "tab" }, cols: 80, rows: 24, mode: "control", takeover: false });
		await call("term.close", { termId: opened.termId });
		const kept = ["split: shell + shell", "busy: shell", "unnamed: shell", "next: omp"];
		await settle();
		await chat("next");
		await sleep(16_000); // its second look too
		await holds("a chat's start leaves what people opened", [...kept, "viewed: shell"], 1_000);
		await sleep(200_000);
		await holds("so do three minutes of checks", [...kept, "viewed: shell"], 1_000);
		await call("term.close", { termId: view.termId });
		await holds("no longer viewed, that chat's shell goes", kept, 90_000);
	},

	async janitor() {
		await chat("alpha");
		await chat("deleted");
		await chat("beta");
		await sleep(16_000); // past beta's second look at what others left
		await exit("alpha");
		await exit("deleted");
		const { chats } = await call("chat.list");
		await call("chat.delete", { folder: chats.find((c: Json) => c.folder.includes("/deleted-")).folder });
		await settle();
		await holds("nothing goes at once", ["alpha: shell", "deleted: shell", "beta: omp"], 1_000);
		await holds("both shells go by themselves beside beta", ["beta: omp"], 240_000);
		await exit("beta");
		await holds("the last shell goes with the workspace", [], 240_000);
		await chat("gamma");
		await holds("the next chat makes it again", ["gamma: omp"], 10_000);
	},

	async off() {
		await call("cleanup.idleShellsSet", { auto: false });
		await chat("alpha");
		await exit("alpha");
		await settle();
		await chat("beta");
		await sleep(200_000);
		await holds("switched off, alpha's shell stays", ["alpha: shell", "beta: omp"], 1_000);
		await call("cleanup.idleShellsSet", { auto: true });
		await holds("switched on, it goes", ["beta: omp"], 10_000);
	},
};

async function main(): Promise<number> {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.1", platform: "linux", device: "chats-driver" }, herdrSession: L.SESSION });
	await until("the host's board", 60_000, () => host.info?.herdrHealth?.state === "up");
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	for (const [name, run] of Object.entries(scenarios)) {
		if (wanted.length && !wanted.includes(name)) continue;
		note("──────", name);
		const from = Date.now();
		await clear();
		await run();
		for (const line of await closedShells(from)) note("activity", line);
	}
	await clear();
	const told = notifications.filter(n => /shell/i.test(n.title));
	check(told.length === 0, "no notification about a shell", told);
	note("RESULT", `${checks - failures.length}/${checks} checks held${failures.length ? `; failed: ${failures.join(" | ")}` : ""}`);
	return failures.length ? 2 : 0;
}

main()
	.catch(e => {
		note("ERROR", String(e?.stack ?? e));
		return 1;
	})
	.then(code => {
		attach.kill();
		process.exit(code);
	});
