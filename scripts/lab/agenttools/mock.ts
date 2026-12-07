#!/usr/bin/env bun
/**
 * Agent tools lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the
 * lab's models.yml; POST /v1/messages with `stream: true`, SSE `message_start` … `content_block_*`
 * … `message_delta` / `message_stop`). Keyless, never calls anything.
 *
 * The driver scripts the agent through its prompts (drive.ts):
 *   `ATL-CALL {"step":"…","tool":"teleflock_…","args":{…},"argv":"…"?}`
 *       one call of the tool: a top-level tool call when the request offers the tool (omp's
 *       `tools.commands` off), else a `bash` call of its tool command (`argv` as given, else
 *       `<tool> -j '<args as JSON>'`); once the result is in, the turn ends with
 *       `ATL-DONE <step> (<top|cmd>, <ok|error>): <the result's first line>`.
 *   `ATL-CALL {"step":"…","dump":true}`
 *       no call: what the request offers is written to MOCK_DIR/dump-<step>.json (the system prompt,
 *       the tools with their descriptions and schemas), then `ATL-DONE <step> (dump)`.
 *   `ATL-PING …` (a message from another agent)  `ATL-WORKER got the message.`
 *   `ATL-WORKER …` (a dispatched agent's task)     `ATL-WORKER ready.`
 *   `ATL-AUTO …` (an automation run's prompt)       `ATL-AUTO done.`
 * Every result the model saw goes to MOCK_DIR/results.jsonl (`{at, step, mode, tool, input,
 * isError, text}`), once per step. Every other request (session titles, side calls) gets a short
 * text.
 *
 * 127.0.0.1:18798 (`MOCK_PORT`). Log: `MOCK_LOG`, else `$HOME/agenttools-mock.log`; records:
 * `MOCK_DIR`, else `$HOME/agenttools-mock`.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18798;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "agenttools-mock.log");
const DIR = process.env.MOCK_DIR || join(process.env.HOME || "/tmp", "agenttools-mock");
mkdirSync(DIR, { recursive: true });
const encoder = new TextEncoder();
let seq = 0;
/** Steps whose result is recorded already. */
const recorded = new Set<string>();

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
	return content
		.map(p => {
			if (p?.type === "text" && typeof p.text === "string") return p.text;
			if (p?.type === "tool_result") return textOf(p.content);
			return "";
		})
		.join("\n");
}

/** The text a user message typed (its text blocks, no tool results). */
function typed(m: Json): string {
	if (typeof m.content === "string") return m.content;
	return Array.isArray(m.content) ? m.content.filter((b: Json) => b?.type === "text").map((b: Json) => String(b.text)).join("\n") : "";
}

const slug = (step: string) => step.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40);
/** A shell word in single quotes. */
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

interface Step {
	kind: string;
	call?: { tool: string; input: Json };
	text?: string;
}

/** The newest `ATL-CALL` prompt and what followed it. */
function scripted(messages: Json[]): { spec: Json; after: Json[] } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== "user") continue;
		const line = /ATL-CALL (\{.*\})\s*$/m.exec(typed(m))?.[1];
		if (!line) continue;
		try {
			return { spec: JSON.parse(line), after: messages.slice(i + 1) };
		} catch {
			log(`bad ATL-CALL json: ${line.slice(0, 200)}`);
			return undefined;
		}
	}
	return undefined;
}

function decide(body: Json): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const offered: Json[] = Array.isArray(body.tools) ? body.tools : [];
	const names = new Set(offered.map(t => String(t?.name ?? "")));
	let lastAssistant = -1;
	messages.forEach((m, i) => {
		if (m?.role === "assistant") lastAssistant = i;
	});
	const latest = messages
		.slice(lastAssistant + 1)
		.map(m => textOf(m.content))
		.join("\n");
	const script = scripted(messages);
	if (script) {
		const { spec, after } = script;
		const step = String(spec.step ?? "step");
		if (spec.dump) {
			const system = Array.isArray(body.system) ? body.system.map((b: Json) => String(b?.text ?? "")).join("\n") : String(body.system ?? "");
			const tools = offered.map(t => ({ name: t.name, description: t.description, schema: t.input_schema }));
			writeFileSync(join(DIR, `dump-${slug(step)}.json`), JSON.stringify({ step, system, tools }, null, 2));
			return { kind: `${step}:dump`, text: `ATL-DONE ${step} (dump): ${tools.length} tools offered.` };
		}
		const prefix = `toolu_atl_${slug(step)}_`;
		const use = after.flatMap(m => (m?.role === "assistant" && Array.isArray(m.content) ? m.content : [])).find((b: Json) => b?.type === "tool_use" && String(b.id ?? "").startsWith(prefix));
		if (use) {
			const res = after.flatMap(m => (m?.role === "user" && Array.isArray(m.content) ? m.content : [])).find((b: Json) => b?.type === "tool_result" && b.tool_use_id === use.id);
			if (!res) return { kind: `${step}:waiting`, text: `ATL-DONE ${step} (no result)` };
			const mode = use.name === spec.tool ? "top" : "cmd";
			const text = textOf(res.content);
			const isError = res.is_error === true;
			if (!recorded.has(step)) {
				recorded.add(step);
				appendFileSync(join(DIR, "results.jsonl"), `${JSON.stringify({ at: Date.now(), step, mode, tool: use.name, input: use.input, isError, text })}\n`);
			}
			const first = text.split("\n").find(l => l.trim()) ?? "";
			return { kind: `${step}:done`, text: `ATL-DONE ${step} (${mode}, ${isError ? "error" : "ok"}): ${first.slice(0, 300)}` };
		}
		const tool = String(spec.tool ?? "");
		const args: Json = spec.args && typeof spec.args === "object" ? spec.args : {};
		if (names.has(tool)) return { kind: `${step}:call`, call: { tool, input: args } };
		if (names.has("bash")) {
			const command = typeof spec.argv === "string" ? spec.argv : `${tool} -j ${quote(JSON.stringify(args))}`;
			return { kind: `${step}:bash`, call: { tool: "bash", input: { command } } };
		}
		return { kind: `${step}:none`, text: `ATL-DONE ${step} (none): neither ${tool} nor bash is offered.` };
	}
	if (latest.includes("ATL-PING")) return { kind: "worker-ping", text: "ATL-WORKER got the message." };
	if (latest.includes("ATL-WORKER")) return { kind: "worker", text: "ATL-WORKER ready." };
	if (latest.includes("ATL-AUTO")) return { kind: "auto", text: "ATL-AUTO done." };
	return { kind: "side", text: "Agent tools lab" };
}

function stream(n: number, step: Step, schemas: Map<string, Json>, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: {
					id: `msg_agenttools_${nonce}`,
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
			await Bun.sleep(60);
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,60}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
					await Bun.sleep(10);
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				// omp's tools carry an intent field `i` when intent tracing is on.
				const intent = schemas.get(step.call.tool)?.properties?.i ? { i: `Lab step ${step.kind}` } : {};
				const input = { ...intent, ...step.call.input };
				const stepName = step.kind.replace(/:(call|bash)$/, "");
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_atl_${slug(stepName)}_${nonce}`, name: step.call.tool, input: {} } });
				for (const part of JSON.stringify(input).match(/[\s\S]{1,64}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
					await Bun.sleep(5);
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
				const schemas = new Map<string, Json>((Array.isArray(body.tools) ? body.tools : []).map((t: Json) => [String(t?.name ?? ""), t?.input_schema ?? {}]));
				const step = schemas.size ? decide(body) : { kind: "side", text: "Agent tools lab" };
				log(`#${n} → ${step.kind}${step.call ? ` call=${step.call.tool} ${JSON.stringify(step.call.input).slice(0, 240)}` : ""}${step.text ? ` text=${JSON.stringify(step.text.slice(0, 160))}` : ""} tools=${schemas.size}`);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, schemas, inputTokens);
				return Response.json({
					id: `msg_agenttools_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text ?? "Agent tools lab" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Agent Tools Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
