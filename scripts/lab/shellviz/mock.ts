#!/usr/bin/env bun
/**
 * Shell visualization lab mock model provider (bridge 2.8.0 `caps.shellViz`): the Anthropic
 * Messages API (`api: anthropic-messages` in the lab's models.yml; POST /v1/messages, SSE when
 * `stream: true`). Keyless, never calls anything.
 *
 * Stateless, keyed on the newest user prompt holding an `SVZ-` marker and on what follows it in the
 * history the request carries:
 *   SVZ-RUN   one `bash` call running {@link RUN}: from /tmp (`cd /tmp && …`, which omp ≥ 19.3
 *             hoists out of the command into `details.cwd`), a value bound (`a`), a failing command
 *             substitution (`d`), three seconds of `sleep` (a statement running while frames go
 *             out), then output; `timeout: 60`
 *   SVZ-BIG   one `bash` call with a long loop and a lot of output, for the presentation's cost on
 *             a trace near omp's retention limits
 *   SVZ-SUB   one `task` call starting the subagent `SvzSub`, whose assignment ({@link SUB_TASK})
 *             holds `SVZ-RUN`: the subagent runs {@link RUN} and hands over through omp's `yield`
 *             (when offered one, else with its last text)
 *   SVZ-SSH   one `bash` call running {@link SSH}, shaped like a call a user reported: statements,
 *             a loop, then `ssh host '<script>'`, whose body omp ≥ 19.4 draws as a nested script;
 *             the ssh fails (the lab's network namespace has nothing listening), the rows matter
 * Once the call's result is in the history the turn ends with `SVZ-LAB <kind> done`. Every other
 * request (session title, side calls) gets a short text.
 *
 * 127.0.0.1:18823 (`MOCK_PORT`). Log: `MOCK_LOG`, else `$HOME/shellviz-mock.log`.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18823;
const LOG = process.env.MOCK_LOG || join(process.env.HOME || "/tmp", "shellviz-mock.log");
const MARKER = /\bSVZ-(RUN|BIG|FORM|SUB|SSH)\b/;
/** SVZ-SUB: the subagent's assignment (its `SVZ-RUN` has it run {@link RUN}). */
export const SUB_TASK = "SVZ-RUN: run the lab script once with bash, then finish.";
/** SVZ-FORM: one `ask` call with an HTML form of two questions (the bridge offers it field by field). */
export const FORM = `<form><p>Which colour?</p><label><input type="radio" name="colour" value="red"> Red</label><label><input type="radio" name="colour" value="blue"> Blue</label><p>Which size?</p><label><input type="radio" name="size" value="s"> Small</label><label><input type="radio" name="size" value="l"> Large</label></form>`;
export const RUN = `cd /tmp && set +e; a=$(echo 1); d=$(false); sleep 3; echo "$a"`;
export const BIG = `for i in $(seq 1 4000); do x=$((i * 2)); echo "line $i $x"; done; seq 1 150000 | tail -n 3`;
export const SSH = `sleep 1; cd /tmp; umask 077; w=$(mktemp -d /dev/shm/x.XXXX); trap 'rm -rf "$w"' EXIT; for c in a b c; do printf '%s\\n' "$c"; done; ssh -o BatchMode=yes -o ConnectTimeout=2 root@127.0.0.9 'hostname
docker --version
for c in ci-1 ci-2; do printf "%s\\n" "$c"; done'`;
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

interface Step {
	kind: string;
	call?: { tool: string; input: Json; intent: boolean };
	text?: string;
}

function decide(body: Json): Step {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
	const named = (name: string): Json | undefined => tools.find(t => typeof t?.name === "string" && t.name.toLowerCase() === name);
	const bash = named("bash");
	if (!tools.length) return { kind: "side", text: "Shell visualization lab" };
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
	if (at < 0) return { kind: "side", text: "SVZ-LAB: no marker in the prompt." };
	const after = messages.slice(at + 1);
	const answered = after.some(m => m.role === "user" && Array.isArray(m.content) && m.content.some((b: Json) => b?.type === "tool_result"));
	if (answered) {
		// A subagent (offered omp's `yield`; the main agent is not) hands its result over through it.
		const done = `SVZ-LAB ${kind} done`;
		const handover = named("yield");
		const yielded = after.some(m => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: Json) => b?.type === "tool_use" && b.name === handover?.name));
		if (handover && !yielded) return { kind: `${kind}-yield`, call: { tool: handover.name, input: { data: done }, intent: !!handover.input_schema?.properties?.i } };
		return { kind: `${kind}-done`, text: done };
	}
	if (after.some(m => m.role === "assistant")) return { kind: "side", text: "SVZ-LAB: waiting for the tool result." };
	if (kind === "sub") {
		const task = named("task");
		if (!task) return { kind: "side", text: "SVZ-LAB: no task tool offered." };
		const one = { name: "SvzSub", agent: "task", task: SUB_TASK, solutionSpace: "scripted lab run; the mock decides every step" };
		const input = task.input_schema?.properties?.tasks ? { context: "# Goal\nThe shell visualization lab's subagent.", tasks: [one] } : one;
		return { kind, call: { tool: task.name, input, intent: !!task.input_schema?.properties?.i } };
	}
	if (kind === "form") {
		const ask = named("ask");
		if (!ask) return { kind: "side", text: "SVZ-LAB: no ask tool offered." };
		return { kind, call: { tool: ask.name, input: { html: FORM }, intent: !!ask.input_schema?.properties?.i } };
	}
	if (!bash) return { kind: "side", text: "SVZ-LAB: no bash tool offered." };
	const command = kind === "big" ? BIG : kind === "ssh" ? SSH : RUN;
	return { kind, call: { tool: bash.name, input: { command, timeout: 60 }, intent: !!bash.input_schema?.properties?.i } };
}

function stream(n: number, step: Step, inputTokens: number): Response {
	const nonce = `${Date.now().toString(36)}${n}`;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: {
					id: `msg_svz_${nonce}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
				},
			});
			let index = 0;
			if (step.text) {
				const i = index++;
				send("content_block_start", { index: i, content_block: { type: "text", text: "" } });
				for (const part of step.text.match(/[\s\S]{1,40}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "text_delta", text: part } });
					await Bun.sleep(20);
				}
				send("content_block_stop", { index: i });
			}
			if (step.call) {
				const i = index++;
				const input = step.call.intent ? { i: "Running the lab script", ...step.call.input } : step.call.input;
				send("content_block_start", { index: i, content_block: { type: "tool_use", id: `toolu_svz_${step.kind}_${nonce}`, name: step.call.tool, input: {} } });
				const json = JSON.stringify(input);
				for (const part of json.match(/[\s\S]{1,48}/g) ?? []) {
					send("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: part } });
					await Bun.sleep(20);
				}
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
				log(`#${n} → ${step.kind}${step.call ? ` call=${step.call.tool} ${JSON.stringify(step.call.input)}` : ""}${step.text ? ` text=${JSON.stringify(step.text)}` : ""}`);
				const inputTokens = Math.ceil(raw.length / 4);
				if (body.stream === true) return stream(n, step, inputTokens);
				return Response.json({
					id: `msg_svz_${n}`,
					type: "message",
					role: "assistant",
					model: "lab-1",
					content: [{ type: "text", text: step.text ?? "Shell visualization lab" }],
					stop_reason: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 3 },
				});
			}
			if (req.method === "GET" && path.endsWith("/models")) return Response.json({ data: [{ type: "model", id: "lab-1", display_name: "Shell Viz Lab Mock", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "lab-1", last_id: "lab-1" });
			if (req.method === "GET" && (path === "" || path === "/health")) return new Response("ok\n");
			log(`404 ${req.method} ${url.pathname}`);
			return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${url.pathname}` } }, { status: 404 });
		},
	});
	log(`start pid=${process.pid} port=${server.port}`);
}
