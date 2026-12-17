#!/usr/bin/env bun
/**
 * Cleanup lab driver for a group's "Delete all" (architecture §3.17 "Delete all"): plays the app against the lab
 * tf-hostd (deleteall.sh) through `tf-hostd attach`, with the app's own plan and removal code
 * (`src/features/cleanup/deleteAll.ts`), on real git worktrees and a real herdr:
 *
 *   a  the report says the host deletes whole groups (`deleteAll`) and lists the 7 worktrees of the scratch repository
 *   b  `cleanup.plan` of the repository's group, its main checkout included: the main checkout is left out
 *      (`not_git_repo`), and each worktree's state is what git says (uncommitted changes, files git ignores by name,
 *      a commit not pushed, commits on no branch, a lock, a folder gone, the stand-in agent working in one)
 *   c  a commit in one worktree after the plan: its removal is refused (`worktree_changed`, HEAD moved), it stays whole
 *   d  every other one goes as confirmed, one `cleanup.remove {discard}` each: folders and git's records gone, every
 *      branch kept (with the commit not pushed), the agent stopped first (its pane closed, its process gone), the
 *      agent's worktree through herdr (its workspace, which a shell kept open, checked with herdr's own
 *      `workspace.get` and closed by `worktree.remove`), the lock passed, the gone folder's record dropped
 *   e  the hard refusals: the main checkout and a folder that is no linked worktree (`not_git_repo`), whatever was
 *      confirmed; both stay
 *
 * Usage: scripts/lab/run cleanupall -- bun scripts/lab/cleanup/deleteall.ts
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { sleep } from "bun";
import type { CleanupPlan, CleanupReport, CleanupWorktree } from "../../../src/core/gen";
import { discardOf, expectForAll, planDeleteAll } from "../../../src/features/cleanup/deleteAll";

type Json = Record<string, any>;
const L: Record<string, string> = {};
for (const line of readFileSync("/tmp/tf-lab-cleanupall/lab.env", "utf8").split("\n")) {
	const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, SESSION, RELAY_PORT, LOGS, SRC, AGENT_PANE } = L as Record<string, string>;
if (!HOSTD || !SRC?.startsWith("/tmp/tf-lab-cleanupall/")) throw new Error("lab.env is not the cleanupall lab's");
const failures: string[] = [];
const t0 = Date.now();
const out = (line: string) => {
	console.log(line);
	appendFileSync(`${LOGS}/deleteall.log`, `${line}\n`);
};
const note = (kind: string, text: string) => out(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`);
function check(ok: boolean, what: string, detail?: unknown) {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
}
function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync(["git", "-c", "user.name=lab", "-c", "user.email=lab@example.invalid", ...args], { cwd });
	if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
	return p.stdout.toString().trim();
}
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// ── tf-hostd attach ─────────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD!, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/deleteall.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error & { code?: string; hint?: string }) => void }>();
let nextId = 1;
const welcome = Promise.withResolvers<void>();
const send = (msg: Json) => {
	attach.stdin.write(`${JSON.stringify(msg)}\n`);
	attach.stdin.flush();
};
function call<T = Json>(method: string, params: Json): Promise<T> {
	const id = nextId++;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	pending.set(id, { resolve: resolve as (v: Json) => void, reject });
	send({ t: "req", id, method, params });
	return promise;
}
(async () => {
	const dec = new TextDecoder();
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += dec.decode(chunk, { stream: true });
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
			else if (m.t === "res") {
				const p = pending.get(m.id);
				pending.delete(m.id);
				if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code, hint: m.error.hint }));
				else p?.resolve(m.result);
			}
		}
	}
})();

const wt = (name: string) => `${SRC}/proj-wt/${name}`;
const main = `${SRC}/proj`;
const listed = () => git(main, "worktree", "list", "--porcelain");
const branchExists = (b: string) => Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${b}`], { cwd: main }).exitCode === 0;

try {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "deleteall-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(90_000).then(() => Promise.reject(new Error("no welcome within 90 s")))]);
	const pinger = setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	pinger.unref?.();
	const agentPid = Number(readFileSync(`${LOGS}/fake-agent.pid`, "utf8").trim());
	note("info", `attached to ${SESSION}; stand-in agent pid ${agentPid} in pane ${AGENT_PANE}`);

	// The board shows the stand-in agent working in its worktree.
	let agentId: string | undefined;
	for (let i = 0; i < 120 && !agentId; i++) {
		const st = await call("state.get", {});
		agentId = (st.agents as Json[]).find((a) => a.paneId === AGENT_PANE && !a.parked)?.id;
		if (!agentId) await sleep(250);
	}
	check(!!agentId, "the board shows the stand-in agent in the agent worktree's pane");

	// a: the report.
	let report = await call<CleanupReport>("cleanup.worktrees", { refresh: true, waitMs: 15_000, latest: true });
	for (let i = 0; report.scanning && i < 10; i++) report = await call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 15_000, latest: true });
	const repo = report.repos.find((r) => r.root === main);
	const names = (repo?.worktrees ?? []).map((w) => w.path.slice(`${SRC}/proj-wt/`.length)).sort();
	check(report.deleteAll === true, "a. the report says the host deletes whole groups (deleteAll)");
	check(names.join() === "agent,ahead,changed,det,dirty,gone,locked", `a. the scratch repository's 7 worktrees are listed (${names.join(", ")})`, names);

	// b: the plan of the repository's group, its main checkout asked about too.
	const group: CleanupWorktree[] = repo?.worktrees ?? [];
	const asked = [...group.map((w) => ({ path: w.path, repoRoot: w.repoRoot })), { path: main, repoRoot: main }];
	const answer = await call<CleanupPlan>("cleanup.plan", { worktrees: asked });
	const plan = planDeleteAll(answer);
	const item = (name: string) => plan.items.find((d) => d.worktree.path === wt(name));
	const kinds = (name: string) => item(name)?.losses.map((l) => l.kind) ?? [];
	check(plan.left.length === 1 && plan.left[0]?.path === main && answer.worktrees.at(-1)?.error?.code === "not_git_repo", `b. the main checkout is left out: ${plan.left[0]?.why}`, plan.left);
	check(plan.items.length === 7, `b. 7 worktrees planned`, plan.items.length);
	check(item("dirty")?.worktree.dirty === 2 && kinds("dirty").includes("dirty"), "b. dirty: 2 uncommitted changes (a changed file, an untracked one)", item("dirty")?.worktree);
	const ignored = answer.worktrees.find((p) => p.path === wt("dirty"))?.ignored ?? [];
	check(ignored.join() === ".env.local,node_modules/", `b. dirty: files git ignores named, a file first and the folder once (${ignored.join(", ")})`, ignored);
	check(item("ahead")?.worktree.unpushed === 1 && kinds("ahead").includes("unpushed"), "b. ahead: 1 commit not pushed (kept on its branch)", item("ahead")?.worktree);
	check(item("det")?.worktree.orphanCommits === true && kinds("det").includes("orphan"), "b. det: commits on no branch");
	check(item("locked")?.worktree.locked === "lab disk" && kinds("locked").includes("locked"), "b. locked: its lock and reason");
	check(item("gone")?.worktree.missing === true && kinds("gone").includes("missing"), "b. gone: its folder already gone");
	check(item("agent")?.agents.map((a) => a.agentId).join() === agentId && item("agent")?.agents[0]?.state === "working", "b. agent: the stand-in agent, working, is stopped first", item("agent")?.agents);
	check(plan.grave && plan.totals.agents === 1 && plan.totals.orphans === 1 && plan.totals.locked === 1 && plan.totals.missing === 1, "b. it asks twice: an agent, commits on no branch, a lock, a folder gone", plan.totals);

	// c: a commit after the plan.
	writeFileSync(`${wt("changed")}/late.txt`, "late\n");
	git(wt("changed"), "add", "late.txt");
	git(wt("changed"), "commit", "-qm", "after the plan");

	// d: every removal as the app sends it, one at a time, one failure not stopping the rest.
	const results = new Map<string, string>();
	for (const d of plan.items) {
		const w = d.worktree;
		const t = Date.now();
		const said = await call("cleanup.remove", { path: w.path, force: true, trust: false, forget: w.missing, expect: expectForAll(w), discard: discardOf(d) }).then(
			() => "removed",
			(e: Error & { code?: string }) => `${e.code}: ${e.message}`,
		);
		results.set(w.path.slice(`${SRC}/proj-wt/`.length), said);
		note("info", `${w.branch ?? `detached ${w.head}`}: ${said} (${Date.now() - t} ms)`);
	}
	const changed = results.get("changed") ?? "";
	check(changed.startsWith("worktree_changed") && changed.includes("HEAD moved"), `c. changed since the plan: refused (${changed})`);
	check(existsSync(`${wt("changed")}/late.txt`) && listed().includes("proj-wt/changed"), "c. …and it stays whole: its folder, its new commit and git's record");
	const gone = ["dirty", "ahead", "det", "locked", "agent"];
	check(gone.every((n) => results.get(n) === "removed" && !existsSync(wt(n))), "d. dirty, ahead, det, locked and agent: deleted, folders gone", Object.fromEntries(results));
	check(results.get("gone") === "removed" && !listed().includes("proj-wt/gone"), "d. gone: git's record dropped");
	check(gone.concat("gone").every((n) => !listed().includes(`proj-wt/${n}`)), "d. git lists none of them any more");
	check(["da/dirty", "da/ahead", "da/locked", "da/gone", "da/agent"].every(branchExists), "d. every branch is kept");
	check(git(main, "log", "-1", "--format=%s", "da/ahead") === "not pushed", "d. …with the commit not pushed still on da/ahead");
	let stopped = false;
	for (let i = 0; i < 40 && !stopped; i++) {
		stopped = !alive(agentPid);
		if (!stopped) await sleep(250);
	}
	check(stopped, `d. the stand-in agent's process (${agentPid}) is gone`);
	// Stopped through `agent.stop` (its pane closed), not by the worktree's removal closing its workspace.
	const activity = await call("host.activity", { limit: 50, agentId });
	const closed = (activity.events as Json[]).find((e) => e.kind === "stopped");
	check(closed?.title?.startsWith("Closed pane of") === true, `d. …stopped first through agent.stop: "${closed?.title}"`, activity.events);
	const st = await call("state.get", {});
	check(!(st.agents as Json[]).some((a) => a.id === agentId), "d. …and it is off the board");
	// herdr's own list (the board follows it within a moment): git alone would have left the workspace open.
	const herdrWorkspaces = Bun.spawnSync(["herdr", "--session", SESSION!, "workspace", "list"]).stdout.toString();
	check(!herdrWorkspaces.includes(wt("agent")), "d. …and its worktree's herdr workspace, kept open by a shell, closed with it (removed through herdr)", herdrWorkspaces);
	let board = st;
	for (let i = 0; i < 20 && (board.workspaces as Json[]).some((w) => w.worktree?.path === wt("agent")); i++) {
		await sleep(250);
		board = await call("state.get", {});
	}
	check(!(board.workspaces as Json[]).some((w) => w.worktree?.path === wt("agent")), "d. …and the board no longer shows it");

	// e: the hard refusals, whatever was confirmed.
	const plain = `${SRC}/not-a-worktree`;
	mkdirSync(plain, { recursive: true });
	writeFileSync(`${plain}/keep.txt`, "keep\n");
	const confirmedAll = { dirty: 100, orphanCommits: true, locked: true, missing: false, agents: [] as string[] };
	const mainSaid = await call("cleanup.remove", { path: main, force: true, trust: false, forget: false, expect: { agents: 0 }, discard: confirmedAll }).then(
		() => "removed",
		(e: Error & { code?: string }) => `${e.code}: ${e.message}`,
	);
	check(mainSaid.startsWith("not_git_repo") && existsSync(`${main}/README.md`), `e. the main checkout is refused and stays (${mainSaid})`);
	const plainSaid = await call("cleanup.remove", { path: plain, force: true, trust: false, forget: false, expect: { agents: 0 }, discard: confirmedAll }).then(
		() => "removed",
		(e: Error & { code?: string }) => `${e.code}: ${e.message}`,
	);
	check(plainSaid.startsWith("not_git_repo") && existsSync(`${plain}/keep.txt`), `e. a folder that is no linked worktree is refused and stays (${plainSaid})`);
} catch (e) {
	failures.push(String(e));
	note("ERROR", String(e));
} finally {
	out(failures.length ? `\n${failures.length} check(s) failed` : "\nevery check held");
	attach.kill();
	process.exit(failures.length ? 2 : 0);
}
