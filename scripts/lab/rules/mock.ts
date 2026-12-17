#!/usr/bin/env bun
/**
 * Rules lab mock model provider (architecture §3.43): the Anthropic Messages API (`api:
 * anthropic-messages` in the lab's models.yml; POST /v1/messages, SSE when `stream: true`).
 * Keyless, never calls anything.
 *
 * Every request is appended to `MOCK_LOG` (else `$HOME/rules-mock.jsonl`) as one JSON line
 * `{n, at, model, who, system, users, asked, reply}`: the whole system prompt and every user
 * message's text, so the lab driver sees which rules a session put in its prompt and which rule a
 * stream trigger injected. `who`: `main` when the request offers tools (the agent), else `side`
 * (titles and other side calls).
 *
 * The agent's newest prompt `RULES-LAB say <WORD>` gets the reply `Here it is: <WORD>.` (a rule
 * whose `condition` is <WORD> fires on it); any other prompt `Rules lab: ok.`.
 * 127.0.0.1:18871 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18871;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "rules-mock.jsonl");
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : p?.type === "tool_result" ? textOf(p.content) : "")).join("");
}

function systemText(body: Json): string {
	return typeof body.system === "string" ? body.system : Array.isArray(body.system) ? body.system.map((p: Json) => p?.text ?? "").join("\n") : "";
}

/** The user's own prompt in a message: its text without omp's `<system-reminder>` blocks. */
const promptIn = (content: unknown): string => textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();

function reply(n: number, model: string, text: string, streaming: boolean): Response {
	const id = `msg_rules_${Date.now().toString(36)}${n}`;
	if (!streaming) {
		return Response.json({ id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } });
	}
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			try {
				await Bun.sleep(60);
				send("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				for (const part of text.match(/.{1,12}/gs) ?? []) {
					await Bun.sleep(40);
					send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
				}
				send("content_block_stop", { index: 0 });
				send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
				send("message_stop", {});
				controller.close();
			} catch {
				/* omp cut the stream (a stream rule fired) */
			}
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
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) {
			const body = (await req.json().catch(() => ({}))) as Json;
			return Response.json({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) });
		}
		if (req.method === "POST" && path.endsWith("/messages")) {
			const n = ++seq;
			const body = (await req.json().catch(() => ({}))) as Json;
			const model = String(body.model ?? "?");
			const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
			const users = msgs.filter(m => m.role === "user").map(m => textOf(m.content));
			const prompts = msgs.filter(m => m.role === "user").map(m => promptIn(m.content)).filter(t => t.startsWith("RULES-LAB"));
			const asked = prompts.at(-1) ?? "";
			const tools = Array.isArray(body.tools) ? body.tools.length : 0;
			const last = users.at(-1) ?? "";
			const who = tools === 0 || last.startsWith("<title-request>") ? "side" : "main";
			const word = /^RULES-LAB say (\S+)/.exec(asked)?.[1];
			const text = who === "side" ? "Rules lab" : word ? `Here it is: ${word}.` : "Rules lab: ok.";
			appendFileSync(LOG, `${JSON.stringify({ n, at: Date.now(), model, who, system: systemText(body), users, asked, reply: text })}\n`);
			return reply(n, model, text, body.stream === true);
		}
		if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [], has_more: false });
		if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
		return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
	},
});
console.log(`rules mock pid=${process.pid} port=${server.port} log=${LOG}`);
