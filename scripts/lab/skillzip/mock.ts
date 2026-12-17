#!/usr/bin/env bun
/**
 * Skill-archive lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in
 * the lab's models.yml; POST /v1/messages, SSE when `stream: true`). Keyless, never calls anything.
 *
 * What it proves for the lab: which skills a running omp session has after `/reload keep` (`/reload-plugins` before omp 19.7.1).
 *   - Every request of the agent (it offers tools) logs the `<skills>` listing of its system prompt
 *     (omp's `- name: description` lines).
 *   - A prompt `SKILLZIP read <url>` gets a `read` tool call of `<url>` (a `skill://` URL), then,
 *     with the tool's result in, the text `read: <first line of the result>`.
 *   - Any other prompt gets `ok: <the prompt>`.
 * Log (`MOCK_LOG`, else `$HOME/skillzip-mock.log`), one JSON object per line:
 *   `{n, who, prompt, skills: [{name, description}], toolResult?, reply}`.
 * 127.0.0.1:18793 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18793;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "skillzip-mock.log");
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("") : "";

const systemText = (body: Json): string => (typeof body.system === "string" ? body.system : Array.isArray(body.system) ? body.system.map((p: Json) => p?.text ?? "").join("\n") : "");

/** omp's `<skills>` listing: `- name: description` per skill. */
function skillsOf(system: string): { name: string; description: string }[] {
	const block = /<skills>\n([\s\S]*?)<\/skills>/.exec(system)?.[1] ?? "";
	return block
		.split("\n")
		.map(l => /^- ([^:]+): (.*)$/.exec(l))
		.filter((m): m is RegExpExecArray => !!m)
		.map(m => ({ name: m[1]!, description: m[2]! }));
}

/** The user's own prompt in a message, without omp's `<system-reminder>` blocks. */
const promptIn = (content: unknown): string => textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();

/** The text of the newest tool result in the request. */
function lastToolResult(body: Json): string | undefined {
	for (const m of [...(body.messages ?? [])].reverse()) {
		if (m.role !== "user") continue;
		if (!Array.isArray(m.content)) {
			if (promptIn(m.content)) return undefined;
			continue;
		}
		const r = m.content.find((p: Json) => p?.type === "tool_result");
		if (r) return typeof r.content === "string" ? r.content : textOf(r.content);
		if (m.content.some((p: Json) => p?.type === "text" && promptIn([p]))) return undefined;
	}
	return undefined;
}

/** `read`'s arguments for `url`, in whichever shape this omp's schema asks for. */
function readArgs(schema: Json | undefined, url: string): Json {
	const props: Json = schema?.properties ?? {};
	const key = ["path", "file_path", "url", "target"].find(k => props[k]) ?? (schema?.required ?? [])[0] ?? "path";
	return { [key]: url };
}

type Block = { kind: "text"; text: string } | { kind: "tool"; name: string; input: Json };

function reply(n: number, model: string, block: Block, streaming: boolean): Response {
	const id = `msg_skillzip_${Date.now().toString(36)}${n}`;
	const stop = block.kind === "tool" ? "tool_use" : "end_turn";
	const usage = { input_tokens: 100, output_tokens: 5 };
	if (!streaming) {
		const content = block.kind === "tool" ? [{ type: "tool_use", id: `toolu_${n}`, name: block.name, input: block.input }] : [{ type: "text", text: block.text }];
		return Response.json({ id, type: "message", role: "assistant", model, content, stop_reason: stop, stop_sequence: null, usage });
	}
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			await Bun.sleep(50);
			send("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
			if (block.kind === "tool") {
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: block.name, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
			} else {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
			send("message_stop", {});
			controller.close();
		},
	});
	return new Response(out, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

const server = Bun.serve({
	hostname: HOST,
	port: PORT,
	idleTimeout: 255,
	async fetch(req) {
		const path = new URL(req.url).pathname.replace(/\/+$/, "");
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 100 });
		if (req.method === "POST" && path.endsWith("/messages")) {
			const n = ++seq;
			const body = (await req.json().catch(() => ({}))) as Json;
			const model = String(body.model ?? "?");
			const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
			const users = (body.messages ?? []).filter((m: Json) => m.role === "user").map((m: Json) => promptIn(m.content)).filter(Boolean);
			const prompt: string = users.at(-1) ?? "";
			const who = tools.length === 0 || prompt.startsWith("<title-request>") || prompt.startsWith("<composer-prediction>") ? "side" : "main";
			const result = lastToolResult(body);
			let block: Block;
			const url = /^SKILLZIP read (\S+)/.exec(prompt)?.[1];
			if (who === "side") block = { kind: "text", text: "Skill lab" };
			// omp heads a skill:// read with `[Skill file: <path>]`; the reply quotes the file's first line.
			else if (result !== undefined) block = { kind: "text", text: `read: ${result.split("\n").find(l => l.trim() && !l.startsWith("["))?.slice(0, 120) ?? ""}` };
			else if (url) block = { kind: "tool", name: "read", input: readArgs(tools.find(t => t?.name === "read")?.input_schema, url) };
			else block = { kind: "text", text: `ok: ${prompt.slice(0, 80)}` };
			const line = { n, model, who, prompt: prompt.slice(0, 200), skills: who === "main" ? skillsOf(systemText(body)) : [], toolResult: result?.slice(0, 400), reply: block.kind === "tool" ? `tool:${block.name}` : block.text };
			appendFileSync(LOG, `${JSON.stringify(line)}\n`);
			return reply(n, model, block, body.stream === true);
		}
		if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [], has_more: false });
		return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${path}` } }, { status: 404 });
	},
});
console.log(`skillzip mock on ${HOST}:${server.port}, log ${LOG}`);
