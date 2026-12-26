#!/usr/bin/env bun
/**
 * F5 lab driver: plays the TeleFlock app against the lab tf-hostd (setup.sh) through `tf-hostd attach`
 * and presses omp's F5 the way the app does (`agent.retry`), never sending a prompt for it:
 *   stall   a prompt whose request stalls after message_start: F5 mid-request restarts it
 *           (`via: request`); the mock sees attempt 2 of the same prompt and the turn finishes.
 *   stop    a prompt stopped (`agent.abort`) before any text: the card says `retryable`, no row shows
 *           the stop; F5 (`via: retry`) asks again with the same user messages and the turn finishes.
 *   unseen  the request in flight as omp traces it (`OmpInfo.request`, bridge ≥ 2.11.0), in the app's
 *           words: refused and waiting to retry, then a reply that streams without anything to show
 *           (no stall while its events come in), then silence, which the app calls a stall after 30 s;
 *           F5 restarts it, and with the answer the card has no request any more.
 *   bedrock a second agent on Amazon Bedrock, whose stream omp can't trace: silent for 9 s, then text.
 *           Neither the silence nor the reply reads as "No answer" or a stall (0.10.2: "No answer from
 *           amazon-bedrock for 2:40" under the reply), and F5 stays on offer after 30 s of silence.
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/f5/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { existsSync, readFileSync } from "node:fs";
import { sleep } from "bun";
import type { RequestTrace } from "../../../src/core/gen";
import { requestLine } from "../../../src/features/session/resume/requestWords";
import { type F5Facts, f5Offer, requestSilentSince, STALL_AFTER_MS, stallsAt, stallText } from "../../../src/features/session/resume/words";

type Json = Record<string, any>;
const argv = process.argv.slice(2);
const envFile = argv[argv.indexOf("--lab-env") + 1] ?? "";
const L: Record<string, string> = {};
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : []) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
if (!L.HOSTD || !L.SESSION || !L.RELAY_PORT || !L.WORK) {
	console.error("drive: need --lab-env (setup.sh writes it)");
	process.exit(1);
}
const t0 = Date.now();
const failures: string[] = [];
const note = (kind: string, text: string) => console.log(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`);
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures.push(what);
	note(ok ? "ok" : "FAIL", `${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
};
async function until<T>(what: string, ms: number, probe: () => T | undefined | false): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(200);
	}
}

const attach = Bun.spawn([L.HOSTD, "--relay-port", L.RELAY_PORT, "attach", "--session", L.SESSION], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const pending = new Map<number, (m: Json) => void>();
const welcome = Promise.withResolvers<void>();
let nextId = 1;
let host: Json = { agents: [] };
/** Sees every card a patch brings, as it arrives. */
let onCard: (card: Json) => void = () => {};
const rows = new Map<string, Json[]>();
function call(method: string, params: Json, ms = 60_000): Promise<Json> {
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	const id = nextId++;
	const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), ms);
	pending.set(id, m => {
		clearTimeout(timer);
		if (m.error) reject(new Error(`${method}: ${m.error.code}: ${m.error.message}`));
		else resolve(m.result);
	});
	attach.stdin.write(`${JSON.stringify({ t: "req", id, method, params })}\n`);
	attach.stdin.flush();
	return promise;
}
(async () => {
	let buf = "";
	for await (const chunk of attach.stdout) {
		buf += new TextDecoder().decode(chunk);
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
			else if (m.t === "patch") {
				for (const op of m.ops ?? []) {
					if (op.op !== "agent") continue;
					host.agents = [...(host.agents ?? []).filter((a: Json) => a.id !== op.id), ...(op.value ? [op.value] : [])];
					if (op.value) onCard(op.value);
				}
			} else if (m.t === "res") pending.get(m.id)?.(m);
			else if (m.t === "session") {
				const ev = m.ev;
				const list = rows.get(m.agentId) ?? [];
				if (ev.k === "reset") rows.set(m.agentId, [...(ev.snapshot?.items ?? [])]);
				else if (ev.k === "upsert") rows.set(m.agentId, [...list.filter(r => r.id !== ev.item.id), ev.item]);
				else if (ev.k === "append") {
					const r = list.find(x => x.id === ev.id);
					if (r && ev.field === "text") r.text = (r.text ?? "") + ev.text;
				} else if (ev.k === "remove") rows.set(m.agentId, list.filter(r => r.id !== ev.id));
			}
		}
	}
})();

const mockLines = () => (existsSync(`${L.LOGS}/mock.log`) ? readFileSync(`${L.LOGS}/mock.log`, "utf8").split("\n") : []);
const attemptsOf = (prompt: string) =>
	mockLines()
		.map(l => /attempt=(\d+) users=(\d+) msgs=(\d+) last-user="(.*)"$/.exec(l))
		.filter((m): m is RegExpExecArray => m !== null && m[4]!.startsWith(prompt.slice(0, 24)))
		.map(m => ({ attempt: Number(m[1]), users: Number(m[2]), msgs: Number(m[3]) }));

async function main(): Promise<number> {
	attach.stdin.write(`${JSON.stringify({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "f5-driver" }, herdrSession: L.SESSION })}\n`);
	attach.stdin.flush();
	await Promise.race([welcome.promise, sleep(60_000).then(() => Promise.reject(new Error("no welcome within 60 s")))]);
	setInterval(() => {
		attach.stdin.write(`${JSON.stringify({ t: "ping", ts: Date.now() })}\n`);
		attach.stdin.flush();
	}, 10_000);
	const started = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "f5lab" }, spec: { kind: "omp", name: "f5lab", model: "f5-lab/lab-claude", plan: false } }, 180_000);
	const id: string = await until("the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	const agent = () => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	await until("a live link", 180_000, () => agent().omp?.link === "live");
	const snap = await call("session.open", { agentId: id, limit: 300 });
	rows.set(id, [...(snap.items ?? [])]);
	note("setup", `agent ${id} live, omp ${agent().omp?.version}, bridge ${agent().omp?.bridge}`);
	check(!agent().omp?.request && !agent().omp?.requestRestart, "an idle agent has no request to restart", agent().omp);

	// ── stall: F5 restarts the request in flight ──
	const run = Date.now() % 100_000;
	const stall = `F5-LAB stall ${run}: profile the cold start`;
	await call("agent.prompt", { agentId: id, text: stall, images: [], delivery: "auto" });
	await until("the stalled first attempt", 60_000, () => attemptsOf(stall).length === 1);
	await sleep(3000);
	check(agent().column === "running", "the agent works on the stalled request", agent().column);
	check(agent().omp?.requestRestart === true, "the card says F5 mid-request works (OmpInfo.requestRestart)", agent().omp?.requestRestart);
	const r1 = await call("agent.retry", { agentId: id });
	note("F5", `agent.retry → ${JSON.stringify(r1)}`);
	check(r1.started === true && r1.via === "request", "F5 mid-request restarts the request (via: request)", r1);
	await until("the second attempt", 60_000, () => attemptsOf(stall).length >= 2);
	const [a1, a2] = attemptsOf(stall);
	check(a2!.users === a1!.users, "the request sent again carries no new user message", [a1, a2]);
	await until("the turn to end", 60_000, () => agent().column !== "running");
	check((rows.get(id) ?? []).some(r => r.kind === "assistant" && /Answered on attempt 2/.test(r.text ?? "")), "the restarted request's answer is in the transcript");

	// ── stop: Stop before any text, then F5 ──
	const stop = `F5-LAB stop ${run}: write the release notes`;
	await call("agent.prompt", { agentId: id, text: stop, images: [], delivery: "auto" });
	await until("the stop prompt's first attempt", 60_000, () => attemptsOf(stop).length === 1);
	await sleep(2000);
	await call("agent.abort", { agentId: id });
	await until("the stopped turn to end", 30_000, () => agent().column !== "running");
	await sleep(1500);
	const after = (rows.get(id) ?? []).filter(r => r.at >= 0);
	const userAt = after.find(r => r.kind === "user" && r.text?.includes(stop))?.at ?? 0;
	const shown = after.filter(r => r.at > userAt && r.kind === "assistant");
	note("rows", `after the stop prompt: ${JSON.stringify(after.filter(r => r.at >= userAt).map(r => `${r.kind}${r.stopReason ? `/${r.stopReason}` : ""}`))}`);
	check(shown.length === 0, "the stopped turn shows no assistant row (the gap the card's flag closes)", shown);
	check(agent().omp?.retryable === true, "the card says the stopped turn can be retried (OmpInfo.retryable)", agent().omp?.retryable);
	const r2 = await call("agent.retry", { agentId: id });
	note("F5", `agent.retry → ${JSON.stringify(r2)}`);
	check(r2.started === true && r2.via === "retry", "F5 after Stop retries the turn (via: retry)", r2);
	await until("the retried attempt", 60_000, () => attemptsOf(stop).length >= 2);
	const [s1, s2] = attemptsOf(stop);
	check(s2!.users === s1!.users, "the retry carries no new user message", [s1, s2]);
	await until("the retried turn to end", 60_000, () => agent().column !== "running" && (rows.get(id) ?? []).some(r => /Answered on attempt 2\./.test(r.text ?? "") && r.at > userAt));
	check(agent().omp?.retryable === false, "nothing left to retry once it answered", agent().omp?.retryable);

	// ── unseen: the request in flight, as omp traces it ──
	const unseen = `F5-LAB unseen ${run}: think it through`;
	const seen: { at: number; card: Json; request: RequestTrace }[] = [];
	let told = "";
	onCard = card => {
		const request: RequestTrace | undefined = card.id === id ? card.omp?.request : undefined;
		if (!request || JSON.stringify(request) === told) return;
		told = JSON.stringify(request);
		const at = Date.now();
		seen.push({ at, card, request });
		note("card", `${requestLine(request, at, false)?.text ?? "(no line yet)"}   frames=${request.frames} pings=${request.pings} last event ${((at - (card.live?.lastEventAt ?? at)) / 1000).toFixed(1)}s ago`);
	};
	await call("agent.prompt", { agentId: id, text: unseen, images: [], delivery: "auto" });
	const refused = await until("the refusal in the trace", 30_000, () => seen.find(s => s.request.retries?.length));
	const retry = refused.request.retries![0]!;
	check(retry.status === 429 && retry.delayMs >= 3000 && !refused.request.response, "a refused attempt: its status and wait, no answer", refused.request);
	const first = await until("the first event", 30_000, () => seen.find(s => s.request.firstFrameAt !== undefined));
	check(first.request.startedAt === refused.request.startedAt && first.request.response?.status === 200, "the same request, answered on its next attempt", first.request);
	await until("the reply to stop arriving", 30_000, () => mockLines().some(l => / SILENT$/.test(l)));
	const streamed = seen.filter(s => s.at >= first.at);
	const secs = (Date.now() - first.at) / 1000;
	check(streamed.at(-1)!.request.frames >= 30, `its events are counted while they come (${streamed.at(-1)!.request.frames} in ${secs.toFixed(0)} s)`);
	check(streamed.length <= secs * 1.5 + 2, `about once a second, not per event (${streamed.length} updates)`);
	check(!(rows.get(id) ?? []).some(r => r.kind === "assistant" && r.at > refused.request.startedAt), "nothing of the reply shows");
	check(streamed.every(s => s.at - s.card.live.lastEventAt < 5000 && f5Offer(s.card as F5Facts, s.card.live.lastEventAt, s.at) === null), "every event is the agent's last one, and nothing offers a restart");
	check(requestLine(streamed.at(-1)!.request, Date.now(), false)?.text.startsWith("Receiving the reply") === true, "the line says the reply is coming in");
	const lastFrameAt = await until("the silence", 60_000, () => f5Offer(agent() as F5Facts, agent().live?.lastEventAt, Date.now()) === "restart" && requestSilentSince(agent() as F5Facts, agent().live?.lastEventAt));
	const quiet: RequestTrace = agent().omp.request;
	const ping = stallText(Date.now() - lastFrameAt, quiet, Date.now());
	note("strip", [ping.text, ping.ping].filter(Boolean).join(" · "));
	check(lastFrameAt === quiet.lastFrameAt && Date.now() - lastFrameAt < STALL_AFTER_MS + 3000, "silent for 30 s, counted from the last event: a stall", quiet);
	check((quiet.lastPingAt ?? 0) > lastFrameAt && ping.ping !== undefined, "its pings go on, and the strip says so", quiet);
	const r3 = await call("agent.retry", { agentId: id });
	check(r3.started === true && r3.via === "request", "F5 restarts it", r3);
	const again = await until("the request sent again", 60_000, () => attemptsOf(unseen).length >= 3 && seen.find(s => s.request.startedAt > quiet.startedAt));
	check(f5Offer(again.card as F5Facts, again.card.live?.lastEventAt, again.at) === null, "the new request starts its own count", again.request);
	await until("the turn to end", 60_000, () => agent().column !== "running");
	check(!agent().omp?.request && !agent().omp?.requestRestart, "the request is over: nothing left of it on the card", agent().omp?.request);
	onCard = () => {};

	// ── bedrock: a provider whose stream omp can't see ──
	const second = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "bedrock" }, spec: { kind: "omp", name: "bedrock", model: "amazon-bedrock/lab-bedrock", plan: false } }, 180_000);
	const bid: string = await until("the Bedrock agent", 120_000, () => second.agentId || (host.agents ?? []).find((a: Json) => a.paneId === second.paneId)?.id);
	const bedrock = () => (host.agents ?? []).find((a: Json) => a.id === bid) ?? {};
	await until("its live link", 180_000, () => bedrock().omp?.link === "live");
	rows.set(bid, [...((await call("session.open", { agentId: bid, limit: 50 })).items ?? [])]);
	await call("agent.prompt", { agentId: bid, text: `F5-LAB bedrock ${run}: think, then answer`, images: [], delivery: "auto" });
	const asked = await until("its request in the trace", 30_000, () => bedrock().omp?.request as RequestTrace | undefined);
	check(asked.provider === "amazon-bedrock" && asked.untraced === true, "the card says omp can't see its stream (RequestTrace.untraced)", asked);
	const wrong: string[] = [];
	const watch = setInterval(() => {
		const card = bedrock();
		const request: RequestTrace | undefined = card.omp?.request;
		const line = request && requestLine(request, Date.now(), false)?.text;
		if (line !== undefined || stallsAt(card as F5Facts, card.live?.lastEventAt) !== undefined) wrong.push(line ?? "stall strip");
	}, 250);
	await sleep(7000);
	check(bedrock().live?.thinking === true && !mockLines().some(l => / TALKS$/.test(l)), "7 s of silence read as thinking", bedrock().live);
	const reply = () => (rows.get(bid) ?? []).findLast((r: Json) => r.kind === "assistant")?.text ?? "";
	await until("half of the reply", 30_000, () => /Part 20 of 40/.test(reply()));
	check(bedrock().column === "running" && bedrock().omp?.request?.untraced === true, "the reply shows while its request runs", bedrock().omp?.request);
	await until("the whole reply", 30_000, () => bedrock().column !== "running" && /Part 40 of 40/.test(reply()));
	clearInterval(watch);
	check(wrong.length === 0, "neither the silence nor the reply ever read as no answer or a stall", [...new Set(wrong)]);
	for (const l of mockLines().filter(l => /#\d+ /.test(l))) note("mock", l.replace(/^\S+ /, ""));
	return failures.length ? 2 : 0;
}

main().then(
	code => {
		note(code ? "FAIL" : "PASS", code ? failures.join("; ") : "every check held");
		process.exit(code);
	},
	err => {
		note("ERROR", String(err));
		process.exit(1);
	},
);
