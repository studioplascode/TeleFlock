#!/usr/bin/env bun
/**
 * Undo lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the lab's
 * models.yml; POST /v1/messages, SSE). Keyless, never calls anything.
 *
 * Every prompt of the lab starts with a marker, `UNDO-LAB <script>: …`. The newest marker in a
 * request names the script ({@link SCRIPTS}) the reply follows, and the replies the conversation
 * already holds after that prompt say which of its steps comes next. So a conversation a message was
 * taken out of goes on with the script of the prompt before it, at the step it was at. A script the
 * mock does not know answers "Answered <script>.". Side calls (no tools, omp's `<title-request>` and
 * `<composer-prediction>`) get a short text.
 *
 * `MOCK_REQUESTS`: a directory every turn request's body goes to, `<n>.json`: what the model would
 * have read. Log (`MOCK_LOG`): `#<n> script=<script> step=<k> …`, `#<n> closed by client`.
 * 127.0.0.1:18801 (`MOCK_PORT`).
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT) || 18801;
const HOME = process.env.HOME || "/tmp";
const LOG = process.env.MOCK_LOG || join(HOME, "undo-mock.log");
const REQUESTS = process.env.MOCK_REQUESTS || join(HOME, "undo-requests");
mkdirSync(REQUESTS, { recursive: true });

type Json = Record<string, any>;
type Step = { say: string; slowly?: true } | { tool: string; input: Json };

const bash = (command: string): Step => ({ tool: "bash", input: { command } });
const FORM = '<form><fieldset><legend>Which color?</legend><label><input type="radio" name="color" value="red"> Red</label><label><input type="radio" name="color" value="blue"> Blue</label></fieldset></form>';
const LONG = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} of a long answer.`).join("\n");

const SCRIPTS: Record<string, Step[]> = {
	// Streams for longer than any check waits.
	slow: [{ say: LONG, slowly: true }],
	mess: [bash("echo mess > mess.txt"), { say: "Made a mess." }],
	// A turn of two commands, steered in between.
	job: [bash("sleep 4; echo part-one"), bash("sleep 4; echo part-two"), { say: "Job done." }],
	steer: [bash("sleep 6; echo steered"), { say: "Steered." }],
	// Waits for a background command, which wakes it when it ends.
	build: [bash("(sleep 14; echo build-finished) &"), { tool: "wait", input: {} }, { say: "The build is done." }],
	server: [bash("sleep 321 &"), { say: "Started the server." }],
	question: [{ tool: "ask", input: { html: FORM } }, { say: "Thanks." }],
};

const encoder = new TextEncoder();
let seq = 0;

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	appendFileSync(LOG, out);
	process.stdout.write(out);
}

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n") : "";

/** The script the conversation follows, and how many of its steps it holds. */
function position(messages: Json[]): { script: string; step: number } {
	let script = "none";
	let step = 0;
	for (const m of messages) {
		if (m.role === "assistant") step++;
		else {
			const marker = [...textOf(m.content).matchAll(/UNDO-LAB ([a-z0-9-]+)/g)].at(-1)?.[1];
			if (marker) [script, step] = [marker, 0];
		}
	}
	return { script, step };
}

function sse(n: number, model: string, step: Step, inputTokens: number): Response {
	let closed = false;
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => {
				if (!closed) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			};
			await Bun.sleep(60);
			send("message_start", { message: { id: `msg_undo_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } });
			if ("say" in step) {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				for (const part of step.say.match(/.{1,24}/gs) ?? []) {
					if (closed) return;
					await Bun.sleep(step.slowly ? 150 : 20);
					send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
				}
			} else {
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_undo_${n}`, name: step.tool, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input) } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: "say" in step ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			if (!closed) controller.close();
			closed = true;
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
		const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
		const tokens = Math.ceil(raw.length / 4);
		const last = textOf(messages.findLast(m => m.role === "user")?.content);
		if (!Array.isArray(body.tools) || body.tools.length === 0 || /<title-request>|<composer-prediction>/.test(last)) {
			if (body.stream === true) return sse(n, model, { say: "Undo lab" }, tokens);
			return Response.json({ id: `msg_undo_${n}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "Undo lab" }], stop_reason: "end_turn", usage: { input_tokens: tokens, output_tokens: 2 } });
		}
		const { script, step } = position(messages);
		writeFileSync(join(REQUESTS, `${n}.json`), JSON.stringify({ script, step, messages }));
		log(`#${n} script=${script} step=${step} msgs=${messages.length}`);
		return sse(n, model, SCRIPTS[script]?.[step] ?? { say: `Answered ${script}.` }, tokens);
	},
});
log(`start pid=${process.pid} port=${server.port}`);
