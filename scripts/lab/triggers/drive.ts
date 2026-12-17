#!/usr/bin/env bun
/**
 * Automation triggers lab driver (architecture §3.11 "Automations: triggers, GitHub watch, API trigger, event
 * runs", §3.39 "Best of a fan-out"): plays the TeleFlock app against the lab tf-hostd (`tf-hostd attach`, JSON
 * lines) and GitHub through the fake gh (setup.sh: <GH_DATA>/pulls.json), and checks on a real herdr, git and omp:
 *
 *   a. a GitHub trigger saved without a repository (pull request ready for review, author alice, reviewers @me)
 *      resolves to lab/repo, and its watch reports a check with no error;
 *   b. the pull requests there before the save (the baseline) start nothing;
 *   c. PR #7 by alice going draft → ready with labuser asked starts one run: trigger github, its event, branch
 *      `automation/<slug>-pr7-…` (its head branch was never fetched: the default base), and the agent's first
 *      prompt is the automation's prompt and an `<automation-event>` block naming #7;
 *   d. the same change by bob, and by alice without labuser asked, start nothing;
 *   e. #7 seen again unchanged starts nothing more;
 *   f. `tf-hostd fire` refuses an automation without an API trigger (exit 1); with one it runs it with
 *      trigger api and the text as its event (exit 0), and so does the host's `fireCommand` (the lab's home and relay
 *      port) as the app shows it; two fires at the same moment both run, on distinct branches;
 *   g. a best of two worktree agents: waiting, then once both went idle its judge starts on
 *      `fanout/<slug>/best` as `<slug>-best`, its first prompt naming both variants; a fresh one cancels.
 *
 * Usage (setup.sh prints it): scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/triggers/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Log: <LOGS>/drive-<time>.log. Exit 0 when every check held, 2 when one failed, 1 on an error.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;

const argv = process.argv.slice(2);
const L: Record<string, string> = {};
for (const line of readFileSync(argv[argv.indexOf("--lab-env") + 1] ?? "", "utf8").split("\n")) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, SESSION, RELAY_PORT, WORK, HOSTD_HOME, LOGS, GH_DATA, GH_LOG, MOCK_LOG, OMP_AGENT } = L as Record<string, string>;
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
function check(ok: boolean, what: string, detail?: unknown): boolean {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
	return ok;
}
/** `probe`'s first truthy answer, or undefined after `ms` (noted). */
async function waitFor<T>(what: string, ms: number, probe: () => T | undefined | false | null | Promise<T | undefined | false | null>): Promise<T | undefined> {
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
const agentOf = (id?: string): Json => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};

// ── GitHub, as the fake gh plays it ────────────────────────────────────────────────────────────
const REPO = "lab/repo";
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
const user = (login: string) => ({ login, id: login.length * 1000 + login.charCodeAt(0), type: "User", html_url: `https://github.com/${login}` });
/** A pull request as `GET /repos/lab/repo/pulls` lists it (abridged, the fields github.rs reads and more). */
function pr(number: number, author: string, draft: boolean, reviewers: string[], updated: number, created = Date.now() - 3 * 3_600_000): Json {
	return {
		url: `https://api.github.com/repos/${REPO}/pulls/${number}`,
		id: 9000 + number,
		html_url: `https://github.com/${REPO}/pull/${number}`,
		number,
		state: "open",
		locked: false,
		title: `Lab change ${number}`,
		user: user(author),
		body: `What change ${number} does.`,
		created_at: iso(created),
		updated_at: iso(updated),
		closed_at: null,
		merged_at: null,
		merge_commit_sha: null,
		assignee: null,
		assignees: [],
		requested_reviewers: reviewers.map(user),
		requested_teams: [],
		labels: [],
		milestone: null,
		draft,
		head: { label: `lab:feature-${number}`, ref: `feature-${number}`, sha: number.toString(16).padStart(40, "0"), repo: { full_name: REPO } },
		base: { label: "lab:main", ref: "main", sha: "f".repeat(40), repo: { full_name: REPO } },
		author_association: "MEMBER",
		auto_merge: null,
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
/** The first user message of the omp session that works in `cwd` (none yet: undefined). */
function firstPrompt(cwd?: string): string | undefined {
	if (!cwd) return undefined;
	for (const rel of new Bun.Glob("sessions/**/*.jsonl").scanSync({ cwd: OMP_AGENT!, onlyFiles: true })) {
		const entries: Json[] = [];
		for (const line of readFileSync(`${OMP_AGENT}/${rel}`, "utf8").split("\n")) {
			try {
				entries.push(JSON.parse(line));
			} catch {}
		}
		// A session file opens with its title entry, then its header.
		if (entries.find((e) => e.type === "session")?.cwd !== cwd) continue;
		const first = entries.find((e) => e.type === "message" && e.message?.role === "user");
		if (first) return textOf(first.message.content);
	}
	return undefined;
}
const mockLines = (needle: string): string[] => (existsSync(MOCK_LOG!) ? readFileSync(MOCK_LOG!, "utf8").split("\n").filter((l) => l.includes(needle)) : []);

// ── tf-hostd fire ──────────────────────────────────────────────────────────────────────────────
async function fire(...args: string[]): Promise<{ code: number; out: string; err: string }> {
	return fired([HOSTD!, "--relay-port", RELAY_PORT!, "fire", ...args], { ...process.env, TF_HOSTD_HOME: HOSTD_HOME }, args.join(" "));
}
/** The host's `fireCommand` as the app shows it to copy, the automation and its options appended: in sh, and
 * without TF_HOSTD_HOME in the environment, so the command alone must name the lab's home. */
async function fireAsShown(command: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const { TF_HOSTD_HOME: _, ...env } = process.env;
	const line = `${command} ${args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ")}`;
	return fired(["sh", "-c", line], env, line);
}
async function fired(cmd: string[], env: Record<string, string | undefined>, what: string): Promise<{ code: number; out: string; err: string }> {
	const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	const res = { code, out: out.trim(), err: err.trim() };
	note("fire", `${what} → exit ${res.code}; stdout ${JSON.stringify(res.out)}; stderr ${JSON.stringify(res.err)}`);
	return res;
}

const pick = (r?: Json) => r && { id: r.id, trigger: r.trigger, status: r.status, branch: r.branch, path: r.path, agentId: r.agentId, error: r.error, event: r.event };

async function main(): Promise<number> {
	note("setup", `automation triggers lab: hostd ${HOSTD}, session ${SESSION}, repo ${WORK}, gh ${GH_DATA}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "triggers-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000).unref?.();

	const list0 = await call("automation.list");
	check(["schedule", "once", "github", "api"].every((k) => list0.triggerKinds?.includes(k)), "the host lists the four trigger kinds", list0.triggerKinds);
	// The lab's home and relay port are not the defaults: the command names both (a `fire` that finds no daemon starts one).
	check(
		typeof list0.fireCommand === "string" && list0.fireCommand.startsWith(`TF_HOSTD_HOME=${HOSTD_HOME} `) && list0.fireCommand.endsWith(` fire --relay-port ${RELAY_PORT}`),
		"fireCommand names the lab's home and relay port",
		list0.fireCommand,
	);

	// GitHub before the save: #1 ready with labuser asked (the baseline), three drafts that change later.
	const old = Date.now() - 3_600_000;
	pulls.set(1, pr(1, "alice", false, ["labuser"], old));
	pulls.set(7, pr(7, "alice", true, ["labuser"], old));
	pulls.set(8, pr(8, "bob", true, ["labuser"], old));
	pulls.set(9, pr(9, "alice", true, ["carol"], old));
	writePulls();

	// a. the user's example, its repository left out
	const github = { kind: "github", event: "pullRequest", actions: ["readyForReview"], filters: [{ field: "author", op: "equals", values: ["alice"] }, { field: "reviewers", op: "equals", values: ["@me"] }] };
	const draft = { name: "Lab review", enabled: true, schedule: "", triggers: [github], cwd: WORK, worktree: true, worktreeMode: "perRun", prompt: "Review this pull request.", plan: false, catchUp: false };
	let a: Json;
	try {
		a = await call("automation.save", draft);
	} catch (e) {
		check(false, "a. the automation with a GitHub trigger saves", String(e));
		note("gh.log", ghLog().slice(-5).join(" | "));
		throw e;
	}
	note("save", `${a.id}: triggers ${JSON.stringify(a.triggers)}`);
	const savedAt: number = a.updatedAt;
	const listed = async (): Promise<{ a: Json; runs: Json[] }> => {
		const l = await call("automation.list");
		return { a: (l.automations ?? []).find((x: Json) => x.id === a.id) ?? {}, runs: (l.runs ?? []).filter((r: Json) => r.automationId === a.id) };
	};
	let now = await listed();
	const gt = (now.a.triggers ?? []).find((t: Json) => t.kind === "github");
	check(gt?.repo === REPO, "a. the trigger's repository resolved to lab/repo at save", now.a.triggers);
	check(ghLog().some((l) => / args=repo view --json nameWithOwner,url$/.test(l)), "a. …through `gh repo view` in its folder", ghLog());
	const watch = (x: Json): Json | undefined => (x.watches ?? []).find((w: Json) => w.repo === REPO);
	const first = await waitFor("the first check of lab/repo", 70_000, async () => {
		now = await listed();
		const w = watch(now.a);
		return w?.checkedAt && w;
	});
	check(!!first?.checkedAt && !first?.error, "a. automation.list shows its watch checked, no error", now.a.watches);

	// b. the baseline starts nothing
	await sleep(5_000);
	now = await listed();
	check(now.runs.length === 0, "b. the pull requests there before the save start nothing", now.runs.map(pick));
	const baselineCalls = ghLog().filter((l) => l.includes("repos/lab/repo/pulls"));
	note("gh", `baseline calls: ${baselineCalls.map((l) => l.replace(/^.* args=/, "")).join(" | ")}`);
	check(baselineCalls.some((l) => l.includes("state=open")) && baselineCalls.some((l) => l.includes("state=all")), "b. the baseline listed open and latest changed pull requests", baselineCalls.length);

	/** The next check of lab/repo after `after` (its checkedAt), or undefined. */
	const nextCheck = async (after: number, ms = 75_000): Promise<Json | undefined> =>
		waitFor(`a check of lab/repo after ${iso(after)}`, ms, async () => {
			const w = watch((await listed()).a);
			return w?.checkedAt > after && w;
		});

	// c. #7 by alice: draft → ready, labuser asked
	const flip7 = Date.now();
	pulls.set(7, pr(7, "alice", false, ["labuser"], flip7));
	writePulls();
	note("github", "#7 (alice, labuser asked) is ready for review now");
	const ghRuns = (runs: Json[]) => runs.filter((r) => r.trigger === "github" || r.trigger === "catchUp");
	const r7 = await waitFor("a run for #7", 90_000, async () => {
		now = await listed();
		return ghRuns(now.runs).find((r) => r.event?.number === 7);
	});
	note("run", `#7: ${JSON.stringify(pick(r7))}`);
	if (!r7) note("hostd", "no run: see hostd.stderr ('GitHub watch', 'automation: firing')");
	check(r7?.trigger === "github" && r7?.status === "started", "c. #7 started a run: trigger github, status started", pick(r7));
	check(/#7\b/.test(r7?.event?.summary ?? "") && /ready for review/.test(r7?.event?.summary ?? ""), "c. its event summary names #7 and ready for review", r7?.event);
	check(r7?.event?.url === `https://github.com/${REPO}/pull/7` && r7?.event?.repo === REPO && (r7?.event?.actions ?? []).includes("readyForReview"), "c. its event has the url, repo and action", r7?.event);
	check(/^automation\/lab-review-pr7-\d{8}-\d{4}(-\d)?$/.test(r7?.branch ?? "") && existsSync(r7?.path ?? "/nonexistent"), "c. branch automation/<slug>-pr7-<stamp> in a fresh worktree (default base: its head branch was never fetched)", pick(r7));
	const p7 = await waitFor("the #7 agent's first prompt", 90_000, () => firstPrompt(r7?.path));
	note("prompt", `#7 agent: ${JSON.stringify((p7 ?? "").slice(0, 400))}`);
	check(
		!!p7 && p7.startsWith("Review this pull request.") && /<automation-event source="github" repo="lab\/repo" event="pullRequest" number="7">/.test(p7) && p7.includes("Pull request #7:") && p7.includes("</automation-event>"),
		"c. its agent's first prompt: the prompt, then an <automation-event> block naming #7",
		p7 ?? `no session in ${r7?.path}; mock: ${mockLines("Review this pull").slice(-2).join(" | ")}`,
	);

	// d. the same change by bob, and by alice without labuser asked
	const flip89 = Date.now();
	pulls.set(8, pr(8, "bob", false, ["labuser"], flip89));
	pulls.set(9, pr(9, "alice", false, ["carol"], flip89));
	writePulls();
	note("github", "#8 (bob, labuser asked) and #9 (alice, carol asked) are ready for review now");
	const seen89 = await nextCheck(flip89);
	await sleep(15_000);
	now = await listed();
	check(!!seen89 && !seen89.error, "d. the watch checked after #8 and #9 changed", watch(now.a));
	check(!ghRuns(now.runs).some((r) => r.event?.number === 8 || r.event?.number === 9), "d. #8 (bob) and #9 (labuser not asked) start nothing", ghRuns(now.runs).map(pick));

	// e. #7 again, unchanged
	const seenAgain = await nextCheck(seen89?.checkedAt ?? Date.now());
	await sleep(15_000);
	now = await listed();
	const for7 = ghRuns(now.runs).filter((r) => r.event?.number === 7);
	check(!!seenAgain && for7.length === 1, "e. #7 seen again unchanged starts nothing more", { check: watch(now.a), runs: for7.map(pick) });
	check(ghRuns(now.runs).length === 1, "b–e. the watch started exactly one run in all", ghRuns(now.runs).map(pick));

	// f. tf-hostd fire
	const refused = await fire(a.id, "--text", "deploy 41 failed");
	check(refused.code === 1 && /API trigger/.test(refused.err), "f. fire without an API trigger exits 1 and says why", refused);
	const unknown = await fire("no-such-automation");
	check(unknown.code === 1, "f. fire of an unknown automation exits 1", unknown);
	a = await call("automation.save", { ...draft, id: a.id, triggers: [{ ...github, repo: REPO }, { kind: "api" }] });
	check((a.triggers ?? []).map((t: Json) => t.kind).join() === "github,api", "f. saved with a GitHub and an API trigger", a.triggers);
	const fired = await fire(a.id, "--text", "deploy 42 failed", "--json");
	let firedRun: Json | undefined;
	try {
		firedRun = JSON.parse(fired.out).run;
	} catch {}
	check(fired.code === 0, "f. fire with an API trigger exits 0", fired);
	const rApi = await waitFor("the api run in automation.list", 30_000, async () => (await listed()).runs.find((r) => r.trigger === "api" && (!firedRun || r.id === firedRun.id)));
	note("run", `api: ${JSON.stringify(pick(rApi))}`);
	check(rApi?.status === "started" && rApi?.event?.summary === "deploy 42 failed", "f. a run with trigger api, its event summary the text", pick(rApi));
	const pApi = await waitFor("the api agent's first prompt", 90_000, () => firstPrompt(rApi?.path));
	check(!!pApi && pApi.startsWith("Review this pull request.") && pApi.includes('<automation-event source="fire">') && pApi.includes("deploy 42 failed"), "f. its agent's first prompt carries the text in a fire block", pApi ?? "no session");
	const byName = await fireAsShown(list0.fireCommand, "Lab review", "--text", "deploy 43 failed");
	check(byName.code === 0, "f. the host's fireCommand as shown, by the automation's name, exits 0", byName);
	// Two fires of the same automation at the same moment: both run, each in its own worktree.
	const both = await Promise.all(["deploy 44 failed", "deploy 45 failed"].map((t) => fire(a.id, "--text", t, "--json")));
	const pair: (Json | undefined)[] = both.map((f) => {
		try {
			return JSON.parse(f.out).run;
		} catch {
			return undefined;
		}
	});
	check(both.every((f) => f.code === 0), "f. two parallel fires of one automation both exit 0", both.map((f) => ({ code: f.code, err: f.err })));
	check(
		pair.every((r) => r?.status === "started" && r?.trigger === "api") && !!pair[0]?.branch && !!pair[1]?.branch && pair[0]?.branch !== pair[1]?.branch && pair[0]?.path !== pair[1]?.path,
		"f. …both runs started, on distinct branches",
		pair.map(pick),
	);
	const listedPair = (await listed()).runs.filter((r) => pair.some((p) => p?.id === r.id));
	check(listedPair.length === 2 && new Set(listedPair.map((r) => r.event?.summary)).size === 2, "f. …and automation.list records both, each with its own text", listedPair.map(pick));

	// g. best of a fan-out
	const variants: Json[] = [];
	for (const key of ["a", "b"]) {
		const branch = `fanout/labfan/${key}`;
		const w = await call("worktree.create", { cwd: WORK, branch, existing: false, trust: false, agent: { kind: "omp", plan: false, prompt: `LABFAN variant ${key}: reply with one word.` } });
		note("worktree", `${branch}: ${JSON.stringify(w)}`);
		check(w.branch === branch && !!w.agent?.agentId, `g. variant ${key}: worktree and agent`, w);
		variants.push({ key, branch, path: w.path, agentId: w.agent?.agentId });
	}
	const task = "LABFAN: reply with one word.";
	const bo = await call("fanout.bestOf", { cwd: WORK, slug: "labfan", task, variants, trust: false, judge: { kind: "omp", plan: false } });
	note("bestOf", JSON.stringify(bo));
	// A second one whose variants are nowhere (gone needs two looks): still waiting when cancelled at once.
	const spare = await call("fanout.bestOf", {
		cwd: WORK,
		slug: "labcancel",
		task,
		variants: [{ key: "x", branch: "fanout/labcancel/x", path: `${WORK}-nowhere/x` }, { key: "y", branch: "fanout/labcancel/y", path: `${WORK}-nowhere/y` }],
		trust: false,
		judge: { kind: "omp", plan: false },
	});
	const cancelled = await call("fanout.bestOfCancel", { id: spare.id });
	check(spare.status === "waiting" && cancelled.status === "cancelled", "g. a fresh best-of cancels", { spare: spare.status, cancelled });
	const waiting = ((await call("fanout.bestOfList")).items ?? []).find((b: Json) => b.id === bo.id);
	check(bo.status === "waiting" && waiting?.status === "waiting", "g. fanout.bestOfList shows it waiting", waiting);
	const ended = await waitFor("the judge to start", 300_000, async () => {
		const b = ((await call("fanout.bestOfList")).items ?? []).find((x: Json) => x.id === bo.id);
		return b && b.status !== "waiting" && b;
	});
	note("bestOf", `ended: ${JSON.stringify(ended)}`);
	note("variants", variants.map((v) => `${v.key}: ${JSON.stringify({ state: agentOf(v.agentId).state, column: agentOf(v.agentId).column, turns: agentOf(v.agentId).turns })}`).join("; "));
	check(ended?.status === "started" && ended?.branch === "fanout/labfan/best" && existsSync(ended?.path ?? "/nonexistent") && ended?.done === 2, "g. once both went idle the judge started on fanout/labfan/best", ended);
	const judge = await waitFor("the judge on the board", 60_000, () => ended?.agentId && agentOf(ended.agentId).id && agentOf(ended.agentId));
	check(judge?.name === "labfan-best", "g. the judge is on the board as labfan-best", judge && { id: judge.id, name: judge.name, cwd: judge.cwd });
	const pJudge = await waitFor("the judge's first prompt", 90_000, () => firstPrompt(ended?.path));
	check(
		!!pJudge && variants.every((v) => pJudge.includes(`branch \`${v.branch}\``) && pJudge.includes(v.path)) && pJudge.includes(task) && pJudge.includes("fanout/labfan/best"),
		"g. its first prompt lists both variants and the task",
		(pJudge ?? "no session").slice(0, 600),
	);
	const after = ((await call("fanout.bestOfList")).items ?? []).find((b: Json) => b.id === spare.id);
	check(after?.status === "cancelled", "g. the cancelled one stays cancelled", after);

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
