// Tests for the bridge's script view of bash calls (2.8.0 `caps.shellViz`, docs/bridge-protocol.md
// "Script view"; 2.9.0 "Script view on omp 19.4"): omp's shell presentation compacted to tf-proto's
// `ShellScript`, the presenter over omp's shell-viz functions (omp 19.3's and omp 19.4.8's shapes),
// bash frames that carry `details.shellViz` and never the trace, `shellPresent` and the present
// mode, and the whole extension against a fake hostd socket with a fake omp whose root exports
// stand in for omp's `tools/shell-viz` and its natives.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import teleflockBridge, { compactShellScript, MAX_PRESENT_TRACES, presentTraces, ShellPresenter, shellVizKit, type ShellVizKit, wireEntry, wireEvent } from "./teleflock-bridge";

type Json = Record<string, unknown>;
const SLOT = Symbol.for("teleflock.bridge");
const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) {
		try {
			c();
		} catch {
			// best effort
		}
	}
	delete (globalThis as Record<symbol, unknown>)[SLOT];
	delete process.env.TF_BRIDGE_SOCK;
	delete process.env.TF_OMP_SHELLVIZ_IN;
	delete process.env.TF_OMP_SHELLVIZ_OUT;
});

// ─── omp's presentations ──────────────────────────────────────────────────────────────────────

const PREFS = { view: "pseudo", layers: { color: true, inline: true, idioms: true, effects: true, unwrap: true }, split: false, playing: false, speed: 1, expandedNodes: [] };

/** omp 19.3's presentation of `set +e; a=$(echo 1); d=$(false); sleep 3; echo "$a"` while `sleep`
 *  runs (lab, real omp; details shortened). */
const RUNNING: Json = {
	preferences: PREFS,
	rows: [
		{
			id: "row-0:0:2-0",
			depth: 0,
			node: "0:0:2",
			range: [0, 6],
			active: false,
			role: "stmt",
			state: "ok",
			segments: [{ text: "# keep going on errors", active: false, state: "ok", executedAtNs: 83098, executionSeq: 5, style: "comment badge", node: "0:0:2", executionNode: "0:0:2", range: [0, 6], expanded: "set +e" }],
			effects: [],
			executedAtNs: 83098,
			executionSeq: 5,
			detail: "set +e\nexit status: 0",
		},
		{
			id: "row-0:0:7-1",
			depth: 0,
			node: "0:0:7",
			range: [8, 19],
			active: false,
			role: "stmt",
			state: "ok",
			segments: [{ text: "a = ⟨print(\"1\")⟩", active: false, state: "ok", executedAtNs: 168219, executionSeq: 14, style: "var def", node: "0:0:8", executionNode: "0:0:7", range: [8, 19] }],
			effects: [],
			detail: "a=$(echo 1)\nexit status: 0\nenv: a=1",
			annotations: [{ name: "a", value: "1", fullLength: 1, scope: "global", scopeId: "global", node: "0:0:7", range: [8, 19], setterSeq: 12 }],
		},
		{
			id: "row-0:0:17-2",
			depth: 0,
			node: "0:0:17",
			range: [21, 31],
			active: false,
			role: "stmt",
			state: "fail",
			segments: [{ text: "d = ⟨false⟩", active: false, state: "fail", executedAtNs: 203646, executionSeq: 23, style: "var def", node: "0:0:18", executionNode: "0:0:17", range: [21, 31] }],
			effects: [],
			meta: "exit 1",
			detail: "d=$(false)\nexit status: 1\nenv: d=",
			annotations: [{ name: "d", value: "", fullLength: 0, scope: "global", scopeId: "global", node: "0:0:17", range: [21, 31], setterSeq: 21 }],
		},
		{
			id: "row-0:0:26-3",
			depth: 0,
			node: "0:0:26",
			range: [33, 40],
			active: true,
			role: "stmt",
			state: "running",
			segments: [
				{ text: "sleep", active: true, state: "running", style: "cmd", node: "0:0:27", executionNode: "0:0:26", range: [33, 38] },
				{ text: " ", active: true, state: "running", node: "0:0:26", executionNode: "0:0:26", range: [33, 40] },
				{ text: "3", active: true, state: "running", style: "arg", node: "0:0:28", executionNode: "0:0:26", range: [39, 40] },
			],
			effects: [],
			detail: "sleep 3\nargv: sleep 3",
		},
		{
			id: "row-0:0:31-4",
			depth: 0,
			node: "0:0:31",
			range: [42, 51],
			active: false,
			role: "stmt",
			state: "pending",
			segments: [
				{ text: "print(", active: false, state: "pending", style: "fn", node: "0:0:31", executionNode: "0:0:31", range: [42, 51] },
				{ text: 'f"{a}"', active: false, state: "pending", style: "str", node: "0:0:33", executionNode: "0:0:31", range: [47, 51] },
				{ text: ")", active: false, state: "pending", style: "op", node: "0:0:31", executionNode: "0:0:31", range: [42, 51] },
			],
			effects: [],
			detail: 'echo "$a"',
		},
	],
	original: [],
	output: "",
	running: true,
	executing: true,
	watches: [{ name: "a", value: "1", fullLength: 1 }],
	timeline: { length: 20, cursor: 20, elapsedNs: 203646, durationNs: 203646 },
};

/** `RUNNING` as tf-proto's `ShellScript`. */
const RUNNING_SCRIPT: Json = {
	rows: [
		{ depth: 0, state: "ok", segments: [{ text: "# keep going on errors", style: "comment badge" }] },
		{ depth: 0, state: "ok", segments: [{ text: "a = ⟨print(\"1\")⟩", style: "var def" }], annotations: [{ name: "a", value: "1" }] },
		{ depth: 0, state: "fail", segments: [{ text: "d = ⟨false⟩", style: "var def", state: "fail" }], meta: "exit 1", annotations: [{ name: "d", value: "" }] },
		{
			depth: 0,
			active: true,
			state: "running",
			segments: [
				{ text: "sleep", style: "cmd", active: true },
				{ text: " ", active: true },
				{ text: "3", style: "arg", active: true },
			],
		},
		{ depth: 0, state: "pending", segments: [{ text: "print(", style: "fn" }, { text: 'f"{a}"', style: "str" }, { text: ")", style: "op" }] },
	],
	running: true,
	executing: true,
	traced: true,
};

const row = (fields: Json): Json => ({ id: "r", depth: 0, effects: [], segments: [], ...fields });
const presentation = (rows: Json[], fields: Json = {}): Json => ({ preferences: PREFS, rows, original: [], output: "", executing: false, watches: [], timeline: { length: 0, cursor: 0, elapsedNs: 0, durationNs: 0 }, ...fields });

describe("omp's presentation as a ShellScript (compactShellScript)", () => {
	test("rows keep depth, state, styled segments, meta and values; ids, ranges, details, output and the timeline stay behind", () => {
		expect(compactShellScript(RUNNING, true)).toEqual(RUNNING_SCRIPT);
		// The parsed command before the run: no trace, nothing ran.
		const parsed = presentation([row({ depth: 1, active: false, role: "stmt", segments: [{ text: "sleep", style: "cmd", node: "4294967295:1:27", range: [0, 5] }], detail: "sleep 3" })], { executing: true });
		expect(compactShellScript(parsed, false)).toEqual({ rows: [{ depth: 1, segments: [{ text: "sleep", style: "cmd" }] }], executing: true, traced: false });
	});

	test("omp's failure marks need no role or node: a gutter × only on a failed statement, an inline × once per failed command", () => {
		const fail = (text: string, node?: string, executionNode?: string): Json => ({ text, state: "fail", node, executionNode });
		const script = compactShellScript(
			presentation([
				// A compound statement's head: omp marks the statement inside, not the head.
				row({ node: "0:0:1", role: "head", state: "fail", segments: [{ text: "for i in 1..3:", node: "0:0:1" }], meta: "↻ 3" }),
				// A failed statement without failed segments: the gutter ×.
				row({ node: "0:0:2", role: "stmt", state: "fail", segments: [{ text: "false", node: "0:0:3", state: "ok" }], meta: "exit 1" }),
				// One command failing in two spans: one inline ×; another command: its own.
				row({ node: "0:0:4", role: "stmt", state: "fail", segments: [fail("grep", "0:0:5", "0:0:4"), { text: " x", state: "ok" }, fail(" file", "0:0:6", "0:0:4"), fail(" | wc", "0:0:7")] }),
				// Failed spans nothing names: omp draws neither mark.
				row({ role: "stmt", state: "fail", segments: [fail("x")] }),
				// A skipped span in an active row: told apart from the row, `active: false` kept.
				row({ node: "0:0:8", role: "stmt", active: true, state: "running", segments: [{ text: "a", active: true, state: "running" }, { text: "b", active: false, state: "skipped" }] }),
			]),
			true,
		);
		expect(script?.rows).toEqual([
			{ depth: 0, segments: [{ text: "for i in 1..3:" }], meta: "↻ 3" },
			{ depth: 0, state: "fail", segments: [{ text: "false", state: "ok" }], meta: "exit 1" },
			{ depth: 0, state: "fail", segments: [{ text: "grep", state: "fail" }, { text: " x", state: "ok" }, { text: " file" }, { text: " | wc", state: "fail" }] },
			{ depth: 0, segments: [{ text: "x" }] },
			{ depth: 0, active: true, state: "running", segments: [{ text: "a", active: true }, { text: "b", state: "skipped", active: false }] },
		]);
	});

	test("effects keep omp's reason as their label; values say when omp kept only their start; omp's message", () => {
		const script = compactShellScript(
			presentation(
				[
					row({
						segments: [{ text: "curl", style: "cmd" }],
						effects: [
							{ kind: "network", glyph: "🌐", label: "network", why: "curl → example.com (heuristic, not a safety guarantee)" },
							{ kind: "write", glyph: "✎", label: "write", why: "" },
							{ kind: "teleport", glyph: "?", label: "nope", why: "unknown kinds stay behind" },
						],
						annotations: [
							{ name: "page", value: "<html>…", fullLength: 90_000 },
							{ name: "e", value: "é", fullLength: 2 },
							{ name: "n", value: "3" },
						],
					}),
				],
				{ message: "History trimmed" },
			),
			true,
		);
		expect(script).toEqual({
			rows: [
				{
					depth: 0,
					segments: [{ text: "curl", style: "cmd" }],
					effects: [
						{ kind: "network", glyph: "🌐", label: "curl → example.com (heuristic, not a safety guarantee)" },
						{ kind: "write", glyph: "✎", label: "write" },
					],
					annotations: [{ name: "page", value: "<html>…", truncated: true }, { name: "e", value: "é" }, { name: "n", value: "3" }],
				},
			],
			traced: true,
			message: "History trimmed",
		});
	});

	test("no script for what is no presentation, or for a script too big to send", () => {
		for (const bad of [undefined, null, "rows", {}, { rows: "x" }, presentation([{ depth: 0 }]), presentation([row({ segments: [{ style: "cmd" }] })])]) {
			expect(compactShellScript(bad, true)).toBeUndefined();
		}
		const huge = presentation(Array.from({ length: 3000 }, (_, i) => row({ segments: [{ text: `echo ${"x".repeat(100)} ${i}`, style: "cmd" }] })));
		expect(compactShellScript(huge, true)).toBeUndefined();
	});
});

// ─── omp's shell-viz functions ────────────────────────────────────────────────────────────────

/** omp's `tools/shell-viz` and native `RunTrace`, recording calls: a trace presents as its `shown`
 *  presentation, a command as one row per `;` statement; `reject` traces the engine refuses. */
function fakeShellViz() {
	const calls: string[] = [];
	class RunTrace {
		constructor(readonly script: string) {
			calls.push(`RunTrace ${script}`);
		}
	}
	const core = {
		shellVisualization: (trace: Json) => {
			calls.push(`visualization ${String(trace.seq)}`);
			return trace.reject ? undefined : { trace };
		},
		readShellPresentation: (source: Json, preferences: Json, snapshot?: Json) => {
			calls.push(`read ${snapshot ? `trace ${String(snapshot.seq)}` : "command"} ${String(preferences.view)}`);
			if (source.trace) {
				const trace = source.trace as Json;
				if (trace.boom) throw new Error("native shell returned an invalid visualization presentation");
				return trace.shown;
			}
			const statements = String((source as unknown as RunTrace).script).split(";");
			return presentation(statements.map(s => row({ role: "stmt", segments: [{ text: s.trim(), style: "cmd", node: "4294967295:1:2" }] })), { executing: true });
		},
		defaultShellVizPreferences: () => ({ ...PREFS }),
	};
	return { core, natives: { RunTrace }, calls };
}

/** A trace omp emits (`ShellTrace`), presenting as `shown`. */
const trace = (seq: number, shown: Json = RUNNING, fields: Json = {}): Json => ({ v: 1, seq, t_ns: 1, script: "sleep 3", units: [], history: [{ seq: 1, t_ns: 1, kind: "RunStart" }], shown, ...fields });

describe("omp's shell visualization (shellVizKit)", () => {
	test("traces present through shellVisualization, commands through a new RunTrace, both with omp's default preferences", () => {
		const { core, natives, calls } = fakeShellViz();
		const kit = shellVizKit(core, natives)!;
		expect(kit.trace(trace(7))).toBe(RUNNING);
		expect(kit.trace(trace(8, RUNNING, { reject: true }))).toBeUndefined();
		expect((kit.script!("ls; pwd") as Json).rows).toHaveLength(2);
		expect(calls).toEqual(["visualization 7", "read trace 7 pseudo", "visualization 8", "RunTrace ls; pwd", "read command pseudo"]);
		// Without the native RunTrace only traces present; without omp's shell-viz, nothing.
		expect(shellVizKit(core, undefined)?.script).toBeUndefined();
		expect(shellVizKit({ ...core, readShellPresentation: undefined }, natives)).toBeUndefined();
		expect(shellVizKit(undefined, natives)).toBeUndefined();
	});
});

// ─── omp ≥ 19.4's shell-viz functions ─────────────────────────────────────────────────────────

/** RUNNING as omp 19.4 presents the call's saved trace (`persistedShellTrace`): no values. */
const SAVED: Json = { ...RUNNING, rows: (RUNNING.rows as Json[]).map(({ annotations: _values, ...r }) => r), watches: [] };
const SAVED_SCRIPT: Json = { ...RUNNING_SCRIPT, rows: (RUNNING_SCRIPT.rows as Json[]).map(({ annotations: _values, ...r }) => r) };

/** omp 19.4.8's `tools/shell-viz` and natives, shaped like their exports and recording calls: a
 *  live run (`RunTrace`) presents `shown` and is bound to the traces it publishes through a real
 *  WeakRef (`attachShellTrace`); `persistedShellTrace` keeps that binding and drops the values (its
 *  trace presents as SAVED); a trace restored (`ShellVisualization`, sync or `restore`) presents
 *  its own `shown`; `reject` traces the engine refuses, `boom` ones it cannot present. */
function fakeShellViz194() {
	const calls: string[] = [];
	const kRun = Symbol("shellTrace.visualization");
	const kRestored = Symbol("shellTrace.restoredVisualization");
	const omits = (options: Json) => (options.omitOutput ? " omitOutput" : "");
	class RunTrace {
		shown: Json;
		constructor(readonly script: string) {
			calls.push(`RunTrace ${script}`);
			this.shown = presentation(script.split(";").map(s => row({ role: "stmt", segments: [{ text: s.trim(), style: "cmd" }] })), { executing: true });
		}
		present(options: Json): string {
			calls.push(`run.present${omits(options)}`);
			return JSON.stringify(this.shown);
		}
	}
	class ShellVisualization {
		readonly trace: Json;
		constructor(snapshot: string) {
			this.trace = JSON.parse(snapshot) as Json;
			calls.push(`restore ${String(this.trace.seq)}`);
			if (this.trace.reject) throw new Error("invalid shell trace");
		}
		static restore(snapshot: string): Promise<ShellVisualization> {
			calls.push("restore async");
			return Promise.resolve().then(() => new ShellVisualization(snapshot));
		}
		present(options: Json): string {
			calls.push(`restored.present${omits(options)}`);
			if (this.trace.boom) throw new Error("native shell returned an invalid visualization presentation");
			return JSON.stringify(this.trace.shown);
		}
		async presentAsync(options: Json): Promise<string> {
			calls.push(`restored.presentAsync${omits(options)}`);
			return JSON.stringify(this.trace.shown);
		}
	}
	const shellPresentationOptions = (preferences: Json, _snapshot?: Json, omitOutput = false, streaming = false): Json => ({ ...preferences, cursorSeq: undefined, omitOutput, streaming });
	const decodeShellPresentation = (json: string): Json => JSON.parse(json) as Json;
	const core = {
		attachShellTrace: (snapshot: Json, run: RunTrace) => {
			(snapshot as Record<symbol, unknown>)[kRun] = new WeakRef(run);
		},
		attachedShellVisualization: (snapshot: Json): RunTrace | undefined => (snapshot as Record<symbol, WeakRef<RunTrace> | undefined>)[kRun]?.deref(),
		restoreShellVisualization: (snapshot: Json): Promise<ShellVisualization | undefined> => {
			const held = snapshot as Record<symbol, Promise<ShellVisualization | undefined> | undefined>;
			let restored = held[kRestored];
			if (!restored) {
				restored = ShellVisualization.restore(JSON.stringify(snapshot)).catch(() => undefined);
				Object.defineProperty(held, kRestored, { value: restored });
			}
			return restored;
		},
		persistedShellTrace: (snapshot: Json): Json => ({ ...snapshot, shown: SAVED }),
		readShellPresentation: (source: { present(options: Json): string }, preferences: Json, snapshot?: Json, output?: string, streaming = false): Json => {
			const presented = decodeShellPresentation(source.present(shellPresentationOptions(preferences, snapshot, output !== undefined, streaming)));
			if (preferences.cursor === undefined && output !== undefined) presented.output = output;
			return presented;
		},
		shellPresentationOptions,
		decodeShellPresentation,
		defaultShellVizPreferences: () => ({ ...PREFS }),
	};
	/** omp's executor publishing trace `seq` of a run that presents `shown`, bound to it: nothing
	 *  but the binding (a WeakRef) holds the run once this returns. */
	const publish = (seq: number, shown: Json = RUNNING): Json => {
		const run = new RunTrace("sleep 3");
		run.shown = shown;
		const published = trace(seq, shown);
		core.attachShellTrace(published, run);
		return published;
	};
	return { core, natives: { RunTrace, ShellVisualization }, calls, publish };
}

/** Lets the platform collect what nothing holds. A WeakRef's target survives the job that made or
 *  read it, so a macrotask boundary before each collection is the point; fake timers cannot stand in. */
async function collect(): Promise<void> {
	for (let i = 0; i < 3; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
		Bun.gc(true);
	}
}

describe("omp ≥ 19.4's shell visualization (shellVizKit, ShellPresenter)", () => {
	test("the kit needs omp's attachedShellVisualization and the native ShellVisualization; commands present through a new RunTrace", () => {
		const { core, natives, calls } = fakeShellViz194();
		const kit = shellVizKit(core, natives)!;
		expect(kit.run).toBeFunction();
		expect((kit.script!("ls; pwd") as Json).rows).toHaveLength(2);
		expect(calls).toEqual(["RunTrace ls; pwd", "run.present"]);
		expect(shellVizKit(core, { RunTrace: natives.RunTrace })).toBeUndefined();
		expect(shellVizKit({ ...core, attachedShellVisualization: undefined }, natives)).toBeUndefined();
		expect(shellVizKit({ ...core, readShellPresentation: undefined }, natives)).toBeUndefined();
	});

	test("a call's run presents it to its end, values included, though omp binds it weakly; its result message reuses the end's", async () => {
		const viz = fakeShellViz194();
		const kit = shellVizKit(viz.core, viz.natives);
		const shell = new ShellPresenter(() => kit);
		const live = viz.publish(3);
		expect(shell.trace(live, "c1", "live")).toEqual(RUNNING_SCRIPT);
		// The run ended and omp's executor let it go: the end's saved trace is still bound to it,
		// but has no values of its own.
		const end = viz.core.persistedShellTrace({ ...live, seq: 9 });
		await collect();
		expect(shell.trace(end, "c1", "end")).toEqual(RUNNING_SCRIPT);
		expect(shell.trace(end, "c1", "settled")).toEqual(RUNNING_SCRIPT);
		expect(viz.calls).toEqual(["RunTrace sleep 3", "run.present omitOutput", "run.present omitOutput"]);
	});

	test("a trace without its run (read back from a file) is restored once, without the run's output; one the engine refuses is not restored again", () => {
		const viz = fakeShellViz194();
		const kit = shellVizKit(viz.core, viz.natives);
		const logged: string[] = [];
		const shell = new ShellPresenter(() => kit, () => true, msg => logged.push(msg));
		const saved = JSON.parse(JSON.stringify(viz.core.persistedShellTrace(trace(5)))) as Json;
		expect(shell.trace(saved, "c2", "settled")).toEqual(SAVED_SCRIPT);
		expect(shell.trace(saved, "c3", "settled")).toEqual(SAVED_SCRIPT);
		expect(viz.calls).toEqual(["restore 5", "restored.present omitOutput", "restored.present omitOutput"]);
		viz.calls.length = 0;
		const refused = trace(6, RUNNING, { reject: true });
		expect(shell.trace(refused, "c4", "settled")).toBeUndefined();
		expect(shell.trace(refused, "c4", "settled")).toBeUndefined();
		expect(viz.calls).toEqual(["restore 6"]);
		expect(logged).toEqual(["shell trace: Error: invalid shell trace"]);
		expect(shell.trace(trace(7, RUNNING, { boom: true }), "c5")).toBeUndefined();
	});

	test("saved traces (shellPresent, the present mode) are restored and presented off omp's event loop", async () => {
		const viz = fakeShellViz194();
		const kit = shellVizKit(viz.core, viz.natives)!;
		const scripts = await presentTraces(kit, [trace(1, SAVED), "junk", trace(2, RUNNING, { reject: true }), trace(3, SAVED)]);
		expect(scripts).toEqual([SAVED_SCRIPT, null, null, SAVED_SCRIPT]);
		expect(viz.calls).toEqual(["restore async", "restore 1", "restored.presentAsync omitOutput", "restore async", "restore 2", "restore async", "restore 3", "restored.presentAsync omitOutput"]);
	});
});

describe("the bridge's presenter (ShellPresenter)", () => {
	test("a result message reuses its end's script when it repeats the end's trace; a newer trace presents again", () => {
		const { core, natives, calls } = fakeShellViz();
		const kit = shellVizKit(core, natives);
		const shell = new ShellPresenter(() => kit);
		expect(shell.trace(trace(3), "c1", "live")).toEqual(RUNNING_SCRIPT);
		expect(shell.trace(trace(9), "c1", "end")).toEqual(RUNNING_SCRIPT);
		calls.length = 0;
		// omp hands the result message a copy of the end's trace: no restore.
		expect(shell.trace(trace(9), "c1", "settled")).toEqual(RUNNING_SCRIPT);
		expect(calls).toEqual([]);
		expect(shell.trace(trace(10), "c1", "settled")).toEqual(RUNNING_SCRIPT);
		expect(shell.trace(trace(9), "c2", "settled")).toEqual(RUNNING_SCRIPT);
		expect(calls.filter(c => c.startsWith("visualization"))).toEqual(["visualization 10", "visualization 9"]);
	});

	test("an engine error is a frame without a script; a command gets none while omp's display.shellVisualization is off", () => {
		const { core, natives } = fakeShellViz();
		const kit = shellVizKit(core, natives);
		const logged: string[] = [];
		let on = true;
		const shell = new ShellPresenter(() => kit, () => on, msg => logged.push(msg));
		expect(shell.trace(trace(1, RUNNING, { boom: true }), "c1")).toBeUndefined();
		expect(logged).toEqual(["shell trace: Error: native shell returned an invalid visualization presentation"]);
		expect(shell.trace("not a trace", "c1")).toBeUndefined();
		expect(shell.command("sleep 3; ls")).toMatchObject({ traced: false, executing: true, rows: [{ depth: 0 }, { depth: 0 }] });
		on = false;
		expect(shell.command("sleep 3")).toBeUndefined();
		expect(new ShellPresenter(() => undefined).trace(trace(1), "c1")).toBeUndefined();
	});
});

describe("bash frames on the wire (wireEvent)", () => {
	const { core, natives } = fakeShellViz();
	const shell = new ShellPresenter(() => shellVizKit(core, natives));

	test("every bash frame carries details.shellViz in the trace's place; omp's own objects stay as they were", () => {
		const start = { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 3; ls" } };
		expect(wireEvent(start, shell)).toMatchObject({ ...start, shellViz: { traced: false, rows: [{}, {}] } });
		const details = { timeoutSeconds: 60, trace: trace(4) };
		const update = { type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: {}, partialResult: { content: [{ type: "text", text: "1\n" }], details } };
		const sent = wireEvent(update, shell) as Json & { partialResult: { details: Json } };
		expect(sent.partialResult).toEqual({ content: [{ type: "text", text: "1\n" }], details: { timeoutSeconds: 60, shellViz: RUNNING_SCRIPT } });
		expect(update.partialResult.details).toBe(details);
		expect(details.trace).toBeDefined();
		const end = { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [], details: { exitCode: 1, trace: trace(5) } }, isError: true };
		expect((wireEvent(end, shell).result as Json).details).toEqual({ exitCode: 1, shellViz: RUNNING_SCRIPT });
		const message = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [], details: { trace: trace(5) }, isError: true, timestamp: 9 };
		// The result's start repeats its end: no trace, and only the end is presented.
		expect((wireEvent({ type: "message_start", message }, shell).message as Json).details).toEqual({});
		expect((wireEvent({ type: "message_end", message }, shell).message as Json).details).toEqual({ shellViz: RUNNING_SCRIPT });
		const entry = { type: "message", id: "e7", parentId: "e6", timestamp: "2026-11-29T10:00:00.000Z", message };
		expect(wireEntry(entry, shell)).toEqual({ ...entry, message: { ...message, details: { shellViz: RUNNING_SCRIPT } } });
		expect(message.details.trace).toBeDefined();
	});

	test("other tools, bash frames without a trace and other entries pass as they are", () => {
		const read = { type: "tool_execution_update", toolCallId: "c2", toolName: "read", partialResult: { details: { trace: "not a shell trace" } } };
		expect(wireEvent(read, shell)).toBe(read);
		const plain = { type: "tool_execution_update", toolCallId: "c3", toolName: "bash", partialResult: { content: [], details: { timeoutSeconds: 5 } } };
		expect(wireEvent(plain, shell)).toBe(plain);
		const noCommand = { type: "tool_execution_start", toolCallId: "c3", toolName: "bash", args: {} };
		expect(wireEvent(noCommand, shell)).toBe(noCommand);
		const user = { type: "message", id: "e1", message: { role: "user", content: "hi" } };
		expect(wireEntry(user, shell)).toBe(user);
	});

	test("without a presenter, or when omp's engine fails, the trace still stays off the wire", () => {
		const end = { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [], details: { exitCode: 0, trace: trace(5) } }, isError: false };
		expect((wireEvent(end).result as Json).details).toEqual({ exitCode: 0 });
		const failing = { ...end, result: { content: [], details: { exitCode: 0, trace: trace(6, RUNNING, { boom: true }) } } };
		expect((wireEvent(failing, shell).result as Json).details).toEqual({ exitCode: 0 });
		expect(wireEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } })).not.toHaveProperty("shellViz");
	});
});

describe("saved traces (presentTraces)", () => {
	test("one script per trace, null where omp presents none, omp's event loop running between them", async () => {
		const { core, natives } = fakeShellViz();
		const kit = shellVizKit(core, natives)!;
		let ticked = false;
		const seen: boolean[] = [];
		const watching: ShellVizKit = {
			trace: t => {
				seen.push(ticked);
				return kit.trace(t);
			},
		};
		// A real zero-delay timer on purpose: what is checked is that the presenter yields to the
		// platform's macrotask queue between traces, which fake timers would not show.
		setTimeout(() => {
			ticked = true;
		}, 0);
		const scripts = await presentTraces(watching, [trace(1), "junk", trace(2, RUNNING, { reject: true }), trace(3, RUNNING, { boom: true }), trace(4)]);
		expect(scripts).toEqual([RUNNING_SCRIPT, null, null, null, RUNNING_SCRIPT]);
		expect(seen).toEqual([false, true, true, true]);
	});
});

// ─── whole extension ──────────────────────────────────────────────────────────────────────────

/** Frames cross a real unix socket (the extension's own I/O), so the condition is polled, not timed. */
async function until(pred: () => boolean, ms = 3_000): Promise<void> {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 5);
		await promise;
	}
}

interface FakeHostd {
	sock: string;
	lines: Json[];
	request(op: string, params?: Json): Promise<Json>;
	/** The events of `live` frames and of the latest resync's frames, in order. */
	events(): Json[];
}

async function startHostd(): Promise<FakeHostd> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-shellviz-hostd-"));
	const sock = path.join(dir, "bridge.sock");
	const secret = "ef".repeat(32);
	fs.writeFileSync(path.join(dir, "bridge.secret"), secret);
	const lines: Json[] = [];
	let conn: net.Socket | undefined;
	const server = net.createServer(c => {
		conn = c;
		c.setEncoding("utf8");
		let buf = "";
		c.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				lines.push(JSON.parse(buf.slice(0, i)) as Json);
				buf = buf.slice(i + 1);
			}
		});
		c.write(`${JSON.stringify({ t: "auth", v: 1, secret })}\n`);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(sock, () => listening.resolve());
	await listening.promise;
	cleanups.push(() => {
		conn?.destroy();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	let id = 0;
	return {
		sock,
		lines,
		async request(op: string, params: Json = {}): Promise<Json> {
			const reqId = ++id;
			conn?.write(`${JSON.stringify({ t: "req", id: reqId, op, params })}\n`);
			await until(() => lines.some(l => l.t === "res" && l.id === reqId));
			return lines.find(l => l.t === "res" && l.id === reqId)!;
		},
		events: () =>
			lines.flatMap(l => {
				if (l.t === "live" && (l.f as Json).t === "event") return [(l.f as Json).event as Json];
				return [];
			}),
	};
}

/** A fake omp whose root exports carry omp's shell-viz functions (`viz`, omp 19.3's by default;
 *  `shellViz: false`: an omp without them) and whose main AgentSession emits what the test makes
 *  it emit. */
async function bridgedOmp(hostd: FakeHostd, opts: { shellViz?: boolean; onDisk?: boolean; entries?: Json[]; viz?: { core: object; natives: object; calls: string[] }; version?: string } = {}) {
	process.env.TF_BRIDGE_SOCK = hostd.sock;
	const sm = {
		getSessionId: () => "S1",
		getSessionFile: () => "/tmp/S1.jsonl",
		getLeafId: () => null,
		getEntries: () => opts.entries ?? [],
		getBranch: () => opts.entries ?? [],
		getCwd: () => "/w",
		getArtifactsDir: () => null,
		getEntry: () => undefined,
		isSessionOnDisk: () => opts.onDisk !== false,
	};
	const listeners = new Set<(e: Json) => void>();
	const updates = new Map<string, Json>();
	const settings = { shellVisualization: true };
	const session: Json = {
		sessionManager: sm,
		settings,
		isStreaming: false,
		model: { name: "Lab Mock", id: "mock-1", contextWindow: 200_000 },
		subscribe: (fn: (e: Json) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		activeToolExecutionUpdates: () => [...updates.values()],
	};
	const main: Json = { id: "Main", kind: "main", status: "idle", session, sessionFile: "/tmp/S1.jsonl" };
	const ns: Json = {
		VERSION: opts.version ?? "19.3.0",
		AgentRegistry: class {
			static global() {
				return { get: (id: string) => (id === "Main" ? main : undefined), list: () => [main], onChange: () => () => {} };
			}
		},
	};
	const viz = opts.viz ?? fakeShellViz();
	if (opts.shellViz !== false) {
		Object.assign(ns, viz.core, viz.natives, { cfgDisplayShellVisualization: { get: (scope: { settings: typeof settings }) => scope.settings.shellVisualization } });
	}
	const handlers = new Map<string, Array<(e: Json, c: object) => unknown>>();
	const intervals: Array<() => void> = [];
	const ctx: Json = {
		mode: "tui",
		hasUI: false,
		ui: { setStatus() {}, theme: { fg: (_c: string, s: string) => s } },
		cwd: "/w",
		sessionManager: sm,
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		model: { provider: "mocklab", id: "mock-1", name: "Lab Mock", contextWindow: 200_000 },
		isIdle: () => true,
		getContextUsage: () => ({ tokens: 900, contextWindow: 200_000, percent: 0.45 }),
		setInterval: (fn: () => void, _ms: number) => {
			intervals.push(fn);
			return setInterval(() => {}, 60_000);
		},
		clearTimer: (t: Timer) => clearInterval(t),
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		abort: () => {},
		hasPendingMessages: () => false,
		getPendingPlanReview: () => undefined,
	};
	const pi = {
		pi: ns,
		logger: { debug: () => {} },
		events: { on: () => () => {}, emit: () => {} },
		on(name: string, fn: (e: Json, c: object) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		registerCommand() {},
		registerTool() {},
		getServiceTiers: () => ({}),
		getThinkingLevel: () => "low",
		getSessionName: () => undefined,
		getCommands: () => [],
		sendUserMessage() {},
	};
	const fire = (name: string, event: Json) => (handlers.get(name) ?? []).map(fn => fn(event, ctx));
	await teleflockBridge(pi as never);
	fire("session_start", { type: "session_start" });
	cleanups.push(() => fire("session_shutdown", { type: "session_shutdown" }));
	await until(() => hostd.lines.some(l => l.t === "hello"), 10_000);
	// The session listener attaches on the tick; a `ping` answered after it means it ran.
	intervals.at(-1)?.();
	await hostd.request("ping");
	const emit = (e: Json) => {
		for (const fn of listeners) fn(e);
	};
	return { session, settings, updates, emit, calls: viz.calls };
}

const details = (e: Json): Json | undefined => ((e.partialResult ?? e.result ?? (e.message as Json | undefined)) as Json | undefined)?.details as Json | undefined;

describe("the script view against a fake hostd", () => {
	test("hello announces caps.shellViz; a bash call goes out as scripts, never as its trace; a resync replays the running call's script", async () => {
		const hostd = await startHostd();
		const omp = await bridgedOmp(hostd);
		expect(hostd.lines.find(l => l.t === "hello")).toMatchObject({ bridgeVersion: "2.13.0", caps: { shellViz: true } });
		await hostd.request("liveSubscribe");

		omp.emit({ type: "agent_start" });
		omp.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 3; echo hi" } });
		const update = { type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: {}, partialResult: { content: [], details: { trace: trace(4) } } };
		omp.emit(update);
		omp.updates.set("c1", update);
		await until(() => hostd.events().some(e => e.type === "tool_execution_update"));
		// A resync mid-call: the call's start and its latest update, presented again.
		await hostd.request("liveSubscribe");
		const resync = hostd.lines.filter(l => l.t === "resync").at(-1) as Json & { live: { frames: Json[] } };
		const replayed = resync.live.frames.filter(f => f.t === "event").map(f => f.event as Json);
		expect(replayed.map(e => e.type)).toEqual(["tool_execution_start", "tool_execution_update"]);
		expect(replayed[0]!.shellViz).toMatchObject({ traced: false, rows: [{ segments: [{ text: "sleep 3" }] }, { segments: [{ text: "echo hi" }] }] });
		expect(details(replayed[1]!)).toEqual({ shellViz: RUNNING_SCRIPT });

		const end = { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "hi\n" }], details: { timeoutSeconds: 300, trace: trace(9) } }, isError: false };
		omp.updates.delete("c1");
		omp.emit(end);
		const message = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "hi\n" }], details: { timeoutSeconds: 300, trace: trace(9) }, isError: false, timestamp: 5 };
		omp.emit({ type: "message_start", message });
		omp.emit({ type: "message_end", message });
		omp.emit({ type: "agent_end" });
		await until(() => hostd.events().some(e => e.type === "agent_end"));
		const bash = hostd.events().filter(e => e.toolName === "bash" || (e.message as Json | undefined)?.toolName === "bash");
		expect(bash.map(e => e.type)).toEqual(["tool_execution_start", "tool_execution_update", "tool_execution_end", "message_start", "message_end"]);
		expect(bash[0]!.shellViz).toMatchObject({ traced: false });
		expect(details(bash[1]!)).toEqual({ shellViz: RUNNING_SCRIPT });
		expect(details(bash[2]!)).toEqual({ timeoutSeconds: 300, shellViz: RUNNING_SCRIPT });
		expect(details(bash[3]!)).toEqual({ timeoutSeconds: 300 });
		expect(details(bash[4]!)).toEqual({ timeoutSeconds: 300, shellViz: RUNNING_SCRIPT });
		expect(JSON.stringify(hostd.lines)).not.toContain("RunStart");
		// The result message repeated the end's trace (`seq` 9): omp presented it once.
		expect(omp.calls.filter(c => c === "visualization 9")).toHaveLength(1);

		// display.shellVisualization off: a new call gets no parsed command.
		omp.settings.shellVisualization = false;
		omp.emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "ls" } });
		await until(() => hostd.events().some(e => e.toolCallId === "c2"));
		expect(hostd.events().find(e => e.toolCallId === "c2")).not.toHaveProperty("shellViz");
	}, 20_000);

	test("omp 19.4.8's modules: hello announces caps.shellViz; the end and its result message show what the run bound, which its saved trace drops", async () => {
		const hostd = await startHostd();
		const viz = fakeShellViz194();
		const omp = await bridgedOmp(hostd, { viz, version: "19.4.8" });
		expect(hostd.lines.find(l => l.t === "hello")).toMatchObject({ bridgeVersion: "2.13.0", ompVersion: "19.4.8", caps: { shellViz: true } });
		await hostd.request("liveSubscribe");

		omp.emit({ type: "agent_start" });
		omp.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 3; echo hi" } });
		const live = viz.publish(4);
		omp.emit({ type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: {}, partialResult: { content: [], details: { trace: live } } });
		await until(() => hostd.events().some(e => e.type === "tool_execution_update"));
		// The run ended and omp's executor let it go; the result's saved trace has no values.
		const result = { content: [{ type: "text", text: "hi\n" }], details: { timeoutSeconds: 300, trace: viz.core.persistedShellTrace({ ...live, seq: 9 }) } };
		await collect();
		omp.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result, isError: false });
		const message = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: result.content, details: result.details, isError: false, timestamp: 5 };
		omp.emit({ type: "message_start", message });
		omp.emit({ type: "message_end", message });
		omp.emit({ type: "agent_end" });
		await until(() => hostd.events().some(e => e.type === "agent_end"));
		const bash = hostd.events().filter(e => e.toolName === "bash" || (e.message as Json | undefined)?.toolName === "bash");
		expect(bash.map(e => e.type)).toEqual(["tool_execution_start", "tool_execution_update", "tool_execution_end", "message_start", "message_end"]);
		expect(bash[0]!.shellViz).toMatchObject({ traced: false, rows: [{ segments: [{ text: "sleep 3" }] }, { segments: [{ text: "echo hi" }] }] });
		expect(details(bash[1]!)).toEqual({ shellViz: RUNNING_SCRIPT });
		expect(details(bash[2]!)).toEqual({ timeoutSeconds: 300, shellViz: RUNNING_SCRIPT });
		expect(details(bash[4]!)).toEqual({ timeoutSeconds: 300, shellViz: RUNNING_SCRIPT });
		expect(JSON.stringify(hostd.lines)).not.toContain("RunStart");
		// The same call read back from the session file: the saved trace's script, without values.
		const saved = await hostd.request("shellPresent", { traces: [JSON.parse(JSON.stringify(result.details.trace))] });
		expect(saved).toMatchObject({ ok: true, result: { scripts: [SAVED_SCRIPT] } });
	}, 20_000);

	test("shellPresent presents saved traces, bounded per request; an omp without shell visualization announces none and refuses it", async () => {
		const hostd = await startHostd();
		await bridgedOmp(hostd);
		const res = await hostd.request("shellPresent", { traces: [trace(1), { v: 1 }, trace(2, RUNNING, { reject: true })] });
		expect(res).toMatchObject({ ok: true, result: { scripts: [RUNNING_SCRIPT, null, null] } });
		const tooMany = await hostd.request("shellPresent", { traces: Array.from({ length: MAX_PRESENT_TRACES + 1 }, (_, i) => trace(i)) });
		expect(tooMany).toMatchObject({ ok: false, error: { code: "invalid_params" } });
		expect(await hostd.request("shellPresent", { traces: "x" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });

		const old = await startHostd();
		await bridgedOmp(old, { shellViz: false });
		expect((old.lines.find(l => l.t === "hello")!.caps as Json).shellViz).toBe(false);
		expect(await old.request("shellPresent", { traces: [trace(1)] })).toMatchObject({ ok: false, error: { code: "unsupported" } });
	}, 20_000);

	test("a session omp has not written yet: the resync's bash entries carry scripts, not traces", async () => {
		const hostd = await startHostd();
		const message = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [], details: { trace: trace(3) }, isError: false, timestamp: 4 };
		await bridgedOmp(hostd, {
			onDisk: false,
			entries: [
				{ type: "message", id: "e1", parentId: null, timestamp: "2026-11-29T10:00:00.000Z", message: { role: "user", content: "hi", timestamp: 1 } },
				{ type: "message", id: "e2", parentId: "e1", timestamp: "2026-11-29T10:00:01.000Z", message },
			],
		});
		await hostd.request("liveSubscribe");
		const resync = hostd.lines.find(l => l.t === "resync") as Json & { live: { frames: Json[] } };
		const entries = resync.live.frames.filter(f => f.t === "entry").map(f => f.entry as Json);
		expect(entries.map(e => e.id)).toEqual(["e1", "e2"]);
		expect((entries[1]!.message as Json).details).toEqual({ shellViz: RUNNING_SCRIPT });
	}, 20_000);
});

describe("present mode (TF_OMP_SHELLVIZ_IN / TF_OMP_SHELLVIZ_OUT)", () => {
	for (const [omp, make, shown, script] of [
		["19.3.0", fakeShellViz, RUNNING, RUNNING_SCRIPT],
		["19.4.8", fakeShellViz194, SAVED, SAVED_SCRIPT],
	] as const) {
		test(`omp ${omp}: reads and deletes its input, writes one script per trace atomically, then exits; nothing of the bridge starts`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-shellviz-mode-"));
			cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
			const input = path.join(dir, "in.json");
			const out = path.join(dir, "out.json");
			fs.writeFileSync(input, JSON.stringify({ traces: [trace(1, shown), 42, trace(2, RUNNING, { reject: true })] }));
			process.env.TF_OMP_SHELLVIZ_IN = input;
			process.env.TF_OMP_SHELLVIZ_OUT = out;
			const { core, natives } = make();
			const exits: unknown[] = [];
			const exit = process.exit;
			process.exit = ((code?: number) => {
				exits.push(code);
			}) as typeof process.exit;
			cleanups.push(() => {
				process.exit = exit;
			});
			const handlers: string[] = [];
			await teleflockBridge({ pi: { VERSION: omp, ...core, ...natives }, on: (name: string) => handlers.push(name), registerCommand() {}, registerTool() {} } as never);
			await until(() => exits.length > 0);
			expect(exits).toEqual([0]);
			expect(fs.existsSync(input)).toBe(false);
			expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual({ bridgeVersion: "2.13.0", ompVersion: omp, scripts: [script, null, null] });
			expect(fs.readdirSync(dir)).toEqual(["out.json"]);
			expect(handlers).toEqual([]);
		});
	}

	test("an unreadable input or an omp without shell visualization says why", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-shellviz-mode-"));
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const exit = process.exit;
		let exits = 0;
		process.exit = (() => {
			exits++;
		}) as unknown as typeof process.exit;
		cleanups.push(() => {
			process.exit = exit;
		});
		const run = async (input: string, ns: Json): Promise<Json> => {
			const out = path.join(dir, `out-${Math.random()}.json`);
			process.env.TF_OMP_SHELLVIZ_IN = input;
			process.env.TF_OMP_SHELLVIZ_OUT = out;
			const before = exits;
			await teleflockBridge({ pi: ns } as never);
			// The mode exits right after writing: the stub must still be in place then.
			await until(() => exits > before);
			return JSON.parse(fs.readFileSync(out, "utf8")) as Json;
		};
		const bad = path.join(dir, "bad.json");
		fs.writeFileSync(bad, "{");
		expect(await run(bad, {})).toMatchObject({ scripts: [], error: expect.stringContaining("present input") });
		const good = path.join(dir, "good.json");
		fs.writeFileSync(good, JSON.stringify({ traces: [trace(1)] }));
		expect(await run(good, {})).toMatchObject({ scripts: [], error: expect.stringContaining("no shell visualization") });
	}, 30_000);
});
