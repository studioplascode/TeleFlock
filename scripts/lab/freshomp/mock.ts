#!/usr/bin/env bun
/**
 * Fresh-omp lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the
 * lab's models.yml; POST /v1/messages, SSE when `stream: true`). Keyless, never calls anything.
 *
 * Who asks is told from the tools a request offers:
 *   main     (`task` offered): the agent under test. Its newest prompt `FRESH-LAB review …` gets a
 *            `task` call that spawns omp's `reviewer` (arguments built from the tool's own schema),
 *            once per turn: whatever comes back (the tool's result, an async result) gets a closing
 *            text; any other prompt gets a short text naming the model and the prompt.
 *   sub      (tools, no `task`): a subagent. It submits at once (`yield` when offered, with data
 *            built from its schema, else a text), so the reviewer's run shows the model omp resolved.
 *   side     (no tools, or omp's `<title-request>`): titles and other side calls.
 * Every request is logged (`MOCK_LOG`, else `$HOME/fresh-mock.log`) as
 *   `#<n> model=<id> who=<main|sub|side> tools=<n> users=<n> lab=<user messages naming FRESH-LAB>
 *   asked="<the turn's FRESH-LAB text>" sys="…" reply=<text|task|yield>`.
 * 127.0.0.1:18791 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18791;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "fresh-mock.log");
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	try {
		appendFileSync(LOG, out);
	} catch {}
	process.stdout.write(out);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(p => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

/** The user's own prompt in a message: its text without omp's `<system-reminder>` blocks, when that
 *  starts with `FRESH-LAB` (async results and side requests are wrapped in tags of their own). */
function promptIn(content: unknown): string {
	const text = textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
	return text.startsWith("FRESH-LAB") ? text : "";
}

const users = (body: Json): string[] =>
	(Array.isArray(body.messages) ? body.messages : []).filter((m: Json) => m.role === "user").map((m: Json) => textOf(m.content)).filter((t: string) => t.trim().length > 0);

function systemText(body: Json): string {
	return typeof body.system === "string" ? body.system : Array.isArray(body.system) ? body.system.map((p: Json) => p?.text ?? "").join(" ") : "";
}

/** A minimal value satisfying a JSON schema (enough for omp's tool argument validation). */
function sample(schema: Json | undefined, hint: string): unknown {
	if (!schema || typeof schema !== "object") return hint;
	if (Array.isArray(schema.anyOf) && schema.anyOf.length) return sample(schema.anyOf[0], hint);
	if (Array.isArray(schema.oneOf) && schema.oneOf.length) return sample(schema.oneOf[0], hint);
	if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
	if (schema.const !== undefined) return schema.const;
	const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
	switch (type) {
		case "object": {
			const out: Json = {};
			const props: Json = schema.properties ?? {};
			for (const key of schema.required ?? Object.keys(props)) out[key] = sample(props[key], hint);
			return out;
		}
		case "array":
			return [];
		case "integer":
		case "number":
			return schema.minimum ?? 1;
		case "boolean":
			return false;
		case "string":
			return hint;
		default:
			return hint;
	}
}

/** `task` arguments spawning one `reviewer`, in whichever shape this omp's schema asks for. */
function taskArgs(schema: Json, tag: string): Json {
	const one = { agent: "reviewer", task: `Review README.md for the lab (${tag}); report briefly.`, solutionSpace: "one file, read only" };
	const props: Json = schema?.properties ?? {};
	if (props.tasks) return { context: `Fresh-omp lab ${tag}.`, tasks: [{ name: "LabReview", ...one }] };
	return { context: `Fresh-omp lab ${tag}.`, ...one };
}

type Block = { kind: "text"; text: string } | { kind: "tool"; name: string; input: Json };

function reply(n: number, model: string, block: Block, streaming: boolean, inputTokens: number): Response {
	const id = `msg_fresh_${Date.now().toString(36)}${n}`;
	const stop = block.kind === "tool" ? "tool_use" : "end_turn";
	if (!streaming) {
		const content = block.kind === "tool" ? [{ type: "tool_use", id: `toolu_${n}`, name: block.name, input: block.input }] : [{ type: "text", text: block.text }];
		return Response.json({ id, type: "message", role: "assistant", model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 5 } });
	}
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			await Bun.sleep(80);
			send("message_start", {
				message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } },
			});
			if (block.kind === "tool") {
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: block.name, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
				send("content_block_stop", { index: 0 });
			} else {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				for (const part of block.text.match(/.{1,24}/gs) ?? []) {
					await Bun.sleep(20);
					send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
				}
				send("content_block_stop", { index: 0 });
			}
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
				return Response.json({ type: "error", error: { type: "invalid_request_error", message: "bad json" } }, { status: 400 });
			}
			const model = String(body.model ?? "?");
			const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
			const tool = (name: string) => tools.find(t => t?.name === name);
			const us = users(body);
			const last = us.at(-1) ?? "";
			const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
			// The user's own prompts (omp wraps reminders, async results and side requests in tags).
			const prompts = msgs.map((m, i) => ({ i, text: m.role === "user" ? promptIn(m.content) : "" })).filter(x => x.text);
			const prompt = prompts.at(-1);
			const asked = prompt?.text.replace(/\s+/g, " ") ?? "";
			const lab = prompts.length;
			// Its `task` call was made already in this turn: the turn closes.
			const delegated = !!prompt && msgs.slice(prompt.i + 1).some(m => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p: Json) => p?.type === "tool_use" && p.name === "task"));
			const side = tools.length === 0 || last.startsWith("<title-request>") || last.startsWith("<composer-prediction>");
			// The agent under test can delegate; a subagent (the reviewer) cannot.
			const who = side ? "side" : tool("task") ? "main" : "sub";
			let block: Block;
			if (who === "side") block = { kind: "text", text: "Fresh lab" };
			else if (who === "sub")
				block = tool("yield") ? { kind: "tool", name: "yield", input: { data: sample(tool("yield")?.input_schema?.properties?.data, `reviewed by ${model}`) } } : { kind: "text", text: `Reviewed by ${model}: fine.` };
			else if (asked.startsWith("FRESH-LAB review") && !delegated) block = { kind: "tool", name: "task", input: taskArgs(tool("task")?.input_schema ?? {}, asked.slice("FRESH-LAB ".length, 40)) };
			else if (asked.startsWith("FRESH-LAB review")) block = { kind: "text", text: `${model} got the review back.` };
			else block = { kind: "text", text: `${model} answered: ${asked.slice(0, 80)}` };
			log(
				`#${n} model=${model} who=${who} tools=${tools.length} users=${us.length} lab=${lab} asked=${JSON.stringify(asked.slice(0, 80))} sys=${JSON.stringify(
					systemText(body).replace(/\s+/g, " ").slice(0, 60),
				)} reply=${block.kind === "tool" ? block.name : "text"}`,
			);
			return reply(n, model, block, body.stream === true, Math.ceil(raw.length / 4));
		}
		if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [], has_more: false });
		if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
		log(`404 ${req.method} ${url.pathname}`);
		return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
	},
});
log(`start pid=${process.pid} port=${server.port}`);
