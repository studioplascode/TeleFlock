#!/usr/bin/env bun
/**
 * Secrets lab mock model provider (architecture §3.38, bridge 2.9.0 `caps.secrets`): the Anthropic
 * Messages API (`api: anthropic-messages` in the lab's models.yml; POST /v1/messages, SSE when
 * `stream: true`). Keyless, never calls anything.
 *
 * Stateless, keyed on the newest user prompt that holds one of these, and on the tool results that
 * follow it in the history the request carries:
 *   TeleFlock's message for a secret the user sent (`agent.secretSend`: "TeleFlock: the user sent you
 *   a secret, NAME … in the file PATH … tool output shows PLACEHOLDER …"): three `bash` calls that use
 *   it through its file, then the turn ends with `SECRETS-LAB send NAME done`:
 *     measure  `wc -c < PATH; sha256sum < PATH`         (the file holds the value)
 *     cat      `cat PATH`                              (omp shows the placeholder in its output)
 *     swap     `printf %s 'PLACEHOLDER' | sha256sum`   (omp puts the value back for the run)
 *   `SECRETS-LAB ASK NAME [multiline] [replace]`: one `request_secret` call; with a file in its
 *   result the same measure and cat calls, then `SECRETS-LAB ask NAME done`; else (declined,
 *   nobody to ask) `SECRETS-LAB ask NAME declined: <the result's first line>`.
 * Tool call ids are `toolu_<step>_<nonce>` (send-measure, send-cat, send-swap, ask-request,
 * ask-measure, ask-cat), so the driver finds each result in the next request's body.
 * Every other request (session title, side calls) gets a short text.
 *
 * 127.0.0.1:18797 (`MOCK_PORT`). Logs: `MOCK_LOG` (one line per request), `MOCK_BODIES` (each
 * request's body as one JSON line: what the model was sent, for the driver's checks and leak search).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18797;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "secrets-mock.log");
const BODIES = process.env.MOCK_BODIES || join(process.env.HOME || "/tmp", "secrets-mock-bodies.jsonl");
// The message reads "…a secret, NAME (their note: …).\n" or "…a secret, NAME.\n" (names may hold dots).
const SENT = /TeleFlock: the user sent you a secret, ([A-Za-z0-9][A-Za-z0-9._-]*?)(?: \(their note: [^\n]*\))?\.\n/;
const ASK = /\bSECRETS-LAB ASK ([A-Za-z0-9][A-Za-z0-9._-]*)((?:[ \t]+(?:multiline|replace))*)/;
const FILE = /in the file (\S+) \(/;
const PLACEHOLDER = /tool output shows (\S+) in its place/;
const encoder = new TextEncoder();
let seq = 0;
let toolsLogged = false;

type Json = Record<string, any>;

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
	return content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

interface Tools {
	/** lower-case name → the name omp offers. */
	names: Record<string, string>;
	/** Tools whose schema has omp's `i` (intent) field. */
	intent: Record<string, boolean>;
	/** Each tool's input schema properties. */
	props: Record<string, Json>;
}

function toolsOf(body: Json): Tools {
	const out: Tools = { names: {}, intent: {}, props: {} };
	for (const t of Array.isArray(body.tools) ? body.tools : []) {
		const name: string = typeof t?.name === "string" ? t.name : "";
		if (!name) continue;
		out.names[name.toLowerCase()] = name;
		out.intent[name] = !!t?.input_schema?.properties?.i;
		out.props[name] = t?.input_schema?.properties ?? {};
	}
	return out;
}

interface Step {
	kind: string;
	call?: { tool: string; input: Json; intent: string };
	text?: string;
	note?: string;
}

/** A shell word for `s` (single quotes). */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function decide(body: Json, tools: Tools): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	if (!Object.keys(tools.names).length) return { kind: "side", text: "Secrets lab", note: "no tools (a side call)" };
	let at = -1;
	let sent: RegExpExecArray | null = null;
	let ask: RegExpExecArray | null = null;
	for (let i = messages.length - 1; i >= 0 && at < 0; i--) {
		if (messages[i]?.role !== "user") continue;
		const text = textOf(messages[i]!.content);
		sent = SENT.exec(text);
		ask = sent ? null : ASK.exec(text);
		if (sent || ask) at = i;
	}
	if (at < 0) return { kind: "side", text: "SECRETS-LAB: no marker in the prompt.", note: "no marker" };
	const prompt = textOf(messages[at]!.content);
	const after = messages.slice(at + 1);
	if (after.some(x => x.role === "assistant" && textOf(x.content).includes("SECRETS-LAB "))) return { kind: "side", text: "SECRETS-LAB: already answered.", note: "turn already answered" };
	const results: Json[] = [];
	for (const x of after) for (const b of Array.isArray(x.content) ? x.content : []) if (x.role === "user" && b?.type === "tool_result") results.push(b);
	const firstLine = (r: Json | undefined) => textOf(r?.content).split("\n").map(l => l.trim()).find(Boolean) ?? "(empty)";
	const bash = tools.names.bash;
	const run = (kind: string, command: string, intent: string): Step => (bash ? { kind, call: { tool: bash, input: { command }, intent } } : { kind: "side", text: "SECRETS-LAB: no bash tool offered.", note: "no bash" });

	if (sent) {
		const name = sent[1]!;
		const file = FILE.exec(prompt)?.[1];
		const placeholder = PLACEHOLDER.exec(prompt)?.[1];
		if (!file) return { kind: "side", text: `SECRETS-LAB send ${name} done: no file in the message`, note: "no file" };
		if (results.length === 0) return run("send-measure", `wc -c < ${sq(file)}; sha256sum < ${sq(file)}`, "Measuring the secret's file");
		if (results.length === 1) return run("send-cat", `cat ${sq(file)}`, "Reading the secret's file");
		if (results.length === 2 && placeholder) return run("send-swap", `printf %s ${sq(placeholder)} | sha256sum`, "Hashing the secret by its placeholder");
		return { kind: "send-done", text: `SECRETS-LAB send ${name} done: ${JSON.stringify(results.map(firstLine))}` };
	}

	const name = ask![1]!;
	const flags = ask![2] ?? "";
	if (results.length === 0) {
		const tool = tools.names.request_secret;
		if (!tool) return { kind: "side", text: "SECRETS-LAB: no request_secret tool offered.", note: "no request_secret" };
		// A flag is a boolean, or "true" when this omp's zod offers none (the bridge's fallback).
		const yes = tools.props[tool]?.multiline?.type === "string" ? "true" : true;
		const input: Json = { name, reason: `The secrets lab needs ${name} to finish its check.` };
		if (/multiline/.test(flags)) input.multiline = yes;
		if (/replace/.test(flags)) input.replace = yes;
		return { kind: "ask-request", call: { tool, input, intent: "Asking for a secret" } };
	}
	const file = FILE.exec(textOf(results[0]?.content))?.[1];
	if (!file) return { kind: "ask-declined", text: `SECRETS-LAB ask ${name} declined: ${JSON.stringify(firstLine(results[0]))}` };
	if (results.length === 1) return run("ask-measure", `wc -c < ${sq(file)}; sha256sum < ${sq(file)}`, "Measuring the secret's file");
	if (results.length === 2) return run("ask-cat", `cat ${sq(file)}`, "Reading the secret's file");
	return { kind: "ask-done", text: `SECRETS-LAB ask ${name} done: ${JSON.stringify(results.map(firstLine))}` };
}

function stream(n: number, step: Step, tools: Tools, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			await Bun.sleep(80);
			send("message_start", {
				message: {
					id: `msg_secrets_${nonce}`,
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
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_${step.kind}_${nonce}`, name: step.call.tool, input: {} } });
				const json = JSON.stringify(input);
				for (const part of json.match(/[\s\S]{1,48}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
					await Bun.sleep(15);
				}
				send("content_block_stop", { index: i });
			}
			send("message_delta", { delta: { stop_reason: step.call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			controller.close();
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
				if (!toolsLogged && Object.keys(tools.names).length) {
					toolsLogged = true;
					log(`tools offered: ${Object.values(tools.names).join(", ")}`);
				}
				const step = decide(body, tools);
				try {
					appendFileSync(BODIES, `${JSON.stringify({ n, at: Date.now(), step: step.kind, body })}\n`);
				} catch {}
				const shape = (body.messages ?? []).map((m: Json) => `${m.role}(${Array.isArray(m.content) ? m.content.map((b: Json) => b?.type).join("+") : "text"})`).join(" ");
				log(`#${n} → ${step.kind}${step.note ? ` (${step.note})` : ""}${step.call ? ` call=${step.call.tool} ${JSON.stringify(step.call.input)}` : ""}${step.text ? ` text=${JSON.stringify(step.text.slice(0, 200))}` : ""} model=${body.model} msgs=${shape}`);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, tools, inputTokens);
				return Response.json({
					id: `msg_secrets_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text ?? "Secrets lab" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Secrets Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
