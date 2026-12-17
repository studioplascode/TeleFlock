#!/usr/bin/env bun
/**
 * Git hosting lab (architecture §3.41): one lab host with a repository on a self-managed GitLab
 * (code.example.org, known only from the lab's glab config) and one on GitHub, played the way the app
 * plays it through `tf-hostd attach` (hello first), against the fake glab and gh (scripts/lab/forge/{glab,gh},
 * whose calls are logged to <lab>/logs/{glab,gh}.log). setup.sh prepares the lab.
 *
 *   a  the board: the GitLab worktree's repository is `forge: gitlab`, the GitHub one's `forge: github`
 *   b  Host setup's Git hosting facts: `forges` has both, glab is signed in (`glabSignedIn`), and
 *      `glab.authStatus` lists the self-managed host's account
 *   c  Ship before a merge request: `gh.prStatus` says `forge: gitlab` and no merge request; gh is never run
 *   d  Ship's create: `gh.prCreate` runs `glab mr create … --source-branch feat/ship --target-branch main --yes
 *      -R https://code.example.org/lab/sub/app` and answers merge request !7 at the branch's head
 *   e  Ship's status: !7 open, its head pipeline's jobs counted, GitLab's merge status in GitHub's words
 *   f  merge refused: `rebase` (`invalid_params`), and a head that moved (`--sha` of the old head, glab's
 *      "SHA does not match" with the hint that the branch moved)
 *   g  merge: `glab mr merge 7 -R … --yes --squash --remove-source-branch --sha <head> --auto-merge=false`,
 *      then `gh.prStatus` says merged
 *   h  the GitHub repository's status still goes through `gh pr view` (no forge field), never glab
 *   i  glab signed out: the GitLab status fails as `glab_error` naming the host, the GitHub one still answers
 *
 * Usage: scripts/lab/run forge -- bun scripts/lab/forge/drive.ts
 * Exit 0: every check held; 2: a check failed; 1: error. Log: <lab>/logs/drive.log.
 */
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;
const L: Record<string, string> = {};
for (const line of readFileSync("/tmp/tf-lab-forge/lab.env", "utf8").split("\n")) {
	const m = /^([A-Z_0-9]+)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
const { HOSTD, SESSION, RELAY_PORT, LOGS, LAB, SRC } = L as Record<string, string>;
const failures: string[] = [];
const t0 = Date.now();
const out = (line: string) => {
	console.log(line);
	appendFileSync(`${LOGS}/drive.log`, `${line}\n`);
};
const note = (kind: string, text: string) => out(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(5)} ${text}`);
function check(ok: boolean, what: string, detail?: unknown) {
	if (ok) note("ok", what);
	else {
		failures.push(what);
		note("FAIL", `${what}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
	}
}
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd }).stdout.toString().trim();
const glabLog = () => readFileSync(`${LOGS}/glab.log`, "utf8");
const ghLog = () => readFileSync(`${LOGS}/gh.log`, "utf8");

// ── tf-hostd attach ─────────────────────────────────────────────────────────────────────────────
const attach = Bun.spawn([HOSTD!, "--relay-port", RELAY_PORT!, "attach", "--session", SESSION!], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(`${LOGS}/drive.attach.stderr`) });
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error & { code?: string; hint?: string }) => void }>();
let nextId = 1;
const welcome = Promise.withResolvers<void>();
const send = (msg: Json) => {
	attach.stdin.write(`${JSON.stringify(msg)}\n`);
	attach.stdin.flush();
};
function call(method: string, params: Json = {}): Promise<Json> {
	const id = nextId++;
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	pending.set(id, { resolve, reject });
	send({ t: "req", id, method, params });
	return promise;
}
async function fails(method: string, params: Json): Promise<(Error & { code?: string; hint?: string }) | undefined> {
	try {
		await call(method, params);
		return undefined;
	} catch (e) {
		return e as Error & { code?: string; hint?: string };
	}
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

const glDir = `${SRC}/gl-app-wt/ship`;
const ghDir = `${SRC}/gh-app-wt/gh`;
const glHead = git(glDir, "rev-parse", "HEAD");
rmSync(`${LAB}/glab/SIGNED_OUT`, { force: true });
note("info", `tf-hostd ${HOSTD} (copied from ${L.HOSTD_FROM}, built ${L.HOSTD_BUILT}, sha256 ${L.HOSTD_SHA256?.slice(0, 16)}…)`);

try {
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "forge-driver" }, herdrSession: SESSION });
	await Promise.race([welcome.promise, sleep(90_000).then(() => Promise.reject(new Error("no welcome within 90 s")))]);

	// a: the board's repositories, by their remotes.
	const repos = async () => {
		for (let i = 0; i < 120; i++) {
			const ws = ((await call("state.get")).workspaces ?? []) as Json[];
			const gl = ws.find((w) => w.repo?.root?.endsWith("/gl-app"));
			const gh = ws.find((w) => w.repo?.root?.endsWith("/gh-app"));
			if (gl?.repo && gh?.repo) return { gl: gl.repo, gh: gh.repo };
			await sleep(500);
		}
		return undefined;
	};
	const board = await repos();
	check(board?.gl.forge === "gitlab", "a: the self-managed GitLab repository (known only to glab's config) is forge gitlab on the board", board?.gl);
	check(board?.gh.forge === "github", "a: the GitHub repository is forge github", board?.gh);

	// b: Host setup's Git hosting facts and glab's sign-in.
	const setup = await call("host.setup");
	check(JSON.stringify([...(setup.forges ?? [])].sort()) === JSON.stringify(["github", "gitlab"]), "b: Host setup lists both forges", setup.forges);
	const glab = await call("glab.authStatus");
	const account = (glab.accounts ?? []).find((a: Json) => a.host === "code.example.org");
	check(glab.installed === true && account?.login === "labuser" && account?.ok === true, "b: glab.authStatus lists the self-managed host's working account", glab);
	const again = await call("host.setup");
	check(again.glabSignedIn === true, "b: Host setup says glab is signed in", again.glabSignedIn);
	check(!(again.issues ?? []).some((i: Json) => i.id === "install-glab" || i.id === "sign-in-glab"), "b: no glab item left to do", again.issues);

	// c: Ship before a merge request exists.
	const ghCallsBefore = ghLog().split("\n").filter(Boolean).length;
	const none = await call("gh.prStatus", { cwd: glDir });
	check(none.forge === "gitlab" && !none.pr, "c: no merge request yet, forge gitlab", none);

	// d: create.
	const created = await call("gh.prCreate", { cwd: glDir, title: "Lab: ship it", body: "From the lab", draft: false, base: "main" });
	check(created.forge === "gitlab" && created.number === 7 && created.url === "https://code.example.org/lab/sub/app/-/merge_requests/7", "d: gh.prCreate made merge request !7", created);
	check(created.headSha === glHead, "d: at the branch's head", { want: glHead, got: created.headSha });
	check(/args=mr create --title Lab: ship it --description From the lab --source-branch feat\/ship --yes -R https:\/\/code\.example\.org\/lab\/sub\/app --target-branch main/.test(glabLog()), "d: glab mr create with title, description, source and target branch, --yes, -R the project URL");

	// e: status.
	const open = await call("gh.prStatus", { cwd: glDir });
	check(open.forge === "gitlab" && open.pr?.number === 7 && open.pr?.state === "OPEN", "e: the open merge request", open.pr);
	const c = open.pr?.checks ?? {};
	check(c.passed === 3 && c.failed === 1 && c.pending === 2, "e: its head pipeline's jobs counted (allowed failure and manual pass, cancelled fails)", c);
	check(open.pr?.mergeState === "CLEAN" && open.pr?.mergeable === true && open.pr?.baseRef === "main", "e: GitLab's merge status as GitHub's CLEAN", open.pr);

	// f: refusals.
	const rebase = await fails("gh.prMerge", { cwd: glDir, method: "rebase", deleteBranch: false, head: glHead });
	check(rebase?.code === "invalid_params", "f: rebase is refused on GitLab", rebase?.message);
	const moved = await fails("gh.prMerge", { cwd: glDir, method: "squash", deleteBranch: true, head: "0000000000000000000000000000000000000000" });
	check(moved?.code === "glab_error" && /moved/.test(moved?.hint ?? ""), "f: a head that moved is refused with the hint", { message: moved?.message, hint: moved?.hint });

	// g: merge.
	await call("gh.prMerge", { cwd: glDir, method: "squash", deleteBranch: true, head: glHead });
	const mergeLine = glabLog().split("\n").filter((l) => l.includes("args=mr merge 7 ")).pop() ?? "";
	check(mergeLine.includes(`exit=0`) && mergeLine.includes(`args=mr merge 7 -R https://code.example.org/lab/sub/app --yes --squash --remove-source-branch --sha ${glHead} --auto-merge=false`), "g: glab mr merge pinned to the head, squash, source branch removed, not left to auto-merge", mergeLine);
	const merged = await call("gh.prStatus", { cwd: glDir });
	check(merged.pr?.state === "MERGED" && merged.pr?.number === 7, "g: the merge request reads merged", merged.pr);
	check(ghLog().split("\n").filter(Boolean).length === ghCallsBefore, "c–g: gh was never run for the GitLab repository");

	// h: GitHub unchanged.
	const glabCalls = glabLog().split("\n").filter(Boolean).length;
	const gh = await call("gh.prStatus", { cwd: ghDir });
	check(gh.pr?.number === 12 && gh.pr?.state === "OPEN" && gh.forge === undefined && gh.pr?.forge === undefined, "h: the GitHub repository answers through gh, without forge fields", gh);
	check(/args=pr view --json number,url,title,state,isDraft,mergeable,statusCheckRollup,mergeStateStatus,baseRefName,headRefOid/.test(ghLog()), "h: gh pr view ran as before (plus the head commit)");
	check(glabLog().split("\n").filter(Boolean).length === glabCalls, "h: glab was not run for the GitHub repository");

	// i: glab signed out.
	writeFileSync(`${LAB}/glab/SIGNED_OUT`, "");
	const out1 = await fails("gh.prStatus", { cwd: glDir });
	check(out1?.code === "glab_error" && /no working sign-in for code\.example\.org/.test(out1?.message ?? "") && /glab auth login --hostname code\.example\.org/.test(out1?.hint ?? ""), "i: signed out: glab_error naming the host and how to sign in", { message: out1?.message, hint: out1?.hint });
	const stillGh = await call("gh.prStatus", { cwd: ghDir });
	check(stillGh.pr?.number === 12, "i: the GitHub repository still answers");
	rmSync(`${LAB}/glab/SIGNED_OUT`, { force: true });
} catch (e) {
	failures.push(String(e));
	note("FAIL", e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
	attach.kill();
}
note(failures.length ? "FAIL" : "ok", failures.length ? `${failures.length} check(s) failed` : "every check held");
process.exit(failures.length ? 2 : 0);
