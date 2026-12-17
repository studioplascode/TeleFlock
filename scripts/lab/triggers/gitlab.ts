#!/usr/bin/env bun
/**
 * Automation triggers lab, GitLab triggers end to end (architecture §3.11 "GitLab triggers", "Security"): plays the
 * TeleFlock app against the lab tf-hostd (`tf-hostd attach`) and GitLab through the fake glab (setup.sh), on a real
 * herdr, git and omp (mock provider), and checks:
 *
 *   1. the host offers GitLab triggers (glab installed): `triggerKinds` lists `gitlab`, and a save resolves the named
 *      project through glab (`projects/lab%2Ftools%2Fapp`);
 *   2. the watch reads gitlab.com's lab/tools/app as public (its own watch, `forge: gitlab`), and its first check takes
 *      a baseline: the merge request already open starts nothing;
 *   3. who starts a run, by role in the project: of four new merge requests, a stranger's (no member, 404), a stranger's
 *      from a fork (its source project is not the project), a reporter's and a developer's, only the developer's starts
 *      a run of the automation that takes developers, maintainers and owners (the app's default); the one that takes
 *      anyone runs all four, and the app's warning state holds for it (a public project, anyone's merge requests);
 *   4. the runs: `trigger: gitlab`, `!5 … · opened`, the merge request's page, branch automation/<slug>-mr5-…; the
 *      developer's prompt names their role and suggests `glab mr checkout`, the fork's says untrusted code and never
 *      suggests a checkout;
 *   5. each author's role is asked once (`members/all/<id>`), for both automations: the watch keeps it.
 *
 * Usage: scripts/lab/run <lab> -- nsenter --net=<ns> bun scripts/lab/triggers/gitlab.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Log: <LOGS>/gitlab-<time>.log. Exit 0 when every check held, 2 when one failed, 1 on an error.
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
const { HOSTD, SESSION, RELAY_PORT, WORK, HOSTD_HOME, LOGS, GLAB_DATA, GLAB_LOG, OMP_AGENT } = L as Record<string, string>;
if (!HOSTD || !HOSTD_HOME?.startsWith("/tmp/") || !WORK?.startsWith("/tmp/") || !GLAB_DATA?.startsWith("/tmp/") || !LOGS?.startsWith("/tmp/")) {
	console.error("gitlab: need --lab-env of a lab under /tmp whose setup.sh plays glab (GLAB_DATA)");
	process.exit(1);
}
if (process.env.TF_HOSTD_HOME !== HOSTD_HOME) {
	console.error(`gitlab: run me through scripts/lab/run (TF_HOSTD_HOME is ${process.env.TF_HOSTD_HOME}, the lab's is ${HOSTD_HOME})`);
	process.exit(1);
}

const logFile = `${LOGS}/gitlab-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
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
const attach = Bun.spawn([HOSTD, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/gitlab.attach.stderr`) });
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

// ── GitLab, as the fake glab plays it ──────────────────────────────────────────────────────────
const PROJECT = "lab/tools/app";
const PROJECT_ID = 77;
const PAGE = `https://gitlab.com/${PROJECT}`;
const DEVELOPERS = ["owner", "maintainer", "developer"];
/** People on gitlab.com: alice develops the project, rita reports on it, the stranger is no member. */
const PEOPLE = { alice: { id: 101, access: 30 }, rita: { id: 102, access: 20 }, stranger: { id: 103, access: 0 } } as const;
type Person = keyof typeof PEOPLE;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
const author = (who: Person) => ({ id: PEOPLE[who].id, username: who, name: who, state: "active", web_url: `https://gitlab.com/${who}` });
/** An open merge request as `GET projects/:id/merge_requests` lists it; `fork`: from the stranger's fork (project 88). */
function mr(iid: number, who: Person, o: { at: number; fork?: boolean }): Json {
	return {
		id: 5000 + iid,
		iid,
		project_id: PROJECT_ID,
		title: `Lab change ${iid}`,
		description: `What change ${iid} does.`,
		state: "opened",
		created_at: iso(o.at),
		updated_at: iso(o.at),
		merged_at: null,
		closed_at: null,
		target_branch: "main",
		source_branch: `feature-${iid}`,
		source_project_id: o.fork ? 88 : PROJECT_ID,
		target_project_id: PROJECT_ID,
		author: author(who),
		assignees: [],
		reviewers: [],
		labels: [],
		draft: false,
		work_in_progress: false,
		sha: iid.toString(16).padStart(40, "0"),
		detailed_merge_status: "mergeable",
		web_url: `${PAGE}/-/merge_requests/${iid}`,
	};
}
const mrs = new Map<number, Json>();
function writeJson(name: string, value: unknown): void {
	const tmp = `${GLAB_DATA}/${name}.json.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
	renameSync(tmp, `${GLAB_DATA}/${name}.json`);
}
const glabLog = (): string[] => (existsSync(GLAB_LOG!) ? readFileSync(GLAB_LOG!, "utf8").split("\n").filter(Boolean) : []);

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
const block = (prompt?: string) => prompt?.slice(prompt.indexOf("<automation-event"));

const pick = (r?: Json) => r && { trigger: r.trigger, status: r.status, branch: r.branch, error: r.error, event: r.event };
const draftOf = (name: string, authors?: string[]): Json => ({
	name,
	enabled: true,
	schedule: "",
	triggers: [{ kind: "gitlab", repo: PROJECT, event: "pullRequest", actions: ["opened"], filters: [], authors: authors ?? [] }],
	cwd: WORK!,
	worktree: true,
	worktreeMode: "perRun",
	prompt: "Review this merge request.",
	plan: false,
	catchUp: false,
});
async function state(id: string): Promise<{ a: Json; runs: Json[] }> {
	const l = await call("automation.list");
	return { a: (l.automations ?? []).find((x: Json) => x.id === id) ?? {}, runs: (l.runs ?? []).filter((r: Json) => r.automationId === id) };
}
const watchOf = (a: Json): Json | undefined => (a.watches ?? []).find((w: Json) => w.repo === PROJECT && w.forge === "gitlab");
async function pause(saved: Json): Promise<void> {
	await call("automation.save", { ...draftOf(saved.name), triggers: saved.triggers, id: saved.id, enabled: false });
}
/** The automation's run for merge request `n`, once it is recorded. */
const runFor = (id: string, n: number, ms: number) => waitFor(`a run of ${id} for !${n}`, ms, async () => (await state(id)).runs.find((r) => r.event?.number === n));

async function main(): Promise<number> {
	note("setup", `gitlab lab: hostd ${HOSTD}, session ${SESSION}, repo ${WORK}, glab ${GLAB_DATA}`);
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "triggers-gitlab" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000).unref?.();

	// ── 1. the host offers GitLab triggers, a save resolves the project through glab ──
	const listed = await call("automation.list");
	check((listed.triggerKinds ?? []).includes("gitlab"), "1. triggerKinds lists gitlab (glab is installed)", listed.triggerKinds);
	writeJson(
		"members",
		(["alice", "rita"] as const).map((who) => ({ ...author(who), access_level: PEOPLE[who].access, membership_state: "active" })),
	);
	mrs.set(1, mr(1, "alice", { at: Date.now() - 3_600_000 }));
	writeJson("mrs", [...mrs.values()]);
	const devs = await call("automation.save", draftOf("GitLab devs", DEVELOPERS));
	const anyone = await call("automation.save", draftOf("GitLab anyone"));
	note("save", `${devs.id} ${JSON.stringify(devs.triggers)}; ${anyone.id} ${JSON.stringify(anyone.triggers)}`);
	check(devs.triggers?.[0]?.kind === "gitlab" && devs.triggers?.[0]?.repo === PROJECT && anyone.triggers?.[0]?.repo === PROJECT, "1. both saved with their GitLab trigger on lab/tools/app");
	const resolved = glabLog().filter((l) => / args=api --hostname gitlab\.com --include projects\/lab%2Ftools%2Fapp$/.test(l));
	check(resolved.some((l) => l.includes("status=200 exit=0")), "1. the save asked GitLab for the project through glab", resolved.map((l) => l.replace(/^.* status=/, "status=")));

	// ── 2. its own watch: public, a baseline first ──
	const checked = await waitFor("the first check of lab/tools/app", 90_000, async () => {
		const w = watchOf((await state(anyone.id)).a);
		return w?.checkedAt && w.public !== undefined && w;
	});
	check(checked?.public === true && !checked?.error, "2. the GitLab watch read lab/tools/app as public, its check without error", checked);
	const baseline = [...(await state(devs.id)).runs, ...(await state(anyone.id)).runs];
	check(baseline.length === 0, "2. the merge request already open (!1) started nothing: the first check is a baseline", baseline.map(pick));
	const warns = (a: Json) => (a.triggers ?? []).some((t: Json) => t.kind === "gitlab" && t.event !== "release" && !t.authors?.length && watchOf(a)?.public === true);
	const [aAnyone, aDevs] = [(await state(anyone.id)).a, (await state(devs.id)).a];
	check(warns(aAnyone) && !warns(aDevs), "3. the app's warning state: the anyone trigger on a public project warns, the developers one doesn't", {
		anyone: aAnyone.triggers,
		devs: aDevs.triggers,
		watch: watchOf(aAnyone),
	});

	// ── 3. who starts a run ──
	const at = Date.now() + 2_000;
	mrs.set(2, mr(2, "stranger", { at }));
	mrs.set(3, mr(3, "stranger", { at: at + 1_000, fork: true }));
	mrs.set(4, mr(4, "rita", { at: at + 2_000 }));
	mrs.set(5, mr(5, "alice", { at: at + 3_000 }));
	writeJson("mrs", [...mrs.values()]);
	note("gitlab", "!2 opened by stranger (no member); !3 by stranger from the fork project 88; !4 by rita (reporter); !5 by alice (developer)");
	const devs5 = await runFor(devs.id, 5, 150_000);
	const any: Record<number, Json | undefined> = {};
	for (const n of [2, 3, 4, 5]) any[n] = await runFor(anyone.id, n, 60_000);
	await sleep(5_000);
	const devsRuns = (await state(devs.id)).runs;
	check(devs5?.status === "started" && devs5?.trigger === "gitlab", "3. the developer's merge request (!5) starts a run of the developers automation", pick(devs5));
	check(
		devsRuns.length === 1 && !devsRuns.some((r) => [2, 3, 4].includes(r.event?.number)),
		"3. the stranger's (!2), the fork's (!3) and the reporter's (!4) start no run of it",
		devsRuns.map(pick),
	);
	check(
		[2, 3, 4, 5].every((n) => any[n]?.status === "started" && any[n]?.trigger === "gitlab"),
		"3. the automation that takes anyone runs all four",
		[2, 3, 4, 5].map((n) => pick(any[n])),
	);

	// ── 4. the runs ──
	check(
		devs5?.event?.forge === "gitlab" &&
			devs5?.event?.summary === "!5 Lab change 5 · opened" &&
			devs5?.event?.url === `${PAGE}/-/merge_requests/5` &&
			devs5?.event?.repo === PROJECT &&
			/^automation\/gitlab-devs-mr5-\d{8}-\d{4}$/.test(devs5?.branch ?? ""),
		"4. its event: forge gitlab, `!5 Lab change 5 · opened`, the merge request's page, branch automation/gitlab-devs-mr5-…",
		pick(devs5),
	);
	const prompt5 = await waitFor("the first prompt of the developer's run", 60_000, async () => firstPrompt(devs5?.path));
	check(
		!!prompt5?.includes(`<automation-event source="gitlab" repo="${PROJECT}" event="mergeRequest" number="5">`) &&
			!!prompt5?.includes("Author: alice (a developer in the project)") &&
			!!prompt5?.includes(`glab mr checkout 5 -R ${PAGE}`) &&
			!prompt5?.includes("Untrusted code"),
		"4. its prompt: GitLab's block, the author's role, a `glab mr checkout` hint",
		block(prompt5),
	);
	const prompt3 = await waitFor("the first prompt of the fork's run", 60_000, async () => firstPrompt(any[3]?.path));
	check(
		!!prompt3?.includes("Untrusted code: its changes come from a fork") &&
			!!prompt3?.includes("Head branch in: a fork (GitLab project 88)") &&
			!!prompt3?.includes("Author: stranger (not a member of the project)") &&
			!prompt3?.includes("glab mr checkout"),
		"4. the fork's prompt: untrusted code from a fork, no member, no `glab mr checkout`",
		block(prompt3),
	);

	// ── 5. each role asked once ──
	const roles = glabLog().filter((l) => l.includes("/members/all/"));
	const asked = (id: number, status: number) => roles.filter((l) => l.includes(`/members/all/${id}`) && l.includes(`status=${status} `)).length;
	note("glab", roles.map((l) => l.replace(/^.* status=(\d+) exit=(\d+).*\/members\/all\/(\d+)$/, "$3:$1")).join(", "));
	check(asked(101, 200) === 1 && asked(102, 200) === 1 && asked(103, 404) === 1 && roles.length === 3, "5. each author's role was asked once (alice 30, rita 20, the stranger 404), for both automations", roles.length);
	const listings = glabLog().filter((l) => l.includes("/merge_requests?") && l.includes("updated_after="));
	check(listings.length > 0, "5. later checks list merge requests changed since the last one (`updated_after`, oldest first)", listings.at(-1)?.replace(/^.* args=/, ""));

	await pause(devs);
	await pause(anyone);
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
