#!/usr/bin/env bun
/**
 * Stall lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in models.yml; POST
 * /v1/messages, SSE). Keyless, never calls anything. A turn whose prompt holds `STALL-LAB work <s>` streams text for
 * <s> seconds (an agent at work), one with `STALL-LAB bash <command>` runs that command in omp's bash tool first; any
 * other turn answers `Done: <prompt>` at once. Side calls (no tools) get a short title. Log (`MOCK_LOG`): one line per
 * turn with its prompt, so the driver can count deliveries.
 */
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.MOCK_PORT) || 18811;
const LOG = process.env.MOCK_LOG || "/dev/null";
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("") : "";

/** `reply`: the text to stream, or the input of one `bash` call. */
function sse(n: number, model: string, reply: (() => AsyncGenerator<string>) | Json): Response {
	let closed = false;
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => {
				if (!closed) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			};
			send("message_start", { message: { id: `msg_stall_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
			if (typeof reply === "function") {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				for await (const text of reply()) {
					if (closed) return;
					send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
				}
			} else {
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_stall_${n}`, name: "bash", input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(reply) } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: typeof reply === "function" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			if (!closed) controller.close();
			closed = true;
		},
		cancel() {
			closed = true;
		},
	});
	return new Response(out, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	idleTimeout: 0,
	async fetch(req) {
		const path = new URL(req.url).pathname.replace(/\/+$/, "");
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 100 });
		if (req.method !== "POST" || !path.endsWith("/messages")) return new Response("ok\n");
		const n = ++seq;
		const body = (await req.json()) as Json;
		const model = String(body.model ?? "?");
		const users = (Array.isArray(body.messages) ? body.messages : []).filter((m: Json) => m.role === "user").map((m: Json) => textOf(m.content)).filter((t: string) => t.trim());
		const last = (users.at(-1) ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "").trim();
		if (!Array.isArray(body.tools) || body.tools.length === 0 || last.startsWith("<title-request>")) {
			if (body.stream !== true) return Response.json({ id: `msg_stall_${n}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "Stall lab" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } });
			return sse(n, model, async function* () {
				yield "Stall lab";
			});
		}
		appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), n, model, prompt: last.slice(0, 400) })}\n`);
		const work = /STALL-LAB work (\d+)/.exec(last);
		const command = /STALL-LAB bash (.+)/s.exec(last)?.[1];
		const bash = body.tools.find((t: Json) => t?.name === "bash");
		// The command's result is in once the newest message is no longer the prompt itself.
		if (command && bash && textOf(body.messages.at(-1)?.content).includes("STALL-LAB bash")) {
			const input = { command, ...(bash.input_schema?.properties?.i ? { i: "Running the lab command" } : {}) };
			return sse(n, model, input);
		}
		return sse(n, model, async function* () {
			if (!work) {
				yield `Done: ${last.slice(0, 80)}`;
				return;
			}
			const end = Date.now() + Number(work[1]) * 1000;
			for (let i = 0; Date.now() < end; i++) {
				await Bun.sleep(60);
				yield i % 40 === 39 ? ".\n\n" : `word${i} `;
			}
			yield "\n\nEnd of the work.";
		});
	},
});
