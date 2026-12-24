#!/usr/bin/env bun
/**
 * Pull request review lab (architecture §3.40, §6.29): a real omp agent presents pull requests with
 * `present_pull_requests` (bridge 2.10.0) against the real stack, the user's side is played over the
 * lab devserver's /ws with the app's frames, and gh is the lab's stand-in (scripts/lab/pulls/gh). The
 * stack is the agent tools lab's (scripts/lab/agenttools/setup.sh: herdr, the mock provider, omp, tf-devserver,
 * tf-hostd); setup.sh here starts it and puts the fake gh and its data in place.
 *
 *   scripts/lab/pulls/setup.sh <lab> && bun scripts/lab/pulls/drive.ts <lab>
 *
 * Checks: the tool call records a set (the model reads what the user sees, the user's devices get
 * "<agent> wants you to review 2 pull requests" with `open:pulls`, `HostInfo.pulls` lists it);
 * `pulls.get` reads both pull requests through gh, with the stack and the plan; `pulls.diff`; the
 * picture #7's description names comes through `gh api` (`pulls.image`), one it doesn't name is refused;
 * the review (`pulls.update`: order, verdicts); Preview (`pulls.send` dryRun) and Tell the agent while it
 * sits in omp's `wait` on a job of its own: the review ends the wait (the job still runs), the composed text
 * is its next user message (`session.open`), the set is sent; merging one yourself runs
 * `gh pr merge <n> --repo lab/repo --squash --match-head-commit <head>` (never --admin) and a moved head is
 * refused by GitHub's words; the other one merged elsewhere finishes the set by itself (the background look:
 * up to 4 min); the agent marked done and resumed has a new card, and the set goes with it; presenting the
 * finished set again from there with an open pull request is its version 2, the user's turn.
 * GitLab (hosts ≥ 0.10.0; glab is the lab's stand-in, scripts/lab/pulls/glab): a second agent in a
 * checkout whose origin is https://gitlab.example.com/lab/repo.git presents merge request !7 without
 * naming the repository: the set is GitLab's (`forge: gitlab`), read through `glab api` (approvals,
 * the pipeline's jobs by stage, the project's settings and limits), its diff made in the checkout;
 * the review, Tell the agent in merge request words and glab's commands, and merging it yourself runs
 * `glab mr merge 7 -R https://gitlab.example.com/lab/repo --yes --squash --sha <head> --auto-merge=false`;
 * a moved head is refused by GitLab's words. Log: <LOGS>/pulls-<time>.log; exit 0 when every check held.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";

type Json = Record<string, any>;
const lab = process.argv[2];
if (!lab) {
	console.error("usage: bun scripts/lab/pulls/drive.ts <lab>");
	process.exit(64);
}
const env = Object.fromEntries(
	readFileSync(`/tmp/tf-lab-${lab}/lab.env`, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const HOST = "lab";
const GH_LOG = `/tmp/tf-lab-${lab}/logs/gh.log`;
const GLAB_LOG = `/tmp/tf-lab-${lab}/logs/glab.log`;
/** The GitLab checkout setup.sh made (origin https://gitlab.example.com/lab/repo.git). */
const GITLAB_WORK = `${env.ROOT}/home/src/gitlab-lab`;
const logFile = `${env.LOGS}/pulls-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const RID = Date.now().toString(36).slice(-5);
const t0 = Date.now();
const out = (line: string) => {
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
};
const say = (line: string) => out(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`);
const failures: string[] = [];
function check(what: string, ok: boolean, detail: unknown = ""): void {
	const d = typeof detail === "string" ? detail : JSON.stringify(detail);
	out(`${ok ? "ok  " : "FAIL"} ${what}${d ? `: ${d}` : ""}`);
	if (!ok) failures.push(what);
}
async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined> | T | undefined, everyMs = 500): Promise<T> {
	let last = "";
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(everyMs)) {
		try {
			const v = await probe();
			if (v !== undefined) return v;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
	}
	throw new Error(`${what} within ${secs}s${last ? ` (last error: ${last})` : ""}`);
}

const sock = new WebSocket(env.WS);
const pending = new Map<number, PromiseWithResolvers<Json>>();
const notified: Json[] = [];
let infoPulls: Json | undefined;
let nextId = 1;
sock.onmessage = m => {
	const msg = JSON.parse(String(m.data));
	if (msg.event) {
		if (msg.event.type === "notify" && msg.event.hostId === HOST) notified.push(msg.event.notification);
		return;
	}
	const p = pending.get(msg.id);
	pending.delete(msg.id);
	if (msg.error) p?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
	else p?.resolve(msg.result);
};
const opened = Promise.withResolvers<void>();
sock.onopen = () => opened.resolve();
sock.onerror = () => opened.reject(new Error(`cannot open ${env.WS}`));
await opened.promise;
async function call(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
	const id = nextId++;
	const answer = Promise.withResolvers<Json>();
	pending.set(id, answer);
	sock.send(JSON.stringify({ id, hostId: HOST, method, params }));
	// A lab driver: a call that never answers fails the run instead of hanging it.
	const timer = setTimeout(() => answer.reject(new Error(`${method}: no answer within ${timeoutMs / 1000}s`)), timeoutMs);
	try {
		return await answer.promise;
	} finally {
		clearTimeout(timer);
	}
}
const agents = async (): Promise<Json[]> => (await call("state.get", {})).agents ?? [];
const hostInfo = async (): Promise<Json> => (await call("state.get", {})).info ?? {};
const items = async (agentId: string): Promise<Json[]> => (await call("session.open", { agentId, limit: 200 })).items ?? [];
const textOf = (x: Json): string => (typeof x.text === "string" ? x.text : Array.isArray(x.content) ? x.content.map((c: Json) => c.text ?? "").join("") : JSON.stringify(x));
const merges = () => (existsSync(GH_LOG) ? readFileSync(GH_LOG, "utf8").split("\n").filter(l => l.includes("args=pr merge")) : []);
const glabMerges = () => (existsSync(GLAB_LOG) ? readFileSync(GLAB_LOG, "utf8").split("\n").filter(l => l.includes("args=mr merge 7 ")) : []);
/** An omp agent started in `cwd`, once its bridge is live. */
async function startAgent(name: string, cwd: string): Promise<string> {
	const started = await call("agent.start", { target: { kind: "cwd", cwd, label: name }, spec: { kind: "omp", name, model: "mock/lab-1", plan: false } }, 180_000);
	const agentId: string = started.agentId ?? (await until("the started agent", 120, async () => (await agents()).find(a => a.paneId === started.paneId)?.id, 1000));
	const agent = await until("the agent's link", 180, async () => {
		const a = (await agents()).find(x => x.id === agentId);
		return a?.omp?.link === "live" ? a : undefined;
	});
	say(`agent ${name} (${agentId}): omp ${agent.omp.version}, bridge ${agent.omp.bridge}`);
	return agentId;
}
/** The mock's record of a scripted tool call (`ATL-CALL`), once it has one. */
const recorded = (step: string): Json | undefined => {
	const file = `${env.MOCK_DIR}/results.jsonl`;
	if (!existsSync(file)) return undefined;
	return readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).find(r => r.step === step);
};
const toolResult = (step: string) => until("the tool's result", 240, () => recorded(step));
/** Has the agent make one call of `tool`. */
const scripted = (agentId: string, step: string, tool: string, args: Json) => call("agent.prompt", { agentId, text: `ATL-CALL ${JSON.stringify({ step, tool, args })}`, images: [], delivery: "auto" });
const agentOf = async (id: string) => (await agents()).find(a => a.id === id);
/** The set as every device has it (`HostInfo.pulls`). */
const listed = async (id: string): Promise<Json | undefined> => (await hostInfo()).pulls?.sets?.find((s: Json) => s.id === id);
const GH_DATA = `/tmp/tf-lab-${lab}/gh`;

// The devserver deploys and starts the lab's tf-hostd once it is up (a debug build takes a while to hash and
// copy), so setup.sh returns before the host is online: wait until it answers.
await until("host lab answering state.get", 180, () => call("state.get", {}, 10_000), 1000);
// Merges succeed until steps 4 and 9 make them fail.
rmSync(`/tmp/tf-lab-${lab}/gh/MERGE_FAIL`, { force: true });
rmSync(`/tmp/tf-lab-${lab}/glab/MERGE_FAIL`, { force: true });
try {
	// The agent, in the lab's repo.
	const agentId = await startAgent(`prs-${RID}`, env.WORK);

	// 1. Present.
	const step = `${RID}:present`;
	const args = { pulls: [7, 8], repo: "lab/repo", title: `Lab set ${RID}`, note: "**#8** is stacked on #7.", order: [7, 8] };
	await scripted(agentId, step, "present_pull_requests", args);
	const result = await toolResult(step);
	say(`present: ${result.mode}${result.isError ? " ERROR" : ""} ${JSON.stringify(String(result.text).slice(0, 300))}`);
	check("present: a top-level tool call that succeeded", result.mode === "top" && !result.isError, result.mode);
	check("present: the model reads what the user sees and the set id", /Presented 2 pull requests of lab\/repo/.test(result.text) && /set "ps[0-9a-f]+"/.test(result.text), String(result.text).slice(0, 200));
	const info = await until("HostInfo.pulls with the set", 30, async () => {
		const p = (await hostInfo()).pulls;
		return p?.sets?.find((s: Json) => s.agentId === agentId) ? p : undefined;
	});
	const summary = info.sets.find((s: Json) => s.agentId === agentId);
	check("present: HostInfo.pulls lists the set, the user's turn", summary.status === "review" && JSON.stringify(summary.numbers) === "[7,8]", summary);
	const note = await until("the notification", 30, () => notified.find(n => /wants you to review 2 pull requests/.test(n.title ?? "")));
	check("present: the user's devices are notified with open:pulls", (note.actions ?? []).some((a: Json) => a.id === "open:pulls"), { title: note.title, actions: note.actions?.map((a: Json) => a.id) });

	// 2. Review.
	const view = await call("pulls.get", { id: summary.id });
	check("get: both pull requests read through gh", view.pulls?.length === 2 && view.pulls[0].title === "Lab: first change" && view.pulls[1].baseRef === "lab/first", view.pulls?.map((p: Json) => [p.number, p.title, p.baseRef, p.mergeState]));
	check("get: the stack (#8 on #7) and the plan", view.plan.edges.some((e: Json) => e.before === 7 && e.after === 8 && e.kind === "stack") && JSON.stringify(view.plan.order) === "[7,8]", view.plan);
	const diff = await call("pulls.diff", { id: summary.id, number: 7 });
	check("diff: gh pr diff's patch (no checkout of lab/repo on the host: no side to read)", String(diff.patch).includes("+++ b/src/lab.txt") && !diff.root, { root: diff.root, patch: String(diff.patch).slice(0, 80) });
	const src = /src="([^"]+)"/.exec(view.pulls[0].body)?.[1] ?? "";
	const picture = await call("pulls.image", { id: summary.id, number: 7, src });
	check("image: the picture #7's description names, its bytes through gh api", picture.mime === "image/png" && Buffer.from(picture.data, "base64").equals(readFileSync(`${GH_DATA}/assets/${src.split("/").at(-1)}`)), { src, mime: picture.mime });
	const unnamed = await call("pulls.image", { id: summary.id, number: 8, src }).then(() => "", (e: Error) => e.message);
	check("image: a picture the pull request's own description doesn't name is refused", unnamed.startsWith("unsupported:"), unnamed);
	const head7 = view.pulls[0].headOid;
	await call("pulls.update", { id: summary.id, reviews: [{ number: 7, verdict: "approved", head: head7 }, { number: 8, verdict: "changes", note: "Name the flag after what it does.", head: view.pulls[1].headOid }] });

	// 3. Tell the agent.
	const instructions = { merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "squash" };
	const preview = await call("pulls.send", { id: summary.id, instructions, dryRun: true });
	check("send (preview): the approved one in order with its commit, the requested change with the note", /1\. #7 Lab: first change \(approved at [0-9a-f]{7}\)/.test(preview.text) && preview.text.includes("Name the flag after what it does."), preview.text.slice(0, 400));
	// The agent waits on a job of its own that outlasts this run, in the middle of a turn.
	const job = `${RID}:job`;
	await scripted(agentId, job, "bash", { command: "sleep 900 & echo started", i: "Starting a long job" });
	say(`job: ${JSON.stringify(String((await toolResult(job)).text).slice(0, 200))}`);
	const waiting = `${RID}:wait`;
	await until("the agent idle again", 60, async () => ((await agentOf(agentId))?.state !== "working" ? true : undefined));
	await scripted(agentId, waiting, "wait", { i: "Waiting for the job" });
	await until("the agent sitting in wait", 90, async () => ((await agentOf(agentId))?.live?.tool?.name === "wait" ? true : undefined));
	await Bun.sleep(8_000);
	check("send: the agent sits in wait, in the middle of its turn", !recorded(waiting) && (await agentOf(agentId))?.state === "working", (await agentOf(agentId))?.live?.tool);
	const before = (await items(agentId)).length;
	const sentAt = Date.now();
	const sent = await call("pulls.send", { id: summary.id, instructions, message: "Thanks!" });
	check("send: the set is sent, unchanged since", sent.set?.status === "sent" && JSON.stringify(sent.set?.sent?.order) === "[7]" && sent.set?.updatedAt === sent.set?.sent?.at, sent.set?.sent);
	const delivered = await until("the agent's next user message", 60, async () => (await items(agentId)).slice(before).find(x => x.kind === "user" && textOf(x).startsWith("I reviewed the pull requests")), 500);
	check("send: the agent receives the composed message", textOf(delivered) === sent.text, textOf(delivered).slice(0, 160));
	const ended = await until("the end of the wait", 60, () => recorded(waiting));
	const took = Math.round((ended.at - sentAt) / 100) / 10;
	const running = Bun.spawnSync(["pgrep", "-f", "^sleep 900$"]).stdout.toString().trim();
	check("send: the review ended the wait, not the job, which still runs", took < 20 && running !== "", { seconds: took, wait: String(ended.text).slice(0, 200) });

	// 4. Merge it yourself.
	await call("pulls.merge", { id: summary.id, number: 7, method: "squash", deleteBranch: false, head: head7 });
	const merge = merges().at(-1) ?? "";
	check("merge: gh pr merge 7 --repo lab/repo --squash --match-head-commit <the reviewed head>, never --admin", merge.includes(`args=pr merge 7 --repo lab/repo --squash --match-head-commit ${head7}`) && !merge.includes("--admin"), merge);
	const half = await listed(summary.id);
	check("merge: one of two merged leaves the set as it is", half?.ended === 1 && !half?.finished && half?.status === "sent", { ended: half?.ended, status: half?.status });
	await Bun.write(`/tmp/tf-lab-${lab}/gh/MERGE_FAIL`, "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n");
	const refused = await call("pulls.merge", { id: summary.id, number: 8, method: "squash", auto: true, head: view.pulls[1].headOid }).then(() => "", (e: Error) => e.message);
	check("merge: a moved head is refused with GitHub's words and a hint", /Head branch was modified/.test(refused), refused);
	check("merge: auto-merge asks gh for --auto", (merges().at(-1) ?? "").includes("pr merge 8 --repo lab/repo --squash --auto"), merges().at(-1));

	// 4b. The other one merged on GitHub: nobody reads the set, tf-hostd looks by itself.
	const pr8 = JSON.parse(readFileSync(`${GH_DATA}/pr-8.json`, "utf8"));
	const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	await Bun.write(`${GH_DATA}/pr-8.json`, JSON.stringify({ ...pr8, state: "MERGED", mergedAt: at, closedAt: at, mergedBy: { login: "labuser" } }));
	const elsewhere = Date.now();
	const done = await until("the set finished by itself", 300, async () => {
		const s = await listed(summary.id);
		return s?.finished ? s : undefined;
	}, 3000);
	check("finished: both merged, nobody's turn, noticed through one list of the repository's open pull requests", done.finished.merged === 2 && done.ended === 2 && done.status !== "review" && readFileSync(GH_LOG, "utf8").includes("--include repos/lab/repo/pulls?state=open"), { after: `${Math.round((Date.now() - elsewhere) / 1000)} s`, finished: done.finished, status: done.status });
	const nothing = await call("pulls.send", { id: summary.id, instructions }).then(() => "", (e: Error) => e.message);
	check("finished: nothing is sent for it any more", /merged or closed already/.test(nothing), nothing);

	// 4c. The agent marked done and resumed: its session goes on in a new card, and so does the set.
	const session = (await agentOf(agentId))?.omp?.sessionId;
	await call("agent.archive", { agentId, archived: true, close: true });
	await until("the agent parked", 90, async () => ((await agentOf(agentId))?.parked ? true : undefined), 1000);
	await call("agent.resume", { agentId }, 180_000);
	const card = await until("the resumed agent's card", 180, async () => (await agents()).find(a => a.omp?.sessionId === session && !a.parked && a.omp?.link === "live"), 1000);
	const moved = await until("the set under the new card", 20, async () => {
		const s = await listed(summary.id);
		return s?.agentId === card.id ? s : undefined;
	});
	check("session: the set goes with the resumed session to its new card", card.id !== agentId && moved.sessionId === session, { from: agentId, to: card.id });
	const again = `${RID}:present-again`;
	await scripted(card.id, again, "present_pull_requests", { pulls: [7, 8, 9], repo: "lab/repo", title: args.title });
	say(`present again: ${JSON.stringify(String((await toolResult(again)).text).slice(0, 200))}`);
	const second = await listed(summary.id);
	check("session: presented again from there with an open one: version 2, the user's turn", second?.version === 2 && second?.status === "review" && !second?.finished && second?.ended === 2, second);

	// 5. GitLab: an agent in a checkout of gitlab.example.com/lab/repo presents merge request !7 without
	// naming the repository (its iid: the tool takes numbers).
	const glAgentId = await startAgent(`mrs-${RID}`, GITLAB_WORK);
	const glStep = `${RID}:present-gitlab`;
	const glArgs = { pulls: [7], title: "Lab GitLab set", note: "One merge request: **!7**." };
	await scripted(glAgentId, glStep, "present_pull_requests", glArgs);
	const glResult = await toolResult(glStep);
	say(`gitlab present: ${glResult.mode}${glResult.isError ? " ERROR" : ""} ${JSON.stringify(String(glResult.text).slice(0, 300))}`);
	check("gitlab present: a top-level tool call that succeeded", glResult.mode === "top" && !glResult.isError, glResult.mode);
	check("gitlab present: the model reads a merge request of the checkout's GitLab project", /Presented 1 merge request of gitlab\.example\.com\/lab\/repo/.test(glResult.text) && /- !7 Lab: GitLab change: open/.test(glResult.text), String(glResult.text).slice(0, 240));
	const glInfo = await until("HostInfo.pulls with the GitLab set", 30, async () => {
		const p = (await hostInfo()).pulls;
		return p?.sets?.find((s: Json) => s.agentId === glAgentId) ? p : undefined;
	});
	const glSummary = glInfo.sets.find((s: Json) => s.agentId === glAgentId);
	check("gitlab present: HostInfo.pulls lists the set as GitLab's, and glab among the host's forges", glSummary.forge === "gitlab" && glSummary.repo === "gitlab.example.com/lab/repo" && (glInfo.forges ?? []).some((f: Json) => f.cli === "glab" && f.installed), { summary: glSummary, forges: glInfo.forges });
	const glNote = await until("the GitLab notification", 30, () => notified.find(n => /wants you to review 1 merge request/.test(n.title ?? "")));
	check("gitlab present: the user's devices are notified in merge request words", (glNote.actions ?? []).some((a: Json) => a.id === "open:pulls"), glNote.title);

	// 6. Review.
	const glView = await call("pulls.get", { id: glSummary.id });
	const mr: Json = glView.pulls?.[0] ?? {};
	check("gitlab get: !7 read through glab api: approvals, the pipeline's jobs by stage", mr.number === 7 && mr.approvals?.required === 2 && mr.approvals?.left === 1 && mr.reviewDecision === "REVIEW_REQUIRED" && (mr.checks ?? []).some((c: Json) => c.workflow === "test" && c.state === "FAILED (allowed)" && c.bucket === "pass"), { number: mr.number, approvals: mr.approvals, checks: mr.checks?.map((c: Json) => [c.workflow, c.name, c.state]) });
	check("gitlab get: the project's settings: merge or squash, never rebase, and what GitLab can't do", glView.repo?.forge === "gitlab" && JSON.stringify(glView.repo?.methods) === '["merge","squash"]' && (glView.repo?.limits ?? []).includes("no rebase merge"), glView.repo);
	const glDiff = await call("pulls.diff", { id: glSummary.id, number: 7 });
	check("gitlab diff: made in the checkout, where the merge request's commits are", !!glDiff.root && String(glDiff.patch).includes("+++ b/src/gitlab.txt"), { root: glDiff.root, patch: String(glDiff.patch).slice(0, 80) });
	const glSrc = /\]\((\/uploads\/[^)]+)\)/.exec(mr.body ?? "")?.[1] ?? "";
	const glPicture = await call("pulls.image", { id: glSummary.id, number: 7, src: glSrc });
	check("gitlab image: the project's upload its description names, through glab api", glPicture.mime === "image/png" && readFileSync(GLAB_LOG, "utf8").includes(`args=api --hostname gitlab.example.com projects/lab%2Frepo${glSrc}`), { src: glSrc, mime: glPicture.mime });
	const glHead: string = mr.headOid;
	await call("pulls.update", { id: glSummary.id, reviews: [{ number: 7, verdict: "approved", head: glHead }] });

	// 7. Tell the agent.
	const glInstructions = { merge: true, fixConflicts: true, waitCi: true, deleteBranch: false, method: "squash" };
	const glPreview = await call("pulls.send", { id: glSummary.id, instructions: glInstructions, dryRun: true });
	check("gitlab send (preview): merge request words and glab's commands", glPreview.text.startsWith("I reviewed the merge requests you presented in TeleFlock") && /1\. !7 Lab: GitLab change \(approved at [0-9a-f]{7}\)/.test(glPreview.text) && glPreview.text.includes("`glab mr merge <iid> --squash --sha <its head commit> --yes`") && !glPreview.text.includes("gh pr"), glPreview.text.slice(0, 600));
	const glBefore = (await items(glAgentId)).length;
	const glSent = await call("pulls.send", { id: glSummary.id, instructions: glInstructions });
	check("gitlab send: the set is sent", glSent.set?.status === "sent" && JSON.stringify(glSent.set?.sent?.order) === "[7]", glSent.set?.sent);
	const glDelivered = await until("the GitLab agent's next user message", 60, async () => (await items(glAgentId)).slice(glBefore).find(x => x.kind === "user" && textOf(x).startsWith("I reviewed the merge requests")), 1000);
	check("gitlab send: the agent receives the composed message", textOf(glDelivered) === glSent.text, textOf(glDelivered).slice(0, 160));

	// 8. Merge it yourself.
	const glMerged = await call("pulls.merge", { id: glSummary.id, number: 7, method: "squash", deleteBranch: false, head: glHead });
	const glMerge = glabMerges().at(-1) ?? "";
	check("gitlab merge: glab mr merge 7 -R <the project> --yes --squash --sha <the reviewed head>, now (never --rebase)", glMerge.includes(`args=mr merge 7 -R https://gitlab.example.com/lab/repo --yes --squash --sha ${glHead} --auto-merge=false`) && !glMerge.includes("--rebase"), glMerge);
	check("gitlab merge: merged, said in merge request words", glMerged.merged === true && glMerged.message === "Merged !7", glMerged);
	const glDone = await listed(glSummary.id);
	check("gitlab merge: its only merge request merged: the set is finished at once", glDone?.finished?.merged === 1, glDone?.finished);

	// 9. A moved head is refused by GitLab's words.
	await Bun.write(`/tmp/tf-lab-${lab}/glab/MERGE_FAIL`, "ERROR: SHA does not match HEAD of source branch: 0000000\n");
	const glRefused = await call("pulls.merge", { id: glSummary.id, number: 7, method: "squash", head: glHead }).then(() => "", (e: Error) => e.message);
	check("gitlab merge: a moved head is refused with GitLab's words", /SHA does not match HEAD of source branch/.test(glRefused), glRefused);
	infoPulls = (await hostInfo()).pulls;
	say(`HostInfo.pulls rev ${infoPulls?.rev}: ${JSON.stringify(infoPulls?.sets?.map((s: Json) => [s.id, s.forge ?? "github", s.status]))}`);
} catch (e) {
	check("the run came through", false, e instanceof Error ? e.message : String(e));
}
sock.close();
out(failures.length ? `FAILED: ${failures.length} check(s): ${failures.join("; ")}` : "all checks held");
process.exit(failures.length ? 1 : 0);
