#!/usr/bin/env bun
/**
 * Automation worktrees lab driver (architecture §3.11 run recipe, §3.17 "Made by an automation"): plays the
 * TeleFlock app against the lab tf-hostd (`tf-hostd attach`, JSON lines) and checks, on a real herdr and git:
 *
 *   1. a fresh worktree per run: `automation/<slug>-<date>`, written to the ledger with its run id;
 *   2. switched to its own worktree, Save makes it on `automation/<slug>` and closes its workspace again;
 *   3. Run now twice: the second is skipped while the first run's agent works there, or runs in the same folder;
 *      the next one, after the agent went idle, runs in the same folder, in a new tab of the same workspace;
 *   4. the folder deleted by hand (git's record left): the next run makes it again on the same branch;
 *   5. `cleanup.worktrees` names the automation on both (`automationId`, `automationKind`, `automationInUse`),
 *      and the app's group Delete (`groupByAutomation` → `cleanup.remove` each, with `expect`) keeps the own
 *      worktree while every run still uses it;
 *   6. a save that makes it again leaves a workspace it did not open (a run's, its agent in it) alone;
 *   7. its branch checked out in the main checkout: pausing, resuming and editing still save, a run records why;
 *   8. a folder made by hand where its own worktree was: a run fails and leaves that folder as it is.
 *
 * Usage (setup.sh prints it): scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/automations/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Log: <LOGS>/drive-<time>.log. Exit 0 when every check held, 2 when one failed, 1 on an error.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "bun";
import { expectOf } from "../../../src/features/cleanup/background";
import { groupByAutomation } from "../../../src/features/cleanup/groups";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, SESSION, RELAY_PORT, WORK, HOSTD_HOME, LOGS } = L as Record<string, string>;
if (!HOSTD || !HOSTD_HOME?.startsWith("/tmp/") || !WORK?.startsWith("/tmp/")) {
	console.error("drive: need --lab-env of a lab under /tmp (setup.sh writes it)");
	process.exit(1);
}

const logFile = `${LOGS}/drive-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const t0 = Date.now();
const failures: string[] = [];
function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(9)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
function check(ok: boolean, what: string, detail?: unknown): void {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
}
async function until<T>(what: string, ms: number, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out after ${(ms / 1000).toFixed(0)}s waiting for ${what}`);
		await sleep(500);
	}
}

// ── link to tf-hostd ───────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
let nextId = 1;
let host: Json = { agents: [] };
const welcome = Promise.withResolvers<void>();
function send(m: Json): void {
	attach.stdin.write(`${JSON.stringify(m)}\n`);
	attach.stdin.flush();
}
function call(method: string, params: Json = {}): Promise<Json> {
	const id = nextId++;
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	pending.set(id, { resolve, reject });
	send({ t: "req", id, method, params });
	return promise;
}
(async () => {
	const decoder = new TextDecoder();
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += decoder.decode(chunk, { stream: true });
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			let m: Json;
			try {
				m = JSON.parse(line);
			} catch {
				continue;
			}
			if (m.t === "welcome") welcome.resolve();
			else if (m.t === "snapshot") host = m.state;
			else if (m.t === "patch")
				for (const op of m.ops ?? []) {
					if (op.op !== "agent") continue;
					host.agents = (host.agents ?? []).filter((a: Json) => a.id !== op.id);
					if (op.value) host.agents.push(op.value);
				}
			else if (m.t === "res") {
				const p = pending.get(m.id);
				pending.delete(m.id);
				if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`));
				else p?.resolve(m.result);
			}
		}
	}
})();

const agentOf = (id: string): Json => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};
/** The run's agent went quiet: idle on the board (the mock answered), or gone. */
async function settled(id: string | undefined): Promise<void> {
	if (!id) return;
	// Idle once omp is up and has worked on the prompt (or 20 s went by: a short turn can fall between polls).
	const from = Date.now();
	let worked = false;
	await until(`agent ${id} to answer and go idle`, 240_000, () => {
		const a = agentOf(id);
		if (a.state === "working") worked = true;
		return a.id && a.omp?.link === "live" && (worked || Date.now() - from > 20_000) && (a.state === "idle" || a.column === "review");
	}).catch((e) => note("wait", String(e)));
}
function git(...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", WORK!, ...args], { stdout: "pipe", stderr: "pipe" });
	return r.stdout.toString();
}
/** `git worktree list --porcelain` as path → branch. */
function gitWorktrees(): Map<string, string> {
	const out = new Map<string, string>();
	let path = "";
	for (const line of git("worktree", "list", "--porcelain").split("\n")) {
		if (line.startsWith("worktree ")) path = line.slice(9);
		else if (line.startsWith("branch ")) out.set(path, line.slice(7).replace(/^refs\/heads\//, ""));
	}
	return out;
}
const ledger = (): Json[] => JSON.parse(readFileSync(`${HOSTD_HOME}/automations.json`, "utf8")).worktrees ?? [];
const pick = (r: Json) => ({ id: r.id, status: r.status, mode: r.worktreeMode, branch: r.branch, path: r.path, agentId: r.agentId, workspaceId: r.workspaceId, error: r.error });

async function main(): Promise<number> {
	note("setup", `automation worktrees lab: hostd ${HOSTD}, session ${SESSION}, repo ${WORK}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.9.7", platform: "linux", device: "automations-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000).unref?.();

	const list0 = await call("automation.list");
	check(JSON.stringify(list0.worktreeModes) === JSON.stringify(["perRun", "dedicated", "inPlace"]), "the host lists the three modes", list0.worktreeModes);
	// On, on a schedule that never fires during the lab (a save that leaves it on makes its own worktree).
	const base = { name: "Lab triage", enabled: true, schedule: "0 3 1 1 *", cwd: WORK, worktree: true, prompt: "AUTOWT-LAB: say hello.", plan: false, catchUp: false };

	// 1. a fresh worktree per run
	let a = await call("automation.save", { ...base, worktreeMode: "perRun" });
	const r1 = await call("automation.run", { id: a.id });
	note("run", `per run: ${JSON.stringify(pick(r1))}`);
	check(r1.status === "started" && /^automation\/lab-triage-\d{8}-\d{4}(-\d)?$/.test(r1.branch ?? "") && existsSync(r1.path) && r1.worktreeMode === "perRun", "per run: a fresh worktree on automation/<slug>-<date>", pick(r1));
	const l1 = ledger().find((w) => w.path === r1.path);
	check(l1?.runId === r1.id && l1?.kind === "run" && l1?.automationId === a.id, "per run: ledger entry with its run id", l1);
	await settled(r1.agentId);

	// 2. its own worktree, made at save; its workspace closed again
	a = await call("automation.save", { ...base, id: a.id, worktreeMode: "dedicated" });
	const own: Json = a.dedicated ?? {};
	note("save", `dedicated: ${JSON.stringify(own)}`);
	check(a.worktreeMode === "dedicated" && own.branch === "automation/lab-triage" && existsSync(own.path ?? "/nonexistent"), "save made its own worktree on automation/<slug>", a);
	check(gitWorktrees().get(own.path) === "automation/lab-triage", "git lists it on its branch", Object.fromEntries(gitWorktrees()));
	const wl = await call("worktree.list", { cwd: WORK });
	const shown = (wl.worktrees ?? []).find((w: Json) => w.path === own.path);
	check(!!shown && !shown.workspaceId, "its workspace was closed again", shown);
	check(ledger().some((w) => w.path === own.path && w.kind === "dedicated" && w.automationId === a.id), "ledger entry for its own worktree", ledger());

	// 3. Run now twice, then again after the agent went idle
	const r2 = await call("automation.run", { id: a.id });
	const r2b = await call("automation.run", { id: a.id });
	note("run", `own #1: ${JSON.stringify(pick(r2))}`);
	note("run", `own #1 again at once: ${JSON.stringify(pick(r2b))}`);
	check(r2.status === "started" && r2.path === own.path && r2.branch === own.branch && r2.worktreeMode === "dedicated", "the first run works in its own worktree", pick(r2));
	check(
		(r2b.status === "skipped" && /still|busy|working/.test(r2b.error ?? "")) || (r2b.status === "started" && r2b.path === own.path),
		r2b.status === "skipped" ? "Run now again while its agent works there: skipped (pile-up guard)" : "Run now again: the same folder",
		pick(r2b),
	);
	await settled(r2.agentId);
	if (r2b.status === "started") await settled(r2b.agentId);
	const r3 = await call("automation.run", { id: a.id });
	note("run", `own #2: ${JSON.stringify(pick(r3))}`);
	check(r3.status === "started" && r3.path === own.path && r3.branch === own.branch, "the next run: the same folder and branch", pick(r3));
	check(!!r3.workspaceId && r3.workspaceId === r2.workspaceId, "…in a new tab of the same workspace", { r2: r2.workspaceId, r3: r3.workspaceId });
	const pane = await until("the run's agent on the board", 120_000, () => agentOf(r3.agentId).id && agentOf(r3.agentId)).catch(() => ({}) as Json);
	const cwd = pane.cwd ?? pane.path ?? pane.worktree?.path;
	check(cwd === own.path, "the agent's pane works in that folder", { cwd, agent: { id: pane.id, cwd: pane.cwd, worktree: pane.worktree } });
	await settled(r3.agentId);

	// 4. the folder deleted by hand, git's record left
	rmSync(own.path, { recursive: true, force: true });
	check(!existsSync(own.path) && gitWorktrees().has(own.path), "folder deleted by hand (git still lists it)");
	const r4 = await call("automation.run", { id: a.id });
	note("run", `after the delete: ${JSON.stringify(pick(r4))}`);
	check(r4.status === "started" && r4.branch === own.branch && existsSync(r4.path ?? "/nonexistent"), "the next run makes it again on the same branch", pick(r4));
	const after = (await call("automation.list")).automations.find((x: Json) => x.id === a.id);
	check(after?.dedicated?.path === r4.path && gitWorktrees().get(r4.path) === own.branch, "the automation and git record the new folder", { dedicated: after?.dedicated, git: Object.fromEntries(gitWorktrees()) });
	await settled(r4.agentId);

	// 5. Cleanup names the automation; its group Delete keeps the own worktree in use
	const report = await call("cleanup.worktrees", { refresh: true, waitMs: 120_000, latest: true });
	const rows: Json[] = (report.repos ?? []).flatMap((r: Json) => r.worktrees ?? []);
	const ownRow = rows.find((w) => w.path === r4.path);
	const runRow = rows.find((w) => w.path === r1.path);
	const facts = (w?: Json) => w && { automation: w.automation, automationId: w.automationId, automationKind: w.automationKind, automationInUse: w.automationInUse };
	check(ownRow?.automationId === a.id && ownRow?.automationKind === "dedicated" && ownRow?.automationInUse === true, "cleanup: its own worktree names the automation, in use", facts(ownRow));
	check(runRow?.automationId === a.id && runRow?.automationKind === "run" && !runRow?.automationInUse, "cleanup: the run's worktree names the automation", facts(runRow));
	const group = groupByAutomation(report, Date.now(), 14).find((g) => g.items.some((p) => p.worktree.automationId === a.id));
	note("group", `${group?.name}: delete ${JSON.stringify(group?.clean.items.map((w) => w.path))}, held ${JSON.stringify(group?.clean.held.map((h) => [h.worktree.path, h.hold]))}`);
	check(!!group?.clean.held.some((h) => h.worktree.path === r4.path && h.hold === "reused"), "the group's Delete holds its own worktree (reused)", group?.clean.held.map((h) => h.hold));
	for (const w of group?.clean.items ?? []) {
		try {
			await call("cleanup.remove", { path: w.path, force: false, trust: false, forget: false, expect: expectOf(w) });
			note("removed", w.path);
		} catch (e) {
			note("refused", `${w.path}: ${e}`);
		}
	}
	check(existsSync(r4.path) && gitWorktrees().get(r4.path) === own.branch, "after the group's Delete its own worktree is still there");
	check(!existsSync(r1.path), "…and the run's worktree is gone", { exists: existsSync(r1.path) });

	// 6. A save that makes its own worktree again leaves a workspace it didn't open alone: the first run's, whose agent is
	//    its only pane, handed back by herdr because it still shows the folder deleted by hand.
	const sweep = { ...base, name: "Lab sweep" };
	let s = await call("automation.save", { ...sweep, worktreeMode: "dedicated" });
	const sOwn: Json = s.dedicated ?? {};
	const s1 = await call("automation.run", { id: s.id });
	note("run", `sweep #1: ${JSON.stringify(pick(s1))}`);
	await settled(s1.agentId);
	const alone = (host.agents ?? []).filter((x: Json) => x.workspaceId === s1.workspaceId).map((x: Json) => x.id);
	check(s1.status === "started" && JSON.stringify(alone) === JSON.stringify([s1.agentId]), "its first run's agent is the only one in its workspace", { run: pick(s1), alone });
	rmSync(sOwn.path, { recursive: true, force: true });
	await call("automation.save", { ...sweep, id: s.id, worktreeMode: "perRun" });
	s = await call("automation.save", { ...sweep, id: s.id, worktreeMode: "dedicated" });
	note("save", `switched back: ${JSON.stringify(s.dedicated)}`);
	check(s.dedicated?.branch === sOwn.branch && existsSync(s.dedicated?.path ?? "/nonexistent"), "switched back, the save makes it again on its branch", s.dedicated);
	await sleep(3000);
	const shownAgain = ((await call("worktree.list", { cwd: WORK })).worktrees ?? []).find((w: Json) => w.path === s.dedicated?.path);
	check(!!s1.workspaceId && shownAgain?.workspaceId === s1.workspaceId, "the first run's workspace is still open, showing it", { shown: shownAgain, workspace: s1.workspaceId });
	const agent = agentOf(s1.agentId);
	check(agent.id === s1.agentId && agent.workspaceId === s1.workspaceId && !agent.parked, "…and its agent still runs there", { id: agent.id, workspaceId: agent.workspaceId, state: agent.state, parked: agent.parked });

	// 7. Its own worktree removed (as Cleanup's Delete removes it) and its branch checked out in the main checkout: it can't be
	//    made again, yet pausing, resuming and editing save; a run records why; with the branch free a run makes it again.
	const ownNow: string = r4.path;
	git("worktree", "remove", "--force", ownNow);
	git("checkout", "-q", own.branch);
	check(!existsSync(ownNow) && git("branch", "--show-current").trim() === own.branch, "its own worktree removed, its branch checked out in the main checkout");
	const paused: Json = await call("automation.save", { ...base, id: a.id, worktreeMode: "dedicated", enabled: false }).catch((e) => ({ error: String(e) }));
	check(paused.enabled === false && paused.dedicated?.path === ownNow, "pausing it saves", paused.error ?? { enabled: paused.enabled, dedicated: paused.dedicated });
	const edited: Json = await call("automation.save", { ...base, id: a.id, worktreeMode: "dedicated", enabled: false, prompt: "AUTOWT-LAB: say hello twice." }).catch((e) => ({ error: String(e) }));
	check(edited.prompt === "AUTOWT-LAB: say hello twice.", "editing it saves", edited.error ?? edited.prompt);
	const resumed: Json = await call("automation.save", { ...base, id: a.id, worktreeMode: "dedicated", enabled: true }).catch((e) => ({ error: String(e) }));
	check(resumed.enabled === true, "resuming it saves", resumed.error ?? { enabled: resumed.enabled });
	const r5 = await call("automation.run", { id: a.id });
	note("run", `branch checked out in the main checkout: ${JSON.stringify(pick(r5))}`);
	check(r5.status === "failed" && /already|checked out|in use|used by/i.test(r5.error ?? ""), "a run records why it can't make it", pick(r5));
	git("checkout", "-q", "main");
	const r6 = await call("automation.run", { id: a.id });
	note("run", `branch free again: ${JSON.stringify(pick(r6))}`);
	check(r6.status === "started" && r6.branch === own.branch && existsSync(r6.path ?? "/nonexistent"), "with the branch free, the next run makes it again", pick(r6));
	await settled(r6.agentId);

	// 8. Something else made where its own worktree was (a folder made by hand): no agent starts there, nothing in it changes.
	const ownLast: string = r6.path;
	rmSync(ownLast, { recursive: true, force: true });
	mkdirSync(ownLast, { recursive: true });
	writeFileSync(`${ownLast}/notes.txt`, "mine\n");
	const r7 = await call("automation.run", { id: a.id });
	note("run", `something else in its folder: ${JSON.stringify(pick(r7))}`);
	check(r7.status === "failed" && /holds something else/.test(r7.error ?? "") && !r7.agentId && !r7.workspaceId, "a folder made where its own worktree was: the run fails", pick(r7));
	check(readFileSync(`${ownLast}/notes.txt`, "utf8") === "mine\n" && !existsSync(`${ownLast}/.git`), "…and leaves that folder as it is");

	note("done", failures.length ? `${failures.length} check(s) failed: ${failures.join("; ")}` : "every check held");
	return failures.length ? 2 : 0;
}

// `tf-hostd attach` ends on EOF; no signal (AGENTS.md), and scripts/lab/stop cleans up the rest.
main()
	.then((code) => {
		attach.stdin.end();
		process.exit(code);
	})
	.catch((e) => {
		note("ERROR", String(e?.stack ?? e));
		attach.stdin.end();
		process.exit(1);
	});
