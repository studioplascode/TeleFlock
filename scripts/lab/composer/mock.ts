#!/usr/bin/env bun
/**
 * Composer lab mock model provider (bridge 2.8.0 on omp ≥ 19.2: the TUI operations through omp's
 * composer): the Anthropic Messages API (`api: anthropic-messages` in models.yml; POST /v1/messages,
 * SSE when `stream: true`). Keyless, never calls anything.
 *
 * Stateless, keyed on the newest user prompt holding a `BCX-` marker:
 *   BCX-SLOW   one `bash` call sleeping 12 s (the agent streams while ops queue behind it)
 *   BCX-PTY    one `bash` call with `pty: true` (omp's interactive console, a wait for the user)
 *   BCX-HELLO / BCX-GOAL   a short text
 * A /btw side question (`<btw>` in the last user message) streams `BCX-BTW answer <n>` in small
 * parts; one that says `BCX-NOTE` also drafts a message for the agent (`<inject>`, with the marker
 * BCX-HELLO), which comes first when it was asked while the agent works, as omp's prompt wants it. A
 * request without tools (titles, the handoff summary) gets a short text.
 *
 * 127.0.0.1:18853 (`MOCK_PORT`). Log: `MOCK_LOG`, else `$HOME/composer-mock.log`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT) || 18853;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "composer-mock.log");
const MARKER = /\bBCX-(SLOW|PTY|HELLO|GOAL)\b/;
export const PTY_COMMAND = `printf 'Composer lab console\\n'; read -r -p 'Type a word and press Enter: ' w; echo "got: $w"`;
const encoder = new TextEncoder();
let seq = 0;
let btwCount = 0;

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

interface Step {
	kind: string;
	call?: { tool: string; input: Json; intent: boolean };
	text?: string;
	/** ms between text parts (a /btw answer streams slowly). */
	pace?: number;
}

function decide(body: Json): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
	const lastUser = [...messages].reverse().find(m => m?.role === "user" && textOf(m.content));
	const side = lastUser ? textOf(lastUser.content) : "";
	if (side.includes("<btw>")) {
		const answer = `BCX-BTW answer ${++btwCount}: the composer lab answers.`;
		const question = side.slice(side.lastIndexOf("Question:"));
		const draft = question.includes("BCX-NOTE") ? `<inject>BCX-HELLO side note ${btwCount}: keep the lane order.</inject>` : "";
		return { kind: "btw", text: (side.includes("while you work") ? [draft, answer] : [answer, draft]).filter(Boolean).join("\n\n"), pace: 100 };
	}
	if (!tools.length) return { kind: "side", text: "BCX-LAB side text." };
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
	if (at < 0) return { kind: "side", text: "BCX-LAB: no marker." };
	const after = messages.slice(at + 1);
	if (after.some(m => m.role === "user" && Array.isArray(m.content) && m.content.some((b: Json) => b?.type === "tool_result"))) return { kind: `${kind}-done`, text: `BCX-LAB ${kind} done` };
	if (after.some(m => m.role === "assistant")) return { kind: "side", text: "BCX-LAB: waiting." };
	if (kind === "hello" || kind === "goal") return { kind, text: `BCX-LAB ${kind}: hello from the composer lab.` };
	const bash = tools.find(t => typeof t?.name === "string" && t.name.toLowerCase() === "bash");
	if (!bash) return { kind: "side", text: "BCX-LAB: no bash tool offered." };
	const input = kind === "pty" ? { command: PTY_COMMAND, pty: true } : { command: "sleep 12; echo slow-done", timeout: 60 };
	return { kind, call: { tool: bash.name, input, intent: !!bash.input_schema?.properties?.i } };
}

function stream(n: number, step: Step, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: { id: `msg_bcx_${nonce}`, type: "message", role: "assistant", model: "lab-1", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
			});
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,8}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
					await Bun.sleep(step.pace ?? 15);
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				const input = step.call.intent ? { i: "Running the lab command", ...step.call.input } : step.call.input;
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_bcx_${step.kind}_${nonce}`, name: step.call.tool, input: {} } });
				send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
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
		hostname: "127.0.0.1",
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
				const body = JSON.parse(raw) as Json;
				const step = decide(body);
				log(`#${n} → ${step.kind}${step.call ? ` call=${step.call.tool} ${JSON.stringify(step.call.input)}` : ""}${step.text ? ` text=${JSON.stringify(step.text)}` : ""}`);
				if (body.stream === true) return stream(n, step, Math.ceil(raw.length / 4));
				return Response.json({ id: `msg_bcx_${n}`, type: "message", role: "assistant", model: "lab-1", content: [{ type: "text", text: step.text ?? "BCX-LAB" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 3 } });
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Composer Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
