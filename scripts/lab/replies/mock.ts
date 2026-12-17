#!/usr/bin/env bun
/**
 * Suggested replies lab mock model provider (architecture §3.42): the Anthropic Messages API on
 * 127.0.0.1:18797 (`MOCK_PORT`), model `lab-1`, in place of the secrets lab's mock (same models.yml,
 * so `scripts/lab/secrets/setup.sh` sets the lab up). Keyless, never calls anything.
 *
 * Agent turns (requests that offer tools) answer the newest user prompt with a last message and end
 * the turn:
 *   RPL-ASK      work done, two named next steps, then "Shall I also update the docs to match?"
 *   RPL-OPTIONS  three ways to clear a cache and "Which do you prefer?"
 *   RPL-DONE     a finished report (no question, nothing offered)
 *   anything else ("Yes, go ahead", a TeleFlock note) a short "Done" report naming the prompt.
 * Sorting calls (no tools, a system prompt that starts like hostd's `replies::scan::SYSTEM`) answer as
 * omp's tiny role would: the docs question `Kind: continue / Sure: yes` with a yes and a no, the cache
 * question `Kind: options / Sure: no` with its three ways, everything else `Kind: finished`.
 * Every other request (session titles, side calls) gets a short text.
 *
 * Logs: `MOCK_LOG` (one line per request) and `MOCK_CALLS` (one JSON line per request: `{n, at, kind,
 * user}` for agent turns, `{n, at, kind: "sort", message, answer}` for sorting calls) for drive.ts.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18797;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "replies-mock.log");
const CALLS = process.env.MOCK_CALLS || join(process.env.HOME || "/tmp", "replies-mock-calls.jsonl");
/** How hostd's sorting prompt starts (`replies::scan::SYSTEM`). */
const SORTING = "You read the last message a coding agent wrote to its user";
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

export const ASK_TEXT = [
	"Retries are in: idempotent calls are retried up to three times with jittered backoff, and POSTs never are. `internal/proxy` is green (61 tests).",
	"**Next steps:**\n- Expose the retry budget in the admin API\n- Add a metric for retried requests",
	"`docs/upstreams.md` still says the gateway never retries. Shall I also update the docs to match?",
].join("\n\n");
export const OPTIONS_TEXT = [
	"Purge keys now start with the tenant id, and the collision test passes. The old keys are still in the CDN; three ways to clear them:",
	"1. Purge everything tonight\n2. Let them expire (24 h TTL)\n3. Purge only the tenants that collided",
	"Which do you prefer?",
].join("\n\n");
export const DONE_TEXT = "Done: the CSV parser handles quoted fields now (embedded commas, escaped quotes, CRLF), and all 23 tests pass.";

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	try {
		appendFileSync(LOG, out);
	} catch {}
	process.stdout.write(out);
}

function record(entry: Json) {
	try {
		appendFileSync(CALLS, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
	} catch {}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

function systemOf(body: Json): string {
	return typeof body.system === "string" ? body.system : textOf(body.system);
}

/** The newest user message that holds text (not only tool results). */
function lastPrompt(body: Json): string {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role !== "user") continue;
		const text = textOf(messages[i]!.content).trim();
		if (text) return text;
	}
	return "";
}

interface Step {
	kind: string;
	text: string;
	user?: string;
	message?: string;
}

function sort(prompt: string): Step {
	const message = /<message>\n([\s\S]*?)\n<\/message>/.exec(prompt)?.[1] ?? prompt;
	const text = message.includes("Shall I also update the docs to match?")
		? "Kind: continue\nSure: yes\nReply: Yes, go ahead\nReply: No, stop here"
		: message.includes("Which do you prefer?")
			? "Kind: options\nSure: no\nReply: Purge everything tonight\nReply: Let them expire\nReply: Purge only the tenants that collided"
			: "Kind: finished\nSure: no";
	return { kind: "sort", text, message };
}

function decide(body: Json): Step {
	const tools = Array.isArray(body.tools) ? body.tools.length : 0;
	const prompt = lastPrompt(body);
	if (!tools) {
		if (systemOf(body).includes(SORTING)) return sort(prompt);
		return { kind: "side", text: "Replies lab" };
	}
	if (prompt.includes("RPL-ASK")) return { kind: "turn-ask", text: ASK_TEXT, user: prompt };
	if (prompt.includes("RPL-OPTIONS")) return { kind: "turn-options", text: OPTIONS_TEXT, user: prompt };
	if (prompt.includes("RPL-DONE")) return { kind: "turn-done", text: DONE_TEXT, user: prompt };
	return { kind: "turn-other", text: `Done: ${JSON.stringify(prompt.slice(0, 80))} is handled, docs/upstreams.md describes the retries now.`, user: prompt };
}

function stream(n: number, step: Step, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			await Bun.sleep(80);
			send("message_start", {
				message: {
					id: `msg_replies_${nonce}`,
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
			send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			for (const part of step.text.match(/[\s\S]{1,40}/g) ?? []) {
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
				await Bun.sleep(20);
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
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
				record({ n, kind: step.kind, ...(step.user !== undefined ? { user: step.user } : {}), ...(step.message !== undefined ? { message: step.message, answer: step.text } : {}) });
				log(`#${n} → ${step.kind} model=${body.model} tools=${Array.isArray(body.tools) ? body.tools.length : 0}${step.user ? ` user=${JSON.stringify(step.user.slice(0, 80))}` : ""} text=${JSON.stringify(step.text.slice(0, 100))}`);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, inputTokens);
				return Response.json({
					id: `msg_replies_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Replies Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
