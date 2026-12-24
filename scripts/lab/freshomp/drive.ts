#!/usr/bin/env bun
/**
 * Fresh-omp lab driver (architecture §3.9 "Restarts onto a newer omp"): plays the TeleFlock app
 * against the lab tf-hostd (setup.sh) through `tf-hostd attach` and checks, against real omp and
 * herdr and a mock provider (mock.ts):
 *
 *   stale-bridge  an agent started on the old bridge (setup's <old-bridge-file>, e.g. 2.9.1) goes
 *                 stale once the working tree's bridge is deployed over it; ONE `agent.prompt`
 *                 restarts it in place (same pane, same agent id, new omp process, `--resume` of its
 *                 session) and the message reaches the restarted agent exactly once; no ended card,
 *                 no restart ticket, no ledger end; Activity "Restarted with TeleFlock bridge …".
 *   reviewer      with omp and bridge current, the reviewer's model is changed while the agent
 *                 idles, three ways: `task.agentModelOverrides.reviewer`, the model role the
 *                 reviewer resolves through, and an agent definition `agents/reviewer.md` with
 *                 `model:`; after each the next prompt spawns a reviewer, and the mock says which
 *                 model its request named (what omp's live settings reload applies without a restart).
 *   default       two agents launched without a model run omp's default (§3.25 "The default model");
 *                 one of them gets another model picked (`agent.setModel`). Then `modelRoles.default`
 *                 changes: while they idle (the next message moves the follower's session onto it, in
 *                 the same omp process), with a newer bridge due (the restart starts it on it, `--model`
 *                 / `--thinking`), while they are parked (so does the resume), and before the follower's
 *                 omp is killed (so does what brings it back). The mock names the model each message
 *                 ran on; the picked one stays throughout.
 *
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/freshomp/drive.ts \
 *   --lab-env /tmp/tf-lab-<lab>/lab.env [--only stale-bridge|reviewer|default]
 * Writes <logs>/drive-<time>.log. Exit 0: every check held; 2: a check failed; 1: error.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

// ── options ────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : undefined;
};
const L: Record<string, string> = {};
const labEnvFile = opt("lab-env") ?? (process.env.TF_LAB ? `/tmp/tf-lab-${process.env.TF_LAB}/lab.env` : "");
if (labEnvFile && existsSync(labEnvFile)) {
	for (const line of readFileSync(labEnvFile, "utf8").split("\n")) {
		const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
		if (m) L[m[1]!] = m[2]!;
	}
}
const { HOSTD = "", SESSION = "", RELAY_PORT = "", WORK = "", HOSTD_HOME = "", OMP_AGENT = "", LOGS = "/tmp", NEW_BRIDGE = "" } = L;
if (!HOSTD || !SESSION || !RELAY_PORT || !WORK || !HOSTD_HOME.startsWith("/tmp/") || !OMP_AGENT.startsWith("/tmp/")) {
	console.error("drive: need --lab-env (setup.sh writes it) of a lab under /tmp");
	process.exit(1);
}
const ONLY = opt("only")?.split(",");
const MAIN = "fresh-lab/lab-main";

// ── output ─────────────────────────────────────────────────────────────────────────────────────
const logFile = `${LOGS}/drive-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const t0 = Date.now();
const failures: string[] = [];
let checks = 0;

function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(9)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}

function check(ok: boolean, what: string, detail?: unknown): void {
	checks++;
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
	}
}

async function until<T>(what: string, ms: number, probe: () => T | undefined | false): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${(ms / 1000).toFixed(0)}s waiting for ${what}`);
		await sleep(150);
	}
}

// ── link to tf-hostd ───────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT, "attach", "--session", SESSION], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
let nextId = 1;
let host: Json = { agents: [] };
const welcome = Promise.withResolvers<void>();
const mirrors = new Map<string, Json[]>();
/** Every board update of the agent under test while a prompt is in flight (`watching`). */
let watching = "";
const seen: Json[] = [];

function send(obj: Json): void {
	attach.stdin.write(`${JSON.stringify(obj)}\n`);
	attach.stdin.flush();
}

function call(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
	const id = nextId++;
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	const timer = setTimeout(() => {
		pending.delete(id);
		reject(new Error(`${method}: no answer within ${timeoutMs} ms`));
	}, timeoutMs);
	pending.set(id, {
		resolve: v => {
			clearTimeout(timer);
			resolve(v);
		},
		reject: e => {
			clearTimeout(timer);
			reject(e);
		},
	});
	send({ t: "req", id, method, params });
	return promise;
}

function applySession(agentId: string, ev: Json): void {
	const rows = mirrors.get(agentId);
	if (ev.k === "reset") mirrors.set(agentId, [...(ev.snapshot?.items ?? [])]);
	else if (!rows) return;
	else if (ev.k === "upsert") {
		const i = rows.findIndex(r => r.id === ev.item.id);
		if (i >= 0) rows[i] = ev.item;
		else rows.push(ev.item);
	} else if (ev.k === "remove") mirrors.set(agentId, rows.filter(r => r.id !== ev.id));
}

(async () => {
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += decoder.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			if (!line.trim()) continue;
			const m = JSON.parse(line) as Json;
			if (m.t === "welcome") welcome.resolve();
			else if (m.t === "snapshot") host = m.state;
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) {
					if (op.op === "agent") {
						host.agents = (host.agents ?? []).filter((a: Json) => a.id !== op.id);
						if (op.value) host.agents.push(op.value);
						if (watching && op.id === watching) seen.push({ at: Date.now(), value: op.value ?? null });
					} else if (op.op === "info") host.info = op.info;
				}
			} else if (m.t === "res") {
				const p = pending.get(m.id);
				if (!p) continue;
				pending.delete(m.id);
				if (m.error) p.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
				else p.resolve(m.result);
			} else if (m.t === "session") applySession(m.agentId, m.ev);
		}
	}
})();

// ── what the host, the mock and the files say ──────────────────────────────────────────────────
const agentOf = (id: string): Json | undefined => (host.agents ?? []).find((x: Json) => x.id === id);

interface Req {
	n: number;
	at: number;
	model: string;
	who: string;
	users: number;
	/** User messages naming FRESH-LAB in the request (each delivered message once). */
	lab: number;
	lastUser: string;
	sys: string;
	reply: string;
}

function mockRequests(): Req[] {
	const file = `${LOGS}/mock.log`;
	if (!existsSync(file)) return [];
	const out: Req[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const m = /^(\S+) #(\d+) model=(\S+) who=(\w+) tools=\d+ users=(\d+) lab=(\d+) asked=("(?:[^"\\]|\\.)*") sys=("(?:[^"\\]|\\.)*") reply=(\w+)/.exec(line);
		if (m) out.push({ at: Date.parse(m[1]!), n: Number(m[2]), model: m[3]!, who: m[4]!, users: Number(m[5]), lab: Number(m[6]), lastUser: JSON.parse(m[7]!), sys: JSON.parse(m[8]!), reply: m[9]! });
	}
	return out;
}

const hostdLog = (): string => (existsSync(`${HOSTD_HOME}/hostd.log`) ? readFileSync(`${HOSTD_HOME}/hostd.log`, "utf8") : "");
const json = (file: string): Json => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const bridgeVersion = (file: string): string => /const BRIDGE_VERSION = "([^"]+)"/.exec(readFileSync(file, "utf8"))?.[1] ?? "?";

/** The bridge versions hostd saw connect for omp session `sid`, in order (`bridge connected`). */
function bridgesOf(sid: string): string[] {
	return hostdLog()
		.split("\n")
		.filter(l => l.includes("bridge connected") && l.includes(sid))
		.map(l => /version=(\S+)/.exec(l)?.[1] ?? "?");
}

const cmdline = (pid: number): string[] => (existsSync(`/proc/${pid}/cmdline`) ? readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean) : []);

async function activity(id: string, from: number): Promise<Json[]> {
	const page = await call("host.activity", { limit: 100, agentId: id });
	return (page.events as Json[]).filter(e => e.at >= from).sort((x, y) => x.at - y.at);
}

const idle = (a: Json | undefined): boolean =>
	!!a && (a.state === "idle" || a.state === "done") && !a.needs && a.omp?.link === "live" && !a.live?.streaming && !a.live?.tool && !a.omp?.turnStartedAt;

// ── scenarios ──────────────────────────────────────────────────────────────────────────────────
/** `model` null: omp's default (the launch names none). */
async function startAgent(name: string, model: string | null = MAIN): Promise<string> {
	note("setup", `agent.start ${name} on ${model ?? "omp's default"}`);
	const spec = { kind: "omp", name, plan: false, ...(model ? { model } : {}) };
	return liveAgent(name, await call("agent.start", { target: { kind: "cwd", cwd: WORK, label: name }, spec }, 180_000));
}

/** Waits until the agent a start or a resume (`started`) made is live and idle, and opens its session. */
async function liveAgent(name: string, started: Json): Promise<string> {
	const id: string = await until("herdr to report the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	await until(`${name}'s link to go live and idle`, 180_000, () => idle(agentOf(id)) && agentOf(id)?.omp?.sessionFile);
	const snap = await call("session.open", { agentId: id, limit: 300 }, 60_000);
	mirrors.set(id, [...(snap.items ?? [])]);
	note("setup", `${name} is live: agent ${id}, pid ${agentOf(id)?.omp?.pid}, omp ${agentOf(id)?.omp?.version}, session ${agentOf(id)?.omp?.sessionId}`);
	return id;
}

/** Sends one message and waits until its turn is over (the agent idle again, the reply in). */
async function turn(id: string, text: string, done: (rows: Json[]) => boolean): Promise<number> {
	const at = Date.now();
	await call("agent.prompt", { agentId: id, text, images: [], delivery: "auto" }, 200_000);
	await until(`the turn of "${text}" to end`, 120_000, () => done(mirrors.get(id) ?? []) && idle(agentOf(id)));
	await sleep(1500);
	return at;
}

const PLAIN = "FRESH-LAB plain: hello after the restart";

async function staleBridge(): Promise<string> {
	const id = await startAgent("fresh");
	// omp writes its session file with the first reply: an agent that never had a turn has nothing to resume.
	await turn(id, "FRESH-LAB plain: first turn", rows => rows.some(r => r.kind === "assistant" && String(r.text ?? "").includes("first turn")));
	await until("the session file", 10_000, () => existsSync(agentOf(id)?.omp?.sessionFile ?? "/nonexistent"));
	const a0 = agentOf(id)!;
	const [pid0, sid, file, pane] = [a0.omp.pid as number, a0.omp.sessionId as string, a0.omp.sessionFile as string, a0.paneId as string];
	const old = bridgeVersion(`${HOSTD_HOME}/ext/teleflock-bridge.ts`);
	await sleep(5000);
	check(!agentOf(id)?.omp?.fresh, `on the bridge it started with (${old}) the card carries no omp.fresh`, agentOf(id)?.omp?.fresh);
	check(agentOf(id)?.omp?.version === host.info?.omp?.version, `the agent runs the host's omp (${host.info?.omp?.version})`, agentOf(id)?.omp?.version);

	// The app deploys a newer bridge (here: copied over the deployed file, as a deploy does).
	const tmp = `${HOSTD_HOME}/ext/.teleflock-bridge.ts.lab`;
	copyFileSync(NEW_BRIDGE, tmp);
	renameSync(tmp, `${HOSTD_HOME}/ext/teleflock-bridge.ts`);
	const neu = bridgeVersion(`${HOSTD_HOME}/ext/teleflock-bridge.ts`);
	note("deploy", `bridge ${old} → ${neu} deployed into ${HOSTD_HOME}/ext`);
	const fresh = await until("the card to say that sending restarts it", 30_000, () => agentOf(id)?.omp?.fresh);
	check(fresh.bridgeFrom === old && fresh.bridgeTo === neu && !fresh.ompTo && !fresh.restartingSince, `omp.fresh says bridge ${old} → ${neu}, nothing restarting yet`, fresh);

	const reqsBefore = mockRequests().length;
	const usersBefore = (mirrors.get(id) ?? []).filter(r => r.kind === "user").length;
	watching = id;
	seen.length = 0;
	const at = Date.now();
	await call("agent.prompt", { agentId: id, text: PLAIN, images: [], delivery: "auto" }, 200_000);
	note("PROMPT", `agent.prompt returned after ${((Date.now() - at) / 1000).toFixed(1)} s`);
	await until("the reply to the message", 120_000, () => (mirrors.get(id) ?? []).some(r => r.kind === "assistant" && String(r.text ?? "").includes(PLAIN.slice(0, 30))) && idle(agentOf(id)));
	await sleep(4000);
	watching = "";

	const a1 = agentOf(id);
	check(!!a1 && a1.paneId === pane && a1.omp?.sessionFile === file && a1.omp?.sessionId === sid, "the same agent id, pane and omp session after the restart", { pane: a1?.paneId, file: a1?.omp?.sessionFile });
	check(a1?.name === a0.name, `the same herdr agent name (${a0.name})`, a1?.name);
	check(!!a1?.omp?.pid && a1.omp.pid !== pid0, `a new omp process (pid ${pid0} → ${a1?.omp?.pid})`);
	const args = cmdline(a1?.omp?.pid ?? 0);
	check(args.includes(`--resume=${file}`) && args.includes(`${HOSTD_HOME}/omp-overlay.yml`) && args.includes(`${HOSTD_HOME}/ext/teleflock-bridge.ts`) && args.includes(MAIN), "its command line is TeleFlock's launch with --resume of its session and its model", args.join(" "));
	check(!a1?.omp?.fresh, "omp.fresh is gone: it runs what the host has", a1?.omp?.fresh);
	const bridges = bridgesOf(sid);
	check(bridges.at(-1) === neu && bridges.includes(old), `hostd saw the session served by bridge ${old}, then ${neu}`, bridges);
	const restarting = seen.filter(s => s.value?.omp?.fresh?.restartingSince);
	check(restarting.length > 0, "while it restarted, the card said so (omp.fresh.restartingSince)", seen.length);
	check(seen.every(s => s.value && !s.value.parked), "the card never left the board and never became an ended card", seen.filter(s => !s.value || s.value.parked).length);

	const reqs = mockRequests().slice(reqsBefore).filter(r => r.who === "main");
	const theTurn = reqs.filter(r => r.lastUser.startsWith(PLAIN));
	check(theTurn.length === 1 && theTurn[0]!.lab === 2, "the mock saw the message exactly once: one request of its turn, carrying it once (the first turn's message and this one)", reqs.map(r => `#${r.n} ${r.model} lab=${r.lab} asked=${r.lastUser.slice(0, 40)}`));
	const userRows = (mirrors.get(id) ?? []).filter(r => r.kind === "user" && String(r.text ?? "").trim() === PLAIN);
	check(userRows.length === 1, "the transcript holds the message once", userRows.length);
	const snap = await call("session.open", { agentId: id, limit: 300 }, 60_000);
	const fileRows = (snap.items as Json[]).filter(r => r.kind === "user" && String(r.text ?? "").trim() === PLAIN);
	check(fileRows.length === 1 && (snap.items as Json[]).filter(r => r.kind === "user").length === usersBefore + 1, "a fresh session.open (the restarted omp's session) holds it once, one user row more than before", fileRows.length);

	const acts = await activity(id, at);
	for (const e of acts) note("activity", `${e.kind.padEnd(10)} ${e.title}${e.detail ? ` — ${e.detail}` : ""}`);
	check(acts.some(e => e.kind === "started" && e.title === `Restarted with TeleFlock bridge ${neu}`), `Activity: "Restarted with TeleFlock bridge ${neu}"`);
	check(!acts.some(e => e.kind === "stopped" || e.kind === "error"), "no ended or error entry");

	const ledger: Record<string, Json> = json(`${HOSTD_HOME}/ledger.json`).sessions?.[SESSION] ?? {};
	const mine = Object.entries(ledger).filter(([, e]: [string, Json]) => e.record?.sessionId === sid || e.record?.sessionFile === file);
	check(mine.length === 1 && mine[0]![0] === id && !(mine[0]![1]).record?.ended && !(mine[0]![1]).plan && !(mine[0]![1]).end, "ledger: one entry for the session, under the agent id, not ended, no plan", mine.map(([k, e]: [string, Json]) => ({ k, ended: e.record?.ended, plan: e.plan })));
	const tickets = JSON.stringify(json(`${HOSTD_HOME}/autoresume.json`));
	check(!tickets.includes(sid), "autoresume.json: no ticket for the session", tickets.slice(0, 300));
	const parked = json(`${HOSTD_HOME}/state.json`).sessions?.[SESSION]?.parked ?? {};
	check(!Object.values(parked).some((p: Json) => p.sessionId === sid || p.sessionFile === file), "state.json: no parked or ended card for the session");
	const log = hostdLog();
	check(log.includes("restarting an idle agent onto a newer omp before its message") && !log.includes("agent ended; its card stays"), "hostd.log: the restart, no end");
	return id;
}

// The reviewer: what the mock sees when the agent spawns one, after each change made while it idles.
const configFile = () => `${OMP_AGENT}/config.yml`;

function writeConfig(transform: (text: string) => string): void {
	const tmp = `${configFile()}.lab-tmp`;
	writeFileSync(tmp, transform(readFileSync(configFile(), "utf8")));
	renameSync(tmp, configFile());
}

async function review(id: string, tag: string): Promise<string[]> {
	const before = mockRequests().length;
	const text = `FRESH-LAB review ${tag}`;
	await turn(id, text, rows => rows.some(r => r.kind === "assistant" && String(r.text ?? "").includes("got the review back")));
	const reqs = mockRequests().slice(before);
	for (const r of reqs) note("mock", `#${r.n} ${r.who.padEnd(4)} ${r.model} reply=${r.reply} sys=${r.sys.slice(0, 40)}`);
	const subs = reqs.filter(r => r.who === "sub").map(r => r.model);
	note("reviewer", `${tag}: the reviewer's requests named ${subs.join(", ") || "nothing"}`);
	return subs;
}

async function reviewer(id: string): Promise<void> {
	const fresh0 = agentOf(id)?.omp?.fresh;
	check(!fresh0, "omp and the bridge are current: no omp.fresh", fresh0);
	const pid = agentOf(id)?.omp?.pid;
	const base = await review(id, "base");
	check(base.length >= 1, "the reviewer ran (one request at least)", base);
	const role = base[0]?.replace(/^fresh-lab\//, "") ?? "?";
	note("reviewer", `the reviewer resolves to ${role} (config.yml roles: default lab-role-default, slow lab-role-slow, task lab-role-task, smol lab-role-smol)`);

	// 1. task.agentModelOverrides.reviewer in omp's global config, while it idles.
	writeConfig(t => `${t}task:\n  agentModelOverrides:\n    reviewer: fresh-lab/lab-review-b\n`);
	await sleep(3000);
	const overridden = await review(id, "override");
	note("result", `task.agentModelOverrides.reviewer = lab-review-b → reviewer used ${overridden.join(", ")}`);
	check(overridden.length >= 1, "the reviewer ran after the override was set", overridden);

	// 2. The model role it resolved through, changed (the override removed again).
	const roleKey = role.startsWith("lab-role-") ? role.slice("lab-role-".length) : "";
	writeConfig(t => {
		const back = t.replace(/\ntask:\n  agentModelOverrides:\n    reviewer: fresh-lab\/lab-review-b\n$/, "\n");
		return roleKey ? back.replace(new RegExp(`\\n  ${roleKey}: fresh-lab/lab-role-${roleKey}\\n`), `\n  ${roleKey}: fresh-lab/lab-review-c\n`) : back;
	});
	await sleep(3000);
	const rerole = await review(id, "role");
	note("result", `modelRoles.${roleKey || "?"} = lab-review-c → reviewer used ${rerole.join(", ")}`);

	// 3. An agent definition of its own (`agents/reviewer.md`, shadows omp's bundled one) with `model:`.
	mkdirSync(`${OMP_AGENT}/agents`, { recursive: true });
	writeFileSync(
		`${OMP_AGENT}/agents/reviewer.md`,
		"---\nname: reviewer\ndescription: Lab reviewer: reads one file and reports\nmodel: fresh-lab/lab-review-d\n---\nYou review one file for the lab and report in one line.\n",
	);
	await sleep(3000);
	const defined = await review(id, "agent-def");
	note("result", `agents/reviewer.md model: lab-review-d → reviewer used ${defined.join(", ")}`);
	rmSync(`${OMP_AGENT}/agents/reviewer.md`);
	const after = agentOf(id)?.omp?.fresh;
	note("card", `omp.fresh after the changes: ${JSON.stringify(after ?? null)}`);
	check(overridden.includes("fresh-lab/lab-review-b") || overridden.includes("lab-review-b"), "task.agentModelOverrides.reviewer applies to the next reviewer of the running omp", overridden);
	check(rerole.includes("lab-review-c"), `modelRoles.${roleKey} applies to the next reviewer of the running omp`, rerole);
	check(defined.includes("lab-review-d"), "a new agents/reviewer.md with model: applies to the next reviewer of the running omp", defined);
	check(agentOf(id)?.omp?.pid === pid && !after, `all of it in the same omp process (pid ${pid}): omp's live settings reload, no restart needed or offered`, { pid: agentOf(id)?.omp?.pid, fresh: after });
	note(
		"SUMMARY",
		`base ${base[0]} | override→b: ${overridden.join(",")} | role ${roleKey}→c: ${rerole.join(",")} | agent def→d: ${defined.join(",")}`,
	);
}

// The default model: who follows a changed `modelRoles.default`, and who stays on the model picked for it.
async function followDefault(): Promise<void> {
	const setDefault = (model: string): void => {
		writeConfig(t => t.replace(/\n {2}default: \S+\n/, `\n  default: ${model}\n`));
		note("config", `modelRoles.default: ${model}`);
	};
	/** Sends `text` and says which model its turn asked. */
	const say = async (id: string, text: string): Promise<string> => {
		const before = mockRequests().length;
		await turn(id, `FRESH-LAB plain: ${text}`, rows => rows.some(r => r.kind === "assistant" && String(r.text ?? "").includes(text)));
		return mockRequests()
			.slice(before)
			.filter(r => r.who === "main" && r.lastUser.includes(text))
			.map(r => r.model)
			.join(",");
	};
	const omp = (id: string): Json => agentOf(id)?.omp ?? {};
	const launched = (id: string): string => cmdline(omp(id).pid ?? 0).join(" ");
	const PICKED = "fresh-lab/lab-side";

	const follower = await startAgent("follower", null);
	const picked = await startAgent("picked", null);
	const first = [await say(follower, "one, follower"), await say(picked, "one, picked")];
	check(first.every(m => m === "lab-role-default") && !launched(follower).includes("--model"), "launched without a model, both run omp's default (lab-role-default)", first);
	await call("agent.setModel", { agentId: picked, model: PICKED });
	await until("the picked model on the card", 15_000, () => omp(picked).model?.id === "lab-side");

	// 1. The default changes while they idle.
	const pids = [omp(follower).pid, omp(picked).pid];
	setDefault("fresh-lab/lab-review-b");
	const next = await until("the card to name the new default", 30_000, () => omp(follower).newDefault as Json | undefined);
	check(next.from.id === "lab-role-default" && next.to.id === "lab-review-b" && !omp(follower).fresh, "the follower's card: omp.newDefault lab-role-default → lab-review-b, no restart", next);
	check(!omp(picked).newDefault, "the picked agent's card says nothing", omp(picked).newDefault);
	const at = Date.now();
	const second = [await say(follower, "two, follower"), await say(picked, "two, picked")];
	check(second[0] === "lab-review-b", "the message ran on the new default", second[0]);
	check(second[1] === "lab-side", "the picked model stayed", second[1]);
	check(omp(follower).pid === pids[0] && omp(picked).pid === pids[1], "in the omp processes that ran before", pids);
	check(!omp(follower).newDefault, "omp.newDefault is gone", omp(follower).newDefault);
	const acts = await activity(follower, at);
	for (const e of acts) note("activity", `${e.kind.padEnd(12)} ${e.title}${e.detail ? ` — ${e.detail}` : ""}`);
	check(acts.some(e => e.kind === "modelChanged" && e.title === "Moved to omp's new default model"), 'Activity: "Moved to omp\'s new default model"');

	// 2. It changes again, thinking level and all, and a newer bridge makes a restart due.
	setDefault("fresh-lab/lab-review-c:high");
	const bridge = readFileSync(NEW_BRIDGE, "utf8").replace(/const BRIDGE_VERSION = "[^"]+"/, 'const BRIDGE_VERSION = "99.0.0"');
	const tmp = `${HOSTD_HOME}/ext/.teleflock-bridge.ts.lab`;
	writeFileSync(tmp, bridge);
	renameSync(tmp, `${HOSTD_HOME}/ext/teleflock-bridge.ts`);
	const fresh = await until("the card to say that sending restarts it on the new default", 30_000, () => (omp(follower).fresh?.newDefault ? (omp(follower).fresh as Json) : undefined));
	check(fresh.bridgeTo === "99.0.0" && fresh.newDefault.to.id === "lab-review-c" && fresh.newDefault.thinkingTo === "high" && !omp(follower).newDefault, "omp.fresh names the bridge and the new default", fresh);
	check(!!omp(picked).fresh && !omp(picked).fresh.newDefault, "the picked agent restarts too, on its model", omp(picked).fresh);
	const third = [await say(follower, "three, follower"), await say(picked, "three, picked")];
	note("launch", `follower: ${launched(follower)}`);
	note("launch", `picked:   ${launched(picked)}`);
	check(omp(follower).pid !== pids[0] && launched(follower).includes("--model fresh-lab/lab-review-c --thinking high --resume="), "the follower restarted on the new default (--model, --thinking)", launched(follower));
	check(third[0] === "lab-review-c" && omp(follower).thinking === "high", "and its message ran on it", { model: third[0], thinking: omp(follower).thinking });
	check(omp(picked).pid !== pids[1] && launched(picked).includes(`--model ${PICKED}`) && third[1] === "lab-side", "the picked agent restarted on its own model", launched(picked));

	// 3. Marked done, their panes close; the default changes while they are parked, then both are resumed.
	for (const id of [follower, picked]) await call("agent.archive", { agentId: id, archived: true, close: true });
	await until("both to be parked", 90_000, () => agentOf(follower)?.parked && agentOf(picked)?.parked);
	setDefault("fresh-lab/lab-review-d");
	const back = [await liveAgent("follower", await call("agent.resume", { agentId: follower }, 180_000)), await liveAgent("picked", await call("agent.resume", { agentId: picked }, 180_000))] as const;
	note("launch", `follower: ${launched(back[0])}`);
	note("launch", `picked:   ${launched(back[1])}`);
	const fourth = [await say(back[0], "four, follower"), await say(back[1], "four, picked")];
	check(launched(back[0]).includes("--model fresh-lab/lab-review-d") && fourth[0] === "lab-review-d", "resumed, the follower runs the default of now", { model: fourth[0], launch: launched(back[0]) });
	check(launched(back[1]).includes(`--model ${PICKED}`) && fourth[1] === "lab-side", "resumed, the picked agent runs its own model", { model: fourth[1], launch: launched(back[1]) });

	// 4. And it follows on from there.
	setDefault("fresh-lab/lab-role-default");
	await until("the resumed follower's card to name the new default", 30_000, () => omp(back[0]).newDefault);
	check((await say(back[0], "five, follower")) === "lab-role-default", "the resumed follower still follows");

	// 5. Its omp dies after one more change: TeleFlock brings it back on the default of then.
	setDefault("fresh-lab/lab-review-b");
	await until("the follower's card to name the new default", 30_000, () => omp(back[0]).newDefault);
	const dead: number = omp(back[0]).pid;
	process.kill(dead, "SIGKILL");
	note("kill", `SIGKILL to the follower's omp (pid ${dead})`);
	const again: Json = await until("the follower to be brought back", 120_000, () => (host.agents ?? []).find((a: Json) => a.name === "follower" && idle(a) && a.omp.pid !== dead));
	note("launch", `follower: ${launched(again.id)}`);
	check(launched(again.id).includes("--model fresh-lab/lab-review-b") && again.omp.model?.id === "lab-review-b", "brought back after its omp was killed, it runs the default of then", launched(again.id));
}

// ── run ────────────────────────────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
	note("setup", `fresh-omp lab: hostd ${HOSTD}, session ${SESSION}, relay ${RELAY_PORT}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "fresh-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	await until("the host's snapshot", 30_000, () => host.info);
	const pinger = setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	check(host.info?.tools?.restartIdle === true, "HostInfo.tools.restartIdle: on by default", host.info?.tools?.restartIdle);
	let id = "";
	if (!ONLY || ONLY.includes("stale-bridge")) id = await staleBridge();
	if (!ONLY || ONLY.includes("reviewer")) {
		if (!id) {
			copyFileSync(NEW_BRIDGE, `${HOSTD_HOME}/ext/teleflock-bridge.ts`);
			id = await startAgent("fresh");
			await turn(id, "FRESH-LAB plain: first turn", rows => rows.some(r => r.kind === "assistant" && String(r.text ?? "").includes("first turn")));
		}
		await reviewer(id);
	}
	if (!ONLY || ONLY.includes("default")) await followDefault();
	clearInterval(pinger);
	note("RESULT", `${checks - failures.length}/${checks} checks held${failures.length ? `; failed: ${failures.join(" | ")}` : ""}`);
	send({ t: "bye" });
	return failures.length ? 2 : 0;
}

main()
	.then(code => {
		attach.kill();
		process.exit(code);
	})
	.catch(e => {
		note("ERROR", String(e?.stack ?? e));
		attach.kill();
		process.exit(1);
	});
