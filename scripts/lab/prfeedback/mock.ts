#!/usr/bin/env bun
/**
 * PR feedback lab mock (architecture §3.46): the models lab's mock Anthropic provider (scripts/lab/models/mock.ts:
 * one signed-in account with a fake token, every model answers with a line naming the last user message, logged as
 * `ANSWERS`) that can also make an agent post a comment. Stateless, keyed on the history each request carries:
 *
 *   PRFB-RUN: <command>   the newest user message holds this line: one `bash` call running <command> (drive.ts
 *                         sends `gh issue comment …`, which the lab's fake gh answers with the comment's address,
 *                         as gh does); once its result is in the history the turn ends with `PRFB-RAN`
 *
 * Every request is logged to `MOCK_LOG` (`#<n> account=… model=… ANSWERS|CALLS side=… last-user="…"`), so drive.ts
 * counts the turns PR feedback caused as before. Keyless, never calls anything. 127.0.0.1:18791 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18791;
const LOG = process.env.MOCK_LOG || "/tmp/prfeedback-mock.log";
const RUN = /^PRFB-RUN: (.+)$/m;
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

function account(req: Request): string {
	const auth = req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? "";
	return auth.includes("lab-token-no") ? "no" : auth.includes("lab-token-yes") ? "yes" : "?";
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p: Json) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

/** The last user message with text (not only tool results). */
function lastUserText(messages: Json[]): { at: number; text: string } {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role !== "user") continue;
		const text = textOf(m.content);
		if (text.trim()) return { at: i, text };
	}
	return { at: -1, text: "" };
}

interface Step {
	text?: string;
	call?: { tool: string; input: Json };
}

function decide(body: Json): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
	const model = String(body.model ?? "?");
	const { at, text } = lastUserText(messages);
	const answer = { text: `${model} on yes (lab) answered: ${text.replace(/\s+/g, " ").slice(0, 70)}` };
	const run = RUN.exec(text);
	const bash = tools.find((t) => typeof t?.name === "string" && t.name.toLowerCase() === "bash");
	if (!run || !bash) return answer;
	const after = messages.slice(at + 1);
	const answered = after.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b: Json) => b?.type === "tool_result"));
	if (answered) return { text: "PRFB-RAN" };
	if (after.some((m) => m.role === "assistant")) return { text: "PRFB-LAB: waiting for the tool result." };
	const input: Json = { command: run[1]!.trim() };
	if (bash.input_schema?.properties?.i) input.i = "Posting the lab comment";
	return { call: { tool: bash.name, input } };
}

function stream(n: number, model: string, step: Step): Response {
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: { id: `msg_prfb_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
			});
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,24}/g) ?? []) {
					await Bun.sleep(20);
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_prfb_${n}`, name: step.call.tool, input: {} } });
				for (const part of JSON.stringify(step.call.input).match(/[\s\S]{1,48}/g) ?? []) {
					await Bun.sleep(20);
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
				}
				send("content_block_stop", { index: i });
			}
			send("message_delta", { delta: { stop_reason: step.call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			controller.close();
		},
	});
	return new Response(out, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

const server = Bun.serve({
	hostname: HOST,
	port: PORT,
	idleTimeout: 255,
	async fetch(req) {
		const url = new URL(req.url);
		const path = url.pathname.replace(/\/+$/, "");
		const who = account(req);
		if (req.method === "GET" && path.endsWith("/api/oauth/usage")) {
			const now = Date.now();
			return Response.json({ five_hour: { utilization: 20, resets_at: new Date(now + 3 * 3_600_000).toISOString() }, seven_day: { utilization: 30, resets_at: new Date(now + 5 * 86_400_000).toISOString() } });
		}
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 10 });
		if (req.method === "POST" && path.endsWith("/messages")) {
			const n = ++seq;
			const body = (await req.json().catch(() => ({}))) as Json;
			const model = String(body.model ?? "?");
			const side = !Array.isArray(body.tools) || body.tools.length === 0;
			const step = decide(body);
			const last = lastUserText(Array.isArray(body.messages) ? body.messages : []).text.replace(/\s+/g, " ").slice(0, 70);
			log(`#${n} account=${who} model=${model} ${step.call ? `CALLS ${step.call.tool} ${JSON.stringify(step.call.input)}` : "ANSWERS"} side=${side} last-user=${JSON.stringify(last)}`);
			if (body.stream === true) return stream(n, model, step);
			return Response.json({ id: `msg_prfb_${n}`, type: "message", role: "assistant", model, content: [{ type: "text", text: step.text ?? "PRFB-LAB" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 } });
		}
		log(`404 ${req.method} ${url.pathname} account=${who}`);
		return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
	},
});
log(`start pid=${process.pid} port=${server.port}`);
