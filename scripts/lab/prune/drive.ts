#!/usr/bin/env bun
/**
 * Prune lab driver (architecture §3.17 "Rebuildable folders"): plays the app's Prune against the lab tf-hostd
 * (setup.sh) through `tf-hostd attach`, with the app's own preview and run code (`src/features/cleanup/rebuild.ts`),
 * on real git worktrees, a real herdr and a real omp agent on the lab's mock provider:
 *
 *   a  an omp agent started in busy-agent (`agent.start`, model mock/lab-1) is on the board and answers its prompt
 *      through the mock
 *   b  the report: the host prunes (`prune`); idle's row shows its rebuildable folders (100 MB or more, so the row
 *      offers Prune); busy-agent, with its agent in it, has none; idle's row counts every uncommitted change `git
 *      status` lists, the one to the tracked .teleflock-pruning.notes/todo.md too (a path only named like a folder a
 *      prune sets aside is the user's)
 *   c  the preview (`cleanup.prunePlan`) of the three worktrees and the main checkout: idle's folders are exactly the
 *      allowlisted ones git ignores whole (target/, node_modules/, web/node_modules/), each with what makes it again,
 *      its identity and what stays linked from the package store; build/ (a tracked file in it), coverage/ (not
 *      ignored), .venv/ (a git clone in src/pkg) and venv/ (a Mercurial checkout in src/hgpkg) stay with why; .env,
 *      the `dist` symlink and src/ are never named; busy-agent is refused, naming its agent; the main checkout is no
 *      linked worktree; busy-open is offered
 *   d  a process outside busy-open opens a file in its target/: asked again, the preview refuses busy-open, naming it
 *   e  Prune as the dialog sends it (the first preview, every folder ticked: idle's and busy-open's), followed every
 *      500 ms: idle's three folders go; busy-open, checked right before, is left as it was, naming the process
 *   f  the freed bytes: each folder freed what the preview planned and what `du` counted before the prune (a file
 *      linked from the store counted with the store, hard links inside once), and the run's total is their sum
 *   g  what stays: idle's registration, branch, HEAD and uncommitted changes (`git status`), every entry outside the
 *      three folders byte for byte and inode for inode (.env, the tracked build/ with its ignored file, coverage/, the
 *      `dist` symlink, .venv/ with the clone in src/pkg, its HEAD and its uncommitted change, venv/ with the Mercurial
 *      checkout in src/hgpkg, the tracked .teleflock-pruning.notes/), the package store's files and what the symlinks
 *      point to; busy-agent's and busy-open's target/ whole; the agent still on the board
 *   h  the row: "Pruned … just now · the next build or install makes target/, node_modules/ and web/node_modules/
 *      again (cargo build, bun install)", its size down by the freed bytes; after a Rescan still pruned, nothing
 *      rebuildable left, and its measured size down by the folders' own bytes and the store's files they linked
 *   i  once the process let go, the preview offers busy-open again; a Mercurial checkout cloned into its target/ after
 *      that preview stays whole at the prune with its uncommitted change, while the rest of target/ goes
 *   j  Stop midway (the lab's tf-hostd pauses every 64 entries it deletes): slow's prune is stopped while its first
 *      folder goes; that folder is `stopped`, its old name free and what is left set aside under a name of its own,
 *      recorded in the ledger (`pruning.json`) and listed as a leftover; the other folder is not started and stays as
 *      it was; while it waits, `git status` lists it and the untracked folder only named like one, and Delete all's
 *      plan of slow counts just that one (the ledger's is no change of the user's); Remove (`cleanup.pruneLeftovers`)
 *      deletes just what is left, and nothing is listed or recorded after
 *   k  tf-hostd killed midway through slow's other folder and started again: the new daemon has no run, lists the
 *      folder set aside from its ledger (and logs it at start), the folder's old name is free, and Delete all's plan of
 *      slow still counts only the folder only named like one; the app's own run logic says the prune stopped when the
 *      host restarted; Remove deletes what is left
 *   l  Delete all of notes, as the page confirms it: its plan counts the change to the tracked
 *      .teleflock-pruning.notes/todo.md; one more change there since refuses it with nothing deleted; confirmed again,
 *      it goes, its branch kept
 *
 * Usage: scripts/lab/run prune -- bun scripts/lab/prune/drive.ts
 * Exit 0: every check held; 2: a check failed; 1: error. Output also in /tmp/tf-lab-prune/logs/drive.log.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Subprocess, sleep } from "bun";
import type { CleanupPlan, CleanupPrunePlan, CleanupPruneRun, CleanupPruneStatus, CleanupReport, CleanupWorktree } from "../../../src/core/gen";
import { ago } from "../../../src/features/cleanup/classify";
import { type Doomed, discardOf, expectForAll, planDeleteAll } from "../../../src/features/cleanup/deleteAll";
import {
	NO_PRUNE,
	type PlannedWorktree,
	SHOWN_FROM,
	planTotals,
	plannedOf,
	pruneAnswered,
	pruneTargets,
	prunedLine,
	runTitle,
	runTotals,
} from "../../../src/features/cleanup/rebuild";

type Json = Record<string, any>;
const L: Record<string, string> = {};
for (const line of readFileSync("/tmp/tf-lab-prune/lab.env", "utf8").split("\n")) {
	const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { ROOT, HOSTD, SESSION, RELAY_PORT, LOGS, SRC, MOCK_LOG } = L as Record<string, string>;
if (ROOT !== "/tmp/tf-lab-prune" || !HOSTD || !SRC?.startsWith(`${ROOT}/`)) throw new Error("lab.env is not the prune lab's");
const failures: string[] = [];
const t0 = Date.now();
const out = (line: string) => {
	console.log(line);
	appendFileSync(`${LOGS}/drive.log`, `${line}\n`);
};
const note = (kind: string, text: string) => out(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`);
function check(ok: boolean, what: string, detail?: unknown) {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
}
const MiB = 1024 ** 2;
/** Bytes as the evidence says them: "54.21 MiB (56844288 B)". */
const bytes = (n: number) => `${(n / MiB).toFixed(2)} MiB (${n} B)`;
const short = (n: number) => `${(n / MiB).toFixed(1)} MiB`;
function sh(cwd: string, ...argv: string[]): string {
	const p = Bun.spawnSync(argv, { cwd });
	if (p.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${p.stderr}`);
	return p.stdout.toString();
}
const git = (cwd: string, ...args: string[]) => sh(cwd, "git", ...args).trim();
/** `du`'s own count (GNU du, 512-byte blocks as bytes) of `paths` in one run: a file with several names counts once, with the first path holding it. */
function du(...paths: string[]): number[] {
	return sh(ROOT!, "du", "-s", "-B1", ...paths)
		.trim()
		.split("\n")
		.map((l) => Number(l.split("\t")[0]));
}

/**
 * Every entry below `dir` but `skip` (relative paths): its kind, inode, mode and size, a file's SHA-256, a symlink's
 * target. Folders' own times change when something in them is deleted, so they are left out.
 */
function snapshot(dir: string, skip: string[] = []): Map<string, string> {
	const map = new Map<string, string>();
	const walk = (rel: string) => {
		for (const name of readdirSync(rel ? join(dir, rel) : dir)) {
			const r = rel ? `${rel}/${name}` : name;
			if (skip.includes(r)) continue;
			const p = join(dir, r);
			const st = lstatSync(p);
			if (st.isSymbolicLink()) map.set(r, `link ${st.ino} -> ${readlinkSync(p)}`);
			else if (st.isDirectory()) {
				map.set(r, `dir ${st.ino} ${st.mode.toString(8)}`);
				walk(r);
			} else map.set(r, `file ${st.ino} ${st.mode.toString(8)} ${st.size} ${new Bun.CryptoHasher("sha256").update(readFileSync(p)).digest("hex")}`);
		}
	};
	walk("");
	return map;
}
function same(a: Map<string, string>, b: Map<string, string>): string[] {
	const diff: string[] = [];
	for (const [k, v] of a) if (b.get(k) !== v) diff.push(`${k}: ${v} → ${b.get(k) ?? "gone"}`);
	for (const k of b.keys()) if (!a.has(k)) diff.push(`${k}: new`);
	return diff;
}

// ── tf-hostd attach ─────────────────────────────────────────────────────────────────────────────
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error & { code?: string }) => void }>();
let nextId = 1;
let attaches = 0;
let attach: Subprocess<"pipe", "pipe", "inherit">;
let welcome = Promise.withResolvers<void>();
const send = (msg: Json) => {
	attach.stdin.write(`${JSON.stringify(msg)}\n`);
	attach.stdin.flush();
};
/** `tf-hostd attach` to the lab daemon (again after a restart), hello, and its welcome. */
async function connect(ms = 90_000) {
	attaches += 1;
	welcome = Promise.withResolvers<void>();
	attach = Bun.spawn([HOSTD!, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: Bun.file(`${LOGS}/drive.attach${attaches}.stderr`),
	}) as unknown as Subprocess<"pipe", "pipe", "inherit">;
	void read(attach.stdout);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "prune-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(ms).then(() => Promise.reject(new Error(`no welcome within ${ms / 1000} s`)))]);
}
async function call<T = Json>(method: string, params: Json, ms = 60_000): Promise<T> {
	const id = nextId++;
	const p = Promise.withResolvers<Json>();
	pending.set(id, p);
	send({ t: "req", id, method, params });
	const timer = setTimeout(() => p.reject(new Error(`${method}: no answer in ${ms} ms`)), ms);
	try {
		return (await p.promise) as T;
	} finally {
		clearTimeout(timer);
	}
}
async function read(stdout: ReadableStream<Uint8Array>) {
	const dec = new TextDecoder();
	let buf = "";
	for await (const chunk of stdout) {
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
				if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
				else p?.resolve(m.result ?? {});
			}
		}
	}
}
async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined>, everyMs = 500): Promise<T> {
	for (const end = Date.now() + secs * 1000; Date.now() < end; await sleep(everyMs)) {
		const v = await probe();
		if (v !== undefined) return v;
	}
	throw new Error(`${what} within ${secs}s`);
}

const wt = (name: string) => `${SRC}/app-wt/${name}`;
const main = `${SRC}/app`;
const idle = wt("idle");
const pkg = `${idle}/.venv/src/pkg`;
const store = `${SRC}/.pkg-store`;
const outside = `${SRC}/outside`;
const FOLDERS = ["target", "node_modules", "web/node_modules"];
const rows = (r: CleanupReport): CleanupWorktree[] => r.repos.flatMap((x) => x.worktrees);
let holder: Subprocess | undefined;

try {
	await connect();
	const pinger = setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	pinger.unref?.();
	note("info", `attached to ${SESSION}; worktrees in ${SRC}/app-wt`);

	// a: a live omp agent in busy-agent, on the mock.
	const started = await call<Json>(
		"agent.start",
		{ target: { kind: "cwd", cwd: wt("busy-agent"), label: "busy-agent" }, spec: { kind: "omp", name: "prune-lab", model: "mock/lab-1", plan: false, prompt: "PRUNE-LAB: say you are ready" } },
		180_000,
	);
	const agentId = await until("the board never showed the started agent", 120, async () => {
		const st = await call<Json>("state.get", {});
		return (st.agents as Json[]).find((a) => a.id === started.agentId || a.paneId === started.paneId)?.id as string | undefined;
	});
	const answered = await until("the mock never got the agent's prompt", 120, async () =>
		readFileSync(MOCK_LOG!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Json).find((l) => l.marked),
	);
	const agent = await until("the agent's turn never ended", 120, async () => {
		const a = ((await call<Json>("state.get", {})).agents as Json[]).find((x) => x.id === agentId);
		return a && a.state !== "working" ? a : undefined;
	});
	check(true, `a. omp agent ${agent.name} (${agentId}) live in busy-agent, pane ${agent.paneId}, state ${agent.state}; the mock answered its prompt (request #${answered.n})`);

	// b: the report, its sizes and rebuildable folders filled in.
	let report = await call<CleanupReport>("cleanup.worktrees", { refresh: true, waitMs: 15_000, latest: true }, 30_000);
	for (let i = 0; i < 20 && (report.scanning || !rows(report).find((w) => w.path === idle)?.rebuildable); i++) {
		report = await call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 15_000, latest: true }, 30_000);
	}
	const row = (r: CleanupReport, path: string) => rows(r).find((w) => w.path === path);
	const idleRow = row(report, idle);
	check(report.prune === true, "b. the report says the host prunes (prune)");
	const rb = idleRow?.rebuildable;
	check(
		!!rb && rb.bytes >= SHOWN_FROM && rb.folders.map((f) => f.path).sort().join() === "node_modules,target,web/node_modules",
		`b. idle's row: ${rb ? short(rb.bytes) : "nothing"} rebuildable in ${rb?.folders.map((f) => `${f.path}/`).join(", ")} (≥ 100 MB: the row offers Prune)`,
		rb,
	);
	check((row(report, wt("busy-agent"))?.agents ?? 0) >= 1 && !row(report, wt("busy-agent"))?.rebuildable, "b. busy-agent's row: its agent in it, nothing rebuildable measured");
	const sizeBefore = idleRow?.size ?? -1;

	// Before: what du counts, and everything that must stay.
	const [storeBytes, ...duBefore] = du(store, ...FOLDERS.map((f) => `${idle}/${f}`));
	const expected = Object.fromEntries(FOLDERS.map((f, i) => [f, duBefore[i]!]));
	note("info", `du before: store ${bytes(storeBytes!)}; ${FOLDERS.map((f) => `${f}/ ${bytes(expected[f]!)}`).join("; ")}`);
	const keepIdle = snapshot(idle, FOLDERS);
	const keepStore = snapshot(store);
	const keepOutside = snapshot(outside);
	const keepAgentTarget = snapshot(`${wt("busy-agent")}/target`);
	const keepOpenTarget = snapshot(`${wt("busy-open")}/target`);
	const head = git(idle, "rev-parse", "HEAD");
	const status = git(idle, "status", "--porcelain=v1");
	// `git()` trims the output: the first line's leading space with it.
	const changes = status.split("\n").filter(Boolean);
	check(
		idleRow?.dirty === changes.length && changes.length === 4 && changes.some((l) => /^ ?M \.teleflock-pruning\.notes\/todo\.md$/.test(l)),
		`b. idle's row counts all ${idleRow?.dirty} uncommitted changes git status lists, the one to the tracked .teleflock-pruning.notes/todo.md among them`,
		{ dirty: idleRow?.dirty, changes },
	);
	// The clone's own git state, read without refreshing its index (the snapshot covers its files).
	const pkgState = () => `${git(pkg, "rev-parse", "HEAD")} ${git(pkg, "--no-optional-locks", "status", "--porcelain=v1")}`;
	const pkgBefore = pkgState();
	note("info", `the clone in .venv/src/pkg before: ${pkgBefore}`);
	note("info", `idle before: HEAD ${head.slice(0, 12)} on ${git(idle, "branch", "--show-current")}; git status:\n${status.split("\n").map((l) => `           ${l}`).join("\n")}`);
	note("info", `kept entries outside the three folders: ${keepIdle.size} (${[...keepIdle.keys()].filter((k) => !k.includes("/")).join(", ")})`);

	// c: the preview, as the page asks it (rows' paths and repositories), the main checkout too.
	const ask = (paths: string[]) => paths.map((path) => ({ path, repoRoot: row(report, path)?.repoRoot ?? main }));
	const plan1 = await call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: ask([idle, wt("busy-agent"), wt("busy-open"), main]) }, 60_000);
	const items: PlannedWorktree[] = plannedOf(plan1, rows(report));
	const planned = (path: string) => plan1.worktrees.find((p) => p.path === path);
	const pi = planned(idle);
	const folder = (name: string) => pi?.folders.find((f) => f.path === name);
	check(pi?.error === undefined && pi?.folders.map((f) => f.path).sort().join() === "node_modules,target,web/node_modules", `c. idle: exactly ${pi?.folders.map((f) => `${f.path}/ ${bytes(f.bytes)}`).join(", ")}`, pi);
	check(folder("target")?.rebuild === "cargo build" && folder("node_modules")?.rebuild === "bun install" && folder("web/node_modules")?.rebuild === "bun install", "c. …each with what makes it again: cargo build, bun install, bun install (the lockfile above it)");
	check(!!pi?.folders.every((f) => typeof f.id === "string" && /^\d+:\d+$/.test(f.id)), `c. …and its identity (dev:ino): ${pi?.folders.map((f) => f.id).join(", ")}`);
	const blocks = (p: string) => lstatSync(p, { bigint: true }).blocks * 512n;
	const storeOf = (...files: string[]) => Number(files.reduce((n, f) => n + blocks(`${store}/${f}`), 0n));
	check(
		folder("node_modules")?.shared === storeOf("react@18.3.1/index.js", "lodash@4.17.21/lodash.js") && folder("web/node_modules")?.shared === storeOf("vite@6.0.0/client.js"),
		`c. …what stays linked from the package store: node_modules/ ${bytes(folder("node_modules")?.shared ?? 0)}, web/node_modules/ ${bytes(folder("web/node_modules")?.shared ?? 0)}`,
	);
	const why = Object.fromEntries((pi?.kept ?? []).map((k) => [k.path, k.why]));
	check(
		why.build === "git tracks files in it" &&
			why.coverage === "git does not ignore it" &&
			why[".venv"] === "it holds a git checkout (src/pkg)" &&
			why.venv === "it holds a Mercurial checkout (src/hgpkg)",
		`c. what stays and why: ${(pi?.kept ?? []).map((k) => `${k.path}/ (${k.why})`).join(", ")}`,
		pi?.kept,
	);
	const named = [...(pi?.folders ?? []).map((f) => f.path), ...(pi?.kept ?? []).map((k) => k.path)];
	check(!named.some((n) => [".env", "dist", "src", "build/generated.o", "notes.md"].includes(n)), "c. .env, the dist symlink, src/ and the files beside them are never named");
	const busyAgent = planned(wt("busy-agent"));
	check(busyAgent?.error?.code === "busy" && busyAgent.error.message.includes("agent prune-lab is in it") && busyAgent.folders.length === 0, `c. busy-agent refused: ${busyAgent?.error?.message.slice(wt("busy-agent").length + 2)}`, busyAgent?.error);
	check(planned(main)?.error?.code === "not_git_repo", `c. the main checkout: ${planned(main)?.error?.message}`);
	const openPlan1 = planned(wt("busy-open"));
	check(openPlan1?.error === undefined && openPlan1?.folders.map((f) => f.path).join() === "target", `c. busy-open offered (nothing holds it yet): target/ ${bytes(openPlan1?.folders[0]?.bytes ?? 0)}`);
	const totals = planTotals(items, new Set());
	check(totals.worktrees === 2 && totals.folders === 4 && totals.refused === 2, `c. the dialog: ${totals.folders} folders in ${totals.worktrees} worktrees, ${short(totals.bytes)}, ${totals.refused} left out`, totals);

	// d: a process outside busy-open holds a file in its target/ open.
	const held = `${wt("busy-open")}/target/debug/build.log`;
	holder = Bun.spawn(["bash", "-c", 'exec 3<"$1"; exec sleep 600', "holder", held], { cwd: ROOT, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const hpid = holder.pid;
	await until("the holder never opened the file", 10, async () => {
		try {
			return readlinkSync(`/proc/${hpid}/fd/3`) === held && readFileSync(`/proc/${hpid}/comm`, "utf8").trim() === "sleep" ? true : undefined;
		} catch {
			return undefined;
		}
	}, 50);
	note("info", `sleep (pid ${hpid}), working in ${ROOT}, holds ${held.slice(SRC!.length + 1)} open`);
	const plan2 = await call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: ask([wt("busy-open")]) }, 60_000);
	const e2 = plan2.worktrees[0]?.error;
	check(e2?.code === "busy" && e2.message.includes(`sleep (pid ${hpid}) has files in target open`), `d. asked again, busy-open is refused: ${e2?.message.slice(wt("busy-open").length + 2)}`, e2);

	// e: Prune as the dialog sends it: the first preview, every folder ticked.
	const targets = pruneTargets(items, new Set());
	check(targets.map((t) => t.path).join() === `${idle},${wt("busy-open")}`, `e. the dialog prunes ${targets.map((t) => `${t.path.slice(SRC!.length + 1)} (${t.folders.map((f) => `${f.path}/`).join(", ")})`).join(" and ")}`);
	const begun = await call<CleanupPruneStatus>("cleanup.prune", { worktrees: targets, waitMs: 0 });
	let run: CleanupPruneRun | undefined = begun.run;
	const seen: string[] = [];
	while (run && run.finishedAt === undefined) {
		const t = runTotals(run);
		seen.push(`${runTitle(run, short)} (${t.done}/${t.of} folders${t.current ? `, deleting ${t.current.folder}/ of ${t.current.worktree.slice(SRC!.length + 1)}` : ""})`);
		await sleep(500);
		run = (await call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 0 })).run;
	}
	if (!run) throw new Error("the prune has no run");
	for (const s of seen) note("info", `followed: ${s}`);
	note("info", `ended: ${runTitle(run, short)} in ${(run.finishedAt ?? 0) - run.startedAt} ms`);
	const wi = run.worktrees.find((w) => w.path === idle);
	const wo = run.worktrees.find((w) => w.path === wt("busy-open"));
	check(wi?.state === "done" && wi.folders.every((f) => f.state === "done" && f.left === 0) && FOLDERS.every((f) => !existsSync(`${idle}/${f}`)), `e. idle: ${wi?.folders.map((f) => `${f.path}/ ${f.state}`).join(", ")}; the folders are gone`, wi);
	check(
		wo?.state === "kept" && wo.error?.code === "busy" && wo.error.message.includes(`sleep (pid ${hpid}) has files in target open`) && wo.folders.every((f) => f.state === "kept") && wo.freed === 0,
		`e. busy-open left as it was, checked right before: ${wo?.error?.message.slice(wt("busy-open").length + 2)}`,
		wo,
	);

	// f: the freed bytes.
	for (const f of FOLDERS) {
		const r = wi?.folders.find((x) => x.path === f);
		const p = folder(f)?.bytes;
		check(r?.freed === p && p === expected[f], `f. ${f}/: freed ${bytes(r?.freed ?? -1)} = planned ${bytes(p ?? -1)} = du before ${bytes(expected[f]!)}`);
	}
	const sum = FOLDERS.reduce((n, f) => n + expected[f]!, 0);
	check(wi?.freed === sum && run.freed === sum, `f. idle freed ${bytes(wi?.freed ?? -1)}, the run ${bytes(run.freed)}: the folders' sum (planned for both worktrees: ${bytes(run.planned)})`);

	// g: what stays.
	const diff = same(keepIdle, snapshot(idle, FOLDERS));
	check(
		diff.length === 0,
		`g. idle: all ${keepIdle.size} entries outside the three folders as they were (.env, build/keep.txt tracked, build/generated.o ignored, coverage/, dist -> outside, .venv/ with the clone in src/pkg, venv/ with the Mercurial checkout in src/hgpkg, notes.md, src/main.rs and .teleflock-pruning.notes/todo.md changed)`,
		diff.slice(0, 10),
	);
	check(pkgState() === pkgBefore && pkgBefore.endsWith(" M pkg.py"), `g. the clone in .venv/src/pkg: its HEAD and its uncommitted change as they were (${pkgState()})`);
	check(readFileSync(`${idle}/.env`, "utf8") === "SECRET=lab-secret-123\n" && readlinkSync(`${idle}/dist`) === `${outside}/dist`, "g. ….env's secret and the dist symlink checked once more");
	check(git(idle, "rev-parse", "HEAD") === head && git(idle, "branch", "--show-current") === "lab/idle" && git(idle, "status", "--porcelain=v1") === status, "g. idle's HEAD, its branch lab/idle and its uncommitted changes (git status) as they were");
	check(git(main, "worktree", "list", "--porcelain").includes(`worktree ${idle}\nHEAD ${head}\nbranch refs/heads/lab/idle`), "g. idle is still a registered worktree of app");
	check(same(keepStore, snapshot(store)).length === 0 && same(keepOutside, snapshot(outside)).length === 0, "g. the package store's files and what the symlinks pointed to (outside/linked-dep, outside/dist) as they were");
	const links = ["react@18.3.1/index.js", "lodash@4.17.21/lodash.js", "vite@6.0.0/client.js"].map((f) => lstatSync(`${store}/${f}`).nlink);
	check(links.every((n) => n === 1), `g. …the store's files lost only the worktree's links (link counts now ${links.join(", ")})`);
	check(same(keepAgentTarget, snapshot(`${wt("busy-agent")}/target`)).length === 0 && same(keepOpenTarget, snapshot(`${wt("busy-open")}/target`)).length === 0, "g. busy-agent's and busy-open's target/ whole");
	check(((await call<Json>("state.get", {})).agents as Json[]).some((a) => a.id === agentId), `g. the agent ${agentId} is still on the board`);

	// h: the row.
	const after = await call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 0, latest: true });
	const pr = row(after, idle);
	const line = pr?.pruned ? `Pruned ${short(pr.pruned.bytes)} ${ago(Date.now() - pr.pruned.at)} · ${prunedLine(pr.pruned)}` : "nothing";
	check(
		pr?.pruned?.bytes === sum && prunedLine(pr.pruned) === "the next build or install makes target/, node_modules/ and web/node_modules/ again (cargo build, bun install)" && !pr.rebuildable,
		`h. the row: "${line}"`,
		pr?.pruned,
	);
	check(pr?.size === sizeBefore - sum, `h. …its size ${bytes(sizeBefore)} → ${bytes(pr?.size ?? -1)}, down by the freed bytes`);
	let rescan = await call<CleanupReport>("cleanup.worktrees", { refresh: true, waitMs: 15_000, latest: true }, 30_000);
	for (let i = 0; rescan.scanning && i < 20; i++) rescan = await call<CleanupReport>("cleanup.worktrees", { refresh: false, waitMs: 15_000, latest: true }, 30_000);
	const rr = row(rescan, idle);
	const sharedBytes = FOLDERS.reduce((n, f) => n + (folder(f)?.shared ?? 0), 0);
	check(rr?.pruned?.bytes === sum && prunedLine(rr.pruned) === prunedLine(pr!.pruned!) && !rr.rebuildable, "h. after a Rescan: still pruned (its folders are still gone), nothing rebuildable");
	check(rr?.size === sizeBefore - sum - sharedBytes, `h. …its measured size ${bytes(rr?.size ?? -1)}: down by the freed bytes and the ${bytes(sharedBytes)} of store files it linked`);

	// i: the process lets go.
	const cmd = readFileSync(`/proc/${hpid}/cmdline`, "utf8");
	if (cmd !== "sleep\u0000600\u0000") throw new Error(`pid ${hpid} is no longer the holder: ${JSON.stringify(cmd)}`);
	holder.kill("SIGTERM");
	await holder.exited;
	holder = undefined;
	const plan3 = await call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: ask([wt("busy-open")]) }, 60_000);
	check(plan3.worktrees[0]?.error === undefined && plan3.worktrees[0]?.folders.map((f) => f.path).join() === "target", "i. once it let go, the preview offers busy-open's target/ again");
	// A Mercurial checkout cloned into its target/ after that preview (its .hg made by hand): kept whole at the prune.
	const hgdep = `${wt("busy-open")}/target/hgdep`;
	mkdirSync(`${hgdep}/.hg/store`, { recursive: true });
	writeFileSync(`${hgdep}/.hg/requires`, "revlogv1\nstore\n");
	writeFileSync(`${hgdep}/hgdep.py`, "VERSION = 2  # uncommitted\n");
	const hgStarted = (await call<CleanupPruneStatus>("cleanup.prune", { worktrees: pruneTargets(plannedOf(plan3, rows(report)), new Set()), waitMs: 0 })).run?.startedAt;
	const hgRun = await until("busy-open's prune ended", 60, async () => {
		const run = (await call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 2_000 }, 10_000)).run;
		return run?.startedAt === hgStarted && run?.finishedAt !== undefined ? run : undefined;
	});
	const hf = hgRun.worktrees[0]?.folders[0];
	check(
		hf?.state === "done" &&
			hf.left === 1 &&
			hf.note === "target/hgdep is a Mercurial checkout" &&
			readFileSync(`${hgdep}/hgdep.py`, "utf8") === "VERSION = 2  # uncommitted\n" &&
			existsSync(`${hgdep}/.hg/requires`) &&
			!existsSync(`${wt("busy-open")}/target/debug`),
		`i. …and a Mercurial checkout cloned into its target/ since stays whole at the prune with its uncommitted change ("${hf?.note}") while the rest went (${bytes(hf?.freed ?? 0)})`,
		hf,
	);

	// j: Stop, midway through slow's first folder.
	const slow = wt("slow");
	const ledgerFile = `${L.HOSTD_HOME}/pruning.json`;
	const recorded = (): Json[] => (existsSync(ledgerFile) ? (JSON.parse(readFileSync(ledgerFile, "utf8")).aside ?? []) : []);
	const askStatus = () => call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 0 });
	/** Prunes `folders` of slow as the preview names them and waits until `first` is being deleted, a few hundred entries in; `bytes`: what the preview planned for it. */
	const pruneSlow = async (folders: string[]) => {
		const plan = await call<CleanupPrunePlan>("cleanup.prunePlan", { worktrees: ask([slow]) }, 60_000);
		const targets = pruneTargets(plannedOf(plan, rows(report)), new Set()).map((t) => ({ ...t, folders: t.folders.filter((f) => folders.includes(f.path)) }));
		check(targets[0]?.folders.length === folders.length, `j/k. slow's preview offers ${folders.map((f) => `${f}/`).join(", ")}`, plan.worktrees[0]);
		await call("cleanup.prune", { worktrees: targets, waitMs: 0 });
		const first = targets[0]!.folders[0]!.path;
		const going = await until(`${first}/ of slow being deleted`, 60, async () => {
			const run = (await askStatus()).run;
			const f = run?.worktrees[0]?.folders.find((x) => x.path === first);
			return f?.state === "pruning" && f.freed > 0 ? run : undefined;
		}, 100);
		note("info", `slow: ${runTitle(going, short)}, ${first}/ being deleted`);
		return { first, bytes: targets[0]!.folders[0]!.bytes };
	};
	const [firstFolder, secondFolder] = ["node_modules", "target"];
	const keepSecond = snapshot(`${slow}/${secondFolder}`);
	const { first: stopping, bytes: stoppingBytes } = await pruneSlow([firstFolder, secondFolder]);
	const other = stopping === firstFolder ? secondFolder : firstFolder;
	const keepOther = stopping === firstFolder ? keepSecond : snapshot(`${slow}/${other}`);
	const asked = (await call<CleanupPruneStatus>("cleanup.pruneCancel", { waitMs: 0 }, 30_000)).run;
	check(!!asked?.stopped, `j. Stop is said at once: ${asked?.finishedAt === undefined ? `"${runTitle(asked!, short)}" while ${stopping}/ stops` : "the run had ended already"}`, asked);
	const stopped = await call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 15_000 }, 30_000);
	const sr = stopped.run;
	const sf = (p: string) => sr?.worktrees[0]?.folders.find((f) => f.path === p);
	check(
		!!sr?.stopped && sr.finishedAt !== undefined && sf(stopping)?.state === "stopped" && (sf(stopping)?.freed ?? 0) > 0 && sf(other)?.state === "kept",
		`j. Stop: "${runTitle(sr!, short)}"; ${stopping}/ ${sf(stopping)?.state} after ${bytes(sf(stopping)?.freed ?? 0)} ("${sf(stopping)?.note}"), ${other}/ ${sf(other)?.state} ("${sf(other)?.note}")`,
		sr,
	);
	const [left] = stopped.leftovers ?? [];
	check((stopped.leftovers ?? []).length === 1 && left?.worktree === slow && left.path === stopping && left.name.startsWith(`.teleflock-pruning.${stopping}.`), `j. listed as left: ${left?.path}/ as ${left?.name}`, stopped.leftovers);
	check(left?.bytes === stoppingBytes - (sf(stopping)?.freed ?? 0), `j. …at what is left of it: ${bytes(left?.bytes ?? 0)} = planned ${bytes(stoppingBytes)} less the ${bytes(sf(stopping)?.freed ?? 0)} gone`, left);
	const waiting = left ? readdirSync(`${slow}/${left.name}`, { recursive: true }).length : 0;
	check(!existsSync(`${slow}/${stopping}`) && waiting > 0, `j. its old name is free; ${waiting} entries of it wait as ${left?.name}`);
	check(recorded().length === 1 && recorded()[0]?.name === left?.name, `j. recorded in ${ledgerFile.slice(ROOT!.length + 1)} before anything went`, recorded());
	check(same(keepOther, snapshot(`${slow}/${other}`)).length === 0, `j. ${other}/, not started, is as it was`);
	// What `git status` says of slow now, and what Delete all's plan of it counts as the user's.
	const slowChanges = () => git(slow, "status", "--porcelain=v1").split("\n").filter(Boolean);
	const slowDirty = async () => (await call<CleanupPlan>("cleanup.plan", { worktrees: ask([slow]) })).worktrees[0]?.worktree?.dirty;
	const waitingChanges = slowChanges();
	const waitingDirty = await slowDirty();
	check(
		waitingChanges.length === 2 && waitingChanges.includes(`?? ${left?.name}/`) && waitingChanges.includes("?? .teleflock-pruning.stray.0badc0de/") && waitingDirty === 1,
		`j. while it waits, git status lists it and the folder only named like one (${waitingChanges.join(", ")}); Delete all's plan of slow counts ${waitingDirty} uncommitted change: the ledger's folder is no change of the user's, the other one is`,
		{ waitingChanges, waitingDirty },
	);
	await call("cleanup.pruneLeftovers", { names: [left?.name], waitMs: 0 });
	const removed = await until("the leftover removed", 60, async () => {
		const s = await call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 2_000 }, 10_000);
		return s.run?.leftovers && s.run.finishedAt !== undefined ? s : undefined;
	});
	const rf = removed.run?.worktrees[0]?.folders[0];
	check(rf?.state === "done" && rf.path === stopping && !existsSync(`${slow}/${left?.name}`) && !(removed.leftovers ?? []).length && !recorded().length, `j. Remove what is left: ${bytes(rf?.freed ?? 0)} freed, nothing listed or recorded`, removed);
	check(removed.run?.planned === left?.bytes && rf?.freed === left?.bytes, `j. …planned as listed and freed in full: ${bytes(removed.run?.planned ?? 0)}`, removed.run);

	// k: tf-hostd killed midway through slow's other folder, and started again.
	const keepTheRest = snapshot(slow, [other]);
	const { first: dying, bytes: dyingBytes } = await pruneSlow([other]);
	const before = (await askStatus()).run!;
	const pidFile = `${LOGS}/hostd.pid`;
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\u0000");
	if (argv[0] !== HOSTD || !argv.includes("daemon")) throw new Error(`pid ${pid} is not the lab's tf-hostd: ${JSON.stringify(argv)}`);
	process.kill(pid, "SIGKILL");
	// Gone, or a zombie its new parent has not reaped yet.
	await until("the killed tf-hostd gone", 10, async () => (!existsSync(`/proc/${pid}`) || readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z") ? true : undefined), 50);
	note("info", `killed tf-hostd (pid ${pid}) while ${dying}/ of slow was being deleted: ${runTitle(before, short)}`);
	const daemon = Bun.spawn(["setsid", "env", "TF_HOSTD_PRUNE_PAUSE_MS=40", HOSTD!, "--relay-port", RELAY_PORT!, "daemon"], { stdin: "ignore", stdout: "ignore", stderr: Bun.file(`${LOGS}/hostd2.stderr`) });
	daemon.unref();
	await Bun.write(pidFile, `${daemon.pid}\n`);
	await until("the new tf-hostd answering", 60, async () => {
		try {
			await connect(5_000);
			return true;
		} catch {
			attach.kill();
			return undefined;
		}
	});
	const restarted = await askStatus();
	const [aside] = restarted.leftovers ?? [];
	check(
		restarted.run === undefined && (restarted.leftovers ?? []).length === 1 && aside?.path === dying && aside.name.startsWith(`.teleflock-pruning.${dying}.`),
		`k. started again (pid ${daemon.pid}): no run; listed from its ledger: ${aside?.path}/ as ${aside?.name}`,
		restarted,
	);
	check(!existsSync(`${slow}/${dying}`) && !!aside && existsSync(`${slow}/${aside.name}`), `k. ${dying}/'s old name is free, what is left waits set aside`);
	const restartedDirty = await slowDirty();
	check(
		restartedDirty === 1 && slowChanges().includes(`?? ${aside?.name}/`),
		`k. Delete all's plan of slow counts ${restartedDirty} uncommitted change: the new tf-hostd knows the folder set aside from its ledger, and only it`,
		{ restartedDirty, changes: slowChanges() },
	);
	const log = readFileSync(`${L.HOSTD_HOME}/hostd.log`, "utf8");
	check(log.includes("an earlier prune stopped midway and left") && log.includes(aside?.name ?? "\u0000"), "k. the new tf-hostd logged it at start");
	// The page saw the run going, then the new tf-hostd answered without it.
	const view = pruneAnswered(pruneAnswered(NO_PRUNE, { run: before }, Date.now()), restarted, Date.now());
	check(
		view.interrupted === true && view.run?.startedAt === before.startedAt && view.ended === 1 && view.leftovers.map((l) => l.name).join() === aside?.name,
		`k. the app's run logic: the prune stopped when the host restarted ("${runTitle(view.run!, short)}" as last seen), with what is left to remove`,
		view,
	);
	await call("cleanup.pruneLeftovers", { names: [aside?.name], waitMs: 0 });
	const gone = await until("the leftover removed", 60, async () => {
		const s = await call<CleanupPruneStatus>("cleanup.pruneStatus", { waitMs: 2_000 }, 10_000);
		return s.run?.leftovers && s.run.finishedAt !== undefined ? s : undefined;
	});
	const gf = gone.run?.worktrees[0]?.folders[0];
	check(gf?.state === "done" && !existsSync(`${slow}/${aside?.name}`) && !(gone.leftovers ?? []).length && !recorded().length, "k. Remove what is left: gone, nothing listed or recorded");
	// Written every 2 s while it went: listed at most at what the preview planned, at least at what was left.
	check(!!aside && aside.bytes <= dyingBytes && aside.bytes >= (gf?.freed ?? Infinity), `k. listed at ${bytes(aside?.bytes ?? 0)}: no more than planned (${bytes(dyingBytes)}), no less than what was left (${bytes(gf?.freed ?? 0)})`, { aside, gf });
	check(same(keepTheRest, snapshot(slow, [other])).length === 0, "k. everything else in slow is as it was");

	// l: Delete all of notes, its only change under the tracked .teleflock-pruning.notes/.
	const notes = wt("notes");
	const removeAll = (d: Doomed) =>
		call("cleanup.remove", { path: notes, force: true, trust: false, forget: false, expect: expectForAll(d.worktree), discard: discardOf(d) }).then(
			() => "removed",
			(e: Error & { code?: string }) => `${e.code}: ${e.message}`,
		);
	const confirmed = planDeleteAll(await call<CleanupPlan>("cleanup.plan", { worktrees: ask([notes]) }));
	const doomed = confirmed.items[0];
	check(
		doomed?.worktree.dirty === 1 && confirmed.totals.dirty === 1 && doomed.losses.some((l) => l.kind === "dirty"),
		`l. Delete all's plan of notes: ${doomed?.worktree.dirty} uncommitted change (the tracked .teleflock-pruning.notes/todo.md's), confirmed as lost`,
		confirmed,
	);
	writeFileSync(`${notes}/.teleflock-pruning.notes/later.md`, "one more, after the confirm\n");
	const refusedNotes = doomed ? await removeAll(doomed) : "no plan";
	check(
		refusedNotes.startsWith("worktree_changed") && refusedNotes.includes("2 uncommitted changes now (1 when you confirmed)") && existsSync(`${notes}/.teleflock-pruning.notes/later.md`),
		`l. one more change there since: refused, nothing deleted (${refusedNotes})`,
	);
	const again = planDeleteAll(await call<CleanupPlan>("cleanup.plan", { worktrees: ask([notes]) })).items[0];
	const deletedNotes = again ? await removeAll(again) : "no plan";
	check(
		deletedNotes === "removed" && again?.worktree.dirty === 2 && !existsSync(notes) && !git(main, "worktree", "list", "--porcelain").includes(`worktree ${notes}\n`) && git(main, "branch", "--list", "lab/notes") !== "",
		`l. confirmed again with ${again?.worktree.dirty} changes: deleted, git lists it no more, its branch lab/notes kept (${deletedNotes})`,
	);
} catch (e) {
	failures.push(String(e));
	note("ERROR", String(e));
} finally {
	if (holder) holder.kill("SIGKILL");
	out(failures.length ? `\n${failures.length} check(s) failed` : "\nevery check held");
	attach.kill();
	process.exit(failures.length ? 2 : 0);
}
