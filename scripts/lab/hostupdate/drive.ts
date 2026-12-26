#!/usr/bin/env bun
/**
 * Host update lab driver: plays the app against setup.sh's host, whose tf-hostd is an earlier release's.
 *   first   connects over the slow link: the earlier tf-hostd serves within seconds, this app's own one is on
 *           its way and says how far it is
 *   work    meanwhile an omp agent starts, gets a prompt and answers, and calls don't queue behind the upload
 *   break   the link dies without a word (Android put the app to sleep), then drops: back again, the upload
 *           goes on where it was
 *   switch  this app's tf-hostd takes over soon after the last byte: the agent is still there and answers, no
 *           byte crossed the link twice, nothing is left behind on the host
 * Usage (inside the lab): scripts/lab/run <lab> -- bun scripts/lab/hostupdate/drive.ts --lab-env /tmp/tf-lab-<lab>/lab.env [--stay]
 *   --stay   stops after `first` and leaves the upload running, to look at the page
 * Exit 0: every check held; 2: a check failed; 1: error.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { sleep } from "bun";

type Json = Record<string, any>;
const argv = process.argv.slice(2);
const envFile = argv[argv.indexOf("--lab-env") + 1] ?? "";
const L: Record<string, string> = {};
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n") : []) {
	const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
	if (m) L[m[1]!] = m[2]!;
}
if (!L.WS || !L.LINK || !L.SESSION || !L.NEW) {
	console.error("drive: need --lab-env (hostupdate/setup.sh writes it)");
	process.exit(1);
}
const t0 = Date.now();
const failures: string[] = [];
const note = (kind: string, text: string) => console.log(`${`+${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8)} ${kind.padEnd(6)} ${text}`);
const check = (ok: boolean, what: string, detail?: unknown) => {
	if (!ok) failures.push(what);
	note(ok ? "ok" : "FAIL", `${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
};
async function until<T>(what: string, ms: number, probe: () => T | undefined | false | null | Promise<T | undefined | false | null>): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(100);
	}
}
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

const HOST = "lab";
let status: Json = {};
let host: Json = { agents: [] };
const rows = new Map<string, Json[]>();
const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
let nextId = 1;
const ws = new WebSocket(L.WS);
const opened = Promise.withResolvers<void>();
ws.onopen = () => opened.resolve();
ws.onclose = () => opened.reject(new Error("tf-devserver closed the connection"));

function onEvent(e: Json) {
	if (e.hostId && e.hostId !== HOST) return;
	if (e.type === "hostStatus") {
		const was = status;
		status = e.status;
		const u = status.hostdUpdate;
		if (was.phase !== status.phase || was.message !== status.message) note("host", `${status.phase}${status.hostdVersion ? ` ${status.hostdVersion}` : ""}${status.message ? ` · ${status.message}` : ""}`);
		if (u?.error && u.error.message !== was.hostdUpdate?.error?.message) note("host", `the update failed: ${u.error.message}`);
	} else if (e.type === "hostSnapshot") host = e.state;
	else if (e.type === "hostPatch") {
		for (const op of e.ops ?? []) if (op.op === "agent") host.agents = [...(host.agents ?? []).filter((a: Json) => a.id !== op.id), ...(op.value ? [op.value] : [])];
	} else if (e.type === "session") {
		const list = rows.get(e.agentId) ?? [];
		if (e.ev.k === "reset") rows.set(e.agentId, [...(e.ev.snapshot?.items ?? [])]);
		else if (e.ev.k === "upsert") rows.set(e.agentId, [...list.filter(r => r.id !== e.ev.item.id), e.ev.item]);
		else if (e.ev.k === "append") {
			const r = list.find(x => x.id === e.ev.id);
			if (r && e.ev.field === "text") r.text = (r.text ?? "") + e.ev.text;
		}
	}
}
ws.onmessage = ({ data }) => {
	const m: Json = JSON.parse(String(data));
	if (m.event) return onEvent(m.event);
	const p = pending.get(m.id);
	pending.delete(m.id);
	if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`));
	else p?.resolve(m.result);
};
function call(method: string, params: Json, { onHost = true, ms = 60_000 } = {}): Promise<Json> {
	const { promise, resolve, reject } = Promise.withResolvers<Json>();
	const id = nextId++;
	const timer = setTimeout(() => reject(new Error(`${method}: no answer within ${secs(ms)}`)), ms);
	pending.set(id, {
		resolve: v => (clearTimeout(timer), resolve(v)),
		reject: e => (clearTimeout(timer), reject(new Error(`${method}: ${e.message}`))),
	});
	ws.send(JSON.stringify({ id, ...(onHost ? { hostId: HOST } : {}), method, params }));
	return promise;
}
const link = async (path = "/"): Promise<Json> => (await fetch(L.LINK + path, { method: path === "/" ? "GET" : "POST" })).json();
/** The daemon that holds the host's lock, and the binary it runs. */
const daemon = () => {
	const pid = Number(readFileSync(`${L.HOSTD_HOME}/run/hostd.lock`, "utf8").trim());
	return { pid, exe: readlinkSync(`/proc/${pid}/exe`) };
};
const leftovers = () => readdirSync(`${L.HOSTD_HOME}/bin`).filter(f => /\.(part|tmp)/.test(f));
/** Processes of this lab whose command line has `text`. */
const running = (text: string) =>
	readdirSync("/proc").filter(p => {
		if (!/^\d+$/.test(p) || Number(p) === process.pid) return false;
		try {
			return readFileSync(`/proc/${p}/cmdline`, "utf8").includes(text) && readFileSync(`/proc/${p}/environ`, "utf8").includes(`TF_LAB=${process.env.TF_LAB}\0`);
		} catch {
			return false;
		}
	});

/** A prompt of the f5 mock: its first request stalls, F5 asks again, and that is answered. */
async function ask(id: string, text: string): Promise<number> {
	const from = performance.now();
	await call("agent.prompt", { agentId: id, text, images: [], delivery: "auto" });
	const agent = () => (host.agents ?? []).find((a: Json) => a.id === id) ?? {};
	await until("the request to be under way", 60_000, () => agent().omp?.requestRestart);
	await call("agent.retry", { agentId: id });
	await until("the answer", 60_000, () => {
		const list = rows.get(id) ?? [];
		const at = list.find(r => r.kind === "user" && r.text?.includes(text))?.at;
		return at !== undefined && list.some(r => r.kind === "assistant" && r.at > at && /Answered on attempt 2/.test(r.text ?? ""));
	});
	return performance.now() - from;
}

async function main(): Promise<number> {
	await Promise.race([opened.promise, sleep(10_000).then(() => Promise.reject(new Error("no connection to tf-devserver")))]);

	// ── first: the earlier tf-hostd serves while this app's one is on its way ──
	const profile = { id: HOST, name: "Lab", kind: "tailscaleSsh", address: "127.0.0.1", port: Number(L.LINK_PORT), user: L.SSH_USER, auth: "key", herdrSession: L.SESSION, relayPort: Number(L.RELAY_PORT), autoConnect: true };
	await call("hosts.save", { ...profile, secrets: { privateKey: readFileSync(L.SSH_KEY!, "utf8") } }, { onHost: false });
	const key = await until("the host's key", 60_000, () => status.hostKey);
	const from = Date.now();
	await call("hosts.trustKey", { hostId: HOST, fingerprint: key.fingerprint }, { onHost: false });
	await until("the host online", 300_000, () => status.phase === "online");
	const online = Date.now() - from;
	check(status.hostdVersion === L.OLD, `online on the host's ${L.OLD} after ${secs(online)}`, status.hostdVersion);
	check(online < 15_000, "within 15 s of the key's confirmation, not after the upload", secs(online));
	const first = await until("the update's progress", 10_000, () => status.hostdUpdate);
	check(first.version === L.NEW && first.total > 0, `${L.NEW} is on its way: ${mb(first.total)}`, first);
	const size = Bun.file(`${L.ROOT}/pinned/tf-hostd`).size;
	check(first.total < size / 2, `packed to ${((100 * first.total) / size).toFixed(0)} % of its ${mb(size)}`, first);
	if (argv.includes("--stay")) return 0;

	// ── work: an agent through the earlier tf-hostd, during the upload ──
	const started = await call("agent.start", { target: { kind: "cwd", cwd: L.WORK, label: "update" }, spec: { kind: "omp", name: "update", model: "f5-lab/lab-claude", plan: false } }, { ms: 180_000 });
	const id: string = await until("the agent", 120_000, () => started.agentId || (host.agents ?? []).find((a: Json) => a.paneId === started.paneId)?.id);
	const agent = () => (host.agents ?? []).find((a: Json) => a.id === id);
	await until("a live link", 180_000, () => agent()?.omp?.link === "live");
	const snap = await call("session.open", { agentId: id, limit: 300 });
	rows.set(id, [...(snap.items ?? [])]);
	const answered = await ask(id, "While the update is on its way: list the open tasks");
	check(!!status.hostdUpdate && status.hostdVersion === L.OLD, `an agent started and answered (${secs(answered)}) while ${L.NEW} was on its way`, status);
	const waits: number[] = [];
	for (let n = 0; n < 25 && status.hostdUpdate; n++) {
		const at = performance.now();
		await call("fs.list", { path: L.WORK, hidden: false });
		waits.push(performance.now() - at);
		await sleep(150);
	}
	waits.sort((a, b) => a - b);
	const median = waits[waits.length >> 1]!, worst = waits.at(-1)!;
	check(worst < 1500, `${waits.length} calls beside the upload: ${median.toFixed(0)} ms in the middle, ${worst.toFixed(0)} ms at worst`, waits.map(Math.round));

	// ── break: silence, then a dropped connection ──
	await until("40 % of the upload", 600_000, () => status.hostdUpdate && status.hostdUpdate.sent > 0.4 * status.hostdUpdate.total);
	const before = status.hostdUpdate.sent;
	note("link", `frozen at ${mb(before)} of ${mb(status.hostdUpdate.total)}`);
	await link("/freeze");
	await sleep(20_000);
	await link("/cut");
	const cut = Date.now();
	await until("the drop", 60_000, () => status.phase !== "online");
	await until("the host online again", 120_000, () => status.phase === "online");
	check(status.hostdVersion === L.OLD, `back online on ${L.OLD} ${secs(Date.now() - cut)} after the drop`, status);
	const resumed = await until("the update to go on", 30_000, () => status.hostdUpdate?.sent > 0 && status.hostdUpdate);
	check(resumed.sent >= before, `the upload goes on at ${mb(resumed.sent)}, where it was`, { before, resumed });
	check(!!agent(), "the agent is still there");

	// ── switch: this app's tf-hostd takes over ──
	const was = daemon();
	const last = await until("the last byte", 900_000, () => (status.hostdUpdate?.sent === status.hostdUpdate?.total || status.hostdVersion === L.NEW) && Date.now());
	await until(`${L.NEW} online`, 90_000, () => status.phase === "online" && status.hostdVersion === L.NEW);
	check(true, `${L.NEW} serves ${secs(Date.now() - last)} after its last byte`);
	check(!status.hostdUpdate, "no update on its way any more", status.hostdUpdate);
	const now = daemon();
	check(now.pid !== was.pid && now.exe === `${L.HOSTD_HOME}/bin/tf-hostd`, "the host runs one new daemon from the installed binary", { was, now });
	await until("the agent's link after the switch", 120_000, () => agent()?.omp?.link === "live");
	const again = await call("session.open", { agentId: id, limit: 300 });
	rows.set(id, [...(again.items ?? [])]);
	check((rows.get(id) ?? []).some(r => r.kind === "assistant" && /Answered on attempt 2/.test(r.text ?? "")), "its conversation is whole");
	await ask(id, "After the update: write the release notes");
	check(true, "and it answers through the new tf-hostd");
	const { sentUp } = await link();
	check(sentUp < 1.25 * first.total, `${mb(sentUp)} went up in all, for ${mb(first.total)} of update`, { sentUp, total: first.total });
	check(leftovers().length === 0, "nothing of the upload is left on the host", leftovers());
	check(running("tf-hostd.part").length === 0, "no upload is left running on it", running("tf-hostd.part"));
	return failures.length ? 2 : 0;
}

main().then(
	code => {
		console.log(failures.length ? `\n${failures.length} FAILED:\n- ${failures.join("\n- ")}` : "\nall checks held");
		process.exit(code);
	},
	e => {
		console.error(`drive: ${e.stack ?? e}\nlast status: ${JSON.stringify(status)}`);
		process.exit(1);
	},
);
