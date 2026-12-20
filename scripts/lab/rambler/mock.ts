#!/usr/bin/env bun
/**
 * Rambler lab mock model provider for omp (OpenAI chat-completions, the API omp's `openai-completions`
 * client speaks: POST /v1/chat/completions with `stream: true`, SSE `chat.completion.chunk`s, a finish
 * chunk, a usage chunk, `data: [DONE]`). Never calls anything.
 *
 * Answers like a (very simple) Rambler model: the text between <transcript> and </transcript> of the
 * newest user message with fillers dropped and sentences capitalised, prefixed with `[<model>]` so the
 * lab sees which role answered; the slips it knows ("Rambla", "tea of host") written as meant and
 * listed after it in a `<fixes>` block, as the Rambler system prompt asks. Each model sleeps
 * `MOCK_DELAY_<MODEL>` ms first (defaults: lab-tiny 150, lab-smol 400, lab-big 900, lab-thinker
 * 300), standing in for model time.
 *
 * lab-thinker is a reasoning model at a high effort: before that answer it streams its reasoning, one
 * `delta.reasoning_content` chunk (the field omp's openai-completions client reads as thinking) every
 * `MOCK_THINK_EVERY_MS` ms (default 1000) for `MOCK_THINK_MS` ms (default 45000), then sends nothing for
 * `MOCK_SILENT_MS` ms (default 0: a model that went quiet before its answer).
 *
 * Every request is logged with its model, `reasoning_effort` and every other parameter omp sent besides
 * the messages and tools (`params=`: the reasoning / thinking fields at the role's effort), its
 * system-prompt length and the model's own processing time; lab-thinker's streams also with their start,
 * progress every 5 chunks and end: answered, or the client gone mid-reasoning (omp killed or aborted).
 *
 * Port 127.0.0.1:18781 (`MOCK_PORT`; `models.yml` next to this file points there). Log: `MOCK_LOG`, else
 * `$HOME/rambler-mock.log`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT) || 18781;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "rambler-mock.log");
const DELAY: Record<string, number> = {
	"lab-tiny": Number(process.env.MOCK_DELAY_TINY) || 150,
	"lab-smol": Number(process.env.MOCK_DELAY_SMOL) || 400,
	"lab-big": Number(process.env.MOCK_DELAY_BIG) || 900,
	"lab-thinker": Number(process.env.MOCK_DELAY_THINKER) || 300,
};
/** Models that stream reasoning before they answer. */
const THINKERS: Record<string, true> = { "lab-thinker": true };
const THINK_MS = Number(process.env.MOCK_THINK_MS) || 45_000;
const THINK_EVERY_MS = Number(process.env.MOCK_THINK_EVERY_MS) || 1_000;
const SILENT_MS = Number(process.env.MOCK_SILENT_MS) || 0;
const THOUGHTS = [
	"Reading the transcript.",
	"Working out what the speaker asks the agent to do.",
	"Keeping every name, path and number as said.",
	"Dropping fillers and false starts.",
	"Checking the rewrite against the transcript.",
	"Weighing the wording once more.",
];
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

const log = (line: string) => appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map(p => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("");
	return "";
}

/** Speech-recognition slips the mock fixes (heard, in lower case → meant). */
const SLIPS: Record<string, string> = { rambla: "Rambler", "tea of host": "tf-hostd" };

function ramble(prompt: string): string {
	const said = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(prompt)?.[1];
	if (said === undefined) return "Lab task";
	let text = said
		.replace(/\b(?:u+m+|u+h+|you know|basically|like)\b,?\s*/gi, "")
		.replace(/\s+/g, " ")
		.trim()
		.split(/(?<=[.!?])\s+/)
		.map(s => s.charAt(0).toUpperCase() + s.slice(1))
		.join(" ");
	const fixes: string[] = [];
	for (const [heard, meant] of Object.entries(SLIPS)) {
		const slip = new RegExp(`\\b${heard.replace(/ /g, "\\s+")}\\b`, "gi");
		const as = said.match(slip)?.[0];
		if (!as) continue;
		text = text.replace(slip, meant);
		fixes.push(`${as} → ${meant}`);
	}
	return fixes.length ? `${text}\n<fixes>\n${fixes.join("\n")}\n</fixes>` : text;
}

/** One SSE `chat.completion.chunk` of response `n`: a delta (with a finish reason), or (`delta` null) the usage chunk. */
function chunker(model: string, n: number) {
	const id = `chatcmpl-rl-${n}`;
	const created = Math.floor(Date.now() / 1000);
	return (delta: object | null, finish: string | null = null, usage?: object) =>
		`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
}

function stream(text: string, model: string, n: number): Response {
	const chunk = chunker(model, n);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (s: string) => controller.enqueue(encoder.encode(s));
			send(chunk({ role: "assistant", content: "" }));
			send(chunk({ content: text }));
			send(chunk({}, "stop"));
			send(chunk(null, null, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }));
			send("data: [DONE]\n\n");
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

/**
 * A reasoning model's stream: a `reasoning_content` chunk every `THINK_EVERY_MS` for `THINK_MS`, `SILENT_MS` of
 * nothing, then the answer. Pulled one chunk at a time, so a client that goes away (omp killed or aborted) ends it,
 * logged with how far it got.
 */
function thinkingStream(text: string, model: string, n: number, signal: AbortSignal): Response {
	const chunk = chunker(model, n);
	const started = performance.now();
	const secs = () => ((performance.now() - started) / 1000).toFixed(1);
	let chunks = 0;
	let over = false;
	const gone = (how: string) => {
		if (over) return;
		over = true;
		log(`#${n} ${how} after ${secs()} s while reasoning (${chunks} reasoning chunks sent)`);
	};
	signal.addEventListener("abort", () => gone("client gone"));
	async function* frames(): AsyncGenerator<string> {
		log(`#${n} stream start: ${model} reasons for ${THINK_MS} ms, a chunk every ${THINK_EVERY_MS} ms`);
		yield chunk({ role: "assistant", content: "" });
		const until = started + THINK_MS;
		for (let due = started; due < until; due += THINK_EVERY_MS) {
			await Bun.sleep(Math.max(0, due - performance.now()));
			if (over) return;
			chunks++;
			yield chunk({ reasoning_content: `${THOUGHTS[(chunks - 1) % THOUGHTS.length]} (step ${chunks})\n` });
			if (chunks === 1 || chunks % 5 === 0) log(`#${n} reasoning ${secs()} s (${chunks} chunks)`);
		}
		await Bun.sleep(Math.max(0, until - performance.now()));
		if (over) return;
		if (SILENT_MS > 0) {
			log(`#${n} silent from ${secs()} s for ${SILENT_MS} ms before the answer`);
			await Bun.sleep(SILENT_MS);
			if (over) return;
		}
		yield chunk({ content: text });
		yield chunk({}, "stop");
		yield chunk(null, null, { prompt_tokens: 10, completion_tokens: 5 + chunks * 12, total_tokens: 15 + chunks * 12, completion_tokens_details: { reasoning_tokens: chunks * 12 } });
		yield "data: [DONE]\n\n";
		over = true;
		log(`#${n} stream end: answered after ${secs()} s (${chunks} reasoning chunks)`);
	}
	const it = frames();
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const next = await it.next();
				if (next.done) controller.close();
				else controller.enqueue(encoder.encode(next.value));
			},
			cancel() {
				gone("stream cancelled");
				void it.return(undefined);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

/** What omp sent besides the conversation (model, stream, reasoning / thinking fields, limits), for the log. */
function paramsOf(body: Json): string {
	const { messages: _m, tools: _t, ...rest } = body;
	const s = JSON.stringify(rest);
	return s.length > 600 ? `${s.slice(0, 600)}…` : s;
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	idleTimeout: 255,
	async fetch(req) {
		const path = new URL(req.url).pathname.replace(/\/+$/, "");
		if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
			const started = performance.now();
			const n = ++seq;
			const body = (await req.json()) as Json;
			const model: string = body.model ?? "lab-tiny";
			const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
			const user = [...messages].reverse().find(m => m.role === "user");
			const system = messages.filter(m => m.role === "system" || m.role === "developer").map(m => textOf(m.content)).join("\n");
			const asked = textOf(user?.content);
			log(`#${n} request model=${model} stream=${body.stream === true} reasoning_effort=${body.reasoning_effort ?? "-"} params=${paramsOf(body)} user=${asked.length}ch ${JSON.stringify(asked.slice(0, 48))}`);
			await Bun.sleep(DELAY[model] ?? 150);
			const text = `[${model}] ${ramble(asked)}`;
			log(`#${n} model=${model} tools=${Array.isArray(body.tools) ? body.tools.length : 0} system=${system.length}ch ramble-prompt=${system.includes("spoken ramble")} took=${Math.round(performance.now() - started)}ms`);
			const thinks = THINKERS[model] === true;
			if (body.stream === true) return thinks ? thinkingStream(text, model, n, req.signal) : stream(text, model, n);
			if (thinks) await Bun.sleep(THINK_MS);
			return Response.json({ id: `chatcmpl-rl-${n}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
		}
		if (req.method === "GET" && (path === "/v1/models" || path === "/models")) return Response.json({ object: "list", data: Object.keys(DELAY).map(id => ({ id, object: "model", created: 0, owned_by: "tf-lab-rambler" })) });
		if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
		return Response.json({ error: { message: `no route ${req.method} ${path}` } }, { status: 404 });
	},
});
log(`start pid=${process.pid} port=${server.port} think=${THINK_MS}ms every=${THINK_EVERY_MS}ms silent=${SILENT_MS}ms`);
console.log(`rambler mock on http://127.0.0.1:${server.port} (pid ${process.pid})`);
