#!/usr/bin/env bun
/**
 * Composer lab driver (run.sh starts the lab, then this): sends the bridge's TUI operations through the
 * probe (raw request frames on its stdin fifo), reads every frame from frames.jsonl, types and reads
 * omp's TUI through the lab's tmux, and prints one PASS/FAIL line per check with its evidence.
 * Usage: bun scripts/lab/composer/drive.ts <lab>
 */
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;
const lab = process.argv[2] ?? "";
const root = `/tmp/tf-lab-${lab}`;
const repo = path.resolve(import.meta.dir, "../../..");
const fifo = fs.openSync(`${root}/probe.fifo`, "a");
const framesFile = `${root}/frames.jsonl`;
let failures = 0;
let reqId = 5000;

const frames = (): Json[] => {
	try {
		return fs.readFileSync(framesFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Json);
	} catch {
		return [];
	}
};
const sleep = (ms: number) => Bun.sleep(ms);
async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const hit = probe();
		if (hit !== undefined || Date.now() > end) return hit;
		await sleep(150);
	}
}
const clip = (v: unknown, n = 300) => {
	const s = typeof v === "string" ? v : JSON.stringify(v);
	return s.length > n ? `${s.slice(0, n)}…` : s;
};
function check(name: string, ok: boolean, evidence: unknown): void {
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${clip(evidence, 600)}`);
}
const send = (frame: Json) => fs.writeSync(fifo, `${JSON.stringify(frame)}\n`);
/** A request to the bridge and its `res` (`undefined` on timeout). */
async function req(op: string, params: Json = {}, ms = 30_000): Promise<Json | undefined> {
	const id = ++reqId;
	send({ t: "req", id, op, params });
	return waitFor(() => frames().find(f => f.t === "res" && f.id === id), ms);
}
const mark = () => frames().length;
const since = (at: number) => frames().slice(at);
const events = (at: number, name: string) => since(at).filter(f => f.t === "event" && f.event === name).map(f => f.data as Json);
const live = (at: number, type: string) => since(at).filter(f => f.t === "live" && f.f?.t === "event" && f.f.event?.type === type).map(f => f.f.event as Json);
function tmux(...args: string[]): string {
	const r = Bun.spawnSync([`${repo}/scripts/lab/run`, lab, "--", "env", `TMUX_TMPDIR=${root}/run`, "tmux", "-L", "bcx", ...args]);
	return r.stdout.toString();
}
const pane = (name: string): string => {
	const text = tmux("capture-pane", "-p", "-t", "bcx");
	fs.writeFileSync(`${root}/pane-${name}.txt`, text);
	return text;
};
/** Answers the next dialog the bridge offers (ui-request) with the first option matching `want`. */
async function answerDialog(at: number, want: RegExp, ms = 8_000): Promise<string | undefined> {
	const r = await waitFor(() => since(at).find(f => f.t === "live" && f.f?.t === "ui-request")?.f.request as Json | undefined, ms);
	if (!r) return undefined;
	const labels: string[] = (r.options ?? []).map((o: unknown) => (typeof o === "string" ? o : (o as Json).label));
	const pick = labels.find(l => want.test(l)) ?? labels[0];
	send({ t: "req", id: ++reqId, op: "uiResponse", params: { reqId: r.reqId, value: pick } });
	return `${r.kind} ${JSON.stringify(r.title)} → ${pick}`;
}
const agentEnd = (at: number, ms = 60_000) => waitFor(() => (live(at, "agent_end").length ? true : undefined), ms);

check("hello from the bridge on omp 19.3", !!(await waitFor(() => frames().find(f => f.t === "hello"), 60_000)), frames().find(f => f.t === "hello")?.caps);
await waitFor(() => frames().find(f => f.t === "resync"), 20_000);
await sleep(1500);

// A draft typed in the TUI composer, kept through every operation below.
tmux("send-keys", "-t", "bcx", "-l", "my precious draft");
await sleep(500);
check("the operator's draft is in omp's composer", pane("draft").includes("my precious draft"), "pane-draft.txt");

let at = mark();
const fast = await req("slash", { command: "/fast on" });
await sleep(400);
check("slash /fast on runs through omp's composer", fast?.ok === true && events(at, "state").some(s => s.fast === true), { res: fast?.result ?? fast?.error, fast: events(at, "state").map(s => s.fast) });
check("the draft survived the slash command", pane("after-fast").includes("my precious draft"), "pane-after-fast.txt");
const fastOff = await req("setFast", { on: false });
check("setFast off", fastOff?.ok === true && fastOff.result?.fast === false, fastOff?.result?.fast ?? fastOff?.error);

const planOn = await req("setPlan", { on: true });
check("setPlan on", planOn?.ok === true && planOn.result?.mode === "plan", planOn?.result?.mode ?? planOn?.error);
at = mark();
const planOffP = req("setPlan", { on: false }, 40_000);
const planDialog = await answerDialog(at, /yes|exit|leave|discard/i, 6_000);
const planOff = await planOffP;
check("setPlan off", planOff?.ok === true && planOff.result?.mode === "normal", { mode: planOff?.result?.mode ?? planOff?.error, dialog: planDialog });

at = mark();
const goal = await req("goal", { op: "set", objective: "BCX-GOAL finish the composer lab" });
const goalState = await waitFor(() => events(at, "state").find(s => s.goal?.objective), 8_000);
check("goal set", goal?.ok === true && !!goalState, { res: goal?.result ?? goal?.error, goal: goalState?.goal });
await agentEnd(at, 30_000);
at = mark();
const dropP = req("goal", { op: "drop" }, 40_000);
const dropDialog = await answerDialog(at, /yes|drop/i, 6_000);
const drop = await dropP;
const dropped = await waitFor(() => (events(at, "state").some(s => !s.goal) ? true : undefined), 8_000);
check("goal drop", drop?.ok === true && !!dropped, { res: drop?.result ?? drop?.error, dialog: dropDialog });

at = mark();
await req("prompt", { text: "BCX-HELLO first prompt" });
await agentEnd(at);
const tree = await req("getTree");
const firstUser = (tree?.result?.nodes as Json[] | undefined)?.find(n => n.role === "user" || n.kind === "user" || /BCX-GOAL|BCX-HELLO/.test(String(n.text ?? n.preview ?? "")));
check("getTree lists the session's entries", !!firstUser, (tree?.result?.nodes as Json[] | undefined)?.length);

// A follow-up queued behind a running turn, then dequeued (Alt+Up).
at = mark();
await req("prompt", { text: "BCX-SLOW please" });
await waitFor(() => (live(at, "tool_execution_start").length ? true : undefined), 20_000);
const queued = await req("followUp", { text: "BCX queued follow-up" });
check("followUp queues behind the turn (/queue)", queued?.ok === true && queued.result?.followUp?.includes("BCX queued follow-up"), queued?.result ?? queued?.error);
const deq = await req("dequeue");
const after = await req("getQueue");
check("dequeue hands the queued message back", deq?.ok === true && deq.result?.text === "BCX queued follow-up" && after?.result?.followUp?.length === 0, { dequeue: deq?.result ?? deq?.error, queue: after?.result });
check("the draft survived queue and dequeue", pane("after-dequeue").includes("my precious draft"), "pane-after-dequeue.txt");
await agentEnd(at);

// omp's own /btw, streamed, then a follow-up through its history sheet.
at = mark();
const btw = await req("btw", { question: "BCX side question?" });
const btwDone = await waitFor(() => events(at, "btw_delta").find(d => d.done), 20_000);
const btwDeltas = events(at, "btw_delta").filter(d => !d.done);
check("btw: omp's /btw answers, streamed", btw?.ok === true && !!btwDone?.text?.startsWith("BCX-BTW answer") && btwDeltas.length > 2, { res: btw?.result ?? btw?.error, deltas: btwDeltas.length, done: btwDone });
at = mark();
const more = btw?.result?.btwId ? await req("btw", { btwId: btw.result.btwId, question: "BCX follow-up?" }) : undefined;
const moreDone = await waitFor(() => events(at, "btw_delta").find(d => d.done && d.turn === 1), 20_000);
check("btw follow-up through omp's history sheet", more?.ok === true && more.result?.turn === 1 && !!moreDone, { res: more?.result ?? more?.error, done: moreDone });
pane("btw");
tmux("send-keys", "-t", "bcx", "Escape");
await sleep(800);

// The message an answer drafted for the agent (omp ≥ 19.8.2, `<inject>`), sent on as omp's own kind of message.
const DRAFT = /<inject>([\s\S]*?)<\/inject>/;
const draftOf = (d?: Json) => DRAFT.exec(String(d?.text ?? ""))?.[1]?.trim();
const contentOf = (m?: Json) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((p: Json) => p.text ?? "").join(""));
const injected = (from: number) => live(from, "message_end").filter(e => e.message?.customType === "btw-inject").map(e => contentOf(e.message));
const drafts = async (question: string): Promise<{ btwId: string; draft: string | undefined }> => {
	const from = mark();
	const res = await req("btw", { question });
	const done = await waitFor(() => events(from, "btw_delta").find(d => d.done), 20_000);
	return { btwId: res?.result?.btwId ?? "", draft: draftOf(done) };
};
const caps = frames().find(f => f.t === "hello")?.caps;
check("caps.btwInject and caps.btwAside on omp ≥ 19.8.2", caps?.btwInject === true && caps?.btwAside === true, { btwInject: caps?.btwInject, btwAside: caps?.btwAside });
const idle = await drafts("BCX-NOTE tell it");
at = mark();
const twice = await Promise.all([req("btwInject", { btwId: idle.btwId, turn: 0 }), req("btwInject", { btwId: idle.btwId, turn: 0 })]);
await agentEnd(at, 20_000);
const later = await req("btwInject", { btwId: idle.btwId, turn: 0 });
await sleep(1000);
check("btwInject: starts a turn while the agent rests, once for three requests", [...twice, later].every(r => r?.ok) && injected(at).length === 1 && injected(at)[0] === idle.draft && live(at, "agent_start").length === 1, { res: [...twice, later].map(r => r?.result ?? r?.error), injected: injected(at), turns: live(at, "agent_start").length });
pane("inject-idle");

at = mark();
await req("prompt", { text: "BCX-SLOW with a note" });
await waitFor(() => (live(at, "tool_execution_start").length ? true : undefined), 20_000);
const busy = await drafts("BCX-NOTE steer it");
const steer = await req("btwInject", { btwId: busy.btwId, turn: 0 });
await agentEnd(at);
const waited = events(at, "queue_update").some(q => q.steering?.includes(busy.draft));
check("btwInject: steers the agent at work, through omp's queue", steer?.ok === true && waited && injected(at).length === 1 && injected(at)[0] === busy.draft, { res: steer?.result ?? steer?.error, waited, injected: injected(at) });

// Asked while the agent works: the run's own side conversation, one answer after the other; omp passes a request on.
at = mark();
await req("prompt", { text: "BCX-SLOW asked aside" });
await waitFor(() => (live(at, "tool_execution_start").length ? true : undefined), 20_000);
const aside = await req("btw", { question: "BCX aside?", aside: true });
const second = await req("btw", { question: "BCX-NOTE and this", aside: true });
check("btw {aside}: the second waits for the first in the run's conversation", aside?.ok === true && second?.ok === true && second.result?.queued === true && second.result?.btwId === aside.result?.btwId, { first: aside?.result ?? aside?.error, second: second?.result ?? second?.error });
const asides = await waitFor(() => {
	const done = events(at, "btw_delta").filter(d => d.done && d.btwId === aside?.result?.btwId);
	return done.length === 2 ? done : undefined;
}, 20_000);
await agentEnd(at);
check("btw {aside}: both answered, the request passed on by omp", asides?.map(d => d.turn).join() === "0,1" && injected(at).length === 1 && injected(at)[0] === draftOf(asides?.[1]), { turns: asides?.map(d => [d.turn, d.text, d.error]), injected: injected(at) });
const repeated = await req("btwInject", { btwId: aside?.result?.btwId, turn: 1 });
await sleep(1000);
check("btwInject: what omp passed on is not sent again", repeated?.ok === true && injected(at).length === 1, { res: repeated?.result ?? repeated?.error, injected: injected(at).length });

at = mark();
await req("prompt", { text: "BCX-SLOW and cancel" });
await waitFor(() => (live(at, "tool_execution_start").length ? true : undefined), 20_000);
const doomed = await req("btw", { question: "BCX aside to cancel?", aside: true });
const cancel = await req("btwCancel", { btwId: doomed?.result?.btwId });
const gone = await waitFor(() => events(at, "btw_delta").find(d => d.done && d.btwId === doomed?.result?.btwId), 10_000);
check("btwCancel cancels an aside", cancel?.ok === true && gone?.error === "cancelled", { res: cancel?.result ?? cancel?.error, done: gone });
pane("aside-cancelled");
await agentEnd(at);

// A message a side answer drafted is the user's: it can be taken back.
const taken = await drafts("BCX-NOTE take it back");
at = mark();
await req("btwInject", { btwId: taken.btwId, turn: 0 });
await agentEnd(at, 20_000);
const mine = live(at, "message_end").find(e => e.message?.customType === "btw-inject")?.message;
const undone = await req("undoMessage", { at: mine?.timestamp });
at = mark();
const anew = await req("btwInject", { btwId: taken.btwId, turn: 0 });
await agentEnd(at, 20_000);
check("undoMessage takes it back, and it can be sent again", undone?.ok === true && anew?.ok === true && injected(at).length === 1, { undo: undone?.result ?? undone?.error, again: anew?.result ?? anew?.error, injected: injected(at) });
await sleep(800);

at = mark();
const shell = await req("shell", { text: "!echo hi-from-bcx" });
const ran = await waitFor(() => live(at, "message_end").find(e => e.message?.role === "bashExecution"), 15_000);
check("shell !echo runs as typed", shell?.ok === true && String(ran?.message?.output ?? "").includes("hi-from-bcx"), { res: shell?.result ?? shell?.error, output: ran?.message?.output });
check("the draft survived btw and shell", pane("after-shell").includes("my precious draft"), "pane-after-shell.txt");

if (firstUser?.id) {
	const nav = await req("navigateTree", { entryId: firstUser.id });
	check("navigateTree through the captured command context", nav?.ok === true, nav?.result ?? nav?.error);
	const state = await req("getState");
	check("the command context is captured (state.attached)", state?.result?.attached === true, state?.result?.attached);
	const branch = await req("branch", { entryId: firstUser.id });
	check("branch", branch?.ok === true, branch?.result ?? branch?.error);
}
const fresh = await req("newSession");
check("newSession", fresh?.ok === true && !!fresh.result?.sessionId, fresh?.result ?? fresh?.error);
await sleep(1500);

// omp's interactive console: a wait for the user, reported with what the TUI shows.
at = mark();
await req("prompt", { text: "BCX-PTY please" });
const wait = await waitFor(() => events(at, "state").find(s => s.userWait?.text), 30_000);
check("a wait for the user reports the console omp shows", /Type a word and press Enter/.test(String(wait?.userWait?.text ?? "")), wait?.userWait);
pane("console");
tmux("send-keys", "-t", "bcx", "-l", "lab");
tmux("send-keys", "-t", "bcx", "Enter");
const cleared = await waitFor(() => (events(at, "state").some((s, i, all) => i > all.findIndex(x => x.userWait) && !s.userWait) ? true : undefined), 20_000);
await agentEnd(at, 30_000);
check("the wait ends once the terminal answered", !!cleared, live(at, "message_end").map(e => e.message?.role).join(","));

at = mark();
const handoff = await req("handoff", {}, 60_000);
check("handoff runs through omp's composer", handoff?.ok === true, handoff?.result ?? handoff?.error);
await sleep(2000);
// branch, newSession and handoff switch sessions: what omp does with the composer then is omp's.
console.log(`INFO the draft after omp's session switches: ${pane("final").includes("my precious draft") ? "kept" : "gone"} (pane-final.txt)`);
console.log(`${failures === 0 ? "ALL PASS" : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
