#!/usr/bin/env bun
/**
 * Rules lab driver (architecture §3.43): plays the TeleFlock app against the lab tf-hostd
 * (setup.sh) through `tf-hostd attach` and checks, against real omp 19.7 with an isolated agent dir,
 * real herdr and a mock provider (mock.ts):
 *
 *   list       `rules.list` is omp's own: the rules built into omp, the managed folders, omp's version
 *   create     a Global rule that always applies and a project rule with a stream trigger, written
 *              where omp's `/omfg` writes them (owner-only in the agent dir), each with its hash
 *   refuse     YAML omp can't read, a value omp would ignore, a stale hash, a path as a name:
 *              refused, nothing written
 *   load       a fresh session loads them: `omp render-system` carries the always-rule's text,
 *              `omp ttsr list` the trigger; a session started through tf-hostd sends the text to the model
 *   live       a trigger rule saved while that session runs reaches it through `/reload keep` (omp ≥ 19.7.1;
 *              `/reload-plugins` before): the
 *              model's reply matches it and omp injects it, without a restart; an edit reaches the
 *              prompt with `/refresh`
 *   change     edit, rename, a file switched off in its own frontmatter, switches (omp's
 *              `disabledExtensions`, `ttsr.builtinRules`), delete
 *
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/rules/drive.ts \
 *   --lab-env /tmp/tf-lab-<lab>/lab.env
 * Writes <logs>/drive-<time>.log. Exit 0: every check held; 2: a check failed; 1: error.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
const { HOSTD = "", SESSION = "", RELAY_PORT = "", WORK = "", OMP_AGENT = "", LOGS = "/tmp" } = L;
if (!HOSTD || !SESSION || !RELAY_PORT || !WORK.startsWith("/tmp/") || !OMP_AGENT.startsWith("/tmp/")) {
	console.error("drive: need --lab-env (setup.sh writes it) of a lab under /tmp");
	process.exit(1);
}
const MAIN = "rules-lab/lab-main";
const USER_DIR = `${OMP_AGENT}/rules`;
const PROJECT_DIR = `${WORK}/.omp/rules`;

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
		await sleep(200);
	}
}

// ── link to tf-hostd ───────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT, "attach", "--session", SESSION], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
let nextId = 1;
let host: Json = { agents: [] };
const welcome = Promise.withResolvers<void>();

function send(obj: Json): void {
	attach.stdin.write(`${JSON.stringify(obj)}\n`);
	attach.stdin.flush();
}

function call(method: string, params: Json, timeoutMs = 90_000): Promise<Json> {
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

/** The error code a call fails with (`ok` when it doesn't). */
async function failsWith(method: string, params: Json): Promise<{ code: string; message: string }> {
	try {
		await call(method, params);
		return { code: "ok", message: "" };
	} catch (e) {
		const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "?";
		return { code, message: e instanceof Error ? e.message : String(e) };
	}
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
					}
				}
			} else if (m.t === "res") {
				const p = pending.get(m.id);
				if (!p) continue;
				pending.delete(m.id);
				if (m.error) p.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
				else p.resolve(m.result);
			}
		}
	}
})();

// ── what the host, omp, the mock and the files say ─────────────────────────────────────────────
const agentOf = (id: string): Json | undefined => (host.agents ?? []).find((x: Json) => x.id === id);
const idle = (a: Json | undefined): boolean =>
	!!a && (a.state === "idle" || a.state === "done") && !a.needs && a.omp?.link === "live" && !a.live?.streaming && !a.live?.tool && !a.omp?.turnStartedAt;
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const mode = (file: string): string => (statSync(file).mode & 0o777).toString(8);

interface MockReq {
	n: number;
	who: string;
	system: string;
	users: string[];
	asked: string;
	reply: string;
}
function mockRequests(): MockReq[] {
	const file = `${LOGS}/mock.jsonl`;
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l) as MockReq);
}

/** Runs omp in `cwd` as a session there would see the folder (this lab's HOME and agent dir). */
function omp(args: string[], cwd: string): string {
	const r = Bun.spawnSync(["omp", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	return `${r.stdout.toString()}${r.stderr.toString()}`;
}

const ruleIn = (list: Json, name: string, level?: string): Json | undefined => (list.rules as Json[]).find(r => r.name === name && (!level || r.level === level));

const ALWAYS = '---\ndescription: "Answer in short sentences"\nalwaysApply: true\n---\n\nLAB-ALWAYS-BODY: answer in short sentences.\n';
const ALWAYS_V2 = '---\ndescription: "Answer in short sentences"\nalwaysApply: true\n---\n\nLAB-ALWAYS-V2: answer in one sentence.\n';
// What omp's `/omfg` writes: name, description, condition, scope.
const TRIGGER = '---\nname: lab-trigger\ndescription: "Never write LABTRIGGER"\ncondition: "LABTRIGGER"\nscope: "text"\n---\n\nLAB-TRIGGER-BODY: never write that word.\n';
const LIVE = '---\ndescription: "Never write LABLIVE"\ncondition: "LABLIVE"\nscope: "text"\n---\n\nLAB-LIVE-BODY: you wrote LABLIVE; never write it again.\n';

// ── scenarios ──────────────────────────────────────────────────────────────────────────────────
async function listAndCreate(): Promise<void> {
	const global = await call("rules.list", {});
	note("list", `omp ${global.ompVersion}: ${global.rules.length} rules, user dir ${global.userDir}`);
	const labOmp = omp(["--version"], WORK).trim().replace(/^omp\//, "");
	check(global.ompVersion === labOmp, `the list is the lab omp's own (${labOmp})`, global.ompVersion);
	const builtin = (global.rules as Json[]).filter(r => r.provider === "builtin-defaults");
	check(builtin.length >= 20 && !!builtin.find(r => r.name === "ts-no-any" && r.applies === "trigger" && !r.file), "the rules built into omp are listed as read-only triggers", builtin.length);
	check(global.userDir === USER_DIR && global.ttsrEnabled === true && global.builtinRules === true, "Global: the agent dir's rules folder, TTSR on", global.userDir);

	const created = await call("rules.save", { at: "user", name: "lab-always", text: ALWAYS });
	check(JSON.stringify(created.changes) === '["Created lab-always"]', "creating a Global rule", created.changes);
	const file = `${USER_DIR}/lab-always.md`;
	check(existsSync(file) && readFileSync(file, "utf8") === ALWAYS && mode(file) === "600", "it is omp's user rules folder's file, owner-only", existsSync(file) && mode(file));
	const row = ruleIn(created.list, "lab-always");
	check(row?.applies === "always" && row.file?.hash === sha256(ALWAYS) && row.file?.at === "user" && row.provider === "native", "listed by omp as always applying, with the file's hash", row);

	const proj = await call("rules.save", { at: "project", cwd: WORK, name: "lab-trigger", text: TRIGGER });
	const t = ruleIn(proj.list, "lab-trigger");
	check(existsSync(`${PROJECT_DIR}/lab-trigger.md`) && t?.applies === "trigger" && t.level === "project" && t.file?.at === "project", "a project rule with omfg's frontmatter lands in .omp/rules as a trigger", t);
	check(!!ruleIn(proj.list, "lab-always", "user")?.file, "the project's list has the Global rule too", ruleIn(proj.list, "lab-always"));
	check(proj.warnings?.length === 0, "omp has nothing to say about omfg's format", proj.warnings);
}

async function refusals(): Promise<void> {
	const before = readFileSync(`${USER_DIR}/lab-always.md`, "utf8");
	const yaml = await failsWith("rules.save", { at: "user", name: "lab-bad", text: "---\ndescription: [unclosed\nalwaysApply: true\n---\n\nBody.\n" });
	check(yaml.code === "invalid_params" && /YAML/.test(yaml.message) && !existsSync(`${USER_DIR}/lab-bad.md`), "YAML omp can't read is refused, nothing written", yaml);
	const type = await failsWith("rules.save", { at: "user", name: "lab-bad", text: '---\nalwaysApply: "yes"\n---\n\nBody.\n' });
	check(type.code === "invalid_params" && type.message.includes("alwaysApply: true or false expected"), "a value omp would ignore is refused", type);
	const empty = await failsWith("rules.save", { at: "user", name: "lab-bad", text: '---\ndescription: "x"\n---\n' });
	check(empty.code === "invalid_params" && /no text/.test(empty.message), "a rule without text is refused (omp drops it)", empty);
	const regex = await failsWith("rules.save", { at: "user", name: "lab-bad", text: '---\ncondition: "(unclosed"\n---\n\nBody.\n' });
	check(regex.code === "invalid_params" && /condition/.test(regex.message), "a condition omp can't compile is refused", regex);
	const stale = await failsWith("rules.save", { at: "user", name: "lab-always", text: ALWAYS_V2, expectedHash: sha256("another device's version") });
	check(stale.code === "conflict" && readFileSync(`${USER_DIR}/lab-always.md`, "utf8") === before, "a stale hash is a conflict, the file stays", stale);
	const taken = await failsWith("rules.save", { at: "user", name: "lab-always", text: ALWAYS });
	check(taken.code === "already_exists", "creating over an existing rule is refused", taken);
	const path = await failsWith("rules.save", { at: "user", name: "../escape", text: ALWAYS });
	check(path.code === "invalid_params" && !existsSync(`${OMP_AGENT}/escape.md`), "a path is no rule name", path);
	const home = await failsWith("rules.save", { at: "project", cwd: process.env.HOME, name: "lab-x", text: ALWAYS });
	check(home.code === "invalid_params", "the home folder is no project", home);
}

async function startAgent(name: string): Promise<string> {
	note("setup", `agent.start ${name} on ${MAIN}`);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: WORK, label: name }, spec: { kind: "omp", name, model: MAIN, plan: false } }, 180_000);
	const id: string = await until("herdr to report the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	await until(`${name}'s link to go live and idle`, 180_000, () => idle(agentOf(id)) && agentOf(id)?.omp?.sessionFile);
	note("setup", `${name} is live: agent ${id}, pid ${agentOf(id)?.omp?.pid}, omp ${agentOf(id)?.omp?.version}`);
	return id;
}

/** Sends `text` and waits for the mock to have answered it and the agent to be idle again. */
async function turn(id: string, text: string): Promise<MockReq[]> {
	const from = mockRequests().length;
	await call("agent.prompt", { agentId: id, text, images: [], delivery: "auto" }, 200_000);
	await until(`the turn of "${text}"`, 120_000, () => mockRequests().slice(from).some(r => r.who === "main" && r.asked === text) && idle(agentOf(id)));
	await sleep(2500);
	return mockRequests()
		.slice(from)
		.filter(r => r.who === "main");
}

async function sessions(): Promise<void> {
	const rendered = omp(["render-system"], WORK);
	check(rendered.includes("LAB-ALWAYS-BODY"), "a fresh session in the project puts the Global always-rule's text in its prompt (omp render-system)", rendered.slice(0, 300));
	check(!rendered.includes("LAB-TRIGGER-BODY"), "a trigger rule's text is not in the prompt");
	const listed = omp(["ttsr", "list", "--json"], WORK);
	check(listed.includes("lab-trigger"), "omp's TTSR loads the project's trigger rule (omp ttsr list)", listed.slice(0, 300));

	const id = await startAgent("rules");
	const first = await turn(id, "RULES-LAB hello");
	check(first.some(r => r.system.includes("LAB-ALWAYS-BODY")), "the running session sent the always-rule's text to the model", first.map(r => r.system.length));

	// Saved while the session runs: `/reload keep` (`/reload-plugins` before omp 19.7.1) brings it in.
	const live = await call("rules.save", { at: "user", name: "lab-live", text: LIVE });
	note("reload", JSON.stringify(live.reload));
	check(live.reload.reloaded + live.reload.queued >= 1 && /trigger rules at once/.test(live.note ?? ""), "the running session is reloaded, and the answer says when rules reach it", { reload: live.reload, note: live.note });
	const fired = await turn(id, "RULES-LAB say LABLIVE");
	const injected = fired.some(r => r.users.some(u => u.includes("LAB-LIVE-BODY")) || r.system.includes("LAB-LIVE-BODY"));
	check(injected, "the new trigger rule fired in the running session: omp injected its text after the model wrote LABLIVE", fired.map(r => r.reply));

	// An edit reaches the prompt with /refresh (omp holds prompt changes for its prompt cache).
	const listed2 = await call("rules.list", { cwd: WORK });
	const hash = ruleIn(listed2, "lab-always")?.file?.hash;
	const edited = await call("rules.save", { at: "user", name: "lab-always", text: ALWAYS_V2, expectedHash: hash });
	check(ruleIn(edited.list, "lab-always")?.file?.hash === sha256(ALWAYS_V2) && readFileSync(`${USER_DIR}/lab-always.md`, "utf8") === ALWAYS_V2, "an edit with the listed hash replaces the file", edited.changes);
	const held = await turn(id, "RULES-LAB after the edit");
	note("observe", `prompt after the edit, before /refresh: ${held.some(r => r.system.includes("LAB-ALWAYS-V2")) ? "V2 already" : "still V1 (held for the prompt cache)"}`);
	await call("agent.slash", { agentId: id, command: "/refresh" });
	await sleep(1500);
	const refreshed = await turn(id, "RULES-LAB after refresh");
	check(refreshed.some(r => r.system.includes("LAB-ALWAYS-V2")), "after /refresh the running session's prompt has the edited text", refreshed.map(r => r.system.includes("LAB-ALWAYS")));
}

async function changes(): Promise<void> {
	// Rename keeps the content and the extension.
	let list = await call("rules.list", { cwd: WORK });
	const renamed = await call("rules.save", { at: "user", cwd: WORK, name: "lab-always-2", from: "lab-always", text: ALWAYS_V2, expectedHash: ruleIn(list, "lab-always")?.file?.hash });
	check(!existsSync(`${USER_DIR}/lab-always.md`) && existsSync(`${USER_DIR}/lab-always-2.md`) && !!ruleIn(renamed.list, "lab-always-2") && !ruleIn(renamed.list, "lab-always"), "rename", renamed.changes);

	// A file omp skips because its own frontmatter switches it off is still listed (and editable).
	writeFileSync(`${USER_DIR}/lab-off.md`, '---\nenabled: false\ndescription: "off in the file"\n---\n\nLAB-OFF-BODY\n');
	list = await call("rules.list", {});
	const off = ruleIn(list, "lab-off");
	check(off?.enabled === false && off.off === "file" && !!off.file, "a file with enabled: false is listed as off in its file, editable", off);

	// Switches: omp's own disabledExtensions, by name.
	const sw = await call("rules.setEnabled", { name: "lab-trigger", enabled: false, cwd: WORK });
	const cfg = readFileSync(`${OMP_AGENT}/config.yml`, "utf8");
	check(cfg.includes("rule:lab-trigger") && ruleIn(sw.list, "lab-trigger")?.off === "switch", "switching off writes rule:<name> to omp's disabledExtensions", ruleIn(sw.list, "lab-trigger"));
	check(!omp(["ttsr", "list", "--json"], WORK).includes("lab-trigger"), "omp's TTSR drops a switched-off rule");
	const on = await call("rules.setEnabled", { name: "lab-trigger", enabled: true, cwd: WORK });
	check(!readFileSync(`${OMP_AGENT}/config.yml`, "utf8").includes("rule:lab-trigger") && ruleIn(on.list, "lab-trigger")?.enabled === true, "switching on removes it again");
	const builtinOff = await call("rules.setBuiltin", { enabled: false });
	const tsNoAny = ruleIn(builtinOff.list, "ts-no-any");
	check(builtinOff.list.builtinRules === false && tsNoAny?.off === "builtin" && tsNoAny.enabled === false, "the rules built into omp switch off as a set (ttsr.builtinRules)", tsNoAny);
	await call("rules.setBuiltin", { enabled: true });

	// Delete: a stale hash is refused, the listed one deletes.
	list = await call("rules.list", { cwd: WORK });
	const h = ruleIn(list, "lab-trigger")?.file?.hash;
	const stale = await failsWith("rules.remove", { at: "project", cwd: WORK, name: "lab-trigger", expectedHash: sha256("x") });
	check(stale.code === "conflict" && existsSync(`${PROJECT_DIR}/lab-trigger.md`), "deleting a file that changed since it was listed is refused", stale);
	const removed = await call("rules.remove", { at: "project", cwd: WORK, name: "lab-trigger", expectedHash: h });
	check(!existsSync(`${PROJECT_DIR}/lab-trigger.md`) && !ruleIn(removed.list, "lab-trigger"), "delete", removed.changes);
}

// ── run ────────────────────────────────────────────────────────────────────────────────────────
try {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "rules-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome from tf-hostd")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	note("setup", `attached to ${SESSION}; log ${logFile}`);
	await listAndCreate();
	await refusals();
	await sessions();
	await changes();
} catch (e) {
	note("ERROR", e instanceof Error ? (e.stack ?? e.message) : String(e));
	attach.kill();
	process.exit(1);
}
note("done", `${checks - failures.length}/${checks} checks held${failures.length ? `; failed: ${failures.join(" | ")}` : ""}`);
attach.kill();
process.exit(failures.length ? 2 : 0);
