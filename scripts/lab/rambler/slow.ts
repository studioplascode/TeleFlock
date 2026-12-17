#!/usr/bin/env bun
/**
 * Rambler slow-model lab driver (lab: scripts/lab/rambler/slow.sh). Runs the app's own core against the lab's
 * tf-devserver over /ws, as the web UI does (`startCoreWith(createWsTransport({url, token}))`), and dictates the way
 * the composer does (`useRamblerDictation`): `createRambler` with `warm` = `prewarmRamble(host, {role})` and
 * `rewrite` = `suggestRamble(host, input, {role, onProgress, signal})`, a ramble pushed in pieces over 3 s of
 * "speech", then `finish()`. First a session on tiny (the control: lab-tiny answers at once), then one on smol
 * (lab-thinker at :max, reasoning for the lab's THINK_MS before it answers).
 *
 * Logged with their times: every change of the session's state (thinking, since, progress, error), every progress
 * report, every `ai.*` request the core sends and its answer (prompt and system text as lengths), and when omp's
 * worker became ready: while the person "speaks", `ai.prewarm` is asked again (the same params the app sent) every
 * 100 ms until it answers `ready`, stopped before `finish()`. The report, with the mock's and tf-hostd's
 * (`tf_hostd::ops::ai*`) log lines of each session, goes to <logs>/slow.json.
 *
 * Usage: bun scripts/lab/rambler/slow.ts <lab> [--before|--after] [--app DIR]
 *   --after     (default) exit 0 only when smol's result is the rewrite (`cleaned`, text `[lab-thinker] …`) and the
 *               tiny control's too (`[lab-tiny] …`)
 *   --before    report only: exit 0 once both sessions ended
 *   --app DIR   the app source to run: a checkout, or a copy of one holding src/, tsconfig.json and package.json
 *               (node_modules linked in); default this repository
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Json = Record<string, any>;

const args = process.argv.slice(2);
const appAt = args.indexOf("--app");
const lab = args.find((a, i) => !a.startsWith("-") && !(appAt >= 0 && i === appAt + 1));
if (!lab || args.includes("--help") || args.includes("-h") || (args.includes("--before") && args.includes("--after"))) {
	console.log("usage: bun scripts/lab/rambler/slow.ts <lab> [--before|--after] [--app DIR]   (lab: scripts/lab/rambler/slow.sh <lab>)");
	process.exit(lab ? 0 : 64);
}
const before = args.includes("--before");
const app = resolve(appAt >= 0 && args[appAt + 1] ? args[appAt + 1]! : join(import.meta.dir, "../../.."));
if (!existsSync(join(app, "src/core/rambler.ts"))) {
	console.error(`slow: no app source at ${app} (src/core/rambler.ts)`);
	process.exit(66);
}
const envFile = `/tmp/tf-lab-${lab}/lab.env`;
if (!existsSync(envFile)) {
	console.error(`slow: ${envFile} not found: start the lab with scripts/lab/rambler/slow.sh ${lab}`);
	process.exit(66);
}
const env = Object.fromEntries(
	readFileSync(envFile, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
) as Record<string, string>;

const HOST = "lab";
const ABOUT = "Repository: teleflock";
/** The ramble as the recogniser hands it over, one finished utterance at a time. */
const SAID = ["um so I want to add a retry", "to the uploader in src slash net slash upload dot ts", "and also make the timeout", "configurable"];
const SPEECH_MS = 3_000;
const PROBE_EVERY_MS = 100;
/** After a result: time for the mock and tf-hostd to log the end of the call. */
const SETTLE_MS = 3_000;
const thinkMs = Number(env.THINK_MS) || 45_000;
const silentMs = Number(env.SILENT_MS) || 0;

const t0 = performance.now();
const say = (line: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(2).padStart(7)}s] ${line}`);
const fail = (e: unknown) => (e instanceof Error ? `${(e as Json).code ? `${(e as Json).code}: ` : ""}${e.message}${(e as Json).hint ? ` (hint: ${(e as Json).hint})` : ""}` : String(e));
/** JSON with prompt and system text as their lengths and other long strings cut. */
const brief = (v: unknown) =>
	JSON.stringify(v, (k, x) => (typeof x === "string" && (k === "system" || k === "prompt") ? `<${x.length} chars>` : typeof x === "string" && x.length > 140 ? `${x.slice(0, 140)}…` : x));

// ─── the app's core ─────────────────────────────────────────────────────────────────────────────

// Imported at run time: --app picks the source tree, and every module must come from that one tree so they share
// one core (ai.ts calls the client.ts that startCoreWith started).
const client = await import(join(app, "src/core/client.ts"));
const { createWsTransport } = await import(join(app, "src/core/transport/ws.ts"));
const ai = await import(join(app, "src/core/ai.ts"));
const { createRambler } = await import(join(app, "src/core/rambler.ts"));

/** Where the `ai.*` traffic of the running session is recorded. */
let current: { note(kind: string, detail: Json, line: string): void } | undefined;
/** The params of the newest `ai.prewarm` the core sent (`prewarmRamble`), exactly. */
let sentPrewarm: unknown;
let wireSeq = 0;
const ws = createWsTransport({ url: env.WS_URL, token: env.TOKEN });
/** The ws transport as the core gets it, with every `ai.*` request and answer recorded on the way. */
const observed = {
	...ws,
	call(hostId: string | null, method: string, params: unknown): Promise<unknown> {
		if (!method.startsWith("ai.")) return ws.call(hostId, method, params);
		if (method === "ai.prewarm") sentPrewarm = params;
		const n = ++wireSeq;
		const sent = performance.now();
		const ms = () => Math.round(performance.now() - sent);
		current?.note("wire", { n, method, params: JSON.parse(brief(params)) }, `→ ${method} #${n} ${brief(params)}`);
		return ws.call(hostId, method, params).then(
			(res: unknown) => {
				current?.note("wire", { n, method, ms: ms(), result: JSON.parse(brief(res ?? null)) }, `← ${method} #${n} after ${ms()} ms: ${brief(res)}`);
				return res;
			},
			(e: unknown) => {
				current?.note("wire", { n, method, ms: ms(), error: fail(e) }, `← ${method} #${n} failed after ${ms()} ms: ${fail(e)}`);
				throw e;
			},
		);
	},
};
client.startCoreWith(observed);
say(`app core from ${app} on ${env.WS_URL}; ${before ? "--before: report only" : "--after: smol must come back rewritten"}`);

// ─── the host ───────────────────────────────────────────────────────────────────────────────────

let hostOnlineMs = 0;
{
	let last = "";
	for (;;) {
		try {
			await ws.call(HOST, "host.health", {});
			hostOnlineMs = Math.round(performance.now() - t0);
			say(`host ${HOST} answers (${hostOnlineMs} ms after the core started)`);
			break;
		} catch (e) {
			if (fail(e) !== last) say(`host ${HOST} not answering yet: ${(last = fail(e))}`);
		}
		if (performance.now() - t0 > 180_000) {
			say(`host ${HOST} did not answer within 180 s: is the lab running? (scripts/lab/rambler/slow.sh ${lab})`);
			process.exit(2);
		}
		await Bun.sleep(500);
	}
}

// ─── one dictation session ──────────────────────────────────────────────────────────────────────

function sizeOf(path: string | undefined): number {
	try {
		return path ? statSync(path).size : 0;
	} catch {
		return 0;
	}
}

/** The lines `path` gained since it was `from` bytes long (all of it when it rotated meanwhile). */
function linesSince(path: string | undefined, from: number): string[] {
	if (!path || !existsSync(path)) return [];
	const buf = readFileSync(path);
	return buf.subarray(buf.length >= from ? from : 0).toString("utf8").split("\n").filter(Boolean);
}

function progressLine(p: Json): string {
	const thinking = p.thinking === undefined ? "" : ` thinking=${JSON.stringify(p.thinking).slice(0, 80)}`;
	return `${p.phase}${p.role ? ` role=${p.role}` : ""}${p.model ? ` model=${p.model}` : ""}${thinking} elapsed=${p.elapsedMs}ms idle=${p.idleMs}ms`;
}

async function session(role: string, model: string): Promise<Json> {
	const events: Json[] = [];
	const s0 = performance.now();
	const at = () => Math.round(performance.now() - s0);
	const note = (kind: string, detail: Json, line: string) => {
		events.push({ t: at(), kind, ...detail });
		say(`${role.padEnd(4)} ${line}`);
	};
	current = { note };
	sentPrewarm = undefined;
	const marks = { mock: sizeOf(env.MOCK_LOG), hostd: sizeOf(env.HOSTD_LOG) };
	const startedAt = new Date().toISOString();
	say(`── ${role} session (omp role ${role} → mock ${model}) ──`);

	let warms = 0;
	const r = createRambler({
		rewrite: (input: Json, ctl?: Json) => {
			note("rewrite", { chars: input.transcript.length, ctl: ctl ? Object.keys(ctl) : null }, `rewrite of ${input.transcript.length} chars${ctl ? ` (ctl: ${Object.keys(ctl).join(", ")})` : " (no ctl: a rambler before the fix)"}`);
			return ai.suggestRamble(HOST, input, {
				role,
				onProgress: (p: Json) => {
					note("progress", { progress: p }, `progress ${progressLine(p)}`);
					ctl?.onProgress?.(p);
				},
				...(ctl?.signal ? { signal: ctl.signal } : {}),
			});
		},
		warm: () => {
			warms++;
			note("warm", { n: warms }, `warm #${warms}: prewarmRamble(${HOST}, {role: "${role}"})`);
			ai.prewarmRamble(HOST, { role });
		},
		about: ABOUT,
	});
	let shown = "";
	const unsubscribe = r.subscribe(() => {
		const st: Json = r.state();
		const view = { thinking: st.thinking, since: st.since ?? null, progress: st.progress ?? null, error: st.error, raw: st.raw.length };
		const key = JSON.stringify(view);
		if (key === shown) return;
		shown = key;
		const since = typeof st.since === "number" ? ` since=${st.since}${st.since > 1e12 ? ` (${Date.now() - st.since} ms ago)` : ""}` : st.since !== undefined ? ` since=${JSON.stringify(st.since)}` : "";
		note("state", view, `state thinking=${st.thinking}${since}${st.progress ? ` progress=${progressLine(st.progress)}` : ""}${st.error ? ` error=${JSON.stringify(st.error)}` : ""} raw=${st.raw.length}ch`);
	});

	// When omp's worker is up: ask `ai.prewarm` again, with the very params the app sent (the same worker), until it
	// answers `ready`. Never after the call took the worker: a prewarm then would start another one.
	let readyMs: number | null = null;
	let probing = true;
	/** The probe's `ai.prewarm` on its way, which `finish()` waits for. */
	let asking: Promise<unknown> | undefined;
	const warmed = sentPrewarm;
	void (async () => {
		if (warmed === undefined) return note("ready", { ready: null }, "the session sent no ai.prewarm: worker readiness not probed");
		while (probing) {
			await Bun.sleep(PROBE_EVERY_MS);
			if (!probing) return;
			try {
				const ask = ws.call(HOST, "ai.prewarm", warmed);
				asking = ask.catch(() => undefined);
				const res = (await ask) as Json;
				if (res?.ready === true) {
					readyMs = at();
					return note("ready", { ready: readyMs }, `omp worker ready (ai.prewarm answers ready) ${readyMs} ms into the session`);
				}
				if (typeof res?.ready !== "boolean") return note("ready", { ready: null, result: res }, `ai.prewarm answers ${brief(res)}: worker readiness not probed`);
			} catch (e) {
				return note("ready", { ready: null, error: fail(e) }, `ai.prewarm failed: ${fail(e)}`);
			}
		}
	})();

	// The person speaks: one finished utterance after another, the last one 200 ms before the dictation ends.
	for (const [i, part] of SAID.entries()) {
		await Bun.sleep(Math.max(0, ((i + 1) * (SPEECH_MS - 200)) / SAID.length - (performance.now() - s0)));
		r.push(part);
	}
	await Bun.sleep(Math.max(0, SPEECH_MS - (performance.now() - s0)));
	probing = false;
	await asking;
	if (readyMs === null && !events.some(e => e.kind === "ready")) note("ready", { ready: null }, `omp worker not ready yet at finish() (${at()} ms)`);

	note("finish", {}, "finish(): the dictation ended");
	const finishAt = performance.now();
	const limit = thinkMs + silentMs + 180_000;
	const result: Json | null = await Promise.race([r.finish(), Bun.sleep(limit).then(() => null)]);
	const finishMs = Math.round(performance.now() - finishAt);
	if (result === null) {
		note("result", { result: null }, `no result ${limit / 1000} s after finish(): cancelled`);
		r.cancel();
	} else {
		note("result", { result, finishMs }, `result after ${(finishMs / 1000).toFixed(1)} s: cleaned=${result.cleaned} error=${JSON.stringify(result.error)}${result.role ? ` role=${result.role}` : ""}${result.model ? ` model=${result.model}` : ""} text=${JSON.stringify(result.text)}`);
	}
	unsubscribe();
	await Bun.sleep(SETTLE_MS);
	current = undefined;

	const mock = linesSince(env.MOCK_LOG, marks.mock);
	const hostd = linesSince(env.HOSTD_LOG, marks.hostd).filter(l => l.includes("tf_hostd::ops::ai"));
	const efforts = [...new Set(mock.flatMap(l => (l.includes(`request model=${model} `) ? [/reasoning_effort=(\S+)/.exec(l)?.[1] ?? "?"] : [])))];
	const worker = hostd.some(l => l.includes("ai worker reused")) ? "the prewarmed worker (reused)" : hostd.some(l => l.includes("ai worker started for a call")) ? "a worker started for the call" : "not logged";
	const ok = result?.cleaned === true && typeof result.text === "string" && result.text.startsWith(`[${model}]`);
	for (const l of mock) say(`${role.padEnd(4)} mock  ${l}`);
	for (const l of hostd) say(`${role.padEnd(4)} hostd ${l}`);
	return { role, model, startedAt, ok, result, finishMs: result ? finishMs : null, totalMs: at(), workerReadyMs: readyMs, worker, reasoningEffort: efforts, events, mock, hostd };
}

// ─── run ────────────────────────────────────────────────────────────────────────────────────────

const sessions: Json[] = [];
sessions.push(await session("tiny", "lab-tiny"));
await Bun.sleep(1_000);
sessions.push(await session("smol", "lab-thinker"));
const [tiny, smol] = sessions as [Json, Json];

const report = {
	lab,
	mode: before ? "before" : "after",
	app,
	hostd: env.HOSTD,
	devserver: env.DEVSERVER,
	thinkMs,
	thinkEveryMs: Number(env.THINK_EVERY_MS) || null,
	silentMs,
	ompWarmupMs: Number(env.OMP_WARMUP_MS) || null,
	hostOnlineMs,
	at: new Date().toISOString(),
	sessions,
};
const out = join(env.LOGS!, "slow.json");
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

console.log("");
for (const s of sessions) {
	const r = s.result as Json | null;
	console.log(
		`${s.ok ? "ok  " : before ? "    " : "FAIL"} ${s.role.padEnd(4)} ${r ? `cleaned=${r.cleaned} ${(s.finishMs / 1000).toFixed(1)} s after finish()${r.error ? `, error ${JSON.stringify(r.error)}` : ""}, text ${JSON.stringify(String(r.text).slice(0, 70))}` : "no result"} (session ${(s.totalMs / 1000).toFixed(1)} s)`,
	);
	console.log(`     worker: ${s.worker}; ready ${s.workerReadyMs === null ? "not seen before finish()" : `${s.workerReadyMs} ms after the session began (prewarm at 0)`}; reasoning_effort sent: ${s.reasoningEffort.join(", ") || "none seen"}`);
}
console.log(`report: ${out}`);
ws.close();
process.exit(before ? 0 : smol.ok && tiny.ok ? 0 : 1);
