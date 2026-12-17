#!/usr/bin/env bun
/**
 * Send what you see lab (architecture §3.48, §6.37) against real herdr, tf-hostd and omp in the agent
 * tools lab's stack (herdr, the mock provider, omp, tf-devserver, tf-hostd;
 * scripts/lab/agenttools/setup.sh). An omp agent starts a tiny dev server the way agents do (a named
 * `bash` service with `ready`, through the mock's `ATL-CALL`; `site.ts`); then this does over the
 * devserver's /ws what the app does: its card gets the server (`OmpInfo.devServers`: name, port
 * first), the preview tunnel opens and serves the page, a preview tab kept to the tunnel's origin
 * refuses the dev server's 302 and its script's `location.href` to https://example.com (the panel's
 * own controller in headless Chromium inside the lab, `chromium.ts`), the host confirms the agent's
 * server afresh (`services.list {refresh}`), the page is captured (the engine the TeleFlock Browser
 * captures with), confirmed again and sent to the agent with a note as the send sheet sends it
 * (`agent.prompt`, the image inline, the message `composeMessage` builds). The agent's omp session
 * then holds the image and the note; the server crashes by itself and leaves the card, and the host
 * no longer confirms it.
 *
 *   scripts/lab/agenttools/setup.sh --hostd target/debug/tf-hostd --devserver target/debug/tf-devserver atl-swys
 *   bun scripts/lab/sendwhatyousee/drive.ts atl-swys
 *   scripts/lab/stop atl-swys --purge
 *
 * Log: <LOGS>/swys-<time>.log; the capture: <ROOT>/swys-shot.png. Exit 0 when every check held.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { composeMessage } from "../../../src/features/preview/message";
import { agentAddress, hostPort, remoteHostOf, servesThere } from "../../../src/features/preview/servers";
import { guardCheck } from "./chromium";

type Json = Record<string, any>;

const lab = process.argv[2];
if (!lab || lab.startsWith("-")) {
	console.error("usage: bun scripts/lab/sendwhatyousee/drive.ts <lab>");
	process.exit(64);
}
const envFile = `/tmp/tf-lab-${lab}/lab.env`;
if (!existsSync(envFile)) {
	console.error(`drive: no ${envFile}; run scripts/lab/agenttools/setup.sh ${lab} first`);
	process.exit(66);
}
const env = Object.fromEntries(
	readFileSync(envFile, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const HOST = "lab";
const PORT = Number(process.env.SWYS_PORT) || 47833;
/** `SWYS_BIND=::1`: the dev server listens on IPv6 loopback only (Vite on `localhost` where that is `::1`). */
const BIND = process.env.SWYS_BIND === "::1" ? "::1" : "127.0.0.1";
const NAME = "web";
const RID = Date.now().toString(36).slice(-5);
const REPO = `${import.meta.dir}/../../..`;
const logFile = `${env.LOGS}/swys-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
const NOTE = "The Review lane shows NaN. It should count the cards in Review.";

const t0 = Date.now();
function out(line: string): void {
	console.log(line);
	appendFileSync(logFile, `${line}\n`);
}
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

// ─── wire: `{id, hostId?, method, params}` → `{id, result | error}` ──────────────────────────────

let sock: WebSocket;
const pending = new Map<number, PromiseWithResolvers<Json>>();
let nextId = 1;
async function connect(): Promise<void> {
	sock = new WebSocket(env.WS!);
	const opened = Promise.withResolvers<void>();
	sock.onopen = () => opened.resolve();
	sock.onerror = () => opened.reject(new Error(`cannot open ${env.WS}`));
	sock.onmessage = m => {
		const msg = JSON.parse(String(m.data));
		if (msg.event || typeof msg.id !== "number") return;
		const p = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) p?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
		else p?.resolve(msg.result);
	};
	await opened.promise;
}
/** A host method on host `lab` (`host: true`), else an app method. */
async function call(method: string, params: Json, timeoutMs = 30_000, host = true): Promise<Json> {
	if (sock?.readyState !== WebSocket.OPEN) await connect();
	const id = nextId++;
	const answer = Promise.withResolvers<Json>();
	pending.set(id, answer);
	const timer = setTimeout(() => {
		pending.delete(id);
		answer.reject(new Error(`${method}: no answer within ${timeoutMs / 1000}s`));
	}, timeoutMs);
	sock.send(JSON.stringify({ id, ...(host ? { hostId: HOST } : {}), method, params }));
	try {
		return await answer.promise;
	} finally {
		clearTimeout(timer);
	}
}
const agents = async (): Promise<Json[]> => (await call("state.get", {}, 10_000)).agents ?? [];
function results(): Json[] {
	const file = `${env.MOCK_DIR}/results.jsonl`;
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}
async function toolCall(agentId: string, step: string, tool: string, args: Json): Promise<Json> {
	const id = `${RID}:${step}`;
	say(`${step}: ${tool} ${JSON.stringify(args)}`);
	await call("agent.prompt", { agentId, text: `ATL-CALL ${JSON.stringify({ step: id, tool, args })}`, images: [], delivery: "auto" }, 60_000);
	const r = await until(`${step}: no tool result`, 180, () => results().find(x => x.step === id));
	say(`${step}: ${r.mode}${r.isError ? " ERROR" : ""} ${JSON.stringify(String(r.text).slice(0, 200))}`);
	return r;
}

// ─── the run ────────────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	out(`send what you see lab ${lab}`);
	await until("host lab never answered state.get", 180, () => call("state.get", {}, 10_000), 1000);
	// The page the agent builds: its board, with a bug worth a screenshot.
	const site = `${env.WORK}/swys-site`;
	mkdirSync(site, { recursive: true });
	writeFileSync(`${site}/index.html`, `<!doctype html><meta charset="utf-8"><title>Board · dev</title><body style="font:16px system-ui;margin:40px;background:#f8fafc"><h1>Board</h1><div style="display:flex;gap:16px">${["Needs you:2", "Running:5", "Review:NaN", "Done:14"].map(c => `<div style="padding:16px 24px;background:#fff;border-radius:12px;box-shadow:0 1px 3px #0002"><div style="color:#64748b">${c.split(":")[0]}</div><b style="font-size:32px">${c.split(":")[1]}</b></div>`).join("")}</div></body>`);

	const params = { target: { kind: "cwd", cwd: env.WORK, label: `swys-ui-${RID}` }, spec: { kind: "omp", name: `swys-ui-${RID}`, model: "mock/lab-1", plan: false } };
	const started = await call("agent.start", params, 180_000);
	const agentId: string = started.agentId ?? (await until("the started agent never showed", 120, async () => (await agents()).find(a => a.paneId === started.paneId)?.id, 1000));
	const ui = await until("the agent's link never went live", 180, async () => (await agents()).find(a => a.id === agentId && a.omp?.link === "live"), 1000);
	say(`agent swys-ui (${agentId}): omp ${ui.omp.version}, session ${ui.omp.sessionId}`);
	const launched = await toolCall(agentId, "web", "bash", { command: `bun ${REPO}/scripts/lab/sendwhatyousee/site.ts ${site} ${BIND} ${PORT}`, name: NAME, ready: { port: PORT } });
	check("the agent started its dev server as a named service", !launched.isError, String(launched.text).slice(0, 160));

	// §3.48: the card carries it, named, its port first.
	const t1 = Date.now();
	const card = await until("the card never showed the dev server", 90, async () => (await agents()).find(a => a.id === agentId && a.omp?.devServers?.some((d: Json) => d.name === NAME)), 500);
	const dev = card.omp.devServers.find((d: Json) => d.name === NAME);
	check("the card's dev server: its name and port", dev.ports[0] === PORT && typeof dev.since === "number", dev);
	check(`the card's dev server listens at ${BIND}`, BIND === "::1" ? dev.ipv6Ports?.includes(PORT) === true : !dev.ipv6Ports, dev);
	say(`on the card ${((Date.now() - t1) / 1000).toFixed(1)} s after the call ended`);

	// The preview tunnel serves the page (what the chip opens: at the address the host found it on).
	const tunnel = await call("tunnel.open", { hostId: HOST, port: PORT, remoteHost: remoteHostOf(dev, PORT) }, 30_000, false);
	check("the tunnel goes to the server's own address", tunnel.remoteHost === BIND, tunnel);
	const html = await (await fetch(tunnel.url, { signal: AbortSignal.timeout(5_000) })).text();
	check("the preview tunnel serves the agent's page", html.includes("Review") && html.includes("NaN"), { url: tunnel.url, bytes: html.length });

	// §6.37: the preview tab keeps to the tunnel's origin, whatever the dev server does.
	const pw = `${process.env.HOME}/.cache/ms-playwright`;
	const chrome = `${pw}/${readdirSync(pw).find(d => d.startsWith("chromium-"))}/chrome-linux64/chrome`;
	await guardCheck({ lab, repo: REPO, chrome, profile: `${env.ROOT}/swys-chrome`, tunnelUrl: tunnel.url, check, say });

	// Before capturing, the app asks the host afresh whether the agent's server answers there (§3.48).
	const confirmed = async () => servesThere(await call("services.list", { refresh: true }), agentId, tunnel);
	check("before the capture, a fresh read confirms the agent's server where the tunnel goes", await confirmed());

	// The capture: headless Chromium in the lab, at a 1280×800 viewport.
	const shotFile = `${env.ROOT}/swys-shot.png`;
	const shooter = Bun.spawnSync([`${REPO}/scripts/lab/run`, lab, "--", chrome, "--headless=new", "--no-sandbox", "--hide-scrollbars", "--window-size=1280,800", `--screenshot=${shotFile}`, tunnel.url], { stdout: "pipe", stderr: "pipe" });
	check("the page was captured", existsSync(shotFile), shooter.stderr.toString().split("\n").filter(Boolean).slice(-2).join(" | "));
	const data = readFileSync(shotFile).toString("base64");

	// Sent as the send sheet sends it.
	const url = agentAddress(tunnel.url, tunnel);
	const text = composeMessage(NOTE, { url, server: NAME, viewport: { width: 1280, height: 800 }, ratio: 1 });
	check("the message names the agent's own address", text.includes(`http://${hostPort(BIND, PORT)}/`) && text.startsWith(NOTE), text);
	check("before the send, a fresh read confirms it again", await confirmed());
	await call("agent.prompt", { agentId, text, images: [{ mime: "image/png", data }], delivery: "auto" }, 60_000);

	// omp's session holds the image and the note.
	const file: string = ui.omp.sessionFile ?? (await agents()).find(a => a.id === agentId)?.omp?.sessionFile;
	const entry = await until("the session never got the message", 60, () => {
		const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
		return lines.map(l => JSON.parse(l)).find(e => e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message.content).includes("The Review lane shows NaN"));
	});
	const parts: Json[] = Array.isArray(entry.message.content) ? entry.message.content : [];
	const image = parts.find(p => p.type === "image");
	// omp keeps a session's images in its blob store: the entry names the bytes' sha256 (`blob:sha256:<hex>`).
	const sha = new Bun.CryptoHasher("sha256").update(readFileSync(shotFile)).digest("hex");
	const stored = String(image?.data ?? "");
	check("the agent's transcript has the image, byte for byte", !!image && image.mimeType === "image/png" && (stored === data || stored === `blob:sha256:${sha}`), { types: parts.map(p => p.type), mime: image?.mimeType, data: stored.slice(0, 80), sha256: sha });
	check("…and the note with the line about the page", parts.some(p => p.type === "text" && String(p.text).includes(NOTE) && String(p.text).includes("[Screenshot of your dev server web")), parts.filter(p => p.type === "text").map(p => String(p.text).slice(0, 200)));

	// The server crashes by itself (no Services action): omp reports it (`launch-completion`) and
	// the card drops it at once, else at the next look (15 s); the host no longer confirms it.
	const crashed = Date.now();
	await fetch(`${tunnel.url}exit`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
	const dropped = await until("the card kept the crashed server", 60, async () => ((await agents()).find(a => a.id === agentId)?.omp?.devServers ? undefined : Date.now()), 250);
	const report = await until("omp never reported the crash", 60, () => {
		const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
		const entry = lines.map(l => JSON.parse(l)).find(e => e.type === "custom_message" && e.customType === "launch-completion" && JSON.stringify(e.details ?? {}).includes(`"${NAME}"`));
		return entry ? Date.parse(entry.timestamp) : undefined;
	}).catch(() => undefined);
	const timing = { afterCrash: `${((dropped - crashed) / 1000).toFixed(1)} s`, afterOmpReport: report === undefined ? "no report" : `${((dropped - report) / 1000).toFixed(1)} s` };
	// A look at once on the report, and again 3 s later (the shared list may be up to 2 s old).
	check("a server that crashed leaves the card as soon as omp reports it (launch-completion), at the latest at the next look", dropped - crashed < 16_000 && (report === undefined || dropped - report < 5_000), timing);
	check("…and a fresh read no longer confirms it there", !(await confirmed()));
	await call("tunnel.close", { tunnelId: tunnel.tunnelId }, 10_000, false).catch(() => {});
}

main()
	.catch(e => check("the run finished", false, e instanceof Error ? e.message : String(e)))
	.finally(() => {
		out(failures.length ? `${failures.length} check(s) failed: ${failures.join("; ")}` : "every check held");
		out(`log: ${logFile}`);
		process.exit(failures.length ? 1 : 0);
	});
