#!/usr/bin/env bun
/**
 * Agent tools lab driver: does over the lab devserver's /ws what the app does (the same frames:
 * `{id, hostId, method, params}` → `{id, result | error}`; of the `{event}` frames it keeps the
 * notifications) and checks, against real omp, herdr and tf-hostd, what an omp agent does with
 * TeleFlock's `teleflock_*` tools (bridge 2.9.0, architecture §3.37). The agent's turns are the
 * mock's (mock.ts): each prompt `ATL-CALL {…}` makes exactly one tool call. The approval questions
 * are answered here as the app answers them (`agent.answer` on the card's request). Run it after
 * setup.sh, outside the lab (it talks to 127.0.0.1, and to the lab's git repo):
 *
 *   bun scripts/lab/agenttools/drive.ts <lab> [--only cmd,top]
 *
 * Phases, each with an agent of its own started in the lab's repo (`boss-cmd`, `boss-top`):
 *   cmd  omp's `tools.commands` on (its default): the tools are bash tool commands, the system
 *        prompt's catalog lists each with its summary, `<tool> --help` prints its usage
 *   top  `tools.commands` off: the tools are top-level tools with their whole descriptions
 * In each: the board (`teleflock_agents`), usage; an automation created (Allow once: it is in
 * `automation.list`); the automations; an agent dispatched (Allow once: a new agent in a new
 * worktree, which answers its task); a message to it (Allow once: it arrives with the sender named,
 * and it answers); a notification denied (the model reads that the user declined), one allowed for
 * the session (it reaches the app), then one more without a question; the activity feed; every
 * group set to off (`host.agentToolsSet`): a dispatch and a read are refused without a question;
 * the activity feed's entries; how the calls read in the transcript (bash cards' tool commands, or
 * top-level tool rows).
 * Log: <LOGS>/drive-<time>.log. Exit 0 when every check held, 1 otherwise.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { AGENT_TOOLS } from "../../../host/teleflock-bridge/teleflock-bridge";

type Json = Record<string, any>;

const args = process.argv.slice(2);
const lab = args[0]?.startsWith("-") ? undefined : args[0];
const opt = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
if (!lab || args.includes("--help") || args.includes("-h")) {
	console.error("usage: bun scripts/lab/agenttools/drive.ts <lab> [--only cmd,top]");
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
const PHASES = ["cmd", "top"] as const;
type Phase = (typeof PHASES)[number];
const order = (opt("--only") ?? PHASES.join(",")).split(",").map(s => s.trim()).filter(Boolean) as Phase[];
for (const s of order) if (!PHASES.includes(s)) throw new Error(`unknown phase ${s} (${PHASES.join(", ")})`);
const CHOICES = ["Allow once", "Allow for this session", "Deny"];
/** This run's mark on the mock's step names: the mock records each step once, so a second run on the same lab gets steps of its own. */
const RID = Date.now().toString(36).slice(-5);
const DEFAULTS = { read: "allow", dispatch: "ask", message: "ask", automations: "ask", notify: "ask" };
/** The same mode for every group, whatever order the host's JSON has them in. */
const samePolicy = (p: Json, q: Json) => Object.keys(DEFAULTS).every(k => p[k] === q[k]);
const logFile = `${env.LOGS}/drive-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;

// ─── output ─────────────────────────────────────────────────────────────────────────────────────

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
/** Every notification the host sent the app, oldest first. */
const notified: Json[] = [];

async function connect(): Promise<void> {
	sock = new WebSocket(env.WS!);
	const opened = Promise.withResolvers<void>();
	sock.onopen = () => opened.resolve();
	sock.onerror = () => opened.reject(new Error(`cannot open ${env.WS}`));
	sock.onmessage = m => {
		const msg = JSON.parse(String(m.data));
		if (msg.event) {
			if (msg.event.type === "notify" && msg.event.hostId === HOST) notified.push(msg.event.notification);
			return;
		}
		if (typeof msg.id !== "number") return;
		const p = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) p?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
		else p?.resolve(msg.result);
	};
	sock.onclose = () => {
		for (const p of pending.values()) p.reject(new Error("devserver closed the connection"));
		pending.clear();
	};
	await opened.promise;
}

/** One host method on host `lab`; its answer (wire JSON, shaped as src/core/gen describes). */
async function call(method: string, params: Json, timeoutMs = 30_000): Promise<Json> {
	if (sock.readyState !== WebSocket.OPEN) await connect();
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

function git(...argv: string[]): string {
	const r = Bun.spawnSync(["git", "-C", env.WORK!, ...argv], { stdout: "pipe", stderr: "pipe" });
	return r.stdout.toString();
}

// ─── agents ─────────────────────────────────────────────────────────────────────────────────────

const agents = async (): Promise<Json[]> => (await call("state.get", {}, 10_000)).agents ?? [];
async function agentNow(agentId: string): Promise<Json> {
	const a = (await agents()).find(x => x.id === agentId);
	if (!a) throw new Error(`agent ${agentId} is gone`);
	return a;
}

async function startAgent(name: string): Promise<Json> {
	const params = { target: { kind: "cwd", cwd: env.WORK, label: name }, spec: { kind: "omp", name, model: "mock/lab-1", plan: false } };
	say(`agent.start ${JSON.stringify(params)}`);
	const started = await call("agent.start", params, 180_000);
	const agentId: string = started.agentId ?? (await until("herdr never reported the started agent", 120, async () => (await agents()).find(a => a.paneId === started.paneId)?.id, 1000));
	const first = await live(agentId);
	say(`agent ${name} (${agentId}) live in pane ${first.paneId}: omp ${first.omp.version}, pid ${first.omp.pid}, bridge ${first.omp.bridge}, session ${first.omp.sessionFile}`);
	return first;
}

async function live(agentId: string, secs = 180): Promise<Json> {
	return until(`agent ${agentId}'s link never went live`, secs, async () => {
		const a = await agentNow(agentId);
		return a.omp?.link === "live" ? a : undefined;
	});
}

async function settled(agentId: string, secs = 120): Promise<void> {
	await until(`agent ${agentId} never settled`, secs, async () => {
		const a = await agentNow(agentId);
		return a.column !== "running" && !a.needs ? true : undefined;
	});
}

/** The session's rows once one of them satisfies `found`. */
async function rows(agentId: string, what: string, found: (items: Json[]) => boolean, secs = 120): Promise<Json[]> {
	return until(what, secs, async () => {
		const items: Json[] = (await call("session.open", { agentId, limit: 200 })).items ?? [];
		return found(items) ? items : undefined;
	}, 1000);
}

// ─── the mock's records ─────────────────────────────────────────────────────────────────────────

function results(): Json[] {
	const file = `${env.MOCK_DIR}/results.jsonl`;
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l));
}

/** What the mock offered the model at a dump step (its file, once written). */
function dumped(step: string): Json | undefined {
	const file = `${env.MOCK_DIR}/dump-${`${RID}:${step}`.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}.json`;
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

// ─── one scripted call ──────────────────────────────────────────────────────────────────────────

interface Call {
	step: string;
	tool: string;
	args?: Json;
	/** The command line in the cmd phase (default `<tool> -j '<args>'`). */
	argv?: string;
	/** The approval question's answer; absent: the call must not ask. */
	answer?: string;
}

interface Outcome {
	mode: string;
	text: string;
	isError: boolean;
	/** The card the question showed, when it asked. */
	needs?: Json;
}

const asked: Json[] = [];

/** Prompts one `ATL-CALL`, answers its question when it asks (as the app does), and returns what the model read. */
async function run(boss: Json, c: Call): Promise<Outcome | undefined> {
	const step = `${RID}:${c.step}`;
	const spec = { step, tool: c.tool, args: c.args ?? {}, ...(c.argv ? { argv: c.argv } : {}) };
	say(`${c.step}: ${c.tool} ${JSON.stringify(c.args ?? {})}${c.answer ? ` → ${c.answer}` : ""}`);
	await call("agent.prompt", { agentId: boss.id, text: `ATL-CALL ${JSON.stringify(spec)}`, images: [], delivery: "auto" }, 60_000);
	let needs: Json | undefined;
	try {
		const result = await until(`${c.step}: no result`, 360, async () => {
			const r = results().find(x => x.step === step);
			if (r) return r;
			const a = await agentNow(boss.id);
			if (a.needs?.requestId && a.needs.requestId !== needs?.requestId) {
				needs = a.needs;
				asked.push({ step: c.step, ...a.needs });
				const reply = c.answer ?? "Deny";
				if (!c.answer) check(`${c.step}: asks nothing`, false, a.needs.question);
				say(`${c.step}: card ${JSON.stringify({ kind: a.needs.kind, title: a.needs.title, question: a.needs.question, options: a.needs.options?.map((o: Json) => o.label) })}; agent.answer ${JSON.stringify(reply)}`);
				await call("agent.answer", { agentId: boss.id, requestId: a.needs.requestId, answer: { choices: [reply], cancel: false, chat: false } }, 30_000);
			}
			return undefined;
		});
		await settled(boss.id).catch(e => say(String(e)));
		if (c.answer) {
			check(`${c.step}: asks the user`, !!needs, needs ? "" : "no question");
			if (needs) {
				const labels = (needs.options ?? []).map((o: Json) => o.label);
				check(`${c.step}: an approval card "Allow a TeleFlock action?": "Allow ${boss.name} to …?", Allow once ★ / Allow for this session / Deny`, needs.kind === "approval" && needs.title === "Allow a TeleFlock action?" && needs.answerable === true && String(needs.question).startsWith(`Allow ${boss.name} to `) && JSON.stringify(labels) === JSON.stringify(CHOICES) && needs.options[0].recommended === true && needs.options[2].tone === "danger", { kind: needs.kind, title: needs.title, question: needs.question, options: labels });
			}
		}
		say(`${c.step}: ${result.mode}${result.isError ? " ERROR" : ""} ${JSON.stringify(String(result.text).slice(0, 400))}`);
		return { mode: result.mode, text: String(result.text), isError: result.isError === true, needs };
	} catch (e) {
		check(`${c.step}: the call came back`, false, e instanceof Error ? e.message : String(e));
		return undefined;
	}
}

// ─── a phase ────────────────────────────────────────────────────────────────────────────────────

/** omp's agent dir config with `tools.commands` set. */
function commands(on: boolean): void {
	const file = `${env.OMP_AGENT}/config.yml`;
	const text = readFileSync(file, "utf8");
	if (!/^ {2}commands: (true|false)$/m.test(text)) throw new Error(`${file} has no tools.commands line`);
	writeFileSync(file, text.replace(/^ {2}commands: (true|false)$/m, `  commands: ${on}`));
}

const one = (text: string) => text.replace(/\s+/g, " ").trim();

async function phase(p: Phase): Promise<void> {
	out(`\n── ${p}: omp's tools.commands ${p === "cmd" ? "on (bash tool commands)" : "off (top-level tools)"}`);
	commands(p === "cmd");
	if ((await agents()).some(a => a.name === `boss-${p}` || a.name === `atl-${p}-worker`)) throw new Error(`boss-${p} or atl-${p}-worker is on the board already: start a fresh lab (setup.sh --fresh ${lab})`);
	const boss = await startAgent(`boss-${p}`);
	const exe = Bun.spawnSync(["readlink", "-f", `/proc/${boss.omp.pid}/exe`]).stdout.toString().trim();
	check(`${p}: the agent runs the lab's pinned omp 19.4.8`, exe === env.OMP && String(boss.omp.version).includes("19.4.8"), `${exe}, ${boss.omp.version}`);
	const hello = await until("hostd never logged the agent's bridge", 30, () => readFileSync(`${env.HOSTD_HOME}/hostd.log`, "utf8").split("\n").find(l => l.includes("bridge connected") && l.includes(`pid=${boss.omp.pid}`))).catch(() => "");
	check(`${p}: its bridge is 2.9.0`, hello.includes("version=2.9.0"), hello.replace(/^.*bridge connected/, "bridge connected"));
	const mode = p;
	const worker = `atl-${p}-worker`;
	const auto = `Lab nightly ${p}`;

	// What omp offers the model.
	await call("agent.prompt", { agentId: boss.id, text: `ATL-CALL ${JSON.stringify({ step: `${RID}:${p}:catalog`, dump: true })}`, images: [], delivery: "auto" }, 60_000);
	const shown = await until("no dump of what omp offers", 120, () => dumped(`${p}:catalog`));
	await settled(boss.id).catch(e => say(String(e)));
	const offered = new Map<string, Json>((shown.tools ?? []).map((t: Json) => [t.name, t]));
	if (p === "cmd") {
		const lines = AGENT_TOOLS.map(t => ({ name: t.name, line: `- \`${t.name}\` — ${t.summary}` }));
		const missing = lines.filter(l => !shown.system.includes(l.line)).map(l => l.name);
		check("cmd: the system prompt's catalog lists every teleflock_* tool with its summary", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `${lines.length} lines, e.g. ${lines[0]!.line.slice(0, 90)}…`);
		check("cmd: no teleflock_* tool is top-level (only bash carries them)", AGENT_TOOLS.every(t => !offered.has(t.name)) && offered.has("bash"), [...offered.keys()].filter(n => n.startsWith("teleflock") || n === "bash"));
		const help = await run(boss, { step: "cmd:help", tool: "teleflock_dispatch", argv: "teleflock_dispatch --help" });
		check("cmd: `teleflock_dispatch --help` prints its description and schema-derived usage", !!help && !help.isError && help.text.includes("teleflock_dispatch — Start a new omp agent") && help.text.includes("teleflock_dispatch <task> [OPTIONS]") && help.text.includes("--place") && help.text.includes("--no-plan"), help?.text.slice(0, 600));
	} else {
		const wrong = AGENT_TOOLS.filter(t => !offered.has(t.name) || offered.get(t.name)!.description !== t.description).map(t => t.name);
		check("top: every teleflock_* tool is a top-level tool with its whole description", wrong.length === 0, wrong.length ? `wrong: ${wrong.join(", ")}` : [...offered.keys()].filter(n => n.startsWith("teleflock")).join(", "));
		const schema = offered.get("teleflock_dispatch")?.schema ?? {};
		// omp adds its intent field `i` (required) to every tool's schema.
		const required = (schema.required ?? []).filter((k: string) => k !== "i");
		check("top: teleflock_dispatch's schema has task (required), place, name, base, model, thinking, plan", JSON.stringify(required) === JSON.stringify(["task"]) && ["task", "repo", "place", "name", "base", "model", "thinking", "plan"].every(k => k in (schema.properties ?? {})), schema.required);
		check("top: the system prompt lists no teleflock_* tool command", !shown.system.includes("- `teleflock_agents` —"));
	}

	// Reads (allowed without asking).
	const board = await run(boss, { step: `${p}:agents`, tool: "teleflock_agents", argv: "teleflock_agents" });
	check(`${p}: teleflock_agents shows the board with the caller marked (you)`, !!board && !board.isError && board.mode === mode && board.text.includes(`boss-${p}`) && board.text.includes("(you)"), board?.text.slice(0, 300));
	const usage = await run(boss, { step: `${p}:usage`, tool: "teleflock_usage", args: { period: "today" }, argv: "teleflock_usage --period today" });
	check(`${p}: teleflock_usage reports the period's spend (or that omp indexed nothing yet) and the subscription limits`, !!usage && !usage.isError && usage.mode === mode && /today \(since 00:00\)|has nothing yet/.test(usage.text) && usage.text.includes("Subscription limits"), usage?.text.slice(0, 300));

	// An automation, allowed once.
	const autoArgs = { action: "create", name: auto, schedule: "0 3 * * *", prompt: "ATL-AUTO: say done." };
	const created = await run(boss, { step: `${p}:automation`, tool: "teleflock_automation", args: autoArgs, argv: `teleflock_automation create --name '${auto}' --schedule '0 3 * * *' --prompt 'ATL-AUTO: say done.'`, answer: "Allow once" });
	check(`${p}: the automation question names what it creates, when and where`, !!created?.needs && created.needs.question.includes(auto) && created.needs.question.includes(env.WORK!) && created.needs.question.includes("ATL-AUTO"), created?.needs?.question);
	check(`${p}: teleflock_automation create, allowed once: created`, !!created && !created.isError && created.text.startsWith(`Created automation ${auto} (id `), created?.text.slice(0, 300));
	const list = await call("automation.list", {});
	const a = (list.automations ?? []).find((x: Json) => x.name === auto);
	check(`${p}: automation.list has it (on, 0 3 * * *, in the repo, its prompt)`, !!a && a.enabled === true && a.schedule === "0 3 * * *" && a.cwd === env.WORK && a.prompt === "ATL-AUTO: say done.", a && { enabled: a.enabled, schedule: a.schedule, cwd: a.cwd, prompt: a.prompt, worktreeMode: a.worktreeMode });
	const autos = await run(boss, { step: `${p}:automations`, tool: "teleflock_automations", argv: "teleflock_automations" });
	check(`${p}: teleflock_automations lists it`, !!autos && !autos.isError && autos.text.includes(auto), autos?.text.slice(0, 300));

	// An agent dispatched into a new worktree, allowed once.
	const task = "ATL-WORKER: say you are ready, then wait for a message.";
	const branchesBefore = git("branch", "--list").split("\n").map(s => s.replace(/^[*+ ]+/, "").trim());
	const dispatched = await run(boss, { step: `${p}:dispatch`, tool: "teleflock_dispatch", args: { task, name: worker }, argv: `teleflock_dispatch '${task}' --name ${worker}`, answer: "Allow once" });
	check(`${p}: the dispatch question names the place and the task`, !!dispatched?.needs && dispatched.needs.question.includes("new worktree") && dispatched.needs.question.includes(task), dispatched?.needs?.question);
	check(`${p}: teleflock_dispatch, allowed once: started in a new worktree`, !!dispatched && !dispatched.isError && dispatched.text.startsWith(`Started agent ${worker} in a new worktree of ${env.WORK} (branch ${worker}, at `), dispatched?.text.slice(0, 300));
	const path = /\(branch [^,]+, at ([^)]+)\)/.exec(dispatched?.text ?? "")?.[1];
	const tree = git("worktree", "list", "--porcelain");
	check(`${p}: git has the new worktree on branch ${worker}`, !branchesBefore.includes(worker) && !!path && existsSync(path) && tree.includes(`worktree ${path}\n`) && tree.includes(`branch refs/heads/${worker}`), { path, branches: git("branch", "--list").trim() });
	const card = await until(`${worker} never appeared on the board`, 120, async () => (await agents()).find(x => x.name === worker && x.omp?.link === "live"), 1000).catch(() => undefined);
	check(`${p}: the board shows ${worker}, live, working in that worktree`, !!card && card.cwd === path, card && { id: card.id, cwd: card.cwd, branch: card.branch, column: card.column });
	if (card) {
		const w = await rows(card.id, `${worker} never answered its task`, items => items.some(r => r.kind === "assistant" && String(r.text).includes("ATL-WORKER ready."))).catch(() => [] as Json[]);
		check(`${p}: ${worker} got the task as its first prompt and answered`, w.some(r => r.kind === "user" && String(r.text).includes(task)) && w.some(r => r.kind === "assistant" && String(r.text).includes("ATL-WORKER ready.")));
		await settled(card.id).catch(e => say(String(e)));
	}

	// A message to it, allowed once.
	const ping = `ATL-PING from boss-${p}: are you there?`;
	const sent = await run(boss, { step: `${p}:message`, tool: "teleflock_message", args: { agent: worker, text: ping }, argv: `teleflock_message ${worker} '${ping}'`, answer: "Allow once" });
	check(`${p}: teleflock_message, allowed once: sent`, !!sent && !sent.isError && sent.text.startsWith(`Sent to ${worker}: it was idle and starts a turn on your message`), sent?.text.slice(0, 300));
	if (card) {
		const w = await rows(card.id, `${worker} never answered the message`, items => items.some(r => r.kind === "assistant" && String(r.text).includes("ATL-WORKER got the message."))).catch(() => [] as Json[]);
		const row = w.find(r => r.kind === "user" && String(r.text).includes(ping));
		check(`${p}: the message reached ${worker} naming the sender, and it answered`, !!row && row.author === `boss-${p} (agent)` && String(row.text).startsWith(`[Message from agent boss-${p} through TeleFlock. To answer, use teleflock_message boss-${p}.]`) && w.some(r => r.kind === "assistant" && String(r.text).includes("ATL-WORKER got the message.")), row && { author: row.author, text: one(row.text).slice(0, 160) });
	}

	// Notifications: denied, allowed for the session, then again without a question.
	const before = notified.length;
	const denied = await run(boss, { step: `${p}:notify-deny`, tool: "teleflock_notify", args: { message: `ATL lab (${p}): this one is denied.` }, argv: `teleflock_notify 'ATL lab (${p}): this one is denied.'`, answer: "Deny" });
	check(`${p}: a denied notification reads as declined to the model (no error)`, !!denied && !denied.isError && denied.text.startsWith("The user declined. Go on without it, or ask the user; do not try again unless they ask you to."), denied?.text);
	const title = `ATL ${p} done`;
	const allowed = await run(boss, { step: `${p}:notify`, tool: "teleflock_notify", args: { message: `ATL lab (${p}): the long task finished.`, title }, argv: `teleflock_notify 'ATL lab (${p}): the long task finished.' --title '${title}'`, answer: "Allow for this session" });
	check(`${p}: teleflock_notify, allowed for the session: sent`, !!allowed && !allowed.isError && allowed.text.trim() === `Sent the user's devices a notification: “${title}”.`, allowed?.text);
	const got = await until("the notification never reached the app", 15, () => notified.slice(before).find(n => n.title === title)).catch(() => undefined);
	check(`${p}: the notification reached the app (title, message, the caller's card)`, !!got && got.body === `ATL lab (${p}): the long task finished.` && got.agentId === boss.id, got);
	check(`${p}: the denied one never did (only its question's needs-you notice)`, !notified.slice(before).some(n => n.body === `ATL lab (${p}): this one is denied.`), notified.slice(before).map(n => n.title));
	const title2 = `ATL ${p} again`;
	const again = await run(boss, { step: `${p}:notify-again`, tool: "teleflock_notify", args: { message: `ATL lab (${p}): granted for the session.`, title: title2 }, argv: `teleflock_notify 'ATL lab (${p}): granted for the session.' --title '${title2}'` });
	check(`${p}: a second notification runs without asking (Allow for this session)`, !!again && !again.isError && !again.needs && again.text.includes(title2), again?.text);

	const feed = await run(boss, { step: `${p}:activity`, tool: "teleflock_activity", args: { agent: `boss-${p}`, limit: 60 }, argv: `teleflock_activity --agent boss-${p} --limit 60` });
	check(`${p}: teleflock_activity shows the agent's own actions`, !!feed && !feed.isError && feed.text.includes(`Started agent ${worker}`) && feed.text.includes(`Created automation ${auto}`), feed?.text.slice(0, 500));

	// Every group off: refused without a question.
	const off = await call("host.agentToolsSet", { read: "off", dispatch: "off", message: "off", automations: "off", notify: "off" });
	check(`${p}: host.agentToolsSet turns every group off`, Object.values(off).every(v => v === "off"), off);
	const refused = await run(boss, { step: `${p}:off-dispatch`, tool: "teleflock_dispatch", args: { task: "ATL-WORKER: never started.", name: `atl-${p}-never` }, argv: `teleflock_dispatch 'ATL-WORKER: never started.' --name atl-${p}-never` });
	check(`${p}: with dispatch off the call is refused, the model reads why (no error, no question)`, !!refused && !refused.isError && !refused.needs && refused.text.startsWith("Starting agents is turned off for agents on this host (TeleFlock → Settings → Agent tools). Tell the user what you wanted to do, or do it another way; do not try again."), refused?.text);
	check(`${p}: …and no agent or branch was made`, !(await agents()).some(x => x.name === `atl-${p}-never`) && !git("branch", "--list").includes(`atl-${p}-never`));
	const unread = await run(boss, { step: `${p}:off-read`, tool: "teleflock_agents", argv: "teleflock_agents" });
	check(`${p}: with reads off teleflock_agents is refused too`, !!unread && !unread.isError && unread.text.startsWith("Reading TeleFlock (board, usage, activity, automations) is turned off for agents on this host"), unread?.text);
	const back = await call("host.agentToolsSet", DEFAULTS);
	check(`${p}: the defaults again (reads allowed, actions ask)`, samePolicy(back, DEFAULTS), back);

	// The caller's activity feed.
	const events: Json[] = (await call("host.activity", { agentId: boss.id, limit: 50 })).events ?? [];
	out(`\n${p}: activity of boss-${p}, newest first:`);
	for (const e of events) out(`  ${e.kind.padEnd(9)} ${e.title}${e.detail ? ` — ${e.detail}` : ""}`);
	const has = (kind: string, title: string, detail: string) => events.some(e => e.kind === kind && String(e.title).startsWith(title) && String(e.detail ?? "").includes(detail));
	check(`${p}: activity: the automation created, allowed once`, has("started", `Created automation ${auto}`, "you allowed it once"));
	check(`${p}: activity: the agent started, where, allowed once`, has("started", `Started agent ${worker}: ATL-WORKER`, "in a new worktree") && has("started", `Started agent ${worker}`, "you allowed it once"));
	check(`${p}: activity: the message`, has("prompted", `Messaged ${worker}: ATL-PING`, "teleflock_message · you allowed it once"));
	check(`${p}: activity: the denied notification`, has("denied", "Denied: notify you:", "you said no"));
	check(`${p}: activity: both notifications sent, allowed for the session`, has("prompted", `Notified you: ${title}`, "you allowed it for the session") && has("prompted", `Notified you: ${title2}`, "you allowed it for the session"));
	check(`${p}: activity: the dispatch refused while off`, has("denied", "Refused: start an agent", "is off on this host"));
	check(`${p}: activity: reads leave nothing`, !events.some(e => /teleflock_(agents|usage|automations|activity) · /.test(String(e.detail ?? ""))));

	// How the calls read in the transcript.
	const items: Json[] = (await call("session.open", { agentId: boss.id, limit: 300 })).items ?? [];
	out(`\n${p}: the calls in boss-${p}'s transcript:`);
	const tools = items.filter(r => r.kind === "tool");
	if (p === "cmd") {
		const bash = tools.filter(r => r.tool === "bash" && r.view?.type === "bash");
		for (const r of bash) {
			const cmds: Json[] = r.view.toolCommands ?? [];
			out(`  bash ${r.status} "${one(r.title).slice(0, 90)}" → ${cmds.map(c => `${c.label}${c.help ? " --help" : ""} exit ${c.exitCode}${c.sole ? " sole" : ""} args ${JSON.stringify(c.args)}${c.view ? ` view ${c.view.type}` : ""}`).join("; ") || "no toolCommands"}`);
		}
		const all = bash.flatMap(r => (r.view.toolCommands ?? []).map((c: Json) => ({ r, c })));
		const each = AGENT_TOOLS.every(t => all.some(({ c }) => c.tool === t.name));
		check("cmd: every bash card names its teleflock_* tool command (toolCommands), sole, with its arguments", each && all.filter(({ c }) => c.tool.startsWith("teleflock_") && !c.help).every(({ c }) => c.sole === true && c.exitCode === 0 && c.args && typeof c.args === "object"), all.map(({ c }) => c.tool).join(", "));
		check("cmd: the --help call is marked help", all.some(({ c }) => c.tool === "teleflock_dispatch" && c.help === true));
	} else {
		for (const r of tools.filter(x => String(x.tool).startsWith("teleflock_"))) out(`  ${r.tool} ${r.status} title "${one(r.title).slice(0, 80)}" output "${one(r.output ?? "").slice(0, 100)}"`);
		const each = AGENT_TOOLS.every(t => tools.some(r => r.tool === t.name && r.status === "ok"));
		check("top: every teleflock_* tool has its own row in the transcript, settled ok", each, tools.map(r => `${r.tool}:${r.status}`).join(", "));
	}
	writeFileSync(`${env.LOGS}/transcript-${p}.json`, JSON.stringify(items, null, 1));
	say(`${p}: the transcript's rows are in ${env.LOGS}/transcript-${p}.json`);
}

// ─── run ────────────────────────────────────────────────────────────────────────────────────────

await connect();
const host = await until("host lab never answered state.get", 180, () => call("state.get", {}, 10_000), 1000);
say(`host lab online: tf-hostd ${host.info?.hostdVersion}, herdr session ${host.info?.herdrSession}`);
const policy = await call("host.agentTools", {});
check("host.agentTools: reads allowed, every action asks (no policy saved yet)", samePolicy(policy, DEFAULTS), policy);
for (const p of order) {
	try {
		await phase(p);
	} catch (e) {
		check(`${p}: ran to the end`, false, e instanceof Error ? (e.stack ?? e.message) : String(e));
	}
}
out(`\ncards the questions showed: ${JSON.stringify(asked.map(n => ({ step: n.step, kind: n.kind, title: n.title, options: n.options?.map((o: Json) => `${o.label}${o.recommended ? "★" : ""}:${o.tone}`) })))}`);
out(failures.length ? `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}` : "\nall checks passed");
out(`log: ${logFile}`);
sock.close();
process.exit(failures.length ? 1 : 0);
