#!/usr/bin/env bun
/**
 * Threads lab mock model provider: the Anthropic Messages API (`api: anthropic-messages` in the F5 lab's models.yml;
 * POST /v1/messages, SSE). Keyless, never calls anything.
 *
 * A conversation's part is in its first prompt with a `THR-` marker, its place in it is what the conversation has:
 *   THR-MAIN <round> <n>   one `task` call for `<n>` leads, then a line of text per wake-up
 *   THR-LEAD <round> <n>   a pause in which every lead starts, `teleflock_agents`, one child of its own, a pause in
 *                          which the child works, then a request that is refused (usage limit, back in 20 s) until
 *                          the lead was resumed; then `THR lead <n> done`
 *   THR-KID <round> <n>    a pause, then `THR kid <n> done`; the last two leads' children are refused once, too
 * In round `crash` nothing is refused and each lead asks which thread it is on (`lab_thread`, probe.ts): the first on a
 * worker asks for the user's browser, the second ends the worker meanwhile.
 *
 * What the model saw goes to MOCK_SEEN (JSON lines): `{who, tool, error, text}` per result of `teleflock_agents`,
 * `use_user_browser` and `lab_thread`, `{who, result}` per subagent result delivered to it. Log: MOCK_LOG.
 * 127.0.0.1:18791 (`MOCK_PORT`).
 */
import { appendFileSync } from "node:fs";

type Json = Record<string, any>;

const PORT = Number(process.env.MOCK_PORT) || 18791;
const LOG = process.env.MOCK_LOG!;
const SEEN = process.env.MOCK_SEEN!;
const RECORDED = ["teleflock_agents", "use_user_browser", "lab_thread"];
const encoder = new TextEncoder();
let seq = 0;
/** Who was refused already. */
const refused = new Set<string>();
const recorded = new Set<string>();

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	appendFileSync(LOG, out);
	process.stdout.write(out);
}
/** Once per `key`: a result stays in the conversation. */
function record(key: string, entry: Json) {
	if (recorded.has(key)) return;
	recorded.add(key);
	appendFileSync(SEEN, `${JSON.stringify(entry)}\n`);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(p => (typeof p?.text === "string" ? p.text : p?.type === "tool_result" ? textOf(p.content) : "")).join("\n") : "";
}

type Step = { call: { tool: string; input: Json } } | { text: string } | "refuse";

const pause = (seconds: number): Step => ({ call: { tool: "bash", input: { command: `sleep ${seconds}` } } });

/** What a lead of round `crash` goes on with, by what `lab_thread` said. */
function onThread(said: Json | undefined): Step[] {
	const place = /worker \d+: (\d+)/.exec(textOf(said?.content))?.[1];
	if (place === "1") return [{ call: { tool: "use_user_browser", input: { reason: "Threads lab: a question whose thread goes" } } }];
	return place === "2" ? [pause(5), { call: { tool: "lab_thread", input: { end: true } } }] : [pause(15)];
}

function decide(body: Json): { who: string; step: Step } {
	const messages: Json[] = Array.isArray(body.messages) ? body.messages : [];
	const marked = (role: string) => (m: Json) => m.role === "user" && new RegExp(`\\bTHR-${role} \\w+ \\d+`).test(textOf(m.content));
	// The main agent gets a prompt per round, the others one.
	const main = messages.findLastIndex(marked("MAIN"));
	const at = main < 0 ? messages.findIndex(marked("(LEAD|KID)")) : main;
	if (at < 0) return { who: "side", step: { text: "Threads lab" } };
	const [, role, round, n] = /\bTHR-(MAIN|LEAD|KID) (\w+) (\d+)/.exec(textOf(messages[at]!.content))!;
	const who = `${role!.toLowerCase()} ${round} ${n}`;
	const after = messages.slice(at + 1);
	const blocks = after.flatMap(m => (Array.isArray(m.content) ? (m.content as Json[]) : []));
	const calls = blocks.filter(b => b.type === "tool_use");
	for (const b of blocks) {
		const tool = b.type === "tool_result" ? calls.find(c => c.id === b.tool_use_id)?.name : undefined;
		if (RECORDED.includes(tool)) record(`${b.tool_use_id}`, { who, tool, error: b.is_error === true, text: textOf(b.content).slice(0, 400) });
	}
	for (const m of after) {
		if (m.role !== "user") continue;
		for (const [result] of textOf(m.content).matchAll(/<task-result[\s\S]*?<\/task-result>/g)) record(`${who} ${result}`, { who, result: result.slice(0, 600) });
	}

	const crash = round === "crash";
	const refuseOnce = (then: Step): Step => (refused.has(who) || crash ? then : "refuse");
	if (role === "MAIN") {
		if (calls.length) return { who, step: { text: `THR main: noted ${after.filter(m => m.role === "assistant").length}` } };
		const tasks = Array.from({ length: Number(n) }, (_, i) => ({ name: `Lead${i + 1}`, solutionSpace: "lab", task: `THR-LEAD ${round} ${i + 1}: look after part ${i + 1}` }));
		return { who, step: { call: { tool: "task", input: { context: "Threads lab", tasks } } } };
	}
	if (role === "KID") return { who, step: calls.length ? (Number(n) >= 10 ? refuseOnce({ text: `THR kid ${n} done` }) : { text: `THR kid ${n} done` }) : pause(6) };
	const steps: Step[] = crash
		? [pause(6), { call: { tool: "lab_thread", input: {} } }, ...onThread(blocks.find(b => b.type === "tool_result" && b.tool_use_id === calls[1]?.id))]
		: [pause(6), { call: { tool: "teleflock_agents", input: {} } }, { call: { tool: "task", input: { context: "Threads lab", tasks: [{ name: "Kid", solutionSpace: "lab", task: `THR-KID ${round} ${n}: a part of it` }] } } }, pause(9)];
	return { who, step: steps[calls.length] ?? refuseOnce({ text: `THR lead ${n} done` }) };
}

function reply(n: number, step: Exclude<Step, "refuse">, tools: Json[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const send = (type: string, data: Json) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", { message: { id: `msg_thr_${n}`, type: "message", role: "assistant", model: "lab-claude", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
			if ("text" in step) {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: step.text } });
			} else {
				const { tool, input } = step.call;
				// omp's tools carry an intent field `i` when intent tracing is on.
				const intent = tools.find(t => t.name === tool)?.input_schema?.properties?.i ? { i: "Running the lab step" } : {};
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_thr_${n}`, name: tool, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ ...intent, ...input }) } });
			}
			send("content_block_stop", { index: 0 });
			send("message_delta", { delta: { stop_reason: "text" in step ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			controller.close();
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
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
		const body = (await req.json()) as Json;
		const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
		const { who, step } = tools.length ? decide(body) : { who: "side", step: { text: "Threads lab" } as Step };
		log(`#${n} ${who} → ${step === "refuse" ? "REFUSED" : "text" in step ? JSON.stringify(step.text) : `${step.call.tool} ${JSON.stringify(step.call.input).slice(0, 100)}`}`);
		if (step === "refuse") {
			refused.add(who);
			return Response.json({ type: "error", error: { type: "rate_limit_error", message: "You have hit your usage limit. retry-after-ms=20000" } }, { status: 429 });
		}
		if (body.stream === true) return reply(n, step, tools);
		return Response.json({ id: `msg_thr_${n}`, type: "message", role: "assistant", model: "lab-claude", content: [{ type: "text", text: "text" in step ? step.text : "Threads lab" }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 2 } });
	},
});
log(`start pid=${process.pid} port=${server.port}`);
