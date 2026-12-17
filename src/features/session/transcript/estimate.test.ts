import { describe, expect, test } from "bun:test";
import { Virtualizer } from "@tanstack/react-virtual";
import { composeFormAnswer } from "@/core/formAnswer";
import type { McpFailure, ToolItem, TranscriptItem } from "@/core/gen";
import { quietCards } from "@/features/mcp/fix";
import { estimateRowHeight, heldEstimates, initialScrollOffset, wrappedLines } from "./estimate";

const tool = (over: Partial<ToolItem>): TranscriptItem => ({ kind: "tool", id: "t", at: 0, callId: "c", tool: "read", title: "x", args: {}, status: "ok", truncated: false, ...over });
const user = (text: string): TranscriptItem => ({ kind: "user", id: "u", at: 0, text, images: [], steering: false, synthetic: false });
const said = (text: string): TranscriptItem => ({ kind: "assistant", id: "a", at: 0, text, streaming: false });
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

describe("wrappedLines", () => {
  test("counts hard breaks and wraps long lines", () => {
    expect(wrappedLines("", 10)).toBe(1);
    expect(wrappedLines("short", 10)).toBe(1);
    expect(wrappedLines("x".repeat(25), 10)).toBe(3);
    expect(wrappedLines("a\nb\nc", 10)).toBe(3);
  });
});

describe("estimateRowHeight", () => {
  test("collapsed tool calls are one line, far below an open one", () => {
    const read = estimateRowHeight(tool({ tool: "read", view: { type: "read", path: "a.ts", lines: 80 } }), false);
    const grep = estimateRowHeight(tool({ tool: "grep", view: { type: "search", query: "x", matches: 3, files: 2, hits: [] } }), false);
    expect(read).toBe(38);
    expect(grep).toBe(38);
    const bash = estimateRowHeight(tool({ tool: "bash", view: { type: "bash", command: "go test", output: lines(20), background: false, timedOut: false } }), false);
    expect(bash).toBeGreaterThan(300);
  });

  test("output panes stop growing at their cap", () => {
    const bash = (n: number) =>
      estimateRowHeight(tool({ id: `b${n}`, tool: "bash", view: { type: "bash", command: "x", output: lines(n), background: false, timedOut: false } }), false);
    expect(bash(5)).toBeLessThan(bash(12));
    expect(bash(100)).toBe(bash(1000));
  });

  test("a view still arriving (no output yet) is estimated, not thrown on", () => {
    const partial = tool({ tool: "bash", status: "running", view: { type: "bash" } as never });
    expect(estimateRowHeight(partial, false)).toBeGreaterThan(38);
    expect(estimateRowHeight({ kind: "assistant", id: "s", at: 0, streaming: true } as never, false)).toBeGreaterThan(0);
  });

  test("a failed call opens on its error", () => {
    const ok = estimateRowHeight(tool({ tool: "read" }), false);
    const failed = estimateRowHeight(tool({ id: "f", tool: "read", status: "error", error: "ENOENT: no such file" }), false);
    expect(failed).toBeGreaterThan(ok);
  });

  test("text rows grow with their text, faster on a phone", () => {
    const short = estimateRowHeight(user("hi"), false);
    const long = estimateRowHeight(user("word ".repeat(80)), false);
    expect(long).toBeGreaterThan(short);
    const text = said("word ".repeat(120));
    expect(estimateRowHeight(text, true)).toBeGreaterThan(estimateRowHeight(said("word ".repeat(120)), false));
  });

  test("a form answer is its card: estimated from its fields, a long value from its preview, not from its message", () => {
    const answer = (notes: string, ideas = ["I21", "I33"]) =>
      user(
        composeFormAnswer({
          document: "presented/ideas-v1.html",
          title: "Pick ideas",
          version: 1,
          form: "ideas",
          presenter: "main",
          marks: "page",
          fields: [
            { name: "ideas", value: ideas, changed: true },
            { name: "notes", value: notes, changed: true },
          ],
        }),
      );
    const short = estimateRowHeight(answer("I33 first"), false);
    expect(short).toBeGreaterThan(220);
    expect(short).toBeLessThan(340);
    // a 16,000-character note shows its first lines, as a message it would be thousands of pixels
    expect(estimateRowHeight(answer("x".repeat(16_000)), false)).toBeLessThan(short + 140);
    expect(estimateRowHeight(answer("x".repeat(16_000)), true)).toBeLessThan(480);
    // more picks, more lines; past eight, "and N more"
    expect(estimateRowHeight(answer("", ["I21", "I33", "I36", "I32"]), false)).toBeGreaterThan(estimateRowHeight(answer(""), false));
    const many = Array.from({ length: 30 }, (_, i) => `I${i}`);
    expect(estimateRowHeight(answer("", many), false)).toBeLessThan(estimateRowHeight(answer(""), false) + 9 * 24);
  });

  test("a Mermaid or SVG fence is a picture of fixed height, not a code block of its lines", () => {
    const body = lines(40);
    const asCode = estimateRowHeight(said("```ts\n" + body + "\n```"), false);
    const asDiagram = estimateRowHeight(said("```mermaid\n" + body + "\n```"), false);
    expect(asDiagram).toBeLessThan(asCode);
    expect(estimateRowHeight(said("```mermaid\n" + body + "\n```"), false)).toBe(estimateRowHeight(said("```svg\n" + body + "\n```"), false));
  });

  test("an edited item is estimated again (cache follows the item object)", () => {
    const first = said("one line");
    const grown = { ...first, text: lines(30) } as TranscriptItem;
    expect(estimateRowHeight(grown, false)).toBeGreaterThan(estimateRowHeight(first, false));
  });

  test("a quick command the user ran is its card under a one-line header", () => {
    const view = { type: "bash", command: "git status", output: lines(4), background: false, timedOut: false } as const;
    const model = estimateRowHeight(tool({ id: "m", tool: "bash", view }), false);
    expect(estimateRowHeight(tool({ id: "x1", tool: "bash", view, userRun: { python: false, excluded: true } }), false)).toBe(model + 28);
    expect(estimateRowHeight(tool({ id: "x1", tool: "bash", view, userRun: { python: false, excluded: true } }), true)).toBe(estimateRowHeight(tool({ id: "m", tool: "bash", view }), true) + 18);
  });

  test("an eval call opens on its code, folded past 16 lines (20 with the slack), then its output", () => {
    const evalCall = (code: string, output?: string) => tool({ tool: "eval", args: { language: "py", code }, output });
    const short = estimateRowHeight(evalCall(lines(3)), false);
    expect(short).toBeGreaterThan(38 + 3 * 19);
    expect(estimateRowHeight(evalCall(lines(12)), false)).toBeGreaterThan(short);
    expect(estimateRowHeight(evalCall(lines(30)), false)).toBe(estimateRowHeight(evalCall(lines(300)), false));
    expect(estimateRowHeight(evalCall(lines(3), lines(5)), false)).toBeGreaterThan(short);
    // several cells: a card each
    const two = tool({ tool: "eval", args: { cells: [{ code: lines(3) }, { language: "js", code: lines(3) }] } });
    expect(estimateRowHeight(two, false)).toBeGreaterThan(short + 3 * 19);
  });

  test("a bash command the header cuts off adds its code card, on a phone from a shorter command", () => {
    const bash = (command: string) => tool({ tool: "bash", view: { type: "bash", command, output: "ok", background: false, timedOut: false } });
    const long = `rg -n "needle" ${"src/features/".repeat(4)}`;
    expect(estimateRowHeight(bash(long), true)).toBeGreaterThan(estimateRowHeight(bash("ls"), true) + 50);
    expect(estimateRowHeight(bash(long), false)).toBe(estimateRowHeight(bash("ls"), false));
    expect(estimateRowHeight(bash(`cd x\n${long}`), false)).toBeGreaterThan(estimateRowHeight(bash("ls"), false) + 50);
  });

  test("a traced bash call: its script rows, folded like code, and only the output's last 10 lines", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ depth: 0, segments: [{ text: `step ${i}` }] }));
    const traced = (id: string, rowCount: number, output: string) =>
      estimateRowHeight(tool({ id, tool: "bash", durationMs: 1200, view: { type: "bash", command: "x", output, background: false, timedOut: false, timeoutS: 90, script: { rows: rows(rowCount), traced: true } } }), false);
    expect(traced("s1", 9, "ok")).toBeGreaterThan(traced("s2", 3, "ok"));
    // past the fold and its slack, a script shows its first 16 rows
    expect(traced("s3", 30, "ok")).toBe(traced("s4", 300, "ok"));
    // the output's tail stops growing at 10 lines (its marker counts the rest)
    expect(traced("s5", 3, lines(5))).toBeLessThan(traced("s6", 3, lines(12)));
    expect(traced("s7", 3, lines(12))).toBe(traced("s8", 3, lines(1000)));
    // the untraced card of the same call: header, body border, output pane at its cap
    const plain = tool({ id: "s9", tool: "bash", view: { type: "bash", command: "x", output: lines(1000), background: false, timedOut: false } });
    expect(estimateRowHeight(plain, false)).toBe(38 + 1 + 280);
  });

  test("omp's intent line counts on every card that opens, on none that starts as its header", () => {
    const intent = "Finding open design bugs on the pricing page";
    const open = (over: Partial<ToolItem>) => [estimateRowHeight(tool({ id: "i1", ...over }), false), estimateRowHeight(tool({ id: "i2", ...over, intent }), false)];
    const [bash, bashWith] = open({ tool: "bash", view: { type: "bash", command: "ls", output: "a", background: false, timedOut: false } });
    expect(bashWith! - bash!).toBe(18);
    const [failed, failedWith] = open({ tool: "read", status: "error", error: "ENOENT" });
    expect(failedWith! - failed!).toBe(18);
    const [read, readWith] = open({ tool: "read", view: { type: "read", path: "a.ts", lines: 3 } });
    expect(readWith).toBe(read);
    // phones: wrapped at half the width, a little more margin
    expect(estimateRowHeight(tool({ id: "i3", tool: "read", status: "error", error: "x", intent: intent.repeat(2) }), true) - estimateRowHeight(tool({ id: "i4", tool: "read", status: "error", error: "x" }), true)).toBe(36);
  });
});

describe("a failed MCP call", () => {
  const failure = (kind: McpFailure["kind"], over: Partial<McpFailure> = {}): McpFailure => ({ server: "github", tool: "list_issues", kind, retryable: false, message: "HTTP 401", ...over });
  const intent = "Listing the design issues";
  const direct = (id: string, kind: McpFailure["kind"], over: Partial<McpFailure> = {}) =>
    tool({ id, tool: "mcp__github_list_issues", status: "error", intent, error: "HTTP 401", output: lines(10), mcp: failure(kind, over) });
  const command = "mcp__github_list_issues --owner flock --repo marketing-site --labels design --state open";
  const viaBash = (id: string, kind: McpFailure["kind"]) =>
    tool({
      id,
      tool: "bash",
      status: "error",
      intent,
      error: "HTTP 401",
      output: lines(10),
      view: {
        type: "bash",
        command,
        output: "",
        exitCode: 1,
        background: false,
        timedOut: false,
        toolCommands: [{ tool: "mcp__github_list_issues", label: "github/list_issues", help: false, exitCode: 1, args: {}, sole: true, mcp: failure(kind) }],
      },
    });

  test("called directly: its line and fixes, its raw error folded (fixes under the line on a phone, two to a row)", () => {
    // header, intent, border, strip, fold (measured in Chromium on the demo: 136.8 at 1440 px, 204.8 at 390 px)
    expect(estimateRowHeight(direct("d1", "unreachable"), false)).toBe(Math.round(38 + 18 + 1 + 52 + 28));
    expect(estimateRowHeight(direct("d2", "unreachable"), true)).toBe(Math.round(34 + 20 + 1 + 122 + 28));
    expect(estimateRowHeight(direct("d3", "signedOut"), true)).toBe(Math.round(34 + 20 + 1 + 84 + 28));
    // the error's lines are under the fold: they count for nothing
    expect(estimateRowHeight(direct("d4", "unreachable"), false)).toBe(estimateRowHeight({ ...direct("d5", "unreachable"), output: lines(300) } as TranscriptItem, false));
    // a tool error: the line and the server's message, at most three lines
    expect(estimateRowHeight(direct("d6", "toolError", { message: "rate limited" }), false)).toBe(Math.round(38 + 18 + 1 + 20 + 24 + 8 + 16 + 28));
    expect(estimateRowHeight(direct("d7", "toolError", { message: "x".repeat(2000) }), true)).toBe(Math.round(34 + 20 + 1 + 20 + 24 + 8 + 48 + 28));
  });

  test("as the command that was a bash call's whole call: the command's card in the commands box, no output pane", () => {
    // header, intent, border, the command's code card, the box with the command's card (measured: 276 at 1440 px)
    const desk = 38 + 18 + 1 + (65 + 19.2) + (17 + 38 + 1 + 52 + 28);
    expect(estimateRowHeight(viaBash("b1", "signedOut"), false)).toBe(Math.round(desk));
  });

  test("a card whose group's fixes another carries is its line alone", () => {
    const rows: TranscriptItem[] = [{ kind: "user", id: "u", at: 0, text: "go", images: [], steering: false, synthetic: false }, direct("q1", "signedOut"), viaBash("q2", "signedOut")];
    const quiet = quietCards(rows);
    expect([...quiet]).toEqual(["q1"]);
    expect(estimateRowHeight(rows[1], true, quiet)).toBe(Math.round(34 + 20 + 1 + 44 + 28));
    expect(estimateRowHeight(rows[1], true)).toBe(Math.round(34 + 20 + 1 + 84 + 28));
    expect(estimateRowHeight(rows[2], true, quiet)).toBe(estimateRowHeight(rows[2], true));
  });
});

describe("initialScrollOffset", () => {
  test("a transcript shorter than the viewport starts at the top; a longer one at its bottom", () => {
    expect(initialScrollOffset(520, 892)).toBe(0);
    expect(initialScrollOffset(5000, 892)).toBe(4108);
  });
});

describe("heldEstimates", () => {
  test("a message measured at its estimate keeps the row below in place while its text streams on", () => {
    // The transcript's virtualiser, a message measured at one line (exactly its estimate) and a row
    // below it; then the text grows past what the estimate puts on one line, the row still one line.
    const ids = ["msg", "next"];
    let text = "x".repeat(60);
    const items = () => [said(text), said("next")];
    const held = new Map<string, number>();
    const options = () => ({
      count: 2,
      gap: 12,
      getItemKey: (i: number) => ids[i] as string,
      estimateSize: heldEstimates(held, ids, (i) => estimateRowHeight(items()[i], false)),
      getScrollElement: () => null,
      scrollToFn: () => {},
      observeElementRect: () => () => {},
      observeElementOffset: () => () => {},
    });
    const list = new Virtualizer<Element, Element>(options());
    list.getTotalSize();
    list.resizeItem(0, estimateRowHeight(said(text), false));
    const below = list.measurementsCache[1]?.start;
    text = "x".repeat(120);
    expect(estimateRowHeight(said(text), false)).toBeGreaterThan(estimateRowHeight(said("x".repeat(60)), false));
    list.setOptions(options());
    list.getTotalSize();
    expect(list.measurementsCache[1]?.start).toBe(below);
  });
});
