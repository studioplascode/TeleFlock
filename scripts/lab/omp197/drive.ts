#!/usr/bin/env bun
/**
 * omp 19.7.0 lab driver (run.sh starts the lab, then this): reads every bridge frame from
 * frames.jsonl, sends requests through the probe's stdin fifo, and prints one PASS/FAIL line per
 * check with its evidence. Usage: bun scripts/lab/omp197/drive.ts <lab>
 */
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;
const lab = process.argv[2] ?? "";
const root = `/tmp/tf-lab-${lab}`;
const repo = path.resolve(import.meta.dir, "../../..");
const BRIDGE_VERSION = /const BRIDGE_VERSION = "([^"]+)"/.exec(fs.readFileSync(`${repo}/host/teleflock-bridge/teleflock-bridge.ts`, "utf8"))?.[1] ?? "?";
const fifo = fs.openSync(`${root}/probe.fifo`, "a");
let failures = 0;
let reqId = 7000;

const frames = (): Json[] => {
	try {
		return fs.readFileSync(`${root}/frames.jsonl`, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Json);
	} catch {
		return [];
	}
};
async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const hit = probe();
		if (hit !== undefined || Date.now() > end) return hit;
		await Bun.sleep(150);
	}
}
const clip = (v: unknown, n = 600) => {
	const s = typeof v === "string" ? v : JSON.stringify(v);
	return s.length > n ? `${s.slice(0, n)}…` : s;
};
function check(name: string, ok: boolean, evidence: unknown): void {
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${clip(evidence)}`);
}
const send = (frame: Json) => fs.writeSync(fifo, `${JSON.stringify(frame)}\n`);
const req = (op: string, params: Json = {}) => {
	const id = ++reqId;
	send({ t: "req", id, op, params });
	return id;
};
const mark = () => frames().length;
const since = (at: number) => frames().slice(at);
const states = (at: number) => since(at).filter(f => f.t === "event" && f.event === "state").map(f => f.data as Json);
const uiRequest = (at: number) => waitFor(() => since(at).find(f => f.t === "live" && f.f?.t === "ui-request")?.f.request as Json | undefined, 20_000);
const labels = (r: Json | undefined): string[] => (r?.options ?? []).map((o: unknown) => (typeof o === "string" ? o : (o as Json).label));
function pane(name: string): void {
	const r = Bun.spawnSync([`${repo}/scripts/lab/run`, lab, "--", "env", `TMUX_TMPDIR=${root}/run`, "tmux", "-L", "o97", "capture-pane", "-p", "-t", "o97"]);
	fs.writeFileSync(`${root}/pane-${name}.txt`, r.stdout.toString());
}

const omp = Bun.spawnSync(["omp", "--version"]).stdout.toString().trim();
const hello = await waitFor(() => frames().find(f => f.t === "hello"), 90_000);
check(`hello from bridge ${BRIDGE_VERSION} on ${omp}`, hello?.bridgeVersion === BRIDGE_VERSION && /19\.7\./.test(String(hello?.ompVersion)), { bridge: hello?.bridgeVersion, omp: hello?.ompVersion, caps: hello?.caps });
const resync = await waitFor(() => frames().find(f => f.t === "resync"), 30_000);
check("the live feed starts (liveSubscribe → resync)", !!resync, resync ? Object.keys(resync) : "no resync");
await Bun.sleep(1500);

let at = mark();
req("slash", { command: "/precise" });
const on = await waitFor(() => states(at).find(s => s.precise === true), 15_000);
check("/precise: state.precise while omp's precise mode is on", !!on, { precise: on?.precise, mode: on?.mode });
at = mark();
const refused = req("setPlan", { on: true });
const planRes = await waitFor(() => since(at).find(f => f.t === "res" && f.id === refused), 15_000);
check("setPlan refuses while precise mode is on", planRes?.ok === false && /precise/.test(String(planRes?.error?.message)), planRes?.error ?? planRes?.result);
at = mark();
req("slash", { command: "/precise" });
const off = await waitFor(() => states(at).find(s => s.precise === undefined), 15_000);
check("/precise again: precise mode off", !!off, { precise: off?.precise ?? "absent", mode: off?.mode });

at = mark();
req("slash", { command: "/tf-pick" });
const first = await uiRequest(at);
pane("picker");
check("an extension's searchSelect reaches hostd as omp's fallback select", labels(first).includes("Load more…") && labels(first).includes("Search lab PRs…"), { title: first?.title, options: first?.options });
if (first) {
	at = mark();
	send({ t: "req", id: ++reqId, op: "uiResponse", params: { reqId: first.reqId, value: "Load more…" } });
	const second = await uiRequest(at);
	check("Load more… offers the next page", labels(second).includes("#3 Lab PR 3"), labels(second));
	if (second) send({ t: "req", id: ++reqId, op: "uiResponse", params: { reqId: second.reqId, value: "#3 Lab PR 3" } });
}
const pick = await waitFor(() => {
	try {
		return JSON.parse(fs.readFileSync(`${root}/pick.json`, "utf8")) as Json;
	} catch {
		return undefined;
	}
}, 20_000);
check("the pick from hostd resolves omp's picker with the item's value", pick?.picked?.number === 3, pick ?? "no pick.json");
pane("after-pick");

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
