#!/usr/bin/env bun
/**
 * Collision radar lab driver: plays the app against the lab's tf-hostd through `tf-hostd attach`
 * (JSON lines). Run after setup.sh, inside the lab: `scripts/lab/run radar -- bun scripts/lab/radar/drive.ts`
 * (the tf-hostd its attach starts again after the restart below takes the driver's environment).
 *
 * Starts two omp agents, one in each worktree; A edits line 5 of src/app.ts, B line 30: the radar
 * pairs them on the same file (`≈`). B then edits line 6, next to A's line 5: their lines meet (`⚠`).
 * Tell both: each agent gets the app's note about the other (src/features/radar/tell.ts) once, as the
 * mock records. Ignore this pair: gone from the board for every client, in radar.json, still ignored
 * after the daemon restarts. Main moves under both (a commit on main changing src/app.ts): "main
 * moved under you". Exits 0 when every check passed.
 */
import { readFileSync } from "node:fs";
import { tellText } from "../../../src/features/radar/tell";

type Json = Record<string, any>;
const L: Record<string, string> = Object.fromEntries(
	readFileSync("/tmp/tf-lab-radar/lab.env", "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const t0 = Date.now();
const say = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${s}`);
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
	if (!ok) failed++;
};
const lab = (cmd: string[]) => Bun.spawnSync(["scripts/lab/run", "radar", "--", ...cmd], { cwd: `${L.HERE}/../../..`, env: { ...process.env, TF_LAB_CWD: `${L.WORK}/app` } });

function connect() {
	const attach = Bun.spawn([L.HOSTD!, "--relay-port", L.RELAY_PORT!, "attach", "--session", L.SESSION!], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, TF_HOSTD_HOME: L.HOSTD_HOME! } });
	const pending = new Map<number, PromiseWithResolvers<Json>>();
	let nextId = 1;
	const welcome = Promise.withResolvers<void>();
	const send = (obj: Json) => {
		attach.stdin.write(`${JSON.stringify(obj)}\n`);
		attach.stdin.flush();
	};
	(async () => {
		let buf = "";
		for await (const chunk of attach.stdout) {
			buf += new TextDecoder().decode(chunk);
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				const m = JSON.parse(line) as Json;
				if (m.t === "welcome") welcome.resolve();
				if (m.t === "res") {
					const p = pending.get(m.id);
					pending.delete(m.id);
					if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`));
					else p?.resolve(m.result ?? {});
				}
			}
		}
	})();
	const call = async (method: string, params: Json, ms = 60_000): Promise<Json> => {
		const id = nextId++;
		const p = Promise.withResolvers<Json>();
		pending.set(id, p);
		send({ t: "req", id, method, params });
		const timer = setTimeout(() => p.reject(new Error(`${method}: no answer in ${ms} ms`)), ms);
		try {
			return await p.promise;
		} finally {
			clearTimeout(timer);
		}
	};
	send({ t: "hello", protocol: 1, client: { app: "teleflock-lab", version: "0.10.0", platform: "linux", device: "radar-lab" }, herdrSession: L.SESSION });
	const ping = setInterval(() => send({ t: "ping", ts: Date.now() }), 10_000);
	const close = () => {
		clearInterval(ping);
		send({ t: "bye" });
		attach.kill();
	};
	return { welcome: welcome.promise, call, close };
}

let c = connect();
await c.welcome;
const radar = async (): Promise<Json | undefined> => (await c.call("state.get", {})).info?.radar;
async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined | null | false>): Promise<T | undefined> {
	for (let i = 0; i < secs * 2; i++, await Bun.sleep(500)) {
		const v = await probe();
		if (v) return v;
	}
	say(`${what}: not within ${secs}s`);
	return undefined;
}
const mock = (): Json[] => readFileSync(L.MOCK_LOG!, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));

async function startAgent(label: string, cwd: string): Promise<string> {
	const started = await c.call("agent.start", { target: { kind: "cwd", cwd, label }, spec: { kind: "omp", name: label, model: "radarlab/lab-1", plan: false } }, 180_000);
	const id = await until(`${label} live`, 180, async () => {
		const agents: Json[] = (await c.call("state.get", {})).agents ?? [];
		const a = agents.find(x => x.id === started.agentId || x.paneId === started.paneId);
		return a?.omp?.link === "live" ? (a.id as string) : undefined;
	});
	check(`${label} runs omp on the mock, served live`, !!id);
	return id ?? "";
}
async function edit(id: string, line: number, text: string) {
	const before = mock().filter(l => l.kind === "answer").length;
	await c.call("agent.prompt", { agentId: id, text: `RADAR-EDIT ${line} ${text}`, images: [], delivery: "auto" });
	await until(`edit ${text}`, 90, async () => mock().filter(l => l.kind === "answer").length > before);
}

const a = await startAgent("radar-a", `${L.WORK}/wt-a`);
const b = await startAgent("radar-b", `${L.WORK}/wt-b`);
check("the radar runs on this host (HostInfo.radar)", !!(await radar()), JSON.stringify(await radar())?.slice(0, 200));

await edit(a, 5, "A changed line five");
await edit(b, 30, "B changed line thirty");
const same = await until("a same-file pair", 60, async () => (await radar())?.pairs?.find((p: Json) => p.kind === "files"));
check("A and B change the same file in lines apart: ≈", same?.files?.[0]?.path === "src/app.ts" && same?.files?.[0]?.lines === false, JSON.stringify(same));

await edit(b, 6, "B changed line six");
const meet = await until("a same-lines pair", 60, async () => (await radar())?.pairs?.find((p: Json) => p.kind === "lines"));
check("B's line 6 next to A's line 5: their lines meet, ⚠", meet?.files?.[0]?.lines === true, JSON.stringify(meet));
const index = await c.call("radar.get", {});
const fileOf = (w: Json) => w.files.find((f: Json) => f.path === "src/app.ts");
const ws = new Map<string, Json>(index.worktrees.map((w: Json) => [w.agents[0], w]));
check("radar.get: each worktree's changed lines of src/app.ts as base ranges", JSON.stringify(fileOf(ws.get(a))?.hunks) === "[[5,6]]" && JSON.stringify(fileOf(ws.get(b))?.hunks) === "[[6,7],[30,31]]", JSON.stringify(index.worktrees.map((w: Json) => [w.agents, w.files])));

// Tell both, as the popover sends it: one note to each agent about the other.
const notes = [
	{ id: a, text: tellText({ about: { name: "radar-b", branch: "radar-b" }, kind: "lines", file: "src/app.ts", ranges: [[6, 7], [30, 31]], others: [], more: 0 }) },
	{ id: b, text: tellText({ about: { name: "radar-a", branch: "radar-a" }, kind: "lines", file: "src/app.ts", ranges: [[5, 6]], others: [], more: 0 }) },
];
for (const n of notes) await c.call("agent.prompt", { agentId: n.id, text: n.text, images: [], delivery: "auto" });
await until("both notes", 60, async () => mock().filter(l => l.texts.some((t: string) => t.startsWith("Heads-up from TeleFlock's collision radar"))).length >= 2);
await Bun.sleep(3000);
const got = (who: string) => mock().filter(l => l.texts.some((t: string) => t.startsWith(`Heads-up from TeleFlock's collision radar: ${who} `))).length;
check("Tell both: A got one note about B, B one about A", got("radar-b") === 1 && got("radar-a") === 1, `${got("radar-b")} / ${got("radar-a")}`);

// Ignore this pair, then restart the daemon: still ignored.
const host = (await c.call("state.get", {})).info.hostname;
await c.call("radar.ignore", { a: { host, path: meet.a.path }, b: { host, path: meet.b.path }, kind: "lines" });
const hidden = await until("the pair hidden", 20, async () => ((await radar())?.pairs?.length === 0 ? true : undefined));
check("Ignore this pair: gone from HostInfo.radar.pairs", !!hidden);
const stored = JSON.parse(readFileSync(`${L.HOSTD_HOME}/radar.json`, "utf8"));
check("…and kept in radar.json", stored.pairs?.length === 1 && stored.pairs[0].kind === "lines", JSON.stringify(stored));
c.close();
lab([L.HOSTD!, "stop", "--force"]);
await Bun.sleep(2000);
c = connect();
await c.welcome;
const after = await until("the radar after a restart", 60, async () => {
	const r = await radar();
	return r && r.ignored?.length === 1 && Array.isArray(r.pairs) ? r : undefined;
});
check("after the daemon restarted the pair is still ignored", after?.pairs?.length === 0 && after?.ignored?.[0]?.kind === "lines", JSON.stringify(after?.ignored));

// Main moves: a commit on main (the main checkout) changing src/app.ts.
lab(["sh", "-c", "sed -i '20s/.*/main moved line twenty/' src/app.ts && git -c user.name=lab -c user.email=lab@example.invalid commit -qam 'main moved'"]);
const moved = await until("main moved", 120, async () => ((await radar())?.upstream?.length ?? 0) >= 2 ? (await radar())?.upstream : undefined);
check("main moved under both worktrees: src/app.ts changed upstream", moved?.every((u: Json) => u.base === "main" && u.commits === 1 && u.files[0] === "src/app.ts") === true, JSON.stringify(moved));

c.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
