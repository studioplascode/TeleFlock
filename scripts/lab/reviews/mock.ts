#!/usr/bin/env bun
/**
 * Review requests lab mock (architecture §3.39): the Anthropic Messages API for the lab's omp (as the PR feedback
 * lab's mock, scripts/lab/prfeedback/mock.ts), answering as a reviewer who does what TeleFlock's messages say and
 * knows nothing else: the pull request's number, its repository, the set, the commands that show the change and the
 * one that pushes are taken from the newest message about `present_pull_requests`, so a message that lacks or garbles
 * one fails the lab. Stateless, keyed on the history each request carries:
 *
 *   a message with a `git push …` command (the user wants changes): the worktree is brought to the pull request's head
 *     with the commands it gives, the line named as `<path>:<line>` is put right and committed, that command is run as
 *     it stands, and the pull request presented again (`set`, `note`, `reviews`: one minor finding is left);
 *   any other one (review it, look at what is new): the commands it gives to get at the change and to read it are run
 *     as they stand, in its order, and the pull request is presented with what is found in their output: a loop that
 *     runs once too often (`for (let n = 0; n <= …`), at the line where the diff has it. Where they print no change
 *     (nothing is new, or the message is a reminder), what was read before counts;
 *   then what `present_pull_requests` answers: told to push, it pushes the worktree's commits to the branch that
 *     follows and presents the same again, in the set the answer names; told to end its turn, it does.
 *
 * What a message says to do only if something holds, in brackets, is left out: here it never does, as the reviewer
 * pushes all it commits. A tool that fails ends the turn with `LAB STOPPED: …`, and so does an answer of
 * `present_pull_requests` that says neither. drive.ts steers how the model goes on when it is about to present pull
 * request #<n>: while <MOCK_DIR>/hold-<n> exists it thinks on, and <MOCK_DIR>/held-<n> says so; a file
 * <MOCK_DIR>/forget-<n> has it end its turn without presenting, once. Every request of an agent is one line in
 * `MOCK_LOG`: its model, the pull request, the call or the answer. Keyless, never calls anything. 127.0.0.1:18791
 * (`MOCK_PORT`).
 */
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.MOCK_PORT) || 18791;
const LOG = process.env.MOCK_LOG!;
const DIR = process.env.MOCK_DIR!;
const encoder = new TextEncoder();
let seq = 0;

type Json = Record<string, any>;

function log(line: string) {
	const out = `${new Date().toISOString()} ${line}\n`;
	appendFileSync(LOG, out);
	process.stdout.write(out);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p: Json) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
}

const PRESENT = "present_pull_requests";
/** A tool's own name: omp may offer it under a prefixed one. */
const plain = (name: unknown): string => String(name).replace(/^_/, "").toLowerCase();

/** A tool the model called, and what it answered. */
interface Done {
	tool: string;
	input: Json;
	text: string;
	failed: boolean;
}
/** The tools called in `messages`, in order. */
function calls(messages: Json[]): Done[] {
	const blocks: Json[] = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
	const results = new Map(blocks.filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, b]));
	return blocks
		.filter((b) => b.type === "tool_use" && results.has(b.id))
		.map((b) => ({ tool: plain(b.name), input: b.input, text: textOf(results.get(b.id)!.content), failed: results.get(b.id)!.is_error === true }));
}
/** The newest message about presenting a pull request, and the tools called since. */
function order(messages: Json[]): { text: string; done: Done[] } | undefined {
	const at = messages.findLastIndex((m) => m.role === "user" && textOf(m.content).includes(PRESENT));
	return at < 0 ? undefined : { text: textOf(messages[at]!.content), done: calls(messages.slice(at + 1)) };
}

/** What a message says, in the reviewer's hands. */
function read(text: string) {
	const commands = [...text.replace(/\(if [^()]*\)/g, "").matchAll(/`((?:git|gh) [^`]+)`/g)].map((m) => m[1]!);
	return {
		number: Number(/\bpulls: \[(\d+)\]/.exec(text)?.[1]),
		repo: /\brepo: "([^"]+)"/.exec(text)?.[1],
		set: /\bps[0-9a-f]{6,}\b/.exec(text)?.[0],
		push: commands.find((c) => c.startsWith("git push ")),
		catchUp: commands.filter((c) => /^git (fetch|merge|rebase|reset) /.test(c)),
		look: commands.filter((c) => /^(git (fetch|merge|rebase|reset|diff|log|show)|gh pr (view|diff)|gh api) /.test(c)),
		place: /([\w./-]+\.\w+):(\d+)/.exec(text),
	};
}

/** The planted bug in a diff: where its new side has a loop from 0 that runs once too often. */
function planted(diff: string): { path: string; line: number } | undefined {
	let path = "";
	let line = 0;
	for (const l of diff.split("\n")) {
		const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
		if (l.startsWith("+++ b/")) path = l.slice(6);
		else if (hunk) line = Number(hunk[1]);
		else if (l.startsWith("+") && /for \(let (\w+) = 0; \1 <= /.test(l)) return { path, line };
		else if (l.startsWith("+") || l.startsWith(" ")) line++;
	}
	return undefined;
}

interface Step {
	text?: string;
	call?: { tool: string; intent: string; input: Json };
	/** It presents this pull request. */
	presents?: number;
}

function decide(messages: Json[]): Step {
	const o = order(messages);
	if (!o) return { text: "Nothing to review here." };
	const { done } = o;
	const failed = done.find((r) => r.failed);
	if (failed) return { text: `LAB STOPPED: ${failed.text.slice(0, 400)}` };
	const m = read(o.text);
	if (!m.number || !m.repo) return { text: `LAB STOPPED: the message names no pull request to present (pulls ${m.number}, repo ${m.repo}).` };
	const bash = (intent: string, command: string): Step => ({ call: { tool: "bash", intent, input: { command } } });
	const present = (review: Json, more: Json = {}): Step => ({
		call: { tool: PRESENT, intent: "Presenting the review", input: { pulls: [m.number], repo: m.repo, ...(m.set ? { set: m.set } : {}), ...more, reviews: [{ pull: m.number, ...review }] } },
		presents: m.number,
	});
	const shown = done.findLast((d) => d.tool === PRESENT);
	if (shown) {
		if (!/\bpush them to its branch\b/i.test(shown.text)) return { text: /\bend your turn\b/i.test(shown.text) ? "Presented." : `LAB STOPPED: ${shown.text}` };
		if (shown === done.at(-1)) return bash("Pushing what it lacks", `git push origin "HEAD:$(git rev-parse --abbrev-ref '@{upstream}' | cut -d/ -f2-)"`);
		return { call: { tool: PRESENT, intent: "Presenting it again", input: { ...shown.input, set: read(shown.text).set } }, presents: m.number };
	}
	if (m.push) {
		if (!m.place || !m.set) return { text: `LAB STOPPED: the message lacks what to change (${m.place?.[0]}) or the set (${m.set}).` };
		const [, path, line] = m.place;
		const steps = [
			...m.catchUp.map((c) => bash("Getting to its head", c)),
			bash("Correcting the loop", `sed -i '${line}s/<=/</' ${path}`),
			bash("Committing the change", `git commit -qam "Stop the loop in time"`),
			bash("Pushing to the pull request", m.push),
		];
		return (
			steps[done.length] ??
			present(
				{ verdict: "approve", summary: "The loop stops in time now.", findings: [{ title: "No test would notice one round too many", severity: "minor", body: "Count the rounds in a test." }] },
				{ note: "The loop compares with `<` now." },
			)
		);
	}
	if (done.length < m.look.length) return bash("Reading the pull request", m.look[done.length]!);
	const diffIn = (list: Done[]) => list.map((r) => r.text).filter((t) => t.includes("\n+++ b/")).join("\n");
	const diff = diffIn(done) || diffIn(calls(messages));
	if (!diff) return { text: "LAB STOPPED: the message has no command that prints the change." };
	const bug = planted(diff);
	const summary = `Read ${[...new Set([...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((f) => f[1]))].join(", ")}.`;
	if (!bug) return present({ verdict: "approve", summary, findings: [] });
	const body = "It counts from 0 up to and including its limit: three rounds are four. Compare with `<`.";
	return present({ verdict: "request_changes", summary, findings: [{ title: "The loop runs once more than it should", severity: "major", ...bug, body }] });
}

function stream(n: number, model: string, step: Step, tool: Json | undefined, gone: AbortSignal): Response {
	const out = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (type: string, data: Json = {}) => controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
			send("message_start", {
				message: { id: `msg_reviews_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
			});
			if (step.presents && existsSync(`${DIR}/hold-${step.presents}`)) {
				writeFileSync(`${DIR}/held-${step.presents}`, "");
				while (existsSync(`${DIR}/hold-${step.presents}`) && !gone.aborted) {
					send("ping");
					await Bun.sleep(250);
				}
				rmSync(`${DIR}/held-${step.presents}`);
				if (gone.aborted) return log(`#${n} interrupted`);
			}
			if (step.presents && existsSync(`${DIR}/forget-${step.presents}`)) {
				rmSync(`${DIR}/forget-${step.presents}`);
				step = { text: "I read it, and it looks fine to me." };
				log(`#${n} ANSWERS ${JSON.stringify(step.text)} instead`);
			}
			if (step.text) {
				send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
				send("content_block_delta", { index: 0, delta: { type: "text_delta", text: step.text } });
				send("content_block_stop", { index: 0 });
			}
			if (step.call && tool) {
				// omp's tools carry an intent field `i` while it traces intents.
				const input = tool.input_schema?.properties?.i ? { i: step.call.intent, ...step.call.input } : step.call.input;
				send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_reviews_${n}`, name: tool.name, input: {} } });
				send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
				send("content_block_stop", { index: 0 });
			}
			send("message_delta", { delta: { stop_reason: step.call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop");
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
		if (req.method === "GET" && path.endsWith("/api/oauth/usage")) {
			const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
			return Response.json({ five_hour: { utilization: 20, resets_at: at(3) }, seven_day: { utilization: 30, resets_at: at(120) } });
		}
		if (req.method === "POST" && path.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 10 });
		if (req.method === "POST" && path.endsWith("/messages")) {
			const n = ++seq;
			const body = (await req.json()) as Json;
			const model = String(body.model);
			const tools: Json[] = body.tools ?? [];
			// omp's own small calls (a session's title) offer no tools.
			let step: Step = tools.length ? decide(body.messages) : { text: "Lab" };
			const tool = step.call && tools.find((t) => plain(t.name) === step.call!.tool);
			if (step.call && !tool) step = { text: `LAB STOPPED: omp offers no ${step.call.tool} (${tools.map((t) => t.name).join(", ")}).` };
			if (tools.length) log(`#${n} model=${model} pull=${read(order(body.messages)?.text ?? "").number || "-"} ${step.call ? `CALLS ${step.call.tool} ${JSON.stringify(step.call.input)}` : `ANSWERS ${JSON.stringify(step.text)}`}`);
			if (body.stream === true) return stream(n, model, step, tool, req.signal);
			return Response.json({ id: `msg_reviews_${n}`, type: "message", role: "assistant", model, content: [{ type: "text", text: step.text ?? "Lab" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } });
		}
		log(`404 ${req.method} ${path}`);
		return Response.json({ type: "error", error: { type: "not_found_error", message: `no route ${req.method} ${path}` } }, { status: 404 });
	},
});
log(`start pid=${process.pid} port=${server.port}`);
