#!/usr/bin/env bun
/**
 * Review requests lab driver (architecture §3.39): plays the app against the lab's tf-hostd (`tf-hostd attach`, JSON
 * lines) and everyone else on GitHub (setup.sh's repositories and pull requests, which ./gh reads), with a real herdr,
 * git and omp on the mock reviewer (./mock.ts), and checks:
 *
 *   1.  switched on, #140, which asked for the user before, waits (`before`); nothing starts, and #145, which asks a
 *       team, is no request at all;
 *   2.  #142 asks for the user: within a look it is a request, and `review-142` runs on the repository's model in its
 *       own worktree, on `review/pr-142` at the pull request's head; the user's clone stays as they left it, their
 *       older `feat/retry`, their `main` and their uncommitted changes with it;
 *   3.  it presents #142: the set says whose request it is and carries the review with its finding, the requests list
 *       it no more, and one notification tells of it;
 *   4.  the outsider's #150, the #153 that ines, who may push, opened from the outsider's fork, and the draft #151
 *       wait; #151 goes on by itself once it is ready; the other two, started by hand, get a worktree without any of
 *       the pull request's code, are only read, and nothing can be pushed for them;
 *   5.  the user wants the finding seen to, with a word of their own, after mara pushed once more: the agent's commit
 *       lies on her last one in origin's `feat/retry` and nowhere else, version 2 waits for the user, and nobody heard
 *       of it on GitHub;
 *   6.  an approval of the commit from before is refused (`stale`) and posts nothing; one of the current commit is
 *       exactly one APPROVE on GitHub;
 *   7.  then, by itself: the agent is done and closed, its worktree and its branch are gone, the user's clone is as it
 *       was;
 *   8.  #151 approved on GitHub itself: the same;
 *   9.  #140, with a file in its worktree that is nowhere else: the agent is done, the worktree stays and says why;
 *   10. tf-hostd killed and started again while #151 is under review: no second agent, and the review goes on;
 *   11. #142 asks again after another commit of mara's: a new round, about what is new;
 *   12. #151, presented, gets another commit, and the user has it looked at again: the same agent brings its worktree
 *       there, reviews what is new and presents version 2;
 *   13. #140's agent ends its turn without presenting: it is reminded, once, and presents;
 *   14. #142 is merged on GitHub while its agent looks at it again: that is interrupted, and nothing of it stays;
 *   15. #145 asks for the user, and tf-hostd is killed while herdr brings its agent up: the next one takes that agent
 *       on, under its name, and gives it its task, once;
 *   16. mara drops a commit of #147 with a force-push while it is reviewed, and another one after that: neither comes
 *       back, not when it is presented and not with the change the user wants, which is one commit on her last head.
 *
 * They run in the order 1–7, 10, 12, 8, 13, 9, 11, 14–16, since #151 is under review when tf-hostd is killed. `end`
 * checks what must hold of the whole run: one notification for each pull request that is ready, PR feedback kept away,
 * the user's clone, and that neither fake was asked for what it doesn't play or lacked something in TeleFlock's
 * messages.
 *
 * Usage (setup.sh prints it): scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/reviews/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Log: <LOGS>/drive-<time>.log. Exit 0 when every check held, 2 when one failed, 1 on an error.
 */
import { appendFileSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, HOSTD_START, HOSTD_HOME, SESSION, RELAY_PORT, WORK, TEAM, GITHUB, GH_DATA, GH_LOG, MOCK_DIR, MOCK_LOG, LOGS } = L as Record<string, string>;
/** How often the lab's tf-hostd looks at GitHub (TF_HOSTD_PR_FEEDBACK_EVERY). */
const EVERY = Number(L.EVERY) * 1000;
if (!HOSTD || !HOSTD_HOME?.startsWith("/tmp/") || !WORK?.startsWith("/tmp/") || !GH_DATA?.startsWith("/tmp/")) {
	console.error("drive: need --lab-env of a lab under /tmp (setup.sh writes it)");
	process.exit(1);
}
if (process.env.TF_HOSTD_HOME !== HOSTD_HOME) {
	console.error(`drive: run me through scripts/lab/run (TF_HOSTD_HOME is ${process.env.TF_HOSTD_HOME}, the lab's is ${HOSTD_HOME})`);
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
	if (ok) return note("ok", what);
	failures.push(what);
	note("FAIL", `${what}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}
/** `probe`'s first truthy answer; none within `ms` ends the run, `state` saying what there was instead. */
async function wait<T>(what: string, ms: number, probe: () => T | undefined | false | null, state: () => unknown = () => ""): Promise<T> {
	for (const end = Date.now() + ms; ; await sleep(250)) {
		const v = probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}: ${JSON.stringify(state())}`);
	}
}

// ── the link to tf-hostd ───────────────────────────────────────────────────────────────────────
const DEVICE = "reviews-driver";
let attach: Bun.Subprocess<"pipe", "pipe", Bun.BunFile> | undefined;
let nextId = 1;
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error & { code?: string }) => void }>();
let host: Json = {};
const notices = new Map<string, Json>();
/** Every review agent the board ever had, by id: its name, and whether it was seen done with its pane closed. */
const reviewers = new Map<string, { name: string; closed: boolean }>();

function send(m: Json): void {
	attach!.stdin.write(`${JSON.stringify(m)}\n`);
	attach!.stdin.flush();
}
function call(method: string, params: Json = {}): Promise<Json> {
	const id = nextId++;
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	pending.set(id, { resolve, reject });
	send({ t: "req", id, method, params });
	return promise;
}
/** The error code and words `method` is refused with (none: it was not). */
const refusal = (method: string, params: Json): Promise<{ code?: string; message: string } | undefined> =>
	call(method, params).then(
		() => undefined,
		(e: Error & { code?: string }) => ({ code: e.code, message: e.message }),
	);
function board(agents: Json[]): void {
	for (const a of agents.filter((a) => /^review-\d+/.test(a.name))) reviewers.set(a.id, { name: a.name, closed: (!!a.parked && a.column === "done") || !!reviewers.get(a.id)?.closed });
}
function take(m: Json, ready: () => void): void {
	if (m.t === "snapshot") {
		host = m.state;
		board(host.agents);
		ready();
	} else if (m.t === "patch") {
		for (const op of m.ops) {
			if (op.op === "info") host.info = op.info;
			if (op.op !== "agent" && op.op !== "workspace") continue;
			const list = `${op.op}s`;
			host[list] = host[list].filter((x: Json) => x.id !== op.id);
			if (op.value) host[list].push(op.value);
			if (op.value && op.op === "agent") board([op.value]);
		}
	} else if (m.t === "notify") notices.set(m.notification.id, m.notification);
	else if (m.t === "res") {
		const p = pending.get(m.id);
		pending.delete(m.id);
		if (m.error) p?.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
		else p?.resolve(m.result);
	}
}
async function connect(): Promise<void> {
	const link = Bun.spawn([HOSTD!, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
	attach = link;
	const ready = Promise.withResolvers<void>();
	(async () => {
		const decoder = new TextDecoder();
		let buf = "";
		for await (const chunk of link.stdout) {
			buf += decoder.decode(chunk, { stream: true });
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				take(JSON.parse(buf.slice(0, nl)), ready.resolve);
				buf = buf.slice(nl + 1);
			}
		}
		if (attach === link) attach = undefined;
	})();
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.4", platform: "linux", device: DEVICE }, herdrSession: SESSION });
	await Promise.race([ready.promise, sleep(60_000).then(() => Promise.reject(new Error("no board from tf-hostd within 60 s")))]);
}
setInterval(() => attach && send({ t: "ping", ts: Date.now() }), 10_000).unref();

/** The lab's tf-hostd, killed as a crash would, and started again as setup.sh started it. */
async function crashHostd(): Promise<void> {
	const pid = Number(readFileSync(`${LOGS}/hostd.pid`, "utf8"));
	const running = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
	if (running[0] !== HOSTD || !running.includes("daemon")) throw new Error(`pid ${pid} is not the lab's tf-hostd: ${running.join(" ")}`);
	process.kill(pid, "SIGKILL");
	await wait("tf-hostd to be gone", 10_000, () => !existsSync(`/proc/${pid}`) && !attach);
	// It left its socket. `attach` before the new one listens would start a tf-hostd without the lab's settings.
	rmSync(`${HOSTD_HOME}/run/hostd.sock`);
	const log = openSync(`${LOGS}/hostd.stderr`, "a");
	const next = Bun.spawn([HOSTD_START!], { stdio: ["ignore", log, log], detached: true });
	next.unref();
	writeFileSync(`${LOGS}/hostd.pid`, `${next.pid}\n`);
	await wait("the new tf-hostd", 30_000, () => existsSync(`${HOSTD_HOME}/run/hostd.sock`));
	await connect();
}

// ── GitHub ─────────────────────────────────────────────────────────────────────────────────────
const REPO = "lab/repo";
const ORIGIN = `${GITHUB}/${REPO}.git`;
const ME = "labuser";
function git(dir: string, ...args: string[]): string {
	const p = Bun.spawnSync(["git", "-C", dir, ...args]);
	if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} in ${dir}: ${p.stderr.toString().trim()}`);
	return p.stdout.toString().trimEnd();
}
/** A pull request's head commit, and origin's branches with theirs. */
const headOf = (n: number): string => git(ORIGIN, "rev-parse", `refs/pull/${n}/head`);
const branches = (): Record<string, string> => Object.fromEntries(git(ORIGIN, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").split("\n").map((l) => l.split(" ") as [string, string]));
const readJson = (file: string): Json => JSON.parse(readFileSync(`${GH_DATA}/${file}`, "utf8"));
function writeJson(file: string, value: unknown): void {
	writeFileSync(`${GH_DATA}/${file}.tmp`, `${JSON.stringify(value, null, 1)}\n`);
	renameSync(`${GH_DATA}/${file}.tmp`, `${GH_DATA}/${file}`);
}
const now = (): string => new Date().toISOString().replace(/\.\d+Z$/, "Z");
/** Someone changes pull request `n` on GitHub. */
const edit = (n: number, change: Json): void => writeJson(`pull-${n}.json`, { ...readJson(`pull-${n}.json`), ...change, updatedAt: now() });
/** Someone else changes a file on a branch of lab/repo and pushes it; the commit. */
function push(login: string, branch: string, file: string, change: (text: string) => string, title: string): string {
	git(TEAM!, "fetch", "-q");
	git(TEAM!, "checkout", "-q", "-B", branch, `origin/${branch}`);
	writeFileSync(`${TEAM}/${file}`, change(existsSync(`${TEAM}/${file}`) ? readFileSync(`${TEAM}/${file}`, "utf8") : ""));
	git(TEAM!, "add", file);
	git(TEAM!, "-c", `user.name=${login}`, "-c", `user.email=${login}@example.test`, "commit", "-qm", title);
	git(TEAM!, "push", "-q", "origin", branch);
	return git(TEAM!, "rev-parse", "HEAD");
}
/** What was written on GitHub through gh, by whomever. */
const posts = (): Json[] => (existsSync(`${GH_DATA}/posts.jsonl`) ? readFileSync(`${GH_DATA}/posts.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
/** Waits for `n` more looks of tf-hostd at the open pull requests (the sets' own watch lists them too, but only every
 *  three minutes), and for what they changed to be on the board. */
async function looks(n: number): Promise<void> {
	const seen = () => readFileSync(GH_LOG!, "utf8").match(/ status=(200|304) .*\/pulls\?state=open/g)?.length ?? 0;
	const enough = seen() + n;
	const soonest = Date.now() + n * EVERY;
	await wait(`${n} more looks at GitHub`, 90_000, () => seen() >= enough && Date.now() >= soonest);
	await sleep(1000);
}

// ── what TeleFlock shows ───────────────────────────────────────────────────────────────────────
const agentOf = (id: string): Json | undefined => host.agents.find((a: Json) => a.id === id);
const request = (n: number): Json | undefined => host.info.pulls?.requests?.find((r: Json) => r.repo === REPO && r.number === n);
/** The latest set of a review request for pull request `n`. */
const setOf = (n: number): Json | undefined => host.info.pulls?.sets?.filter((s: Json) => s.request && s.numbers.join() === `${n}`).sort((a: Json, b: Json) => b.createdAt - a.createdAt)[0];
const agentsFor = (n: number): string[] => [...reviewers].filter(([, a]) => a.name.startsWith(`review-${n}`)).map(([id]) => id);
const about = (n: number): Json[] => [...notices.values()].filter((x) => x.title.includes(`#${n}`));
/** The messages an agent was given. */
async function told(agentId: string): Promise<string[]> {
	const { items } = await call("session.open", { agentId, limit: 200 });
	await call("session.close", { agentId });
	return items.filter((i: Json) => i.kind === "user").map((i: Json) => String(i.text));
}

/** What the reviewer's model last did about #`n`, for a wait that ends in vain. */
const lastSteps = (n: number): string[] => readFileSync(MOCK_LOG!, "utf8").split("\n").filter((l) => l.includes(`pull=${n} `)).slice(-3);
/** The commands it ran for #`n`. */
const ran = (n: number): string[] => [...readFileSync(MOCK_LOG!, "utf8").matchAll(new RegExp(` pull=${n} CALLS bash (.+)$`, "gm"))].map((m) => JSON.parse(m[1]!).command);
/** The reviewer's model thinks on before it presents #`n`, until it is let go. */
const hold = (n: number): void => writeFileSync(`${MOCK_DIR}/hold-${n}`, "");
const letGo = (n: number): void => rmSync(`${MOCK_DIR}/hold-${n}`);
interface Reviewer {
	id: string;
	dir: string;
	workspace: Json;
}
/** The agent that has #`n` under review, with its worktree, once it read the change and is held ({@link hold}). */
const atWork = (n: number): Promise<Reviewer> =>
	wait(
		`an agent at work on #${n}`,
		120_000,
		() => {
			const r = request(n);
			const agent = r?.state === "reviewing" && existsSync(`${MOCK_DIR}/held-${n}`) ? agentOf(r.agentId) : undefined;
			const workspace = agent && host.workspaces.find((w: Json) => w.id === agent.workspaceId);
			return workspace?.worktree && { id: agent!.id, dir: workspace.worktree.path, workspace };
		},
		() => ({ request: request(n), set: setOf(n), agents: agentsFor(n).map(agentOf), model: lastSteps(n) }),
	);
/** The set of #`n` once it waits for the user (again: a later one than `last`), as `pulls.get` answers it. */
async function presented(n: number, last?: Json): Promise<Json> {
	const s = await wait(
		`#${n} presented${last ? " again" : ""}`,
		120_000,
		() => {
			const s = setOf(n);
			return s?.status === "review" && (s.id !== last?.id || s.version > last!.version) && s;
		},
		() => ({ request: request(n), set: setOf(n), model: lastSteps(n) }),
	);
	return (await call("pulls.get", { id: s.id })).set;
}

/** The user's clone: what is checked out, their branches, tags and stashes, their changes and files. */
const clone = (): string =>
	[
		git(WORK!, "symbolic-ref", "HEAD"),
		...git(WORK!, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/stash").split("\n").filter((l) => !l.startsWith("refs/heads/review/")),
		git(WORK!, "status", "--porcelain=v2", "--untracked-files=all"),
		git(WORK!, "diff", "HEAD"),
		readFileSync(`${WORK}/todo.txt`, "utf8"),
	].join("\n");
const theirs = clone();

/** What is left of #`n`'s review once it is over: nothing but its set. */
async function tidied(step: string, n: number, at: Reviewer): Promise<void> {
	const { closing } = await wait(`#${n}'s review to be closed`, 90_000, () => setOf(n)?.request?.closing?.done && setOf(n)!.request, () => setOf(n)?.request);
	check(!closing.kept && !closing.path, `${step}. #${n}'s review is over, and nothing of it was kept`, closing);
	check(!!reviewers.get(at.id)?.closed && agentsFor(n).every((id) => !agentOf(id) || agentOf(id)!.parked), `${step}. its agent was marked done and closed`, { agent: agentOf(at.id), seen: reviewers.get(at.id) });
	check(!existsSync(at.dir) && !git(WORK!, "worktree", "list", "--porcelain").includes(at.dir) && !host.workspaces.some((w: Json) => w.id === at.workspace.id), `${step}. its worktree and workspace are gone`, git(WORK!, "worktree", "list"));
	check(git(WORK!, "for-each-ref", `refs/heads/review/pr-${n}`) === "", `${step}. its branch review/pr-${n} is gone`);
	check(clone() === theirs, `${step}. the user's clone is as they left it`, clone());
}

const MODEL = "claude-opus-5";
const FOCUS = "A failed upload must never look like a sent one.";
const WORDS = "Keep it to one commit, please.";
const COMMENT = "Thanks, mara.\n\nGood to go.";

async function main(): Promise<void> {
	await connect();
	const mine = host.workspaces.find((w: Json) => w.repo?.root === WORK);
	check(mine?.repo.forge === "github" && host.info.pulls?.reviewRepos === 0, "0. the user's clone is a workspace on GitHub's side, and the host can review requests (in 0 repositories)", { workspaces: host.workspaces, pulls: host.info.pulls });

	const config = await call("prFeedback.configSet", { enabled: true, repo: { repo: REPO, on: true, reviews: { on: true, model: `anthropic/${MODEL}`, thinking: "high", focus: FOCUS } } });
	check(config.repos.find((r: Json) => r.repo === REPO)?.reviews?.on === true, "1. review requests are on for lab/repo", config.repos);
	const old = await wait("#140 among the requests", 60_000, () => request(140), () => host.info.pulls);
	check(old.state === "waiting" && old.wait === "before" && old.author === "ines", "1. #140, which asked before the switch, waits (before)", old);
	await looks(2);
	check(host.info.pulls.reviewRepos === 1 && host.info.pulls.requests.length === 1, "1. it is the only request: #145 asks a team, the others ask nobody", host.info.pulls);
	check(reviewers.size === 0 && !git(WORK!, "worktree", "list").includes("\n"), "1. nothing started by itself", { agents: [...reviewers.values()], worktrees: git(WORK!, "worktree", "list") });

	hold(142);
	edit(142, { reviewers: [ME] });
	const askedAt = Date.now();
	await looks(2);
	check(!!request(142), "2. #142 asks for the user, and within a look it is a request", host.info.pulls);
	const a142 = await atWork(142);
	note("agent", `review-142 at work after ${((Date.now() - askedAt) / 1000).toFixed(0)} s, in ${a142.dir}`);
	const { agentName } = request(142)!;
	check(agentName === "review-142" && agentOf(a142.id)!.name === "review-142" && agentsFor(142).length === 1, "2. one agent is on it: review-142", request(142));
	check(a142.dir !== WORK && git(a142.dir, "rev-parse", "HEAD") === headOf(142) && git(a142.dir, "symbolic-ref", "--short", "HEAD") === "review/pr-142", "2. in a worktree of its own, on review/pr-142 at the pull request's head", git(a142.dir, "log", "-1", "--decorate", "--oneline"));
	check(git(a142.dir, "rev-parse", "--abbrev-ref", "@{upstream}") === "origin/feat/retry" && a142.workspace.label === "Review #142", "2. which follows origin/feat/retry, and whose workspace is called “Review #142”", a142.workspace);
	check(clone() === theirs, "2. the user's clone, its branches and its checkout are as they left them", clone());
	const { model, thinking } = agentOf(a142.id)!.omp;
	check(model?.id === MODEL && thinking === "high", "2. it runs on the repository's model and thinking level", { model, thinking });
	const task = (await told(a142.id))[0] ?? "";
	const facts = ["#142", "Try failed uploads again", "mara", REPO, `https://github.com/${REPO}/pull/142`, headOf(142).slice(0, 7), "main", FOCUS];
	check(facts.every((f) => task.includes(f)), "2. its task names the pull request, its author, its head and base, and what the user wants looked at here", { missing: facts.filter((f) => !task.includes(f)), task });

	const reviewed = headOf(142);
	letGo(142);
	const s1 = await presented(142);
	const e1 = s1.pulls[0];
	check(s1.request.author === "mara" && Math.abs(s1.request.askedAt - askedAt) < 15_000 && !s1.request.noPush && !s1.request.approved && !s1.request.closing && s1.agentId === a142.id, "3. the set says it is mara's request to the user, since when, and that its agent can push", s1.request);
	check(s1.title === "#142 Try failed uploads again" && s1.pulls.length === 1 && s1.version === 1, "3. it is called “#142 Try failed uploads again”", s1.title);
	const f1 = e1.review?.findings?.[0];
	const buggy = f1?.path && existsSync(`${a142.dir}/${f1.path}`) ? readFileSync(`${a142.dir}/${f1.path}`, "utf8").split("\n")[f1.line - 1] : undefined;
	check(e1.review?.advice === "changes" && e1.review.head === reviewed && e1.review.findings.length === 1 && f1.id === 1 && f1.severity === "major" && f1.path === "src/retry.ts" && /n <= tries/.test(buggy ?? ""), "3. it carries the agent's review: changes, one major finding at the line that has the bug", { review: e1.review, line: buggy });
	check(setOf(142)!.advice === "changes" && setOf(142)!.findings === 1 && !request(142), "3. every device sees that in the list, where it is a request no more", { set: setOf(142), requests: host.info.pulls.requests });
	await looks(1);
	const n1 = [...notices.values()];
	check(n1.length === 1 && n1[0]!.title === "#142 by mara is ready for your review" && n1[0]!.body === "Try failed uploads again · review-142 wants changes: 1 major" && n1[0]!.actions.some((x: Json) => x.id === "open:pulls"), "3. one notification tells of it, and opens Pull requests", n1.map((x) => [x.kind, x.title, x.body]));

	hold(150);
	hold(153);
	for (const n of [150, 151, 153]) edit(n, { reviewers: [ME] });
	await looks(3);
	check(request(151)?.state === "waiting" && request(151)!.wait === "draft" && agentsFor(151).length + about(151).length === 0, "4. the draft #151 waits (draft), and nobody hears of it", request(151));
	for (const [n, file] of [[150, "scripts/mirror.sh"], [153, "src/timeout.ts"]] as const) {
		const whose = `#${n} by ${readJson(`pull-${n}.json`).author}, from stranger's fork,`;
		check(request(n)?.state === "waiting" && request(n)!.wait === "outside" && agentsFor(n).length === 0 && git(WORK!, "for-each-ref", `refs/heads/review/pr-${n}`) === "", `4. ${whose} waits (outside), and nothing of it is checked out`, { request: request(n), agents: agentsFor(n).map(agentOf) });
		const word = about(n)[0];
		check(about(n).length === 1 && word!.kind === "info" && word!.body.includes("stranger") && word!.actions.some((x: Json) => x.id === "open:pulls"), `4. a notification says that #${n} waits for the user's word, and whose code it is`, about(n).map((x) => [x.kind, x.title, x.body]));
		await call("pulls.reviewStart", { repo: REPO, number: n });
		const at = await atWork(n);
		const bare = (): boolean => git(at.dir, "rev-parse", "HEAD") === branches().main && git(at.dir, "status", "--porcelain") === "" && !existsSync(`${at.dir}/${file}`);
		check(bare(), `4. #${n}, started by hand: its agent works at the base branch, with none of the pull request's code in its worktree`, git(at.dir, "log", "-1", "--decorate", "--oneline"));
		letGo(n);
		const s = await presented(n);
		check(bare() && ran(n).length > 0 && ran(n).every((c) => c.startsWith("gh ")) && s.pulls[0].review?.advice === "approve", `4. it only read #${n}'s changes`, { ran: ran(n), review: s.pulls[0].review });
		const no = await refusal("pulls.askChanges", { id: s.id, number: n, findings: [], message: "Leave it out." });
		check(s.request.noPush?.includes("stranger") && no?.code === "invalid_params" && no.message.includes(s.request.noPush), `4. nothing can be pushed to #${n}, so asking for changes is refused, and says why`, { noPush: s.request.noPush, no });
	}

	const maras = push("mara", "feat/retry", "CHANGES.md", () => "- A failed upload is tried again\n", "Note it for the release");
	const before = branches();
	const pushes = (): number => git(ORIGIN, "reflog", "show", "--format=%gs", "refs/heads/feat/retry").split("\n").length;
	const pushedBefore = pushes();
	const ask = { id: s1.id, number: 142, findings: [1], message: WORDS, head: reviewed };
	const { text, set: unsent } = await call("pulls.askChanges", { ...ask, dryRun: true });
	const says = [f1.title, `src/retry.ts:${f1.line}`, f1.body, WORDS, maras, "git push", "HEAD:feat/retry", s1.id];
	check(!unsent && setOf(142)!.status === "review" && says.every((w) => text.includes(w)), "5. the message, before it goes: the finding with its place, the user's words, the commit to begin at, how to push, the set", { missing: says.filter((w) => !text.includes(w)), text });
	const sent = await call("pulls.askChanges", ask);
	check(sent.text === text && sent.set.status === "sent" && sent.set.sent.text === text && sent.set.pulls[0].verdict === "changes" && sent.set.pulls[0].note?.includes(WORDS), "5. it goes to the agent, whose turn it is now", sent.set);
	const s2 = await presented(142, s1);
	const pushed = headOf(142);
	check((await told(a142.id)).includes(text), "5. review-142 was given that message");
	check(maras !== reviewed && git(ORIGIN, "rev-parse", `${pushed}^`) === maras && git(ORIGIN, "log", "-1", "--format=%an", pushed) === "Lab User" && /n < tries/.test(git(ORIGIN, "show", `${pushed}:src/retry.ts`)), "5. its commit is on origin's feat/retry, on top of the one mara pushed meanwhile", git(ORIGIN, "log", "-4", "--format=%h %an %s", "feat/retry"));
	check(JSON.stringify(branches()) === JSON.stringify({ ...before, "feat/retry": pushed }), "5. no other branch of origin moved or came", { before, after: branches() });
	const command = /`(git push [^`]+)`/.exec(text)?.[1] ?? "";
	check(pushes() === pushedBefore + 1 && !!command && !/ (-f|--force\S*|\+\S+)( |$)/.test(command), `5. pushed once, as the message says (${command}), which forces nothing`);
	check(s2.id === s1.id && s2.version === 2 && !s2.pulls[0].verdict && !s2.pulls[0].note && s2.pulls[0].review.advice === "approve" && s2.pulls[0].review.head === pushed && s2.agentId === a142.id, "5. version 2 waits for the user, reviewed at the new commit, their wish answered", s2);
	check(posts().length === 0 && readJson("pull-142.json").reviewers.includes(ME), "5. on GitHub nobody heard of it", posts());

	const stale = await refusal("pulls.approve", { id: s1.id, number: 142, head: reviewed });
	check(stale?.code === "stale" && [reviewed, pushed].every((c) => stale.message.includes(c.slice(0, 7))) && posts().length === 0, "6. approving the commit from before is refused as stale, and posts nothing", { stale, posts: posts() });
	const approved = await call("pulls.approve", { id: s1.id, number: 142, head: pushed, comment: COMMENT });
	const [review] = readJson("reviews-142.json") as Json[];
	check(posts().length === 1 && review?.state === "APPROVED" && review.commit_id === pushed && review.body === COMMENT, "6. approving the current one is one APPROVE of that commit on GitHub, with the user's comment", posts());
	check(approved.request.approved?.head === pushed && approved.request.approved.device === DEVICE && approved.status === "dismissed" && approved.pulls[0].verdict === "approved", "6. the set says so", approved);
	await tidied("7", 142, a142);

	hold(151);
	edit(151, { draft: false });
	const a151 = await atWork(151);
	check(git(a151.dir, "rev-parse", "HEAD") === headOf(151), "4. #151 goes on by itself once it is ready for review", request(151));
	await crashHostd();
	note("hostd", `killed, and started again as pid ${readFileSync(`${LOGS}/hostd.pid`, "utf8").trim()}`);
	const again = await atWork(151);
	await looks(3);
	check(again.id === a151.id && agentsFor(151).length === 1 && request(151)?.state === "reviewing" && request(151)!.agentId === a151.id, "10. tf-hostd killed and started again: #151 is still review-151's, and nobody else's", { request: request(151), agents: [...reviewers.values()] });
	letGo(151);
	const s151 = await presented(151);
	check(s151.agentId === a151.id && s151.request.author === "ines" && s151.pulls[0].review?.advice === "approve", "10. and the review goes on: it presents #151", s151);

	const more = push("ines", "feat/progress", "src/progress.ts", (text) => `${text}/** The same for a whole upload. */\nexport const total = (files: { sent: number; size: number }[]): string => progress(files.reduce((n, f) => n + f.sent, 0), files.reduce((n, f) => n + f.size, 0));\n`, "Tell the progress of all files");
	await call("pulls.reviewStart", { repo: REPO, number: 151 });
	const s151b = await presented(151, s151);
	check(s151b.id === s151.id && s151b.version === 2 && s151b.agentId === a151.id && agentsFor(151).length === 1, "12. looked at again on the user's word: the same agent presents version 2", s151b);
	check(s151b.pulls[0].review?.head === more && git(a151.dir, "rev-parse", "HEAD") === more && git(a151.dir, "status", "--porcelain") === "", "12. it reviewed the new commit, with its worktree brought there", { review: s151b.pulls[0].review, log: git(a151.dir, "log", "-2", "--oneline") });

	writeJson("reviews-151.json", [{ id: 71510, node_id: "PRR_lab151_0", user: { login: ME, id: 4242, type: "User" }, body: "", state: "APPROVED", author_association: "COLLABORATOR", submitted_at: now(), commit_id: headOf(151) }]);
	edit(151, { reviewers: [] });
	const elsewhere = await wait("the approval on GitHub to be seen", 60_000, () => setOf(151)?.request?.approved, () => setOf(151));
	check(!elsewhere.device && elsewhere.head === headOf(151) && setOf(151)!.status === "dismissed" && posts().length === 1, "8. #151 approved on GitHub itself: the set knows, and nothing is posted again", setOf(151));
	await tidied("8", 151, a151);

	hold(140);
	writeFileSync(`${MOCK_DIR}/forget-140`, "");
	await call("pulls.reviewStart", { repo: REPO, number: 140 });
	const a140 = await atWork(140);
	letGo(140);
	const s140 = await presented(140);
	const both = await told(a140.id);
	check(!existsSync(`${MOCK_DIR}/forget-140`) && both.length === 2 && both[1]!.includes("#140") && s140.version === 1, "13. #140's agent ended its turn without presenting it: it was reminded, once, and presented it", both);
	writeFileSync(`${a140.dir}/notes.txt`, "Not committed anywhere.\n");
	await call("pulls.approve", { id: s140.id, number: 140, head: headOf(140) });
	const kept = await wait("#140's review to be closed", 90_000, () => setOf(140)?.request?.closing?.done && setOf(140)!.request.closing, () => setOf(140)?.request);
	check(!!agentOf(a140.id)?.parked && agentOf(a140.id)!.column === "done", "9. #140's agent is done and closed", agentOf(a140.id));
	check(readFileSync(`${a140.dir}/notes.txt`, "utf8") === "Not committed anywhere.\n" && git(a140.dir, "symbolic-ref", "--short", "HEAD") === "review/pr-140", "9. its worktree stays, with the file that is nowhere else, on its branch");
	check(/\bfile/.test(kept.kept ?? "") && kept.path === a140.dir, `9. and the set says why: ${JSON.stringify(kept.kept)}`, kept);

	const newer = push("mara", "feat/retry", "src/retry.ts", (text) => text.replace("failed = e;", "failed = e;\n\t\t\tconsole.error(`try ${n + 1} of ${tries} failed`);"), "Say which try failed");
	hold(142);
	edit(142, { reviewers: [ME] });
	const b142 = await atWork(142);
	check(b142.id !== a142.id && git(b142.dir, "rev-parse", "HEAD") === newer, "11. asked again after another commit of mara's: a new agent, at that commit", { request: request(142), head: git(b142.dir, "log", "-1", "--oneline") });
	const round2 = (await told(b142.id))[0] ?? "";
	check(round2.includes(pushed.slice(0, 7)) && round2.includes(s2.pulls[0].review.findings[0].title), "11. its task names the commit the user approved, and what was left to find then", round2);
	letGo(142);
	const s3 = await presented(142, s2);
	check(s3.pulls[0].review?.head === newer && s3.request.askedAt > s1.request.askedAt && !s3.request.approved && !s3.request.closing && s3.agentId === b142.id, "11. a new round waits for the user, about the new commit", s3);

	hold(142);
	await call("pulls.reviewStart", { repo: REPO, number: 142 });
	await wait("review-142 to look at it again", 60_000, () => existsSync(`${MOCK_DIR}/held-142`) && agentOf(b142.id)?.state === "working", () => ({ set: setOf(142), agent: agentOf(b142.id), model: lastSteps(142) }));
	git(TEAM!, "checkout", "-q", "-B", "main", "origin/main");
	git(TEAM!, "-c", "user.name=mara", "-c", "user.email=mara@example.test", "merge", "-q", "--no-ff", "-m", "Merge pull request #142 from lab/feat/retry", "origin/feat/retry");
	git(TEAM!, "push", "-q", "origin", "main");
	edit(142, { state: "closed", mergedAt: now(), closedAt: now() });
	await tidied("14", 142, b142);
	check(/ interrupted$/m.test(readFileSync(MOCK_LOG!, "utf8")) && setOf(142)!.finished?.merged === 1 && setOf(142)!.version === 1 && !setOf(142)!.request.approved, "14. merged while its agent looked at it again: that was interrupted, and it presented nothing more", setOf(142));

	hold(145);
	edit(145, { reviewers: [ME] });
	await wait("herdr to bring review-145 up", 60_000, () => request(145)?.state === "starting" && agentsFor(145).length, () => request(145));
	await crashHostd();
	const a145 = await atWork(145);
	await looks(3);
	const there = host.agents.filter((a: Json) => a.cwd === a145.dir).map((a: Json) => a.name);
	check(there.join() === "review-145" && agentsFor(145).length === 1 && git(WORK!, "for-each-ref", "--format=%(refname:short)", "refs/heads/review/pr-145*") === "review/pr-145", "15. tf-hostd killed while herdr brings its agent up: #145 has that one agent, review-145, and one worktree", { there, seen: agentsFor(145), branches: git(WORK!, "for-each-ref", "refs/heads/review") });
	letGo(145);
	const s145 = await presented(145);
	check((await told(a145.id)).length === 1 && s145.agentId === a145.id && s145.agentName === "review-145", "15. it was given its task, once, and presents it", s145);

	const [third, second, first] = git(ORIGIN, "rev-list", "-3", "feat/names").split("\n") as [string, string, string];
	/** mara rewrites her branch: `commit` is its last one now. */
	const rewind = (commit: string): string => git(TEAM!, "push", "-q", "--force", "origin", `${commit}:refs/heads/feat/names`);
	const names = (): string => git(ORIGIN, "log", "--format=%h %an %s", "main..feat/names");
	hold(147);
	edit(147, { reviewers: [ME] });
	const a147 = await atWork(147);
	check(git(a147.dir, "rev-parse", "HEAD") === third, "16. #147 is under review at mara's third commit", git(a147.dir, "log", "-1", "--oneline"));
	rewind(second);
	letGo(147);
	await presented(147);
	await wait("review-147's turn to end", 60_000, () => agentOf(a147.id)?.state !== "working", () => ({ agent: agentOf(a147.id), model: lastSteps(147) }));
	check(headOf(147) === second, "16. she dropped it meanwhile: it is presented, and the commit stays dropped", { log: names(), ran: ran(147) });
	rewind(first);
	const { set: s147 } = await call("pulls.get", { id: setOf(147)!.id });
	await call("pulls.askChanges", { id: s147.id, number: 147, findings: [1], head: s147.pulls[0].head });
	const s147b = await presented(147, s147);
	const top = headOf(147);
	check(git(ORIGIN, "rev-list", `${first}..${top}`) === top && git(ORIGIN, "log", "-1", "--format=%an", top) === "Lab User" && /i < names/.test(git(ORIGIN, "show", `${top}:src/names.ts`)), "16. she dropped the second one too: the change the user wants is one commit, on what is left of her branch", { log: names(), ran: ran(147) });
	check(s147b.pulls[0].review?.head === top && s147b.agentId === a147.id, "16. and version 2 is about that", s147b);

	const titles = [...notices.values()].map((x) => x.title);
	const ready = (n: number, by: string): string => `#${n} by ${by} is ready for your review`;
	const once = [ready(142, "mara"), ready(142, "mara"), ready(151, "ines"), ready(151, "ines"), ready(140, "ines"), ready(142, "mara"), ready(145, "ines"), ready(147, "mara"), ready(147, "mara")];
	check(titles.filter((t) => !/^#15[03] /.test(t)).join() === once.join() && about(150).length === 2 && about(153).length === 2, "end. each time a pull request was ready for the user one notification said so, and only the waiting #150 and #153 took another", titles);
	check(posts().length === 2 && posts().every((p) => p.fields.event === "APPROVE"), "end. all that was ever posted on GitHub are the user's two approvals", posts());
	check(host.info.prFeedback?.pulls.length === 0 && host.info.prFeedback.items.length === 0 && setOf(150)!.status === "review", "end. PR feedback, which is on, follows none of them for the reviewers, not even those still open", host.info.prFeedback);
	check(clone() === theirs, "end. the user's clone is as they left it", clone());
}

/** What the fakes themselves complain of: a call the fake gh doesn't play, a message the reviewer couldn't work from. */
function complaints(): void {
	const calls = readFileSync(GH_LOG!, "utf8").split("\n").filter((l) => l.includes(" status=unsupported "));
	check(!calls.length, "end. gh was asked nothing the fake doesn't play", calls);
	const stops = readFileSync(MOCK_LOG!, "utf8").split("\n").filter((l) => l.includes("LAB STOPPED"));
	check(!stops.length, "end. TeleFlock's messages had all the reviewer needed", stops);
}

note("setup", `review requests lab: hostd ${HOSTD}, session ${SESSION}, clone ${WORK}, GitHub ${GITHUB} and ${GH_DATA}`);
let code = 0;
try {
	await main();
} catch (e) {
	note("ERROR", String(e instanceof Error ? (e.stack ?? e.message) : e));
	code = 1;
}
complaints();
if (failures.length) code ||= 2;
const result = failures.length ? `${failures.length} check(s) failed: ${failures.join("; ")}` : "every check held";
note("done", code === 1 ? `the run ended early; until then ${result}` : result);
// `tf-hostd attach` ends with its input; scripts/lab/stop ends the rest.
attach?.stdin.end();
process.exit(code);
