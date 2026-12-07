#!/usr/bin/env bun
/**
 * Agent mesh lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the
 * lab's models.yml; POST /v1/messages with `stream: true`, SSE `message_start` … `content_block_*`
 * … `message_delta` / `message_stop`). Keyless, never calls anything.
 *
 * It plays three top-level omp instances (TeleFlock agents) that message each other over omp's
 * agent mesh (`write agent://<pid>`, `agent://<pid>/<id>`); every message text starts with
 * `MESH <from>→<to>`, every turn ends with a line `MESH-LAB <what>`. The driver (drive.ts) prompts:
 *   `MESH-ROLE <name>`      first prompt of each agent: alpha (work/api), bravo (work/web), charlie
 *                           (work/offline, mesh off): `MESH-LAB <name> ready`
 *   alpha `MESH-ASK <pid>`  alpha writes bravo's main agent `MESH alpha→bravo: Which port…`
 *                           (`MESH-LAB alpha asked bravo`); bravo, woken, writes back to the
 *                           sender omp names in its IRC envelope (`Incoming IRC message from agent
 *                           \`<pid>\``) once alpha's turn ended 1.5 s ago, so alpha is idle and woken
 *                           too (`MESH bravo→alpha: The web client uses port 7420.`); alpha:
 *                           `MESH-LAB alpha got the answer`
 *   bravo `MESH-BUSY`       bravo runs `sleep 6` (`MESH-LAB bravo noted the heads-up` once the
 *                           heads-up reached it, else `MESH-LAB bravo done`)
 *   alpha `MESH-NOTE <pid>` held until bravo's `sleep` has run 1 s: alpha writes bravo
 *                           `MESH alpha→bravo: Heads-up…` while bravo is busy (omp queues it:
 *                           `injected`; omp 19.4 then moves the running command to the background
 *                           and hands bravo the message in the same turn) (`MESH-LAB alpha sent
 *                           the heads-up`)
 *   alpha `MESH-OFF <pid>`  alpha writes charlie, whose omp is not in the mesh
 *                           (`MESH-LAB alpha tried charlie`)
 *   bravo `MESH-SCOUT`      bravo spawns subagent Scout (`MESH-ROLE scout`) and waits (`wait`) for
 *                           its result `MESH-RESULT scout…` (`MESH-LAB bravo's scout reported`)
 *   alpha `MESH-SUB <pid>`  alpha writes bravo's subagent (`agent://<pid>/Scout`) `MESH alpha→scout:
 *                           Is the web build green?` (`MESH-LAB alpha asked scout`); Scout's wake
 *                           turn answers `MESH scout→alpha: …`, which omp relays back to alpha (a wake
 *                           relay); alpha: `MESH-LAB alpha heard from scout`
 * Each request is decided from what it carries: which agent asks (the role marker in its first
 * prompt), which of its scripted tool calls the history holds and whose results came back (the
 * mock's tool_use ids name the step), and what reached it since its last answer. The two gates
 * above hold a response (pinging the stream meanwhile); the mock serves every agent, so it knows
 * when the other turn happened. Every other request (side calls, omp's side-channel turns) gets a
 * short text.
 *
 * 127.0.0.1:18809 (`MOCK_PORT`). Log: `MOCK_LOG`, else `$HOME/mesh-mock.log`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18809;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || ".", "mesh-mock.log");
const STEP_ID = /^toolu_mesh_([a-z0-9-]+)_/;
/** The sender omp names in the IRC envelope it puts in the recipient's context (irc-incoming.md). */
const ENVELOPE_FROM = /Incoming IRC message from agent `([^`]+)`/g;
const encoder = new TextEncoder();
let seq = 0;
const toolsLogged = new Set<string>();

type Json = Record<string, any>;

/** When the gates' events happened (event → ms). */
const happened = new Map<string, number>();

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	try {
		appendFileSync(LOG, out);
	} catch {}
	process.stdout.write(out);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(p => {
			if (p?.type === "text" && typeof p.text === "string") return p.text;
			if (p?.type === "tool_result") return textOf(p.content);
			return "";
		})
		.join("\n");
}

interface Tools {
	/** lower-case name → the name omp offers. */
	names: Record<string, string>;
	/** Tools whose schema has omp's `i` (intent) field. */
	intent: Record<string, boolean>;
	/** omp's `task` takes a batch (`context`, `tasks[]`). */
	batch: boolean;
}

function toolsOf(body: Json): Tools {
	const out: Tools = { names: {}, intent: {}, batch: false };
	for (const t of Array.isArray(body.tools) ? body.tools : []) {
		const name: string = typeof t?.name === "string" ? t.name : "";
		if (!name) continue;
		out.names[name.toLowerCase()] = name;
		out.intent[name] = !!t?.input_schema?.properties?.i;
		if (name.toLowerCase() === "task") out.batch = !!t?.input_schema?.properties?.tasks;
	}
	return out;
}

/** What one request tells about the agent that makes it. */
interface View {
	/** alpha | bravo | charlie | scout; undefined: a side call. */
	role?: string;
	/** Its scripted steps so far, in order (from the mock's tool_use ids). */
	steps: string[];
	/** The steps whose tool results reached it since its last answer. */
	results: string[];
	/** What reached it since its last answer: user texts, tool results, IRC envelopes. */
	latest: string;
}

function viewOf(body: Json): View {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const v: View = { steps: [], results: [], latest: "" };
	let lastAssistant = -1;
	messages.forEach((m, i) => {
		if (m?.role === "assistant") lastAssistant = i;
	});
	messages.forEach((m, i) => {
		if (m?.role === "user") {
			if (i > lastAssistant) {
				v.latest += `${textOf(m.content)}\n`;
				for (const b of Array.isArray(m.content) ? m.content : []) {
					const step = b?.type === "tool_result" ? STEP_ID.exec(String(b.tool_use_id ?? ""))?.[1] : undefined;
					if (step) v.results.push(step);
				}
			}
			if (!v.role) {
				const own = Array.isArray(m.content) ? m.content.filter((b: Json) => b?.type === "text").map((b: Json) => b.text).join("\n") : String(m.content ?? "");
				v.role = /\bMESH-ROLE ([a-z]+)/.exec(own)?.[1];
			}
		}
		if (m?.role === "assistant")
			for (const b of Array.isArray(m.content) ? m.content : []) {
				const step = b?.type === "tool_use" ? STEP_ID.exec(String(b.id ?? ""))?.[1] : undefined;
				if (step) v.steps.push(step);
			}
	});
	return v;
}

interface Step {
	kind: string;
	call?: { tool: string; input: Json; intent: string };
	text?: string;
	note?: string;
	/** Hold the answer until this holds (at most `gateMs`). */
	gate?: () => boolean;
	gateMs?: number;
	/** Runs once the answer went out. */
	sent?: () => void;
}

const SCOUT_TASK = "MESH-ROLE scout\nYou are Scout, bravo's subagent in the agent mesh lab: check the web build and report.";
const mark = (event: string) => () => happened.set(event, Date.now());
/** `event` happened at least `ms` ago. */
const since = (event: string, ms: number) => () => (happened.get(event) ?? Number.POSITIVE_INFINITY) + ms <= Date.now();

function decide(v: View, tools: Tools): Step {
	const has = (step: string) => v.steps.includes(step);
	const answered = (step: string) => v.results.includes(step);
	const call = (kind: string, tool: string | undefined, input: Json, intent: string, extra: Partial<Step> = {}): Step =>
		tool ? { kind, call: { tool, input, intent }, ...extra } : { kind: "side", text: `MESH-LAB: no ${kind} tool offered.`, note: `no tool for ${kind}` };
	const write = (kind: string, to: string, content: string, extra: Partial<Step> = {}) => call(kind, tools.names.write, { path: `agent://${to}`, content }, `Messaging ${to}`, extra);
	const said = (kind: string, text: string, extra: Partial<Step> = {}): Step => ({ kind, text, ...extra });
	const asked = (marker: string) => new RegExp(`\\b${marker} (\\d+)\\b`).exec(v.latest)?.[1];

	switch (v.role) {
		case "alpha": {
			if (v.latest.includes("MESH scout→alpha")) return said("alpha-heard", "MESH-LAB alpha heard from scout");
			if (v.latest.includes("MESH bravo→alpha")) return said("alpha-answer", "MESH-LAB alpha got the answer: the web client uses port 7420");
			if (answered("ask")) return said("alpha-asked", "MESH-LAB alpha asked bravo", { sent: mark("alpha-asked") });
			if (answered("note")) return said("alpha-noted", "MESH-LAB alpha sent the heads-up");
			if (answered("off")) return said("alpha-tried", "MESH-LAB alpha tried charlie");
			if (answered("sub")) return said("alpha-asked-scout", "MESH-LAB alpha asked scout");
			const ask = asked("MESH-ASK");
			if (ask && !has("ask")) return write("ask", ask, "MESH alpha→bravo: Which port does the web client use?");
			const note = asked("MESH-NOTE");
			if (note && !has("note"))
				return write("note", note, "MESH alpha→bravo: Heads-up: the API moves to port 7431 tonight.", { gate: since("bravo-busy", 1_000), gateMs: 30_000 });
			const off = asked("MESH-OFF");
			if (off && !has("off")) return write("off", off, "MESH alpha→charlie: Are you there?");
			const sub = asked("MESH-SUB");
			if (sub && !has("sub")) return write("sub", `${sub}/Scout`, "MESH alpha→scout: Is the web build green?");
			break;
		}
		case "bravo": {
			if (v.latest.includes("MESH alpha→bravo: Which port") && !has("answer")) {
				// Reply to the sender omp names in the IRC envelope of the newest message.
				const to = [...v.latest.matchAll(ENVELOPE_FROM)].at(-1)?.[1];
				if (to) return write("answer", to, "MESH bravo→alpha: The web client uses port 7420.", { gate: since("alpha-asked", 1_500), gateMs: 30_000 });
				return said("bravo-lost", "MESH-LAB bravo found no sender in omp's envelope", { note: "no IRC envelope" });
			}
			if (answered("answer")) return said("bravo-answered", "MESH-LAB bravo answered");
			if (v.latest.includes("MESH alpha→bravo: Heads-up")) return said("bravo-heads-up", "MESH-LAB bravo noted the heads-up");
			if (answered("busy")) return said("bravo-done", "MESH-LAB bravo done");
			if (v.latest.includes("MESH-BUSY") && !has("busy")) return call("busy", tools.names.bash, { command: "sleep 6" }, "Building the web client", { sent: mark("bravo-busy") });
			// omp's task tool starts Scout in the background: bravo waits until its result came.
			if (v.latest.includes("MESH-RESULT scout")) return said("bravo-scouted", "MESH-LAB bravo's scout reported");
			if (v.latest.includes("MESH-SCOUT") && !has("scout")) {
				const task = { name: "Scout", agent: "task", task: SCOUT_TASK, solutionSpace: "scripted lab run; the mock decides every step" };
				return call("scout", tools.names.task, tools.batch ? { context: "# Goal\nThe agent mesh lab's subagent.", tasks: [task] } : task, "Starting Scout");
			}
			if ((answered("scout") || answered("scout-wait")) && v.steps.filter(s => s === "scout-wait").length < 30) return call("scout-wait", tools.names.wait, {}, "Waiting for Scout");
			break;
		}
		case "scout": {
			if (v.latest.includes("MESH alpha→scout")) return said("scout-answer", "MESH scout→alpha: Yes, the web build is green.");
			const result = "MESH-RESULT scout: the web build is green.";
			if (has("scout-done")) return said("scout-again", result);
			return tools.names.yield ? call("scout-done", tools.names.yield, { data: result }, "Submitting the result") : said("scout-done", result);
		}
	}
	if (v.role && /\bMESH-ROLE\b/.test(v.latest)) return said(`${v.role}-ready`, `MESH-LAB ${v.role} ready`);
	return said("idle", v.role ? `MESH-LAB ${v.role} idle` : "Mesh lab", { note: v.role ? "nothing scripted" : "a side call" });
}

function stream(n: number, step: Step, tools: Tools, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: {
					id: `msg_mesh_${nonce}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
				},
			});
			send("ping", {});
			if (step.gate) {
				const until = Date.now() + (step.gateMs ?? 30_000);
				const held = Date.now();
				while (!step.gate() && Date.now() < until) {
					await Bun.sleep(250);
					if ((Date.now() - held) % 2_000 < 250) send("ping", {});
				}
				log(`#${n} ${step.kind}: gate ${step.gate() ? "opened" : "timed out"} after ${Date.now() - held} ms`);
			}
			await Bun.sleep(80);
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,40}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
					await Bun.sleep(20);
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				const input = tools.intent[step.call.tool] ? { i: step.call.intent, ...step.call.input } : step.call.input;
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_mesh_${step.kind}_${nonce}`, name: step.call.tool, input: {} } });
				const json = JSON.stringify(input);
				for (const part of json.match(/[\s\S]{1,64}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
					await Bun.sleep(10);
				}
				send("content_block_stop", { index: i });
			}
			send("message_delta", { delta: { stop_reason: step.call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			controller.close();
			step.sent?.();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

if (import.meta.main) {
	const server = Bun.serve({
		hostname: HOST,
		port: PORT,
		idleTimeout: 255,
		async fetch(req) {
			const url = new URL(req.url);
			const path = url.pathname.replace(/\/+$/, "");
			if (req.method === "POST" && path.endsWith("/messages/count_tokens")) {
				const body = (await req.json().catch(() => ({}))) as Json;
				return Response.json({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) });
			}
			if (req.method === "POST" && path.endsWith("/messages")) {
				const n = ++seq;
				const raw = await req.text();
				let body: Json;
				try {
					body = JSON.parse(raw) as Json;
				} catch {
					log(`#${n} bad json (${raw.length} bytes)`);
					return Response.json({ type: "error", error: { type: "invalid_request_error", message: "bad json" } }, { status: 400 });
				}
				const tools = toolsOf(body);
				const v = viewOf(body);
				if (v.role && !toolsLogged.has(v.role) && Object.keys(tools.names).length) {
					toolsLogged.add(v.role);
					log(`tools offered to ${v.role}: ${Object.values(tools.names).join(", ")} (task batch: ${tools.batch})`);
				}
				const step = Object.keys(tools.names).length ? decide(v, tools) : { kind: "side", text: "Mesh lab", note: "no tools (a side call)" };
				const latest = v.latest.replace(/\s+/g, " ").trim().slice(0, 300);
				log(
					`#${n} ${v.role ?? "-"} → ${step.kind}${step.note ? ` (${step.note})` : ""}${step.call ? ` call=${step.call.tool} ${JSON.stringify(step.call.input).slice(0, 200)}` : ""}${step.text ? ` text=${JSON.stringify(step.text.slice(0, 120))}` : ""} steps=[${v.steps.join(",")}] latest=${JSON.stringify(latest)}`,
				);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, tools, inputTokens);
				return Response.json({
					id: `msg_mesh_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text ?? "Mesh lab" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Agent Mesh Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
