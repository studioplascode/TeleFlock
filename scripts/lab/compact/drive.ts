#!/usr/bin/env bun
/**
 * Compaction lab driver (run.sh starts the lab, then this): asks omp for compactions and handoffs through the
 * bridge's probe and in omp's own terminal, while its model takes 20 s over each, and prints one PASS/FAIL line
 * per check with its evidence. Usage: bun scripts/lab/compact/drive.ts <lab>
 */
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;
const lab = process.argv[2] ?? "";
const root = `/tmp/tf-lab-${lab}`;
const repo = path.resolve(import.meta.dir, "../../..");
const fifo = fs.openSync(`${root}/probe.fifo`, "a");
let failures = 0;
let reqId = 5000;

const lines = (file: string): Json[] => {
	try {
		return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Json);
	} catch {
		return [];
	}
};
const frames = () => lines(`${root}/frames.jsonl`);
async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const hit = probe();
		if (hit !== undefined || Date.now() > end) return hit;
		await Bun.sleep(100);
	}
}
function check(name: string, ok: boolean, evidence: unknown): void {
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name} · ${(JSON.stringify(evidence) ?? "undefined").slice(0, 500)}`);
}
/** A request to the bridge: its `res` (`undefined`: none came) and how long that took. */
async function req(op: string, params: Json = {}, ms = 30_000): Promise<{ res?: Json; took: number }> {
	const id = ++reqId;
	const sent = Date.now();
	fs.writeSync(fifo, `${JSON.stringify({ t: "req", id, op, params })}\n`);
	const res = await waitFor(() => frames().find(f => f.t === "res" && f.id === id), ms);
	return { res, took: Date.now() - sent };
}
const mark = () => frames().length;
const live = (at: number, type: string) => frames().slice(at).filter(f => f.t === "live" && f.f?.t === "event" && f.f.event?.type === type).map(f => f.f.event as Json);
const states = (at: number) => frames().slice(at).filter(f => f.t === "event" && f.event === "state").map(f => f.data as Json);
const compacting = (at: number, ms = 5_000) => waitFor(() => states(at).find(s => s.compaction)?.compaction as Json | undefined, ms);
const ended = (at: number, ms: number) => waitFor(() => live(at, "manual_compaction_end")[0], ms);
const idleAgain = (at: number) => waitFor(() => (states(at).at(-1)?.compaction === undefined ? true : undefined), 5_000);
const sessionFile = () => frames().findLast(f => f.sessionFile)?.sessionFile as string;
const entries = (type: string) => lines(sessionFile()).filter(e => e.type === type);
const type = (text: string) =>
	Bun.spawnSync([`${repo}/scripts/lab/run`, lab, "--", "env", `TMUX_TMPDIR=${root}/run`, "tmux", "-L", "cmp", "send-keys", "-t", "cmp", ...(text === "Enter" ? [text] : ["-l", text])]);
async function turn(text: string): Promise<Json | undefined> {
	const at = mark();
	await req("prompt", { text });
	await waitFor(() => (live(at, "agent_end").length ? true : undefined), 40_000);
	return live(at, "message_end").findLast(e => e.message?.role === "assistant")?.message;
}

const hello = await waitFor(() => frames().find(f => f.t === "hello"), 90_000);
check("the bridge says it tells of compactions", hello?.caps?.compaction === true, { bridge: hello?.bridgeVersion, omp: hello?.ompVersion });
await waitFor(() => frames().find(f => f.t === "resync"), 20_000);
await Bun.sleep(1_000);

let at = mark();
const nothing = await req("compact");
check("omp's reason not to begin is the answer", nothing.res?.error?.code === "nothing_to_compact", { ...nothing.res?.error, took: nothing.took });

for (let i = 0; i < 3; i++) await turn(`TTC-LONG round ${i}`);
at = mark();
const began = await req("compact", { instructions: "keep the plan" });
check("compact answers once omp is at it", began.res?.result?.running === true && began.took < 4_000, { result: began.res?.result ?? began.res?.error, took: began.took });
const run = await compacting(at);
check("the state says so", run !== undefined && !run.auto && !run.background && Math.abs(Date.now() - run.since) < 10_000, run);
check("a second one is refused", (await req("compact")).res?.error?.code === "busy", "busy");
check("so is a fork", (await req("fork", { placement: "inPlace" })).res?.error?.code === "busy", "busy");
await req("prompt", { text: "TTC-HELLO meanwhile" });
const done = await ended(at, 60_000);
check("omp says how it ended, without the summary", done?.result?.tokensBefore > 0 && done?.result?.summary === undefined, done);
check("the state is over with it", (await idleAgain(at)) === true, states(at).at(-1)?.compaction ?? null);
check("the session holds the summary", entries("compaction").length === 1, entries("compaction").at(-1)?.summary?.slice(0, 80));
const after = entries("compaction").at(-1)?.tokensAfter as number;
const over = frames().slice(at).findIndex(f => f.f?.event?.type === "manual_compaction_end");
const meter = states(at + over)[0]?.context?.tokens as number;
check("the context meter agrees with what omp says is left", after > 0 && Math.abs(meter - after) <= after * 0.05, { meter, tokensAfter: after });
await waitFor(() => (live(at, "agent_end").length ? true : undefined), 30_000);
const order = frames().slice(at).map(f => f.f?.event?.type as string | undefined).filter(t => t === "manual_compaction_end" || t === "agent_start");
check("a message sent meanwhile has its turn after it", order.join(" ") === "manual_compaction_end agent_start", order);

for (let i = 0; i < 2; i++) await turn(`TTC-LONG again ${i}`);
at = mark();
await req("compact");
await Bun.sleep(3_000);
const cancelled = await req("compactCancel");
const stop = await ended(at, 5_000);
check("compactCancel is omp's Esc", cancelled.res?.ok === true && stop?.aborted === true, { res: cancelled.res?.result ?? cancelled.res?.error, end: stop });
check("the session stayed as it was", (await idleAgain(at)) === true && entries("compaction").length === 1, entries("compaction").length);
check("nothing is left to cancel", (await req("compactCancel")).res?.error?.code === "not_found", "not_found");

at = mark();
type("/compact");
await Bun.sleep(300);
type("Enter");
const typed = await compacting(at, 8_000);
check("one begun in the terminal is told of too", typed !== undefined && !typed.auto, typed);
await req("compactCancel");
check("and can be cancelled from here", (await ended(at, 5_000))?.aborted === true, live(at, "manual_compaction_end")[0]);
await idleAgain(at);

at = mark();
const failing = await req("compact", { instructions: "TTC-FAIL" });
const failed = failing.res?.ok === false ? failing.res.error : await ended(at, 60_000);
check("the provider's error comes through", /refuses this summary/.test(JSON.stringify(failed)), { took: failing.took, failed });
await idleAgain(at);

at = mark();
const handoff = await req("handoff", { focus: "the gateway" });
const beside = await compacting(at);
check("a handoff is a compaction beside the turns", handoff.res?.result?.running === true && beside?.background === true && beside?.mode === "handoff", { res: handoff.res?.result ?? handoff.res?.error, took: handoff.took, state: beside });
await turn("TTC-HELLO beside it");
check("a turn runs meanwhile", live(at, "manual_compaction_end").length === 0 && live(at, "agent_end").length === 1, live(at, "agent_end").length);
const handed = await ended(at, 60_000);
check("the handoff ends too", handed !== undefined && (await idleAgain(at)) === true, handed);

const burst = await turn("TTC-BURST where do I drop the lock?");
const thought = burst?.content?.[0];
check("omp records a thought that came at once as what it was: a wait, then a burst", burst?.ttft > 7_000 && thought?.type === "thinking" && thought.duration < 1_000, { ttft: burst?.ttft, duration: burst?.duration, thinking: thought?.duration, parts: burst?.content?.map((c: Json) => c.type) });

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
