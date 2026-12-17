#!/usr/bin/env bun
/**
 * F5 lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the lab's
 * models.yml; POST /v1/messages, SSE `message_start` … `message_stop`). Keyless, never calls anything.
 *
 * A request that offers tools is a turn of the agent under test. Its first attempt at a prompt (the
 * last user message) sends `message_start` and a `ping`, then nothing: a request stalled mid-stream,
 * kept open until the client gives up on it. Every later attempt at the same prompt answers with
 * "Answered on attempt N". So F5 restarting the stalled request (omp fails it as a stall and its
 * automatic retry asks again) and F5 after a Stop (omp's retry asks again) both show as attempt 2 of
 * the same prompt, with the same number of user messages: no new prompt. Side calls (no tools, omp's
 * `<title-request>`) get a short text.
 *
 * Log (`MOCK_LOG`, else `$HOME/f5-mock.log`): `#<n> attempt=<k> users=<u> msgs=<m> last-user="…"` per
 * turn request, `#<n> STALLS` / `#<n> ANSWERS` / `#<n> closed by client`. 127.0.0.1:18791 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT) || 18791;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "f5-mock.log");
const encoder = new TextEncoder();
const attempts = new Map<string, number>();
let seq = 0;

type Json = Record<string, any>;

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	try {
		appendFileSync(LOG, out);
	} catch {}
	process.stdout.write(out);
}

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("") : "";

function users(body: Json): string[] {
	return (Array.isArray(body.messages) ? body.messages : []).filter((m: Json) => m.role === "user").map((m: Json) => textOf(m.content)).filter((t: string) => t.trim());
}

function sse(n: number, model: string, text: string | null, inputTokens: number): Response {
	let closed = false;
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => {
				if (!closed) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			};
			await Bun.sleep(100);
			send("message_start", { message: { id: `msg_f5_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } });
			send("ping", {});
			if (text === null) return; // stalled: nothing more, the stream stays open
			send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			for (const part of text.match(/.{1,16}/gs) ?? []) {
				await Bun.sleep(30);
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: Math.ceil(text.length / 4) } });
			send("message_stop", {});
			closed = true;
			controller.close();
		},
		cancel() {
			closed = true;
			log(`#${n} closed by client`);
		},
	});
	return new Response(out, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	idleTimeout: 0,
	async fetch(req) {
		const path = new URL(req.url).pathname.replace(/\/+$/, "");
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 100 });
		if (req.method !== "POST" || !path.endsWith("/messages")) return new Response("ok\n");
		const n = ++seq;
		const raw = await req.text();
		const body = JSON.parse(raw) as Json;
		const model = String(body.model ?? "?");
		const u = users(body);
		const last = u.at(-1) ?? "";
		// omp 19.7 puts a <system-reminder> before the prompt: log the prompt itself
		const shown = last.includes("F5-LAB") ? last.slice(last.indexOf("F5-LAB")) : last;
		const tokens = Math.ceil(raw.length / 4);
		if (!Array.isArray(body.tools) || body.tools.length === 0 || last.startsWith("<title-request>")) {
			return body.stream === true ? sse(n, model, "F5 lab", tokens) : Response.json({ id: `msg_f5_${n}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "F5 lab" }], stop_reason: "end_turn", usage: { input_tokens: tokens, output_tokens: 2 } });
		}
		const attempt = (attempts.get(last) ?? 0) + 1;
		attempts.set(last, attempt);
		log(`#${n} attempt=${attempt} users=${u.length} msgs=${body.messages?.length ?? 0} last-user=${JSON.stringify(shown.slice(0, 60))}`);
		log(`#${n} ${attempt === 1 ? "STALLS" : "ANSWERS"}`);
		return sse(n, model, attempt === 1 ? null : `Answered on attempt ${attempt}.`, tokens);
	},
});
log(`start pid=${process.pid} port=${server.port}`);
