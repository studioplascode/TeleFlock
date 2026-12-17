#!/usr/bin/env bun
/**
 * Prune lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the lab's
 * models.yml; POST /v1/messages with `stream: true`). Keyless, never calls anything, calls no tool.
 *
 * A request whose user messages hold `PRUNE-LAB` is answered "Ready in my worktree." (the agent's turn);
 * every other one (session title, side calls) gets a short text. Every request is one JSON line in
 * `MOCK_LOG` (default `$HOME/prune-mock.jsonl`): `{n, at, marked}`. 127.0.0.1:18902 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT) || 18902;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "prune-mock.jsonl");
const MARKER = "PRUNE-LAB";
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

const textsOf = (content: unknown): string[] =>
	typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string) : [];

function stream(answer: string): Response {
	const nonce = `${Date.now().toString(36)}${seq}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			await Bun.sleep(50);
			send("message_start", {
				message: { id: `msg_prune_${nonce}`, type: "message", role: "assistant", model: "lab-1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
			});
			send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			send("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } });
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
			send("message_stop", {});
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	idleTimeout: 255,
	async fetch(req) {
		if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/messages")) return new Response("not found", { status: 404 });
		const body = (await req.json()) as Json;
		const n = ++seq;
		const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
		const marked = messages.some((m) => m.role === "user" && textsOf(m.content).some((t) => t.includes(MARKER)));
		appendFileSync(LOG, `${JSON.stringify({ n, at: new Date().toISOString(), marked })}\n`);
		return stream(marked ? "Ready in my worktree." : "prune lab");
	},
});
console.log(`prune mock on 127.0.0.1:${PORT}, log ${LOG}`);
