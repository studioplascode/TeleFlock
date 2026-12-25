#!/usr/bin/env bun
/**
 * Compaction lab mock model provider: the Anthropic Messages API (POST /v1/messages, SSE), keyless.
 *
 * The newest user prompt's `TTC-` marker decides:
 *   TTC-LONG    a long answer, so that there is something to compact
 *   TTC-BURST   nothing for BURST_MS, then a thought and the answer in one go (as Claude Opus 5.6 does)
 * A request for a summary (a compaction, a handoff) thinks for SUMMARY_MS first; with TTC-FAIL in it, it is refused.
 * Any other request (titles, predictions) gets a short text.
 *
 * 127.0.0.1:18861. Log: `MOCK_LOG`.
 */
import { appendFileSync } from "node:fs";

const SUMMARY_MS = 20_000;
const BURST_MS = 8_000;
/** What omp's prompts for a compaction's summary and a handoff's end with. */
const SUMMARY = /Critical Context|retained suffix|What should happen next/;
const encoder = new TextEncoder();
let seq = 0;
/** `n` words no two sentences of which are alike: omp cuts off a reply that repeats itself. */
const words = (n: number) => Array.from({ length: n }, (_, i) => `${((i * 7919 + 104729 * ++seq) % 1_679_616).toString(36)}k${i % 12 === 11 ? "." : ""}`).join(" ");

type Json = Record<string, any>;

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(p => (typeof p?.text === "string" ? p.text : "")).join("") : "";

function reply(parts: { thinking?: string; text?: string }[], silent: number): Response {
	const id = `msg_ttc_${Date.now().toString(36)}_${++seq}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: { id, type: "message", role: "assistant", model: "lab-1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
			});
			for (let waited = 0; waited < silent; waited += 2_000) {
				send("ping", {});
				await Bun.sleep(Math.min(2_000, silent - waited));
			}
			parts.forEach((part, index) => {
				const thinks = part.thinking !== undefined;
				send("content_block_start", { index, content_block: thinks ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" } });
				send("content_block_delta", { index, delta: thinks ? { type: "thinking_delta", thinking: part.thinking } : { type: "text_delta", text: part.text } });
				if (thinks) send("content_block_delta", { index, delta: { type: "signature_delta", signature: "bGFi" } });
				send("content_block_stop", { index });
			});
			send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 200 } });
			send("message_stop", {});
			controller.close();
		},
		cancel() {},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

Bun.serve({
	hostname: "127.0.0.1",
	port: 18861,
	idleTimeout: 255,
	async fetch(req) {
		const path = new URL(req.url).pathname.replace(/\/+$/, "");
		const body = (await req.json().catch(() => ({}))) as Json;
		if (path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) });
		const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
		const asked = textOf([...messages].reverse().find(m => m?.role === "user" && textOf(m.content))?.content);
		const kind = SUMMARY.test(asked) ? "SUMMARY" : (/TTC-(LONG|BURST)\b/.exec(asked)?.[1] ?? "other");
		appendFileSync(process.env.MOCK_LOG ?? "/dev/null", `${new Date().toISOString()} ${kind} · ${JSON.stringify(asked.slice(-160))}\n`);
		if (kind === "SUMMARY" && asked.includes("TTC-FAIL")) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "TTC the mock refuses this summary" } }, { status: 400 });
		if (kind === "SUMMARY") return reply([{ text: "## Goal\nThe lab's summary of what was said." }], SUMMARY_MS);
		if (kind === "BURST") return reply([{ thinking: words(400) }, { text: "Drop the lock first." }], BURST_MS);
		return reply([{ text: kind === "LONG" ? words(2_500) : "Hello from the lab." }], 0);
	},
});
