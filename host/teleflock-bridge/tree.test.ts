// Tests for the bridge's 2.10.0 session tree labels (docs/bridge-protocol.md "getTree"): an assistant
// node reads as omp's step caption, else its text, else its tool calls' intents, else their names.
import { describe, expect, test } from "bun:test";
import { assistantLabel, buildTree, CaptionCount, normalizeStepSummary } from "./teleflock-bridge";

type Entry = Parameters<typeof buildTree>[0][number];

let seq = 0;
const stamp = () => new Date(1_700_000_000_000 + ++seq * 1000).toISOString();
const user = (id: string, parentId: string | null, text: string): Entry => ({ id, parentId, type: "message", timestamp: stamp(), message: { role: "user", content: text } });
const assistant = (id: string, parentId: string | null, content: unknown[], extra: object = {}): Entry => ({
	id,
	parentId,
	type: "message",
	timestamp: stamp(),
	message: { role: "assistant", content, ...extra },
});
const result = (id: string, parentId: string): Entry => ({ id, parentId, type: "message", timestamp: stamp(), message: { role: "toolResult", content: [] } });
const call = (name: string, args: object, id = `c-${name}`) => ({ type: "toolCall", id, name, arguments: args });
const caption = (id: string, parentId: string | null, reply: string, extra: object = {}): Entry => ({
	id,
	parentId,
	type: "model_usage",
	timestamp: stamp(),
	purpose: "step-summary",
	completion: { reply },
	...extra,
});
const labels = (entries: Entry[]) => Object.fromEntries(buildTree(entries, null).nodes.map(n => [n.id, n.label]));

describe("session tree labels", () => {
	test("a tree built again shows what changed since: a caption that landed, an entry omp rewrote", () => {
		const reply = { role: "assistant", content: [{ type: "text", text: "Done" }] };
		const entries = [user("u", null, "go"), assistant("a", "u", [call("bash", { command: "ls" })]), { ...assistant("b", "a", []), message: reply }];
		expect(labels(entries)).toEqual({ u: "go", a: "bash ls", b: "Done" });
		entries.push(caption("s", "a", "Listed files"));
		reply.content = [{ type: "text", text: "Done, twice" }];
		expect(labels(entries)).toEqual({ u: "go", a: "Listed files", b: "Done, twice" });
		expect(labels(entries)).toEqual({ u: "go", a: "Listed files", b: "Done, twice" });
	});

	test("a huge text is labelled by its start, blanks before it aside", () => {
		const l = labels([user("u", null, `${" \n".repeat(3_000)}Look at this log:\n${"line of a log\n".repeat(100_000)}`), user("v", "u", `${"x".repeat(119)}  y`)]);
		expect(l.u).toHaveLength(120);
		expect(l.u).toStartWith("Look at this log: line of a log");
		expect(l.u).toEndWith("…");
		expect(l.v).toBe(`${"x".repeat(119)}…`);
	});

	test("a text block labels the node, as before", () => {
		const l = labels([user("u", null, "go"), assistant("a", "u", [{ type: "thinking", thinking: "hm" }, { type: "text", text: "  Fixed\n the   bug " }, call("bash", { command: "ls" })])]);
		expect(l.u).toBe("go");
		expect(l.a).toBe("Fixed the bug");
	});

	test("tool-only steps say what the calls are for: intents, deduplicated, joined", () => {
		const l = labels([
			user("u", null, "go"),
			assistant("a", "u", [
				call("read", { path: "docs/x.md", i: "Reading the docs" }, "1"),
				call("read", { path: "docs/y.md", i: "Reading the docs" }, "2"),
				call("bash", { command: "git log", i: "Checking history" }, "3"),
			]),
		]);
		expect(l.a).toBe("Reading the docs · Checking history");
	});

	test("without intents the calls' names and short primary arguments", () => {
		const l = labels([
			user("u", null, "go"),
			assistant("a", "u", [
				call("read", { path: "docs/x.md" }, "1"),
				call("bash", { command: "git log -5\ngit status" }, "2"),
				call("bash", { command: "git log -5\ngit status" }, "3"),
				call("grep", { pattern: "needle", path: "src" }, "4"),
				call("noargs", {}, "5"),
			]),
		]);
		expect(l.a).toBe("read docs/x.md · bash git log -5 · grep needle · noargs");
	});

	test("an image-only message is [image]; an empty one keeps its entry type", () => {
		const l = labels([user("u", null, "go"), assistant("a", "u", [{ type: "image" }]), assistant("b", "a", [])]);
		expect(l.a).toBe("[image]");
		expect(l.b).toBe("message");
	});

	test("long labels are cut at 120 characters", () => {
		const l = labels([user("u", null, "go"), assistant("a", "u", [call("bash", { command: "x", i: "y".repeat(300) })])]);
		expect(l.a).toHaveLength(120);
		expect(l.a.endsWith("…")).toBe(true);
	});

	test("omp's step caption wins; it belongs to the latest assistant message at or before its parent", () => {
		const l = labels([
			user("u", null, "go"),
			assistant("a1", "u", [call("read", { path: "a", i: "Reading a" }, "1")]),
			result("r1", "a1"),
			// The caption of step 1 hangs off its tool result; the next step is not captioned yet.
			caption("s1", "r1", "**Read** the `config` file."),
			assistant("a2", "r1", [{ type: "text", text: "Here is the answer" }]),
			assistant("a3", "a2", [call("bash", { command: "ls" }, "3")]),
		]);
		expect(l.a1).toBe("Read the config file");
		expect(l.a2).toBe("Here is the answer");
		expect(l.a3).toBe("bash ls");
	});

	test("a caption of a failed or aborted attempt, or without a reply, is none", () => {
		const l = labels([
			user("u", null, "go"),
			assistant("a", "u", [call("bash", { command: "ls" })]),
			caption("s1", "a", "Failed one", { stopReason: "error" }),
			caption("s2", "a", "Aborted one", { stopReason: "aborted" }),
			caption("s3", "a", ""),
			caption("s4", null, "Orphan"),
		]);
		expect(l.a).toBe("bash ls");
	});

	test("captions do not become tree nodes and fold into their ancestor", () => {
		const tree = buildTree([user("u", null, "go"), assistant("a", "u", [call("bash", { command: "ls" })]), caption("s", "a", "Listed files"), assistant("b", "s", [{ type: "text", text: "ok" }])], "b");
		expect(tree.nodes.map(n => n.id)).toEqual(["u", "a", "b"]);
		expect(tree.nodes.find(n => n.id === "b")?.parentId).toBe("a");
	});
});

describe("normalizeStepSummary", () => {
	test("first line as plain text, as omp's step caption", () => {
		expect(normalizeStepSummary("\n- Summary: **Ran** the tests in `src/**`.\nsecond line", "/home/u")).toBe("Ran the tests in src/**");
		expect(normalizeStepSummary("“Done.”", "/home/u")).toBe("Done");
		expect(normalizeStepSummary("Edited /home/u/proj/a.ts", "/home/u")).toBe("Edited ~/proj/a.ts");
		expect(normalizeStepSummary("   \n  ", "/home/u")).toBeUndefined();
	});
});

describe("assistantLabel", () => {
	test("string content is the text", () => {
		expect(assistantLabel("plain")).toBe("plain");
	});
});

describe("CaptionCount (state.treeRev)", () => {
	test("a caption changes the count without moving the leaf, so hostd refetches the tree", () => {
		const count = new CaptionCount();
		const entries: Entry[] = [user("u", null, "go"), assistant("a", "u", [call("bash", { command: "ls" })])];
		expect(count.read("s1", entries)).toBe(0);
		entries.push(caption("s", "a", "Listed files"));
		expect(count.read("s1", entries)).toBe(1);
		expect(count.read("s1", entries)).toBe(1);
		// Empty replies and other purposes are no caption; the count restarts with the session.
		entries.push(caption("s2", "a", ""), { ...caption("s3", "a", "x"), purpose: "other" });
		expect(count.read("s1", entries)).toBe(1);
		expect(count.read("s2", entries)).toBe(1);
		expect(count.read("s2", entries.slice(0, 2))).toBe(0);
	});
});
