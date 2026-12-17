#!/usr/bin/env bun
/**
 * Collision radar lab mock model provider: the Anthropic Messages API (`api: anthropic-messages`,
 * POST /v1/messages, streaming). Keyless, never calls anything.
 *
 * A turn whose last user text holds `RADAR-EDIT <line> <text>` and that offers omp's `bash` tool gets
 * one `bash` call, `sed -i '<line>s/.*\/<text>/' src/app.ts` (the agent edits that line of the file in
 * its own worktree), then, after the result, a one-line answer. Every other request gets a short text.
 *
 * Every request is one JSON line in `MOCK_LOG`: `{n, at, kind, texts}` with the user texts after the
 * last assistant message (the lab counts the collision radar's notes each agent received).
 */
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.MOCK_PORT) || 18896;
const LOG = process.env.MOCK_LOG || "/tmp/radar-mock.jsonl";
const encoder = new TextEncoder();
let seq = 0;
type Json = Record<string, any>;

const textsOf = (content: unknown): string[] =>
	typeof content === "string" ? [content] : Array.isArray(content) ? content.filter(p => p?.type === "text" && typeof p.text === "string").map(p => p.text as string) : [];

function stream(block: Json, stop: string): Response {
	const nonce = `${Date.now().toString(36)}${seq}`;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", { message: { id: `msg_radar_${nonce}`, type: "message", role: "assistant", model: "lab-1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
			if (block.type === "tool_use") {
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_radar_${nonce}`, name: block.name, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
			} else {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } });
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
		const bash = (Array.isArray(body.tools) ? body.tools : []).find((t: Json) => String(t?.name).toLowerCase() === "bash");
		const lastAssistant = messages.findLastIndex(m => m.role === "assistant");
		const texts = messages.slice(lastAssistant + 1).filter(m => m.role === "user").flatMap(m => textsOf(m.content));
		const edit = texts.map(t => /RADAR-EDIT (\d+) (.+)/.exec(t)).find(Boolean);
		const kind = edit && bash ? "edit" : bash && lastAssistant >= 0 && messages[lastAssistant]?.content?.some?.((b: Json) => b?.type === "tool_use") ? "answer" : "side";
		appendFileSync(LOG, `${JSON.stringify({ n, at: new Date().toISOString(), kind, texts: texts.map(t => t.slice(0, 400)) })}\n`);
		if (kind === "edit" && edit) {
			const input: Json = { command: `sed -i '${edit[1]}s/.*/${edit[2].replace(/[/&']/g, "")}/' src/app.ts` };
			if (bash?.input_schema?.properties?.i) input.i = "Editing src/app.ts";
			return stream({ type: "tool_use", name: bash.name, input }, "tool_use");
		}
		return stream({ type: "text", text: kind === "answer" ? "Edited." : "radar lab" }, "end_turn");
	},
});
