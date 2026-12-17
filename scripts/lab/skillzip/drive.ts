#!/usr/bin/env bun
/**
 * Skill-archive lab driver (architecture §3.26 "Skills from an archive"): plays the TeleFlock app
 * against the lab tf-hostd (setup.sh) through `tf-hostd attach`, with real omp 19.7 in an isolated
 * agent dir and a running omp session on the mock provider (mock.ts), and checks:
 *
 *   user      a Claude-layout `.skill` (references, an executable script, an empty folder) is
 *             uploaded (`upload.*`), read (`skills.inspectArchive`), refused without the scripts'
 *             consent, installed for every project: a plain folder in the agent dir's skills/ with
 *             the archive's executable bit and the marker, omp's registry files untouched; the
 *             list marks it uploaded; `omp skill list` shows it; the running session's next prompt
 *             lists it and reads its reference file through `skill://` (after `/reload keep`, `/reload-plugins` before omp 19.7.1).
 *   project   a zip with two skill folders and a loose README: one installed into the project's
 *             .omp/skills; `omp skill list <project>` and the running session (started there) see it.
 *   replace   a second version of the first skill: refused without `replace`, then swapped in; the
 *             old files are gone, omp and the session see the new description and reference.
 *   remove    `skills.removeUploaded` deletes its folder (omp and the session drop it); a hand-made
 *             skill is refused.
 *   unsafe    a zip-slip archive is refused and writes nothing.
 *
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/skillzip/drive.ts \
 *   --lab-env /tmp/tf-lab-<lab>/lab.env
 * Writes <logs>/drive-<time>.log. Exit 0: every check held; 2: a check failed; 1: error.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
const { HOSTD = "", HOSTD_BUILD = "", SESSION = "", RELAY_PORT = "", WORK = "", HOSTD_HOME = "", OMP_AGENT = "", LOGS = "/tmp", MKZIP = "", ROOT = "" } = L;
if (!HOSTD || !SESSION || !RELAY_PORT || !WORK || !ROOT.startsWith("/tmp/") || !OMP_AGENT.startsWith("/tmp/") || process.env.PI_CODING_AGENT_DIR !== OMP_AGENT) {
	console.error("drive: run inside the lab (scripts/lab/run <lab> -- bun drive.ts --lab-env …) of a lab under /tmp");
	process.exit(1);
}
const MAIN = "skill-lab/lab-main";
const USER_SKILLS = `${OMP_AGENT}/skills`;
const PROJECT_SKILLS = `${WORK}/.omp/skills`;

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

/** The error a call ends with (its `code` and message), or null when it succeeded. */
async function refused(method: string, params: Json, timeoutMs = 60_000): Promise<{ code: string; message: string } | null> {
	try {
		await call(method, params, timeoutMs);
		return null;
	} catch (e) {
		const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "?";
		return { code, message: e instanceof Error ? e.message : String(e) };
	}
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

// ── fixtures, uploads, omp, the mock ─────────────────────────────────────────────────────────────
const fixtures = `${ROOT}/fixtures`;
mkdirSync(fixtures, { recursive: true });

interface ZipEntry {
	name: string;
	text?: string;
	mode?: number;
	dir?: boolean;
}

/** A zip written by Python's zipfile (deflated, unix modes), as archivers and Claude's skill-creator write them. */
function zip(file: string, entries: ZipEntry[]): string {
	const out = `${fixtures}/${file}`;
	const r = Bun.spawnSync(["python3", MKZIP], { stdin: new TextEncoder().encode(JSON.stringify({ out, entries })) });
	if (r.exitCode !== 0) throw new Error(`mkzip ${file}: ${r.stderr.toString()}`);
	return out;
}

const skillMd = (name: string, description: string, body = "Use the references.") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

/** `upload.*` of a file, as the app's `uploadVia` does: begin, base64 chunks in order, finish. */
async function upload(file: string): Promise<string> {
	const bytes = readFileSync(file);
	const begun = await call("upload.begin", { name: file.split("/").pop(), size: bytes.length });
	for (let at = 0; at < bytes.length; at += begun.maxChunk) {
		await call("upload.chunk", { uploadId: begun.uploadId, offset: at, data: bytes.subarray(at, at + begun.maxChunk).toString("base64") });
	}
	const done = await call("upload.finish", { uploadId: begun.uploadId });
	note("upload", `${file.split("/").pop()} (${bytes.length} B) → ${done.path}`);
	return begun.uploadId;
}

/** `omp skill list <dir> --json` in the lab: the skills a session there resolves. */
function ompSkills(dir: string): Json[] {
	const r = Bun.spawnSync(["omp", "skill", "list", dir, "--json"], { cwd: dir });
	if (r.exitCode !== 0) throw new Error(`omp skill list: ${r.stderr.toString()}`);
	return (JSON.parse(r.stdout.toString()) as Json).skills as Json[];
}

interface MockLine {
	n: number;
	who: string;
	prompt: string;
	skills: { name: string; description: string }[];
	toolResult?: string;
	reply: string;
}

const mockLines = (): MockLine[] =>
	existsSync(`${LOGS}/mock.log`)
		? readFileSync(`${LOGS}/mock.log`, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(l => JSON.parse(l) as MockLine)
		: [];

const files = (dir: string): string[] => {
	const out: string[] = [];
	const walk = (d: string, rel: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) {
				out.push(`${r}/`);
				walk(`${d}/${e.name}`, r);
			} else out.push(r);
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return out.sort();
};

// ── the running session ────────────────────────────────────────────────────────────────────────
const agentOf = (id: string): Json | undefined => (host.agents ?? []).find((x: Json) => x.id === id);
const idle = (a: Json | undefined): boolean => !!a && (a.state === "idle" || a.state === "done") && !a.needs && a.omp?.link === "live" && !a.live?.streaming && !a.live?.tool && !a.omp?.turnStartedAt;

async function startAgent(name: string): Promise<string> {
	note("setup", `agent.start ${name} on ${MAIN} in ${WORK}`);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: WORK, label: name }, spec: { kind: "omp", name, model: MAIN, plan: false } }, 180_000);
	const id: string = await until("herdr to report the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	await until(`${name}'s link to go live and idle`, 180_000, () => idle(agentOf(id)));
	const snap = await call("session.open", { agentId: id, limit: 300 }, 60_000);
	mirrors.set(id, [...(snap.items ?? [])]);
	note("setup", `${name} is live: agent ${id}, omp ${agentOf(id)?.omp?.version}`);
	return id;
}

/** One prompt, its turn waited out; the mock's lines of that turn. */
async function turn(id: string, text: string, reply: string): Promise<MockLine[]> {
	const before = mockLines().length;
	await call("agent.prompt", { agentId: id, text, images: [], delivery: "auto" }, 200_000);
	await until(`the reply to "${text}"`, 120_000, () => (mirrors.get(id) ?? []).some(r => r.kind === "assistant" && String(r.text ?? "").includes(reply)) && idle(agentOf(id)));
	await sleep(800);
	return mockLines().slice(before).filter(l => l.who === "main");
}

const listed = (lines: MockLine[], name: string) => lines.at(-1)?.skills.find(s => s.name === name);

// ── scenarios ──────────────────────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
	note("setup", `skill-archive lab: hostd ${HOSTD} (copy of ${HOSTD_BUILD}), session ${SESSION}, omp agent dir ${OMP_AGENT}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "skillzip-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	await until("the host's snapshot", 30_000, () => host.info);
	const pinger = setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	note("setup", `omp ${host.info?.omp?.version} · tf-hostd ${host.info?.hostdVersion}`);

	const plain = await call("skills.list", { cwd: WORK }, 60_000);
	check(plain.archives === true, "skills.list says the host takes archives (archives: true)", plain.archives);
	const id = await startAgent("skills");
	await turn(id, "SKILLZIP hello", "ok: SKILLZIP hello");

	// ── user scope: a Claude-layout .skill ──
	const v1 = zip("pdf-forms.skill", [
		{ name: "pdf-forms/", dir: true },
		{ name: "pdf-forms/SKILL.md", text: skillMd("lab-pdf-forms", "Lab: fill in PDF forms (v1)"), mode: 0o644 },
		{ name: "pdf-forms/references/forms.md", text: "FORMS-REF-V1: the form fields and their meaning.\n", mode: 0o644 },
		{ name: "pdf-forms/scripts/fill_form.py", text: "#!/usr/bin/env python3\nprint('filled')\n", mode: 0o755 },
		{ name: "pdf-forms/assets/", dir: true },
	]);
	const up1 = await upload(v1);
	const seen = await call("skills.inspectArchive", { uploadId: up1, cwd: WORK });
	const s1 = seen.skills?.[0];
	note("inspect", JSON.stringify(seen));
	check(seen.skills?.length === 1 && s1?.name === "lab-pdf-forms" && s1?.root === "pdf-forms" && s1?.files === 3 && !s1?.problem, "inspect: one skill, its name from SKILL.md, 3 files, no problem", s1);
	check(s1?.scripts?.length === 1 && s1.scripts[0].path === "scripts/fill_form.py" && s1.scripts[0].executable === true, "inspect: the executable script is listed for consent", s1?.scripts);
	check((s1?.conflicts ?? []).length === 0, "inspect: no folder of that name yet", s1?.conflicts);
	const unconsented = await refused("skills.installArchive", { uploadId: up1, scope: "user", cwd: WORK }, 300_000);
	check(unconsented?.code === "scripts_need_consent" && unconsented.message.includes("lab-pdf-forms ships scripts:\n  scripts/fill_form.py (executable)"), "install without consent: scripts_need_consent with omp's listing", unconsented);
	check(!existsSync(`${USER_SKILLS}/lab-pdf-forms`), "nothing was written before the consent");
	const installed = await call("skills.installArchive", { uploadId: up1, scope: "user", cwd: WORK, allowScripts: true }, 300_000);
	note("install", `changes ${JSON.stringify(installed.changes)} reload ${JSON.stringify(installed.reload)} note ${installed.note ?? "-"}`);
	check(JSON.stringify(installed.changes) === JSON.stringify(["+ lab-pdf-forms (3 files)"]), "install: omp-style change line", installed.changes);
	check(installed.reload?.reloaded >= 1 && !installed.note, "install: the plugins reload reached the running session; omp lists the skill (no note)", { reload: installed.reload, note: installed.note });
	const dir = `${USER_SKILLS}/lab-pdf-forms`;
	const tree = files(dir);
	note("disk", `${dir}: ${tree.join(" ")}`);
	check(JSON.stringify(tree) === JSON.stringify([".teleflock-upload.json", "SKILL.md", "assets/", "references/", "references/forms.md", "scripts/", "scripts/fill_form.py"]), "disk: a plain skill folder in the agent dir's skills/, with the marker", tree);
	check((statSync(`${dir}/scripts/fill_form.py`).mode & 0o111) !== 0 && (statSync(`${dir}/references/forms.md`).mode & 0o111) === 0, "disk: executable only where the archive said so");
	check(!readdirSync(USER_SKILLS).some(n => n.startsWith(".tf-skill-")), "disk: no staging folder left");
	check(!existsSync(`${OMP_AGENT}/skills.json`) && !existsSync(`${OMP_AGENT}/skills.lock.json`), "omp's registry files untouched (no skills.json / skills.lock.json)");
	const row = installed.list.skills.find((s: Json) => s.name === "lab-pdf-forms");
	check(row?.provider === "native" && row?.level === "user" && row?.uploaded?.archive === "pdf-forms.skill", "list: an omp-folder skill marked uploaded from pdf-forms.skill", row);
	const omp1 = ompSkills(WORK).find(s => s.name === "lab-pdf-forms");
	check(omp1?.filePath === `${dir}/SKILL.md` && omp1?.description === "Lab: fill in PDF forms (v1)", "omp skill list shows it with its description", omp1);
	const read1 = await turn(id, "SKILLZIP read skill://lab-pdf-forms/references/forms.md", "read: FORMS-REF-V1");
	check(listed(read1, "lab-pdf-forms")?.description === "Lab: fill in PDF forms (v1)", "the running session's system prompt lists it after the reload", read1.at(-1)?.skills);
	check(read1.some(l => l.toolResult?.includes("FORMS-REF-V1")), "the running session reads its reference file through skill://", read1.map(l => l.toolResult));

	// ── project scope: two skill folders and a loose README ──
	const team = zip("team.zip", [
		{ name: "README.md", text: "# Team skills\n" },
		{ name: "lab-review/SKILL.md", text: skillMd("lab-review", "Lab: review checklist for this project"), mode: 0o644 },
		{ name: "lab-review/checklist.md", text: "REVIEW-CHECKLIST\n" },
		{ name: "lab-notes/SKILL.md", text: "---\r\nname: lab-notes\r\ndescription: Lab: meeting notes (CRLF frontmatter)\r\n---\r\nbody\r\n" },
	]);
	const up2 = await upload(team);
	const seen2 = await call("skills.inspectArchive", { uploadId: up2, cwd: WORK });
	check(
		JSON.stringify(seen2.skills.map((s: Json) => [s.root, s.name, s.description])) ===
			JSON.stringify([
				["lab-notes", "lab-notes", "Lab: meeting notes (CRLF frontmatter)"],
				["lab-review", "lab-review", "Lab: review checklist for this project"],
			]) && JSON.stringify(seen2.leftOut) === JSON.stringify(["README.md"]),
		"inspect: two top-level skill folders (CRLF frontmatter read), the README left out",
		seen2,
	);
	const proj = await call("skills.installArchive", { uploadId: up2, scope: "project", cwd: WORK, names: ["lab-review"] }, 300_000);
	note("install", `project: changes ${JSON.stringify(proj.changes)} reload ${JSON.stringify(proj.reload)}`);
	check(existsSync(`${PROJECT_SKILLS}/lab-review/checklist.md`) && !existsSync(`${PROJECT_SKILLS}/lab-notes`), "disk: only the picked skill, in the project's .omp/skills");
	check(proj.reload?.reloaded >= 1, "project install reloaded the session started in the project", proj.reload);
	const omp2 = ompSkills(WORK).find(s => s.name === "lab-review");
	check(omp2?.filePath === `${PROJECT_SKILLS}/lab-review/SKILL.md`, "omp skill list <project> shows the project skill", omp2);
	const elsewhere = ompSkills(ROOT).find(s => s.name === "lab-review");
	check(!elsewhere, "outside the project omp doesn't list it", elsewhere);
	const t2 = await turn(id, "SKILLZIP after the project install", "ok: SKILLZIP after the project install");
	check(!!listed(t2, "lab-review") && !!listed(t2, "lab-pdf-forms"), "the running session lists both skills", t2.at(-1)?.skills);

	// ── replace ──
	const v2 = zip("pdf-forms-v2.zip", [
		{ name: "pdf-forms/SKILL.md", text: skillMd("lab-pdf-forms", "Lab: fill in PDF forms (v2)"), mode: 0o644 },
		{ name: "pdf-forms/references/forms.md", text: "FORMS-REF-V2: the new fields.\n" },
	]);
	const up3 = await upload(v2);
	const seen3 = await call("skills.inspectArchive", { uploadId: up3, cwd: WORK });
	const c3 = seen3.skills?.[0]?.conflicts ?? [];
	check(c3.length === 1 && c3[0].scope === "user" && c3[0].path === dir && c3[0].uploaded === true, "inspect: the installed folder is a conflict, uploaded", c3);
	const taken = await refused("skills.installArchive", { uploadId: up3, scope: "user", cwd: WORK }, 300_000);
	check(taken?.code === "skill_exists", "install without replace: skill_exists", taken);
	check(readFileSync(`${dir}/references/forms.md`, "utf8").startsWith("FORMS-REF-V1"), "the installed skill is untouched");
	const replaced = await call("skills.installArchive", { uploadId: up3, scope: "user", cwd: WORK, replace: true, replacing: { "lab-pdf-forms": c3.map((c: Json) => c.path) } }, 300_000);
	check(JSON.stringify(replaced.changes) === JSON.stringify(["lab-pdf-forms: replaced (2 files)"]), "replace: change line", replaced.changes);
	const tree2 = files(dir);
	check(JSON.stringify(tree2) === JSON.stringify([".teleflock-upload.json", "SKILL.md", "references/", "references/forms.md"]) && readFileSync(`${dir}/references/forms.md`, "utf8").startsWith("FORMS-REF-V2"), "disk: the new version, the old files (scripts/, assets/) gone", tree2);
	check(!readdirSync(USER_SKILLS).some(n => n.startsWith(".tf-skill-")), "disk: no staging or old folder left");
	check(ompSkills(WORK).find(s => s.name === "lab-pdf-forms")?.description === "Lab: fill in PDF forms (v2)", "omp skill list shows the new description");
	const read2 = await turn(id, "SKILLZIP read skill://lab-pdf-forms/references/forms.md", "read: FORMS-REF-V2");
	check(listed(read2, "lab-pdf-forms")?.description === "Lab: fill in PDF forms (v2)" && read2.some(l => l.toolResult?.includes("FORMS-REF-V2")), "the running session sees v2 and reads its new reference", read2.map(l => [l.toolResult, listed([l], "lab-pdf-forms")]));

	// ── remove ──
	mkdirSync(`${USER_SKILLS}/lab-handmade`, { recursive: true });
	writeFileSync(`${USER_SKILLS}/lab-handmade/SKILL.md`, skillMd("lab-handmade", "Lab: made by hand"));
	const hand = await refused("skills.removeUploaded", { path: `${USER_SKILLS}/lab-handmade/SKILL.md`, cwd: WORK });
	check(hand?.code === "invalid_params" && existsSync(`${USER_SKILLS}/lab-handmade/SKILL.md`), "remove of a hand-made skill: refused, folder kept", hand);
	const removed = await call("skills.removeUploaded", { path: `${dir}/SKILL.md`, cwd: WORK }, 120_000);
	check(JSON.stringify(removed.changes) === JSON.stringify(["- lab-pdf-forms"]) && removed.reload?.reloaded >= 1 && !existsSync(dir), "remove: folder deleted, session reloaded", { changes: removed.changes, reload: removed.reload });
	check(!removed.list.skills.some((s: Json) => s.name === "lab-pdf-forms") && !ompSkills(WORK).some(s => s.name === "lab-pdf-forms"), "remove: gone from the list and omp skill list");
	const t3 = await turn(id, "SKILLZIP after the removal", "ok: SKILLZIP after the removal");
	check(!listed(t3, "lab-pdf-forms") && !!listed(t3, "lab-handmade"), "the running session dropped it (and picked up the hand-made one)", t3.at(-1)?.skills);
	const projGone = await call("skills.removeUploaded", { path: `${PROJECT_SKILLS}/lab-review/SKILL.md`, cwd: WORK }, 120_000);
	check(!existsSync(`${PROJECT_SKILLS}/lab-review`) && JSON.stringify(projGone.changes) === JSON.stringify(["- lab-review"]), "remove: the project skill's folder too");

	// ── unsafe ──
	const evil = zip("evil.zip", [
		{ name: "lab-evil/SKILL.md", text: skillMd("lab-evil", "Lab: evil") },
		{ name: "lab-evil/../../../escaped.sh", text: "echo pwned\n", mode: 0o755 },
	]);
	const up4 = await upload(evil);
	const slip = await refused("skills.inspectArchive", { uploadId: up4, cwd: WORK });
	const slip2 = await refused("skills.installArchive", { uploadId: up4, scope: "user", cwd: WORK, allowScripts: true }, 300_000);
	check(slip?.code === "archive_unsafe" && slip2?.code === "archive_unsafe", "zip-slip: refused (inspect and install)", [slip, slip2]);
	const escaped = Bun.spawnSync(["find", ROOT, "-name", "escaped.sh"]).stdout.toString().trim();
	check(!escaped && !existsSync(`${USER_SKILLS}/lab-evil`), "zip-slip: nothing written anywhere in the lab", escaped);

	for (const u of [up1, up2, up3, up4]) await call("upload.cancel", { uploadId: u }).catch(() => undefined);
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
