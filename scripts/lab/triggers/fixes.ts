#!/usr/bin/env bun
/**
 * Automation triggers lab, the review's fixes end to end (architecture §3.11 "GitHub watch", "Event runs", "Security"):
 * plays the TeleFlock app against the lab tf-hostd (`tf-hostd attach`) and GitHub through the fake gh (setup.sh), on a
 * real herdr, git and omp (mock provider), and checks:
 *
 *   1. who starts a run: on the public lab/repo, a stranger's pull request (author_association NONE, from a fork)
 *      starts no run of an automation whose trigger takes the app's default authors (people with write access, as
 *      GitHub's permission check says: `collaborators/<login>/permission`), and runs one that takes anyone's
 *      ("Anyone"), whose prompt marks it untrusted code without a `gh pr checkout`; the host reports the repository
 *      public, which with an "Anyone" trigger is the app's warning state (`openPublicRepos`); a maintainer's pull
 *      request starts both, while an organization member who may only read and a triage collaborator start only
 *      "Anyone";
 *   5. issues answering 410 (turned off) never stop pull requests: the automation's watch carries the issues
 *      error, and a new pull request still starts its run; checks of unchanged lists are answered 304;
 *   2. a pull request's base comes from the remote that is its repository: in a clone whose `origin` is a fork and
 *      whose `upstream` is lab/repo (local bare repositories behind `url.<path>.insteadOf`), the run's worktree
 *      starts at upstream's `release-2`, not at the fork's branch of that name.
 *
 * Usage: scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/triggers/fixes.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Log: <LOGS>/fixes-<time>.log. Exit 0 when every check held, 2 when one failed, 1 on an error.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, SESSION, RELAY_PORT, WORK, HOSTD_HOME, LOGS, GH_DATA, GH_LOG, OMP_AGENT } = L as Record<string, string>;
if (!HOSTD || !HOSTD_HOME?.startsWith("/tmp/") || !WORK?.startsWith("/tmp/") || !GH_DATA?.startsWith("/tmp/") || !LOGS?.startsWith("/tmp/")) {
	console.error("fixes: need --lab-env of a lab under /tmp (setup.sh writes it)");
	process.exit(1);
}
if (process.env.TF_HOSTD_HOME !== HOSTD_HOME) {
	console.error(`fixes: run me through scripts/lab/run (TF_HOSTD_HOME is ${process.env.TF_HOSTD_HOME}, the lab's is ${HOSTD_HOME})`);
	process.exit(1);
}
const ROOT = LOGS.replace(/\/logs$/, "");

const logFile = `${LOGS}/fixes-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const t0 = Date.now();
const failures: string[] = [];
function note(kind: string, text: string): void {
	const line = `${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(7)} ${text}`;
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
function check(ok: boolean, what: string, detail?: unknown): boolean {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
	return ok;
}
async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | undefined | false | null>): Promise<T | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) {
			note("wait", `timed out after ${(ms / 1000).toFixed(0)}s waiting for ${what}`);
			return undefined;
		}
		await sleep(1000);
	}
}

// ── link to tf-hostd ───────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/fixes.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
let nextId = 1;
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
			else if (m.t === "res") {
				const p = pending.get(m.id);
				pending.delete(m.id);
				if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`));
				else p?.resolve(m.result);
			}
		}
	}
})();

// ── GitHub, as the fake gh plays it ────────────────────────────────────────────────────────────
const REPO = "lab/repo";
/** The app's default: people GitHub's permission check says may push (the fake gh: `permissions.json`). */
const WRITE_ACCESS = ["writeAccess"];
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
const user = (login: string) => ({ login, id: login.length * 1000 + login.charCodeAt(0), type: "User", html_url: `https://github.com/${login}` });
/** An open pull request as `GET /repos/lab/repo/pulls` lists it; `fork`: the repository its head is in. */
function pr(number: number, author: string, association: string, o: { at: number; ref?: string; fork?: string }): Json {
	const ref = o.ref ?? `feature-${number}`;
	const head = o.fork ?? REPO;
	return {
		url: `https://api.github.com/repos/${REPO}/pulls/${number}`,
		id: 9000 + number,
		html_url: `https://github.com/${REPO}/pull/${number}`,
		number,
		state: "open",
		title: `Lab change ${number}`,
		user: user(author),
		body: `What change ${number} does.`,
		created_at: iso(o.at),
		updated_at: iso(o.at),
		closed_at: null,
		merged_at: null,
		assignees: [],
		requested_reviewers: [],
		requested_teams: [],
		labels: [],
		draft: false,
		head: { label: `${head.split("/")[0]}:${ref}`, ref, sha: number.toString(16).padStart(40, "0"), repo: { full_name: head, fork: head !== REPO } },
		base: { label: "lab:main", ref: "main", sha: "f".repeat(40), repo: { full_name: REPO } },
		author_association: association,
	};
}
const pulls = new Map<number, Json>();
function writePulls(): void {
	const tmp = `${GH_DATA}/pulls.json.tmp`;
	writeFileSync(tmp, `${JSON.stringify([...pulls.values()], null, 1)}\n`);
	renameSync(tmp, `${GH_DATA}/pulls.json`);
}
const ghLog = (): string[] => (existsSync(GH_LOG!) ? readFileSync(GH_LOG!, "utf8").split("\n").filter(Boolean) : []);

// ── omp sessions: an agent's first prompt ──────────────────────────────────────────────────────
function textOf(c: unknown): string {
	if (typeof c === "string") return c;
	if (Array.isArray(c)) return c.map((p: Json) => (p?.type === "text" ? p.text : "")).join("");
	return "";
}
function firstPrompt(cwd?: string): string | undefined {
	if (!cwd) return undefined;
	for (const rel of new Bun.Glob("sessions/**/*.jsonl").scanSync({ cwd: OMP_AGENT!, onlyFiles: true })) {
		const entries: Json[] = [];
		for (const line of readFileSync(`${OMP_AGENT}/${rel}`, "utf8").split("\n")) {
			try {
				entries.push(JSON.parse(line));
			} catch {}
		}
		if (entries.find((e) => e.type === "session")?.cwd !== cwd) continue;
		const first = entries.find((e) => e.type === "message" && e.message?.role === "user");
		if (first) return textOf(first.message.content);
	}
	return undefined;
}

function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} in ${cwd}: ${p.stderr.toString().trim()}`);
	return p.stdout.toString().trim();
}

const pick = (r?: Json) => r && { trigger: r.trigger, status: r.status, branch: r.branch, path: r.path, error: r.error, number: r.event?.number, summary: r.event?.summary };
const draftOf = (name: string, triggers: Json[], cwd = WORK!): Json => ({ name, enabled: true, schedule: "", triggers, cwd, worktree: true, worktreeMode: "perRun", prompt: "Review this pull request.", plan: false, catchUp: false });
const prTrigger = (authors?: string[]): Json => ({ kind: "github", repo: REPO, event: "pullRequest", actions: ["opened"], filters: [], ...(authors ? { authors } : {}) });

async function state(id: string): Promise<{ a: Json; runs: Json[] }> {
	const l = await call("automation.list");
	return { a: (l.automations ?? []).find((x: Json) => x.id === id) ?? {}, runs: (l.runs ?? []).filter((r: Json) => r.automationId === id) };
}
const watchOf = (a: Json): Json | undefined => (a.watches ?? []).find((w: Json) => w.repo === REPO);
async function pause(saved: Json): Promise<void> {
	await call("automation.save", { ...draftOf(saved.name, saved.triggers, saved.cwd), id: saved.id, enabled: false });
}
/** The automation's run for pull request `n`, once it is recorded. */
const runFor = (id: string, n: number, ms: number) => waitFor(`a run of ${id} for #${n}`, ms, async () => (await state(id)).runs.find((r) => r.event?.number === n));

async function main(): Promise<number> {
	note("setup", `fixes lab: hostd ${HOSTD}, session ${SESSION}, repo ${WORK}, gh ${GH_DATA}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "triggers-fixes" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000).unref?.();

	// ── 1. who starts a run ──
	pulls.set(30, pr(30, "alice", "MEMBER", { at: Date.now() - 3_600_000 }));
	writePulls();
	// GitHub's permission check, as the fake gh answers it: alice maintains the repository; mallory is a member of
	// its organization and rex a collaborator, but they may only read and triage it.
	writeFileSync(`${GH_DATA}/permissions.json`, JSON.stringify({ alice: "maintain", mallory: "read", rex: "triage" }));
	const members = await call("automation.save", draftOf("Write access", [prTrigger(WRITE_ACCESS)]));
	const anyone = await call("automation.save", draftOf("Anyone", [prTrigger()]));
	note("save", `${members.id} ${JSON.stringify(members.triggers)}; ${anyone.id} ${JSON.stringify(anyone.triggers)}`);
	const checked = await waitFor("the first check of lab/repo", 90_000, async () => {
		const w = watchOf((await state(anyone.id)).a);
		return w?.checkedAt && w.public !== undefined && w;
	});
	check(checked?.public === true && !checked?.error, "1. the watch read lab/repo as public, its check without error", checked);
	const listedAnyone = (await state(anyone.id)).a;
	const listedMembers = (await state(members.id)).a;
	const warns = (a: Json) => (a.triggers ?? []).some((t: Json) => t.kind === "github" && t.event !== "release" && !(t.authors?.length) && watchOf(a)?.public === true);
	check(warns(listedAnyone) && !warns(listedMembers), "1. the app's warning state: the Anyone trigger on a public repository warns, the write-access one doesn't", {
		anyone: listedAnyone.triggers,
		members: listedMembers.triggers,
		watch: watchOf(listedAnyone),
	});
	const at1 = Date.now() + 2_000;
	pulls.set(31, pr(31, "stranger", "NONE", { at: at1, fork: "stranger/repo" }));
	pulls.set(32, pr(32, "alice", "MEMBER", { at: at1 + 1_000 }));
	pulls.set(35, pr(35, "mallory", "MEMBER", { at: at1 + 2_000 }));
	pulls.set(36, pr(36, "rex", "COLLABORATOR", { at: at1 + 3_000 }));
	writePulls();
	note("github", "#31 by stranger (NONE, a fork); #32 by alice (MEMBER, maintain); #35 by mallory (MEMBER, read); #36 by rex (COLLABORATOR, triage)");
	const anyone31 = await runFor(anyone.id, 31, 150_000);
	const anyone32 = await runFor(anyone.id, 32, 60_000);
	const members32 = await runFor(members.id, 32, 60_000);
	await sleep(5_000);
	const membersRuns = (await state(members.id)).runs;
	check(anyone31?.status === "started" && anyone31?.trigger === "github", "1. the stranger's pull request runs the Anyone automation", pick(anyone31));
	check(!membersRuns.some((r) => r.event?.number === 31), "1. …and starts no run of the write-access one", membersRuns.map(pick));
	check(members32?.status === "started" && anyone32?.status === "started", "1. the maintainer's pull request starts both", [pick(members32), pick(anyone32)]);
	const anyone36 = await runFor(anyone.id, 36, 60_000);
	await sleep(3_000);
	const writeRuns = (await state(members.id)).runs.map((r) => r.event?.number);
	check(
		!!anyone36 && !writeRuns.includes(35) && !writeRuns.includes(36),
		"1. an organization member who may only read, and a triage collaborator, start no write-access run (Anyone's do)",
		{ writeRuns, anyone36: pick(anyone36) },
	);
	const asked = ghLog().filter((l) => /collaborators\/(alice|mallory|rex)\/permission/.test(l)).map((l) => l.replace(/^.* status=(\S+).* args=.*collaborators\/(\S+)\/permission$/, "$2:$1"));
	note("gh", `permission checks: ${asked.join(", ")}`);
	check(["alice", "mallory", "rex"].every((l) => asked.some((a) => a.startsWith(`${l}:200`))), "1. each author's write access came from GitHub's permission check", asked);
	const prompt31 = await waitFor("the first prompt of the stranger's run", 60_000, async () => firstPrompt(anyone31?.path));
	check(
		!!prompt31?.includes("Untrusted code: its changes come from a fork") && !!prompt31?.includes("no association with the repository") && !prompt31?.includes("gh pr checkout"),
		"1. its prompt: untrusted code from a fork, the author's association, no `gh pr checkout`",
		prompt31?.slice(prompt31.indexOf("<automation-event")),
	);
	await pause(members);
	await pause(anyone);

	// ── 5. issues answering 410 never stop pull requests ──
	writeFileSync(`${GH_DATA}/FAIL.issues`, "410 Issues are disabled for this repo\n");
	const both = await call(
		"automation.save",
		draftOf("Both kinds", [{ kind: "github", repo: REPO, event: "issue", actions: [], filters: [], authors: WRITE_ACCESS }, prTrigger(WRITE_ACCESS)]),
	);
	const failing = await waitFor("the issues error on its watch", 90_000, async () => {
		const w = watchOf((await state(both.id)).a);
		return w?.error?.includes("Issues are disabled") && w;
	});
	check(!!failing, "5. its watch reports issues turned off (HTTP 410)", failing);
	const at5 = Date.now() + 2_000;
	pulls.set(33, pr(33, "alice", "MEMBER", { at: at5 }));
	writePulls();
	note("github", "#33 opened by alice while issues answer 410");
	const both33 = await runFor(both.id, 33, 150_000);
	check(both33?.status === "started", "5. a new pull request still starts its run", pick(both33));
	const after = watchOf((await state(both.id)).a);
	check(!!after?.error?.includes("Issues are disabled"), "5. the issues error stays on its watch meanwhile", after);
	const calls = ghLog().filter((l) => l.includes(" args=api --hostname github.com --include"));
	const issues410 = calls.filter((l) => l.includes("/issues?") && l.includes("status=410"));
	const pullsOk = calls.filter((l) => l.includes("/pulls?") && /status=(200|304) exit=0/.test(l));
	note("gh", `${issues410.length} issues calls answered 410, ${pullsOk.length} pulls calls 200/304`);
	check(issues410.length > 0 && pullsOk.length > 0, "5. gh: issues kept answering 410 while pull requests were listed");
	rmSync(`${GH_DATA}/FAIL.issues`);
	await pause(both);

	// ── 2. the base comes from the remote that is the pull request's repository ──
	const remotes = `${ROOT}/remotes`;
	mkdirSync(remotes, { recursive: true });
	git(ROOT, "init", "-q", "--bare", "-b", "main", `${remotes}/lab-repo.git`);
	git(ROOT, "init", "-q", "--bare", "-b", "main", `${remotes}/fork-repo.git`);
	const seed = `${ROOT}/work/seed`;
	git(ROOT, "init", "-q", "-b", "main", seed);
	git(seed, "config", "user.name", "lab");
	git(seed, "config", "user.email", "lab@example.invalid");
	writeFileSync(`${seed}/README.md`, "# lab/repo\n");
	git(seed, "add", "-A");
	git(seed, "commit", "-qm", "main");
	git(seed, "push", "-q", `${remotes}/lab-repo.git`, "main");
	git(seed, "push", "-q", `${remotes}/fork-repo.git`, "main");
	git(seed, "checkout", "-qb", "release-2");
	writeFileSync(`${seed}/RELEASE`, "upstream's release-2\n");
	git(seed, "add", "-A");
	git(seed, "commit", "-qm", "upstream release-2");
	const upstreamHead = git(seed, "rev-parse", "HEAD");
	git(seed, "push", "-q", `${remotes}/lab-repo.git`, "release-2");
	git(seed, "checkout", "-q", "main");
	git(seed, "checkout", "-qb", "fork-release-2");
	writeFileSync(`${seed}/RELEASE`, "the fork's release-2\n");
	git(seed, "add", "-A");
	git(seed, "commit", "-qm", "fork release-2");
	const forkHead = git(seed, "rev-parse", "HEAD");
	git(seed, "push", "-q", `${remotes}/fork-repo.git`, "fork-release-2:release-2");
	const clone = `${ROOT}/work/contrib`;
	git(ROOT, "clone", "-q", `${remotes}/fork-repo.git`, clone);
	git(clone, "config", `url.${remotes}/lab-repo.git.insteadOf`, "https://github.com/lab/repo.git");
	git(clone, "config", `url.${remotes}/fork-repo.git.insteadOf`, "https://github.com/forker/repo.git");
	git(clone, "remote", "set-url", "origin", "https://github.com/forker/repo.git");
	git(clone, "remote", "add", "upstream", "https://github.com/lab/repo.git");
	git(clone, "fetch", "-q", "--all");
	note("git", `clone: ${git(clone, "remote", "-v").split("\n").filter((l) => l.endsWith("(fetch)")).join("; ")}; origin/release-2 ${git(clone, "rev-parse", "origin/release-2").slice(0, 10)} (fork), upstream/release-2 ${git(clone, "rev-parse", "upstream/release-2").slice(0, 10)}`);
	const contrib = await call("automation.save", draftOf("Upstream base", [prTrigger(WRITE_ACCESS)], clone));
	note("save", `${contrib.id} in ${clone}: ${JSON.stringify(contrib.triggers)}`);
	// Paused, the others left lab/repo without a watch: this save's check takes a new baseline first, and
	// what is there then starts nothing.
	await waitFor("the check of lab/repo after the save", 90_000, async () => (watchOf((await state(contrib.id)).a)?.checkedAt ?? 0) > contrib.updatedAt);
	const at2 = Date.now() + 2_000;
	pulls.set(34, pr(34, "alice", "MEMBER", { at: at2, ref: "release-2" }));
	writePulls();
	note("github", "#34 opened by alice from lab/repo's own branch release-2");
	const run34 = await runFor(contrib.id, 34, 150_000);
	check(run34?.status === "started" && /^automation\/upstream-base-pr34-\d{8}-\d{4}$/.test(run34?.branch ?? ""), "2. the pull request starts its run on automation/upstream-base-pr34-…", pick(run34));
	const head = run34?.path ? git(run34.path, "rev-parse", "HEAD") : "";
	check(head === upstreamHead && head !== forkHead, "2. its worktree starts at upstream/release-2, not at the fork's origin/release-2", { head, upstreamHead, forkHead });

	// An unchanged list costs a 304 (`If-None-Match` with the last answer's ETag).
	const unchanged = await waitFor("an unchanged list answered 304", 90_000, async () => ghLog().find((l) => l.includes("status=304") && l.includes("If-None-Match: W/")));
	check(!!unchanged, "11. a check of an unchanged list sends the last ETag and gets 304", unchanged?.replace(/^.* args=/, ""));
	await pause(contrib);
	return failures.length === 0 ? 0 : 2;
}

main()
	.then((code) => {
		note("done", code === 0 ? "every check held" : `${failures.length} failed: ${failures.join("; ")}`);
		attach.stdin.end();
		process.exit(code);
	})
	.catch((e) => {
		note("error", String(e?.stack ?? e));
		attach.stdin.end();
		process.exit(1);
	});
