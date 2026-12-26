#!/usr/bin/env bun
/**
 * Flock-aware dictation lab driver (lab: scripts/lab/rambler/slow.sh <lab>): one Rambler call as the session composer
 * makes it, through the lab's real path (app core → tf-devserver → tf-hostd → omp → the Rambler lab's mock model),
 * with the target agent's context and vocabulary.
 *
 * In the lab's home it makes a small git repository (`shop`: src/api/index.ts and src/web/index.ts, one
 * src/auth/middleware.ts, src/net/upload.ts, and a branch adding `uploadWithRetry`), starts an omp agent there
 * (`agent.start`; the mock answers its prompt), then dictates to it as the composer does (`useRamblerDictation`):
 * `createRambler` with `rewrite` = `suggestRamble(lab, input, {role: tiny})` and `context` =
 * `rambleContext({hostId, agentId})`, utterances pushed, then `finish()`. The mock answers with the
 * transcript tidied, so the transcript names files with `@` as a model writes them: `@middleware.ts` (one listed file
 * has that name), `@index.ts` (two have it) and `@notes.txt` (none).
 *
 * Checks (exit 1 when one fails):
 *   - `session.vocabulary` answers the repository's files, both index.ts marked ambiguous, and identifiers
 *     (`uploadWithRetry`, from the agent's prompt and the branch's commits);
 *   - `session.dictationContext` answers the agent's newest exchange, and the repository in short for its folder;
 *   - the prompt `ai.complete` sends holds <target> (repository, branch, agent, its task), <conversation>
 *     with the agent's prompt and answer, <vocabulary> with those files and names, and the transcript;
 *   - the mock got a user message as long as that prompt and omp's date reminder before it;
 *   - the result has `@src/auth/middleware.ts`, and `index.ts` and `notes.txt` without `@`;
 *   - the composer would underline `@src/auth/middleware.ts` as said "@middleware.ts" (`findReplacements`).
 * Report: <logs>/context.json (the prompt in full, the vocabulary, the result, the mock's log lines).
 *
 * Usage: bun scripts/lab/dictation/context.ts <lab>     (start the lab first: scripts/lab/rambler/slow.sh <lab>)
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prewarmRamble, suggestRamble } from "../../../src/core/ai";
import { startCoreWith } from "../../../src/core/client";
import { agentKey } from "../../../src/core/index";
import { createRambler, type RambleContext } from "../../../src/core/rambler";
import { coreStore } from "../../../src/core/store/store";
import { createWsTransport } from "../../../src/core/transport/ws";
import { findReplacements } from "../../../src/features/dictation/replacements";
import { rambleContext, rambleTerms } from "../../../src/features/dictation/rambleContext";

type Json = Record<string, any>;

const lab = process.argv[2];
if (!lab || lab.startsWith("-")) {
	console.log("usage: bun scripts/lab/dictation/context.ts <lab>   (lab: scripts/lab/rambler/slow.sh <lab>)");
	process.exit(lab ? 0 : 64);
}
const root = `/tmp/tf-lab-${lab}`;
const envFile = `${root}/lab.env`;
if (!existsSync(envFile)) {
	console.error(`context: ${envFile} not found: start the lab with scripts/lab/rambler/slow.sh ${lab}`);
	process.exit(66);
}
const env = Object.fromEntries(
	readFileSync(envFile, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
) as Record<string, string>;
const HOST = "lab";
const logs = `${root}/logs`;
const mockLog = `${logs}/mock.log`;

const t0 = performance.now();
const say = (line: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(2).padStart(6)}s] ${line}`);
const fail = (e: unknown) => (e instanceof Error ? `${(e as Json).code ? `${(e as Json).code}: ` : ""}${e.message}` : String(e));
const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
	checks.push({ name, ok, ...(detail ? { detail } : {}) });
	say(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

// ─── the repository ────────────────────────────────────────────────────────────────────────────

const repo = `${root}/home/shop`;
const gitEnv = {
	...process.env,
	HOME: `${root}/home`,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Lab",
	GIT_AUTHOR_EMAIL: "lab@example.invalid",
	GIT_COMMITTER_NAME: "Lab",
	GIT_COMMITTER_EMAIL: "lab@example.invalid",
};
const git = (...args: string[]) => {
	const r = Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv });
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
};
const put = (path: string, text: string) => {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), text);
};
rmSync(repo, { recursive: true, force: true });
mkdirSync(repo, { recursive: true });
git("init", "-q", "-b", "main");
put("README.md", "# shop\n\nA small web shop for plants.\n");
put("src/auth/middleware.ts", "export function requireSession(req: Request): void {}\n");
put("src/api/index.ts", 'export { uploadFile } from "../net/upload";\n');
put("src/web/index.ts", 'export const webRoot = "/";\n');
put("src/net/upload.ts", "export async function uploadFile(path: string): Promise<void> {}\n");
git("add", "-A");
git("commit", "-q", "-m", "Shop skeleton");
git("checkout", "-q", "-b", "feat/upload-retry");
put(
	"src/net/upload.ts",
	"export async function uploadFile(path: string): Promise<void> {}\n\nexport async function uploadWithRetry(path: string, attempts = 3): Promise<void> {\n\tfor (let i = 0; i < attempts; i++) await retryBackoff(i);\n}\n\nfunction retryBackoff(attempt: number): Promise<void> {\n\treturn new Promise((r) => setTimeout(r, 2 ** attempt * 100));\n}\n",
);
git("commit", "-q", "-am", "Add uploadWithRetry");
say(`repository ${repo} on feat/upload-retry`);

// ─── the app's core ────────────────────────────────────────────────────────────────────────────

/** What the core sent and got: `session.vocabulary`, `session.dictationContext` and `ai.*`, in full. */
const wire: Json[] = [];
const ws = createWsTransport({ url: env.WS_URL, token: env.TOKEN });
startCoreWith({
	...ws,
	call(hostId: string | null, method: string, params: unknown): Promise<unknown> {
		if (method !== "session.vocabulary" && method !== "session.dictationContext" && !method.startsWith("ai.")) return ws.call(hostId, method, params);
		const entry: Json = { method, params };
		wire.push(entry);
		return ws.call(hostId, method, params).then(
			(res: unknown) => {
				entry.result = res;
				return res;
			},
			(e: unknown) => {
				entry.error = fail(e);
				throw e;
			},
		);
	},
});

for (;;) {
	try {
		await ws.call(HOST, "host.health", {});
		break;
	} catch (e) {
		if (performance.now() - t0 > 180_000) {
			say(`host ${HOST} did not answer within 180 s: ${fail(e)}`);
			process.exit(2);
		}
		await Bun.sleep(500);
	}
}
say(`host ${HOST} answers`);

// ─── the agent ─────────────────────────────────────────────────────────────────────────────────

const started = (await ws.call(HOST, "agent.start", {
	target: { kind: "cwd", cwd: repo, label: null },
	spec: { kind: "omp", plan: false, prompt: "Add uploadWithRetry to src/net/upload.ts and back off with retryBackoff between attempts" },
})) as Json;
say(`agent.start: ${JSON.stringify(started)}`);
let agent: Json | undefined;
let worked = false;
let seenAt = 0;
const deadline = performance.now() + 120_000;
while (performance.now() < deadline) {
	const agents = coreStore.getState().agents as Record<string, Json>;
	agent = started.agentId ? agents[agentKey(HOST, started.agentId)] : Object.values(agents).find(a => a.hostId === HOST && a.cwd === repo);
	if (agent && !seenAt) seenAt = performance.now();
	// Its prompt is in its transcript once its first turn ended (the mock answers within a second; a turn missed
	// between two looks counts as ended 10 s after the agent showed up).
	if (agent?.state === "working") worked = true;
	if (agent && agent.state !== "working" && (worked || performance.now() - seenAt > 10_000)) break;
	await Bun.sleep(300);
}
if (!agent) {
	say("the agent never showed up on the board");
	process.exit(2);
}
say(`agent ${agent.name} (${agent.id}) ${agent.state}: ${agent.title ?? "(no title)"}`);

// ─── one dictation ─────────────────────────────────────────────────────────────────────────────

const target = { hostId: HOST, agentId: agent.id as string };
const SAID = ["um so in upload with retry use @middleware.ts for the session check", "and also look at @index.ts and @notes.txt"];
let context: RambleContext | undefined;
const r = createRambler({
	rewrite: (input, call) => suggestRamble(HOST, input, { role: "tiny", onProgress: call.onProgress, signal: call.signal }),
	warm: () => prewarmRamble(HOST, { role: "tiny" }),
	context: async () => (context = await rambleContext(target)),
});
for (const part of SAID) r.push(part);
const result = await r.finish();
say(`result (${result.cleaned ? "rewritten" : "raw"}${result.error ? `, ${result.error}` : ""}): ${result.text}`);
await Bun.sleep(1_000);

// ─── checks ────────────────────────────────────────────────────────────────────────────────────

const words = wire.find(w => w.method === "session.vocabulary" && w.result)?.result as Json | undefined;
const files: Json[] = words?.files ?? [];
const fileOf = (p: string) => files.find(f => f.path === p);
check("session.vocabulary lists src/auth/middleware.ts", fileOf("src/auth/middleware.ts")?.ambiguous === false);
check("session.vocabulary marks both index.ts ambiguous", fileOf("src/api/index.ts")?.ambiguous === true && fileOf("src/web/index.ts")?.ambiguous === true);
check("session.vocabulary names uploadWithRetry", (words?.symbols ?? []).includes("uploadWithRetry"), `${(words?.symbols ?? []).slice(0, 12).join(", ")}`);

const exchange = wire.find(w => w.method === "session.dictationContext" && w.result)?.result?.exchange as Json | undefined;
const answer: string = exchange?.messages?.at(-1)?.text ?? "";
check(
	"session.dictationContext has the agent's prompt and its answer",
	exchange?.messages?.[0]?.by === "user" && exchange.messages[0].text.includes("Add uploadWithRetry") && exchange.messages.at(-1).by === "agent" && answer !== "",
	JSON.stringify(exchange),
);
const about = (await ws.call(HOST, "session.dictationContext", { cwd: repo })) as Json;
check(
	"session.dictationContext has the repository in short",
	about.repo?.name === "shop" && about.repo.about === "A small web shop for plants." && about.repo.branch === "feat/upload-retry" && about.repo.commits[0] === "Add uploadWithRetry" && about.repo.agents.length === 1,
	JSON.stringify(about.repo),
);

const sent = wire.find(w => w.method === "ai.complete" && (w.params as Json)?.task === "ramble");
const prompt: string = sent?.params?.prompt ?? "";
const tag = (name: string) => new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`).exec(prompt)?.[1] ?? "";
check(
	"the prompt has <target> with repository, branch, agent and task",
	/shop/.test(tag("target")) && /feat\/upload-retry/.test(tag("target")) && tag("target").includes(agent.name) && tag("target").includes(agent.title ?? agent.name),
	tag("target").replace(/\n/g, " | "),
);
check("the prompt's <conversation> has the agent's prompt and its answer", tag("conversation").includes("Person: Add uploadWithRetry") && tag("conversation").includes(`Agent: ${answer}`), tag("conversation"));
check("the prompt's <vocabulary> lists the files, index.ts as ambiguous", /src\/auth\/middleware\.ts/.test(tag("vocabulary")) && /src\/api\/index\.ts \(ambiguous\)/.test(tag("vocabulary")));
check("the prompt's <vocabulary> names uploadWithRetry", /\buploadWithRetry\b/.test(tag("vocabulary")));
check("the prompt has the transcript", tag("transcript").includes("@middleware.ts"));

// The mock logs each request twice: `#n request model=… user=<length>ch …`, then `#n model=… ramble-prompt=true …`.
const lines = existsSync(mockLog) ? readFileSync(mockLog, "utf8").split("\n") : [];
const n = lines
	.flatMap(l => /#(\d+) model=lab-tiny .*ramble-prompt=true/.exec(l)?.[1] ?? [])
	.at(-1);
const mock = n ? lines.filter(l => l.includes(` #${n} `)) : [];
const asked = mock.find(l => l.includes(" request model="))?.replace(/ params=\{.*?\} user=/, " … user=") ?? "";
// omp puts its date and working directory before the prompt (`<system-reminder>…</system-reminder>`).
const got = Number(/ user=(\d+)ch/.exec(asked)?.[1] ?? 0);
check("the mock got the whole prompt (after omp's date reminder)", got >= prompt.length && asked.includes('"<system-reminder>'), `${got} chars for the ${prompt.length}-character prompt: ${asked}`);

check("@middleware.ts came back as @src/auth/middleware.ts", result.text.includes("@src/auth/middleware.ts"));
check("@index.ts (two files) came back without @", /(^|\s)index\.ts/.test(result.text) && !result.text.includes("@index.ts"));
check("@notes.txt (no such file) came back without @", /(^|\s)notes\.txt/.test(result.text) && !result.text.includes("@notes.txt"));
const reps = context ? findReplacements(result.text, result.raw, rambleTerms(context)) : [];
check(
	"the composer underlines @src/auth/middleware.ts as said @middleware.ts",
	reps.some(x => x.term === "@src/auth/middleware.ts" && x.said === "@middleware.ts"),
	JSON.stringify(reps),
);

const report = { lab, repo, agent: { agentId: agent.id, name: agent.name, title: agent.title }, said: SAID, prompt, system: sent?.params?.system, vocabulary: words, exchange, repository: about.repo, context, result, replacements: reps, mock, checks };
writeFileSync(`${logs}/context.json`, `${JSON.stringify(report, null, 2)}\n`);
say(`report: ${logs}/context.json`);
console.log(`\n── the prompt Rambler sent (${prompt.length} chars) ──\n${prompt}\n──`);
await ws.call(HOST, "agent.stop", { agentId: agent.id, mode: "closePane" }).catch(() => undefined);
process.exit(checks.every(c => c.ok) ? 0 : 1);
