#!/usr/bin/env bun
/**
 * Ask forms lab mock model provider (bridge 2.9.0: skip, send the answers so far, booldeck cards,
 * the answers a message sent instead reports; 2.13.0: notes on cards): the Anthropic Messages API
 * (`api: anthropic-messages` in the lab's models.yml; POST /v1/messages, SSE when `stream: true`).
 * Keyless, never calls anything.
 *
 * Stateless, keyed on the newest user prompt holding an `ASKF-` marker and on what follows it in the
 * history the request carries:
 *   ASKF-FORM4   one `ask` call with {@link FORM4}: a required name, a radio group (★ TypeScript), a
 *                checkbox group and a textarea, and a hidden input
 *   ASKF-FINISH  the same form (the run sends the answers so far after two of them)
 *   ASKF-STEER   the same form (the run sends a message instead after two answers)
 *   ASKF-DECK    one `ask` call with {@link DECK}: a `<booldeck>` of three cards (a Mermaid diagram, an
 *                inline svg, a `<mark>`)
 *   ASKF-NOTES   the same deck (the run writes a note on each card)
 * Once the call's result is in the history the turn ends with `ASKF-LAB <kind> done: <result>`, the
 * tool result's text on one line. Every other request (session title, side calls) gets a short text.
 *
 * 127.0.0.1:18841 (`MOCK_PORT`). Log: `MOCK_LOG`, else `$HOME/askforms-mock.log`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18841;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "askforms-mock.log");
const MARKER = /\bASKF-(FORM4|FINISH|STEER|DECK|NOTES)\b/;
/** Four questions and a hidden input. */
export const FORM4 = `<form>
<p>Let's set up the <mark>new</mark> service.</p>
<input type="hidden" name="ticket" value="T-9">
<label>Project name <input name="name" required></label>
<fieldset><legend>Language</legend>
<label><input type="radio" name="lang" value="ts" checked> TypeScript</label>
<label><input type="radio" name="lang" value="rs"> Rust</label>
</fieldset>
<fieldset><legend>Areas to cover</legend>
<label><input type="checkbox" name="areas" value="api"> API</label>
<label><input type="checkbox" name="areas" value="docs"> Docs</label>
</fieldset>
<label>Anything else? <textarea name="note"></textarea></label>
</form>`;
/** Three cards: right is Fix, left is Ignore. */
export const DECK = `<form>
<p>Triage these findings.</p>
<booldeck yes="Fix" no="Ignore">
<card name="n_plus_one"><p>N+1 queries in /orders</p><pre class="mermaid">graph LR; page-->db</pre></card>
<card name="stale_badge"><p>Badge count lags after logout</p><svg viewBox="0 0 10 10" aria-label="A red dot"><circle cx="5" cy="5" r="4" fill="red"/></svg></card>
<card name="flaky"><p>The <mark>login</mark> test is flaky</p></card>
</booldeck>
</form>`;
const encoder = new TextEncoder();
let seq = 0;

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

interface Step {
	kind: string;
	call?: { tool: string; input: Json; intent: boolean };
	text?: string;
}

function decide(body: Json): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
	if (!tools.length) return { kind: "side", text: "Ask forms lab" };
	let at = -1;
	let kind = "";
	for (let i = messages.length - 1; i >= 0 && at < 0; i--) {
		if (messages[i]?.role !== "user") continue;
		const hit = MARKER.exec(textOf(messages[i]!.content));
		if (hit) {
			at = i;
			kind = hit[1]!.toLowerCase();
		}
	}
	if (at < 0) return { kind: "side", text: "ASKF-LAB: no marker in the prompt." };
	const after = messages.slice(at + 1);
	const results = after.flatMap(m => (m.role === "user" && Array.isArray(m.content) ? m.content.filter((b: Json) => b?.type === "tool_result") : []));
	if (results.length > 0) {
		const result = results[results.length - 1]!;
		const text = (typeof result.content === "string" ? result.content : textOf(result.content)).replace(/\s+/g, " ").trim();
		log(`result ${kind}${result.is_error ? " (error)" : ""}: ${text}`);
		return { kind: `${kind}-done`, text: `ASKF-LAB ${kind} done: ${text}` };
	}
	if (after.some(m => m.role === "assistant")) return { kind: "side", text: "ASKF-LAB: waiting for the tool result." };
	const ask = tools.find(t => typeof t?.name === "string" && t.name.toLowerCase() === "ask");
	if (!ask) return { kind: "side", text: "ASKF-LAB: no ask tool offered." };
	return { kind, call: { tool: ask.name, input: { html: kind === "deck" || kind === "notes" ? DECK : FORM4 }, intent: !!ask.input_schema?.properties?.i } };
}

function stream(n: number, step: Step, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: {
					id: `msg_askf_${nonce}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
				},
			});
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,40}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
					await Bun.sleep(15);
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				const input = step.call.intent ? { i: "Asking the lab's questions", ...step.call.input } : step.call.input;
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_askf_${step.kind}_${nonce}`, name: step.call.tool, input: {} } });
				for (const part of JSON.stringify(input).match(/[\s\S]{1,64}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
					await Bun.sleep(10);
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
				const step = decide(body);
				log(`#${n} → ${step.kind}${step.call ? ` call=${step.call.tool}` : ""}${step.text ? ` text=${JSON.stringify(step.text)}` : ""}`);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, inputTokens);
				return Response.json({
					id: `msg_askf_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text ?? "Ask forms lab" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Ask Forms Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
